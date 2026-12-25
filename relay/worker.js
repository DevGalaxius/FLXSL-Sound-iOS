// FLXSL Sound — relais public minimal pour la PWA iOS.
// Cloudflare Worker : contourne l'absence de CORS sur api-v2.soundcloud.com et
// ccMixter, et normalise YouTube via des miroirs Invidious publics.
//
// Aucune donnée privée, aucun compte, aucun contournement de DRM : seuls les
// catalogues publics et les flux clairs sont exposés.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const SC_API = "https://api-v2.soundcloud.com";
const SC_PATH = /^\/(search\/(tracks|users|playlists)|tracks\/\d+|users\/\d+(\/tracks)?|playlists\/\d+)$/;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = ["https://yt.chocolatemoo53.com", "https://invidious.f5.si"];
const CC_HOSTS = new Set(["ccmixter.org", "www.ccmixter.org"]);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,OPTIONS",
  "access-control-allow-headers": "range,content-type",
  "access-control-expose-headers": "content-length,content-range,accept-ranges",
};

let clientId = null;
let clientIdAt = 0;
let ytHost = null;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS,
      ...extra,
    },
  });
}

function fail(message, status = 502) {
  return json({ error: message }, status);
}

async function discoverClientId(force = false) {
  if (!force && clientId && Date.now() - clientIdAt < 6 * 3600_000) return clientId;
  const html = await (await fetch("https://soundcloud.com/", { headers: { "user-agent": UA } })).text();
  const scripts = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  for (const src of scripts.slice(0, 40)) {
    try {
      const js = await (await fetch(src, { headers: { "user-agent": UA } })).text();
      const m = js.match(/client_id:"([A-Za-z0-9]{20,})"/) || js.match(/client_id="([A-Za-z0-9]{20,})"/);
      if (m) {
        clientId = m[1];
        clientIdAt = Date.now();
        return clientId;
      }
    } catch {}
  }
  throw new Error("client_id SoundCloud introuvable");
}

async function scApi(path, params, retried = false) {
  if (!SC_PATH.test(path)) throw new Error("chemin SoundCloud refusé");
  const id = await discoverClientId(retried);
  const url = new URL(SC_API + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  url.searchParams.set("client_id", id);
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" } });
  if ((res.status === 401 || res.status === 403) && !retried) return scApi(path, params, true);
  if (!res.ok) throw new Error("API SoundCloud " + res.status);
  return res.json();
}

async function scResolve(id) {
  const track = await scApi("/tracks/" + id, {});
  const transcodings = (track.media && track.media.transcodings) || [];
  const clear = (x) => {
    const p = x && x.format && x.format.protocol;
    return p === "hls" || p === "progressive";
  };
  const hlsTr = transcodings.find((x) => x.format && x.format.protocol === "hls");
  const progTr = transcodings.find((x) => x.format && x.format.protocol === "progressive");
  const cid = await discoverClientId();

  const resolve = async (tr) => {
    if (!tr || !tr.url) return null;
    try {
      const u =
        tr.url +
        "?client_id=" +
        cid +
        "&track_authorization=" +
        encodeURIComponent(track.track_authorization || "");
      const r = await fetch(u, { headers: { "user-agent": UA } });
      if (!r.ok) return null;
      const j = await r.json();
      return j.url || null;
    } catch {
      return null;
    }
  };

  const [hls, progressive] = await Promise.all([resolve(hlsTr), resolve(progTr)]);
  return {
    id,
    hls,
    progressive,
    preview: track.policy === "SNIP",
    encrypted: !hls && !progressive && transcodings.length > 0 && !transcodings.some(clear),
  };
}

async function ytJson(host, url) {
  const r = await fetch(host + url, { headers: { "user-agent": UA, accept: "application/json" } });
  if (!r.ok) throw new Error("Invidious " + r.status);
  return r.json();
}

async function ytTry(fn) {
  const hosts = ytHost ? [ytHost, ...YT_HOSTS.filter((h) => h !== ytHost)] : YT_HOSTS;
  let last = null;
  for (const host of hosts) {
    try {
      const out = await fn(host);
      ytHost = host;
      return out;
    } catch (e) {
      last = e;
    }
  }
  throw last || new Error("miroir YouTube indisponible");
}

function ytEntry(v) {
  const id = String(v.videoId || v.id || "").replace(/^yt:/, "");
  if (!YT_ID.test(id)) return null;
  const duration = Math.round(Number(v.lengthSeconds || 0));
  return {
    id: "yt:" + id,
    ytId: id,
    source: "youtube",
    title: String(v.title || "Sans titre").slice(0, 200),
    artist: String(v.author || v.uploader || "YouTube").replace(/\s+-\s+Topic$/i, "").slice(0, 120),
    artwork: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration,
    genre: "YouTube",
    full: true,
  };
}

async function ytSearch(q, limit) {
  const data = await ytTry((host) =>
    ytJson(host, "/api/v1/search?q=" + encodeURIComponent(q) + "&type=video&page=1")
  );
  return (data || []).map(ytEntry).filter(Boolean).slice(0, limit);
}

async function ytResolve(id) {
  const got = await ytTry(async (host) => {
    const data = await ytJson(host, `/api/v1/videos/${id}?local=true`);
    return { host, data };
  });
  const data = got.data;
  const audio = (data.adaptiveFormats || data.audioFormats || []).filter((f) =>
    /^audio\//.test(String(f.type || f.mimeType || ""))
  );
  if (!audio.length) throw new Error("aucun flux audio YouTube");
  const mp4 = audio.filter((f) => /audio\/mp4/.test(String(f.type || f.mimeType)));
  const pool = mp4.length ? mp4 : audio;
  pool.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  const best = pool[0];
  let url = String(best.url || "");
  if (/^\//.test(url)) url = got.host + url;
  if (!/^https?:/.test(url)) throw new Error("flux YouTube invalide");
  return {
    id: "yt:" + id,
    progressive: url,
    hls: null,
    mime: /audio\/mp4/.test(String(best.type || best.mimeType)) ? "audio/mp4" : "audio/webm",
    full: true,
    preview: false,
    title: data.title || "",
    artist: String(data.author || "").replace(/\s+-\s+Topic$/i, ""),
    duration: Math.round(Number(data.lengthSeconds || 0)),
  };
}

async function ccAudio(request, target) {
  const u = new URL(target);
  if (!CC_HOSTS.has(u.hostname) || !u.pathname.startsWith("/content/")) {
    return fail("flux ccMixter refusé", 400);
  }
  const headers = { "user-agent": UA, accept: "*/*", referer: "https://ccmixter.org/" };
  const range = request.headers.get("range");
  if (range) headers.range = range;
  const upstream = await fetch(target, { headers, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 206) {
    return fail("flux ccMixter indisponible " + upstream.status, 502);
  }
  const out = new Headers(CORS);
  for (const h of ["content-type", "content-length", "accept-ranges", "content-range"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

async function proxyJson(target) {
  const u = new URL(target);
  if (!CC_HOSTS.has(u.hostname)) throw new Error("domaine refusé");
  const r = await fetch(target, {
    headers: { "user-agent": UA, accept: "application/json, text/plain, */*" },
    redirect: "follow",
  });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const text = await r.text();
  if (!text.trim()) {
    const x = r.headers.get("x-json");
    if (!x) throw new Error("réponse vide");
    return new Response(x, {
      headers: { "content-type": "application/json; charset=utf-8", ...CORS, "cache-control": "no-store" },
    });
  }
  return new Response(text, {
    headers: { "content-type": "application/json; charset=utf-8", ...CORS, "cache-control": "no-store" },
  });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return fail("méthode refusée", 405);
    }

    const url = new URL(request.url);
    // La PWA appelle /api/... (apiUrl ajoute la base du relais) ; on accepte
    // aussi les routes nues /sc, /resolve, /proxy, /cc/audio, /yt/... .
    let pathname = url.pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) pathname = pathname.slice(4) || "/";
    if (pathname === "/" || pathname === "/health") {
      return json({
        ok: true,
        app: "FLXSL Sound",
        service: "relais iOS",
        version: "1.5.4-ios",
        routes: ["/sc", "/resolve", "/proxy", "/cc/audio", "/yt/search", "/yt/resolve"],
      });
    }

    try {
      if (pathname === "/sc") {
        const path = url.searchParams.get("path") || "";
        const params = {};
        for (const [k, v] of url.searchParams) if (k !== "path") params[k] = v;
        return json(await scApi(path, params));
      }

      if (pathname === "/resolve") {
        const id = Number(url.searchParams.get("id"));
        if (!id) return fail("id manquant", 400);
        return json(await scResolve(id));
      }

      if (pathname === "/proxy") {
        const target = url.searchParams.get("url") || "";
        return await proxyJson(target);
      }

      if (pathname === "/cc/audio") {
        return await ccAudio(request, url.searchParams.get("url") || "");
      }

      if (pathname === "/yt/search") {
        const q = String(url.searchParams.get("q") || "").trim();
        const limit = Math.min(30, Math.max(1, Number(url.searchParams.get("limit")) || 15));
        if (!q) return fail("recherche vide", 400);
        return json({ items: await ytSearch(q, limit) });
      }

      if (pathname === "/yt/resolve") {
        const id = String(url.searchParams.get("id") || "");
        if (!YT_ID.test(id)) return fail("identifiant YouTube invalide", 400);
        return json(await ytResolve(id));
      }

      return fail("route inconnue", 404);
    } catch (e) {
      return fail(e && e.message ? e.message : "erreur relais");
    }
  },
};
