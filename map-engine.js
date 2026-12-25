export class RadarAggregator {
  constructor({ onLog } = {}) {
    this.onLog = onLog;
    this.sources = { overpass: new Map(), dot: new Map(), relay: new Map(), local: new Map() };
    this.relayUrl = localStorage.getItem("bk2_radar_relay") || "";
    this.dotUrl = localStorage.getItem("bk2_dot_feed") || "";
    this.lastOverpassAt = 0;
  }

  setEndpoints({ relayUrl, dotUrl }) {
    if (typeof relayUrl === "string") {
      this.relayUrl = relayUrl.trim();
      localStorage.setItem("bk2_radar_relay", this.relayUrl);
    }
    if (typeof dotUrl === "string") {
      this.dotUrl = dotUrl.trim();
      localStorage.setItem("bk2_dot_feed", this.dotUrl);
    }
  }

  addLocalPin(lon, lat, bearing = 0, kind = "police", ttlMs = 20 * 60 * 1000) {
    const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.sources.local.set(id, {
      id, lon, lat, bearing, kind,
      source: "local", confidence: 0.65,
      updatedAt: Date.now(), expiresAt: Date.now() + ttlMs
    });
    return this.getMergedGeoJson();
  }

  async pollOverpass([lon, lat], radiusMeters = 2500) {
    const now = Date.now();
    if (now - this.lastOverpassAt < 60000 || navigator.onLine === false) return;
    this.lastOverpassAt = now;
    const q = `[out:json][timeout:12];(node["highway"="speed_camera"](around:${radiusMeters},${lat},${lon});node["man_made"="surveillance"](around:${radiusMeters},${lat},${lon}););out body;`;
    try {
      const r = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body: `data=${encodeURIComponent(q)}` });
      if (!r.ok) return;
      const j = await r.json();
      this.sources.overpass.clear();
      for (const el of j.elements || []) {
        if (typeof el.lon !== "number" || typeof el.lat !== "number") continue;
        this.sources.overpass.set(`osm-${el.id}`, {
          id: `osm-${el.id}`, lon: el.lon, lat: el.lat, bearing: null,
          kind: el.tags?.highway === "speed_camera" ? "radar" : "cam",
          source: "overpass", confidence: 0.75, updatedAt: now, expiresAt: now + 15 * 60 * 1000
        });
      }
    } catch (e) { this.onLog?.(`Overpass err: ${e.message}`); }
  }

  async pollJsonSource(bucketKey, url, defaultKind = "police") {
    if (!url || navigator.onLine === false) return;
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) return;
      const data = await r.json();
      const items = Array.isArray(data) ? data : (data.features || data.alerts || []);
      const now = Date.now();
      this.sources[bucketKey].clear();
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const coords = it.geometry?.coordinates || [it.lon, it.lat];
        const lon = Number(coords?.[0]), lat = Number(coords?.[1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        const props = it.properties || it;
        const id = String(props.id || `${bucketKey}-${i}`);
        this.sources[bucketKey].set(id, {
          id, lon, lat, bearing: typeof props.bearing === "number" ? props.bearing : null,
          kind: props.kind || defaultKind, source: bucketKey,
          confidence: Number(props.confidence || 0.7), updatedAt: now,
          expiresAt: Number(props.expiresAt || now + 10 * 60 * 1000)
        });
      }
    } catch {}
  }

  async pollAll(coords) {
    await Promise.all([
      this.pollOverpass(coords),
      this.pollJsonSource("dot", this.dotUrl, "hazard"),
      this.pollJsonSource("relay", this.relayUrl, "police")
    ]);
    return this.getMergedGeoJson();
  }

  _distMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  getMergedGeoJson() {
    const now = Date.now(), all = [];
    for (const bucket of Object.values(this.sources)) {
      for (const [k, item] of bucket.entries()) {
        if (item.expiresAt <= now) bucket.delete(k);
        else all.push({ ...item, sources: [item.source] });
      }
    }
    const merged = [];
    for (const item of all) {
      const hit = merged.find((m) => m.kind === item.kind && this._distMeters(m.lat, m.lon, item.lat, item.lon) < 100);
      if (hit) {
        hit.confidence = Math.min(1, +(hit.confidence + item.confidence * 0.35).toFixed(2));
        if (!hit.sources.includes(item.source)) hit.sources.push(item.source);
        if (item.updatedAt > hit.updatedAt) { hit.updatedAt = item.updatedAt; hit.expiresAt = Math.max(hit.expiresAt, item.expiresAt); }
      } else merged.push(item);
    }
    return {
      type: "FeatureCollection",
      features: merged.map((m) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [m.lon, m.lat] },
        properties: { id: m.id, kind: m.kind, bearing: m.bearing ?? 0, confidence: m.confidence, sources: m.sources.join(",") }
      }))
    };
  }
}

export class MapEngine {
  constructor({ hostId, canvasId, wrapId, onStatus, onRouteInfo, onSurfaceAlerts, onRadarAlert, onLog }) {
    this.host = document.getElementById(hostId);
    this.canvas = document.getElementById(canvasId);
    this.wrap = document.getElementById(wrapId);
    this.onStatus = onStatus;
    this.onRouteInfo = onRouteInfo;
    this.onSurfaceAlerts = onSurfaceAlerts;
    this.onRadarAlert = onRadarAlert;
    this.onLog = onLog;

    this.defaultCenter = [-111.9999, 41.1744];
    this.coords = [...this.defaultCenter];
    this.heading = 0;
    this.mph = 0;
    this.pitch = 62;
    this.terrainEnabled = true;
    this.autoFollow = true;
    this.manualZoom = null;
    this.userLocked2D = false;
    this.mode = "2d";
    this.mapReady3D = false;
    this.routeCoords = [];
    this.routeGeo = null;
    this.buildings2D = [];
    this._bldCacheKey = "";
    this._bldFetchedAt = 0;
    this.radar = new RadarAggregator({ onLog });
    this.radarGeo = { type: "FeatureCollection", features: [] };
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
    this.startRadarLoop();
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
        <rect x="14" y="8" width="36" height="64" rx="14" fill="#cbd5e1" stroke="#080d18" stroke-width="2.5"/>
        <path d="M18 24 Q32 18 46 24 L43 56 Q32 61 21 56 Z" fill="#1e3a8a" stroke="#38bdf8" stroke-width="1.2"/>
        <rect x="22" y="31" width="20" height="18" rx="6" fill="#e0f2fe" opacity="0.9"/>
        <line x1="10" y1="34" x2="14" y2="34" stroke="#cbd5e1" stroke-width="3" stroke-linecap="round"/>
        <line x1="50" y1="34" x2="54" y2="34" stroke="#cbd5e1" stroke-width="3" stroke-linecap="round"/>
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
    if (this.marker) { try { this.marker.remove(); } catch {} this.marker = null; }
    if (this.map) { try { this.map.remove(); } catch {} this.map = null; }
    if (this.host) this.host.innerHTML = "";
  }

  init3D() {
    this.destroy3D();
    if (!window.maplibregl) { this.switchTo2D("NO WEBGL"); return; }

    try {
      this.map = new maplibregl.Map({
        container: this.host.id,
        style: "https://tiles.openfreemap.org/styles/dark",
        center: this.coords,
        zoom: this.computeZoom(),
        pitch: this.pitch,
        bearing: this.heading,
        antialias: true
      });

      this.marker = new maplibregl.Marker({
        element: this.createCoupePuck(),
        rotationAlignment: "viewport",
        pitchAlignment: "map"
      }).setLngLat(this.coords).addTo(this.map);

      this.loadTimeout = setTimeout(() => { if (!this.mapReady3D) this.switchTo2D("TILE TIMEOUT"); }, 6500);

      this.map.on("load", () => {
        this.applyLayers();
        this.enhanceRoadContrast();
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

  enhanceRoadContrast() {
    if (!this.map) return;
    for (const layer of this.map.getStyle()?.layers || []) {
      if (layer.type !== "line") continue;
      const id = layer.id.toLowerCase();
      try {
        if (id.includes("motorway") || id.includes("trunk")) {
          this.map.setPaintProperty(layer.id, "line-color", "#38bdf8");
          this.map.setPaintProperty(layer.id, "line-opacity", 0.98);
        } else if (id.includes("primary") || id.includes("secondary") || id.includes("highway")) {
          this.map.setPaintProperty(layer.id, "line-color", "#cbd5e1");
          this.map.setPaintProperty(layer.id, "line-opacity", 0.9);
        } else if (id.includes("street") || id.includes("road") || id.includes("minor")) {
          this.map.setPaintProperty(layer.id, "line-color", "#334155");
          this.map.setPaintProperty(layer.id, "line-opacity", 0.72);
        }
      } catch {}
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
          encoding: "terrarium", tileSize: 256, maxzoom: 15
        });
      }
      if (typeof this.map.setTerrain === "function") {
        this.map.setTerrain(use3D && this.map.getSource("terrarium") ? { source: "terrarium", exaggeration: 1.25 } : null);
      }
    } catch {}

    try {
      for (const layer of this.map.getStyle()?.layers || []) {
        if (layer.type === "fill-extrusion") this.map.setLayoutProperty(layer.id, "visibility", use3D ? "visible" : "none");
      }
      if (this.map.getSource("openmaptiles") && !this.map.getLayer("3d-buildings")) {
        this.map.addLayer({
          id: "3d-buildings", source: "openmaptiles", "source-layer": "building", type: "fill-extrusion", minzoom: 15,
          paint: { "fill-extrusion-color": "#1e3a8a", "fill-extrusion-height": ["coalesce", ["get", "render_height"], 10], "fill-extrusion-opacity": 0.85 }
        });
      }
      if (this.map.getLayer("3d-buildings")) this.map.setLayoutProperty("3d-buildings", "visibility", use3D ? "visible" : "none");
    } catch {}

    try {
      if (!this.map.getSource("route-line")) {
        this.map.addSource("route-line", { type: "geojson", data: this.routeGeo || { type: "FeatureCollection", features: [] } });
        this.map.addLayer({ id: "route-line-layer", type: "line", source: "route-line", paint: { "line-color": "#38bdf8", "line-width": 8, "line-opacity": 0.92 } });
      }
      if (!this.map.getSource("radar-alerts")) {
        this.map.addSource("radar-alerts", { type: "geojson", data: this.radarGeo });
        this.map.addLayer({
          id: "radar-alerts-layer", type: "circle", source: "radar-alerts",
          paint: {
            "circle-radius": 8,
            "circle-color": ["match", ["get", "kind"], "police", "#ef4444", "radar", "#f59e0b", "#38bdf8"],
            "circle-stroke-width": 2.5,
            "circle-stroke-color": "#f8fafc"
          }
        });
      }
    } catch {}
  }

  setTrafficOverlay(enabled, tileTemplates = []) {
    if (!this.map) return;
    const srcId = "live-traffic-src", layerId = "live-traffic-layer";
    if (!enabled || !tileTemplates.length) {
      if (this.map.getLayer(layerId)) this.map.removeLayer(layerId);
      if (this.map.getSource(srcId)) this.map.removeSource(srcId);
      return;
    }
    if (!this.map.getSource(srcId)) this.map.addSource(srcId, { type: "raster", tiles: tileTemplates, tileSize: 256 });
    if (!this.map.getLayer(layerId)) this.map.addLayer({ id: layerId, type: "raster", source: srcId, paint: { "raster-opacity": 0.72 } });
  }

  switchTo2D(reason) {
    this.mode = "2d";
    this.refreshBuildings2D(450);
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

  switchTo3D(label = `3D · ${this.pitch}°`) {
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
    if (nextEnabled) { this.onStatus?.("3D · LOADING"); this.init3D(); }
    else this.evaluateMode();
  }

  setPitchProfile(pitchDeg, zoomOverride = null) {
    this.pitch = pitchDeg;
    if (typeof zoomOverride === "number" || zoomOverride === null) this.manualZoom = zoomOverride;
    this.applyCamera();
  }

  evaluateMode() {
    if (navigator.onLine === false) { this.switchTo2D("OFFLINE"); return; }
    if (this.userLocked2D || !this.terrainEnabled) {
      this.switchTo2D(this.map && this.mapReady3D ? "0°" : "LOCKED");
      return;
    }
    if (!this.map) { this.init3D(); return; }
    if (this.mapReady3D) { this.map.resize(); this.switchTo3D(`3D · ${this.pitch}°`); }
    else this.map.triggerRepaint();
  }

  startHealthWatchdog() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = setInterval(() => { if (this.wrap.classList.contains("mode-2d")) this.draw2D(); }, 5000);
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
      if (typeof this.marker.setRotation === "function") this.marker.setRotation(this.heading);
    }
    if (this.map && this.mapReady3D && this.autoFollow) {
      const is3D = !this.userLocked2D && this.terrainEnabled;
      const topPad = is3D ? Math.round((this.host.clientHeight || 500) * 0.42) : 0;
      try {
        this.map.easeTo({
          center: this.coords, zoom: this.computeZoom(), pitch: is3D ? this.pitch : 0,
          bearing: this.heading, padding: { top: topPad, bottom: 0, left: 0, right: 0 },
          duration: 450, easing: (t) => t
        });
      } catch {}
    }
    this.evaluateRadarCone();
    if (this.wrap.classList.contains("mode-2d")) this.draw2D();
  }

  setTelemetry(mph, ambientF, isLiveObd = false) {
    this.mph = Math.max(0, Number(mph || 0));
    if (isLiveObd && typeof ambientF === "number" && Number.isFinite(ambientF) && ambientF > -40 && ambientF < 140) this.ambientF = ambientF;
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

  startRadarLoop() {
    const tick = async () => {
      this.radarGeo = await this.radar.pollAll(this.coords);
      this.map?.getSource("radar-alerts")?.setData(this.radarGeo);
      this.evaluateRadarCone();
    };
    tick();
    setInterval(tick, 12000);
  }

  flagLocalPolice() {
    this.radarGeo = this.radar.addLocalPin(this.coords[0], this.coords[1], this.heading, "police");
    this.map?.getSource("radar-alerts")?.setData(this.radarGeo);
    this.evaluateRadarCone();
    if (this.wrap.classList.contains("mode-2d")) this.draw2D();
  }

  evaluateRadarCone() {
    const [lon1, lat1] = this.coords;
    let best = null;
    for (const f of this.radarGeo.features || []) {
      const [lon2, lat2] = f.geometry.coordinates;
      const meters = this.radar._distMeters(lat1, lon1, lat2, lon2);
      const miles = meters / 1609.344;
      if (miles > 1.5 || meters < 15) continue;
      const toRad = (d) => (d * Math.PI) / 180, toDeg = (r) => (r * 180) / Math.PI;
      const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
      const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) - Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
      const bearing = (toDeg(Math.atan2(y, x)) + 360) % 360;
      let rel = ((bearing - this.heading + 540) % 360) - 180;
      if (Math.abs(rel) > 35) continue;
      if (!best || miles < best.miles) {
        best = { miles, relDeg: rel, kind: f.properties.kind, confidence: Number(f.properties.confidence || 0.7) };
      }
    }
    this.onRadarAlert?.(best);
  }

  async refreshBuildings2D(radiusMeters = 450) {
    if (navigator.onLine === false) return;
    const now = Date.now(), [lon, lat] = this.coords;
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    if (this._bldCacheKey === key && now - (this._bldFetchedAt || 0) < 120000) return;
    this._bldCacheKey = key; this._bldFetchedAt = now;
    const q = `[out:json][timeout:10];way["building"](around:${radiusMeters},${lat},${lon});out geom;`;
    try {
      const r = await fetch("https://overpass-api.de/api/interpreter", { method: "POST", body: `data=${encodeURIComponent(q)}` });
      if (!r.ok) return;
      const j = await r.json();
      this.buildings2D = (j.elements || []).map((el) => {
        const pts = (el.geometry || []).map((g) => [g.lon, g.lat]);
        const h = Math.min(48, Math.max(8, Number(el.tags?.["building:levels"] || 2) * 4.5));
        return pts.length >= 3 ? { pts, h } : null;
      }).filter(Boolean).slice(0, 220);
      if (this.wrap.classList.contains("mode-2d")) this.draw2D();
    } catch {}
  }

  async pollWeather() {
    if (navigator.onLine === false) return;
    try {
      const [lon, lat] = this.coords;
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m,dew_point_2m,precipitation&temperature_unit=fahrenheit`);
      const j = await r.json();
      if (typeof j?.current?.temperature_2m === "number" && Number.isFinite(j.current.temperature_2m)) {
        this.hasWeatherTemp = true;
        if (this.mph === 0) this.ambientF = j.current.temperature_2m;
      }
      if (typeof j?.current?.dew_point_2m === "number" && Number.isFinite(j.current.dew_point_2m)) this.dewPointF = j.current.dew_point_2m;
      this.precipRisk = Number(j?.current?.precipitation || 0) > 0.1;
      this.emitSurfaceAlerts();
    } catch {}
  }

  startWeatherPoll() { this.pollWeather(); setInterval(() => this.pollWeather(), 300000); }

  emitSurfaceAlerts() {
    if (!this.hasWeatherTemp && this.mph === 0 && this.ambientF === 68) { this.setIceState(false); return; }
    const spread = typeof this.dewPointF === "number" ? Math.abs(this.ambientF - this.dewPointF) : null;
    const tripFreeze = this.ambientF <= 34 || (this.ambientF <= 38 && spread !== null && spread <= 4) || this.precipRisk;
    const clearFreeze = this.ambientF >= 37 && (spread === null || spread > 6) && !this.precipRisk;
    let nextIce = this.lastIceState ?? false;
    if (tripFreeze) nextIce = true; else if (clearFreeze) nextIce = false;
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
    this.onRouteInfo?.({ name, miles, mins, eta, maneuver: route.legs?.[0]?.steps?.[0]?.maneuver?.modifier || "straight" });
    this.draw2D();
  }

  toggleSimDrive() {
    if (this.simTimer) { clearInterval(this.simTimer); this.simTimer = null; return false; }
    if (!this.routeCoords.length) return false;
    this.simIdx = 0;
    this.simTimer = setInterval(() => {
      if (this.simIdx >= this.routeCoords.length - 1) { clearInterval(this.simTimer); this.simTimer = null; return; }
      const p0 = this.routeCoords[this.simIdx], p1 = this.routeCoords[++this.simIdx];
      this.coords = p0;
      this.heading = (Math.atan2(p1[0] - p0[0], p1[1] - p0[1]) * 180 / Math.PI + 360) % 360;
      this.mph = 56;
      this.applyCamera();
    }, 650);
    return true;
  }

  clearRoute() {
    if (this.simTimer) { clearInterval(this.simTimer); this.simTimer = null; }
    this.routeCoords = []; this.routeGeo = null;
    this.map?.getSource("route-line")?.setData({ type: "FeatureCollection", features: [] });
    this.draw2D();
  }

  drawRoundedRect(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === "function") { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); return; }
    const rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath(); ctx.moveTo(x + rad, y); ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad); ctx.arcTo(x, y + h, x, y, rad); ctx.arcTo(x, y, x + w, y, rad); ctx.closePath();
  }

  draw2D() {
    if (!this.canvas) return;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    const w = this.canvas.width = this.canvas.clientWidth || 640;
    const h = this.canvas.height = this.canvas.clientHeight || 360;

    ctx.fillStyle = "#070b14";
    ctx.fillRect(0, 0, w, h);

    const cx = w * 0.5, cy = h * 0.72;
    const toPt = ([lon, lat], lift = 0) => [cx + (lon - this.coords[0]) * 86000, cy - (lat - this.coords[1]) * 111000 - lift];

    ctx.strokeStyle = "rgba(125, 211, 252, 0.08)";
    ctx.lineWidth = 1;
    for (let x = 0; x < w; x += 48) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
    for (let y = 0; y < h; y += 48) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }

    if (this.buildings2D?.length) {
      for (const b of this.buildings2D) {
        const lift = b.h * 0.35;
        const basePts = b.pts.map((p) => toPt(p, 0));
        const roofPts = b.pts.map((p) => toPt(p, lift));
        ctx.fillStyle = "rgba(30, 58, 138, 0.42)";
        for (let i = 0; i < basePts.length; i++) {
          const n = (i + 1) % basePts.length;
          ctx.beginPath(); ctx.moveTo(basePts[i][0], basePts[i][1]); ctx.lineTo(basePts[n][0], basePts[n][1]);
          ctx.lineTo(roofPts[n][0], roofPts[n][1]); ctx.lineTo(roofPts[i][0], roofPts[i][1]); ctx.closePath(); ctx.fill();
        }
        ctx.fillStyle = "rgba(24, 38, 68, 0.92)";
        ctx.strokeStyle = "rgba(203, 213, 225, 0.38)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        roofPts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath(); ctx.fill(); ctx.stroke();
      }
    }

    if (this.routeCoords.length > 1) {
      ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 6; ctx.beginPath();
      this.routeCoords.slice(this.simIdx, this.simIdx + 80).forEach((pt, i) => {
        const [px, py] = toPt(pt, 0);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }

    for (const f of this.radarGeo.features || []) {
      const [px, py] = toPt(f.geometry.coordinates, 0);
      ctx.fillStyle = f.properties.kind === "police" ? "#ef4444" : "#f59e0b";
      ctx.beginPath(); ctx.arc(px, py, 6, 0, Math.PI * 2); ctx.fill();
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((this.heading * Math.PI) / 180);
    ctx.fillStyle = "#cbd5e1"; ctx.strokeStyle = "#080d18"; ctx.lineWidth = 2;
    this.drawRoundedRect(ctx, -16, -28, 32, 56, 11); ctx.fill(); ctx.stroke();
    ctx.fillStyle = "#1e3a8a";
    this.drawRoundedRect(ctx, -11, -15, 22, 28, 6); ctx.fill();
    ctx.fillStyle = "#e0f2fe"; ctx.fillRect(-12, -26, 7, 3); ctx.fillRect(5, -26, 7, 3);
    ctx.fillStyle = "#ef4444"; ctx.fillRect(-11, 24, 22, 3);
    ctx.restore();
  }
}
