// Publishing: which files a published copy takes. A single page takes only what it references,
// so publishing report.html from a project root never uploads the rest of the project.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.PAGE_REVIEW_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "page-review cloud "));
const { collectFiles } = await import("../src/cloud.js");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "page-review publish "));
const write = (rel, text = "x") => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
write("My report.html", `<link rel="stylesheet" href="css/site.css?v=2"><img src='img/a%20b.png' srcset="img/2x.png 2x, img/3x.png 3x">
  <a href="details/">more</a><a href="https://example.com/x.png">ext</a><img src="/abs.png"><a href="#top">top</a>
  <img src="../outside.png"><img src=".hidden/x.png"><div style="background:url(img/bg.svg)"></div>
  <script type="module">import "./js/app.js";</script>`);
write("css/site.css", `@import "fonts.css"; body { background: url('../img/tile.png') }`);
write("css/fonts.css", "");
write("img/a b.png");
write("img/2x.png");
write("img/3x.png");
write("img/bg.svg");
write("img/tile.png");
write("img/unused.png");
write("details/index.html", `<img src="chart.png">`);
write("details/chart.png");
write("js/app.js", `import { x } from "./lib.js";`);
write("js/lib.js");
write(".hidden/x.png");
write(".env", "SECRET=1");
write("node_modules/pkg/index.js");
write(".page-review.json", "{}");
fs.writeFileSync(path.join(path.dirname(root), "outside.png"), "x");

test("a page takes the files it references, and what those reference", () => {
  const { files, absolute } = collectFiles(root, "/" + encodeURIComponent("My report.html"));
  assert.deepEqual(files.map((f) => f.path).sort(), [
    "/My report.html", "/css/fonts.css", "/css/site.css", "/details/chart.png", "/details/index.html",
    "/img/2x.png", "/img/3x.png", "/img/a b.png", "/img/bg.svg", "/img/tile.png", "/js/app.js", "/js/lib.js",
  ]);
  assert.deepEqual(absolute, ["/abs.png"]);
});

test("a folder is published whole, minus dotfiles, node_modules and review data", () => {
  const paths = collectFiles(root, "/").files.map((f) => f.path);
  assert.ok(paths.includes("/img/unused.png"));
  assert.ok(!paths.some((p) => /\.env|\.hidden|node_modules|\.page-review/.test(p)));
});

test("there must be a page to publish", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "page-review empty "));
  fs.writeFileSync(path.join(empty, "a.png"), "x");
  assert.throws(() => collectFiles(empty, "/"), /no HTML page/);
});

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.join(path.dirname(root), "outside.png"), { force: true });
});
