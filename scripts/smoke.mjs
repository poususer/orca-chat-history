// Real, read-only smoke test: pulls this machine's Bots/chats/repos through the worker's own
// snapshot logic and checks reconciliation against ~/.orca/project-chat-map.json.
// Run with Node 22.18+/26 (native TypeScript type stripping): node scripts/smoke.mjs
import { existsSync } from 'node:fs'
import { groupChatsByBot } from '../src/core.ts'
import {
  createProjectHistory,
  resolveOrcaCommand,
  runOrcaCli
} from '../src/worker.ts'

const resolved = resolveOrcaCommand()
const snapshot = await createProjectHistory().snapshot()
const botGroups = groupChatsByBot(snapshot.chats, snapshot.botNames)
const botChatKeys = new Set(botGroups.flatMap((group) => group.chats.map((chat) => chat.key)))
const projectAndUnassignedKeys = new Set([
  ...snapshot.groups.flatMap((group) => group.chats.map((chat) => chat.key)),
  ...snapshot.unassigned.map((chat) => chat.key)
])
const oneOffChats = snapshot.chats.filter((chat) => chat.isOneOff)

const checks = {
  hasBots: snapshot.totalBots > 0,
  hasChats: snapshot.totalChats > 0,
  reconciled:
    snapshot.ledger.reconciled &&
    snapshot.ledger.assigned + snapshot.ledger.unassigned === snapshot.ledger.fetched &&
    snapshot.ledger.fetched === snapshot.totalChats &&
    snapshot.chats.length === snapshot.totalChats &&
    projectAndUnassignedKeys.size === snapshot.totalChats &&
    botChatKeys.size === snapshot.totalChats,
  noFailures: snapshot.failures.length === 0,
  noBotFailures:
    snapshot.failures.filter(
      (failure) =>
        failure.scope === '聊天读取' ||
        failure.scope.startsWith('聊天读取：') ||
        failure.scope === 'Bot 列表'
    ).length === 0
}

let cmdCheck = 'skipped (no orca.cmd next to orca.exe)'
const cmdPath = resolved.file.replace(/\.exe$/i, '.cmd')
if (resolved.file.toLowerCase().endsWith('.exe') && existsSync(cmdPath)) {
  const sampleBot = snapshot.botNames[0] || '梅丽'
  const raw = await runOrcaCli(['bot', 'chats', '--bot', sampleBot, '--all', '--json'], {
    timeoutMs: 20000,
    resolved: { file: cmdPath, viaCmd: true }
  })
  const parsed = JSON.parse(raw)
  cmdCheck = `orca.cmd via cmd.exe returned ${parsed.result.chats.length} chats for ${sampleBot}`
  checks.cmdFallback = parsed.result.chats.length > 0
}

const ok = Object.values(checks).every(Boolean)
console.log(
  JSON.stringify(
    {
      ok,
      resolvedOrca: resolved,
      bots: snapshot.totalBots,
      totalChats: snapshot.totalChats,
      closedCount: snapshot.closedCount,
      ledger: snapshot.ledger,
      botGroups: botGroups.map((group) => ({ bot: group.bot, chats: group.chats.length })),
      projectGroups: snapshot.groups.map((group) => ({ project: group.project, chats: group.chats.length })),
      unassigned: snapshot.unassigned.length,
      unassignedWithSuggestion: snapshot.unassignedWithSuggestion,
      oneOffCount: oneOffChats.length,
      oneOffTitles: oneOffChats.map((chat) => `${chat.bot}: ${chat.displayTitle}`),
      failures: snapshot.failures,
      warnings: snapshot.warnings,
      cmdCheck,
      checks
    },
    null,
    2
  )
)
if (!ok) process.exit(1)
