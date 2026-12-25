import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  aiSettingsPathFor,
  AiRunError,
  applyAiSettingsPatch,
  defaultStoredAiSettings,
  detectHttpPresetSlot,
  listAvailableAiModels,
  loadAiSettings,
  maskSecret,
  parseCodebuddyJsonResult,
  runConfiguredAi,
  saveAiSettings,
  toPublicAiSettings,
  type CliAvailability
} from './ai.ts'

const ALL_CLIS_READY: CliAvailability = {
  codex: { ready: true, path: '/usr/local/bin/codex' },
  agy: { ready: true, path: '/usr/local/bin/agy' },
  claude: { ready: true, path: '/usr/local/bin/claude' },
  codebuddy: { ready: true, path: '/usr/local/bin/codebuddy' }
}

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'project-history-ai-test-'))
}

test('ai settings isolate API keys per provider slot and expose only masked values publicly', async () => {
  const home = await tempHome()
  try {
    assert.equal(detectHttpPresetSlot('https://api.deepseek.com/v1'), 'deepseek')
    assert.equal(detectHttpPresetSlot('http://127.0.0.1:11434/v1'), 'ollama')
    assert.equal(maskSecret('sk-1234567890abcdef'), 'sk-1••••cdef')

    let cur = await loadAiSettings(home)
    assert.equal(cur.mode, 'off')
    assert.equal(cur.useMultiTurnContext, true)
    assert.equal(cur.contextTurns, 4)

    const tAll = applyAiSettingsPatch(cur, { contextTurns: 0 })
    assert.equal(tAll.contextTurns, 0)
    assert.equal(tAll.useMultiTurnContext, true)
    // Legacy 1 / 8 / 16 values migrate cleanly to Head/Tail 4
    const tLegacy16 = applyAiSettingsPatch(tAll, { contextTurns: 16 })
    assert.equal(tLegacy16.contextTurns, 4)
    assert.equal(tLegacy16.useMultiTurnContext, true)
    const tLegacy1 = applyAiSettingsPatch(tAll, { contextTurns: 1 })
    assert.equal(tLegacy1.contextTurns, 4)
    assert.equal(tLegacy1.useMultiTurnContext, true)

    cur = applyAiSettingsPatch(cur, {
      mode: 'http',
      apiBase: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-deepseek-secret-9999'
    })
    cur = applyAiSettingsPatch(cur, {
      apiBase: 'https://api.siliconflow.cn/v1',
      model: 'Qwen/Qwen2.5-7B-Instruct',
      apiKey: 'sk-silicon-secret-1111'
    })
    await saveAiSettings(home, cur)

    const reloaded = await loadAiSettings(home)
    assert.equal(reloaded.apiKeysBySlot.deepseek, 'sk-deepseek-secret-9999')
    assert.equal(reloaded.apiKeysBySlot.siliconflow, 'sk-silicon-secret-1111')

    const pub = toPublicAiSettings(reloaded, ALL_CLIS_READY)
    assert.equal(pub.hasApiKey, true)
    assert.equal(pub.apiKeyMasked, 'sk-s••••1111')
    assert.equal(pub.apiKeysMasked.deepseek, 'sk-d••••9999')
    assert.equal(JSON.stringify(pub).includes('secret'), false)

    // Switch back to deepseek without retyping key -> preserves deepseek key
    const back = applyAiSettingsPatch(reloaded, { apiBase: 'https://api.deepseek.com/v1' })
    assert.equal(back.apiKey, 'sk-deepseek-secret-9999')

    const rawFile = await readFile(aiSettingsPathFor(home), 'utf8')
    assert.match(rawFile, /"version": 1/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('runConfiguredAi supports tool-less HTTP API, local Ollama and enforces https for remote hosts', async () => {
  const base = defaultStoredAiSettings()

  // Rejects off mode
  await assert.rejects(
    () =>
      runConfiguredAi({
        settings: base,
        systemPrompt: 'sys',
        userPrompt: 'usr'
      }),
    (err: unknown) => err instanceof AiRunError && err.code === 'ai_not_configured'
  )

  // Rejects insecure remote http://
  await assert.rejects(
    () =>
      runConfiguredAi({
        settings: applyAiSettingsPatch(base, {
          mode: 'http',
          apiBase: 'http://evil.example.com/v1',
          apiKey: 'sk-test'
        }),
        systemPrompt: 'sys',
        userPrompt: 'usr'
      }),
    (err: unknown) => err instanceof AiRunError && err.code === 'invalid_config'
  )

  // Allows remote https:// and sends zero tools
  let seenUrl = ''
  let seenAuth = ''
  let seenBody: Record<string, unknown> = {}
  const okRes = await runConfiguredAi({
    settings: applyAiSettingsPatch(base, {
      mode: 'http',
      apiBase: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-ds-123'
    }),
    systemPrompt: 'sys',
    userPrompt: 'usr',
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      seenUrl = String(url)
      seenAuth = (init?.headers as Record<string, string>)?.Authorization ?? ''
      seenBody = JSON.parse(String(init?.body || '{}'))
      return new Response(
        JSON.stringify({
          model: 'deepseek-chat',
          choices: [{ message: { content: '项目历史插件改造' } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }) as typeof fetch
  })
  assert.equal(seenUrl, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(seenAuth, 'Bearer sk-ds-123')
  assert.equal('tools' in seenBody, false)
  assert.equal(okRes.raw, '项目历史插件改造')
  assert.equal(okRes.provider, 'http')

  // Allows local Ollama without API Key
  const ollamaRes = await runConfiguredAi({
    settings: applyAiSettingsPatch(base, {
      mode: 'http',
      apiBase: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b'
    }),
    systemPrompt: 'sys',
    userPrompt: 'usr',
    fetchImpl: (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '本地模型标题' } }] }), {
        status: 200
      })) as typeof fetch
  })
  assert.equal(ollamaRes.raw, '本地模型标题')
})

test('runConfiguredAi runs isolated tool-less CLIs (claude, codex, codebuddy, agy) and blocks unsafe agy shims', async () => {
  const base = defaultStoredAiSettings()
  const calls: Array<{ cliPath: string; args: readonly string[]; stdinText: string | null | undefined }> = []
  const fakeSpawn = async (
    cliPath: string,
    args: readonly string[],
    opts: { cwd: string; stdinText?: string | null }
  ) => {
    calls.push({ cliPath, args, stdinText: opts.stdinText })
    if (cliPath.includes('codebuddy')) {
      return {
        stdout: JSON.stringify([{ type: 'result', is_error: false, result: 'CodeBuddy生成标题' }]),
        stderr: '',
        code: 0
      }
    }
    return { stdout: 'CLI生成标题', stderr: '', code: 0 }
  }

  const claudeOut = await runConfiguredAi({
    settings: applyAiSettingsPatch(base, { mode: 'cli_claude', model: 'claude-haiku-4-5' }),
    systemPrompt: 'sys',
    userPrompt: 'usr',
    clis: ALL_CLIS_READY,
    spawnImpl: fakeSpawn
  })
  assert.equal(claudeOut.raw, 'CLI生成标题')
  assert.ok(calls[0].args.includes('--tools'))
  assert.ok(calls[0].args.includes(''))
  assert.ok(calls[0].args.includes('--no-session-persistence'))

  const cbOut = await runConfiguredAi({
    settings: applyAiSettingsPatch(base, { mode: 'cli_codebuddy', model: 'hy4flash-free' }),
    systemPrompt: 'sys',
    userPrompt: 'usr',
    clis: ALL_CLIS_READY,
    spawnImpl: fakeSpawn
  })
  assert.equal(cbOut.raw, 'CodeBuddy生成标题')

  // Rejects .cmd shim for cli_agy
  await assert.rejects(
    () =>
      runConfiguredAi({
        settings: applyAiSettingsPatch(base, { mode: 'cli_agy' }),
        systemPrompt: 'sys',
        userPrompt: 'usr',
        clis: { ...ALL_CLIS_READY, agy: { ready: true, path: 'C:\\tools\\agy.cmd' } },
        spawnImpl: fakeSpawn
      }),
    (err: unknown) => err instanceof AiRunError && err.code === 'unsafe_cli_shim'
  )

  // Rejects invalid model name characters
  await assert.rejects(
    () =>
      runConfiguredAi({
        settings: applyAiSettingsPatch(base, { mode: 'cli_claude', model: 'bad;rm -rf' }),
        systemPrompt: 'sys',
        userPrompt: 'usr',
        clis: ALL_CLIS_READY,
        spawnImpl: fakeSpawn
      }),
    (err: unknown) => err instanceof AiRunError && err.code === 'invalid_config'
  )
})

test('listAvailableAiModels fetches remote HTTP models and falls back to presets cleanly', async () => {
  const s = applyAiSettingsPatch(defaultStoredAiSettings(), {
    mode: 'http',
    apiBase: 'https://api.deepseek.com/v1',
    apiKey: 'sk-123',
    model: 'deepseek-chat'
  })
  const remote = await listAvailableAiModels({
    mode: 'http',
    settings: s,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }), {
        status: 200
      })) as typeof fetch
  })
  assert.equal(remote.ok, true)
  assert.equal(remote.source, 'remote')
  assert.deepEqual(remote.models, ['deepseek-chat', 'deepseek-reasoner'])

  const fallback = await listAvailableAiModels({
    mode: 'http',
    settings: s,
    fetchImpl: (async () => {
      throw new Error('offline')
    }) as typeof fetch
  })
  assert.equal(fallback.ok, true)
  assert.equal(fallback.source, 'preset')
  assert.deepEqual(fallback.models, ['deepseek-chat'])
  if (fallback.ok) {
    assert.ok(fallback.warning && fallback.warning.length > 0, 'fallback should explain fetch failure')
  }

  // HTTP mode without API key warns instead of mixing unrelated provider presets
  const noKeyHttp = await listAvailableAiModels({
    mode: 'http',
    settings: applyAiSettingsPatch(defaultStoredAiSettings(), {
      mode: 'http',
      apiBase: 'https://api.openai.com/v1'
    })
  })
  assert.equal(noKeyHttp.ok, true)
  assert.equal(noKeyHttp.source, 'preset')
  assert.deepEqual(noKeyHttp.models, ['gpt-4o-mini'])
  if (noKeyHttp.ok) assert.match(noKeyHttp.warning ?? '', /API Key/)
  assert.equal(
    parseCodebuddyJsonResult(JSON.stringify([{ type: 'result', is_error: false, result: 'ok' }]), ''),
    'ok'
  )
})
