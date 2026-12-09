# Workbench

A small, local Python practice bench. One exercise at a time, an editor with
tests underneath, a timer, and a record of every run. It runs on your machine
with nothing but Python — no Node, no installs, no accounts, no network.

## Start it

```powershell
cd workbench
py -3.13 app.py --open
```

or double-click `start.bat`.

The console prints the URL (usually <http://127.0.0.1:8765/>). If that port is
busy it moves to the next free one. `Ctrl+C` in the console stops the server.

## The first time

The bench is empty on purpose. There is no catalogue to browse. To get an
exercise, ask in chat; the coach writes one and assigns it with the CLI below.
Until then the editor is a free scratch pad — type a script and run it.

## Daily use

| Action | How |
| --- | --- |
| Run | `Ctrl+Enter` or the Run button |
| Stop a runaway run | `Ctrl+.` or the Stop button |
| Save | autosaves; `Ctrl+S` forces it |
| Find in code | `Ctrl+F` |
| Indent / outdent | `Tab` / `Shift+Tab` |
| Toggle comment | `Ctrl+/` |
| History | the History button in the editor toolbar |

The timer counts only while the tab is visible, and it is remembered between
visits. When every test passes it stops and turns green.

Results show each visible test, with the call, expected value, and what your
code returned. The hidden edge case shows only pass or fail — its contents stay
on the server.

## Lessons

`lessons/` holds standalone animated explainers: one HTML file per concept,
opened directly in a browser (no server needed). They are made on request when
something is easier to see than to read. Example: `lessons/count-vowels.html`
steps through `count_vowels("hello")` one character at a time, highlighting the
line of code that is running and showing the counter change. It has play/pause,
step controls, a speed setting, and a box to animate your own word.

## Files and data

```
workbench/
  app.py              local server + runner (standard library only)
  harness.py          child process that executes your code
  wb.py               coach-side CLI
  start.bat           double-click launcher
  web/                the interface (plain HTML/CSS/JS, no dependencies)
  exercises/<id>/exercise.json
  data/drafts/<id>.py
  data/attempts/<id>/<timestamp>.json
  data/state.json     active exercise, timers, solved marks
  data/scratch.py
  data/coach-notes.md private notes, never served
```

Exercises, drafts, attempts, and notes are all plain files you own. Copy the
whole folder to move the bench.

## Assigning an exercise (coach)

```powershell
py -3.13 wb.py add exercise.json --activate
py -3.13 wb.py check exercise.json      # validate without assigning
py -3.13 wb.py list
py -3.13 wb.py report [id] [--code] [--diff]
py -3.13 wb.py show <id> [attempt]
py -3.13 wb.py note "short note"
py -3.13 wb.py notes
py -3.13 wb.py active [id]
py -3.13 wb.py reset-draft <id> --yes
py -3.13 wb.py remove <id> --yes
py -3.13 wb.py clear --yes
```

The exercise schema is documented in `../AGENTS.md`.

## Notes on how it runs

- Binds to `127.0.0.1` only.
- Each run is a separate Python process with a hard time limit (default 8s,
  set per exercise). Stop kills the process tree.
- Output is capped, so a `while True: print(...)` cannot flood the page.
- POSTs require a same-origin header; the page is served with a strict CSP and
  no external assets. Works fully offline.
- Nothing is sent anywhere. No telemetry.
