# 项目历史

Orca 右侧边栏原生插件（`trusted-worker` + `components` 面板，v0.3.0），面向多 Bot / 多项目并行协作，提供高密度对话导航、多项目标签、当前工作区联动、置顶速达与一键批量整理。

## 界面与交互

- **极简顶栏 + 三页签架构**：
  - 顶部压缩为两行：① 标题、去重统计、`仅重要` 开关与刷新图标；② 搜索框 + 同行项目筛选下拉框（告别按钮墙）。
  - 使用 Orca 原生 `Tabs` 划分为 **「按 Bot」（默认）**、**「按项目」**、**「待整理」** 三个页签，并持久化记住上次停留的页签与「仅重要」偏好。
- **当前工作区联动（`workspace:read`）**：自动感知你在 Orca 中聚焦的仓库/工作区，匹配到已知项目时浮出单行快捷条，支持一键「只看此项目 / 取消聚焦」。
- **顶部「置顶速达」+ 紧凑卡片**：
  - 存在星标对话时，顶部自动展示「置顶速达」分区，高频跨项目长窗 1 秒直达（无星标时不占空间）。
  - 卡片省去冗余「活跃」绿标（仅标注「已关闭」与 `Home`），操作收拢为「星标 / 打开 / 编辑」图标按钮；项目标签为轻量可点击描边按钮，点一下直接按该项目筛选。
- **点选式多标签管理**：点开编辑后，常用项目直接以可点击切换芯片呈现（点一下即贴上或摘掉，支持继续手动输入新标签与备注标题）。
- **「按项目」交接总览**：项目分组标题附带经手 Bot 摘要（如 `gem-trade（3 · 基米氖、维里奈）`），一眼看清每个项目的历史交接脉络。
- **「待整理」批量清场工作台**：集中归拢「有自动建议」「自动化 / 一次性短窗」「其他未归类」与「已隐藏」归档，支持**一键全部采纳建议**与**一键隐藏全部一次性短窗**（单次原子落盘）。

## 映射文件格式

`~/.orca/project-chat-map.json` 兼容读取旧版仅含 `project` 的记录，写入时保持 UTF-8 无 BOM 与原子重命名，支持 `projects`（多标签）、`label`、`pinned`、`hidden` 及可选顶层 `aliases`（中英文别名自动匹配）：

```json
{
  "version": 1,
  "aliases": {
    "gem-trade": ["璀璨宝石"],
    "feiyu-dsh": ["大肥鱼"]
  },
  "chats": {
    "梅丽": {
      "2a49b8cb-4b7f-41ef-bf15-73724304378e": {
        "project": "harness",
        "projects": ["harness", "video-understand-mcp"],
        "label": "梅丽主窗 · Harness + Video Reader",
        "pinned": true,
        "updatedAt": 1798105600000
      }
    }
  }
}
```

## 验证

```powershell
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
node scripts/smoke.mjs
```
