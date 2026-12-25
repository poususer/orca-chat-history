// Production panel.html integrity checks + property-based invariant tests for core state machines.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import {
  applyBatchMeta,
  applyClear,
  buildSnapshot,
  emptyMap,
  estimateIpcPayloadBytes,
  fitSnapshotToIpcBudget,
  jointKey,
  MAX_PROJECTS_PER_CHAT,
  normalizeProjects,
  parseProjectChatMapText,
  parseSnapshotCache,
  serializeMap,
  SNAPSHOT_IPC_MAX_BYTES,
  suggestProjects,
  summarizeSnapshotForCache,
  withIgnoredProject,
  withMeta,
  withMetaBatch,
  type CliBot,
  type CliRepo,
  type HistorySnapshot,
  type ProjectChatMap,
  type RawChat
} from './core.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeRng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function assertSnapshotInvariants(snap: HistorySnapshot): void {
  assert.equal(snap.ledger.reconciled, true, 'ledger must stay reconciled')
  assert.equal(snap.ledger.fetched, snap.totalChats)
  assert.equal(snap.chats.length, snap.totalChats)
  assert.equal(snap.ledger.assigned + snap.ledger.unassigned, snap.ledger.fetched)
  assert.equal(snap.unassigned.length, snap.ledger.unassigned)

  const seenKeys = new Set<string>()
  for (const c of snap.chats) {
    assert.equal(seenKeys.has(c.key), false, `duplicate chat key ${c.key}`)
    seenKeys.add(c.key)
    assert.equal(c.project, c.projects[0] ?? null, 'project must mirror projects[0]')
    assert.ok(c.projects.length <= MAX_PROJECTS_PER_CHAT, 'projects cap enforced')
    const projLower = new Set(c.projects.map((p) => p.toLowerCase()))
    assert.equal(projLower.size, c.projects.length, 'projects must have no case-insensitive duplicates')
    if (c.projects.length === 0) {
      assert.equal(c.source, null, 'unassigned chat must have null source')
    }
    if (c.dismissedSuggestions) {
      for (const d of c.dismissedSuggestions) {
        assert.equal(projLower.has(d.toLowerCase()), false, 'projects and dismissedSuggestions must be disjoint')
      }
      const dismissedLower = new Set(c.dismissedSuggestions.map((d) => d.toLowerCase()))
      for (const s of c.suggestions) {
        assert.equal(dismissedLower.has(s.toLowerCase()), false, 'dismissed suggestion must not appear in suggestions')
      }
    }
    assert.equal(c.suggestion, c.suggestions.length === 1 ? c.suggestions[0] : null)
  }
}

test('panel.html manifest contract, JS syntax, unique DOM IDs, SVG sprites and zh/en i18n parity', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8')) as {
    manifestVersion: number
    id: string
    version: string
    main: string
    contributes: { panels: Array<{ id: string; entry: string }> }
  }
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.id, 'chat-history')
  assert.equal(manifest.main, 'src/worker.ts')
  assert.equal(manifest.contributes.panels[0]?.entry, 'panel.html')

  const html = readFileSync(path.join(ROOT, 'panel.html'), 'utf8')
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'panel.html must contain an inline <script>')
  // Syntax validation
  new Function(scriptMatch![1])

  // Check unique static DOM IDs in HTML body
  const bodyHtml = html.slice(html.indexOf('<body>'), html.indexOf('<script>'))
  const ids = [...bodyHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  assert.equal(new Set(ids).size, ids.length, 'panel.html body must not contain duplicate DOM IDs')

  // Every svgIcon('ic-...') reference must match a <symbol id="..."> in #svgSprite
  const symbols = new Set([...bodyHtml.matchAll(/<symbol\s+id="([^"]+)"/g)].map((m) => m[1]))
  const iconRefs = [...scriptMatch![1].matchAll(/svgIcon\(\s*'([^']+)'/g)].map((m) => m[1])
  assert.ok(iconRefs.length >= 6, 'panel.html must reuse sprite icons via svgIcon()')
  for (const ref of iconRefs) {
    assert.ok(symbols.has(ref), `SVG sprite missing symbol #${ref}`)
  }

  // Extract I18N object and assert exact zh <-> en key & type parity
  const i18nMatch = scriptMatch![1].match(/const I18N = (\{[\s\S]*?\n        \})\n/)
  assert.ok(i18nMatch, 'panel.html must declare I18N dictionary')
  const i18n = new Function(`return (${i18nMatch![1]})`)() as {
    zh: Record<string, unknown>
    en: Record<string, unknown>
  }
  const zhKeys = Object.keys(i18n.zh).sort()
  const enKeys = Object.keys(i18n.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'I18N.zh and I18N.en must have identical key sets')
  for (const key of zhKeys) {
    assert.equal(typeof i18n.zh[key], typeof i18n.en[key], `I18N type mismatch for key "${key}"`)
  }
})

test('property test: randomized mutation sequences preserve all map, snapshot and cache invariants', () => {
  const rng = makeRng(20261225)
  const bots: CliBot[] = [
    { name: '梅丽', self: true },
    { name: '基米氖', self: false },
    { name: '维里奈', self: false }
  ]
  const pool = ['XMapSeek', 'xmapseek', 'gem-trade', 'GEM-TRADE', 'roxy-rag', 'video-understand-mcp', '中文项目']
  const repos: CliRepo[] = [
    { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' },
    { path: 'C:/agent_project/gem-trade', displayName: 'gem-trade' },
    { path: 'C:/agent_project/roxy-rag', displayName: 'roxy-rag' },
    { path: 'C:/agent_project/video-understand-mcp', displayName: 'video-understand-mcp' }
  ]
  const fetched = bots.map((b, bIdx) => ({
    bot: b.name,
    chats: Array.from({ length: 12 }, (_, i): RawChat => ({
      id: `c-${bIdx}-${i}`,
      title: i === 0 ? 'Home' : i % 4 === 0 ? `自动评估 run ${i}` : `讨论 ${pool[i % pool.length]} 问题`,
      lastActivityAt: 1797523000000 + i * 500 + bIdx * 10,
      lastAsked: `排查 ${pool[(i + 2) % pool.length]} 与 ${pool[(i + 4) % pool.length]}`,
      lastSaid: `已完成检查 #${i}`,
      home: i === 0,
      self: false,
      closed: i % 3 === 0,
      reason: null
    }))
  }))

  let map: ProjectChatMap = emptyMap()
  let snap = buildSnapshot({
    now: 1797526500000,
    bots,
    fetched,
    repos,
    map,
    repoBindings: { byChatId: {}, conflicts: [] }
  })
  assertSnapshotInvariants(snap)

  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]

  for (let step = 0; step < 120; step++) {
    const bot = pick(bots).name
    const chatId = `c-${bots.findIndex((b) => b.name === bot)}-${Math.floor(rng() * 12)}`
    const key = jointKey(bot, chatId)
    const op = Math.floor(rng() * 5)

    if (op === 0) {
      const projs = Array.from({ length: Math.floor(rng() * 4) }, () => pick(pool))
      const dismissed = Array.from({ length: Math.floor(rng() * 3) }, () => pick(pool))
      const patch = {
        projects: projs,
        dismissedSuggestions: dismissed,
        pinned: rng() > 0.7,
        hidden: rng() > 0.85,
        label: rng() > 0.5 ? `备注 ${step}` : null
      }
      map = withMeta(map, bot, chatId, patch, step)
      snap = applyBatchMeta(snap, [{ key, patch }])
    } else if (op === 1) {
      const batch = Array.from({ length: 4 }, () => {
        const b = pick(bots).name
        const cid = `c-${bots.findIndex((x) => x.name === b)}-${Math.floor(rng() * 12)}`
        return {
          bot: b,
          chatId: cid,
          patch: { projects: [pick(pool), pick(pool)], hidden: rng() > 0.8 }
        }
      })
      map = withMetaBatch(map, batch, step)
      snap = applyBatchMeta(
        snap,
        batch.map((x) => ({ key: jointKey(x.bot, x.chatId), patch: x.patch }))
      )
    } else if (op === 2) {
      map = withMeta(map, bot, chatId, { projects: [] }, step)
      snap = applyClear(snap, key)
    } else if (op === 3) {
      map = withIgnoredProject(map, pick(pool), rng() > 0.5)
    } else {
      // Full round-trip serialization + rebuild
      const reparsed = parseProjectChatMapText(serializeMap(map))
      snap = buildSnapshot({
        now: 1797526500000 + step,
        bots,
        fetched,
        repos,
        map: reparsed,
        repoBindings: { byChatId: {}, conflicts: [] }
      })
      const cached = summarizeSnapshotForCache(snap, 1797526500000 + step)
      assert.ok(cached)
      const restored = parseSnapshotCache(JSON.parse(JSON.stringify(cached)))
      assert.ok(restored)
      assertSnapshotInvariants(restored!.snapshot)
    }
    assertSnapshotInvariants(snap)
  }

  // Verify normalizeProjects deduplicates case-insensitively while preserving first casing
  assert.deepEqual(normalizeProjects(['XMapSeek', 'xmapseek', 'GEM-TRADE', 'gem-trade']), [
    'XMapSeek',
    'GEM-TRADE'
  ])
})

test('property test: Aho-Corasick suggestion engine matches regex reference oracle on edge cases', () => {
  const repos: CliRepo[] = [
    { path: 'C:/work/foo', displayName: 'foo' },
    { path: 'C:/work/foobar', displayName: 'foobar' },
    { path: 'C:/work/bar-baz', displayName: 'bar-baz' },
    { path: 'C:/work/c++', displayName: 'c++' },
    { path: 'C:/work/alpha/中文库', displayName: '中文库' }
  ]
  const aliases = {
    foo: ['f1', '短别名'],
    foobar: ['foob']
  }

  const cases: Array<{ title: string | null; lastAsked: string | null; lastSaid: string | null; expected: string[] }> = [
    { title: 'foobar only', lastAsked: null, lastSaid: null, expected: ['foobar'] },
    { title: 'foo and foobar', lastAsked: null, lastSaid: null, expected: ['foo', 'foobar'] },
    { title: 'myfoo1 should not match anything', lastAsked: 'prefixfoobar', lastSaid: null, expected: [] },
    { title: 'bar-baz!', lastAsked: '看看中文库和短别名', lastSaid: null, expected: ['中文库', 'bar-baz', 'foo'] },
    { title: 'win path', lastAsked: 'C:\\work\\bar-baz\\src\\index.ts', lastSaid: null, expected: ['bar-baz'] },
    { title: 'c++ compiler', lastAsked: 'hello c++ world', lastSaid: null, expected: ['c++'] }
  ]

  for (const tc of cases) {
    const got = suggestProjects(tc, repos, { aliases })
    assert.deepEqual(got, tc.expected, `mismatch on "${tc.title}"`)
  }
})

test('property test: fitSnapshotToIpcBudget strictly enforces arbitrary tight and large budgets', () => {
  const bots: CliBot[] = [{ name: '梅丽', self: true }]
  const repos: CliRepo[] = [{ path: 'C:/p/alpha', displayName: 'alpha' }]
  const chats: RawChat[] = Array.from({ length: 600 }, (_, i) => ({
    id: `chat-${i}`,
    title: `超长中文对话标题测试条目 ${i}`,
    lastActivityAt: 1797523500000 - i * 1000,
    lastAsked: '中文提问内容用于测试体积裁剪 '.repeat(12),
    lastSaid: '中文回答内容用于测试体积裁剪 '.repeat(12),
    home: i === 0,
    self: false,
    closed: i > 20,
    reason: null
  }))
  const snap = buildSnapshot({
    now: 1797526500000,
    bots,
    repos,
    map: emptyMap(),
    repoBindings: { byChatId: {}, conflicts: [] },
    fetched: [{ bot: '梅丽', chats }]
  })

  for (const budget of [40_000, 120_000, 300_000, SNAPSHOT_IPC_MAX_BYTES]) {
    const fitted = fitSnapshotToIpcBudget(snap, budget)
    const actual = estimateIpcPayloadBytes(fitted)
    assert.ok(actual <= budget, `budget=${budget} violated: actual=${actual}`)
    assertSnapshotInvariants(fitted)
  }
})
