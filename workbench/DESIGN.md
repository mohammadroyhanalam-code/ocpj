# Design notes

The visual language follows the **Linear** design system on
<https://styles.refero.design> (style id `90ce5883-bb24-4466-93f7-801cd617b0d1`):
near-black surfaces, hairline borders, a single lime accent, restrained type.

## Palette

| Token | Hex | Use |
| --- | --- | --- |
| Void | `#08090a` | app background |
| Carbon | `#0f1011` | cards, toolbar |
| Carbon 2 | `#131416` | raised controls, list items |
| Carbon 3 | `#161718` | hover surfaces |
| Border | `#23252a` | dividers, card edges |
| Border strong | `#323334` | control outlines |
| Text | `#f7f8f8` | headings, primary text |
| Text 2 | `#d0d6e0` | body copy |
| Muted | `#8a8f98` | secondary labels |
| Faint | `#62666d` | metadata, placeholders |
| Lime | `#e4f222` | primary action, caret, brand mark |
| Green | `#27a644` / `#71d083` | passing tests, solved timer |
| Red | `#eb5757` / `#ff8f8f` | failing tests, stop |
| Amber | `#f2c94c` | timeouts, warnings |
| Indigo | `#5e6ad2` | selection, focus ring |

Accent is used sparingly: the brand mark, the Run button, the caret, and the
active-exercise chip. Everything else is greyscale so results carry the colour.

## Type

- UI: **Inter** with system fallbacks (`Segoe UI`, `system-ui`). No webfont
  download — offline first.
- Code: **Berkeley Mono** with `Cascadia Code`, `Consolas`, `ui-monospace`
  fallbacks.
- Sizes: 10–10.5px uppercase monospace labels for structure, 12–14px for body,
  24–31px for the exercise title. Line height is 22px in the editor so the
  textarea and the highlight overlay stay aligned.

## Layout

- Top bar: brand, exercise switcher (only when more than one exercise),
  timer + save state + Python version.
- Left: task pane, max 640px reading measure, generous padding.
- Right: editor card above a results card, split roughly 65/35.
- History slides in over the work pane as a drawer, with a dimmed backdrop.
- Under 880px the panes stack and the page scrolls.

## Details

- The editor is a transparent `<textarea>` layered over a highlighted `<pre>`.
  Both share font metrics, padding, and line height; scroll transforms keep them
  locked together. This gives real editing behavior without a bundler.
- Line numbers live in their own gutter and scroll with the textarea.
- Empty, loading, running, failed, and stopped states each have their own
  presentation. Nothing shows fake content while data is missing.
- Motion is minimal: 140–200ms transitions, plus a shimmer skeleton only while
  the task pane first loads. `prefers-reduced-motion` disables it all.
- Focus rings use indigo, not the lime accent, so keyboard focus never looks
  like a call to action.
