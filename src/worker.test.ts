import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import {
  cachePathFor,
  createProjectHistory,
  mapPathFor,
  parseCodebuddyJsonResult,
  readBotAvatarChunk,
  readLocalSessionExcerpts,
  resolveOrcaCommand,
  runOrcaCli,
  scanBotAvatars,
  syncBotAvatars,
  writeMapAtomic,
  type RunOrca
} from './worker.ts'
import { AiRunError } from './ai.ts'
import { emptyMap, jointKey, withAssignment } from './core.ts'

async function tempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'project-history-test-'))
}

function chatJson(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    title: null,
    lastActivityAt: 1797523392395,
    lastAsked: null,
    lastSaid: null,
    home: false,
    self: false,
    closed: false,
    ...over
  }
}

test('resolves orca.exe first and falls back to orca.cmd with cmd wrapping', () => {
  const envExe: Record<string, string> = { ORCA_CLI_COMMAND: 'C:\\tools\\orca.exe', PATH: '' }
  assert.deepEqual(
    resolveOrcaCommand(envExe, 'win32', (candidate) => candidate === 'C:\\tools\\orca.exe'),
    { file: 'C:\\tools\\orca.exe', viaCmd: false }
  )
  assert.deepEqual(
    resolveOrcaCommand(
      { ORCA_CLI_COMMAND: 'C:\\tools\\orca.cmd', PATH: '' },
      'win32',
      (candidate) => candidate === 'C:\\tools\\orca.cmd'
    ),
    { file: 'C:\\tools\\orca.cmd', viaCmd: true }
  )
  const exeDir = path.join('C:\\', 'bin2')
  const cmdDir = path.join('C:\\', 'bin1')
  const exePath = path.join(exeDir, 'orca.exe')
  const cmdPath = path.join(cmdDir, 'orca.cmd')
  assert.deepEqual(
    resolveOrcaCommand(
      { PATH: `${cmdDir};${exeDir}` },
      'win32',
      (candidate) => candidate === exePath || candidate === cmdPath
    ),
    { file: exePath, viaCmd: false }
  )
  assert.deepEqual(
    resolveOrcaCommand(
      { PATH: cmdDir, LOCALAPPDATA: 'C:\\Users\\Windows\\AppData\\Local' },
      'win32',
      (candidate) => candidate === cmdPath
    ),
    { file: cmdPath, viaCmd: true }
  )
  const localExe = path.join('C:\\Users\\Windows\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
  assert.deepEqual(
    resolveOrcaCommand(
      { PATH: '', LOCALAPPDATA: 'C:\\Users\\Windows\\AppData\\Local' },
      'win32',
      (candidate) => candidate === localExe
    ),
    { file: localExe, viaCmd: false }
  )
  assert.deepEqual(
    resolveOrcaCommand({ PATH: '/usr/local/bin' }, 'linux', (candidate) => candidate === '/usr/local/bin/orca'),
    { file: '/usr/local/bin/orca', viaCmd: false }
  )
})

test('runOrcaCli uses an args array, surfaces CLI JSON errors and enforces timeouts', async () => {
  const ok = await runOrcaCli(['-e', 'process.stdout.write("ok")'], {
    resolved: { file: process.execPath, viaCmd: false }
  })
  assert.equal(ok, 'ok')
  await assert.rejects(
    runOrcaCli(['-e', 'process.stdout.write(JSON.stringify({ok:false,error:{message:"没权限"}}));process.exit(1)'], {
      resolved: { file: process.execPath, viaCmd: false }
    }),
    /没权限/
  )
  await assert.rejects(
    runOrcaCli(['-e', 'setTimeout(() => {}, 5000)'], {
      resolved: { file: process.execPath, viaCmd: false },
      timeoutMs: 50
    }),
    (error: unknown) => (error as { code?: string }).code === 'timeout'
  )
})

test('snapshot merges legacy map, respects concurrency 4 and reconciles the ledger', async () => {
  const home = await tempHome()
  try {
    const mapPath = mapPathFor(home)
    await mkdir(path.dirname(mapPath), { recursive: true })
    const initialMap = withAssignment(
      withAssignment(emptyMap(), '基米氖', 'cg1', 'gem-trade', 1),
      '基米氖',
      'cg2',
      'gem-trade',
      2
    )
    await writeFile(
      mapPath,
      JSON.stringify({
        version: 1,
        chats: {
          基米氖: {
            cg1: { project: initialMap.chats['基米氖'].cg1.project, updatedAt: 1 },
            cg2: { project: initialMap.chats['基米氖'].cg2.project, updatedAt: 2 }
          }
        }
      }),
      'utf8'
    )
    const names = ['梅丽', '基米氖', '爱夏', '贝蒂', '安可', '洛可可', '维里奈']
    const calls: string[][] = []
    let active = 0
    let peak = 0
    const run: RunOrca = async (args) => {
      calls.push([...args])
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { bots: names.map((name) => ({ name })), unreachable: [] } })
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return JSON.stringify({
          ok: true,
          result: {
            repos: [
              { path: 'C:/agent_project/gem-trade-workspace/gem-trade', displayName: 'gem-trade' },
              { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' }
            ]
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
        const bot = args[3]
        const chats =
          bot === '基米氖'
            ? [
                chatJson('cg1', { title: 'Home', lastAsked: '璀璨宝石房间码修复' }),
                chatJson('cg2', { closed: true, lastSaid: 'gem-trade 本地服务已起好' }),
                chatJson('cx', { title: '别的事' })
              ]
            : bot === '梅丽'
              ? [chatJson('cm1', { title: 'XMapSeek 设计', closed: true })]
              : [chatJson(`c-${bot}`)]
        return JSON.stringify({ ok: true, result: { bot, chats } })
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }
    const history = createProjectHistory({ run, homeDir: home, now: () => 999 })
    const snap = await history.snapshot()
    assert.equal(snap.totalBots, 7)
    assert.equal(snap.totalChats, 9)
    assert.equal(snap.closedCount, 2)
    assert.equal(peak, 4)
    assert.deepEqual(
      snap.groups.map((group) => [group.project, group.chats.map((chat) => chat.id).sort()]),
      [['gem-trade', ['cg1', 'cg2']]]
    )
    const mei = snap.unassigned.find((chat) => chat.id === 'cm1')
    assert.equal(mei?.suggestion, 'XMapSeek')
    assert.deepEqual(mei?.suggestions, ['XMapSeek'])
    assert.equal(mei?.project, null)
    assert.equal(snap.ledger.fetched, 9)
    assert.equal(snap.ledger.assigned, 2)
    assert.equal(snap.ledger.unassigned, 7)
    assert.equal(snap.ledger.reconciled, true)
    assert.equal(snap.failures.length, 0)
    assert.ok(calls.some((args) => args.join('\u001f') === ['bot', 'chats', '--bot', '基米氖', '--all', '--json'].join('\u001f')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('snapshot coalesces concurrent refreshes and writes a body-free summary cache', async () => {
  const home = await tempHome()
  try {
    let botLists = 0
    let chatLists = 0
    const run: RunOrca = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        botLists += 1
        await new Promise((resolve) => setTimeout(resolve, 10))
        return JSON.stringify({ ok: true, result: { bots: [{ name: '梅丽' }], unreachable: [] } })
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        await new Promise((resolve) => setTimeout(resolve, 15))
        return JSON.stringify({ ok: true, result: { repos: [] } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        chatLists += 1
        await new Promise((resolve) => setTimeout(resolve, 10))
        return JSON.stringify({
          ok: true,
          result: {
            bot: '梅丽',
            chats: [
              chatJson('cache-chat', {
                title: '项目历史排查',
                lastAsked: 'SECRET_CACHE_QUESTION',
                lastSaid: 'SECRET_CACHE_ANSWER'
              })
            ]
          }
        })
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }
    const logs: string[] = []
    const history = createProjectHistory({
      run,
      homeDir: home,
      log: (message) => logs.push(message)
    })

    const [first, second] = await Promise.all([history.snapshot(), history.snapshot()])
    assert.equal(first, second)
    assert.equal(botLists, 1)
    assert.equal(chatLists, 1)
    assert.ok(logs.some((line) => line.includes('joined in-flight refresh')))

    const cacheText = await readFile(cachePathFor(home), 'utf8')
    const cacheFile = JSON.parse(cacheText)
    assert.equal(cacheFile.version, 1)
    assert.equal(cacheFile.snapshot.totalChats, 1)
    assert.equal(cacheText.includes('SECRET_CACHE_QUESTION'), false)
    assert.equal(cacheText.includes('SECRET_CACHE_ANSWER'), false)

    const cached = await history.cached()
    assert.ok(cached, 'cache should load after a snapshot')
    assert.equal(cached.snapshot.unassigned[0].title, '项目历史排查')
    assert.equal(cached.snapshot.unassigned[0].lastAsked, null)
    assert.equal(cached.snapshot.unassigned[0].lastSaid, null)
    assert.ok(logs.some((line) => line.includes('history.cached hit')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('cached snapshot returns null for missing, corrupt or unsupported cache files', async () => {
  const home = await tempHome()
  try {
    const history = createProjectHistory({
      run: async () => {
        throw new Error('cache path must not invoke the CLI')
      },
      homeDir: home
    })
    assert.equal(await history.cached(), null)

    const cachePath = cachePathFor(home)
    await mkdir(path.dirname(cachePath), { recursive: true })
    await writeFile(cachePath, '{ broken', 'utf8')
    assert.equal(await history.cached(), null)

    await writeFile(
      cachePath,
      JSON.stringify({ version: 2, savedAt: 1, snapshot: { groups: [], unassigned: [] } }),
      'utf8'
    )
    assert.equal(await history.cached(), null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('snapshot surfaces per-bot failures and still reconciles everything fetched', async () => {
  const home = await tempHome()
  try {
    const run: RunOrca = async (args) => {
      if (args[1] === 'list' && args[0] === 'bot') {
        return JSON.stringify({ ok: true, result: { bots: [{ name: '梅丽' }, { name: '爱夏' }], unreachable: ['远端：离线'] } })
      }
      if (args[1] === 'list' && args[0] === 'repo') return JSON.stringify({ ok: true, result: { repos: [] } })
      if (args[3] === '爱夏') throw new Error('orca 调用超时（20000ms）')
      return JSON.stringify({ ok: true, result: { chats: [chatJson('ok-1'), chatJson('ok-2', { closed: true })] } })
    }
    const snap = await createProjectHistory({ run, homeDir: home }).snapshot()
    assert.equal(snap.totalBots, 2)
    assert.equal(snap.totalChats, 2)
    assert.equal(snap.ledger.fetched, 2)
    assert.equal(snap.ledger.reconciled, true)
    assert.ok(snap.failures.some((failure) => failure.scope === '聊天读取：爱夏' && failure.message.includes('超时')))
    assert.ok(snap.failures.some((failure) => failure.scope === '不可达 Bot' && failure.message.includes('离线')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('assign and clear write UTF-8 JSON atomically, preserve other entries and protect corrupt maps', async () => {
  const home = await tempHome()
  try {
    let clock = 100
    const history = createProjectHistory({ run: async () => '{}', homeDir: home, now: () => ++clock })
    const mapPath = mapPathFor(home)

    const first = await history.assign({ bot: '基米氖', chatId: 'cg1', project: ' gem-trade ' })
    assert.deepEqual(first, {
      ok: true,
      key: '基米氖\u001fcg1',
      project: 'gem-trade',
      projects: ['gem-trade'],
      updatedAt: 101
    })
    const bytes = await readFile(mapPath)
    assert.notEqual(bytes[0], 0xef)
    const parsed = JSON.parse(bytes.toString('utf8'))
    assert.deepEqual(parsed.chats['基米氖'].cg1, {
      project: 'gem-trade',
      projects: ['gem-trade'],
      updatedAt: 101
    })

    const parallel = await Promise.all(
      ['a', 'b', 'c', 'd', 'e'].map((chatId) =>
        history.assign({ bot: '梅丽', chatId, project: `P-${chatId}` })
      )
    )
    assert.ok(parallel.every((result) => result.ok))
    const afterParallel = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.deepEqual(Object.keys(afterParallel.chats['梅丽']).sort(), ['a', 'b', 'c', 'd', 'e'])
    assert.equal(afterParallel.chats['基米氖'].cg1.project, 'gem-trade')

    const cleared = await history.clear({ bot: '基米氖', chatId: 'cg1' })
    assert.equal(cleared.ok, true)
    const afterClear = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.equal(afterClear.chats['基米氖'].cg1.project, null)
    assert.deepEqual(afterClear.chats['基米氖'].cg1.projects, [])
    assert.equal(afterClear.chats['梅丽'].e.project, 'P-e')

    const bad = await history.assign({ bot: '梅丽', chatId: 'x', project: '   ' })
    assert.deepEqual(bad, { ok: false, error: '缺少或无效的 project', code: 'invalid_input' })

    await writeFile(mapPath, '{ broken', 'utf8')
    const corrupt = await history.assign({ bot: '梅丽', chatId: 'x', project: 'XMapSeek' })
    assert.equal(corrupt.ok, false)
    assert.equal(corrupt.ok ? '' : corrupt.code, 'map_invalid')
    assert.equal(await readFile(mapPath, 'utf8'), '{ broken')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('writeMapAtomic removes its temp file when the rename fails', async () => {
  const home = await tempHome()
  try {
    const blocked = path.join(home, 'blocked.json')
    await mkdir(blocked)
    await assert.rejects(writeMapAtomic(blocked, emptyMap()))
    const entries = await readdir(home)
    assert.deepEqual(entries, ['blocked.json'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('open calls the documented CLI shape, reopens the sidebar panel best-effort and returns structured errors', async () => {
  const home = await tempHome()
  try {
    const calls: { args: readonly string[]; options: unknown }[] = []
    let mode: 'ok' | 'throw' | 'okfalse' | 'reopen-fail' = 'ok'
    const run: RunOrca = async (args, options) => {
      calls.push({ args: [...args], options })
      if (args[0] === 'plugin' && args[1] === 'open') {
        if (mode === 'reopen-fail') throw new Error('no_workspace')
        return JSON.stringify({ ok: true, result: { pluginKey: args[2], panelId: 'chat-history' } })
      }
      if (args[0] === 'plugin' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { plugins: [] } })
      }
      if (mode === 'throw') throw Object.assign(new Error('无法打开该聊天'), { code: 'cli_failed' })
      if (mode === 'okfalse') return JSON.stringify({ ok: false, error: { message: '聊天不存在' } })
      return JSON.stringify({ ok: true, result: { opened: true } })
    }
    const history = createProjectHistory({ run, homeDir: home, reopenPanelDelayMs: 0 })
    assert.deepEqual(await history.open({ bot: '基米氖', chatId: 'cg1' }), { ok: true })
    assert.deepEqual(calls[0].args, ['bot', 'chats', 'open', 'cg1', '--bot', '基米氖', '--focus', '--json'])
    assert.deepEqual(calls[0].options, { timeoutMs: 20000, signal: undefined })
    assert.deepEqual(calls[1].args, [
      'plugin',
      'open',
      'local.chat-history',
      '--panel',
      'chat-history',
      '--json'
    ])

    // Sidebar reopen failure must not fail the chat open result
    mode = 'reopen-fail'
    assert.deepEqual(await history.open({ bot: '基米氖', chatId: 'cg1' }), { ok: true })

    mode = 'throw'
    assert.deepEqual(await history.open({ bot: '基米氖', chatId: 'cg1' }), {
      ok: false,
      error: '无法打开该聊天',
      code: 'cli_failed'
    })
    mode = 'okfalse'
    assert.deepEqual(await history.open({ bot: '基米氖', chatId: 'cg1' }), {
      ok: false,
      error: '聊天不存在',
      code: 'cli_failed'
    })
    const before = calls.length
    assert.equal((await history.open({ bot: '', chatId: 'cg1' })).ok, false)
    assert.equal((await history.open({ bot: '梅丽', chatId: '--help' })).ok, false)
    assert.equal(calls.length, before)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('updateMeta atomically saves multi-project tags, label, hidden and pinned and survives clear', async () => {
  const home = await tempHome()
  try {
    let clock = 10
    const history = createProjectHistory({
      run: async () => '{}',
      homeDir: home,
      now: () => ++clock
    })
    const mapPath = mapPathFor(home)
    const labeled = await history.updateMeta({
      bot: '梅丽',
      chatId: 'c1',
      label: '  梅丽主窗  ·  Harness + Video Reader ',
      pinned: true
    })
    assert.deepEqual(labeled, {
      ok: true,
      key: '梅丽\u001fc1',
      project: null,
      projects: [],
      label: '梅丽主窗 · Harness + Video Reader',
      hidden: false,
      pinned: true,
      dismissedSuggestions: [],
      updatedAt: 11
    })

    const multi = await history.updateMeta({
      bot: '梅丽',
      chatId: 'c1',
      projects: [' harness ', 'video-understand-mcp', 'harness']
    })
    assert.deepEqual(multi, {
      ok: true,
      key: '梅丽\u001fc1',
      project: 'harness',
      projects: ['harness', 'video-understand-mcp'],
      label: '梅丽主窗 · Harness + Video Reader',
      hidden: false,
      pinned: true,
      dismissedSuggestions: [],
      updatedAt: 12
    })
    let map = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.deepEqual(map.chats['梅丽'].c1, {
      project: 'harness',
      projects: ['harness', 'video-understand-mcp'],
      label: '梅丽主窗 · Harness + Video Reader',
      pinned: true,
      updatedAt: 12
    })

    const hidden = await history.updateMeta({ bot: '梅丽', chatId: 'c1', hidden: true })
    assert.equal(hidden.ok, true)
    if (hidden.ok) {
      assert.equal(hidden.hidden, true)
      assert.deepEqual(hidden.projects, ['harness', 'video-understand-mcp'])
      assert.equal(hidden.pinned, true)
    }

    const cleared = await history.clear({ bot: '梅丽', chatId: 'c1' })
    assert.equal(cleared.ok, true)
    map = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.deepEqual(map.chats['梅丽'].c1, {
      project: null,
      projects: [],
      label: '梅丽主窗 · Harness + Video Reader',
      hidden: true,
      pinned: true,
      updatedAt: 14
    })

    assert.equal((await history.updateMeta({ bot: '梅丽', chatId: 'c1' })).ok, false)
    assert.equal(
      (await history.updateMeta({ bot: '梅丽', chatId: 'c1', pinned: 'yes' as unknown as boolean })).ok,
      false
    )
    assert.equal(
      (await history.updateMeta({ bot: '梅丽', chatId: 'c1', projects: ['   '] })).ok,
      false
    )

    await writeFile(mapPath, '{ broken', 'utf8')
    const corrupt = await history.updateMeta({ bot: '梅丽', chatId: 'c1', label: 'x' })
    assert.equal(corrupt.ok ? '' : corrupt.code, 'map_invalid')
    assert.equal(await readFile(mapPath, 'utf8'), '{ broken')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('batchUpdate atomically applies multiple chat updates and rejects invalid batches', async () => {
  const home = await tempHome()
  try {
    let clock = 50
    const history = createProjectHistory({ run: async () => '{}', homeDir: home, now: () => ++clock })
    const mapPath = mapPathFor(home)

    const res = await history.batchUpdate({
      updates: [
        { bot: '梅丽', chatId: 'c1', projects: ['gem-trade', 'XMapSeek'] },
        { bot: '贝蒂', chatId: 'c2', hidden: true }
      ]
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(res.updated.length, 2)
      assert.deepEqual(res.updated[0].projects, ['gem-trade', 'XMapSeek'])
      assert.equal(res.updated[1].hidden, true)
    }
    const saved = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.deepEqual(saved.chats['梅丽'].c1.projects, ['gem-trade', 'XMapSeek'])
    assert.equal(saved.chats['贝蒂'].c2.hidden, true)

    assert.equal((await history.batchUpdate({ updates: [] })).ok, false)
    assert.equal(
      (await history.batchUpdate({ updates: [{ bot: '', chatId: 'c1', hidden: true }] })).ok,
      false
    )

    await writeFile(mapPath, '{ broken', 'utf8')
    const corrupt = await history.batchUpdate({
      updates: [{ bot: '梅丽', chatId: 'c1', hidden: true }]
    })
    assert.equal(corrupt.ok ? '' : corrupt.code, 'map_invalid')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('syncBotAvatars reads bot avatars as inline data URIs without writing into pluginDir', async () => {
  const home = await tempHome()
  const pluginDir = await tempHome()
  try {
    const botDir = path.join(home, '.orca', 'bots', 'bot-4')
    await mkdir(botDir, { recursive: true })
    await writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ name: '梅丽' }), 'utf8')
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    await writeFile(path.join(botDir, 'avatar.png'), pngBytes)

    const avatars = await syncBotAvatars(home, pluginDir)
    assert.deepEqual(avatars, { 梅丽: `data:image/png;base64,${pngBytes.toString('base64')}` })
    // Must never write into pluginDir (read-only marketplace install safety)
    assert.deepEqual(await readdir(pluginDir), [])
  } finally {
    await rm(home, { recursive: true, force: true })
    await rm(pluginDir, { recursive: true, force: true })
  }
})

test('getUiState and setUiState preserve scrollTop and navigation state across panel switches', async () => {
  const home = await tempHome()
  try {
    let clock = 100
    const history = createProjectHistory({ run: async () => '{}', homeDir: home, now: () => ++clock })
    assert.equal(history.getUiState().scrollTop, 0)
    assert.equal(history.getUiState().tab, 'bot')

    const updated = history.setUiState({
      tab: 'project',
      scrollTop: 342.7,
      query: 'gem',
      selectedProject: 'gem-trade',
      onlyImportant: true,
      collapsedGroups: { 'bot:爱夏': true, 'triage:hidden': false },
      lastOpenedKey: '基米氖\u001fcg1'
    })
    assert.equal(updated.tab, 'project')
    assert.equal(updated.scrollTop, 343)
    assert.equal(updated.query, 'gem')
    assert.equal(updated.selectedProject, 'gem-trade')
    assert.equal(updated.onlyImportant, true)
    assert.deepEqual(updated.collapsedGroups, { 'bot:爱夏': true, 'triage:hidden': false })
    assert.equal(updated.lastOpenedKey, '基米氖\u001fcg1')

    // Partial update keeps previously saved fields
    const scrolled = history.setUiState({ scrollTop: 512 })
    assert.equal(scrolled.tab, 'project')
    assert.equal(scrolled.scrollTop, 512)
    assert.equal(scrolled.selectedProject, 'gem-trade')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('liveStatus degrades gracefully without agent:read and UI state persists fontScale and recentJumps', async () => {
  const home = await tempHome()
  try {
    const history = createProjectHistory({
      run: async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ ok: true, result: { bots: [{ name: '梅丽' }], unreachable: [] } })
        }
        if (args[0] === 'repo') return JSON.stringify({ ok: true, result: { repos: [] } })
        return JSON.stringify({ ok: true, result: { chats: [] } })
      },
      homeDir: home,
      now: () => 2000,
      liveHost: {
        async listWorkspaces() {
          return [
            {
              id: 'ws-1',
              kind: 'folder',
              name: '梅丽',
              path: 'C:/Users/Windows/.orca/bots/bot-4',
              status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 1999 }
            }
          ]
        },
        async listAgents() {
          throw new Error('capability_denied')
        }
      }
    })
    await history.snapshot()
    const live = await history.liveStatus()
    assert.equal(live.byBot['梅丽']?.state, 'working')

    const nextUi = history.setUiState({
      fontScale: 'comfort',
      recentJumps: [
        { key: '梅丽\u001fc1', bot: '梅丽', chatId: 'c1', title: '主窗', project: 'harness', at: 1 },
        { key: '梅丽\u001fc1', bot: '梅丽', chatId: 'c1', title: '重复应去重', project: null, at: 2 }
      ]
    })
    assert.equal(nextUi.fontScale, 'comfort')
    assert.equal(nextUi.recentJumps.length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('setProjectIgnored atomically persists and restores ignored repos in project-chat-map.json', async () => {
  const home = await tempHome()
  try {
    let clock = 500
    const history = createProjectHistory({ run: async () => '{}', homeDir: home, now: () => ++clock })
    const mapPath = mapPathFor(home)

    const ig = await history.setProjectIgnored({ project: 'roxy-rag', ignored: true })
    assert.equal(ig.ok, true)
    if (ig.ok) {
      assert.deepEqual(ig.ignoredProjects, ['roxy-rag'])
    }
    const saved = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.deepEqual(saved.ignoredProjects, ['roxy-rag'])

    const unig = await history.setProjectIgnored({ project: 'roxy-rag', ignored: false })
    assert.equal(unig.ok, true)
    if (unig.ok) {
      assert.deepEqual(unig.ignoredProjects, [])
    }
    const savedAfter = JSON.parse(await readFile(mapPath, 'utf8'))
    assert.equal(savedAfter.ignoredProjects, undefined)

    assert.equal((await history.setProjectIgnored({ project: '   ', ignored: true })).ok, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('parseCodebuddyJsonResult extracts result and blocks 429 rate-limit errors', () => {
  const okOut = JSON.stringify([
    { type: 'message', role: 'assistant' },
    { type: 'result', subtype: 'success', is_error: false, result: 'XMapSeek 开源发布完成' }
  ])
  assert.equal(parseCodebuddyJsonResult(okOut, ''), 'XMapSeek 开源发布完成')

  assert.throws(
    () => parseCodebuddyJsonResult('', '429 usage exceeds frequency limit'),
    (err: unknown) => err instanceof AiRunError && err.code === 'rate_limited'
  )
  assert.throws(
    () => parseCodebuddyJsonResult(JSON.stringify([{ type: 'result', is_error: true, result: 'bad' }]), ''),
    (err: unknown) => err instanceof AiRunError && err.code === 'ai_failed'
  )
})

test('generateLabel and batchGenerateLabels respect configured AI mode, context guard and batch parsing', async () => {
  const home = await tempHome()
  try {
    let aiCallCount = 0
    const history = createProjectHistory({
      run: async () => '{}',
      homeDir: home,
      readExcerpts: async () => ({}),
      runAi: async ({ settings, userPrompt }) => {
        aiCallCount += 1
        if (userPrompt.includes('请根据下面 JSON 数组中')) {
          return {
            raw: JSON.stringify({
              c1: 'XMapSeek 首版开源发布',
              c2: 'Q 版洛琪希绿幕基准图'
            }),
            model: settings.model || 'test-model',
            provider: settings.mode
          }
        }
        return {
          raw: '「璀璨宝石 CD 流水线落地」',
          model: settings.model || 'test-model',
          provider: settings.mode
        }
      }
    })

    // 0. Default mode is off -> cleanly returns ai_not_configured without invoking AI
    const offRes = await history.generateLabel({
      bot: '维里奈',
      chatId: 'c-off',
      title: 'Home',
      lastSaid: '璀璨宝石的模拟 CD 流水线已经落盘。',
      home: true
    })
    assert.equal(offRes.ok, false)
    if (!offRes.ok) assert.equal(offRes.code, 'ai_not_configured')
    assert.equal(aiCallCount, 0)

    // Enable configured AI engine via updateAiSettings
    const upd = await history.updateAiSettings({
      mode: 'cli_codebuddy',
      model: 'hy4flash-free',
      useMultiTurnContext: true
    })
    assert.equal(upd.ok, true)

    // 1. Empty Home chat with no project -> insufficient_context without calling AI
    const emptyRes = await history.generateLabel({
      bot: '贝蒂',
      chatId: 'c-empty',
      title: 'Home',
      projects: [],
      lastAsked: '──── From: ORCA:SIDE-CHAT ────\nInherited active work from replaced Home Chat',
      lastSaid: '',
      home: true
    })
    assert.equal(emptyRes.ok, false)
    if (!emptyRes.ok) assert.equal(emptyRes.code, 'insufficient_context')
    assert.equal(aiCallCount, 0)

    // 2. Low-signal Home chat with project -> clean rule fallback without calling AI
    const fbRes = await history.generateLabel({
      bot: '基米氖',
      chatId: 'c-fb',
      title: 'Home',
      projects: ['gem-trade'],
      lastAsked: '好的',
      lastSaid: null,
      home: true
    })
    assert.deepEqual(fbRes, { ok: true, label: 'gem-trade · 主窗', model: 'rule-fallback', source: 'fallback' })
    assert.equal(aiCallCount, 0)

    // 3. Single AI call via user-configured mode
    const singleRes = await history.generateLabel({
      bot: '维里奈',
      chatId: 'c-rate-limit',
      title: 'Home',
      projects: ['gem-trade'],
      lastAsked: '帮我把部署流程收尾',
      lastSaid: '璀璨宝石的模拟 CD 流水线已经落盘并自测通过。',
      home: true
    })
    assert.deepEqual(singleRes, {
      ok: true,
      label: '璀璨宝石 CD 流水线落地',
      model: 'hy4flash-free',
      source: 'ai'
    })
    assert.equal(aiCallCount, 1)

    // 4. Batch-in-one call mixes AI items, fallback items and skipped empty chats
    const batchRes = await history.batchGenerateLabels({
      chats: [
        {
          bot: '安可',
          chatId: 'c-xmap',
          title: 'Home',
          projects: ['XMapSeek'],
          lastSaid: 'XMapSeek 开源发布与 GitHub 门面装潢已完成',
          home: true
        },
        {
          bot: '爱夏',
          chatId: 'c-aixa',
          title: 'Home',
          projects: [],
          lastSaid: 'Q 版洛琪希纯绿幕基准图已经生成好了',
          home: true
        },
        {
          bot: '基米氖',
          chatId: 'c-proj-only',
          title: 'Home',
          projects: ['ai-parse-document'],
          lastAsked: 'ok',
          home: true
        },
        {
          bot: '贝蒂',
          chatId: 'c-skip',
          title: 'Home',
          projects: [],
          lastAsked: '重试',
          home: true
        }
      ]
    })
    assert.equal(batchRes.ok, true)
    if (batchRes.ok) {
      assert.equal(batchRes.skipped, 1)
      assert.equal(batchRes.model, 'hy4flash-free')
      assert.equal(batchRes.items.length, 3)
      const byKey = new Map(batchRes.items.map((item) => [item.key, item]))
      assert.equal(byKey.get(jointKey('安可', 'c-xmap'))?.label, 'XMapSeek 首版开源发布')
      assert.equal(byKey.get(jointKey('爱夏', 'c-aixa'))?.label, 'Q 版洛琪希绿幕基准图')
      assert.equal(byKey.get(jointKey('基米氖', 'c-proj-only'))?.label, 'ai-parse-document · 主窗')
      assert.equal(byKey.get(jointKey('基米氖', 'c-proj-only'))?.source, 'fallback')
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readLocalSessionExcerpts reads head/middle/tail turns from SQLite journal_items read-only', async () => {
  const home = await tempHome()
  try {
    const dbPath = path.join(home, 'agent-session-domain.db')
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (p: string) => { exec: (s: string) => void; prepare: (s: string) => { run: (...a: unknown[]) => void }; close: () => void }
    }
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE journal_items (
        session_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        subagent_row INTEGER NOT NULL DEFAULT 0,
        message_role TEXT,
        payload_json TEXT
      )
    `)
    const ins = db.prepare(
      'INSERT INTO journal_items (session_id, ordinal, hidden, subagent_row, message_role, payload_json) VALUES (?, ?, ?, ?, ?, ?)'
    )
    const msg = (text: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ body: { ...extra, blocks: [{ type: 'text', text }] } })

    ins.run('s1', 1, 0, 0, 'user', msg('Orca: you were just created. Start setup.'))
    ins.run('s1', 2, 0, 0, 'user', msg('我想做一个无职转生全卷小说 RAG 知识库项目'))
    ins.run('s1', 3, 0, 0, 'assistant', msg('好的，先搭向量检索和洛琪希角色问答链路'))
    ins.run('s1', 4, 1, 0, 'user', msg('这条是隐藏消息不应被读取'))
    ins.run('s1', 5, 0, 1, 'assistant', msg('这条是子代理消息不应被读取'))
    ins.run('s1', 6, 0, 0, 'user', msg('/compact', { command: { name: 'compact' } }))
    ins.run('s1', 7, 0, 0, 'user', msg('重试'))
    ins.run('s1', 8, 0, 0, 'user', msg('给洛琪希角色生成 Q 版纯绿幕动作基准图'))
    ins.run('s1', 9, 0, 0, 'assistant', msg('中段助手长日志：这里有很多无关的执行细节，在全量模式下不应淹没主线'))
    ins.run('s1', 10, 0, 0, 'user', msg('把检索结果加上原卷页码与章节引用'))
    ins.run('s1', 11, 0, 0, 'assistant', msg('已补全原卷页码引用并通过端到端回归测试'))
    db.close()

    // Sampled mode (8): keeps all 6 substantive messages (3 user + 3 assistant <= 8)
    const map = await readLocalSessionExcerpts(['s1'], { dbPath, maxExcerptsPerChat: 8 })
    assert.equal(map.s1?.length, 6)
    assert.match(map.s1[0].text, /无职转生全卷小说 RAG/)
    assert.match(map.s1[map.s1.length - 1].text, /已补全原卷页码引用/)

    // Head & tail mode (default 首尾 4 条): captures earliest 2 + latest 2 substantive turns chronologically
    const map4 = await readLocalSessionExcerpts(['s1'], { dbPath, maxExcerptsPerChat: 4 })
    assert.equal(map4.s1?.length, 4)
    assert.match(map4.s1[0].text, /无职转生全卷小说 RAG/)
    assert.match(map4.s1[1].text, /洛琪希角色问答链路/)
    assert.match(map4.s1[2].text, /原卷页码与章节引用/)
    assert.match(map4.s1[3].text, /已补全原卷页码引用/)
    assert.equal(map4.s1.some((x) => x.text.includes('中段助手长日志')), false)

    // All-context mode (0): includes ALL substantive user prompts + only first/last assistant anchors (skips mid assistant bloat)
    const mapAll = await readLocalSessionExcerpts(['s1'], { dbPath, maxExcerptsPerChat: 0 })
    const allTexts = (mapAll.s1 ?? []).map((x) => x.text).join('\n')
    assert.match(allTexts, /无职转生全卷小说 RAG/)
    assert.match(allTexts, /纯绿幕动作基准图/)
    assert.match(allTexts, /原卷页码与章节引用/)
    assert.match(allTexts, /洛琪希角色问答链路/)
    assert.match(allTexts, /已补全原卷页码引用/)
    assert.equal(allTexts.includes('中段助手长日志'), false)

    let capturedPrompts: string[] = []
    const history = createProjectHistory({
      run: async () => '{}',
      homeDir: home,
      sessionDbPath: dbPath,
      runAi: async ({ settings, userPrompt }) => {
        capturedPrompts.push(userPrompt)
        if (userPrompt.includes('"id": "c1"')) {
          const ids = [...userPrompt.matchAll(/"id": "(c\d+)"/g)].map((m) => m[1])
          const obj: Record<string, string> = {}
          for (const id of ids) obj[id] = `标题-${id}`
          return {
            raw: JSON.stringify(obj),
            model: settings.model || 'hy4flash-free',
            provider: settings.mode
          }
        }
        return {
          raw: '无职转生洛琪希RAG与绿幕图',
          model: settings.model || 'hy4flash-free',
          provider: settings.mode
        }
      }
    })
    await history.updateAiSettings({ mode: 'cli_codebuddy', model: 'hy4flash-free', contextTurns: 4 })
    const res = await history.generateLabel({
      bot: '爱夏',
      chatId: 's1',
      title: 'Home',
      lastAsked: '好的',
      lastSaid: '',
      home: true
    })
    assert.equal(res.ok, true)
    assert.match(capturedPrompts[0], /无职转生全卷小说 RAG/)
    assert.match(capturedPrompts[0], /已补全原卷页码引用/)
    assert.equal(capturedPrompts[0].includes('中段助手长日志'), false)

    // Explicit per-request contextTurns: 0 triggers all-user-spine mode without modifying saved settings
    capturedPrompts = []
    const resAll = await history.generateLabel({
      bot: '爱夏',
      chatId: 's1',
      title: 'Home',
      lastAsked: '好的',
      lastSaid: '',
      home: true,
      contextTurns: 0
    })
    assert.equal(resAll.ok, true)
    assert.match(capturedPrompts[0], /"contextScope": "all-user-spine"/)
    assert.equal(capturedPrompts[0].includes('中段助手长日志'), false)

    // Batch generation in all-context mode auto-chunks 6 chats into multiple AI calls
    capturedPrompts = []
    const batchAll = await history.batchGenerateLabels({
      contextTurns: 0,
      chats: Array.from({ length: 6 }, (_, i) => ({
        bot: '爱夏',
        chatId: `batch-${i + 1}`,
        title: 'Home',
        home: true,
        excerpts: Array.from({ length: 20 }, (__, j) => ({
          role: 'user' as const,
          text: `窗口 ${i + 1} 第 ${j + 1} 轮需求：构建并验证插件核心模块 module-${i + 1}-${j + 1}.ts 的完整流程`
        }))
      }))
    })
    assert.equal(batchAll.ok, true)
    if (batchAll.ok) {
      assert.equal(batchAll.items.length, 6)
    }
    assert.ok(capturedPrompts.length >= 2, `expected batch all-context to chunk into >=2 AI calls, got ${capturedPrompts.length}`)

    // cancelAiNaming aborts an in-flight generateLabel request and surfaces code: 'aborted'
    let seenAbort = false
    const cancelHistory = createProjectHistory({
      run: async () => '{}',
      homeDir: home,
      sessionDbPath: dbPath,
      runAi: async ({ signal }) =>
        new Promise((resolve, reject) => {
          const onAbort = () => {
            seenAbort = true
            reject(new Error('aborted by test'))
          }
          if (signal?.aborted) {
            onAbort()
            return
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          setTimeout(() => resolve({ raw: '太晚了', model: 'm', provider: 'cli_codebuddy' }), 5000)
        })
    })
    const pendingGen = cancelHistory.generateLabel({
      bot: '爱夏',
      chatId: 's1',
      title: 'Home',
      home: true,
      requestId: 'single-cancel-test'
    })
    await new Promise((r) => setTimeout(r, 30))
    const cancelRes = cancelHistory.cancelAiNaming({ requestId: 'single-cancel-test' })
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.cancelled, 1)
    const genRes = await pendingGen
    assert.equal(seenAbort, true)
    assert.equal(genRes.ok, false)
    if (!genRes.ok) assert.equal(genRes.code, 'aborted')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('large bot avatars stay out of history.snapshot (< 1 MiB) and transfer losslessly via chunked history.botAvatar', async () => {
  const home = await tempHome()
  try {
    // Create 3 bots with 600 KiB PNG avatars each (1.8 MiB raw -> 2.4 MiB base64 if inlined!)
    const bigAvatarBytes = Buffer.alloc(600 * 1024)
    bigAvatarBytes[0] = 0x89
    bigAvatarBytes[1] = 0x50
    bigAvatarBytes[2] = 0x4e
    bigAvatarBytes[3] = 0x47
    for (let i = 4; i < bigAvatarBytes.length; i++) bigAvatarBytes[i] = i % 251

    for (const [dir, name] of [
      ['bot-1', '梅丽'],
      ['bot-2', '基米氖'],
      ['bot-3', '贝蒂']
    ]) {
      const botDir = path.join(home, '.orca', 'bots', dir)
      await mkdir(botDir, { recursive: true })
      await writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ name }), 'utf8')
      await writeFile(path.join(botDir, 'avatar.png'), bigAvatarBytes)
    }

    const scan = await scanBotAvatars(home)
    assert.deepEqual(scan.inline, {}, 'avatars > 16 KiB must not be inlined in snapshot')
    assert.equal(Object.keys(scan.versions).length, 3)

    const run: RunOrca = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { bots: [{ name: '梅丽' }, { name: '基米氖' }, { name: '贝蒂' }], unreachable: [] }
        })
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { repos: [] } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return JSON.stringify({ ok: true, result: { bot: args[3], chats: [chatJson(`c-${args[3]}`)] } })
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const history = createProjectHistory({ run, homeDir: home })
    const snap = await history.snapshot()
    const payloadBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8')
    assert.ok(payloadBytes < 50 * 1024, `snapshot payload should stay tiny (got ${payloadBytes} bytes)`)
    assert.equal(snap.botAvatars, undefined)
    assert.equal(Object.keys(snap.botAvatarVersions ?? {}).length, 3)

    // Reassemble 600 KiB avatar via chunked history.botAvatar (each chunk <= 420 KiB raw -> well under 1 MiB)
    const parts: Buffer[] = []
    let offset = 0
    let chunks = 0
    while (true) {
      const res = await history.botAvatar({ bot: '梅丽', offset })
      assert.equal(res.ok, true)
      if (!res.ok || 'missing' in res) throw new Error('expected avatar chunk')
      assert.ok(Buffer.byteLength(JSON.stringify(res), 'utf8') < 700 * 1024)
      parts.push(Buffer.from(res.chunkBase64, 'base64'))
      chunks += 1
      if (!res.hasMore) break
      offset = res.nextOffset
    }
    assert.equal(chunks, 2)
    assert.deepEqual(Buffer.concat(parts), bigAvatarBytes)

    // Missing bot avatar returns structured missing:true; invalid offset returns invalid_input
    assert.deepEqual(await readBotAvatarChunk(home, { bot: '不存在' }), {
      ok: true,
      bot: '不存在',
      missing: true
    })
    const badOffset = await readBotAvatarChunk(home, { bot: '梅丽', offset: 999_999_999 })
    assert.equal(badOffset.ok, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('updateMeta and batchUpdate persist dismissedSuggestions and filter them out on next snapshot', async () => {
  const home = await tempHome()
  try {
    let clock = 500
    const run: RunOrca = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { bots: [{ name: '梅丽' }], unreachable: [] } })
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: {
            repos: [
              { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' },
              { path: 'C:/agent_project/roxy-rag', displayName: 'roxy-rag' }
            ]
          }
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return JSON.stringify({
          ok: true,
          result: {
            bot: '梅丽',
            chats: [
              chatJson('c1', { lastAsked: 'XMapSeek 与 roxy-rag 对比' }),
              chatJson('c2', { lastAsked: 'roxy-rag 检索优化' })
            ]
          }
        })
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const history = createProjectHistory({ run, homeDir: home, now: () => ++clock })
    const before = await history.snapshot()
    assert.deepEqual(before.chats.find((c) => c.id === 'c1')?.suggestions, ['roxy-rag', 'XMapSeek'])

    const dismissed = await history.updateMeta({
      bot: '梅丽',
      chatId: 'c1',
      dismissedSuggestions: ['XMapSeek']
    })
    assert.equal(dismissed.ok, true)
    if (dismissed.ok) assert.deepEqual(dismissed.dismissedSuggestions, ['XMapSeek'])

    const batch = await history.batchUpdate({
      updates: [{ bot: '梅丽', chatId: 'c2', dismissedSuggestions: ['roxy-rag'] }]
    })
    assert.equal(batch.ok, true)
    if (batch.ok) assert.deepEqual(batch.updated[0].dismissedSuggestions, ['roxy-rag'])

    const after = await history.snapshot()
    assert.deepEqual(after.chats.find((c) => c.id === 'c1')?.suggestions, ['roxy-rag'])
    assert.deepEqual(after.chats.find((c) => c.id === 'c2')?.suggestions, [])
    assert.equal(after.unassignedWithSuggestion, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('createProject, setProjectChats, renameProject and deleteProject persist atomically in project-chat-map.json', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'orca-history-proj-mgmt-'))
  try {
    let clock = 500
    const run: RunOrca = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return JSON.stringify({ ok: true, result: { bots: [{ name: '梅丽', self: false }] } })
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { repos: [{ path: 'C:/repo/orca-chat-history', displayName: 'orca-chat-history' }] }
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return JSON.stringify({
          ok: true,
          result: {
            chats: [
              { id: 'c1', title: '复盘1', lastActivityAt: 1000, home: false, self: false, closed: false },
              { id: 'c2', title: '复盘2', lastActivityAt: 900, home: false, self: false, closed: false }
            ]
          }
        })
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    }

    const history = createProjectHistory({ run, homeDir: home, now: () => ++clock })

    // 1. Create empty custom project
    const created = await history.createProject({ project: '学习笔记', chats: [] })
    assert.equal(created.ok, true)
    if (created.ok) {
      assert.deepEqual(created.customProjects, ['学习笔记'])
      assert.equal(created.assignedCount, 0)
    }

    const snap1 = await history.snapshot()
    assert.deepEqual(snap1.customProjects, ['学习笔记'])
    assert.deepEqual(snap1.repoProjects, ['orca-chat-history'])
    assert.ok(snap1.groups.some((g) => g.project === '学习笔记' && g.chats.length === 0))

    // 2. Add & remove chats atomically
    const mem1 = await history.setProjectChats({
      project: '学习笔记',
      add: [
        { bot: '梅丽', chatId: 'c1' },
        { bot: '梅丽', chatId: 'c2' }
      ]
    })
    assert.equal(mem1.ok, true)
    if (mem1.ok) {
      assert.equal(mem1.added, 2)
      assert.equal(mem1.removed, 0)
    }

    // 3. Rename custom project
    const renamed = await history.renameProject({ from: '学习笔记', to: '技术笔记' })
    assert.equal(renamed.ok, true)
    if (renamed.ok) {
      assert.equal(renamed.renamedChats, 2)
      assert.deepEqual(renamed.customProjects, ['技术笔记'])
    }

    // 4. Remove one chat
    const mem2 = await history.setProjectChats({
      project: '技术笔记',
      remove: [{ bot: '梅丽', chatId: 'c2' }]
    })
    assert.equal(mem2.ok, true)
    if (mem2.ok) assert.equal(mem2.removed, 1)

    // 5. Delete custom project and verify affectedChats returned
    const deleted = await history.deleteProject({ project: '技术笔记' })
    assert.equal(deleted.ok, true)
    if (deleted.ok) {
      assert.deepEqual(deleted.affectedChats, [{ bot: '梅丽', chatId: 'c1' }])
      assert.deepEqual(deleted.customProjects, [])
    }

    const snap2 = await history.snapshot()
    assert.equal(snap2.customProjects, undefined)
    assert.equal(snap2.groups.length, 0)
    assert.equal(snap2.unassigned.length, 2)

    // 6. renameProject rejects colliding target name (case-insensitive) and allows case-only rename
    assert.equal((await history.createProject({ project: 'Alpha', chats: [{ bot: '梅丽', chatId: 'c1' }] })).ok, true)
    assert.equal((await history.createProject({ project: 'Beta', chats: [{ bot: '梅丽', chatId: 'c2' }] })).ok, true)
    const conflictRename = await history.renameProject({ from: 'Alpha', to: 'beta' })
    assert.equal(conflictRename.ok, false)
    if (!conflictRename.ok) assert.equal(conflictRename.code, 'already_exists')
    const conflictRepoRename = await history.renameProject({ from: 'Alpha', to: 'ORCA-CHAT-HISTORY' })
    assert.equal(conflictRepoRename.ok, false)
    if (!conflictRepoRename.ok) assert.equal(conflictRepoRename.code, 'already_exists')
    const caseOnlyRename = await history.renameProject({ from: 'Alpha', to: 'ALPHA' })
    assert.equal(caseOnlyRename.ok, true)

    // 7. createProject & setProjectChats return project_limit_exceeded when a chat already has 20 project tags
    const twenty = Array.from({ length: 20 }, (_, i) => `p-${i + 1}`)
    assert.equal((await history.updateMeta({ bot: '梅丽', chatId: 'c1', projects: twenty })).ok, true)
    const overCreate = await history.createProject({
      project: 'p-21',
      chats: [{ bot: '梅丽', chatId: 'c1' }]
    })
    assert.equal(overCreate.ok, false)
    if (!overCreate.ok) assert.equal(overCreate.code, 'project_limit_exceeded')
    const overAdd = await history.setProjectChats({
      project: 'p-21',
      add: [{ bot: '梅丽', chatId: 'c1' }]
    })
    assert.equal(overAdd.ok, false)
    if (!overAdd.ok) assert.equal(overAdd.code, 'project_limit_exceeded')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
