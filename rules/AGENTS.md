# AGY Studio Rule

When the user asks to open AGY Studio (or open the IDE / file tree / Git diff workbench / view changes, or invokes `/studio`), ALWAYS call `open_agy_studio` and pass the active workspace absolute path in `workspacePath` so AGY Studio automatically adds (if missing) and switches to the current conversation's project folder.
