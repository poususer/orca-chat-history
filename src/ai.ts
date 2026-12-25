// Configurable, tool-less AI engine for chat title generation.
// Modeled after orca-video-reader's Quarantined Reader: zero hardcoded vendor lock-in,
// supports local agent CLIs (Codex, Antigravity, Claude Code, CodeBuddy) and any OpenAI-compatible HTTP API / Ollama.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { clipText, isRecord } from './core.ts'

export const AI_ENGINE_MODES = [
  'off',
  'cli_codex',
  'cli_agy',
  'cli_claude',
  'cli_codebuddy',
  'http'
] as const

export type AiEngineMode = (typeof AI_ENGINE_MODES)[number]

export const AI_CONTEXT_ALL = 0 as const
export const AI_CONTEXT_TURN_OPTIONS = [4, AI_CONTEXT_ALL] as const
export type AiContextTurns = (typeof AI_CONTEXT_TURN_OPTIONS)[number]

export function isAllContextTurns(value: number): boolean {
  return value === AI_CONTEXT_ALL
}

export const UI_LANGUAGE_OPTIONS = ['auto', 'en', 'zh'] as const
export type UiLanguagePref = (typeof UI_LANGUAGE_OPTIONS)[number]

export type AiHttpPresetId = 'siliconflow' | 'dashscope' | 'deepseek' | 'openai' | 'ollama' | 'custom'

export type AiHttpPreset = {
  id: AiHttpPresetId
  label: string
  apiBase: string
  model: string
  needsKey: boolean
}

export const AI_HTTP_PRESETS: readonly AiHttpPreset[] = [
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    apiBase: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    needsKey: true
  },
  {
    id: 'dashscope',
    label: '阿里云百炼 DashScope',
    apiBase: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-turbo',
    needsKey: true
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    apiBase: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    needsKey: true
  },
  {
    id: 'openai',
    label: 'OpenAI',
    apiBase: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    needsKey: true
  },
  {
    id: 'ollama',
    label: '本机 Ollama（免 Key）',
    apiBase: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    needsKey: false
  },
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口',
    apiBase: '',
    model: '',
    needsKey: true
  }
]

export type CliAvailability = {
  codex: { ready: boolean; path: string | null }
  agy: { ready: boolean; path: string | null }
  claude: { ready: boolean; path: string | null }
  codebuddy: { ready: boolean; path: string | null }
}

export type StoredAiSettings = {
  version: 1
  mode: AiEngineMode
  model: string
  apiBase: string
  apiKey: string
  apiKeysBySlot: Record<string, string>
  useMultiTurnContext: boolean
  contextTurns: AiContextTurns
  uiLanguage: UiLanguagePref
}

export type PublicAiSettings = {
  mode: AiEngineMode
  model: string
  apiBase: string
  hasApiKey: boolean
  apiKeyMasked: string
  apiKeysMasked: Record<string, string>
  useMultiTurnContext: boolean
  contextTurns: AiContextTurns
  uiLanguage: UiLanguagePref
  clis: CliAvailability
}

export type AiSettingsPatch = {
  mode?: AiEngineMode
  model?: string
  apiBase?: string
  apiKey?: string
  clearApiKey?: boolean
  useMultiTurnContext?: boolean
  contextTurns?: number
  uiLanguage?: UiLanguagePref
}

export type ListAiModelsInput = {
  mode?: AiEngineMode
  model?: string
  apiBase?: string
  apiKey?: string
  clearApiKey?: boolean
  force?: boolean
}

export type ListAiModelsResult =
  | { ok: true; source: string; models: string[]; warning?: string }
  | { ok: false; error: string; models: string[] }

export type AiSettingsUpdateResult =
  | { ok: true; settings: PublicAiSettings }
  | { ok: false; error: string }

export class AiRunError extends Error {
  code: string

  constructor(message: string, code: string) {
    super(message)
    this.name = 'AiRunError'
    this.code = code
  }
}

const AI_SETTINGS_RELATIVE = ['.orca', 'project-history-ai.json']
const AI_CLI_TIMEOUT_MS = 60_000
const AI_HTTP_TIMEOUT_MS = 30_000
const MAX_CLI_STDOUT = 4 * 1024 * 1024
const MODEL_NAME_RE = /^[A-Za-z0-9._:/-]+$/

export function aiSettingsPathFor(homeDir: string): string {
  return path.join(homeDir, ...AI_SETTINGS_RELATIVE)
}

export function normalizeContextTurns(value: unknown, fallback: AiContextTurns = 4): AiContextTurns {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'all') return AI_CONTEXT_ALL
  const num = typeof value === 'number' ? Math.round(value) : Number(value)
  if (!Number.isFinite(num)) return fallback
  const rounded = Math.round(num)
  if (rounded === 0) return AI_CONTEXT_ALL
  if (rounded < 0) return fallback
  return 4
}

export function defaultStoredAiSettings(): StoredAiSettings {
  return {
    version: 1,
    mode: 'off',
    model: '',
    apiBase: AI_HTTP_PRESETS[0].apiBase,
    apiKey: '',
    apiKeysBySlot: {},
    useMultiTurnContext: true,
    contextTurns: 4,
    uiLanguage: 'auto'
  }
}

export function detectHttpPresetSlot(apiBase: string): AiHttpPresetId {
  const clean = String(apiBase || '').trim().replace(/\/+$/, '').toLowerCase()
  if (!clean) return 'custom'
  for (const preset of AI_HTTP_PRESETS) {
    if (preset.apiBase && preset.apiBase.toLowerCase() === clean) return preset.id
  }
  if (/siliconflow\.cn/i.test(clean)) return 'siliconflow'
  if (/dashscope\.aliyuncs\.com/i.test(clean)) return 'dashscope'
  if (/api\.deepseek\.com/i.test(clean)) return 'deepseek'
  if (/api\.openai\.com/i.test(clean)) return 'openai'
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(clean)) return 'ollama'
  return 'custom'
}

export function maskSecret(secret: string): string {
  const s = String(secret || '').trim()
  if (!s) return ''
  if (s.length <= 8) return `${s.slice(0, 2)}••••`
  return `${s.slice(0, 4)}••••${s.slice(-4)}`
}

export function normalizeStoredAiSettings(raw: unknown): StoredAiSettings {
  const base = defaultStoredAiSettings()
  if (!isRecord(raw)) return base
  const mode =
    typeof raw.mode === 'string' && (AI_ENGINE_MODES as readonly string[]).includes(raw.mode)
      ? (raw.mode as AiEngineMode)
      : 'off'
  const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : ''
  const apiBase =
    typeof raw.apiBase === 'string' && raw.apiBase.trim()
      ? raw.apiBase.trim().slice(0, 300)
      : base.apiBase
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
  const apiKeysBySlot: Record<string, string> = {}
  if (isRecord(raw.apiKeysBySlot)) {
    for (const [slot, val] of Object.entries(raw.apiKeysBySlot)) {
      if (typeof val === 'string' && val.trim() && slot.length <= 32) {
        apiKeysBySlot[slot] = val.trim()
      }
    }
  }
  const activeSlot = detectHttpPresetSlot(apiBase)
  if (apiKey && !apiKeysBySlot[activeSlot]) {
    apiKeysBySlot[activeSlot] = apiKey
  }
  const legacyMulti =
    typeof raw.useMultiTurnContext === 'boolean' ? raw.useMultiTurnContext : true
  const contextTurns: AiContextTurns =
    raw.contextTurns !== undefined
      ? normalizeContextTurns(raw.contextTurns, 4)
      : 4
  const useMultiTurnContext = true
  const uiLanguage: UiLanguagePref =
    typeof raw.uiLanguage === 'string' && (UI_LANGUAGE_OPTIONS as readonly string[]).includes(raw.uiLanguage)
      ? (raw.uiLanguage as UiLanguagePref)
      : 'auto'
  return {
    version: 1,
    mode,
    model,
    apiBase,
    apiKey: apiKeysBySlot[activeSlot] || apiKey,
    apiKeysBySlot,
    useMultiTurnContext,
    contextTurns,
    uiLanguage
  }
}

export function applyAiSettingsPatch(
  current: StoredAiSettings,
  patch: AiSettingsPatch
): StoredAiSettings {
  const next: StoredAiSettings = {
    ...current,
    apiKeysBySlot: { ...current.apiKeysBySlot }
  }
  if (patch.mode !== undefined && (AI_ENGINE_MODES as readonly string[]).includes(patch.mode)) {
    next.mode = patch.mode
  }
  if (typeof patch.model === 'string') {
    next.model = patch.model.trim().slice(0, 120)
  }
  if (typeof patch.apiBase === 'string') {
    next.apiBase = patch.apiBase.trim().slice(0, 300)
  }
  if (patch.contextTurns !== undefined) {
    next.contextTurns = normalizeContextTurns(patch.contextTurns, next.contextTurns)
    next.useMultiTurnContext = true
  } else if (typeof patch.useMultiTurnContext === 'boolean') {
    next.useMultiTurnContext = true
    next.contextTurns = normalizeContextTurns(next.contextTurns, 4)
  }
  if (patch.uiLanguage !== undefined && (UI_LANGUAGE_OPTIONS as readonly string[]).includes(patch.uiLanguage)) {
    next.uiLanguage = patch.uiLanguage
  }
  const slot = detectHttpPresetSlot(next.apiBase)
  if (patch.clearApiKey === true) {
    delete next.apiKeysBySlot[slot]
    next.apiKey = ''
  } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
    const cleanKey = patch.apiKey.trim()
    next.apiKeysBySlot[slot] = cleanKey
    next.apiKey = cleanKey
  } else {
    next.apiKey = next.apiKeysBySlot[slot] || ''
  }
  return next
}

export function toPublicAiSettings(
  stored: StoredAiSettings,
  clis: CliAvailability
): PublicAiSettings {
  const slot = detectHttpPresetSlot(stored.apiBase)
  const effectiveKey = stored.apiKeysBySlot[slot] || stored.apiKey || ''
  const apiKeysMasked: Record<string, string> = {}
  for (const [k, v] of Object.entries(stored.apiKeysBySlot)) {
    const m = maskSecret(v)
    if (m) apiKeysMasked[k] = m
  }
  return {
    mode: stored.mode,
    model: stored.model,
    apiBase: stored.apiBase,
    hasApiKey: Boolean(effectiveKey),
    apiKeyMasked: maskSecret(effectiveKey),
    apiKeysMasked,
    useMultiTurnContext: stored.useMultiTurnContext,
    contextTurns: stored.contextTurns,
    uiLanguage: stored.uiLanguage,
    clis
  }
}

export async function loadAiSettings(homeDir: string): Promise<StoredAiSettings> {
  const filePath = aiSettingsPathFor(homeDir)
  try {
    const text = await readFile(filePath, 'utf8')
    return normalizeStoredAiSettings(JSON.parse(text.replace(/^\uFEFF/, '')))
  } catch {
    return defaultStoredAiSettings()
  }
}

export async function saveAiSettings(homeDir: string, settings: StoredAiSettings): Promise<void> {
  const targetPath = aiSettingsPathFor(homeDir)
  const dir = path.dirname(targetPath)
  await mkdir(dir, { recursive: true })
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now().toString(36)}.tmp`
  )
  try {
    await writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(tempPath, targetPath)
    if (process.platform !== 'win32') {
      await chmod(targetPath, 0o600).catch(() => {})
    }
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function findCliBinary(
  name: string,
  extraPaths: readonly string[] = [],
  options: {
    allowShellShim?: boolean
    env?: Record<string, string | undefined>
    platform?: NodeJS.Platform
    exists?: (candidate: string) => boolean
  } = {}
): string | null {
  const allowShellShim = options.allowShellShim !== false
  const platform = options.platform ?? process.platform
  const isWin = platform === 'win32'
  const exists = options.exists ?? existsSync
  const env = options.env ?? process.env
  const joinPath = isWin ? path.win32.join : path.posix.join

  let shellShimFallback: string | null = null
  const consider = (candidate: string): string | null => {
    if (!candidate || !exists(candidate)) return null
    if (!isWin) return candidate
    if (/\.exe$/i.test(candidate)) return candidate
    if (/\.(cmd|bat)$/i.test(candidate)) {
      if (allowShellShim && !shellShimFallback) shellShimFallback = candidate
      return null
    }
    if (!/\.ps1$/i.test(candidate) && !shellShimFallback) {
      shellShimFallback = candidate
    }
    return null
  }

  for (const p of extraPaths) {
    const hit = consider(p)
    if (hit) return hit
  }

  const pathValue = env.PATH ?? env.Path ?? ''
  const dirs = pathValue.split(isWin ? ';' : ':')
  const names = isWin
    ? allowShellShim
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`]
      : [`${name}.exe`]
    : [name]

  for (const fileName of names) {
    for (let i = 0; i < dirs.length; i++) {
      const dir = dirs[i].trim().replace(/^"|"$/g, '')
      if (!dir) continue
      const hit = consider(joinPath(dir, fileName))
      if (hit) return hit
    }
  }
  return shellShimFallback
}

const CLI_DETECT_TTL_MS = 15_000
let cliDetectCache: { key: string; at: number; value: CliAvailability } | null = null

export function detectAiClis(
  homeDir: string = os.homedir(),
  env: Record<string, string | undefined> = process.env
): CliAvailability {
  const pathValue = env.PATH ?? env.Path ?? ''
  const cacheKey = `${homeDir}\0${env.APPDATA ?? ''}\0${env.LOCALAPPDATA ?? ''}\0${pathValue}`
  const nowTs = Date.now()
  if (cliDetectCache && cliDetectCache.key === cacheKey && nowTs - cliDetectCache.at <= CLI_DETECT_TTL_MS) {
    const c = cliDetectCache.value
    return {
      codex: { ...c.codex },
      agy: { ...c.agy },
      claude: { ...c.claude },
      codebuddy: { ...c.codebuddy }
    }
  }
  const isWin = process.platform === 'win32'
  const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')

  // Deduplicate existing PATH dirs once so all 4 CLI lookups skip missing dirs in O(1).
  const rawDirs = pathValue.split(isWin ? ';' : ':')
  const seenDirs = new Set<string>()
  const existingDirs: string[] = []
  for (let i = 0; i < rawDirs.length; i++) {
    const d = rawDirs[i].trim().replace(/^"|"$/g, '')
    if (!d) continue
    const norm = isWin ? d.toLowerCase() : d
    if (seenDirs.has(norm)) continue
    seenDirs.add(norm)
    if (existsSync(d)) existingDirs.push(d)
  }
  const compactEnv = { ...env, PATH: existingDirs.join(isWin ? ';' : ':'), Path: undefined }

  const codex = findCliBinary(
    'codex',
    isWin
      ? [path.join(appData, 'npm', 'codex.cmd')]
      : ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'],
    { env: compactEnv }
  )
  // Strictly require native .exe for agy on Windows because --print passes text in argv.
  const agy = findCliBinary(
    'agy',
    isWin
      ? [
          path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'agy.exe'),
          path.join(localAppData, 'Programs', 'Antigravity', 'agy.exe')
        ]
      : ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'],
    { allowShellShim: false, env: compactEnv }
  )
  const claude = findCliBinary(
    'claude',
    isWin
      ? [path.join(homeDir, '.local', 'bin', 'claude.exe'), path.join(appData, 'npm', 'claude.cmd')]
      : [
          path.join(homeDir, '.local', 'bin', 'claude'),
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude'
        ],
    { env: compactEnv }
  )
  const codebuddyScript = path.join(
    appData,
    'npm',
    'node_modules',
    '@tencent-ai',
    'codebuddy-code',
    'bin',
    'codebuddy'
  )
  const codebuddy =
    isWin && existsSync(codebuddyScript)
      ? codebuddyScript
      : findCliBinary(
          'codebuddy',
          isWin
            ? [path.join(appData, 'npm', 'codebuddy.cmd')]
            : ['/opt/homebrew/bin/codebuddy', '/usr/local/bin/codebuddy'],
          { env: compactEnv }
        )

  const result: CliAvailability = {
    codex: { ready: Boolean(codex), path: codex },
    agy: { ready: Boolean(agy), path: agy },
    claude: { ready: Boolean(claude), path: claude },
    codebuddy: { ready: Boolean(codebuddy), path: codebuddy }
  }
  cliDetectCache = { key: cacheKey, at: nowTs, value: result }
  return {
    codex: { ...result.codex },
    agy: { ...result.agy },
    claude: { ...result.claude },
    codebuddy: { ...result.codebuddy }
  }
}

export function parseCodebuddyJsonResult(stdout: string, stderr: string): string {
  const combinedErr = `${stderr}\n${stdout}`
  if (/\b429\b|frequency limit|rate limit|too many requests/i.test(combinedErr)) {
    throw new AiRunError('模型当前触发频率限制，请稍后重试或切换模型', 'rate_limited')
  }
  const cleanOut = stdout.replace(/^\uFEFF/, '').trim()
  if (!cleanOut) {
    throw new AiRunError(clipText(stderr, 260) ?? 'CodeBuddy CLI 未返回内容', 'empty_output')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(cleanOut)
  } catch {
    throw new AiRunError(clipText(stderr || cleanOut, 260) ?? 'CodeBuddy CLI 返回格式异常', 'ai_failed')
  }
  const items = Array.isArray(parsed) ? parsed : [parsed]
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!isRecord(item) || item.type !== 'result') continue
    if (item.is_error === true) {
      const msg =
        typeof item.result === 'string' && item.result.trim() ? item.result.trim() : 'CodeBuddy 返回错误'
      if (/\b429\b|frequency limit|rate limit/i.test(msg)) {
        throw new AiRunError('模型当前触发频率限制，请稍后重试或切换模型', 'rate_limited')
      }
      throw new AiRunError(clipText(msg, 260) ?? msg, 'ai_failed')
    }
    if (typeof item.result === 'string' && item.result.trim()) {
      return item.result.trim()
    }
  }
  throw new AiRunError('CodeBuddy CLI 未输出有效文本结果', 'empty_output')
}

export function resolveHttpConfig(settings: StoredAiSettings): {
  apiBase: string
  apiKey: string
  model: string
  isLocal: boolean
} {
  const apiBase = String(settings.apiBase || '').trim() || AI_HTTP_PRESETS[0].apiBase
  const slot = detectHttpPresetSlot(apiBase)
  const apiKey = String(settings.apiKeysBySlot[slot] || settings.apiKey || '').trim()
  let model = String(settings.model || '').trim()
  if (!model) {
    const preset = AI_HTTP_PRESETS.find((p) => p.id === slot)
    model = preset?.model || AI_HTTP_PRESETS[0].model
  }
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(apiBase)
  return { apiBase, apiKey, model, isLocal }
}

export type SpawnIsolatedCli = (
  cliPath: string,
  args: readonly string[],
  options: {
    cwd: string
    stdinText?: string | null
    timeoutMs?: number
    signal?: AbortSignal
    allowShellShim?: boolean
    viaNodeScript?: boolean
  }
) => Promise<{ stdout: string; stderr: string; code: number | null }>

export function spawnIsolatedCli(
  cliPath: string,
  args: readonly string[],
  options: {
    cwd: string
    stdinText?: string | null
    timeoutMs?: number
    signal?: AbortSignal
    allowShellShim?: boolean
    viaNodeScript?: boolean
  }
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const allowShellShim = options.allowShellShim !== false
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath)
    if (isWinCmd && !allowShellShim) {
      reject(
        new AiRunError(
          '安全限制：禁止通过 .cmd/.bat 包装脚本传递不可信文本参数，请使用原生可执行文件或改用其他模式',
          'unsafe_cli_shim'
        )
      )
      return
    }

    let bin: string
    let finalArgs: string[]
    if (options.viaNodeScript) {
      bin = process.execPath
      finalArgs = [cliPath, ...args]
    } else if (isWinCmd) {
      bin = process.env.ComSpec || 'cmd.exe'
      finalArgs = ['/d', '/v:off', '/c', cliPath, ...args]
    } else {
      bin = cliPath
      finalArgs = [...args]
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, finalArgs, {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      reject(new AiRunError(error instanceof Error ? error.message : String(error), 'spawn_failed'))
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let tooLarge = false
    const timeoutMs = options.timeoutMs ?? AI_CLI_TIMEOUT_MS

    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      cb()
    }
    const onAbort = (): void => {
      aborted = true
      try {
        child.kill()
      } catch {}
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
    }, timeoutMs)

    if (options.signal?.aborted) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_CLI_STDOUT) {
        tooLarge = true
        try {
          child.kill()
        } catch {}
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish(() => reject(new AiRunError(error.message, 'spawn_failed')))
    })
    child.on('close', (code) => {
      finish(() => {
        if (aborted) reject(new AiRunError('AI 生成已取消', 'aborted'))
        else if (timedOut) reject(new AiRunError(`CLI 模型响应超时（${Math.round(timeoutMs / 1000)}s）`, 'timeout'))
        else if (tooLarge) reject(new AiRunError('CLI 模型输出过大', 'output_too_large'))
        else if (code !== 0 && !stdout.trim()) {
          reject(
            new AiRunError(
              clipText(stderr.trim(), 280) ?? `CLI 模型退出码 ${code ?? 'unknown'}`,
              /\b429\b|rate limit|frequency limit/i.test(stderr) ? 'rate_limited' : 'ai_failed'
            )
          )
        } else {
          resolve({ stdout, stderr, code })
        }
      })
    })

    try {
      if (options.stdinText !== undefined && options.stdinText !== null) {
        child.stdin?.end(options.stdinText, 'utf8')
      } else {
        child.stdin?.end()
      }
    } catch {
      // Close handler will report child failure.
    }
  })
}

export async function runConfiguredAi(options: {
  settings: StoredAiSettings
  systemPrompt: string
  userPrompt: string
  signal?: AbortSignal
  clis?: CliAvailability
  fetchImpl?: typeof fetch
  spawnImpl?: SpawnIsolatedCli
}): Promise<{ raw: string; model: string; provider: AiEngineMode }> {
  const { settings, systemPrompt, userPrompt, signal } = options
  const mode = settings.mode
  if (mode === 'off') {
    throw new AiRunError('尚未开启 AI 起名引擎，请在「备注名称」或「整理」页点击「配置 AI」选择本机 CLI 或 HTTP API', 'ai_not_configured')
  }

  if (mode === 'http') {
    const cfg = resolveHttpConfig(settings)
    if (!cfg.isLocal && !/^https:\/\//i.test(cfg.apiBase)) {
      throw new AiRunError('HTTP 接口地址仅支持 https:// 或本机 localhost / 127.0.0.1', 'invalid_config')
    }
    if (!cfg.isLocal && !cfg.apiKey) {
      throw new AiRunError('尚未填写该平台的 API Key，请在 ⚙ AI 设置中配置', 'ai_not_configured')
    }
    const endpoint = `${cfg.apiBase.replace(/\/+$/, '')}/chat/completions`
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
    const fetchFn = options.fetchImpl ?? globalThis.fetch
    const timeoutSignal = AbortSignal.timeout(AI_HTTP_TIMEOUT_MS)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    let res: Response
    try {
      res = await fetchFn(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.2,
          max_tokens: 400,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ]
        }),
        signal: combinedSignal
      })
    } catch (error) {
      if (signal?.aborted) throw new AiRunError('AI 生成已取消', 'aborted')
      throw new AiRunError(
        `HTTP 请求失败：${error instanceof Error ? error.message : String(error)}`,
        'http_failed'
      )
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new AiRunError(
        `HTTP 接口返回 ${res.status}：${clipText(errBody, 220) ?? res.statusText}`,
        res.status === 429 ? 'rate_limited' : 'http_failed'
      )
    }
    const data = (await res.json()) as {
      model?: string
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = data?.choices?.[0]?.message?.content
    if (!content || !content.trim()) {
      throw new AiRunError('HTTP 模型未返回文本内容', 'empty_output')
    }
    return { raw: content.trim(), model: data.model || cfg.model, provider: 'http' }
  }

  // CLI modes: always isolated inside a fresh empty temporary directory (zero access to repo or .env).
  const detected = options.clis ?? detectAiClis()
  const cliKey =
    mode === 'cli_codex'
      ? 'codex'
      : mode === 'cli_agy'
        ? 'agy'
        : mode === 'cli_claude'
          ? 'claude'
          : mode === 'cli_codebuddy'
            ? 'codebuddy'
            : null
  if (!cliKey) throw new AiRunError(`不支持的 AI 引擎模式：${mode}`, 'invalid_config')
  const binInfo = detected[cliKey]
  if (!binInfo?.ready || !binInfo.path) {
    throw new AiRunError(`本机未检测到 ${cliKey} CLI，请先安装登录或在 ⚙ AI 设置中切换其他引擎`, 'cli_missing')
  }

  const safeModel = String(settings.model || '').trim()
  if (safeModel && !MODEL_NAME_RE.test(safeModel)) {
    throw new AiRunError(`非法的模型名称：${safeModel}`, 'invalid_config')
  }

  const spawnFn = options.spawnImpl ?? spawnIsolatedCli
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'orca-hist-ai-'))
  const combinedPrompt = `${systemPrompt}\n\n${userPrompt}\n`

  try {
    if (mode === 'cli_claude') {
      const args = ['-p', '--tools', '', '--disable-slash-commands', '--no-session-persistence']
      if (safeModel) args.push('--model', safeModel)
      const { stdout } = await spawnFn(binInfo.path, args, {
        cwd: emptyDir,
        stdinText: combinedPrompt,
        signal
      })
      return { raw: stdout.trim(), model: safeModel || 'claude-default', provider: mode }
    }

    if (mode === 'cli_codex') {
      const outPath = path.join(emptyDir, 'label-out.txt')
      const args = [
        'exec',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '--ephemeral',
        '-o',
        outPath
      ]
      if (safeModel) args.push('-m', safeModel)
      args.push('-')
      const { stdout } = await spawnFn(binInfo.path, args, {
        cwd: emptyDir,
        stdinText: combinedPrompt,
        signal
      })
      const fileOut = existsSync(outPath) ? readFileSync(outPath, 'utf8').trim() : ''
      return { raw: fileOut || stdout.trim(), model: safeModel || 'codex-default', provider: mode }
    }

    if (mode === 'cli_codebuddy') {
      const targetModel = safeModel || 'hy4flash-free'
      const args = [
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
        targetModel
      ]
      const viaNodeScript = !/\.(exe|cmd|bat)$/i.test(binInfo.path) && /codebuddy-code[\\/]+bin[\\/]+codebuddy$/i.test(binInfo.path)
      const { stdout, stderr } = await spawnFn(binInfo.path, args, {
        cwd: emptyDir,
        stdinText: combinedPrompt,
        signal,
        viaNodeScript
      })
      const result = parseCodebuddyJsonResult(stdout, stderr)
      return { raw: result, model: targetModel, provider: mode }
    }

    // cli_agy
    if (/\.(cmd|bat)$/i.test(binInfo.path)) {
      throw new AiRunError(
        '安全限制：Antigravity 模式拒绝通过 .cmd/.bat 包装脚本传参，请安装原生 agy.exe 或切换其他引擎',
        'unsafe_cli_shim'
      )
    }
    const agyPrompt =
      combinedPrompt.length > 24000 ? `${combinedPrompt.slice(0, 24000)}\n...(truncated)` : combinedPrompt
    const args = ['--sandbox', '--disable-slash-commands']
    if (safeModel) args.push('--model', safeModel)
    args.push('--print', agyPrompt)
    const { stdout } = await spawnFn(binInfo.path, args, {
      cwd: emptyDir,
      stdinText: null,
      signal,
      allowShellShim: false
    })
    return { raw: stdout.trim(), model: safeModel || 'agy-default', provider: mode }
  } finally {
    try {
      rmSync(emptyDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
}

function dedupeModels(list: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const clean = String(item || '').trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

async function fetchOpenAiModelsDetailed(
  apiBase: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<{ models: string[]; error?: string }> {
  const base = String(apiBase || '').trim().replace(/\/+$/, '')
  if (!base) return { models: [], error: '未填写 API Base URL' }
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base)
  if (!isLocal && !/^https:\/\//i.test(base)) {
    return { models: [], error: '地址须为 https:// 或本机 localhost' }
  }
  const url = /\/v\d+$/i.test(base) ? `${base}/models` : `${base}/v1/models`
  const headers: Record<string, string> = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const extractList = (data: { data?: unknown[]; models?: unknown[] }): string[] => {
    const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
    return arr
      .map((x) => {
        if (typeof x === 'string') return x.trim()
        if (isRecord(x)) return String(x.id || x.name || '').trim()
        return ''
      })
      .filter(Boolean)
  }

  let primaryError = ''
  try {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(6000) })
    if (res.ok) {
      const data = (await res.json()) as { data?: unknown[]; models?: unknown[] }
      const models = extractList(data)
      if (models.length > 0) return { models }
      primaryError = '接口返回空列表'
    } else if (res.status === 401 || res.status === 403) {
      primaryError = apiKey ? `鉴权失败 (${res.status})` : '需先填写 API Key'
    } else {
      primaryError = `HTTP ${res.status}`
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    primaryError = /abort|timeout/i.test(msg) ? '请求超时' : isLocal ? '本机服务未启动' : clipText(msg, 48) ?? '网络错误'
  }

  // Ollama fallback: /api/tags when /v1/models is unavailable
  if (isLocal) {
    try {
      const origin = base.replace(/\/v\d+$/i, '')
      const res = await fetchImpl(`${origin}/api/tags`, { signal: AbortSignal.timeout(4000) })
      if (res.ok) {
        const data = (await res.json()) as { models?: unknown[] }
        const models = extractList(data)
        if (models.length > 0) return { models }
      }
    } catch {
      // ignore fallback failure
    }
  }
  return { models: [], error: primaryError || '拉取失败' }
}

async function fetchOpenAiModels(
  apiBase: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<string[]> {
  const res = await fetchOpenAiModelsDetailed(apiBase, apiKey, fetchImpl)
  return res.models
}

function runQuickCliStdout(
  binPath: string,
  args: readonly string[],
  timeoutMs = 15000
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let exitCode: number | null = null
    let spawnError: string | undefined
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binPath, [...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (err) {
      resolve({
        stdout: '',
        stderr: '',
        code: null,
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err)
      })
      return
    }
    const done = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, stderr, code: exitCode, timedOut, spawnError })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
      done()
    }, timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 256 * 1024) {
        try {
          child.kill()
        } catch {}
        done()
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 16 * 1024) stderr += chunk
    })
    child.on('error', (err) => {
      spawnError = err.message
      done()
    })
    child.on('close', (code) => {
      exitCode = code
      done()
    })
  })
}

const AGY_MODELS_CACHE_TTL_MS = 5 * 60_000
let agyModelsCache: { path: string; at: number; models: string[] } | null = null

export async function listAvailableAiModels(options: {
  mode: AiEngineMode
  settings: StoredAiSettings
  homeDir?: string
  clis?: CliAvailability
  fetchImpl?: typeof fetch
  force?: boolean
}): Promise<ListAiModelsResult> {
  const { mode, settings } = options
  const homeDir = options.homeDir ?? os.homedir()
  const fetchFn = options.fetchImpl ?? globalThis.fetch

  if (mode === 'off') return { ok: true, source: 'none', models: [] }

  if (mode === 'http') {
    const cfg = resolveHttpConfig(settings)
    const slot = detectHttpPresetSlot(cfg.apiBase)
    const activePreset = AI_HTTP_PRESETS.find((p) => p.id === slot)
    if (!cfg.isLocal && !cfg.apiKey && activePreset?.needsKey !== false) {
      return {
        ok: true,
        source: 'preset',
        models: dedupeModels([cfg.model, activePreset?.model || '']),
        warning: '需先填写 API Key 才能拉取远端模型列表'
      }
    }
    const remote = await fetchOpenAiModelsDetailed(cfg.apiBase, cfg.apiKey, fetchFn)
    if (remote.models.length > 0) {
      return {
        ok: true,
        source: 'remote',
        models: dedupeModels([cfg.model, ...remote.models]).slice(0, 80)
      }
    }
    return {
      ok: true,
      source: 'preset',
      models: dedupeModels([cfg.model, activePreset?.model || '']),
      warning: `拉取失败（${remote.error || '无法连接模型列表接口'}），已显示预设模型`
    }
  }

  if (mode === 'cli_codebuddy') {
    return {
      ok: true,
      source: 'preset',
      models: dedupeModels([settings.model, 'hy4flash-free', 'deepseek-v4.1-flash'])
    }
  }

  if (mode === 'cli_codex') {
    const found: string[] = []
    let localErr = ''
    try {
      const cfgPath = path.join(homeDir, '.codex', 'config.toml')
      if (existsSync(cfgPath)) {
        const raw = readFileSync(cfgPath, 'utf8')
        const m = raw.match(/^\s*model\s*=\s*"([^"]+)"/m)
        if (m) found.push(m[1])
        const b = raw.match(/^\s*base_url\s*=\s*"([^"]+)"/m)
        if (b && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(b[1])) {
          const localRes = await fetchOpenAiModelsDetailed(b[1], '', fetchFn)
          found.push(...localRes.models)
          if (localRes.models.length === 0 && localRes.error) localErr = localRes.error
        }
      }
    } catch {
      // ignore
    }
    return {
      ok: true,
      source: found.length > 0 ? 'local-config' : 'preset',
      models: dedupeModels([settings.model, ...found, 'gpt-5.4-mini', 'gpt-4.1-mini', 'o4-mini']).slice(0, 80),
      ...(found.length === 0 && localErr ? { warning: `本机代理拉取失败（${localErr}），已显示预设模型` } : {})
    }
  }

  if (mode === 'cli_claude') {
    const found: string[] = []
    let localErr = ''
    try {
      const cfgPath = path.join(homeDir, '.claude', 'settings.json')
      if (existsSync(cfgPath)) {
        const j = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
        if (typeof j.model === 'string') found.push(j.model)
        const envObj = isRecord(j.env) ? j.env : null
        const baseUrl = typeof envObj?.ANTHROPIC_BASE_URL === 'string' ? envObj.ANTHROPIC_BASE_URL : ''
        if (baseUrl && /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(baseUrl)) {
          const localRes = await fetchOpenAiModelsDetailed(baseUrl, '', fetchFn)
          found.push(...localRes.models)
          if (localRes.models.length === 0 && localRes.error) localErr = localRes.error
        }
      }
    } catch {
      // ignore
    }
    return {
      ok: true,
      source: found.length > 0 ? 'local-config' : 'preset',
      models: dedupeModels([settings.model, ...found, 'claude-haiku-4-5', 'claude-sonnet-4-6']).slice(0, 80),
      ...(found.length === 0 && localErr ? { warning: `本机代理拉取失败（${localErr}），已显示预设模型` } : {})
    }
  }

  // cli_agy (async non-blocking with 15s cap + 5-min cache; surfaces real stderr/timeout reason on failure)
  const detected = options.clis ?? detectAiClis(homeDir)
  if (!detected.agy.ready || !detected.agy.path) {
    return {
      ok: true,
      source: 'preset',
      models: dedupeModels([settings.model, 'flash_lite', 'flash', 'pro']),
      warning: '未检测到本机 agy.exe，已显示预设别名'
    }
  }
  const agyPath = detected.agy.path
  if (
    !options.force &&
    agyModelsCache &&
    agyModelsCache.path === agyPath &&
    Date.now() - agyModelsCache.at <= AGY_MODELS_CACHE_TTL_MS &&
    agyModelsCache.models.length > 0
  ) {
    return {
      ok: true,
      source: 'cli',
      models: dedupeModels([settings.model, ...agyModelsCache.models]).slice(0, 80)
    }
  }

  const found: string[] = []
  let warning = ''
  try {
    const res = await runQuickCliStdout(agyPath, ['--no-server', 'models'], 20000)
    for (const line of String(res.stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^([a-zA-Z0-9._/-]{3,60})\b/)
      if (m && !/^(Model|Name|Fetching|Available|ID|---)/i.test(m[1])) {
        found.push(m[1])
      }
    }
    if (found.length > 0) {
      agyModelsCache = { path: agyPath, at: Date.now(), models: found }
    } else if (res.spawnError) {
      warning = `启动 agy.exe 失败：${clipText(res.spawnError, 80) ?? res.spawnError}`
    } else if (res.timedOut) {
      warning = 'agy models 响应超时（20s），请检查登录状态或网络后重试'
    } else {
      const cleanErr = res.stderr
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/^Fetching available models/i.test(l))
        .join(' ')
      warning = cleanErr
        ? `agy models 失败：${clipText(cleanErr, 100) ?? cleanErr}`
        : `agy models 未返回模型列表（退出码 ${res.code ?? 'unknown'}）`
    }
  } catch (err) {
    warning = `拉取 agy 模型异常：${err instanceof Error ? err.message : String(err)}`
  }
  return {
    ok: true,
    source: found.length > 0 ? 'cli' : 'preset',
    models: dedupeModels([settings.model, ...found, 'flash_lite', 'flash', 'pro']).slice(0, 80),
    ...(found.length === 0 && warning ? { warning } : {})
  }
}
