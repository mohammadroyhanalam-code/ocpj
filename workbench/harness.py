#!/usr/bin/env python3
"""
Child-process test harness for the practice workbench.

Run by app.py as:  python -I harness.py <payload.json> <result.json>

The payload names the user's solution file, a mode ("tests" or "script"),
and the test cases. The result is written to a separate JSON file so that
anything the user's code prints cannot corrupt it.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import math
import runpy
import sys
import time
import traceback
from pathlib import Path

OUTPUT_LIMIT = 20_000
REPR_LIMIT = 2_000
ERROR_LIMIT = 6_000


class Capped(io.TextIOBase):
    """A write-only stream that keeps at most `limit` characters."""

    def __init__(self, limit: int = OUTPUT_LIMIT):
        self.limit = limit
        self.parts: list[str] = []
        self.size = 0
        self.truncated = False

    def write(self, text):
        if not isinstance(text, str):
            text = str(text)
        if self.size < self.limit:
            room = self.limit - self.size
            chunk = text[:room]
            self.parts.append(chunk)
            self.size += len(chunk)
            if len(chunk) < len(text):
                self.truncated = True
        else:
            self.truncated = True
        return len(text)

    def flush(self):
        pass

    def getvalue(self) -> str:
        text = "".join(self.parts)
        if self.truncated:
            text += "\n… output truncated"
        return text


def safe_repr(value) -> str:
    try:
        text = repr(value)
    except BaseException:
        text = f"<unrepresentable {type(value).__name__}>"
    if len(text) > REPR_LIMIT:
        text = text[:REPR_LIMIT] + "…"
    return text


def equal(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        try:
            if math.isnan(a) and math.isnan(b):
                return True
        except (TypeError, ValueError):
            pass
        return math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-12)
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        if type(a) is not type(b) or len(a) != len(b):
            return False
        return all(equal(x, y) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys():
            return False
        return all(equal(a[k], b[k]) for k in a)
    if isinstance(a, set) and isinstance(b, set):
        return a == b
    try:
        return bool(a == b)
    except BaseException:
        return False


def describe_exc(exc: BaseException) -> str:
    try:
        text = "".join(traceback.format_exception_only(type(exc), exc)).strip()
    except BaseException:
        text = type(exc).__name__
    return text[:ERROR_LIMIT]


def solution_frame(exc: BaseException, solution: Path) -> tuple[int | None, str | None]:
    """Deepest line of the user's solution that appears in the traceback."""
    line = None
    snippet = None
    try:
        target = solution.resolve()
        for frame in traceback.extract_tb(exc.__traceback__):
            try:
                same = Path(frame.filename).resolve() == target
            except OSError:
                same = frame.filename == str(solution)
            if same:
                line = frame.lineno
                snippet = (frame.line or "").strip()
    except BaseException:
        pass
    return line, snippet


def import_solution(path: Path):
    spec = importlib.util.spec_from_file_location("solution", str(path))
    if spec is None or spec.loader is None:
        raise ImportError("Could not load the solution file.")
    module = importlib.util.module_from_spec(spec)
    sys.modules["solution"] = module
    spec.loader.exec_module(module)
    return module


def run_tests(payload: dict, capture: Capped) -> dict:
    solution = Path(payload["solution"])
    tests = payload.get("tests") or []
    result = {"tests": [], "stdout": ""}

    try:
        with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
            module = import_solution(solution)
    except BaseException as exc:
        detail = traceback.format_exc(limit=12)[-ERROR_LIMIT:]
        line, snippet = solution_frame(exc, solution)
        for case in tests:
            entry = {
                "name": case.get("name") or "case",
                "hidden": bool(case.get("hidden")),
                "status": "error",
                "error": detail,
            }
            if line:
                entry["line"] = line
                entry["snippet"] = snippet
            result["tests"].append(entry)
        result["status"] = "error"
        result["error"] = detail
        result["stdout"] = capture.getvalue()
        return result

    namespace = vars(module)
    all_passed = True
    any_error = False

    for case in tests:
        name = case.get("name") or "case"
        entry = {
            "name": name,
            "hidden": bool(case.get("hidden")),
            "expr": case.get("expr", ""),
            "expect": case.get("expect", ""),
            "status": "passed",
        }
        try:
            with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
                got = eval(case["expr"], namespace)
                expected = eval(case["expect"], namespace)
            entry["got"] = safe_repr(got)
            entry["expected"] = safe_repr(expected)
            if equal(got, expected):
                entry["status"] = "passed"
            else:
                entry["status"] = "failed"
                all_passed = False
        except BaseException as exc:
            entry["status"] = "error"
            entry["error"] = describe_exc(exc)
            line, snippet = solution_frame(exc, solution)
            if line:
                entry["line"] = line
                entry["snippet"] = snippet
            any_error = True
            all_passed = False
        result["tests"].append(entry)

    result["status"] = "error" if any_error else ("passed" if all_passed else "failed")
    result["stdout"] = capture.getvalue()
    return result


def run_script(payload: dict, capture: Capped) -> dict:
    solution = Path(payload["solution"])
    result = {"tests": [], "stdout": "", "output": ""}
    try:
        with contextlib.redirect_stdout(capture), contextlib.redirect_stderr(capture):
            try:
                runpy.run_path(str(solution), run_name="__main__")
                result["status"] = "ok"
            except SystemExit as exc:
                if exc.code in (0, None):
                    result["status"] = "ok"
                else:
                    result["status"] = "error"
                    result["error"] = f"SystemExit: {exc.code}"
    except BaseException:
        result["status"] = "error"
        result["error"] = traceback.format_exc(limit=12)[-ERROR_LIMIT:]

    result["stdout"] = capture.getvalue()
    result["output"] = capture.getvalue()
    if result.get("error"):
        result["output"] = (result["output"] + "\n" + result["error"]).strip()
    return result


def main() -> int:
    if len(sys.argv) < 3:
        return 2
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    result_path = Path(sys.argv[2])
    capture = Capped()
    started = time.perf_counter()

    try:
        if payload.get("mode") == "script":
            result = run_script(payload, capture)
        else:
            result = run_tests(payload, capture)
    except BaseException:
        result = {
            "status": "crashed",
            "tests": [],
            "stdout": capture.getvalue(),
            "error": traceback.format_exc(limit=12)[-ERROR_LIMIT:],
        }

    result["duration_ms"] = int((time.perf_counter() - started) * 1000)
    result_path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
