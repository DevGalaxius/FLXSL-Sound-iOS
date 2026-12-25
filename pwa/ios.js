// FLXSL Sound — comportement iOS (PWA et coquille native).
// Chargé avant api.js / app.js : aucun accès au DOM de l'application ici.
(function () {
  const ua = navigator.userAgent || "";
  const iOS =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  window.FLX_IOS = iOS;

  const standalone =
    window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);

  document.documentElement.classList.add(iOS ? "ios" : "web");
  if (standalone) document.documentElement.classList.add("standalone");
  if (window.FLX_NATIVE_APP) document.documentElement.classList.add("native-app");

  // Safari exige un geste pour débloquer l'audio. On le fait au premier contact,
  // avant que le réseau ne réponde, sinon play() est refusé après un await.
  let unlocked = false;
  const silent =
    "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

  function unlock() {
    if (unlocked) return;
    unlocked = true;
    try {
      const a = new Audio(silent);
      a.volume = 0.001;
      a.setAttribute("playsinline", "");
      a.play().catch(() => {});
    } catch {}
    try {
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }
    } catch {}
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("touchstart", unlock, true);
  }
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("touchstart", unlock, true);

  // PWA : le service worker met la coquille en cache pour un lancement rapide
  // et un fonctionnement hors ligne partiel. Les appels /api ne sont jamais
  // mis en cache (le relais doit rester frais).
  if (!window.FLX_NATIVE_APP && "serviceWorker" in navigator && location.protocol === "https:") {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch((e) => console.warn("sw", e));
    });
  }

  // Double-tap : iOS zoome encore malgré la balise viewport sur certaines
  // versions. On neutralise uniquement le second tap très rapide.
  let lastTap = 0;
  document.addEventListener(
    "touchend",
    (e) => {
      const now = Date.now();
      if (now - lastTap < 300 && e.cancelable) e.preventDefault();
      lastTap = now;
    },
    { passive: false }
  );

  // Un appui long sur un bouton ne doit pas ouvrir le menu de sélection.
  document.addEventListener("contextmenu", (e) => {
    if (e.target && e.target.closest && e.target.closest("button, .nav-item, .card")) {
      e.preventDefault();
    }
  });

  // Quand l'app revient au premier plan, l'interface redemande l'état au pont
  // natif ; le lecteur natif est la source de vérité.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && window.FLX_PLAYER_BRIDGE) {
      try {
        window.FLX_PLAYER_BRIDGE.sync && window.FLX_PLAYER_BRIDGE.sync();
      } catch {}
    }
  });
})();
