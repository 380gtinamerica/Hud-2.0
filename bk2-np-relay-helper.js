export function publishNowPlaying(payload, {
  channelNames = ["bk2_now_playing", "now_playing", "media_session", "ytm_bridge"],
  storageKey = "bk2_np_payload",
  cacheKey = "bk2_np_cache"
} = {}) {
  if (payload == null) return;
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (!serialized) return;

  let cacheEntry = serialized;
  try {
    const parsed = typeof payload === "string" ? JSON.parse(payload) : payload;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      cacheEntry = JSON.stringify({ ...parsed, ts: parsed.ts ?? Date.now() });
    }
  } catch {}

  try {
    localStorage.setItem(storageKey, serialized);
    localStorage.setItem(cacheKey, cacheEntry);
  } catch {}

  for (const name of channelNames) {
    try {
      if ("BroadcastChannel" in window) {
        const bc = new BroadcastChannel(name);
        bc.postMessage(payload);
        bc.close();
      }
    } catch {}
  }

  try {
    window.dispatchEvent(new CustomEvent("bk2:now-playing", { detail: payload }));
    const targetOrigin = window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : "*";
    window.postMessage({ type: "now_playing", payload }, targetOrigin);
  } catch {}

  try {
    window.__bk2SetNowPlaying?.(payload);
  } catch {}
}
