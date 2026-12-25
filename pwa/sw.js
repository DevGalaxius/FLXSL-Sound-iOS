// FLXSL Sound iOS — coquille hors ligne. Les données musicales ne sont
// jamais mises en cache ici : /api et les CDN restent en réseau direct.
const CACHE = "flxsl-ios-1.5.4";
const SHELL = [
  "./",
  "./index.html",
  "./app.css",
  "./ios.css",
  "./api.js",
  "./app.js",
  "./offline.js",
  "./ios.js",
  "./config.js",
  "./manifest.webmanifest",
  "./vendor/hls.min.js",
  "./assets/logo-mark.png",
  "./assets/favicon-32.png",
  "./assets/favicon.png",
  "./assets/instrument-serif.woff2",
  "./assets/instrument-serif-italic.woff2",
  "./assets/plex-sans-400.woff2",
  "./assets/plex-mono-400.woff2",
  "./assets/plex-mono-500.woff2",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((u) => new Request(u, { cache: "reload" }))))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/api/")) return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put("./index.html", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("./index.html").then((r) => r || caches.match("./")))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((hit) => {
      if (hit) {
        // Rafraîchit en arrière-plan sans bloquer.
        fetch(req)
          .then((res) => {
            if (res && res.ok) caches.open(CACHE).then((c) => c.put(req, res)).catch(() => {});
          })
          .catch(() => {});
        return hit;
      }
      return fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("./index.html"));
    })
  );
});
