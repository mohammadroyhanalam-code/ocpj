"use strict";

/* ------------------------------------------------------------------ helpers */
const $ = (id) => document.getElementById(id);

const safeStorage = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* private mode can refuse storage; the app still works */
    }
  },
};

function makeSessionId() {
  try {
    if (crypto && typeof crypto.randomUUID === "function") {
      return `nova-${crypto.randomUUID()}`;
    }
  } catch {
    /* insecure contexts may not expose randomUUID */
  }
  return `nova-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function lerp(a, b, amount) {
  return a + (b - a) * amount;
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Safari before 16 lacks CanvasRenderingContext2D.roundRect.
if (
  typeof CanvasRenderingContext2D !== "undefined" &&
  !CanvasRenderingContext2D.prototype.roundRect
) {
  CanvasRenderingContext2D.prototype.roundRect = function roundRect(x, y, w, h, r) {
    const radius = Math.min(Number(r) || 0, Math.abs(w) / 2, Math.abs(h) / 2);
    this.moveTo(x + radius, y);
    this.arcTo(x + w, y, x + w, y + h, radius);
    this.arcTo(x + w, y + h, x, y + h, radius);
    this.arcTo(x, y + h, x, y, radius);
    this.arcTo(x, y, x + w, y, radius);
    this.closePath();
    return this;
  };
}

/* -------------------------------------------------------------------- state */
const EMOTIONS = new Set(["neutral", "happy", "thoughtful", "playful", "empathetic"]);

const state = {
  sessionId: safeStorage.get("nova.session") || makeSessionId(),
  persona: safeStorage.get("nova.persona") || "",
  voice: safeStorage.get("nova.voice") || "",
  handsFree: safeStorage.get("nova.handsfree") !== "false",
  muted: false,
  callActive: false,
  pttHeld: false,
  recognizing: false,
  micBlocked: false,
  speechSupported: false,
  cameraOn: false,
  cameraStream: null,
  ws: null,
  status: "idle",
  audioBusy: false,
  serverTurnComplete: true,
  pendingTurn: false,
  pendingListening: false,
  currentAssistant: null,
  config: null,
  memory: null,
};

safeStorage.set("nova.session", state.sessionId);

const els = {
  app: $("app"),
  stage: $("stage"),
  avatarCanvas: $("avatarCanvas"),
  waveCanvas: $("waveCanvas"),
  statusPill: $("statusPill"),
  statusText: $("statusText"),
  pip: $("pip"),
  selfVideo: $("selfVideo"),
  pipPlaceholder: $("pipPlaceholder"),
  pipCameraBtn: $("pipCameraBtn"),
  caption: $("caption"),
  micBtn: $("micBtn"),
  micLabel: $("micLabel"),
  cameraBtn: $("cameraBtn"),
  cameraLabel: $("cameraLabel"),
  handsFreeBtn: $("handsFreeBtn"),
  handsFreeLabel: $("handsFreeLabel"),
  chatBtn: $("chatBtn"),
  settingsBtn: $("settingsBtn"),
  endBtn: $("endBtn"),
  startScreen: $("startScreen"),
  startBtn: $("startBtn"),
  startNote: $("startNote"),
  scrim: $("scrim"),
  chatDrawer: $("chatDrawer"),
  settingsDrawer: $("settingsDrawer"),
  chatLog: $("chatLog"),
  chatForm: $("chatForm"),
  chatInput: $("chatInput"),
  personaInput: $("personaInput"),
  voiceSelect: $("voiceSelect"),
  memorySummary: $("memorySummary"),
  memoryCount: $("memoryCount"),
  saveSettingsBtn: $("saveSettingsBtn"),
  newConversationBtn: $("newConversationBtn"),
  forgetBtn: $("forgetBtn"),
  toast: $("toast"),
};

let avatar = null;
let audioContext = null;
let audioPlayer = null;
let captionTimer = 0;
let toastTimer = 0;

/* ------------------------------------------------------------------- avatar */
const EMOTION_STYLES = {
  neutral: {
    browY: 0,
    browTilt: 0,
    smile: 0.08,
    eyeOpen: 1,
    gazeX: 0,
    gazeY: 0,
    hue: 224,
    mouthW: 1,
  },
  happy: {
    browY: -0.04,
    browTilt: -0.08,
    smile: 0.42,
    eyeOpen: 1.04,
    gazeX: 0.04,
    gazeY: -0.02,
    hue: 38,
    mouthW: 1.06,
  },
  thoughtful: {
    browY: 0.04,
    browTilt: 0.18,
    smile: -0.04,
    eyeOpen: 0.84,
    gazeX: -0.2,
    gazeY: 0.1,
    hue: 264,
    mouthW: 0.94,
  },
  playful: {
    browY: -0.07,
    browTilt: -0.16,
    smile: 0.34,
    eyeOpen: 1.08,
    gazeX: 0.12,
    gazeY: -0.04,
    hue: 322,
    mouthW: 1.04,
  },
  empathetic: {
    browY: 0.06,
    browTilt: 0.12,
    smile: 0.12,
    eyeOpen: 0.9,
    gazeX: 0,
    gazeY: 0.04,
    hue: 164,
    mouthW: 0.98,
  },
};

class Avatar {
  constructor(canvas, waveCanvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.waveCanvas = waveCanvas;
    this.waveCtx = waveCanvas.getContext("2d");
    this.w = 0;
    this.h = 0;
    this.ww = 0;
    this.wh = 0;
    this.dpr = 1;
    this.emotion = "neutral";
    this.portraitEl = document.getElementById("avatarPortrait");
    this.portraitMode = Boolean(this.portraitEl);
    this.style = { ...EMOTION_STYLES.neutral };
    this.targetStyle = { ...EMOTION_STYLES.neutral };
    this.analyser = null;
    this.timeData = null;
    this.freqData = null;
    this.smoothAmp = 0;
    this.fakeSpeaking = false;
    this.visemeOpen = 0;
    this.blinkNext = performance.now() + 2600;
    this.blinkStart = -1;
    this.last = performance.now();
    this._frame = this._frame.bind(this);
    this.resize();
    window.addEventListener("resize", () => this.resize());
    if ("ResizeObserver" in window) {
      this._observer = new ResizeObserver(() => this.resize());
      this._observer.observe(canvas);
      this._observer.observe(waveCanvas);
    }
    requestAnimationFrame(this._frame);
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.canvas.getBoundingClientRect();
    this.w = Math.max(1, rect.width);
    this.h = Math.max(1, rect.height);
    this.dpr = dpr;
    this.canvas.width = Math.round(this.w * dpr);
    this.canvas.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const waveRect = this.waveCanvas.getBoundingClientRect();
    this.ww = Math.max(1, waveRect.width);
    this.wh = Math.max(1, waveRect.height);
    this.waveCanvas.width = Math.round(this.ww * dpr);
    this.waveCanvas.height = Math.round(this.wh * dpr);
    this.waveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  setEmotion(name) {
    const next = EMOTIONS.has(name) ? name : "neutral";
    this.emotion = next;
    this.targetStyle = { ...EMOTION_STYLES[next] };
    if (this.portraitEl) this.portraitEl.dataset.emotion = next;
  }

  setAnalyser(analyser) {
    this.analyser = analyser;
    this.timeData = new Uint8Array(analyser.fftSize);
    this.freqData = new Uint8Array(analyser.frequencyBinCount);
  }

  clearAnalyser() {
    this.analyser = null;
    this.timeData = null;
    this.freqData = null;
    this.smoothAmp = 0;
    this.visemeOpen = 0;
  }

  setViseme(word) {
    const match = String(word || "").toLowerCase().match(/[aeiouy]/);
    if (!match) {
      this.visemeOpen = 0.16;
      return;
    }
    const openness = { a: 1, e: 0.58, i: 0.32, o: 0.8, u: 0.54, y: 0.36 };
    this.visemeOpen = openness[match[0]] || 0.25;
  }

  setFakeSpeaking(active) {
    this.fakeSpeaking = Boolean(active);
  }

  amplitude(now) {
    let target = 0;
    if (this.analyser && this.timeData) {
      this.analyser.getByteTimeDomainData(this.timeData);
      let sum = 0;
      for (let i = 0; i < this.timeData.length; i += 1) {
        const v = (this.timeData[i] - 128) / 128;
        sum += v * v;
      }
      target = Math.min(1, Math.sqrt(sum / this.timeData.length) * 4.6);
    } else if (this.fakeSpeaking) {
      target = 0.38 + 0.3 * Math.abs(Math.sin(now / 95));
    }
    this.smoothAmp = lerp(this.smoothAmp, target, target > this.smoothAmp ? 0.4 : 0.14);
    return this.smoothAmp;
  }

  _frame(now) {
    if (!document.hidden) {
      this._draw(now);
      this._drawWave(now);
    }
    requestAnimationFrame(this._frame);
  }

  _drawPortraitAura(now) {
    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    const amp = this.amplitude(now);
    const hue = this.style.hue;

    if (this.portraitEl) {
      this.portraitEl.classList.toggle("is-speaking", amp > 0.045 || this.fakeSpeaking);
      const level = Math.round(amp * 20) / 20;
      if (level !== this._lastVoiceLevel) {
        this._lastVoiceLevel = level;
        this.portraitEl.style.setProperty("--voice-level", level.toFixed(2));
      }
    }

    const cx = w / 2;
    const cy = h * 0.42;
    const R = Math.min(w * 0.205, h * 0.158, 122);

    const aura = ctx.createRadialGradient(cx, cy, R * 0.15, cx, cy, R * 3.2);
    aura.addColorStop(0, `hsla(${hue}, 82%, 68%, ${0.11 + amp * 0.12})`);
    aura.addColorStop(0.46, `hsla(${hue + 24}, 76%, 62%, 0.055)`);
    aura.addColorStop(1, `hsla(${hue + 40}, 70%, 60%, 0)`);
    ctx.fillStyle = aura;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.globalAlpha = 0.26 + amp * 0.12;
    for (let i = 0; i < 3; i += 1) {
      const phase = (now / 5400 + i / 3) % 1;
      ctx.beginPath();
      ctx.ellipse(
        cx,
        cy,
        R * (1.15 + phase * 1.5),
        R * (1.05 + phase * 1.35),
        0,
        0,
        Math.PI * 2
      );
      ctx.strokeStyle = `hsla(${hue + i * 18}, 80%, 70%, ${0.5 * (1 - phase)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();

    for (let i = 0; i < 7; i += 1) {
      const angle = now / (7600 + i * 900) + i * 1.7;
      const dist = R * (1.55 + (i % 3) * 0.44);
      const px = cx + Math.cos(angle) * dist;
      const py = cy + Math.sin(angle * 1.13) * dist * 0.8;
      ctx.globalAlpha = 0.17 + 0.12 * Math.sin(now / 900 + i);
      ctx.fillStyle = `hsl(${hue + i * 13}, 80%, 75%)`;
      ctx.beginPath();
      ctx.arc(px, py, 1 + (i % 3) * 0.7, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  _draw(now) {
    const ctx = this.ctx;
    const w = this.w;
    const h = this.h;
    if (w < 2 || h < 2) return;

    ctx.clearRect(0, 0, w, h);

    for (const key of Object.keys(this.targetStyle)) {
      this.style[key] = lerp(this.style[key], this.targetStyle[key], 0.075);
    }

    if (this.portraitMode) {
      this._drawPortraitAura(now);
      return;
    }

    const amp = this.amplitude(now);
    const R = Math.min(w * 0.205, h * 0.158, 122);
    const cx = w / 2 + Math.sin(now / 4200) * R * 0.035;
    const breathe = Math.sin(now / 2100);
    const cy = h * 0.42 + breathe * R * 0.018;
    const scale = 1 + breathe * 0.008;
    const hue = this.style.hue;

    // Aura
    const aura = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 3.1);
    aura.addColorStop(0, `hsla(${hue}, 82%, 68%, 0.16)`);
    aura.addColorStop(0.5, `hsla(${hue + 24}, 75%, 62%, 0.06)`);
    aura.addColorStop(1, "hsla(224, 70%, 60%, 0)");
    ctx.fillStyle = aura;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.globalAlpha = 0.22;
    for (let i = 0; i < 3; i += 1) {
      const phase = ((now / 5200 + i / 3) % 1);
      ctx.beginPath();
      ctx.ellipse(cx, cy, R * (1.2 + phase * 1.5), R * (1.1 + phase * 1.3), 0, 0, Math.PI * 2);
      ctx.strokeStyle = `hsla(${hue + i * 18}, 80%, 70%, ${0.5 * (1 - phase)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.restore();

    // Shoulders / bust
    ctx.save();
    const body = ctx.createLinearGradient(cx, h * 0.68, cx, h);
    body.addColorStop(0, `hsla(${hue}, 45%, 35%, 0.55)`);
    body.addColorStop(0.54, `hsla(${hue + 22}, 40%, 18%, 0.7)`);
    body.addColorStop(1, "hsla(230, 40%, 8%, 0.1)");
    ctx.fillStyle = body;
    ctx.beginPath();
    ctx.moveTo(cx - R * 1.95, h + 2);
    ctx.bezierCurveTo(cx - R * 1.85, h * 0.78, cx - R * 0.78, h * 0.7, cx, h * 0.7);
    ctx.bezierCurveTo(cx + R * 0.78, h * 0.7, cx + R * 1.85, h * 0.78, cx + R * 1.95, h + 2);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Neck
    ctx.save();
    ctx.fillStyle = `hsla(${hue + 10}, 38%, 36%, 0.7)`;
    ctx.beginPath();
    ctx.roundRect(cx - R * 0.28, cy + R * 0.42, R * 0.56, R * 0.72, R * 0.23);
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);

    // Ears
    ctx.fillStyle = `hsla(${hue + 8}, 42%, 43%, 0.72)`;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(side * R * 0.88, R * 0.03, R * 0.13, R * 0.22, side * 0.12, 0, Math.PI * 2);
      ctx.fill();
    }

    // Head
    const head = ctx.createRadialGradient(-R * 0.32, -R * 0.38, R * 0.12, 0, 0, R * 1.12);
    head.addColorStop(0, `hsla(${hue + 14}, 70%, 74%, 0.98)`);
    head.addColorStop(0.38, `hsla(${hue + 4}, 55%, 55%, 0.98)`);
    head.addColorStop(0.78, `hsla(${hue - 8}, 45%, 32%, 0.98)`);
    head.addColorStop(1, `hsla(${hue - 20}, 48%, 19%, 0.98)`);
    ctx.fillStyle = head;
    ctx.beginPath();
    ctx.ellipse(0, 0, R * 0.78, R * 0.98, 0, 0, Math.PI * 2);
    ctx.fill();

    // Hair / crown accent
    ctx.beginPath();
    ctx.ellipse(0, -R * 0.52, R * 0.74, R * 0.52, 0, Math.PI, Math.PI * 2);
    ctx.fillStyle = `hsla(${hue + 18}, 58%, 22%, 0.55)`;
    ctx.fill();

    // Eyes
    const blinkProgress = this.blinkStart >= 0 ? (now - this.blinkStart) / 180 : 1;
    if (this.blinkStart >= 0 && blinkProgress >= 1) {
      this.blinkStart = -1;
      this.blinkNext = now + 2300 + Math.random() * 3400;
    }
    if (now > this.blinkNext && this.blinkStart < 0) {
      this.blinkStart = now;
    }
    const blink = this.blinkStart >= 0 ? 1 - Math.sin(clamp(blinkProgress, 0, 1) * Math.PI) * 0.94 : 1;
    const eyeOpen = this.style.eyeOpen * blink;

    for (const side of [-1, 1]) {
      const ex = side * R * 0.33;
      const ey = -R * 0.1;
      const ew = R * 0.18;
      const eh = Math.max(0.6, R * 0.11 * eyeOpen);

      ctx.fillStyle = "rgba(242, 246, 255, 0.94)";
      ctx.beginPath();
      ctx.ellipse(ex, ey, ew, eh, 0, 0, Math.PI * 2);
      ctx.fill();

      if (eyeOpen > 0.18) {
        const px = ex + this.style.gazeX * R * 0.16;
        const py = ey + this.style.gazeY * R * 0.12;
        ctx.fillStyle = `hsla(${hue + 4}, 45%, 24%, 0.98)`;
        ctx.beginPath();
        ctx.ellipse(px, py, R * 0.075, Math.max(0.7, R * 0.075 * eyeOpen), 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.9)";
        ctx.beginPath();
        ctx.arc(px - R * 0.024, py - R * 0.028, R * 0.019, 0, Math.PI * 2);
        ctx.fill();
      }

      // Brows
      ctx.strokeStyle = `hsla(${hue + 20}, 32%, 18%, 0.7)`;
      ctx.lineWidth = Math.max(1.4, R * 0.028);
      ctx.lineCap = "round";
      const browY = -R * 0.32 - this.style.browY * R;
      const tilt = this.style.browTilt * R * 0.12 * side;
      ctx.beginPath();
      ctx.moveTo(ex - ew * 0.85, browY + tilt);
      ctx.quadraticCurveTo(ex, browY - R * 0.035, ex + ew * 0.85, browY - tilt);
      ctx.stroke();
    }

    // Nose
    ctx.strokeStyle = `hsla(${hue + 16}, 30%, 24%, 0.38)`;
    ctx.lineWidth = Math.max(1.2, R * 0.02);
    ctx.beginPath();
    ctx.moveTo(0, R * 0.08);
    ctx.quadraticCurveTo(R * 0.055, R * 0.17, 0, R * 0.2);
    ctx.stroke();

    // Cheeks
    ctx.globalAlpha = 0.2 + amp * 0.12;
    ctx.fillStyle = `hsla(${hue + 42}, 80%, 66%, 0.42)`;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(side * R * 0.43, R * 0.2, R * 0.14, R * 0.075, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Mouth
    const mouthY = R * 0.38;
    const mouthW = R * 0.38 * this.style.mouthW;
    const open = R * (0.025 + amp * 0.27 + this.visemeOpen * 0.045);
    const smile = this.style.smile * R * 0.09;
    const left = -mouthW / 2;
    const right = mouthW / 2;

    const traceMouth = () => {
      ctx.beginPath();
      ctx.moveTo(left, mouthY);
      ctx.quadraticCurveTo(0, mouthY - open * 0.25 + smile * 0.2, right, mouthY);
      ctx.quadraticCurveTo(0, mouthY + open + smile, left, mouthY);
    };

    traceMouth();
    ctx.fillStyle = open > R * 0.035 ? "rgba(38, 9, 25, 0.92)" : "rgba(154, 58, 93, 0.5)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255, 167, 194, 0.76)";
    ctx.lineWidth = Math.max(1.4, R * 0.024);
    ctx.stroke();

    if (open > R * 0.06) {
      ctx.fillStyle = "rgba(255, 126, 158, 0.62)";
      ctx.beginPath();
      ctx.ellipse(0, mouthY + open * 0.64, mouthW * 0.2, open * 0.16, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(255, 235, 242, 0.55)";
      ctx.lineWidth = Math.max(1, R * 0.014);
      ctx.beginPath();
      ctx.moveTo(left * 0.52, mouthY + 1);
      ctx.quadraticCurveTo(0, mouthY - open * 0.08 + smile * 0.2, right * 0.52, mouthY + 1);
      ctx.stroke();
    }

    // Forehead highlight
    ctx.fillStyle = "rgba(255,255,255,0.12)";
    ctx.beginPath();
    ctx.ellipse(-R * 0.24, -R * 0.58, R * 0.22, R * 0.1, -0.4, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();

    // Floating particles
    ctx.save();
    for (let i = 0; i < 7; i += 1) {
      const angle = now / (7600 + i * 900) + i * 1.7;
      const dist = R * (1.55 + (i % 3) * 0.44);
      const px = cx + Math.cos(angle) * dist;
      const py = cy + Math.sin(angle * 1.13) * dist * 0.8;
      const size = 1 + (i % 3) * 0.7;
      ctx.globalAlpha = 0.18 + 0.12 * Math.sin(now / 900 + i);
      ctx.fillStyle = `hsl(${hue + i * 13}, 80%, 75%)`;
      ctx.beginPath();
      ctx.arc(px, py, size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  _drawWave(now) {
    const ctx = this.waveCtx;
    const w = this.ww;
    const h = this.wh;
    if (w < 2 || h < 2) return;
    ctx.clearRect(0, 0, w, h);

    let freq = null;
    if (this.analyser && this.freqData) {
      this.analyser.getByteFrequencyData(this.freqData);
      freq = this.freqData;
    }

    const bars = 31;
    const step = w / bars;
    const hue = this.style.hue;
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, `hsla(${hue}, 80%, 70%, 0.1)`);
    grad.addColorStop(0.5, `hsla(${hue + 20}, 85%, 74%, 0.8)`);
    grad.addColorStop(1, `hsla(${hue + 44}, 80%, 70%, 0.1)`);
    ctx.fillStyle = grad;

    for (let i = 0; i < bars; i += 1) {
      let value;
      if (freq) {
        const index = Math.floor((i / bars) * freq.length * 0.52);
        value = freq[index] / 255;
      } else if (this.fakeSpeaking) {
        value = 0.2 + 0.24 * Math.abs(Math.sin(now / 95 + i * 0.55));
      } else {
        value = 0.08 + 0.055 * Math.abs(Math.sin(now / 750 + i * 0.52));
      }
      const bh = Math.max(2, value * h * 0.9);
      const x = i * step + step * 0.25;
      const bw = Math.max(1.5, step * 0.5);
      ctx.beginPath();
      ctx.roundRect(x, (h - bh) / 2, bw, bh, bw / 2);
      ctx.fill();
    }
  }
}

/* --------------------------------------------------------------- audio queue */
class AudioPlayer {
  constructor(context, avatarInstance, onIdle) {
    this.ctx = context;
    this.avatar = avatarInstance;
    this.onIdle = onIdle;
    this.queue = [];
    this.source = null;
    this.analyser = null;
    this.words = [];
    this.startedAt = 0;
    this.busy = false;
    this.generation = 0;
    this._tick = this._tick.bind(this);
    this._raf = 0;
  }

  enqueue(item) {
    this.queue.push(item);
    if (!this.busy) {
      this._next();
    }
  }

  async _next() {
    if (!this.queue.length) {
      this.busy = false;
      this.avatar.clearAnalyser();
      this.avatar.setFakeSpeaking(false);
      this.words = [];
      cancelAnimationFrame(this._raf);
      this.onIdle?.();
      return;
    }

    this.busy = true;
    const item = this.queue.shift();
    const generation = this.generation;
    this.avatar.setEmotion(item.emotion || "neutral");

    if (!item.audio) {
      await this._speak(item.text || "");
      if (generation === this.generation) this._next();
      return;
    }

    try {
      const bytes = base64ToBytes(item.audio);
      const buffer = await this.ctx.decodeAudioData(bytes.buffer);
      if (generation !== this.generation) return;
      if (this.ctx.state === "suspended") await this.ctx.resume();
      if (generation !== this.generation) return;

      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      analyser.connect(this.ctx.destination);

      this.source = source;
      this.analyser = analyser;
      this.avatar.setAnalyser(analyser);
      this.words = Array.isArray(item.words) ? item.words : [];
      this.startedAt = this.ctx.currentTime;

      source.onended = () => {
        if (this.source !== source) return;
        this.source = null;
        this.analyser = null;
        this.avatar.clearAnalyser();
        this.avatar.setFakeSpeaking(false);
        this.words = [];
        cancelAnimationFrame(this._raf);
        this._next();
      };

      this._raf = requestAnimationFrame(this._tick);
      source.start();
    } catch (error) {
      console.warn("Audio playback failed; using browser speech.", error);
      if (generation !== this.generation) return;
      await this._speak(item.text || "");
      if (generation === this.generation) this._next();
    }
  }

  _tick() {
    if (!this.analyser) return;
    const elapsed = this.ctx.currentTime - this.startedAt;
    let current = "";
    for (const word of this.words) {
      const start = Number(word.offset) || 0;
      const duration = Math.max(0.08, Number(word.duration) || 0.12);
      if (elapsed >= start && elapsed <= start + duration) {
        current = word.text || "";
        break;
      }
    }
    this.avatar.setViseme(current);
    this._raf = requestAnimationFrame(this._tick);
  }

  _speak(text) {
    return new Promise((resolve) => {
      if (!text || !("speechSynthesis" in window)) {
        resolve();
        return;
      }
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        this.avatar.setFakeSpeaking(false);
        resolve();
      };
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 1.02;
      utterance.pitch = 1.03;
      utterance.onend = done;
      utterance.onerror = done;
      const timeout = setTimeout(done, Math.min(14000, 1800 + text.length * 75));
      this.avatar.setFakeSpeaking(true);
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(utterance);
    });
  }

  stop() {
    this.generation += 1;
    this.queue = [];
    if (this.source) {
      this.source.onended = null;
      try {
        this.source.stop();
      } catch {
        /* already stopped */
      }
      this.source = null;
    }
    this.analyser = null;
    this.words = [];
    this.busy = false;
    cancelAnimationFrame(this._raf);
    this.avatar.clearAnalyser();
    this.avatar.setFakeSpeaking(false);
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }
}

/* ------------------------------------------------------------ speech input */
let Recognition = null;

function setupRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    state.speechSupported = false;
    updateMicUI();
    return;
  }

  state.speechSupported = true;
  Recognition = new SpeechRecognition();
  Recognition.lang = navigator.language || "en-US";
  Recognition.interimResults = true;
  Recognition.maxAlternatives = 1;

  Recognition.onstart = () => {
    state.recognizing = true;
  };

  Recognition.onend = () => {
    state.recognizing = false;
    if (!state.callActive) return;
    if (state.pttHeld) {
      setTimeout(() => startRecognition({ ptt: true }), 140);
    } else {
      setTimeout(syncRecognition, 180);
    }
  };

  Recognition.onerror = (event) => {
    state.recognizing = false;
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      state.micBlocked = true;
      toast("Microphone permission was blocked. Text chat still works.");
      updateMicUI();
    } else if (event.error === "network") {
      toast("Speech recognition needs a network connection in this browser.");
    }
  };

  Recognition.onresult = (event) => {
    let interim = "";
    let finalText = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const transcript = result[0]?.transcript || "";
      if (result.isFinal) finalText += transcript;
      else interim += transcript;
    }
    if (interim.trim()) {
      showCaption(`You: ${interim.trim()}`, true);
    }
    if (finalText.trim()) {
      hideCaption();
      sendUserText(finalText.trim(), "speech");
    }
  };
}

function startRecognition({ ptt = false } = {}) {
  if (!Recognition || !state.callActive || state.recognizing || state.micBlocked) return;
  if (!state.handsFree && !ptt) return;
  if (state.muted && !ptt) return;
  try {
    Recognition.continuous = state.handsFree && !ptt;
    Recognition.start();
  } catch (error) {
    if (error?.name !== "InvalidStateError") {
      console.warn("Speech recognition could not start", error);
    }
  }
}

function stopRecognition() {
  if (!Recognition || !state.recognizing) return;
  try {
    Recognition.stop();
  } catch {
    /* already stopped */
  }
}

function syncRecognition() {
  if (!state.callActive) {
    stopRecognition();
    return;
  }
  if (!state.handsFree || state.muted || state.pttHeld || state.micBlocked) {
    if (!state.pttHeld) stopRecognition();
    return;
  }
  if (
    !["listening", "thinking"].includes(state.status) ||
    state.audioBusy ||
    document.hidden
  ) {
    stopRecognition();
    return;
  }
  startRecognition();
}

/* ------------------------------------------------------------------ status */
function statusLabel(value) {
  switch (value) {
    case "listening":
      if (!state.speechSupported) return "Call connected";
      if (state.muted) return "Muted";
      return state.handsFree ? "Listening..." : "Hold to talk";
    case "thinking":
      return "Thinking...";
    case "speaking":
      return "Speaking...";
    case "connecting":
      return "Connecting...";
    case "idle":
    default:
      return "Ready";
  }
}

function setStatus(value) {
  state.status = value;
  els.statusPill.dataset.state = value;
  els.statusText.textContent = statusLabel(value);
  if (value === "thinking") avatar.setEmotion("thoughtful");
  if (value === "speaking") stopRecognition();
  else syncRecognition();
}

/* ------------------------------------------------------------------ caption */
function showCaption(text, sticky = false) {
  clearTimeout(captionTimer);
  els.caption.textContent = text;
  els.caption.classList.toggle("visible", Boolean(text));
  if (text && !sticky) {
    captionTimer = setTimeout(hideCaption, 7000);
  }
}

function hideCaption() {
  clearTimeout(captionTimer);
  els.caption.classList.remove("visible");
}

/* -------------------------------------------------------------------- toast */
function toast(message, duration = 3400) {
  clearTimeout(toastTimer);
  els.toast.textContent = message;
  els.toast.classList.add("show");
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), duration);
}

/* --------------------------------------------------------------------- chat */
function scrollChat() {
  els.chatLog.scrollTop = els.chatLog.scrollHeight;
}

function renderMessageText(element, text) {
  element.textContent = "";
  element.dataset.raw = text;
  const actionPattern = /(\*[^*]+\*)/g;
  let lastIndex = 0;
  let match = actionPattern.exec(text);
  while (match) {
    if (match.index > lastIndex) {
      element.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const action = document.createElement("em");
    action.className = "action";
    action.textContent = match[1];
    element.append(action);
    lastIndex = actionPattern.lastIndex;
    match = actionPattern.exec(text);
  }
  if (lastIndex < text.length) {
    element.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function addChat(role, text, { scroll = true } = {}) {
  const row = document.createElement("div");
  row.className = `msg ${role}`;
  if (role !== "system") {
    const meta = document.createElement("span");
    meta.className = "msg-meta";
    meta.textContent = role === "assistant" ? "Madison" : "You";
    row.append(meta);
  }
  const body = document.createElement("span");
  body.className = "msg-text";
  renderMessageText(body, text);
  row.append(body);
  els.chatLog.append(row);
  while (els.chatLog.children.length > 140) {
    els.chatLog.firstElementChild?.remove();
  }
  if (scroll) scrollChat();
  return row;
}

function appendAssistantChat(text) {
  if (!state.currentAssistant || !state.currentAssistant.isConnected) {
    state.currentAssistant = addChat("assistant", text);
    return;
  }
  const body = state.currentAssistant.querySelector(".msg-text");
  if (body) {
    const raw = body.dataset.raw ? `${body.dataset.raw} ${text}` : text;
    renderMessageText(body, raw);
  }
  scrollChat();
}

function renderHistory(messages) {
  // An existing conversation is never replaced by a reconnect or refresh.
  if (els.chatLog.childElementCount > 0) return;
  state.currentAssistant = null;
  for (const message of messages || []) {
    if (message.role === "user" || message.role === "assistant") {
      addChat(message.role, message.content, { scroll: false });
    }
  }
  scrollChat();
}

/* ------------------------------------------------------------------ drawers */
function openDrawer(name) {
  closeDrawers();
  const drawer = name === "chat" ? els.chatDrawer : els.settingsDrawer;
  drawer.classList.add("open");
  drawer.setAttribute("aria-hidden", "false");
  els.scrim.hidden = false;
  if (name === "chat") {
    setTimeout(() => els.chatInput.focus(), 260);
  } else {
    refreshMemory();
  }
}

function closeDrawers() {
  for (const drawer of [els.chatDrawer, els.settingsDrawer]) {
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
  }
  els.scrim.hidden = true;
}

/* ----------------------------------------------------------------- settings */
function populateVoices(voices) {
  els.voiceSelect.innerHTML = "";
  const list = Array.isArray(voices) ? voices : [];
  if (state.voice && !list.some((voice) => voice.id === state.voice)) {
    list.unshift({ id: state.voice, label: state.voice });
  }
  for (const voice of list) {
    const option = document.createElement("option");
    option.value = voice.id;
    option.textContent = voice.label || voice.id;
    els.voiceSelect.append(option);
  }
  if (state.voice) els.voiceSelect.value = state.voice;
}

function updateMemoryUI(summary, count) {
  els.memorySummary.textContent = summary || "Nothing remembered yet.";
  els.memoryCount.textContent = Number.isFinite(count)
    ? `${count} message${count === 1 ? "" : "s"} stored`
    : "Not loaded";
}

async function refreshMemory() {
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/memory`);
    if (response.status === 404) {
      updateMemoryUI("", 0);
      return null;
    }
    if (!response.ok) throw new Error(`Memory request failed (${response.status})`);
    const data = await response.json();
    state.memory = data;
    updateMemoryUI(data.summary, data.message_count);
    if (Array.isArray(data.history) && data.history.length) {
      renderHistory(data.history);
    }
    return data;
  } catch (error) {
    console.warn(error);
    updateMemoryUI("", undefined);
    return null;
  }
}

async function loadConfig() {
  try {
    const response = await fetch("/api/config");
    if (!response.ok) throw new Error(`Config request failed (${response.status})`);
    const config = await response.json();
    state.config = config;
    if (!state.persona) state.persona = config.default_persona || "";
    if (!state.voice) state.voice = config.default_voice || "";
    els.personaInput.value = state.persona;
    populateVoices(config.voices);
    if (!config.brain_configured) {
      els.startNote.textContent =
        "Gemini is not configured yet. Add GEMINI_API_KEY to ai-call/.env, then restart the server.";
      els.startNote.classList.add("warning");
    }
  } catch (error) {
    console.warn(error);
    toast("Could not reach the Nova server.");
  }
}

function saveSettings() {
  const persona = els.personaInput.value.trim();
  const voice = els.voiceSelect.value;
  state.persona = persona;
  state.voice = voice;
  safeStorage.set("nova.persona", persona);
  safeStorage.set("nova.voice", voice);
  if (state.ws?.readyState === WebSocket.OPEN) {
    send({ type: "settings", persona, voice });
  }
  toast("Settings saved.");
  closeDrawers();
}

function newConversation() {
  if (state.callActive) endCall();
  state.sessionId = makeSessionId();
  safeStorage.set("nova.session", state.sessionId);
  state.memory = null;
  els.chatLog.innerHTML = "";
  state.currentAssistant = null;
  updateMemoryUI("", 0);
  closeDrawers();
  refreshMemory();
  toast("New conversation ready.");
}

async function forgetMemory() {
  if (!window.confirm("Forget this conversation's long-term memory?")) return;
  if (state.callActive) endCall();
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/clear`, {
      method: "POST",
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`Clear failed (${response.status})`);
    }
    state.memory = null;
    els.chatLog.innerHTML = "";
    updateMemoryUI("", 0);
    toast("Memory cleared.");
  } catch (error) {
    console.warn(error);
    toast("Could not clear memory. Is the server running?");
  }
}

/* ------------------------------------------------------------------- camera */
async function enableCamera() {
  if (state.cameraOn) return true;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast("This browser cannot open the camera here. HTTPS may be required.");
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    state.cameraStream = stream;
    els.selfVideo.srcObject = stream;
    await els.selfVideo.play().catch(() => {});
    state.cameraOn = true;
    updateCameraUI();
    return true;
  } catch (error) {
    console.warn("Camera unavailable", error);
    toast("Camera permission was not granted. The call still works without it.");
    state.cameraOn = false;
    updateCameraUI();
    return false;
  }
}

function disableCamera() {
  if (state.cameraStream) {
    for (const track of state.cameraStream.getTracks()) track.stop();
  }
  state.cameraStream = null;
  els.selfVideo.srcObject = null;
  state.cameraOn = false;
  updateCameraUI();
}

function toggleCamera() {
  if (state.cameraOn) disableCamera();
  else enableCamera();
}

function updateCameraUI() {
  els.pip.classList.toggle("camera-on", state.cameraOn);
  for (const button of [els.cameraBtn, els.pipCameraBtn]) {
    button.dataset.active = String(state.cameraOn);
    button.setAttribute("aria-pressed", String(state.cameraOn));
  }
  els.cameraLabel.textContent = state.cameraOn ? "Camera on" : "Camera";
}

/* ---------------------------------------------------------------- mic / PTT */
function updateMicUI() {
  const pushToTalk = !state.handsFree;
  const disabled = !state.speechSupported;
  els.micBtn.disabled = disabled;
  els.micBtn.dataset.active = String(
    disabled ? false : pushToTalk ? state.pttHeld : state.muted
  );
  els.micLabel.textContent = disabled
    ? "No mic"
    : pushToTalk
      ? "Hold"
      : state.muted
        ? "Unmute"
        : "Mute";
  els.micBtn.setAttribute(
    "aria-label",
    disabled
      ? "Voice input unavailable in this browser"
      : pushToTalk
        ? "Hold to talk"
        : state.muted
          ? "Unmute microphone"
          : "Mute microphone"
  );
}

function updateHandsFreeUI() {
  els.handsFreeBtn.dataset.active = String(state.handsFree);
  els.handsFreeBtn.setAttribute("aria-pressed", String(state.handsFree));
  els.handsFreeLabel.textContent = state.handsFree ? "Hands-free" : "Push-to-talk";
  updateMicUI();
}

function handleMicClick() {
  if (!state.callActive || !state.speechSupported || !state.handsFree) return;
  state.muted = !state.muted;
  updateMicUI();
  if (state.muted) stopRecognition();
  else syncRecognition();
  setStatus(state.status);
}

function handleMicDown(event) {
  if (!state.callActive || !state.speechSupported || state.handsFree) return;
  event.preventDefault();
  state.pttHeld = true;
  try {
    els.micBtn.setPointerCapture(event.pointerId);
  } catch {
    /* not all browsers support capture */
  }
  if (state.status === "speaking" || state.audioBusy) {
    send({ type: "interrupt" });
    state.pendingTurn = false;
    stopPlayback();
    setStatus("listening");
  }
  updateMicUI();
  startRecognition({ ptt: true });
}

function handleMicUp() {
  if (!state.pttHeld) return;
  state.pttHeld = false;
  stopRecognition();
  updateMicUI();
}

function toggleHandsFree() {
  state.handsFree = !state.handsFree;
  safeStorage.set("nova.handsfree", String(state.handsFree));
  updateHandsFreeUI();
  if (state.handsFree) {
    syncRecognition();
  } else {
    stopRecognition();
  }
  setStatus(state.status);
}

/* ------------------------------------------------------------------ playback */
function stopPlayback() {
  audioPlayer?.stop();
  state.audioBusy = false;
}

function handleAudioIdle() {
  state.audioBusy = false;
  if (state.serverTurnComplete || state.pendingListening) {
    state.pendingListening = false;
    setStatus("listening");
  }
}

/* --------------------------------------------------------------- websocket */
function wsUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws/call/${encodeURIComponent(state.sessionId)}`;
}

function send(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(payload));
  return true;
}

function connectWebSocket() {
  try {
    const ws = new WebSocket(wsUrl());
    state.ws = ws;

    ws.onopen = () => {
      send({ type: "start", persona: state.persona, voice: state.voice });
      setStatus("listening");
    };

    ws.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      handleServerEvent(payload);
    };

    ws.onerror = () => {
      toast("The call connection hit an error.");
    };

    ws.onclose = () => {
      if (state.ws === ws) state.ws = null;
      if (!state.callActive) return;
      toast("Call disconnected.");
      endCall();
    };
  } catch (error) {
    console.warn(error);
    toast("Could not open the call connection.");
    endCall();
  }
}

function handleServerEvent(message) {
  switch (message.type) {
    case "ready": {
      renderHistory(message.history || []);
      updateMemoryUI(message.summary || "", message.history?.length);
      if (!message.brain_configured) {
        toast("Gemini is not configured. Add GEMINI_API_KEY and restart.");
      }
      refreshMemory();
      break;
    }

    case "status": {
      if (message.value === "listening" && state.audioBusy) {
        state.pendingListening = true;
        break;
      }
      setStatus(message.value);
      break;
    }

    case "assistant_text": {
      appendAssistantChat(message.text || "");
      avatar.setEmotion(message.emotion || "neutral");
      if (message.speech) showCaption(message.speech);
      else hideCaption();
      break;
    }

    case "assistant_audio": {
      state.audioBusy = true;
      setStatus("speaking");
      audioPlayer?.enqueue({
        audio: message.audio,
        text: message.text,
        emotion: message.emotion,
        words: message.words,
      });
      break;
    }

    case "tts_fallback": {
      state.audioBusy = true;
      setStatus("speaking");
      avatar.setEmotion(message.emotion || "neutral");
      audioPlayer?.enqueue({
        audio: null,
        text: message.text,
        emotion: message.emotion,
      });
      break;
    }

    case "turn_complete": {
      state.serverTurnComplete = true;
      state.pendingTurn = false;
      state.currentAssistant = null;
      if (!state.audioBusy) setStatus("listening");
      clearTimeout(captionTimer);
      captionTimer = setTimeout(hideCaption, 2200);
      break;
    }

    case "interrupted": {
      stopPlayback();
      state.audioBusy = false;
      state.serverTurnComplete = true;
      state.currentAssistant = null;
      if (state.pendingTurn) {
        setStatus("thinking");
      } else {
        setStatus("listening");
      }
      break;
    }

    case "settings_saved": {
      if (message.persona) {
        state.persona = message.persona;
        els.personaInput.value = message.persona;
      }
      if (message.voice) {
        state.voice = message.voice;
        els.voiceSelect.value = message.voice;
      }
      break;
    }

    case "memory_updated": {
      updateMemoryUI(message.summary || "", message.message_count);
      break;
    }

    case "error": {
      toast(message.message || "Something went wrong.");
      addChat("system", message.message || "Something went wrong.", { scroll: true });
      state.pendingTurn = false;
      break;
    }

    case "pong":
      break;

    default:
      break;
  }
}

/* ------------------------------------------------------------- call control */
async function startCall() {
  if (state.callActive) return;
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (AudioContextClass) {
    if (!audioContext) {
      audioContext = new AudioContextClass();
      audioPlayer = new AudioPlayer(audioContext, avatar, handleAudioIdle);
    }
    if (audioContext.state === "suspended") {
      await audioContext.resume().catch(() => {});
    }
  } else {
    toast("This browser does not support the audio features Nova needs.");
  }

  state.callActive = true;
  state.muted = false;
  state.pttHeld = false;
  state.micBlocked = false;
  state.audioBusy = false;
  state.serverTurnComplete = true;
  state.pendingTurn = false;
  state.pendingListening = false;
  state.currentAssistant = null;
  closeDrawers();
  els.app.classList.add("is-live");
  setStatus("connecting");
  updateMicUI();
  connectWebSocket();
  enableCamera();
}

function endCall() {
  state.callActive = false;
  state.pttHeld = false;
  state.audioBusy = false;
  state.serverTurnComplete = true;
  state.pendingTurn = false;
  state.pendingListening = false;
  state.currentAssistant = null;
  closeDrawers();
  stopRecognition();
  stopPlayback();
  disableCamera();
  setStatus("idle");
  hideCaption();
  const ws = state.ws;
  state.ws = null;
  if (ws) {
    ws.onclose = null;
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "end" }));
      } catch {
        /* ignore */
      }
    }
    ws.close();
  }
  els.app.classList.remove("is-live");
}

/* --------------------------------------------------------------------- init */
function bindEvents() {
  els.startBtn.addEventListener("click", startCall);
  els.endBtn.addEventListener("click", endCall);

  els.micBtn.addEventListener("click", handleMicClick);
  els.micBtn.addEventListener("pointerdown", handleMicDown);
  for (const eventName of ["pointerup", "pointercancel", "pointerleave"]) {
    els.micBtn.addEventListener(eventName, handleMicUp);
  }

  els.cameraBtn.addEventListener("click", toggleCamera);
  els.pipCameraBtn.addEventListener("click", toggleCamera);
  els.handsFreeBtn.addEventListener("click", toggleHandsFree);

  els.chatBtn.addEventListener("click", () => openDrawer("chat"));
  els.settingsBtn.addEventListener("click", () => openDrawer("settings"));
  els.scrim.addEventListener("click", closeDrawers);
  for (const button of document.querySelectorAll("[data-close-drawer]")) {
    button.addEventListener("click", closeDrawers);
  }

  els.chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text) return;
    if (!state.callActive) {
      toast("Start the call first.");
      return;
    }
    els.chatInput.value = "";
    sendUserText(text, "text");
  });

  els.saveSettingsBtn.addEventListener("click", saveSettings);
  els.newConversationBtn.addEventListener("click", newConversation);
  els.forgetBtn.addEventListener("click", forgetMemory);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeDrawers();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopRecognition();
    else syncRecognition();
  });

  window.addEventListener("beforeunload", () => {
    if (state.cameraStream) {
      for (const track of state.cameraStream.getTracks()) track.stop();
    }
    if (state.ws) {
      try {
        state.ws.close();
      } catch {
        /* ignore */
      }
    }
  });
}

function sendUserText(text, source) {
  if (!state.callActive) {
    toast("Start the call first.");
    return;
  }
  addChat("user", text);
  state.currentAssistant = null;
  stopPlayback();
  state.serverTurnComplete = false;
  state.pendingTurn = true;
  const sent = send({
    type: source === "speech" ? "user_speech" : "user_text",
    text,
  });
  if (!sent) {
    toast("The call is not connected.");
    return;
  }
  setStatus("thinking");
}

function registerServiceWorker() {
  const secure = window.location.protocol === "https:" ||
    ["localhost", "127.0.0.1"].includes(window.location.hostname);
  if ("serviceWorker" in navigator && secure) {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("Service worker registration failed", error);
    });
  }
}

function init() {
  avatar = new Avatar(els.avatarCanvas, els.waveCanvas);
  setupRecognition();
  bindEvents();
  updateHandsFreeUI();
  updateMicUI();
  updateCameraUI();
  setStatus("idle");
  loadConfig();
  refreshMemory();
  registerServiceWorker();
}

init();
