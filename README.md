![Chat History — Every bot. One sidebar. An Orca plugin.](assets/readme/hero.png)

Group Orca chats by bot or project. Press <kbd>n</kbd> to jump to a bot waiting for you, then <kbd>[</kbd> to get back.

在 Orca 右侧栏，按 Bot 或项目翻看所有对话。按 <kbd>n</kbd> 跳到等你处理的 Bot，按 <kbd>[</kbd> 回到刚才的对话。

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
<summary><strong>Permissions & optional AI titles · 权限与可选的 AI 命名</strong></summary>

The plugin runs as a trusted worker. It requests `workspace:read` and `agent:read` for workspace context and bot activity. It reads chat history through the Orca CLI and stores tags, labels and a history cache locally under `~/.orca/`.

AI naming is **off by default**. In Settings, choose an agent CLI or an OpenAI-compatible endpoint and how many turns to include. When you generate a title, the selected provider receives chat excerpts. You can always edit labels by hand.

插件以受信任的工作进程运行，请求 `workspace:read` 和 `agent:read` 来读取工作区信息与 Bot 状态。它通过 Orca CLI 读取对话历史，标签、备注和历史缓存保存在本机的 `~/.orca/` 下。

AI 命名**默认关闭**。你可以手写备注，也可以在设置中选择智能体 CLI 或兼容 OpenAI 的接口，并指定上下文轮数。生成标题时，所选服务会收到对话片段。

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
