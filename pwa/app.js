// FLXSL Sound — frontend. No account, no ads, no framework.

const {
  isNative,
  searchTracks,
  searchUsers,
  searchPlaylists,
  getArtist,
  getPlaylist,
  getTrack,
  related,
  personalFeed,
  resolvePlayable,
} = window.FLXAPI;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const STORE_KEY = "flxsl-sound-v1";

const el = {
  view: $("#view"),
  search: $("#searchInput"),
  nav: $("#nav"),
  railPlaylists: $("#railPlaylists"),
  player: $("#player"),
  playerArt: $("#playerArt"),
  playerTitle: $("#playerTitle"),
  playerArtist: $("#playerArtist"),
  playBtn: $("#playBtn"),
  shuffleBtn: $("#shuffleBtn"),
  repeatBtn: $("#repeatBtn"),
  likeCurrent: $("#likeCurrent"),
  seek: $("#seek"),
  seekFill: $("#seekFill"),
  seekBuffer: $("#seekBuffer"),
  seekKnob: $("#seekKnob"),
  timeNow: $("#timeNow"),
  timeTotal: $("#timeTotal"),
  vol: $("#vol"),
  volFill: $("#volFill"),
  volNum: $("#volNum"),
  muteBtn: $("#muteBtn"),
  toast: $("#toast"),
  studio: $("#studio"),
  modal: $("#modal"),
  wall: $("#wall"),
  wallVeil: $("#wallVeil"),
  clock: $("#clock"),
  flowTag: $("#flowTag"),
  shell: $("#shell"),
};

const nativeBridge = window.FLX_PLAYER_BRIDGE || window.FlxNative || null;
// iOS : le lecteur natif AVPlayer prend le relais pour l'audio d'arrière-plan.
const nativePlayer =
  !!window.FLX_PLAYER_BRIDGE || (!!nativeBridge && !(window.Hls && window.Hls.isSupported()));
let nativeActive = nativePlayer;

const audio = new Audio();
audio.preload = "auto";
// Pas de CORS forcé : certaines webradios (NTS) ne renvoient pas
// Access-Control-Allow-Origin sur leur edge final, ce qui coupe la lecture
// alors que le flux est valide. La lecture simple n'exige pas CORS.
audio.id = "audio";
audio.style.display = "none";
document.body.appendChild(audio);

const defaultState = () => ({
  lib: { tracks: [], playlists: [] },
  player: {
    queue: [],
    index: -1,
    current: null,
    shuffle: false,
    repeat: "off",
    volume: 0.8,
    muted: false,
  },
  ui: {
    wall: { mode: "none", image: null, imageName: "", videoUrl: "", videoName: "", dim: 60, blur: 0, sat: 100 },
    btnStyle: "plain",
    radius: 2,
    density: 4,
    accent: "#ff2b2b",
    dots: true,
    clock: true,
  },
  recent: [],
  searches: [],
  played: [],
  flow: { active: false, startedAt: 0 },
  done: {},
});

let S = defaultState();
let hls = null;
let currentStream = null;
let coverTarget = null;

// ------------------------------------------------------------------ storage

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    S = {
      ...defaultState(),
      ...parsed,
      lib: { ...defaultState().lib, ...(parsed.lib || {}) },
      player: { ...defaultState().player, ...(parsed.player || {}), queue: parsed.player?.queue || [] },
      flow: { ...defaultState().flow, ...(parsed.flow || {}) },
      ui: { ...defaultState().ui, ...(parsed.ui || {}), wall: { ...defaultState().ui.wall, ...(parsed.ui?.wall || {}) } },
    };
  } catch (e) {
    console.warn("state", e);
  }
}

function save() {
  try {
    const { player, dlIds, ...rest } = S;
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        ...rest,
        player: {
          ...player,
          current: player.current,
        },
      })
    );
  } catch (e) {
    /* quota video géré à part */
  }
}

let saveTimer = 0;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 220);
}

// --------------------------------------------------------------- wall media

const idb = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("flxsl-sound", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("media");
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async put(key, value) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").put(value, key);
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction("media", "readonly");
      const req = tx.objectStore("media").get(key);
      req.onsuccess = () => res(req.result || null);
      req.onerror = () => rej(req.error);
    });
  },
  async del(key) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").delete(key);
      tx.oncomplete = () => res(true);
      tx.onerror = () => rej(tx.error);
    });
  },
};

let videoUrl = null;

async function applyWall() {
  const w = S.ui.wall;
  document.documentElement.style.setProperty("--wall-dim", String((w.mode === "none" ? 0 : w.dim) / 100));
  document.documentElement.style.setProperty("--wall-blur", `${w.blur}px`);
  document.documentElement.style.setProperty("--wall-sat", `${w.sat}%`);

  const oldVideo = $("#wallVideo");
  if (oldVideo) oldVideo.remove();
  el.wall.style.backgroundImage = "";

  document.body.classList.remove("bg-on", "bg-video");
  document.body.classList.toggle("wall-blur", w.mode !== "none" && Number(w.blur) > 0);

  if (w.mode === "image" && w.image) {
    el.wall.style.backgroundImage = `url("${w.image}")`;
    document.body.classList.add("bg-on");
  } else if (w.mode === "video") {
    try {
      let src = w.videoUrl || null;
      if (!src) {
        const blob = await idb.get("wallVideo");
        if (blob) {
          if (videoUrl) URL.revokeObjectURL(videoUrl);
          videoUrl = URL.createObjectURL(blob);
          src = videoUrl;
        }
      }
      if (src) {
        const v = document.createElement("video");
        v.id = "wallVideo";
        v.src = src;
        v.autoplay = true;
        v.loop = true;
        v.muted = true;
        v.playsInline = true;
        v.style.cssText = "width:100%;height:100%;object-fit:cover;display:block";
        el.wall.appendChild(v);
        document.body.classList.add("bg-video");
      }
    } catch (e) {
      console.warn("wall video", e);
    }
  }
  el.wallVeil.style.opacity = w.mode === "none" ? "0" : String(w.dim / 100);
}

function readFileAsDataURL(file, cb) {
  const fr = new FileReader();
  fr.onload = () => cb(fr.result);
  fr.readAsDataURL(file);
}

async function shrinkImage(file, max = 2200) {
  const dataUrl = await new Promise((res) => readFileAsDataURL(file, res));
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = dataUrl;
  });
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale);
  c.height = Math.round(img.height * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

// ------------------------------------------------------------------- utils

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmt = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
};

const fmtNum = (n) => {
  n = Number(n) || 0;
  if (!n) return "0";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + " M";
  if (n >= 1000) return (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + " k";
  return String(n);
};

const artStyle = (url) => (url ? `style="background-image:url('${esc(url)}')"` : "");

let toastTimer = 0;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove("on"), 1900);
}

// remplacé par web/api.js

// ---------------------------------------------------------------- ui tokens

function applyUi() {
  const ui = S.ui;
  document.documentElement.style.setProperty("--accent", ui.accent);
  document.documentElement.style.setProperty("--r", `${ui.radius}px`);
  document.documentElement.setAttribute("data-btn-style", ui.btnStyle);
  document.body.classList.toggle("no-dots", !ui.dots);
  if (!ui.dots) {
    document.documentElement.style.setProperty("--dot-opacity", "0");
  } else {
    document.documentElement.style.removeProperty("--dot-opacity");
  }
  document.documentElement.style.setProperty("--pad", `${26 + Number(ui.density) * 2}px`);
  el.clock.classList.toggle("hide", !ui.clock);
  applyWall();
}

// --------------------------------------------------------------- components

function sameId(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
}

const SOURCE_LABELS = { soundcloud: "SoundCloud", youtube: "YouTube", audius: "Audius", archive: "Archive", jamendo: "Jamendo", openverse: "Openverse", wikimedia: "Wikimedia", ccmixter: "ccMixter", fma: "FMA", hearthis: "HearThis", radio: "Radio", somafm: "SomaFM", radiofrance: "Radio France", nts: "NTS", radioparadise: "Radio Paradise", radioswiss: "Radio Swiss", kexp: "KEXP" };

// Les listes de lecture sont stockées une seule fois par rendu. Avant, chaque
// ligne recopiait toute la liste dans un attribut data-ctx : sur une recherche
// de 30 résultats, le WebView devait parser des centaines de kilo-octets à
// chaque frappe, ce qui rendait la saisie poussive sur les téléphones.
const trackCtx = new Map();
let trackCtxSeq = 0;

function registerTrackCtx(list) {
  if (!Array.isArray(list) || !list.length) return "";
  for (const [key, value] of trackCtx) {
    if (value === list) return key;
  }
  const key = "ctx" + ++trackCtxSeq;
  trackCtx.set(key, list);
  while (trackCtx.size > 32) trackCtx.delete(trackCtx.keys().next().value);
  return key;
}

function trackRow(t, i, ctx) {
  const playing = S.player.current && sameId(S.player.current.id, t.id);
  const label = SOURCE_LABELS[t.source];
  const source = label || t.genre || "—";
  const ctxKey = registerTrackCtx(ctx);
  return `
    <div class="track ${playing ? "on" : ""}" data-track="${t.id}"${ctxKey ? ` data-ctx-key="${ctxKey}"` : ""}>
      <div class="track-num">${playing ? "▶" : String(i + 1).padStart(2, "0")}</div>
      <div class="track-main">
        <div class="track-art" ${artStyle(t.artwork)}></div>
        <div class="track-txt">
          <div class="track-title">${esc(t.title)}</div>
          <div class="track-artist"><span class="track-artist-name">${esc(t.artist)}</span>${label ? `<span class="src-tag">${label}</span>` : ""}</div>
        </div>
      </div>
      <div class="track-album">${esc(source)}</div>
      <div class="track-time">
        <span>${t.live ? "DIRECT" : fmt(t.duration)}</span>
        ${
          t.live || t.noDownload
            ? `<span class="track-dl" title="Téléchargement indisponible" aria-hidden="true"></span>`
            : `<button class="track-dl ${S.dlIds?.has(t.id) ? "done" : ""}" data-dl="${t.id}" title="${S.dlIds?.has(t.id) ? "Téléchargé" : "Télécharger"}" aria-label="Télécharger">
          <svg viewBox="0 0 24 24"><path d="M11 4h2v9.2l3.3-3.3 1.4 1.4-5.7 5.7-5.7-5.7 1.4-1.4L11 13.2zM5 18h14v2H5z"/></svg>
        </button>`
        }
      </div>
    </div>`;
}

function trackCard(t) {
  return `
    <article class="card" data-track="${t.id}" data-ctx='[]'>
      <div class="card-art" ${artStyle(t.artwork)}>
        <button class="card-play" aria-label="Lire">
          <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8z"/></svg>
        </button>
      </div>
      <div class="card-title">${esc(t.title)}</div>
      <div class="card-sub">${esc(t.artist)}</div>
    </article>`;
}

function artistCard(a) {
  return `
    <article class="card" data-artist="${a.id}">
      <div class="card-art" ${artStyle(a.artwork)}></div>
      <div class="card-title">${esc(a.title)}</div>
      <div class="card-sub">Artiste · ${fmtNum(a.followers)} abonnés</div>
    </article>`;
}

function playlistCard(p) {
  return `
    <article class="card" data-playlist="${p.id}">
      <div class="card-art" ${artStyle(p.artwork)}>
        <span class="card-kind">Playlist</span>
      </div>
      <div class="card-title">${esc(p.title)}</div>
      <div class="card-sub">${esc(p.artist)} · ${p.count} titres</div>
    </article>`;
}

function railSection(title, items, kind, subtitle = "") {
  if (!items || !items.length) return "";
  const body =
    kind === "artist"
      ? `<div class="grid-cards">${items.map(artistCard).join("")}</div>`
      : `<div class="grid-cards">${items.map(trackCard).join("")}</div>`;
  return `
    <section class="rail-sec">
      <header class="rail-head">
        <h2 class="h2">${esc(title)}</h2>
        <span class="mono">${esc(subtitle || "")}</span>
      </header>
      ${body}
    </section>`;
}

function skeleton(n = 6) {
  return `<div class="grid-cards">${Array.from({ length: n }, () => '<div class="skel"></div>').join("")}</div>`;
}

// --------------------------------------------------------------- home view

function hasTaste() {
  return (
    (S.searches?.length || 0) + (S.played?.length || 0) + (S.lib?.tracks?.length || 0) > 0
  );
}

function recommendationSeeds() {
  const queries = [];
  for (const q of S.searches || []) queries.push(q);
  for (const t of S.played || []) {
    if (t.genre) queries.push(t.genre);
  }
  for (const t of S.lib.tracks || []) {
    if (t.genre) queries.push(t.genre);
  }
  const seen = new Set();
  const unique = [];
  for (const raw of queries) {
    const q = String(raw || "").trim();
    const key = q.toLowerCase();
    if (!q || seen.has(key)) continue;
    seen.add(key);
    unique.push(q);
  }
  return {
    queries: unique.slice(0, 4),
    artists: [...new Set([...(S.played || []).map((t) => t.artistId), ...(S.lib.tracks || []).map((t) => t.artistId)].filter(Boolean))].slice(0, 2),
    exclude: [...(S.played || []).map((t) => t.id), ...(S.recent || [])],
  };
}

function recordSearch(term) {
  const q = String(term || "").trim();
  if (q.length < 2) return;
  S.searches = [q, ...(S.searches || []).filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 12);
  flowPreviewCache.at = 0;
  saveSoon();
}

// ------------------------------------------------------------------ flow mode
// Le Flow n'est pas une radio aléatoire : il part des recherches, des écoutes
// et des titres aimés, puis entrelace les rails du fil personnel pour éviter
// les blocs d'un seul artiste. La file est complétée automatiquement.

let flowPreviewCache = { at: 0, items: [] };
let flowLoading = false;
let flowStarting = false;

function flowBasis() {
  const played = [...(S.played || []), ...(S.lib.tracks || [])];
  const notGenre = new Set(["—", ...Object.values(SOURCE_LABELS)]);
  const searches = [...new Set((S.searches || []).map((q) => String(q || "").trim()).filter((q) => q.length > 1))].slice(0, 6);
  const genres = [...new Set(played.map((t) => String(t.genre || "").trim()).filter((g) => g && !notGenre.has(g)))].slice(0, 6);
  const artists = [...new Set(played.map((t) => String(t.artist || "").trim()).filter((a) => a && a !== "—"))].slice(0, 4);
  return { searches, genres, artists };
}

function flowSeeds() {
  const base = recommendationSeeds();
  const basis = flowBasis();
  const queries = [...new Set([...base.queries, ...basis.genres.slice(0, 2), ...basis.artists.slice(0, 2)])].slice(0, 4);
  const exclude = [...new Set([...(base.exclude || []), ...(S.player.queue || []).map((t) => t.id)])];
  return { queries, artists: base.artists, exclude };
}

function interleaveFlow(rails) {
  const lists = (rails || [])
    .map((r) => (r.items || []).filter((t) => t && t.id))
    .filter((list) => list.length);
  const out = [];
  const seen = new Set();
  for (let round = 0; ; round++) {
    let added = false;
    for (const list of lists) {
      const t = list[round];
      if (!t) continue;
      const key = String(t.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
      added = true;
    }
    if (!added) break;
  }
  return out;
}

async function flowBuild(limit = 24) {
  const seen = new Set((S.player.queue || []).map((t) => String(t.id)));
  if (S.player.current?.id) seen.add(String(S.player.current.id));

  let items = [];
  try {
    const data = await personalFeed(flowSeeds());
    items = interleaveFlow(data.rails);
  } catch (e) {
    console.warn("flow feed", e);
  }

  items = items.filter((t) => {
    if (!t || t.live) return false;
    const key = String(t.id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Secours : si le profil est trop étroit, on élargit autour du titre courant
  // ou du dernier titre écouté, sans jamais retomber sur du hasard pur.
  if (items.length < 6) {
    const current = S.player.current || (S.played || [])[0] || null;
    if (current?.id) {
      try {
        const more = await related(current.id);
        for (const t of more || []) {
          if (!t || t.live) continue;
          const key = String(t.id);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(t);
        }
      } catch {}
    }
  }
  return items.slice(0, limit);
}

async function flowMore() {
  if (!S.flow.active || flowLoading) return 0;
  flowLoading = true;
  try {
    const list = await flowBuild(18);
    if (!list.length) return 0;
    S.player.queue.push(...list);
    saveSoon();
    return list.length;
  } catch (e) {
    console.warn("flow more", e);
    return 0;
  } finally {
    flowLoading = false;
  }
}

function flowKeepFresh() {
  if (!S.flow.active) return;
  if (S.player.queue.length - S.player.index >= 6) return;
  flowMore().catch(() => {});
}

function renderFlowTag() {
  document.body.classList.toggle("flow-on", !!S.flow.active);
}

async function flowStart(restart = false) {
  if (!hasTaste()) {
    toast("Le Flow s'active après vos premières écoutes");
    go("#/search");
    setTimeout(() => el.search.focus(), 120);
    return;
  }
  if (S.flow.active && !restart) {
    go("#/flow");
    return;
  }
  if (flowStarting) return;
  flowStarting = true;
  if (parseHash().parts[0] !== "flow") go("#/flow");
  else viewFlow();
  try {
    toast("Construction de votre Flow…");
    const list = await flowBuild(24);
    if (!list.length) {
      toast("Flow indisponible pour le moment");
      flowStarting = false;
      viewFlow();
      return;
    }
    S.flow.active = true;
    S.flow.startedAt = Date.now();
    S.player.shuffle = false;
    el.shuffleBtn.classList.remove("on");
    playTrack(list[0], list, 0, { flow: true });
    save();
    renderFlowTag();
    flowStarting = false;
    viewFlow();
  } finally {
    flowStarting = false;
  }
}

function flowStop(quiet = false) {
  if (!S.flow.active) return;
  S.flow.active = false;
  saveSoon();
  renderFlowTag();
  if (!quiet) toast("Flow désactivé");
  if (parseHash().parts[0] === "flow") viewFlow();
}

function flowPreviewHtml(items) {
  if (!items.length) {
    return `<div class="empty"><h2 class="h2">Aperçu indisponible</h2><p>Le Flow se construira dès que le catalogue répondra.</p></div>`;
  }
  return `<div class="tracks">
    <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
    ${items.map((t, i) => trackRow(t, i, items)).join("")}
  </div>`;
}

async function viewFlow(seq = routeSeq) {
  setNav("flow");
  const basis = flowBasis();
  const active = !!S.flow.active && S.player.queue.length > 0;
  const current = S.player.current || S.player.queue[S.player.index] || S.player.queue[0] || null;

  if (flowStarting && !active) {
    el.view.innerHTML = `
      <div class="eyebrow">Mode Flow</div>
      <h1 class="h1">La suite,<br/><em>sans choisir.</em></h1>
      <p class="sub">Construction de votre Flow à partir des recherches, écoutes et titres aimés de cet appareil.</p>
      <section class="hero flow-hero">
        <div class="hero-copy">
          <div class="eyebrow">Calcul en cours</div>
          <h2 class="h1">Votre profil<br/><em>prépare la suite.</em></h2>
          <p class="sub">Le Flow interroge les sources publiques et entrelace les résultats. Cela peut prendre quelques secondes.</p>
          <div class="hero-actions"><button class="solid-btn" disabled>Construction…</button></div>
        </div>
      </section>
      <div style="margin-top:26px">${skeleton(6)}</div>`;
    return;
  }

  if (active) {
    S.done.flow = S.player.queue.slice();
    const upcoming = S.player.queue.slice(S.player.index + 1, S.player.index + 12);
    el.view.innerHTML = `
      <div class="eyebrow">Mode Flow · actif</div>
      <h1 class="h1">La suite,<br/><em>sans choisir.</em></h1>
      <p class="sub">Votre Flow continue à partir de vos recherches, de vos écoutes et de vos titres aimés.</p>
      <section class="hero flow-hero">
        ${current?.artwork ? `<div class="hero-backdrop" ${artStyle(current.artwork)}></div>` : ""}
        <div class="hero-art" ${artStyle(current?.artwork)}></div>
        <div class="hero-copy">
          <div class="eyebrow">En lecture</div>
          <h2 class="h1">${esc(current?.title || "Flow")}</h2>
          <p class="sub">${esc(current?.artist || "")}${current?.genre ? " · " + esc(current.genre) : ""}${current?.duration ? " · " + fmt(current.duration) : ""}</p>
          <div class="hero-actions">
            <button class="solid-btn" data-act="toggle">Lecture / pause</button>
            <button class="ghost-btn" data-act="flow-restart">Relancer le Flow</button>
            <button class="ghost-btn" data-act="flow-stop">Désactiver le Flow</button>
          </div>
        </div>
      </section>
      <section class="rail-sec">
        <header class="rail-head"><h2 class="h2">La suite du Flow</h2><span class="mono">${upcoming.length} titres en attente</span></header>
        ${
          upcoming.length
            ? `<div class="tracks">
                <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
                ${upcoming.map((t, i) => trackRow(t, S.player.index + 1 + i, S.player.queue)).join("")}
              </div>`
            : `<div class="empty"><h2 class="h2">File en cours de préparation</h2><p>Le Flow ajoutera de nouveaux titres automatiquement.</p></div>`
        }
      </section>
      <p class="flow-note">La file se complète toute seule à l'approche de la fin. Aucun titre n'est choisi au hasard : tout part de votre profil local.</p>`;
    return;
  }

  const cached = flowPreviewCache.items.length && Date.now() - flowPreviewCache.at < 120000 ? flowPreviewCache.items : [];
  el.view.innerHTML = `
    <div class="eyebrow">Mode Flow · FLXSL</div>
    <h1 class="h1">La suite,<br/><em>sans choisir.</em></h1>
    <p class="sub">Un enchaînement construit à partir de vos recherches, de vos écoutes et de vos titres aimés. Pas de hasard : votre profil décide.</p>
    <section class="hero flow-hero">
      <div class="hero-copy">
        <div class="eyebrow">Flow personnel</div>
        <h2 class="h1">Votre musique<br/><em>continue.</em></h2>
        <p class="sub">Le Flow entrelace les découvertes issues de votre fil, puis complète la file automatiquement. Vous pouvez l'interrompre à tout moment.</p>
        <div class="hero-actions">
          <button class="solid-btn" data-act="flow-start">Lancer le Flow</button>
          <button class="ghost-btn" data-act="start-search">Affiner mes goûts</button>
        </div>
      </div>
    </section>
    <section class="rail-sec">
      <header class="rail-head"><h2 class="h2">Ce qui nourrit votre Flow</h2><span class="mono">Profil local · aucun compte</span></header>
      <div class="flow-basis">
        <div><span>Recherches</span><p>${basis.searches.length ? basis.searches.map(esc).join(" · ") : "Aucune recherche récente"}</p></div>
        <div><span>Styles écoutés</span><p>${basis.genres.length ? basis.genres.map(esc).join(" · ") : "Pas encore assez d'écoutes"}</p></div>
        <div><span>Artistes</span><p>${basis.artists.length ? basis.artists.map(esc).join(" · ") : "Aucun artiste écouté"}</p></div>
      </div>
    </section>
    <section class="rail-sec">
      <header class="rail-head"><h2 class="h2">Aperçu du Flow</h2><span class="mono">${cached.length ? cached.length + " titres" : "Calcul en cours"}</span></header>
      <div id="flowPreview">${cached.length ? flowPreviewHtml(cached) : skeleton(6)}</div>
    </section>
    <p class="flow-note">Le Flow utilise uniquement les recherches, écoutes et titres aimés enregistrés sur cet appareil. Aucune donnée n'est envoyée à un serveur FLXSL.</p>`;

  if (!hasTaste()) {
    $("#flowPreview").innerHTML = `<div class="empty"><h2 class="h2">Le Flow attend vos premiers signaux</h2><p>Recherchez un artiste, écoutez un titre ou aimez une musique pour l'activer.</p><div class="hero-actions" style="justify-content:center;margin-top:18px"><button class="solid-btn" data-act="start-search">Commencer une recherche</button></div></div>`;
    return;
  }
  if (cached.length) return;

  let items = [];
  try {
    const data = await personalFeed(flowSeeds());
    items = interleaveFlow(data.rails).slice(0, 12);
  } catch (e) {
    console.warn("flow preview", e);
  }
  if (seq !== routeSeq) return;
  flowPreviewCache = { at: Date.now(), items };
  S.done.flow = items;
  const box = $("#flowPreview");
  if (box) box.innerHTML = flowPreviewHtml(items);
}

function viewWelcome() {
  setNav("home");
  el.view.innerHTML = `
    <div class="eyebrow">Premier pas</div>
    <h1 class="h1">Bienvenue,</h1>
    <p class="sub">veuillez faire des recherches et écouter des musiques pour activer les recommandations.</p>

    <div class="onboard-grid">
      <article class="onboard-step">
        <span class="mono">01</span>
        <h3>Recherchez</h3>
        <p>Un artiste, un titre, un style. La recherche interroge le catalogue public.</p>
      </article>
      <article class="onboard-step">
        <span class="mono">02</span>
        <h3>Écoutez</h3>
        <p>Chaque écoute nourrit votre profil. Aucune sélection imposée, aucun pays à la une.</p>
      </article>
      <article class="onboard-step">
        <span class="mono">03</span>
        <h3>Recommandations</h3>
        <p>L'accueil se construit à partir de vos recherches, de vos écoutes et de vos titres aimés.</p>
      </article>
    </div>

    <div class="hero-actions" style="margin-top:28px">
      <button class="solid-btn" data-act="start-search">Commencer une recherche</button>
      <button class="ghost-btn" data-act="flow-start">Lancer le Flow</button>
      <button class="ghost-btn" data-act="open-downloads">Mes téléchargements</button>
    </div>
    <p class="onboard-note mono">0 publicité · 0 compte · qualité HLS</p>`;
}

async function viewHome(seq = routeSeq) {
  setNav("home");
  if (!hasTaste()) return viewWelcome();

  el.view.innerHTML = `
    <div class="eyebrow">Session FLXSL</div>
    <h1 class="h1">Votre fil.</h1>
    <p class="sub">Construit par vos recherches et vos écoutes.</p>
    <div style="margin-top:26px">${skeleton()}</div>`;

  let data = { rails: [] };
  let networkError = null;
  try {
    data = await personalFeed(recommendationSeeds());
  } catch (e) {
    networkError = e;
  }
  // Une navigation pendant le chargement ne doit pas être écrasée par
  // l'ancienne vue quand sa requête se termine.
  if (seq !== routeSeq) return;

  S.done.home = (data.rails || []).flatMap((r) => r.items || []);
  const recent = (S.played || []).slice(0, 12);
  const first = recent[0] || data.rails?.[0]?.items?.[0] || null;

  const hero = first
    ? `
    <section class="hero">
      <div class="hero-backdrop" ${artStyle(first.artwork)}></div>
      <div class="hero-art" ${artStyle(first.artwork)}></div>
      <div class="hero-copy">
        <div class="eyebrow">${recent.length ? "Reprendre" : "Pour vous"}</div>
        <h1 class="h1">${esc(first.title)}</h1>
        <p class="sub">${esc(first.artist)} · ${fmt(first.duration)} · ${fmtNum(first.plays)} écoutes</p>
        <div class="hero-actions">
          <button class="solid-btn" data-act="hero-play" data-id="${first.id}">Lire</button>
          <button class="ghost-btn" data-act="flow-start">Lancer le Flow</button>
          ${first.artistId ? `<button class="ghost-btn" data-artist="${first.artistId}">Voir l'artiste</button>` : ""}
          ${S.dlIds?.size ? `<button class="ghost-btn" data-act="open-downloads">Téléchargements (${S.dlIds.size})</button>` : ""}
        </div>
      </div>
    </section>`
    : "";

  const recentRail = recent.length
    ? railSection("Reprendre l'écoute", recent, "track", "Votre historique")
    : "";
  const rails = (data.rails || [])
    .map((r) => railSection(r.title, r.items, "track", r.subtitle || ""))
    .join("");

  const empty = `
    <div class="empty">
      <h2 class="h2">${networkError ? "Hors ligne" : "Recommandations en attente"}</h2>
      <p>${networkError ? esc(networkError.message) : "Écoutez quelques titres pour enrichir votre fil."}</p>
      <div class="hero-actions" style="justify-content:center;margin-top:18px">
        <button class="solid-btn" data-act="start-search">Rechercher</button>
        <button class="ghost-btn" data-act="open-downloads">Téléchargements</button>
      </div>
    </div>`;

  el.view.innerHTML = `
    <div class="eyebrow">Session FLXSL</div>
    <h1 class="h1">Votre fil.</h1>
    <p class="sub">${networkError ? "Connexion indisponible. Vos titres locaux restent disponibles." : "Recommandations calculées à partir de vos recherches et de vos écoutes."}</p>
    <div style="height:30px"></div>
    ${hero}
    ${recentRail}
    ${rails || (recent.length ? "" : empty)}`;
}

// ------------------------------------------------------------- search view

let searchTimer = 0;
let searchKind = "tracks";
let lastQuery = "";
let lastRenderedQuery = "";
let searchSeq = 0;

async function viewSearch(q, seq = routeSeq) {
  setNav("search");
  lastQuery = q || "";
  el.search.value = q || "";
  searchSeq++;

  const chips = [
    ["tracks", "Titres"],
    ["users", "Artistes"],
    ["playlists", "Playlists"],
  ];

  el.view.innerHTML = `
    <div class="eyebrow">Recherche</div>
    <h1 class="h1">Trouver.</h1>
    <div class="chips" id="searchChips">
      ${chips.map(([k, l]) => `<button class="chip ${k === searchKind ? "on" : ""}" data-kind="${k}">${l}</button>`).join("")}
      ${["ambient", "rap fr", "techno", "jazz", "soul", "indie"].map((g) => `<button class="chip" data-q="${g}">${g}</button>`).join("")}
    </div>
    <div id="searchOut">${q ? skeleton(8) : ""}</div>`;

  if (q) runSearch(q);
}

async function runSearch(q) {
  const out = $("#searchOut");
  if (!out) return;
  const rseq = routeSeq;
  const sseq = ++searchSeq;
  try {
    if (!q.trim()) {
      lastRenderedQuery = "";
      out.innerHTML = "";
      return;
    }
    lastRenderedQuery = q;
    let items;
    if (searchKind === "users") items = await searchUsers(q, 30);
    else if (searchKind === "playlists") items = await searchPlaylists(q, 30);
    else items = await searchTracks(q, 30);

    if (rseq !== routeSeq || sseq !== searchSeq) return;
    if (!items.length) {
      out.innerHTML = `<div class="empty"><h2 class="h2">Rien trouvé</h2><p>Essayez un autre terme.</p></div>`;
      return;
    }
    if (searchKind === "tracks") {
      out.innerHTML = `
        <div class="rail-head"><h2 class="h2">Titres</h2><span class="mono">${items.length} résultats</span></div>
        <div class="tracks">
          <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
          ${items.map((t, i) => trackRow(t, i, items)).join("")}
        </div>`;
      return;
    }
    if (searchKind === "users") {
      out.innerHTML = `<div class="rail-head"><h2 class="h2">Artistes</h2><span class="mono">${items.length}</span></div>
        <div class="grid-cards">${items.map(artistCard).join("")}</div>`;
      return;
    }
    out.innerHTML = `<div class="rail-head"><h2 class="h2">Playlists</h2><span class="mono">${items.length}</span></div>
      <div class="grid-cards">${items.map(playlistCard).join("")}</div>`;
  } catch (e) {
    if (rseq !== routeSeq || sseq !== searchSeq) return;
    lastRenderedQuery = "";
    out.innerHTML = `<div class="empty"><h2 class="h2">Erreur</h2><p>${esc(e.message)}</p></div>`;
  }
}

// ------------------------------------------------------------ library view

function viewLibrary() {
  setNav("library");
  const liked = S.lib.tracks;
  const playlists = S.lib.playlists;

  el.view.innerHTML = `
    <div class="eyebrow">Bibliothèque</div>
    <h1 class="h1">Votre.<br/>Collection.</h1>
    <p class="sub">Titres aimés et playlists locales. Stockés sur cette machine, sans compte.</p>
    <div class="hero-actions" style="margin-top:18px">
      <button class="ghost-btn" data-act="open-downloads">Téléchargements (${S.dlIds?.size || 0})</button>
      ${window.FLX_NATIVE_APP ? "" : `<button class="ghost-btn" data-act="install-android">Installer sur iPhone</button>`}
    </div>
    <div style="height:34px"></div>

    <section class="rail-sec">
      <header class="rail-head">
        <h2 class="h2">Playlists</h2>
        <button class="ghost-btn" data-act="new-playlist">Nouvelle playlist</button>
      </header>
      ${
        playlists.length
          ? `<div class="grid-cards">${playlists
              .map(
                (p) => `
            <article class="card" data-local-playlist="${p.id}">
              <div class="card-art" ${artStyle(p.art)}>
                <span class="card-kind">Locale</span>
                <button class="card-play" data-act="play-local" data-id="${p.id}" aria-label="Lire depuis le début">
                  <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8z"/></svg>
                </button>
              </div>
              <div class="card-title">${esc(p.name)}</div>
              <div class="card-sub">${p.trackIds.length} titres</div>
            </article>`
              )
              .join("")}</div>`
          : `<div class="empty"><h2 class="h2">Aucune playlist</h2><p>Créez une liste et ajoutez-y des titres.</p></div>`
      }
    </section>

    <section class="rail-sec">
      <header class="rail-head">
        <h2 class="h2">Titres aimés</h2>
        <span class="mono">${liked.length} titres</span>
      </header>
      ${
        liked.length
          ? `<div class="tracks">
              <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
              ${liked.map((t, i) => trackRow(t, i, liked)).join("")}
            </div>`
          : `<div class="empty"><h2 class="h2">Rien d'aimé</h2><p>Le cœur dans la barre de lecture remplit cette liste.</p></div>`
      }
    </section>`;
}

function viewLocalPlaylist(id) {
  setNav("library");
  const p = S.lib.playlists.find((x) => x.id === id);
  if (!p) return viewLibrary();
  const tracks = p.trackIds
    .map((tid) => S.lib.tracks.find((t) => sameId(t.id, tid)))
    .filter(Boolean);
  const total = tracks.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
  el.view.innerHTML = `
    <div class="hero playlist-hero">
      ${p.art ? `<div class="hero-backdrop" ${artStyle(p.art)}></div>` : ""}
      <div class="hero-art playlist-cover${p.art ? " has-art" : ""}" ${artStyle(p.art)}>
        ${
          p.art
            ? ""
            : `<span class="cover-empty"><span>FLXSL</span><small>PLAYLIST</small></span>`
        }
        <button class="cover-edit" data-act="pick-playlist-cover" data-id="${p.id}" title="Changer la couverture" aria-label="Changer la couverture">
          <svg viewBox="0 0 24 24"><path d="M9 4h6l1.4 2H20v14H4V6h3.6L9 4zm3 5.2A4.3 4.3 0 1 0 12 18a4.3 4.3 0 0 0 0-8.8zm0 2a2.3 2.3 0 1 1 0 4.6 2.3 2.3 0 0 1 0-4.6z"/></svg>
        </button>
      </div>
      <div class="hero-copy">
        <div class="eyebrow">Playlist locale · FLXSL</div>
        <h1 class="h1">${esc(p.name)}</h1>
        <p class="sub">${tracks.length} titre${tracks.length > 1 ? "s" : ""}${total ? ` · ${fmt(total)}` : ""}</p>
        <div class="hero-actions">
          <button class="solid-btn" data-act="play-local" data-id="${p.id}">Lire depuis le début</button>
          <button class="ghost-btn" data-act="pick-playlist-cover" data-id="${p.id}">${p.art ? "Changer la couverture" : "Ajouter une couverture"}</button>
          ${p.art ? `<button class="ghost-btn" data-act="clear-playlist-cover" data-id="${p.id}">Retirer la couverture</button>` : ""}
          <button class="ghost-btn" data-act="delete-playlist" data-id="${p.id}">Supprimer</button>
        </div>
      </div>
    </div>
    ${
      tracks.length
        ? `<div class="tracks">
            <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
            ${tracks.map((t, i, arr) => trackRow(t, i, arr)).join("")}
          </div>`
        : `<div class="empty"><h2 class="h2">Playlist vide</h2><p>Ajoutez des titres depuis la recherche.</p></div>`
    }`;
}

function startPlaylistFromTop(list) {
  if (!list.length) return toast("Playlist vide");
  // « Depuis le début » implique l'ordre stocké : on coupe l'aléatoire.
  if (S.player.shuffle) {
    S.player.shuffle = false;
    el.shuffleBtn?.classList.remove("on");
    saveSoon();
  }
  if (!nativePlayer) audio.currentTime = 0;
  playTrack(list[0], list, 0);
}

function playLocalPlaylist(id) {
  const p = S.lib.playlists.find((x) => sameId(x.id, id));
  if (!p) return;
  const list = p.trackIds.map((tid) => S.lib.tracks.find((t) => sameId(t.id, tid))).filter(Boolean);
  startPlaylistFromTop(list);
}

function applyPlaylistCover(id, url) {
  const p = S.lib.playlists.find((x) => sameId(x.id, id));
  if (!p) return;
  p.art = url || null;
  save();
  renderRailPlaylists();
  const parts = parseHash().parts;
  if (parts[0] === "local" && sameId(parts[1], p.id)) viewLocalPlaylist(p.id);
  else if (parts[0] === "library") viewLibrary();
  toast(url ? "Couverture mise à jour" : "Couverture retirée");
}

async function squareCover(file, max = 720) {
  const dataUrl = await new Promise((res) => readFileAsDataURL(file, res));
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = dataUrl;
  });
  const side = Math.min(img.width, img.height);
  const size = Math.round(Math.min(max, side));
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  c.getContext("2d").drawImage(
    img,
    (img.width - side) / 2,
    (img.height - side) / 2,
    side,
    side,
    0,
    0,
    size,
    size
  );
  return c.toDataURL("image/jpeg", 0.84);
}

function choosePlaylistCover(id) {
  const p = S.lib.playlists.find((x) => sameId(x.id, id));
  if (!p) return;
  if (isNative && nativeBridge && nativeBridge.pickCover) {
    coverTarget = p.id;
    nativeBridge.pickCover();
    return;
  }
  pickFile("image/*", async (f) => {
    try {
      const url = await squareCover(f);
      if (url.length > 1_400_000) return toast("Image trop lourde");
      applyPlaylistCover(p.id, url);
    } catch {
      toast("Image illisible");
    }
  });
}

// ----------------------------------------------------------- downloads view

function fmtBytes(n) {
  if (!n) return "0 Mo";
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + " Go";
  return Math.max(1, Math.round(n / (1024 * 1024))) + " Mo";
}

async function viewDownloads(seq = routeSeq) {
  setNav("downloads");
  let rows = [];
  let est = null;
  let error = null;
  try {
    rows = await FLXDL.list();
    est = await FLXDL.estimate();
  } catch (e) {
    error = e;
  }
  if (seq !== routeSeq) return;

  const total = rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
  const list = rows
    .map(
      (r) => `
      <div class="dl-row" data-dl-play="${r.id}" data-track="${r.track.id}" data-ctx='[]'>
        <div class="dl-art" ${artStyle(r.track.artwork)}></div>
        <div class="dl-main">
          <div class="dl-title">${esc(r.track.title)}</div>
          <div class="dl-sub">${esc(r.track.artist)} · ${fmtBytes(r.bytes)} · ${r.kind === "hls" ? "HLS" : "fichier"}</div>
        </div>
        <button class="icon-btn small" data-dl-del="${r.id}" title="Supprimer" aria-label="Supprimer">
          <svg viewBox="0 0 24 24"><path d="M7 7h10l-.8 13H7.8zM9 4h6l1 2H8z"/></svg>
        </button>
        <button class="icon-btn small" data-dl-play="${r.id}" title="Lire" aria-label="Lire">
          <svg viewBox="0 0 24 24"><path d="M8 5.2 19 12 8 18.8z"/></svg>
        </button>
      </div>`
    )
    .join("");

  el.view.innerHTML = `
    <div class="eyebrow">Hors ligne</div>
    <h1 class="h1">Téléchargements.</h1>
    <p class="sub">Les titres sont stockés dans l'application. Ils restent lisibles sans connexion.</p>
    <div class="dl-summary">
      <span class="mono">${rows.length} titre${rows.length > 1 ? "s" : ""} · ${fmtBytes(total)}</span>
      <span class="mono">${est ? fmtBytes(est.usage) + " utilisés" : ""}</span>
    </div>
    ${
      rows.length
        ? `<div class="dl-list">${list}</div>`
        : error
          ? `<div class="empty"><h2 class="h2">Stockage indisponible</h2><p>${esc(error.message)}</p></div>`
          : `<div class="empty">
              <h2 class="h2">Aucun téléchargement</h2>
              <p>Utilisez la flèche sur une piste pour la conserver et l'écouter hors ligne.</p>
              <div class="hero-actions" style="justify-content:center;margin-top:18px">
                <button class="solid-btn" data-act="start-search">Rechercher un titre</button>
              </div>
            </div>`
    }`;
}

// ------------------------------------------------------------- artist view

async function viewArtist(id, seq = routeSeq) {
  setNav("search");
  el.view.innerHTML = `<div class="eyebrow">Artiste</div><div style="height:28px"></div>${skeleton(5)}`;
  let a;
  try {
    a = await getArtist(id);
  } catch (e) {
    if (seq !== routeSeq) return;
    el.view.innerHTML = `<div class="empty"><h2 class="h2">Introuvable</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  if (seq !== routeSeq) return;
  const tracks = (a.tracks || []).filter((t) => t.streamable);
  el.view.innerHTML = `
    <section class="artist-head">
      <div class="artist-avatar" ${artStyle(a.artwork)}></div>
      <div class="artist-meta">
        <div class="eyebrow">Artiste</div>
        <h1 class="h1">${esc(a.title)}</h1>
        <div class="artist-stats">
          <div class="stat"><b>${fmtNum(a.followers)}</b><span>Abonnés</span></div>
          <div class="stat"><b>${fmtNum(a.trackCount)}</b><span>Titres</span></div>
          ${a.city ? `<div class="stat"><b>${esc(a.city)}</b><span>Ville</span></div>` : ""}
        </div>
        <div class="hero-actions">
          <button class="solid-btn" data-act="play-all" data-ctx="artist:${a.id}">Lire</button>
          ${a.permalink ? `<a class="ghost-btn" href="${esc(a.permalink)}" target="_blank" rel="noreferrer">Ouvrir la source</a>` : ""}
        </div>
      </div>
    </section>
    ${
      tracks.length
        ? `<div class="tracks">
            <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
            ${tracks.map((t, i) => trackRow(t, i, tracks)).join("")}
          </div>`
        : `<div class="empty"><h2 class="h2">Aucun titre lisible</h2></div>`
    }`;
  S.done["artist:" + id] = tracks;
}

// ----------------------------------------------------------- playlist view

async function viewPlaylist(id, seq = routeSeq) {
  setNav("search");
  el.view.innerHTML = `<div class="eyebrow">Playlist</div><div style="height:28px"></div>${skeleton(5)}`;
  let p;
  try {
    p = await getPlaylist(id);
  } catch (e) {
    if (seq !== routeSeq) return;
    el.view.innerHTML = `<div class="empty"><h2 class="h2">Introuvable</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  if (seq !== routeSeq) return;
  const tracks = (p.tracks || []).filter((t) => t.streamable);
  el.view.innerHTML = `
    <section class="hero">
      <div class="hero-backdrop" ${artStyle(p.artwork)}></div>
      <div class="hero-art" ${artStyle(p.artwork)}></div>
      <div class="hero-copy">
        <div class="eyebrow">Playlist · ${esc(p.artist)}</div>
        <h1 class="h1">${esc(p.title)}</h1>
        <p class="sub">${tracks.length} titres · ${fmt(p.duration)}</p>
        <div class="hero-actions">
          <button class="solid-btn" data-act="play-playlist" data-ctx="playlist:${p.id}">Lire depuis le début</button>
        </div>
      </div>
    </section>
    ${
      tracks.length
        ? `<div class="tracks">
            <div class="tracks-head"><div>#</div><div>Titre</div><div class="col-album">Genre</div><div>Durée</div></div>
            ${tracks.map((t, i) => trackRow(t, i, tracks)).join("")}
          </div>`
        : `<div class="empty"><h2 class="h2">Aucun titre lisible</h2></div>`
    }`;
  S.done["playlist:" + id] = tracks;
}

// ------------------------------------------------------------------ router

function setNav(name) {
  $$(".nav-item").forEach((a) => a.classList.toggle("on", a.dataset.nav === name));
}

function parseHash() {
  const h = location.hash.replace(/^#/, "") || "/home";
  const [pathPart, qs] = h.split("?");
  const parts = pathPart.split("/").filter(Boolean);
  return { parts, query: new URLSearchParams(qs || "") };
}

let routeSeq = 0;

async function route() {
  const seq = ++routeSeq;
  const { parts, query } = parseHash();
  el.view.scrollTop = 0;
  const [head, a, b] = parts;
  switch (head) {
    case "home":
      return viewHome(seq);
    case "flow":
      return viewFlow(seq);
    case "search":
      return viewSearch(query.get("q") || "", seq);
    case "library":
      return viewLibrary();
    case "downloads":
      return viewDownloads(seq);
    case "artist":
      return viewArtist(a, seq);
    case "playlist":
      return viewPlaylist(a, seq);
    case "local":
      return viewLocalPlaylist(Number(a));
    default:
      return viewHome(seq);
  }
}

function go(hash) {
  if (location.hash === hash) return route();
  location.hash = hash;
}

window.addEventListener("hashchange", route);

// ------------------------------------------------------------------- player

function findTrackById(id) {
  for (const key of Object.keys(S.done)) {
    const v = S.done[key];
    if (Array.isArray(v)) {
      const hit = v.find((t) => sameId(t.id, id));
      if (hit) return hit;
    }
  }
  return (
    S.lib.tracks.find((t) => sameId(t.id, id)) ||
    (S.played || []).find((t) => sameId(t.id, id)) ||
    null
  );
}

let playToken = 0;

async function playTrack(track, queue, index, opts = {}) {
  if (!track) return;
  // Un titre choisi manuellement quitte le Flow ; les enchaînements du Flow
  // passent opts.flow et conservent le mode actif.
  if (!opts.flow && S.flow.active) {
    S.flow.active = false;
    renderFlowTag();
    saveSoon();
  }
  // Une résolution lente ne doit jamais écraser un titre choisi entre-temps.
  const token = ++playToken;
  if (queue && queue.length) {
    S.player.queue = queue.map((t) => t);
    S.player.index = index ?? queue.findIndex((t) => sameId(t.id, track.id));
  } else if (!S.player.queue.length) {
    S.player.queue = [track];
    S.player.index = 0;
  }
  S.player.current = track;
  renderPlayer();
  saveSoon();
  flowKeepFresh();
  document.body.classList.add("track-loading");

  el.playerTitle.textContent = track.title;
  el.playerArtist.textContent = track.artist;
  el.playerArt.style.backgroundImage = track.artwork ? `url("${track.artwork}")` : "";
  document.title = `${track.title} · ${track.artist} — FLXSL Sound`;
  nativeState.position = 0;
  nativeState.duration = track.live ? 0 : track.duration || 0;
  el.timeNow.textContent = track.live ? "—" : "0:00";
  el.timeTotal.textContent = track.live ? "DIRECT" : fmt(track.duration);
  el.seekFill.style.width = "0%";
  el.seekKnob.style.left = "0%";

  try {
    if (window.FLXDL && FLXDL.has(track.id)) {
      const off = await FLXDL.open(track.id);
      if (token !== playToken) return;
      if (off) {
        currentStream = { offline: true };
        attachOffline(off);
        pushRecent(track);
        return;
      }
    }
    const stream = await resolvePlayable(track);
    if (token !== playToken) return;
    currentStream = stream;
    attachStream(stream);
    pushRecent(track);
    if (stream.fallback) {
      toast("Titre protégé — lecture via YouTube");
    }
  } catch (e) {
    if (token !== playToken) return;
    document.body.classList.remove("track-loading");
    toast(e.code === "DRM" ? "Titre protégé — aucune version publique" : "Lecture impossible");
    console.warn(e);
  }
}

let offlineBlobUrl = null;
let offlineBlobUrls = [];

function revokeOfflineUrls() {
  if (offlineBlobUrl) {
    URL.revokeObjectURL(offlineBlobUrl);
    offlineBlobUrl = null;
  }
  for (const u of offlineBlobUrls) URL.revokeObjectURL(u);
  offlineBlobUrls = [];
}

function attachOffline(off) {
  document.body.classList.remove("track-loading");
  if (hls) {
    hls.destroy();
    hls = null;
  }
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  revokeOfflineUrls();
  if (off.blobUrls) offlineBlobUrls = off.blobUrls;

  const play = () => {
    audio
      .play()
      .then(() => {
        document.body.classList.add("playing");
        setupMediaSession();
      })
      .catch(() => document.body.classList.remove("playing"));
  };

  if (off.meta.kind === "file" && off.blob) {
    offlineBlobUrl = URL.createObjectURL(off.blob);
    audio.src = offlineBlobUrl;
    audio.addEventListener("loadedmetadata", play, { once: true });
    audio.play().catch(() => {});
    return;
  }

  if (!window.Hls) return toast("Lecture hors ligne indisponible");
  hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
  // Le loader local répond de façon synchrone : les écouteurs doivent être
  // posés avant loadSource, sinon MANIFEST_PARSED part avant eux.
  hls.on(Hls.Events.MANIFEST_PARSED, play);
  hls.on(Hls.Events.ERROR, (_e, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
    else toast("Fichier hors ligne incomplet");
  });
  hls.attachMedia(audio);
  hls.loadSource(off.playUrl || off.meta.mediaUrl);
}

function attachStream(stream) {
  document.body.classList.remove("track-loading");
  const useNative = nativePlayer || (isNative && nativeBridge && stream.nativeOnly);
  if (useNative) {
    nativeActive = true;
    const t = S.player.current;
    const meta = JSON.stringify({
      id: t.id,
      title: t.title,
      artist: t.artist,
      artwork: t.artwork,
      duration: t.duration,
    });
    if (stream.referer && nativeBridge.playRef) nativeBridge.playRef(stream.hls || stream.progressive, meta, stream.referer);
    else nativeBridge.play(stream.hls || stream.progressive, meta);
    return;
  }
  if (nativeActive && nativeBridge) {
    nativeActive = false;
    nativeBridge.stop();
  }
  if (hls) {
    hls.destroy();
    hls = null;
  }
  revokeOfflineUrls();
  audio.pause();
  audio.removeAttribute("src");
  audio.load();

  const source = stream.hls || stream.progressive;
  if (!source) return toast("Aucun flux");

  const play = () => {
    audio.play().then(() => {
      document.body.classList.add("playing");
      setupMediaSession();
    }).catch(() => {
      document.body.classList.remove("playing");
    });
  };

  if (stream.hls && window.Hls && window.Hls.isSupported()) {
    hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 30 });
    hls.loadSource(stream.hls);
    hls.attachMedia(audio);
    hls.on(Hls.Events.MANIFEST_PARSED, play);
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        hls.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
        hls.recoverMediaError();
      } else if (stream.progressive) {
        hls.destroy();
        hls = null;
        audio.src = stream.progressive;
        play();
      }
    });
  } else {
    audio.src = source;
    audio.addEventListener("loadedmetadata", play, { once: true });
    play();
  }
}

function setupMediaSession() {
  // iOS natif : AVPlayer publie Now Playing et les commandes distantes.
  // Enregistrer aussi Media Session créerait deux sources de vérité.
  if (nativePlayer) return;
  if (!("mediaSession" in navigator)) return;
  const t = S.player.current;
  if (!t) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title,
    artist: t.artist,
    album: "FLXSL Sound",
    artwork: t.artwork ? [{ src: t.artwork, sizes: "500x500", type: "image/jpeg" }] : [],
  });
  const safe = (fn) => {
    try {
      navigator.mediaSession.setActionHandler(fn[0], fn[1]);
    } catch {}
  };
  safe(["play", () => togglePlay(true)]);
  safe(["pause", () => togglePlay(false)]);
  safe(["previoustrack", playPrev]);
  safe(["nexttrack", playNext]);
  safe(["seekbackward", () => {
    if (nativePlayer || nativeActive) nativeBridge.seek(Math.max(0, nativeState.position - 10));
    else audio.currentTime = Math.max(0, audio.currentTime - 10);
  }]);
  safe(["seekforward", () => {
    if (nativePlayer || nativeActive) nativeBridge.seek(nativeState.position + 10);
    else audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
  }]);
}

function togglePlay(force) {
  if (nativePlayer || nativeActive) {
    if (!S.player.current) {
      const first = S.lib.tracks[0];
      if (first) playTrack(first, S.lib.tracks, 0);
      return;
    }
    nativeBridge.toggle();
    return;
  }
  if (!S.player.current) {
    const first = S.lib.tracks[0];
    if (first) playTrack(first, S.lib.tracks, 0);
    return;
  }
  const should = force ?? audio.paused;
  if (should) {
    audio.play().then(() => document.body.classList.add("playing")).catch(() => {});
  } else {
    audio.pause();
    document.body.classList.remove("playing");
  }
}

async function playNext(auto = false) {
  let q = S.player.queue;
  if (!q.length) return;
  if (S.player.repeat === "one" && auto) {
    if (nativePlayer || nativeActive) {
      playTrack(S.player.current, S.player.queue, S.player.index, { flow: S.flow.active });
      return;
    }
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }
  let idx;
  if (S.player.shuffle) {
    idx = Math.floor(Math.random() * q.length);
    if (q.length > 1 && idx === S.player.index) idx = (idx + 1) % q.length;
  } else {
    idx = S.player.index + 1;
  }

  if (S.flow.active && idx >= q.length) {
    const added = await flowMore();
    q = S.player.queue;
    if (added) {
      idx = S.player.index + 1;
    } else {
      S.flow.active = false;
      renderFlowTag();
      saveSoon();
      if (S.player.repeat !== "all") {
        toast("Flow terminé");
        return;
      }
      idx = 0;
    }
  }

  if (idx >= q.length) {
    if (S.player.repeat === "all") idx = 0;
    else return;
  }
  playTrack(q[idx], q, idx, { flow: S.flow.active });
}

function playPrev() {
  const q = S.player.queue;
  if (!q.length) return;
  if (!nativePlayer && !nativeActive && audio.currentTime > 4) {
    audio.currentTime = 0;
    return;
  }
  const idx = (S.player.index - 1 + q.length) % q.length;
  playTrack(q[idx], q, idx, { flow: S.flow.active });
}

function renderPlayer() {
  const t = S.player.current;
  const liked = t && S.lib.tracks.some((x) => sameId(x.id, t.id));
  el.likeCurrent.classList.toggle("on", !!liked);
  const dlCurrent = $("#downloadCurrent");
  if (dlCurrent) dlCurrent.classList.toggle("done", !!(t && S.dlIds?.has(t.id)));
  $$(".track").forEach((row) => {
    const on = t && sameId(row.dataset.track, t.id);
    row.classList.toggle("on", !!on);
  });
  el.timeTotal.textContent = t ? (t.live ? "DIRECT" : fmt(t.duration)) : "0:00";
}

function pushRecent(track) {
  S.recent = [track.id, ...S.recent.filter((x) => x !== track.id)].slice(0, 30);
  if (!track.live) {
    S.played = [track, ...(S.played || []).filter((x) => !sameId(x.id, track.id))].slice(0, 40);
    flowPreviewCache.at = 0;
  }
  saveSoon();
}

async function downloadTrack(track) {
  if (!track || !window.FLXDL) return;
  if (track.live) return toast("Direct : téléchargement indisponible");
  if (track.noDownload) return toast("Téléchargement indisponible pour ce titre");
  if (track.full === false) return toast("Extrait 30 s : téléchargement indisponible");
  if (FLXDL.has(track.id)) return toast("Déjà téléchargé");
  if (FLXDL.active.has(track.id)) return toast("Téléchargement en cours");
  toast("Téléchargement…");
  let last = 0;
  try {
    await FLXDL.download(track, (p) => {
      const now = Date.now();
      if (p.total && (now - last > 350 || p.loaded === p.total)) {
        last = now;
        toast("Téléchargement " + Math.round((p.loaded / p.total) * 100) + " %");
      }
    });
    S.dlIds = FLXDL.ids;
    saveSoon();
    renderPlayer();
    $$(`[data-dl="${track.id}"]`).forEach((b) => {
      b.classList.add("done");
      b.title = "Téléchargé";
    });
    toast("Téléchargé · " + track.title);
    if (parseHash().parts[0] === "downloads") viewDownloads();
  } catch (e) {
    console.warn("download", e);
    const msg = String(e?.message || "");
    toast(
      msg.includes("extrait")
        ? "Extrait 30 s : téléchargement indisponible"
        : msg.includes("flux") || msg.includes("volumineux")
          ? "Flux indisponible pour ce titre"
          : "Téléchargement impossible",
    );
  }
}

async function deleteDownload(id) {
  try {
    const meta = await FLXDL.get(id);
    await FLXDL.del(id);
    S.dlIds = FLXDL.ids;
    saveSoon();
    if (sameId(S.player.current?.id, id)) {
      if (hls) hls.destroy();
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      document.body.classList.remove("playing");
    }
    toast("Téléchargement supprimé");
    viewDownloads();
    if (meta) renderRailPlaylists();
  } catch (e) {
    toast("Suppression impossible");
  }
}

// --------------------------------------------------------------- transport

audio.addEventListener("timeupdate", () => {
  const live = !!S.player.current?.live;
  const d = live ? 0 : audio.duration || S.player.current?.duration || 0;
  if (!live && d > 0) {
    const p = (audio.currentTime / d) * 100;
    el.seekFill.style.width = p + "%";
    el.seekKnob.style.left = p + "%";
  }
  el.timeNow.textContent = live ? "—" : fmt(audio.currentTime);
  el.timeTotal.textContent = live ? "DIRECT" : fmt(d);
  if (!live && "mediaSession" in navigator && navigator.mediaSession.setPositionState && d > 0) {
    try {
      navigator.mediaSession.setPositionState({ duration: d, position: audio.currentTime, playbackRate: 1 });
    } catch {}
  }
});

audio.addEventListener("progress", () => {
  const d = audio.duration;
  if (!d || !audio.buffered.length) return;
  const end = audio.buffered.end(audio.buffered.length - 1);
  el.seekBuffer.style.width = Math.min(100, (end / d) * 100) + "%";
});

audio.addEventListener("play", () => document.body.classList.add("playing"));
audio.addEventListener("pause", () => document.body.classList.remove("playing"));
audio.addEventListener("ended", () => playNext(true));
audio.addEventListener("error", () => {
  if (!hls && currentStream?.progressive && audio.src !== currentStream.progressive) {
    audio.src = currentStream.progressive;
    audio.play().catch(() => {});
  }
});

audio.volume = S.player.volume;
audio.muted = S.player.muted;

// --- native player (Android shell) ---------------------------------------
const nativeState = { position: 0, duration: 0, playing: false, buffering: false };

window.__FLX_PLAYER__ = (payload) => {
  let p = payload;
  if (typeof p === "string") {
    try {
      p = JSON.parse(p);
    } catch {
      return;
    }
  }
  if (!p) return;
  if (typeof p.position === "number") nativeState.position = p.position;
  if (typeof p.duration === "number" && p.duration > 0) nativeState.duration = p.duration;

  if (p.state === "playing") {
    nativeState.playing = true;
    document.body.classList.add("playing");
  } else if (p.state === "paused" || p.state === "stopped") {
    nativeState.playing = false;
    document.body.classList.remove("playing");
  } else if (p.state === "ended") {
    nativeState.playing = false;
    document.body.classList.remove("playing");
    playNext(true);
    return;
  } else if (p.state === "error") {
    nativeState.playing = false;
    document.body.classList.remove("playing");
    toast("Lecture interrompue");
  }

  const d = nativeState.duration || S.player.current?.duration || 0;
  const live = !!S.player.current?.live;
  if (live) {
    el.timeNow.textContent = "—";
    el.timeTotal.textContent = "DIRECT";
    return;
  }
  if (d > 0) {
    const frac = Math.min(1, nativeState.position / d);
    el.seekFill.style.width = frac * 100 + "%";
    el.seekKnob.style.left = frac * 100 + "%";
    el.timeNow.textContent = fmt(nativeState.position);
    el.timeTotal.textContent = fmt(d);
  }
};

if (nativePlayer) {
  nativeBridge.volume(S.player.volume);
}

// Commandes de l'écran verrouillé / écouteurs Bluetooth. La coquille iOS
// appelle ce point d'entrée pour next/prev/play/pause.
window.__FLX_REMOTE__ = (cmd) => {
  try {
    if (cmd === "next") playNext(false);
    else if (cmd === "prev") playPrev();
    else if (cmd === "play") togglePlay(true);
    else if (cmd === "pause") togglePlay(false);
  } catch {}
};

function updateVolumeUi() {
  const v = nativePlayer || nativeActive ? (S.player.muted ? 0 : S.player.volume) : audio.muted ? 0 : audio.volume;
  el.volFill.style.width = Math.round(v * 100) + "%";
  el.volNum.textContent = String(Math.round(v * 100));
  el.muteBtn.classList.toggle("on", v === 0);
}

function setVolume(v) {
  const vol = Math.min(1, Math.max(0, v));
  S.player.volume = vol;
  S.player.muted = vol === 0;
  if (nativePlayer || nativeActive) {
    nativeBridge.volume(vol);
  } else {
    audio.volume = vol;
    audio.muted = vol === 0;
  }
  updateVolumeUi();
  saveSoon();
}

function drag(elNode, onFrac) {
  const apply = (ev) => {
    const r = elNode.getBoundingClientRect();
    const x = (ev.touches?.[0]?.clientX ?? ev.clientX) - r.left;
    onFrac(Math.min(1, Math.max(0, x / r.width)));
  };
  elNode.addEventListener("pointerdown", (ev) => {
    elNode.setPointerCapture(ev.pointerId);
    elNode.classList.add("dragging");
    apply(ev);
    const move = (e) => apply(e);
    const up = () => {
      elNode.classList.remove("dragging");
      elNode.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    elNode.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

drag(el.seek, (f) => {
  if (nativePlayer || nativeActive) {
    const d = nativeState.duration || S.player.current?.duration || 0;
    if (d) {
      nativeState.position = f * d;
      nativeBridge.seek(f * d);
      el.seekFill.style.width = f * 100 + "%";
      el.seekKnob.style.left = f * 100 + "%";
      el.timeNow.textContent = fmt(nativeState.position);
    }
    return;
  }
  const d = audio.duration || 0;
  if (d) {
    audio.currentTime = f * d;
    el.seekFill.style.width = f * 100 + "%";
    el.seekKnob.style.left = f * 100 + "%";
    el.timeNow.textContent = fmt(audio.currentTime);
  }
});

drag(el.vol, (f) => setVolume(f));

// --------------------------------------------------------------- likes/pl

function toggleLike(track) {
  const t = track || S.player.current;
  if (!t) return;
  const i = S.lib.tracks.findIndex((x) => sameId(x.id, t.id));
  if (i >= 0) {
    S.lib.tracks.splice(i, 1);
    toast("Retiré des titres aimés");
  } else {
    S.lib.tracks.unshift(t);
    toast("Ajouté aux titres aimés");
  }
  save();
  renderPlayer();
  if (parseHash().parts[0] === "library") viewLibrary();
}

function createPlaylist(name) {
  const p = { id: Date.now(), name, trackIds: [], art: null };
  S.lib.playlists.unshift(p);
  save();
  renderRailPlaylists();
  toast("Playlist créée");
  return p;
}

function addToPlaylist(track) {
  if (!S.lib.playlists.length) {
    const p = createPlaylist("Ma playlist");
    p.trackIds.push(track.id);
    if (!S.lib.tracks.some((x) => sameId(x.id, track.id))) S.lib.tracks.push(track);
    save();
    toast("Ajouté à « Ma playlist »");
    return;
  }
  openModal(
    "Ajouter à une playlist",
    `<div class="modal-body">
      ${S.lib.playlists
        .map(
          (p) => `<div class="row-card" data-add-to="${p.id}" data-track-id="${track.id}">
            <div class="row-art" ${artStyle(p.art)}></div>
            <div class="row-main"><div class="row-title">${esc(p.name)}</div><div class="row-sub">${p.trackIds.length} titres</div></div>
          </div>`
        )
        .join("")}
      <div class="cfg-row" style="padding:10px 12px">
        <input id="newPlName" placeholder="Nom de la nouvelle playlist" style="flex:1;background:var(--s2);border:1px solid var(--line);color:var(--tx);padding:9px 10px;border-radius:var(--r);font-family:var(--sans)" />
        <button class="solid-btn" data-act="create-and-add" data-track-id="${track.id}">Créer</button>
      </div>
    </div>`
  );
}

function renderRailPlaylists() {
  if (!S.lib.playlists.length) {
    el.railPlaylists.innerHTML = `<div class="rail-pl" style="cursor:default;color:var(--dim2)">Aucune playlist</div>`;
    return;
  }
  el.railPlaylists.innerHTML = S.lib.playlists
    .map(
      (p) => `<div class="rail-pl" data-local-playlist="${p.id}">
        <div class="rail-pl-art" ${artStyle(p.art)}></div>
        <span>${esc(p.name)}</span>
      </div>`
    )
    .join("");
}

// ------------------------------------------------------------------ modal

function openModal(title, html) {
  el.modal.innerHTML = `<div class="modal-box"><header class="modal-head"><h2 class="h2">${esc(title)}</h2>
    <button class="icon-btn" data-act="close-modal" aria-label="Fermer"><svg viewBox="0 0 24 24"><path d="M6.2 5 12 10.8 17.8 5 19 6.2 13.2 12 19 17.8 17.8 19 12 13.2 6.2 19 5 17.8 10.8 12 5 6.2z"/></svg></button>
    </header>${html}</div>`;
  el.modal.classList.add("open");
  syncOverlay();
  setTimeout(() => $("#newPlName")?.focus(), 60);
}

function closeModal() {
  el.modal.classList.remove("open");
  el.modal.innerHTML = "";
  syncOverlay();
}

function openInstallGuide() {
  const standalone =
    window.navigator.standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches;
  openModal(
    standalone ? "FLXSL Sound est installé" : "Installer sur iPhone",
    `<div class="modal-body install-guide">
      <div class="install-mark"><span>FLXSL</span><small>SOUND · iOS</small></div>
      <p class="install-lead">${
        standalone
          ? "L'application tourne déjà en plein écran depuis l'écran d'accueil. Aucun compte, aucune publicité."
          : "Trente secondes. Aucun compte Apple, aucun fichier à signer."
      }</p>

      ${
        standalone
          ? `<div class="install-step"><span class="install-num">OK</span><div><b>Tout est prêt</b><p>Le Flow, la recherche, le DIRECT et les téléchargements restent disponibles même après fermeture de Safari.</p></div></div>`
          : `<div class="install-step">
        <span class="install-num">01</span>
        <div><b>Ouvrir dans Safari</b><p>Cette page doit être ouverte dans <b>Safari</b>, pas dans Chrome ni dans l'aperçu de l'application Fichiers.</p></div>
      </div>
      <div class="install-step">
        <span class="install-num">02</span>
        <div><b>Partager</b><p>Appuyez sur le bouton <b>Partager</b> (le carré avec une flèche), en bas de l'écran.</p></div>
      </div>
      <div class="install-step">
        <span class="install-num">03</span>
        <div><b>Sur l'écran d'accueil</b><p>Faites défiler et choisissez <b>Sur l'écran d'accueil</b>, puis <b>Ajouter</b>.</p></div>
      </div>
      <div class="install-step">
        <span class="install-num">04</span>
        <div><b>Lancer FLXSL Sound</b><p>Quittez Safari et ouvrez l'icône FLXSL Sound. L'écran d'accueil, le Flow et le DIRECT sont là.</p></div>
      </div>`
      }

      <div class="install-note">
        <span>FORMAT</span><code>PWA · plein écran</code>
        <span>VERSION</span><code>1.5.3 · iOS</code>
      </div>
      <p class="install-warn"><b>Crédit obligatoire.</b> FLXSL Sound est créé par FlxSl. Toute version modifiée doit être signalée clairement et le crédit FlxSl ne doit jamais être retiré ni masqué.</p>
      <div class="install-made">Made by <b>FLXSL</b></div>
    </div>`
  );
}

function openQueue() {
  const q = S.player.queue;
  openModal(
    "File d'attente",
    `<div class="modal-body">
      ${
        q.length
          ? q
              .map(
                (t, i) => `<div class="row-card" data-queue="${i}">
                  <div class="row-art" ${artStyle(t.artwork)}></div>
                  <div class="row-main"><div class="row-title">${esc(t.title)}</div><div class="row-sub">${esc(t.artist)}</div></div>
                  <div class="row-meta">${fmt(t.duration)}</div>
                </div>`
              )
              .join("")
          : '<div class="empty"><h2 class="h2">File vide</h2></div>'
      }
    </div>`
  );
}

// ----------------------------------------------------------------- studio

function openStudio() {
  el.studio.classList.add("open");
  el.studio.setAttribute("aria-hidden", "false");
  syncStudio();
  syncOverlay();
}

function closeStudio() {
  el.studio.classList.remove("open");
  el.studio.setAttribute("aria-hidden", "true");
  syncOverlay();
}

function syncOverlay() {
  const open = el.studio.classList.contains("open") || el.modal.classList.contains("open");
  if (isNative && nativeBridge && nativeBridge.setOverlay) nativeBridge.setOverlay(open);
}

window.__FLX_WALL__ = (payload) => {
  let p = payload;
  if (typeof p === "string") {
    try {
      p = JSON.parse(p);
    } catch {
      return;
    }
  }
  if (!p || !p.url) return;
  if (p.kind === "video") {
    S.ui.wall.videoUrl = p.url;
    S.ui.wall.videoName = p.name || "Vidéo";
    S.ui.wall.mode = "video";
  } else {
    S.ui.wall.image = p.url;
    S.ui.wall.imageName = p.name || "Image";
    S.ui.wall.mode = "image";
  }
  save();
  syncStudio();
  applyWall();
  toast(p.kind === "video" ? "Vidéo appliquée" : "Image appliquée");
};

window.__FLX_COVER__ = (payload) => {
  let p = payload;
  if (typeof p === "string") {
    try {
      p = JSON.parse(p);
    } catch {
      return;
    }
  }
  if (!p || !p.url || coverTarget == null) return;
  const target = coverTarget;
  coverTarget = null;
  if (p.url.length > 1_400_000) {
    toast("Image trop lourde");
    return;
  }
  applyPlaylistCover(target, p.url);
};

window.__FLX_COVER_ERROR__ = () => {
  coverTarget = null;
  toast("Couverture non modifiée");
};

window.__FLX_BACK__ = () => {
  if (el.modal.classList.contains("open")) {
    closeModal();
    return true;
  }
  if (el.studio.classList.contains("open")) {
    closeStudio();
    return true;
  }
  return false;
};

function syncStudio() {
  const w = S.ui.wall;
  $$("#wallMode button").forEach((b) => b.classList.toggle("on", b.dataset.mode === w.mode));
  $$("#btnStyle button").forEach((b) => b.classList.toggle("on", b.dataset.style === S.ui.btnStyle));
  $("#wallImageRow").style.display = w.mode === "image" ? "flex" : "none";
  $("#wallVideoRow").style.display = w.mode === "video" ? "flex" : "none";
  $("#wallImageName").textContent = w.imageName || "—";
  $("#wallVideoName").textContent = w.videoName || "—";
  $("#wallDim").value = w.dim;
  $("#wallDimVal").textContent = w.dim;
  $("#wallBlur").value = w.blur;
  $("#wallBlurVal").textContent = w.blur;
  $("#wallSat").value = w.sat;
  $("#wallSatVal").textContent = w.sat;
  $("#radiusRange").value = S.ui.radius;
  $("#radiusVal").textContent = S.ui.radius;
  $("#densityRange").value = S.ui.density;
  $("#densityVal").textContent = S.ui.density;
  $("#dotsToggle").checked = S.ui.dots;
  $("#clockToggle").checked = S.ui.clock;
  $$("#accentRow button").forEach((b) => b.classList.toggle("on", b.dataset.accent === S.ui.accent));
}

function pickFile(accept, cb) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = accept;
  input.onchange = () => {
    const f = input.files?.[0];
    if (f) cb(f);
  };
  input.click();
}

// ----------------------------------------------------------------- events

document.addEventListener("click", async (ev) => {
  const t = ev.target;

  const chip = t.closest(".chip");
  if (chip) {
    if (chip.dataset.kind) {
      searchKind = chip.dataset.kind;
      $$(".chip[data-kind]").forEach((c) => c.classList.toggle("on", c.dataset.kind === searchKind));
      runSearch(lastQuery);
    } else if (chip.dataset.q) {
      el.search.value = chip.dataset.q;
      recordSearch(chip.dataset.q);
      go("#/search?q=" + encodeURIComponent(chip.dataset.q));
    }
    return;
  }

  const dlDel = t.closest("[data-dl-del]");
  if (dlDel) {
    ev.stopPropagation();
    deleteDownload(dlDel.dataset.dlDel);
    return;
  }

  const dlPlay = t.closest("[data-dl-play]");
  if (dlPlay) {
    ev.stopPropagation();
    const id = dlPlay.dataset.dlPlay;
    const meta = await FLXDL.get(id);
    const tr = meta?.track || findTrackById(id);
    if (tr) playTrack(tr, null, 0);
    else toast("Titre indisponible");
    return;
  }

  const dlBtn = t.closest("[data-dl]");
  if (dlBtn) {
    ev.stopPropagation();
    const id = dlBtn.dataset.dl;
    const tr = findTrackById(id) || (await getTrack(id).catch(() => null));
    if (tr) downloadTrack(tr);
    else toast("Titre indisponible");
    return;
  }

  const iconBtn = t.closest("[data-act]");
  if (iconBtn) {
    const act = iconBtn.dataset.act;
    switch (act) {
      case "back":
        history.back();
        return;
      case "forward":
        history.forward();
        return;
      case "toggle":
        togglePlay();
        return;
      case "next":
        playNext();
        return;
      case "prev":
        playPrev();
        return;
      case "shuffle":
        S.player.shuffle = !S.player.shuffle;
        el.shuffleBtn.classList.toggle("on", S.player.shuffle);
        toast(S.player.shuffle ? "Aléatoire activé" : "Aléatoire désactivé");
        saveSoon();
        return;
      case "repeat": {
        const order = ["off", "all", "one"];
        S.player.repeat = order[(order.indexOf(S.player.repeat) + 1) % 3];
        el.repeatBtn.classList.toggle("on", S.player.repeat !== "off");
        toast(S.player.repeat === "off" ? "Répétition désactivée" : S.player.repeat === "all" ? "Répéter la file" : "Répéter le titre");
        saveSoon();
        return;
      }
      case "like-current":
        toggleLike();
        return;
      case "download-current":
        if (S.player.current) downloadTrack(S.player.current);
        else toast("Aucun titre");
        return;
      case "open-downloads":
        go("#/downloads");
        return;
      case "start-search":
        go("#/search");
        setTimeout(() => el.search.focus(), 60);
        return;
      case "mute":
        if (nativePlayer || nativeActive) {
          S.player.muted = !S.player.muted;
          nativeBridge.volume(S.player.muted ? 0 : S.player.volume);
        } else {
          audio.muted = !audio.muted;
          S.player.muted = audio.muted;
        }
        updateVolumeUi();
        saveSoon();
        return;
      case "queue":
        openQueue();
        return;
      case "flow-start":
        flowStart();
        return;
      case "flow-restart":
        flowStart(true);
        return;
      case "flow-stop":
        flowStop();
        return;
      case "hero-play":
        playTrack(findTrackById(iconBtn.dataset.id), null, 0);
        return;
      case "play-all": {
        const ctx = iconBtn.dataset.ctx;
        const list = S.done[ctx] || [];
        if (list.length) playTrack(list[0], list, 0);
        else toast("Aucun titre");
        return;
      }
      case "play-playlist": {
        const list = S.done[iconBtn.dataset.ctx] || [];
        startPlaylistFromTop(list);
        return;
      }
      case "play-local":
        playLocalPlaylist(iconBtn.dataset.id);
        return;
      case "pick-playlist-cover":
        choosePlaylistCover(iconBtn.dataset.id);
        return;
      case "clear-playlist-cover":
        applyPlaylistCover(iconBtn.dataset.id, null);
        return;
      case "install-android":
        openInstallGuide();
        return;
      case "delete-playlist": {
        const id = Number(iconBtn.dataset.id);
        S.lib.playlists = S.lib.playlists.filter((p) => p.id !== id);
        save();
        renderRailPlaylists();
        go("#/library");
        return;
      }
      case "new-playlist":
        openModal(
          "Nouvelle playlist",
          `<div class="modal-body" style="padding:18px">
            <input id="newPlName" placeholder="Nom" style="width:100%;background:var(--s2);border:1px solid var(--line);color:var(--tx);padding:10px;border-radius:var(--r);margin-bottom:12px;font-family:var(--sans)" />
            <button class="solid-btn" data-act="create-playlist">Créer</button>
          </div>`
        );
        return;
      case "create-playlist": {
        const name = ($("#newPlName")?.value || "").trim();
        if (!name) return toast("Nom requis");
        createPlaylist(name);
        closeModal();
        if (parseHash().parts[0] === "library") viewLibrary();
        return;
      }
      case "create-and-add": {
        const name = ($("#newPlName")?.value || "").trim();
        if (!name) return toast("Nom requis");
        const p = createPlaylist(name);
        const tr = findTrackById(iconBtn.dataset.trackId);
        if (tr) {
          if (!S.lib.tracks.some((x) => sameId(x.id, tr.id))) S.lib.tracks.push(tr);
          p.trackIds.push(tr.id);
          save();
          renderRailPlaylists();
        }
        closeModal();
        toast("Ajouté");
        return;
      }
      case "close-modal":
        closeModal();
        return;
      case "open-studio":
        openStudio();
        return;
      case "close-studio":
        closeStudio();
        return;
      case "pick-image":
        if (isNative && nativeBridge && nativeBridge.pickImage) {
          nativeBridge.pickImage();
          return;
        }
        pickFile("image/*", async (f) => {
          try {
            const dataUrl = await shrinkImage(f);
            S.ui.wall.image = dataUrl;
            S.ui.wall.imageName = f.name;
            S.ui.wall.mode = "image";
            save();
            syncStudio();
            applyWall();
            toast("Image appliquée");
          } catch {
            toast("Image illisible");
          }
        });
        return;
      case "pick-video":
        if (isNative && nativeBridge && nativeBridge.pickVideo) {
          nativeBridge.pickVideo();
          return;
        }
        pickFile("video/*", async (f) => {
          try {
            await idb.put("wallVideo", f);
            S.ui.wall.videoUrl = "";
            S.ui.wall.videoName = f.name;
            S.ui.wall.mode = "video";
            save();
            syncStudio();
            applyWall();
            toast("Vidéo appliquée");
          } catch {
            toast("Vidéo illisible");
          }
        });
        return;
      case "clear-wall":
        S.ui.wall.image = null;
        S.ui.wall.imageName = "";
        S.ui.wall.videoUrl = "";
        S.ui.wall.videoName = "";
        S.ui.wall.mode = "none";
        save();
        syncStudio();
        applyWall();
        return;
      case "reset-ui":
        S.ui = defaultState().ui;
        save();
        syncStudio();
        applyUi();
        toast("Interface réinitialisée");
        return;
      default:
        break;
    }
  }

  const addTo = t.closest("[data-add-to]");
  if (addTo) {
    const p = S.lib.playlists.find((x) => x.id === Number(addTo.dataset.addTo));
    const tr = findTrackById(addTo.dataset.trackId);
    if (p && tr) {
      if (!S.lib.tracks.some((x) => sameId(x.id, tr.id))) S.lib.tracks.push(tr);
      if (!p.trackIds.some((x) => sameId(x, tr.id))) p.trackIds.push(tr.id);
      save();
      renderRailPlaylists();
      closeModal();
      toast("Ajouté à « " + p.name + " »");
    }
    return;
  }

  const qRow = t.closest("[data-queue]");
  if (qRow) {
    const i = Number(qRow.dataset.queue);
    playTrack(S.player.queue[i], S.player.queue, i, { flow: S.flow.active });
    closeModal();
    return;
  }

  const trackNode = t.closest("[data-track]");
  if (trackNode) {
    const id = trackNode.dataset.track;
    let ctx = [];
    const ctxKey = trackNode.dataset.ctxKey;
    if (ctxKey) ctx = trackCtx.get(ctxKey) || [];
    if (!ctx.length) {
      try {
        ctx = JSON.parse(trackNode.dataset.ctx || "[]");
      } catch {}
    }
    const track = ctx.find((x) => sameId(x.id, id)) || findTrackById(id) || (await getTrack(id).catch(() => null));
    if (!track) return toast("Titre indisponible");
    if (parseHash().parts[0] === "search" && lastQuery) recordSearch(lastQuery);
    const flowJump = S.flow.active && parseHash().parts[0] === "flow";
    if (flowJump) {
      const qi = S.player.queue.findIndex((x) => sameId(x.id, id));
      if (qi >= 0) {
        playTrack(S.player.queue[qi], S.player.queue, qi, { flow: true });
        return;
      }
    }
    const q = ctx.length ? ctx : [track];
    playTrack(track, q, q.findIndex((x) => sameId(x.id, id)));
    return;
  }

  const artistNode = t.closest("[data-artist]");
  if (artistNode) {
    go("#/artist/" + artistNode.dataset.artist);
    return;
  }

  const plNode = t.closest("[data-playlist]");
  if (plNode) {
    go("#/playlist/" + plNode.dataset.playlist);
    return;
  }

  const localPl = t.closest("[data-local-playlist]");
  if (localPl) {
    go("#/local/" + localPl.dataset.localPlaylist);
    return;
  }

  if (t.closest("#playBtn")) return;

  if (el.modal.classList.contains("open") && !t.closest(".modal-box")) closeModal();
});

// add "…" affordance to track rows via context menu
el.view.addEventListener("contextmenu", (ev) => {
  const row = ev.target.closest("[data-track]");
  if (!row) return;
  ev.preventDefault();
  const id = row.dataset.track;
  const tr = findTrackById(id);
  if (!tr) return;
  openModal(
    tr.title,
    `<div class="modal-body">
      <div class="row-card" data-act="like-current"><div class="row-main"><div class="row-title">Aimer / retirer</div></div></div>
      <div class="row-card" data-open-add="${id}"><div class="row-main"><div class="row-title">Ajouter à une playlist</div></div></div>
    </div>`
  );
});

document.addEventListener("click", (ev) => {
  const addBtn = ev.target.closest("[data-open-add]");
  if (addBtn) {
    const tr = findTrackById(addBtn.dataset.openAdd);
    if (tr) addToPlaylist(tr);
  }
});

// search
let searchRecordTimer = 0;
let searchComposing = false;
let typingRestoreTimer = 0;

// Pendant la saisie, on coupe les effets de composition coûteux (flou du fond,
// vidéo de wallpaper). Le clavier Android redessine alors beaucoup moins de
// pixels et les lettres apparaissent sans retard, sans toucher au son.
function setTypingMode(on) {
  if (on === document.body.classList.contains("typing")) return;
  document.body.classList.toggle("typing", on);
  const v = $("#wallVideo");
  if (!v) return;
  if (on) {
    v.dataset.wasPlaying = v.paused ? "0" : "1";
    if (!v.paused) v.pause();
  } else if (v.dataset.wasPlaying === "1") {
    v.dataset.wasPlaying = "0";
    v.play().catch(() => {});
  }
}

const typingSelector = 'input[type="search"], input[type="text"], input:not([type]), textarea';
document.addEventListener("focusin", (ev) => {
  if (!ev.target.matches?.(typingSelector)) return;
  clearTimeout(typingRestoreTimer);
  setTypingMode(true);
});
document.addEventListener("focusout", (ev) => {
  if (!ev.target.matches?.(typingSelector)) return;
  clearTimeout(typingRestoreTimer);
  typingRestoreTimer = setTimeout(() => {
    const active = document.activeElement;
    if (!active || !active.matches?.(typingSelector)) setTypingMode(false);
  }, 320);
});

function scheduleSearch() {
  clearTimeout(searchTimer);
  const q = el.search.value.trim();
  searchTimer = setTimeout(() => {
    if (location.hash.startsWith("#/search")) {
      if (q !== lastRenderedQuery) runSearch(q);
      history.replaceState(null, "", "#/search?q=" + encodeURIComponent(q));
    } else if (q) {
      go("#/search?q=" + encodeURIComponent(q));
    }
  }, 340);
  clearTimeout(searchRecordTimer);
  searchRecordTimer = setTimeout(() => {
    if (q.length >= 2 && location.hash.startsWith("#/search")) recordSearch(q);
  }, 1500);
}

el.search.addEventListener("compositionstart", () => {
  searchComposing = true;
});

el.search.addEventListener("compositionend", () => {
  searchComposing = false;
  scheduleSearch();
});

el.search.addEventListener("input", () => {
  setTypingMode(true);
  // Certains claviers Android envoient des événements pendant la composition :
  // lancer une recherche à ce moment fait sauter le curseur et ralentit la frappe.
  if (searchComposing) return;
  scheduleSearch();
});

el.search.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter") {
    ev.preventDefault();
    const q = el.search.value.trim();
    recordSearch(q);
    go("#/search?q=" + encodeURIComponent(q));
  }
  if (ev.key === "Escape") el.search.blur();
});

$("#searchPill").addEventListener("click", () => el.search.focus());

// nav
el.nav.addEventListener("click", (ev) => {
  const a = ev.target.closest("a");
  if (!a) return;
  ev.preventDefault();
  go(a.getAttribute("href"));
});

// keyboard
document.addEventListener("keydown", (ev) => {
  const typing = ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName);
  if (ev.key === "Escape") {
    if (el.modal.classList.contains("open")) closeModal();
    else if (el.studio.classList.contains("open")) closeStudio();
    return;
  }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "k") {
    ev.preventDefault();
    el.search.focus();
    el.search.select();
    return;
  }
  if (typing) return;
  if (ev.code === "Space") {
    ev.preventDefault();
    togglePlay();
  } else if (ev.key === "ArrowRight" && ev.shiftKey) {
    audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 10);
  } else if (ev.key === "ArrowLeft" && ev.shiftKey) {
    audio.currentTime = Math.max(0, audio.currentTime - 10);
  } else if (ev.key === "ArrowRight") {
    playNext();
  } else if (ev.key === "ArrowLeft") {
    playPrev();
  } else if (ev.key === "ArrowUp") {
    ev.preventDefault();
    setVolume(audio.volume + 0.05);
  } else if (ev.key === "ArrowDown") {
    ev.preventDefault();
    setVolume(audio.volume - 0.05);
  }
});

// artist link in player
el.playerArtist.addEventListener("click", () => {
  const id = S.player.current?.artistId;
  if (id) go("#/artist/" + id);
});

// studio controls
$("#wallMode").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-mode]");
  if (!b) return;
  S.ui.wall.mode = b.dataset.mode;
  save();
  syncStudio();
  applyWall();
});

$("#btnStyle").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-style]");
  if (!b) return;
  S.ui.btnStyle = b.dataset.style;
  save();
  syncStudio();
  applyUi();
});

for (const [id, key, label, apply] of [
  ["wallDim", "dim", "wallDimVal", true],
  ["wallBlur", "blur", "wallBlurVal", true],
  ["wallSat", "sat", "wallSatVal", true],
]) {
  $(`#${id}`).addEventListener("input", (ev) => {
    S.ui.wall[key] = Number(ev.target.value);
    $(`#${label}`).textContent = ev.target.value;
    saveSoon();
    if (apply) applyWall();
  });
}

$("#radiusRange").addEventListener("input", (ev) => {
  S.ui.radius = Number(ev.target.value);
  $("#radiusVal").textContent = ev.target.value;
  applyUi();
  saveSoon();
});

$("#densityRange").addEventListener("input", (ev) => {
  S.ui.density = Number(ev.target.value);
  $("#densityVal").textContent = ev.target.value;
  applyUi();
  saveSoon();
});

$("#accentRow").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-accent]");
  if (!b) return;
  S.ui.accent = b.dataset.accent;
  save();
  syncStudio();
  applyUi();
});

$("#dotsToggle").addEventListener("change", (ev) => {
  S.ui.dots = ev.target.checked;
  document.documentElement.style.setProperty("--dot-opacity", S.ui.dots ? "" : "0");
  save();
  renderDotsCss();
});

$("#clockToggle").addEventListener("change", (ev) => {
  S.ui.clock = ev.target.checked;
  el.clock.classList.toggle("hide", !S.ui.clock);
  save();
});

function renderDotsCss() {
  const styleId = "dots-override";
  let tag = document.getElementById(styleId);
  if (!S.ui.dots) {
    if (!tag) {
      tag = document.createElement("style");
      tag.id = styleId;
      document.head.appendChild(tag);
    }
    tag.textContent = `.card::after, .hero::after { display: none !important; }`;
  } else if (tag) {
    tag.remove();
  }
}

// clock
let lastClock = "";
function tickClock() {
  const d = new Date();
  const text = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (text === lastClock) return;
  lastClock = text;
  el.clock.textContent = text;
}
setInterval(tickClock, 10_000);
tickClock();

// ------------------------------------------------------------------- boot

function boot() {
  load();
  S.dlIds = window.FLXDL ? FLXDL.ids : new Set();
  if (window.FLXDL) {
    FLXDL.init().then((set) => {
      S.dlIds = set;
      if (parseHash().parts[0] === "downloads") viewDownloads();
    });
  }
  applyUi();
  renderDotsCss();
  renderRailPlaylists();
  renderFlowTag();
  updateVolumeUi();
  el.shuffleBtn.classList.toggle("on", S.player.shuffle);
  el.repeatBtn.classList.toggle("on", S.player.repeat !== "off");

  const last = S.player.current;
  if (last) {
    el.playerTitle.textContent = last.title;
    el.playerArtist.textContent = last.artist;
    el.playerArt.style.backgroundImage = last.artwork ? `url("${last.artwork}")` : "";
    el.timeTotal.textContent = fmt(last.duration);
    S.player.current = last;
  }

  route();
  setTimeout(applyWall, 100);
}

window.addEventListener("beforeunload", save);
boot();
window.__FLX = { S, applyWall, save, applyUi, route, togglePlay, playNext, playPrev, toast, hls: () => hls, audio };
