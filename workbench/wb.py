#!/usr/bin/env python3
"""
Coach-side command line for the workbench.

The app itself never lets anyone add exercises. This is the quiet back door
that you (the coach) use from chat.

    py -3.13 wb.py add exercise.json --activate
    py -3.13 wb.py list
    py -3.13 wb.py report
    py -3.13 wb.py note "They reach for nested loops first."
    py -3.13 wb.py show two-sum
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import app

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError, ValueError):
        pass


# ── helpers ───────────────────────────────────────────────────────────────────


def die(message: str, code: int = 1) -> int:
    print(message, file=sys.stderr)
    return code


def read_input(source: str) -> dict:
    if source == "-":
        return json.load(sys.stdin)
    path = Path(source)
    text = path.read_text(encoding="utf-8")
    data = json.loads(text)
    if not isinstance(data, dict):
        raise ValueError("The exercise file must contain one JSON object.")
    return data


def fmt_status(status: str | None) -> str:
    return {
        "passed": "PASSED",
        "failed": "FAILED",
        "error": "ERROR",
        "timeout": "TIMEOUT",
        "stopped": "STOPPED",
        "crashed": "CRASHED",
        "ok": "OK",
    }.get(status or "", status or "—")


def attempts_for(ex_id: str) -> list[dict]:
    return app.list_attempts(ex_id)


# ── commands ──────────────────────────────────────────────────────────────────


def cmd_add(args) -> int:
    try:
        raw = read_input(args.file)
    except (OSError, json.JSONDecodeError) as exc:
        return die(f"Could not read the exercise: {exc}")

    ex = app.normalize_exercise(raw)
    existing = app.load_exercise(ex["id"])
    if existing:
        ex["assigned"] = existing["assigned"]

    errors = app.validate_exercise(ex)
    if errors:
        return die("Exercise rejected:\n  - " + "\n  - ".join(errors))

    app.ensure_dirs()
    app.write_json(app.exercise_path(ex["id"]), ex)

    draft = app.draft_path(ex["id"])
    if not draft.exists():
        app.write_text(draft, ex["starter"])

    state = app.load_state()
    if args.activate or not state.get("active"):
        state["active"] = ex["id"]
    app.save_state(state)

    rounds = len(ex["tests"]) + (1 if ex["hidden"] else 0)
    print(f"Assigned: {ex['title']}  ({ex['id']})")
    print(f"  Focus:  {ex['focus'] or '—'}")
    print(f"  Target: {ex['target_minutes']} min")
    print(f"  Tests:  {len(ex['tests'])} visible + {1 if ex['hidden'] else 0} hidden")
    print(f"  Active: {'yes' if state.get('active') == ex['id'] else 'no'}")
    return 0


def cmd_check(args) -> int:
    try:
        raw = read_input(args.file)
    except (OSError, json.JSONDecodeError) as exc:
        return die(f"Could not read the exercise: {exc}")
    ex = app.normalize_exercise(raw)
    errors = app.validate_exercise(ex)
    if errors:
        return die("Exercise rejected:\n  - " + "\n  - ".join(errors))
    print(f"OK: {ex['title']} ({ex['id']}), {len(ex['tests'])} visible tests + hidden edge case.")
    return 0


def cmd_list(args) -> int:
    state = app.load_state()
    exercises = app.list_exercises()
    if not exercises:
        print("No exercises assigned.")
        return 0
    print(f"{'':2} {'id':28} {'target':>7} {'tests':>6} {'runs':>5}  title")
    for ex in exercises:
        active = "*" if ex["id"] == state.get("active") else " "
        solved = "yes" if ex["id"] in state.get("solved", {}) else "no"
        runs = len(attempts_for(ex["id"]))
        tests = f"{len(ex['tests'])}+{1 if ex['hidden'] else 0}"
        print(
            f"{active:2} {ex['id']:28} {ex['target_minutes']:>5}m {tests:>6} {runs:>5}  {ex['title']}"
            f"   [solved: {solved}]"
        )
    return 0


def cmd_active(args) -> int:
    if not args.id:
        state = app.load_state()
        print(state.get("active") or "No active exercise.")
        return 0
    if not app.load_exercise(args.id):
        return die(f"No exercise with id '{args.id}'.")
    app.set_active(args.id)
    print(f"Active: {args.id}")
    return 0


def cmd_remove(args) -> int:
    if not app.valid_id(args.id):
        return die("Invalid id.")
    ex = app.load_exercise(args.id)
    if not ex:
        return die(f"No exercise with id '{args.id}'.")
    if not args.yes:
        return die("Refusing to remove without --yes.")
    shutil_targets = [
        app.EXERCISES / args.id,
        app.attempt_dir(args.id),
        app.draft_path(args.id),
    ]

    for target in shutil_targets:
        if target.is_dir():
            app.remove_tree(target)
        elif target.exists():
            target.unlink(missing_ok=True)
    with app._STATE_LOCK:
        state = app.load_state()
        state.get("timer", {}).pop(args.id, None)
        state.get("solved", {}).pop(args.id, None)
        if state.get("active") == args.id:
            remaining = app.list_exercises()
            state["active"] = remaining[0]["id"] if remaining else None
        app.save_state(state)
    print(f"Removed: {args.id}")
    return 0


def cmd_reset_draft(args) -> int:
    ex = app.load_exercise(args.id)
    if not ex:
        return die(f"No exercise with id '{args.id}'.")
    if not args.yes:
        return die("Refusing to overwrite the draft without --yes.")
    app.write_text(app.draft_path(ex["id"]), ex["starter"])
    print(f"Draft reset to starter: {ex['id']}")
    return 0


def cmd_note(args) -> int:
    text = " ".join(args.text).strip()
    if not text and not sys.stdin.isatty():
        text = sys.stdin.read().strip()
    if not text:
        return die("Notes need some text.")
    app.ensure_dirs()
    stamp = app.now_local_label()
    with app.COACH_NOTES.open("a", encoding="utf-8", newline="\n") as f:
        if app.COACH_NOTES.stat().st_size == 0:
            f.write("# Coach notes\n\nPrivate working notes. Not shown in the workbench.\n")
        f.write(f"\n## {stamp}\n{text}\n")
    print(f"Noted at {stamp}.")
    return 0


def cmd_notes(args) -> int:
    text = app.read_text(app.COACH_NOTES, "").strip()
    print(text or "(no notes yet)")
    return 0


def cmd_show(args) -> int:
    ex = app.load_exercise(args.id)
    if not ex:
        return die(f"No exercise with id '{args.id}'.")
    attempts = attempts_for(ex["id"])
    if not attempts:
        print(f"{ex['title']}: no runs yet.")
        return 0
    attempt = None
    if args.attempt:
        attempt = next((a for a in attempts if a.get("id") == args.attempt), None)
        if attempt is None:
            return die("Attempt not found.")
    else:
        attempt = attempts[0]
    print(json.dumps(attempt, ensure_ascii=False, indent=2))
    return 0


def cmd_report(args) -> int:
    state = app.load_state()
    exercises = app.list_exercises()
    if args.id:
        exercises = [ex for ex in exercises if ex["id"] == args.id]
        if not exercises:
            return die(f"No exercise with id '{args.id}'.")
    if not exercises:
        print("No exercises assigned. Nothing to report.")
        notes = app.read_text(app.COACH_NOTES, "").strip()
        if notes:
            print("\n── Coach notes ─────────────────────────────")
            print(notes)
        return 0

    for ex in exercises:
        attempts = attempts_for(ex["id"])
        solved = state.get("solved", {}).get(ex["id"])
        print("═" * 72)
        print(f"{ex['title']}  ({ex['id']})")
        print(f"Focus: {ex['focus'] or '—'}   Target: {ex['target_minutes']} min")
        print(
            f"Tests: {len(ex['tests'])} visible + {1 if ex['hidden'] else 0} hidden"
            f"   Runs: {len(attempts)}   Active: {'yes' if state.get('active') == ex['id'] else 'no'}"
        )
        print(f"Solved: {solved or 'not yet'}")
        if not attempts:
            print("No attempts yet.")
            continue

        latest = attempts[0]
        total = latest.get("total") or 0
        passed = latest.get("passed") or 0
        print(
            f"\nLatest: {fmt_status(latest.get('status'))}  {passed}/{total}"
            f"  ·  run {latest.get('duration_ms', 0)} ms"
            f"  ·  timer {int(latest.get('elapsed_seconds') or 0)} s"
            f"  ·  diff +{latest.get('diffstat', {}).get('added', 0)}"
            f" −{latest.get('diffstat', {}).get('removed', 0)}"
        )
        print(f"At: {latest.get('created')}")

        for test in latest.get("tests") or []:
            name = "Hidden edge case" if test.get("hidden") else test.get("name")
            print(f"  [{fmt_status(test.get('status'))}] {name}")
            if test.get("status") != "passed":
                if test.get("error"):
                    first = str(test["error"]).strip().splitlines()[0]
                    print(f"      error: {first}")
                else:
                    print(f"      got:      {test.get('got')}")
                    print(f"      expected: {test.get('expected')}")

        if latest.get("stdout"):
            print("\n  stdout:")
            for line in str(latest["stdout"]).splitlines()[:30]:
                print(f"    {line}")

        if len(attempts) > 1:
            print("\n  Earlier runs:")
            for a in attempts[1:6]:
                print(
                    f"    {a.get('created')}  {fmt_status(a.get('status')):8}"
                    f"  {a.get('passed')}/{a.get('total')}"
                    f"  timer {int(a.get('elapsed_seconds') or 0)}s"
                    f"  +{a.get('diffstat', {}).get('added', 0)}"
                    f" −{a.get('diffstat', {}).get('removed', 0)}"
                )

        if args.diff and latest.get("diff"):
            print("\n  Latest change:")
            for line in str(latest["diff"]).splitlines()[:80]:
                print(f"    {line}")

        if args.code:
            print("\n  Latest code:")
            for i, line in enumerate(str(latest.get("code", "")).splitlines(), 1):
                print(f"    {i:>3}  {line}")

    notes = app.read_text(app.COACH_NOTES, "").strip()
    if notes and not args.id:
        print("\n" + "═" * 72)
        print("COACH NOTES")
        print(notes)
    return 0


def cmd_clear(args) -> int:
    if not args.yes:
        return die("Refusing to clear without --yes.")

    for path in (app.EXERCISES, app.ATTEMPTS, app.DRAFTS):
        if path.exists():
            app.remove_tree(path)
    if app.SCRATCH.exists():
        app.SCRATCH.unlink(missing_ok=True)
    app.ensure_dirs()
    state = app.default_state()
    app.save_state(state)
    if args.notes and app.COACH_NOTES.exists():
        app.COACH_NOTES.unlink()
    print("Cleared exercises, drafts, attempts and scratch. Notes kept." if not args.notes else "Cleared everything, including notes.")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wb.py",
        description="Coach-side tools for the personal Python workbench.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    add = sub.add_parser("add", help="validate and assign one exercise from a JSON file")
    add.add_argument("file", help="path to the exercise JSON, or - for stdin")
    add.add_argument("--activate", action="store_true", help="make it the open exercise")
    add.set_defaults(func=cmd_add)

    check = sub.add_parser("check", help="validate an exercise file without assigning it")
    check.add_argument("file")
    check.set_defaults(func=cmd_check)

    ls = sub.add_parser("list", help="list assigned exercises")
    ls.set_defaults(func=cmd_list)

    active = sub.add_parser("active", help="show or set the open exercise")
    active.add_argument("id", nargs="?")
    active.set_defaults(func=cmd_active)

    remove = sub.add_parser("remove", help="delete an exercise and its history")
    remove.add_argument("id")
    remove.add_argument("--yes", action="store_true")
    remove.set_defaults(func=cmd_remove)

    reset = sub.add_parser("reset-draft", help="put the starter code back into the draft")
    reset.add_argument("id")
    reset.add_argument("--yes", action="store_true")
    reset.set_defaults(func=cmd_reset_draft)

    note = sub.add_parser("note", help="append a private coaching note")
    note.add_argument("text", nargs="*")
    note.set_defaults(func=cmd_note)

    notes = sub.add_parser("notes", help="print the private coaching notes")
    notes.set_defaults(func=cmd_notes)

    show = sub.add_parser("show", help="print one full attempt record (including hidden test detail)")
    show.add_argument("id")
    show.add_argument("attempt", nargs="?")
    show.set_defaults(func=cmd_show)

    report = sub.add_parser("report", help="summarise progress and recent attempts")
    report.add_argument("id", nargs="?")
    report.add_argument("--code", action="store_true", help="include the latest code")
    report.add_argument("--diff", action="store_true", help="include the latest change")
    report.set_defaults(func=cmd_report)

    clear = sub.add_parser("clear", help="remove all exercises, drafts and attempts")
    clear.add_argument("--yes", action="store_true")
    clear.add_argument("--notes", action="store_true", help="also delete coach notes")
    clear.set_defaults(func=cmd_clear)

    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args) or 0)
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
