// Téléchargements hors ligne. Les segments HLS sont stockés dans IndexedDB
// puis relus par un loader hls.js local : aucune requête réseau en lecture.
(function () {
  const DB_NAME = "flxsl-offline";
  const DB_VERSION = 1;
  const MAX_BYTES = 220 * 1024 * 1024;
  const PARALLEL = 3;

  const ids = new Set();
  const active = new Map();
  let dbPromise = null;

  // Les identifiants SoundCloud sont numériques, ceux de YouTube sont des
  // chaînes "yt:...". On conserve le type d'origine pour IndexedDB.
  function normalizeId(id) {
    const s = String(id);
    return /^\d+$/.test(s) ? Number(s) : s;
  }

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("tracks")) db.createObjectStore("tracks", { keyPath: "id" });
        if (!db.objectStoreNames.contains("files")) {
          const files = db.createObjectStore("files", { keyPath: ["trackId", "url"] });
          files.createIndex("trackId", "trackId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB indisponible"));
    });
    return dbPromise;
  }

  function tx(db, stores, mode) {
    return db.transaction(stores, mode);
  }

  function reqAsPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function store(db, name, mode) {
    return tx(db, [name], mode || "readonly").objectStore(name);
  }

  async function getTrack(id) {
    const db = await openDb();
    return reqAsPromise(store(db, "tracks").get(normalizeId(id)));
  }

  async function getFiles(id) {
    const db = await openDb();
    const index = store(db, "files").index("trackId");
    const key = normalizeId(id);
    return reqAsPromise(index.getAll(IDBKeyRange.only(key)));
  }

  async function delTrack(id) {
    const db = await openDb();
    const files = await getFiles(id);
    await new Promise((resolve, reject) => {
      const t = tx(db, ["tracks", "files"], "readwrite");
      const ft = t.objectStore("files");
      for (const f of files) ft.delete([f.trackId, f.url]);
      t.objectStore("tracks").delete(normalizeId(id));
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error("suppression interrompue"));
    });
    ids.delete(normalizeId(id));
  }

  async function fetchBuffer(url, withType = false) {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Certains CDN (Jamendo) refusent Cache-Control: no-cache. Le cache
        // HTTP ne gêne pas un téléchargement complet : on laisse le navigateur
        // choisir, sinon le fichier échoue uniquement sur Android.
        const res = await fetch(url, { credentials: "omit" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const type = res.headers.get("content-type") || "";
        const data = await res.arrayBuffer();
        return withType ? { data, type } : data;
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw last || new Error("téléchargement échoué");
  }

  function pickVariant(masterText, baseUrl) {
    const lines = masterText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
      let uri = "";
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith("#")) {
          uri = lines[j];
          break;
        }
      }
      if (!uri) continue;
      const bandwidth = Number((line.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
      const codecs = (line.match(/CODECS="([^"]+)"/) || [])[1] || "";
      variants.push({ url: new URL(uri, baseUrl).href, bandwidth, codecs });
    }
    if (!variants.length) return null;
    const aac = variants.filter((v) => /mp4a|aac/i.test(v.codecs));
    const pool = aac.length ? aac : variants;
    pool.sort((a, b) => b.bandwidth - a.bandwidth);
    return pool[0];
  }

  function parseMedia(text, baseUrl) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const urls = [];
    let initUrl = null;
    for (const line of lines) {
      if (line.startsWith("#EXT-X-MAP")) {
        const m = line.match(/URI="([^"]+)"/);
        if (m) initUrl = new URL(m[1], baseUrl).href;
        continue;
      }
      if (line.startsWith("#")) continue;
      urls.push(new URL(line, baseUrl).href);
    }
    return { initUrl, urls };
  }

  async function resolveHls(stream) {
    const first = await fetch(stream.hls).then((r) => {
      if (!r.ok) throw new Error("playlist HTTP " + r.status);
      return r.text();
    });
    let mediaText = first;
    let mediaUrl = stream.hls;
    if (first.includes("#EXT-X-STREAM-INF")) {
      const variant = pickVariant(first, stream.hls);
      if (!variant) throw new Error("variante HLS introuvable");
      mediaUrl = variant.url;
      mediaText = await fetch(mediaUrl).then((r) => {
        if (!r.ok) throw new Error("playlist HTTP " + r.status);
        return r.text();
      });
    }
    const media = parseMedia(mediaText, mediaUrl);
    if (!media.urls.length) throw new Error("flux HLS vide");
    if (media.urls.length > 4000) throw new Error("flux HLS trop long");
    return { mediaUrl, mediaText, initUrl: media.initUrl, segmentUrls: media.urls };
  }

  async function download(track, onProgress) {
    const id = normalizeId(track.id);
    if (ids.has(id)) return { already: true };
    if (active.has(id)) return active.get(id);

    const job = (async () => {
      let stream = await window.FLXAPI.resolvePlayable(track);
      let meta;
      let parts = [];

      if (stream.preview) throw new Error("extrait de 30 s");
      if (stream.hls) {
        let hlsInfo;
        try {
          hlsInfo = await resolveHls(stream);
        } catch (e) {
          // Les URL signées expirent : on redemande un flux frais une fois.
          stream = await window.FLXAPI.resolvePlayable(track, true);
          if (!stream.hls) throw e;
          hlsInfo = await resolveHls(stream);
        }
        const all = [];
        if (hlsInfo.initUrl) all.push({ url: hlsInfo.initUrl, kind: "init" });
        hlsInfo.segmentUrls.forEach((url, i) => all.push({ url, kind: "segment", order: i }));
        const totalCount = all.length;
        let loaded = 0;
        let bytes = 0;
        let next = 0;
        let done = 0;

        const worker = async () => {
          while (next < all.length) {
            const i = next++;
            const item = all[i];
            const data = await fetchBuffer(item.url);
            bytes += data.byteLength;
            if (bytes > MAX_BYTES) throw new Error("morceau trop volumineux");
            parts.push({ url: item.url, kind: item.kind, data });
            loaded++;
            done++;
            if (onProgress) {
              onProgress({ loaded: done, total: totalCount, bytes, phase: "audio" });
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(PARALLEL, all.length) }, worker));

        meta = {
          id,
          track,
          kind: "hls",
          mediaUrl: hlsInfo.mediaUrl,
          mediaText: hlsInfo.mediaText,
          initUrl: hlsInfo.initUrl,
          segmentCount: hlsInfo.segmentUrls.length,
          bytes,
          createdAt: Date.now(),
        };
      } else if (stream.progressive) {
        if (onProgress) onProgress({ loaded: 0, total: 1, bytes: 0, phase: "audio" });
        const got = await fetchBuffer(stream.progressive, true);
        const data = got.data;
        if (data.byteLength > MAX_BYTES) throw new Error("morceau trop volumineux");
        parts = [{ url: stream.progressive, kind: "file", data }];
        meta = {
          id,
          track,
          kind: "file",
          fileUrl: stream.progressive,
          mime: got.type || stream.mime || "audio/mpeg",
          bytes: data.byteLength,
          createdAt: Date.now(),
        };
        if (onProgress) onProgress({ loaded: 1, total: 1, bytes: data.byteLength, phase: "audio" });
      } else {
        throw new Error("aucun flux téléchargeable");
      }

      const db = await openDb();
      await new Promise((resolve, reject) => {
        const t = tx(db, ["tracks", "files"], "readwrite");
        const ft = t.objectStore("files");
        for (const p of parts) {
          ft.put({ trackId: id, url: p.url, kind: p.kind, data: p.data });
        }
        t.objectStore("tracks").put(meta);
        t.oncomplete = resolve;
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error("écriture interrompue"));
      });
      ids.add(id);
      try {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      } catch {}
      return meta;
    })();

    active.set(id, job);
    try {
      return await job;
    } finally {
      active.delete(id);
    }
  }

  async function open(id) {
    const meta = await getTrack(id);
    if (!meta) return null;
    const files = await getFiles(id);
    if (!files.length) return null;

    const blobUrls = [];
    const makeBlobUrl = (data, type) => {
      const url = URL.createObjectURL(new Blob([data], { type }));
      blobUrls.push(url);
      return url;
    };

    if (meta.kind === "file") {
      const data = files.find((f) => f.kind === "file");
      if (!data) return null;
      return {
        meta,
        blob: new Blob([data.data], { type: meta.mime || "audio/mpeg" }),
        blobUrls,
      };
    }

    // Les URL signées du CDN expirent : la playlist et chaque segment sont
    // réécrits vers des Blob URL locales, lues par le loader hls.js standard.
    const local = new Map();
    for (const f of files) {
      if (f.kind === "init" || f.kind === "segment") {
        local.set(f.url, makeBlobUrl(f.data, "video/mp4"));
      }
    }
    let text = meta.mediaText || "";
    for (const [remote, blob] of local) text = text.split(remote).join(blob);
    if (!text || !local.size) return null;
    const playUrl = makeBlobUrl(text, "application/vnd.apple.mpegurl");

    return { meta, playUrl, blobUrls, blob: null };
  }

  async function list() {
    const db = await openDb();
    const rows = await reqAsPromise(store(db, "tracks").getAll());
    return rows.sort((a, b) => b.createdAt - a.createdAt);
  }

  async function init() {
    try {
      const db = await openDb();
      const keys = await reqAsPromise(store(db, "tracks").getAllKeys());
      for (const k of keys) ids.add(normalizeId(k));
    } catch (e) {
      console.warn("offline", e);
    }
    return ids;
  }

  async function estimate() {
    try {
      if (!navigator.storage || !navigator.storage.estimate) return null;
      const e = await navigator.storage.estimate();
      return { usage: e.usage || 0, quota: e.quota || 0 };
    } catch {
      return null;
    }
  }

  window.FLXDL = {
    ids,
    active,
    download,
    open,
    list,
    init,
    del: delTrack,
    get: getTrack,
    estimate,
    has(id) {
      return ids.has(normalizeId(id));
    },
  };
})();
