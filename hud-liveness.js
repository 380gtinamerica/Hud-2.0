export class HudLivenessMonitor {
  constructor(engine, {
    getReadoutSnapshot,
    intervalMs = 1800,
    stallMs = 6500,
    cooldownMs = 15000,
    onDiag
  } = {}) {
    this.engine = engine;
    this.getReadoutSnapshot = getReadoutSnapshot;
    this.intervalMs = intervalMs;
    this.stallMs = stallMs;
    this.cooldownMs = cooldownMs;
    this.onDiag = onDiag;

    this._timer = null;
    this._inFlight = false;
    this._lastSig = "";
    this._lastChangeAt = 0;
    this._lastObservedRxTs = 0;
    this._lastDiagAt = 0;
    this._escalation = 0;
    this._origOnFrame = null;
    this._wrapped = false;
  }

  start() {
    if (this._timer) return;
    const now = performance.now();
    this._lastChangeAt = now;
    this._lastObservedRxTs = this.engine?.lastRxTs || 0;

    if (!this._wrapped && this.engine) {
      this._origOnFrame = this.engine.onFrame;
      this.engine.onFrame = (frame) => {
        const sig = this._fingerprint(frame);
        if (sig && sig !== this._lastSig) {
          this._lastSig = sig;
          this._lastChangeAt = performance.now();
          this._escalation = 0;
        }
        try {
          this._origOnFrame?.(frame);
        } catch (err) {
          this.onDiag?.(`onFrame err: ${err?.message || err}`);
        }
      };
      this._wrapped = true;
    }

    this._timer = setInterval(() => this._tick(), this.intervalMs);
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
    this._inFlight = false;
    if (this._wrapped && this.engine) {
      this.engine.onFrame = this._origOnFrame;
      this._wrapped = false;
    }
  }

  _fingerprint(frame) {
    const snap = this.getReadoutSnapshot?.() ?? frame;
    if (!snap) return "";
    const keys = ["rpm", "mph", "volts", "coolantF", "tps", "mapKpa", "load"];
    return keys.map((k) => {
      const v = snap[k];
      return typeof v === "number" && Number.isFinite(v) ? v.toFixed(1) : String(v ?? "");
    }).join("|");
  }

  async _rebindNotifications(eng) {
    if (typeof eng._attachNotifications === "function") {
      await eng._attachNotifications(eng.rxChar, eng.auxChar);
      return;
    }
    const handler = eng._onNotifyPrimary || eng._onNotify;
    for (const ch of [eng.rxChar, eng.auxChar]) {
      if (!ch?.startNotifications) continue;
      if (handler && ch.removeEventListener) {
        ch.removeEventListener("characteristicvaluechanged", handler);
      }
      await eng._enqueueGatt(() => ch.startNotifications());
      if (handler && ch.addEventListener) {
        ch.addEventListener("characteristicvaluechanged", handler);
      }
    }
  }

  async _tick() {
    if (this._inFlight || document.hidden) return;
    const eng = this.engine;
    if (!eng?.connected || eng.connecting || eng._recoveringGatt) return;

    const now = performance.now();
    const snap = this.getReadoutSnapshot?.();
    const sig = snap ? this._fingerprint(snap) : this._lastSig;

    if (sig && sig !== this._lastSig) {
      this._lastSig = sig;
      this._lastChangeAt = now;
      this._escalation = 0;
      return;
    }

    // Any fresh RX from 0003 or 0004 keeps the link out of escalation even if idling
    const rxTs = eng.lastRxTs || 0;
    const rxAgeMs = rxTs ? Math.round(now - rxTs) : -1;
    if (rxTs && rxTs !== this._lastObservedRxTs) {
      this._lastObservedRxTs = rxTs;
      this._escalation = 0;
    }
    if (rxAgeMs >= 0 && rxAgeMs < this.stallMs) {
      return;
    }

    if (now - this._lastChangeAt < this.stallMs) return;
    if (now - this._lastDiagAt < this.cooldownMs) return;

    this._inFlight = true;
    this._lastDiagAt = now;
    try {
      this._escalation++;

      if (this._escalation === 1) {
        this.onDiag?.(`Liveness check: unchanged ${Math.round((now - this._lastChangeAt) / 1000)}s (rxAge=${rxAgeMs}ms) — probing ATRV/010C.`);
        eng.enqueue?.("ATRV");
        eng.enqueue?.("010C");
      } else if (this._escalation === 2 && (rxAgeMs < 0 || rxAgeMs > this.stallMs)) {
        this.onDiag?.("Liveness check: rebinding BLE notify listeners (RX/AUX).");
        await this._rebindNotifications(eng);
      } else if (this._escalation >= 3 && typeof eng._recoverGattStall === "function") {
        this.onDiag?.("Liveness check: single GATT stall recovery.");
        this._escalation = 0;
        eng._recoverGattStall();
      }
    } catch (err) {
      this.onDiag?.(`Liveness err: ${err?.message || err}`);
    } finally {
      this._inFlight = false;
    }
  }
}
