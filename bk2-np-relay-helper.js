export function publishNowPlaying(payload, {
  channelNames = ["bk2_now_playing", "now_playing", "media_session", "ytm_bridge"],
  storageKey = "bk2_np_payload",
  cacheKey = "bk2_np_cache"
} = {}) {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (!serialized) return;

  try {
    localStorage.setItem(storageKey, serialized);
    localStorage.setItem(cacheKey, serialized);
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
    window.postMessage({ type: "now_playing", payload }, "*");
  } catch {}

  try {
    window.__bk2SetNowPlaying?.(payload);
  } catch {}
}
