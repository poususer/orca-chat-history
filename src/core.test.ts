import { assert, test } from 'orca/testing'
import {
  applyAssignment,
  applyBatchMeta,
  applyChatMeta,
  applyClear,
  buildBatchLabelsPrompt,
  buildSingleLabelPrompt,
  buildSnapshot,
  chatPreviewFor,
  chunkBatchLabelCandidates,
  cleanMarkdownText,
  cleanText,
  collectRepoBindings,
  computeLiveStatus,
  displayTitleFor,
  emptyMap,
  estimateIpcPayloadBytes,
  extractJournalMessageText,
  extractLabelContext,
  fallbackLabelForChat,
  fitExcerptsToBudget,
  fitSnapshotToIpcBudget,
  groupChatsByBot,
  SNAPSHOT_IPC_MAX_BYTES,
  isImportantChat,
  isOneOffChat,
  jointKey,
  mapWithConcurrency,
  parseBatchLabelsOutput,
  parseBotList,
  parseChatList,
  parseProjectChatMap,
  parseProjectChatMapText,
  parseRepoList,
  parseSnapshotCache,
  resolveWorkspaceProject,
  sampleConversationIndices,
  sanitizeGeneratedLabel,
  serializeMap,
  stripAgentMailNoise,
  suggestProject,
  suggestProjects,
  summarizeSnapshotForCache,
  TITLE_MAX,
  PREVIEW_MAX,
  withAssignment,
  withCreatedProject,
  withDeletedProject,
  withIgnoredProject,
  withMeta,
  withProjectMembership,
  withRenamedProject,
  type CliBot,
  type CliRepo,
  type RawChat
} from './core.ts'

const bots: CliBot[] = [
  { name: '梅丽', self: true },
  { name: '基米氖', self: false }
]
const repos: CliRepo[] = [
  { path: 'C:/agent_project/gem-trade-workspace/gem-trade', displayName: 'gem-trade' },
  { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' },
  { path: 'C:/agent_project/roxy-rag', displayName: 'roxy-rag' },
  { path: 'C:\\Users\\Windows', displayName: '~' }
]

function rawChat(id: string, over: Partial<RawChat> = {}): RawChat {
  return {
    id,
    title: null,
    lastActivityAt: 1797523392395,
    lastAsked: null,
    lastSaid: null,
    home: false,
    self: false,
    closed: false,
    reason: null,
    ...over
  }
}

function snapshotOf(
  fetched: { bot: string; chats: RawChat[] }[],
  extra: Partial<Parameters<typeof buildSnapshot>[0]> = {}
) {
  return buildSnapshot({
    now: 1797523500000,
    bots,
    fetched,
    repos,
    map: emptyMap(),
    repoBindings: { byChatId: {}, conflicts: [] },
    failures: [],
    warnings: [],
    ...extra
  })
}

test('validates CLI JSON and keeps unreachable, closed, home and null fields', () => {
  const parsedBots = parseBotList({
    ok: true,
    result: {
      bots: [{ name: '梅丽', self: true }, { name: '基米氖' }],
      unreachable: [{ name: '远端', reason: '离线' }, '旧节点']
    }
  })
  assert.deepEqual(parsedBots.bots, [
    { name: '梅丽', self: true },
    { name: '基米氖', self: false }
  ])
  assert.deepEqual(parsedBots.unreachable, ['远端：离线', '旧节点'])
  assert.throws(() => parseBotList({ ok: false, error: { message: '未登录' } }), /未登录/)
  assert.throws(() => parseBotList({ ok: true, result: {} }), /bots/)
  assert.throws(() => parseBotList({ ok: true, result: { bots: [{ name: 'A' }, { name: 'A' }] } }), /重复/)

  const chats = parseChatList(
    {
      ok: true,
      result: {
        bot: '梅丽',
        chats: [
          { id: 'c1', title: null, lastActivityAt: 5, lastAsked: null, lastSaid: null, home: true, closed: true },
          { id: 'c2', title: '普通', lastActivityAt: 6, self: true }
        ]
      }
    },
    '梅丽'
  )
  assert.equal(chats[0].closed, true)
  assert.equal(chats[0].home, true)
  assert.equal(chats[0].title, null)
  assert.equal(chats[1].self, true)
  assert.equal(chats[1].lastSaid, null)
  assert.throws(
    () =>
      parseChatList(
        { ok: true, result: { chats: [{ id: 'c1', lastActivityAt: 1 }, { id: 'c1', lastActivityAt: 2 }] } },
        '梅丽'
      ),
    /重复/
  )
  assert.throws(
    () => parseChatList({ ok: true, result: { chats: [{ id: 'c1', lastActivityAt: 'x' }] } }, '梅丽'),
    /lastActivityAt/
  )
  assert.throws(
    () => parseChatList({ ok: true, result: { chats: [{ id: 'c1', lastActivityAt: 1, closed: 'yes' }] } }, '梅丽'),
    /closed/
  )

  assert.deepEqual(parseRepoList({ ok: true, result: { repos: [{ path: 'C:\\p\\demo' }] } }), [
    { path: 'C:\\p\\demo', displayName: 'demo' }
  ])
  assert.throws(() => parseRepoList({ ok: true, result: { repos: [{ path: '' }] } }), /path/)
})

test('joint key separates same chat id across bots and display title falls back in order', () => {
  const snap = snapshotOf([
    {
      bot: '梅丽',
      chats: [
        rawChat('same', { title: '   ', lastAsked: '问梅丽', lastSaid: '答梅丽', closed: true }),
        rawChat('q-only', { lastAsked: '只有提问' }),
        rawChat('a-only', { lastSaid: '只有回答' }),
        rawChat('none-12345678')
      ]
    },
    { bot: '基米氖', chats: [rawChat('same', { lastAsked: '问基米氖' })] }
  ])
  assert.notEqual(jointKey('梅丽', 'same'), jointKey('基米氖', 'same'))
  assert.equal(snap.totalChats, 5)
  assert.equal(snap.chats.length, 5)
  assert.equal(snap.closedCount, 1)
  assert.equal(new Set(snap.unassigned.map((chat) => chat.key)).size, 5)
  const titles = snap.unassigned.map((chat) => chat.displayTitle)
  assert.ok(titles.includes('问梅丽'))
  assert.ok(titles.includes('只有提问'))
  assert.ok(titles.includes('只有回答'))
  assert.ok(titles.includes('聊天 none-123'))
  assert.equal(displayTitleFor({ id: 'abcdef123456', title: '标题', lastAsked: '问', lastSaid: '答' }), '标题')
  assert.equal(snap.ledger.fetched, 5)
  assert.equal(snap.ledger.assigned + snap.ledger.unassigned, 5)
  assert.equal(snap.ledger.reconciled, true)
})

test('attribution priority is explicit map, then repo doc, then suggestions (including multi-hit)', () => {
  const map = withMeta(
    withAssignment(emptyMap(), '梅丽', 'explicit-none', null, 11),
    '梅丽',
    'mapped',
    { projects: ['gem-trade', 'XMapSeek'] },
    10
  )
  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('mapped', { lastAsked: 'roxy-rag 与 XMapSeek 和 gem-trade' }),
          rawChat('doc-bound', { lastAsked: 'roxy-rag 增量缓存' }),
          rawChat('suggested', { lastAsked: 'roxy-rag 增量缓存与导入' }),
          rawChat('explicit-none', { lastAsked: 'XMapSeek 设计' }),
          rawChat('multi-hit', { lastAsked: 'gem-trade 与 XMapSeek 都提到' }),
          rawChat('unknown', { lastAsked: '普通闲聊' })
        ]
      }
    ],
    {
      map,
      repoBindings: { byChatId: { 'doc-bound': ['XMapSeek'], 'explicit-none': ['XMapSeek'] }, conflicts: [] }
    }
  )
  const byId = new Map(snap.chats.map((chat) => [chat.id, chat]))
  assert.equal(byId.get('mapped')?.project, 'gem-trade')
  assert.deepEqual(byId.get('mapped')?.projects, ['gem-trade', 'XMapSeek'])
  assert.equal(byId.get('mapped')?.source, 'map')
  assert.equal(byId.get('doc-bound')?.project, 'XMapSeek')
  assert.deepEqual(byId.get('doc-bound')?.projects, ['XMapSeek'])
  assert.equal(byId.get('doc-bound')?.source, 'repo-doc')
  assert.equal(byId.get('explicit-none')?.project, null)
  assert.deepEqual(byId.get('explicit-none')?.projects, [])
  assert.equal(byId.get('explicit-none')?.source, null)
  assert.equal(byId.get('suggested')?.suggestion, 'roxy-rag')
  assert.deepEqual(byId.get('suggested')?.suggestions, ['roxy-rag'])
  assert.equal(byId.get('multi-hit')?.suggestion, null)
  assert.deepEqual(byId.get('multi-hit')?.suggestions, ['gem-trade', 'XMapSeek'])
  assert.deepEqual(byId.get('unknown')?.suggestions, [])

  // Multi-tagged chat appears in both project groups, yet ledger counts unique chats only once!
  assert.deepEqual(
    snap.groups.map((group) => [group.project, group.chats.map((chat) => chat.id).sort()]),
    [
      ['gem-trade', ['mapped']],
      ['XMapSeek', ['doc-bound', 'mapped']]
    ]
  )
  assert.equal(snap.unassigned.length, 4)
  assert.equal(snap.unassignedWithSuggestion, 3)
  assert.equal(snap.ledger.fetched, 6)
  assert.equal(snap.ledger.assigned, 2)
  assert.equal(snap.ledger.unassigned, 4)
  assert.equal(snap.ledger.reconciled, true)
})

test('repo doc machine blocks support single and multi-project bindings and surface conflicts', () => {
  const markdown = [
    '# 项目记忆',
    '说明文字里的 <chat-id> 不会被解析。',
    '```json',
    '{ "not": "our block" }',
    '```',
    '```orca-project-chat-map',
    '{ "chat-a": "XMapSeek", "chat-b": { "project": "gem-trade" }, "chat-multi": ["gem-trade", "XMapSeek"] }',
    '```'
  ].join('\n')
  const good = collectRepoBindings([
    { source: 'XMapSeek', markdown },
    { source: 'XMapSeek mirror', markdown: '```orca-project-chat-map\n{"chat-a":"XMapSeek"}\n```' }
  ])
  assert.deepEqual(good.bindings, {
    byChatId: {
      'chat-a': ['XMapSeek'],
      'chat-b': ['gem-trade'],
      'chat-multi': ['gem-trade', 'XMapSeek']
    },
    conflicts: []
  })
  assert.deepEqual(good.warnings, [])

  const conflict = collectRepoBindings([
    { source: 'A', markdown: '```orca-project-chat-map\n{"chat-c":"XMapSeek"}\n```' },
    { source: 'B', markdown: '```orca-project-chat-map\n{"chat-c":"gem-trade"}\n```' }
  ])
  assert.deepEqual(conflict.bindings.conflicts, ['chat-c'])
  assert.deepEqual(conflict.bindings.byChatId, {})
  const snap = snapshotOf([{ bot: '梅丽', chats: [rawChat('chat-c')] }], {
    repoBindings: conflict.bindings
  })
  assert.equal(snap.unassigned[0].project, null)
  assert.match(snap.unassigned[0].conflict ?? '', /不同项目/)

  const broken = collectRepoBindings([
    { source: '坏文档', markdown: '```orca-project-chat-map\n{ not json }\n```' },
    { source: '数组', markdown: '```orca-project-chat-map\n["x"]\n```' }
  ])
  assert.equal(broken.warnings.length, 2)
  assert.deepEqual(broken.bindings, { byChatId: {}, conflicts: [] })
})

test('suggestions detect single and multiple projects safely without matching home folder alias', () => {
  assert.equal(suggestProject({ title: 'Gem-Trade 修复', lastAsked: null, lastSaid: null }, repos), 'gem-trade')
  assert.equal(suggestProject({ title: null, lastAsked: '存到 C:\\agent_project\\roxy-rag\\data', lastSaid: null }, repos), 'roxy-rag')
  assert.equal(suggestProject({ title: 'gem-trade 与 XMapSeek', lastAsked: null, lastSaid: null }, repos), null)
  assert.deepEqual(
    suggestProjects({ title: 'gem-trade 与 XMapSeek', lastAsked: null, lastSaid: null }, repos),
    ['gem-trade', 'XMapSeek']
  )
  assert.deepEqual(suggestProjects({ title: 'gem-trader 不是项目', lastAsked: null, lastSaid: null }, repos), [])
  assert.deepEqual(suggestProjects({ title: 'Windows 用户目录 ~', lastAsked: null, lastSaid: null }, repos), [])
  assert.deepEqual(suggestProjects({ title: null, lastAsked: null, lastSaid: null }, repos), [])
})

test('pinning, Home priority, Bot grouping and one-off detection work as expected', () => {
  const map = withMeta(
    withMeta(emptyMap(), '梅丽', 'c-pinned', { projects: ['XMapSeek'], pinned: true }, 1),
    '梅丽',
    'c-labeled-auto',
    { label: '重要的素材评估' },
    2
  )
  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('c-normal-new', { title: '普通讨论', lastActivityAt: 5000 }),
          rawChat('c-home', { title: 'Home', home: true, lastActivityAt: 3000 }),
          rawChat('c-pinned', { title: '核心主窗', lastActivityAt: 1000 }),
          rawChat('c-auto', { title: '收件箱素材评估 run 1', lastActivityAt: 4000 }),
          rawChat('c-crossbot', { title: '基米氖: 帮忙总结', lastActivityAt: 4500 }),
          rawChat('c-labeled-auto', { title: '收件箱素材评估 run 2', lastActivityAt: 2000 })
        ]
      },
      {
        bot: '基米氖',
        chats: [rawChat('c-jimi', { title: 'Home', home: true, lastActivityAt: 9000 })]
      }
    ],
    { map }
  )

  const botGroups = groupChatsByBot(snap.chats, snap.botNames)
  assert.deepEqual(
    botGroups.map((g) => g.bot),
    ['基米氖', '梅丽'],
    'most recently active bot comes first'
  )
  const meiliOrder = botGroups[1].chats.map((c) => c.id)
  assert.equal(meiliOrder[0], 'c-pinned', 'pinned chat sorts first')
  assert.equal(meiliOrder[1], 'c-home', 'Home chat sorts second')

  const byId = new Map(snap.chats.map((c) => [c.id, c]))
  assert.equal(byId.get('c-auto')?.isOneOff, true)
  assert.equal(byId.get('c-crossbot')?.isOneOff, true)
  assert.equal(byId.get('c-labeled-auto')?.isOneOff, false, 'labeled chat promoted out of one-off')
  assert.equal(byId.get('c-normal-new')?.isOneOff, false)
  assert.equal(isOneOffChat({ home: false, title: '普通', lastAsked: '──── From: BOT' }, []), true)
  assert.equal(isOneOffChat({ home: false, title: 'Home', lastAsked: '──── From: ORCA:SIDE-CHAT' }, []), false)

  assert.equal(isImportantChat(byId.get('c-pinned')!), true)
  assert.equal(isImportantChat(byId.get('c-home')!), true)
  assert.equal(isImportantChat(byId.get('c-labeled-auto')!), true)
  assert.equal(isImportantChat(byId.get('c-auto')!), false)
  assert.equal(isImportantChat(byId.get('c-normal-new')!), false)
})

test('map text parsing, legacy migration, multi-project serialization and local transitions stay consistent', () => {
  assert.throws(() => parseProjectChatMapText('{ nope'), /合法 JSON/)
  assert.throws(() => parseProjectChatMapText('{"version":2,"chats":{}}'), /version 1/)
  assert.throws(() => parseProjectChatMapText('{"version":1,"chats":{"梅丽":{"c":{"project":7}}}}'), /project/)
  assert.throws(
    () => parseProjectChatMapText('{"version":1,"chats":{"梅丽":{"c":{"projects":"bad"}}}}'),
    /projects/
  )
  assert.throws(
    () => parseProjectChatMapText('{"version":1,"chats":{"梅丽":{"c":{"project":null,"pinned":"yes"}}}}'),
    /pinned/
  )

  const legacy = parseProjectChatMapText(
    JSON.stringify({
      version: 1,
      chats: {
        基米氖: { c1: { project: 'gem-trade', updatedAt: 1 } },
        梅丽: { c2: { project: null, updatedAt: 2 } }
      }
    })
  )
  assert.deepEqual(legacy.chats['基米氖'].c1, { project: 'gem-trade', projects: ['gem-trade'], updatedAt: 1 })
  assert.deepEqual(legacy.chats['梅丽'].c2, { project: null, projects: [], updatedAt: 2 })

  const multi = withMeta(emptyMap(), '梅丽', 'c1', { projects: ['harness', 'video-understand-mcp', 'harness'], pinned: true }, 100)
  const text = serializeMap(multi)
  assert.equal(text.includes('\uFEFF'), false)
  assert.match(text, /"project": "harness"/)
  assert.match(text, /"projects": \[\s*"harness",\s*"video-understand-mcp"\s*\]/)
  assert.match(text, /"pinned": true/)
  assert.deepEqual(parseProjectChatMapText(text), multi)

  const cleared = withAssignment(multi, '梅丽', 'c1', null, 200)
  assert.deepEqual(cleared.chats['梅丽'].c1, { project: null, projects: [], pinned: true, updatedAt: 200 })

  const snap = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1', { lastAsked: 'roxy-rag 导入' })] }])
  const moved = applyChatMeta(snap, jointKey('梅丽', 'c1'), { projects: ['我的项目', '第二个项目'] })
  assert.equal(moved.groups.length, 2)
  assert.equal(moved.chats[0].source, 'map')
  assert.deepEqual(moved.chats[0].projects, ['我的项目', '第二个项目'])
  assert.equal(moved.ledger.assigned, 1)
  assert.equal(moved.ledger.unassigned, 0)
  assert.equal(moved.ledger.reconciled, true)

  const back = applyClear(moved, jointKey('梅丽', 'c1'))
  assert.equal(back.groups.length, 0)
  assert.equal(back.unassigned[0].project, null)
  assert.deepEqual(back.unassigned[0].projects, [])
  assert.equal(back.unassigned[0].suggestion, 'roxy-rag')
  assert.equal(back.ledger.assigned + back.ledger.unassigned, back.ledger.fetched)
  assert.equal(applyAssignment(snap, 'missing', 'x').totalChats, snap.totalChats)
})

test('failures and warnings are reported without breaking the ledger', () => {
  const snap = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1'), rawChat('c2', { closed: true })] }], {
    failures: [{ scope: '聊天读取：爱夏', message: 'orca 调用超时（20000ms）' }],
    warnings: ['提示']
  })
  assert.equal(snap.totalBots, 2)
  assert.equal(snap.totalChats, 2)
  assert.equal(snap.closedCount, 1)
  assert.equal(snap.failures[0].scope, '聊天读取：爱夏')
  assert.deepEqual(snap.warnings, ['提示'])
  assert.equal(snap.ledger.reconciled, true)
})

test('cache summary drops chat bodies, keeps multi-project tags, pinned and round-trips', () => {
  const map = withMeta(
    emptyMap(),
    '梅丽',
    'chat-a',
    { projects: ['XMapSeek', 'gem-trade'], label: '跨项目主窗', pinned: true },
    10
  )
  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('chat-a', {
            title: '设计评审',
            lastAsked: 'SECRET_QUESTION_ALPHA',
            lastSaid: 'SECRET_ANSWER_BETA'
          }),
          rawChat('chat-b', {
            lastAsked: 'roxy-rag 与 gem-trade 的下一步',
            lastSaid: 'SECRET_ANSWER_GAMMA'
          })
        ]
      }
    ],
    { map }
  )
  const cached = summarizeSnapshotForCache(snap, 1797523600000)
  assert.ok(cached, 'cache summary should be available')
  assert.equal(cached.version, 1)
  assert.equal(cached.savedAt, 1797523600000)
  assert.equal(cached.snapshot.totalChats, 2)
  assert.equal(cached.snapshot.groups.length, 2)
  assert.equal(cached.snapshot.ledger.assigned, 1)
  assert.equal(cached.snapshot.ledger.unassigned, 1)
  assert.equal(cached.snapshot.ledger.reconciled, true)

  const cachedA = cached.snapshot.chats.find((c) => c.id === 'chat-a')
  assert.deepEqual(cachedA?.projects, ['XMapSeek', 'gem-trade'])
  assert.equal(cachedA?.pinned, true)
  assert.equal(cachedA?.label, '跨项目主窗')
  const cachedB = cached.snapshot.chats.find((c) => c.id === 'chat-b')
  assert.deepEqual(cachedB?.suggestions, ['gem-trade', 'roxy-rag'])

  assert.ok(cached.snapshot.chats.every((chat) => chat.lastAsked === null && chat.lastSaid === null))
  const text = JSON.stringify(cached)
  assert.equal(text.includes('SECRET_QUESTION_ALPHA'), false)
  assert.equal(text.includes('SECRET_ANSWER_BETA'), false)
  assert.equal(text.includes('SECRET_ANSWER_GAMMA'), false)
  assert.deepEqual(parseSnapshotCache(JSON.parse(text)), cached)
})

test('cache summary refuses oversized snapshots and invalid timestamps', () => {
  const huge = snapshotOf([
    {
      bot: '梅丽',
      chats: Array.from({ length: 2001 }, (_, index) => rawChat(`chat-${index}`))
    }
  ])
  assert.equal(summarizeSnapshotForCache(huge, 1), null)
  assert.equal(summarizeSnapshotForCache(snapshotOf([{ bot: '梅丽', chats: [] }]), Number.NaN), null)

  let map = emptyMap()
  const chats: RawChat[] = []
  for (let index = 0; index < 501; index += 1) {
    const id = `grouped-${index}`
    chats.push(rawChat(id))
    map = withAssignment(map, '梅丽', id, `project-${index}`, index)
  }
  const manyGroups = snapshotOf([{ bot: '梅丽', chats }], { map })
  assert.equal(manyGroups.groups.length, 501)
  assert.equal(summarizeSnapshotForCache(manyGroups, 1), null)
})

test('cache parser rejects bad shapes and merges legacy multi-group entries cleanly', () => {
  assert.equal(parseSnapshotCache(null), null)
  assert.equal(parseSnapshotCache({ version: 2, savedAt: 1, snapshot: {} }), null)
  assert.equal(parseSnapshotCache({ version: 1, savedAt: -1, snapshot: {} }), null)

  const parsed = parseSnapshotCache({
    version: 1,
    savedAt: 99,
    snapshot: {
      generatedAt: 'bad',
      botNames: ['梅丽', '梅丽', '', '基米氖'],
      totalChats: 999,
      groups: [
        {
          project: 'XMapSeek',
          chats: [
            {
              id: 'c1',
              bot: '梅丽',
              lastActivityAt: 10,
              title: '标题',
              project: 'XMapSeek',
              lastAsked: 'SHOULD_NOT_SURVIVE',
              lastSaid: 'SHOULD_NOT_SURVIVE_EITHER',
              source: 'repo-doc'
            },
            { id: 'missing-bot', lastActivityAt: 12 }
          ]
        },
        {
          project: 'gem-trade',
          chats: [{ id: 'c1', bot: '梅丽', lastActivityAt: 10, title: '标题', project: 'gem-trade' }]
        }
      ],
      unassigned: [{ id: 'c1', bot: '梅丽', lastActivityAt: 12 }],
      projects: ['XMapSeek', '其他项目'],
      failures: [{ scope: '聊天读取', message: '超时' }],
      warnings: ['提示']
    }
  })
  assert.ok(parsed, 'valid partial cache should parse')
  assert.equal(parsed.snapshot.generatedAt, 99)
  assert.equal(parsed.snapshot.totalBots, 2)
  assert.equal(parsed.snapshot.totalChats, 1)
  assert.deepEqual(parsed.snapshot.chats[0].projects, ['XMapSeek', 'gem-trade'])
  assert.equal(parsed.snapshot.unassigned.length, 0)
  assert.equal(parsed.snapshot.ledger.assigned, 1)
  assert.equal(parsed.snapshot.ledger.reconciled, true)
  assert.equal(parsed.snapshot.chats[0].source, 'repo-doc')
  assert.equal(JSON.stringify(parsed).includes('SHOULD_NOT_SURVIVE'), false)
})

test('mapWithConcurrency keeps order and never exceeds the limit', async () => {
  const items = Array.from({ length: 10 }, (_, index) => index)
  let active = 0
  let peak = 0
  const results = await mapWithConcurrency(items, 4, async (item) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active -= 1
    return item * 2
  })
  assert.equal(peak, 4)
  assert.deepEqual(results, items.map((item) => item * 2))
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), [])
})

test('markdown cleanup, short titles and previews stay single-line without repeating the title', () => {
  assert.equal(
    cleanMarkdownText('## 【项目移交与清场】 **防冲突** 与 `orca bot work list` 和 [文档](https://x)'),
    '【项目移交与清场】 防冲突 与 orca bot work list 和 文档'
  )
  const long = '这是'.repeat(40)
  const displayed = displayTitleFor({
    id: 'id12345678',
    title: `**${long}**`,
    lastAsked: '询问内容',
    lastSaid: '回答内容'
  })
  assert.equal(Array.from(displayed).length, TITLE_MAX)
  assert.ok(displayed.endsWith('…'))
  assert.equal(displayed.includes('*'), false)

  const labeled = displayTitleFor({
    id: 'abcdef123456',
    title: 'Home',
    lastAsked: '问',
    lastSaid: '答',
    label: ' 璀璨宝石 · V2-V4 主线 '
  })
  assert.equal(labeled, '璀璨宝石 · V2-V4 主线')

  const fallback = {
    title: null,
    lastAsked: '**修复房间码** 的 `问题`',
    lastSaid: '已经修好了，等待验证。'
  }
  assert.equal(displayTitleFor({ id: 'abcdef123456', ...fallback }), '修复房间码 的 问题')
  assert.equal(chatPreviewFor(fallback), '已经修好了，等待验证。')

  const preview = chatPreviewFor({ title: 'Home', lastAsked: `**${'问'.repeat(80)}**`, lastSaid: '答' })
  assert.ok(preview)
  assert.equal(Array.from(preview ?? '').length, PREVIEW_MAX)
  assert.equal(preview?.startsWith('问'), true)
  assert.equal(preview?.includes('*'), false)
  assert.equal(chatPreviewFor({ title: 'Home', lastAsked: null, lastSaid: null }), null)
  assert.equal(chatPreviewFor({ title: null, lastAsked: null, lastSaid: null }), null)
})

test('map label, hidden and pinned are optional, backward compatible and preserved by project edits', () => {
  const legacy = parseProjectChatMapText(
    JSON.stringify({
      version: 1,
      chats: { 基米氖: { c1: { project: 'gem-trade', updatedAt: 1 } } }
    })
  )
  assert.deepEqual(legacy.chats['基米氖'].c1, { project: 'gem-trade', projects: ['gem-trade'], updatedAt: 1 })

  const labeled = withMeta(
    legacy,
    '梅丽',
    'c2',
    { projects: [], label: '  璀璨宝石   ·   V2-V4 主线  ', hidden: true, pinned: true },
    2
  )
  assert.deepEqual(labeled.chats['梅丽'].c2, {
    project: null,
    projects: [],
    label: '璀璨宝石 · V2-V4 主线',
    hidden: true,
    pinned: true,
    updatedAt: 2
  })
  const text = serializeMap(labeled)
  assert.match(text, /"label": "璀璨宝石 · V2-V4 主线"/)
  assert.match(text, /"hidden": true/)
  assert.match(text, /"pinned": true/)
  assert.deepEqual(parseProjectChatMapText(text), labeled)

  const assigned = withAssignment(labeled, '梅丽', 'c2', 'gem-trade', 3)
  assert.deepEqual(assigned.chats['梅丽'].c2, {
    project: 'gem-trade',
    projects: ['gem-trade'],
    label: '璀璨宝石 · V2-V4 主线',
    hidden: true,
    pinned: true,
    updatedAt: 3
  })
  const cleaned = withMeta(assigned, '梅丽', 'c2', { label: null, hidden: false, pinned: false }, 4)
  assert.deepEqual(cleaned.chats['梅丽'].c2, { project: 'gem-trade', projects: ['gem-trade'], updatedAt: 4 })
  assert.throws(
    () =>
      parseProjectChatMap({
        version: 1,
        chats: { 梅丽: { c: { project: null, label: 3, updatedAt: 1 } } }
      }),
    /label/
  )
  assert.throws(
    () =>
      parseProjectChatMap({
        version: 1,
        chats: { 梅丽: { c: { project: null, hidden: 'yes', updatedAt: 1 } } }
      }),
    /hidden/
  )
})

test('suggestions include custom map projects and configured aliases, and resolveWorkspaceProject ignores bots', () => {
  const map = parseProjectChatMapText(
    JSON.stringify({
      version: 1,
      aliases: {
        'gem-trade': ['璀璨宝石'],
        'feiyu-dsh': ['大肥鱼']
      },
      chats: {
        贝蒂: {
          c0: { project: 'boardingpass-edu', projects: ['boardingpass-edu'], updatedAt: 1 }
        }
      }
    })
  )
  assert.deepEqual(map.aliases, { 'gem-trade': ['璀璨宝石'], 'feiyu-dsh': ['大肥鱼'] })
  assert.deepEqual(parseProjectChatMapText(serializeMap(map)), map)

  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('c-alias', { lastAsked: '璀璨宝石 和 大肥鱼 联调' }),
          rawChat('c-custom', { lastAsked: 'boardingpass-edu 首页改版' })
        ]
      }
    ],
    { map }
  )
  const byId = new Map(snap.chats.map((c) => [c.id, c]))
  assert.deepEqual(byId.get('c-alias')?.suggestions, ['feiyu-dsh', 'gem-trade'])
  assert.deepEqual(byId.get('c-custom')?.suggestions, ['boardingpass-edu'])
  assert.ok(snap.projects.includes('boardingpass-edu'))

  assert.equal(
    resolveWorkspaceProject({ displayName: 'gem-trade', branch: 'main' }, snap.projects, ['梅丽', '基米氖']),
    'gem-trade'
  )
  assert.equal(
    resolveWorkspaceProject({ displayName: 'XMapSeek-feature', branch: 'feat/ui' }, snap.projects, ['梅丽']),
    'XMapSeek'
  )
  assert.equal(
    resolveWorkspaceProject({ displayName: '梅丽', branch: '' }, snap.projects, ['梅丽']),
    null
  )
  assert.equal(
    resolveWorkspaceProject({ displayName: '~', branch: '' }, snap.projects, ['梅丽']),
    null
  )

  const batched = applyBatchMeta(snap, [
    { key: jointKey('梅丽', 'c-alias'), patch: { projects: ['gem-trade', 'feiyu-dsh'] } },
    { key: jointKey('梅丽', 'c-custom'), patch: { hidden: true } }
  ])
  assert.equal(batched.ledger.assigned, 1)
  assert.equal(batched.chats.find((c) => c.id === 'c-custom')?.hidden, true)
  assert.equal(batched.ledger.reconciled, true)
})

test('computeLiveStatus aggregates permission, working and unread states across Bots and Projects', () => {
  const result = computeLiveStatus(
    [
      {
        id: 'ws-meili',
        kind: 'folder',
        name: '梅丽',
        path: 'C:/Users/Windows/.orca/bots/bot-4',
        status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 100 }
      },
      {
        id: 'ws-jimi',
        kind: 'folder',
        name: '基米氖',
        path: 'C:/Users/Windows/.orca/bots/bot',
        status: { state: 'done', unread: true, terminalCount: 1, lastActivityAt: 90 }
      },
      {
        id: 'ws-proj',
        kind: 'worktree',
        name: 'feat-ui',
        project: 'gem-trade',
        path: 'C:/agent_project/gem-trade',
        status: { state: 'working', unread: false, terminalCount: 1, lastActivityAt: 95 }
      }
    ],
    {
      'ws-meili': [
        { state: 'blocked', stateStartedAt: 500, task: { title: '等待大哥哥拍板' } }
      ]
    },
    ['梅丽', '基米氖'],
    1000
  )
  assert.equal(result.byBot['梅丽']?.state, 'permission')
  assert.equal(result.byBot['梅丽']?.taskTitle, '等待大哥哥拍板')
  assert.equal(result.byBot['梅丽']?.startedAt, 500)
  assert.equal(result.byBot['基米氖']?.state, 'unread')
  assert.equal(result.byProject['gem-trade'], 'working')
})

test('ignoredProjects hides stale repos from snapshot projects and suggestions and round-trips through map/cache', () => {
  const m1 = withIgnoredProject(emptyMap(), 'roxy-rag', true)
  const m2 = withMeta(m1, '梅丽', 'c1', { projects: ['gem-trade'] }, 100)
  const parsed = parseProjectChatMapText(serializeMap(m2))
  assert.deepEqual(parsed.ignoredProjects, ['roxy-rag'])

  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('c1'),
          rawChat('c2', { lastAsked: '聊聊 roxy-rag 和 XMapSeek 的进度' })
        ]
      }
    ],
    { map: parsed }
  )
  assert.equal(snap.projects.includes('roxy-rag'), false)
  assert.deepEqual(snap.ignoredProjects, ['roxy-rag'])
  const c2 = snap.chats.find((c) => c.id === 'c2')
  assert.deepEqual(c2?.suggestions, ['XMapSeek'])

  const cached = summarizeSnapshotForCache(snap, 500)
  assert.ok(cached)
  assert.deepEqual(parseSnapshotCache(JSON.parse(JSON.stringify(cached)))?.snapshot.ignoredProjects, [
    'roxy-rag'
  ])

  const restored = withIgnoredProject(parsed, 'roxy-rag', false)
  assert.equal(restored.ignoredProjects, undefined)
})

test('label context extraction strips agent mail noise, rejects low-signal chit-chat and sanitizes AI output', () => {
  assert.equal(
    stripAgentMailNoise(
      '──── From: ORCA:SIDE-CHAT (orca:side-chat) (status) ────\nSubject: Inherited active work from replaced Home Chat\n[Payload: {"sideChatHandover":"123"}]'
    ),
    ''
  )
  assert.match(
    stripAgentMailNoise(
      '──── From: ORCA_SESSION_ID:abc ────\nSubject: 修复登录态超时\n请检查网关重连逻辑\n[Agent mail. Status never wakes.]'
    ),
    /修复登录态超时.*请检查网关重连逻辑/
  )

  const emptyHome = extractLabelContext({
    bot: '贝蒂',
    chatId: 'c-empty',
    title: 'Home',
    projects: [],
    lastAsked: '重试',
    lastSaid: 'NO_REPLY',
    excerpts: [{ role: 'assistant', text: 'NO_REPLY' }],
    home: true
  })
  assert.equal(emptyHome.hasSubstantiveContent, false)
  assert.equal(fallbackLabelForChat(emptyHome), null)

  const projOnlyHome = extractLabelContext({
    bot: '基米氖',
    chatId: 'c-proj',
    title: 'Home',
    projects: ['gem-trade'],
    lastAsked: '好的',
    lastSaid: null,
    home: true
  })
  assert.equal(projOnlyHome.hasSubstantiveContent, false)
  assert.equal(fallbackLabelForChat(projOnlyHome), 'gem-trade · 主窗')

  const richHome = extractLabelContext({
    bot: '安可',
    chatId: 'c-xmap',
    title: 'Home',
    projects: ['XMapSeek'],
    lastAsked: '把发布流程收尾',
    lastSaid: 'XMapSeek 开源发布、GitHub 门面装潢与首版 Release 已完成。',
    home: true
  })
  assert.equal(richHome.hasSubstantiveContent, true)
  assert.match(buildSingleLabelPrompt(richHome), /XMapSeek/)
  assert.match(buildBatchLabelsPrompt([richHome]), /"id": "c1"/)

  assert.equal(sanitizeGeneratedLabel('标题：「XMapSeek 开源首版发布」。\n附注说明'), 'XMapSeek 开源首版发布')
  assert.equal(sanitizeGeneratedLabel('1. **璀璨宝石 CD 流水线落地**！'), '璀璨宝石 CD 流水线落地')
  assert.equal(sanitizeGeneratedLabel('Home'), '')

  const parsedBatch = parseBatchLabelsOutput(
    '```json\n{"c1": "《XMapSeek 首版开源发布》", "unknown": "忽略"}\n```',
    ['c1']
  )
  assert.deepEqual(parsedBatch, { c1: 'XMapSeek 首版开源发布' })

  // Multi-turn excerpt extraction: skips slash commands, onboarding, and lines with secrets
  assert.equal(
    extractJournalMessageText(
      JSON.stringify({ body: { command: { name: 'compact' }, blocks: [{ type: 'text', text: '/compact' }] } })
    ),
    ''
  )
  assert.equal(
    extractJournalMessageText(
      JSON.stringify({
        body: {
          blocks: [{ type: 'text', text: 'Orca: you were just created. Start your first-run setup.' }]
        }
      })
    ),
    ''
  )
  const sanitizedMsg = extractJournalMessageText(
    JSON.stringify({
      body: {
        blocks: [
          { type: 'text', text: '[Image #1] 我想做无职转生知识库 RAG 项目\nsk-1234567890abcdef1234567890' }
        ]
      }
    })
  )
  assert.match(sanitizedMsg, /无职转生知识库 RAG 项目/)
  assert.equal(sanitizedMsg.includes('sk-1234567890'), false)

  const sampled = sampleConversationIndices(100, 8)
  assert.equal(sampled.length, 8)
  assert.equal(sampled[0], 0)
  assert.equal(sampled[sampled.length - 1], 99)

  const multiCtx = extractLabelContext({
    bot: '梅丽',
    chatId: 'c-multi',
    title: 'Home',
    lastAsked: '重试',
    excerpts: [
      { role: 'user', text: '把 project-history-panel 改造成自定义 HTML 极客工作台' },
      { role: 'assistant', text: '已完成弹窗与免费 AI 起名功能' }
    ],
    home: true
  })
  assert.equal(multiCtx.hasSubstantiveContent, true)
  assert.match(buildSingleLabelPrompt(multiCtx), /"excerpts"/)
  assert.match(buildSingleLabelPrompt(multiCtx), /project-history-panel/)
  assert.match(buildSingleLabelPrompt(multiCtx, 'en'), /Generate 1 concise English title/)
  assert.match(buildBatchLabelsPrompt([multiCtx], 'en'), /Generate a concise English title/)

  // All-context mode: preserves all user turns when within budget, compresses gracefully on mega-threads
  const megaExcerpts = Array.from({ length: 180 }, (_, idx) => ({
    role: 'user' as const,
    text: `第 ${idx + 1} 轮需求：重构 project-history-panel 的虚拟滚动与上下文提取模块并补充 regression-test-${idx + 1}.ts 验证用例`
  }))
  const fitted = fitExcerptsToBudget(megaExcerpts, 3200)
  assert.equal(fitted.totalSubstantive, 180)
  assert.equal(fitted.compressed, true)
  assert.ok(fitted.items.length >= 10)
  assert.match(fitted.items[0].text, /第 1 轮需求/)
  assert.match(fitted.items[fitted.items.length - 1].text, /第 180 轮需求/)
  const totalChars = fitted.items.reduce((sum, item) => sum + item.text.length + 6, 0)
  assert.ok(totalChars <= 3200, `expected fitted chars <= 3200, got ${totalChars}`)

  const allCtx = extractLabelContext(
    {
      bot: '梅丽',
      chatId: 'c-mega',
      title: 'Home',
      excerpts: megaExcerpts,
      home: true
    },
    0,
    { charBudget: 3500 }
  )
  assert.equal(allCtx.contextMode, 'all')
  assert.equal(allCtx.totalSubstantiveExcerpts, 180)
  assert.match(buildSingleLabelPrompt(allCtx), /"contextScope": "all-user-spine"/)

  // Batch chunking splits large all-context batches, keeps sampled mode in one batch
  const sixLarge = Array.from({ length: 6 }, (_, i) => ({
    ...allCtx,
    chatId: `c-mega-${i}`
  }))
  const allBatches = chunkBatchLabelCandidates(sixLarge, 0)
  assert.ok(allBatches.length >= 2, `expected chunked batches in all mode, got ${allBatches.length}`)
  assert.equal(allBatches.flat().length, 6)
  const sampledBatches = chunkBatchLabelCandidates(sixLarge, 8)
  assert.equal(sampledBatches.length, 1)
})

test('dismissedSuggestions suppresses rejected auto-suggestions, round-trips and clears on assign', () => {
  const map = withMeta(emptyMap(), '梅丽', 'c-multi', { dismissedSuggestions: ['XMapSeek'] }, 100)
  const serialized = serializeMap(map)
  assert.match(serialized, /"dismissedSuggestions": \[\s*"XMapSeek"\s*\]/)
  assert.deepEqual(parseProjectChatMapText(serialized), map)

  const snap = snapshotOf(
    [
      {
        bot: '梅丽',
        chats: [
          rawChat('c-multi', { lastAsked: 'gem-trade 与 XMapSeek 联调' }),
          rawChat('c-all-dismissed', { lastAsked: 'roxy-rag 检索' })
        ]
      }
    ],
    {
      map: withMeta(map, '梅丽', 'c-all-dismissed', { dismissedSuggestions: ['roxy-rag'] }, 101)
    }
  )

  const byId = new Map(snap.chats.map((c) => [c.id, c]))
  assert.deepEqual(byId.get('c-multi')?.suggestions, ['gem-trade'])
  assert.equal(byId.get('c-multi')?.suggestion, 'gem-trade')
  assert.deepEqual(byId.get('c-multi')?.dismissedSuggestions, ['XMapSeek'])
  assert.deepEqual(byId.get('c-all-dismissed')?.suggestions, [])
  assert.equal(byId.get('c-all-dismissed')?.suggestion, null)
  assert.equal(snap.unassignedWithSuggestion, 1)

  // Local patch dismisses the remaining suggestion cleanly
  const afterDismiss = applyChatMeta(snap, jointKey('梅丽', 'c-multi'), {
    dismissedSuggestions: ['XMapSeek', 'gem-trade']
  })
  assert.deepEqual(afterDismiss.unassigned.find((c) => c.id === 'c-multi')?.suggestions, [])
  assert.equal(afterDismiss.unassignedWithSuggestion, 0)

  // Assigning a previously dismissed project removes it from dismissedSuggestions
  const assignedMap = withMeta(map, '梅丽', 'c-multi', { projects: ['XMapSeek'] }, 102)
  assert.equal(assignedMap.chats['梅丽']['c-multi'].dismissedSuggestions, undefined)

  // Cache summary preserves dismissedSuggestions and botAvatarVersions
  const withVersions = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1', { lastAsked: 'roxy-rag' })] }], {
    map: withMeta(emptyMap(), '梅丽', 'c1', { dismissedSuggestions: ['roxy-rag'] }, 103),
    botAvatarVersions: { 梅丽: '506300:1798000000000' }
  })
  const cached = summarizeSnapshotForCache(withVersions, 200)
  assert.ok(cached)
  const restored = parseSnapshotCache(JSON.parse(JSON.stringify(cached)))
  assert.ok(restored)
  assert.deepEqual(restored.snapshot.chats[0].dismissedSuggestions, ['roxy-rag'])
  assert.deepEqual(restored.snapshot.botAvatarVersions, { 梅丽: '506300:1798000000000' })
})

test('fitSnapshotToIpcBudget strips inline avatars, preserves 800-chat previews and caps 3000-chat snapshots under 1 MiB', () => {
  const bigAvatar = `data:image/png;base64,${'A'.repeat(200_000)}`
  const snapWithHugeAvatar = snapshotOf(
    [{ bot: '梅丽', chats: [rawChat('c1', { title: '大头像测试', lastAsked: '保留完整正文' })] }],
    {
      botAvatars: { 梅丽: bigAvatar },
      botAvatarVersions: { 梅丽: '150000:1798000000000' }
    }
  )
  const fitted1 = fitSnapshotToIpcBudget(snapWithHugeAvatar, 120_000)
  assert.equal(fitted1.botAvatars, undefined)
  assert.deepEqual(fitted1.botAvatarVersions, { 梅丽: '150000:1798000000000' })
  assert.equal(fitted1.chats[0].lastAsked, '保留完整正文')
  assert.ok(estimateIpcPayloadBytes(fitted1) <= 120_000)

  // 800 normal chats with 60-char CJK previews fit within 1 MiB (shared references counted once) and keep previews intact
  const chats800 = Array.from({ length: 800 }, (_, i) =>
    rawChat(`c800-${i}`, {
      title: `项目讨论对话标题 ${i}`,
      lastAsked: '中文问题预览内容'.repeat(7),
      lastSaid: '中文回答预览内容'.repeat(7),
      lastActivityAt: 1797523500000 - i * 1000
    })
  )
  const snap800 = snapshotOf([{ bot: '梅丽', chats: chats800 }])
  const est800 = estimateIpcPayloadBytes(snap800)
  assert.ok(est800 <= SNAPSHOT_IPC_MAX_BYTES, `expected 800-chat snapshot <= budget, got ${est800}`)
  const fitted800 = fitSnapshotToIpcBudget(snap800)
  assert.equal(fitted800.chats.length, 800)
  assert.equal(
    fitted800.chats.filter((c) => Boolean(c.lastAsked)).length,
    800,
    '800-chat snapshot within budget must preserve all previews'
  )

  // 3000 chats exceed 1 MiB even body-free -> Stage 6 enforces hard cap <= SNAPSHOT_IPC_MAX_BYTES with warning & reconciled ledger
  const chats3000 = Array.from({ length: 3000 }, (_, i) =>
    rawChat(`c3000-${i}`, {
      title: `超大规模对话标题记录 ${i}`,
      lastAsked: '超长问题内容'.repeat(20),
      lastSaid: '超长回复内容'.repeat(20),
      home: i === 0,
      closed: i > 10,
      lastActivityAt: 1797523500000 - i * 1000
    })
  )
  const snap3000 = snapshotOf([{ bot: '梅丽', chats: chats3000 }])
  assert.ok(estimateIpcPayloadBytes(snap3000) > SNAPSHOT_IPC_MAX_BYTES)
  const fitted3000 = fitSnapshotToIpcBudget(snap3000)
  const est3000 = estimateIpcPayloadBytes(fitted3000)
  assert.ok(est3000 <= SNAPSHOT_IPC_MAX_BYTES, `expected 3000-chat snapshot <= ${SNAPSHOT_IPC_MAX_BYTES}, got ${est3000}`)
  assert.equal(fitted3000.ledger.reconciled, true)
  assert.ok(fitted3000.chats.some((c) => c.id === 'c3000-0'), 'Home chat must be prioritized when truncating')
  assert.ok(fitted3000.warnings.some((w) => w.includes('3000')), 'truncation must surface a user-visible warning')
})

test('cleanText and cleanMarkdownText fold Unicode whitespace (NBSP, EM space, form-feed, ideographic space) identically to /\\s+/g', () => {
  const cases = [
    'hello\u00a0world',
    'alpha\u2003beta\u3000gamma',
    'line1\fline2\vline3',
    'plain\u00a0\u00a0two',
    '  leading\u00a0and\u2003trailing  '
  ]
  for (const input of cases) {
    const expected = input.trim().replace(/\s+/g, ' ')
    assert.equal(cleanText(input), expected)
    assert.equal(cleanMarkdownText(input), expected)
  }
})

test('customProjects persist with 0 chats, support rename/delete/membership and round-trip through map & cache', () => {
  const { map: m1, assignedCount: a1 } = withCreatedProject(emptyMap(), '求职复盘', [], 100)
  assert.equal(a1, 0)
  assert.deepEqual(m1.customProjects, ['求职复盘'])

  const serialized = serializeMap(m1)
  assert.match(serialized, /"customProjects": \[\s*"求职复盘"\s*\]/)
  assert.deepEqual(parseProjectChatMapText(serialized), m1)

  const snapEmpty = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1', { title: '简历修改' })] }], { map: m1 })
  assert.deepEqual(snapEmpty.customProjects, ['求职复盘'])
  assert.ok(snapEmpty.repoProjects && snapEmpty.repoProjects.includes('XMapSeek'))
  const emptyGroup = snapEmpty.groups.find((g) => g.project === '求职复盘')
  assert.ok(emptyGroup, 'empty custom project must still appear in snapshot.groups')
  assert.equal(emptyGroup.chats.length, 0)
  // Empty non-custom repos should NOT clutter snapshot.groups
  assert.equal(snapEmpty.groups.find((g) => g.project === 'XMapSeek'), undefined)

  // Cache round-trip preserves customProjects and repoProjects
  const cached = summarizeSnapshotForCache(snapEmpty, 200)
  assert.ok(cached)
  const restored = parseSnapshotCache(JSON.parse(JSON.stringify(cached)))
  assert.ok(restored)
  assert.deepEqual(restored.snapshot.customProjects, ['求职复盘'])
  assert.ok(restored.snapshot.groups.some((g) => g.project === '求职复盘' && g.chats.length === 0))

  // Batch membership add & remove
  const m2 = withMeta(m1, '梅丽', 'c1', { label: '核心简历窗', pinned: true }, 101)
  const { map: m3, added, removed } = withProjectMembership(
    m2,
    '求职复盘',
    [
      { bot: '梅丽', chatId: 'c1' },
      { bot: '梅丽', chatId: 'c2' }
    ],
    [],
    102
  )
  assert.equal(added, 2)
  assert.equal(removed, 0)
  assert.deepEqual(m3.chats['梅丽']['c1'].projects, ['求职复盘'])
  assert.equal(m3.chats['梅丽']['c1'].label, '核心简历窗')
  assert.equal(m3.chats['梅丽']['c1'].pinned, true)

  // Rename updates customProjects and all chat tags
  const { map: m4, renamedChats } = withRenamedProject(m3, '求职复盘', '面试复盘2026', 103)
  assert.equal(renamedChats, 2)
  assert.deepEqual(m4.customProjects, ['面试复盘2026'])
  assert.deepEqual(m4.chats['梅丽']['c1'].projects, ['面试复盘2026'])
  assert.deepEqual(m4.chats['梅丽']['c2'].projects, ['面试复盘2026'])

  // Delete removes custom project & tag from chats while preserving chat metadata and returning affectedChats
  const { map: m5, affectedChats } = withDeletedProject(m4, '面试复盘2026', 104)
  assert.equal(m5.customProjects, undefined)
  assert.equal(affectedChats.length, 2)
  assert.deepEqual(m5.chats['梅丽']['c1'].projects, [])
  assert.equal(m5.chats['梅丽']['c1'].label, '核心简历窗')
  assert.equal(m5.chats['梅丽']['c1'].pinned, true)

  // Undo delete via withCreatedProject restores project + all affected chat tags
  const { map: m6, assignedCount: restoredCount } = withCreatedProject(m5, '面试复盘2026', affectedChats, 105)
  assert.equal(restoredCount, 2)
  assert.deepEqual(m6.customProjects, ['面试复盘2026'])
  assert.deepEqual(m6.chats['梅丽']['c1'].projects, ['面试复盘2026'])

  // Ignoring an Orca repo hides its group even when chats are tagged, keeps repoProjects provenance, and restores cleanly
  const taggedRepoMap = withMeta(emptyMap(), '梅丽', 'c1', { projects: ['XMapSeek'] }, 106)
  const ignoredRepoMap = withIgnoredProject(taggedRepoMap, 'XMapSeek', true)
  const snapIgnoredRepo = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1', { title: '地图开发' })] }], {
    map: ignoredRepoMap
  })
  assert.equal(snapIgnoredRepo.groups.some((g) => g.project === 'XMapSeek'), false)
  assert.equal(snapIgnoredRepo.projects.includes('XMapSeek'), false)
  assert.ok(snapIgnoredRepo.repoProjects?.includes('XMapSeek'), 'repoProjects must preserve origin even when ignored')
  assert.deepEqual(snapIgnoredRepo.ignoredProjects, ['XMapSeek'])
  const restoredRepoMap = withIgnoredProject(ignoredRepoMap, 'XMapSeek', false)
  const snapRestoredRepo = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1', { title: '地图开发' })] }], {
    map: restoredRepoMap
  })
  assert.equal(snapRestoredRepo.groups.some((g) => g.project === 'XMapSeek' && g.chats.length === 1), true)

  // Ignoring a 0-chat custom project preserves customProjects across serialize/parse and restores cleanly
  const ignoredCustomMap = withIgnoredProject(m1, '求职复盘', true)
  const reparsedIgnoredCustom = parseProjectChatMapText(serializeMap(ignoredCustomMap))
  assert.deepEqual(reparsedIgnoredCustom.customProjects, ['求职复盘'])
  assert.deepEqual(reparsedIgnoredCustom.ignoredProjects, ['求职复盘'])
  const snapIgnoredCustom = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1')] }], { map: reparsedIgnoredCustom })
  assert.equal(snapIgnoredCustom.customProjects, undefined)
  assert.equal(snapIgnoredCustom.groups.some((g) => g.project === '求职复盘'), false)
  const restoredCustomMap = withIgnoredProject(reparsedIgnoredCustom, '求职复盘', false)
  const snapRestoredCustom = snapshotOf([{ bot: '梅丽', chats: [rawChat('c1')] }], { map: restoredCustomMap })
  assert.deepEqual(snapRestoredCustom.customProjects, ['求职复盘'])
  assert.equal(snapRestoredCustom.groups.some((g) => g.project === '求职复盘' && g.chats.length === 0), true)

  // Deleting a custom project also removes its aliases so it does not linger in projects or suggestions
  const withAliasMap: typeof m1 = { ...m1, aliases: { 求职复盘: ['offer-prep'], 保留别名: ['keep'] } }
  const { map: deletedAliasMap } = withDeletedProject(withAliasMap, '求职复盘', 107)
  assert.deepEqual(deletedAliasMap.aliases, { 保留别名: ['keep'] })
  const snapAfterAliasDel = snapshotOf(
    [{ bot: '梅丽', chats: [rawChat('c1', { lastAsked: '聊聊 offer-prep' })] }],
    { map: deletedAliasMap }
  )
  assert.equal(snapAfterAliasDel.projects.includes('求职复盘'), false)
  assert.deepEqual(snapAfterAliasDel.chats[0].suggestions, [])

  // Chats already at MAX_PROJECTS_PER_CHAT (20) are NOT silently truncated or miscounted
  const twentyTags = Array.from({ length: 20 }, (_, i) => `proj-${i + 1}`)
  const fullMap = withMeta(emptyMap(), '梅丽', 'c-full', { projects: twentyTags }, 108)
  const createFull = withCreatedProject(fullMap, 'proj-21', [{ bot: '梅丽', chatId: 'c-full' }], 109)
  assert.equal(createFull.assignedCount, 0)
  assert.deepEqual(createFull.skippedAtLimit, [{ bot: '梅丽', chatId: 'c-full' }])
  assert.equal(createFull.map.chats['梅丽']['c-full'].projects.includes('proj-21'), false)
  const memFull = withProjectMembership(fullMap, 'proj-21', [{ bot: '梅丽', chatId: 'c-full' }], [], 110)
  assert.equal(memFull.added, 0)
  assert.deepEqual(memFull.skippedAtLimit, [{ bot: '梅丽', chatId: 'c-full' }])
})
