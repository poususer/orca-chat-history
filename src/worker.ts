import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, open as openFile, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  AI_CONTEXT_ALL,
  AI_ENGINE_MODES,
  AiRunError,
  applyAiSettingsPatch,
  detectAiClis,
  listAvailableAiModels,
  loadAiSettings,
  normalizeContextTurns,
  parseCodebuddyJsonResult,
  runConfiguredAi,
  saveAiSettings,
  toPublicAiSettings,
  type AiEngineMode,
  type AiSettingsPatch,
  type AiSettingsUpdateResult,
  type CliAvailability,
  type ListAiModelsInput,
  type ListAiModelsResult,
  type PublicAiSettings,
  type StoredAiSettings
} from './ai.ts'
export { parseCodebuddyJsonResult } from './ai.ts'
import {
  aiLabelSystemPromptFor,
  ALL_CONTEXT_BATCH_ITEM_CHAR_BUDGET,
  ALL_CONTEXT_SINGLE_CHAR_BUDGET,
  buildBatchLabelsPrompt,
  buildSingleLabelPrompt,
  buildSnapshot,
  chunkBatchLabelCandidates,
  clipText,
  collectMapProjectNames,
  collectRepoBindings,
  computeLiveStatus,
  defaultPanelUiState,
  emptyMap,
  extractJournalMessageText,
  extractLabelContext,
  fallbackLabelForChat,
  fitSnapshotToIpcBudget,
  isLowSignalSnippet,
  isRecord,
  jointKey,
  mapWithConcurrency,
  MAX_BATCH_LABEL_CHATS,
  MAX_BATCH_UPDATES,
  MAX_PROJECTS_PER_CHAT,
  normalizeLabel,
  normalizeProjectName,
  normalizeProjects,
  parseBatchLabelsOutput,
  parseBotList,
  parseChatList,
  parseProjectChatMapText,
  parseSnapshotCache,
  parseRepoList,
  PROJECT_NAME_MAX,
  sampleConversationIndices,
  sanitizeGeneratedLabel,
  serializeMap,
  summarizeSnapshotForCache,
  withAssignment,
  withCreatedProject,
  withDeletedProject,
  withIgnoredProject,
  withMeta,
  withMetaBatch,
  withProjectMembership,
  withRenamedProject,
  HistoryFormatError,
  type AssignResult,
  type BatchGenerateLabelsResult,
  type BatchUpdateItem,
  type BatchUpdateResult,
  type BotAvatarResult,
  type CancelAiNamingResult,
  type ChatExcerpt,
  type ChatMetaPatch,
  type ClearResult,
  type CliBot,
  type CliRepo,
  type CreateProjectResult,
  type DeleteProjectResult,
  type FontScale,
  type GenerateLabelChatInput,
  type GenerateLabelResult,
  type GeneratedLabelItem,
  type HistoryAssignInput,
  type HistoryBatchGenerateLabelsInput,
  type HistoryBatchUpdateInput,
  type HistoryBotAvatarInput,
  type HistoryCancelAiNamingInput,
  type HistoryClearInput,
  type HistoryCreateProjectInput,
  type HistoryDeleteProjectInput,
  type HistoryGenerateLabelInput,
  type HistoryOpenInput,
  type HistoryRenameProjectInput,
  type HistorySetProjectChatsInput,
  type HistorySetProjectIgnoredInput,
  type HistorySnapshot,
  type HistoryUpdateMetaInput,
  type JumpTrailItem,
  type LiveStatusSnapshot,
  type MetaResult,
  type OpenResult,
  type PanelTabId,
  type PanelUiState,
  type PanelUiStatePatch,
  type ProjectChatMap,
  type ProjectChatRef,
  type RawChat,
  type RenameProjectResult,
  type SetProjectChatsResult,
  type SetProjectIgnoredResult,
  type SnapshotCacheFile,
  type SnapshotFailure,
  type WorkspaceAgentInput,
  type WorkspaceStatusInput
} from './core.ts'

const MAP_RELATIVE = ['.orca', 'project-chat-map.json']
const CACHE_RELATIVE = ['.orca', 'project-chat-cache.json']
const BOTS_RELATIVE = ['.orca', 'bots']
const MAX_AVATAR_BYTES = 8 * 1024 * 1024
const INLINE_AVATAR_MAX_BYTES = 16 * 1024
const INLINE_AVATARS_TOTAL_CAP = 96 * 1024
const DEFAULT_AVATAR_CHUNK_BYTES = 420 * 1024
const MAX_AVATAR_CHUNK_BYTES = 420 * 1024
const MIN_AVATAR_CHUNK_BYTES = 16 * 1024
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PLUGIN_KEY = 'local.chat-history'
const PANEL_ID = 'chat-history'
const BOT_CONCURRENCY = 4
const LIST_TIMEOUT_MS = 30000
const CHATS_TIMEOUT_MS = 30000
const OPEN_TIMEOUT_MS = 20000
const REOPEN_PANEL_TIMEOUT_MS = 8000
const DEFAULT_REOPEN_DELAY_MS = 120
const MAX_OUTPUT = 8 * 1024 * 1024
const MAX_CACHE_BYTES = 2 * 1024 * 1024

export type RunOrca = (
  args: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal }
) => Promise<string>

export type RunConfiguredAiFn = (input: {
  settings: StoredAiSettings
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
}) => Promise<{ raw: string; model: string; provider: AiEngineMode }>

export type ReadSessionExcerpts = (
  sessionIds: readonly string[],
  maxExcerptsPerChat?: number
) => Promise<Record<string, ChatExcerpt[]>>

export type ResolvedOrca = { file: string; viaCmd: boolean }

export class CliRunError extends Error {
  code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'CliRunError'
    this.code = code
  }
}

export function mapPathFor(homeDir: string): string {
  return path.join(homeDir, ...MAP_RELATIVE)
}

export function cachePathFor(homeDir: string): string {
  return path.join(homeDir, ...CACHE_RELATIVE)
}

export function resolveOrcaSessionDbPath(
  homeDir: string = os.homedir(),
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const configured = env.ORCA_SESSION_DB_PATH?.trim()
  if (configured) return configured
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(homeDir, 'AppData', 'Roaming')
    return path.win32.join(appData, 'orca', 'agent-session-domain.db')
  }
  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', 'orca', 'agent-session-domain.db')
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || path.posix.join(homeDir, '.config')
  return path.posix.join(xdg, 'orca', 'agent-session-domain.db')
}

export async function readLocalSessionExcerpts(
  sessionIds: readonly string[],
  options: { dbPath?: string; maxExcerptsPerChat?: number; log?: (msg: string) => void } = {}
): Promise<Record<string, ChatExcerpt[]>> {
  const uniqueIds = [...new Set(sessionIds.map((id) => id.trim()).filter(Boolean))]
  if (uniqueIds.length === 0) return {}
  const dbPath = options.dbPath ?? resolveOrcaSessionDbPath()
  if (!existsSync(dbPath)) return {}
  const rawMax = options.maxExcerptsPerChat ?? 4
  const isAllMode = Math.round(rawMax) === AI_CONTEXT_ALL
  const maxExcerpts = isAllMode ? 0 : Math.max(1, Math.round(rawMax))
  const out: Record<string, ChatExcerpt[]> = {}

  type OrdinalRow = { ordinal?: number }
  type DetailRow = { ordinal?: number; message_role?: string; payload_json?: string }
  type IndexedExcerpt = { ordinal: number; role: 'user' | 'assistant'; text: string }

  let db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] }; close: () => void } | null = null
  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (
        location: string,
        opts?: { readOnly?: boolean; timeout?: number }
      ) => { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] }; close: () => void }
    }
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
    const listHeadRows = db.prepare(
      `SELECT ordinal, message_role, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role IN ('user', 'assistant')
       ORDER BY ordinal ASC LIMIT 32`
    )
    const listTailRows = db.prepare(
      `SELECT ordinal, message_role, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role IN ('user', 'assistant')
       ORDER BY ordinal DESC LIMIT 32`
    )
    const listRoleOrdinals = db.prepare(
      `SELECT ordinal FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role = ?
       ORDER BY ordinal ASC`
    )
    const listAllUserRows = db.prepare(
      `SELECT ordinal, message_role, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role = 'user'
       ORDER BY ordinal ASC`
    )
    const listHeadAsstRows = db.prepare(
      `SELECT ordinal, message_role, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role = 'assistant'
       ORDER BY ordinal ASC LIMIT 6`
    )
    const listTailAsstRows = db.prepare(
      `SELECT ordinal, message_role, payload_json FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role = 'assistant'
       ORDER BY ordinal DESC LIMIT 6`
    )

    const parseRows = (rows: readonly DetailRow[], roleFilter: 'user' | 'assistant', clipLimit: number): IndexedExcerpt[] => {
      const items: IndexedExcerpt[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        const ord = typeof row.ordinal === 'number' && Number.isFinite(row.ordinal) ? row.ordinal : -1
        if (ord < 0) continue
        const text = extractJournalMessageText(row.payload_json)
        if (isLowSignalSnippet(text)) continue
        const clipped = clipText(text, clipLimit)
        if (!clipped) continue
        const dedupeKey = `${roleFilter}:${clipped}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        items.push({ ordinal: ord, role: roleFilter, text: clipped })
      }
      return items
    }

    const fetchByOrdinals = (
      sid: string,
      ordinals: readonly number[],
      role: 'user' | 'assistant',
      clipLimit: number
    ): IndexedExcerpt[] => {
      if (ordinals.length === 0 || !db) return []
      const placeholders = ordinals.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT ordinal, message_role, payload_json FROM journal_items
           WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role = ? AND ordinal IN (${placeholders})
           ORDER BY ordinal ASC`
        )
        .all(sid, role, ...ordinals) as DetailRow[]
      return parseRows(rows, role, clipLimit)
    }

    for (const sid of uniqueIds) {
      try {
        if (isAllMode) {
          // Plan A: full substantive user-spine + first/last substantive assistant anchors.
          const userRows = listAllUserRows.all(sid) as DetailRow[]
          const validUsers = parseRows(userRows, 'user', 200)

          const headAsst = parseRows(listHeadAsstRows.all(sid) as DetailRow[], 'assistant', 160)
          const tailAsst = parseRows(listTailAsstRows.all(sid) as DetailRow[], 'assistant', 160)
          const anchors: IndexedExcerpt[] = []
          if (headAsst.length > 0) anchors.push(headAsst[0])
          if (tailAsst.length > 0 && (!anchors[0] || tailAsst[0].ordinal !== anchors[0].ordinal)) {
            anchors.push(tailAsst[0])
          }

          let combined: IndexedExcerpt[] = [...validUsers, ...anchors]
          if (validUsers.length === 0) {
            // Fallback when a thread has no substantive user text at all.
            const asstOrds = (listRoleOrdinals.all(sid, 'assistant') as OrdinalRow[])
              .map((r) => r.ordinal)
              .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
            if (asstOrds.length > 0) {
              const sampled = sampleConversationIndices(asstOrds.length, 24).map((i) => asstOrds[i])
              const validAsst = fetchByOrdinals(sid, sampled, 'assistant', 160)
              combined = sampleConversationIndices(validAsst.length, 8).map((i) => validAsst[i])
            }
          }
          if (combined.length === 0) continue
          combined.sort((a, b) => a.ordinal - b.ordinal)
          out[sid] = combined.map(({ role, text }) => ({ role, text }))
          continue
        }

        if (maxExcerpts <= 4) {
          // Head & tail mode (default 首尾 4 条): earliest 2 + latest 2 substantive turns chronologically.
          const parseMixed = (rows: readonly DetailRow[]): IndexedExcerpt[] => {
            const items: IndexedExcerpt[] = []
            for (const row of rows) {
              const ord = typeof row.ordinal === 'number' && Number.isFinite(row.ordinal) ? row.ordinal : -1
              if (ord < 0) continue
              const role = row.message_role === 'user' || row.message_role === 'assistant' ? row.message_role : null
              if (!role) continue
              const text = extractJournalMessageText(row.payload_json)
              if (isLowSignalSnippet(text)) continue
              const clipped = clipText(text, 160)
              if (!clipped) continue
              items.push({ ordinal: ord, role, text: clipped })
            }
            return items
          }

          const headValid = parseMixed(listHeadRows.all(sid) as DetailRow[])
          const tailValid = parseMixed(listTailRows.all(sid) as DetailRow[]).reverse()
          const byOrd = new Map<number, IndexedExcerpt>()
          const headQuota = Math.ceil(maxExcerpts / 2)
          const tailQuota = maxExcerpts - headQuota

          for (const item of headValid) {
            if (byOrd.size >= headQuota) break
            byOrd.set(item.ordinal, item)
          }
          let addedTail = 0
          for (let i = tailValid.length - 1; i >= 0 && addedTail < tailQuota; i--) {
            const item = tailValid[i]
            if (byOrd.has(item.ordinal)) continue
            byOrd.set(item.ordinal, item)
            addedTail += 1
          }
          // Backfill if overlap left fewer than maxExcerpts items.
          for (const item of headValid) {
            if (byOrd.size >= maxExcerpts) break
            if (!byOrd.has(item.ordinal)) byOrd.set(item.ordinal, item)
          }
          for (let i = tailValid.length - 1; i >= 0 && byOrd.size < maxExcerpts; i--) {
            const item = tailValid[i]
            if (!byOrd.has(item.ordinal)) byOrd.set(item.ordinal, item)
          }

          const picked = [...byOrd.values()].sort((a, b) => a.ordinal - b.ordinal)
          if (picked.length > 0) out[sid] = picked.map(({ role, text }) => ({ role, text }))
          continue
        }

        // Sampled mode (8 / 16): user-spine prioritized (~75% user + ~25% head/tail assistant).
        const userOrdinals = (listRoleOrdinals.all(sid, 'user') as OrdinalRow[])
          .map((r) => r.ordinal)
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        const asstOrdinals = (listRoleOrdinals.all(sid, 'assistant') as OrdinalRow[])
          .map((r) => r.ordinal)
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        if (userOrdinals.length === 0 && asstOrdinals.length === 0) continue

        const baseAsstQuota = maxExcerpts <= 4 ? 1 : maxExcerpts <= 8 ? 2 : 4
        const baseUserQuota = Math.max(1, maxExcerpts - baseAsstQuota)

        const sampledUserOrds = sampleConversationIndices(
          userOrdinals.length,
          Math.max(24, maxExcerpts * 3)
        ).map((i) => userOrdinals[i])
        const validUsers = fetchByOrdinals(sid, sampledUserOrds, 'user', 160)

        let validAsst: IndexedExcerpt[] = []
        if (asstOrdinals.length > 0) {
          const asstCandidateOrds =
            baseAsstQuota <= 2 && validUsers.length >= baseUserQuota
              ? [
                  ...asstOrdinals.slice(0, 4),
                  ...asstOrdinals.slice(Math.max(4, asstOrdinals.length - 4))
                ]
              : sampleConversationIndices(asstOrdinals.length, Math.max(16, maxExcerpts * 2)).map(
                  (i) => asstOrdinals[i]
                )
          const uniqueAsstOrds = [...new Set(asstCandidateOrds)].sort((a, b) => a - b)
          validAsst = fetchByOrdinals(sid, uniqueAsstOrds, 'assistant', 160)
        }

        if (validUsers.length === 0 && validAsst.length === 0) continue

        let userTake = Math.min(validUsers.length, baseUserQuota)
        let asstTake = Math.min(validAsst.length, baseAsstQuota)
        let leftover = maxExcerpts - userTake - asstTake
        if (leftover > 0 && validUsers.length > userTake) {
          const extra = Math.min(leftover, validUsers.length - userTake)
          userTake += extra
          leftover -= extra
        }
        if (leftover > 0 && validAsst.length > asstTake) {
          const extra = Math.min(leftover, validAsst.length - asstTake)
          asstTake += extra
        }

        const pickedUsers = sampleConversationIndices(validUsers.length, userTake).map((i) => validUsers[i])
        const pickedAsst =
          asstTake === 1
            ? [validAsst[validAsst.length - 1]]
            : asstTake === 2 && validAsst.length >= 2
              ? [validAsst[0], validAsst[validAsst.length - 1]]
              : sampleConversationIndices(validAsst.length, asstTake).map((i) => validAsst[i])

        const combined = [...pickedUsers, ...pickedAsst].sort((a, b) => a.ordinal - b.ordinal)
        out[sid] = combined.map(({ role, text }) => ({ role, text }))
      } catch (error) {
        options.log?.(`readLocalSessionExcerpts skipped ${sid.slice(0, 8)}: ${messageOf(error)}`)
      }
    }
  } catch (error) {
    options.log?.(`readLocalSessionExcerpts unavailable: ${messageOf(error)}`)
  } finally {
    try {
      db?.close()
    } catch {
      // Best-effort close.
    }
  }
  return out
}

export function resolveOrcaCommand(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync
): ResolvedOrca {
  const configured = env.ORCA_CLI_COMMAND?.trim()
  if (configured && exists(configured)) {
    return { file: configured, viaCmd: platform === 'win32' && /\.(cmd|bat)$/i.test(configured) }
  }
  const pathValue = env.PATH ?? env.Path ?? ''
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join
  const dirs = pathValue
    .split(platform === 'win32' ? ';' : ':')
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  const names = platform === 'win32' ? ['orca.exe', 'orca.cmd', 'orca.bat'] : ['orca']
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = joinPath(dir, name)
      if (exists(candidate)) {
        return { file: candidate, viaCmd: platform === 'win32' && !/\.exe$/i.test(name) }
      }
    }
  }
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const fallback = joinPath(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (exists(fallback)) return { file: fallback, viaCmd: false }
  }
  return { file: 'orca', viaCmd: false }
}

function quoteForCmd(value: string): string {
  if (/["\r\n]/.test(value)) throw new CliRunError('命令行参数包含不支持的引号或换行', 'spawn_failed')
  return `"${value}"`
}

function cliFailureText(stdout: string, stderr: string, code: number | null): string {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const error = (parsed as Record<string, unknown>).error
      if (typeof error === 'string' && error.trim()) return clipText(error, 400) ?? error
      if (error && typeof error === 'object' && !Array.isArray(error)) {
        const message = (error as Record<string, unknown>).message
        if (typeof message === 'string' && message.trim()) return clipText(message, 400) ?? message
      }
    }
  } catch {
    // Fall through to raw stderr/stdout.
  }
  const detail = stderr.trim() || stdout.trim()
  return detail ? (clipText(detail, 400) ?? detail) : `orca 退出码 ${code ?? 'unknown'}`
}

export function runOrcaCli(
  args: readonly string[],
  options: { timeoutMs?: number; signal?: AbortSignal; resolved?: ResolvedOrca } = {}
): Promise<string> {
  const resolved = options.resolved ?? resolveOrcaCommand()
  const timeoutMs = options.timeoutMs ?? 20000
  let file = resolved.file
  let spawnArgs = [...args]
  let verbatim = false
  if (resolved.viaCmd) {
    const commandLine = [resolved.file, ...args].map(quoteForCmd).join(' ')
    file = process.env.ComSpec || 'cmd.exe'
    spawnArgs = ['/d', '/s', '/c', `"${commandLine}"`]
    verbatim = true
  }
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, spawnArgs, {
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      reject(new CliRunError(messageOf(error), 'spawn_failed'))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let tooLarge = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = (): void => {
      aborted = true
      child.kill()
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT) {
        tooLarge = true
        child.kill()
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish(() => reject(new CliRunError(messageOf(error), 'spawn_failed')))
    })
    child.on('close', (code) => {
      finish(() => {
        if (aborted) reject(new CliRunError('orca 调用已取消', 'aborted'))
        else if (timedOut) reject(new CliRunError(`orca 调用超时（${timeoutMs}ms）`, 'timeout'))
        else if (tooLarge) reject(new CliRunError('orca 输出超过 8 MiB 上限', 'output_too_large'))
        else if (code !== 0) reject(new CliRunError(cliFailureText(stdout, stderr, code), 'cli_failed'))
        else resolve(stdout)
      })
    })
  })
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error instanceof HistoryFormatError) return 'bad_output'
  if (isRecord(error) && typeof error.code === 'string' && error.code) return error.code
  return fallback
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

function parseJsonOutput(text: string, label: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new HistoryFormatError(`${label} 返回的不是合法 JSON`)
  }
}

function cliErrorFromParsed(parsed: unknown): string | null {
  if (!isRecord(parsed) || parsed.ok !== false) return null
  const error = parsed.error
  if (typeof error === 'string' && error.trim()) return error.trim()
  if (isRecord(error) && typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim()
  }
  return 'orca 返回 ok:false'
}

function validateMetaUpdate(
  input: unknown
): { ok: true; bot: string; chatId: string; patch: ChatMetaPatch } | { ok: false; error: string } {
  if (!isRecord(input)) return { ok: false, error: '请求参数必须是对象' }
  const rawBot = input.bot
  const rawChatId = input.chatId
  if (typeof rawBot !== 'string' || rawBot.trim() === '') {
    return { ok: false, error: '缺少或无效的 bot' }
  }
  if (typeof rawChatId !== 'string' || rawChatId.trim() === '') {
    return { ok: false, error: '缺少或无效的 chatId' }
  }
  const bot = rawBot.trim()
  const chatId = rawChatId.trim()
  if (/[\r\n]/.test(bot) || /^[-\r\n]/.test(chatId) || /[\r\n]/.test(chatId)) {
    return { ok: false, error: 'Bot 名或聊天 ID 包含不支持的字符' }
  }
  const hasProjects = input.projects !== undefined
  const hasProject = input.project !== undefined
  const hasLabel = input.label !== undefined
  const hasHidden = input.hidden !== undefined
  const hasPinned = input.pinned !== undefined
  const hasDismissed = input.dismissedSuggestions !== undefined
  if (!hasProjects && !hasProject && !hasLabel && !hasHidden && !hasPinned && !hasDismissed) {
    return { ok: false, error: '至少需要修改 projects、project、label、hidden、pinned 或 dismissedSuggestions 之一' }
  }
  const patch: ChatMetaPatch = {}
  if (hasProjects) {
    if (!Array.isArray(input.projects)) {
      return { ok: false, error: 'projects 必须是字符串数组' }
    }
    if (input.projects.length > MAX_PROJECTS_PER_CHAT) {
      return { ok: false, error: `单条对话最多支持 ${MAX_PROJECTS_PER_CHAT} 个项目标签` }
    }
    const cleaned: string[] = []
    for (const item of input.projects) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'projects 中的项目名必须是字符串' }
      }
      const valid = normalizeProjectName(item)
      if (!valid) {
        return { ok: false, error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行` }
      }
      cleaned.push(valid)
    }
    patch.projects = normalizeProjects(cleaned)
  } else if (hasProject) {
    if (input.project === null) patch.projects = []
    else if (typeof input.project === 'string') {
      const project = normalizeProjectName(input.project)
      if (!project) {
        return { ok: false, error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行` }
      }
      patch.projects = [project]
    } else {
      return { ok: false, error: 'project 必须是字符串或 null' }
    }
  }
  if (hasLabel) {
    if (input.label === null) patch.label = null
    else if (typeof input.label === 'string') patch.label = normalizeLabel(input.label) || null
    else return { ok: false, error: 'label 必须是字符串或 null' }
  }
  if (hasHidden) {
    if (typeof input.hidden !== 'boolean') {
      return { ok: false, error: 'hidden 必须是布尔值' }
    }
    patch.hidden = input.hidden
  }
  if (hasPinned) {
    if (typeof input.pinned !== 'boolean') {
      return { ok: false, error: 'pinned 必须是布尔值' }
    }
    patch.pinned = input.pinned
  }
  if (hasDismissed) {
    if (!Array.isArray(input.dismissedSuggestions)) {
      return { ok: false, error: 'dismissedSuggestions 必须是字符串数组' }
    }
    if (input.dismissedSuggestions.length > MAX_PROJECTS_PER_CHAT) {
      return { ok: false, error: `单条对话最多忽略 ${MAX_PROJECTS_PER_CHAT} 个建议项目` }
    }
    const cleanedDismissed: string[] = []
    for (const item of input.dismissedSuggestions) {
      if (typeof item !== 'string') {
        return { ok: false, error: 'dismissedSuggestions 中的项目名必须是字符串' }
      }
      const valid = normalizeProjectName(item)
      if (!valid) {
        return { ok: false, error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行` }
      }
      cleanedDismissed.push(valid)
    }
    patch.dismissedSuggestions = normalizeProjects(cleanedDismissed)
  }
  return { ok: true, bot, chatId, patch }
}

export type LoadSnapshotOptions = {
  run: RunOrca
  homeDir: string
  pluginDir?: string
  now?: () => number
  signal?: AbortSignal
  concurrency?: number
}

const AVATAR_FILES = ['avatar.png', 'avatar.webp', 'avatar.jpg', 'avatar.jpeg']

function avatarMimeForExt(ext: string): string {
  if (ext === '.webp') return 'image/webp'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  return 'image/png'
}

type DiscoveredBotAvatar = {
  botName: string
  filePath: string
  mime: string
  size: number
  mtimeMs: number
  version: string
}

const AVATAR_INDEX_TTL_MS = 10_000
const avatarIndexCache = new Map<string, { at: number; byBot: Map<string, DiscoveredBotAvatar> }>()

async function discoverBotAvatarFiles(homeDir: string): Promise<DiscoveredBotAvatar[]> {
  const botsRoot = path.join(homeDir, ...BOTS_RELATIVE)
  let entries: string[]
  try {
    entries = await readdir(botsRoot)
  } catch {
    avatarIndexCache.delete(homeDir)
    return []
  }
  const found: DiscoveredBotAvatar[] = []
  const byBot = new Map<string, DiscoveredBotAvatar>()
  for (const dirName of entries) {
    if (!/^[a-zA-Z0-9._-]+$/.test(dirName)) continue
    const botDir = path.join(botsRoot, dirName)
    let botName = ''
    try {
      const raw = JSON.parse((await readFile(path.join(botDir, 'bot.json'), 'utf8')).replace(/^\uFEFF/, ''))
      if (isRecord(raw) && typeof raw.name === 'string' && raw.name.trim()) {
        botName = raw.name.trim()
      }
    } catch {
      continue
    }
    if (!botName) continue
    let sourceFile: string | null = null
    let ext = '.png'
    for (const candidate of AVATAR_FILES) {
      const full = path.join(botDir, candidate)
      if (existsSync(full)) {
        sourceFile = full
        ext = path.extname(candidate).toLowerCase()
        break
      }
    }
    if (!sourceFile) continue
    try {
      const srcStat = await stat(sourceFile)
      if (srcStat.size <= 0 || srcStat.size > MAX_AVATAR_BYTES) continue
      const mtimeMs = Math.trunc(srcStat.mtimeMs)
      const item: DiscoveredBotAvatar = {
        botName,
        filePath: sourceFile,
        mime: avatarMimeForExt(ext),
        size: srcStat.size,
        mtimeMs,
        version: `${srcStat.size}:${mtimeMs}`
      }
      found.push(item)
      if (!byBot.has(botName)) byBot.set(botName, item)
    } catch {
      // Best-effort avatar stat; never break snapshot loading.
    }
  }
  if (avatarIndexCache.size > 16) avatarIndexCache.clear()
  avatarIndexCache.set(homeDir, { at: Date.now(), byBot })
  return found
}

async function resolveBotAvatarFile(homeDir: string, targetBot: string): Promise<DiscoveredBotAvatar | null> {
  const cached = avatarIndexCache.get(homeDir)
  if (cached && Date.now() - cached.at <= AVATAR_INDEX_TTL_MS) {
    const entry = cached.byBot.get(targetBot)
    if (entry) {
      try {
        const curStat = await stat(entry.filePath)
        if (curStat.size > 0 && curStat.size <= MAX_AVATAR_BYTES) {
          const mtimeMs = Math.trunc(curStat.mtimeMs)
          return {
            ...entry,
            size: curStat.size,
            mtimeMs,
            version: `${curStat.size}:${mtimeMs}`
          }
        }
      } catch {
        // File vanished or moved; fall through to fresh scan.
      }
    }
  }
  const discovered = await discoverBotAvatarFiles(homeDir)
  return discovered.find((item) => item.botName === targetBot) ?? null
}

/**
 * Scan Bot avatars for snapshot loading:
 * - Always records lightweight `versions` (`size:mtimeMs`) for every Bot so the panel can fetch/cache avatars of any size.
 * - Only inlines tiny avatars (<= 16 KiB, total <= 96 KiB) directly in `inline` so `history.snapshot` stays far below Orca's 1 MiB IPC limit.
 */
export async function scanBotAvatars(
  homeDir: string
): Promise<{ inline: Record<string, string>; versions: Record<string, string> }> {
  const discovered = await discoverBotAvatarFiles(homeDir)
  const inline: Record<string, string> = {}
  const versions: Record<string, string> = {}
  let inlineBytes = 0

  for (const item of discovered) {
    versions[item.botName] = item.version
    if (item.size <= INLINE_AVATAR_MAX_BYTES && inlineBytes + item.size <= INLINE_AVATARS_TOTAL_CAP) {
      try {
        const buf = await readFile(item.filePath)
        inline[item.botName] = `data:${item.mime};base64,${buf.toString('base64')}`
        inlineBytes += buf.length
      } catch {
        // Best-effort inline read.
      }
    }
  }
  return { inline, versions }
}

/**
 * Fetch one Bot's avatar image in safe IPC-sized base64 chunks (<= 420 KiB raw / ~560 KiB base64 per call).
 * Supports avatars up to 8 MiB without ever writing into the read-only plugin install directory.
 */
export async function readBotAvatarChunk(
  homeDir: string,
  input: HistoryBotAvatarInput
): Promise<BotAvatarResult> {
  if (!isRecord(input) || typeof input.bot !== 'string' || input.bot.trim() === '') {
    return { ok: false, error: '缺少或无效的 bot', code: 'invalid_input' }
  }
  const targetBot = input.bot.trim()
  const rawOffset = input.offset === undefined ? 0 : input.offset
  if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) {
    return { ok: false, error: 'offset 必须是非负整数', code: 'invalid_input' }
  }
  const requestedChunk =
    typeof input.chunkSize === 'number' && Number.isFinite(input.chunkSize)
      ? Math.floor(input.chunkSize)
      : DEFAULT_AVATAR_CHUNK_BYTES
  const chunkSize = Math.max(MIN_AVATAR_CHUNK_BYTES, Math.min(MAX_AVATAR_CHUNK_BYTES, requestedChunk))

  const matched = await resolveBotAvatarFile(homeDir, targetBot)
  if (!matched) {
    return { ok: true, bot: targetBot, missing: true }
  }
  if (rawOffset >= matched.size) {
    return { ok: false, error: 'offset 超出头像文件大小', code: 'invalid_input' }
  }
  try {
    const lengthToRead = Math.min(chunkSize, matched.size - rawOffset)
    const buf = Buffer.allocUnsafe(lengthToRead)
    const handle = await openFile(matched.filePath, 'r')
    let bytesRead = 0
    try {
      const res = await handle.read(buf, 0, lengthToRead, rawOffset)
      bytesRead = res.bytesRead
    } finally {
      await handle.close()
    }
    const slice = buf.subarray(0, bytesRead)
    const nextOffset = rawOffset + bytesRead
    return {
      ok: true,
      bot: targetBot,
      mime: matched.mime,
      chunkBase64: slice.toString('base64'),
      offset: rawOffset,
      nextOffset,
      totalBytes: matched.size,
      hasMore: nextOffset < matched.size && bytesRead > 0,
      version: matched.version
    }
  } catch (error) {
    return { ok: false, error: `读取头像失败：${messageOf(error)}`, code: 'read_failed' }
  }
}

/**
 * Read Bot avatars from ~/.orca/bots/* as inline base64 data URIs without writing into the plugin folder.
 * Safe for read-only marketplace installations.
 */
export async function syncBotAvatars(
  homeDir: string,
  _pluginDir?: string
): Promise<Record<string, string>> {
  const discovered = await discoverBotAvatarFiles(homeDir)
  const avatars: Record<string, string> = {}
  for (const item of discovered) {
    try {
      const buf = await readFile(item.filePath)
      avatars[item.botName] = `data:${item.mime};base64,${buf.toString('base64')}`
    } catch {
      // Best-effort avatar read; never break snapshot loading.
    }
  }
  return avatars
}

export async function loadSnapshot(options: LoadSnapshotOptions): Promise<HistorySnapshot> {
  const { run, homeDir, signal } = options
  const now = options.now ?? Date.now
  const concurrency = options.concurrency ?? BOT_CONCURRENCY
  const failures: SnapshotFailure[] = []
  const warnings: string[] = []

  const botListPromise = (async (): Promise<{ bots: CliBot[]; unreachable: string[] }> => {
    try {
      const raw = await run(['bot', 'list', '--json'], { timeoutMs: LIST_TIMEOUT_MS, signal })
      return parseBotList(parseJsonOutput(raw, 'orca bot list'))
    } catch (error) {
      failures.push({ scope: 'Bot 列表', message: messageOf(error) })
      return { bots: [], unreachable: [] }
    }
  })()

  const repoListPromise = (async (): Promise<CliRepo[]> => {
    try {
      const raw = await run(['repo', 'list', '--json'], { timeoutMs: LIST_TIMEOUT_MS, signal })
      return parseRepoList(parseJsonOutput(raw, 'orca repo list'))
    } catch (error) {
      failures.push({ scope: '项目列表', message: messageOf(error) })
      return []
    }
  })()

  const mapPromise = (async (): Promise<{ map: ProjectChatMap; error?: string }> => {
    try {
      const text = await readFile(mapPathFor(homeDir), 'utf8')
      return { map: parseProjectChatMapText(text) }
    } catch (error) {
      if (isMissingFile(error)) return { map: emptyMap() }
      return { map: emptyMap(), error: messageOf(error) }
    }
  })()

  const botList = await botListPromise

  type ChatFetchResult =
    | { bot: string; chats: RawChat[] }
    | { bot: string; error: string }
  const chatsPromise = mapWithConcurrency(botList.bots, concurrency, async (bot): Promise<ChatFetchResult> => {
    try {
      const raw = await run(
        ['bot', 'chats', '--bot', bot.name, '--all', '--json'],
        { timeoutMs: CHATS_TIMEOUT_MS, signal }
      )
      return {
        bot: bot.name,
        chats: parseChatList(parseJsonOutput(raw, `orca bot chats（${bot.name}）`), bot.name)
      }
    } catch (error) {
      return { bot: bot.name, error: messageOf(error) }
    }
  })

  const docsPromise = repoListPromise.then((repos) =>
    mapWithConcurrency(repos, concurrency, async (repo) => {
      const docPath = path.join(repo.path, 'docs', 'PROJECT-MEMORY.md')
      try {
        return { source: repo.displayName || repo.path, markdown: await readFile(docPath, 'utf8') }
      } catch (error) {
        if (!isMissingFile(error)) warnings.push(`读取 ${docPath} 失败：${messageOf(error)}`)
        return null
      }
    })
  )

  const avatarsPromise = scanBotAvatars(homeDir)

  const [chatResults, docs, mapResult, repos, avatarScan] = await Promise.all([
    chatsPromise,
    docsPromise,
    mapPromise,
    repoListPromise,
    avatarsPromise
  ])

  if (mapResult.error) failures.push({ scope: '归属映射', message: mapResult.error })
  const fetched: { bot: string; chats: RawChat[] }[] = []
  for (const result of chatResults) {
    if ('error' in result) failures.push({ scope: `聊天读取：${result.bot}`, message: result.error })
    else fetched.push({ bot: result.bot, chats: result.chats })
  }
  for (const item of botList.unreachable) failures.push({ scope: '不可达 Bot', message: item })

  const collected = collectRepoBindings(
    docs.filter((doc): doc is { source: string; markdown: string } => doc !== null)
  )
  warnings.push(...collected.warnings)

  return fitSnapshotToIpcBudget(
    buildSnapshot({
      now: now(),
      bots: botList.bots,
      fetched,
      repos,
      map: mapResult.map,
      repoBindings: collected.bindings,
      botAvatars: avatarScan.inline,
      botAvatarVersions: avatarScan.versions,
      failures,
      warnings
    })
  )
}

async function writeTextAtomic(targetPath: string, text: string): Promise<void> {
  const dir = path.dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  )
  try {
    await writeFile(tempPath, text, { encoding: 'utf8' })
    await rename(tempPath, targetPath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

export async function writeMapAtomic(mapPath: string, map: ProjectChatMap): Promise<void> {
  await writeTextAtomic(mapPath, serializeMap(map))
}

async function readCachedSnapshot(cachePath: string): Promise<SnapshotCacheFile | null> {
  try {
    const bytes = await readFile(cachePath)
    if (bytes.length > MAX_CACHE_BYTES) return null
    let raw: unknown
    try {
      raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      return null
    }
    return parseSnapshotCache(raw)
  } catch (error) {
    if (!isMissingFile(error)) return null
    return null
  }
}

export type ProjectHistory = {
  cached(): Promise<SnapshotCacheFile | null>
  snapshot(): Promise<HistorySnapshot>
  botAvatar(input: HistoryBotAvatarInput): Promise<BotAvatarResult>
  liveStatus(): Promise<LiveStatusSnapshot>
  assign(input: HistoryAssignInput): Promise<AssignResult>
  clear(input: HistoryClearInput): Promise<ClearResult>
  updateMeta(input: HistoryUpdateMetaInput): Promise<MetaResult>
  batchUpdate(input: HistoryBatchUpdateInput): Promise<BatchUpdateResult>
  setProjectIgnored(input: HistorySetProjectIgnoredInput): Promise<SetProjectIgnoredResult>
  createProject(input: HistoryCreateProjectInput): Promise<CreateProjectResult>
  renameProject(input: HistoryRenameProjectInput): Promise<RenameProjectResult>
  deleteProject(input: HistoryDeleteProjectInput): Promise<DeleteProjectResult>
  setProjectChats(input: HistorySetProjectChatsInput): Promise<SetProjectChatsResult>
  open(input: HistoryOpenInput, signal?: AbortSignal): Promise<OpenResult>
  generateLabel(input: HistoryGenerateLabelInput, signal?: AbortSignal): Promise<GenerateLabelResult>
  batchGenerateLabels(
    input: HistoryBatchGenerateLabelsInput,
    signal?: AbortSignal
  ): Promise<BatchGenerateLabelsResult>
  cancelAiNaming(input?: HistoryCancelAiNamingInput): CancelAiNamingResult
  getAiSettings(): Promise<PublicAiSettings>
  updateAiSettings(patch: AiSettingsPatch): Promise<AiSettingsUpdateResult>
  listAiModels(input?: ListAiModelsInput): Promise<ListAiModelsResult>
  getUiState(): PanelUiState
  setUiState(patch: PanelUiStatePatch): PanelUiState
}

export type LiveStatusHost = {
  listWorkspaces(): Promise<WorkspaceStatusInput[]>
  listAgents?(workspaceId: string): Promise<WorkspaceAgentInput[]>
}

export type HistoryDeps = {
  run?: RunOrca
  runAi?: RunConfiguredAiFn
  detectClis?: () => CliAvailability
  fetchImpl?: typeof fetch
  readExcerpts?: ReadSessionExcerpts
  sessionDbPath?: string
  homeDir?: string
  pluginDir?: string
  now?: () => number
  concurrency?: number
  log?: (message: string) => void
  pluginKey?: string
  reopenPanelDelayMs?: number
  liveHost?: LiveStatusHost
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createProjectHistory(deps: HistoryDeps = {}): ProjectHistory {
  const run: RunOrca = deps.run ?? ((args, options) => runOrcaCli(args, options))
  const homeDir = deps.homeDir ?? os.homedir()
  const log = deps.log ?? (() => {})
  const detectClis = deps.detectClis ?? (() => detectAiClis(homeDir))
  const runAi: RunConfiguredAiFn =
    deps.runAi ??
    ((input) =>
      runConfiguredAi({
        ...input,
        clis: detectClis(),
        fetchImpl: deps.fetchImpl
      }))
  const readExcerpts: ReadSessionExcerpts =
    deps.readExcerpts ??
    ((ids, maxExcerptsPerChat) =>
      readLocalSessionExcerpts(ids, {
        dbPath: deps.sessionDbPath ?? resolveOrcaSessionDbPath(homeDir),
        maxExcerptsPerChat,
        log
      }))
  const now = deps.now ?? (() => Date.now())
  const reopenPanelDelayMs = deps.reopenPanelDelayMs ?? DEFAULT_REOPEN_DELAY_MS
  let resolvedPluginKey = deps.pluginKey ?? DEFAULT_PLUGIN_KEY
  const mapPath = mapPathFor(homeDir)
  const cachePath = cachePathFor(homeDir)
  let writeQueue: Promise<unknown> = Promise.resolve()
  let snapshotInFlight: Promise<HistorySnapshot> | null = null
  let uiState: PanelUiState = defaultPanelUiState()
  let knownBotNames: string[] = []
  let knownRepoProjects: string[] = []
  let checkedCacheForBots = false
  let aiReqSeq = 0
  const activeAiRequests = new Map<string, { scope: 'single' | 'batch'; controller: AbortController }>()

  const beginAiRequest = (
    scope: 'single' | 'batch',
    rawId?: unknown,
    parentSignal?: AbortSignal
  ): { reqId: string; signal: AbortSignal; cleanup: () => void } => {
    const cleanedId = typeof rawId === 'string' ? rawId.trim().slice(0, 80) : ''
    const reqId = cleanedId || `${scope}:${++aiReqSeq}`
    const prev = activeAiRequests.get(reqId)
    if (prev) {
      prev.controller.abort()
      activeAiRequests.delete(reqId)
    }
    const controller = new AbortController()
    const onParentAbort = (): void => {
      controller.abort()
    }
    if (parentSignal?.aborted) {
      controller.abort()
    } else if (parentSignal) {
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    activeAiRequests.set(reqId, { scope, controller })
    return {
      reqId,
      signal: controller.signal,
      cleanup: () => {
        if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
        if (activeAiRequests.get(reqId)?.controller === controller) {
          activeAiRequests.delete(reqId)
        }
      }
    }
  }

  const discoverPluginKey = async (signal?: AbortSignal): Promise<string | null> => {
    try {
      const raw = await run(['plugin', 'list', '--json'], {
        timeoutMs: REOPEN_PANEL_TIMEOUT_MS,
        signal
      })
      const parsed = parseJsonOutput(raw, 'orca plugin list')
      if (!isRecord(parsed) || !isRecord(parsed.result) || !Array.isArray(parsed.result.plugins)) {
        return null
      }
      for (const item of parsed.result.plugins) {
        if (!isRecord(item) || typeof item.pluginKey !== 'string' || !Array.isArray(item.panels)) {
          continue
        }
        if (item.panels.some((panel) => isRecord(panel) && panel.id === PANEL_ID)) {
          return item.pluginKey
        }
      }
    } catch {
      // Ignore discovery failure; reopening the panel is best-effort.
    }
    return null
  }

  const reopenHistoryPanel = async (signal?: AbortSignal): Promise<void> => {
    const attemptOpen = async (key: string): Promise<boolean> => {
      try {
        const raw = await run(['plugin', 'open', key, '--panel', PANEL_ID, '--json'], {
          timeoutMs: REOPEN_PANEL_TIMEOUT_MS,
          signal
        })
        const parsed = parseJsonOutput(raw, '打开项目历史侧边栏')
        return cliErrorFromParsed(parsed) === null
      } catch {
        return false
      }
    }

    await sleep(reopenPanelDelayMs, signal)
    if (signal?.aborted) return
    if (await attemptOpen(resolvedPluginKey)) return

    // If the plugin key changed (e.g. non-dev install) or target workspace was still mounting, retry once.
    const discovered = await discoverPluginKey(signal)
    if (discovered && discovered !== resolvedPluginKey) {
      resolvedPluginKey = discovered
    }
    await sleep(reopenPanelDelayMs, signal)
    if (signal?.aborted) return
    const ok = await attemptOpen(resolvedPluginKey)
    if (!ok) log(`history.open: best-effort sidebar reopen skipped (${resolvedPluginKey})`)
  }

  const readMapStrict = async (): Promise<ProjectChatMap> => {
    try {
      return parseProjectChatMapText(await readFile(mapPath, 'utf8'))
    } catch (error) {
      if (isMissingFile(error)) return emptyMap()
      throw error
    }
  }

  const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = writeQueue.then(task, task)
    writeQueue = next.catch(() => undefined)
    return next
  }

  const snapshot = (): Promise<HistorySnapshot> => {
    if (snapshotInFlight) {
      log('history.snapshot: joined in-flight refresh')
      return snapshotInFlight
    }
    const startedAt = Date.now()
    const task = (async (): Promise<HistorySnapshot> => {
      const result = await loadSnapshot({
        run,
        homeDir,
        pluginDir: deps.pluginDir,
        now,
        concurrency: deps.concurrency
      })
      if (result.botNames.length > 0) knownBotNames = [...result.botNames]
      if (result.repoProjects && result.repoProjects.length > 0) {
        knownRepoProjects = [...result.repoProjects]
      }
      const elapsed = Date.now() - startedAt
      const cache = summarizeSnapshotForCache(result, result.generatedAt)
      const usable = cache !== null && (result.totalChats > 0 || result.failures.length === 0)
      if (usable && cache) {
        try {
          await writeTextAtomic(cachePath, `${JSON.stringify(cache)}\n`)
          log(
            `history.snapshot refreshed in ${elapsed}ms (${result.totalChats} chats, ${result.failures.length} failures); cache saved`
          )
        } catch (error) {
          log(
            `history.snapshot refreshed in ${elapsed}ms (${result.totalChats} chats, ${result.failures.length} failures); cache write failed: ${messageOf(error)}`
          )
        }
      } else {
        log(
          `history.snapshot refreshed in ${elapsed}ms (${result.totalChats} chats, ${result.failures.length} failures); cache skipped`
        )
      }
      return result
    })()
    snapshotInFlight = task
    const clear = (): void => {
      if (snapshotInFlight === task) snapshotInFlight = null
    }
    void task.then(clear, clear)
    return task
  }

  const cleanInput = (
    input: unknown,
    fields: readonly string[]
  ): { ok: true; values: Record<string, string> } | { ok: false; error: string } => {
    if (!isRecord(input)) return { ok: false, error: '请求参数必须是对象' }
    const values: Record<string, string> = {}
    for (const field of fields) {
      const raw = input[field]
      if (typeof raw !== 'string' || raw.trim() === '') {
        return { ok: false, error: `缺少或无效的 ${field}` }
      }
      values[field] = raw.trim()
    }
    return { ok: true, values }
  }

  return {
    async cached() {
      const cache = await readCachedSnapshot(cachePath)
      log(
        cache
          ? `history.cached hit (${cache.snapshot.totalChats} chats, savedAt=${cache.savedAt})`
          : 'history.cached miss'
      )
      return cache
    },

    snapshot,

    async botAvatar(input) {
      return readBotAvatarChunk(homeDir, input)
    },

    async liveStatus() {
      const ts = now()
      if (!deps.liveHost) {
        return { updatedAt: ts, byBot: {}, byProject: {} }
      }
      let workspaces: WorkspaceStatusInput[] = []
      try {
        workspaces = await deps.liveHost.listWorkspaces()
      } catch {
        return { updatedAt: ts, byBot: {}, byProject: {} }
      }
      if (knownBotNames.length === 0 && !checkedCacheForBots) {
        checkedCacheForBots = true
        const cached = await readCachedSnapshot(cachePath)
        if (cached && cached.snapshot.botNames.length > 0) {
          knownBotNames = [...cached.snapshot.botNames]
        }
      }
      const botLower = new Set(knownBotNames.map((n) => n.toLowerCase()))
      const agentsByWorkspace: Record<string, WorkspaceAgentInput[]> = {}
      if (deps.liveHost.listAgents) {
        const targetWorkspaces = workspaces.filter(
          (ws) =>
            (ws.kind === 'folder' && botLower.has(ws.name.trim().toLowerCase())) ||
            ws.status?.state === 'working' ||
            ws.status?.state === 'permission'
        )
        await mapWithConcurrency(targetWorkspaces, 4, async (ws) => {
          try {
            const list = await deps.liveHost!.listAgents!(ws.id)
            if (list.length > 0) agentsByWorkspace[ws.id] = list
          } catch {
            // agent:read may be absent or workspace may have no active agent; degrade gracefully.
          }
        })
      }
      return computeLiveStatus(workspaces, agentsByWorkspace, knownBotNames, ts)
    },

    async assign(input) {
      if (!isRecord(input)) return { ok: false, error: '请求参数必须是对象', code: 'invalid_input' }
      const checked = cleanInput(input, ['bot', 'chatId', 'project'])
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const bot = checked.values.bot
      const chatId = checked.values.chatId
      const project = normalizeProjectName(checked.values.project)
      if (!project) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      let label: string | null | undefined
      if (input.label !== undefined) {
        if (input.label === null) label = null
        else if (typeof input.label === 'string') label = normalizeLabel(input.label) || null
        else return { ok: false, error: 'label 必须是字符串或 null', code: 'invalid_input' }
      }
      return enqueueWrite(async (): Promise<AssignResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        try {
          const patch: ChatMetaPatch = { project }
          if (label !== undefined) patch.label = label
          await writeMapAtomic(mapPath, withMeta(map, bot, chatId, patch, updatedAt))
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return { ok: true, key: jointKey(bot, chatId), project, projects: [project], updatedAt }
      })
    },

    async clear(input) {
      const checked = cleanInput(input, ['bot', 'chatId'])
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const bot = checked.values.bot
      const chatId = checked.values.chatId
      return enqueueWrite(async (): Promise<ClearResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        try {
          await writeMapAtomic(mapPath, withAssignment(map, bot, chatId, null, updatedAt))
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return { ok: true, key: jointKey(bot, chatId), updatedAt }
      })
    },

    async updateMeta(input) {
      const checked = validateMetaUpdate(input)
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const { bot, chatId, patch } = checked
      return enqueueWrite(async (): Promise<MetaResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const next = withMeta(map, bot, chatId, patch, updatedAt)
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        const saved = next.chats[bot]?.[chatId]
        const savedProjects = saved ? [...saved.projects] : []
        const savedDismissed = saved?.dismissedSuggestions ? [...saved.dismissedSuggestions] : []
        return {
          ok: true,
          key: jointKey(bot, chatId),
          project: savedProjects[0] ?? null,
          projects: savedProjects,
          label: saved?.label ?? null,
          hidden: saved?.hidden === true,
          pinned: saved?.pinned === true,
          dismissedSuggestions: savedDismissed,
          updatedAt
        }
      })
    },

    async batchUpdate(input) {
      if (!isRecord(input) || !Array.isArray(input.updates) || input.updates.length === 0) {
        return { ok: false, error: 'updates 必须是非空数组', code: 'invalid_input' }
      }
      if (input.updates.length > MAX_BATCH_UPDATES) {
        return { ok: false, error: `单次批量更新最多支持 ${MAX_BATCH_UPDATES} 条`, code: 'invalid_input' }
      }
      const parsed: { bot: string; chatId: string; patch: ChatMetaPatch }[] = []
      for (const item of input.updates) {
        const checked = validateMetaUpdate(item)
        if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
        parsed.push({ bot: checked.bot, chatId: checked.chatId, patch: checked.patch })
      }
      return enqueueWrite(async (): Promise<BatchUpdateResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const next = withMetaBatch(map, parsed, updatedAt)
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        const updated: BatchUpdateItem[] = parsed.map((item) => {
          const saved = next.chats[item.bot]?.[item.chatId]
          const savedProjects = saved ? [...saved.projects] : []
          const savedDismissed = saved?.dismissedSuggestions ? [...saved.dismissedSuggestions] : []
          return {
            key: jointKey(item.bot, item.chatId),
            project: savedProjects[0] ?? null,
            projects: savedProjects,
            label: saved?.label ?? null,
            hidden: saved?.hidden === true,
            pinned: saved?.pinned === true,
            dismissedSuggestions: savedDismissed
          }
        })
        return { ok: true, updated, updatedAt }
      })
    },

    async setProjectIgnored(input) {
      if (!isRecord(input) || typeof input.project !== 'string' || typeof input.ignored !== 'boolean') {
        return { ok: false, error: 'project 必须是字符串且 ignored 必须是布尔值', code: 'invalid_input' }
      }
      const project = normalizeProjectName(input.project)
      if (!project) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      const ignored = input.ignored
      return enqueueWrite(async (): Promise<SetProjectIgnoredResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const next = withIgnoredProject(map, project, ignored)
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return {
          ok: true,
          project,
          ignored,
          ignoredProjects: [...(next.ignoredProjects ?? [])],
          updatedAt
        }
      })
    },

    async createProject(input) {
      if (!isRecord(input) || typeof input.project !== 'string') {
        return { ok: false, error: 'project 必须是字符串', code: 'invalid_input' }
      }
      const project = normalizeProjectName(input.project)
      if (!project) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      const chatRefs: ProjectChatRef[] = []
      if (input.chats !== undefined) {
        if (!Array.isArray(input.chats)) {
          return { ok: false, error: 'chats 必须是数组', code: 'invalid_input' }
        }
        if (input.chats.length > MAX_BATCH_UPDATES) {
          return {
            ok: false,
            error: `单次最多归入 ${MAX_BATCH_UPDATES} 条对话`,
            code: 'invalid_input'
          }
        }
        for (const item of input.chats) {
          const checked = cleanInput(item, ['bot', 'chatId'])
          if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
          chatRefs.push({ bot: checked.values.bot, chatId: checked.values.chatId })
        }
      }
      return enqueueWrite(async (): Promise<CreateProjectResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const { map: next, assignedCount, skippedAtLimit } = withCreatedProject(
          map,
          project,
          chatRefs,
          updatedAt
        )
        if (skippedAtLimit.length > 0) {
          return {
            ok: false,
            error: `有 ${skippedAtLimit.length} 条对话已达 ${MAX_PROJECTS_PER_CHAT} 个项目标签上限，请先移除旧标签后再归入`,
            code: 'project_limit_exceeded'
          }
        }
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return {
          ok: true,
          project,
          customProjects: [...(next.customProjects ?? [])],
          assignedCount,
          updatedAt
        }
      })
    },

    async renameProject(input) {
      if (!isRecord(input) || typeof input.from !== 'string' || typeof input.to !== 'string') {
        return { ok: false, error: 'from 和 to 必须是字符串', code: 'invalid_input' }
      }
      const from = normalizeProjectName(input.from)
      const to = normalizeProjectName(input.to)
      if (!from || !to) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      if (from === to) {
        return { ok: false, error: '新项目名与原名称相同', code: 'invalid_input' }
      }
      return enqueueWrite(async (): Promise<RenameProjectResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const fromLower = from.toLowerCase()
        const toLower = to.toLowerCase()
        if (fromLower !== toLower) {
          const existingLower = new Set(
            [
              ...collectMapProjectNames(map),
              ...(map.ignoredProjects ?? []),
              ...knownRepoProjects
            ].map((name) => name.toLowerCase())
          )
          if (existingLower.has(toLower)) {
            return {
              ok: false,
              error: `项目「${to}」已存在，请换一个名称`,
              code: 'already_exists'
            }
          }
        }
        const updatedAt = now()
        const { map: next, renamedChats } = withRenamedProject(map, from, to, updatedAt)
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return {
          ok: true,
          from,
          to,
          renamedChats,
          customProjects: [...(next.customProjects ?? [])],
          updatedAt
        }
      })
    },

    async deleteProject(input) {
      if (!isRecord(input) || typeof input.project !== 'string') {
        return { ok: false, error: 'project 必须是字符串', code: 'invalid_input' }
      }
      const project = normalizeProjectName(input.project)
      if (!project) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      return enqueueWrite(async (): Promise<DeleteProjectResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const { map: next, affectedChats } = withDeletedProject(map, project, updatedAt)
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return {
          ok: true,
          project,
          affectedChats,
          customProjects: [...(next.customProjects ?? [])],
          updatedAt
        }
      })
    },

    async setProjectChats(input) {
      if (!isRecord(input) || typeof input.project !== 'string') {
        return { ok: false, error: 'project 必须是字符串', code: 'invalid_input' }
      }
      const project = normalizeProjectName(input.project)
      if (!project) {
        return {
          ok: false,
          error: `项目名不能为空、不能超过 ${PROJECT_NAME_MAX} 个字符或包含换行`,
          code: 'invalid_input'
        }
      }
      const parseRefs = (raw: unknown, field: string): ProjectChatRef[] | string => {
        if (raw === undefined) return []
        if (!Array.isArray(raw)) return `${field} 必须是数组`
        if (raw.length > MAX_BATCH_UPDATES) return `单次 ${field} 最多支持 ${MAX_BATCH_UPDATES} 条`
        const out: ProjectChatRef[] = []
        for (const item of raw) {
          const checked = cleanInput(item, ['bot', 'chatId'])
          if (!checked.ok) return checked.error
          out.push({ bot: checked.values.bot, chatId: checked.values.chatId })
        }
        return out
      }
      const addRefs = parseRefs(input.add, 'add')
      if (typeof addRefs === 'string') return { ok: false, error: addRefs, code: 'invalid_input' }
      const removeRefs = parseRefs(input.remove, 'remove')
      if (typeof removeRefs === 'string') return { ok: false, error: removeRefs, code: 'invalid_input' }
      if (addRefs.length === 0 && removeRefs.length === 0) {
        return { ok: true, project, added: 0, removed: 0, updatedAt: now() }
      }
      return enqueueWrite(async (): Promise<SetProjectChatsResult> => {
        let map: ProjectChatMap
        try {
          map = await readMapStrict()
        } catch (error) {
          return { ok: false, error: `读取映射文件失败：${messageOf(error)}`, code: 'map_invalid' }
        }
        const updatedAt = now()
        const { map: next, added, removed, skippedAtLimit } = withProjectMembership(
          map,
          project,
          addRefs,
          removeRefs,
          updatedAt
        )
        if (skippedAtLimit.length > 0) {
          return {
            ok: false,
            error: `有 ${skippedAtLimit.length} 条对话已达 ${MAX_PROJECTS_PER_CHAT} 个项目标签上限，请先移除旧标签后再归入`,
            code: 'project_limit_exceeded'
          }
        }
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        return { ok: true, project, added, removed, updatedAt }
      })
    },

    async open(input, signal) {
      const checked = cleanInput(input, ['bot', 'chatId'])
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const bot = checked.values.bot
      const chatId = checked.values.chatId
      if (/^[-\r\n]/.test(chatId) || /[\r\n]/.test(bot)) {
        return { ok: false, error: 'Bot 名或聊天 ID 包含不支持的字符', code: 'invalid_input' }
      }
      try {
        const raw = await run(
          ['bot', 'chats', 'open', chatId, '--bot', bot, '--focus', '--json'],
          { timeoutMs: OPEN_TIMEOUT_MS, signal }
        )
        const parsed = parseJsonOutput(raw, '打开聊天')
        const failure = cliErrorFromParsed(parsed)
        if (failure) return { ok: false, error: failure, code: 'cli_failed' }
        // Automatically open/switch the target Bot's right sidebar to Project History (best-effort).
        await reopenHistoryPanel(signal)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: messageOf(error), code: errorCodeOf(error, 'open_failed') }
      }
    },

    async getAiSettings() {
      const stored = await loadAiSettings(homeDir)
      return toPublicAiSettings(stored, detectClis())
    },

    async updateAiSettings(patch) {
      if (!isRecord(patch)) return { ok: false, error: '设置参数必须是对象' }
      if (patch.mode !== undefined && !(AI_ENGINE_MODES as readonly string[]).includes(String(patch.mode))) {
        return { ok: false, error: '不支持的 AI 引擎模式' }
      }
      return enqueueWrite(async (): Promise<AiSettingsUpdateResult> => {
        try {
          const current = await loadAiSettings(homeDir)
          const next = applyAiSettingsPatch(current, patch as AiSettingsPatch)
          await saveAiSettings(homeDir, next)
          return { ok: true, settings: toPublicAiSettings(next, detectClis()) }
        } catch (error) {
          return { ok: false, error: `保存 AI 设置失败：${messageOf(error)}` }
        }
      })
    },

    async listAiModels(input) {
      const stored = await loadAiSettings(homeDir)
      const overridePatch: AiSettingsPatch = {}
      if (input?.mode && (AI_ENGINE_MODES as readonly string[]).includes(input.mode)) {
        overridePatch.mode = input.mode
        if (input.mode !== stored.mode && input.model === undefined) {
          overridePatch.model = ''
        }
      }
      if (typeof input?.model === 'string') overridePatch.model = input.model
      if (typeof input?.apiBase === 'string') overridePatch.apiBase = input.apiBase
      if (input?.clearApiKey === true) {
        overridePatch.clearApiKey = true
      } else if (typeof input?.apiKey === 'string' && input.apiKey.trim()) {
        overridePatch.apiKey = input.apiKey
      }
      const effective = applyAiSettingsPatch(stored, overridePatch)
      try {
        return await listAvailableAiModels({
          mode: effective.mode,
          settings: effective,
          homeDir,
          clis: detectClis(),
          fetchImpl: deps.fetchImpl,
          force: Boolean(input?.force)
        })
      } catch (error) {
        return { ok: false, error: messageOf(error), models: [] }
      }
    },

    async generateLabel(input, signal) {
      if (!isRecord(input)) return { ok: false, error: '请求参数必须是对象', code: 'invalid_input' }
      const checked = cleanInput(input, ['bot', 'chatId'])
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const aiSettings = await loadAiSettings(homeDir)
      if (aiSettings.mode === 'off') {
        return {
          ok: false,
          error: '尚未开启 AI 起名引擎，请在「备注名称」或「整理」页点击「配置 AI」选择本机 CLI 或 HTTP API',
          code: 'ai_not_configured'
        }
      }

      const req = beginAiRequest('single', input.requestId, signal)
      try {
        const effectiveTurns =
          input.contextTurns !== undefined
            ? normalizeContextTurns(input.contextTurns, aiSettings.contextTurns)
            : aiSettings.contextTurns
        const providedExcerpts = Array.isArray(input.excerpts)
          ? (input.excerpts as ChatExcerpt[])
          : undefined
        const loadedExcerpts =
          providedExcerpts && providedExcerpts.length > 0
            ? providedExcerpts
            : (await readExcerpts([checked.values.chatId], effectiveTurns))[checked.values.chatId]
        if (req.signal.aborted) {
          return { ok: false, error: '已取消 AI 起名', code: 'aborted' }
        }
        const ctx = extractLabelContext(
          {
            bot: checked.values.bot,
            chatId: checked.values.chatId,
            title: typeof input.title === 'string' ? input.title : null,
            projects: Array.isArray(input.projects)
              ? input.projects.filter((p): p is string => typeof p === 'string')
              : [],
            lastAsked: typeof input.lastAsked === 'string' ? input.lastAsked : null,
            lastSaid: typeof input.lastSaid === 'string' ? input.lastSaid : null,
            excerpts: loadedExcerpts,
            home: Boolean(input.home)
          },
          effectiveTurns,
          effectiveTurns === AI_CONTEXT_ALL ? { charBudget: ALL_CONTEXT_SINGLE_CHAR_BUDGET } : undefined
        )

        if (!ctx.hasSubstantiveContent) {
          const fb = fallbackLabelForChat(ctx)
          if (fb) return { ok: true, label: fb, model: 'rule-fallback', source: 'fallback' }
          return {
            ok: false,
            error: '该对话暂无足够问答内容可供 AI 提炼标题',
            code: 'insufficient_context'
          }
        }

        const lang: 'zh' | 'en' =
          input.lang === 'en' || input.lang === 'zh'
            ? input.lang
            : aiSettings.uiLanguage === 'en'
              ? 'en'
              : 'zh'
        const userPrompt = buildSingleLabelPrompt(ctx, lang)
        const startedAt = Date.now()
        const out = await runAi({
          settings: aiSettings,
          systemPrompt: aiLabelSystemPromptFor(lang),
          userPrompt,
          signal: req.signal
        })
        if (req.signal.aborted) {
          return { ok: false, error: '已取消 AI 起名', code: 'aborted' }
        }
        const label = sanitizeGeneratedLabel(out.raw)
        if (!label) {
          return { ok: false, error: '模型返回了空标题', code: 'empty_output' }
        }
        log(`history.generateLabel ok via ${out.provider}/${out.model} in ${Date.now() - startedAt}ms -> "${label}"`)
        return { ok: true, label, model: out.model, source: 'ai' }
      } catch (error) {
        const code = req.signal.aborted
          ? 'aborted'
          : error instanceof AiRunError
            ? error.code
            : errorCodeOf(error, 'ai_failed')
        log(`history.generateLabel failed (${code}): ${messageOf(error)}`)
        return {
          ok: false,
          error: code === 'aborted' ? '已取消 AI 起名' : messageOf(error),
          code
        }
      } finally {
        req.cleanup()
      }
    },

    async batchGenerateLabels(input, signal) {
      if (!isRecord(input) || !Array.isArray(input.chats) || input.chats.length === 0) {
        return { ok: false, error: 'chats 必须是非空数组', code: 'invalid_input' }
      }
      if (input.chats.length > MAX_BATCH_LABEL_CHATS) {
        return {
          ok: false,
          error: `单次批量生成最多支持 ${MAX_BATCH_LABEL_CHATS} 条对话`,
          code: 'invalid_input'
        }
      }

      const aiSettings = await loadAiSettings(homeDir)
      if (aiSettings.mode === 'off') {
        return {
          ok: false,
          error: '尚未开启 AI 起名引擎，请在「备注名称」或「整理」页点击「配置 AI」选择本机 CLI 或 HTTP API',
          code: 'ai_not_configured'
        }
      }

      const aiCandidates: ReturnType<typeof extractLabelContext>[] = []
      const fallbackItems: GeneratedLabelItem[] = []
      let skipped = 0
      const seenKeys = new Set<string>()
      const validRawItems: Array<{ bot: string; chatId: string; raw: Record<string, unknown> }> = []

      for (const rawItem of input.chats) {
        if (!isRecord(rawItem)) {
          return { ok: false, error: 'chats 元素必须是对象', code: 'invalid_input' }
        }
        const checked = cleanInput(rawItem, ['bot', 'chatId'])
        if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
        const key = jointKey(checked.values.bot, checked.values.chatId)
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        validRawItems.push({ bot: checked.values.bot, chatId: checked.values.chatId, raw: rawItem })
      }

      const req = beginAiRequest('batch', input.requestId, signal)
      try {
        const effectiveTurns =
          input.contextTurns !== undefined
            ? normalizeContextTurns(input.contextTurns, aiSettings.contextTurns)
            : aiSettings.contextTurns
        const idsToLoad = validRawItems
          .filter((item) => !Array.isArray(item.raw.excerpts) || item.raw.excerpts.length === 0)
          .map((item) => item.chatId)
        const excerptsBySession =
          idsToLoad.length > 0 ? await readExcerpts(idsToLoad, effectiveTurns) : {}
        if (req.signal.aborted) {
          return { ok: false, error: '已取消批量 AI 起名', code: 'aborted' }
        }

        for (const item of validRawItems) {
          const key = jointKey(item.bot, item.chatId)
          const rawItem = item.raw
          const itemExcerpts =
            Array.isArray(rawItem.excerpts) && rawItem.excerpts.length > 0
              ? (rawItem.excerpts as ChatExcerpt[])
              : excerptsBySession[item.chatId]
          const ctx = extractLabelContext(
            {
              bot: item.bot,
              chatId: item.chatId,
              title: typeof rawItem.title === 'string' ? rawItem.title : null,
              projects: Array.isArray(rawItem.projects)
                ? rawItem.projects.filter((p): p is string => typeof p === 'string')
                : [],
              lastAsked: typeof rawItem.lastAsked === 'string' ? rawItem.lastAsked : null,
              lastSaid: typeof rawItem.lastSaid === 'string' ? rawItem.lastSaid : null,
              excerpts: itemExcerpts,
              home: Boolean(rawItem.home)
            } as GenerateLabelChatInput,
            effectiveTurns,
            effectiveTurns === AI_CONTEXT_ALL ? { charBudget: ALL_CONTEXT_BATCH_ITEM_CHAR_BUDGET } : undefined
          )

          if (ctx.hasSubstantiveContent) {
            aiCandidates.push(ctx)
          } else {
            const fb = fallbackLabelForChat(ctx)
            if (fb) {
              fallbackItems.push({
                key,
                bot: ctx.bot,
                chatId: ctx.chatId,
                label: fb,
                source: 'fallback'
              })
            } else {
              skipped += 1
            }
          }
        }

        if (aiCandidates.length === 0) {
          if (fallbackItems.length > 0) {
            return { ok: true, items: fallbackItems, skipped, model: 'rule-fallback' }
          }
          return {
            ok: false,
            error: '这些对话均无足够问答内容可供 AI 提炼标题',
            code: 'insufficient_context'
          }
        }

        const lang: 'zh' | 'en' =
          input.lang === 'en' || input.lang === 'zh'
            ? input.lang
            : aiSettings.uiLanguage === 'en'
              ? 'en'
              : 'zh'
        const batches = chunkBatchLabelCandidates(aiCandidates, effectiveTurns)

        const startedAt = Date.now()
        const aiItems: GeneratedLabelItem[] = []
        let totalSkipped = skipped
        let usedModel = aiSettings.model || 'ai'
        let usedProvider: AiEngineMode = aiSettings.mode

        for (const batch of batches) {
          if (req.signal.aborted) {
            return { ok: false, error: '已取消批量 AI 起名', code: 'aborted' }
          }
          const expectedIds = batch.map((_, index) => `c${index + 1}`)
          const userPrompt = buildBatchLabelsPrompt(batch, lang)
          const out = await runAi({
            settings: aiSettings,
            systemPrompt: aiLabelSystemPromptFor(lang),
            userPrompt,
            signal: req.signal
          })
          if (req.signal.aborted) {
            return { ok: false, error: '已取消批量 AI 起名', code: 'aborted' }
          }
          usedModel = out.model
          usedProvider = out.provider
          const parsed = parseBatchLabelsOutput(out.raw, expectedIds)
          for (let index = 0; index < batch.length; index++) {
            const ctx = batch[index]
            const key = jointKey(ctx.bot, ctx.chatId)
            const label = parsed[`c${index + 1}`]
            if (label) {
              aiItems.push({ key, bot: ctx.bot, chatId: ctx.chatId, label, source: 'ai' })
            } else {
              const fb = fallbackLabelForChat(ctx)
              if (fb) {
                aiItems.push({ key, bot: ctx.bot, chatId: ctx.chatId, label: fb, source: 'fallback' })
              } else {
                totalSkipped += 1
              }
            }
          }
        }
        if (aiItems.length === 0 && fallbackItems.length === 0) {
          return { ok: false, error: '模型未返回可解析的批量标题 JSON', code: 'empty_output' }
        }
        log(
          `history.batchGenerateLabels ok via ${usedProvider}/${usedModel} (${batches.length} batch${batches.length > 1 ? 'es' : ''}) in ${Date.now() - startedAt}ms (${aiItems.length} ai, ${fallbackItems.length} fallback, ${totalSkipped} skipped)`
        )
        return { ok: true, items: [...aiItems, ...fallbackItems], skipped: totalSkipped, model: usedModel }
      } catch (error) {
        const code = req.signal.aborted
          ? 'aborted'
          : error instanceof AiRunError
            ? error.code
            : errorCodeOf(error, 'ai_failed')
        log(`history.batchGenerateLabels failed (${code}): ${messageOf(error)}`)
        return {
          ok: false,
          error: code === 'aborted' ? '已取消批量 AI 起名' : messageOf(error),
          code
        }
      } finally {
        req.cleanup()
      }
    },

    cancelAiNaming(input) {
      let cancelled = 0
      const targetId = isRecord(input) && typeof input.requestId === 'string' ? input.requestId.trim() : ''
      if (targetId) {
        const entry = activeAiRequests.get(targetId)
        if (entry) {
          entry.controller.abort()
          activeAiRequests.delete(targetId)
          cancelled += 1
        }
        return { ok: true, cancelled }
      }
      const scope =
        isRecord(input) && (input.scope === 'single' || input.scope === 'batch' || input.scope === 'all')
          ? input.scope
          : 'all'
      for (const [id, entry] of [...activeAiRequests.entries()]) {
        if (scope === 'all' || entry.scope === scope) {
          entry.controller.abort()
          activeAiRequests.delete(id)
          cancelled += 1
        }
      }
      return { ok: true, cancelled }
    },

    getUiState() {
      return {
        ...uiState,
        collapsedGroups: { ...uiState.collapsedGroups },
        recentJumps: uiState.recentJumps.map((item) => ({ ...item }))
      }
    },

    setUiState(patch) {
      if (!isRecord(patch)) {
        return {
          ...uiState,
          collapsedGroups: { ...uiState.collapsedGroups },
          recentJumps: uiState.recentJumps.map((item) => ({ ...item }))
        }
      }
      const next: PanelUiState = {
        ...uiState,
        collapsedGroups: { ...uiState.collapsedGroups },
        recentJumps: uiState.recentJumps.map((item) => ({ ...item })),
        updatedAt: now()
      }
      if (patch.tab === 'bot' || patch.tab === 'project' || patch.tab === 'triage') {
        next.tab = patch.tab as PanelTabId
      }
      if (typeof patch.scrollTop === 'number' && Number.isFinite(patch.scrollTop)) {
        next.scrollTop = Math.max(0, Math.round(patch.scrollTop))
      }
      if (typeof patch.query === 'string') {
        next.query = patch.query.slice(0, 200)
      }
      if (patch.selectedProject === null) {
        next.selectedProject = null
      } else if (typeof patch.selectedProject === 'string') {
        next.selectedProject = normalizeProjectName(patch.selectedProject) || null
      }
      if (typeof patch.onlyImportant === 'boolean') {
        next.onlyImportant = patch.onlyImportant
      }
      if (
        patch.fontScale === 'compact' ||
        patch.fontScale === 'standard' ||
        patch.fontScale === 'comfort'
      ) {
        next.fontScale = patch.fontScale as FontScale
      }
      if (isRecord(patch.collapsedGroups)) {
        const cleanGroups: Record<string, boolean> = {}
        for (const [key, val] of Object.entries(patch.collapsedGroups)) {
          if (typeof val === 'boolean' && key.length <= 200) cleanGroups[key] = val
        }
        next.collapsedGroups = cleanGroups
      }
      if (patch.lastOpenedKey === null) {
        next.lastOpenedKey = null
      } else if (typeof patch.lastOpenedKey === 'string') {
        next.lastOpenedKey = patch.lastOpenedKey.slice(0, 300)
      }
      if (Array.isArray(patch.recentJumps)) {
        const cleaned: JumpTrailItem[] = []
        const seen = new Set<string>()
        for (const rawItem of patch.recentJumps) {
          if (!isRecord(rawItem)) continue
          const key = typeof rawItem.key === 'string' ? rawItem.key.trim().slice(0, 300) : ''
          const bot = typeof rawItem.bot === 'string' ? rawItem.bot.trim().slice(0, 80) : ''
          const chatId = typeof rawItem.chatId === 'string' ? rawItem.chatId.trim().slice(0, 128) : ''
          const title = typeof rawItem.title === 'string' ? clipText(rawItem.title, 80) ?? '' : ''
          const project =
            typeof rawItem.project === 'string' ? normalizeProjectName(rawItem.project) || null : null
          const at =
            typeof rawItem.at === 'number' && Number.isFinite(rawItem.at) ? rawItem.at : next.updatedAt
          if (!key || !bot || !chatId || seen.has(key)) continue
          seen.add(key)
          cleaned.push({ key, bot, chatId, title: title || bot, project, at })
          if (cleaned.length >= 6) break
        }
        next.recentJumps = cleaned
      }
      uiState = next
      return {
        ...uiState,
        collapsedGroups: { ...uiState.collapsedGroups },
        recentJumps: uiState.recentJumps.map((item) => ({ ...item }))
      }
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const liveHost: LiveStatusHost = {
    async listWorkspaces() {
      if (!orca.host.has('workspace.list')) return []
      const res = await orca.host.call('workspace.list', { includeStatus: true })
      return res.workspaces.map((ws) => ({
        id: ws.id,
        kind: ws.kind,
        name: ws.name,
        project: ws.project ?? null,
        path: ws.path,
        status: ws.status
      }))
    },
    async listAgents(workspaceId: string) {
      if (!orca.host.has('agents.list')) return []
      const res = await orca.host.call('agents.list', { workspaceId })
      return res.agents.map((ag) => ({
        state: ag.state,
        stateStartedAt: ag.stateStartedAt,
        title: ag.title ?? null,
        task: ag.task ?? null
      }))
    }
  }
  const history = createProjectHistory({
    log: (message) => orca.log(message),
    liveHost
  })
  orca.panels.handle('history.cached', () => history.cached())
  orca.panels.handle('history.snapshot', () => history.snapshot())
  orca.panels.handle('history.botAvatar', (input) => history.botAvatar(input))
  orca.panels.handle('history.liveStatus', () => history.liveStatus())
  orca.panels.handle('history.assign', (input) => history.assign(input))
  orca.panels.handle('history.clear', (input) => history.clear(input))
  orca.panels.handle('history.updateMeta', (input) => history.updateMeta(input))
  orca.panels.handle('history.batchUpdate', (input) => history.batchUpdate(input))
  orca.panels.handle('history.setProjectIgnored', (input) => history.setProjectIgnored(input))
  orca.panels.handle('history.createProject', (input) => history.createProject(input))
  orca.panels.handle('history.renameProject', (input) => history.renameProject(input))
  orca.panels.handle('history.deleteProject', (input) => history.deleteProject(input))
  orca.panels.handle('history.setProjectChats', (input) => history.setProjectChats(input))
  orca.panels.handle('history.open', (input, ctx) => history.open(input, ctx.signal))
  orca.panels.handle('history.generateLabel', (input, ctx) => history.generateLabel(input, ctx.signal))
  orca.panels.handle('history.batchGenerateLabels', (input, ctx) =>
    history.batchGenerateLabels(input, ctx.signal)
  )
  orca.panels.handle('history.cancelAiNaming', (input) => history.cancelAiNaming(input))
  orca.panels.handle('history.getAiSettings', () => history.getAiSettings())
  orca.panels.handle('history.updateAiSettings', (input) => history.updateAiSettings(input))
  orca.panels.handle('history.listAiModels', (input) => history.listAiModels(input))
  orca.panels.handle('history.getUiState', () => history.getUiState())
  orca.panels.handle('history.setUiState', (input) => history.setUiState(input))
}
