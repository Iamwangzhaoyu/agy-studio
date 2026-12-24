# AGY Studio (`agy-studio`)

> **Lightweight multi-project IDE, VS Code-grade search & multi-repo Git workbench built natively for Google Antigravity (MCP App).**
>
> 专为 Google Antigravity 打造的原生开源 **轻量多项目 IDE（文件树 + 代码编辑 + 完整搜索替换 + 多仓库 Git 可编辑双栏 Diff）**，日常开发只开反重力、彻底告别双开 Cursor。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org)

---

## ✨ Core Features / 核心特性

### 1. Multi-Project Top Tab Bar / 顶部多项目 Tab 栏（多开保活）
- **Single repo, flat multi-repo parent folders, nested repos/worktrees, & multi-root tabs**：支持单仓库、平铺多仓父目录（如前端 + 后端多仓）、嵌套子仓/Worktree 以及跨目录自由编组。
- **Native OS Folder Picker & Instant Auto-Attach**：点击 `+ 添加项目` 调起 macOS Finder / Windows Explorer / Linux 目录选择器；对话中让 Agent 打开 AGY Studio 时自动关联当前项目。
- **Cross-Project `@` Context Pill**：每个顶部项目 Tab 与文件树节点都带一键 `@` 按钮，通过官方 `app.updateModelContext()` 将目录、Git 子仓与变更清单作为原生药丸挂入当前反重力输入框。

### 2. Three-Tab IDE Workbench / 三大核心视图（文件 · 搜索 · 更改）
1. **📁 文件（Files）**：
   - 多仓/多目录完整彩色图标文件树（Git 状态着色、新建/重命名/删除、显示隐藏/构建目录开关）；
   - **完整右键上下文菜单**：文件夹右键 **🔍 在文件夹中查找**、新建文件/文件夹、`@` 引用、复制路径；文件右键打开编辑、查看 Git Diff、跳原生 `fileView` 预览；
   - **CodeMirror 6 全栈编辑器**：Vue / React / TS / Node / Python / CSS / HTML / JSON / YAML / SQL / Markdown 渲染预览 / 图片预览，内置 10+ 项独立可开关 Cursor 效率特性（彩虹缩进、配对标签高亮、自动改闭标签、`${` 模板字符串转换、Turbo Console Log、`@/` 别名路径补全、Vue3/React 代码片段、GitHub Dark/Light 主题、中英双语）；
   - **数据防丢与并发安全**：800ms 影子草稿落盘 + 保存前 `sha256` 防 Agent 并发覆盖拦截。
2. **🔍 搜索（Search & Replace）**：
   - 完整复刻 VS Code / Cursor 搜索面板：多行文本搜索、区分大小写（`Aa`）、全字匹配（`ab`）、正则表达式（`.*`）；
   - 折叠式替换区：保留大小写（`AB`）、单文件替换与全局批量替换；
   - 高级路径过滤：**包含的文件**（支持文件夹右键自动填入 `./sub-repo/src` 或 glob）+ **仅在已打开编辑器中搜索** + **排除的文件** + **使用排除设置和 `.gitignore` 忽略文件**。
3. **🔀 更改（Source Control）**：
   - Cursor 同款多仓折叠卡片（分支切换/新建/删除、`↑↓` 远程状态、Fetch/Pull/Push、全仓批量 Fetch/Pull/Checkout、列表/树形/按最近修改排序、右键 `.gitignore`）；
   - **CodeMirror 6 可编辑双栏/单栏 Diff**：左侧只读基准，右侧实时编辑与 `⌘S` 保存；Hunk 块级暂存/取消暂存/还原；可视化冲突解决（Current/Incoming/Both）；对比 `main`/任意分支；提交前静态卫士；Git 异常一键修复（`push -u` / `pull --rebase` / Hook 日志抽屉）；
   - **原生 AI 协同**：✨ AI 写 Commit、✨ 发 Diff 到当前对话或 `target: "new"` 后台新开独立对话审查（防污染主线缓存）。

---

## 🔒 Security & Performance / 安全与性能底线

- **Zero Prompt-Cache Pollution**：仅暴露 **1 个公开入口工具** `open_agy_studio`（~40 tokens）；其余内部工具全部标记 `visibility: ["app"]`。
- **Zero Local Ports & Zero Shell Injection**：纯 stdio JSON-RPC，全链路 `execFile('git', args)`，严格 `realpath` 工作区边界沙箱，按仓串行写队列，零外网遥测。
- **Strict Bundle Budget**：单文件前端 `dist/app.html` 严格 ≤ 1.5 MiB，独立 `dist/server.mjs` 零 `node_modules` 运行。

---

## 🚀 Installation / 安装与部署

```bash
git clone https://github.com/Iamwangzhaoyu/agy-studio.git
cd agy-studio
npm install
npm run deploy
```

`npm run deploy` 仅将构建后的精简运行产物复制到 `~/.gemini/config/plugins/agy-studio/`（源码可保留在任意开发目录如 `~/Documents/project/agy-studio` 独立维护）。

---

## 📄 License

[MIT](./LICENSE) © 2026 Iamwangzhaoyu
