from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncIterator, Sequence
from types import SimpleNamespace
from typing import Any

from fastapi.testclient import TestClient

from memory import MemoryStore
from server import (
    clean_for_speech,
    create_app,
    extract_emotion,
    maybe_summarize,
    pop_sentences,
)


class FakeBrain:
    available = True

    async def stream_reply(
        self, persona: str, summary: str, history: Sequence[dict[str, Any]]
    ) -> AsyncIterator[str]:
        self.last_persona = persona
        self.last_history = list(history)
        yield "[happy] Hello there. "
        yield "I remember our chat."

    async def summarize(
        self, existing_summary: str, messages: Sequence[dict[str, Any]]
    ) -> str:
        return "- The person tested Nova."


class FakeTTS:
    available = True

    async def synthesize(
        self, text: str, voice: str
    ) -> tuple[bytes, list[dict[str, Any]]]:
        return b"fake-mp3-bytes", [
            {"text": text.split()[0] if text.split() else "hi", "offset": 0.0, "duration": 0.3}
        ]


def make_client(tmp_path):
    store = MemoryStore(tmp_path / "memory.db")
    brain = FakeBrain()
    tts = FakeTTS()
    app = create_app(store=store, brain=brain, tts=tts)
    return TestClient(app), store, brain


def test_health_and_config(tmp_path):
    client, _, _ = make_client(tmp_path)
    with client:
        health = client.get("/api/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"
        assert health.json()["brain_configured"] is True

        config = client.get("/api/config")
        assert config.status_code == 200
        body = config.json()
        assert body["default_voice"]
        assert body["voices"]
        assert "happy" in body["emotions"]


def test_websocket_streams_audio_and_persists_memory(tmp_path):
    client, store, brain = make_client(tmp_path)
    with client:
        with client.websocket_connect("/ws/call/test-session") as ws:
            ready = ws.receive_json()
            assert ready["type"] == "ready"
            assert ready["session_id"] == "test-session"

            ws.send_json(
                {
                    "type": "start",
                    "persona": "A test coach",
                    "voice": "en-US-AvaNeural",
                }
            )
            saved = ws.receive_json()
            assert saved["type"] == "settings_saved"
            assert ws.receive_json()["value"] == "listening"

            ws.send_json({"type": "user_text", "text": "Hello Nova"})

            events = []
            while True:
                message = ws.receive_json()
                events.append(message)
                if message["type"] == "error":
                    raise AssertionError(message["message"])
                if message["type"] == "turn_complete":
                    break

            audio_events = [e for e in events if e["type"] == "assistant_audio"]
            assert len(audio_events) == 2
            assert base64.b64decode(audio_events[0]["audio"]) == b"fake-mp3-bytes"
            assert audio_events[0]["emotion"] == "happy"
            assert [e["value"] for e in events if e["type"] == "status"] == [
                "thinking",
                "speaking",
                "speaking",
            ]

        memory = client.get("/api/sessions/test-session/memory")
        assert memory.status_code == 200
        data = memory.json()
        assert data["message_count"] == 2
        assert [m["role"] for m in data["recent_messages"]] == ["user", "assistant"]
        assert data["recent_messages"][1]["content"] == "Hello there. I remember our chat."
        assert len(data["history"]) == 2

        # Reconnecting must keep the custom persona instead of resetting it.
        with client.websocket_connect("/ws/call/test-session") as ws:
            ready = ws.receive_json()
            assert ready["persona"] == "A test coach"
            assert len(ready["history"]) == 2

        cleared = client.post("/api/sessions/test-session/clear")
        assert cleared.status_code == 200
        assert store.count_messages("test-session") == 0


def test_chat_keeps_asterisk_actions_but_voice_does_not(tmp_path):
    class ActionBrain(FakeBrain):
        async def stream_reply(self, persona, summary, history):
            yield "[playful] *I grin and lean closer.* Hello there."

    store = MemoryStore(tmp_path / "memory.db")
    app = create_app(store=store, brain=ActionBrain(), tts=FakeTTS())
    client = TestClient(app)
    with client:
        with client.websocket_connect("/ws/call/action-session") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "user_text", "text": "hi"})
            events = []
            while True:
                message = ws.receive_json()
                events.append(message)
                if message["type"] == "turn_complete":
                    break
            text_event = next(e for e in events if e["type"] == "assistant_text")
            assert "*I grin and lean closer.*" in text_event["text"]
            assert text_event["speech"] == "Hello there."
            audio_event = next(e for e in events if e["type"] == "assistant_audio")
            assert audio_event["text"] == "Hello there."


def test_websocket_falls_back_to_browser_tts(tmp_path):
    class BrokenTTS:
        available = True

        async def synthesize(self, text: str, voice: str):
            raise RuntimeError("edge-tts unavailable in this test")

    store = MemoryStore(tmp_path / "memory.db")
    app = create_app(store=store, brain=FakeBrain(), tts=BrokenTTS())
    client = TestClient(app)
    with client:
        with client.websocket_connect("/ws/call/fallback-session") as ws:
            assert ws.receive_json()["type"] == "ready"
            ws.send_json({"type": "user_text", "text": "hello"})
            events = []
            while True:
                message = ws.receive_json()
                events.append(message)
                if message["type"] == "turn_complete":
                    break
            fallbacks = [e for e in events if e["type"] == "tts_fallback"]
            assert fallbacks
            assert fallbacks[0]["text"] == "Hello there."


def test_summary_is_stored_and_only_covers_oldest_batch(tmp_path):
    store = MemoryStore(tmp_path / "memory.db")
    store.init()
    store.ensure_session("summary-session")
    for i in range(7):
        store.add_message("summary-session", "user", f"user {i}")
        store.add_message("summary-session", "assistant", f"assistant {i}")

    oldest = store.get_unsummarized_messages("summary-session", limit=5)
    assert [m["content"] for m in oldest] == ["user 0", "assistant 0", "user 1", "assistant 1", "user 2"]

    inflight = {"summary-session"}
    asyncio.run(
        maybe_summarize(
            store,
            FakeBrain(),
            SimpleNamespace(summary_trigger=12),
            "summary-session",
            inflight,
        )
    )
    assert store.get_summary("summary-session") == "- The person tested Nova."
    assert inflight == set()
    assert store.get_unsummarized_messages("summary-session") == []
    assert store.get_session("summary-session")["summary_upto_id"] == 14


def test_text_helpers():
    cleaned, emotion = extract_emotion("[playful] Well now. [empathetic] I hear you.")
    assert cleaned.strip() == "Well now.  I hear you."
    assert emotion == "empathetic"

    sentences, rest = pop_sentences("One. Two! Three", force=False)
    assert sentences == ["One.", "Two!"]
    assert rest.strip() == "Three"

    sentences, rest = pop_sentences(rest, force=True)
    assert sentences == ["Three"]
    assert rest == ""

    assert clean_for_speech("*I smile.* Hello there.") == "Hello there."
    assert clean_for_speech("*I only smile.*") == ""
    assert clean_for_speech("I smell like jasmine.") == "I smell like jasmine."
