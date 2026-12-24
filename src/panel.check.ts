// `orca plugin check` renders one fresh panel per scenario. `requests` stubs keep the check
// hermetic: the panel never reaches the real orca CLI or the real ~/.orca map file.
import { defineCheck } from 'orca/testing'
import {
  applyChatMeta,
  buildSnapshot,
  jointKey,
  summarizeSnapshotForCache,
  type CliBot,
  type CliRepo,
  type HistorySnapshot,
  type RawChat
} from './core.ts'

const bots: CliBot[] = [
  { name: '梅丽', self: true },
  { name: '基米氖', self: false }
]
const repos: CliRepo[] = [
  { path: 'C:/agent_project/gem-trade-workspace/gem-trade', displayName: 'gem-trade' },
  { path: 'C:/agent_project/XMapSeek', displayName: 'XMapSeek' },
  { path: 'C:/agent_project/video-understand-mcp', displayName: 'video-understand-mcp' }
]
function chat(over: Partial<RawChat> & { id: string }): RawChat {
  return {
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
const sample = buildSnapshot({
  now: 1797523500000,
  bots,
  repos,
  map: {
    version: 1,
    chats: {
      梅丽: {
        'chat-1': {
          project: 'XMapSeek',
          projects: ['XMapSeek', 'video-understand-mcp'],
          label: '梅丽主窗 · XMapSeek + Video Reader',
          pinned: true,
          updatedAt: 1797523400000
        }
      }
    }
  },
  repoBindings: { byChatId: {}, conflicts: [] },
  fetched: [
    {
      bot: '梅丽',
      chats: [
        chat({
          id: 'chat-1',
          title: 'XMapSeek 设计评审',
          lastActivityAt: 1797523490000,
          lastAsked: '看一下 XMapSeek 和 video-understand-mcp 的时间线',
          lastSaid: '已整理好方案。'
        }),
        chat({
          id: 'chat-2',
          title: 'Home',
          home: true,
          lastActivityAt: 1797523450000,
          lastAsked: 'roxy-rag 的增量缓存怎么验证？'
        }),
        chat({
          id: 'chat-auto',
          title: '收件箱素材评估 run 1',
          lastActivityAt: 1797523410000,
          lastAsked: '只读评估素材'
        })
      ]
    },
    {
      bot: '基米氖',
      chats: [chat({ id: 'chat-3', lastAsked: '检查 gem-trade 的本地服务。', closed: true })]
    }
  ],
  failures: [],
  warnings: []
})

const empty = buildSnapshot({
  now: 1797523500000,
  bots: [],
  repos: [],
  map: { version: 1, chats: {} },
  repoBindings: { byChatId: {}, conflicts: [] },
  fetched: [],
  failures: [],
  warnings: []
})

const withIssues: HistorySnapshot = buildSnapshot({
  now: 1797523500000,
  bots,
  repos,
  map: { version: 1, chats: {} },
  repoBindings: { byChatId: {}, conflicts: [] },
  fetched: [{ bot: '梅丽', chats: [chat({ id: 'chat-4', title: '未归类聊天', lastAsked: '没有命中任何项目' })] }],
  failures: [{ scope: '聊天读取：基米氖', message: 'orca 调用超时（20000ms）' }],
  warnings: ['xmapseek：orca-project-chat-map 块不是合法 JSON，已忽略']
})

const cachedSample = summarizeSnapshotForCache(sample, 1797523500000)
const labeledAndHidden = applyChatMeta(
  applyChatMeta(sample, jointKey('梅丽', 'chat-2'), { label: 'roxy-rag 增量缓存评估' }),
  jointKey('基米氖', 'chat-3'),
  { hidden: true }
)

export default defineCheck({
  botTab: {
    requests: { 'history.cached': null, 'history.snapshot': sample },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'XMapSeek',
        terminals: []
      }
    }
  },
  projectTab: {
    requests: { 'history.cached': null, 'history.snapshot': sample },
    persisted: { plugin: { 'project-history:tab': 'project' } }
  },
  triageTab: {
    requests: { 'history.cached': null, 'history.snapshot': labeledAndHidden },
    persisted: { plugin: { 'project-history:tab': 'triage' } }
  },
  empty: { requests: { 'history.cached': null, 'history.snapshot': empty } },
  issues: { requests: { 'history.cached': null, 'history.snapshot': withIssues } },
  cached: {
    requests: {
      'history.cached': cachedSample,
      'history.snapshot': sample
    }
  }
})
