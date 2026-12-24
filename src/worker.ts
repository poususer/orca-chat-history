import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  AI_LABEL_SYSTEM_PROMPT,
  buildBatchLabelsPrompt,
  buildSingleLabelPrompt,
  buildSnapshot,
  clipText,
  collectRepoBindings,
  computeLiveStatus,
  defaultPanelUiState,
  emptyMap,
  extractJournalMessageText,
  extractLabelContext,
  fallbackLabelForChat,
  isLowSignalSnippet,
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
  withIgnoredProject,
  withMeta,
  HistoryFormatError,
  type AssignResult,
  type BatchGenerateLabelsResult,
  type BatchUpdateItem,
  type BatchUpdateResult,
  type ChatExcerpt,
  type ChatMetaPatch,
  type ClearResult,
  type CliBot,
  type CliRepo,
  type FontScale,
  type GenerateLabelChatInput,
  type GenerateLabelResult,
  type GeneratedLabelItem,
  type HistoryAssignInput,
  type HistoryBatchGenerateLabelsInput,
  type HistoryBatchUpdateInput,
  type HistoryClearInput,
  type HistoryGenerateLabelInput,
  type HistoryOpenInput,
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
  type RawChat,
  type SetProjectIgnoredResult,
  type SnapshotCacheFile,
  type SnapshotFailure,
  type WorkspaceAgentInput,
  type WorkspaceStatusInput
} from './core.ts'

const MAP_RELATIVE = ['.orca', 'project-chat-map.json']
const CACHE_RELATIVE = ['.orca', 'project-chat-cache.json']
const BOTS_RELATIVE = ['.orca', 'bots']
const AVATAR_ASSET_DIR = ['assets', 'avatars']
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PLUGIN_KEY = 'local.project-history-panel'
const PANEL_ID = 'project-history-panel'
const BOT_CONCURRENCY = 4
const LIST_TIMEOUT_MS = 30000
const CHATS_TIMEOUT_MS = 30000
const OPEN_TIMEOUT_MS = 20000
const AI_LABEL_TIMEOUT_MS = 40000
const REOPEN_PANEL_TIMEOUT_MS = 8000
const DEFAULT_REOPEN_DELAY_MS = 120
const MAX_OUTPUT = 8 * 1024 * 1024
const MAX_CACHE_BYTES = 2 * 1024 * 1024
/** Strictly 0-credit free CodeBuddy CLI models (verified credit=0). */
export const FREE_AI_MODELS = ['hy4flash-free', 'deepseek-v4.1-flash'] as const

export type RunOrca = (
  args: readonly string[],
  options?: { timeoutMs?: number; signal?: AbortSignal }
) => Promise<string>

export type RunFreeAi = (input: {
  model: string
  systemPrompt: string
  userPrompt: string
  timeoutMs?: number
  signal?: AbortSignal
}) => Promise<string>

export type ReadSessionExcerpts = (
  sessionIds: readonly string[]
) => Promise<Record<string, ChatExcerpt[]>>

export type ResolvedOrca = { file: string; viaCmd: boolean }
export type ResolvedCodebuddy =
  | { kind: 'node-script'; node: string; script: string }
  | { kind: 'exec'; file: string; viaCmd: boolean }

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
  const maxExcerpts = options.maxExcerptsPerChat ?? 8
  const out: Record<string, ChatExcerpt[]> = {}

  let db: { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] }; close: () => void } | null = null
  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (
        location: string,
        opts?: { readOnly?: boolean; timeout?: number }
      ) => { prepare: (sql: string) => { all: (...params: unknown[]) => unknown[] }; close: () => void }
    }
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1500 })
    const listOrdinals = db.prepare(
      `SELECT ordinal FROM journal_items
       WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND message_role IN ('user', 'assistant')
       ORDER BY ordinal ASC`
    )

    for (const sid of uniqueIds) {
      try {
        const ordinalRows = listOrdinals.all(sid) as Array<{ ordinal?: number }>
        const ordinals = ordinalRows
          .map((r) => r.ordinal)
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
        if (ordinals.length === 0) continue

        const sampledIdx = sampleConversationIndices(ordinals.length, 32)
        const targetOrdinals = sampledIdx.map((i) => ordinals[i])
        const placeholders = targetOrdinals.map(() => '?').join(',')
        const detailRows = db
          .prepare(
            `SELECT ordinal, message_role, payload_json FROM journal_items
             WHERE session_id = ? AND hidden = 0 AND subagent_row = 0 AND ordinal IN (${placeholders})
             ORDER BY ordinal ASC`
          )
          .all(sid, ...targetOrdinals) as Array<{
          message_role?: string
          payload_json?: string
        }>

        const valid: ChatExcerpt[] = []
        for (const row of detailRows) {
          const role = row.message_role === 'user' || row.message_role === 'assistant' ? row.message_role : null
          if (!role) continue
          const text = extractJournalMessageText(row.payload_json)
          if (isLowSignalSnippet(text)) continue
          const clipped = clipText(text, 160)
          if (!clipped) continue
          valid.push({ role, text: clipped })
        }
        if (valid.length === 0) continue
        const finalIdx = sampleConversationIndices(valid.length, maxExcerpts)
        out[sid] = finalIdx.map((i) => valid[i])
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

export function resolveCodebuddyCommand(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (candidate: string) => boolean = existsSync
): ResolvedCodebuddy | null {
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join
  const configured = env.CODEBUDDY_CLI_COMMAND?.trim()
  if (configured && exists(configured)) {
    return { kind: 'exec', file: configured, viaCmd: platform === 'win32' && /\.(cmd|bat)$/i.test(configured) }
  }
  const pathValue = env.PATH ?? env.Path ?? ''
  const dirs = pathValue
    .split(platform === 'win32' ? ';' : ':')
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  if (platform === 'win32' && env.APPDATA) {
    const npmDir = joinPath(env.APPDATA, 'npm')
    if (!dirs.some((d) => d.toLowerCase() === npmDir.toLowerCase())) dirs.push(npmDir)
  }
  // Prefer launching the JS entry directly with node so Windows avoids cmd.exe quoting quirks.
  for (const dir of dirs) {
    const script = joinPath(dir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy')
    if (exists(script)) {
      return { kind: 'node-script', node: process.execPath, script }
    }
  }
  const names = platform === 'win32' ? ['codebuddy.exe', 'codebuddy.cmd', 'codebuddy.bat'] : ['codebuddy']
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = joinPath(dir, name)
      if (exists(candidate)) {
        return { kind: 'exec', file: candidate, viaCmd: platform === 'win32' && !/\.exe$/i.test(name) }
      }
    }
  }
  return null
}

export function parseCodebuddyJsonResult(stdout: string, stderr: string): string {
  const combinedErr = `${stderr}\n${stdout}`
  if (/\b429\b|frequency limit|rate limit|too many requests/i.test(combinedErr)) {
    throw new CliRunError('免费模型当前触发频率限制，请稍后重试', 'rate_limited')
  }
  const cleanOut = stdout.replace(/^\uFEFF/, '').trim()
  if (!cleanOut) {
    throw new CliRunError(clipText(stderr, 260) ?? '免费模型未返回内容', 'empty_output')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(cleanOut)
  } catch {
    throw new CliRunError(clipText(stderr || cleanOut, 260) ?? '免费模型返回格式异常', 'ai_failed')
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!isRecord(item) || item.type !== 'result') continue
    if (item.is_error === true) {
      const msg = typeof item.result === 'string' && item.result.trim() ? item.result.trim() : '免费模型返回错误'
      if (/\b429\b|frequency limit|rate limit/i.test(msg)) {
        throw new CliRunError('免费模型当前触发频率限制，请稍后重试', 'rate_limited')
      }
      throw new CliRunError(clipText(msg, 260) ?? msg, 'ai_failed')
    }
    if (typeof item.result === 'string' && item.result.trim()) {
      return item.result.trim()
    }
  }
  throw new CliRunError('免费模型未输出有效标题结果', 'empty_output')
}

export function runCodebuddyFreeAi(
  input: {
    model: string
    systemPrompt: string
    userPrompt: string
    timeoutMs?: number
    signal?: AbortSignal
  },
  resolvedOverride?: ResolvedCodebuddy | null
): Promise<string> {
  const resolved = resolvedOverride !== undefined ? resolvedOverride : resolveCodebuddyCommand()
  if (!resolved) {
    return Promise.reject(new CliRunError('本机未检测到 codebuddy CLI，无法使用免费 AI 生成', 'cli_missing'))
  }
  const timeoutMs = input.timeoutMs ?? AI_LABEL_TIMEOUT_MS
  const cliArgs = [
    '-p',
    '--output-format',
    'json',
    '--no-session-persistence',
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    '--max-turns',
    '1',
    '--model',
    input.model
  ]

  let file: string
  let spawnArgs: string[]
  let verbatim = false
  if (resolved.kind === 'node-script') {
    file = resolved.node
    spawnArgs = [resolved.script, ...cliArgs]
  } else if (resolved.viaCmd) {
    const commandLine = [resolved.file, ...cliArgs].map(quoteForCmd).join(' ')
    file = process.env.ComSpec || 'cmd.exe'
    spawnArgs = ['/d', '/s', '/c', `"${commandLine}"`]
    verbatim = true
  } else {
    file = resolved.file
    spawnArgs = cliArgs
  }

  const fullPrompt = `${input.systemPrompt}\n\n${input.userPrompt}\n`

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, spawnArgs, {
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        stdio: ['pipe', 'pipe', 'pipe']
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
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      aborted = true
      child.kill()
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    if (input.signal?.aborted) onAbort()
    else input.signal?.addEventListener('abort', onAbort, { once: true })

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
        if (aborted) reject(new CliRunError('AI 生成已取消', 'aborted'))
        else if (timedOut) reject(new CliRunError(`免费模型响应超时（${Math.round(timeoutMs / 1000)}s）`, 'timeout'))
        else if (tooLarge) reject(new CliRunError('免费模型输出过大', 'output_too_large'))
        else {
          try {
            const text = parseCodebuddyJsonResult(stdout, stderr)
            resolve(text)
          } catch (error) {
            if (code !== 0 && !(error instanceof CliRunError)) {
              reject(new CliRunError(cliFailureText(stdout, stderr, code), 'ai_failed'))
            } else {
              reject(error)
            }
          }
        }
      })
    })
    try {
      child.stdin?.end(fullPrompt, 'utf8')
    } catch {
      // Ignore broken pipe if child exited immediately; close handler will report error.
    }
  })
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  if (!hasProjects && !hasProject && !hasLabel && !hasHidden && !hasPinned) {
    return { ok: false, error: '至少需要修改 projects、project、label、hidden 或 pinned 之一' }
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

export async function syncBotAvatars(
  homeDir: string,
  pluginDir: string
): Promise<Record<string, string>> {
  const botsRoot = path.join(homeDir, ...BOTS_RELATIVE)
  let entries: string[]
  try {
    entries = await readdir(botsRoot)
  } catch {
    return {}
  }
  const destDir = path.join(pluginDir, ...AVATAR_ASSET_DIR)
  const avatars: Record<string, string> = {}
  let dirReady = false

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
    const fileName = `${dirName}${ext}`
    const destPath = path.join(destDir, fileName)
    try {
      const srcStat = await stat(sourceFile)
      let needCopy = true
      try {
        const dstStat = await stat(destPath)
        if (dstStat.size === srcStat.size && dstStat.mtimeMs >= srcStat.mtimeMs) {
          needCopy = false
        }
      } catch {
        needCopy = true
      }
      if (needCopy) {
        if (!dirReady) {
          await mkdir(destDir, { recursive: true })
          dirReady = true
        }
        await copyFile(sourceFile, destPath)
      }
      avatars[botName] = `assets/avatars/${fileName}`
    } catch {
      // Best-effort avatar copy; never break snapshot loading.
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

  const avatarsPromise = syncBotAvatars(homeDir, options.pluginDir ?? PLUGIN_ROOT)

  const [chatResults, docs, mapResult, repos, botAvatars] = await Promise.all([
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

  return buildSnapshot({
    now: now(),
    bots: botList.bots,
    fetched,
    repos,
    map: mapResult.map,
    repoBindings: collected.bindings,
    botAvatars,
    failures,
    warnings
  })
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
  liveStatus(): Promise<LiveStatusSnapshot>
  assign(input: HistoryAssignInput): Promise<AssignResult>
  clear(input: HistoryClearInput): Promise<ClearResult>
  updateMeta(input: HistoryUpdateMetaInput): Promise<MetaResult>
  batchUpdate(input: HistoryBatchUpdateInput): Promise<BatchUpdateResult>
  setProjectIgnored(input: HistorySetProjectIgnoredInput): Promise<SetProjectIgnoredResult>
  open(input: HistoryOpenInput, signal?: AbortSignal): Promise<OpenResult>
  generateLabel(input: HistoryGenerateLabelInput, signal?: AbortSignal): Promise<GenerateLabelResult>
  batchGenerateLabels(
    input: HistoryBatchGenerateLabelsInput,
    signal?: AbortSignal
  ): Promise<BatchGenerateLabelsResult>
  getUiState(): PanelUiState
  setUiState(patch: PanelUiStatePatch): PanelUiState
}

export type LiveStatusHost = {
  listWorkspaces(): Promise<WorkspaceStatusInput[]>
  listAgents?(workspaceId: string): Promise<WorkspaceAgentInput[]>
}

export type HistoryDeps = {
  run?: RunOrca
  runAi?: RunFreeAi
  readExcerpts?: ReadSessionExcerpts
  sessionDbPath?: string
  aiModels?: readonly string[]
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
  const runAi: RunFreeAi = deps.runAi ?? ((input) => runCodebuddyFreeAi(input))
  const aiModels = deps.aiModels && deps.aiModels.length > 0 ? deps.aiModels : FREE_AI_MODELS
  const homeDir = deps.homeDir ?? os.homedir()
  const log = deps.log ?? (() => {})
  const readExcerpts: ReadSessionExcerpts =
    deps.readExcerpts ??
    ((ids) =>
      readLocalSessionExcerpts(ids, {
        dbPath: deps.sessionDbPath ?? resolveOrcaSessionDbPath(homeDir),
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
      if (knownBotNames.length === 0) {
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
        return {
          ok: true,
          key: jointKey(bot, chatId),
          project: savedProjects[0] ?? null,
          projects: savedProjects,
          label: saved?.label ?? null,
          hidden: saved?.hidden === true,
          pinned: saved?.pinned === true,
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
        let next = map
        for (const item of parsed) {
          next = withMeta(next, item.bot, item.chatId, item.patch, updatedAt)
        }
        try {
          await writeMapAtomic(mapPath, next)
        } catch (error) {
          return { ok: false, error: `写入映射文件失败：${messageOf(error)}`, code: 'write_failed' }
        }
        const updated: BatchUpdateItem[] = parsed.map((item) => {
          const saved = next.chats[item.bot]?.[item.chatId]
          const savedProjects = saved ? [...saved.projects] : []
          return {
            key: jointKey(item.bot, item.chatId),
            project: savedProjects[0] ?? null,
            projects: savedProjects,
            label: saved?.label ?? null,
            hidden: saved?.hidden === true,
            pinned: saved?.pinned === true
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

    async generateLabel(input, signal) {
      if (!isRecord(input)) return { ok: false, error: '请求参数必须是对象', code: 'invalid_input' }
      const checked = cleanInput(input, ['bot', 'chatId'])
      if (!checked.ok) return { ok: false, error: checked.error, code: 'invalid_input' }
      const providedExcerpts = Array.isArray(input.excerpts)
        ? (input.excerpts as ChatExcerpt[])
        : undefined
      const loadedExcerpts =
        providedExcerpts && providedExcerpts.length > 0
          ? providedExcerpts
          : (await readExcerpts([checked.values.chatId]))[checked.values.chatId]
      const ctx = extractLabelContext({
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
      })

      if (!ctx.hasSubstantiveContent) {
        const fb = fallbackLabelForChat(ctx)
        if (fb) return { ok: true, label: fb, model: 'rule-fallback', source: 'fallback' }
        return {
          ok: false,
          error: '该对话暂无足够问答内容可供 AI 提炼标题',
          code: 'insufficient_context'
        }
      }

      const userPrompt = buildSingleLabelPrompt(ctx)
      let lastError: unknown = null
      for (const model of aiModels) {
        if (signal?.aborted) return { ok: false, error: 'AI 生成已取消', code: 'aborted' }
        try {
          const startedAt = Date.now()
          const raw = await runAi({
            model,
            systemPrompt: AI_LABEL_SYSTEM_PROMPT,
            userPrompt,
            timeoutMs: AI_LABEL_TIMEOUT_MS,
            signal
          })
          const label = sanitizeGeneratedLabel(raw)
          if (!label) {
            lastError = new CliRunError('免费模型返回空标题', 'empty_output')
            continue
          }
          log(`history.generateLabel ok via ${model} in ${Date.now() - startedAt}ms -> "${label}"`)
          return { ok: true, label, model, source: 'ai' }
        } catch (error) {
          lastError = error
          const code = errorCodeOf(error, 'ai_failed')
          log(`history.generateLabel failed via ${model} (${code}): ${messageOf(error)}`)
          if (code === 'aborted' || code === 'cli_missing') {
            return { ok: false, error: messageOf(error), code }
          }
        }
      }

      const fb = fallbackLabelForChat(ctx)
      if (fb) return { ok: true, label: fb, model: 'rule-fallback', source: 'fallback' }
      return {
        ok: false,
        error: lastError ? messageOf(lastError) : '免费模型生成失败',
        code: lastError ? errorCodeOf(lastError, 'ai_failed') : 'ai_failed'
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

      const idsToLoad = validRawItems
        .filter((item) => !Array.isArray(item.raw.excerpts) || item.raw.excerpts.length === 0)
        .map((item) => item.chatId)
      const excerptsBySession = idsToLoad.length > 0 ? await readExcerpts(idsToLoad) : {}

      for (const item of validRawItems) {
        const key = jointKey(item.bot, item.chatId)
        const rawItem = item.raw
        const itemExcerpts =
          Array.isArray(rawItem.excerpts) && rawItem.excerpts.length > 0
            ? (rawItem.excerpts as ChatExcerpt[])
            : excerptsBySession[item.chatId]
        const ctx = extractLabelContext({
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
        } as GenerateLabelChatInput)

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

      const expectedIds = aiCandidates.map((_, index) => `c${index + 1}`)
      const userPrompt = buildBatchLabelsPrompt(aiCandidates)
      let lastError: unknown = null

      for (const model of aiModels) {
        if (signal?.aborted) return { ok: false, error: 'AI 生成已取消', code: 'aborted' }
        try {
          const startedAt = Date.now()
          const raw = await runAi({
            model,
            systemPrompt: AI_LABEL_SYSTEM_PROMPT,
            userPrompt,
            timeoutMs: AI_LABEL_TIMEOUT_MS,
            signal
          })
          const parsed = parseBatchLabelsOutput(raw, expectedIds)
          const aiItems: GeneratedLabelItem[] = []
          let skippedForAttempt = skipped
          for (let index = 0; index < aiCandidates.length; index++) {
            const ctx = aiCandidates[index]
            const key = jointKey(ctx.bot, ctx.chatId)
            const label = parsed[`c${index + 1}`]
            if (label) {
              aiItems.push({ key, bot: ctx.bot, chatId: ctx.chatId, label, source: 'ai' })
            } else {
              const fb = fallbackLabelForChat(ctx)
              if (fb) {
                aiItems.push({ key, bot: ctx.bot, chatId: ctx.chatId, label: fb, source: 'fallback' })
              } else {
                skippedForAttempt += 1
              }
            }
          }
          if (aiItems.length === 0 && fallbackItems.length === 0) {
            lastError = new CliRunError('免费模型未返回可解析的批量标题', 'empty_output')
            continue
          }
          log(
            `history.batchGenerateLabels ok via ${model} in ${Date.now() - startedAt}ms (${aiItems.length} ai, ${fallbackItems.length} fallback, ${skippedForAttempt} skipped)`
          )
          return { ok: true, items: [...aiItems, ...fallbackItems], skipped: skippedForAttempt, model }
        } catch (error) {
          lastError = error
          const code = errorCodeOf(error, 'ai_failed')
          log(`history.batchGenerateLabels failed via ${model} (${code}): ${messageOf(error)}`)
          if (code === 'aborted' || code === 'cli_missing') {
            return { ok: false, error: messageOf(error), code }
          }
        }
      }

      if (fallbackItems.length > 0) {
        return { ok: true, items: fallbackItems, skipped: skipped + aiCandidates.length, model: 'rule-fallback' }
      }
      return {
        ok: false,
        error: lastError ? messageOf(lastError) : '免费模型批量生成失败',
        code: lastError ? errorCodeOf(lastError, 'ai_failed') : 'ai_failed'
      }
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
  orca.panels.handle('history.liveStatus', () => history.liveStatus())
  orca.panels.handle('history.assign', (input) => history.assign(input))
  orca.panels.handle('history.clear', (input) => history.clear(input))
  orca.panels.handle('history.updateMeta', (input) => history.updateMeta(input))
  orca.panels.handle('history.batchUpdate', (input) => history.batchUpdate(input))
  orca.panels.handle('history.setProjectIgnored', (input) => history.setProjectIgnored(input))
  orca.panels.handle('history.open', (input, ctx) => history.open(input, ctx.signal))
  orca.panels.handle('history.generateLabel', (input, ctx) => history.generateLabel(input, ctx.signal))
  orca.panels.handle('history.batchGenerateLabels', (input, ctx) =>
    history.batchGenerateLabels(input, ctx.signal)
  )
  orca.panels.handle('history.getUiState', () => history.getUiState())
  orca.panels.handle('history.setUiState', (input) => history.setUiState(input))
}
