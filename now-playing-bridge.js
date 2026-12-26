export function createNowPlayingBridge({
  titleEl,
  artistEl,
  appEl,
  relayInput,
  log = () => {},
  channelNames = ["bk2_now_playing", "now_playing", "media_session", "ytm_bridge"],
  storageKeys = [
    "bk2_np_payload",
    "bk2_np_cache",
    "now_playing",
    "ytm_np",
    "media_session",
    "tasker_np",
    "macrodroid_np"
  ],
  cacheKey = "bk2_np_cache",
  pollMs = 2500,
  staleHoldMs = 180000
} = {}) {
  let lastSig = "";
  let lastGood = null;
  let lastGoodAt = 0;
  let lastErrAt = 0;
  let pollTimer = null;
  let sweepTimer = null;
  let activeController = null;
  let inFlight = false;
  let destroyed = false;

  const storageSnapshot = new Map();

  const safeGetStorage = (key) => {
    try { return localStorage.getItem(key); } catch { return null; }
  };

  const safeSetStorage = (key, value) => {
    try { localStorage.setItem(key, value); } catch {}
  };

  const normalize = (raw) => {
    if (!raw) return null;
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        const item = normalize(entry);
        if (item) return item;
      }
      return null;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "{}" || trimmed === "null") return null;
      try {
        return normalize(JSON.parse(trimmed));
      } catch {
        const parts = trimmed.split(/\s+[-–—|•·]\s+/);
        return {
          title: parts[0] || trimmed,
          artist: parts.slice(1).join(" - ") || "",
          app: "YT Music",
          playing: true
        };
      }
    }
    if (typeof raw !== "object") return null;

    const src =
      raw.nowPlaying || raw.now_playing || raw.media || raw.track ||
      raw.currentTrack || raw.item || raw.data || raw.payload || raw;

    const title = String(src.title ?? src.song ?? src.trackName ?? src.track ?? src.name ?? src.label ?? "").trim();
    const artist = String(src.artist ?? src.artists ?? src.author ?? src.subtitle ?? src.channel ?? src.uploader ?? "").trim();
    const app = String(src.app ?? src.source ?? src.packageName ?? src.pkg ?? src.player ?? "YT Music").trim();
    const stateStr = String(src.state ?? src.status ?? src.playbackState ?? "").toLowerCase();

    const playing = typeof src.playing === "boolean"
      ? src.playing
      : typeof src.isPlaying === "boolean"
        ? src.isPlaying
        : !/paused|stopped|idle|none|ended/.test(stateStr);

    if (!title && !artist) return null;
    return {
      title: title || "Unknown Track",
      artist,
      app: /youtube\.music|ytm|yt music|music\.youtube/i.test(app) ? "YT Music" : (app || "Media"),
      playing
    };
  };

  const render = (item, { force = false } = {}) => {
    const now = Date.now();
    if (!item) {
      if (!force && lastGood && now - lastGoodAt < staleHoldMs) return;
      return;
    }
    const sig = `${item.title}|${item.artist}|${item.app}|${item.playing}`;
    if (!force && sig === lastSig) return;

    lastSig = sig;
    lastGood = item;
    lastGoodAt = now;

    if (titleEl) titleEl.textContent = item.title;
    if (artistEl) artistEl.textContent = item.artist || (item.playing ? "Playing" : "Paused");
    if (appEl) appEl.textContent = item.playing ? item.app : `${item.app} · Paused`;

    try {
      document.body?.setAttribute("data-bk2-np", JSON.stringify(item));
    } catch {}
    safeSetStorage(cacheKey, JSON.stringify({ ...item, ts: now }));
  };

  const ingest = (raw, opts = {}) => {
    if (destroyed) return;
    const item = normalize(raw);
    if (item) render(item, opts);
  };

  const channels = [];
  for (const name of channelNames) {
    try {
      if ("BroadcastChannel" in window) {
        const bc = new BroadcastChannel(name);
        bc.onmessage = (ev) => ingest(ev.data);
        channels.push(bc);
      }
    } catch {}
  }

  const allStorageKeys = [...new Set([...storageKeys, cacheKey])];
  const onStorage = (ev) => {
    if (!ev.key || !ev.newValue) return;
    if (allStorageKeys.includes(ev.key) || /np|media|track|ytm|now_playing/i.test(ev.key)) {
      storageSnapshot.set(ev.key, ev.newValue);
      ingest(ev.newValue);
    }
  };
  window.addEventListener("storage", onStorage);

  const scanStorage = () => {
    for (const key of allStorageKeys) {
      const val = safeGetStorage(key);
      if (val && val !== storageSnapshot.get(key)) {
        storageSnapshot.set(key, val);
        ingest(val);
      }
    }
  };

  const onMessage = (ev) => {
    const d = ev?.data;
    if (!d) return;
    if (typeof d === "string" && /title|song|artist|now_playing|track/i.test(d)) ingest(d);
    else if (typeof d === "object") ingest(d.payload ?? d.data ?? d.nowPlaying ?? d);
  };
  window.addEventListener("message", onMessage);

  const onSwMessage = (ev) => {
    const d = ev?.data;
    if (d && (d.type === "now_playing" || d.type === "np" || d.title || d.song || d.payload)) {
      ingest(d.payload ?? d);
    }
  };
  navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

  const eventNames = ["bk2:now-playing", "now-playing", "media:update", "ytm:track"];
  const onCustomEvent = (ev) => ingest(ev?.detail ?? ev?.data);
  for (const evName of eventNames) {
    window.addEventListener(evName, onCustomEvent);
    document.addEventListener(evName, onCustomEvent);
  }

  let attrObserver = null;
  try {
    if (typeof MutationObserver === "function" && document.documentElement) {
      attrObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === "attributes" && m.attributeName && m.attributeName !== "data-bk2-np") {
            const val = m.target.getAttribute(m.attributeName);
            if (val) ingest(val);
          }
        }
      });
      attrObserver.observe(document.documentElement, {
        attributes: true,
        subtree: true,
        attributeFilter: ["data-now-playing", "data-track", "data-media"]
      });
    }
  } catch {}

  const readSeeds = () => {
    try {
      const url = new URL(window.location.href);
      for (const param of ["np", "track", "song", "media"]) {
        const v = url.searchParams.get(param);
        if (v) ingest(decodeURIComponent(v), { force: true });
      }
      const hashMatch = window.location.hash.match(/(?:np|track|media)=([^&]+)/i);
      if (hashMatch) ingest(decodeURIComponent(hashMatch[1]), { force: true });
    } catch {}
    try {
      if (typeof window.name === "string" && /title|song|artist|nowPlaying/i.test(window.name)) {
        ingest(window.name, { force: true });
      }
    } catch {}
    try {
      for (const c of document.cookie.split(";").map((s) => s.trim())) {
        if (/^(?:bk2_np|now_playing|np)=/i.test(c)) {
          ingest(decodeURIComponent(c.split("=").slice(1).join("=")), { force: true });
        }
      }
    } catch {}
  };

  const prevSetNowPlaying = window.setNowPlaying;
  const prevBk2Set = window.__bk2SetNowPlaying;
  const prevMediaUpdate = window.onMediaUpdate;
  window.__bk2SetNowPlaying = (payload) => ingest(payload, { force: true });
  window.setNowPlaying = (payload) => ingest(payload, { force: true });
  window.onMediaUpdate = (payload) => ingest(payload, { force: true });

  const getRelayUrls = () => {
    const raw = typeof relayInput === "function"
      ? relayInput()
      : (relayInput?.value ?? safeGetStorage("bk2_np_relay") ?? "");
    const urls = String(raw).split(/[\n,]+/).map((u) => u.trim()).filter(Boolean);
    if (safeGetStorage("bk2_np_sweep") === "1") {
      for (const h of ["127.0.0.1", "localhost"]) {
        for (const p of [8080, 8765, 9000, 18210]) {
          for (const path of ["/now-playing", "/media", "/np", "/status"]) {
            urls.push(`http://${h}:${p}${path}`);
          }
        }
      }
    }
    return [...new Set(urls)];
  };

  const pollRelay = async (force = false) => {
    if (destroyed || inFlight) return;
    if (!force && document.hidden) return;
    scanStorage();

    const urls = getRelayUrls();
    if (!urls.length) return;

    inFlight = true;
    const sweepEnabled = safeGetStorage("bk2_np_sweep") === "1";

    try {
      for (const base of urls.slice(0, 16)) {
        if (destroyed) return;
        const controller = new AbortController();
        activeController = controller;
        const timer = setTimeout(() => controller.abort(), 1400);
        try {
          const sep = base.includes("?") ? "&" : "?";
          const target = force ? `${base}${sep}_t=${Date.now()}` : base;
          const res = await fetch(target, { cache: "no-store", signal: controller.signal });
          if (!res.ok) continue;
          const text = (await res.text()).trim();
          if (!text) continue;
          let parsed = text;
          try { parsed = JSON.parse(text); } catch {}
          const item = normalize(parsed);
          if (item) {
            render(item, { force });
            return;
          }
        } catch (err) {
          if (err?.name === "AbortError") continue;
          if (!sweepEnabled && Date.now() - lastErrAt > 20000) {
            lastErrAt = Date.now();
            log(`NP relay err (${base}): ${err?.message || err}`);
          }
        } finally {
          clearTimeout(timer);
          if (activeController === controller) activeController = null;
        }
      }
      if (lastGood) render(lastGood);
    } finally {
      inFlight = false;
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible" && !destroyed) {
      pollRelay(true);
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  scanStorage();
  readSeeds();
  pollTimer = setInterval(() => pollRelay(false), pollMs);
  sweepTimer = setInterval(scanStorage, 1500);
  pollRelay(true);

  return {
    ingest,
    poll: () => pollRelay(true),
    destroy() {
      destroyed = true;
      clearInterval(pollTimer);
      clearInterval(sweepTimer);
      activeController?.abort();
      attrObserver?.disconnect?.();
      for (const bc of channels) { try { bc.close(); } catch {} }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("message", onMessage);
      navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
      for (const evName of eventNames) {
        window.removeEventListener(evName, onCustomEvent);
        document.removeEventListener(evName, onCustomEvent);
      }
      window.__bk2SetNowPlaying = prevBk2Set;
      window.setNowPlaying = prevSetNowPlaying;
      window.onMediaUpdate = prevMediaUpdate;
    }
  };
}
