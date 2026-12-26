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
    this.version = "v87-ad20-fs3";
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
    this._writeMode = "withResp";
    this._consecutiveGattErrs = 0;
    this._recoveringGatt = false;
    this._pollPausedUntil = 0;
    this._gattBusyStreak = 0;
    this._pollIntervalMs = 360;
    this._lastTxFailLogAt = 0;
    this._lastElmLogAt = 0;
    this._protocolFallbackTried = false;
    this._isoTpBuffer = "";
    this._connectedAtMs = 0;
    this._warmupRebindDone = false;
    this._txLoggedCount = 0;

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
    if (this.connected || this.connecting || this.connectPromise || this.manualDisconnect) return false;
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

  async _requestObdDevice() {
    try {
      return await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: COMMON_BLE_SERVICES
      });
    } catch (err) {
      const msg = String(err?.message || err);
      if (/cancelled|notfounderror/i.test(msg)) {
        return navigator.bluetooth.requestDevice({
          filters: [
            { namePrefix: "AD20" },
            { namePrefix: "GW" },
            { namePrefix: "OBD" },
            { namePrefix: "ELM" }
          ],
          optionalServices: COMMON_BLE_SERVICES
        });
      }
      throw err;
    }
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
      this.emitState();
      try {
        if (!isAuto) {
          this.device = await this._requestObdDevice();
          this.device.removeEventListener("gattserverdisconnected", this._onDisconnected);
          this.device.addEventListener("gattserverdisconnected", this._onDisconnected);
        } else if (!this.device) {
          return;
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
        this._writeMode = props.write ? "withResp" : "noResp";

        await this._attachNotifications(rx, aux);
        await sleep(250);

        this.connected = true;
        this.connecting = false;
        this._connectedAtMs = performance.now();
        this._warmupRebindDone = false;
        this._txLoggedCount = 0;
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
          `[${this.version}] BLE ready via${serviceUuid} (${this._writeMode}) ` + `TX=${this.txChar.uuid} RX=${this.rxChar?.uuid \vert{}\vert{} "none"} AUX=${this.auxChar?.uuid || "none"}`
        );
        this.emitState();

        await this._initElm327();
        this._startPolling();
        this._startLinkWatchdog();
        this._armTelemetryFailSafe();
      } catch (err) {
        const msg = String(err?.message || err);
        this.connected = false;
        this.connecting = false;
        this.emitState();
        if (!/cancelled|chooser/i.test(msg)) this.log(`BLE err: ${msg}`);
        if (!this.manualDisconnect && !/cancelled|chooser/i.test(msg)) this._scheduleReconnect();
      } finally {
        this.connecting = false;
        this.connectPromise = null;
        this.emitState();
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
    this.connecting = false;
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
    this.connecting = false;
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
      if (this.connected || this.connecting || this.connectPromise || this.manualDisconnect || this._recoveringGatt) return;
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
      this.log(isBinary ? `RX[${source}] hex=${hex}` : `RX[${source}]:${JSON.stringify(text)}`);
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

    const elapsed = this._connectedAtMs ? performance.now() - this._connectedAtMs : Infinity;
    if (this.connected && elapsed < 12000 && !this._warmupRebindDone) {
      this._warmupRebindDone = true;
      this.log("GATT guard: warm-up window active — rebinding RX/AUX & probing ATZ/ATRV.");
      try {
        await this._attachNotifications(this.rxChar, this.auxChar);
        this.enqueue("ATZ");
        this.enqueue("ATRV");
      } catch (err) {
        this.log(`Warm-up rebind err: ${err?.message || err}`);
      }
      return;
    }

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
      await sleep(250);

      this.connected = true;
      this._connectedAtMs = performance.now();
      this._warmupRebindDone = false;
      this._txLoggedCount = 0;
      this.rxBuffer = "";
      this._consecutiveGattErrs = 0;
      this._gattBusyStreak = 0;
      this.log(`GATT recovered (${this._writeMode}) via${serviceUuid}`);
      this.emitState();
      await this._initElm327();
    } catch (err) {
      this.connected = false;
      this.emitState();
      this.log(`GATT recovery err: ${err?.message \vert{}\vert{} err}`); this._scheduleReconnect(); } finally { this._recoveringGatt = false; } }  async _writeCmd(cmd) { if (!this.connected \vert{}\vert{} !this.txChar \vert{}\vert{} this._recoveringGatt) return; this.lastCmd = cmd; const payload = new TextEncoder().encode(`${cmd}\r`);
    this.lastCmdSentAt = performance.now();

    try {
      await this._enqueueGatt(() => this._writeRawGatt(payload));
      if (this._txLoggedCount < 6) {
        this._txLoggedCount++;
        this.log(`TX[0002] (${this._writeMode}) ok:${cmd}`);
      }
    } catch (err) {
      this._gattBusyStreak++;
      this._pollIntervalMs = Math.min(1100, this._pollIntervalMs + 200);
      this._restartPollingIfNeeded();
      const now = Date.now();
      if (now - this._lastTxFailLogAt > 2500) {
        this._lastTxFailLogAt = now;
        this.log(`TX fail (${cmd}):${err?.message || err}`);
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
      this.log(`AUX[0004] probe skipped: ${err?.message \vert{}\vert{} err}`); } }  _armTelemetryFailSafe() { clearInterval(this._telemetryGuardTimer); this._telemetryFailSafeStage = 0;  this._telemetryGuardTimer = setInterval(() => { if (!this.connected \vert{}\vert{} this._recoveringGatt \vert{}\vert{} document.hidden) return; const now = performance.now(); const rxAlive = this.lastRxTs && (now - this.lastRxTs) < 6500; const pidStale = !this._lastDecodedPidAt \vert{}\vert{} (now - this._lastDecodedPidAt) > 7500;  if (!rxAlive && this.queue.length === 0) { this.enqueue("ATRV"); this.enqueue("010C"); return; }  if (rxAlive && pidStale) { this._telemetryFailSafeStage++; this.log(`Fail-safe #${this._telemetryFailSafeStage}: RX active without decoded ECU PIDs.`);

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
      this.log(`ELM: ${line}`); }  if (/ELM327\vert{}STN\vert{}OK\vert{}SEARCHING\vert{}BUS INIT/i.test(line)) { this.capabilities.elmReady = true; this.emitCaps(); }  if (/NO DATA\vert{}ERROR\vert{}\?\vert{}UNABLE TO CONNECT\vert{}BUS INIT.*ERROR\vert{}STOPPED/i.test(line)) { const cmd = this.lastCmd; this._noDataCounts[cmd] = (this._noDataCounts[cmd] \vert{}\vert{} 0) + 1; if (this._noDataCounts[cmd] >= 8) { if (cmd === "03") this.capabilities.mode03 = "unsupported"; else if (cmd === "04") this.capabilities.mode04 = "unsupported"; else if (cmd === "06") this.capabilities.mode06 = "unsupported"; else if (cmd === "07") this.capabilities.mode07 = "unsupported"; else { const spec = PID_SPECS.find((p) => p.pid === cmd); if (spec) this.capabilities.pids[spec.key] = "unsupported"; } this.emitCaps(); } return; }  const rttMs = this.lastCmdSentAt ? Math.round(performance.now() - this.lastCmdSentAt) : null; const patch = { rttMs };  const voltMatch = line.match(/([0-9]+(?:\.[0-9]+)?)\s*(?:V\vert{}VDC\vert{}VOLT(?:S)?)/i); if (voltMatch) { const v = parseFloat(voltMatch[1]); patch.volts = v > 100 ? v / 1000 : v; this.ingest(patch); return; }  const tokens = line.trim().split(/\s+/); let hex = line.replace(/[^0-9A-Fa-f]/g, "").toUpperCase(); if (tokens.length >= 3 && /^7E[89ABCDEF]$/i.test(tokens[0])) { const payload = tokens.slice(1).filter((t) => /^[0-9A-F]{2}$/i.test(t)); const pci = parseInt(payload[0] \vert{}\vert{} "0", 16); if ((pci >> 4) === 0) hex = payload.slice(1).join(""); else if ((pci >> 4) === 1) { this._isoTpBuffer = payload.slice(2).join(""); return; } else if ((pci >> 4) === 2) { this._isoTpBuffer += payload.slice(1).join(""); hex = this._isoTpBuffer; } }  if (hex.startsWith("43") \vert{}\vert{} hex.startsWith("47")) { if (hex.startsWith("43")) this.capabilities.mode03 = "supported"; if (hex.startsWith("47")) this.capabilities.mode07 = "supported"; this.emitCaps(); const codes = []; for (let i = 2; i + 3 <= hex.length; i += 4) { const raw = parseInt(hex.slice(i, i + 4), 16); if (!raw) continue; const type = ["P", "C", "B", "U"][(raw >> 14) & 3]; const code = `${type}${((raw >> 12) & 3)}${((raw >> 8) & 15).toString(16)}${((raw >> 4) & 15).toString(16)}${(raw & 15).toString(16)}`.toUpperCase();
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
        this._markBitmapPids(`01${pid}`, hex.slice(i + 4, i + 12)); decodedPid = true; i += 8; } else if (pid === "04" && i + off + 1 < hex.length) { patch.load = (b(0) * 100) / 255; decodedPid = true; i += 2; } else if (pid === "0B" && i + off + 1 < hex.length) { patch.mapKpa = b(0); decodedPid = true; i += 2; } else if (pid === "0C" && i + off + 3 < hex.length) { patch.rpm = ((b(0) * 256) + b(1)) / 4; decodedPid = true; i += 4; } else if (pid === "0D" && i + off + 1 < hex.length) { patch.mph = b(0) * 0.621371; decodedPid = true; i += 2; } else if (pid === "05" && i + off + 1 < hex.length) { patch.coolantF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; } else if (pid === "0F" && i + off + 1 < hex.length) { patch.iatF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; } else if (pid === "10" && i + off + 3 < hex.length) { patch.mafGs = ((b(0) * 256) + b(1)) / 100; decodedPid = true; i += 4; } else if (pid === "11" && i + off + 1 < hex.length) { patch.tps = (b(0) * 100) / 255; decodedPid = true; i += 2; } else if (pid === "0E" && i + off + 1 < hex.length) { patch.timing = b(0) / 2 - 64; decodedPid = true; i += 2; } else if (pid === "23" && i + off + 3 < hex.length) { patch.rail = ((b(0) * 256) + b(1)) * 10 * 0.145038; decodedPid = true; i += 4; } else if (pid === "42" && i + off + 3 < hex.length) { patch.volts = ((b(0) * 256) + b(1)) / 1000; decodedPid = true; i += 4; } else if (pid === "46" && i + off + 1 < hex.length) { patch.ambientF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; } else if (pid === "5C" && i + off + 1 < hex.length) { patch.oilF = ((b(0) - 40) * 9) / 5 + 32; decodedPid = true; i += 2; } }  if (decodedPid) { this._decodedPidFrames++; this._lastDecodedPidAt = performance.now(); this._telemetryFailSafeStage = 0; patch.ecuLive = true; patch.decodedPidFrames = this._decodedPidFrames; }  if (Object.keys(patch).length > 1) this.ingest(patch); }  ingest(sample) { this.lastPacketTs = performance.now(); const s = this.state; let verifiedCount = 0;  for (const key of ["rpm", "mph", "tps", "timing", "rail", "coolantF", "oilF", "iatF", "ambientF", "volts", "load", "mapKpa", "mafGs"]) { if (typeof sample[key] === "number") { const res = this._verifyReading(key, sample[key]); if (res.value !== null) s[key] = res.value; if (res.verified) verifiedCount++; } } if (sample.gear) s.gear = sample.gear; if (typeof sample.rttMs === "number") s.rttMs = sample.rttMs; if (typeof sample.ecuLive === "boolean") s.ecuLive = sample.ecuLive; if (typeof sample.decodedPidFrames === "number") s.decodedPidFrames = sample.decodedPidFrames; s.verifiedCount = verifiedCount;  if (!s.coolantAlert && s.coolantF >= 225) s.coolantAlert = true; else if (s.coolantAlert && s.coolantF <= 218) s.coolantAlert = false;  this.ema.rpm = this.ema.rpm ? this.ema.rpm * 0.72 + s.rpm * 0.28 : s.rpm; this.ema.tps = this.ema.tps ? this.ema.tps * 0.72 + s.tps * 0.28 : s.tps; this.history.push(s.rpm);  this.onFrame?.({ ...s, ema: { ...this.ema }, history: this.history }); } } ```  ### 2. `index.html` (Hud-2.0 Layout + Floating Overlay Drawer)  ```html <!DOCTYPE html> <html lang="en"> <head> <meta charset="UTF-8" /> <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" /> <meta name="theme-color" content="#080c14" /> <link rel="manifest" href="./manifest.json" /> <title>BK2 380GT HUD — v87</title> <style> :root { --bg: #070b12; --panel: rgba(13, 20, 34, 0.92); --panel-2: rgba(21, 32, 52, 0.92); --border: #243654; --text: #eef4ff; --muted: #8fa3c4; --accent: #38bdf8; --accent-2: #2563eb; --ok: #22c55e; --warn: #f59e0b; --bad: #ef4444; } * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; } html, body { margin: 0; padding: 0; width: 100\%; height: 100\%; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; overflow: hidden; } .hud-layout { display: grid; grid-template-columns: 280px minmax(0, 1fr) 300px; grid-template-rows: 52px minmax(0, 1fr); gap: 8px; height: 100dvh; width: 100vw; padding: 8px; } .topbar { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: 8px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 0 12px; min-width: 0; } .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; min-width: 0; } .pill { font-size: 11px; padding: 4px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-2); color: var(--muted); white-space: nowrap; } .pill.ok { color: #86efac; border-color: rgba(34,197,94,0.45); } .pill.warn { color: #fde68a; border-color: rgba(245,158,11,0.45); } .pill.bad { color: #fca5a5; border-color: rgba(239,68,68,0.45); } .actions { display: flex; align-items: center; gap: 6px; } button { background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 6px 10px; font-size: 12px; font-weight: 600; cursor: pointer; } button.primary { background: linear-gradient(135deg, var(--accent-2), var(--accent)); border: none; color: #05101d; } button.active { border-color: var(--accent); color: var(--accent); }  .rail-left, .rail-right, .map-stage { min-width: 0; min-height: 0; overflow: hidden; border-radius: 14px; } .rail-left { display: grid; grid-template-rows: auto auto 1fr auto; gap: 8px; } .rail-right { display: grid; grid-template-rows: repeat(4, minmax(0, 1fr)); gap: 8px; } .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 10px 12px; display: flex; flex-direction: column; justify-content: space-between; min-height: 0; } .label { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; } .rpm-val { font-size: 42px; font-weight: 800; line-height: 1.05; font-variant-numeric: tabular-nums; } .val { font-size: 26px; font-weight: 700; font-variant-numeric: tabular-nums; } .unit { font-size: 12px; color: var(--muted); margin-left: 4px; } canvas { width: 100\%; height: 64px; border-radius: 8px; background: #090f1b; border: 1px solid rgba(56,189,248,0.16); }  .map-stage { position: relative; background: #0a101d; border: 1px solid var(--border); } .map-grid { position: absolute; inset: 0; background: linear-gradient(to right, rgba(56,189,248,0.06) 1px, transparent 1px), linear-gradient(to bottom, rgba(56,189,248,0.06) 1px, transparent 1px), radial-gradient(circle at 50\% 50\%, rgba(37,99,235,0.16), transparent 65\%); background-size: 44px 44px, 44px 44px, 100\% 100\%; } .map-hud-top { position: relative; z-index: 2; display: flex; justify-content: space-between; padding: 10px; pointer-events: none; } .map-hud-bottom { position: absolute; left: 10px; right: 10px; bottom: 10px; z-index: 2; display: flex; align-items: flex-end; justify-content: space-between; pointer-events: none; } .speed-badge { display: flex; align-items: center; gap: 10px; background: rgba(8, 12, 20, 0.9); border: 1px solid var(--border); border-radius: 12px; padding: 8px 12px; } .speed-limit { width: 36px; height: 36px; border-radius: 999px; background: #fff; color: #080c14; border: 3px solid #ef4444; display: grid; place-items: center; font-weight: 800; font-size: 13px; }  .drawer { position: fixed; top: 64px; right: 12px; width: min(560px, calc(100vw - 24px)); max-height: calc(100dvh - 76px); background: rgba(8, 12, 20, 0.97); border: 1px solid var(--border); border-radius: 14px; padding: 14px; display: none; flex-direction: column; gap: 10px; z-index: 40; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.65); } .drawer.open { display: flex; } .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; } input[type="text"] { flex: 1; min-width: 180px; background: var(--panel-2); color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 7px 10px; font-size: 12px; } .diag-box { background: var(--panel-2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; font-size: 12px; color: var(--muted); } #event-log { flex: 1; min-height: 180px; overflow: auto; background: #05080f; border: 1px solid var(--border); border-radius: 10px; padding: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; } .alert { border-color: var(--bad) !important; box-shadow: 0 0 0 1px rgba(239,68,68,0.45); } </style> </head> <body> <div class="hud-layout"> <header class="topbar"> <div class="brand"> <span>BK2 380GT</span> <span id="data-pill" class="pill warn">OBD OFF</span> <span id="q-pill" class="pill">Q: 0</span> <span id="ble-pill" class="pill">BLE OFF</span> </div> <div class="actions"> <span id="volts-pill" class="pill">--.-V</span> <span id="rtt-pill" class="pill">RTT: --</span> <button id="btn-connect" class="primary" type="button">Connect BLE</button> <button id="btn-drawer" type="button">Log &amp; Diag</button> </div> </header>  <aside class="rail-left"> <section id="tach-card" class="card"> <div class="label">Engine RPM · EMA + 100-PT</div> <div style="display:flex;align-items:baseline;justify-content:space-between;"> <span id="val-rpm" class="rpm-val">0</span> <span id="val-gear" style="font-size:18px;font-weight:700;color:var(--accent);">--</span> </div> <canvas id="rpm-canvas" width="520" height="120"></canvas> </section>  <section class="card"> <div class="label">Throttle Position</div> <div><span id="val-tps" class="val">0</span><span class="unit">\%</span></div> </section>  <section class="card"> <div class="label">Navigation</div> <div style="font-size:18px;font-weight:700;">STANDBY</div> <div id="ble-meta" style="font-size:11px;color:var(--muted);">TX/RX/AUX: --</div> </section>  <section class="card"> <div id="np-app" class="label">Media Bridge</div> <div id="np-title" style="font-weight:700;font-size:14px;">No Track Playing</div> <div id="np-artist" style="font-size:11px;color:var(--muted);">TAP FOR YT MUSIC / SPOTIFY</div> </section> </aside>  <main class="map-stage"> <div class="map-grid"></div> <div class="map-hud-top"> <span class="pill">3D · <span id="map-rtt">0ms</span></span> <span id="elm-status" class="pill">ELM: --</span> </div> <div class="map-hud-bottom"> <div class="speed-badge"> <div><span id="val-mph" class="val">0</span><span class="unit">MPH</span></div> <div class="speed-limit">65</div> </div> <span id="liveness-status" class="pill">Watchdog: Idle</span> </div> </main>  <aside class="rail-right"> <section class="card"> <div class="label">Timing / Fuel Rail</div> <div><span id="val-rail" class="val">--</span><span class="unit">PSI</span></div> <div id="dtc-status" style="font-size:11px;color:var(--muted);">DTCs: none</div> </section> <section class="card"> <div class="label">Coolant / Engine Load</div> <div><span id="val-coolant" class="val">--</span><span class="unit">°F</span> · <span id="val-load">0</span>\%</div> </section> <section class="card"> <div class="label">MAP / Verified</div> <div><span id="val-map" class="val">--</span><span class="unit">kPa</span> · V:<span id="val-ver">0</span></div> </section> <section class="card"> <div class="label">IAT / Ambient</div> <div><span id="val-iat" class="val">--</span><span class="unit">°F</span> · <span id="val-amb">--</span>°F</div> </section> </aside> </div>  <aside id="drawer" class="drawer"> <div class="row" style="justify-content:space-between;"> <strong>ELM327 Diagnostics &amp; Event Log (v87-ad20-fs3)</strong> <button id="btn-close-drawer" type="button">Close</button> </div> <div class="row"> <button id="btn-tab-dtc" class="active" type="button">DTCs</button> <button id="btn-tab-mode06" type="button">Mode 06</button> <button id="btn-tab-service" type="button">Service</button> <button id="btn-tab-queue" type="button">Queue</button> </div> <div id="diag-detail" class="diag-box">FIFO '&gt;'-gated queue · Single-PID fallback + AD20 NUS 0002/0003/0004.</div> <div class="row"> <button id="btn-probe" type="button">Probe ATRV/010C</button> <button id="btn-can6" type="button">Force CAN 500k</button> <button id="btn-recover" type="button">Cycle GATT</button> <button id="btn-clear-log" type="button">Clear Log</button> </div> <div class="row"> <input id="np-relay" type="text" placeholder="Now Playing relay URL(s), comma-separated" /> <button id="btn-save-relay" type="button">Save</button> <button id="btn-test-np" type="button">Test NP</button> </div> <div id="event-log"></div> </aside>  <script type="module"> import { ObdEngine } from "./obd-engine.js?v=87-ad20-fs3"; import { HudLivenessMonitor } from "./hud-liveness.js?v=87-ad20-fs3"; import { createNowPlayingBridge } from "./now-playing-bridge.js?v=87-ad20-fs3"; import { publishNowPlaying } from "./bk2-np-relay-helper.js?v=87-ad20-fs3";  const $ = (id) => document.getElementById(id); const logEl = $("event-log"); const relayInput = $("np-relay"); const canvas = $("rpm-canvas"); const ctx = canvas.getContext("2d");  const logLines = []; function appendLog(msg) { const ts = new Date().toLocaleTimeString([], { hour12: false }); logLines.push(`[${ts}] ${msg}`); if (logLines.length > 250) logLines.shift(); logEl.textContent = logLines.join("\n"); logEl.scrollTop = logEl.scrollHeight; }  relayInput.value = localStorage.getItem("bk2_np_relay") \vert{}\vert{} "";  function drawHistory(history) { const w = canvas.width; const h = canvas.height; ctx.clearRect(0, 0, w, h); if (!history \vert{}\vert{} history.count < 2) return; ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 2.5; ctx.beginPath(); history.forEachOrdered((val, i, n) => { const x = (i / Math.max(1, n - 1)) * (w - 12) + 6; const norm = Math.max(0, Math.min(1, val / 8000)); const y = h - 10 - norm * (h - 20); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }); ctx.stroke(); }  const fmt = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "--"); const shortUuid = (u) => (u ? u.slice(0, 8) : "none");  const obd = new ObdEngine({ onLog: appendLog, onQueueChange: (len) => { $("q-pill").textContent = `Q: ${len}`; },
      onDtcs: (codes) => {
        $("dtc-status").textContent = codes.length ? `DTCs: ${codes.map((c) => c.code).join(", ")}` : "DTCs: none"; }, onCapabilities: (caps) => { $("elm-status").textContent = `ELM: ${caps.elmReady ? "READY" :
