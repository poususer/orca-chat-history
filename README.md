![Chat History — Every bot. One sidebar. An Orca plugin.](assets/readme/hero.png)

Group Orca chats by bot or project. Press <kbd>n</kbd> to jump to a bot waiting for you, then <kbd>[</kbd> to get back.

在 Orca 右侧栏，按 Bot 或项目翻看所有对话。按 <kbd>n</kbd> 跳到等你处理的 Bot，按 <kbd>[</kbd> 回到刚才的对话。

## Why · 为什么做它？

- **Keep every past thread within reach** — Closed or buried windows shouldn't feel lost. Keep every active and closed chat visible in one sidebar so you have peace of mind and can jump right back into any past conversation in one click.
- **Reunite projects split across bots** — Pause a project for a few weeks and come back to find its original bot busy with something else? Hand it to a new bot without fragmenting history: tag chats across bots under the same project (or multiple projects) and view the whole timeline together.

- **旧窗看得见、点得回，心里有底** — 历史窗口关掉或沉底后看不见总让人没安全感。把所有活跃与已关闭的对话集中留在侧边栏，随时一键跳回现场翻记录。
- **跨 Bot 接力不断档** — 老项目搁置一阵再重启，原来的 Bot 已经被新项目占了、只能换新 Bot 接手？给散落在不同 Bot 里的窗口贴上同一个项目标签，整个项目的来龙去脉重新聚到一起。

## Install · 安装

```sh
orca plugin install https://github.com/poususer/orca-chat-history
```

Requires **Orca 1.4.246+**. Review the permissions in the terminal. If you trust the source, run the approval command Orca prints, then open **Chat History** in the right sidebar.

需要 **Orca 1.4.246+**。核对权限、确认信任来源后，按终端提示执行授权命令，再从右侧栏打开 **Chat History**。

## Who’s waiting? · 谁在等你？

![Pip needs approval, Moss is working, and Luna has an unread reply. Quick Look shows the last exchange about offline maps.](images/screenshot-panel.png)

[查看中文界面](assets/readme/panel-zh.png) · Both screenshots use fictional chats. 两张截图均使用虚构数据。

Pip needs approval to update the map cache. Moss is still working. Luna has an unread reply. Press <kbd>n</kbd> and you land on Pip first. Just looking for the answer about offline maps? Select the chat and press <kbd>Space</kbd> to read the last exchange in place.

Pip 在等你批准更新地图缓存，Moss 还在忙，Luna 有新回复。按 <kbd>n</kbd> 会先跳到 Pip。要是只想确认断网时能不能保存路线，选中那条对话，按 <kbd>Space</kbd> 就能看到最近一轮问答。

<details>
<summary><strong>Keyboard shortcuts · 键盘速查</strong></summary>

Focus the panel and leave the search field before using letter shortcuts. 使用字母快捷键前，先让焦点回到面板列表。

| Key · 按键 | Action | 操作 |
| --- | --- | --- |
| `/` | Search titles, bots, project tags and the last exchange | 搜索标题、Bot、项目标签和最近一轮问答 |
| `↑` `↓` or `k` `j` | Move through chats, even with Quick Look open | 上下选中，速览时也能连续翻阅 |
| `Space` / `Enter` | Toggle Quick Look / open the chat | 开关速览 / 打开对话 |
| `n` / `Shift+n` | Next / previous bot needing attention | 下一个 / 上一个等你处理的 Bot |
| `[` or `Backspace` | Return to the previous chat | 回到上次打开的对话 |
| `1` `2` `3` | By Bot / By Project / Triage | 按 Bot / 按项目 / 整理 |
| `s` / `e` | Toggle pin / edit the label and project tags | 切换置顶 / 编辑备注与项目标签 |
| `Ctrl+Z` | Undo while the undo prompt is visible | 撤销提示消失前撤回操作 |

</details>

<details>
<summary><strong>Permissions, privacy & optional AI titles · 权限、隐私与可选的 AI 命名</strong></summary>

The plugin runs as a `trusted-worker` and requests `workspace:read` and `agent:read` for focused workspace matching and live bot status.

- **Local files read/written under `~/.orca/`**:
  - `~/.orca/project-chat-map.json` (read/write): project tags, custom labels, pinned/hidden flags, and ignored repos.
  - `~/.orca/project-chat-cache.json` (read/write): lightweight summary cache without chat bodies.
  - `~/.orca/project-history-ai.json` (read/write, `0600` mode): optional AI engine settings and local API keys.
  - Read-only: `~/.orca/bots/*/bot.json` and bot avatars (loaded inline as data URIs; never writes inside the plugin install directory), optional `docs/PROJECT-MEMORY.md` in local repos, optional read-only excerpts from Orca's local `agent-session-domain.db` (only when AI naming is enabled with context depth > 1 turn), and optional read-only `~/.codex/config.toml` / `~/.claude/settings.json` when fetching CLI model lists.
- **Subprocesses**: `orca` CLI (`bot list`, `repo list`, `bot chats --all`, `bot chats open`, `plugin list`/`open`), plus user-selected tool-less agent CLIs (`codex`, `agy`, `claude`, or `codebuddy`, always spawned in an empty temp directory with tools disabled) only when AI naming is explicitly enabled and triggered.
- **Network**: zero network requests by default. Only contacts a user-configured `https://` or local `localhost` / `127.0.0.1` OpenAI-compatible endpoint when HTTP API AI naming or model fetching is explicitly triggered.

AI naming is **off by default**. In Settings (`⚙`), choose an agent CLI or OpenAI-compatible endpoint and how many turns (last turn / 4 / 8 / 16) to sample.

---

插件以 `trusted-worker` 运行，仅申请 `workspace:read` 和 `agent:read` 用于匹配当前工作区与展示 Bot 实时状态：

- **本地文件读写**：在 `~/.orca/` 下保存映射（`project-chat-map.json`）、轻量无正文缓存（`project-chat-cache.json`）及 `0600` 权限的 AI 配置（`project-history-ai.json`）；只读 Bot 头像（内存转 Data URI，不向插件安装目录写文件）、仓库 `docs/PROJECT-MEMORY.md`；仅当主动开启 AI 起名且上下文 > 1 轮时只读抽样本机 `agent-session-domain.db`；仅点「拉取模型」时只读本地 CLI 配置。
- **子进程**：调用 `orca` CLI 读取并跳转对话；仅在手动开启并触发 AI 起名时，在空临时目录启动无工具隔离的所选 CLI。
- **网络**：默认零联网；仅在主动选用 HTTP API 模式并触发起名或拉取模型时，请求你自行填写的 `https://` 或本机 `localhost` / `127.0.0.1` 地址。

</details>

<details>
<summary><strong>Local checks · 本地验证</strong></summary>

```sh
orca plugin validate . --json
orca plugin test . --json
```

For a live check, run `node scripts/smoke.mjs` with Node.js 22.18+. It reads your actual Orca history and prints local names and chat titles. Review the output before sharing it.

如需用真实数据核对分组，可用 Node.js 22.18+ 执行 `node scripts/smoke.mjs`。输出含本机的 Bot 名、项目名和对话标题，分享前请先脱敏。

</details>

[MIT License · MIT 许可证](LICENSE) © 2026 poususer
