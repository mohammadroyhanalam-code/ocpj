# Nova - AI Video & Voice Call

A mobile-first, installable AI call app that runs on your PC. Your phone opens a
sleek video-call UI, talks to Nova through your browser's speech recognition,
hears neural TTS from `edge-tts`, and sees an animated portrait avatar. Gemini
provides the brain and SQLite keeps long-term memory between calls.

Everything here is built with free/open components. You need your own free
Gemini API key.

## What is included

| Layer | Implementation |
| --- | --- |
| Server | FastAPI + WebSocket streaming, `0.0.0.0:8000` |
| Brain | `google-genai` + free-tier Gemini (`GEMINI_API_KEY`) |
| Memory | Local SQLite (`data/memory.db`) with automatic summaries |
| Voice out | `edge-tts` neural voices, sentence-streamed MP3 |
| Voice in | Browser Web Speech API: hands-free or push-to-talk |
| Avatar | Photo portrait with live sway, camera grain, emotion glow, and voice-reactive aura |
| Camera | Front camera in a floating PiP, toggleable |
| PWA | Manifest, service worker, installable on HTTPS |

## Requirements

- Windows PC with Python 3.11+ (3.13 recommended).
- A phone on the same Wi-Fi, or on your Tailscale/Cloudflare network.
- A free Gemini API key: <https://aistudio.google.com/apikey>
- Internet access for Gemini and `edge-tts`.

## 1. Install and run

Open PowerShell in this folder:

```powershell
cd "C:\Users\moham\OneDrive - University of Greenwich\ocpj\ai-call"
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
Copy-Item .env.example .env
notepad .env
```

Paste your key into `.env`:

```dotenv
GEMINI_API_KEY=your-key-here
```

If PowerShell blocks the activation script, use this once for the current
window:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\.venv\Scripts\Activate.ps1
```

Start the server:

```powershell
python server.py
```

Or without activating the venv:

```powershell
.\.venv\Scripts\python.exe server.py
```

Open <http://localhost:8000> on the PC. The server listens on
`0.0.0.0:8000`, which is what phones and tunnels need.

## 2. Connect your phone

### Option A - Same Wi-Fi (quickest, but HTTPS caveat)

Find your PC's IPv4 address:

```powershell
ipconfig
```

Look for the Wi-Fi adapter's `IPv4 Address`, for example `192.168.1.42`.
Allow inbound TCP 8000 once (Administrator PowerShell):

```powershell
New-NetFirewallRule -DisplayName "Nova Call 8000" -Direction Inbound -Protocol TCP -LocalPort 8000 -Action Allow
```

On your phone open:

```text
http://192.168.1.42:8000
```

Important: browsers only allow camera, microphone, speech recognition and PWA
installation on a **secure context**. Plain `http://` on a LAN IP usually lets
you use text chat, but blocks those features. Use Tailscale/Cloudflare below for
the full voice/video experience.

### Option B - Tailscale (private HTTPS, recommended)

Install Tailscale on the PC and phone, sign in to the same tailnet, then:

```powershell
winget install --id Tailscale.Tailscale -e
tailscale up
tailscale serve --bg 8000
tailscale serve status
```

Open the `https://<machine>.<tailnet>.ts.net` URL shown by Tailscale on your
phone. Keep the phone's Tailscale connected. This works at home or anywhere
outside the house, and `--bg` reconnects after a reboot.

To make it public on the internet instead of private to your tailnet:

```powershell
tailscale funnel --bg 8000
```

Only do that if you understand that the URL is then reachable publicly.

### Option C - Cloudflare Tunnel (free, public HTTPS)

Install `cloudflared`:

```powershell
winget install --id Cloudflare.cloudflared -e
```

Temporary quick tunnel (new URL each run):

```powershell
cloudflared tunnel --url http://localhost:8000
```

Open the printed `https://....trycloudflare.com` URL on your phone. If your
`cloudflared` supports it, add email protection:

```powershell
cloudflared tunnel --url http://localhost:8000 --allowed-mail you@example.com
```

For a stable 24/7 hostname, create a named tunnel in the Cloudflare dashboard
(Zero Trust -> Networks -> Tunnels), route a hostname to
`http://localhost:8000`, then install it as a Windows service with the token
from the dashboard:

```powershell
cloudflared service install <YOUR_TUNNEL_TOKEN>
```

The tunnel URL is public unless you add Cloudflare Access. Do not expose this
app to the open internet without protection: anyone who can open it can talk to
your AI and read your local memory through the API.

### Keeping it available 24/7

The PC must stay awake and the server must keep running. For a desktop PC:

```powershell
powercfg /change standby-timeout-ac 0
```

Then either keep the PowerShell window open, or register the server as a
startup task in Task Scheduler. Tailscale Serve (`--bg`) and a Cloudflare
service keep the tunnel side running.

## 3. Use the call

1. Tap **Start call** (this unlocks phone audio and asks for camera/mic).
2. **Hands-free** listens continuously. Toggle it off for **push-to-talk** and
   hold the mic button while speaking.
3. **Mute** stops the mic in hands-free mode.
4. **Camera** toggles the front-camera PiP.
5. **Chat** opens the text drawer when you want to type silently.
6. **Settings** edits Nova's persona, picks a neural voice, and shows or clears
   long-term memory.
7. The red **End** button closes the call. Memory stays in SQLite for next time.

Madison's replies stream in sentence by sentence. Chat keeps her *asterisk
actions* while the voice engine strips them before speaking. The portrait sways
gently, adds a light camera-grain texture, and its aura reacts to the voice
level, while emotion tags from Gemini shift the color and glow. Replace
`static/avatar.jpg` with another portrait whenever you like. The full chat
transcript is restored from SQLite and an existing conversation is never
replaced on reconnect.

## Changing the companion

Edit `persona.txt`, then restart the server. A `DEFAULT_PERSONA` value in `.env`
takes priority if you set one. Existing call sessions keep the persona saved in
their SQLite row, so use **New conversation** (or edit the persona in Settings)
to switch an old session to the new character.

## Browser notes

- **Chrome/Edge on Android** is the best experience for speech recognition.
- **iPhone Safari** does not expose the Web Speech API reliably. Camera, text
  chat and Nova's voice still work; use the chat drawer for input.
- Camera/microphone/speech/PWA need **HTTPS** (or `localhost`). Tailscale Serve
  and Cloudflare Tunnel provide HTTPS.
- Browser speech recognition may use the browser vendor's online service. The
  camera feed itself never leaves your device.

## Tests

```powershell
pip install -r requirements-dev.txt
pytest -q
```

The tests use a fake brain, fake TTS and a temporary SQLite file. They cover
health/config endpoints, WebSocket audio events, TTS fallback, memory
persistence across reconnects, and clearing memory.

## API overview

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Brain/TTS/database status |
| GET | `/api/config` | Persona, voices, limits |
| GET | `/api/sessions` | Stored sessions |
| GET | `/api/sessions/{id}/memory` | Summary + recent messages |
| POST | `/api/sessions/{id}/clear` | Forget messages, keep settings |
| DELETE | `/api/sessions/{id}` | Delete the session |
| WS | `/ws/call/{id}` | Streaming call channel |

## Project structure

```text
ai-call/
  server.py              FastAPI app, Gemini brain, edge-tts, WebSocket protocol
  memory.py              SQLite long-term memory
  persona.txt            Default companion persona (edit, then restart)
  static/
    index.html           Mobile call UI
    style.css            FaceTime-style layout and drawers
    app.js               Portrait, audio queue, Web Speech, camera, chat
    avatar.jpg           Photo used for the AI avatar (replaceable)
    manifest.webmanifest PWA metadata
    service-worker.js    Offline app shell
    icon.svg             Vector icon
    icons/               PNG PWA icons
  tests/test_server.py   Endpoint/WebSocket/memory tests
  requirements.txt
  requirements-dev.txt
  .env.example
  README.md
```

## Troubleshooting

- **"Gemini is not configured"**: add `GEMINI_API_KEY` to `ai-call/.env` and
  restart the server. The key is read at startup.
- **"This model is no longer available"**: Google retires model names over
  time. Set `GEMINI_MODEL` in `.env` to a current free-tier model (for example
  `gemini-3.5-flash-lite`) and restart.
- **No voice**: `edge-tts` needs internet. If it fails, Nova falls back to the
  browser's speech synthesis.
- **No camera/mic on the phone**: use HTTPS (Tailscale/Cloudflare), grant
  permission in the browser, and avoid opening the page in an in-app browser.
- **Phone cannot reach the PC**: make sure both are on the same network, the
  firewall allows TCP 8000, and the server is running on `0.0.0.0`.
- **Memory location**: `ai-call/data/memory.db` by default. Change
  `CALL_DB_PATH` in `.env` if you want it elsewhere.
- **Port already in use**: set `PORT=8001` in `.env`, then update your tunnel
  target to port 8001.

## Privacy / cost

- Memory and call history stay in the local SQLite file.
- Gemini receives the conversation text/context; `edge-tts` receives the text
  it speaks. Both have free tiers but are external services.
- Browser speech recognition is handled by your browser, not the Python
  server.
- No paid APIs, no accounts, no cloud database, no GPU on the server.
