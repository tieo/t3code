// Layout check of a web app's screens: opens each path at a phone, a usual and a wide window in light and dark, and
// fails when the page scrolls sideways, readable text is cut off, an element pokes out of its card, two regions that
// have nothing to do with each other overlap, or, held 15 s, a task takes over 300 ms or the page keeps growing.
// Screenshots of every state go to the out folder, to be looked at as well.
//
//   node layout-check.mjs <config.mjs> [out dir]
//   node layout-check.mjs --selftest            fails its bad page and passes its good one, or exits 1
//
// The config module exports default {
//   start: async () => ({ url, stop }),   serves the app with a very full fixture; stop() ends what it started
//   paths: ["/", "/items/1", ...],         every screen to check
//   waitFor: ".app",                       a selector present once a screen has rendered
//   cards: ".card",                        containers no child may poke out of
//   regions: [[".side", ".main"]],         pairs of regions that must not overlap
//   siblings: [".main > *"],               groups of stacked blocks that must not overlap each other
//   cutAllowed: ".row .name",              text whose ellipsis is chosen truncation
//   hold: "/items/1",                      the screen held 15 s (default: the first path)
//   before: async (page, path) => {},      an action per screen before it is checked (open a menu, scroll a list)
// }
// Playwright comes from NODE_PATH (the playwright-test package's lib/node_modules on these hosts).
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

// require, unlike import, reads NODE_PATH, which is how these hosts provide Playwright.
const { chromium } = createRequire(import.meta.url)("@playwright/test");

const SIZES = [[390, 844], [1100, 800], [1680, 1000]];

// Runs in the page; every fault as words.
function faults(cfg) {
  const out = [];
  const vis = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none"; };
  // Screen-reader-only text is clipped to 1 px by design; it is not cut readable text.
  const srOnly = (e) => { const s = getComputedStyle(e), r = e.getBoundingClientRect(); return (s.position === "absolute" || s.position === "fixed") && r.width <= 1 && r.height <= 1 || /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(s.clip) || /inset\(50%\)/.test(s.clipPath); };
  const name = (e) => (e.textContent || e.tagName).trim().replace(/\s+/g, " ").slice(0, 40);
  const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  // Visible box clipped by every overflow-clipping ancestor that applies to the element's positioning.
  const clipsOverflow = (v) => v === "hidden" || v === "clip" || v === "scroll" || v === "auto";
  const isFixedCB = (s) => s.transform !== "none" || s.perspective !== "none" || s.filter !== "none" || (s.backdropFilter && s.backdropFilter !== "none") || /\b(paint|layout|strict|content)\b/.test(s.contain || "");
  const htmlStyle = getComputedStyle(document.documentElement);
  const bodyClips = clipsOverflow(htmlStyle.overflowX) || clipsOverflow(htmlStyle.overflowY);
  const visibleRect = (e) => {
    const r = e.getBoundingClientRect();
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    let pos = getComputedStyle(e).position;
    for (let p = e.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (pos === "fixed") {
        if (!isFixedCB(ps)) continue;
        pos = ps.position;
      } else if (pos === "absolute") {
        if (ps.position === "static" && !isFixedCB(ps)) continue;
        pos = ps.position;
      } else {
        pos = ps.position;
      }
      if ((p === document.body && !bodyClips) || ps.display === "inline") continue;
      const cx = clipsOverflow(ps.overflowX), cy = clipsOverflow(ps.overflowY);
      if (!cx && !cy) continue;
      const pr = p.getBoundingClientRect();
      if (cx) {
        const cl = pr.left + p.clientLeft;
        left = Math.max(left, cl);
        right = Math.min(right, cl + p.clientWidth);
      }
      if (cy) {
        const ct = pr.top + p.clientTop;
        top = Math.max(top, ct);
        bottom = Math.min(bottom, ct + p.clientHeight);
      }
      if (left >= right || top >= bottom) return null;
    }
    return { left, top, right, bottom };
  };
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${innerWidth}`);
  for (const e of document.querySelectorAll("body *")) {
    if (!vis(e) || e.children.length || !e.textContent.trim() || srOnly(e)) continue;
    const s = getComputedStyle(e);
    const clips = s.overflow === "hidden" || s.overflowX === "hidden" || s.overflow === "clip" || s.overflowX === "clip";
    if (clips && e.scrollWidth > e.clientWidth + 1 && !(s.textOverflow === "ellipsis" && cfg.cutAllowed && e.closest(cfg.cutAllowed))) out.push(`text cut: "${name(e)}"`);
  }
  // A control that does not clip still lets its label run past its edge.
  for (const e of document.querySelectorAll("button, a, [role=button]")) {
    if (vis(e) && e.scrollWidth > e.clientWidth + 1 && !(cfg.cutAllowed && e.closest(cfg.cutAllowed))) out.push(`spills out of its control: "${name(e)}"`);
  }
  if (cfg.cards) for (const card of document.querySelectorAll(cfg.cards)) {
    if (!vis(card)) continue;
    const c = card.getBoundingClientRect();
    for (const e of card.querySelectorAll("*")) {
      if (!vis(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.right > c.right + 1 || r.left < c.left - 1) out.push(`pokes out of its ${cfg.cards}: "${name(e)}"`);
    }
  }
  for (const [a, b] of cfg.regions ?? []) {
    const x = document.querySelector(a), y = document.querySelector(b);
    if (!vis(x) || !vis(y)) continue;
    const rx = visibleRect(x), ry = visibleRect(y);
    if (rx && ry && hit(rx, ry)) out.push(`${a} and ${b} overlap`);
  }
  for (const sel of cfg.siblings ?? []) {
    const kids = [...document.querySelectorAll(sel)].filter(vis).map((e) => [e, visibleRect(e)]).filter(([, r]) => r);
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++)
      if (hit(kids[i][1], kids[j][1])) out.push(`overlap in ${sel}: "${name(kids[i][0])}" / "${name(kids[j][0])}"`);
  }
  return [...new Set(out)];
}

export async function check(cfg, outDir) {
  mkdirSync(outDir, { recursive: true });
  const { url, stop } = await cfg.start();
  const plain = { cards: cfg.cards, regions: cfg.regions, siblings: cfg.siblings, cutAllowed: cfg.cutAllowed };
  const found = [];
  const browser = await chromium.launch();
  try {
    for (const scheme of ["light", "dark"]) for (const [w, h] of SIZES) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: 1 });
      const p = await ctx.newPage();
      p.on("console", (m) => { if (m.type() === "error") found.push(`${scheme}-${w}: console error: ${m.text()}`); });
      for (const path of cfg.paths) {
        await p.goto(url + path);
        if (cfg.waitFor) await p.waitForSelector(cfg.waitFor, { state: "attached" });
        if (cfg.before) await cfg.before(p, path);
        const shot = `${scheme}-${w}-${path.replace(/[^\w-]+/g, "_") || "root"}`;
        await p.screenshot({ path: join(outDir, `${shot}.png`), fullPage: w === 390 });
        for (const f of await p.evaluate(faults, plain)) found.push(`${shot}: ${f}`);
      }
      await ctx.close();
    }
    const p = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    await p.goto(url + (cfg.hold ?? cfg.paths[0]));
    if (cfg.waitFor) await p.waitForSelector(cfg.waitFor, { state: "attached" });
    await p.evaluate(() => { window.__long = []; new PerformanceObserver((l) => window.__long.push(...l.getEntries().map((e) => e.duration))).observe({ type: "longtask", buffered: true }); });
    const nodes = [];
    for (let i = 0; i < 5; i++) { await p.waitForTimeout(3000); nodes.push(await p.evaluate(() => document.getElementsByTagName("*").length)); }
    const long = await p.evaluate(() => window.__long.filter((d) => d > 300).map(Math.round));
    if (long.length) found.push(`held 15 s: tasks over 300 ms: ${long.join(", ")} ms`);
    if (nodes.every((n, i) => i === 0 || n > nodes[i - 1])) found.push(`held 15 s: the page grew every round: ${nodes.join(" > ")} elements`);
  } finally {
    await browser.close();
    await stop();
  }
  return found;
}

// A page with one of each fault, and the same page without them.
const SELFTEST = {
  bad: `<!doctype html><style>body{margin:0;font:14px sans-serif}.card{width:200px;border:1px solid}.wide{width:3000px}
    .cut{width:40px;overflow:hidden;white-space:nowrap}.side{position:absolute;top:0;left:0;width:300px;height:200px}
    .main{position:absolute;top:0;left:100px;width:300px;height:200px}
    .esc-hdr{position:absolute;top:250px;left:0;width:200px;height:40px}
    .esc-wrap{margin-top:300px;height:80px;overflow:hidden}.esc-pop{position:absolute;top:260px;left:0;width:200px;height:40px}</style>
    <div class="app"><div class="card"><div class="wide">far too wide</div></div>
    <div class="cut">a label that is cut off</div><button style="width:60px;white-space:nowrap">Always allow this session</button>
    <div class="side">side</div><div class="main">main</div>
    <div class="esc-hdr">hdr</div><div class="esc-wrap"><div class="esc-pop">escapes static overflow</div></div></div>
    <script>setInterval(()=>document.body.append(document.createElement("i")),500)</script>`,
  good: `<!doctype html><style>body{margin:0;font:14px sans-serif}.card{width:200px;border:1px solid}.side{width:100px}.main{width:200px}
    .pane{display:flex;flex-direction:column;height:260px}header{height:60px;flex:none}.scroll{flex:1;overflow-y:auto}article{height:800px}</style>
    <div class="app"><div class="pane"><header>header</header><div class="scroll"><div class="above" style="height:40px">scrolled off</div><article>scrolled article</article></div></div>
    <div class="card"><div>fits</div></div><div>a label that fits</div><button style="white-space:nowrap">Always allow this session<span style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0">, waiting to send</span></button><div class="side">side</div><div class="main">main</div></div>
    <script>document.querySelector(".scroll").scrollTop=300</script>`,
};

async function selftest(outDir) {
  const run = async (html) => check({
    start: async () => {
      const server = createServer((_, res) => res.writeHead(200, { "content-type": "text/html" }).end(html)).listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      return { url: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((r) => server.close(r)) };
    },
    paths: ["/"], waitFor: ".app", cards: ".card", regions: [[".side", ".main"], ["header", "article"], ["header", ".above"], [".esc-hdr", ".esc-pop"]],
  }, outDir);
  const bad = await run(SELFTEST.bad), good = await run(SELFTEST.good);
  const want = ["scrolls sideways", "text cut", "spills out", "pokes out", ".side and .main overlap", ".esc-hdr and .esc-pop overlap", "grew"];
  const missed = want.filter((w) => !bad.some((f) => f.includes(w)));
  console.log(`bad page: ${bad.length} faults${missed.length ? `, missed: ${missed.join(", ")}` : ""}\ngood page: ${good.length} faults${good.length ? `\n  ${good.join("\n  ")}` : ""}`);
  return !missed.length && !good.length;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [arg, out = "layout-out"] = process.argv.slice(2);
  if (arg === "--selftest") process.exit((await selftest(out)) ? 0 : 1);
  if (!arg) { console.error("usage: node layout-check.mjs <config.mjs> [out dir] | --selftest"); process.exit(2); }
  const found = await check((await import(pathToFileURL(resolve(arg)).href)).default, out);
  console.log(found.length ? found.join("\n") + `\n${found.length} faults` : "no faults");
  process.exit(found.length ? 1 : 0);
}
