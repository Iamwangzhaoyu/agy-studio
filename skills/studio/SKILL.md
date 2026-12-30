---
name: studio
description: 一键在右侧面板打开当前项目的 AGY Studio 轻量 IDE 与多仓库 Git 工作台，自动检测并切换到当前对话的项目目录。
---

# 打开 AGY Studio (`/studio`)

当用户输入 `/studio` 或要求在当前项目打开 AGY Studio 时：

1. 立即调用 `call_mcp_tool`，参数：
   - `ServerName`: `"agy-studio_agy-studio"`
   - `ToolName`: `"open_agy_studio"`
   - `Arguments`:
     - 若当前存在活动工作区，**必须**传入 `workspacePath` 为活动工作区的绝对路径（例如 `{"workspacePath": "<active-workspace-abs-path>"}`），使 AGY Studio 自动检测该项目目录是否已添加——未添加则自动添加，已添加则自动切换到该项目标签内。
     - 若用户同时说明要看变更/Diff，补充 `"tab": "changes"`；若要搜索，补充 `"tab": "search"`；若要看 AI 改动，补充 `"tab": "ai"`。
2. 调用完成后用一句话告知用户已定位到对应项目；若右侧面板尚未展开，附上可点击的 Sidecar 秒开入口 `[AGY Studio](sidecar://agy-studio/studio/)`。
