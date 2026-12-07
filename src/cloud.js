// Publishing: a snapshot of a page goes to the user's own page-review Worker on Cloudflare
// (worker/index.js), where anyone with the link can read it and comment. Comments there are
// conversations between people: nothing answers them. The local server mirrors each published
// page's threads into the local review, live, so the owner can follow and reply from localhost.
//
// ~/.page-review/cloud.json (written by `page-review cloud setup`, readable only by the user):
//   { url, key, worker, name }   Worker address, its PUBLISH_KEY, Worker name, owner's display name
// db.publications[id]: { id, siteId, page, origin, url, entry, files, bytes, createdAt, publishedAt }
//   `page` is "/" for a whole folder, or the published page; mirrored threads carry `remote: id`.
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, SITE_FILE } from "./store.js";

export const CLOUD_FILE = path.join(DATA_DIR, "cloud.json");
export const MAX_FILES = 2000;
export const MAX_BYTES = 50e6; // the Worker's limit too

export function loadCloud() {
  try {
    return JSON.parse(fs.readFileSync(CLOUD_FILE, "utf8"));
  } catch {
    return null;
  }
}

export function saveCloud(cfg) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CLOUD_FILE, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.chmodSync(CLOUD_FILE, 0o600);
}

// ── what gets uploaded ───────────────────────────────────────────────────
// A folder is published whole, minus dotfiles and node_modules. A single page takes the files it
// references (images, CSS, scripts, linked pages, and what those reference in turn) from its own
// folder, so publishing report.html never uploads the rest of a project by accident.
const SKIP = (name) => name.startsWith(".") || name === "node_modules" || name === "__review" || name === SITE_FILE;
const HTML_REFS = /\s(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi;
const SRCSET = /\ssrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const CSS_REFS = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;
const JS_REFS = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

function refsIn(file, text) {
  const ext = path.extname(file).toLowerCase();
  const out = [];
  const add = (re) => { for (const m of text.matchAll(re)) out.push(m.slice(1).find((v) => v !== undefined)); };
  if (ext === ".html" || ext === ".htm") {
    add(HTML_REFS);
    for (const m of text.matchAll(SRCSET)) for (const c of (m[1] ?? m[2]).split(",")) out.push(c.trim().split(/\s+/)[0]);
    add(CSS_REFS); // <style> blocks and style="" attributes
    add(JS_REFS); // inline modules
  } else if (ext === ".css") add(CSS_REFS);
  else if (ext === ".js" || ext === ".mjs") add(JS_REFS);
  return out.filter(Boolean);
}

// "/a/b.html" (decoded, forward slashes) for a file under root.
const urlPath = (root, abs) => "/" + path.relative(root, abs).split(path.sep).join("/");

export function collectFiles(root, page) {
  const files = new Map(); // abs -> size
  const absolute = new Set(); // root-relative references ("/x.css"): they break under /p/<id>/
  let bytes = 0;
  const add = (abs) => {
    const size = fs.statSync(abs).size;
    files.set(abs, size);
    bytes += size;
    if (files.size > MAX_FILES) throw new Error(`More than ${MAX_FILES} files to publish. Publish a smaller folder.`);
    if (bytes > MAX_BYTES) throw new Error(`More than ${MAX_BYTES / 1e6} MB to publish. Publish a smaller folder or leave out large files.`);
  };

  if (page === "/") {
    const walk = (dir) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP(d.name)) continue;
        const abs = path.join(dir, d.name);
        if (d.isDirectory()) walk(abs);
        else if (d.isFile()) add(abs);
      }
    };
    walk(root);
  } else {
    const start = path.join(root, decodeURIComponent(page));
    if (!fs.existsSync(start)) throw new Error(`no such file: ${start}`);
    const queue = [start];
    while (queue.length) {
      const abs = queue.shift();
      if (files.has(abs)) continue;
      add(abs);
      if (!/\.(html?|css|m?js)$/i.test(abs)) continue;
      for (let ref of refsIn(abs, fs.readFileSync(abs, "utf8"))) {
        ref = ref.trim().replace(/[?#].*$/, "");
        if (!ref || /^[a-z][a-z0-9+.-]*:|^\/\/|\{\{|\$\{/i.test(ref)) continue;
        if (ref.startsWith("/")) { absolute.add(ref); continue; }
        try { ref = decodeURIComponent(ref); } catch {}
        let target = path.resolve(path.dirname(abs), ref);
        if (target !== root && !target.startsWith(root + path.sep)) continue;
        if (path.relative(root, target).split(path.sep).some(SKIP)) continue;
        if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, "index.html");
        if (fs.existsSync(target) && fs.statSync(target).isFile() && !files.has(target)) queue.push(target);
      }
    }
  }
  const list = [...files].map(([abs, size]) => ({ abs, path: urlPath(root, abs), size }));
  if (!list.some((f) => /\.html?$/i.test(f.path))) throw new Error("There is no HTML page to publish here.");
  return { files: list, bytes, absolute: [...absolute] };
}

// ── talking to the Worker, and mirroring its threads ─────────────────────

export async function workerHealth(url, key) {
  const r = await fetch(`${url}/__review/health`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(8000) });
  const h = await r.json().catch(() => null);
  if (!r.ok || h?.name !== "page-review-worker") throw new Error(`${url} is not a page-review Worker (HTTP ${r.status}).`);
  return h;
}

export function createMirror({ db, saveDb, emitThread, broadcast }) {
  const sockets = new Map(); // publication id -> { ws, timer, ping, delay, stopped, failing }
  const base = (pub) => `${pub.origin}/p/${pub.id}`;

  async function request(pub, method, p, { body, form } = {}) {
    const key = loadCloud()?.key;
    const r = await fetch(base(pub) + p, {
      method,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(form ? 120000 : 20000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || `${method} ${p} -> HTTP ${r.status}`), { status: r.status });
    return data;
  }

  // The local copy of a shared thread. Nothing local answers it, so its agent state stays idle.
  function store(pub, remote) {
    const prev = db.threads[remote.id];
    if (prev && prev.remote !== pub.id) return { t: prev, changed: false }; // a local thread has this id
    const t = { ...remote, siteId: pub.siteId, remote: pub.id, agent: "idle" };
    if (prev && JSON.stringify(prev) === JSON.stringify(t)) return { t: prev, changed: false };
    db.threads[t.id] = t;
    return { t, changed: true };
  }

  function thread(pub, remote) {
    const { t, changed } = store(pub, remote);
    if (changed) saveDb(db), emitThread(t);
    return t;
  }

  function deleted(pub, id) {
    if (db.threads[id]?.remote !== pub.id) return;
    delete db.threads[id];
    saveDb(db);
    broadcast(pub.siteId, { type: "deleted", id });
  }

  function forget(pub) {
    for (const t of Object.values(db.threads)) if (t.remote === pub.id) deleted(pub, t.id);
  }

  async function sync(pub) {
    const list = await request(pub, "GET", "/__review/api/threads");
    const ids = new Set(list.map((t) => t.id));
    const gone = Object.values(db.threads).filter((t) => t.remote === pub.id && !ids.has(t.id));
    const changed = [];
    for (const r of list) {
      const prev = db.threads[r.id];
      if (prev?.remote === pub.id && prev.updatedAt > r.updatedAt) continue; // a live event was newer
      const s = store(pub, r);
      if (s.changed) changed.push(s.t);
    }
    for (const t of gone) delete db.threads[t.id];
    if (!changed.length && !gone.length) return;
    saveDb(db);
    for (const t of changed) emitThread(t);
    for (const t of gone) broadcast(pub.siteId, { type: "deleted", id: t.id });
  }

  function disconnect(id) {
    const s = sockets.get(id);
    if (!s) return;
    s.stopped = true;
    clearTimeout(s.timer);
    clearInterval(s.ping);
    try { s.ws?.close(); } catch {}
    sockets.delete(id);
  }

  function connect(pub) {
    disconnect(pub.id);
    const s = { delay: 1000, stopped: false, failing: false };
    sockets.set(pub.id, s);
    const problem = (msg) => {
      if (!s.failing) console.error(`publication ${pub.id}: ${msg}; retrying`);
      s.failing = true;
    };
    const retry = (ms = s.delay) => {
      if (s.stopped) return;
      s.timer = setTimeout(open, ms);
      s.delay = Math.min(s.delay * 2, 60000);
    };
    const open = () => {
      if (s.stopped) return;
      // Node 20 has no WebSocket: check every half minute instead of live.
      if (typeof WebSocket !== "function") return void sync(pub).then(() => (s.failing = false), (e) => problem(e.message)).finally(() => retry(30000));
      const ws = (s.ws = new WebSocket(base(pub).replace(/^http/, "ws") + "/__review/api/events"));
      ws.addEventListener("open", () => {
        s.delay = 1000;
        s.ping = setInterval(() => ws.readyState === 1 && ws.send("ping"), 30000);
        sync(pub).then(() => (s.failing = false), (e) => problem(e.message));
      });
      ws.addEventListener("message", (e) => {
        if (e.data === "pong") return;
        let ev;
        try { ev = JSON.parse(e.data); } catch { return; }
        if (ev.type === "thread") thread(pub, ev.thread);
        if (ev.type === "deleted") deleted(pub, ev.id);
      });
      ws.addEventListener("close", (e) => {
        clearInterval(s.ping);
        if (e.code === 4004) return console.error(`publication ${pub.id} was unpublished`);
        if (!s.stopped) problem(`connection closed (${e.code})`), retry();
      });
      ws.addEventListener("error", () => {}); // close follows
    };
    open();
  }

  return {
    request,
    thread,
    deleted,
    forget,
    connect,
    disconnect,
    connected: (id) => sockets.get(id)?.ws?.readyState === 1,
    connectAll() {
      if (!loadCloud()?.url) return;
      for (const pub of Object.values(db.publications || {})) connect(pub);
    },
  };
}
