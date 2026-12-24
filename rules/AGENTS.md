# AGY Studio Rule

When the user asks to open AGY Studio (or open the IDE / file tree / Git diff workbench) for the current workspace, call `open_agy_studio` and always pass the active workspace absolute path in `workspacePath` so the current project opens automatically without manual folder selection.
