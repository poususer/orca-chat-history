import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  Heading,
  host,
  IconButton,
  Image,
  Input,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type PanelContext
} from 'orca'
import {
  applyBatchMeta,
  applyChatMeta,
  applyClear,
  chatPreviewFor,
  deduplicateChats,
  groupChatsByBot,
  isImportantChat,
  normalizeProjectName,
  normalizeProjects,
  resolveWorkspaceProject,
  type FocusedWorkspaceContext,
  type HistoryChat,
  type HistorySnapshot,
  type HistoryUpdateMetaInput
} from './core.ts'

type RowDraft = { projects: string[]; manual: string; label: string }
type TabId = 'bot' | 'project' | 'triage'

const PAGE_SIZE = 20
const MAX_INLINE_CHIPS = 10
const ALL_PROJECTS_VALUE = '__all__'

// Persisted user preferences (survive sidebar close/reopen).
const activeTab = atom<TabId>('project-history:tab', 'bot', { persist: 'plugin' })
const importantOnly = atom<boolean>('project-history:important', false, { persist: 'plugin' })

// Transient runtime state.
const snapshot = atom<HistorySnapshot | null>(null)
const initialLoading = atom(true)
const refreshing = atom(false)
const batchBusy = atom(false)
const loadError = atom<string | null>(null)
const batchError = atom<string | null>(null)
const query = atom('')
const selectedProject = atom<string | null>(null)
const focusedWorkspace = atom<FocusedWorkspaceContext | null>(null)
const visibleLimit = atom(PAGE_SIZE)
const drafts = atom<Record<string, RowDraft>>({})
const expandedRows = atom<Record<string, boolean>>({})
const collapsedGroups = atom<Record<string, boolean>>({})
const busyRows = atom<Record<string, boolean>>({})
const rowErrors = atom<Record<string, string>>({})

let panelSignal: AbortSignal | undefined
let activeSession = 0
let refreshTask: Promise<void> | null = null
let mutationRevision = 0
let freshSnapshotCount = 0

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function defaultDraftFor(chat: HistoryChat): RowDraft {
  return {
    projects: [...chat.projects],
    manual: '',
    label: chat.label ?? ''
  }
}

function patchDraft(key: string, chat: HistoryChat, patch: Partial<RowDraft>): void {
  update(drafts, (all) => {
    const base = all[key] ?? defaultDraftFor(chat)
    return {
      ...all,
      [key]: { ...base, ...patch }
    }
  })
}

function toggleDraftProject(chat: HistoryChat, rawProject: string): void {
  const clean = normalizeProjectName(rawProject)
  if (!clean) return
  update(drafts, (all) => {
    const base = all[chat.key] ?? defaultDraftFor(chat)
    const exists = base.projects.includes(clean)
    const nextProjects = exists
      ? base.projects.filter((project) => project !== clean)
      : normalizeProjects([...base.projects, clean])
    return {
      ...all,
      [chat.key]: { ...base, projects: nextProjects }
    }
  })
}

function addDraftProject(chat: HistoryChat, rawProject: string): void {
  const clean = normalizeProjectName(rawProject)
  if (!clean) return
  update(drafts, (all) => {
    const base = all[chat.key] ?? defaultDraftFor(chat)
    return {
      ...all,
      [chat.key]: {
        ...base,
        projects: normalizeProjects([...base.projects, clean]),
        manual: ''
      }
    }
  })
}

function clearDraft(key: string): void {
  update(drafts, (all) => {
    const next = { ...all }
    delete next[key]
    return next
  })
}

function collapseRow(key: string): void {
  update(expandedRows, (all) => {
    if (!all[key]) return all
    const next = { ...all }
    delete next[key]
    return next
  })
}

function toggleManage(chat: HistoryChat): void {
  const open = Boolean(read(expandedRows)[chat.key])
  if (open) {
    collapseRow(chat.key)
    clearDraft(chat.key)
    return
  }
  update(drafts, (all) => ({
    ...all,
    [chat.key]: defaultDraftFor(chat)
  }))
  update(expandedRows, (all) => ({ ...all, [chat.key]: true }))
}

function setRowError(key: string, message: string | null): void {
  update(rowErrors, (all) => {
    const next = { ...all }
    if (message) next[key] = message
    else delete next[key]
    return next
  })
}

function setRowBusy(key: string, value: boolean): void {
  update(busyRows, (all) => {
    const next = { ...all }
    if (value) next[key] = true
    else delete next[key]
    return next
  })
}

function isLive(session: number, signal: AbortSignal): boolean {
  return session === activeSession && panelSignal === signal && !signal.aborted
}

function refresh(): Promise<void> {
  if (refreshTask) return refreshTask
  const session = activeSession
  const signal = panelSignal
  if (!signal || signal.aborted || session === 0) return Promise.resolve()

  set(refreshing, true)
  set(loadError, null)
  const task = (async () => {
    while (isLive(session, signal)) {
      const revisionAtStart = mutationRevision
      const next = await plugin.request('history.snapshot', undefined, {
        signal,
        timeoutMs: 120000
      })
      if (!isLive(session, signal)) return
      if (revisionAtStart !== mutationRevision) {
        set(loadError, null)
        continue
      }
      freshSnapshotCount += 1
      set(snapshot, next)
      set(loadError, null)
      return
    }
  })()
    .catch((error) => {
      if (!isLive(session, signal)) return
      set(loadError, errorMessage(error))
    })
    .finally(() => {
      if (!isLive(session, signal)) return
      refreshTask = null
      set(refreshing, false)
      set(initialLoading, false)
    })
  refreshTask = task
  return task
}

async function bootstrap(session: number, signal: AbortSignal): Promise<void> {
  const freshBefore = freshSnapshotCount
  const cachePromise = plugin.request('history.cached', undefined, {
    signal,
    timeoutMs: 5000
  })
  void refresh()
  try {
    const cached = await cachePromise
    if (!isLive(session, signal)) return
    if (cached && freshSnapshotCount === freshBefore) {
      set(snapshot, cached.snapshot)
    }
  } catch {
    if (!isLive(session, signal)) return
    // A cache miss or read failure must never stop the background snapshot.
  } finally {
    if (isLive(session, signal)) set(initialLoading, false)
  }
}

async function openChat(chat: HistoryChat): Promise<void> {
  setRowBusy(chat.key, true)
  setRowError(chat.key, null)
  try {
    const result = await plugin.request('history.open', { bot: chat.bot, chatId: chat.id })
    if (!result.ok) setRowError(chat.key, `打开失败：${result.error}`)
  } catch (error) {
    setRowError(chat.key, `打开失败：${errorMessage(error)}`)
  } finally {
    setRowBusy(chat.key, false)
  }
}

async function updateChatMeta(
  chat: HistoryChat,
  patch: { projects?: readonly string[]; label?: string | null; hidden?: boolean; pinned?: boolean },
  actionLabel: string
): Promise<boolean> {
  setRowBusy(chat.key, true)
  setRowError(chat.key, null)
  try {
    const result = await plugin.request('history.updateMeta', {
      bot: chat.bot,
      chatId: chat.id,
      ...patch
    })
    if (!result.ok) {
      setRowError(chat.key, `${actionLabel}失败：${result.error}`)
      return false
    }
    mutationRevision += 1
    update(snapshot, (current) =>
      current
        ? applyChatMeta(current, chat.key, {
            projects: result.projects,
            label: result.label,
            hidden: result.hidden,
            pinned: result.pinned
          })
        : current
    )
    return true
  } catch (error) {
    setRowError(chat.key, `${actionLabel}失败：${errorMessage(error)}`)
    return false
  } finally {
    setRowBusy(chat.key, false)
  }
}

async function runBatchUpdate(
  updates: readonly HistoryUpdateMetaInput[],
  actionLabel: string
): Promise<void> {
  if (updates.length === 0) return
  set(batchBusy, true)
  set(batchError, null)
  try {
    const result = await plugin.request('history.batchUpdate', { updates })
    if (!result.ok) {
      set(batchError, `${actionLabel}失败：${result.error}`)
      return
    }
    mutationRevision += 1
    update(snapshot, (current) =>
      current
        ? applyBatchMeta(
            current,
            result.updated.map((item) => ({
              key: item.key,
              patch: {
                projects: item.projects,
                label: item.label,
                hidden: item.hidden,
                pinned: item.pinned
              }
            }))
          )
        : current
    )
  } catch (error) {
    set(batchError, `${actionLabel}失败：${errorMessage(error)}`)
  } finally {
    set(batchBusy, false)
  }
}

async function addProjectTag(chat: HistoryChat, rawProject: string): Promise<void> {
  const project = normalizeProjectName(rawProject)
  if (!project) {
    setRowError(chat.key, '请选择或输入项目名')
    return
  }
  const nextProjects = normalizeProjects([...chat.projects, project])
  const ok = await updateChatMeta(chat, { projects: nextProjects }, '归类')
  if (ok) {
    clearDraft(chat.key)
    collapseRow(chat.key)
  }
}

async function clearChat(chat: HistoryChat): Promise<void> {
  setRowBusy(chat.key, true)
  setRowError(chat.key, null)
  try {
    const result = await plugin.request('history.clear', { bot: chat.bot, chatId: chat.id })
    if (!result.ok) {
      setRowError(chat.key, `清空标签失败：${result.error}`)
      return
    }
    mutationRevision += 1
    update(snapshot, (current) => (current ? applyClear(current, chat.key) : current))
    clearDraft(chat.key)
    collapseRow(chat.key)
  } catch (error) {
    setRowError(chat.key, `清空标签失败：${errorMessage(error)}`)
  } finally {
    setRowBusy(chat.key, false)
  }
}

async function saveManagedChat(chat: HistoryChat): Promise<void> {
  const allDrafts = read(drafts)
  const draft = allDrafts[chat.key] ?? defaultDraftFor(chat)
  const manual = normalizeProjectName(draft.manual)
  const nextProjects = normalizeProjects(manual ? [...draft.projects, manual] : draft.projects)
  const label = draft.label.trim()
  const projectsChanged =
    nextProjects.length !== chat.projects.length ||
    nextProjects.some((project, index) => project !== chat.projects[index])
  const labelChanged = (label || null) !== (chat.label ?? null)
  if (!projectsChanged && !labelChanged) {
    if (nextProjects.length === 0 && !label) {
      setRowError(chat.key, '请至少选择一个项目标签，或填写备注标题')
      return
    }
    clearDraft(chat.key)
    collapseRow(chat.key)
    return
  }
  const patch: { projects?: string[]; label?: string | null } = { label: label || null }
  if (projectsChanged || nextProjects.length > 0) patch.projects = nextProjects
  const ok = await updateChatMeta(chat, patch, '保存')
  if (ok) {
    clearDraft(chat.key)
    collapseRow(chat.key)
  }
}

async function togglePin(chat: HistoryChat): Promise<void> {
  await updateChatMeta(chat, { pinned: !chat.pinned }, chat.pinned ? '取消置顶' : '置顶')
}

async function hideChat(chat: HistoryChat): Promise<void> {
  const ok = await updateChatMeta(chat, { hidden: true }, '隐藏')
  if (ok) {
    clearDraft(chat.key)
    collapseRow(chat.key)
  }
}

async function restoreChat(chat: HistoryChat): Promise<void> {
  const ok = await updateChatMeta(chat, { hidden: false }, '恢复显示')
  if (ok) {
    clearDraft(chat.key)
    collapseRow(chat.key)
  }
}

function matchesQuery(chat: HistoryChat, lowered: string): boolean {
  if (!lowered) return true
  return [
    chat.displayTitle,
    chat.label ?? '',
    chat.bot,
    chat.lastAsked ?? '',
    chat.lastSaid ?? '',
    ...chat.projects,
    ...chat.suggestions,
    chat.id
  ]
    .join('\n')
    .toLowerCase()
    .includes(lowered)
}

function focusProjectTag(project: string): void {
  const currentFilter = read(selectedProject)
  set(selectedProject, currentFilter === project ? null : project)
  if (read(activeTab) === 'triage') set(activeTab, 'project')
  set(visibleLimit, PAGE_SIZE)
}

function formatBotSummary(chats: readonly HistoryChat[]): string {
  const bots = [...new Set(chats.map((chat) => chat.bot))]
  if (bots.length === 0) return ''
  if (bots.length <= 2) return bots.join('、')
  return `${bots.slice(0, 2).join('、')} 等${bots.length}位`
}

function toggleGroupCollapsed(groupKey: string): void {
  update(collapsedGroups, (all) => {
    const next = { ...all }
    if (next[groupKey]) delete next[groupKey]
    else next[groupKey] = true
    return next
  })
}

function BotAvatar({
  bot,
  avatars,
  size
}: {
  bot: string
  avatars?: Readonly<Record<string, string>>
  size: number
}) {
  const src = avatars?.[bot]
  if (!src) return null
  return (
    <Box width={size} height={size} radius="full" shrink={false}>
      <Image src={src} alt="" size="xs" fit="cover" rounded />
    </Box>
  )
}

function ChatRow({
  chat,
  projects,
  topProjects,
  botAvatars,
  showBotBadge,
  showProjectBadges,
  showSuggestions,
  compact = false,
  keySuffix = ''
}: {
  chat: HistoryChat
  projects: readonly string[]
  topProjects: readonly string[]
  botAvatars?: Readonly<Record<string, string>>
  showBotBadge: boolean
  showProjectBadges: boolean
  showSuggestions: boolean
  compact?: boolean
  keySuffix?: string
}) {
  const allDrafts = read(drafts)
  const expandedMap = read(expandedRows)
  const busyMap = read(busyRows)
  const errorMap = read(rowErrors)
  const draft = allDrafts[chat.key] ?? defaultDraftFor(chat)
  const isBusy = Boolean(busyMap[chat.key])
  const error = errorMap[chat.key]
  const isExpanded = Boolean(expandedMap[chat.key])
  const preview = compact ? null : chatPreviewFor(chat)
  const id = `${chat.key}${keySuffix}`
  const pendingSuggestions = chat.suggestions.filter((item) => !chat.projects.includes(item))

  // Build inline 1-click toggle chips: current draft tags + suggestions + most-used/known projects.
  const chipCandidates = normalizeProjects([
    ...draft.projects,
    ...chat.suggestions,
    ...topProjects,
    ...projects
  ]).slice(0, MAX_INLINE_CHIPS)
  const overflowProjects = projects
    .filter((project) => !chipCandidates.includes(project) && !draft.projects.includes(project))
    .map((project) => ({ value: project, label: project }))

  const manualTrimmed = normalizeProjectName(draft.manual)
  const canSave =
    draft.projects.length > 0 ||
    Boolean(manualTrimmed) ||
    Boolean(draft.label.trim()) ||
    Boolean(chat.label) ||
    chat.projects.length > 0

  return (
    <Box key={`row:${id}`} border="neutral" radius="md" paddingX="sm" paddingY="xs" background="card">
      <Stack gap="xs">
        <Box direction="row" gap="xs" align="center">
          <Box shrink={false}>
            <IconButton
              key={`pin:${id}`}
              icon="star"
              size="xs"
              variant={chat.pinned ? 'solid' : 'ghost'}
              tone={chat.pinned ? 'warning' : 'neutral'}
              label={chat.pinned ? '取消置顶' : '置顶对话'}
              disabled={isBusy}
              onPress={() => void togglePin(chat)}
            />
          </Box>
          <Box grow minWidth={0}>
            <Text weight="semibold" size="sm" truncate>
              {chat.displayTitle}
            </Text>
          </Box>
          <Box direction="row" gap="xs" align="center" shrink={false}>
            <IconButton
              key={`open:${id}`}
              icon="open-external"
              size="xs"
              variant="outline"
              label="打开原对话"
              disabled={isBusy}
              onPress={() => void openChat(chat)}
            />
            <IconButton
              key={`manage:${id}`}
              icon={isExpanded ? 'collapse' : 'edit'}
              size="xs"
              variant="ghost"
              label={isExpanded ? '收起编辑' : '管理标签与备注'}
              disabled={isBusy}
              onPress={() => toggleManage(chat)}
            />
          </Box>
        </Box>

        {preview && (
          <Text size="xs" muted truncate>
            {preview}
          </Text>
        )}

        <Row gap="xs" align="center" wrap>
          {showBotBadge && (
            <Row gap="xs" align="center">
              <BotAvatar bot={chat.bot} avatars={botAvatars} size={16} />
              <Badge tone="neutral">{chat.bot}</Badge>
            </Row>
          )}
          {chat.home && chat.displayTitle !== 'Home' && <Badge tone="accent">Home</Badge>}
          {chat.closed && <Badge tone="neutral">已关闭</Badge>}
          <RelativeTime at={chat.lastActivityAt} format="short" muted />
          {showProjectBadges && chat.projects.length > 0 && (
            <Row gap="xs" align="center" wrap>
              {chat.projects.map((project) => (
                <Button
                  key={`tag:${id}:${project}`}
                  size="xs"
                  variant="outline"
                  tone="accent"
                  disabled={isBusy}
                  onPress={() => focusProjectTag(project)}
                >
                  {project}
                </Button>
              ))}
            </Row>
          )}
          {showSuggestions && !chat.hidden && pendingSuggestions[0] && (
            <Button
              key={
                chat.projects.length === 0 && pendingSuggestions.length === 1
                  ? `adopt:${id}`
                  : `adopt:${id}:${pendingSuggestions[0]}`
              }
              size="xs"
              variant="ghost"
              tone="accent"
              icon="add"
              disabled={isBusy}
              onPress={() => void addProjectTag(chat, pendingSuggestions[0])}
            >
              {chat.projects.length === 0 && pendingSuggestions.length === 1
                ? `归入 ${pendingSuggestions[0]}`
                : pendingSuggestions[0]}
            </Button>
          )}
          {showSuggestions && !chat.hidden && pendingSuggestions[1] && (
            <Button
              key={`adopt:${id}:${pendingSuggestions[1]}`}
              size="xs"
              variant="ghost"
              tone="accent"
              icon="add"
              disabled={isBusy}
              onPress={() => void addProjectTag(chat, pendingSuggestions[1])}
            >
              {pendingSuggestions[1]}
            </Button>
          )}
          {chat.hidden && (
            <Button
              key={`restore:${id}`}
              size="xs"
              variant="outline"
              tone="accent"
              disabled={isBusy}
              onPress={() => void restoreChat(chat)}
            >
              恢复显示
            </Button>
          )}
        </Row>

        {chat.conflict && !isExpanded && (
          <Text size="xs" tone="warning">{`归属冲突：${chat.conflict}`}</Text>
        )}
        {error && (
          <Text size="xs" tone="danger">
            {error}
          </Text>
        )}

        {isExpanded && (
          <Box border="neutral" radius="sm" padding="xs" background="muted">
            <Stack gap="xs">
              {chipCandidates.length > 0 ? (
                <Row gap="xs" align="center" wrap>
                  {chipCandidates.map((project) => {
                    const selected = draft.projects.includes(project)
                    return (
                      <Button
                        key={`chip:${id}:${project}`}
                        size="xs"
                        variant={selected ? 'solid' : 'outline'}
                        tone={selected ? 'accent' : 'neutral'}
                        icon={selected ? 'check' : 'add'}
                        disabled={isBusy}
                        onPress={() => toggleDraftProject(chat, project)}
                      >
                        {project}
                      </Button>
                    )
                  })}
                </Row>
              ) : (
                <Text size="xs" muted>
                  输入项目名创建第一个标签
                </Text>
              )}

              {overflowProjects.length > 0 && (
                <Select
                  key={`select:${id}`}
                  label="更多已有项目"
                  labelHidden
                  placeholder="更多已有项目…"
                  options={overflowProjects}
                  disabled={isBusy}
                  onChange={(value) => addDraftProject(chat, value)}
                />
              )}

              <Box direction="row" gap="xs" align="center">
                <Box grow minWidth={0}>
                  <Input
                    key={`manual:${id}`}
                    label="手动填写项目名"
                    labelHidden
                    placeholder="新项目名（回车添加）"
                    value={draft.manual}
                    disabled={isBusy}
                    onChange={(value) => patchDraft(chat.key, chat, { manual: value })}
                    onSubmit={() => addDraftProject(chat, draft.manual)}
                  />
                </Box>
                <Box shrink={false}>
                  <Button
                    key={`addtag:${id}`}
                    size="sm"
                    variant="outline"
                    disabled={isBusy || !manualTrimmed}
                    onPress={() => addDraftProject(chat, draft.manual)}
                  >
                    添加
                  </Button>
                </Box>
              </Box>

              <Input
                key={`label:${id}`}
                label="备注标题（可选）"
                labelHidden
                placeholder="备注标题（可选），如：梅丽主窗 · Harness + Video Reader"
                value={draft.label}
                maxLength={80}
                disabled={isBusy}
                onChange={(value) => patchDraft(chat.key, chat, { label: value })}
                onSubmit={() => void saveManagedChat(chat)}
              />

              {chat.conflict && (
                <Text size="xs" tone="warning">{`归属冲突：${chat.conflict}`}</Text>
              )}

              <Row gap="xs" align="center" wrap>
                <Button
                  key={`save:${id}`}
                  size="sm"
                  tone="accent"
                  disabled={isBusy || !canSave}
                  onPress={() => void saveManagedChat(chat)}
                >
                  保存
                </Button>
                {chat.projects.length > 0 && (
                  <Button
                    key={`clear:${id}`}
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onPress={() => void clearChat(chat)}
                  >
                    清空标签
                  </Button>
                )}
                {chat.hidden ? (
                  <Button
                    key={`restoreInline:${id}`}
                    size="sm"
                    variant="ghost"
                    tone="accent"
                    disabled={isBusy}
                    onPress={() => void restoreChat(chat)}
                  >
                    恢复显示
                  </Button>
                ) : (
                  <Button
                    key={`hide:${id}`}
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onPress={() => void hideChat(chat)}
                  >
                    隐藏杂项
                  </Button>
                )}
              </Row>
            </Stack>
          </Box>
        )}
      </Stack>
    </Box>
  )
}

export function setup(ctx: PanelContext): (() => void) | void {
  const session = ++activeSession
  panelSignal = ctx.signal
  refreshTask = null
  mutationRevision = 0
  freshSnapshotCount = 0
  set(snapshot, null)
  set(initialLoading, true)
  set(refreshing, false)
  set(batchBusy, false)
  set(loadError, null)
  set(batchError, null)
  set(query, '')
  set(selectedProject, null)
  set(focusedWorkspace, null)
  set(visibleLimit, PAGE_SIZE)
  set(drafts, {})
  set(expandedRows, {})
  set(collapsedGroups, {})
  set(busyRows, {})
  set(rowErrors, {})

  if (host.has('workspace.readContext')) {
    try {
      const sub = on('workspace.changed', (payload) => {
        if (isLive(session, ctx.signal)) {
          set(focusedWorkspace, payload.context ?? null)
        }
      })
      ctx.subscriptions.push(sub)
    } catch {
      // Optional enhancement: panel works normally if workspace events are unavailable.
    }
    void host
      .call('workspace.readContext', undefined, { signal: ctx.signal })
      .then((context) => {
        if (isLive(session, ctx.signal)) set(focusedWorkspace, context ?? null)
      })
      .catch(() => {
        // Capability may not be granted yet; fail silently without disturbing the panel.
      })
  }

  void bootstrap(session, ctx.signal)
  return () => {
    if (session !== activeSession) return
    activeSession += 1
    panelSignal = undefined
    refreshTask = null
  }
}

export default function Panel() {
  const current = read(snapshot)
  const isInitialLoading = read(initialLoading)
  const isRefreshing = read(refreshing)
  const isBatchBusy = read(batchBusy)
  const error = read(loadError)
  const bError = read(batchError)
  const rawQuery = read(query)
  const tab = read(activeTab)
  const onlyImportant = read(importantOnly)
  const rawSelectedProject = read(selectedProject)
  const workspace = read(focusedWorkspace)
  const collapsedMap = read(collapsedGroups)
  const limit = read(visibleLimit)
  const lowered = rawQuery.trim().toLowerCase()
  const botAvatars = current?.botAvatars

  const allChats = current ? deduplicateChats(current) : []
  const activeChats = allChats.filter((chat) => !chat.hidden)
  const hiddenChats = allChats.filter((chat) => chat.hidden)
  const activeAssigned = activeChats.filter((chat) => chat.projects.length > 0).length

  const projectCountMap = new Map<string, number>()
  for (const chat of activeChats) {
    for (const project of chat.projects) {
      projectCountMap.set(project, (projectCountMap.get(project) ?? 0) + 1)
    }
  }
  const usedProjectCounts = [...projectCountMap.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hans-CN') || a[0].localeCompare(b[0])
  )
  const topProjects = usedProjectCounts.map(([project]) => project)
  const activeProjectFilter =
    rawSelectedProject && projectCountMap.has(rawSelectedProject) ? rawSelectedProject : null

  const workspaceProject = current
    ? resolveWorkspaceProject(workspace, current.projects, current.botNames)
    : null
  const workspaceHasChats = Boolean(workspaceProject && projectCountMap.has(workspaceProject))
  const isFollowingWorkspace = Boolean(workspaceProject && activeProjectFilter === workspaceProject)

  const projectFilterOptions = [
    { value: ALL_PROJECTS_VALUE, label: '全部项目' },
    ...usedProjectCounts.map(([project, count]) => ({
      value: project,
      label: `${project} (${count})`
    }))
  ]

  const matchesMainFilters = (chat: HistoryChat): boolean => {
    if (chat.hidden) return false
    if (onlyImportant && !isImportantChat(chat)) return false
    if (activeProjectFilter && !chat.projects.includes(activeProjectFilter)) return false
    return matchesQuery(chat, lowered)
  }

  const filteredActive = current ? activeChats.filter(matchesMainFilters) : []
  const pinnedStripChats =
    current && !lowered ? filteredActive.filter((chat) => chat.pinned) : []

  const botGroups =
    current && tab === 'bot' ? groupChatsByBot(filteredActive, current.botNames) : []

  const filteredProjectGroups =
    current && tab === 'project'
      ? current.groups
          .filter((group) => !activeProjectFilter || group.project === activeProjectFilter)
          .map((group) => ({
            project: group.project,
            chats: group.chats.filter(matchesMainFilters)
          }))
          .filter((group) => group.chats.length > 0)
      : []

  const filteredProjectUnassigned =
    current && tab === 'project' && !activeProjectFilter
      ? current.unassigned.filter(matchesMainFilters)
      : []

  // Triage buckets (active unassigned chats + hidden archive)
  const unassignedActive = current
    ? current.unassigned.filter((chat) => !chat.hidden && matchesQuery(chat, lowered))
    : []
  const triageSuggested = unassignedActive.filter((chat) => chat.suggestions.length > 0)
  const triageOneOff = unassignedActive.filter(
    (chat) => chat.suggestions.length === 0 && chat.isOneOff
  )
  const triageOther = unassignedActive.filter(
    (chat) => chat.suggestions.length === 0 && !chat.isOneOff
  )
  const triageHidden = current
    ? hiddenChats.filter((chat) => matchesQuery(chat, lowered))
    : []
  const triageBadgeCount = current
    ? current.unassigned.filter(
        (chat) => !chat.hidden && (chat.suggestions.length > 0 || chat.isOneOff)
      ).length
    : 0

  const shouldFoldOneOff =
    tab === 'bot' && !onlyImportant && !lowered && !activeProjectFilter

  const slicedBotGroups = (() => {
    if (tab !== 'bot') return []
    let remaining = limit
    const out: { bot: string; total: number; primary: HistoryChat[]; oneOffs: HistoryChat[] }[] = []
    for (const group of botGroups) {
      if (remaining <= 0) break
      const primaryAll = shouldFoldOneOff
        ? group.chats.filter((chat) => !chat.isOneOff)
        : group.chats
      const oneOffAll = shouldFoldOneOff ? group.chats.filter((chat) => chat.isOneOff) : []
      const primary = primaryAll.slice(0, remaining)
      remaining -= primary.length
      const oneOffs = oneOffAll.slice(0, remaining)
      remaining -= oneOffs.length
      if (primary.length > 0 || oneOffs.length > 0) {
        out.push({ bot: group.bot, total: group.chats.length, primary, oneOffs })
      }
    }
    return out
  })()

  const visibleProjectUnassigned = filteredProjectUnassigned.slice(0, limit)
  const visibleTriageOther = triageOther.slice(0, limit)

  let visibleCount = 0
  let renderedCount = 0
  if (tab === 'bot') {
    visibleCount = filteredActive.length
    renderedCount = Math.min(filteredActive.length, limit)
  } else if (tab === 'project') {
    const assignedUnique = new Set(
      filteredProjectGroups.flatMap((group) => group.chats.map((chat) => chat.key))
    ).size
    visibleCount = assignedUnique + filteredProjectUnassigned.length
    renderedCount = assignedUnique + visibleProjectUnassigned.length
  } else {
    visibleCount = unassignedActive.length
    renderedCount = triageSuggested.length + triageOneOff.length + visibleTriageOther.length
  }

  const hasMore =
    tab === 'bot'
      ? renderedCount < visibleCount
      : tab === 'project'
        ? visibleProjectUnassigned.length < filteredProjectUnassigned.length
        : visibleTriageOther.length < triageOther.length

  const showSkeleton = !current && (isInitialLoading || isRefreshing)
  const reconcileBroken = Boolean(current && !current.ledger.reconciled)

  const changeTab = (next: TabId): void => {
    set(activeTab, next)
    set(visibleLimit, PAGE_SIZE)
  }

  const toggleImportant = (): void => {
    set(importantOnly, !onlyImportant)
    set(visibleLimit, PAGE_SIZE)
  }

  const toggleWorkspaceFocus = (): void => {
    if (!workspaceProject) return
    if (isFollowingWorkspace) {
      set(selectedProject, null)
    } else {
      set(selectedProject, workspaceProject)
      if (tab === 'triage') set(activeTab, 'project')
    }
    set(visibleLimit, PAGE_SIZE)
  }

  const batchAdoptAll = (): void => {
    const updates: HistoryUpdateMetaInput[] = triageSuggested.map((chat) => ({
      bot: chat.bot,
      chatId: chat.id,
      projects: normalizeProjects([...chat.projects, ...chat.suggestions])
    }))
    void runBatchUpdate(updates, '批量采纳建议')
  }

  const batchHideOneOffs = (): void => {
    const updates: HistoryUpdateMetaInput[] = triageOneOff.map((chat) => ({
      bot: chat.bot,
      chatId: chat.id,
      hidden: true
    }))
    void runBatchUpdate(updates, '批量隐藏短窗')
  }

  const emptyMainCopy = (): { title: string; description: string } => {
    if (lowered) {
      return { title: '没有匹配的聊天', description: '换个关键词，或清空搜索框查看全部。' }
    }
    if (activeProjectFilter) {
      return {
        title: `「${activeProjectFilter}」下暂无符合条件的聊天`,
        description: '取消「仅重要」或切换「全部项目」查看其他对话。'
      }
    }
    if (onlyImportant) {
      return {
        title: '还没有重要对话',
        description: '点星标置顶、贴项目标签或写备注标题即可收进重要列表。'
      }
    }
    if (current && current.failures.length > 0) {
      return { title: '没有成功拉取到聊天', description: '查看上方提示后重试刷新。' }
    }
    return { title: '还没有聊天记录', description: '点击右上角刷新重新读取。' }
  }

  const renderPinnedStrip = (scope: string) =>
    pinnedStripChats.length > 0 ? (
      <Collapsible
        key={`pinned-strip:${scope}`}
        title={`置顶速达（${pinnedStripChats.length}）`}
        defaultOpen
      >
        <Stack gap="xs">
          {pinnedStripChats.map((chat) => (
            <ChatRow
              key={`${chat.key}@pinned:${scope}`}
              chat={chat}
              projects={current?.projects ?? []}
              topProjects={topProjects}
              botAvatars={botAvatars}
              showBotBadge
              showProjectBadges
              showSuggestions={false}
              compact
              keySuffix={`@pinned:${scope}`}
            />
          ))}
        </Stack>
      </Collapsible>
    ) : null

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>项目历史</Heading>
          {current && (
            <Text size="xs" muted>{`共 ${activeChats.length} 条 · 已标 ${activeAssigned}`}</Text>
          )}
        </Row>
        <Row gap="xs" align="center">
          {tab !== 'triage' && (
            <Button
              key="filter:important"
              size="xs"
              icon="star"
              variant={onlyImportant ? 'solid' : 'ghost'}
              tone={onlyImportant ? 'accent' : 'neutral'}
              onPress={toggleImportant}
            >
              仅重要
            </Button>
          )}
          <IconButton
            key="refresh"
            size="sm"
            variant="ghost"
            icon="refresh"
            label={isRefreshing ? '刷新中…' : '刷新'}
            disabled={isRefreshing}
            onPress={() => void refresh()}
          />
        </Row>
      </Row>

      {reconcileBroken && (
        <Callout tone="danger" title="数据校验异常" icon="error">
          归类统计与读取结果不一致，请点击右上角刷新重新核对。
        </Callout>
      )}

      {current && current.failures.length > 0 && (
        <Callout tone="warning" title="部分读取失败" icon="warning">
          <Stack gap="xs">
            {current.failures.map((failure, index) => (
              <Text key={`failure:${index}`} size="sm">
                {`${failure.scope}：${failure.message}`}
              </Text>
            ))}
          </Stack>
        </Callout>
      )}

      {current && current.warnings.length > 0 && (
        <Callout tone="warning" title="提示" icon="info">
          <Stack gap="xs">
            {current.warnings.map((warning, index) => (
              <Text key={`warning:${index}`} size="sm">
                {warning}
              </Text>
            ))}
          </Stack>
        </Callout>
      )}

      {error && (
        <Callout tone="danger" title="刷新失败" icon="error">
          {error}
        </Callout>
      )}

      {bError && (
        <Callout tone="danger" title="批量操作失败" icon="error">
          {bError}
        </Callout>
      )}

      <Box direction="row" gap="xs" align="center">
        <Box grow minWidth={0}>
          <Input
            key="search"
            label="搜索"
            labelHidden
            type="search"
            placeholder="搜索标题、备注、Bot 或项目"
            value={rawQuery}
            onChange={(value) => {
              set(query, value)
              set(visibleLimit, PAGE_SIZE)
            }}
          />
        </Box>
        {tab !== 'triage' && usedProjectCounts.length > 0 && (
          <Box width="42%" shrink={false}>
            <Select
              key="projectFilter"
              label="项目筛选"
              labelHidden
              placeholder="全部项目"
              value={activeProjectFilter ?? ALL_PROJECTS_VALUE}
              options={projectFilterOptions}
              onChange={(value) => {
                set(selectedProject, value === ALL_PROJECTS_VALUE ? null : value)
                set(visibleLimit, PAGE_SIZE)
              }}
            />
          </Box>
        )}
      </Box>

      {workspaceProject && tab !== 'triage' && (
        <Box border="accent" radius="md" paddingX="sm" paddingY="xs" background="muted">
          <Box direction="row" justify="between" align="center" gap="xs">
            <Box direction="row" gap="xs" align="center" grow minWidth={0}>
              <Box shrink={false}>
                <Badge tone="accent">当前工作区</Badge>
              </Box>
              <Box grow minWidth={0}>
                <Text size="xs" weight="medium" truncate>
                  {workspaceProject}
                </Text>
              </Box>
            </Box>
            <Box shrink={false}>
              {workspaceHasChats ? (
                <Button
                  key="workspaceFocus"
                  size="xs"
                  variant={isFollowingWorkspace ? 'solid' : 'outline'}
                  tone="accent"
                  onPress={toggleWorkspaceFocus}
                >
                  {isFollowingWorkspace ? '取消聚焦' : '只看此项目'}
                </Button>
              ) : (
                <Text size="xs" muted>
                  暂无关联对话
                </Text>
              )}
            </Box>
          </Box>
        </Box>
      )}

      {showSkeleton && (
        <Box border="neutral" radius="md" padding="md" background="card">
          <Stack gap="sm">
            <Text size="sm" muted>
              正在加载项目历史…
            </Text>
            <Skeleton lines={2} label="正在加载项目历史" />
            <Skeleton shape="block" lines={2} />
          </Stack>
        </Box>
      )}

      {current && (
        <Tabs
          key="tabs"
          label="视图切换"
          value={tab}
          onChange={(value) => changeTab(value as TabId)}
        >
          <Tab value="bot" label="按 Bot" icon="bot">
            <Stack gap="sm">
              {renderPinnedStrip('bot')}
              {visibleCount === 0 && (
                <EmptyState
                  title={emptyMainCopy().title}
                  description={emptyMainCopy().description}
                  icon="search"
                />
              )}
              {slicedBotGroups.map((group) => {
                const groupKey = `bot:${group.bot}`
                const isCollapsed = Boolean(collapsedMap[groupKey])
                return (
                  <Stack key={groupKey} gap="xs">
                    <Box
                      direction="row"
                      justify="between"
                      align="center"
                      gap="xs"
                      paddingX="xs"
                      paddingY="xs"
                      radius="md"
                      background="muted"
                    >
                      <Box direction="row" gap="xs" align="center" grow minWidth={0}>
                        <BotAvatar bot={group.bot} avatars={botAvatars} size={20} />
                        <Box grow minWidth={0}>
                          <Text weight="semibold" size="sm" truncate>
                            {`${group.bot}（${group.total}）`}
                          </Text>
                        </Box>
                      </Box>
                      <Box shrink={false}>
                        <IconButton
                          key={`toggle:${groupKey}`}
                          icon={isCollapsed ? 'expand' : 'collapse'}
                          size="xs"
                          variant="ghost"
                          label={isCollapsed ? `展开 ${group.bot}` : `收起 ${group.bot}`}
                          onPress={() => toggleGroupCollapsed(groupKey)}
                        />
                      </Box>
                    </Box>
                    {!isCollapsed && (
                      <Stack gap="xs">
                        {group.primary.map((chat) => (
                          <ChatRow
                            key={chat.key}
                            chat={chat}
                            projects={current.projects}
                            topProjects={topProjects}
                            botAvatars={botAvatars}
                            showBotBadge={false}
                            showProjectBadges
                            showSuggestions
                          />
                        ))}
                        {group.oneOffs.length > 0 && (
                          <Collapsible
                            key={`bot-oneoff:${group.bot}`}
                            title={`自动化 / 一次性短窗（${group.oneOffs.length}）`}
                            defaultOpen={false}
                          >
                            <Stack gap="xs">
                              {group.oneOffs.map((chat) => (
                                <ChatRow
                                  key={chat.key}
                                  chat={chat}
                                  projects={current.projects}
                                  topProjects={topProjects}
                                  botAvatars={botAvatars}
                                  showBotBadge={false}
                                  showProjectBadges
                                  showSuggestions
                                />
                              ))}
                            </Stack>
                          </Collapsible>
                        )}
                      </Stack>
                    )}
                  </Stack>
                )
              })}
            </Stack>
          </Tab>

          <Tab value="project" label="按项目" icon="folder">
            <Stack gap="sm">
              {renderPinnedStrip('project')}
              {visibleCount === 0 && (
                <EmptyState
                  title={emptyMainCopy().title}
                  description={emptyMainCopy().description}
                  icon="search"
                />
              )}
              {filteredProjectGroups.map((group) => {
                const groupKey = `group:${group.project}`
                const isCollapsed = Boolean(collapsedMap[groupKey])
                const groupBots = [...new Set(group.chats.map((chat) => chat.bot))]
                const botSummary = formatBotSummary(group.chats)
                return (
                  <Stack key={groupKey} gap="xs">
                    <Box
                      direction="row"
                      justify="between"
                      align="center"
                      gap="xs"
                      paddingX="xs"
                      paddingY="xs"
                      radius="md"
                      background="muted"
                    >
                      <Box grow minWidth={0}>
                        <Text weight="semibold" size="sm" truncate>
                          {botSummary
                            ? `${group.project}（${group.chats.length} · ${botSummary}）`
                            : `${group.project}（${group.chats.length}）`}
                        </Text>
                      </Box>
                      <Box direction="row" gap="xs" align="center" shrink={false}>
                        {groupBots.slice(0, 3).map((bot) => (
                          <BotAvatar key={`pavatar:${group.project}:${bot}`} bot={bot} avatars={botAvatars} size={18} />
                        ))}
                        <IconButton
                          key={`toggle:${groupKey}`}
                          icon={isCollapsed ? 'expand' : 'collapse'}
                          size="xs"
                          variant="ghost"
                          label={isCollapsed ? `展开 ${group.project}` : `收起 ${group.project}`}
                          onPress={() => toggleGroupCollapsed(groupKey)}
                        />
                      </Box>
                    </Box>
                    {!isCollapsed && (
                      <Stack gap="xs">
                        {group.chats.map((chat) => {
                          const keySuffix =
                            chat.projects.length > 1 && chat.projects[0] !== group.project
                              ? `@${group.project}`
                              : ''
                          return (
                            <ChatRow
                              key={`${chat.key}${keySuffix}`}
                              chat={chat}
                              projects={current.projects}
                              topProjects={topProjects}
                              botAvatars={botAvatars}
                              showBotBadge
                              showProjectBadges={chat.projects.length > 1}
                              showSuggestions={false}
                              keySuffix={keySuffix}
                            />
                          )
                        })}
                      </Stack>
                    )}
                  </Stack>
                )
              })}
              {visibleProjectUnassigned.length > 0 && (
                <Collapsible
                  key="group:unassigned"
                  title={`未归类（${filteredProjectUnassigned.length}）`}
                  defaultOpen
                >
                  <Stack gap="xs">
                    {visibleProjectUnassigned.map((chat) => (
                      <ChatRow
                        key={chat.key}
                        chat={chat}
                        projects={current.projects}
                        topProjects={topProjects}
                        botAvatars={botAvatars}
                        showBotBadge
                        showProjectBadges={false}
                        showSuggestions
                      />
                    ))}
                  </Stack>
                </Collapsible>
              )}
            </Stack>
          </Tab>

          <Tab
            value="triage"
            label={triageBadgeCount > 0 ? `整理 (${triageBadgeCount})` : '整理'}
            icon="filter"
          >
            <Stack gap="sm">
              {triageSuggested.length === 0 &&
                triageOneOff.length === 0 &&
                triageOther.length === 0 &&
                triageHidden.length === 0 && (
                  <EmptyState
                    title={lowered ? '没有匹配的待整理聊天' : '全部整理完毕'}
                    description={
                      lowered
                        ? '换个关键词，或清空搜索框查看全部。'
                        : '所有活跃对话都已归类或清理干净。'
                    }
                    icon="check"
                  />
                )}

              {triageSuggested.length > 0 && (
                <Collapsible
                  key="triage:suggested"
                  title={`有自动建议（${triageSuggested.length}）`}
                  defaultOpen
                >
                  <Stack gap="xs">
                    <Row justify="end">
                      <Button
                        key="batch:adopt"
                        size="xs"
                        tone="accent"
                        icon="check"
                        disabled={isBatchBusy}
                        onPress={batchAdoptAll}
                      >
                        {`一键全部采纳（${triageSuggested.length}）`}
                      </Button>
                    </Row>
                    {triageSuggested.map((chat) => (
                      <ChatRow
                        key={chat.key}
                        chat={chat}
                        projects={current.projects}
                        topProjects={topProjects}
                        botAvatars={botAvatars}
                        showBotBadge
                        showProjectBadges={false}
                        showSuggestions
                      />
                    ))}
                  </Stack>
                </Collapsible>
              )}

              {triageOneOff.length > 0 && (
                <Collapsible
                  key="triage:oneoff"
                  title={`自动化 / 一次性短窗（${triageOneOff.length}）`}
                  defaultOpen
                >
                  <Stack gap="xs">
                    <Row justify="end">
                      <Button
                        key="batch:hide-oneoff"
                        size="xs"
                        variant="outline"
                        disabled={isBatchBusy}
                        onPress={batchHideOneOffs}
                      >
                        {`一键隐藏短窗（${triageOneOff.length}）`}
                      </Button>
                    </Row>
                    {triageOneOff.map((chat) => (
                      <ChatRow
                        key={chat.key}
                        chat={chat}
                        projects={current.projects}
                        topProjects={topProjects}
                        botAvatars={botAvatars}
                        showBotBadge
                        showProjectBadges={false}
                        showSuggestions
                      />
                    ))}
                  </Stack>
                </Collapsible>
              )}

              {visibleTriageOther.length > 0 && (
                <Collapsible
                  key="triage:other"
                  title={`其他未归类（${triageOther.length}）`}
                  defaultOpen
                >
                  <Stack gap="xs">
                    {visibleTriageOther.map((chat) => (
                      <ChatRow
                        key={chat.key}
                        chat={chat}
                        projects={current.projects}
                        topProjects={topProjects}
                        botAvatars={botAvatars}
                        showBotBadge
                        showProjectBadges={false}
                        showSuggestions
                      />
                    ))}
                  </Stack>
                </Collapsible>
              )}

              {triageHidden.length > 0 && (
                <Collapsible
                  key="triage:hidden"
                  title={`已隐藏（${triageHidden.length}）`}
                  defaultOpen={false}
                >
                  <Stack gap="xs">
                    {triageHidden.map((chat) => (
                      <ChatRow
                        key={chat.key}
                        chat={chat}
                        projects={current.projects}
                        topProjects={topProjects}
                        botAvatars={botAvatars}
                        showBotBadge
                        showProjectBadges
                        showSuggestions={false}
                      />
                    ))}
                  </Stack>
                </Collapsible>
              )}
            </Stack>
          </Tab>
        </Tabs>
      )}

      {current && visibleCount > 0 && (
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted>{`已显示 ${renderedCount} / ${visibleCount} 条`}</Text>
          {hasMore && (
            <Button
              key="more"
              size="sm"
              variant="outline"
              onPress={() => update(visibleLimit, (currentLimit) => currentLimit + PAGE_SIZE)}
            >
              显示更多
            </Button>
          )}
        </Row>
      )}
    </Stack>
  )
}
