/**
 * skin-engine HTTP service: screenshots, plus the viewer and asset files.
 *
 *   GET /v1/shot?weapon=weapon_ak47&paint=aq_oiled&seed=661&wear=0.15     -> image
 *   GET /v1/shot?inspect=<inspect link>                                   -> image
 *       optional: width, height (default 1280x720), format (webp | png | jpeg), quality (0..1),
 *       yaw, pitch (degrees, relative to the side view), zoom, span (view width in model units:
 *       fixed framing for every weapon), background (hex, e.g. 111317, a preset or a game scene: italy, dust2...)
 *   GET /v1/patterns?weapon=weapon_ak47&paint=cu_ak47_case_hardened[&wear=0.01]
 *       -> 202 { status: "pending" } while every seed (0-1000) is rendered (about a minute), then
 *          { seeds: [{ seed, sides: [{ red, orange, gold, green, blue, purple, pink, grey }], position }],
 *            sides: [{ yaw, sheets: [url] }], cols, tile, perSheet }: thumbnail sheets of 100 seeds, color
 *          shares (% of the item's pixels) per side (0: the inspect view, 180: the other side)
 *   GET /v1/health                                                        -> { ok, pages, cached }
 *   GET /viewer/..., /render/..., /core/..., /examples/..., /assets/...   -> static files (CORS open)
 *
 * Screenshots are rendered by the engine itself in headless Chromium (GPU through Vulkan when
 * available), so a screenshot and the 3D viewer always show the same thing. Results are cached
 * on disk by their parameters; uncached renders are rate limited per client IP.
 *
 * Environment: PORT (8080), ASSETS_DIR (../assets), CACHE_DIR (/tmp/skin-engine-cache),
 * PAGES (2), GPU (vulkan | swiftshader), RATE_PER_MINUTE (30), MAX_PIXELS (3840x2160).
 */

import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlib, gzip } from "node:zlib";
import { chromium } from "playwright-core";
import { BACKGROUNDS } from "../viewer/backgrounds.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT ?? 8080);
const ASSETS_DIR = resolve(process.env.ASSETS_DIR ?? join(ROOT, "assets"));
const CACHE_DIR = resolve(process.env.CACHE_DIR ?? "/tmp/skin-engine-cache");
const PAGES = Number(process.env.PAGES ?? 2);
const RATE_PER_MINUTE = Number(process.env.RATE_PER_MINUTE ?? 30);
const MAX_PIXELS = Number(process.env.MAX_PIXELS ?? 3840 * 2160);
const GPU_ARGS = {
  vulkan: ["--use-angle=vulkan", "--enable-features=Vulkan,VulkanFromANGLE", "--ignore-gpu-blocklist", "--enable-gpu"],
  swiftshader: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"],
};

const STATIC = { "/viewer/": ROOT, "/render/": ROOT, "/core/": ROOT, "/examples/": ROOT, "/preview/": ROOT, "/shot/": ROOT, "/assets/": ASSETS_DIR };
const TYPES = {
  ".js": "text/javascript", ".html": "text/html", ".json": "application/json", ".webp": "image/webp", ".avif": "image/avif",
  ".glb": "model/gltf-binary", ".frag": "text/plain", ".f16": "application/octet-stream", ".css": "text/css",
  ".jpg": "image/jpeg", ".png": "image/png", ".bin": "application/octet-stream", ".webm": "video/webm", ".mp4": "video/mp4",
};
const FORMATS = { webp: "image/webp", png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg" };

// -- rendering pages -------------------------------------------------------------------------

const BACKGROUND_PRESETS = Object.keys(BACKGROUNDS);
// the game's scenes the pipeline exported (environments/index.json), drawn by the engine
let SCENES = [];
try { SCENES = Object.keys(JSON.parse(readFileSync(join(ASSETS_DIR, "environments/index.json"), "utf8"))); } catch { /* none built */ }
const RENDERS_PER_PAGE = Number(process.env.RENDERS_PER_PAGE ?? 50);

class PagePool {
  constructor(browser, size) {
    this.browser = browser;
    this.size = size;
    this.idle = [];
    this.waiting = [];
    this.count = 0;
  }

  async acquire() {
    if (this.idle.length) return this.idle.pop();
    if (this.count < this.size) {
      this.count++;
      const page = await this.browser.newPage();
      page.on("pageerror", e => console.error("page error:", e.message));
      await page.goto(`http://127.0.0.1:${PORT}/shot/page.html`);
      await page.waitForFunction("window.shotReady === true");
      return page;
    }
    return new Promise(resolve => this.waiting.push(resolve));
  }

  release(page) {
    const next = this.waiting.shift();
    if (next) next(page);
    else this.idle.push(page);
  }

  async render(params) {
    const page = await this.acquire();
    try {
      const result = await page.evaluate(p => window.renderShot(p), params);
      // The engine keeps every texture it loads (right for a viewer, not for thousands of
      // items): a page is replaced after RENDERS_PER_PAGE renders, which frees its GPU memory.
      page.renders = (page.renders ?? 0) + 1;
      if (page.renders >= RENDERS_PER_PAGE) this.retire(page);
      else this.release(page);
      return result;
    } catch (e) {
      // A failed page may hold a broken GPU context: replace it rather than reuse it.
      this.retire(page);
      throw e;
    }
  }

  /** Runs fn(page) on a page of its own, then replaces the page (a long job fills its memory). */
  async run(fn) {
    const page = await this.acquire();
    try {
      return await fn(page);
    } finally {
      this.retire(page);
    }
  }

  retire(page) {
    this.count--;
    page.close().catch(() => {});
    const next = this.waiting.shift();
    if (next) this.acquire().then(next);
  }
}

// -- request handling ------------------------------------------------------------------------

function shotParams(query) {
  const num = (name, fallback, min, max) => {
    const v = query.has(name) ? Number(query.get(name)) : fallback;
    if (!Number.isFinite(v) || v < min || v > max) throw new RangeError(`${name} must be between ${min} and ${max}`);
    return v;
  };
  const format = (query.get("format") ?? "webp").toLowerCase();
  if (!FORMATS[format]) throw new RangeError("format must be webp, png or jpeg");
  const width = Math.round(num("width", 1280, 16, 7680));
  const height = Math.round(num("height", 720, 16, 4320));
  if (width * height > MAX_PIXELS) throw new RangeError(`at most ${MAX_PIXELS} pixels`);
  // a 6-digit hex color, a preset painted under the render (viewer/backgrounds.js), or one of
  // the game's scenes (environments/), drawn by the engine
  const hex = query.get("background");
  const scene = hex && SCENES.includes(hex) ? hex : null;
  const preset = hex && BACKGROUND_PRESETS.includes(hex) ? hex : null;
  if (hex && !preset && !scene && !/^[0-9a-fA-F]{6}$/.test(hex))
    throw new RangeError(`background must be a 6-digit hex color or one of ${[...BACKGROUND_PRESETS, ...SCENES].join(", ")}`);
  const background = hex && !preset && !scene ? [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).concat(1) : [0, 0, 0, 0];
  const params = {
    width, height, type: FORMATS[format], quality: num("quality", 0.92, 0, 1), background, backdrop: preset, scene,
    yaw: num("yaw", 0, -360, 360), pitch: num("pitch", 0, -90, 90), zoom: num("zoom", 1, 0.2, 5),
  };
  if (query.has("span")) params.span = num("span", 1, 0.05, 20);
  // lighting: "auto" (default: the game's lights for weapons and knives in the Warehouse scene), "studio" or
  // "game" (the inspect view's own lights); gain: its direct and room gains (calibration)
  const lighting = query.get("lighting");
  if (lighting && !["auto", "studio", "game"].includes(lighting)) throw new RangeError("lighting must be auto, studio or game");
  if (lighting) params.lighting = lighting;
  if (query.has("gain")) {
    const g = query.get("gain").split(",").map(Number);
    if (g.length !== 2 || g.some(v => !(v >= 0 && v <= 100))) throw new RangeError("gain must be direct,room (0..100)");
    params.gain = g;
  }
  // debug view: 1 albedo, 2 roughness, 3 metalness, 4 normals, 5 invalid colors: NaN red, negative green (for checking a port)
  if (query.has("debug")) params.debug = Math.round(num("debug", 0, 0, 5));
  // the "equipped" view: an agent holding the item (agent=item_<defindex>), in a pose (poses/index.json)
  const agent = query.get("agent");
  if (agent && !/^item_\d+$/.test(agent)) throw new RangeError("agent must be item_<defindex>");
  const pose = query.get("pose");
  if (pose && !/^[a-z0-9_]+$/.test(pose)) throw new RangeError("bad pose name");
  if (agent) params.agent = agent;
  if (pose) params.pose = pose;
  // a first-person inspect animation (anim=1: the weapon's first clip, or a clip name) at a frame
  const anim = query.get("anim");
  if (anim && !/^(1|[a-z0-9_]+)$/.test(anim)) throw new RangeError("bad anim");
  if (anim) { params.anim = anim === "1" ? true : anim; params.frame = Math.round(num("frame", 60, 0, 10000)); }
  // gloves worn on the arms (equipped view, first person): weapon,paint,seed,wear
  const gloves = query.get("gloves");
  if (gloves) {
    const m = /^([a-z0-9_]+),([A-Za-z0-9_-]*),(\d{1,4}),([0-9.]{1,12})$/.exec(gloves);
    if (!m) throw new RangeError("gloves must be weapon,paint,seed,wear");
    params.gloves = { weapon: m[1], paint: m[2] || null, seed: Number(m[3]), wear: Math.min(1, Number(m[4]) || 0) };
  }
  if (query.get("inspect")) return { ...params, inspect: query.get("inspect") };
  const weapon = query.get("weapon");
  if (!weapon || !/^[a-z0-9_]+$/.test(weapon)) throw new RangeError("weapon (e.g. weapon_ak47) or inspect is required");
  const paint = query.get("paint") ?? "";
  if (paint && !/^[A-Za-z0-9_-]+$/.test(paint)) throw new RangeError("bad paint name");
  const variant = query.get("variant") ?? undefined;
  if (variant && variant !== "hd" && variant !== "legacy") throw new RangeError("variant must be hd or legacy");
  const stattrak = query.has("stattrak") ? Math.round(num("stattrak", 0, 0, 999999)) : undefined;
  return { ...params, weapon, paint: paint || null, variant, seed: Math.round(num("seed", 0, 0, 100000)), wear: num("wear", 0, 0, 1), stattrak };
}

const buckets = new Map();
function allow(ip) {
  const now = Date.now();
  const b = buckets.get(ip) ?? { tokens: RATE_PER_MINUTE, at: now };
  b.tokens = Math.min(RATE_PER_MINUTE, b.tokens + ((now - b.at) / 60000) * RATE_PER_MINUTE);
  b.at = now;
  buckets.set(ip, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

async function assetsVersion() {
  try {
    return String((await stat(join(ASSETS_DIR, "index.json"))).mtimeMs);
  } catch {
    return "none";
  }
}

// -- pattern sheets (every seed of a skin) ----------------------------------------------------

const PATTERNS_DIR = join(CACHE_DIR, "patterns");
const PATTERN_YAWS = [0, 180];
const patternJobs = new Map();  // key -> promise of the job

async function handlePatterns(req, res, query, pool) {
  const weapon = query.get("weapon") ?? "", paint = query.get("paint") ?? "";
  if (!/^[a-z0-9_]+$/.test(weapon) || !/^[a-z0-9_]+$/.test(paint)) throw new RangeError("weapon and paint are required");
  const wear = query.has("wear") ? Number(query.get("wear")) : 0.01;
  if (!(wear >= 0 && wear <= 1)) throw new RangeError("wear must be within 0..1");
  const key = createHash("sha1").update(JSON.stringify({ weapon, paint, wear, v: 3 }) + (await assetsVersion())).digest("hex").slice(0, 20);
  const dir = join(PATTERNS_DIR, key);
  try {
    return send(res, 200, await readFile(join(dir, "patterns.json")), "application/json", { "X-Cache": "hit" });
  } catch { /* not made yet */ }
  if (!patternJobs.has(key)) {
    if (!allow(req.socket.remoteAddress)) return send(res, 429, JSON.stringify({ error: "rate limited, retry later" }), "application/json", { "Retry-After": "10" });
    const job = makePatterns(pool, dir, key, { weapon, paint, wear })
      .catch(e => console.error("patterns failed:", weapon, paint, e.message))
      .finally(() => patternJobs.delete(key));
    patternJobs.set(key, job);
  }
  send(res, 202, JSON.stringify({ status: "pending" }), "application/json", { "Retry-After": "15" });
}

async function makePatterns(pool, dir, key, item) {
  const started = Date.now();
  const result = await pool.run(page => page.evaluate(p => window.renderPatterns(p), { ...item, yaws: PATTERN_YAWS }));
  await mkdir(dir, { recursive: true });
  const sides = [];
  for (let i = 0; i < PATTERN_YAWS.length; i++) {
    const sheets = [];
    for (let n = 0; n < result.sheets[i].length; n++) {
      const name = `${PATTERN_YAWS[i]}-${n}.webp`;
      await writeFile(join(dir, name), Buffer.from(result.sheets[i][n], "base64"));
      sheets.push(`/v1/patterns/${key}/${name}`);
    }
    sides.push({ yaw: PATTERN_YAWS[i], sheets });
  }
  const meta = { ...item, cols: result.cols, tile: result.tile, perSheet: result.perSheet, sides, seeds: result.seeds };
  await writeFile(join(dir, "patterns.json"), JSON.stringify(meta));
  console.log(`patterns ${item.weapon} ${item.paint}: ${result.seeds.length} seeds in ${Math.round((Date.now() - started) / 1000)} s`);
}

async function servePatternFile(res, path) {
  const m = path.match(/^\/v1\/patterns\/([0-9a-f]{20})\/(\d{1,3}-\d{1,3}\.webp)$/);
  if (!m) return send(res, 404, "not found", "text/plain");
  try {
    send(res, 200, await readFile(join(PATTERNS_DIR, m[1], m[2])), "image/webp", { "Cache-Control": "public, max-age=31536000, immutable" });
  } catch {
    send(res, 404, "not found", "text/plain");
  }
}

async function handleShot(req, res, query, pool) {
  const params = shotParams(query);
  const key = createHash("sha1").update(JSON.stringify(params) + (await assetsVersion())).digest("hex");
  const file = join(CACHE_DIR, key.slice(0, 2), `${key}.${params.type.split("/")[1]}`);
  try {
    const cached = await readFile(file);
    return send(res, 200, cached, params.type, { "X-Cache": "hit" });
  } catch { /* not cached */ }

  if (!allow(req.socket.remoteAddress)) return send(res, 429, JSON.stringify({ error: "rate limited, retry later" }), "application/json", { "Retry-After": "10" });
  const started = Date.now();
  // The GPU may be shared (and busy): a render whose context was lost is tried again once, on a new page.
  const result = await pool.render(params).catch(e => {
    if (/context lost|shader compilation failed\n\n/i.test(e.message)) return pool.render(params);
    throw e;
  });
  const image = Buffer.from(result.image, "base64");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, image);
  send(res, 200, image, params.type, { "X-Cache": "miss", "X-Render-Ms": String(Date.now() - started) });
}

function send(res, status, body, type, headers = {}) {
  res.writeHead(status, {
    "Content-Type": type,
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": status === 200 ? "public, max-age=86400" : "no-store",
    ...headers,
  });
  res.end(body);
}

const COMPRESSIBLE = new Set([".js", ".html", ".json", ".css", ".frag", ".glb", ".bin", ".f16"]);
const COMPRESSORS = {
  br: data => promisify(brotliCompress)(data, { params: { [zlib.BROTLI_PARAM_QUALITY]: 9, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length } }),
  gzip: data => promisify(gzip)(data, { level: 7 }),
};
const compressing = new Map();  // file version -> the compression under way (asked once)

/** A file compressed (br | gzip): from the cache folder, else compressed now and stored there. */
function compressed(file, info, encoding) {
  const key = createHash("sha1").update(`${file}:${info.size}:${info.mtimeMs}`).digest("hex") + "." + encoding;
  const stored = join(CACHE_DIR, "static", key);
  if (!compressing.has(key)) {
    compressing.set(key, readFile(stored).catch(async () => {
      const body = await COMPRESSORS[encoding](await readFile(file));
      // written beside, then renamed: a reader never sees half a file
      mkdir(dirname(stored), { recursive: true }).then(() => writeFile(stored + ".tmp", body)).then(() => rename(stored + ".tmp", stored)).catch(() => {});
      return body;
    }).finally(() => setTimeout(() => compressing.delete(key), 60_000)));  // kept a minute in memory, then read from disk
  }
  return compressing.get(key);
}

async function serveStatic(req, res, path) {
  const prefix = Object.keys(STATIC).find(p => path.startsWith(p));
  if (!prefix) return send(res, 404, "not found", "text/plain");
  const base = STATIC[prefix];
  const relative = prefix === "/assets/" ? path.slice(prefix.length) : path.slice(1);
  let file = normalize(join(base, decodeURIComponent(relative)));
  if (!file.startsWith(base)) return send(res, 403, "forbidden", "text/plain");
  try {
    let info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, "index.html");
      info = await stat(file);
    }
    if (!info.isFile()) throw new Error("not a file");
    // Asset files are named by content: they can be cached forever. Item data revalidates after
    // 5 minutes; code on every load, so an update reaches pages as soon as they reload.
    const immutable = /\/(textures|meshes)\//.test(file);
    const code = /\.(js|mjs|html)$/.test(file);
    // a validator on everything: a page that comes back revalidates (304) instead of downloading again
    const etag = `"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
    const headers = {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : code ? "no-cache" : "public, max-age=300",
      ETag: etag,
    };
    // byte ranges: Safari plays a video only through them (a scene's loop)
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, info.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
      if (start > end || start >= info.size) return send(res, 416, "", "text/plain", { "Content-Range": `bytes */${info.size}` });
      res.writeHead(206, { ...headers, "Accept-Ranges": "bytes", "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${info.size}` });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    // Meshes, animations, descriptions and code compress well (a mesh to 40 %, an inspect animation
    // to a quarter); images and videos already are. Compressed once, kept in the cache folder.
    const accepts = String(req.headers["accept-encoding"] ?? "");
    const encoding = !COMPRESSIBLE.has(extname(file)) || info.size < 1024 ? null : /\bbr\b/.test(accepts) ? "br" : /\bgzip\b/.test(accepts) ? "gzip" : null;
    if (encoding) {
      headers.ETag = `"${etag.slice(1, -1)}-${encoding}"`;
      headers.Vary = "Accept-Encoding";
    } else {
      headers["Accept-Ranges"] = "bytes";
    }
    if (String(req.headers["if-none-match"] ?? "").split(/\s*,\s*/).includes(headers.ETag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (encoding) {
      const body = await compressed(file, info, encoding);
      res.writeHead(200, { ...headers, "Content-Encoding": encoding, "Content-Length": body.length });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    res.writeHead(200, { ...headers, "Content-Length": info.size });
    if (req.method === "HEAD") return res.end();
    createReadStream(file).pipe(res);
  } catch {
    send(res, 404, "not found", "text/plain");
  }
}

async function main() {
  await mkdir(CACHE_DIR, { recursive: true });
  const browser = await chromium.launch({ args: GPU_ARGS[process.env.GPU ?? "vulkan"] ?? GPU_ARGS.vulkan });
  const pool = new PagePool(browser, PAGES);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (url.pathname === "/v1/shot") return await handleShot(req, res, url.searchParams, pool);
      if (url.pathname === "/v1/patterns") return await handlePatterns(req, res, url.searchParams, pool);
      if (url.pathname.startsWith("/v1/patterns/")) return await servePatternFile(res, url.pathname);
      if (url.pathname === "/v1/health") return send(res, 200, JSON.stringify({ ok: true, pages: pool.count }), "application/json");
      if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 302, "", "text/plain", { Location: "/preview/" });
      return await serveStatic(req, res, url.pathname);
    } catch (e) {
      const status = e instanceof RangeError ? 400 : /HTTP 404|unknown weapon/.test(e.message) ? 404 : 500;
      if (status === 500) console.error(e);
      send(res, status, JSON.stringify({ error: e.message }), "application/json");
      // Chromium turned the GPU off after a crash: only a new browser gets it back. Exit and let
      // the container's restart policy start a fresh one.
      if (/WebGL2 is not available/.test(e.message)) setTimeout(() => process.exit(1), 100);
    }
  });
  server.listen(PORT, () => console.log(`skin-engine listening on :${PORT} (assets: ${ASSETS_DIR})`));
}

main();
