// page-review publishing Worker, deployed to the user's own Cloudflare account by
// `page-review cloud setup`.
//
// - /p/<id>/…  one published page (a snapshot of an HTML file or folder). Anyone with the link can
//   read it and comment; comments are only stored and shared, nothing answers them.
// - Each publication is one Durable Object: its files, its threads and its live WebSockets.
// - The publisher holds PUBLISH_KEY (a Worker secret). It is needed to publish, unpublish, delete
//   threads, and to post as the owner or as an agent (the local page-review server does both).
import { DurableObject } from "cloudflare:workers";

const API_VERSION = 1;
const CHUNK = 1 << 20; // SQLite rows hold up to 2 MB
const LIMITS = { bytes: 50e6, text: 10000, name: 40, anchor: 8000, threads: 500, messages: 300 };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const text = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const fail = (status, error) => json({ error }, status);
const newId = (prefix) => `${prefix}_${[...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const now = () => new Date().toISOString();
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function isOwner(request, env) {
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.PUBLISH_KEY || !given) return false;
  const digest = (s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([digest(given), digest(env.PUBLISH_KEY)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

// Unlisted links must not leak through search engines or the Referer of outgoing links.
function guard(res) {
  const r = new Response(res.body, res);
  r.headers.set("x-robots-tag", "noindex, nofollow");
  r.headers.set("referrer-policy", "no-referrer");
  return r;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__review/health") {
      return json({ name: "page-review-worker", api: API_VERSION, ready: Boolean(env.PUBLISH_KEY), owner: await isOwner(request, env) });
    }
    const m = url.pathname.match(/^\/p\/([A-Za-z0-9_-]{16,64})(\/.*)?$/);
    if (!m) return guard(text("Nothing here. Published pages live under /p/<id>/.", 404));
    if (!m[2]) return Response.redirect(`${url.origin}/p/${m[1]}/${url.search}`, 301);
    return guard(await env.REVIEWS.get(env.REVIEWS.idFromName(m[1])).fetch(request));
  },
};

// Thread: { id, page, anchor, status: "open"|"resolved", messages, createdAt, updatedAt }
// Message: { id, author: "user"|"agent", name, visitor?, owner?, text, at }. `visitor` is a random
// per-browser id so a browser can tell its own messages; `owner` is set only with PUBLISH_KEY.
export class Review extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.init();
    // Keepalive pings are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  init() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS files (path TEXT, part INTEGER, type TEXT, data BLOB, PRIMARY KEY (path, part));
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, page TEXT, created TEXT, json TEXT);`);
  }

  meta(k) {
    return this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
  }

  setMeta(k, v) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, String(v));
  }

  thread(id) {
    const row = this.sql.exec("SELECT json FROM threads WHERE id = ?", id).toArray()[0];
    return row ? JSON.parse(row.json) : null;
  }

  saveThread(t) {
    this.sql.exec("INSERT INTO threads (id, page, created, json) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json", t.id, t.page, t.createdAt, JSON.stringify(t));
    this.broadcast({ type: "thread", thread: t });
    return t;
  }

  broadcast(event) {
    const data = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const [, id, rest] = url.pathname.match(/^\/p\/([^/]+)(\/.*)$/);
    const base = `/p/${id}`;
    const owner = await isOwner(request, this.env);

    if (rest === "/__review/publish") {
      if (!this.env.PUBLISH_KEY) return fail(503, "This Worker has no PUBLISH_KEY secret yet. Run: page-review cloud setup");
      if (!owner) return fail(403, "Publishing needs this Worker's PUBLISH_KEY.");
      if (request.method === "PUT") return this.publish(request);
      if (request.method === "DELETE") return this.unpublish();
      return fail(405, "Use PUT or DELETE.");
    }
    if (!this.meta("version")) return text("This page is not published, or it was unpublished.", 404);
    if (rest.startsWith("/__review/api/")) return this.api(request, url, rest.slice("/__review/api/".length).split("/").filter(Boolean), owner);
    return this.serve(request, decodeURIComponent(rest), base, id);
  }

  // multipart: `manifest` = JSON { title, entry, files: [{ path, type }] }, files as f0, f1, …
  // A republish replaces every file at once and keeps the threads.
  async publish(request) {
    const form = await request.formData();
    const manifest = JSON.parse(form.get("manifest") || "{}");
    const files = manifest.files || [];
    const blobs = await Promise.all(files.map((_, i) => form.get(`f${i}`)?.arrayBuffer()));
    if (!files.length || blobs.some((b) => !b)) return fail(400, "manifest and files do not match");
    if (blobs.reduce((n, b) => n + b.byteLength, 0) > LIMITS.bytes) return fail(413, `A publication is limited to ${LIMITS.bytes / 1e6} MB.`);
    const version = Date.now().toString(36);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM files");
      files.forEach((f, i) => {
        const buf = blobs[i];
        const parts = Math.max(1, Math.ceil(buf.byteLength / CHUNK));
        for (let p = 0; p < parts; p++) this.sql.exec("INSERT INTO files (path, part, type, data) VALUES (?, ?, ?, ?)", f.path, p, f.type || "application/octet-stream", buf.slice(p * CHUNK, (p + 1) * CHUNK));
      });
      if (!this.meta("published")) this.setMeta("published", now());
      this.setMeta("updated", now());
      this.setMeta("version", version);
      this.setMeta("entry", manifest.entry || "/index.html");
      this.setMeta("title", clean(manifest.title, 200));
    });
    this.broadcast({ type: "reload", all: true });
    return json({ ok: true, version, files: files.length });
  }

  async unpublish() {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(4004, "unpublished"); } catch {}
    }
    await this.ctx.storage.deleteAll();
    this.init();
    return json({ ok: true });
  }

  serve(request, path, base, id) {
    if (path.endsWith("/")) path += "index.html";
    let rows = this.sql.exec("SELECT type, data FROM files WHERE path = ? ORDER BY part", path).toArray();
    if (!rows.length) {
      const entry = this.meta("entry");
      if (path === "/index.html" && entry !== path) return Response.redirect(new URL(base + entry, request.url).toString(), 302);
      if (this.sql.exec("SELECT 1 FROM files WHERE path = ?", path + "/index.html").toArray().length) return Response.redirect(new URL(base + path + "/", request.url).toString(), 302);
      return text(`Not found: ${path}`, 404);
    }
    const etag = `"${this.meta("version")}"`;
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { etag } });
    const type = rows[0].type;
    const headers = { "content-type": type, etag, "cache-control": "no-cache" };
    const bytes = new Uint8Array(rows.reduce((n, r) => n + r.data.byteLength, 0));
    let at = 0;
    for (const r of rows) bytes.set(new Uint8Array(r.data), at), (at += r.data.byteLength);
    if (!type.startsWith("text/html")) return new Response(bytes, { headers });
    const tag = `<script src="${base}/__review/client.js?v=${this.meta("version")}" data-site="${id}" data-kind="dir" data-mode="hosted" data-base="${base}" defer></script>`;
    const html = new TextDecoder().decode(bytes);
    return new Response(/<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${tag}</body>`) : html + tag, { headers });
  }

  async api(request, url, parts, owner) {
    const method = request.method;
    if (parts[0] === "events") {
      if (request.headers.get("upgrade") !== "websocket") return fail(426, "Expected a WebSocket");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (parts[0] === "info" && method === "GET") {
      return json({ title: this.meta("title"), entry: this.meta("entry"), published: this.meta("published"), updated: this.meta("updated"), version: this.meta("version") });
    }
    if (parts[0] !== "threads") return fail(404, "not found");

    const body = method === "POST" ? await request.json().catch(() => null) : null;
    if (method === "POST" && !body) return fail(400, "JSON body required");
    const id = parts[1];
    if (method === "GET" && !id) {
      const page = url.searchParams.get("page");
      const rows = page ? this.sql.exec("SELECT json FROM threads WHERE page = ? ORDER BY created", page) : this.sql.exec("SELECT json FROM threads ORDER BY created");
      return json(rows.toArray().map((r) => JSON.parse(r.json)));
    }
    if (method === "POST" && !id) {
      const msg = this.message(body, owner);
      if (msg.error) return fail(400, msg.error);
      const page = clean(body.page, 600);
      if (!page.startsWith("/")) return fail(400, "page is required");
      if (this.sql.exec("SELECT count(*) AS n FROM threads").one().n >= LIMITS.threads) return fail(429, "This page has too many threads.");
      const anchor = this.anchor(body.anchor);
      if (anchor?.error) return fail(400, anchor.error);
      return json(this.saveThread({ id: newId("t"), page, anchor, status: "open", messages: [msg], createdAt: now(), updatedAt: now() }));
    }

    const t = id && this.thread(id);
    if (!t) return fail(404, "no such thread");
    if (method === "GET" && !parts[2]) return json(t);
    if (method === "POST" && parts[2] === "messages") {
      const msg = this.message(body, owner);
      if (msg.error) return fail(400, msg.error);
      if (t.messages.length >= LIMITS.messages) return fail(429, "This thread is full. Start a new one.");
      t.messages.push(msg);
      if (msg.author === "user") t.status = "open";
      t.updatedAt = now();
      return json(this.saveThread(t));
    }
    if (method === "POST" && parts[2] === "status") {
      t.status = body.status === "resolved" ? "resolved" : "open";
      t.updatedAt = now();
      return json(this.saveThread(t));
    }
    if (method === "POST" && parts[2] === "anchor") {
      const anchor = this.anchor(body.anchor);
      if (!anchor || anchor.error) return fail(400, anchor?.error || "anchor is required");
      t.anchor = anchor;
      return json(this.saveThread(t));
    }
    if (method === "DELETE" && !parts[2]) {
      if (!owner) return fail(403, "Only the publisher can delete threads.");
      this.sql.exec("DELETE FROM threads WHERE id = ?", id);
      this.broadcast({ type: "deleted", id });
      return json({ ok: true });
    }
    return fail(404, "not found");
  }

  // Visitors always post as people. Only the key holder posts as the owner, or as an agent.
  message(b, owner) {
    const txt = clean(b.text, LIMITS.text);
    if (!txt) return { error: "text is required" };
    const agent = owner && b.author === "agent";
    return {
      id: newId("m"),
      author: agent ? "agent" : "user",
      name: clean(b.name, LIMITS.name) || (agent ? "Agent" : "Guest"),
      ...(!agent && clean(b.visitor, 40) ? { visitor: clean(b.visitor, 40) } : {}),
      ...(owner && !agent && b.owner ? { owner: true } : {}),
      text: txt,
      at: now(),
    };
  }

  anchor(a) {
    if (a == null) return null;
    if (typeof a !== "object" || JSON.stringify(a).length > LIMITS.anchor) return { error: "anchor is too large" };
    return { ...a, kind: a.kind === "element" ? "element" : "text" };
  }

  webSocketMessage() {}

  webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch {}
  }
}
