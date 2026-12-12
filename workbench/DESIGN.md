# Design notes

The visual language is **Batcave Tactical Ops**: deep obsidian surfaces,
slate hairline borders, and cool signal accents (cyan / ice blue / emerald),
with crimson reserved for failures.

## Palette

| Token | Hex | Use |
| --- | --- | --- |
| Void | `#090d16` | app background |
| Surface | `#111827` | cards, toolbar |
| Surface 2 | `#0d1526` | raised controls, list items |
| Surface 3 | `#16213a` | hover surfaces |
| Border | `#1e293b` | dividers, card edges |
| Border strong | `#334155` | control outlines |
| Text | `#e8eef7` | headings, primary text |
| Text 2 | `#c3cfdd` | body copy |
| Muted | `#8b98ab` | secondary labels |
| Faint | `#64748b` | metadata, placeholders |
| Cyan | `#06b6d4` | primary action, brand mark, active mode |
| Ice | `#38bdf8` | focus, warnings, info |
| Emerald | `#10b981` / `#34d399` | passing tests, solved |
| Crimson | `#f43f5e` / `#fb7185` | failing tests, errors |

**Strict rule:** no yellow, gold, amber or orange anywhere in the UI.

## Layout

- Top bar: brand, exercise switcher, save state, Python version.
- Mission HUD row: mode selector (M1 / M2 / M3), rank, streak, tactical hint.
- Left: mission briefing (prompt, visible tests), plus hint / plan gate /
  intel briefing panels depending on the mode.
- Right: editor card above the diagnostic terminal.
- Mode 1 gates the editor behind a written plan. Mode 2 starts from a
  fill-in-the-blank starter. Mode 3 shows an embedded briefing video and a
  micro-drill objective.
- Short viewports scroll instead of clipping.

## Type

- UI: **Inter** with system fallbacks (`Segoe UI`, `system-ui`). No webfont
  download — offline first.
- Code: **Berkeley Mono** with `Cascadia Code`, `Consolas`, `ui-monospace`
  fallbacks.

## Diagnostics

Each failing test gets a plain-English block:

- `[STATUS]` — FAILED / SYNTAX ERROR / LOGIC MISMATCH
- `[EXACT LINE]` — line number and offending snippet (from the harness)
- `[DIAGNOSTIC]` — 1–2 sentences on what broke and why
- `[NEXT STEP]` — a directional clue that does not give away the answer
