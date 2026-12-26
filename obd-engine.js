// Add `scanMode = "all"` on ObdEngine constructor: this.scanMode = "all";

async tryPermittedReconnect() {
  if (this.connected || this.connecting || this.connectPromise || this.manualDisconnect) return false;
  try {
    if (typeof navigator.bluetooth?.getDevices === "function") {
      const permitted = await navigator.bluetooth.getDevices();
      const match = permitted.find((d) => /ad20|gwscan|obd|elm|vlink|stn|veepeak|carista|obdlink/i.test(d.name || ""));
      if (!match) return false;
      this.device = match;
      this.device.removeEventListener("gattserverdisconnected", this._onDisconnected);
      this.device.addEventListener("gattserverdisconnected", this._onDisconnected);
      await this.connectBle(true);
      return true;
    }
  } catch {}
  return false;
}

async _requestObdDevice() {
  const nameFilters = [
    { namePrefix: "AD20" },
    { namePrefix: "GW" },
    { namePrefix: "OBD" },
    { namePrefix: "ELM" }
  ];
  if (this.scanMode === "filtered") {
    return navigator.bluetooth.requestDevice({
      filters: nameFilters,
      optionalServices: COMMON_BLE_SERVICES
    });
  }
  try {
    return await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: COMMON_BLE_SERVICES
    });
  } catch (err) {
    if (/notfounderror/i.test(String(err?.message || err))) {
      return navigator.bluetooth.requestDevice({
        filters: nameFilters,
        optionalServices: COMMON_BLE_SERVICES
      });
    }
    throw err;
  }
}

async _recoverGattStall() {
  if (this._recoveringGatt || !this.device || this.manualDisconnect) return;

  const elapsed = this._connectedAtMs ? performance.now() - this._connectedAtMs : Infinity;
  if (this.connected && (!this.lastRxTs || elapsed < 15000)) {
    this.log("GATT guard: keeping link up — rebinding RX/AUX & probing ATZ/ATRV.");
    try {
      await this._attachNotifications(this.rxChar, this.auxChar);
      this.enqueue("ATZ");
      this.enqueue("ATRV");
    } catch (err) {
      this.log(`Rebind err: ${err?.message || err}`);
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
    await sleep(600);

    this.server = await this._enqueueGatt(() => this.device.gatt.connect());
    const { tx, rx, aux, serviceUuid } = await this._discoverUart(this.server);
    if (!tx) throw new Error("No writable BLE UART characteristic found.");
    this.txChar = tx;
    this._writeMode = this._writeMode === "withResp" ? "noResp" : "withResp";

    await this._attachNotifications(rx, aux);
    await sleep(250);

    this.connected = true;
    this._connectedAtMs = performance.now();
    this._txLoggedCount = 0;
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
