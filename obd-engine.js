const NUS_SERVICE = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_TX_CHAR = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_RX_CHAR = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
const NUS_AUX_CHAR = "6e400004-b5a3-f393-e0a9-e50e24dcca9e";

const COMMON_BLE_SERVICES = [
  NUS_SERVICE,
  "0000fff0-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "0000ffd0-0000-1000-8000-00805f9b34fb",
  "0000ae00-0000-1000-8000-00805f9b34fb",
  "0000abf0-0000-1000-8000-00805f9b34fb",
  "000018f0-0000-1000-8000-00805f9b34fb",
  "0000fee0-0000-1000-8000-00805f9b34fb",
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
  "49535343-fe7d-4ae5-8fa9-9fafd205e455",
  "0000fef5-0000-1000-8000-00805f9b34fb"
];

const PID_SPECS = [
  { pid: "010C", key: "rpm", min: 0, max: 9500 },
  { pid: "010D", key: "mph", min: 0, max: 240 },
  { pid: "0105", key: "coolantF", min: -40, max: 320 },
  { pid: "010F", key: "iatF", min: -40, max: 280 },
  { pid: "0111", key: "tps", min: 0, max: 100 },
  { pid: "010E", key: "timing", min: -64, max: 64 },
  { pid: "0123", key: "rail", min: 0, max: 40000 },
  { pid: "0142", key: "volts", min: 4, max: 20 },
  { pid: "0146", key: "ambientF", min: -40, max: 170 },
  { pid: "015C", key: "oilF", min: -40, max: 350 },
  { pid: "0104", key: "load", min: 0, max: 100 },
  { pid: "010B", key: "mapKpa", min: 0, max: 300 },
  { pid: "0110", key: "mafGs", min: 0, max: 650 }
];

const DTC_DICT = {
  P0133: "O2 Sensor Slow Response (B1S1)",
  P0300: "Random/Multiple Cylinder Misfire",
  P0420: "Catalyst System Efficiency Below Threshold",
  P0171: "System Too Lean (Bank 1)",
  P0115: "Engine Coolant Temp Circuit"
};

class RingBuffer {
  constructor(size = 100) {
    this.size = size;
    this.buf = new Float32Array(size);
    this.idx = 0;
    this.count = 0;
  }
  push(v) {
    this.buf[this.idx] = v;
    this.idx = (this.idx + 1) % this.size;
    this.count = Math.min(this.size, this.count + 1);
  }
  forEachOrdered(fn) {
    const n = this.count;
    const start = (this.idx - n + this.size) % this.size;
    for (let i = 0; i < n; i++) fn(this.buf[(start + i) % this.size], i, n);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ObdEngine {
  constructor({ onFrame, onLog, onQueueChange, onDtcs, onStateChange, onCapabilities } = {}) {
    this.version = "v87-ad20-fs";
    this.onFrame = onFrame;
    this.onLog = onLog;
    this.onQueueChange = onQueueChange;
    this.onDtcs = onDtcs;
    this.onStateChange = onStateChange;
    this.onCapabilities = onCapabilities;

    this.device = null;
    this.server = null;
    this.txChar = null;
    this.rxChar = null;
    this.auxChar = null;
    this.connected = false;
    this.connecting = false;
    this.connectPromise = null;
    this.manualDisconnect = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;

    this._gattChain = Promise.resolve();
    this._gattInFlight = false;
    this._writeMode = "noResp";
    this._consecutiveGattErrs = 0;
    this._recoveringGatt = false;
    this._pollPausedUntil = 0;
    this._gattBusyStreak = 0;
    this._pollIntervalMs = 360;
    this._lastTxFailLogAt = 0;
    this._lastElmLogAt = 0;
    this._protocolFallbackTried = false;
    this._isoTpBuffer = "";

    this._telemetryGuardTimer = null;
    this._telemetryFailSafeStage = 0;
    this._decodedPidFrames = 0;
    this._lastDecodedPidAt = 0;
    this._auxProbed = false;

    this.queue = [];
    this.busy = false;
    this.promptWaiter = null;
    this.rxBuffer = "";
    this.lastCmd = "";
    this.supportedPids = new Set();
    this._noDataCounts = Object.create(null);
    this.lastCapsResetAt = 0;
    this.pollTimer = null;
    this.watchdogTimer = null;
    this.torqueTimer = null;
    this.audioEnabled = localStorage.getItem("bk2_audio") !== "0";
    this.lastPacketTs = 0;
    this.lastRxTs = 0;
    this.lastCmdSentAt = 0;
    this.rawLogCount = 0;

    this.capabilities = {
      elmReady: false,
      mode01: true,
      mode03: "unknown",
      mode04: "unknown",
      mode06: "unknown",
      mode07: "unknown",
      pids: Object.fromEntries(PID_SPECS.map((p) => [p.key, "unknown"]))
    };

    this._sampleWindow = new Map();
    this.history = new RingBuffer(100);
    this.ema = { rpm: 0, tps: 0 };
    this.state = {
      rpm: 0, mph: 0, tps: 0, timing: 0, rail: 0,
      coolantF: 0, oilF: null, iatF: 0, ambientF: null,
      volts: 0, load: 0, mapKpa: 0, mafGs: 0,
      gear: "--", rttMs: null, coolantAlert: false, verifiedCount: 0,
      ecuLive: false, decodedPidFrames: 0
    };

    this.maint = [
      { name: "Engine Oil & Filter", rem: 3200, interval: 5000 },
      { name: "Air Filter / Intake", rem: 9400, interval: 15000 },
      { name: "Brake Fluid Flush", rem: 14000, interval: 24000 }
    ];

    this._bindAutoReconnectTriggers();
  }

  log(msg) { this.onLog?.(msg); }
  emitQueue() { this.onQueueChange?.(this.queue.length); }
  emitState() { this.onStateChange?.(); }
  emitCaps() { this.onCapabilities?.({ ...this.capabilities, pids: { ...this.capabilities.pids } }); }

  _enqueueGatt(fn) {
    const run = this._gattChain.then(async () => {
      while (this._gattInFlight) await sleep(35);
      this._gattInFlight = true;
      try { return await fn(); }
      finally { this._gattInFlight = false; }
    });
    this._gattChain = run.catch(() => {});
    return run;
  }

  resetCapabilities(force = false) {
    const now = Date.now();
    if (!force && now - this.lastCapsResetAt < 8000) return;
    this.lastCapsResetAt = now;

    this.supportedPids.clear();
    this._noDataCounts = Object.create(null);
    this._gattBusyStreak = 0;
    this._consecutiveGattErrs = 0;
    this._protocolFallbackTried = false;
    this._pollIntervalMs = 360;
    this.capabilities.mode03 = "unknown";
    this.capabilities.mode04 = "unknown";
    this.capabilities.mode06 = "unknown";
    this.capabilities.mode07 = "unknown";
    for (const spec of PID_SPECS) this.capabilities.pids[spec.key] = "unknown";
    this.emitCaps();
    if (this.connected && this.txChar) this._initElm327();
  }

  _bindAutoReconnectTriggers() {
    const trySilent = () => {
      if (!this.connected && !this.connecting && !this.manualDisconnect && navigator.onLine !== false) {
        this.tryPermittedReconnect();
      }
    };
    window.addEventListener("online", trySilent);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") trySilent();
    });
  }

  async tryPermittedReconnect() {
    if (this.connected || this.connecting || this.manualDisconnect) return false;
    try {
      if (typeof navigator.bluetooth?.getDevices === "function") {
        const permitted = await navigator.bluetooth.getDevices();
        const match = permitted.find((d) => /ad20|gwscan|obd|elm|vlink|stn|veepeak|carista|obdlink/i.test(d.name || "")) || permitted[0];
        if (match) {
          this.device = match;
          this.device.removeEventListener("gattserverdisconnected", this._onDisconnected);
          this.device.addEventListener("gattserverdisconnected", this._onDisconnected);
          await this.connectBle(true);
          return true;
        }
      }
    } catch {}
    return false;
  }

  async _attachNotifications(rx, aux) {
    this._detachNotifications();
    this.rxChar = rx;
    this.auxChar = aux || null;

    if (this.rxChar?.properties?.notify || this.rxChar?.properties?.indicate) {
      await this._enqueueGatt(() => this.rxChar.startNotifications());
      this.rxChar.addEventListener("characteristicvaluechanged", this._onNotifyPrimary);
    }

    if (this.auxChar && (this.auxChar.properties?.notify || this.auxChar.properties?.indicate)) {
      try {
        await this._enqueueGatt(() => this.auxChar.startNotifications());
        this.auxChar.addEventListener("characteristicvaluechanged", this._onNotifyAux);
      } catch (err) {
        this.log(`AUX notify skip: ${err?.message || err}`);
        this.auxChar = null;
      }
    }
  }

  _detachNotifications() {
    if (this.rxChar?.removeEventListener) {
      this.rxChar.removeEventListener("characteristicvaluechanged", this._onNotifyPrimary);
    }
    if (this.auxChar?.removeEventListener) {
      this.auxChar.removeEventListener("characteristicvaluechanged", this._onNotifyAux);
    }
  }

  _clearTimers() {
    this._stopPolling();
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
    clearInterval(this._telemetryGuardTimer);
    this._telemetryGuardTimer = null;
  }

  async connectBle(isAuto = false) {
    if (!navigator.bluetooth) {
      this.log("Web Bluetooth unavailable in this browser.");
      return;
    }
    if (this.connectPromise) return this.connectPromise;

    this.manualDisconnect = false;
    clearTimeout(this.reconnectTimer);

    this.connectPromise = (async () => {
      this.connecting = true;
      try {
        if (!this.device || !isAuto) {
          if (isAuto) return;
          this.device = await navigator.bluetooth.requestDevice({
            acceptAllDevices: true,
            optionalServices: COMMON_BLE_SERVICES
          });
          this.device.removeEventListener("gattserverdisconnected", this._onDisconnected);
          this.device.addEventListener("gattserverdisconnected", this._onDisconnected);
        }

        if (this.device.gatt?.connected) {
          this.server = this.device.gatt;
        } else {
          this.log(`Connecting BLE: ${this.device.name || this.device.id}`);
          this.server = await this._enqueueGatt(() => this.device.gatt.connect());
        }

        const { tx, rx, aux, serviceUuid } = await this._discoverUart(this.server);
        if (!tx) throw new Error("No writable BLE UART characteristic found.");

        this.txChar = tx;
        const props = this.txChar.properties || {};
        this._writeMode = props.writeWithoutResponse ? "noResp" : "withResp";

        await this._attachNotifications(rx, aux);

        this.connected = true;
        this.reconnectAttempt = 0;
        this.rawLogCount = 0;
        this._gattBusyStreak = 0;
        this._consecutiveGattErrs = 0;
        this._protocolFallbackTried = false;
        this._pollIntervalMs = 360;
        this._decodedPidFrames = 0;
        this._lastDecodedPidAt = 0;
        this._auxProbed = false;
        this.state.ecuLive = false;
        this.state.decodedPidFrames = 0;
        this.rxBuffer = "";
        this._isoTpBuffer = "";
        this.queue = [];
        this.busy = false;
        this.resetCapabilities(true);
        this.log(
          `[${this.version}] BLE ready via ${serviceUuid} (${this._writeMode}) ` +
          `TX=${this.txChar.uuid} RX=${this.rxChar?.uuid || "none"} AUX=${this.auxChar?.uuid || "none"}`
        );
        this.emitState();

        await this._initElm327();
        this._startPolling();
        this._startLinkWatchdog();
        this._armTelemetryFailSafe();
      } catch (err) {
        const msg = String(err?.message || err);
        this.connected = false;
        this.emitState();
        if (!/cancelled|chooser/i.test(msg)) this.log(`BLE err: ${msg}`);
        if (!this.manualDisconnect && !/cancelled|chooser/i.test(msg)) this._scheduleReconnect();
      } finally {
        this.connecting = false;
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  async disconnectBle() {
    this.manualDisconnect = true;
    clearTimeout(this.reconnectTimer);
    this._clearTimers();
    this._resolvePrompt();
    this.busy = false;
    this.queue = [];
    this.emitQueue();
    this._detachNotifications();
    if (this.device?.gatt?.connected) {
      try { this.device.gatt.disconnect(); } catch {}
    }
    this.connected = false;
    this.state.ecuLive = false;
    this.emitState();
  }

  async _discoverUart(server) {
    try {
      const nus = await server.getPrimaryService(NUS_SERVICE);
      const tx = await nus.getCharacteristic(NUS_TX_CHAR);
      const rx = await nus.getCharacteristic(NUS_RX_CHAR);
      let aux = null;
      try { aux = await nus.getCharacteristic(NUS_AUX_CHAR); } catch {}
      return { tx, rx, aux, serviceUuid: "Nordic UART (NUS)" };
    } catch {}

    let services = [];
    try {
      services = await server.getPrimaryServices();
    } catch {
      for (const uuid of COMMON_BLE_SERVICES) {
        try { services.push(await server.getPrimaryService(uuid)); } catch {}
      }
    }

    let fallbackWrite = null;
    let fallbackNotify = null;
    let fallbackSvc = "none";

    for (const svc of services) {
      let chars = [];
      try { chars = await svc.getCharacteristics(); } catch { continue; }
      const writeChar = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      const notifyChar = chars.find((c) => c.properties.notify || c.properties.indicate);
      if (writeChar && notifyChar) return { tx: writeChar, rx: notifyChar, aux: null, serviceUuid: svc.uuid };
      if (writeChar && !fallbackWrite) { fallbackWrite = writeChar; fallbackSvc = svc.uuid; }
      if (notifyChar && !fallbackNotify) fallbackNotify = notifyChar;
    }
    return { tx: fallbackWrite, rx: fallbackNotify || fallbackWrite, aux: null, serviceUuid: fallbackSvc };
  }

  _onDisconnected = () => {
    this.connected = false;
    this.state.ecuLive = false;
    this.busy = false;
    this._clearTimers();
    this._detachNotifications();
    this._resolvePrompt();
    this.log("BLE disconnected — reconnecting when discoverable.");
    this.emitState();
    if (!this.manualDisconnect && !this._recoveringGatt) this._scheduleReconnect();
  };

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(10000, 1200 * Math.pow(1.45, this.reconnectAttempt++));
    this.reconnectTimer = setTimeout(async () => {
      if (this.connected || this.connecting || this.manualDisconnect || this._recoveringGatt) return;
      const reconnected = await this.tryPermittedReconnect();
      if (!reconnected && this.device) this.connectBle(true);
    }, delay);
  }

  _decodeSidebandBinaryFrame(bytes) {
    if (!bytes || bytes.length < 2) return null;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
    const match = hex.match(/(41(?:00|04|05|0B|0C|0D|0E|0F|10|11|20|23|40|42|46|5C)[0-9A-F]{2,12})/);
    return match ? match[1] : null;
  }

  _decodeNotifyValue(value) {
    if (!value) return { text: "", isBinary: false, hex: "", bytes: null };
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ").toUpperCase();
    let printable = 0;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 9 || b === 10 || b === 13 || b === 62 || (b >= 32 && b <= 126)) printable++;
    }
    if (bytes.length > 0 && printable / bytes.length >= 0.7) {
      return {
        text: new TextDecoder("utf-8", { fatal: false }).decode(bytes),
        isBinary: false,
        hex,
        bytes
      };
    }
    const embedded = this._decodeSidebandBinaryFrame(bytes);
    return {
      text: embedded ? `${embedded}\r>` : `${hex}\r>`,
      isBinary: true,
      hex,
      bytes
    };
  }

  _handleNotify(source, ev) {
    this.lastRxTs = performance.now();
    const { text, isBinary, hex } = this._decodeNotifyValue(ev.target.value);
    if (!text) return;

    if (this.rawLogCount < 80) {
      this.rawLogCount++;
      this.log(isBinary ? `RX[${source}] hex=${hex}` : `RX[${source}]: ${JSON.stringify(text)}`);
    }

    this.rxBuffer += text;
    if (this.rxBuffer.includes(">")) {
      const parts = this.rxBuffer.split(">");
      this.rxBuffer = parts.pop() || "";
      for (const raw of parts) {
        const cleaned = raw.replace(/[\r\n]/g, " ").trim();
        if (cleaned) this._parseElmResponse(cleaned);
      }
      this._resolvePrompt();
    } else if (/[\r\n]/.test(this.rxBuffer)) {
      const lines = this.rxBuffer.split(/[\r\n]+/);
      this.rxBuffer = lines.pop() || "";
      for (const line of lines) {
        const cleaned = line.trim();
        if (cleaned) this._parseElmResponse(cleaned);
      }
    }
  }

  _onNotifyPrimary = (ev) => this._handleNotify("0003", ev);
  _onNotifyAux = (ev) => this._handleNotify("0004", ev);

  _resolvePrompt() {
    if (this.promptWaiter) {
      const fn = this.promptWaiter;
      this.promptWaiter = null;
      fn();
    }
  }

  enqueue(cmd) {
    const norm = String(cmd).trim().toUpperCase();
    if (norm === "03" && this.capabilities.mode03 === "unsupported") return;
    if (norm === "04" && this.capabilities.mode04 === "unsupported") return;
    if (norm === "06" && this.capabilities.mode06 === "unsupported") return;
    if (norm === "07" && this.capabilities.mode07 === "unsupported") return;
    if (this.queue.length >= 14) return;
    if (!this.queue.includes(norm)) this.queue.push(norm);
    this.emitQueue();
    this._drainQueue();
  }

  async _drainQueue() {
    if (this.busy || !this.connected || !this.txChar || !this.queue.length || this._recoveringGatt) return;
    this.busy = true;
    const drainGuard = setTimeout(() => {
      this.busy = false;
      this._resolvePrompt();
      if (this.connected && !this._recoveringGatt && this.queue.length) this._drainQueue();
    }, 9000);

    try {
      while (this.connected && !this._recoveringGatt && this.queue.length) {
        const cmd = this.queue.shift();
        this.emitQueue();
        await this._writeCmd(cmd);
        if (this.connected && this.queue.length) {
          await sleep(this._gattBusyStreak > 0 ? 200 : 55);
        }
      }
    } finally {
      clearTimeout(drainGuard);
      this.busy = false;
      this.emitQueue();
    }
  }

  async _invokeCharWrite(payload, mode) {
    const props = this.txChar.properties || {};
    if (mode === "noResp" && typeof this.txChar.writeValueWithoutResponse === "function") {
      return this.txChar.writeValueWithoutResponse(payload);
    }
    if (mode === "withResp") {
      if (typeof this.txChar.writeValueWithResponse === "function") return this.txChar.writeValueWithResponse(payload);
      if (typeof this.txChar.writeValue === "function") return this.txChar.writeValue(payload);
    }
    if (props.write && typeof this.txChar.writeValueWithResponse === "function") return this.txChar.writeValueWithResponse(payload);
    if (props.writeWithoutResponse && typeof this.txChar.writeValueWithoutResponse === "function") return this.txChar.writeValueWithoutResponse(payload);
    return this.txChar.writeValue(payload);
  }

  async _writeRawGatt(payload) {
    const props = this.txChar.properties || {};
    const modes = this._writeMode === "noResp"
      ? (props.writeWithoutResponse ? ["noResp", "withResp"] : ["withResp"])
      : (props.write ? ["withResp", "noResp"] : ["noResp"]);

    let lastErr = null;
    for (const mode of modes) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const chunkSize = 20;
          for (let i = 0; i < payload.length; i += chunkSize) {
            await this._invokeCharWrite(payload.slice(i, i + chunkSize), mode);
          }
          this._consecutiveGattErrs = 0;
          this._gattBusyStreak = 0;
          this._writeMode = mode;
          return true;
        } catch (err) {
          lastErr = err;
          if (/already in progress|gatt operation/i.test(String(err?.message || err))) {
            this._consecutiveGattErrs++;
            this._gattBusyStreak++;
            await sleep(180 * (attempt + 1));
            continue;
          }
          break;
        }
      }
    }
    throw lastErr || new Error("GATT write failed.");
  }

  async _recoverGattStall() {
    if (this._recoveringGatt || !this.device || this.manualDisconnect) return;
    this._recoveringGatt = true;
    this._pollPausedUntil = performance.now() + 2600;
    this.queue = [];
    this.busy = false;
    this._resolvePrompt();
    this.emitQueue();
    this.log("GATT stalled — cycling link & switching write mode.");

    try {
      this._detachNotifications();
      if (this.device.gatt?.connected) { try { this.device.gatt.disconnect(); } catch {} }
      await sleep(550);

      this.server = await this._enqueueGatt(() => this.device.gatt.connect());
      const { tx, rx, aux, serviceUuid } = await this._discoverUart(this.server);
      if (!tx) throw new Error("No writable BLE UART characteristic found.");
      this.txChar = tx;
      this._writeMode = this._writeMode === "withResp" ? "noResp" : "withResp";

      await this._attachNotifications(rx, aux);

      this.connected = true;
      this.rxBuffer = "";
      this._consecutiveGattErrs = 0;
      this._gattBusyStreak = 0;
      this.log(`GATT recovered (${this._writeMode}) via ${serviceUuid}`);
      this.emitState();
      await this._initElm327();
    } catch (err) {
      this.connected = false;
      this.emitState();
      this.log(`GATT recovery err: ${err?.message || err}`);
      this._scheduleReconnect();
    } finally {
      this._recoveringGatt = false;
    }
  }

  async _writeCmd(cmd) {
    if (!this.connected || !this.txChar || this._recoveringGatt) return;
    this.lastCmd = cmd;
    const payload = new TextEncoder().encode(`${cmd}\r`);
    this.lastCmdSentAt = performance.now();

    try {
      await this._enqueueGatt(() => this._writeRawGatt(payload));
    } catch (err) {
      this._gattBusyStreak++;
      this._pollIntervalMs = Math.min(1100, this._pollIntervalMs + 200);
      this._restartPollingIfNeeded();
      const now = Date.now();
      if (now - this._lastTxFailLogAt > 2500) {
        this._lastTxFailLogAt = now;
        this.log(`TX fail (${cmd}): ${err?.message || err}`);
      }
      if (this._consecutiveGattErrs >= 6) this._recoverGattStall();
      else await sleep(260);
      return;
    }

    if (this._pollIntervalMs > 360) {
      this._pollIntervalMs = Math.max(360, this._pollIntervalMs - 80);
      this._restartPollingIfNeeded();
    }

    const waitMs = cmd === "ATZ" ? 2000 : 850;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        if (this.promptWaiter === done) this.promptWaiter = null;
        resolve();
      }, waitMs);
      const done = () => { clearTimeout(t); resolve(); };
      this.promptWaiter = done;
    });
  }

  async _initElm327() {
    for (const cmd of ["ATZ", "ATE0", "ATL0", "ATS0", "ATSP0", "ATCAF1", "ATDP", "ATRV", "0100", "010C", "010D", "0105"]) {
      if (!this.queue.includes(cmd)) this.queue.push(cmd);
    }
    this.emitQueue();
    this._drainQueue();
  }

  _startLinkWatchdog() {
    clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (!this.connected || this._recoveringGatt) return;
      if (!this.lastRxTs || performance.now() - this.lastRxTs > 6000) {
        this.enqueue("ATRV");
        this.enqueue("010C");
        if (!this._protocolFallbackTried) {
          this._protocolFallbackTried = true;
          this.enqueue("ATSP6");
          this.enqueue("010C");
        }
      }
    }, 6000);
  }

  async _probeAuxSideband() {
    if (this._auxProbed || !this.auxChar?.properties) return;
    const canWrite = this.auxChar.properties.write || this.auxChar.properties.writeWithoutResponse;
    if (!canWrite) return;
    this._auxProbed = true;
    try {
      const probe = new TextEncoder().encode("ATRV\r");
      if (this.auxChar.properties.writeWithoutResponse && typeof this.auxChar.writeValueWithoutResponse === "function") {
        await this._enqueueGatt(() => this.auxChar.writeValueWithoutResponse(probe));
      } else if (typeof this.auxChar.writeValueWithResponse === "function") {
        await this._enqueueGatt(() => this.auxChar.writeValueWithResponse(probe));
      } else if (typeof this.auxChar.writeValue === "function") {
        await this._enqueueGatt(() => this.auxChar.writeValue(probe));
      }
      this.log("AUX[0004] probe sent (ATRV\\r).");
    } catch (err) {
      this.log(`AUX[0004] probe skipped: ${err?.message || err}`);
    }
  }

  _armTelemetryFailSafe() {
    clearInterval(this._telemetryGuardTimer);
    this._telemetryFailSafeStage = 0;

    this._telemetryGuardTimer = setInterval(() => {
      if (!this.connected || this._recoveringGatt || document.hidden) return;
      const now = performance.now();
      const rxAlive = this.lastRxTs && (now - this.lastRxTs) < 6500;
      const pidStale = !this._lastDecodedPidAt || (now - this._lastDecodedPidAt) > 7500;

      if (!rxAlive && this.queue.length === 0) {
        this.enqueue("ATRV");
        this.enqueue("010C");
        return;
      }

      if (rxAlive && pidStale) {
        this._telemetryFailSafeStage++;
        this.log(`Fail-safe #${this._telemetryFailSafeStage}: RX active without decoded ECU PIDs.`);

        if (this._telemetryFailSafeStage === 1) {
          for (const cmd of ["ATE0", "ATL0", "ATS0", "ATCAF1", "ATAR", "010C", "010D", "0105"]) {
            this.enqueue(cmd);
          }
        } else if (this._telemetryFailSafeStage === 2) {
          for (const cmd of ["ATSP6", "ATSH7DF", "010C", "010D"]) {
            this.enqueue(cmd);
          }
        } else if (this._telemetryFailSafeStage === 3) {
          this._probeAuxSideband();
          this.enqueue("ATDPN");
          this.enqueue("0101");
        } else {
          this._writeMode = this._writeMode === "noResp" ? "withResp" : "noResp";
          this._telemetryFailSafeStage = 0;
          this._recoverGattStall?.();
        }
      }
    }, 4500);
  }

  _markBitmapPids(basePid, hexData) {
    const mask = parseInt(hexData.slice(0, 8), 16);
    if (!Number.isFinite(mask)) return;
    const baseNum = parseInt(basePid.slice(2), 16);
    for (let bit = 0; bit < 32; bit++) {
      if ((mask >>> (31 - bit)) & 1) {
        this.supportedPids.add(`01${(baseNum + bit + 1).toString(16).toUpperCase().padStart(2, "0")}`);
      }
    }
    for (const spec of PID_SPECS) {
      if (this.supportedPids.has(spec.pid)) this.capabilities.pids[spec.key] = "supported";
    }
    this.emitCaps();
  }

  _startPolling() {
    this._stopPolling();
    let i = 0;
    this.pollTimer = setInterval(() => {
      if (!this.connected || this._recoveringGatt || performance.now() < this._pollPausedUntil) return;
      if (this.busy || this.queue.length > 2) return;
      const activeSpecs = PID_SPECS.filter((s) => this.capabilities.pids[s.key] !== "unsupported");
      const pool = activeSpecs.length ? activeSpecs : PID_SPECS.slice(0, 6);
      this.enqueue(pool[i++ % pool.length].pid);
    }, this._pollIntervalMs);
  }

  _restartPollingIfNeeded() {
    if (this.pollTimer && this.connected) this._startPolling();
  }

  _stopPolling() {
    clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  startTorqueBridge() {
    if (this.torqueTimer) {
      clearInterval(this.torqueTimer);
      this.torqueTimer = null;
      this.emitState();
      return;
    }
    this.torqueTimer = setInterval(async () => {
      try {
        const r = await fetch("http://127.0.0.1:8080/torque", { cache: "no-store" });
        if (!r.ok) return;
        this.ingest(await r.json());
      } catch {}
    }, 500);
    this.emitState();
  }

  _verifyReading(key, value) {
    const spec = PID_SPECS.find((p) => p.key === key);
    if (spec && (typeof value !== "number" || !Number.isFinite(value) || value < spec.min || value > spec.max)) {
      return { verified: false, value: null };
    }
    const win = this._sampleWindow.get(key) || [];
    win.push(value);
    if (win.length > 3) win.shift();
    this._sampleWindow.set(key, win);

    if (win.length < 3) return { verified: false, value: win[win.length - 1] };
    const sorted = [...win].sort((a, b) => a - b);
    const spread = Math.max(...win) - Math.min(...win);
    const tol = key === "rpm" ? 350 : key === "rail" ? 450 : 8;
    return { verified: spread <= tol, value: sorted[1] };
  }

  _parseElmResponse(line) {
    const nowMs = Date.now();
    if (nowMs - this._lastElmLogAt > 400) {
      this._lastElmLogAt = nowMs;
      this.log(`ELM: ${line}`);
    }

    if (/ELM327|STN|OK|SEARCHING|BUS INIT/i.test(line)) {
      this.capabilities.elmReady = true;
      this.emitCaps();
    }

    if (/NO DATA|ERROR|\?|UNABLE TO CONNECT|BUS INIT.*ERROR|STOPPED/i.test(line)) {
      const cmd = this.lastCmd;
      this._noDataCounts[cmd] = (this._noDataCounts[cmd] || 0) + 1;
      if (this._noDataCounts[cmd] >= 8) {
        if (cmd === "03") this.capabilities.mode03 = "unsupported";
        else if (cmd === "04") this.capabilities.mode04 = "unsupported";
        else if (cmd === "06") this.capabilities.mode06 = "unsupported";
        else if (cmd === "07") this.capabilities.mode07 = "unsupported";
        else {
          const spec = PID_SPECS.find((p) => p.pid === cmd);
          if (spec) this.capabilities.pids[spec.key] = "unsupported";
        }
        this.emitCaps();
      }
      return;
    }

    const rttMs = this.lastCmdSentAt ? Math.round(performance.now() - this.lastCmdSentAt) : null;
    const patch = { rttMs };

    const voltMatch = line.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:V|VDC|VOLT(?:S)?)/i);
    if (voltMatch) {
      const v = parseFloat(voltMatch[1]);
      patch.volts = v > 100 ? v / 1000 : v;
      this.ingest(patch);
      return;
    }

    const tokens = line.trim().split(/\s+/);
    let hex = line.replace(/[^0-9A-Fa-f]/g, "").toUpperCase();
    if (tokens.length >= 3 && /^7E[89ABCDEF]$/i.test(tokens[0])) {
      const payload = tokens.slice(1).filter((t) => /^[0-9A-F]{2}$/i.test(t));
      const pci = parseInt(payload[0] || "0", 16);
      if ((pci >> 4) === 0) hex = payload.slice(1).join("");
      else if ((pci >> 4) === 1) { this._isoTpBuffer = payload.slice(2).join(""); return; }
      else if ((pci >> 4) === 2) { this._isoTpBuffer += payload.slice(1).join(""); hex = this._isoTpBuffer; }
    }

    if (hex.startsWith("43") || hex.startsWith("47")) {
      if (hex.startsWith("43")) this.capabilities.mode03 = "supported";
      if (hex.startsWith("47")) this.capabilities.mode07 = "supported";
      this.emitCaps();
      const codes = [];
      for (let i = 2; i + 3 <= hex.length; i += 4) {
        const raw = parseInt(hex.slice(i, i + 4), 16);
        if (!raw) continue;
        const type = ["P", "C", "B", "U"][(raw >> 14) & 3];
        const code = `${type}${((raw >> 12) & 3)}${((raw >> 8) & 15).toString(16)}${((raw >> 4) & 15).toString(16)}${(raw & 15).toString(16)}`.toUpperCase();
        codes.push({ code, desc: DTC_DICT[code] || "ECU Diagnostic Code" });
      }
      this.onDtcs?.(codes);
      return;
    }

    if (hex.startsWith("44")) {
      this.capabilities.mode04 = "supported";
      this.emitCaps();
      return;
    }

    let decodedPid = false;
    for (let i = 0; i + 3 < hex.length; i += 2) {
      const isMode01 = hex.slice(i, i + 2) === "41";
      const isUds = hex.slice(i, i + 2) === "62" && i + 5 < hex.length;
      if (!isMode01 && !isUds) continue;

      const pid = isMode01 ? hex.slice(i + 2, i + 4) : hex.slice(i + 4, i + 6);
      const off = isMode01 ? 4 : 6;
      const b = (k) => parseInt(hex.slice(i + off + k * 2, i + off + k * 2 + 2), 16);

      if (isMode01 && (pid === "00" || pid === "20" || pid === "40")) {
        this._markBitmapPids(`01${pid}`, hex.slice(i + 4, i + 12));
        decodedPid = true;
        i += 8;
      } else if (pid === "04" && i + off + 1 < hex.length) { patch.load = (b(0) * 100) / 255; decodedPid = true; i += 2; }
      else if (pid === "0B" && i + off + 1 < hex.length) { patch.mapKpa = b(0); decodedPid = true; i += 2; }
      else if (pid === "0C" && i + off + 3 < hex.length) { patch.rpm = ((b(0) * 256) + b(1)) / 4; decodedPid = true; i += 4; }
      else if (pid === "0D" && i + off + 1 < hex.length) { patch.mph = b(0) * 0.621371; decodedPid = true; i += 2; }
      else if (pid === "05" && i + off + 1 < hex.length) { patch.coolantF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; }
      else if (pid === "0F" && i + off + 1 < hex.length) { patch.iatF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; }
      else if (pid === "10" && i + off + 3 < hex.length) { patch.mafGs = ((b(0) * 256) + b(1)) / 100; decodedPid = true; i += 4; }
      else if (pid === "11" && i + off + 1 < hex.length) { patch.tps = (b(0) * 100) / 255; decodedPid = true; i += 2; }
      else if (pid === "0E" && i + off + 1 < hex.length) { patch.timing = b(0) / 2 - 64; decodedPid = true; i += 2; }
      else if (pid === "23" && i + off + 3 < hex.length) { patch.rail = ((b(0) * 256) + b(1)) * 10 * 0.145038; decodedPid = true; i += 4; }
      else if (pid === "42" && i + off + 3 < hex.length) { patch.volts = ((b(0) * 256) + b(1)) / 1000; decodedPid = true; i += 4; }
      else if (pid === "46" && i + off + 1 < hex.length) { patch.ambientF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; }
      else if (pid === "5C" && i + off + 1 < hex.length) { patch.oilF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; }
    }

    if (decodedPid) {
      this._decodedPidFrames++;
      this._lastDecodedPidAt = performance.now();
      this._telemetryFailSafeStage = 0;
      patch.ecuLive = true;
      patch.decodedPidFrames = this._decodedPidFrames;
    }

    if (Object.keys(patch).length > 1) this.ingest(patch);
  }

  ingest(sample) {
    this.lastPacketTs = performance.now();
    const s = this.state;
    let verifiedCount = 0;

    for (const key of ["rpm", "mph", "tps", "timing", "rail", "coolantF", "oilF", "iatF", "ambientF", "volts", "load", "mapKpa", "mafGs"]) {
      if (typeof sample[key] === "number") {
        const res = this._verifyReading(key, sample[key]);
        if (res.value !== null) s[key] = res.value;
        if (res.verified) verifiedCount++;
      }
    }
    if (sample.gear) s.gear = sample.gear;
    if (typeof sample.rttMs === "number") s.rttMs = sample.rttMs;
    if (typeof sample.ecuLive === "boolean") s.ecuLive = sample.ecuLive;
    if (typeof sample.decodedPidFrames === "number") s.decodedPidFrames = sample.decodedPidFrames;
    s.verifiedCount = verifiedCount;

    if (!s.coolantAlert && s.coolantF >= 225) s.coolantAlert = true;
    else if (s.coolantAlert && s.coolantF <= 218) s.coolantAlert = false;

    this.ema.rpm = this.ema.rpm ? this.ema.rpm * 0.72 + s.rpm * 0.28 : s.rpm;
    this.ema.tps = this.ema.tps ? this.ema.tps * 0.72 + s.tps * 0.28 : s.tps;
    this.history.push(s.rpm);

    this.onFrame?.({ ...s, ema: { ...this.ema }, history: this.history });
  }
}
