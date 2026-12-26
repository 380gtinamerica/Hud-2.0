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
    this.version = "v87-ad20-fs2";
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
      coolantF: 0, oilF: null, iatF: 
