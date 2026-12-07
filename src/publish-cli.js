// `page-review publish`: publish a file or folder, or pick one of the sites page-review already
// knows (the ones `page-review status` lists), interactively or with --site/--page/--folder.
import * as p from "@clack/prompts";
import pc from "picocolors";
import fs from "node:fs";
import path from "node:path";
import { api, localTarget } from "./control.js";

const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
// "report.html", "/My report.html" or "/My%20report.html" -> "/My%20report.html", as thread pages are kept.
const pagePath = (s) => "/" + s.replace(/^\/+/, "").split("/").map((seg) => encodeURIComponent(decode(seg))).join("/");

// Sites that can be published (served folders that still exist), each with the pages worth
// offering: the ones opened or commented on, then the other HTML files at the folder's top level.
async function candidates() {
  const [status, pubs] = await Promise.all([api("GET", "/status"), api("GET", "/publications")]);
  const sites = status.sites.filter((s) => !/^https?:/.test(s.source) && fs.existsSync(s.source)).map((s) => {
    let top = [];
    try { top = fs.readdirSync(s.source).filter((f) => /\.html?$/i.test(f) && !f.startsWith(".")).sort().map((f) => pagePath(f)); } catch {}
    const pages = [...new Set([...s.pages.map((pg) => pg.path), ...top])].filter((pg) => fs.existsSync(path.join(s.source, decode(pg)))).slice(0, 30);
    return { ...s, pages, published: pubs.filter((pub) => pub.siteId === s.id) };
  });
  return { sites, devServers: status.sites.filter((s) => /^https?:/.test(s.source)) };
}

const pubFor = (site, page) => site.published.find((pub) => pub.page === page);
const pubHint = (pub) => (pub ? `published · ${pub.threads} shared thread${pub.threads === 1 ? "" : "s"} · updates the same link` : "");

function findSite(sites, wanted) {
  const abs = path.resolve(wanted);
  const matches = sites.filter((s) => s.id === wanted || s.source === abs || s.label === wanted);
  if (matches.length === 1) return matches[0];
  const list = sites.map((s) => `  ${s.id}  ${s.label}  ${s.source}`).join("\n");
  if (!matches.length) throw new Error(`No known site matches '${wanted}'. Known sites:\n${list || "  (none: open a page first with page-review open)"}`);
  throw new Error(`'${wanted}' matches several sites; use its id:\n${matches.map((s) => `  ${s.id}  ${s.source}`).join("\n")}`);
}

function printList({ sites, devServers }) {
  if (!sites.length) console.log("No publishable sites yet. Open a page first: page-review open ./report.html");
  for (const s of sites) {
    console.log(`\n${pc.bold(s.label)}  ${pc.dim(s.id)}\n  ${s.source}`);
    for (const page of s.pages) console.log(`  ${page.padEnd(32)} ${pc.dim(pubHint(pubFor(s, page)) || "not published")}`);
    console.log(`  ${"(whole folder: --folder)".padEnd(32)} ${pc.dim(pubHint(pubFor(s, "/")) || "not published")}`);
  }
  if (devServers.length) console.log(pc.dim(`\nDev servers cannot be published (${devServers.map((s) => s.source).join(", ")}); publish their built folder instead.`));
  console.log(`\nPublish one: page-review publish --site <id> --page <page>   or   --site <id> --folder\n`);
}

class Cancelled extends Error {}
const answer = (v) => { if (p.isCancel(v)) throw new Cancelled(); return v; };

async function pick(found) {
  const { sites, devServers } = found;
  if (!sites.length) throw new Error("page-review does not know any folders yet. Open a page first (page-review open ./report.html), or name a file: page-review publish ./report.html");
  p.intro(pc.bgCyan(pc.black(" page-review publish ")));
  if (devServers.length) p.log.info(`Dev servers are not listed: publish their built folder instead.`);
  let site = sites[0];
  if (sites.length > 1) {
    const id = answer(await p.select({
      message: "Which project?",
      options: sites.map((s) => ({ value: s.id, label: `${s.label}  ${pc.dim(s.source)}`, hint: s.published.length ? `${s.published.length} published` : undefined })),
    }));
    site = sites.find((s) => s.id === id);
  } else p.log.step(`Project: ${site.label}  ${pc.dim(site.source)}`);
  const page = answer(await p.select({
    message: "What should be published?",
    options: [
      ...site.pages.map((pg) => ({ value: pg, label: decode(pg).slice(1), hint: pubHint(pubFor(site, pg)) || "this page and the files it uses" })),
      { value: "/", label: "The whole folder", hint: pubHint(pubFor(site, "/")) || "every file except dotfiles and node_modules" },
    ],
  }));
  const existing = pubFor(site, page);
  const what = page === "/" ? `the whole ${site.label} folder` : decode(page).slice(1);
  const ok = answer(await p.confirm({
    message: existing ? `Update the published copy of ${what}? It keeps its link and comments.` : `Publish ${what}? Anyone with the link can read it and comment.`,
  }));
  if (!ok) throw new Cancelled();
  return { site, page };
}

function report(pub, source) {
  console.log(`\n${pub.republished ? "Updated" : "Published"}: ${pub.url}`);
  console.log(`${pub.files} file${pub.files === 1 ? "" : "s"}, ${(pub.bytes / 1e6).toFixed(1)} MB. Anyone with the link can read and comment.`);
  if (pub.absolute_refs?.length) console.log(`Note: links starting with "/" (${pub.absolute_refs.slice(0, 3).join(", ")}${pub.absolute_refs.length > 3 ? ", …" : ""}) will not load there; use relative paths.`);
  console.log(`Their comments show in your local review as shared. Remove it with: page-review unpublish ${JSON.stringify(source)}\n`);
}

export async function publishCommand(target, o) {
  if (target && (o.site || o.page || o.folder)) throw new Error("Name a file or folder, or use --site; not both.");
  if (o.page && o.folder) throw new Error("Choose either --page or --folder.");
  if ((o.page || o.folder) && !o.site) throw new Error("--page and --folder need --site. See the choices with: page-review publish --list");
  if (target) {
    const t = localTarget(target);
    return report(await api("POST", "/publications", { ...t, title: o.title }), path.resolve(target));
  }
  const found = await candidates();
  if (o.list) return printList(found);
  let site, page;
  if (o.site) {
    site = findSite(found.sites, o.site);
    // Never the whole folder by default: it can hold far more than the page that was reviewed.
    page = o.folder ? "/" : o.page ? pagePath(o.page) : site.pages.length === 1 ? site.pages[0] : null;
    if (!page) throw new Error(`Choose what to publish from ${site.label}: --page <${site.pages.map((pg) => decode(pg).slice(1)).join(" | ") || "page"}> or --folder`);
    if (page !== "/" && !fs.existsSync(path.join(site.source, decode(page)))) throw new Error(`No ${decode(page)} in ${site.source}`);
  } else if (process.stdin.isTTY && process.stdout.isTTY) {
    try {
      ({ site, page } = await pick(found));
    } catch (e) {
      if (e instanceof Cancelled) { p.cancel("Nothing published."); process.exitCode = 130; return; }
      throw e;
    }
  } else {
    throw new Error("Name what to publish: page-review publish ./report.html, or a known site with --site <id> [--page <page> | --folder]. See them with --list.");
  }
  const source = page === "/" ? site.source : path.join(site.source, decode(page));
  const spin = !o.site && p.spinner();
  spin?.start("Uploading…");
  let pub;
  try {
    pub = await api("POST", "/publications", { dir: site.source, page, title: o.title });
  } catch (e) {
    spin?.stop("Not published", 1);
    throw e;
  }
  spin?.stop(pub.republished ? "Updated" : "Published");
  report(pub, source);
}
