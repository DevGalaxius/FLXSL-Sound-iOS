const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

async function probe(url, headers = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json", ...headers }, signal: ctl.signal });
    const txt = await r.text();
    return { status: r.status, ct: r.headers.get("content-type"), body: txt.slice(0, 140).replace(/\s+/g, " ") };
  } catch (e) {
    return { error: e.name + " " + e.message };
  } finally {
    clearTimeout(t);
  }
}

export default {
  async fetch(request) {
    const u = new URL(request.url);
    const id = u.searchParams.get("id") || "_jH2oTNRe7g";
    const host = u.searchParams.get("host") || "https://yt.chocolatemoo53.com";
    const out = {
      search: await probe(host + "/api/v1/search?q=lofi&type=video&page=1"),
      videosLocal: await probe(host + `/api/v1/videos/${id}?local=true`),
      videosPlain: await probe(host + `/api/v1/videos/${id}`),
      videosNoAccept: await probe(host + `/api/v1/videos/${id}?local=true`, { accept: "*/*" }),
      latest: await probe(host + `/latest_version?id=${id}&itag=140`),
    };
    return new Response(JSON.stringify(out, null, 1), { headers: { "content-type": "application/json" } });
  },
};
