const APP_CACHE = "bk2-hud-v19";
const TILE_CACHE = "bk2-map-tiles-v1";

const APP_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-512-maskable.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) =>
      Promise.allSettled(APP_ASSETS.map((a) => cache.add(a).catch(() => null)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== APP_CACHE && k !== TILE_CACHE).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

function isCartoTile(url) {
  return (
    (url.hostname.endsWith("basemaps.cartocdn.com") || url.hostname.endsWith("tile.openstreetmap.org")) &&
    /\/\d+\/\d+\/\d+(?:@2x)?\.png$/i.test(url.pathname)
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (isCartoTile(url)) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) {
          fetch(request).then((res) => {
            if (res && (res.ok || res.type === "opaque")) cache.put(request, res.clone());
          }).catch(() => {});
          return cached;
        }
        try {
          const res = await fetch(request);
          if (res && (res.ok || res.type === "opaque")) cache.put(request, res.clone());
          return res;
        } catch {
          return new Response("", { status: 503, statusText: "Offline tile miss" });
        }
      })
    );
    return;
  }

  if (url.origin === self.location.origin) {
    const isDocOrManifest =
      request.mode === "navigate" ||
      url.pathname.endsWith("/") ||
      url.pathname.endsWith("/index.html") ||
      url.pathname.endsWith("/manifest.json");

    if (isDocOrManifest) {
      event.respondWith(
        fetch(request)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(APP_CACHE).then((c) => c.put(request, copy));
            }
            return res;
          })
          .catch(async () => (await caches.match(request)) || caches.match("./index.html"))
      );
      return;
    }

    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(APP_CACHE).then((c) => c.put(request, copy));
          }
          return res;
        });
      })
    );
  }

});
