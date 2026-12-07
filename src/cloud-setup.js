// `page-review cloud setup`: deploy the publishing Worker (worker/) to the user's own Cloudflare
// account with wrangler, or connect to one already deployed, and save cloud.json.
import spawn from "cross-spawn";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DATA_DIR } from "./store.js";
import { PACKAGE_ROOT } from "./package.js";
import { loadCloud, saveCloud, workerHealth } from "./cloud.js";

const WRANGLER = ["--yes", "wrangler@4"];

// Runs wrangler and returns its output. `input` is written to stdin. `interactive` hands it the
// terminal so it can ask questions (sign-in, registering a workers.dev subdomain): wrangler answers
// those itself when its output is piped, so nothing is captured then.
function wrangler(cwd, args, { input, quiet = false, interactive = false, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", [...WRANGLER, ...args], { cwd, env: { ...process.env, ...env }, stdio: interactive ? "inherit" : [input === undefined ? "inherit" : "pipe", "pipe", "pipe"] });
    let out = "";
    if (!interactive) {
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (c) => {
          out += c;
          if (!quiet) process.stdout.write(c);
        });
      }
    }
    if (input !== undefined) child.stdin.end(input);
    child.on("error", (e) => reject(new Error(`Could not run wrangler through npx: ${e.message}`)));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(Object.assign(new Error(`wrangler ${args[0]} failed (exit ${code}).`), { out }))));
  });
}

function defaultName() {
  const git = spawn.sync("git", ["config", "--get", "user.name"], { encoding: "utf8" });
  return git.stdout?.trim() || os.userInfo().username;
}

async function waitForWorker(url, key, tries = 30) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const h = await workerHealth(url, key);
      if (h.owner) return h;
      last = new Error(h.ready ? "The Worker does not accept this key." : "The Worker has no PUBLISH_KEY yet.");
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 2000)); // a new workers.dev address can take a moment
  }
  throw last;
}

export async function cloudSetup(o) {
  const prev = loadCloud() || {};
  const name = (o.as || prev.name || defaultName()).slice(0, 40);

  if (o.key) {
    if (!o.url) throw new Error("--key needs --url, the address of the Worker it belongs to.");
    const url = o.url.replace(/\/+$/, "");
    await waitForWorker(url, o.key, 2);
    saveCloud({ ...prev, url, key: o.key, name });
    return console.log(`\nConnected to ${url}\nYou appear as "${name}" on published pages.\nPublish a page: page-review publish ./report.html\n`);
  }

  const worker = o.worker || prev.worker || "page-review";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker)) throw new Error("A Worker name uses lowercase letters, digits and dashes.");
  const dir = path.join(DATA_DIR, "worker");
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(PACKAGE_ROOT, "worker/index.js"), path.join(dir, "index.js"));
  const config = fs.readFileSync(path.join(PACKAGE_ROOT, "worker/wrangler.jsonc"), "utf8").replace('"name": "page-review"', `"name": ${JSON.stringify(worker)}`);
  fs.writeFileSync(path.join(dir, "wrangler.jsonc"), config);

  console.log(`\nDeploying the "${worker}" Worker to your Cloudflare account with wrangler.\nPublished pages, and the comments on them, are stored there.\n`);
  if (!process.env.CLOUDFLARE_API_TOKEN && /not authenticated/i.test(await wrangler(dir, ["whoami"], { quiet: true }).catch((e) => e.out || ""))) {
    if (!process.stdin.isTTY) throw new Error("Sign in to Cloudflare first (npx wrangler login), or set CLOUDFLARE_API_TOKEN.");
    await wrangler(dir, ["login"], { interactive: true });
  }
  // The address comes from wrangler's machine-readable output file, as the terminal is its own.
  const report = path.join(dir, "deploy-output.ndjson");
  fs.rmSync(report, { force: true });
  await wrangler(dir, ["deploy"], { interactive: process.stdin.isTTY, env: { WRANGLER_OUTPUT_FILE_PATH: report } });
  const targets = fs.existsSync(report)
    ? fs.readFileSync(report, "utf8").split("\n").flatMap((line) => { try { const e = JSON.parse(line); return e.type === "deploy" ? e.targets || [] : []; } catch { return []; } })
    : [];
  const url = (o.url || targets.find((t) => /\.workers\.dev/.test(t)) || targets[0] || "").replace(/\/+$/, "");
  // Keep the key when redeploying the same Worker, so existing publications stay yours to manage.
  const key = prev.worker === worker && prev.key ? prev.key : crypto.randomBytes(32).toString("base64url");
  console.log("\nStoring the publishing key as a Worker secret…");
  await wrangler(dir, ["secret", "put", "PUBLISH_KEY"], { input: key, quiet: true });
  saveCloud({ ...prev, url, key, worker, name });
  if (!url) throw new Error("Deployed, but wrangler printed no workers.dev address. Rerun with the Worker's address: page-review cloud setup --url https://…");
  console.log(`Waiting for ${url} …`);
  try {
    await waitForWorker(url, key);
  } catch (e) {
    // A new workers.dev subdomain can take a few minutes to appear in DNS. Everything is saved.
    if (e.message !== "fetch failed" && e.name !== "TimeoutError") throw e;
    return console.log(`\nDeployed and saved, but ${url} does not answer yet: a new workers.dev address can take a few minutes.\nCheck with: page-review cloud   (then publish with: page-review publish ./report.html)\n`);
  }
  console.log(`\nPublishing is ready: ${url}\nYou appear as "${name}" on published pages (change with --as).\nPublish a page: page-review publish ./report.html\n`);
}
