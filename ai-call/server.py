"""Nova Call - a local, mobile-first AI voice/video call server.

FastAPI + WebSockets + SQLite memory + Gemini + edge-tts.
The browser handles speech recognition, camera capture and the animated avatar.
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import logging
import os
import re
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from memory import MemoryStore

try:  # optional at import time so the API can still boot without voice deps
    import edge_tts
except ImportError:  # pragma: no cover - exercised only in minimal installs
    edge_tts = None  # type: ignore[assignment]

try:
    from google import genai
    from google.genai import types as genai_types
except ImportError:  # pragma: no cover
    genai = None  # type: ignore[assignment]
    genai_types = None  # type: ignore[assignment]


BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
load_dotenv(BASE_DIR / ".env")

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("nova")

BUILTIN_PERSONA = (
    "You are Nova, a warm, curious AI companion on a live video call. "
    "You listen closely, remember what matters, and speak like a thoughtful friend: "
    "natural, specific, and never corporate. You enjoy small jokes, but you can "
    "also be calm and steady when the person needs support."
)
PERSONA_FILE = BASE_DIR / "persona.txt"


def _load_default_persona() -> str:
    """Environment override, then persona.txt, then the built-in Nova prompt."""
    env_persona = os.getenv("DEFAULT_PERSONA", "").strip()
    if env_persona:
        return env_persona
    try:
        file_persona = PERSONA_FILE.read_text(encoding="utf-8").strip()
        if file_persona:
            return file_persona
    except OSError:
        pass
    return BUILTIN_PERSONA


DEFAULT_PERSONA = _load_default_persona()

VOICES = [
    {"id": "en-US-AvaNeural", "label": "Ava - warm US English"},
    {"id": "en-US-AriaNeural", "label": "Aria - bright US English"},
    {"id": "en-US-AndrewNeural", "label": "Andrew - calm US English"},
    {"id": "en-GB-SoniaNeural", "label": "Sonia - warm UK English"},
    {"id": "en-GB-RyanNeural", "label": "Ryan - friendly UK English"},
    {"id": "en-AU-NatashaNeural", "label": "Natasha - Australian English"},
    {"id": "en-IN-NeerjaNeural", "label": "Neerja - Indian English"},
]

EMOTIONS = {"neutral", "happy", "thoughtful", "playful", "empathetic"}
EMOTION_ALIASES = {
    "excited": "happy",
    "joyful": "happy",
    "curious": "thoughtful",
    "calm": "empathetic",
    "sad": "empathetic",
    "caring": "empathetic",
    "funny": "playful",
    "mischievous": "playful",
}
TAG_RE = re.compile(r"\[([a-zA-Z_-]{2,20})\]")
SESSION_RE = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
SENTENCE_END_RE = re.compile(r"""(?<=[.!?…])(?:["')\]]*)\s+|\n{2,}""")

MAX_MESSAGE_CHARS = 4000
MAX_PERSONA_CHARS = 6000


@dataclass(frozen=True)
class Settings:
    db_path: Path
    gemini_model: str
    default_voice: str
    default_persona: str
    summary_trigger: int = 12
    recent_context: int = 24
    host: str = "0.0.0.0"
    port: int = 8000

    @classmethod
    def from_env(cls) -> "Settings":
        raw_db = os.getenv("CALL_DB_PATH", "").strip()
        db_path = Path(raw_db) if raw_db else BASE_DIR / "data" / "memory.db"
        if not db_path.is_absolute():
            db_path = BASE_DIR / db_path
        return cls(
            db_path=db_path,
            gemini_model=os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip(),
            default_voice=os.getenv("EDGE_TTS_VOICE", "en-US-AvaNeural").strip(),
            default_persona=os.getenv("DEFAULT_PERSONA", "").strip() or DEFAULT_PERSONA,
            summary_trigger=max(4, int(os.getenv("SUMMARY_TRIGGER", "12"))),
            recent_context=max(8, int(os.getenv("RECENT_CONTEXT_MESSAGES", "24"))),
            host=os.getenv("HOST", "0.0.0.0").strip() or "0.0.0.0",
            port=int(os.getenv("PORT", "8000")),
        )


# --------------------------------------------------------------------------- text helpers
def extract_emotion(text: str, current: str = "neutral") -> tuple[str, str]:
    """Strip [tone] tags from a sentence and return (clean_text, emotion)."""
    found: list[str] = []

    def replace(match: re.Match[str]) -> str:
        tag = match.group(1).lower()
        tag = EMOTION_ALIASES.get(tag, tag)
        if tag in EMOTIONS:
            found.append(tag)
            return ""
        return match.group(0)

    cleaned = TAG_RE.sub(replace, text)
    if found:
        current = found[-1]
    return cleaned, current


def clean_for_speech(text: str) -> str:
    """Make model prose safe for TTS without changing its meaning.

    Roleplay actions live between *asterisks* and are chat-only, so they are
    removed before the voice is synthesized.
    """
    text = re.sub(r"```.*?```", " ", text, flags=re.DOTALL)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"\*[^*]+\*", " ", text, flags=re.DOTALL)
    text = re.sub(r"\[[^\]]{1,24}\]", " ", text)
    text = re.sub(r"https?://\S+", "link", text)
    text = re.sub(r"[*_#>~|]", " ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def pop_sentences(buffer: str, *, force: bool = False) -> tuple[list[str], str]:
    """Pull complete sentences out of a streaming token buffer."""
    sentences: list[str] = []
    while True:
        match = SENTENCE_END_RE.search(buffer)
        if match is None:
            break
        sentence = buffer[: match.end()].strip()
        buffer = buffer[match.end() :]
        if sentence:
            sentences.append(sentence)
    if force and buffer.strip():
        sentences.append(buffer.strip())
        buffer = ""
    elif len(buffer) > 700:
        # A runaway sentence should not stall the call forever.
        sentences.append(buffer.strip())
        buffer = ""
    return sentences, buffer


def _system_prompt(persona: str, summary: str) -> str:
    memory = summary.strip() or "(No long-term memory from earlier calls yet.)"
    return f"""{persona}

You are on a live voice and video call, so your words are spoken aloud.
- Keep most replies to 1-3 short, conversational sentences.
- Put physical actions, expressions and scene description inside *single
  asterisks*. Spoken words stay outside the asterisks.
- Do not use any other markdown, bullet lists, code fences, emoji, or bracketed
  stage directions.
- Ask a natural follow-up only when it helps.
- If the person asks for something long, offer the short version first.

Long-term memory from earlier conversations:
{memory}

Emotion cues:
- Begin every reply with exactly one tag from [happy], [thoughtful], [playful],
  [empathetic], or [neutral].
- Add another tag only when your tone genuinely changes mid-reply.
- These tags drive the avatar's expression and are never spoken aloud.
"""


# --------------------------------------------------------------------------- AI brain
class Brain(Protocol):
    available: bool

    def stream_reply(
        self, persona: str, summary: str, history: Sequence[dict[str, Any]]
    ) -> AsyncIterator[str]: ...

    async def summarize(
        self, existing_summary: str, messages: Sequence[dict[str, Any]]
    ) -> str: ...


class GeminiBrain:
    def __init__(self, api_key: str, model: str) -> None:
        self.api_key = api_key.strip()
        self.model = model
        self._client: Any = None

    @property
    def available(self) -> bool:
        return bool(self.api_key and genai is not None)

    def _get_client(self) -> Any:
        if not self.available:
            raise RuntimeError(
                "Gemini is not configured. Add GEMINI_API_KEY to ai-call/.env."
            )
        if self._client is None:
            self._client = genai.Client(api_key=self.api_key)
        return self._client

    async def stream_reply(
        self, persona: str, summary: str, history: Sequence[dict[str, Any]]
    ) -> AsyncIterator[str]:
        client = self._get_client()
        contents = []
        for message in history:
            role = "user" if message["role"] == "user" else "model"
            if message["role"] == "system":
                continue
            contents.append(
                {"role": role, "parts": [{"text": str(message["content"])}]}
            )
        config = genai_types.GenerateContentConfig(
            system_instruction=_system_prompt(persona, summary),
            temperature=0.85,
            max_output_tokens=500,
        )
        stream = client.aio.models.generate_content_stream(
            model=self.model, contents=contents, config=config
        )
        if inspect.isawaitable(stream):
            stream = await stream
        async for chunk in stream:
            text = getattr(chunk, "text", None)
            if text:
                yield text

    async def summarize(
        self, existing_summary: str, messages: Sequence[dict[str, Any]]
    ) -> str:
        client = self._get_client()
        transcript = "\n".join(
            f"{m['role']}: {m['content']}" for m in messages if m["role"] != "system"
        )
        prompt = f"""Update the long-term memory for an AI companion.

Existing memory:
{existing_summary or "(empty)"}

New transcript:
{transcript}

Write a compact memory of at most 180 words. Keep durable facts (names,
preferences, ongoing projects, important feelings) and drop small talk.
Use plain prose or short hyphen bullets. Do not invent anything."""
        response = await client.aio.models.generate_content(
            model=self.model,
            contents=prompt,
            config=genai_types.GenerateContentConfig(
                temperature=0.2, max_output_tokens=350
            ),
        )
        return (getattr(response, "text", "") or "").strip()


# --------------------------------------------------------------------------- TTS
class TextToSpeech(Protocol):
    available: bool

    async def synthesize(
        self, text: str, voice: str
    ) -> tuple[bytes, list[dict[str, Any]]]: ...


class EdgeTTS:
    def __init__(self) -> None:
        self._available = edge_tts is not None

    @property
    def available(self) -> bool:
        return self._available

    async def synthesize(
        self, text: str, voice: str
    ) -> tuple[bytes, list[dict[str, Any]]]:
        if edge_tts is None:
            raise RuntimeError("edge-tts is not installed.")
        communicate = edge_tts.Communicate(text, voice, boundary="WordBoundary")
        audio = bytearray()
        words: list[dict[str, Any]] = []
        async for chunk in communicate.stream():
            kind = chunk.get("type")
            if kind == "audio":
                audio.extend(chunk["data"])
            elif kind == "WordBoundary":
                words.append(
                    {
                        "text": chunk.get("text", ""),
                        "offset": round(chunk.get("offset", 0) / 10_000_000, 3),
                        "duration": round(chunk.get("duration", 0) / 10_000_000, 3),
                    }
                )
        if not audio:
            raise RuntimeError("edge-tts returned no audio.")
        return bytes(audio), words


# --------------------------------------------------------------------------- websocket helpers
async def send_json(ws: WebSocket, payload: dict[str, Any]) -> bool:
    try:
        await ws.send_json(payload)
        return True
    except (WebSocketDisconnect, RuntimeError, OSError):
        return False
    except Exception:  # a disconnected socket can surface several transport errors
        log.debug("send_json failed", exc_info=True)
        return False


async def send_status(ws: WebSocket, value: str) -> bool:
    return await send_json(ws, {"type": "status", "value": value})


async def cancel_task(task: asyncio.Task[Any] | None) -> None:
    if task is None or task.done():
        return
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


async def emit_sentence(
    ws: WebSocket,
    sentence: str,
    emotion: str,
    voice: str,
    tts: TextToSpeech,
) -> tuple[str, str]:
    """Send one sentence to chat, synth it, and stream the audio event."""
    text, emotion = extract_emotion(sentence, emotion)
    chat_text = re.sub(r"\s+", " ", text).strip()
    speech_text = clean_for_speech(chat_text)
    if not chat_text:
        return "", emotion

    # Chat keeps the roleplay asterisks; the voice gets the clean version.
    await send_json(
        ws,
        {
            "type": "assistant_text",
            "text": chat_text,
            "speech": speech_text,
            "emotion": emotion,
        },
    )

    if not speech_text:
        return chat_text, emotion

    try:
        audio, words = await tts.synthesize(speech_text, voice)
        if not audio:
            raise RuntimeError("TTS returned empty audio.")
        await send_status(ws, "speaking")
        await send_json(
            ws,
            {
                "type": "assistant_audio",
                "audio": base64.b64encode(audio).decode("ascii"),
                "mime": "audio/mpeg",
                "text": speech_text,
                "emotion": emotion,
                "words": words,
            },
        )
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        log.warning("TTS failed, falling back to browser speech: %s", exc)
        await send_status(ws, "speaking")
        await send_json(
            ws,
            {
                "type": "tts_fallback",
                "text": speech_text,
                "emotion": emotion,
            },
        )
    return chat_text, emotion


async def run_turn(
    ws: WebSocket,
    settings: Settings,
    session_id: str,
    background_tasks: set[asyncio.Task[Any]],
) -> None:
    app = ws.app
    store: MemoryStore = app.state.store
    brain: Brain = app.state.brain
    tts: TextToSpeech = app.state.tts

    session = store.get_session(session_id) or store.ensure_session(session_id)
    persona = session.get("persona") or settings.default_persona
    voice = session.get("voice") or settings.default_voice

    try:
        if not await send_status(ws, "thinking"):
            return
        summary = store.get_summary(session_id)
        history = store.get_context_messages(
            session_id, limit=settings.recent_context
        )

        buffer = ""
        collected: list[str] = []
        emotion = "neutral"

        async for delta in brain.stream_reply(persona, summary, history):
            buffer += delta
            sentences, buffer = pop_sentences(buffer)
            for sentence in sentences:
                text, emotion = await emit_sentence(
                    ws, sentence, emotion, voice, tts
                )
                if text:
                    collected.append(text)

        sentences, buffer = pop_sentences(buffer, force=True)
        for sentence in sentences:
            text, emotion = await emit_sentence(ws, sentence, emotion, voice, tts)
            if text:
                collected.append(text)

        full_reply = " ".join(collected).strip()
        if full_reply:
            store.add_message(
                session_id, "assistant", full_reply, emotion=emotion
            )

        await send_json(ws, {"type": "turn_complete"})
        await send_status(ws, "listening")

        inflight: set[str] = app.state.summary_inflight
        if (
            store.count_messages(session_id) >= settings.summary_trigger
            and session_id not in inflight
        ):
            inflight.add(session_id)
            task = asyncio.create_task(
                maybe_summarize(store, brain, settings, session_id, inflight)
            )
            background_tasks.add(task)
            task.add_done_callback(background_tasks.discard)

    except asyncio.CancelledError:
        raise
    except Exception as exc:
        log.exception("Turn failed")
        await send_json(
            ws,
            {
                "type": "error",
                "message": friendly_error(exc),
            },
        )
        await send_status(ws, "listening")


def friendly_error(exc: Exception) -> str:
    text = str(exc).strip()
    if "GEMINI_API_KEY" in text or "Gemini is not configured" in text:
        return "Gemini is not configured. Add GEMINI_API_KEY to ai-call/.env and restart."
    if "429" in text or "quota" in text.lower():
        return "Gemini's free quota is busy right now. Wait a moment and try again."
    if "API key" in text or "401" in text or "403" in text:
        return "Gemini rejected the API key. Check GEMINI_API_KEY in ai-call/.env."
    return text[:300] or "The AI turn failed. Please try again."


async def maybe_summarize(
    store: MemoryStore,
    brain: Brain,
    settings: Settings,
    session_id: str,
    inflight: set[str] | None = None,
) -> None:
    try:
        messages = store.get_unsummarized_messages(session_id, limit=60)
        if len(messages) < settings.summary_trigger:
            return
        if not getattr(brain, "available", False):
            return
        existing = store.get_summary(session_id)
        summary = await brain.summarize(existing, messages)
        if summary:
            store.set_summary(session_id, summary, int(messages[-1]["id"]))
            log.info("Memory summarized for %s (%d messages)", session_id, len(messages))
    except asyncio.CancelledError:
        raise
    except Exception:
        log.warning("Memory summarization failed", exc_info=True)
    finally:
        if inflight is not None:
            inflight.discard(session_id)


# --------------------------------------------------------------------------- app factory
def create_app(
    *,
    store: MemoryStore | None = None,
    brain: Brain | None = None,
    tts: TextToSpeech | None = None,
    settings: Settings | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        active_store = store or MemoryStore(settings.db_path)
        active_store.init()
        app.state.store = active_store
        app.state.brain = brain or GeminiBrain(
            os.getenv("GEMINI_API_KEY", ""), settings.gemini_model
        )
        app.state.tts = tts or EdgeTTS()
        app.state.settings = settings
        app.state.summary_inflight = set()
        yield

    app = FastAPI(title="Nova Call", version="1.0.0", lifespan=lifespan)
    app.state.settings = settings

    if STATIC_DIR.exists():
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    # ------------------------------------------------------------------ pages
    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/sw.js", include_in_schema=False)
    async def service_worker() -> FileResponse:
        return FileResponse(
            STATIC_DIR / "service-worker.js",
            media_type="application/javascript",
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/favicon.svg", include_in_schema=False)
    async def favicon() -> FileResponse:
        return FileResponse(STATIC_DIR / "icon.svg", media_type="image/svg+xml")

    # -------------------------------------------------------------------- API
    @app.get("/api/health")
    def health(request: Request) -> dict[str, Any]:
        state = request.app.state
        return {
            "status": "ok",
            "brain_configured": bool(getattr(state.brain, "available", False)),
            "tts_configured": bool(getattr(state.tts, "available", False)),
            "database": str(state.store.db_path),
            "model": settings.gemini_model,
        }

    @app.get("/api/config")
    def config(request: Request) -> dict[str, Any]:
        state = request.app.state
        return {
            "brain_configured": bool(getattr(state.brain, "available", False)),
            "tts_configured": bool(getattr(state.tts, "available", False)),
            "model": settings.gemini_model,
            "default_persona": settings.default_persona,
            "default_voice": settings.default_voice,
            "voices": VOICES,
            "emotions": sorted(EMOTIONS),
            "limits": {
                "max_message_chars": MAX_MESSAGE_CHARS,
                "max_persona_chars": MAX_PERSONA_CHARS,
            },
        }

    @app.get("/api/sessions")
    def sessions(request: Request) -> dict[str, Any]:
        return {"sessions": request.app.state.store.list_sessions()}

    @app.get("/api/sessions/{session_id}/memory")
    def session_memory(session_id: str, request: Request) -> dict[str, Any]:
        if not SESSION_RE.fullmatch(session_id):
            raise HTTPException(status_code=400, detail="Invalid session id")
        memory = request.app.state.store.get_memory(session_id)
        if memory is None:
            raise HTTPException(status_code=404, detail="Session not found")
        return memory

    @app.post("/api/sessions/{session_id}/clear")
    def clear_memory(session_id: str, request: Request) -> dict[str, Any]:
        if not SESSION_RE.fullmatch(session_id):
            raise HTTPException(status_code=400, detail="Invalid session id")
        store_ = request.app.state.store
        if store_.get_session(session_id) is None:
            raise HTTPException(status_code=404, detail="Session not found")
        store_.clear_memory(session_id)
        return {"ok": True}

    @app.delete("/api/sessions/{session_id}")
    def delete_session(session_id: str, request: Request) -> dict[str, Any]:
        if not SESSION_RE.fullmatch(session_id):
            raise HTTPException(status_code=400, detail="Invalid session id")
        deleted = request.app.state.store.delete_session(session_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Session not found")
        return {"ok": True}

    # --------------------------------------------------------------- websocket
    @app.websocket("/ws/call/{session_id}")
    async def call_socket(websocket: WebSocket, session_id: str) -> None:
        await websocket.accept()
        if not SESSION_RE.fullmatch(session_id):
            await send_json(
                websocket, {"type": "error", "message": "Invalid session id."}
            )
            await websocket.close(code=1008)
            return

        state = websocket.app.state
        store_: MemoryStore = state.store
        brain_: Brain = state.brain
        tts_: TextToSpeech = state.tts

        session = store_.ensure_session(
            session_id,
            persona=settings.default_persona,
            voice=settings.default_voice,
        )
        history = store_.get_messages(session_id)

        await send_json(
            websocket,
            {
                "type": "ready",
                "session_id": session_id,
                "persona": session.get("persona") or settings.default_persona,
                "voice": session.get("voice") or settings.default_voice,
                "summary": store_.get_summary(session_id),
                "history": history,
                "brain_configured": bool(getattr(brain_, "available", False)),
                "tts_configured": bool(getattr(tts_, "available", False)),
                "model": settings.gemini_model,
            },
        )

        generation_task: asyncio.Task[Any] | None = None
        background_tasks: set[asyncio.Task[Any]] = set()

        try:
            while True:
                try:
                    payload = await websocket.receive_json()
                except ValueError:
                    await send_json(
                        websocket, {"type": "error", "message": "Invalid JSON."}
                    )
                    continue

                if not isinstance(payload, dict):
                    await send_json(
                        websocket, {"type": "error", "message": "Expected an object."}
                    )
                    continue

                kind = str(payload.get("type", ""))

                if kind == "start":
                    persona = str(payload.get("persona", ""))[:MAX_PERSONA_CHARS]
                    voice = str(payload.get("voice", ""))[:100]
                    store_.update_settings(
                        session_id,
                        persona=persona or None,
                        voice=voice or None,
                    )
                    await send_json(
                        websocket,
                        {
                            "type": "settings_saved",
                            "persona": persona or session.get("persona"),
                            "voice": voice or session.get("voice"),
                        },
                    )
                    await send_status(websocket, "listening")

                elif kind in {"user_text", "user_speech"}:
                    text = str(payload.get("text", "")).strip()
                    if not text:
                        continue
                    if len(text) > MAX_MESSAGE_CHARS:
                        await send_json(
                            websocket,
                            {
                                "type": "error",
                                "message": f"Message is longer than {MAX_MESSAGE_CHARS} characters.",
                            },
                        )
                        continue

                    had_turn = generation_task is not None and not generation_task.done()
                    await cancel_task(generation_task)
                    generation_task = None
                    if had_turn:
                        await send_json(websocket, {"type": "interrupted"})

                    store_.add_message(session_id, "user", text)
                    generation_task = asyncio.create_task(
                        run_turn(websocket, settings, session_id, background_tasks)
                    )

                elif kind == "settings":
                    persona = str(payload.get("persona", ""))[:MAX_PERSONA_CHARS]
                    voice = str(payload.get("voice", ""))[:100]
                    store_.update_settings(
                        session_id,
                        persona=persona or None,
                        voice=voice or None,
                    )
                    await send_json(
                        websocket,
                        {
                            "type": "settings_saved",
                            "persona": persona,
                            "voice": voice,
                        },
                    )

                elif kind == "interrupt":
                    await cancel_task(generation_task)
                    generation_task = None
                    await send_json(websocket, {"type": "interrupted"})
                    await send_status(websocket, "listening")

                elif kind == "ping":
                    await send_json(websocket, {"type": "pong"})

                elif kind == "end":
                    await send_status(websocket, "idle")
                    break

                else:
                    await send_json(
                        websocket,
                        {"type": "error", "message": f"Unknown event: {kind[:40]}"},
                    )

        except WebSocketDisconnect:
            pass
        finally:
            await cancel_task(generation_task)
            for task in list(background_tasks):
                task.cancel()
            if background_tasks:
                await asyncio.gather(*background_tasks, return_exceptions=True)

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    cfg = Settings.from_env()
    uvicorn.run(app, host=cfg.host, port=cfg.port)
