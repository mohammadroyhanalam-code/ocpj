# OpenCode portable settings

This folder carries my OpenCode configuration between devices (it syncs via OneDrive).

## Files
- `opencode.jsonc` — the actual OpenCode config (default model, safety rules, agents, etc.).

## What it sets up
- **Default model:** `opencode/subq-savant-1.4-free` at `#max` effort (free, 4M context / 4M output). All agents pinned to it.
- **Default agent:** `build`.
- **Undo snapshots + auto-format + language servers** enabled.
- **Auto-compaction** so long chats stay healthy.
- **Watcher ignores** `node_modules`, `dist`, `.git`, etc.
- **Safety prompts** before `rm -rf`, `Remove-Item`, `git push --force`, `git reset --hard`.
- **`reviewer` subagent** — read-only code review: *"Use the reviewer subagent to review my changes."*

## Apply it on a new device
OpenCode uses a **project config** when run inside this folder, so it already works here.

To apply it **everywhere** on a device, copy the file into the global config folder:

**Windows (PowerShell)**
```powershell
Copy-Item .\opencode.jsonc "$env:USERPROFILE\.config\opencode\opencode.jsonc" -Force
```

**macOS / Linux**
```bash
mkdir -p ~/.config/opencode
cp ./opencode.jsonc ~/.config/opencode/opencode.jsonc
```

> Tip: keep this OneDrive copy as the single source of truth. Edit it here, then re-copy to the global folder on each device.

## Notes
- Config reloads automatically — no restart needed.
- Only the free OpenCode models are available until an API key/provider is connected (via `/models`).
