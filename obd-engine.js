export const DTC_DICT = {
  P0133: "O2 Sensor Circuit Slow Response (Bank 1 Sensor 1)",
  P0300: "Random/Multiple Cylinder Misfire Detected",
  P0420: "Catalyst System Efficiency Below Threshold (Bank 1)",
  P0171: "System Too Lean (Bank 1)",
  P0115: "Engine Coolant Temperature Circuit Malfunction"
};

export class RingBuffer {
  constructor(cap) { this.cap = cap; this.buf = new Float32Array(cap); this.idx = 0; this.len = 0; }
  push(v) { this.buf[this.idx] = v; this.idx = (this.idx + 1) % this.cap; if (this.len < this.cap) this.len++; }
  forEachOrdered(fn) {
    const start = this.len < this.cap ? 0 : this.idx;
    for (let i = 0; i < this.len; i++) fn(this.buf[(start + i) % this.cap], i, this.len);
  }
}

export function parseElmDtcHex(raw) {
  const bytes = (raw.toUpperCase().match(/[0-9A-F]{2}/g) || []);
  const codes = [];
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] === "43" || bytes[i] === "47") {
      for (let j = i + 1; j + 1 < bytes.length; j += 2) {
        const b1 = parseInt(bytes[j], 16), b2 = parseInt(bytes[j + 1], 16);
        if (b1 === 0 && b2 === 0) continue;
        const prefix = ["P", "C", "B", "U"][(b1 >> 6) & 3];
        const code = `${prefix}${((b1 >> 4) & 3)}${(b1 & 0x0f).toString(16)}${b2.toString(16).padStart(2, "0")}`.toUpperCase();
        codes.push({ code, desc: DTC_DICT[code] || "Manufacturer / Generic OBD2 Fault" });
      }
      break;
    }
  }
  return codes;
}

export function parsePidBatchHex(rawHex) {
  const clean = rawHex.toUpperCase().replace(/[^0-9A-F]/g, "");
  const out = {};
  for (let i = 0; i <= clean.length - 6; i += 2) {
    if (clean.slice(i, i + 2) === "41") {
      const pid = clean.slice(i + 2, i + 4);
      if (pid === "0C" && i + 8 <= clean.length) {
        out.rpm = ((parseInt(clean.slice(i + 4, i + 6), 16) * 256) + parseInt(clean.slice(i + 6, i + 8), 16)) / 4;
        i += 6;
      } else if (pid === "0D" && i + 6 <= clean.length) {
        out.mph = parseInt(clean.slice(i + 4, i + 6), 16) * 0.621371;
        i += 4;
      } else if (pid === "05" && i + 6 <= clean.length) {
        out.coolantF = (parseInt(clean.slice(i + 4, i + 6), 16) - 40) * 1.8 + 32;
        i += 4;
      } else if (pid === "0F" && i + 6 <= clean.length) {
        out.iatF = (parseInt(clean.slice(i + 4, i + 6), 16) - 40) * 1.8 + 32;
        i += 4;
      }
    }
  }
  return out;
}

export class ObdEngine {
  constructor({ onFrame, onLog, onQueueChange, onStateChange, onDtcs }) {
    this.onFrame = onFrame;
    this.onLog = onLog;
    this.onQueueChange = onQueueChange;
    this.onStateChange = onStateChange;
    this.onDtcs = onDtcs;

    this.queue = [];
    this.busy = false;
    this.promptResolve = null;
    this.txChar = null;
    this.connected = false;
    this.batchSupported = true;
    this.backoffMs = 2000;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.torqueTimer = null;
    this.torqueUrl = localStorage.getItem("bk2_torque_url") || "http://localhost:8080/json";
    this.ema = { rpm: 0, mph: 0, tps: 0 };
    this.alpha = 0.25;
    this.coolantAlert = false;
    this.lastPacketTs = 0;
    this.audioEnabled = localStorage.getItem("bk2_audio") !== "0";
    this.audioCtx = null;
    this.lastChimeTs = 0;
    this.lastSpeakTs = 0;
    this.history = new RingBuffer(100);
    this.maint = JSON.parse(localStorage.getItem("bk2_maint") || "null") || [
      { id: "oil", name: "Synthetic Oil", rem: 3580, interval: 5000 },
      { id: "tire", name: "Tire Rotation", rem: 380, interval: 6000 },
      { id: "diff", name: "Trans / Diff Fluid", rem: 17600, interval: 30000 },
      { id: "plugs", name: "Iridium Spark Plugs", rem: 24500, interval: 45000 }
    ];
  }

  enqueue(cmd) {
    return new Promise((resolve) => {
      this.queue.push({ cmd, resolve });
      this.onQueueChange?.(this.queue.length);
      this.drain();
    });
  }

  async drain() {
    if (this.busy || !this.queue.length) return;
    this.busy = true;
    const { cmd, resolve } = this.queue.shift();
    this.onQueueChange?.(this.queue.length);
    if (!this.txChar) { this.busy = false; resolve(""); return; }
    try {
      const waitPrompt = new Promise((r) => {
        this.promptResolve = r;
        setTimeout(() => { if (this.promptResolve === r) { this.promptResolve = null; r(""); } }, 900);
      });
      const bytes = new TextEncoder().encode(cmd + "\r");
      await (this.txChar.writeValueWithoutResponse?.(bytes) ?? this.txChar.writeValue(bytes));
      resolve(await waitPrompt);
    } catch { resolve(""); }
    this.busy = false;
    this.drain();
  }

  handleNotifyText(txt) {
    if (this.promptResolve && txt.includes(">")) {
      const r = this.promptResolve; this.promptResolve = null; r(txt);
    }
    if (txt.includes("43") || txt.includes("47")) {
      const codes = parseElmDtcHex(txt);
      if (codes.length) this.onDtcs?.(codes);
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.connected) return;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      this.onLog?.(`BLE reconnect (${this.backoffMs}ms)`);
      this.backoffMs = Math.min(30000, this.backoffMs * 2);
      await this.connectBle(true);
    }, this.backoffMs);
  }

  async connectBle(silent = false) {
    if (!navigator.bluetooth) { this.onLog?.("WebBluetooth unavailable"); return; }
    try {
      const dev = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: ["0000fff0-0000-1000-8000-00805f9b34fb", "e7810a71-73ae-499d-8c15-faa9aef0c3f2"]
      });
      dev.addEventListener("gattserverdisconnected", () => {
        this.connected = false; this.txChar = null; this.stopPolling();
        this.onStateChange?.(); this.scheduleReconnect();
      });
      const server = await dev.gatt.connect();
      const svc = await server.getPrimaryService("0000fff0-0000-1000-8000-00805f9b34fb").catch(() => null);
      const chars = svc ? await svc.getCharacteristics() : [];
      this.txChar = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse) || null;
      const rx = chars.find((c) => c.properties.notify);
      if (rx) {
        await rx.startNotifications();
        rx.addEventListener("characteristicvaluechanged", (e) => this.handleNotifyText(new TextDecoder().decode(e.target.value)));
      }
      this.connected = true; this.backoffMs = 2000;
      for (const init of ["AT Z", "AT E0", "AT SP 0", "0100"]) await this.enqueue(init);
      this.startPolling();
      this.onStateChange?.();
      if (!silent) this.onLog?.(`ELM327 ready: ${dev.name || dev.id}`);
    } catch (e) {
      if (!silent) this.onLog?.(`BLE error: ${e.message}`);
      this.scheduleReconnect();
    }
  }

  startPolling() {
    this.stopPolling();
    this.pollTimer = setInterval(async () => {
      if (!this.connected) return;
      const t0 = performance.now();
      let raw = "";
      if (this.batchSupported) {
        raw = await this.enqueue("010C0D050F");
        if (/NO DATA|ERROR|\?/i.test(raw)) { this.batchSupported = false; this.onStateChange?.(); }
      }
      if (!this.batchSupported) {
        const parts = await Promise.all(["010C", "010D", "0105", "010F"].map((c) => this.enqueue(c)));
        raw = parts.join(" ");
      }
      const p = parsePidBatchHex(raw);
      this.ingest({
        rpm: p.rpm ?? this.ema.rpm,
        mph: p.mph ?? this.ema.mph,
        tps: this.ema.tps,
        coolantF: p.coolantF ?? 194,
        iatF: p.iatF ?? 52,
        volts: 14.1,
        rttMs: Math.round(performance.now() - t0)
      });
    }, 180);
  }

  stopPolling() { if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; } }

  startTorqueBridge() {
    if (this.torqueTimer) return;
    this.torqueTimer = setInterval(async () => {
      try {
        const r = await fetch(this.torqueUrl, { signal: AbortSignal.timeout(800) });
        if (!r.ok) return;
        const j = await r.json();
        this.ingest({
          rpm: Number(j.rpm ?? 0), mph: Number(j.mph ?? 0), tps: Number(j.tps ?? 0),
          timing: Number(j.timing ?? 0), rail: Number(j.rail ?? 0),
          coolantF: Number(j.coolantF ?? 194), oilF: Number(j.oilF ?? 180),
          iatF: Number(j.iatF ?? 52), ambientF: Number(j.ambientF ?? 52),
          volts: Number(j.volts ?? 14.1), gear: j.gear || "--", rttMs: 12
        });
      } catch {}
    }, 500);
  }

  playChime(freq = 880, dur = 0.16) {
    if (!this.audioEnabled || performance.now() - this.lastChimeTs < 1200) return;
    this.lastChimeTs = performance.now();
    const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) return;
    this.audioCtx = this.audioCtx || new Ctx();
    if (this.audioCtx.state === "suspended") this.audioCtx.resume().catch(() => {});
    const osc = this.audioCtx.createOscillator(), gain = this.audioCtx.createGain();
    osc.type = "triangle"; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.001, this.audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.14, this.audioCtx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, this.audioCtx.currentTime + dur);
    osc.connect(gain); gain.connect(this.audioCtx.destination);
    osc.start(); osc.stop(this.audioCtx.currentTime + dur + 0.02);
  }

  speak(text) {
    if (!this.audioEnabled || !("speechSynthesis" in window) || performance.now() - this.lastSpeakTs < 12000) return;
    this.lastSpeakTs = performance.now();
    const u = new SpeechSynthesisUtterance(text); u.rate = 1.05; u.volume = 0.85;
    window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
  }

  ingest(frame) {
    this.lastPacketTs = performance.now();
    this.ema.rpm = this.alpha * frame.rpm + (1 - this.alpha) * this.ema.rpm;
    this.ema.mph = this.alpha * frame.mph + (1 - this.alpha) * this.ema.mph;
    this.ema.tps = this.alpha * (frame.tps ?? 0) + (1 - this.alpha) * this.ema.tps;
    this.history.push(this.ema.rpm);

    if (!this.coolantAlert && frame.coolantF >= 225) this.coolantAlert = true;
    else if (this.coolantAlert && frame.coolantF <= 218) this.coolantAlert = false;

    if (this.coolantAlert) { this.playChime(1046, 0.25); this.speak(`Warning: Coolant temperature ${Math.round(frame.coolantF)} degrees`); }
    else if (frame.rpm >= 6200) { this.playChime(1320, 0.11); }

    this.onFrame?.({ ...frame, ema: { ...this.ema }, coolantAlert: this.coolantAlert, history: this.history });
  }

  resetMaintenance(id) {
    const item = this.maint.find((m) => m.id === id);
    if (item) { item.rem = item.interval; localStorage.setItem("bk2_maint", JSON.stringify(this.maint)); }
  }
}
