# AGY Studio Rule

- When the user asks to open AGY Studio (or open the IDE / file tree / Git diff workbench / view changes, or invokes `/studio`), ALWAYS call `open_agy_studio` and pass the active workspace absolute path in `workspacePath` so AGY Studio automatically adds (if missing) and switches to the current conversation's project folder. If the right aux pane is not yet visible, include the clickable instant-open Sidecar pill `[AGY Studio](sidecar://agy-studio/studio/)` in your reply.
- When the user refers to "this file", "here", "my selection", or "the current error" without specifying a file path, call `get_agy_studio_context` first to inspect their live active file, cursor/selection, protected paths, and latest terminal error in AGY Studio.
