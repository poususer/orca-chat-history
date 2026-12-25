import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import {
  applyChatMeta,
  buildSnapshot,
  emptyMap,
  jointKey,
  normalizeProjects,
  summarizeSnapshotForCache,
  withAssignment,
  type AssignResult,
  type BatchUpdateItem,
  type BatchUpdateResult,
  type CliBot,
  type CliRepo,
  type ClearResult,
  type FocusedWorkspaceContext,
  type HistoryAssignInput,
  type HistoryBatchUpdateInput,
  type HistoryClearInput,
  type HistoryOpenInput,
  type HistorySnapshot,
  type HistoryUpdateMetaInput,
  type MetaResult,
  type OpenResult,
  type RawChat,
  type SnapshotCacheFile
} from './core.ts'

let view: TestPanel | undefined

afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const bots: CliBot[] = [
  { name: '梅丽', self: true },
  { name: '基米氖', self: false },
  { name: '爱夏', self: false },
  { name: '贝蒂', self: false }
]
const repos: CliRepo[] = [
  { path: 'C:/agent_project/gem-trade-workspace/gem-trade', displayName: 'gem-trade' },
  { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' },
  { path: 'C:/agent_project/roxy-rag', displayName: 'roxy-rag' },
  { path: 'C:\\Users\\Windows', displayName: '~' }
]

function chat(id: string, over: Partial<RawChat> = {}): RawChat {
  return {
    id,
    title: null,
    lastActivityAt: 1000,
    lastAsked: null,
    lastSaid: null,
    home: false,
    self: false,
    closed: false,
    reason: null,
    ...over
  }
}

function fixture(): HistorySnapshot {
  return buildSnapshot({
    now: 1797523500000,
    bots,
    repos,
    map: {
      version: 1,
      chats: {
        梅丽: {
          'chat-xmap': {
            project: 'XMapSeek',
            projects: ['XMapSeek', 'gem-trade'],
            updatedAt: 3
          }
        },
        基米氖: {
          'chat-gem-1': { project: 'gem-trade', projects: ['gem-trade'], updatedAt: 1 },
          'chat-gem-2': { project: 'gem-trade', projects: ['gem-trade'], updatedAt: 2 }
        }
      }
    },
    repoBindings: { byChatId: {}, conflicts: [] },
    fetched: [
      {
        bot: '梅丽',
        chats: [
          chat('chat-xmap', {
            title: 'XMapSeek 设计评审',
            lastActivityAt: 2500,
            lastAsked: '看一下 XMapSeek 时间线',
            lastSaid: '已整理好方案',
            closed: true
          }),
          chat('chat-auto', {
            title: '收件箱素材评估 run 1',
            lastActivityAt: 2400,
            lastAsked: '只读评估收件箱素材'
          })
        ]
      },
      {
        bot: '基米氖',
        chats: [
          chat('chat-gem-1', {
            lastActivityAt: 3000,
            lastAsked: '璀璨宝石房间码修复'
          }),
          chat('chat-gem-2', {
            title: 'Home',
            home: true,
            lastActivityAt: 2000,
            lastAsked: 'gem-trade 清场',
            lastSaid: '本地服务已起好',
            closed: true
          })
        ]
      },
      {
        bot: '爱夏',
        chats: [
          chat('chat-home', {
            title: 'Home',
            home: true,
            lastActivityAt: 1500,
            lastAsked: 'roxy-rag 增量缓存怎么验证'
          }),
          chat('chat-multi-sug', {
            title: '跨项目排查',
            lastActivityAt: 950,
            lastAsked: '同时改了 roxy-rag 和 XMapSeek'
          }),
          chat('chat-none', { lastActivityAt: 900 })
        ]
      },
      { bot: '贝蒂', chats: [chat('chat-work', { title: '日常记录', lastActivityAt: 500 })] }
    ],
    failures: [],
    warnings: []
  })
}

function richFixture(): HistorySnapshot {
  return applyChatMeta(
    applyChatMeta(
      fixture(),
      jointKey('基米氖', 'chat-gem-2'),
      { label: '璀璨宝石 · V2-V4 主线' }
    ),
    jointKey('爱夏', 'chat-home'),
    { hidden: true }
  )
}

function emptySnapshot(): HistorySnapshot {
  return buildSnapshot({
    now: 1,
    bots: [],
    repos: [],
    map: { version: 1, chats: {} },
    repoBindings: { byChatId: {}, conflicts: [] },
    fetched: [],
    failures: [],
    warnings: []
  })
}

type MetaState = {
  project: string | null
  projects: string[]
  label: string | null
  hidden: boolean
  pinned: boolean
}

function metaStateOf(snapshot: HistorySnapshot): Record<string, MetaState> {
  const state: Record<string, MetaState> = {}
  for (const chatItem of snapshot.chats) {
    state[chatItem.key] = {
      project: chatItem.project,
      projects: [...chatItem.projects],
      label: chatItem.label ?? null,
      hidden: chatItem.hidden === true,
      pinned: chatItem.pinned === true
    }
  }
  return state
}

type Recorder = {
  cacheReads: number
  cached: SnapshotCacheFile | null
  snapshots: number
  opens: HistoryOpenInput[]
  assigns: HistoryAssignInput[]
  clears: HistoryClearInput[]
  metas: HistoryUpdateMetaInput[]
  batches: HistoryBatchUpdateInput[]
  openResult: OpenResult
  assignResult: AssignResult | ((input: HistoryAssignInput) => AssignResult)
  clearResult: ClearResult | ((input: HistoryClearInput) => ClearResult)
  metaResult: MetaResult | null
  batchResult: BatchUpdateResult | null
  metaState: Record<string, MetaState>
  snapshot: HistorySnapshot
  snapshotHandler?: () => HistorySnapshot | Promise<HistorySnapshot>
  workspaceContext: FocusedWorkspaceContext | null
  capabilities?: readonly string[]
}

function recorder(snapshot = fixture()): Recorder {
  return {
    cacheReads: 0,
    cached: null,
    snapshots: 0,
    opens: [],
    assigns: [],
    clears: [],
    metas: [],
    batches: [],
    openResult: { ok: true },
    assignResult: (input) => ({
      ok: true,
      key: jointKey(input.bot, input.chatId),
      project: input.project,
      projects: [input.project],
      updatedAt: 1
    }),
    clearResult: (input) => ({
      ok: true,
      key: jointKey(input.bot, input.chatId),
      updatedAt: 1
    }),
    metaResult: null,
    batchResult: null,
    metaState: metaStateOf(snapshot),
    snapshot,
    workspaceContext: null
  }
}

function applyRecMeta(rec: Recorder, input: HistoryUpdateMetaInput): BatchUpdateItem {
  const key = jointKey(input.bot, input.chatId)
  const previous = rec.metaState[key] ?? {
    project: null,
    projects: [],
    label: null,
    hidden: false,
    pinned: false
  }
  let projects = previous.projects
  if (input.projects !== undefined) projects = normalizeProjects(input.projects)
  else if (input.project !== undefined) {
    projects = input.project ? normalizeProjects([input.project]) : []
  }
  const next: MetaState = {
    project: projects[0] ?? null,
    projects,
    label:
      input.label !== undefined
        ? input.label
          ? input.label.replace(/\s+/g, ' ').trim() || null
          : null
        : previous.label,
    hidden: input.hidden !== undefined ? input.hidden : previous.hidden,
    pinned: input.pinned !== undefined ? input.pinned : previous.pinned
  }
  rec.metaState[key] = next
  return { key, ...next, dismissedSuggestions: [] }
}

function hostFor(rec: Recorder) {
  return mockHost({
    ...(rec.capabilities !== undefined ? { capabilities: rec.capabilities } : {}),
    results: {
      'workspace.readContext': () => rec.workspaceContext
    },
    requests: {
      'history.cached': () => {
        rec.cacheReads += 1
        return rec.cached
      },
      'history.snapshot': () => {
        rec.snapshots += 1
        return rec.snapshotHandler ? rec.snapshotHandler() : rec.snapshot
      },
      'history.open': (input) => {
        rec.opens.push(input)
        return rec.openResult
      },
      'history.assign': (input) => {
        rec.assigns.push(input)
        const result =
          typeof rec.assignResult === 'function' ? rec.assignResult(input) : rec.assignResult
        if (result.ok) {
          const key = jointKey(input.bot, input.chatId)
          const previous = rec.metaState[key] ?? {
            project: null,
            projects: [],
            label: null,
            hidden: false,
            pinned: false
          }
          rec.metaState[key] = { ...previous, project: result.project, projects: result.projects }
        }
        return result
      },
      'history.clear': (input) => {
        rec.clears.push(input)
        const result =
          typeof rec.clearResult === 'function' ? rec.clearResult(input) : rec.clearResult
        if (result.ok) {
          const key = jointKey(input.bot, input.chatId)
          const previous = rec.metaState[key] ?? {
            project: null,
            projects: [],
            label: null,
            hidden: false,
            pinned: false
          }
          rec.metaState[key] = { ...previous, project: null, projects: [] }
        }
        return result
      },
      'history.updateMeta': (input) => {
        rec.metas.push(input)
        if (rec.metaResult) return rec.metaResult
        const saved = applyRecMeta(rec, input)
        return { ok: true, ...saved, updatedAt: 1 }
      },
      'history.batchUpdate': (input) => {
        rec.batches.push(input)
        if (rec.batchResult) return rec.batchResult
        const updated = input.updates.map((item) => applyRecMeta(rec, item))
        return { ok: true, updated, updatedAt: 1 }
      }
    }
  })
}

function bigSnapshot(count: number): HistorySnapshot {
  return buildSnapshot({
    now: 1797523500000,
    bots: [bots[0]],
    repos: [],
    map: { version: 1, chats: {} },
    repoBindings: { byChatId: {}, conflicts: [] },
    fetched: [
      {
        bot: '梅丽',
        chats: Array.from({ length: count }, (_, index) =>
          chat(`big-${index}`, { title: `聊天 ${index}`, lastActivityAt: 1000 + index })
        )
      }
    ],
    failures: [],
    warnings: []
  })
}

test('defaults to Bot tab, hides noisy active badges, folds one-offs and switches to Project tab with Bot summary', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })

  assert.ok(view.find({ text: '共 8 条 · 已标 3' }), 'compact unique top stats')
  assert.equal(view.find({ text: '活跃' }), null, 'active badge omitted to reduce visual noise')
  assert.ok(view.find({ text: '已关闭' }), 'closed badge shown for closed chats')
  assert.ok(view.find({ text: /基米氖（2）/ }), 'Bot group rendered by default')
  assert.ok(view.find({ text: /自动化 \/ 一次性短窗（1）/ }), 'one-off automation chat folded inside Bot group')

  // Clicking a project tag on a card filters to that project
  const xmapKey = jointKey('梅丽', 'chat-xmap')
  await view.press({ testId: `tag:${xmapKey}:XMapSeek` })
  assert.ok(view.find({ text: /梅丽（1）/ }))
  assert.equal(view.find({ text: /基米氖（/ }), null)

  // Clear filter via Select
  await view.select({ testId: 'projectFilter' }, '__all__')
  assert.ok(view.find({ text: /基米氖（2）/ }))

  // Switch to Project tab: multi-tagged chat appears in BOTH groups with Bot summary & zero refusals
  await view.select({ testId: 'tabs' }, 'project')
  assert.ok(view.find({ text: /gem-trade（3 · 基米氖、梅丽）/ }), 'project header shows associated bots')
  assert.ok(view.find({ text: /XMapSeek（1 · 梅丽）/ }))
  assert.ok(view.find({ text: /未归类（5）/ }))
  assert.equal(view.persisted.plugin['project-history:tab'], 'project', 'selected tab persists')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('workspace context sync highlights focused project and updates on workspace.changed', async () => {
  const rec = recorder()
  rec.workspaceContext = {
    workspaceId: 'ws-1',
    branch: 'main',
    displayName: 'gem-trade',
    terminals: []
  }
  view = await mount(panel, { host: hostFor(rec) })

  assert.deepEqual(view.refusals, [])
  assert.ok(view.find({ text: '当前工作区' }))
  assert.ok(view.find({ testId: 'workspaceFocus' }))

  await view.press({ testId: 'workspaceFocus' })
  assert.ok(view.find({ text: '取消聚焦' }))
  assert.ok(view.find({ text: /基米氖（2）/ }))
  assert.equal(view.find({ text: /爱夏（/ }), null)

  // Live workspace switch updates contextual strip
  await view.emit('workspace.changed', {
    context: { workspaceId: 'ws-2', branch: 'main', displayName: 'XMapSeek', terminals: [] }
  })
  assert.ok(view.find({ text: '只看此项目' }))
  await view.press({ testId: 'workspaceFocus' })
  assert.ok(view.find({ text: /梅丽（1）/ }))
  assert.equal(view.find({ text: /基米氖（/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('pins a chat into top Pinned strip and persists important-only filter', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })
  const workKey = jointKey('贝蒂', 'chat-work')

  assert.equal(view.find({ text: /置顶速达/ }), null, 'no pinned strip when nothing is pinned')
  await view.press({ testId: `pin:${workKey}` })
  assert.equal(rec.metas.length, 1)
  assert.equal(rec.metas[0].pinned, true)
  assert.ok(view.find({ text: /置顶速达（1）/ }), 'pinned strip appears immediately at top')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])

  await view.press({ testId: 'filter:important' })
  assert.equal(view.persisted.plugin['project-history:important'], true)
  assert.ok(view.find({ text: '日常记录' }), 'pinned chat stays in important filter')
  assert.equal(view.find({ text: '聊天 chat-non' }), null, 'untagged non-home chat excluded')
  assert.deepEqual(view.errors, [])
})

test('restores persisted tab preference on mount', async () => {
  const rec = recorder()
  view = await mount(panel, {
    host: hostFor(rec),
    persisted: { plugin: { 'project-history:tab': 'project' } }
  })
  assert.ok(view.find({ text: /gem-trade（3/ }), 'starts directly on persisted project tab')
  assert.deepEqual(view.errors, [])
})

test('manages multi-project tags with 1-click toggle chips, manual tag, label and clear', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })
  const key = jointKey('贝蒂', 'chat-work')

  await view.press({ testId: `manage:${key}` })
  await view.press({ testId: `chip:${key}:XMapSeek` })
  await view.type({ testId: `manual:${key}` }, '自定义项目')
  await view.press({ testId: `addtag:${key}` })
  await view.type({ testId: `label:${key}` }, '贝蒂主窗 · 跨项目')
  await view.press({ testId: `save:${key}` })

  assert.equal(rec.metas.length, 1)
  assert.deepEqual(rec.metas[0].projects, ['XMapSeek', '自定义项目'])
  assert.equal(rec.metas[0].label, '贝蒂主窗 · 跨项目')
  assert.ok(view.find({ text: '贝蒂主窗 · 跨项目' }))
  assert.ok(view.find({ text: '共 8 条 · 已标 4' }))
  assert.equal(view.find({ testId: `save:${key}` }), null, 'drawer collapses after save')

  // Toggle XMapSeek off via 1-click chip
  await view.press({ testId: `manage:${key}` })
  await view.press({ testId: `chip:${key}:XMapSeek` })
  await view.press({ testId: `save:${key}` })
  assert.deepEqual(rec.metas[1].projects, ['自定义项目'])

  // Clear all tags
  await view.press({ testId: `manage:${key}` })
  await view.press({ testId: `clear:${key}` })
  assert.deepEqual(rec.clears, [{ bot: '贝蒂', chatId: 'chat-work' }])
  assert.ok(view.find({ text: '共 8 条 · 已标 3' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('triage tab supports batch adopt suggestions, batch hide one-offs and restoring hidden chats', async () => {
  const rec = recorder(richFixture())
  view = await mount(panel, { host: hostFor(rec) })

  await view.select({ testId: 'tabs' }, 'triage')
  assert.ok(view.find({ text: /有自动建议（1）/ }))
  assert.ok(view.find({ text: /自动化 \/ 一次性短窗（1）/ }))
  assert.ok(view.find({ text: /已隐藏（1）/ }))

  await view.press({ testId: 'batch:adopt' })
  assert.equal(rec.batches.length, 1)
  assert.deepEqual(rec.batches[0].updates[0].projects, ['roxy-rag', 'XMapSeek'])
  assert.ok(view.find({ text: '共 7 条 · 已标 4' }))

  await view.press({ testId: 'batch:hide-oneoff' })
  assert.equal(rec.batches.length, 2)
  assert.equal(rec.batches[1].updates[0].hidden, true)
  assert.ok(view.find({ text: '共 6 条 · 已标 4' }))
  assert.ok(view.find({ text: /已隐藏（2）/ }))

  // Expand hidden archive and restore
  await view.toggle({ testId: 'triage:hidden' })
  const hiddenKey = jointKey('爱夏', 'chat-home')
  await view.press({ testId: `restore:${hiddenKey}` })
  assert.ok(view.find({ text: /已隐藏（1）/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('adopting a suggestion appends the tag without overwriting existing tags', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })
  const key = jointKey('爱夏', 'chat-multi-sug')

  await view.press({ testId: `adopt:${key}:roxy-rag` })
  assert.deepEqual(rec.metas[0].projects, ['roxy-rag'])
  await view.press({ testId: `adopt:${key}:XMapSeek` })
  assert.deepEqual(rec.metas[1].projects, ['roxy-rag', 'XMapSeek'])
  assert.ok(view.find({ text: '共 8 条 · 已标 4' }))
  assert.deepEqual(view.errors, [])
})

test('search unfolds matching one-off chats and clears cleanly', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })

  await view.type({ label: '搜索' }, '收件箱素材评估')
  assert.ok(view.find({ text: '收件箱素材评估 run 1' }))
  assert.equal(view.find({ text: /自动化 \/ 一次性短窗/ }), null)

  await view.type({ label: '搜索' }, '', { replace: true })
  assert.ok(view.find({ text: /自动化 \/ 一次性短窗（1）/ }))
  assert.deepEqual(view.errors, [])
})

test('paints a loading skeleton before any cached or live data exists', async () => {
  view = await mount(panel.default)
  assert.ok(view.find({ text: '正在加载项目历史…' }))
  assert.equal(view.find({ text: /共 / }), null)
  assert.deepEqual(view.errors, [])
})

test('replaces a cached summary with the live snapshot and keeps cache on refresh failure', async () => {
  const rec = recorder()
  rec.cached = summarizeSnapshotForCache(fixture(), 1797523500000)
  const updated = fixture()
  const target = updated.chats.find((item) => item.id === 'chat-xmap')
  assert.ok(target)
  if (target) target.displayTitle = '后台刷新完成后的标题'
  rec.snapshot = updated

  view = await mount(panel, { host: hostFor(rec) })
  assert.ok(view.find({ text: '后台刷新完成后的标题' }))
  assert.equal(rec.cacheReads, 1)
  assert.equal(rec.snapshots, 1)
  await view.unmount()
  view = undefined

  const failing = recorder()
  failing.cached = summarizeSnapshotForCache(fixture(), 1797523500000)
  failing.snapshotHandler = () => {
    throw new Error('orca 暂时不可用')
  }
  view = await mount(panel, { host: hostFor(failing) })
  assert.ok(view.find({ text: 'XMapSeek 设计评审' }))
  assert.ok(view.find({ text: /orca 暂时不可用/ }))
  assert.deepEqual(view.errors, [])
})

test('opens a chat with bot and chat id and shows real failures inline', async () => {
  const rec = recorder()
  view = await mount(panel, { host: hostFor(rec) })
  const xmapKey = jointKey('梅丽', 'chat-xmap')
  const gemKey = jointKey('基米氖', 'chat-gem-1')

  await view.press({ testId: `open:${xmapKey}` })
  assert.deepEqual(rec.opens[0], { bot: '梅丽', chatId: 'chat-xmap' })
  assert.equal(view.find({ text: /打开失败/ }), null)

  rec.openResult = { ok: false, error: 'CLI 打不开该已关闭聊天', code: 'cli_failed' }
  await view.press({ testId: `open:${gemKey}` })
  assert.ok(view.find({ text: '打开失败：CLI 打不开该已关闭聊天' }))
  assert.deepEqual(view.errors, [])
})

test('limits rendered chat rows and reveals the rest on demand', async () => {
  const rec = recorder(bigSnapshot(31))
  view = await mount(panel, { host: hostFor(rec) })

  const openRows = () =>
    view!.findAll({ type: 'IconButton' }).filter((element) => element.key?.startsWith('open:')).length
  assert.equal(openRows(), 20)
  assert.ok(view.find({ text: '已显示 20 / 31 条' }))

  await view.press({ testId: 'more' })
  assert.equal(openRows(), 31)
  assert.equal(view.find({ testId: 'more' }), null)
  assert.deepEqual(view.errors, [])
})

test('shows prominent alerts only for failures or reconciliation anomalies and empty states cleanly', async () => {
  const base = fixture()
  const rec = recorder({ ...base, ledger: { ...base.ledger, reconciled: false } })
  view = await mount(panel, { host: hostFor(rec) })
  assert.ok(view.find({ text: /归类统计与读取结果不一致/ }))
  await view.unmount()
  view = undefined

  const emptyRec = recorder(emptySnapshot())
  view = await mount(panel, { host: hostFor(emptyRec) })
  assert.ok(view.find({ text: '共 0 条 · 已标 0' }))
  assert.ok(view.find({ label: '还没有聊天记录' }))
  await view.type({ label: '搜索' }, 'zzz')
  assert.ok(view.find({ label: '没有匹配的聊天' }))
  assert.deepEqual(view.errors, [])
})

test('project tab renders all assigned groups without dropping rows on pagination', async () => {
  let map = emptyMap()
  const chats: RawChat[] = []
  for (let index = 0; index < 13; index += 1) {
    chats.push(chat(`a-${index}`, { lastActivityAt: 1000 + index }))
    map = withAssignment(map, '梅丽', `a-${index}`, 'Alpha', index)
  }
  for (let index = 0; index < 12; index += 1) {
    chats.push(chat(`b-${index}`, { lastActivityAt: 2000 + index }))
    map = withAssignment(map, '梅丽', `b-${index}`, 'Beta', 100 + index)
  }
  for (let index = 0; index < 30; index += 1) {
    chats.push(chat(`u-${index}`, { lastActivityAt: 500 + index }))
  }
  const snapshot = buildSnapshot({
    now: 1797523500000,
    bots: [bots[0]],
    repos: [],
    map,
    repoBindings: { byChatId: {}, conflicts: [] },
    fetched: [{ bot: '梅丽', chats }],
    failures: [],
    warnings: []
  })
  const rec = recorder(snapshot)
  view = await mount(panel, { host: hostFor(rec) })
  await view.select({ testId: 'tabs' }, 'project')
  assert.ok(view.find({ text: /Alpha（13 · 梅丽）/ }))
  assert.ok(view.find({ text: /Beta（12 · 梅丽）/ }))
  assert.ok(view.find({ text: /未归类（30）/ }))
  const openRows = () =>
    view!.findAll({ type: 'IconButton' }).filter((element) => element.key?.startsWith('open:')).length
  assert.equal(openRows(), 13 + 12 + 20)
  await view.press({ testId: 'more' })
  assert.equal(openRows(), 55)
  assert.deepEqual(view.errors, [])
})
