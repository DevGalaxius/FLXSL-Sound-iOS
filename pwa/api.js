// Shared data layer. Desktop tunnels through /api; Android uses the native bridge.
// Loaded as a classic script so it also works from file:// in the Android WebView.
(function () {
  const native = typeof window !== "undefined" ? window.FlxNative || null : null;
  const isNative = !!native;
  // iOS/PWA : Invidious est appelé directement (comme Android). Le relais
  // SoundCloud/ccMixter ne sert pas pour YouTube, ce qui évite les blocages
  // des IP de datacenter sur /api/v1/videos.
  const FLX_YT_DIRECT =
    !isNative && typeof window !== "undefined" && !!window.FLX_YT_DIRECT;
  // Coquille iOS native : le schéma flxsl:// sert /api sur l'appareil, donc
  // SoundCloud passe par /api/sc (sans relais public). La PWA, elle, passe par
  // le relais FLXSL, avec un transport CORS public en secours.
  const FLX_NATIVE_APP =
    typeof window !== "undefined" && !!window.FLX_NATIVE_APP;
  const SC_DIRECT =
    !isNative && !FLX_NATIVE_APP && typeof window !== "undefined" && !!window.FLX_SC_DIRECT;
  const SC_API = "https://api-v2.soundcloud.com";
  // Identifiant public du lecteur web SoundCloud. Il est rafraîchi par le
  // relais natif ; côté PWA, il sert de valeur initiale et peut être remplacé
  // par window.FLX_SC_CLIENT_ID dans config.js.
  const SC_FALLBACK_ID = "ZQwbK1JR6Svs9xsJzQ0oDqiegz0A2U8d";

  // iOS / PWA : le relais FLXSL remplace le backend local du poste. Le pont
  // natif iOS (schéma flxsl://) laisse la base vide et sert /api lui-même.
  const API_BASE =
    typeof window !== "undefined" && window.FLX_API_BASE
      ? String(window.FLX_API_BASE).replace(/\/+$/, "")
      : "";
  const apiUrl = (path) =>
    API_BASE && String(path).startsWith("/api/") ? API_BASE + path : path;
  const ART = (u, size = "t500x500") => (u ? u.replace("-large.", `-${size}.`) : null);

  // Le pont Java historique est synchrone : il bloque le thread JavaScript
  // pendant tout l'échange réseau, ce qui fige la saisie et le rendu. Les
  // méthodes *Async rendent la main immédiatement et déposent leur résultat
  // ici. Si elles manquent (ancienne APK), on retombe sur le pont synchrone.
  const nativePending = new Map();
  let nativeSeq = 0;

  if (typeof window !== "undefined") {
    window.__flxNativeResult = (id, txt) => {
      const key = String(id);
      const job = nativePending.get(key);
      if (!job) return;
      nativePending.delete(key);
      clearTimeout(job.timer);
      let data;
      try {
        data = JSON.parse(txt);
      } catch (e) {
        job.reject(e);
        return;
      }
      if (data && data.__error) job.reject(new Error(data.__error));
      else job.resolve(data);
    };
  }

  function nativeCall(method, args, timeout = 20000) {
    const fn = native && native[method];
    if (typeof fn !== "function") return Promise.reject(new Error("pont " + method + " absent"));
    return new Promise((resolve, reject) => {
      const id = "n" + ++nativeSeq;
      const timer = setTimeout(() => {
        if (!nativePending.has(id)) return;
        nativePending.delete(id);
        reject(new Error("délai dépassé"));
      }, timeout);
      nativePending.set(id, { resolve, reject, timer });
      try {
        fn.apply(native, [...args, id]);
      } catch (e) {
        clearTimeout(timer);
        nativePending.delete(id);
        reject(e);
      }
    });
  }

  // SoundCloud sert désormais les titres sous licence en HLS chiffré (DRM).
  // Aucun de ces flux n'est lisible sans licence : on les détecte pour ne pas
  // afficher un titre qui échouerait au moment de la lecture.
  function onlyEncrypted(t) {
    const list = (t && t.media && t.media.transcodings) || [];
    if (!list.length) return false;
    return !list.some((tr) => {
      const p = String((tr && tr.format && tr.format.protocol) || "");
      return p === "hls" || p === "progressive";
    });
  }

  function normalizeTrack(t) {
    if (!t || t.kind === "playlist") return null;
    const full = t.policy !== "SNIP" && t.policy !== "BLOCK";
    return {
      id: t.id,
      kind: "track",
      source: "soundcloud",
      title: t.title || "Sans titre",
      artist: (t.user && (t.user.username || t.user.permalink)) || "Inconnu",
      artistId: (t.user && t.user.id) || null,
      artwork: ART(t.artwork_url) || ART(t.user && t.user.avatar_url) || null,
      duration: Math.round((t.full_duration || t.duration || 0) / 1000),
      genre: t.genre || "",
      plays: t.playback_count || 0,
      likes: t.likes_count || 0,
      permalink: t.permalink_url || null,
      streamable: !!t.streamable && !!t.media,
      full,
      drm: onlyEncrypted(t),
      policy: t.policy || null,
    };
  }

  function normalizeUser(u) {
    return {
      id: u.id,
      kind: "artist",
      title: u.username || u.permalink,
      artist: u.username || u.permalink,
      artwork: ART(u.avatar_url) || null,
      followers: u.followers_count || 0,
      trackCount: u.track_count || 0,
      permalink: u.permalink_url || null,
      city: u.city || "",
      country: u.country || "",
    };
  }

  function normalizePlaylist(p) {
    return {
      id: p.id,
      kind: "playlist",
      title: p.title || "Playlist",
      artist: (p.user && p.user.username) || "Inconnu",
      artistId: (p.user && p.user.id) || null,
      artwork: ART(p.artwork_url) || ART(p.user && p.user.avatar_url) || null,
      duration: Math.round((p.duration || 0) / 1000),
      tracks: (p.tracks || []).map(normalizeTrack).filter(playableFull),
      count: p.track_count || (p.tracks || []).length,
      permalink: p.permalink_url || null,
    };
  }

  // Un extrait SNIP SoundCloud ne doit jamais apparaître : le catalogue de
  // l'app ne contient que des titres écoutables en entier.
  function playableFull(t) {
    return !!t && !!t.streamable && t.full !== false && t.policy !== "SNIP" && !t.drm;
  }

  // ---------------------------------------------------------------- youtube
  // Desktop: /api/yt/* (yt-dlp). Android: Invidious mirrors, direct fetch.
  // The instance can be overridden with localStorage["flxsl-yt-instance"].

  const YT_PREFIX = "yt:";
  const ytResolved = new Map();
  const YT_HOSTS = [
    "https://yt.chocolatemoo53.com",
    "https://invidious.f5.si",
  ];

  function isYtId(id) {
    return String(id || "").startsWith(YT_PREFIX);
  }

  let ytPreferred = null;

  function ytHosts() {
    let custom = null;
    try {
      custom = localStorage.getItem("flxsl-yt-instance");
    } catch {}
    const list = custom ? [String(custom).replace(/\/+$/, "")] : [];
    return [...new Set([...list, ...(ytPreferred ? [ytPreferred] : []), ...YT_HOSTS])];
  }

  function withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(fallback);
        }
      }, ms);
      promise.then(
        (v) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(v);
          }
        },
        () => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(fallback);
          }
        }
      );
    });
  }

  async function getJson(url, timeout = 9000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(apiUrl(url), { signal: ctl.signal, credentials: "omit" });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error((j && j.error) || "HTTP " + r.status);
      return j;
    } finally {
      clearTimeout(timer);
    }
  }

  // Certaines API publiques (ccMixter) n'envoient pas d'en-tête CORS.
  // Desktop passe par /api/proxy ; Android par le pont Java ; la coquille iOS
  // par /api/proxy (schéma local). La PWA passe par Jina Reader (CORS ouvert),
  // qui renvoie le JSON en texte brut après un en-tête de quelques lignes.
  async function proxiedJson(url, timeout = 9000) {
    if (isNative) {
      if (native.httpAsync) return await nativeCall("httpAsync", [url], timeout + 2000);
      if (!native.http) throw new Error("pont http absent");
      const txt = native.http(url);
      const j = JSON.parse(txt);
      if (j && j.__error) throw new Error(j.__error);
      return j;
    }
    if (FLX_NATIVE_APP) {
      return getJson("/api/proxy?url=" + encodeURIComponent(url), timeout);
    }
    if (Date.now() < ccDownUntil) throw new Error("ccMixter indisponible dans la PWA");
    try {
      return await jinaFetchJson(url, Math.min(14000, Math.max(8000, timeout + 2000)));
    } catch (e) {
      ccDownUntil = Date.now() + 15 * 60_000;
      markDown("flxsl.cc.downUntil", ccDownUntil);
      throw e;
    }
  }

  // ------------------------------------------------- SoundCloud (PWA only)
  // api-v2 n'envoie aucun en-tête CORS. La PWA passe d'abord par le relais
  // FLXSL (routes /api/sc et /api/resolve) ; s'il ne répond pas (relais
  // absent ou défi Cloudflare), elle interroge api-v2 via Jina Reader puis,
  // en dernier recours, deux proxys CORS publics.
  const SC_PROXIES = [
    { id: "corsfix", wrap: (u) => "https://proxy.corsfix.com/?" + u },
    {
      id: "allorigins",
      wrap: (u) => "https://api.allorigins.win/raw?url=" + encodeURIComponent(u),
    },
  ];
  let scProxy = "jina";
  let scDownUntil = 0;
  let ccDownUntil = 0;
  try {
    scDownUntil = Number(localStorage.getItem("flxsl.sc.downUntil")) || 0;
    ccDownUntil = Number(localStorage.getItem("flxsl.cc.downUntil")) || 0;
  } catch {}
  function markDown(key, until) {
    try {
      localStorage.setItem(key, String(until));
    } catch {}
  }

  // Jina Reader renvoie le JSON en texte brut après un en-tête de quelques
  // lignes et répond avec l'en-tête CORS de l'origine appelante. Le JSON peut
  // être un objet (SoundCloud) ou un tableau (ccMixter).
  function parseReaderJson(text) {
    const iObj = text.indexOf("{");
    const iArr = text.indexOf("[");
    const start = iObj < 0 ? iArr : iArr < 0 ? iObj : Math.min(iObj, iArr);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (start < 0 || end <= start) throw new Error("réponse Jina illisible");
    return JSON.parse(text.slice(start, end + 1));
  }

  async function jinaFetchJson(target, timeout = 14000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch("https://r.jina.ai/" + target, {
        signal: ctl.signal,
        credentials: "omit",
      });
      if (!r.ok) throw new Error("Jina " + r.status);
      const text = await r.text();
      const j = parseReaderJson(text);
      if (!j || typeof j !== "object") throw new Error("réponse Jina vide");
      return j;
    } finally {
      clearTimeout(timer);
    }
  }

  async function proxyFetchJson(target, timeout = 6500, markSc = true) {
    if (markSc && Date.now() < scDownUntil) {
      throw new Error("relais SoundCloud indisponible");
    }
    let last = null;
    try {
      const j = await jinaFetchJson(target, Math.min(14000, Math.max(timeout, 9000)));
      scProxy = "jina";
      return j;
    } catch (e) {
      last = e;
    }
    const order =
      scProxy && scProxy !== "jina"
        ? [
            ...SC_PROXIES.filter((p) => p.id === scProxy),
            ...SC_PROXIES.filter((p) => p.id !== scProxy),
          ]
        : SC_PROXIES;
    for (const p of order) {
      try {
        const j = await getJson(p.wrap(target), 3500);
        if (!j || typeof j !== "object") throw new Error("réponse vide");
        scProxy = p.id;
        return j;
      } catch (e) {
        last = e;
      }
    }
    if (markSc) {
      scDownUntil = Date.now() + 5 * 60_000;
      markDown("flxsl.sc.downUntil", scDownUntil);
    }
    throw last || new Error("relais public indisponible");
  }

  function scClientId() {
    const custom =
      typeof window !== "undefined" && window.FLX_SC_CLIENT_ID
        ? String(window.FLX_SC_CLIENT_ID)
        : "";
    return custom || SC_FALLBACK_ID;
  }

  async function scGet(path, params = {}, timeout = 25000) {
    const url = new URL(SC_API + path);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
    url.searchParams.set("client_id", scClientId());
    // Évite qu'un relais public resserve une URL de transcodage expirée.
    url.searchParams.set("_", String(Date.now()));
    return proxyFetchJson(url.toString(), timeout);
  }

  async function scResolveDirect(id) {
    const track = await scGet("/tracks/" + id, {}, 25000);
    const list = (track && track.media && track.media.transcodings) || [];
    const clear = (x) =>
      x && x.format && (x.format.protocol === "hls" || x.format.protocol === "progressive");
    const hlsTr = list.find((x) => x && x.format && x.format.protocol === "hls");
    const progTr = list.find((x) => x && x.format && x.format.protocol === "progressive");
    const auth = encodeURIComponent(track.track_authorization || "");
    const cid = scClientId();

    const resolve = async (tr) => {
      if (!tr || !tr.url) return null;
      try {
        const j = await proxyFetchJson(
          tr.url +
            "?client_id=" +
            cid +
            "&track_authorization=" +
            auth +
            "&_=" +
            Date.now(),
          25000
        );
        return j && j.url ? j.url : null;
      } catch {
        return null;
      }
    };

    const [hls, progressive] = await Promise.all([resolve(hlsTr), resolve(progTr)]);
    return {
      id: Number(id),
      hls,
      progressive,
      preview: track.policy === "SNIP",
      encrypted: !hls && !progressive && list.length > 0 && !list.some(clear),
    };
  }

  function ytTrack(v) {
    const ytId = String(v.ytId || v.videoId || v.id || "").replace(/^yt:/, "");
    if (!/^[A-Za-z0-9_-]{11}$/.test(ytId)) return null;
    return {
      id: YT_PREFIX + ytId,
      ytId,
      source: "youtube",
      kind: "track",
      title: String(v.title || "Sans titre"),
      artist: String(v.artist || v.author || v.channel || "YouTube").replace(/\s+-\s+Topic$/i, ""),
      artistId: null,
      artwork: v.artwork || `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
      duration: Math.round(Number(v.duration || v.lengthSeconds || 0)),
      genre: "YouTube",
      plays: 0,
      likes: 0,
      permalink: "https://www.youtube.com/watch?v=" + ytId,
      streamable: true,
      full: true,
      policy: null,
    };
  }

  // Les miroirs publics répondent parfois 500 de façon passagère. On lance les
  // hôtes en parallèle, avec une seconde chance décalée : le premier succès
  // gagne, sans attendre les miroirs morts.
  async function ytTryHosts(run) {
    const hosts = ytHosts();
    let last = null;
    const attempts = [];
    hosts.forEach((host) => {
      for (let round = 0; round < 2; round++) {
        attempts.push(
          (async () => {
            if (round) await new Promise((r) => setTimeout(r, 350));
            try {
              const out = await run(host);
              ytPreferred = host;
              return out;
            } catch (e) {
              last = e;
              throw e;
            }
          })()
        );
      }
    });
    return new Promise((resolve, reject) => {
      let left = attempts.length;
      let done = false;
      attempts.forEach((p) =>
        p.then(
          (v) => {
            if (done) return;
            done = true;
            resolve(v);
          },
          () => {
            left--;
            if (!done && left === 0) reject(last || new Error("miroir YouTube indisponible"));
          }
        )
      );
    });
  }

  async function ytSearch(q, limit = 12) {
    if (isNative || FLX_YT_DIRECT) {
      try {
        return await ytTryHosts(async (host) => {
          const j = await getJson(
            host + "/api/v1/search?q=" + encodeURIComponent(q) + "&type=video",
            6000
          );
          if (!Array.isArray(j) || !j.length) throw new Error("aucun résultat");
          return j.slice(0, limit).map(ytTrack).filter(Boolean);
        });
      } catch {
        return [];
      }
    }
    try {
      const j = await getJson(
        "/api/yt/search?q=" + encodeURIComponent(q) + "&limit=" + limit,
        20000
      );
      return (j.items || []).map(ytTrack).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function ytResolve(id) {
    const ytId = String(id || "").replace(/^yt:/, "");
    if (!/^[A-Za-z0-9_-]{11}$/.test(ytId)) throw new Error("identifiant YouTube invalide");
    if (!isNative && !FLX_YT_DIRECT) {
      const j = await getJson("/api/yt/resolve?id=" + ytId, 25000);
      return Object.assign({ full: true, preview: false }, j);
    }
    const cached = ytResolved.get(ytId);
    if (cached && Date.now() - cached.at < 8 * 60_000) return cached.data;
    const data = await ytTryHosts(async (host) => {
      // Le premier passage d'un titre force le miroir à récupérer le flux :
      // comptez jusqu'à une dizaine de secondes, les suivants sont immédiats.
      const j = await getJson(`${host}/api/v1/videos/${ytId}?local=true`, 18000);
      const audio = (j.adaptiveFormats || j.audioFormats || []).filter((f) =>
        /^audio\//.test(String(f.type || f.mimeType || ""))
      );
      if (!audio.length) throw new Error("aucun flux audio");
      const mp4 = audio.filter((f) => /audio\/mp4/.test(String(f.type || f.mimeType)));
      const pool = mp4.length ? mp4 : audio;
      pool.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
      const best = pool[0];
      if (!/^https?:/.test(String(best.url || ""))) throw new Error("flux invalide");
      return {
        id: YT_PREFIX + ytId,
        progressive: best.url,
        hls: null,
        mime: /audio\/mp4/.test(String(best.type || best.mimeType)) ? "audio/mp4" : "audio/webm",
        full: true,
        preview: false,
        title: j.title || "",
        artist: (j.author || "").replace(/\s+-\s+Topic$/i, ""),
        duration: Math.round(Number(j.lengthSeconds || 0)),
      };
    });
    ytResolved.set(ytId, { at: Date.now(), data });
    if (ytResolved.size > 80) {
      const oldest = [...ytResolved.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 30);
      for (const [k] of oldest) ytResolved.delete(k);
    }
    return data;
  }

  // ---------------------------------------------------------------- audius
  // Audius expose un catalogue ouvert, sans compte ni token. Le flux HTTP est
  // public et accepte les requêtes cross-origin, donc PC et Android utilisent
  // le même chemin direct.

  const AU_PREFIX = "au:";
  const AU_ARTIST_PREFIX = "auartist:";
  const AU_API = "https://api.audius.co/v1";
  const AU_APP = "FLXSLSound";
  const auSearchCache = new Map();

  function isAuId(id) {
    return String(id || "").startsWith(AU_PREFIX);
  }

  function isAuArtistId(id) {
    return String(id || "").startsWith(AU_ARTIST_PREFIX);
  }

  function auArtwork(a) {
    if (!a) return null;
    return a["480x480"] || a["1000x1000"] || a["150x150"] || null;
  }

  function normalizeAudiusTrack(t) {
    if (!t || !t.id) return null;
    const user = t.user || {};
    const streamable = !!t.is_streamable && (!t.access || t.access.stream !== false);
    const link = String(t.permalink || "");
    return {
      id: AU_PREFIX + t.id,
      source: "audius",
      kind: "track",
      title: t.title || "Sans titre",
      artist: user.name || user.handle || "Audius",
      artistId: user.id ? AU_ARTIST_PREFIX + user.id : null,
      artwork: auArtwork(t.artwork),
      duration: Math.round(Number(t.duration || 0)),
      genre: t.genre || "Audius",
      plays: Number(t.play_count || 0),
      likes: Number(t.favorite_count || 0),
      permalink: link ? (link.startsWith("http") ? link : "https://audius.co" + link) : null,
      streamable,
      full: true,
      policy: null,
    };
  }

  function normalizeAudiusArtist(u) {
    const handle = u.handle || "";
    return {
      id: AU_ARTIST_PREFIX + u.id,
      kind: "artist",
      title: u.name || handle || "Artiste",
      artist: u.name || handle || "Artiste",
      artwork: auArtwork(u.profile_picture),
      followers: Number(u.follower_count || 0),
      trackCount: Number(u.track_count || 0),
      permalink: handle ? "https://audius.co/" + handle : null,
      city: u.location || "",
      country: "",
    };
  }

  async function audiusJson(pathname, params = {}, timeout = 9000) {
    const qs = new URLSearchParams(Object.assign({ app_name: AU_APP }, params));
    const j = await getJson(AU_API + pathname + "?" + qs.toString(), timeout);
    if (j && j.error) throw new Error(j.error);
    return j;
  }

  async function audiusSearch(q, limit = 20) {
    const key = String(q).toLowerCase() + ":" + limit;
    const hit = auSearchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const j = await audiusJson("/tracks/search", { query: q, limit });
    const items = (j.data || []).map(normalizeAudiusTrack).filter(playableFull);
    auSearchCache.set(key, { at: Date.now(), items });
    if (auSearchCache.size > 40) {
      const oldest = [...auSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 15);
      for (const [k] of oldest) auSearchCache.delete(k);
    }
    return items;
  }

  async function audiusTrack(id) {
    const key = String(id || "").replace(/^au:/, "");
    if (!/^[A-Za-z0-9]{1,24}$/.test(key)) throw new Error("identifiant Audius invalide");
    const j = await audiusJson("/tracks/" + encodeURIComponent(key), {}, 9000);
    return j.data || null;
  }

  async function audiusResolve(id) {
    const t = await audiusTrack(id);
    if (!t || !t.is_streamable) throw new Error("Titre Audius indisponible");
    const url = t.stream && t.stream.url;
    if (!/^https?:/.test(String(url || ""))) throw new Error("Flux Audius absent");
    return {
      id: AU_PREFIX + t.id,
      progressive: url,
      hls: null,
      mime: "audio/mpeg",
      full: true,
      preview: false,
      title: t.title || "",
      artist: (t.user && (t.user.name || t.user.handle)) || "",
      duration: Math.round(Number(t.duration || 0)),
    };
  }

  // ------------------------------------------------------- internet archive
  // API publique, sans clé, CORS ouvert. Un item Archive contient plusieurs
  // fichiers audio : l'identifiant de piste porte l'item et le nom du fichier.

  const IA_PREFIX = "ia:";
  const IA_ROOT = "https://archive.org";
  const iaMetaCache = new Map();
  const iaSearchCache = new Map();

  function isIaId(id) {
    return String(id || "").startsWith(IA_PREFIX);
  }

  function iaTrackId(identifier, file) {
    return IA_PREFIX + identifier + "|" + encodeURIComponent(file);
  }

  function iaParseId(id) {
    const raw = String(id || "").replace(/^ia:/, "");
    const cut = raw.indexOf("|");
    if (cut < 1) return null;
    const identifier = raw.slice(0, cut);
    const file = decodeURIComponent(raw.slice(cut + 1));
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(identifier) || !file) return null;
    return { identifier, file };
  }

  function textOf(html) {
    const s = String(html || "");
    if (!s) return "";
    try {
      return new DOMParser()
        .parseFromString(s, "text/html")
        .body.textContent.replace(/\s+/g, " ")
        .trim();
    } catch {
      return s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    }
  }

  function secondsOf(value) {
    if (typeof value === "number") return value;
    const s = String(value || "").trim();
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
    const m = s.match(/^(\d+):(\d+)(?::(\d+))?$/);
    if (!m) return 0;
    return m[3] ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
  }

  function mimeOf(name) {
    const ext = String(name || "").toLowerCase().split(".").pop();
    if (ext === "mp3") return "audio/mpeg";
    if (ext === "ogg" || ext === "oga" || ext === "opus") return "audio/ogg";
    if (ext === "m4a" || ext === "aac") return "audio/mp4";
    if (ext === "flac") return "audio/flac";
    return "audio/mpeg";
  }

  async function iaMetadata(identifier) {
    const hit = iaMetaCache.get(identifier);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(identifier)) throw new Error("identifiant Archive invalide");
    const data = await getJson(IA_ROOT + "/metadata/" + encodeURIComponent(identifier), 12000);
    if (!data || !Array.isArray(data.files)) throw new Error("métadonnées Archive absentes");
    iaMetaCache.set(identifier, { at: Date.now(), data });
    if (iaMetaCache.size > 60) {
      const oldest = [...iaMetaCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
      for (const [k] of oldest) iaMetaCache.delete(k);
    }
    return data;
  }

  function iaAudioFiles(meta) {
    const rank = (name) => {
      const ext = String(name || "").toLowerCase().split(".").pop();
      if (ext === "mp3") return 0;
      if (ext === "m4a" || ext === "aac") return 1;
      if (ext === "ogg" || ext === "oga") return 2;
      return 3;
    };
    return (meta.files || [])
      .filter((f) => {
        const name = String(f.name || "");
        if (!/\.(mp3|ogg|oga|m4a|aac)$/i.test(name)) return false;
        if (/(^|\/)(__ia_thumb|_files\.xml|.*\.torrent)$/i.test(name)) return false;
        const size = Number(f.size || 0);
        return !size || size <= 45 * 1024 * 1024;
      })
      .sort((a, b) => rank(a.name) - rank(b.name));
  }

  // Archive interroge un index Lucene : les opérateurs saisis par la personne
  // ne doivent pas être interprétés comme une requête structurée.
  function iaQuery(q) {
    return String(q || "")
      .replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
  }

  function iaArtist(meta, file) {
    const raw =
      (file && (file.artist || file.creator)) ||
      (meta.metadata && (meta.metadata.artist || meta.metadata.creator)) ||
      "";
    const value = Array.isArray(raw) ? raw.join(", ") : String(raw || "");
    return value.trim() || "Internet Archive";
  }

  function iaTitle(file) {
    const name = String(file.name || "").split("/").pop();
    return String(file.title || name.replace(/\.[^.]+$/, "").replace(/^\d+\s*[-._ ]\s*/, "").replace(/_/g, " "))
      .replace(/\s+/g, " ")
      .trim();
  }

  function iaTrack(identifier, file, meta) {
    const duration = Math.round(secondsOf(file.length));
    if (!(duration >= 35) || duration > 1800) return null;
    let artist = iaArtist(meta, file);
    let title = iaTitle(file) || "Sans titre";
    if (/^(internet archive|inconnu)$/i.test(artist) && / - /.test(title)) {
      const cut = title.indexOf(" - ");
      const left = title.slice(0, cut).trim();
      const right = title.slice(cut + 3).trim();
      if (left && right && left.length <= 60) {
        artist = left;
        title = right;
      }
    }
    return {
      id: iaTrackId(identifier, file.name),
      source: "archive",
      kind: "track",
      title,
      artist,
      artistId: null,
      artwork: `${IA_ROOT}/services/img/${encodeURIComponent(identifier)}`,
      duration,
      genre: "Internet Archive",
      plays: Number(file.downloads || 0),
      likes: 0,
      permalink: `${IA_ROOT}/details/${encodeURIComponent(identifier)}`,
      streamable: true,
      full: true,
      policy: null,
    };
  }

  async function iaSearch(q, limit = 10) {
    const clean = iaQuery(q);
    if (!clean) return [];
    const key = clean.toLowerCase() + ":" + limit;
    const hit = iaSearchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const query =
      `(title:(${clean}) OR creator:(${clean})) AND mediatype:audio AND ` +
      "(collection:etree OR collection:netlabels OR collection:audio_music OR collection:78rpm OR collection:opensource_audio)";
    const url =
      IA_ROOT +
      "/advancedsearch.php?q=" +
      encodeURIComponent(query) +
      "&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&rows=8&sort%5B%5D=downloads+desc&output=json";
    const j = await getJson(url, 12000);
    const docs = (j.response && j.response.docs) || [];
    const metas = await Promise.allSettled(docs.slice(0, 6).map((d) => iaMetadata(d.identifier)));
    const items = [];
    for (const result of metas) {
      if (result.status !== "fulfilled" || items.length >= limit) continue;
      const meta = result.value;
      if (meta.is_dark === true || (meta.metadata && meta.metadata["access-restricted-item"] === "true")) continue;
      const identifier = (meta.metadata && meta.metadata.identifier) || "";
      if (!identifier) continue;
      const files = iaAudioFiles(meta).slice(0, 5);
      for (const file of files) {
        const track = iaTrack(identifier, file, meta);
        if (track) items.push(track);
        if (items.length >= limit) break;
      }
    }
    iaSearchCache.set(key, { at: Date.now(), items });
    if (iaSearchCache.size > 30) {
      const oldest = [...iaSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) iaSearchCache.delete(k);
    }
    return items;
  }

  async function iaGetTrack(id) {
    const parsed = iaParseId(id);
    if (!parsed) throw new Error("identifiant Archive invalide");
    const meta = await iaMetadata(parsed.identifier);
    const file = (meta.files || []).find((f) => f.name === parsed.file);
    if (!file) throw new Error("Fichier Archive introuvable");
    const track = iaTrack(parsed.identifier, file, meta);
    if (!track) throw new Error("Titre Archive indisponible");
    return track;
  }

  async function iaResolve(id) {
    const parsed = iaParseId(id);
    if (!parsed) throw new Error("identifiant Archive invalide");
    const meta = await iaMetadata(parsed.identifier);
    const file = (meta.files || []).find((f) => f.name === parsed.file);
    if (!file) throw new Error("Fichier Archive introuvable");
    const url =
      IA_ROOT +
      "/download/" +
      encodeURIComponent(parsed.identifier) +
      "/" +
      parsed.file.split("/").map(encodeURIComponent).join("/");
    return {
      id: iaTrackId(parsed.identifier, parsed.file),
      progressive: url,
      hls: null,
      mime: mimeOf(parsed.file),
      full: true,
      preview: false,
      title: iaTitle(file),
      artist: iaArtist(meta, file),
      duration: Math.round(secondsOf(file.length)),
    };
  }

  // ------------------------------------------------------------- hearthis.at
  // HearThis publie des mixes et des titres complets. L'API accepte CORS et
  // stream_url redirige vers un edge audio. On ne touche jamais a preview_url.

  const HT_PREFIX = "ht:";
  const HT_API = "https://api-v2.hearthis.at";
  const htCache = new Map();
  const htSearchCache = new Map();

  function isHtId(id) {
    return String(id || "").startsWith(HT_PREFIX);
  }

  function htTrack(r) {
    if (!r || !r.id) return null;
    if (String(r.private || "0") === "1") return null;
    if (String(r.is_live || "0") === "1") return null;
    const duration = Math.round(Number(r.duration || 0));
    if (!(duration >= 35) || duration > 6 * 3600) return null;
    const url = String(r.stream_url || "");
    if (!/^https:\/\//i.test(url)) return null;
    const user = r.user || {};
    const tags = Array.isArray(r.tags_arr) ? r.tags_arr.filter(Boolean) : [];
    const track = {
      id: HT_PREFIX + String(r.id),
      source: "hearthis",
      kind: "track",
      title: r.title || "Sans titre",
      artist: user.username || user.permalink || "HearThis",
      artistId: null,
      artwork: r.artwork_url || r.thumb || user.avatar_url || null,
      duration,
      genre: r.genre || tags.slice(0, 2).join(", ") || "HearThis",
      plays: Number(r.playback_count || (r.counts && r.counts.plays) || 0),
      likes: Number(r.favoritings_count || (r.counts && r.counts.favoritings) || 0),
      permalink: r.permalink_url || null,
      streamable: true,
      full: true,
      policy: null,
      _stream: url,
      _uri: r.uri || null,
    };
    htCache.set(String(track.id), track);
    if (htCache.size > 80) {
      const oldest = [...htCache.keys()].slice(0, 20);
      for (const k of oldest) htCache.delete(k);
    }
    return track;
  }

  async function htSearch(q, limit = 8) {
    const clean = String(q || "").trim().slice(0, 80);
    if (!clean) return [];
    const key = clean.toLowerCase() + ":" + limit;
    const hit = htSearchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const j = await getJson(
      HT_API + "/search/?t=" + encodeURIComponent(clean) + "&count=" + Math.max(10, limit),
      10000
    );
    const items = (Array.isArray(j) ? j : []).map(htTrack).filter(Boolean).slice(0, limit);
    htSearchCache.set(key, { at: Date.now(), items });
    if (htSearchCache.size > 30) {
      const oldest = [...htSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) htSearchCache.delete(k);
    }
    return items;
  }

  async function htGetTrack(id) {
    const key = String(id || "");
    const cached = htCache.get(key);
    if (cached) return cached;
    const raw = key.replace(/^ht:/, "");
    if (!/^\d{1,20}$/.test(raw)) throw new Error("identifiant HearThis invalide");
    const data = await getJson(HT_API + "/tracks/" + raw + "/", 10000);
    const track = htTrack(data);
    if (!track) throw new Error("Titre HearThis indisponible");
    return track;
  }

  async function htResolve(id, meta) {
    let track =
      (meta && isHtId(meta.id) && meta._stream && meta) ||
      htCache.get(String(id || "")) ||
      null;
    if (!track || !track._stream) {
      track = await htGetTrack(id).catch(() => null);
    }
    if (!track || !track._stream) throw new Error("Flux HearThis absent");
    return {
      id: String(id),
      progressive: track._stream,
      hls: null,
      mime: "audio/mpeg",
      full: true,
      preview: false,
      nativeOnly: true,
      title: track.title || "",
      artist: track.artist || "",
      duration: Number(track.duration) || 0,
    };
  }

  // -------------------------------------------------------- openverse/jamendo
  // Openverse agrège les catalogues Creative Commons. On garde les fichiers
  // audio complets et on écarte les banques de sons dont l'URL n'est qu'un
  // extrait (freesound). Le fournisseur d'origine reste visible dans le genre.

  const OV_PREFIX = "ov:";
  const OV_API = "https://api.openverse.org/v1/audio";
  const ovDetailCache = new Map();
  const ovSearchCache = new Map();

  function isOvId(id) {
    return String(id || "").startsWith(OV_PREFIX);
  }

  function ovTrack(r) {
    if (!r || !r.id || !r.url || !/^https?:/.test(String(r.url))) return null;
    if (!r.title) return null;
    const duration = Math.round(Number(r.duration || 0) / 1000);
    if (!(duration >= 35) || duration > 1800) return null;
    const provider = String(r.provider || "openverse");
    if (provider === "freesound") return null;
    const genres = Array.isArray(r.genres) ? r.genres.filter(Boolean) : [];
    return {
      id: OV_PREFIX + r.id,
      source: "openverse",
      kind: "track",
      title: r.title,
      artist: r.creator || provider,
      artistId: null,
      artwork: r.thumbnail || null,
      duration,
      genre: [provider, ...genres].filter(Boolean).slice(0, 3).join(", ") || "Openverse",
      plays: 0,
      likes: 0,
      permalink: r.foreign_landing_url || null,
      streamable: true,
      full: true,
      policy: null,
    };
  }

  async function ovJson(url, timeout) {
    if (isNative && native.openverseAsync) return await nativeCall("openverseAsync", [url], (timeout || 9000) + 2000);
    if (isNative && native.openverse) {
      const txt = native.openverse(url);
      const j = JSON.parse(txt);
      if (j && j.__error) throw new Error(j.__error);
      return j;
    }
    return getJson(url, timeout);
  }

  async function ovSearch(q, limit = 12) {
    const key = String(q).toLowerCase() + ":" + limit;
    const hit = ovSearchCache.get(key);
    if (hit && Date.now() - hit.at < 8 * 60_000) return hit.items;
    const url =
      OV_API +
      "/?q=" +
      encodeURIComponent(q) +
      "&page_size=" +
      Math.min(20, Math.max(10, limit * 2));
    const j = await ovJson(url, 10000);
    const items = (j.results || []).map(ovTrack).filter(Boolean).slice(0, limit);
    ovSearchCache.set(key, { at: Date.now(), items });
    if (ovSearchCache.size > 30) {
      const oldest = [...ovSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) ovSearchCache.delete(k);
    }
    return items;
  }

  async function ovDetail(id) {
    const key = String(id || "").replace(/^ov:/, "");
    if (!/^[A-Za-z0-9-]{8,64}$/.test(key)) throw new Error("identifiant Openverse invalide");
    const hit = ovDetailCache.get(key);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.data;
    const data = await ovJson(OV_API + "/" + encodeURIComponent(key) + "/", 9000);
    ovDetailCache.set(key, { at: Date.now(), data });
    if (ovDetailCache.size > 50) {
      const oldest = [...ovDetailCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
      for (const [k] of oldest) ovDetailCache.delete(k);
    }
    return data;
  }

  async function ovGetTrack(id) {
    const track = ovTrack(await ovDetail(id));
    if (!track) throw new Error("Titre Openverse indisponible");
    return track;
  }

  async function ovResolve(id) {
    const j = await ovDetail(id);
    const track = ovTrack(j);
    if (!track) throw new Error("Flux Openverse absent");
    const ft = String(j.filetype || "").toLowerCase();
    const mime = ft.includes("ogg")
      ? "audio/ogg"
      : ft.includes("wav")
        ? "audio/wav"
        : ft.includes("flac")
          ? "audio/flac"
          : "audio/mpeg";
    return {
      id: OV_PREFIX + j.id,
      progressive: j.url,
      hls: null,
      mime,
      full: true,
      preview: false,
      nativeOnly: true,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
    };
  }

  // ------------------------------------------------------------- wikimedia
  // Commons expose ses fichiers audio via l'API MediaWiki. Les fichiers sont
  // complets et téléchargeables ; l'API accepte CORS avec origin=*.

  const WM_PREFIX = "wm:";
  const WM_API = "https://commons.wikimedia.org/w/api.php";
  const wmSearchCache = new Map();

  function isWmId(id) {
    return String(id || "").startsWith(WM_PREFIX);
  }

  function wmMeta(page) {
    const ii = page && page.imageinfo && page.imageinfo[0];
    if (!ii || !/^audio\//.test(String(ii.mime || ""))) return null;
    if (Number(ii.size || 0) > 60 * 1024 * 1024) return null;
    const ext = ii.extmetadata || {};
    const title =
      textOf(ext.ObjectName && ext.ObjectName.value) ||
      String(page.title || "")
        .replace(/^File:/, "")
        .replace(/\.[^.]+$/, "");
    const artist = textOf(ext.Artist && ext.Artist.value) || "Wikimedia Commons";
    const duration = Math.round(Number(ii.duration || 0));
    if (!(duration >= 35) || duration > 1800) return null;
    return {
      id: WM_PREFIX + page.pageid,
      source: "wikimedia",
      kind: "track",
      title: title || "Sans titre",
      artist,
      artistId: null,
      artwork: null,
      duration,
      genre: "Wikimedia Commons",
      plays: 0,
      likes: 0,
      permalink: ii.descriptionurl || null,
      streamable: true,
      full: true,
      policy: null,
      _url: ii.url,
      _mime: ii.mime,
    };
  }

  async function wmSearch(q, limit = 10) {
    const key = String(q).toLowerCase() + ":" + limit;
    const hit = wmSearchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const params = new URLSearchParams({
      action: "query",
      format: "json",
      origin: "*",
      generator: "search",
      gsrsearch: q + " filetype:audio",
      gsrnamespace: "6",
      gsrlimit: "15",
      prop: "imageinfo",
      iiprop: "url|size|mime|extmetadata",
    });
    const j = await getJson(WM_API + "?" + params.toString(), 12000);
    const pages = j.query && j.query.pages ? Object.values(j.query.pages) : [];
    const items = pages
      .map(wmMeta)
      .filter((t) => t && t.duration >= 35 && /^https?:/.test(String(t._url || "")))
      .slice(0, limit)
      .map((t) => {
        const clean = Object.assign({}, t);
        delete clean._url;
        delete clean._mime;
        return clean;
      });
    wmSearchCache.set(key, { at: Date.now(), items });
    if (wmSearchCache.size > 30) {
      const oldest = [...wmSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) wmSearchCache.delete(k);
    }
    return items;
  }

  async function wmDetail(id) {
    const key = String(id || "").replace(/^wm:/, "");
    if (!/^\d{1,12}$/.test(key)) throw new Error("identifiant Wikimedia invalide");
    const params = new URLSearchParams({
      action: "query",
      format: "json",
      origin: "*",
      pageids: key,
      prop: "imageinfo",
      iiprop: "url|size|mime|extmetadata",
    });
    const j = await getJson(WM_API + "?" + params.toString(), 9000);
    const pages = j.query && j.query.pages ? Object.values(j.query.pages) : [];
    return pages[0] || null;
  }

  async function wmGetTrack(id) {
    const page = await wmDetail(id);
    const track = page && wmMeta(page);
    if (!track) throw new Error("Titre Wikimedia indisponible");
    return track;
  }

  async function wmResolve(id) {
    const page = await wmDetail(id);
    const track = page && wmMeta(page);
    if (!track || !track._url) throw new Error("Flux Wikimedia absent");
    return {
      id: WM_PREFIX + page.pageid,
      progressive: track._url,
      hls: null,
      mime: track._mime || "audio/ogg",
      full: true,
      preview: false,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
    };
  }

  // ------------------------------------------------------------- ccmixter
  // API publique, sans clé, mais sans en-tête CORS : passe par le relais local
  // (ou le pont Android). Les fichiers MP3 sont complets et téléchargeables.

  const CC_PREFIX = "cc:";
  const CC_API = "https://ccmixter.org/api/query";
  const ccSearchCache = new Map();

  function isCcId(id) {
    return String(id || "").startsWith(CC_PREFIX);
  }

  function ccParseId(id) {
    const raw = String(id || "").replace(/^cc:/, "");
    const cut = raw.indexOf("|");
    if (cut < 1) return null;
    const upload = raw.slice(0, cut);
    const file = raw.slice(cut + 1);
    if (!/^\d{1,12}$/.test(upload) || !/^\d{1,12}$/.test(file)) return null;
    return { upload, file };
  }

  function ccFiles(upload) {
    return (upload.files || []).filter(
      (f) =>
        /\.(mp3|m4a)$/i.test(String(f.file_name || "")) &&
        /^https?:/.test(String(f.download_url || ""))
    );
  }

  function ccDuration(file) {
    const ps = file.file_format_info && file.file_format_info.ps;
    return Math.round(secondsOf(ps));
  }

  function ccGenre(upload) {
    const skip = /^(sample|media|attribution|audio|mp3|flac|44k|stereo|vbr|multiple_formats|cc0|by|by-sa|by-nc)$/i;
    const tags = String(upload.upload_tags || "")
      .split(",")
      .map((t) => t.trim())
      .filter((t) => t && !skip.test(t));
    return tags.slice(0, 2).join(", ") || "ccMixter";
  }

  function ccTrack(upload) {
    if (!upload || !upload.upload_id) return null;
    const file = ccFiles(upload)[0];
    if (!file) return null;
    const duration = ccDuration(file);
    if (!(duration >= 35) || duration > 1800) return null;
    return {
      id: CC_PREFIX + upload.upload_id + "|" + file.file_id,
      source: "ccmixter",
      kind: "track",
      title: upload.upload_name || "Sans titre",
      artist: upload.user_real_name || upload.user_name || "ccMixter",
      artistId: null,
      artwork: null,
      duration,
      genre: ccGenre(upload),
      plays: Number(upload.upload_num_scores || 0),
      likes: 0,
      permalink: upload.file_page_url || null,
      streamable: true,
      full: true,
      noDownload: true,
      policy: null,
    };
  }

  async function ccQuery(params, timeout = 12000) {
    const qs = new URLSearchParams(Object.assign({ f: "json" }, params));
    return proxiedJson(CC_API + "?" + qs.toString(), timeout);
  }

  async function ccSearch(q, limit = 12) {
    const clean = String(q || "").trim().slice(0, 80);
    if (!clean) return [];
    const key = clean.toLowerCase() + ":" + limit;
    const hit = ccSearchCache.get(key);
    if (hit && Date.now() - hit.at < 6 * 60_000) return hit.items;
    const j = await ccQuery({ search: clean, limit: Math.max(20, limit) });
    const items = (Array.isArray(j) ? j : []).map(ccTrack).filter(Boolean).slice(0, limit);
    ccSearchCache.set(key, { at: Date.now(), items });
    if (ccSearchCache.size > 30) {
      const oldest = [...ccSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) ccSearchCache.delete(k);
    }
    return items;
  }

  async function ccGetTrack(id) {
    const parsed = ccParseId(id);
    if (!parsed) throw new Error("identifiant ccMixter invalide");
    const j = await ccQuery({ ids: parsed.upload }, 10000);
    const upload = (Array.isArray(j) ? j : []).find((u) => String(u.upload_id) === parsed.upload);
    if (!upload) throw new Error("Titre ccMixter introuvable");
    const track = ccTrack(upload);
    if (!track) throw new Error("Titre ccMixter indisponible");
    return track;
  }

  async function ccResolve(id) {
    const parsed = ccParseId(id);
    if (!parsed) throw new Error("identifiant ccMixter invalide");
    const j = await ccQuery({ ids: parsed.upload }, 10000);
    const upload = (Array.isArray(j) ? j : []).find((u) => String(u.upload_id) === parsed.upload);
    if (!upload) throw new Error("Titre ccMixter introuvable");
    const file = ccFiles(upload).find((f) => String(f.file_id) === parsed.file) || ccFiles(upload)[0];
    if (!file) throw new Error("Flux ccMixter absent");
    const referer = upload.file_page_url || "https://ccmixter.org/";
    const direct = isNative || FLX_NATIVE_APP;
    return {
      id: CC_PREFIX + upload.upload_id + "|" + file.file_id,
      // Desktop/PWA : le relais ajoute le Referer exigé par ccMixter.
      // Android/iOS natif : AVPlayer/MediaPlayer envoie le Referer lui-même.
      progressive: direct ? file.download_url : apiUrl("/api/cc/audio?url=" + encodeURIComponent(file.download_url)),
      hls: null,
      mime: /\.m4a$/i.test(file.file_name) ? "audio/mp4" : "audio/mpeg",
      full: true,
      preview: false,
      nativeOnly: true,
      referer: direct ? referer : undefined,
      title: upload.upload_name || "",
      artist: upload.user_real_name || upload.user_name || "",
      duration: ccDuration(file),
    };
  }

  // ------------------------------------------------------- free music archive
  // La Free Music Archive vit dans Internet Archive : collection dédiée,
  // fichiers complets, CORS ouvert.

  const FM_PREFIX = "fm:";
  const fmSearchCache = new Map();

  function isFmId(id) {
    return String(id || "").startsWith(FM_PREFIX);
  }

  function fmTrackId(identifier, file) {
    return FM_PREFIX + identifier + "|" + encodeURIComponent(file);
  }

  function fmParseId(id) {
    const raw = String(id || "").replace(/^fm:/, "");
    const cut = raw.indexOf("|");
    if (cut < 1) return null;
    const identifier = raw.slice(0, cut);
    const file = decodeURIComponent(raw.slice(cut + 1));
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(identifier) || !file) return null;
    return { identifier, file };
  }

  function fmTrack(identifier, file, meta) {
    const base = iaTrack(identifier, file, meta);
    if (!base) return null;
    return Object.assign({}, base, {
      id: fmTrackId(identifier, file.name),
      source: "fma",
      genre: "Free Music Archive",
    });
  }

  async function fmSearch(q, limit = 10) {
    const clean = iaQuery(q);
    if (!clean) return [];
    const key = clean.toLowerCase() + ":" + limit;
    const hit = fmSearchCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const query =
      `(title:(${clean}) OR creator:(${clean})) AND mediatype:audio AND collection:freemusicarchive`;
    const url =
      IA_ROOT +
      "/advancedsearch.php?q=" +
      encodeURIComponent(query) +
      "&fl%5B%5D=identifier&rows=8&sort%5B%5D=downloads+desc&output=json";
    const j = await getJson(url, 12000);
    const docs = (j.response && j.response.docs) || [];
    const metas = await Promise.allSettled(docs.slice(0, 6).map((d) => iaMetadata(d.identifier)));
    const items = [];
    for (const result of metas) {
      if (result.status !== "fulfilled" || items.length >= limit) continue;
      const meta = result.value;
      if (meta.is_dark === true || (meta.metadata && meta.metadata["access-restricted-item"] === "true")) continue;
      const identifier = (meta.metadata && meta.metadata.identifier) || "";
      if (!identifier) continue;
      for (const file of iaAudioFiles(meta).slice(0, 4)) {
        const track = fmTrack(identifier, file, meta);
        if (track) items.push(track);
        if (items.length >= limit) break;
      }
    }
    fmSearchCache.set(key, { at: Date.now(), items });
    if (fmSearchCache.size > 30) {
      const oldest = [...fmSearchCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) fmSearchCache.delete(k);
    }
    return items;
  }

  async function fmGetTrack(id) {
    const parsed = fmParseId(id);
    if (!parsed) throw new Error("identifiant Free Music Archive invalide");
    const meta = await iaMetadata(parsed.identifier);
    const file = (meta.files || []).find((f) => f.name === parsed.file);
    if (!file) throw new Error("Fichier Free Music Archive introuvable");
    const track = fmTrack(parsed.identifier, file, meta);
    if (!track) throw new Error("Titre Free Music Archive indisponible");
    return track;
  }

  async function fmResolve(id) {
    const parsed = fmParseId(id);
    if (!parsed) throw new Error("identifiant Free Music Archive invalide");
    const meta = await iaMetadata(parsed.identifier);
    const file = (meta.files || []).find((f) => f.name === parsed.file);
    if (!file) throw new Error("Fichier Free Music Archive introuvable");
    return {
      id: fmTrackId(parsed.identifier, parsed.file),
      progressive:
        IA_ROOT +
        "/download/" +
        encodeURIComponent(parsed.identifier) +
        "/" +
        parsed.file.split("/").map(encodeURIComponent).join("/"),
      hls: null,
      mime: mimeOf(parsed.file),
      full: true,
      preview: false,
      title: iaTitle(file),
      artist: iaArtist(meta, file),
      duration: Math.round(secondsOf(file.length)),
    };
  }

  // ------------------------------------------------------------- radio (live)
  // Les webradios sont des flux complets et continus. Elles portent live:true,
  // ne se téléchargent pas et n'entrent jamais dans le Flow.

  function liveTrack(id, source, title, artist, genre, url, artwork, permalink) {
    return {
      id,
      source,
      kind: "track",
      title,
      artist: artist || "Radio",
      artistId: null,
      artwork: artwork || null,
      duration: 0,
      genre: genre || "Radio",
      plays: 0,
      likes: 0,
      permalink: permalink || null,
      streamable: true,
      full: true,
      live: true,
      policy: null,
      _stream: url,
    };
  }

  function liveSearch(list, idOf, q, limit) {
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const tokens = norm(q).split(/[^a-z0-9\u0400-\u04ff]+/).filter((t) => t.length > 1);
    const generic = /^(radio|live|direct|stream|musique|music|station)$/i.test(String(q || "").trim());
    const scored = list
      .map((ch) => {
        const text = norm(ch.name + " " + ch.tags);
        const score = generic ? 1 : tokens.reduce((n, t) => n + (text.includes(t) ? 1 : 0), 0);
        return { ch, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    return scored.map(({ ch }) =>
      liveTrack(idOf(ch), ch.source, ch.name, ch.artist, ch.tags, ch.url, ch.artwork, ch.permalink)
    );
  }

  const RB_PREFIX = "rb:";
  const RB_HOSTS = ["https://de1.api.radio-browser.info", "https://nl1.api.radio-browser.info"];
  const rbCache = new Map();
  const rbStreams = new Map();

  function isRbId(id) {
    return String(id || "").startsWith(RB_PREFIX);
  }

  function rbTrack(st) {
    if (!st || !st.stationuuid) return null;
    const url = String(st.url_resolved || st.url || "");
    if (!/^https:\/\//i.test(url)) return null;
    if (/\.m3u8(\?|$)/i.test(url)) return null;
    if (!/^(mp3|aac|ogg|opus|aac\+)$/i.test(String(st.codec || "mp3"))) return null;
    const tags = String(st.tags || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(", ");
    const track = liveTrack(
      RB_PREFIX + st.stationuuid,
      "radio",
      st.name || "Webradio",
      st.country || "Radio",
      tags || "Webradio",
      url,
      /^https:\/\//.test(String(st.favicon || "")) ? st.favicon : null,
      st.homepage || null
    );
    rbStreams.set(st.stationuuid, url);
    return track;
  }

  async function rbSearch(q, limit = 8) {
    const clean = String(q || "").trim().slice(0, 80);
    if (!clean) return [];
    const key = clean.toLowerCase() + ":" + limit;
    const hit = rbCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.items;
    const params = new URLSearchParams({
      name: clean,
      limit: String(Math.max(20, limit)),
      hidebroken: "true",
      order: "clickcount",
      reverse: "true",
    });
    let items = [];
    for (const host of RB_HOSTS) {
      try {
        const j = await getJson(host + "/json/stations/search?" + params.toString(), 9000);
        items = (Array.isArray(j) ? j : []).map(rbTrack).filter(Boolean).slice(0, limit);
        if (items.length) break;
      } catch {}
    }
    rbCache.set(key, { at: Date.now(), items });
    if (rbCache.size > 30) {
      const oldest = [...rbCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 10);
      for (const [k] of oldest) rbCache.delete(k);
    }
    return items;
  }

  async function rbGetTrack(id, withStream = false) {
    const uuid = String(id || "").replace(/^rb:/, "");
    if (!/^[A-Za-z0-9-]{8,64}$/.test(uuid)) throw new Error("identifiant webradio invalide");
    let meta = null;
    for (const bucket of rbCache.values()) {
      meta = bucket.items.find((t) => String(t.id) === String(id)) || meta;
      if (meta) break;
    }
    let url = rbStreams.get(uuid) || null;
    if (!url) {
      let st = null;
      for (const host of RB_HOSTS) {
        try {
          const j = await getJson(host + "/json/stations/byuuid/" + encodeURIComponent(uuid), 9000);
          st = (Array.isArray(j) ? j : [])[0] || null;
          if (st) break;
        } catch {}
      }
      if (!st) throw new Error("Webradio introuvable");
      meta = rbTrack(st);
      if (!meta) throw new Error("Webradio indisponible");
      url = rbStreams.get(uuid);
    }
    if (!withStream) return meta || liveTrack(id, "radio", "Webradio", "Radio", "Webradio", url, null, null);
    return {
      id,
      progressive: url,
      hls: null,
      mime: "audio/mpeg",
      full: true,
      preview: false,
      nativeOnly: true,
      title: meta ? meta.title : "Webradio",
      artist: meta ? meta.artist : "Radio",
      duration: 0,
      live: true,
    };
  }

  const SOMA_CHANNELS = [
    ["groovesalad", "SomaFM Groove Salad", "ambient downtempo chill", "https://ice1.somafm.com/groovesalad-128-mp3"],
    ["dronezone", "SomaFM Drone Zone", "ambient drone atmospheric", "https://ice1.somafm.com/dronezone-128-mp3"],
    ["deepspaceone", "SomaFM Deep Space One", "ambient space electronic", "https://ice1.somafm.com/deepspaceone-128-mp3"],
    ["lush", "SomaFM Lush", "vocal chill female ambient", "https://ice1.somafm.com/lush-128-mp3"],
    ["beatblender", "SomaFM Beat Blender", "house deep house electronic", "https://ice1.somafm.com/beatblender-128-mp3"],
    ["secretagent", "SomaFM Secret Agent", "lounge spy jazz bossa", "https://ice1.somafm.com/secretagent-128-mp3"],
    ["indiepop", "SomaFM Indie Pop Rocks", "indie pop rock", "https://ice1.somafm.com/indiepop-128-mp3"],
    ["defcon", "SomaFM DEF CON Radio", "electronic gaming techno", "https://ice1.somafm.com/defcon-128-mp3"],
    ["spacestation", "SomaFM Space Station Soma", "ambient space electronic", "https://ice1.somafm.com/spacestation-128-mp3"],
    ["metal", "SomaFM Metal Detector", "metal heavy rock", "https://ice1.somafm.com/metal-128-mp3"],
    ["u80s", "SomaFM Underground 80s", "80s new wave synthpop", "https://ice1.somafm.com/u80s-128-mp3"],
    ["fluid", "SomaFM Fluid", "hip hop instrumental beats", "https://ice1.somafm.com/fluid-128-mp3"],
    ["bootliquor", "SomaFM Boot Liquor", "country americana folk", "https://ice1.somafm.com/bootliquor-128-mp3"],
    ["folkfwd", "SomaFM Folk Forward", "folk indie acoustic", "https://ice1.somafm.com/folkfwd-128-mp3"],
    ["illstreet", "SomaFM Illinois Street Lounge", "lounge exotica retro", "https://ice1.somafm.com/illstreet-128-mp3"],
    ["suburbsofgoa", "SomaFM Suburbs of Goa", "world psy trance indian", "https://ice1.somafm.com/suburbsofgoa-128-mp3"],
    ["thetrip", "SomaFM The Trip", "progressive house trance", "https://ice1.somafm.com/thetrip-128-mp3"],
    ["cliqhop", "SomaFM Cliqhop", "idm electro glitch", "https://ice1.somafm.com/cliqhop-128-mp3"],
    ["sonicuniverse", "SomaFM Sonic Universe", "jazz avant-garde", "https://ice1.somafm.com/sonicuniverse-128-mp3"],
    ["dubstep", "SomaFM Dub Step Beyond", "dubstep bass electronic", "https://ice1.somafm.com/dubstep-128-mp3"],
    ["digitalis", "SomaFM Digitalis", "indie electronic lo-fi", "https://ice1.somafm.com/digitalis-128-mp3"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "somafm",
    artwork: "https://somafm.com/img3/" + slug + "-400.jpg",
    permalink: "https://somafm.com/" + slug + "/",
  }));

  const RF_CHANNELS = [
    ["fip", "FIP", "jazz éclectique musique world rock électro", "https://icecast.radiofrance.fr/fip-midfi.mp3"],
    ["fipjazz", "FIP Jazz", "jazz soul funk", "https://icecast.radiofrance.fr/fipjazz-midfi.mp3"],
    ["fipgroove", "FIP Groove", "groove funk soul disco", "https://icecast.radiofrance.fr/fipgroove-midfi.mp3"],
    ["fiprock", "FIP Rock", "rock indie metal", "https://icecast.radiofrance.fr/fiprock-midfi.mp3"],
    ["fippop", "FIP Pop", "pop variété", "https://icecast.radiofrance.fr/fippop-midfi.mp3"],
    ["fipreggae", "FIP Reggae", "reggae dub dancehall", "https://icecast.radiofrance.fr/fipreggae-midfi.mp3"],
    ["fipelectro", "FIP Electro", "électro techno house", "https://icecast.radiofrance.fr/fipelectro-midfi.mp3"],
    ["fiphiphop", "FIP Hip-Hop", "hip hop rap", "https://icecast.radiofrance.fr/fiphiphop-midfi.mp3"],
    ["fipmetal", "FIP Metal", "metal rock hardcore", "https://icecast.radiofrance.fr/fipmetal-midfi.mp3"],
    ["fipworld", "FIP World", "world musique du monde", "https://icecast.radiofrance.fr/fipworld-midfi.mp3"],
    ["francemusique", "France Musique", "classique baroque opéra", "https://icecast.radiofrance.fr/francemusique-midfi.mp3"],
    ["mouv", "Mouv'", "rap hip hop urbain", "https://icecast.radiofrance.fr/mouv-midfi.mp3"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "radiofrance",
    artwork: null,
    permalink: "https://www.radiofrance.fr/",
  }));

  const NTS_CHANNELS = [
    ["1", "NTS Radio 1", "éclectique jazz soul électronique", "https://stream-relay-geo.ntslive.net/stream"],
    ["2", "NTS Radio 2", "éclectique ambient house expérimental", "https://stream-relay-geo.ntslive.net/stream2"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "nts",
    artwork: null,
    permalink: "https://www.nts.live/",
  }));

  // Radio Paradise, Radio Swiss et KEXP sont des flux continus. Radio Swiss
  // redirige la version publique vers HTTP ; on vise directement son edge
  // HTTPS pour rester lisible sur Android (cleartext desactive).
  const RP_CHANNELS = [
    ["main", "Radio Paradise Main Mix", "eclectic rock pop world", "https://stream.radioparadise.com/aac-320"],
    ["mellow", "Radio Paradise Mellow Mix", "mellow acoustic chill", "https://stream.radioparadise.com/mellow-320"],
    ["rock", "Radio Paradise Rock Mix", "rock alternative indie", "https://stream.radioparadise.com/rock-320"],
    ["global", "Radio Paradise Global Mix", "world music eclectic", "https://stream.radioparadise.com/global-320"],
    ["beyond", "Radio Paradise Beyond", "ambient electronic chill", "https://stream.radioparadise.com/beyond-320"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "radioparadise",
    artwork: null,
    permalink: "https://radioparadise.com/",
  }));

  const RS_CHANNELS = [
    ["classic", "Radio Swiss Classic", "classique classique baroque", "https://livestreaming-node-3.srg-ssr.ch/srgssr/rsc_fr/mp3/128"],
    ["jazz", "Radio Swiss Jazz", "jazz soul standards", "https://livestreaming-node-3.srg-ssr.ch/srgssr/rsj/mp3/128"],
    ["pop", "Radio Swiss Pop", "pop rock variete", "https://livestreaming-node-3.srg-ssr.ch/srgssr/rsp/mp3/128"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "radioswiss",
    artwork: null,
    permalink: "https://www.radioswissclassic.ch/",
  }));

  const KEXP_CHANNELS = [
    ["kexp", "KEXP Seattle", "indie rock alternative electronic", "https://kexp-mp3-128.streamguys1.com/kexp128.mp3"],
  ].map(([slug, name, tags, url]) => ({
    slug,
    name,
    tags: tags + " radio live",
    url,
    source: "kexp",
    artwork: null,
    permalink: "https://www.kexp.org/",
  }));

  const CURATED_CHANNELS = [
    ...SOMA_CHANNELS,
    ...RF_CHANNELS,
    ...NTS_CHANNELS,
    ...RP_CHANNELS,
    ...RS_CHANNELS,
    ...KEXP_CHANNELS,
  ];
  const curatedById = new Map(CURATED_CHANNELS.map((ch) => [ch.source + ":" + ch.slug, ch]));

  function curatedSearch(q, limit = 6) {
    return liveSearch(
      CURATED_CHANNELS,
      (ch) => ch.source + ":" + ch.slug,
      q,
      limit
    ).map((t) => {
      const ch = curatedById.get(String(t.id));
      if (ch) t._stream = ch.url;
      return t;
    });
  }

  function curatedTrack(id) {
    const ch = curatedById.get(String(id));
    if (!ch) throw new Error("Webradio introuvable");
    return liveTrack(id, ch.source, ch.name, "Radio", ch.tags, ch.url, ch.artwork, ch.permalink);
  }

  function curatedResolve(id) {
    const ch = curatedById.get(String(id));
    if (!ch) throw new Error("Webradio introuvable");
    return {
      id,
      progressive: ch.url,
      hls: null,
      mime: "audio/mpeg",
      full: true,
      preview: false,
      nativeOnly: true,
      title: ch.name,
      artist: "Radio",
      duration: 0,
      live: true,
    };
  }

  function isCuratedId(id) {
    const raw = String(id || "");
    return (
      raw.startsWith("somafm:") ||
      raw.startsWith("radiofrance:") ||
      raw.startsWith("nts:") ||
      raw.startsWith("radioparadise:") ||
      raw.startsWith("radioswiss:") ||
      raw.startsWith("kexp:")
    );
  }

  function trackKey(t) {
    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\(\s*\d+\s*\)/g, "")
        .replace(/\b(official|video|audio|lyrics?|clip|hd|hq|feat|ft|remaster(ed)?)\b/g, "")
        .replace(/[^a-z0-9\u0400-\u04ff]/g, "")
        .slice(0, 48);
    return norm(t.title) + ":" + Math.round((Number(t.duration) || 0) / 10);
  }

  // Mélange les catalogues et retire les doublons titre + durée.
  // Un titre complet remplace un extrait déjà présent si l'ordre change.
  function mergeTracks(lists, limit) {
    const queues = (lists || []).map((l) => l || []);
    const pos = queues.map(() => 0);
    const seen = new Map();
    const out = [];
    const push = (t) => {
      if (!t || out.length >= limit) return;
      const k = trackKey(t);
      const prev = seen.get(k);
      if (prev) {
        if (prev.full === false && t.full !== false) {
          const i = out.indexOf(prev);
          if (i >= 0) out[i] = t;
          seen.set(k, t);
        }
        return;
      }
      seen.set(k, t);
      out.push(t);
    };
    while (out.length < limit) {
      let moved = false;
      for (let s = 0; s < queues.length && out.length < limit; s++) {
        for (let n = 0; n < 2 && pos[s] < queues[s].length && out.length < limit; n++) {
          push(queues[s][pos[s]++]);
          moved = true;
        }
      }
      if (!moved) break;
    }
    return out;
  }

  async function raw(path, params) {
    params = params || {};
    if (isNative) {
      if (native.apiAsync) return await nativeCall("apiAsync", [path, JSON.stringify(params)], 20000);
      const txt = native.api(path, JSON.stringify(params));
      const j = JSON.parse(txt);
      if (j && j.__error) throw new Error(j.__error);
      return j;
    }
    if (SC_DIRECT) return scGet(path, params);
    const qs = new URLSearchParams(Object.assign({ path }, params));
    try {
      const r = await fetch(apiUrl("/api/sc?" + qs.toString()));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Erreur réseau");
      return j;
    } catch (e) {
      // PWA : relais FLXSL indisponible, on retente via les transports publics.
      if (!API_BASE || FLX_NATIVE_APP) throw e;
      return scGet(path, params);
    }
  }

  async function resolveStream(id, fresh = false, meta = null) {
    if (isYtId(id)) return ytResolve(id);
    if (isAuId(id)) return audiusResolve(id);
    if (isIaId(id)) return iaResolve(id);
    if (isHtId(id)) return htResolve(id, meta);
    if (isOvId(id)) return ovResolve(id);
    if (isWmId(id)) return wmResolve(id);
    if (isCcId(id)) return ccResolve(id);
    if (isFmId(id)) return fmResolve(id);
    if (isRbId(id)) return rbGetTrack(id, true);
    if (isCuratedId(id)) return curatedResolve(id);
    if (SC_DIRECT) return scResolveDirect(id);
    if (isNative) {
      if (native.resolveAsync) {
        const j = await nativeCall("resolveAsync", [String(id)], 25000);
        if (j && j.__error) throw new Error(j.__error);
        if (j && (j.hls || j.progressive || j.encrypted)) return j;
      } else {
        const j = JSON.parse(native.resolve(String(id)));
        if (j && j.__error) throw new Error(j.__error);
        if (j && (j.hls || j.progressive || j.encrypted)) return j;
      }
    }
    const qs = new URLSearchParams({ id: String(id) });
    if (fresh) qs.set("fresh", "1");
    try {
      const r = await fetch(apiUrl("/api/resolve?" + qs.toString()));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || "Flux indisponible");
      return j;
    } catch (e) {
      // PWA : relais FLXSL indisponible, on retente via les transports publics.
      if (!API_BASE || FLX_NATIVE_APP) throw e;
      return scResolveDirect(id);
    }
  }

  function normWords(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9\u0400-\u04ff]+/g, " ")
      .trim();
  }

  // Score de ressemblance entre un résultat YouTube et le titre d'origine.
  // Le titre pèse le plus lourd, l'artiste confirme, la durée départage.
  function fallbackScore(cand, track) {
    const title = normWords(track.title);
    const artist = normWords(track.artist);
    const hay = " " + normWords(`${cand.title} ${cand.artist}`) + " ";
    let score = 0;
    if (title && hay.includes(" " + title + " ")) score += 6;
    else {
      for (const word of title.split(" ")) {
        if (word.length > 2 && hay.includes(" " + word + " ")) score += 2;
      }
    }
    if (artist && hay.includes(" " + artist + " ")) score += 4;
    else {
      for (const word of artist.split(" ")) {
        if (word.length > 3 && hay.includes(" " + word + " ")) {
          score += 1;
          break;
        }
      }
    }
    const a = Number(track.duration) || 0;
    const b = Number(cand.duration) || 0;
    if (a > 30 && b > 30) {
      const diff = Math.abs(a - b);
      if (diff <= 8) score += 3;
      else if (diff <= 25) score += 1;
      else if (diff > 120) score -= 3;
    }
    return score;
  }

  async function fallbackStream(track) {
    const title = String((track && track.title) || "").trim();
    const artist = String((track && track.artist) || "").trim();
    if (!title) throw new Error("titre inconnu");
    const results = await ytSearch([artist, title].filter(Boolean).join(" "), 10);
    let best = null;
    let bestScore = -Infinity;
    for (const r of results) {
      const s = fallbackScore(r, track);
      if (s > bestScore) {
        best = r;
        bestScore = s;
      }
    }
    if (!best || bestScore < 5) throw new Error("aucune version publique équivalente");
    const stream = await ytResolve(best.id);
    return Object.assign({}, stream, {
      fallback: true,
      fallbackOf: track.id,
      fallbackTitle: best.title,
      fallbackArtist: best.artist,
    });
  }

  // Un titre SoundCloud passé en DRM garde son entrée de bibliothèque. On tente
  // le flux d'origine, puis une version publique équivalente sur YouTube.
  async function resolvePlayable(track, fresh = false) {
    const isObject = !!track && typeof track === "object";
    const id = isObject ? track.id : track;
    if (!id) throw new Error("titre inconnu");
    let meta = isObject ? track : null;
    if (!meta && /^\d+$/.test(String(id))) {
      meta = await api.getTrack(id).catch(() => null);
    }
    let stream = null;
    let primaryError = null;
    try {
      stream = await resolveStream(id, fresh, meta);
    } catch (e) {
      primaryError = e;
    }
    if (stream && !stream.encrypted && (stream.hls || stream.progressive)) return stream;
    if (meta && (meta.live || meta.noDownload || meta.full === false)) {
      throw primaryError || new Error("Aucun flux");
    }
    if (!isYtId(id) && meta && meta.title) {
      try {
        return await fallbackStream(meta);
      } catch {}
    }
    if (stream && stream.encrypted) {
      const err = new Error("Titre protégé (DRM) — aucune version publique équivalente");
      err.code = "DRM";
      throw err;
    }
    throw primaryError || new Error("Aucun flux");
  }

  // Résultat complet d'une recherche, gardé brièvement : supprimer puis
  // retaper un caractère ne relance pas tout le catalogue.
  const searchCache = new Map();
  const SEARCH_TTL = 90000;

  const api = {
    isNative,
    normalizeTrack,
    normalizeUser,
    normalizePlaylist,
    resolveStream,
    resolvePlayable,
    async searchTracks(q, limit = 30, offset = 0, opts = {}) {
      const first = offset === 0;
      // Sur Android, le fil d'accueil enchaîne plusieurs recherches : on lui
      // épargne les sources lentes pour afficher des résultats tout de suite.
      const light = !!opts.light && isNative;
      const cacheKey = `${textKey(q)}|${limit}|${offset}|${light ? "l" : "f"}`;
      const cached = searchCache.get(cacheKey);
      if (cached && Date.now() - cached.at < SEARCH_TTL) return cached.items;

      const ytLimit = first ? Math.min(30, limit) : 0;
      const auLimit = first ? Math.min(20, limit) : 0;
      const iaLimit = first ? Math.min(12, limit) : 0;
      const htLimit = first ? Math.min(10, limit) : 0;
      const ovLimit = first ? Math.min(10, limit) : 0;
      const wmLimit = first ? Math.min(8, limit) : 0;
      const ccLimit = first ? Math.min(12, limit) : 0;
      const fmLimit = first ? Math.min(12, limit) : 0;
      const rbLimit = first ? 8 : 0;
      const liveLimit = first ? 6 : 0;

      // Sources rapides : le premier lot s'affiche sans attendre les autres.
      const core = [
        withTimeout(
          raw("/search/tracks", { q, limit, offset })
            .then((j) => (j.collection || []).map(normalizeTrack).filter(playableFull))
            .catch(() => []),
          isNative ? 6500 : 30000,
          []
        ),
        ytLimit
          ? withTimeout(ytSearch(q, ytLimit), isNative ? 5500 : 14000, [])
          : Promise.resolve([]),
        auLimit
          ? withTimeout(audiusSearch(q, auLimit), isNative ? 5000 : 9000, [])
          : Promise.resolve([]),
        iaLimit
          ? withTimeout(iaSearch(q, iaLimit), isNative ? 5500 : 12000, [])
          : Promise.resolve([]),
      ];

      // Sources longues : elles complètent la liste si elles répondent à temps.
      const extra = light
        ? []
        : [
            htLimit ? withTimeout(htSearch(q, htLimit), 6000, []) : Promise.resolve([]),
            ovLimit ? withTimeout(ovSearch(q, ovLimit), 6000, []) : Promise.resolve([]),
            wmLimit ? withTimeout(wmSearch(q, wmLimit), 6000, []) : Promise.resolve([]),
            ccLimit ? withTimeout(ccSearch(q, ccLimit), 6000, []) : Promise.resolve([]),
            fmLimit ? withTimeout(fmSearch(q, fmLimit), 6000, []) : Promise.resolve([]),
            rbLimit ? withTimeout(rbSearch(q, rbLimit), 6000, []) : Promise.resolve([]),
            liveLimit ? Promise.resolve(curatedSearch(q, liveLimit)) : Promise.resolve([]),
          ];

      // Affiche chaque source rapide dès qu'elle répond, sans attendre la
      // plus lente : la première liste apparaît souvent sous la seconde.
      const coreValues = [];
      let partialTimer = 0;
      let partialAt = 0;
      let finished = false;
      const emitPartial = () => {
        if (finished || typeof opts.onPartial !== "function" || partialTimer) return;
        partialTimer = setTimeout(() => {
          partialTimer = 0;
          if (finished) return;
          const ready = coreValues.filter((v) => Array.isArray(v) && v.length);
          if (!ready.length) return;
          const merged = mergeTracks(ready, limit);
          if (!merged.length) return;
          partialAt = Date.now();
          try {
            opts.onPartial(merged);
          } catch {}
        }, 120);
      };

      const corePromise = Promise.all(
        core.map((p, i) =>
          p.then((v) => {
            coreValues[i] = v || [];
            emitPartial();
            return coreValues[i];
          })
        )
      );
      const extraPromise = Promise.all(extra);

      const coreItems = await corePromise;
      if (extra.length && typeof opts.onPartial === "function" && !partialAt) {
        const merged = mergeTracks(coreItems, limit);
        if (merged.length) {
          partialAt = Date.now();
          try {
            opts.onPartial(merged);
          } catch {}
        }
      }
      const extraItems = await extraPromise;
      const items = mergeTracks([...coreItems, ...extraItems], limit);

      // Plus aucun partiel après la liste finale : un timer encore en vol
      // réintroduirait « Autres sources en cours… » après coup.
      finished = true;
      clearTimeout(partialTimer);
      partialTimer = 0;

      if (first) {
        searchCache.set(cacheKey, { at: Date.now(), items });
        while (searchCache.size > 40) searchCache.delete(searchCache.keys().next().value);
      }
      return items;
    },
    async searchUsers(q, limit = 30, offset = 0) {
      const j = await raw("/search/users", { q, limit, offset });
      return (j.collection || []).map(normalizeUser);
    },
    async searchPlaylists(q, limit = 30, offset = 0) {
      const j = await raw("/search/playlists", { q, limit, offset });
      return (j.collection || []).map(normalizePlaylist);
    },
    async getTrack(id) {
      if (isYtId(id)) {
        const j = await ytResolve(id);
        return ytTrack(Object.assign({}, j, { id }));
      }
      if (isAuId(id)) {
        const t = await audiusTrack(id);
        const track = normalizeAudiusTrack(t);
        if (!track) throw new Error("Titre Audius introuvable");
        return track;
      }
      if (isIaId(id)) return iaGetTrack(id);
      if (isHtId(id)) return htGetTrack(id);
      if (isOvId(id)) return ovGetTrack(id);
      if (isWmId(id)) return wmGetTrack(id);
      if (isCcId(id)) return ccGetTrack(id);
      if (isFmId(id)) return fmGetTrack(id);
      if (isRbId(id)) return rbGetTrack(id);
      if (isCuratedId(id)) return curatedTrack(id);
      return normalizeTrack(await raw("/tracks/" + id));
    },
    async getArtist(id) {
      if (isAuArtistId(id)) {
        const key = String(id).replace(/^auartist:/, "");
        if (!/^[A-Za-z0-9]{1,24}$/.test(key)) throw new Error("artiste Audius invalide");
        const [u, t] = await Promise.all([
          audiusJson("/users/" + encodeURIComponent(key)),
          audiusJson("/users/" + encodeURIComponent(key) + "/tracks", { limit: 40 }, 12000),
        ]);
        if (!u.data) throw new Error("Artiste Audius introuvable");
        return Object.assign({}, normalizeAudiusArtist(u.data), {
          tracks: (t.data || []).map(normalizeAudiusTrack).filter(playableFull),
        });
      }
      const u = await raw("/users/" + id);
      const t = await raw(`/users/${id}/tracks`, { limit: 40 });
      return Object.assign({}, normalizeUser(u), {
        tracks: (t.collection || []).map(normalizeTrack).filter(playableFull),
      });
    },
    async getPlaylist(id) {
      return normalizePlaylist(await raw("/playlists/" + id));
    },
    async related(id, opts = {}) {
      if (isRbId(id) || isCuratedId(id)) return [];
      let t = null;
      if (isYtId(id) || isAuId(id) || isIaId(id) || isHtId(id) || isOvId(id) || isWmId(id) || isCcId(id) || isFmId(id)) {
        t = await api.getTrack(id).catch(() => null);
      } else {
        t = normalizeTrack(await raw("/tracks/" + id).catch(() => null));
      }
      if (!t) return [];
      // Le genre rapproche vraiment ; le titre exact ramène des covers et la
      // même piste hébergée sur un autre fournisseur.
      const genre = genreList(t)[0] || "";
      const q = genre || String(t.artist || "").trim();
      if (!q) return [];
      const items = await api.searchTracks(q, 20, 0, opts);
      return items
        .filter((x) => x && !x.live && String(x.id) !== String(id) && !sameSong(t, x))
        .slice(0, 12);
    },
  };

  // ------------------------------------------------------------ affinité Flow
  // Le Flow ne nourrit ses rails qu'avec les titres aimés. Ces helpers
  // normalisent le texte, isolent les vrais genres et pondèrent les voisins.

  const PROVIDER_GENRES = new Set([
    "youtube",
    "soundcloud",
    "audius",
    "jamendo",
    "archive",
    "internet archive",
    "hearthis",
    "openverse",
    "wikimedia commons",
    "ccmixter",
    "fma",
    "free music archive",
    "radio",
    "somafm",
    "nts",
    "radio france",
    "radio paradise",
    "radio swiss",
    "kexp",
    "—",
  ]);

  function textKey(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function keywordStartsWord(hay, keyword) {
    const key = textKey(keyword);
    if (!key) return false;
    const safe = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp("(^|[^a-z0-9\u0400-\u04ff])" + safe).test(hay);
  }

  function genreList(t) {
    return String((t && t.genre) || "")
      .split(/\s*[,/|]\s*/)
      .map((g) => g.trim())
      .filter((g) => g && !PROVIDER_GENRES.has(textKey(g)));
  }

  function sameSong(a, b) {
    return textKey(a && a.title) === textKey(b && b.title) && textKey(a && a.artist) === textKey(b && b.artist);
  }

  function tasteScore(t, ctx) {
    let score = 0;
    const artist = textKey(t.artist);
    const genre = textKey(t.genre);
    const title = textKey(t.title);
    if (artist && ctx.artists.has(artist)) score += 6;
    for (const g of ctx.genres) {
      if (g && genre.includes(g)) score += 2;
    }
    if (ctx.mood) {
      const hay = artist + " " + genre + " " + title;
      for (const k of ctx.mood.keywords) {
        if (keywordStartsWord(hay, k)) score += 3;
      }
    }
    if (/\b(karaoke|tribute|backing track)\b/.test(title) && !ctx.artists.has(artist)) score -= 5;
    return score;
  }

  // Aucune sélection éditoriale : le Flow se construit uniquement à partir des
  // titres aimés, classés par ambiance. Hors Flow, le fil accepte les
  // recherches classiques (accueil).
  api.personalFeed = async function (seeds) {
    seeds = seeds || {};
    const queries = [...new Set((seeds.queries || []).map((q) => String(q || "").trim()).filter((q) => q.length > 1))].slice(0, 4);
    const artistIds = [...new Set((seeds.artistIds || seeds.artists || []).map((x) => String(x || "")).filter(Boolean))].slice(0, 2);
    const likes = (Array.isArray(seeds.likes) ? seeds.likes : []).filter((t) => t && t.id && !t.live);
    const genres = [...new Set((seeds.genres || []).map((g) => String(g || "").trim()).filter(Boolean))].slice(0, 4);
    const mood = seeds.mood && Array.isArray(seeds.mood.keywords) && seeds.mood.keywords.length ? seeds.mood : null;
    const exclude = new Set((seeds.exclude || []).map((x) => String(x)));
    const rails = [];

    const ctx = {
      artists: new Set(likes.map((t) => textKey(t.artist)).filter(Boolean)),
      genres: genres.map(textKey),
      mood,
    };

    const pushRail = (id, title, subtitle, items, limit = 16, strict = false) => {
      const local = new Set();
      const kept = (items || [])
        .filter((t) => {
          if (!t || !t.id || t.live) return false;
          const key = String(t.id);
          if (exclude.has(key) || local.has(key)) return false;
          local.add(key);
          return true;
        })
        .map((t) => ({ t, score: tasteScore(t, ctx) }))
        .filter((x) => !strict || x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.t);
      kept.forEach((t) => exclude.add(String(t.id)));
      if (kept.length) rails.push({ id, title, subtitle, items: kept });
    };

    // Sur Android, le fil enchaîne plusieurs recherches : chaque appel est
    // allégé (sources rapides uniquement) et tout part en parallèle au lieu
    // d'attendre chaque étape. L'ordre des rails reste identique.
    const fastFeed = isNative;
    const maxQueries = fastFeed ? 3 : 4;

    // 1. Même artiste que les likes : le voisin le plus sûr.
    // 2. Titres voisins des likes : même genre, même texture.
    // 3. Ambiance : les mots-clés de l'humeur croisés avec les styles aimés.
    // 4. Styles aimés, sans ambiance forcée. Puis recherches explicites.
    const anchors = likes.slice(0, 2);
    const derived = [];
    if (mood) {
      const words = mood.keywords.slice(0, 2);
      for (const g of genres.slice(0, 2)) {
        for (const w of words) derived.push(w + " " + g);
      }
      if (!derived.length) for (const w of words) derived.push(w + " music");
    }
    for (const g of genres) derived.push(g);
    if (!derived.length && likes.length) {
      for (const name of (seeds.artistNames || []).slice(0, 2)) derived.push(String(name));
    }
    const derivedQueries = [...new Set(derived.map((q) => q.trim()).filter((q) => q.length > 1))].slice(0, maxQueries);
    const extraQueries = queries
      .filter((q) => !derivedQueries.some((f) => textKey(f) === textKey(q)))
      .slice(0, fastFeed ? 2 : 4);

    const [artistResults, relatedResults, derivedResults, extraResults] = await Promise.all([
      Promise.allSettled(artistIds.map((id) => api.getArtist(id))),
      Promise.allSettled(anchors.map((t) => api.related(t.id, { light: fastFeed }))),
      Promise.allSettled(derivedQueries.map((q) => api.searchTracks(q, 24, 0, { light: fastFeed }))),
      Promise.allSettled(extraQueries.map((q) => api.searchTracks(q, 24, 0, { light: fastFeed }))),
    ]);

    artistResults.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      pushRail("artist-" + i, "Plus de " + (r.value.title || "cet artiste"), likes.length ? "Artiste aimé" : "Artiste écouté", r.value.tracks || []);
    });

    relatedResults.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      const a = anchors[i];
      pushRail("related-" + i, "Dans le sillage de " + (a.title || "vos likes"), a.artist || "Titres voisins", r.value || []);
    });

    const derivedValues = derivedResults.map((r) => (r.status === "fulfilled" ? r.value : []));
    const addDerived = (strict) => {
      derivedValues.forEach((items, i) => {
        pushRail(
          "derived-" + i,
          mood ? "Ambiance " + mood.label : likes.length ? "Autour de vos likes" : "Selon vos recherches",
          derivedQueries[i],
          items,
          16,
          strict
        );
      });
    };
    const beforeDerived = rails.length;
    addDerived(!!mood);
    // Aucun résultat ne porte les mots-clés : mieux vaut du proche que rien.
    if (mood && rails.length === beforeDerived) addDerived(false);

    extraResults.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      pushRail("search-" + i, "Selon vos recherches", extraQueries[i], r.value);
    });

    return { rails };
  };

  window.FLXAPI = api;
})();
