# AGY Git Studio (`agy-git`)

> **Multi-project lightweight IDE & multi-repo Git workbench built natively for Google Antigravity (MCP App).**
>
> 专为 Google Antigravity 打造的原生开源 **多项目轻量 IDE + 多仓库 Git 可编辑 Diff 工作台**，让你在日常开发中只开反重力、不再双开 Cursor。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org)

---

## ✨ Core Features / 核心特性

### 1. Multi-Project Top Tab Bar / 顶部多项目 Tab 栏（多开保活）
- **Single repo, flat multi-repo parent folders, nested repos/worktrees, & multi-root tabs**：支持单仓库、平铺多仓父目录（如前端 + 后端双仓）、嵌套子仓/Worktree 以及跨目录自由编组。
- **Native OS Folder Picker**：点击 `+ 添加项目` 调起 macOS Finder / Windows Explorer / Linux 目录选择器，或粘贴路径秒加；对话唤起 `open_agy_git` 时自动接管当前对话项目。
- **Cross-Project `@` Context Pill**：每个顶部项目 Tab、文件树节点都带一键 `@` 按钮，通过官方 `app.updateModelContext()` 将另一个项目的目录、Git 子仓与变更清单作为原生药丸挂入当前反重力输入框。
- **Background Sleep & Persistence**：仅激活项目保持 2s 轻量指纹轮询，后台项目零浪费休眠；状态持久化于 `${PLUGIN_DATA}/state.json`，跨侧栏（`aux_pane`）与全屏（`global`）实时同步。

### 2. Multi-Repo Git Workbench / Cursor 同款多仓 Git 工作台
- **Collapsible Multi-Repo Cards**：自动按子仓拆出独立折叠卡片，支持分支切换/新建/删除、`↑↓` 远程同步状态、Fetch / Pull / Push、列表/树形/按最近修改时间排序、文件过滤、右键加入 `.gitignore`。
- **Cross-Repo Batch Sync**：支持多仓一键 **全仓 Fetch / 全仓 Pull / 全仓批量切/建同名分支**。
- **Editable Side-by-Side / Unified Diff (CodeMirror 6)**：左侧只读基准（HEAD / Index / `main`），**右侧实时可编辑与 `⌘S` 保存**；支持 **Hunk 块级暂存/取消暂存/还原**、Untracked 新文件编辑、折叠未改行、忽略空白。
- **Visual Merge Conflict Resolver**：Merge / Rebase / Cherry-pick 置顶 Continue/Abort 横幅 + 冲突块一键 `Accept Current / Incoming / Both` + 标记已解决。
- **Compare Any Branch**：一键在“未提交变更”与“对比 `main` 或任意分支”间切换。
- **Pre-Commit Hygiene Guard**：提交前自动扫描 Staged Diff，温和拦截疑似密钥/Token、冲突标记、`console.log`/`debugger` 与 >5 MB 大文件。
- **Smart Git Error Recovery**：Push 无上游分支一键 `push -u`；Push 被拒一键 `pull --rebase`；Git Hook 报错提供日志抽屉 + 发给 AI 修复或 `--no-verify`。
- **Native Antigravity AI Synergy**：✨ AI 写 Commit；✨ 发 Diff 给当前对话或使用官方 `target: "new"` **在同项目新开独立后台对话审查（零主线缓存污染）**。

### 3. Lightweight Full-Stack Code Editor / 轻量全栈代码编辑器
- **Tech Stack**：Vue 3 / React / TypeScript / JavaScript / Node / Python / CSS / HTML / JSON / YAML / SQL / Markdown（源码 ↔ 渲染预览）/ 图片预览（零重型 JVM 依赖）。
- **Built-in Cursor Productivity Features (Individually Toggleable)**：
  - 简体中文 / English 双语切换 & GitHub Dark / Light 语法主题（自动同步宿主主题）
  - 彩色 SVG 文件图标集、彩虹缩进（Indent Rainbow）、配对标签高亮、自动同步重命名闭合标签
  - 字符串输入 `${` 自动转模板字符串、Turbo Console Log（`⌃⌥L`）、`./` 与 `@/` 路径别名智能补全、Vue 3 / React / Python 高频代码片段
- **Zero Data Loss & Concurrency Safety**：
  - **800ms Shadow Drafts**：停笔 800ms 自动落盘未保存草稿至 `${PLUGIN_DATA}/drafts/`，彻底防止 iframe 关闭/重载丢代码。
  - **Agent Concurrent Edit Guard**：保存前校验磁盘 `sha256`，发现 Antigravity Agent 期间改过同一文件立即弹窗拦截（重载 / 强制覆盖），绝不静默覆盖。
- **Quick Open & Cross-Repo Global Search**：`⌘P` 跨仓秒找文件、`⌘⇧F` 跨仓正则搜索与安全批量替换（`rg` → `git grep` → Node 三级自动降级）、`⌘L` 划选代码一键引用到反重力对话。

---

## 🔒 Security & Performance Guarantees / 安全与性能底线

- **Zero Prompt-Cache Pollution**：仅向模型暴露 **1 个极简入口工具** `open_agy_git`（~40 tokens）；其余 30+ Git/文件工具全部标记 `visibility: ["app"]`，大模型完全不可见。
- **Zero Local Ports**：纯 stdio JSON-RPC 通信，**不监听任何本地 HTTP/WebSocket 端口**。
- **Zero Shell Injection**：全链路使用 `execFile('git', args)`，绝不拼接 Shell 字符串。
- **Strict Workspace Sandboxing**：所有文件与 Git 路径经过 `fs.realpathSync` 校验，严格限制在用户显式添加的项目根目录内（拦截 `../` 与符号链接逃逸）。
- **Serialized Per-Repo Write Queue**：按仓库串行排队所有 Git 写操作，杜绝 `.git/index.lock` 并发冲突。
- **Zero Telemetry**：完全本地运行，零外网请求、零遥测、零明文凭据落盘。

---

## 🚀 Installation / 安装方式

### From Source / 从源码构建并一键部署

```bash
git clone https://github.com/Iamwangzhaoyu/agy-git.git
cd agy-git
npm install
npm run deploy
```

`npm run deploy` 会自动构建独立运行的 `dist/server.mjs` 与单文件前端 `dist/app.html`（≤ 1.5 MB），并将精简插件包复制到 `~/.gemini/config/plugins/agy-git/`（无需在插件目录安装 `node_modules`）。

在 Antigravity App 中即可通过以下任意入口打开：
1. **右侧辅助栏 `+` 菜单** → 选择 **AGY Git**（与当前对话深度联动，支持 `⌘L` 和 `@` 挂载药丸）
2. **左侧全局导航栏** → 选择 **AGY Git**（全屏双栏沉浸式 IDE 与 Diff 视图）
3. **对话内直接唤起** → 对 Agent 说 *“帮我打开当前项目的 agy-git”*

---

## ⌨️ Shortcuts / 常用快捷键

| Shortcut | Action |
| :--- | :--- |
| `⌘S` / `Ctrl+S` | 保存当前文件 / Diff 右栏修改 |
| `⌘L` / `Ctrl+L` | 将当前选区代码作为 `@` 药丸挂载到反重力对话 |
| `⌘P` / `Ctrl+P` | 跨仓快速打开文件（Quick Open） |
| `⌘⇧F` / `Ctrl+Shift+F` | 跨仓全局搜索与替换 |
| `⌘F` / `Ctrl+F` | 文件内查找 / 替换 |
| `⌃⌥L` / `Ctrl+Alt+L` | Turbo Console Log（快速插入带文件行号的日志） |
| `⌥W` / 鼠标中键 | 关闭当前编辑器标签页（防浏览器/宿主截获 `⌘W`） |
| `⌘Enter` / `Ctrl+Enter` | 在 Commit 框内快速提交 |

---

## 🛠️ Development / 本地开发与测试

```bash
npm run typecheck   # TypeScript 静态类型检查
npm run build       # 构建前端单 HTML + 服务端单文件并校验体积 <= 1.5 MiB
npm test            # 运行安全边界、多仓 Git 集成、文件系统并发保护与 MCP 协议测试
```

设置环境变量 `AGY_GIT_HTML_PATH=/abs/path/to/dist/app.html` 可在不重启 MCP Server 的情况下热重载 UI。

---

## 📄 License

[MIT](./LICENSE) © 2026 Iamwangzhaoyu
