// The panel <-> worker contract, declared once so both sides and the tests share the types.
import type {
  AiSettingsPatch,
  AiSettingsUpdateResult,
  ListAiModelsInput,
  ListAiModelsResult,
  PublicAiSettings
} from './ai.ts'
import type {
  AssignResult,
  BatchGenerateLabelsResult,
  BatchUpdateResult,
  BotAvatarResult,
  ClearResult,
  GenerateLabelResult,
  HistoryAssignInput,
  HistoryBatchGenerateLabelsInput,
  HistoryBatchUpdateInput,
  HistoryBotAvatarInput,
  HistoryClearInput,
  HistoryGenerateLabelInput,
  HistoryOpenInput,
  HistorySetProjectIgnoredInput,
  HistoryUpdateMetaInput,
  HistorySnapshot,
  LiveStatusSnapshot,
  MetaResult,
  OpenResult,
  PanelUiState,
  PanelUiStatePatch,
  SetProjectIgnoredResult,
  SnapshotCacheFile
} from './core.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Return the last saved lightweight snapshot summary without running the CLI. */
    'history.cached': { output: SnapshotCacheFile | null }
    /** Read every Bot's chats (including closed ones), merge the map and repo bindings. */
    'history.snapshot': { output: HistorySnapshot }
    /** Fetch one Bot's avatar image in safe IPC-sized base64 chunks. */
    'history.botAvatar': { input: HistoryBotAvatarInput; output: BotAvatarResult }
    /** Read live Bot/Project working, permission and unread pulse status. */
    'history.liveStatus': { output: LiveStatusSnapshot }
    /** Persist one chat's project assignment to ~/.orca/project-chat-map.json. */
    'history.assign': { input: HistoryAssignInput; output: AssignResult }
    /** Persist an explicit "unassigned" record for one chat. */
    'history.clear': { input: HistoryClearInput; output: ClearResult }
    /** Atomically update a chat's project tags, label, hidden and/or pinned flag in ~/.orca/project-chat-map.json. */
    'history.updateMeta': { input: HistoryUpdateMetaInput; output: MetaResult }
    /** Atomically apply metadata updates to multiple chats in a single write. */
    'history.batchUpdate': { input: HistoryBatchUpdateInput; output: BatchUpdateResult }
    /** Ignore or restore a repo/project name in ~/.orca/project-chat-map.json. */
    'history.setProjectIgnored': { input: HistorySetProjectIgnoredInput; output: SetProjectIgnoredResult }
    /** Open a chat in its Bot's tab bar and focus it. */
    'history.open': { input: HistoryOpenInput; output: OpenResult }
    /** Read shared cross-Bot panel navigation & scroll state. */
    'history.getUiState': { output: PanelUiState }
    /** Save shared cross-Bot panel navigation & scroll state. */
    'history.setUiState': { input: PanelUiStatePatch; output: PanelUiState }
    /** Generate a concise remark label for one chat using a 0-credit local free AI CLI. */
    'history.generateLabel': { input: HistoryGenerateLabelInput; output: GenerateLabelResult }
    /** Generate concise remark labels for multiple chats using the user's configured AI engine. */
    'history.batchGenerateLabels': {
      input: HistoryBatchGenerateLabelsInput
      output: BatchGenerateLabelsResult
    }
    /** Read public AI title engine settings (API keys masked) and local CLI readiness. */
    'history.getAiSettings': { output: PublicAiSettings }
    /** Update AI title engine settings (stored in ~/.orca/project-history-ai.json, keys isolated). */
    'history.updateAiSettings': { input: AiSettingsPatch; output: AiSettingsUpdateResult }
    /** Fetch or suggest available model IDs for the selected AI mode. */
    'history.listAiModels': { input: ListAiModelsInput; output: ListAiModelsResult }
  }
}
