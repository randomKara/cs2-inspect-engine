/**
 * SkinEngine: loads a weapon and a paint, paints the textures on the GPU and draws the result.
 *
 *   const engine = await SkinEngine.create(canvas, { assets: "/assets/" });
 *   await engine.load({ weapon: "weapon_ak47", paint: "aq_oiled", seed: 661, wear: 0.15 });
 *   engine.setItem({ seed: 151 });   // re-paints on the GPU: no download, a few milliseconds
 *
 * Loading is the only slow part (meshes and textures are fetched once and cached); a new
 * seed or wear only re-runs the composite passes.
 */

import { runRecipe } from "../core/recipe.js";
import { readsSrgb, shaderUniforms, srgbToLinear, staticCombo, staticComboId } from "../core/shader-values.js";
import { evaluate } from "../core/expression.js";
import { Compositor } from "./composite.js";
import { createContext, createHalfFloatTexture, createMipChainTexture, createSampler, createTexture, createTextureArray, solidTexture } from "./gl.js";
import { uploadGlb } from "./glb.js";
import { lookAt, multiply, perspective, vec3 } from "./math.js";
import { LIQUID_DEFAULTS, LIQUID_SCALARS, WeaponRenderer } from "./weapon.js";

/** Picks texture and composite sizes for the device. */
function defaultQuality() {
  const small = typeof matchMedia === "function" && matchMedia("(max-width: 800px)").matches;
  const lowMemory = typeof navigator !== "undefined" && navigator.deviceMemory && navigator.deviceMemory <= 4;
  return small || lowMemory ? "low" : "high";
}

/**
 * csgo_simple_liquid's values for render/weapon.js: the material's parameters (its dynamic ones
 * evaluated for the seed, the charm hanging at rest), packed in LIQUID_SCALARS order, and its
 * vectors in glTF axes (Source x, y, z = glTF z, x, y), lengths in inches as in the game.
 */
function liquidValues(target, dynamic = {}) {
  // view: the camera's up, right and forward in the model's glTF space. The world is the view's:
  // its up is the screen's, so the liquid falls to the bottom of the screen however the item is
  // turned. boneUp: the liquid_surface bone's up in the model's glTF space, swung by the cloth
  // pendulum (LiquidPendulum); without one, the bone hangs at rest, straight up.
  return (seed, view, boneUp = null) => {
    const W = { x: view.forward, y: vec3.cross(view.up, view.forward), z: view.up };
    // (a unit vector: rounding must not take z past 1, the material takes pow(1 - z, ...))
    const up = boneUp ? [vec3.dot(boneUp, W.x), vec3.dot(boneUp, W.y), Math.min(1, vec3.dot(boneUp, W.z))] : [0, 0, 1];
    const vars = { $KeychainSeed: seed / 100000, "$bone_upvector$liquid_surface": up };
    const value = name => {
      if (dynamic[name]) try { return evaluate(dynamic[name], vars); } catch { /* the static value */ }
      return target[name] ?? LIQUID_DEFAULTS[name] ?? 0;
    };
    const scalar = name => { const v = value(name); return Array.isArray(v) ? v[0] : v; };
    const vector = name => { const v = value(name); return Array.isArray(v) ? v.slice(0, 3) : [v, v, v]; };
    const toGltf = ([x, y, z]) => [y, z, x];
    const scalars = new Float32Array(Math.ceil(LIQUID_SCALARS.length / 4) * 4);
    LIQUID_SCALARS.forEach((name, i) => { scalars[i] = scalar(name); });
    scalars[LIQUID_SCALARS.indexOf("g_flLiquidColorHueShift")] *= Math.PI / 180;  // Expression(radians(this))
    const g = vector("g_vTestGravityDir");
    const gravity = Math.hypot(...g) > 0 ? g : [0, 0, -1];
    const toModel = v => vec3.add(vec3.add(vec3.scale(W.x, v[0]), vec3.scale(W.y, v[1])), vec3.scale(W.z, v[2]));
    return {
      scalars,
      vectors: {
        g_vLiquidLevelUpwardsMinMidMax: vector("g_vLiquidLevelUpwardsMinMidMax"),
        g_vLiquidLevelDownwardsMinMidMax: vector("g_vLiquidLevelDownwardsMinMidMax"),
        g_vLiquidLevelSidewardsMinMidMax: vector("g_vLiquidLevelSidewardsMinMidMax"),
        g_vLiquidColor: vector("g_vLiquidColor").map(srgbToLinear),
        g_vBubbleColorInner: vector("g_vBubbleColorInner").map(srgbToLinear),
        g_vBubbleColorOuter: vector("g_vBubbleColorOuter").map(srgbToLinear),
        uLqGravity: toModel(gravity),  // world (the view's) to the model's glTF space
        uLqCenter: toGltf(vector("g_flLiquidCenterOffset")),
      },
    };
  };
}

/**
 * The cloth pendulum that swings a liquid's liquid_surface bone (docs/cloth.md): a node hanging
 * `length` inches under the bone on a rod, pulled down by `gravity` (in/s²), integrated as the
 * game's cloth solver does (Verlet at the tick rate, then the rod). Simulated in the view's
 * frame (inches; y is the screen's up), where gravity is constant and turning the item moves
 * the bone. The bone's up points from the node to the bone.
 */
class LiquidPendulum {
  static TICK = 1 / 64;  // the game's tick
  // The model sets no damping (flPointDamping 0) and the client's own value is unknown: this one
  // makes a swing settle in about a second, as filmed in the game's inspect view (docs/cloth.md).
  static DAMPING = 4.6;  // per second, on the node's velocity

  constructor({ anchor, length, gravity, hold }) {
    this.anchor = anchor;     // the bone in the model (glTF metres)
    this.hold = hold ?? anchor;  // where the game holds the cloth (its static nodes)
    this.length = length;
    this.gravity = gravity;
    this.node = null;
    this.time = 0;
  }

  /** The bone's position in the view frame (inches): basis rows right, up, forward (model space). */
  static toView(point, pivot, { right, up, forward }) {
    const d = vec3.scale(vec3.sub(point, pivot), 1 / 0.0254);
    return [vec3.dot(d, right), vec3.dot(d, up), vec3.dot(d, forward)];
  }

  /** Advances to `time` (seconds), the bone being at `bone` (view frame). */
  step(time, bone) {
    if (!this.node || time - this.time > 0.25) {  // first step, or back after a long pause: at rest
      this.node = [bone[0], bone[1] - this.length, bone[2]];
      this.previous = this.node;
      this.time = time;
      return;
    }
    const keep = 1 - LiquidPendulum.DAMPING * LiquidPendulum.TICK;
    const fall = this.gravity * LiquidPendulum.TICK * LiquidPendulum.TICK;
    for (; this.time + LiquidPendulum.TICK <= time; this.time += LiquidPendulum.TICK) {
      const x = this.node;
      const next = vec3.add(x, vec3.scale(vec3.sub(x, this.previous), keep));
      next[1] -= fall;
      const arm = vec3.sub(next, bone);
      this.previous = x;
      this.node = vec3.add(bone, vec3.scale(arm, this.length / Math.max(vec3.length(arm), 1e-6)));  // the rod
    }
  }

  /** The bone's up, view frame. */
  up(bone) { return vec3.normalize(vec3.sub(bone, this.node)); }

  /** Whether the node still moves (more than a hundredth of an inch per tick). */
  moving() { return this.node !== null && vec3.length(vec3.sub(this.node, this.previous)) > 0.01; }
}

/** A StatTrak counter value (0 to 999999), or null for an item without StatTrak. */
function statTrakValue(value) {
  if (value === undefined || value === null || value === "" || value === false) return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 999999) : null;
}

/** The paint's match filters (recipe "applies"): which parts of the model it paints. */
function paintApplies(recipe, attributes = {}) {
  return (recipe.applies ?? []).every(f => (f.attribute in attributes) !== Boolean(f.not));
}

/**
 * The color adjustments of a csgo_weapon material (charms): F_ENABLE_ADJUSTMENTS (contrast,
 * brightness, hue shift, saturation, masked by g_tTintMask) and the color tint. Parameters the
 * material computes from the item's pattern ("dynamic", e.g. the hue of a charm) are evaluated
 * with $KeychainSeed = pattern / 100000.
 * Also F_GLITTER's parameters (glitter: intensity, scale, rainbow spread and balance; intensity 0 = off),
 * roughness contrast / brightness and metalness range (roughMetal), pearlescence and iridescence.
 * @returns {object}
 */
function colorAdjustments(target, dynamic = {}, seed = 0) {
  const values = { ...target };
  for (const [name, expression] of Object.entries(dynamic)) {
    try { values[name] = evaluate(expression, { $KeychainSeed: seed / 100000 }); } catch { /* keep the static value */ }
  }
  const first = (v, d) => (Array.isArray(v) ? v[0] : v) ?? d;
  const tint = Array.isArray(values.g_vColorTint) ? values.g_vColorTint.slice(0, 3).map(srgbToLinear) : [1, 1, 1];
  return {
    enabled: first(values.F_ENABLE_ADJUSTMENTS, 0) === 1,
    hue: first(values.g_fHueShift, 0) * Math.PI / 180,
    saturation: first(values.g_fSaturation, 1),
    contrast: first(values.g_fContrast, 1),
    brightness: first(values.g_fBrightness, 1),
    tint,
    glitter: first(values.F_GLITTER, 0) === 1
      ? [first(values.g_fGlitterIntensity, 1), first(values.g_fGlitterScale, 1) * first(values.g_flUvScale1, 1),
        first(values.g_fGlitterRainbowSpread, 0), first(values.g_fGlitterRainbowBalance, 0)]
      : [0, 1, 0, 0],
    roughMetal: [first(values.g_fTextureRoughnessContrast, 1), first(values.g_fTextureRoughnessBrightness, 1),
      ...(Array.isArray(values.g_vMetalnessRemapRange) ? values.g_vMetalnessRemapRange.slice(0, 2) : [0, 1])],
    pearlescentScale: first(values.g_flPearlescentScale, 0),
    iridescence: first(values.F_IRIDESCENCE, 0) === 1
      ? [first(values.g_flIridescentStrength, 1), first(values.g_flIridescentScale, 1), first(values.g_flIridescentHueShift, 0.5)]
      : [0, 0, 0],
  };
}

/**
 * Stickers of an item, as inspect links carry them: [{ slot, stickerId (or id), wear, rotation
 * (degrees), offsetX, offsetY }], at most five, drawn in this order.
 */
function stickerList(stickers) {
  return (stickers ?? []).map(s => ({
    slot: s.slot ?? 0, id: s.stickerId ?? s.id, wear: s.wear ?? 0, rotation: s.rotation ?? 0,
    offsetX: s.offsetX ?? 0, offsetY: s.offsetY ?? 0,
  })).filter(s => s.id).slice(0, 5);
}

const STICKER_FLAGS = [["g_bAutomaticPBRColorFitting", 1], ["g_bLegacyTintMultiply", 2], ["g_bMetallic", 4],
  ["g_bHolographic", 8], ["g_bPaperBacking", 16], ["g_bPreserveRoughness", 32], ["g_bGlitter", 64], ["g_bSelfIllum", 128],
  ["g_bClampSpectrumV", 256]];

/**
 * The sticker uniforms of a csgo_weapon part (render/weapon.js) for an item's stickers.
 *
 * Placement, as measured in the game (2026-11-08, golden captures): a sticker goes to its slot's
 * place on the model (weapons/<name>.json "stickerSlots": the model's StickerMarkup, per mesh;
 * else the material's g_vSticker<slot>Offset, Scale, Rotation), moved by the link's offsets in
 * the same units (projection coordinates: TEXCOORD_1 - 0.5). A slot the model does not list is
 * not shown, as in the game. The link's scale has no visible effect. Rotation: degrees, added
 * to the slot's own (turns).
 */
function stickerUniforms(target, stickers, data, slots) {
  const first = (v, d = 0) => (Array.isArray(v) ? v[0] : v) ?? d;
  const pair = v => (Array.isArray(v) ? [v[0] ?? 0, v[1] ?? 0] : [0, 0]);
  const placeOf = slot => {
    if (slots) {
      const s = slots.find(e => e.slot === slot);
      return s ? { offset: s.offset, scale: s.scale, rotation: s.rotation } : null;
    }
    const scale = pair(target[`g_vSticker${slot}Scale`])[0];
    return scale ? { offset: pair(target[`g_vSticker${slot}Offset`]), scale, rotation: first(target[`g_flSticker${slot}Rotation`]) } : null;
  };
  const place = [], wear = [], look = [], tint = [], flags = [];
  stickers.forEach((s, i) => {
    const p = placeOf(s.slot);
    place.push(...(p ? [p.offset[0] + s.offsetX, p.offset[1] + s.offsetY, p.scale, p.rotation + s.rotation / 360] : [0, 0, 0, 0]));
    const v = data[i]?.values ?? {};
    const bias = Array.isArray(v.g_vWearBias) ? v.g_vWearBias : [1, 1];
    wear.push(s.wear, bias[0], bias[1], first(v.g_fWearScratches, 1));
    // g_flTintSaturate: the shader's uniform is 1 - the material's value (its Expression(1-this))
    look.push(first(v.g_flColorBoost, 1), first(v.g_flSfxColorBoost, 1), 1 - first(v.g_flTintSaturate, 1), first(v.g_flGlitterScale, 1));
    tint.push(...(Array.isArray(v.g_vColorTint) ? v.g_vColorTint.slice(0, 3).map(srgbToLinear) : [1, 1, 1]));
    flags.push(STICKER_FLAGS.reduce((f, [name, bit]) => (first(v[name]) ? f | bit : f), 0));
  });
  while (place.length < 20) place.push(0, 0, 0, 0);
  while (wear.length < 20) wear.push(0, 0, 0, 0);
  while (look.length < 20) look.push(0, 0, 0, 0);
  while (tint.length < 15) tint.push(1, 1, 1);
  while (flags.length < 5) flags.push(0);
  return { count: stickers.length, place: new Float32Array(place), wear: new Float32Array(wear), look: new Float32Array(look),
    tint: new Float32Array(tint), flags: new Int32Array(flags) };
}

/** 4x4 product of row-major matrices (arrays of 16). */
function mul4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) for (let k = 0; k < 4; k++) out[r * 4 + c] += a[r * 4 + k] * b[k * 4 + c];
  return out;
}

/** Row-major 4x4 of a translation and a quaternion (x, y, z, w). */
function trs([tx, ty, tz], [x, y, z, w]) {
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), tx,
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), ty,
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), tz,
    0, 0, 0, 1,
  ];
}

const INCH = 0.0254;
// glTF axes of an attached model back to Source axes (pipeline meshes.attach): the transpose of
// Source -> glTF (x -> z, y -> x, z -> y)
const TO_SOURCE = [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1];

/**
 * Where a charm hangs (the column-major model matrix of its mesh). An inspect link's keychain
 * offsets are a point in the weapon model's own frame (Source axes: x forward, y left, z up;
 * inches), measured in the game (2026-11-08: AK-47 points along x and z, an M4A4 whose bones sit
 * 12 inches up); the charm hangs from it as modelled (ring at its origin). Without offsets, the
 * model's "keychain" attachment (weapons/<name>.json "keychain": its bone, offset, rotation).
 */
function charmMatrix(frame, keychain) {
  const offset = [keychain.offsetX ?? 0, keychain.offsetY ?? 0, keychain.offsetZ ?? 0];
  const m = offset.some(v => v)
    ? trs([offset[1] * INCH, offset[2] * INCH, offset[0] * INCH], [0, 0, 0, 1])  // Source -> glTF axes
    : mul4(mul4(frame.bone, trs(frame.offset.map(v => v * INCH), frame.rotation)), TO_SOURCE);
  return new Float32Array([0, 1, 2, 3].flatMap(c => [0, 1, 2, 3].map(r => m[r * 4 + c])));
}

const MAX_ZOOM = 12;

export class SkinEngine {
  /**
   * @param {HTMLCanvasElement|OffscreenCanvas} canvas
   * @param {object} options
   *   assets:  base URL of the asset folder (ends with "/")
   *   quality: "high" (2048 composites) | "low" (1024 and small textures) | "auto"
   *   progressive: show a "low" version first, then upgrade to the target quality (default true)
   *   onUpgrade: called when the upgraded version is on screen
   *   preserveDrawingBuffer: keep the frame for screenshots
   */
  static async create(canvas, options = {}) {
    return new SkinEngine(canvas, options);
  }

  /** The composite shader of a paint (csgo_customweapon, csgo_customglove), loaded once. */
  compositor(name) {
    return this.cached(`compositor:${name}`, async () => {
      const index = await this.fetchJson(`shaders/${name}/index.json`);
      return new Compositor(this.gl, index, path => this.fetchText(path));
    });
  }

  constructor(canvas, options) {
    this.canvas = canvas;
    this.assets = options.assets ?? "assets/";
    this.targetQuality = options.quality && options.quality !== "auto" ? options.quality : defaultQuality();
    this.quality = options.progressive === false ? this.targetQuality : "low";
    this.onUpgrade = options.onUpgrade ?? null;
    this.prepareToken = 0;
    this.gl = createContext(canvas, { preserveDrawingBuffer: !!options.preserveDrawingBuffer });
    this.renderer = new WeaponRenderer(this.gl);
    this.cache = new Map();
    this.textures = new Map();
    this.defaults = {
      white: solidTexture(this.gl, [1, 1, 1, 1]),
      normal: solidTexture(this.gl, [0.5, 0.5, 0, 1]),
      black: solidTexture(this.gl, [0, 0, 0, 1]),
      clear: solidTexture(this.gl, [0, 0, 0, 0], true),
    };
    this.stickerSampler = createSampler(this.gl, { filter: "trilinear", wrapU: "wrap", wrapV: "wrap" }, this.gl.getExtension("EXT_texture_filter_anisotropic"));
    this.meshSampler = createSampler(this.gl, { filter: "trilinear", wrapU: "wrap", wrapV: "wrap" }, this.gl.getExtension("EXT_texture_filter_anisotropic"));
    this.orbit = { yaw: 0, pitch: 0, distance: 1, target: [0, 0, 0], fov: 0.5 };
    this.item = null;
    this.clock = null;  // seconds, for things that move by themselves (liquids); null: still
  }

  // -- loading ------------------------------------------------------------------------------

  url(path) {
    return new URL(path, new URL(this.assets, globalThis.location?.href ?? "http://localhost/")).href;
  }

  cached(key, load) {
    if (!this.cache.has(key)) {
      const promise = load();
      promise.catch(() => this.cache.delete(key));
      this.cache.set(key, promise);
    }
    return this.cache.get(key);
  }

  async fetchOk(path) {
    const res = await fetch(this.url(path));
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res;
  }

  fetchJson(path) { return this.cached(`json:${path}`, () => this.fetchOk(path).then(r => r.json())); }
  fetchText(path) { return this.cached(`text:${path}`, () => this.fetchOk(path).then(r => r.text())); }

  /** GL texture of a texture reference ({url, small}), decoded off the main thread. */
  texture(ref, srgb) {
    if (!ref?.url) return Promise.resolve(null);
    const path = this.quality === "low" && ref.small ? ref.small : ref.url;
    const key = `${path}:${srgb ? "srgb" : "linear"}`;
    if (!this.textures.has(key)) {
      const promise = this.decode(ref, path, srgb);
      promise.catch(() => this.textures.delete(key));
      this.textures.set(key, promise);
    }
    return this.textures.get(key);
  }

  async decode(ref, path, srgb) {
    const res = await this.fetchOk(path);
    if (ref.format === "rgb16f") return createHalfFloatTexture(this.gl, new Uint16Array(await res.arrayBuffer()), ref.width, ref.height);
    const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    const tex = createTexture(this.gl, bitmap, { srgb });
    bitmap.close?.();
    return tex;
  }

  async mesh(path) {
    return this.cached(`mesh:${path}`, async () => uploadGlb(this.gl, await (await this.fetchOk(path)).arrayBuffer()));
  }

  /**
   * Loads and draws an item.
   * @param {object} item { weapon, paint, seed = 0, wear = 0, variant? ("hd" | "legacy") }
   */
  async load({ weapon, paint, seed = 0, wear = 0, variant, stattrak, stickers, keychains }) {
    const [weaponData, paintData] = await Promise.all([
      this.fetchJson(`weapons/${weapon}.json`),
      paint ? this.fetchJson(`paints/${paint}.json`) : null,
    ]);
    const models = weaponData.models;
    const chosen = variant ?? (paintData?.legacyModel && models.legacy ? "legacy" : "hd");
    const model = models[chosen] ?? models.hd ?? Object.values(models)[0];
    const primitives = await this.mesh(model.mesh);

    const parts = model.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {} }));
    parts.push(...await this.charmParts(weaponData, chosen, keychains));
    const first = this.item === null || this.item.weapon !== weapon || (this.item.stattrak === null) !== (statTrakValue(stattrak) === null);
    this.item = { weapon, paint, seed, wear, variant: chosen, weaponData, paintData, parts, stattrak: statTrakValue(stattrak),
      stickers: stickerList(stickers), keychains: keychains ?? [],
      pendulum: weaponData.liquidPendulum ? new LiquidPendulum(weaponData.liquidPendulum) : null };
    await Promise.all([this.prepare(), this.prepareStickers()]);
    if (first) this.frame();
    this.render();
    if (this.quality !== this.targetQuality) this.upgrade();
    return this.item;
  }

  /**
   * The parts of a charm hanging on the weapon (an inspect link's keychains[0]): the charm's own
   * model, placed by charmMatrix, painted with its pattern. Not counted when framing the view.
   */
  async charmParts(weaponData, variant, keychains) {
    const keychain = keychains?.[0];
    const frame = weaponData.keychain?.[variant] ?? weaponData.keychain?.hd;
    if (!keychain?.stickerId || !frame) return [];
    const index = await this.fetchJson("index.json");
    const name = Object.entries(index.weapons).find(([, w]) => w.charmId === keychain.stickerId)?.[0];
    if (!name) return [];
    const charm = await this.fetchJson(`weapons/${name}.json`);
    const model = charm.models.hd ?? Object.values(charm.models)[0];
    const primitives = await this.mesh(model.mesh);
    const matrix = charmMatrix(frame, keychain);
    return model.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {}, model: matrix,
      seed: keychain.pattern ?? 0, attached: true }));
  }

  /**
   * Shows the item in one of the game's scenes (environments/index.json: "italy", "dust2"...):
   * its image behind the item, its light in the reflections and through glass; null goes back to
   * the studio. Resolves once it is shown; unknown names reject.
   */
  async setEnvironment(name) {
    if (!name) {
      this.renderer.envMap = null;
      this.render();
      return;
    }
    const index = await this.fetchJson("environments/index.json");
    const entry = index[name];
    if (!entry) throw new Error(`unknown environment "${name}"`);
    const map = await this.cached(`env:${name}`, async () => {
      const [bin, bitmap] = await Promise.all([
        this.fetchOk(entry.env).then(r => r.arrayBuffer()),
        this.fetchOk(entry.image).then(r => r.blob()).then(b => createImageBitmap(b)),
      ]);
      let offset = 0;
      const levels = entry.levels.map(([width, height]) => {
        const data = new Uint16Array(bin, offset, width * height * 3);
        offset += width * height * 3 * 2;
        return { data, width, height };
      });
      const photo = entry.imageKind === "photo";
      return { env: createMipChainTexture(this.gl, levels), image: createTexture(this.gl, bitmap, { srgb: false, mipmaps: photo }),
        levels: levels.length, photo, imageAspect: bitmap.width / bitmap.height };
    });
    this.renderer.envMap = map;
    this.render();
  }

  /**
   * The backdrop the canvas is shown over: three sRGB colors (0-1) of its radial gradient (centre,
   * middle, corners; viewer/backgrounds.js), or null. Materials that show what is behind them
   * (csgo_simple_liquid's glass) show it.
   */
  setBackdrop(colors) {
    this.renderer.backdrop = colors ?? null;
    this.render();
  }

  /**
   * Resolves once the GPU has finished the work sent so far (checked once per frame, without
   * blocking). Waiting for it before sending the next repaint keeps the GPU's queue at one
   * repaint: on a slow GPU, repaints get fewer instead of piling up and delaying the page.
   */
  idle() {
    const gl = this.gl;
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) return Promise.resolve();
    gl.flush();
    return new Promise(resolve => {
      const check = () => {
        const status = gl.isContextLost() ? gl.ALREADY_SIGNALED : gl.clientWaitSync(fence, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) return requestAnimationFrame(check);
        gl.deleteSync(fence);
        resolve();
      };
      requestAnimationFrame(check);
    });
  }

  /** Switches to the target quality in the background once the first version is shown. */
  async upgrade() {
    const item = this.item;
    this.quality = this.targetQuality;
    await this.prepare();
    if (this.item !== item) return;  // another item was loaded meanwhile
    this.render();
    this.onUpgrade?.(this.item);
  }

  /** Changes seed and/or wear of the loaded item (fast path). */
  /**
   * Changes seed, wear or StatTrak counter of the loaded item: a repaint, nothing to download.
   * draft: paints at a lower resolution (a quarter of the GPU work), for changes made while
   * dragging a slider; the last change is then repainted without it.
   */
  async setItem({ seed, wear, stattrak, stickers } = {}, { draft = false } = {}) {
    if (!this.item) return;
    this.draft = draft;
    if (seed !== undefined) this.item.seed = seed;
    if (wear !== undefined) this.item.wear = wear;
    this.item.stattrak = statTrakValue(stattrak);
    if (stickers !== undefined) {
      this.item.stickers = stickerList(stickers);
      await this.prepareStickers();
      if (seed === undefined && wear === undefined) { this.render(); return; }
    }
    await this.prepare();
    this.render();
  }

  /**
   * The item's stickers: their materials (stickers/<id>.json), their textures as layers of
   * texture arrays (one layer per sticker, render/weapon.js), and each csgo_weapon part's values.
   */
  async prepareStickers() {
    const item = this.item;
    const stickers = item.stickers;
    if (!stickers.length) {
      this.renderer.stickers = null;
      for (const part of item.parts) part.stickers = null;
      return;
    }
    const data = await Promise.all(stickers.map(s => this.fetchJson(`stickers/${s.id}.json`).catch(() => null)));
    const key = stickers.map(s => s.id).join(",") + ":" + this.quality;
    const arrays = await this.cached(`stickers:${key}`, async () => {
      const load = async (name, srgb, fallback) => Promise.all(data.map(async d => (await this.texture(d?.values?.[name], srgb)) ?? fallback));
      const [color, nr, sfx, spectrum, glitter] = await Promise.all([
        load("g_tColor", true, this.defaults.clear), load("g_tNormalRoughness", false, this.defaults.normal),
        load("g_tSfxMask", false, this.defaults.black), load("g_tHoloSpectrum", true, this.defaults.white),
        load("g_tGlitterNormal", false, this.defaults.normal),
      ]);
      const gl = this.gl;
      return {
        color: createTextureArray(gl, color, { srgb: true }), nr: createTextureArray(gl, nr),
        sfx: createTextureArray(gl, sfx), spectrum: createTextureArray(gl, spectrum, { srgb: true }),
        glitter: createTextureArray(gl, glitter),
      };
    });
    if (item !== this.item) return;
    let scratches = null;
    await Promise.all(item.parts.map(async part => {
      const target = part.info.target ?? {};
      if (!target.F_STICKERS || !part.primitive.stickerUv) { part.stickers = null; return; }
      const [inputs, scratch] = await Promise.all([this.texture(target.g_tStickerWepInputs, false),
        this.texture(target.g_tStickerScratches, false)]);
      scratches ??= scratch;
      const slots = item.weaponData.stickerSlots?.[item.variant] ?? null;
      part.stickers = inputs ? { ...stickerUniforms(target, stickers, data, slots), inputs } : null;
    }));
    this.renderer.stickers = { arrays, scratches: scratches ?? this.defaults.white, sampler: this.stickerSampler, count: stickers.length };
  }

  /** Runs the paint recipe of each part and the composite passes. */
  async prepare() {
    // Only the latest call may write: an older one (e.g. a seed change while textures load) stops at its next step.
    const token = ++this.prepareToken;
    const current = () => token === this.prepareToken;
    const { paintData, parts, seed, wear } = this.item;
    const style = paintData?.style ?? 0;
    await Promise.all(parts.map(async part => {
      const target = part.info.target;
      if (part.info.role !== "paint" || !paintData || !paintApplies(paintData.recipe, part.info.attributes)) {
        const [albedo, roughMetal, normal, occlusion, tintMask, glitter, selfIllum] = await Promise.all([
          this.texture(target.g_tColor, true), this.texture(target.g_tMetalness, false),
          this.texture(target.g_tNormal, false), this.texture(target.g_tAmbientOcclusion, false),
          this.texture(target.g_tTintMask, false), this.texture(target.g_tGlitterNormal, false),
          this.texture(target.g_tSelfIllumMask, false),
        ]);
        if (!current()) return;
        part.textures = {
          albedo: albedo ?? this.defaults.white, roughMetal: roughMetal ?? this.defaults.white,
          normal: normal ?? this.defaults.normal, occlusion: occlusion ?? this.defaults.white,
          tintMask: tintMask ?? this.defaults.white, glitter: glitter ?? this.defaults.normal,
          selfIllum: selfIllum ?? this.defaults.white,
        };
        const first = v => (Array.isArray(v) ? v[0] : v) ?? 0;
        // csgo_weapon's self-illumination (the StatTrak display), alpha test and depth bias
        part.selfIllum = first(target.F_SELF_ILLUM) ? first(target.g_flSelfIllumBrightness) || 1 : 0;
        part.alphaTest = first(target.F_ALPHA_TEST) ? first(target.g_flAlphaTestReference) || 0.5 : 0;
        part.zBias = first(target.g_flZBias);
        part.roughMetalSrgb = false;
        const shader = part.info.shader ?? "";
        part.layout = shader.startsWith("csgo_character") ? 1 : shader === "csgo_weapon" ? 2 : shader === "csgo_simple_liquid" ? 3 : 0;
        part.adjustments = colorAdjustments(target, part.info.dynamic, part.seed ?? seed);
        part.liquidValues = part.layout === 3 ? liquidValues(target, part.info.dynamic) : null;  // per view, in render()
        part.pearlescentScale = part.adjustments.pearlescentScale;
        part.iridescence = part.adjustments.iridescence;
        return;
      }

      const model = { target, attributes: { composite_inputs: part.info.compositeInputs }, targetAttributes: part.info.attributes };
      const result = runRecipe(paintData.recipe, model, { seed, wear });
      const compositor = await this.compositor(paintData.compositeShader ?? "csgo_customweapon");
      const shaders = compositor.index;
      const cap = this.quality === "low" || this.draft ? 1024 : 2048;
      const rendered = {};
      for (const pass of result.passes) {
        const combo = staticCombo(pass.values, shaders.combos);
        const program = await compositor.program(String(staticComboId(combo, shaders.combos)));
        const srgbOf = n => readsSrgb(n, style, shaders.srgbTextures, shaders.shader, pass.values);
        const fallback = n => (/Normal\d?$/.test(n) ? this.defaults.normal : this.defaults.white);
        const load = async n => (await this.texture(pass.values[n], srgbOf(n))) ?? fallback(n);
        // a "layers" binding (texture array) is built from its layers' textures
        const bound = await Promise.all(program.textures.map(async b => {
          if (!b.layers) return load(b.texture);
          const layers = await Promise.all(b.layers.map(load));
          const key = b.layers.map(n => pass.values[n]?.url ?? n).join("|") + (srgbOf(b.layers[0]) ? ":srgb" : "");
          return compositor.layerArray(key, layers, srgbOf(b.layers[0]));
        }));
        const byBinding = new Map(program.textures.map((b, i) => [b, bound[i]]));
        const uniforms = shaderUniforms(pass.values, shaders.defaults, shaders.shader);
        if (!current()) return;
        const size = Math.min(cap, pass.resolution || cap);
        const rt = compositor.target(`${parts.indexOf(part)}:${pass.target}`, size);
        compositor.draw(program, uniforms, b => byBinding.get(b), rt);
        rendered[pass.target] = rt.texture;
      }
      const material = result.material;
      // A slot the recipe generated (gloves also generate their normal and occlusion maps) uses its pass.
      const slot = async (name, srgb) => rendered[name] && material[name]?.generated !== undefined
        ? rendered[name]
        : this.texture(material[name]?.texture ? material[name] : target[name], srgb);
      const [normal, occlusion] = await Promise.all([slot("g_tNormal", false), slot("g_tAmbientOcclusion", false)]);
      if (!current()) return;
      part.textures = {
        albedo: rendered.g_tColor ?? this.defaults.white,
        roughMetal: rendered.g_tMetalness ?? this.defaults.white,
        normal: normal ?? this.defaults.normal,
        occlusion: occlusion ?? this.defaults.white,
      };
      const generated = name => rendered[name] !== undefined && material[name]?.generated !== undefined;
      part.roughMetalSrgb = true;
      part.normalSrgb = generated("g_tNormal");
      part.occlusionSrgb = generated("g_tAmbientOcclusion");
      const first = v => (Array.isArray(v) ? v[0] : v) ?? 0;
      // Gloves render with csgo_character: roughness in the normal map, cloth sheen.
      part.layout = shaders.shader === "csgo_customglove" ? 1 : 0;
      part.sheenScale = part.layout ? first(material.g_flSheenScale ?? 0.667) : 0;
      part.pearlescentScale = first(material.g_flPearlescentScale);
      part.iridescence = first(material.F_IRIDESCENCE)
        ? [first(material.g_flIridescentStrength), first(material.g_flIridescentScale), first(material.g_flIridescentHueShift)]
        : [0, 0, 0];
      part.rolled = result.rolled;
    }));
  }

  // -- camera and drawing ---------------------------------------------------------------------

  /**
   * Frames the weapon from its side: the camera looks along the model's thinnest axis, the
   * longest axis runs across the screen and the remaining one points up. Guns are modelled
   * lying down and knives standing up; both end up horizontal.
   */
  frame() {
    const bounds = this.item.parts.filter(p => !p.attached).reduce((b, p) => ({
      min: b.min.map((v, i) => Math.min(v, p.primitive.bounds.min[i])),
      max: b.max.map((v, i) => Math.max(v, p.primitive.bounds.max[i])),
    }), { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
    const size = vec3.sub(bounds.max, bounds.min);
    const unit = i => [0, 1, 2].map(k => (k === i ? 1 : 0));
    const centre = vec3.scale(vec3.add(bounds.min, bounds.max), 0.5);
    const [thin, mid] = [0, 1, 2].sort((a, b) => size[a] - size[b]);
    const view = this.item.weaponData.view;
    if (view) {
      // items the pipeline posed (gloves, charms, dual pistols) carry their camera
      this.orbit.front = view.front;
      this.orbit.up = view.up;
    } else {
      this.orbit.front = unit(thin);
      this.orbit.up = unit(mid);
    }
    // The item turns round the centre of its surface, which never moves: a point on the item
    // (the bounding box centre can be in the air, beside a pistol's grip).
    const shown = this.item.parts.filter(p => !p.attached && (p.info.role !== "stattrak" || this.item.stattrak !== null));
    const area = shown.reduce((sum, p) => sum + p.primitive.surface.area, 0);
    const pivot = area > 0
      ? shown.reduce((c, p) => vec3.add(c, vec3.scale(p.primitive.surface.centroid, p.primitive.surface.area / area)), [0, 0, 0])
      : centre;
    this.orbit.target = pivot;
    this.orbit.radius = vec3.length(size) / 2;
    // the box seen from the pivot: its half size on each axis, round the pivot
    this.orbit.size = [0, 1, 2].map(i => 2 * Math.max(bounds.max[i] - pivot[i], pivot[i] - bounds.min[i]));
    this.orbit.crop = { x: 0, y: 0, zoom: 1 };
    this.orbit.yaw = this.statTrakFacesAway() ? Math.PI : 0;
    this.orbit.pitch = 0.08;
    this.fit();
  }

  /**
   * A StatTrak item whose counter faces away from the default view (knives have it engraved on
   * one face of the blade): the view turns round to show it.
   */
  statTrakFacesAway() {
    if (this.item.stattrak === null) return false;
    // (the Karambit and Talon show both faces: one of their counters always faces the camera)
    const displays = this.item.parts.filter(p => p.info.role === "stattrak" && p.info.target?.F_STATTRAK && p.info.facing);
    return displays.length > 0 && displays.every(d => vec3.dot(d.info.facing, this.orbit.front) < -0.3);
  }

  /** Distance at which the box fills the view with a small margin, for the current angles. */
  fit(margin = 1.8) {
    const { right, up, forward } = this.basis();
    const half = this.orbit.size.map(v => v / 2);
    const extent = axis => half.reduce((sum, h, i) => sum + Math.abs(axis[i]) * h, 0);
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const tanY = Math.tan(this.verticalFov() / 2);
    const distance = Math.max(extent(right) / (tanY * aspect), extent(up) / tanY);
    this.orbit.distance = distance * margin + extent(forward);
  }

  /**
   * Zooms the camera by `factor` (< 1 closer), towards the point under (x, y) (-1..1 from the
   * canvas centre, y up), like a lens: the item does not move, and the view never gets wider than
   * the first one (zooming out stops there).
   */
  zoomAt(factor, x = 0, y = 0) {
    const crop = this.orbit.crop ??= { x: 0, y: 0, zoom: 1 };
    const zoom = Math.min(MAX_ZOOM, Math.max(1, crop.zoom / factor));
    // the point under the pointer, in the first view's coordinates, stays under it
    const qx = crop.x + x / crop.zoom, qy = crop.y + y / crop.zoom;
    Object.assign(crop, { zoom, x: qx - x / zoom, y: qy - y / zoom });
    this.clampCrop();
  }

  /**
   * Moves the zoomed camera across the view by (dx, dy) in -1..1 units of the canvas: the view
   * follows the pointer, within the first view (nothing moves when not zoomed).
   */
  pan(dx, dy) {
    const crop = this.orbit.crop ??= { x: 0, y: 0, zoom: 1 };
    crop.x -= dx / crop.zoom;
    crop.y -= dy / crop.zoom;
    this.clampCrop();
  }

  /** Keeps the zoomed part of the view inside the first view. */
  clampCrop() {
    const crop = this.orbit.crop;
    const room = 1 - 1 / crop.zoom;
    crop.x = Math.max(-room, Math.min(room, crop.x));
    crop.y = Math.max(-room, Math.min(room, crop.y));
  }

  verticalFov() {
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const fov = this.orbit.fov;
    return aspect < 1 ? 2 * Math.atan(Math.tan(fov / 2) / aspect) : fov;
  }

  /** Camera axes for the orbit angles, in the weapon's frame (front = side view, up = screen up). */
  /**
   * Turns the item in front of the camera, as the game's inspect view does: a drag across turns
   * it round its own vertical axis, a drag up or down tips it towards or away from the viewer,
   * with no limit (it can be turned upside down) and never rolled sideways. dx, dy in radians;
   * upside down, a drag right still turns the side facing the viewer to the right. The lights
   * and the backdrop stay where they are.
   */
  turn(dx, dy) {
    this.orbit.pitch += dy;
    this.orbit.yaw -= dx * (Math.cos(this.orbit.pitch) >= 0 ? 1 : -1);
  }

  basis() {
    // turn (yaw) round the item's up axis, then tip (pitch) round the screen's horizontal axis:
    // any angles, never a roll
    const { yaw, pitch, front = [0, 0, 1], up: frameUp = [0, 1, 0] } = this.orbit;
    const side = vec3.cross(frameUp, front);
    const turned = vec3.add(vec3.scale(front, Math.cos(yaw)), vec3.scale(side, Math.sin(yaw)));
    const forward = vec3.normalize(vec3.add(vec3.scale(turned, Math.cos(pitch)), vec3.scale(frameUp, Math.sin(pitch))));
    const up = vec3.normalize(vec3.sub(vec3.scale(frameUp, Math.cos(pitch)), vec3.scale(turned, Math.sin(pitch))));
    return { forward, right: vec3.normalize(vec3.cross(up, forward)), up };
  }

  /**
   * Sets the view relative to the default side framing: yaw and pitch in degrees,
   * zoom > 1 moves closer. Used by the screenshot service for repeatable angles.
   */
  setView({ yaw = 0, pitch = 0, zoom = 1, span } = {}) {
    this.frame();
    this.orbit.yaw += (yaw * Math.PI) / 180;
    this.orbit.pitch += (pitch * Math.PI) / 180;
    this.fit();
    if (span) {
      // Fixed framing: the view is `span` model units wide whatever the weapon, like the game's
      // inspect camera (a pistol then looks smaller than a rifle).
      const aspect = this.canvas.width / Math.max(1, this.canvas.height);
      this.orbit.distance = span / 2 / (Math.tan(this.verticalFov() / 2) * aspect);
    }
    this.orbit.distance /= zoom;
  }

  camera() {
    const { distance, target } = this.orbit;
    const { forward, right, up } = this.basis();
    const position = vec3.add(target, vec3.scale(forward, distance));
    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const radius = this.orbit.radius ?? 1;
    const near = Math.max(0.01, distance - radius * 2);
    const lens = perspective(this.verticalFov(), aspect, near, distance + radius * 2);
    // the camera's zoom: a part of the first view (centre crop.x, crop.y; crop.zoom times larger)
    const crop = this.orbit.crop ?? { x: 0, y: 0, zoom: 1 };
    const z = crop.zoom;
    const proj = multiply([z, 0, 0, 0, 0, z, 0, 0, 0, 0, 1, 0, -crop.x * z, -crop.y * z, 0, 1], lens);
    const tanUp = Math.tan(this.verticalFov() / 2);
    return { viewProjection: multiply(proj, lookAt(position, target, up)), position, basis: [right, up, forward], tanHalfFov: [tanUp * aspect, tanUp], crop };
  }

  /** Whether the item moves by itself (a liquid): the page then calls tick() and render() each frame. */
  animated() {
    return Boolean(this.item?.parts.some(p => p.liquidValues));
  }

  /** Sets the clock that liquids move with (seconds; null keeps them still, as in screenshots). */
  tick(seconds) {
    this.clock = seconds;
  }

  render() {
    if (!this.item) return;
    // parts still being painted (a newer prepare() took over) are not drawn yet; the StatTrak
    // module only on StatTrak items, its display showing the counter
    const stattrak = this.item.stattrak;
    const parts = this.item.parts
      .filter(p => p.textures?.albedo && (p.info.role !== "stattrak" || stattrak !== null))
      .map(p => ({ ...p, sampler: this.meshSampler, statTrak: p.info.target?.F_STATTRAK ? stattrak : -1 }));
    const view = this.basis();
    const pendulum = this.item.pendulum;
    let boneUp = null;
    if (pendulum && this.clock !== null) {
      // the game moves the cloth by its static nodes (a charm by its ring): the bone moves as
      // if the item turned round them
      const bone = LiquidPendulum.toView(pendulum.anchor, pendulum.hold, view);
      pendulum.step(this.clock, bone);
      const up = pendulum.up(bone);
      boneUp = vec3.add(vec3.add(vec3.scale(view.right, up[0]), vec3.scale(view.up, up[1])), vec3.scale(view.forward, up[2]));
    }
    for (const p of parts) if (p.liquidValues) p.liquid = p.liquidValues(p.seed ?? this.item.seed, view, boneUp);
    this.renderer.time = this.clock ?? 0;
    this.renderer.draw(parts, this.camera(), [this.canvas.width, this.canvas.height]);
  }

  /** Resizes the drawing buffer to the canvas' CSS size (call on resize). */
  resize(width, height, pixelRatio = 1) {
    // The framing depends on the aspect ratio: frame again, keeping the user's zoom.
    let zoom = null;
    if (this.item && this.orbit.size) {
      const distance = this.orbit.distance;
      this.fit();
      zoom = distance / this.orbit.distance;
    }
    this.canvas.width = Math.max(1, Math.round(width * pixelRatio));
    this.canvas.height = Math.max(1, Math.round(height * pixelRatio));
    if (zoom) {
      this.fit();
      this.orbit.distance *= zoom;
    }
    this.render();
  }
}
