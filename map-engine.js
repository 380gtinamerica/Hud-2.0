export class MapEngine {
  constructor({ hostId, canvasId, wrapId, onStatus, onRouteInfo, onSurfaceAlerts, onLog }) {
    this.host = document.getElementById(hostId);
    this.canvas = document.getElementById(canvasId);
    this.wrap = document.getElementById(wrapId);
    this.onStatus = onStatus;
    this.onRouteInfo = onRouteInfo;
    this.onSurfaceAlerts = onSurfaceAlerts;
    this.onLog = onLog;

    this.defaultCenter = [-111.9999, 41.1744];
    this.coords = [...this.defaultCenter];
    this.heading = 0;
    this.mph = 0;
    this.terrainEnabled = true;
    this.autoFollow = true;
    this.manualZoom = null;
    this.userLocked2D = false;
    this.mode = "2d";
    this.mapReady3D = false;
    this.routeCoords = [];
    this.routeGeo = null;
    this.simTimer = null;
    this.simIdx = 0;
    this.ambientF = 68;
    this.dewPointF = null;
    this.precipRisk = false;
    this.hasWeatherTemp = false;
    this.lastIceState = null;
    this.loadTimeout = null;
    this.healthTimer = null;
    this.map = null;
    this.marker = null;

    this.switchTo2D("INIT");
    this.init3D();
    this.startGps();
    this.startWeatherPoll();
    this.startHealthWatchdog();

    window.addEventListener("online", () => this.evaluateMode());
    window.addEventListener("offline", () => this.switchTo2D("OFFLINE"));
    window.addEventListener("resize", () => {
      if (this.map && this.mapReady3D) this.map.resize();
      if (this.wrap.classList.contains("mode-2d")) this.draw2D();
    });
  }

  createCoupePuck() {
    const puck = document.createElement("div");
    puck.className = "car-puck-3d";
    puck.innerHTML = `
      <svg viewBox="0 0 64 80" aria-hidden="true">
        <rect x="14" y="8" width="36" height="64" rx="14" fill="#c7d0dc" stroke="#0b0f17" stroke-width="2.5"/>
        <path d="M18 24 Q32 18 46 24 L43 56 Q32 61 21 56 Z" fill="#182232" stroke="#93c5fd" stroke-width="1.2"/>
        <rect x="22" y="31" width="20" height="18" rx="6" fill="#dce4ee" opacity="0.9"/>
        <line x1="10" y1="34" x2="14" y2="34" stroke="#d0d4dc" stroke-width="3" stroke-linecap="round"/>
        <line x1="50" y1="34" x2="54" y2="34" stroke="#d0d4dc" stroke-width="3" stroke-linecap="round"/>
        <rect x="16" y="9" width="9" height="4" rx="1.5" fill="#e0f2fe"/>
        <rect x="39" y="9" width="9" height="4" rx="1.5" fill="#e0f2fe"/>
        <rect x="16" y="67" width="32" height="3.5" rx="1.5" fill="#ef4444"/>
      </svg>`;
    return puck;
  }

  destroy3D() {
    clearTimeout(this.loadTimeout);
    this.loadTimeout = null;
    this.mapReady3D = false;
    if (this.marker) {
      try { this.marker.remove(); } catch {}
      this.marker = null;
    }
    if (this.map) {
      try { this.map.remove(); } catch {}
      this.map = null;
    }
    if (this.host) this.host.innerHTML = "";
  }

  init3D() {
    this.destroy3D();
    if (!window.maplibregl) {
      this.switchTo2D("NO WEBGL");
      return;
    }

    try {
      this.map = new maplibregl.Map({
        container: this.host.id,
        style: "https://tiles.openfreemap.org/styles/dark",
        center: this.coords,
        zoom: this.computeZoom(),
        pitch: 62,
        bearing: this.heading,
        antialias: true
      });

      const puck = this.createCoupePuck();
      this.marker = new maplibregl.Marker({
        element: puck,
        rotationAlignment: "viewport",
        pitchAlignment: "map"
      })
        .setLngLat(this.coords)
        .addTo(this.map);

      this.loadTimeout = setTimeout(() => {
        if (!this.mapReady3D) this.switchTo2D("TILE TIMEOUT");
      }, 6500);

      this.map.on("load", () => {
        this.applyLayers();
        this.map.resize();
        this.map.triggerRepaint();
      });

      this.map.once("idle", () => {
        clearTimeout(this.loadTimeout);
        this.mapReady3D = true;
        this.evaluateMode();
      });

      this.map.on("error", (ev) => {
        const status = ev?.error?.status;
        if (navigator.onLine === false || status === 0 || (status >= 400 && !this.mapReady3D)) {
          clearTimeout(this.loadTimeout);
          this.switchTo2D(status ? `HTTP ${status}` : "MAP ERR");
        }
      });

      this.host.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        clearTimeout(this.loadTimeout);
        this.mapReady3D = false;
        this.switchTo2D("CTX LOST");
      }, { once: true });
    } catch (e) {
      clearTimeout(this.loadTimeout);
      this.mapReady3D = false;
      this.onLog?.(`MapLibre fallback: ${e.message}`);
      this.switchTo2D("2D FALLBACK");
    }
  }

  applyLayers() {
    if (!this.map) return;
    const use3D = !this.userLocked2D && this.terrainEnabled;

    try {
      if (use3D && !this.map.getSource("terrarium")) {
        this.map.addSource("terrarium", {
          type: "raster-dem",
          tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
          encoding: "terrarium",
          tileSize: 256,
          maxzoom: 15
        });
      }
      if (typeof this.map.setTerrain === "function") {
        this.map.setTerrain(
          use3D && this.map.getSource("terrarium")
            ? { source: "terrarium", exaggeration: 1.25 }
            : null
        );
      }
    } catch {}

    try {
      const style = this.map.getStyle?.();
      const layers = style?.layers || [];
      for (const layer of layers) {
        if (layer.type === "fill-extrusion") {
          this.map.setLayoutProperty(layer.id, "visibility", use3D ? "visible" : "none");
        }
      }
      if (this.map.getSource("openmaptiles") && !this.map.getLayer("3d-buildings")) {
        this.map.addLayer({
          id: "3d-buildings",
          source: "openmaptiles",
          "source-layer": "building",
          type: "fill-extrusion",
          minzoom: 15,
          paint: {
            "fill-extrusion-color": "#2a2d34",
            "fill-extrusion-height": ["coalesce", ["get", "render_height"], 10],
            "fill-extrusion-opacity": 0.85
          }
        });
      }
      if (this.map.getLayer("3d-buildings")) {
        this.map.setLayoutProperty("3d-buildings", "visibility", use3D ? "visible" : "none");
      }
    } catch {}

    try {
      if (!this.map.getSource("route-line")) {
        this.map.addSource("route-line", {
          type: "geojson",
          data: this.routeGeo || { type: "FeatureCollection", features: [] }
        });
        this.map.addLayer({
          id: "route-line-layer",
          type: "line",
          source: "route-line",
          paint: { "line-color": "#3b82f6", "line-width": 8, "line-opacity": 0.92 }
        });
      }
    } catch {}
  }

  switchTo2D(reason) {
    this.mode = "2d";
    if (this.map && this.mapReady3D && navigator.onLine !== false) {
      this.wrap.classList.remove("mode-2d");
      this.applyLayers();
      this.onStatus?.(`2D · ${reason}`);
      this.applyCamera();
      return;
    }
    this.wrap.classList.add("mode-2d");
    this.onStatus?.(`2D FALLBACK · ${reason}`);
    this.draw2D();
  }

  switchTo3D(label = "3D · 62°") {
    if (this.userLocked2D || !this.map || !this.mapReady3D) return;
    this.mode = "3d";
    this.wrap.classList.remove("mode-2d");
    this.applyLayers();
    this.onStatus?.(label);
    this.applyCamera();
  }

  set3DEnabled(enabled) {
    const nextEnabled = Boolean(enabled);
    this.userLocked2D = !nextEnabled;
    this.terrainEnabled = nextEnabled;
    if (nextEnabled) {
      this.onStatus?.("3D · LOADING");
      this.init3D();
    } else {
      this.evaluateMode();
    }
  }

  evaluateMode() {
    if (navigator.onLine === false) {
      this.switchTo2D("OFFLINE");
      return;
    }
    if (this.userLocked2D || !this.terrainEnabled) {
      if (this.map && this.mapReady3D) {
        this.switchTo2D("0°");
      } else {
        this.switchTo2D("LOCKED");
      }
      return;
    }
    if (!this.map) {
      this.init3D();
      return;
    }
    if (this.mapReady3D) {
      this.map.resize();
      this.switchTo3D("3D · 62°");
    } else {
      this.map.triggerRepaint();
    }
  }

  startHealthWatchdog() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => {
      if (this.wrap.classList.contains("mode-2d")) this.draw2D();
    }, 5000);
  }

  computeZoom() {
    if (this.manualZoom !== null) return this.manualZoom;
    if (this.mph < 25) return 18.0;
    if (this.mph < 45) return 17.0;
    if (this.mph < 60) return 16.2;
    return 15.5;
  }

  applyCamera() {
    if (this.marker) {
      this.marker.setLngLat(this.coords);
      if (typeof this.marker.setRotation === "function") {
        this.marker.setRotation(this.heading);
      }
    }
    if (this.map && this.mapReady3D && this.autoFollow) {
      const is3D = !this.userLocked2D && this.terrainEnabled;
      const topPad = is3D ? Math.round((this.host.clientHeight || 500) * 0.42) : 0;
      try {
        this.map.easeTo({
          center: this.coords,
          zoom: this.computeZoom(),
          pitch: is3D ? 62 : 0,
          bearing: this.heading,
          padding: { top: topPad, bottom: 0, left: 0, right: 0 },
          duration: 450,
          easing: (t) => t
        });
      } catch {}
    }
    if (this.wrap.classList.contains("mode-2d")) this.draw2D();
  }

  setTelemetry(mph, ambientF, isLiveObd = false) {
    this.mph = Math.max(0, Number(mph || 0));
    if (isLiveObd && typeof ambientF === "number" && Number.isFinite(ambientF) && ambientF > -40 && ambientF < 140) {
      this.ambientF = ambientF;
    }
    this.emitSurfaceAlerts();
    if (this.autoFollow) this.applyCamera();
  }

  startGps() {
    if (!("geolocation" in navigator)) return;
    navigator.geolocation.watchPosition(
      (pos) => {
        this.coords = [pos.coords.longitude, pos.coords.latitude];
        if (typeof pos.coords.heading === "number" && !Number.isNaN(pos.coords.heading)) this.heading = pos.coords.heading;
        if (typeof pos.coords.speed === "number" && !Number.isNaN(pos.coords.speed)) this.mph = pos.coords.speed * 2.23694;
        this.applyCamera();
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 1000 }
    );
  }

  async pollWeather() {
    if (navigator.onLine === false) return;
    try {
      const [lon, lat] = this.coords;
      const r = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,dew_point_2m,precipitation&temperature_unit=fahrenheit`
      );
      const j = await r.json();
      if (typeof j?.current?.temperature_2m === "number" && Number.isFinite(j.current.temperature_2m)) {
        this.hasWeatherTemp = true;
        if (this.mph === 0) this.ambientF = j.current.temperature_2m;
      }
      if (typeof j?.current?.dew_point_2m === "number" && Number.isFinite(j.current.dew_point_2m)) {
        this.dewPointF = j.current.dew_point_2m;
      }
      this.precipRisk = Number(j?.current?.precipitation || 0) > 0.1;
      this.emitSurfaceAlerts();
    } catch {}
  }

  startWeatherPoll() {
    this.pollWeather();
    setInterval(() => this.pollWeather(), 300000);
  }

  emitSurfaceAlerts() {
    if (!this.hasWeatherTemp && this.mph === 0 && this.ambientF === 68) {
      this.setIceState(false);
      return;
    }
    const spread = typeof this.dewPointF === "number" ? Math.abs(this.ambientF - this.dewPointF) : null;
    const tripFreeze = this.ambientF <= 34 || (this.ambientF <= 38 && spread !== null && spread <= 4) || this.precipRisk;
    const clearFreeze = this.ambientF >= 37 && (spread === null || spread > 6) && !this.precipRisk;

    let nextIce = this.lastIceState ?? false;
    if (tripFreeze) nextIce = true;
    else if (clearFreeze) nextIce = false;

    this.setIceState(nextIce);
  }

  setIceState(ice) {
    if (ice === this.lastIceState) return;
    this.lastIceState = ice;
    this.onSurfaceAlerts?.({ ice, ambientF: this.ambientF });
  }

  async searchPlaces(q) {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`);
    return r.json();
  }

  async buildRoute(destLon, destLat, name) {
    const [oLon, oLat] = this.coords;
    const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${oLon},${oLat};${destLon},${destLat}?overview=full&geometries=geojson`);
    const j = await r.json();
    const route = j?.routes?.[0];
    if (!route) return;
    this.routeCoords = route.geometry.coordinates;
    this.routeGeo = { type: "Feature", geometry: route.geometry };
    this.map?.getSource("route-line")?.setData(this.routeGeo);
    const miles = (route.distance / 1609.344).toFixed(1);
    const mins = Math.max(1, Math.round(route.duration / 60));
    const eta = new Date(Date.now() + route.duration * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    this.onRouteInfo?.({
      name,
      miles,
      mins,
      eta,
      maneuver: route.legs?.[0]?.steps?.[0]?.maneuver?.modifier || "straight"
    });
    this.draw2D();
  }

  toggleSimDrive() {
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
      return false;
    }
    if (!this.routeCoords.length) return false;
    this.simIdx = 0;
    this.simTimer = setInterval(() => {
      if (this.simIdx >= this.routeCoords.length - 1) {
        clearInterval(this.simTimer);
        this.simTimer = null;
        return;
      }
      const p0 = this.routeCoords[this.simIdx];
      const p1 = this.routeCoords[++this.simIdx];
      this.coords = p0;
      this.heading = (Math.atan2(p1[0] - p0[0], p1[1] - p0[1]) * 180 / Math.PI + 360) % 360;
      this.mph = 56;
      this.applyCamera();
    }, 650);
    return true;
  }

  clearRoute() {
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    this.routeCoords = [];
    this.routeGeo = null;
    this.map?.getSource("route-line")?.setData({ type: "FeatureCollection", features: [] });
    this.draw2D();
  }

  drawRoundedRect(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === "function") {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      return;
    }
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  draw2D() {
    if (!this.canvas) return;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const w = this.canvas.width = this.canvas.clientWidth || 640;
    const h = this.canvas.height = this.canvas.clientHeight || 360;

    ctx.fillStyle = "#0b0c0e";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = "rgba(147,197,253,0.12)";
    ctx.lineWidth = 1;
    for (let x = 0; x < w; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (let y = 0; y < h; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

    const cx = w * 0.5;
    const cy = h * 0.72;
    if (this.routeCoords.length > 1) {
      ctx.strokeStyle = "#3b82f6";
      ctx.lineWidth = 6;
      ctx.beginPath();
      this.routeCoords.slice(this.simIdx, this.simIdx + 80).forEach(([lon, lat], i) => {
        const dx = (lon - this.coords[0]) * 90000;
        const dy = -(lat - this.coords[1]) * 111000;
        const px = cx + dx;
        const py = cy + dy;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((this.heading * Math.PI) / 180);
    ctx.fillStyle = "#c7d0dc";
    ctx.strokeStyle = "#0b0f17";
    ctx.lineWidth = 2;
    this.drawRoundedRect(ctx, -16, -28, 32, 56, 11);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#182232";
    this.drawRoundedRect(ctx, -11, -15, 22, 28, 6);
    ctx.fill();
    ctx.fillStyle = "#e0f2fe";
    ctx.fillRect(-12, -26, 7, 3);
    ctx.fillRect(5, -26, 7, 3);
    ctx.fillStyle = "#ef4444";
    ctx.fillRect(-11, 24, 22, 3);
    ctx.restore();
  }
}
