#!/usr/bin/env python3
"""
Personal Python practice workbench.

A tiny, local-only server. Standard library only.
Run:  python app.py
Open: http://127.0.0.1:8765
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# ── Paths ─────────────────────────────────────────────────────────────────────

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
EXERCISES = ROOT / "exercises"
DATA = ROOT / "data"
DRAFTS = DATA / "drafts"
ATTEMPTS = DATA / "attempts"
RUNTIME = DATA / "runtime"
STATE_PATH = DATA / "state.json"
COACH_NOTES = DATA / "coach-notes.md"
SCRATCH = DATA / "scratch.py"
SERVER_INFO = DATA / "server.json"
HARNESS = ROOT / "harness.py"

ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
MAX_BODY = 2 * 1024 * 1024
MAX_CODE = 500_000

DEFAULT_LIMIT = 8
MAX_LIMIT = 60

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# ── Small helpers ─────────────────────────────────────────────────────────────


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def now_local_label() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def ensure_dirs() -> None:
    for d in (EXERCISES, DATA, DRAFTS, ATTEMPTS, RUNTIME):
        d.mkdir(parents=True, exist_ok=True)


def read_json(path: Path, default=None):
    try:
        with path.open("r", encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return default


def write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{uuid.uuid4().hex[:6]}")
    with tmp.open("w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)


def write_json(path: Path, data) -> None:
    write_text(path, json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def read_text(path: Path, default: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (FileNotFoundError, OSError):
        return default


def valid_id(value) -> bool:
    return isinstance(value, str) and bool(ID_RE.match(value))


# ── Rank, streak and plain-English diagnostics ───────────────────────────────

RANKS = [
    (15, "OVERSEER"),
    (10, "COMMANDER"),
    (6, "TACTICIAN"),
    (3, "SPECIALIST"),
    (1, "OPERATIVE"),
    (0, "RECRUIT"),
]


def rank_for(solved: int) -> str:
    for threshold, name in RANKS:
        if solved >= threshold:
            return name
    return "RECRUIT"


def find_solution_line(error_text: str, code: str) -> tuple[int | None, str | None]:
    """Best-effort line number from a traceback that points into solution.py."""
    line_no = None
    for text in (error_text or "").splitlines():
        match = re.search(r'File "[^"]*solution\.py", line (\d+)', text)
        if match:
            line_no = int(match.group(1))
    snippet = None
    if line_no:
        code_lines = (code or "").splitlines()
        if 1 <= line_no <= len(code_lines):
            snippet = code_lines[line_no - 1].strip()
    return line_no, snippet


def diagnose_error(exc_text: str, line: int | None, snippet: str | None) -> dict:
    """Translate an exception into a short plain-English diagnostic."""
    text = (exc_text or "").strip()
    lines = [item for item in text.splitlines() if item.strip()] if text else []
    first = lines[-1].strip() if lines else "Error"
    exc_type = first.split(":", 1)[0].strip()
    message = first.split(":", 1)[1].strip() if ":" in first else ""

    status = "FAILED"
    if exc_type in ("SyntaxError", "IndentationError", "TabError"):
        status = "SYNTAX ERROR"

    diagnostic = f"Your code raised `{first}` while the tests were running."
    next_step = "Read the line above: it is the first place the code diverged from your plan."

    if exc_type == "NameError":
        match = re.search(r"name '([^']+)' is not defined", message)
        name = match.group(1) if match else "a name"
        diagnostic = (
            f"`{name}` is used before it exists. Python has not seen a variable, "
            f"function or method called `{name}` at that point."
        )
        next_step = f"Check the spelling of `{name}`, or define it earlier."
    elif exc_type in ("IndentationError", "TabError"):
        diagnostic = (
            "The indentation does not match the blocks Python expects. The body of a "
            "loop, `if` or function must be indented one level deeper than its header."
        )
        next_step = "Look at the line just above the flagged one: does the block under the last `:` line up?"
    elif exc_type == "SyntaxError":
        diagnostic = "Python could not even parse the file, so nothing ran."
        if "expected ':'" in message:
            next_step = "A `:` is missing at the end of the line above - every `if`, `for`, `while`, `def` and `else` needs one."
        elif "never closed" in message:
            next_step = "A bracket `(`, `[` or `{` is opened and never closed - count them on that line."
        elif "unterminated string" in message:
            next_step = "A quote is missing its pair - check the string on that line."
        elif "outside function" in message:
            next_step = "`return` only works inside a `def` - fix the indentation so it sits inside the function."
        else:
            next_step = "Often the real mistake is on the line above (a missing `:`, `)`, quote or comma)."
    elif exc_type == "TypeError":
        if "not iterable" in message:
            diagnostic = (
                "You handed a single value (like a number) to something that expects a "
                "collection - e.g. `result += n` on a list, or `for x in 5`."
            )
            next_step = "Check what the thing after `in` (or `+=`) actually holds: a list, or one item?"
        elif "unsupported operand" in message:
            diagnostic = "You mixed two types in one operation - e.g. adding a number to a string."
            next_step = "Convert first (`str(n)` / `int(text)`) and check the types on both sides."
        elif "required positional argument" in message:
            diagnostic = "A function was called without all the arguments it needs."
            next_step = "Compare the `def` line with the call: how many parameters, how many did you pass?"
        elif "NoneType" in message and "subscriptable" in message:
            diagnostic = "Something is None here - usually a function forgot to `return`, so you got None back."
            next_step = "Check that every path through the function returns the value you expect."
        elif "not callable" in message:
            diagnostic = "You tried to call something that is not a function - e.g. `nums()` instead of `nums[0]`."
            next_step = "Check for `()` where you meant `[]`, or a variable shadowing a function name."
        else:
            diagnostic = f"A value had the wrong type for the operation: {message}."
            next_step = "Print the value and its type just before the failing line."
    elif exc_type == "AttributeError":
        diagnostic = f"The object does not have that attribute or method: {message}."
        next_step = "Check the spelling (e.g. `append`, `add`, `get`) and that the object is the type you think it is."
    elif exc_type == "IndexError":
        diagnostic = "You asked for a position that does not exist in the sequence."
        next_step = "Valid indexes are 0..len-1. Check the index when the list is empty or short."
    elif exc_type == "KeyError":
        diagnostic = "That key is not in the dictionary yet, and reading it raised an error."
        next_step = "Guard with `if key in d:` or use `d.get(key, default)`."
    elif exc_type == "ZeroDivisionError":
        diagnostic = "Something was divided by zero."
        next_step = "Check the denominator - it can be 0 for empty input or a filtered list."
    elif exc_type == "UnboundLocalError":
        diagnostic = (
            "A variable is read before it has a value on this path - often it is only "
            "assigned inside a loop or an `if` that never ran."
        )
        next_step = "Give it an initial value before the loop/if, or check the branch that was supposed to set it."
    elif exc_type == "ValueError":
        diagnostic = f"A function got a value it could not use: {message}."
        next_step = "Check the value you passed and whether it has the type/format the function expects."

    return {
        "status": status,
        "exception": first,
        "line": line,
        "snippet": snippet,
        "diagnostic": diagnostic,
        "next_step": next_step,
    }


def diagnose_mismatch(case: dict) -> dict:
    expected = case.get("expected") or case.get("expect") or "?"
    return {
        "status": "LOGIC MISMATCH",
        "exception": "",
        "line": None,
        "snippet": None,
        "diagnostic": (
            f"For `{case.get('expr', '')}` your code returned {case.get('got', '?')} "
            f"but the expected result is {expected}."
        ),
        "next_step": "Trace that input by hand: what does each variable hold after each loop pass?",
    }


def remove_tree(path: Path) -> None:
    """Delete a directory, retrying around transient Windows file locks."""

    def retry(func, target, _exc):
        try:
            os.chmod(target, 0o700)
            func(target)
        except OSError:
            pass

    for attempt in range(4):
        if not path.exists():
            return
        shutil.rmtree(path, onerror=retry)
        if not path.exists():
            return
        time.sleep(0.15 * (attempt + 1))



# ── State ─────────────────────────────────────────────────────────────────────

_STATE_LOCK = threading.Lock()


def default_state() -> dict:
    return {"active": None, "timer": {}, "solved": {}, "streak": 0, "updated": now_iso()}


def load_state() -> dict:
    raw = read_json(STATE_PATH, None)
    if not isinstance(raw, dict):
        return default_state()
    state = default_state()
    state.update(raw)
    if not isinstance(state.get("timer"), dict):
        state["timer"] = {}
    if not isinstance(state.get("solved"), dict):
        state["solved"] = {}
    try:
        state["streak"] = int(state.get("streak") or 0)
    except (TypeError, ValueError):
        state["streak"] = 0
    return state


def save_state(state: dict) -> None:
    state["updated"] = now_iso()
    write_json(STATE_PATH, state)


def set_active(ex_id: str | None) -> None:
    with _STATE_LOCK:
        state = load_state()
        state["active"] = ex_id
        save_state(state)


# ── Exercises ─────────────────────────────────────────────────────────────────


def normalize_exercise(raw: dict) -> dict:
    def clean_tests(value) -> list[dict]:
        out = []
        if not isinstance(value, list):
            return out
        for i, case in enumerate(value):
            if not isinstance(case, dict):
                continue
            out.append(
                {
                    "name": str(case.get("name") or f"case {i + 1}"),
                    "expr": str(case.get("expr") or ""),
                    "expect": str(case.get("expect") or ""),
                }
            )
        return out

    hidden = raw.get("hidden")
    if isinstance(hidden, dict) and hidden.get("expr") and hidden.get("expect"):
        hidden = {
            "name": str(hidden.get("name") or "Hidden edge case"),
            "expr": str(hidden["expr"]),
            "expect": str(hidden["expect"]),
        }
    else:
        hidden = None

    try:
        target = int(raw.get("target_minutes") or 10)
    except (TypeError, ValueError):
        target = 10
    try:
        limit = int(raw.get("time_limit_seconds") or DEFAULT_LIMIT)
    except (TypeError, ValueError):
        limit = DEFAULT_LIMIT
    try:
        mode = int(raw.get("mode") or 1)
    except (TypeError, ValueError):
        mode = 1
    mode = max(1, min(3, mode))
    try:
        tier = int(raw.get("tier") or 0)
    except (TypeError, ValueError):
        tier = 0
    tier = max(0, min(4, tier))

    video = raw.get("video")
    if isinstance(video, dict) and video.get("url"):
        video = {
            "title": str(video.get("title") or "Intel briefing").strip(),
            "url": str(video["url"]).strip(),
            "fallback": str(video.get("fallback") or video["url"]).strip(),
        }
    else:
        video = None

    return {
        "id": str(raw.get("id") or "").strip(),
        "title": str(raw.get("title") or raw.get("id") or "Untitled exercise").strip(),
        "focus": str(raw.get("focus") or "").strip(),
        "mode": mode,
        "tier": tier,
        "target_minutes": max(1, min(180, target)),
        "time_limit_seconds": max(1, min(MAX_LIMIT, limit)),
        "prompt": str(raw.get("prompt") or "").strip(),
        "starter": str(raw.get("starter") or ""),
        "hint": str(raw.get("hint") or "").strip(),
        "notes": str(raw.get("notes") or "").strip(),
        "video": video,
        "drill": str(raw.get("drill") or "").strip(),
        "tests": clean_tests(raw.get("tests")),
        "hidden": hidden,
        "solution": str(raw.get("solution") or ""),
        "assigned": str(raw.get("assigned") or now_iso()),
    }


def validate_exercise(ex: dict) -> list[str]:
    errors: list[str] = []
    if not valid_id(ex["id"]):
        errors.append("id must be lowercase letters, digits and dashes (e.g. 'two-sum-pair').")
    if not ex["prompt"]:
        errors.append("prompt is required.")
    if not ex["title"]:
        errors.append("title is required.")
    if not (1 <= int(ex["target_minutes"]) <= 180):
        errors.append("target_minutes must be between 1 and 180.")
    if not (1 <= int(ex["mode"]) <= 3):
        errors.append("mode must be 1, 2 or 3.")
    if len(ex["tests"]) < 1:
        errors.append("at least one visible test is required.")
    if ex["hidden"] is None:
        errors.append("one hidden edge case is required.")

    for label, source, mode in [
        ("starter", ex["starter"], "exec"),
        ("solution", ex["solution"], "exec"),
    ]:
        if not source:
            continue
        if label == "starter" and "___" in source:
            # Fill-in-the-blank starters are intentionally not valid Python yet.
            continue
        try:
            compile(source, f"<{label}>", mode)
        except SyntaxError as exc:
            errors.append(f"{label} has a syntax error on line {exc.lineno}: {exc.msg}")

    for group, label in ((ex["tests"], "visible test"), ([ex["hidden"]] if ex["hidden"] else [], "hidden test")):
        for i, case in enumerate(group, 1):
            for field in ("expr", "expect"):
                try:
                    compile(case[field], f"<{label} {i} {field}>", "eval")
                except SyntaxError as exc:
                    errors.append(f"{label} {i} '{case['name']}' has a bad {field}: {exc.msg}")

    return errors


def exercise_dirs() -> list[Path]:
    if not EXERCISES.exists():
        return []
    return sorted(p for p in EXERCISES.iterdir() if p.is_dir() and (p / "exercise.json").exists())


def load_exercise(ex_id: str) -> dict | None:
    if not valid_id(ex_id):
        return None
    path = EXERCISES / ex_id / "exercise.json"
    raw = read_json(path, None)
    if not isinstance(raw, dict):
        return None
    return normalize_exercise(raw)


def list_exercises() -> list[dict]:
    out = []
    for d in exercise_dirs():
        ex = load_exercise(d.name)
        if ex and not validate_exercise(ex):
            out.append(ex)
    out.sort(key=lambda e: (e.get("assigned") or "", e["id"]))
    return out


def exercise_path(ex_id: str) -> Path:
    return EXERCISES / ex_id / "exercise.json"


def draft_path(ex_id: str) -> Path:
    return DRAFTS / f"{ex_id}.py"


def read_draft(ex: dict) -> str:
    path = draft_path(ex["id"])
    if path.exists():
        return read_text(path, ex["starter"])
    return ex["starter"]


def write_draft(ex_id: str, code: str) -> None:
    write_text(draft_path(ex_id), code)


def resolve_active(state: dict, exercises: list[dict]) -> dict | None:
    by_id = {e["id"]: e for e in exercises}
    active = by_id.get(state.get("active"))
    if active is None and exercises:
        active = exercises[0]
        state["active"] = active["id"]
        with _STATE_LOCK:
            save_state(state)
    if active is None and state.get("active") is not None:
        state["active"] = None
        with _STATE_LOCK:
            save_state(state)
    return active


# ── Attempts ──────────────────────────────────────────────────────────────────


def attempt_dir(ex_id: str) -> Path:
    return ATTEMPTS / ex_id


def attempt_files(ex_id: str) -> list[Path]:
    if not valid_id(ex_id):
        return []
    return sorted(attempt_dir(ex_id).glob("*.json"), reverse=True)


def list_attempts(ex_id: str) -> list[dict]:
    out = []
    for path in attempt_files(ex_id):
        data = read_json(path, None)
        if isinstance(data, dict):
            out.append(data)
    return out


def latest_attempt(ex_id: str) -> dict | None:
    files = attempt_files(ex_id)
    if not files:
        return None
    data = read_json(files[0], None)
    return data if isinstance(data, dict) else None


def attempt_summary(a: dict) -> dict:
    tests = a.get("tests") or []
    total = int(a.get("total") or len(tests))
    passed = int(a.get("passed") or sum(1 for t in tests if t.get("status") == "passed"))
    hidden = next((t for t in tests if t.get("hidden")), None)
    return {
        "id": a.get("id"),
        "created": a.get("created"),
        "status": a.get("status"),
        "passed": passed,
        "total": total,
        "duration_ms": a.get("duration_ms", 0),
        "elapsed_seconds": a.get("elapsed_seconds", 0),
        "diffstat": a.get("diffstat") or {"added": 0, "removed": 0},
        "code_lines": len((a.get("code") or "").splitlines()),
        "hidden_status": hidden.get("status") if hidden else None,
    }


def public_test(t: dict) -> dict:
    if t.get("hidden"):
        return {"name": "Hidden edge case", "hidden": True, "status": t.get("status", "pending")}
    out = {
        "name": t.get("name", "case"),
        "hidden": False,
        "status": t.get("status", "pending"),
    }
    for key in ("expr", "expect", "got", "expected", "error", "line", "snippet", "diagnostic"):
        if t.get(key) is not None:
            out[key] = t[key]
    return out


def public_attempt(a: dict) -> dict:
    out = {
        "id": a.get("id"),
        "exercise": a.get("exercise"),
        "created": a.get("created"),
        "status": a.get("status"),
        "passed": a.get("passed"),
        "total": a.get("total"),
        "duration_ms": a.get("duration_ms"),
        "elapsed_seconds": a.get("elapsed_seconds"),
        "limit_seconds": a.get("limit_seconds"),
        "diffstat": a.get("diffstat") or {"added": 0, "removed": 0},
        "diff": a.get("diff") or "",
        "stdout": a.get("stdout") or "",
        "code": a.get("code") or "",
        "tests": [public_test(t) for t in (a.get("tests") or [])],
    }
    return out


def make_diff(old: str, new: str) -> tuple[str, dict]:
    a = (old or "").splitlines()
    b = (new or "").splitlines()
    diff = list(
        difflib.unified_diff(a, b, fromfile="previous", tofile="this run", lineterm="", n=2)
    )
    text = "\n".join(diff)
    added = sum(1 for line in diff if line.startswith("+") and not line.startswith("+++"))
    removed = sum(1 for line in diff if line.startswith("-") and not line.startswith("---"))
    if len(text) > 12000:
        text = text[:12000] + "\n… diff truncated"
    return text, {"added": added, "removed": removed}


# ── Runner ────────────────────────────────────────────────────────────────────

_ONE_RUN = threading.Lock()
_ACTIVE_LOCK = threading.Lock()
_ACTIVE: dict = {"proc": None, "run_id": None, "stop": False}


def kill_tree(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                timeout=5,
            )
        else:
            os.killpg(os.getpgid(proc.pid), 9)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def execute(code: str, tests: list[dict], limit: int, mode: str = "tests") -> dict:
    """Run user code in an isolated child process. Returns a result dict."""
    RUNTIME.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="run-", dir=str(RUNTIME)))
    started = time.perf_counter()
    proc = None
    timed_out = False
    result = None
    stderr = ""
    try:
        solution = tmp / "solution.py"
        payload_path = tmp / "payload.json"
        result_path = tmp / "result.json"
        solution.write_text(code, encoding="utf-8", newline="\n")
        payload = {"mode": mode, "solution": str(solution), "tests": tests}
        payload_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        shutil.copyfile(HARNESS, tmp / "harness.py")

        cmd = [
            sys.executable,
            "-I",
            "-u",
            str(tmp / "harness.py"),
            str(payload_path),
            str(result_path),
        ]
        env = dict(os.environ)
        env["PYTHONIOENCODING"] = "utf-8"
        proc = subprocess.Popen(
            cmd,
            cwd=str(tmp),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            env=env,
            creationflags=CREATE_NO_WINDOW,
        )
        with _ACTIVE_LOCK:
            _ACTIVE.update(proc=proc, run_id=uuid.uuid4().hex, stop=False)

        try:
            _, stderr_bytes = proc.communicate(timeout=limit)
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_tree(proc)
            try:
                _, stderr_bytes = proc.communicate(timeout=4)
            except Exception:
                stderr_bytes = b""
        stderr = (stderr_bytes or b"").decode("utf-8", "replace")[-8000:]

        with _ACTIVE_LOCK:
            stopped = bool(_ACTIVE.get("stop"))
            _ACTIVE.update(proc=None, run_id=None, stop=False)

        duration_ms = int((time.perf_counter() - started) * 1000)
        result = read_json(result_path, None)
        if not isinstance(result, dict):
            result = {"tests": [], "stdout": ""}

        if stopped:
            status = "stopped"
        elif timed_out:
            status = "timeout"
        elif not result.get("status"):
            status = "crashed"
            result["error"] = stderr or "The runner stopped unexpectedly."
        else:
            status = result.get("status") or "error"

        result["status"] = status
        if status in ("timeout", "stopped", "crashed"):
            result["tests"] = []
            result.setdefault("stdout", "")
        result["duration_ms"] = duration_ms
        result["limit_seconds"] = limit
        result.setdefault("tests", [])
        result.setdefault("stdout", "")
        return result
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE.update(proc=None, run_id=None, stop=False)
        remove_tree(tmp)


# ── HTTP handler ──────────────────────────────────────────────────────────────

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/editor.js": ("editor.js", "text/javascript; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "Workbench/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    # ── plumbing ──────────────────────────────────────────────────────────────

    def send_bytes(self, body: bytes, content_type: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; font-src 'self'; connect-src 'self'; "
            "frame-src https://www.youtube-nocookie.com https://www.youtube.com; "
            "form-action 'none'; base-uri 'none'",
        )
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json(self, data, status: int = 200) -> None:
        self.send_bytes(
            json.dumps(data, ensure_ascii=False).encode("utf-8"),
            "application/json; charset=utf-8",
            status,
        )

    def fail(self, message: str, status: int = 400) -> None:
        self.send_json({"error": message}, status)

    def body_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > MAX_BODY:
            raise ValueError("Request is too large.")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            raise ValueError("Invalid JSON.")
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object.")
        return data

    def same_origin(self) -> bool:
        if self.headers.get("X-Workbench") != "1":
            return False
        origin = self.headers.get("Origin")
        if not origin:
            return True
        host = self.headers.get("Host") or ""
        return origin in (f"http://{host}", f"https://{host}") or origin in (
            "http://127.0.0.1:" + str(self.server.server_address[1]),
            "http://localhost:" + str(self.server.server_address[1]),
        )

    def static(self, path: str) -> None:
        entry = STATIC.get(path)
        if not entry:
            self.fail("Not found.", 404)
            return
        name, content_type = entry
        try:
            body = (WEB / name).read_bytes()
        except OSError:
            self.fail("Missing app file.", 500)
            return
        self.send_bytes(body, content_type)

    def get_exercise_or_404(self, ex_id: str | None) -> dict | None:
        if not ex_id:
            state = load_state()
            active = resolve_active(state, list_exercises())
            return active
        ex = load_exercise(ex_id)
        if not ex:
            self.fail("Exercise not found.", 404)
            return None
        return ex

    # ── GET ───────────────────────────────────────────────────────────────────

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)

        try:
            if path == "/api/health":
                self.send_json({"ok": True, "python": sys.version.split()[0]})
                return

            if path == "/api/state":
                self.api_state()
                return

            if path == "/api/exercise":
                ex_id = (qs.get("id") or [None])[0]
                self.api_exercise(ex_id)
                return

            if path == "/api/history":
                self.api_history((qs.get("id") or [None])[0])
                return

            if path == "/api/attempt":
                self.api_attempt((qs.get("id") or [None])[0], (qs.get("attempt") or [None])[0])
                return

            if path.startswith("/api/"):
                self.fail("Unknown endpoint.", 404)
                return

            self.static(path)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # noqa: BLE001 - keep the server alive
            self.fail(f"Server error: {exc}", 500)

    def api_state(self) -> None:
        state = load_state()
        exercises = list_exercises()
        active = resolve_active(state, exercises)
        summaries = []
        for ex in exercises:
            attempts = attempt_files(ex["id"])
            summaries.append(
                {
                    "id": ex["id"],
                    "title": ex["title"],
                    "focus": ex["focus"],
                    "mode": ex["mode"],
                    "tier": ex["tier"],
                    "target_minutes": ex["target_minutes"],
                    "visible_tests": len(ex["tests"]),
                    "has_hidden": bool(ex["hidden"]),
                    "solved": ex["id"] in state.get("solved", {}),
                    "attempts": len(attempts),
                    "assigned": ex["assigned"],
                }
            )
        self.send_json(
            {
                "active": active["id"] if active else None,
                "exercises": summaries,
                "scratch": read_text(SCRATCH, ""),
                "python": sys.version.split()[0],
                "now": now_iso(),
                "rank": rank_for(len(state.get("solved", {}))),
                "streak": int(state.get("streak", 0) or 0),
                "solved_count": len(state.get("solved", {})),
                "total_count": len(exercises),
            }
        )

    def api_exercise(self, ex_id: str | None) -> None:
        ex = self.get_exercise_or_404(ex_id)
        if ex is None:
            return
        state = load_state()
        latest = latest_attempt(ex["id"])
        self.send_json(
            {
                "id": ex["id"],
                "title": ex["title"],
                "focus": ex["focus"],
                "mode": ex["mode"],
                "tier": ex["tier"],
                "target_minutes": ex["target_minutes"],
                "time_limit_seconds": ex["time_limit_seconds"],
                "prompt": ex["prompt"],
                "starter": ex["starter"],
                "hint": ex["hint"],
                "notes": ex["notes"],
                "video": ex["video"],
                "drill": ex["drill"],
                "tests": ex["tests"],
                "has_hidden": bool(ex["hidden"]),
                "code": read_draft(ex),
                "elapsed_seconds": int(state.get("timer", {}).get(ex["id"], 0) or 0),
                "solved": ex["id"] in state.get("solved", {}),
                "attempts": len(attempt_files(ex["id"])),
                "last_run": attempt_summary(latest) if latest else None,
            }
        )

    def api_history(self, ex_id: str | None) -> None:
        if not ex_id or not valid_id(ex_id):
            self.fail("A valid exercise id is required.", 400)
            return
        ex = load_exercise(ex_id)
        if not ex:
            self.fail("Exercise not found.", 404)
            return
        attempts = list_attempts(ex_id)
        self.send_json(
            {
                "exercise": ex["id"],
                "count": len(attempts),
                "attempts": [attempt_summary(a) for a in attempts],
            }
        )

    def api_attempt(self, ex_id: str | None, attempt_id: str | None) -> None:
        if not ex_id or not valid_id(ex_id) or not attempt_id:
            self.fail("A valid attempt is required.", 400)
            return
        if not re.match(r"^[0-9A-Za-z_-]{1,80}$", attempt_id):
            self.fail("A valid attempt is required.", 400)
            return
        path = attempt_dir(ex_id) / f"{attempt_id}.json"
        data = read_json(path, None)
        if not isinstance(data, dict):
            self.fail("Attempt not found.", 404)
            return
        self.send_json(public_attempt(data))

    # ── POST ──────────────────────────────────────────────────────────────────

    def do_POST(self) -> None:
        if not self.same_origin():
            self.fail("Refused.", 403)
            return
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            data = self.body_json()
        except ValueError as exc:
            self.fail(str(exc), 400)
            return

        try:
            if path == "/api/save":
                self.api_save(data)
            elif path == "/api/run":
                self.api_run(data)
            elif path == "/api/stop":
                self.api_stop()
            elif path == "/api/timer":
                self.api_timer(data)
            elif path == "/api/active":
                self.api_active(data)
            elif path == "/api/scratch/save":
                self.api_scratch_save(data)
            elif path == "/api/scratch/run":
                self.api_scratch_run(data)
            else:
                self.fail("Unknown endpoint.", 404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # noqa: BLE001
            self.fail(f"Server error: {exc}", 500)

    def code_from(self, data: dict) -> str:
        code = data.get("code")
        if not isinstance(code, str):
            raise ValueError("code must be a string.")
        if len(code) > MAX_CODE:
            raise ValueError("Code is too large.")
        return code

    def api_save(self, data: dict) -> None:
        ex = self.get_exercise_or_404(data.get("id"))
        if ex is None:
            return
        code = self.code_from(data)
        write_draft(ex["id"], code)
        self.send_json({"saved": now_iso(), "bytes": len(code.encode("utf-8"))})

    def api_timer(self, data: dict) -> None:
        ex = self.get_exercise_or_404(data.get("id"))
        if ex is None:
            return
        try:
            seconds = int(float(data.get("seconds") or 0))
        except (TypeError, ValueError):
            seconds = 0
        seconds = max(0, min(7 * 24 * 3600, seconds))
        with _STATE_LOCK:
            state = load_state()
            state.setdefault("timer", {})[ex["id"]] = seconds
            save_state(state)
        self.send_json({"elapsed_seconds": seconds})

    def api_active(self, data: dict) -> None:
        ex_id = data.get("id")
        if not ex_id:
            set_active(None)
            self.send_json({"active": None})
            return
        ex = load_exercise(ex_id)
        if not ex:
            self.fail("Exercise not found.", 404)
            return
        set_active(ex_id)
        self.send_json({"active": ex_id})

    def api_scratch_save(self, data: dict) -> None:
        code = self.code_from(data)
        write_text(SCRATCH, code)
        self.send_json({"saved": now_iso(), "bytes": len(code.encode("utf-8"))})

    def api_scratch_run(self, data: dict) -> None:
        code = self.code_from(data)
        if not _ONE_RUN.acquire(blocking=False):
            self.fail("A run is already in progress. Stop it first.", 409)
            return
        try:
            write_text(SCRATCH, code)
            try:
                limit = int(data.get("limit_seconds") or DEFAULT_LIMIT)
            except (TypeError, ValueError):
                limit = DEFAULT_LIMIT
            limit = max(1, min(MAX_LIMIT, limit))
            result = execute(code, [], limit, mode="script")
            self.send_json(
                {
                    "status": result.get("status", "error"),
                    "output": result.get("output") or result.get("error") or result.get("stdout") or "",
                    "duration_ms": result.get("duration_ms", 0),
                    "limit_seconds": result.get("limit_seconds", limit),
                }
            )
        finally:
            _ONE_RUN.release()

    def api_stop(self) -> None:
        with _ACTIVE_LOCK:
            proc = _ACTIVE.get("proc")
            _ACTIVE["stop"] = True
        if proc is not None and proc.poll() is None:
            kill_tree(proc)
        self.send_json({"stopped": True})

    def api_run(self, data: dict) -> None:
        ex = self.get_exercise_or_404(data.get("id"))
        if ex is None:
            return
        try:
            code = self.code_from(data)
            elapsed = max(0, min(7 * 24 * 3600, int(float(data.get("elapsed_seconds") or 0))))
        except (TypeError, ValueError) as exc:
            self.fail(str(exc), 400)
            return

        if not _ONE_RUN.acquire(blocking=False):
            self.fail("A run is already in progress. Stop it first.", 409)
            return

        try:
            write_draft(ex["id"], code)
            previous = latest_attempt(ex["id"])
            old_code = previous.get("code", "") if previous else ex["starter"]
            diff, diffstat = make_diff(old_code, code)
            cases = [dict(t) for t in ex["tests"]]
            if ex["hidden"]:
                cases.append({**ex["hidden"], "hidden": True})

            result = execute(code, cases, ex["time_limit_seconds"], mode="tests")

            tests = result.get("tests") or []
            for t in tests:
                t["hidden"] = bool(t.get("hidden"))
                if t.get("status") == "error":
                    line, snippet = find_solution_line(t.get("error") or "", code)
                    if t.get("line"):
                        line = t["line"]
                    if t.get("snippet"):
                        snippet = t["snippet"]
                    t["line"] = line
                    t["snippet"] = snippet
                    t["diagnostic"] = diagnose_error(t.get("error") or "", line, snippet)
                elif t.get("status") == "failed":
                    t["diagnostic"] = diagnose_mismatch(t)
            if result.get("status") == "passed" and any(t.get("status") != "passed" for t in tests):
                result["status"] = "failed"
            if any(t.get("status") == "error" for t in tests):
                result["status"] = "error"

            passed = sum(1 for t in tests if t.get("status") == "passed")
            total = len(tests) if tests else len(cases)
            if result.get("status") in ("timeout", "stopped", "crashed"):
                passed = 0
                total = len(cases)

            created = now_iso()
            attempt_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex[:6]
            attempt = {
                "id": attempt_id,
                "exercise": ex["id"],
                "created": created,
                "status": result.get("status", "error"),
                "passed": passed,
                "total": total,
                "duration_ms": result.get("duration_ms", 0),
                "elapsed_seconds": elapsed,
                "limit_seconds": ex["time_limit_seconds"],
                "tests": tests,
                "stdout": result.get("stdout") or "",
                "code": code,
                "diff": diff,
                "diffstat": diffstat,
                "python": sys.version.split()[0],
            }
            write_json(attempt_dir(ex["id"]) / f"{attempt_id}.json", attempt)

            with _STATE_LOCK:
                state = load_state()
                state.setdefault("timer", {})[ex["id"]] = elapsed
                already_solved = ex["id"] in state.get("solved", {})
                streak = int(state.get("streak", 0) or 0)
                if attempt["status"] == "passed":
                    if not already_solved:
                        streak += 1
                    state.setdefault("solved", {}).setdefault(ex["id"], created)
                elif attempt["status"] in ("failed", "error"):
                    streak = 0
                state["streak"] = streak
                save_state(state)

            solved_count = len(state.get("solved", {}))

            self.send_json(
                {
                    "attempt": attempt_summary(attempt),
                    "status": attempt["status"],
                    "tests": [public_test(t) for t in tests],
                    "stdout": attempt["stdout"],
                    "duration_ms": attempt["duration_ms"],
                    "limit_seconds": attempt["limit_seconds"],
                    "solved": attempt["status"] == "passed"
                    or ex["id"] in state.get("solved", {}),
                    "rank": rank_for(solved_count),
                    "streak": int(state.get("streak", 0) or 0),
                    "solved_count": solved_count,
                    "saved": now_iso(),
                }
            )
        finally:
            _ONE_RUN.release()


# ── Main ──────────────────────────────────────────────────────────────────────


def main(argv=None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError, ValueError):
            pass
    ensure_dirs()
    if not HARNESS.exists():
        print(f"Missing runner file: {HARNESS}", file=sys.stderr)
        return 1

    parser = argparse.ArgumentParser(description="Local Python practice workbench")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open", action="store_true", help="open the workbench in a browser")
    args = parser.parse_args(argv)

    httpd = None
    port = args.port
    for candidate in range(args.port, args.port + 20):
        try:
            httpd = ThreadingHTTPServer(("127.0.0.1", candidate), Handler)
            port = candidate
            break
        except OSError:
            continue
    if httpd is None:
        print("Could not find a free local port.", file=sys.stderr)
        return 1
    httpd.daemon_threads = True

    url = f"http://127.0.0.1:{port}/"
    write_json(
        SERVER_INFO,
        {"url": url, "port": port, "pid": os.getpid(), "python": sys.version.split()[0], "started": now_iso()},
    )

    print()
    print("  Workbench is running")
    print(f"  {url}")
    print(f"  Python {sys.version.split()[0]}  ·  local only  ·  Ctrl+C to stop")
    print()

    if args.open:
        threading.Timer(0.7, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\n  Stopped.")
    finally:
        httpd.server_close()
        try:
            if read_json(SERVER_INFO, {}).get("pid") == os.getpid():
                SERVER_INFO.unlink(missing_ok=True)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
