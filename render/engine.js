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
import { texCoordTransform } from "../core/transform.js";
import { readsSrgb, shaderUniforms, srgbToLinear, staticCombo, staticComboId } from "../core/shader-values.js";
import { evaluate } from "../core/expression.js";
import { Compositor } from "./composite.js";
import { createContext, createHalfFloatTexture, createMipChainTexture, createSampler, createTexture, createTextureArray, solidTexture } from "./gl.js";
import { uploadGlb } from "./glb.js";
import { lookAt, multiply, perspective, vec3 } from "./math.js";
import { LIQUID_DEFAULTS, LIQUID_SCALARS, WeaponRenderer } from "./weapon.js";
import { GAME_RIGS } from "./game-lights.js";

// An 8x8 AVIF for avifSupport(): its left half (200, 100, 50) with alpha 0, its right half (10, 220, 120) opaque.
const AVIF_PROBE = "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHJAAAAPQACAAAAAQAAAa4AAAAbAAAAQmlpbmYAAAAAAAIAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgABAAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAACAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAAE2NvbHJuY2x4AAEADQAGgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABgbWRhdBIACgUYCL9lUDIQEMAAAQDHnk15N41ii/1kgBIACgg4CL9tAQ0GkDIvEQIjUoAA8gAAEMWySpjBmujCO5T342pifjSunObfmPOdEFEtTkXbc+dhwF+p0GI=";

// Uploads while an item is shown (SkinEngine.upload): pixels per band (2048 x 64), milliseconds of bands per frame.
const UPLOAD_BAND = 2048 * 64, UPLOAD_BUDGET = 3;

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
    // csgo_weapon's detail texture (charms: an art the pattern turns, moves and scales)
    detail: values.g_tDetail ? {
      blend: first(values.g_fDetailBlendFactor, 1), mask: first(values.g_bMaskDetailTextureByTintMask, 0) ? 1 : 0,
      mode: first(values.g_nDetailBlendMode, 0) === 1 ? 1 : 0,
      xform: texCoordTransform(first(values.g_vDetailTexCoordScale, 1), first(values.g_flDetailTexCoordRotation, 0),
        ...(Array.isArray(values.g_vDetailTexCoordOffset) ? values.g_vDetailTexCoordOffset.slice(0, 2) : [0, 0])),
    } : null,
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
    offsetX: s.offsetX ?? 0, offsetY: s.offsetY ?? 0, tintId: s.tintId ?? 0,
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
function stickerUniforms(target, stickers, data, slots, tints = {}) {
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
    // a graffiti: its texture times the link's tint (stickers/tints.json), flag 512
    const hex = data[i]?.kind === "graffiti" ? tints[s.tintId] : null;
    tint.push(...(hex ? [1, 3, 5].map(k => srgbToLinear(parseInt(hex.slice(k, k + 2), 16) / 255))
      : Array.isArray(v.g_vColorTint) ? v.g_vColorTint.slice(0, 3).map(srgbToLinear) : [1, 1, 1]));
    flags.push(STICKER_FLAGS.reduce((f, [name, bit]) => (first(v[name]) ? f | bit : f), hex ? 512 : 0));
  });
  while (place.length < 20) place.push(0, 0, 0, 0);
  while (wear.length < 20) wear.push(0, 0, 0, 0);
  while (look.length < 20) look.push(0, 0, 0, 0);
  while (tint.length < 15) tint.push(1, 1, 1);
  while (flags.length < 5) flags.push(0);
  return { count: stickers.length, place: new Float32Array(place), wear: new Float32Array(wear), look: new Float32Array(look),
    tint: new Float32Array(tint), flags: new Int32Array(flags) };
}

/**
 * The patch uniforms of an agent's body (csgo_character F_PATCHES): a link's sticker slot k is the
 * material's patch k (g_vPatch<k>Offset, g_flPatch<k>Scale, Rotation in radians, Squash), on the
 * main UVs. Slots the material leaves at scale 0 are not drawn.
 */
function patchUniforms(target, patches) {
  const first = (v, d = 0) => (Array.isArray(v) ? v[0] : v) ?? d;
  const place = [], squash = [];
  patches.forEach(p => {
    const k = p.slot;
    const o = Array.isArray(target[`g_vPatch${k}Offset`]) ? target[`g_vPatch${k}Offset`] : [0, 0];
    place.push(o[0], o[1], first(target[`g_flPatch${k}Scale`]), first(target[`g_flPatch${k}Rotation`]) / (2 * Math.PI));
    squash.push(first(target[`g_flPatch${k}Squash`], 1));
  });
  while (place.length < 20) place.push(0, 0, 0, 0);
  while (squash.length < 5) squash.push(1);
  const zeros = n => new Float32Array(n);
  return { count: patches.length, place: new Float32Array(place), squash: new Float32Array(squash), wear: zeros(20), look: zeros(20),
    tint: new Float32Array(15).fill(1), flags: new Int32Array(5) };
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

// Shaders whose textures are read as csgo_vertexlitgeneric's: color, normal with roughness in
// blue, metalness in green (render/weapon.js layout 4).
const GENERIC_SHADERS = new Set(["csgo_vertexlitgeneric", "csgo_complex", "csgo_generic_blend", "generic"]);

const UPRIGHT_KINDS = new Set(["case", "collectible", "musickit", "agent"]);
const names = index => Object.keys(index);

/** Column-major 4x4 of a translation and a quaternion: [tx, ty, tz, qx, qy, qz, qw]. */
function trsColumns([tx, ty, tz, x, y, z, w]) {
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0,
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0,
    tx, ty, tz, 1,
  ];
}

/** Product of column-major 4x4 matrices. */
function mulColumns(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return out;
}

/** Between two local transforms [tx, ty, tz, qx, qy, qz, qw]: translations lerped, rotations nlerped. */
function blendTrs(a, b, k) {
  const sign = a[3] * b[3] + a[4] * b[4] + a[5] * b[5] + a[6] * b[6] < 0 ? -1 : 1;
  const out = new Array(7);
  for (let j = 0; j < 3; j++) out[j] = a[j] + (b[j] - a[j]) * k;
  for (let j = 3; j < 7; j++) out[j] = a[j] + (sign * b[j] - a[j]) * k;
  const l = Math.hypot(out[3], out[4], out[5], out[6]);
  for (let j = 3; j < 7; j++) out[j] /= l;
  return out;
}

const rowsToColumns = m => [0, 1, 2, 3].flatMap(c => [0, 1, 2, 3].map(r => m[r * 4 + c]));
const CARD_LIGHT = 2;
// the StatTrak display's digits: the game's bloom makes them glow about twice as bright as their
// self-illumination alone (measured on a CS2 capture, 2026-11-09); no bloom pass here, to stay fast
const STATTRAK_GLOW = 2.5;
const CARD_CORNER = 0.045;  // the sticker card's corner radius, share of its width (CS2 captures)
const CARD_STICKER_SCALE = 1.0;  // the sticker on its card: >1 leaves paper round it (fitted on CS2 captures)
// "game" lighting (the inspect view's own lights, render/game-lights.js): per kind of item, gains of
// its direct lights and of the room's light (the environment: the probes carry the map's baked
// lights). Fitted on CS2 captures (golden/compare.py, 2026-11-09, room = the Warehouse scene):
// weapons 45 against 42 with the studio, knives 47 against 29. Only these two are fitted: "auto"
// uses the game's lights for them in the Warehouse (the game's inspect room), the studio elsewhere.
const GAME_GAINS = { weapon: [4, 4], knife: [3, 8] };

/** Which of the game's inspect setups lights an item (render/game-lights.js). */
function rigKind(item) {
  const kind = item.weaponData?.kind;
  if (item.agent) return "agent";
  if (kind === "gloves") return "gloves";
  if (kind === "weapon") return /knife|bayonet/.test(item.weapon) ? "knife" : "weapon";
  return "display";
}
// holo stickers: spectrum offset for the game's view light, per inspect setup (fitted on CS2 captures:
// three holo stickers on their card, an AK-47 with a holo sticker)
const HOLO_SHIFT_CARD = 0.1, HOLO_SHIFT_WEAPON = 0.35;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** Inverse of a rigid column-major 4x4 (rotation and translation). */
// -- a charm swinging in first person -----------------------------------------------------------

const rotate3 = (m, v) => [m[0] * v[0] + m[4] * v[1] + m[8] * v[2], m[1] * v[0] + m[5] * v[1] + m[9] * v[2], m[2] * v[0] + m[6] * v[1] + m[10] * v[2]];
const unrotate3 = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[4] * v[0] + m[5] * v[1] + m[6] * v[2], m[8] * v[0] + m[9] * v[1] + m[10] * v[2]];
const transform3 = (m, v) => rotate3(m, v).map((c, i) => c + m[12 + i]);
const unit3 = v => { const l = Math.hypot(...v) || 1; return v.map(c => c / l); };
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Column-major rotation taking unit vector a onto unit vector b. */
function rotationBetween(a, b) {
  const v = cross3(a, b), c = dot3(a, b);
  if (c < -0.9999) return [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const k = 1 / (1 + c);
  return [v[0] * v[0] * k + c, v[1] * v[0] * k + v[2], v[2] * v[0] * k - v[1], 0,
    v[0] * v[1] * k - v[2], v[1] * v[1] * k + c, v[2] * v[1] * k + v[0], 0,
    v[0] * v[2] * k + v[1], v[1] * v[2] * k - v[0], v[2] * v[2] * k + c, 0, 0, 0, 0, 1];
}

// A charm on its ring swings as a damped pendulum (length about 1.5 inches, the clips' units):
// it hangs along gravity, taken as its rest direction with the weapon as held at the clip's start,
// and lags behind the weapon's turns and moves (the ring's acceleration as a pseudo force).
const CHARM_STIFFNESS = 386 / 1.5, CHARM_DAMPING = 3;

/** The charm's matrix in the weapon's frame at this frame of the inspect clip (anim.swing: its state). */
function swingCharm(anim, rigid, base, frame) {
  const fps = anim.header.fps ?? 30;
  const pivot = [base[12], base[13], base[14]];
  const rest = unit3([-base[4], -base[5], -base[6]]);  // the charm model's down (-y): how it hangs at rest
  const ring = transform3(rigid, pivot);
  let s = anim.swing;
  const dt = s ? (frame - s.frame) / fps : 0;
  if (!s || dt < 0 || dt > 0.25) {  // the first frame, or a jump (seek, loop): at rest
    const down = rotate3(rigid, rest);
    s = anim.swing = { frame, gravity: s?.gravity ?? down, dir: down, vel: [0, 0, 0], ring, ringVel: [0, 0, 0] };
  } else if (dt > 0) {
    const ringVel = ring.map((c, i) => (c - s.ring[i]) / dt);
    const accel = ringVel.map((c, i) => (c - s.ringVel[i]) / dt);
    const steps = Math.ceil(dt * 240), h = dt / steps;
    for (let n = 0; n < steps; n++) {
      // gravity minus the ring's acceleration, the part across the string pulls the charm round
      const g = s.gravity.map((c, i) => c * 386 - accel[i] * 0.5);
      const across = g.map((c, i) => c - s.dir[i] * dot3(g, s.dir));
      s.vel = s.vel.map((v, i) => v + (across[i] * CHARM_STIFFNESS / 386 - v * CHARM_DAMPING) * h);
      s.dir = unit3(s.dir.map((c, i) => c + s.vel[i] * h));
      const along = dot3(s.vel, s.dir);
      s.vel = s.vel.map((v, i) => v - s.dir[i] * along);
    }
    s.frame = frame; s.ring = ring; s.ringVel = ringVel;
  }
  // the swing: the rest direction turned onto the current one, about the ring
  const r = rotationBetween(rest, unit3(unrotate3(rigid, s.dir)));
  const toRing = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, pivot[0], pivot[1], pivot[2], 1];
  const fromRing = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -pivot[0], -pivot[1], -pivot[2], 1];
  return mulColumns(mulColumns(mulColumns(toRing, r), fromRing), base);
}

function invertRigid(m) {
  const r = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
  const t = [m[12], m[13], m[14]];
  r[12] = -(r[0] * t[0] + r[4] * t[1] + r[8] * t[2]);
  r[13] = -(r[1] * t[0] + r[5] * t[1] + r[9] * t[2]);
  r[14] = -(r[2] * t[0] + r[6] * t[1] + r[10] * t[2]);
  return r;
}

/** Quaternion [x, y, z, w] of the rotation of a column-major 4x4. */
function quatOf(m) {
  const [m00, m10, m20, , m01, m11, m21, , m02, m12, m22] = m;
  const t = m00 + m11 + m22;
  if (t > 0) { const s = 0.5 / Math.sqrt(t + 1); return [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
  if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); return [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
  if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); return [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
  const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
  return [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
}

/**
 * The world matrix of a forearm twist bone (arm_lower_<side>_TWIST, _TWIST1), which the
 * viewmodel clips do not carry (the game drives them procedurally): the forearm's world times
 * a share of the hand's twist round the forearm's axis (the bones' x), the share being how far
 * along the forearm the twist bone sits, times the twist bone's own bind (local).
 */
function twistWorld(forearm, hand, twistBind, handBind) {
  // the hand's rotation relative to the forearm, from its bind: D = local(hand) * bind(hand)^-1
  const local = mulColumns(invertRigid(forearm), hand);
  const d = mulColumns(local, invertRigid(trsColumns(handBind)));
  const q = quatOf(d);
  let angle = 2 * Math.atan2(q[0], q[3]);  // its twist round x
  if (angle > Math.PI) angle -= 2 * Math.PI;
  if (angle < -Math.PI) angle += 2 * Math.PI;
  const share = Math.min(1, Math.max(0, twistBind[0] / (handBind[0] || 1)));
  const half = (angle * share) / 2;
  const twist = trsColumns([0, 0, 0, Math.sin(half), 0, 0, Math.cos(half)]);
  return mulColumns(mulColumns(forearm, twist), trsColumns(twistBind));
}

/**
 * The world matrices (column-major) of a skeleton's bones in a pose (poses/<name>.json: local
 * [t, q] per bone name; bones it does not name keep their bind pose).
 */
function poseWorlds(skeleton, pose = {}) {
  const world = new Array(skeleton.bones.length);
  const of = i => {
    if (!world[i]) {
      const local = trsColumns(pose[skeleton.bones[i]] ?? skeleton.bind[i]);
      const p = skeleton.parents[i];
      world[i] = p >= 0 ? mulColumns(of(p), local) : local;
    }
    return world[i];
  };
  skeleton.bones.forEach((_, i) => of(i));
  return world;
}

// The buy menu pose of each weapon (poses/<team>_buymenu_<key>...): keys that differ from the
// weapon's name. Knives and the rest fall back to the main menu idles of their class.
// Keys tried in order; a weapon without a pose of its own takes one of its class.
const BUY_POSE_KEYS = { ak47: ["ak"], glock: ["glock18"], cz75a: ["cz75"], m4a1_silencer: ["m4a1"], m4a1: ["m4a4", "m4a1"],
  revolver: ["revolver"], sg556: ["sg556"], aug: ["aug"], famas: ["famas"], galilar: ["galilar"], ssg08: ["ssg08", "awp"],
  scar20: ["scar20", "g3sg1"], g3sg1: ["g3sg1", "scar20"], mag7: ["mag7"], sawedoff: ["sawedoff", "nova"] };
const CLASS_POSES = [[/^(mp7|mp9|mp5sd|p90|bizon|ump45|mac10)$/, "mp7"], [/^(nova|xm1014|mag7|sawedoff)$/, "nova"],
  [/^(m249|negev)$/, "m249"], [/^(awp|ssg08|scar20|g3sg1)$/, "awp"], [/^(glock|hkp2000|usp_silencer|p250|fiveseven|tec9|cz75a|deagle|revolver|elite|taser)$/, "deagle"],
  [/./, "ak"]];

/** A skeleton's inverse bind matrices, column-major: converted once (they are read for every bone of every frame). */
function inverseBind(skeleton) {
  return (skeleton.inverseBindColumns ??= skeleton.inverseBind.map(rowsToColumns));
}

const MAX_ZOOM = 12;
const VIEWMODEL = { fov: 60, offset: [1, 1, -1] };
// a knife is held low: with the defaults little more than the hands shows. The
// game's settings (viewmodel_fov 54 to 68, offsets -2 to 2) allow raising it: up as far as they
// go and slightly closer, the forearms then come into view from the bottom corners.
const VIEWMODEL_KNIFE = { fov: 56, offset: [1, 1, 2] };
const BARE_ARMS = /\/shared\/arms\/bare_arms\//;  // forearm skin: an agent's own, or the plain one gloves come with
const SHARED_ARMS = /^characters\/models\/shared\/arms\//;  // an agent's default gloves and bare arms
// the gloves' inspect: the game shows it through the "cam_gloves" camera of its inspect scenes
// (maps/warehouse_vanity: vertical FOV 40 at an aspect of 1.064, i.e. 24.5 degrees vertical on a
// 16:9 screen); its place relative to the arms was fitted on the game's frames (2026-11-08, Driver
// and Sport Gloves inspected in CS2: eye [2.82, -3.23, -6.93], looking along [0.0622, 0.1487, 0.9869],
// rolled by 10 degrees). The game's view is off to one side, tilted, and crops the right glove;
// here the eye is at the same height and distance but nearer the middle of the two arms, level
// (no roll), wider (37.5 degrees, at least that wide horizontally as at 16:9) and turned so that
// the gloves stay centred, both in view, for the whole clip (measured over the clip: their
// middle within 3% of the picture's). Viewmodel frame (glTF axes), inches.
const GLOVES_CAMERA = { fov: 37.5, aspect: 16 / 9, position: [1.2, -3.23, -6.93], look: [-0.0760, 0.0706, 0.9946], up: [0.0054, 0.9975, -0.0704] };

export class SkinEngine {
  /**
   * @param {HTMLCanvasElement|OffscreenCanvas} canvas
   * @param {object} options
   *   assets:  base URL of the asset folder (ends with "/")
   *   quality: "high" (2048 composites) | "low" (1024 and small textures) | "auto"
   *   progressive: show a first version painted with the 512 textures, then the target quality (default true)
   *   avif: false never asks for the textures' AVIF copies (default: where the browser decodes them exactly)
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
    this.progressive = options.progressive !== false;
    // progressive: a first picture from the 512 textures (a sixteenth of the full ones to download), then the target
    this.quality = this.progressive ? "tiny" : this.targetQuality;
    this.onUpgrade = options.onUpgrade ?? null;
    this.gl = createContext(canvas, { preserveDrawingBuffer: !!options.preserveDrawingBuffer });
    this.renderer = new WeaponRenderer(this.gl);
    this.cache = new Map();
    this.textures = new Map();
    this.loaded = new Set();  // keys of this.textures whose texture is on the GPU
    this.defaults = {
      white: solidTexture(this.gl, [1, 1, 1, 1]),
      normal: solidTexture(this.gl, [0.5, 0.5, 0, 1]),
      black: solidTexture(this.gl, [0, 0, 0, 1]),
      clear: solidTexture(this.gl, [0, 0, 0, 0], true),
      stickerNR: solidTexture(this.gl, [0.5, 0.5, 0.7, 0]),  // flat, fairly rough (patches have no such map)
      // a sticker card's g_tStickerWepInputs: stickers allowed everywhere, neutral cavity (as the
      // weapons' unmasked parts, sticker_gaps: 1, 0.5); white would double the wear
      cardInputs: solidTexture(this.gl, [1, 0.5, 0, 0]),
    };
    this.stickerSampler = createSampler(this.gl, { filter: "trilinear", wrapU: "wrap", wrapV: "wrap" }, this.gl.getExtension("EXT_texture_filter_anisotropic"));
    this.meshSampler = createSampler(this.gl, { filter: "trilinear", wrapU: "wrap", wrapV: "wrap" }, this.gl.getExtension("EXT_texture_filter_anisotropic"));
    this.orbit = { yaw: 0, pitch: 0, distance: 1, target: [0, 0, 0], fov: 0.5 };
    // lighting: "auto" (the game's lights where fitted, in its Warehouse; else the studio), "studio"
    // (hand-tuned rig) or "game" (the inspect view's lights); gameGain: [direct, room] overriding GAME_GAINS
    this.lighting = options.lighting ?? "auto";
    this.gameGain = null;
    this.item = null;
    this.clock = null;  // seconds, for things that move by themselves (liquids); null: still
    this.avif = options.avif === false ? Promise.resolve(false) : this.avifSupport();
    this.bands = this.bandSupport();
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
    // ahead of a page's own images (thumbnails of a menu, say) where the browser takes the hint
    const res = await fetch(this.url(path), { priority: "high" });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res;
  }

  fetchJson(path) { return this.cached(`json:${path}`, () => this.fetchOk(path).then(r => r.json())); }
  fetchText(path) { return this.cached(`text:${path}`, () => this.fetchOk(path).then(r => r.text())); }

  /**
   * GL texture of a texture reference ({ url, small, tiny, avif }), decoded off the main thread.
   * The file follows the quality: "tiny" (512, a first picture), "low" (1024) or "high"; `force`:
   * true for the largest, or a quality, whatever the engine's. While a first picture is painted
   * ("tiny"), a texture the device's quality already has loaded is used as it is: what was on
   * screen stays sharp, only what is new comes small first.
   */
  texture(ref, srgb, force = false) {
    if (!ref?.url) return Promise.resolve(null);
    const quality = force === true ? "high" : force || this.quality;
    const file = q => (q === "tiny" && (ref.tiny ?? ref.small)) || (q !== "high" && ref.small) || ref.url;
    const suffix = srgb ? ":srgb" : ":linear";
    let path = file(quality);
    if (quality === "tiny" && this.loaded.has(file(this.targetQuality) + suffix)) path = file(this.targetQuality);
    const key = path + suffix;
    if (!this.textures.has(key)) {
      const promise = this.decode(ref, path, srgb);
      promise.then(() => this.loaded.add(key), () => this.textures.delete(key));
      this.textures.set(key, promise);
    }
    return this.textures.get(key);
  }

  async decode(ref, path, srgb) {
    // the AVIF copy where the texture has one and this browser decodes AVIF exactly (about 40 % smaller)
    if (ref.avif && await this.avif) path = path.replace(/\.webp$/, ".avif");
    const res = await this.fetchOk(path);
    if (ref.format === "rgb16f") return createHalfFloatTexture(this.gl, new Uint16Array(await res.arrayBuffer()), ref.width, ref.height);
    const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    const tex = await this.upload(bitmap, srgb);
    bitmap.close?.();
    return tex;
  }

  /**
   * Uploads a decoded image as a mipmapped texture. Sending a 2048 texture to the GPU takes
   * the page 10 to 100 ms, during which nothing else is drawn: once an item is on screen (its
   * animation playing while its full-size textures arrive), a large image goes up in bands, a
   * few milliseconds of them per frame, so that no frame is missed.
   */
  async upload(bitmap, srgb) {
    const gl = this.gl, { width, height } = bitmap;
    if (!this.progressive || !this.item || width * height <= 512 * 512 || !await this.bands) return createTexture(gl, bitmap, { srgb });
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(width, height))) + 1, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const rows = Math.max(16, Math.floor(UPLOAD_BAND / width));
    for (let y = 0; y < height; y += rows) {
      await this.uploadTurn();
      // (bound again each time: other textures are handled between two bands)
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, width, Math.min(rows, height - y), gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    await this.uploadTurn();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    tex.width = width;
    tex.height = height;
    tex.srgb = srgb;
    return tex;
  }

  /** A band's turn: one at a time, and UPLOAD_BUDGET ms of them per frame; the next ones wait for the next frame. */
  uploadTurn() {
    return (this.uploads = (this.uploads ?? Promise.resolve()).then(async () => {
      if (performance.now() - (this.uploadFrame ?? -Infinity) < UPLOAD_BUDGET) return;
      await new Promise(resolve => {  // the next frame (a hidden page has none: half a tenth of a second at most)
        const timer = setTimeout(resolve, 50);
        globalThis.requestAnimationFrame?.(() => { clearTimeout(timer); resolve(); });
      });
      this.uploadFrame = performance.now();
    }));
  }

  /** Whether the browser uploads a band of an image right (rows skipped in the source): checked once, on the GPU. */
  async bandSupport() {
    try {
      const gl = this.gl;
      const data = new ImageData(new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]), 1, 4);
      const bitmap = await createImageBitmap(data, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 4);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 2);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 2, 1, 2, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
      bitmap.close?.();
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const px = new Uint8Array(16);
      gl.readPixels(0, 0, 1, 4, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
      return String([...px]) === String([0, 0, 0, 0, 0, 0, 0, 0, 70, 80, 90, 255, 100, 110, 120, 255]);
    } catch {
      return false;
    }
  }

  /**
   * Whether this browser decodes AVIF as the engine needs it: through createImageBitmap, the
   * colors kept where alpha is 0 (textures carry data in alpha). Checked on a real decode, read
   * back from the GPU: a browser without AVIF, or one that premultiplies, gets the WebP files.
   */
  async avifSupport() {
    try {
      const gl = this.gl;
      const blob = new Blob([Uint8Array.from(atob(AVIF_PROBE), c => c.charCodeAt(0))], { type: "image/avif" });
      const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
      const tex = createTexture(gl, bitmap, { mipmaps: false });
      bitmap.close?.();
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const px = new Uint8Array(8 * 4);
      gl.readPixels(0, 2, 8, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
      gl.deleteTexture(tex);
      const near = (i, rgba) => rgba.every((v, c) => Math.abs(px[i * 4 + c] - v) <= 8);
      return near(1, [200, 100, 50, 0]) && near(6, [10, 220, 120, 255]);
    } catch {
      return false;
    }
  }

  /**
   * Starts downloading what showing an item will need, before it is asked for (the pointer rests
   * on it in a menu; the first-person view of the item on screen, while the page is idle): its
   * descriptions, meshes, composite programs and the small textures of a first picture. Takes
   * load()'s item; errors are ignored.
   */
  async prefetch({ weapon, paint, seed = 0, wear = 0, variant, agent, pose, inspect, gloves, stickers, patches, keychains } = {}) {
    if (!weapon || weapon.startsWith("@")) return;
    try {
      const [weaponData, paintData] = await Promise.all([this.fetchJson(`weapons/${weapon}.json`), paint ? this.fetchJson(`paints/${paint}.json`) : null]);
      if (weaponData.kind === "agent" && !agent) return;
      const chosen = this.variantOf(weaponData, paintData, variant, agent || inspect);
      const model = weaponData.models[chosen] ?? weaponData.models.hd ?? Object.values(weaponData.models)[0];
      if (model.mesh) this.mesh(model.mesh).catch(() => {});
      for (const part of model.parts) this.warmPart(part, { paintData, seed, wear, stickers: !!stickers?.length }, "tiny").catch(() => {});
      this.warm({ weapon, weaponData, variant: chosen, agent, pose, inspect, gloves, stickers, patches, keychains }, "tiny");
    } catch { /* an item that cannot be read: load() will say so */ }
  }

  /** The model variant an item is drawn with: in hands (equipped, first person) a knife as modelled ("held"). */
  variantOf(weaponData, paintData, variant, inHands) {
    const models = weaponData.models;
    return inHands && models.held ? "held" : variant ?? (paintData?.legacyModel && models.legacy ? "legacy" : "hd");
  }

  async mesh(path) {
    return this.cached(`mesh:${path}`, async () => uploadGlb(this.gl, await (await this.fetchOk(path)).arrayBuffer()));
  }

  /** An inspect clip's frames (the file its header names), downloaded once. */
  clipData(path) {
    return this.cached(`clip:${path}`, async () => new Float32Array(await (await this.fetchOk(path)).arrayBuffer()));
  }

  /**
   * Starts the downloads painting a part will ask for (its textures, its composite programs),
   * without waiting for them: prepare() then finds them under way instead of asking for them one
   * step after another (each step costs a round trip to the server).
   */
  async warmPart(info, { paintData = null, seed = 0, wear = 0, stickers = false } = {}, quality = false) {
    const quiet = promise => promise.catch(() => {});
    const target = info.target ?? {};
    // an item with stickers: the part's sticker masks (prepareStickers), not left for after the mesh
    if (stickers && target.F_STICKERS) for (const name of ["g_tStickerWepInputs", "g_tStickerScratches"]) quiet(this.texture(target[name], false));
    if (info.role !== "paint" || !paintData || !paintApplies(paintData.recipe, info.attributes)) {
      for (const [name, srgb] of [["g_tColor", true], ["g_tMetalness", false], ["g_tNormal", false], ["g_tAmbientOcclusion", false],
        ["g_tTintMask", false], ["g_tGlitterNormal", false], ["g_tSelfIllumMask", false], ["g_tDetail", true]]) quiet(this.texture(target[name], srgb, quality));
      return;
    }
    const style = paintData.style ?? 0;
    const result = runRecipe(paintData.recipe, { target, attributes: { composite_inputs: info.compositeInputs }, targetAttributes: info.attributes }, { seed, wear });
    const compositor = await this.compositor(paintData.compositeShader ?? "csgo_customweapon");
    const shaders = compositor.index;
    for (const pass of result.passes) {
      const id = String(staticComboId(staticCombo(pass.values, shaders.combos), shaders.combos));
      quiet(compositor.program(id));
      for (const binding of shaders.programs[id]?.textures ?? []) {
        for (const name of binding.layers ?? [binding.texture]) quiet(this.texture(pass.values[name], readsSrgb(name, style, shaders.srgbTextures, shaders.shader, pass.values), quality));
      }
    }
    for (const name of ["g_tNormal", "g_tAmbientOcclusion"]) {
      const slot = result.material[name];
      if (slot?.generated === undefined) quiet(this.texture(slot?.texture ? slot : target[name], false, quality));
    }
  }

  /**
   * Starts every download of a load that its arguments tell, at once: the hands (an agent's
   * description, mesh and textures), the inspect clip, worn gloves. Nothing is awaited by the
   * caller; load() goes through the same cached requests.
   */
  warm({ weapon, weaponData, variant, agent, pose, inspect, gloves, stickers, patches, keychains }, quality = false) {
    const quiet = promise => promise.catch(() => {});
    for (const sticker of [...stickerList(stickers), ...stickerList(patches).slice(0, 3)]) {
      quiet(this.fetchJson(`stickers/${sticker.id}.json`).then(data => {
        for (const [name, srgb] of [["g_tColor", true], ["g_tNormalRoughness", false], ["g_tSfxMask", false], ["g_tHoloSpectrum", true], ["g_tGlitterNormal", false]]) {
          quiet(this.texture(data.values?.[name], srgb, quality));
        }
      }));
    }
    const charm = keychains?.[0]?.stickerId;
    if (charm && (weaponData.keychain?.[variant] ?? weaponData.keychain?.hd)) {
      quiet(this.fetchJson("index.json").then(async index => {
        const name = Object.entries(index.weapons).find(([, w]) => w.charmId === charm)?.[0];
        if (!name) return;
        const data = await this.fetchJson(`weapons/${name}.json`);
        const model = data.models.hd ?? Object.values(data.models)[0];
        quiet(this.mesh(model.mesh));
        for (const part of model.parts) quiet(this.warmPart(part, {}, quality));
      }));
    }
    const glovesItem = weaponData.kind === "gloves";
    const worn = gloves?.weapon && !glovesItem && (inspect || agent);
    if (worn) {
      quiet(Promise.all([this.fetchJson(`weapons/${gloves.weapon}.json`), gloves.paint ? this.fetchJson(`paints/${gloves.paint}.json`) : null]).then(([data, paintData]) => {
        const model = data.models?.held ?? data.models?.hd;
        if (!model) return;
        quiet(this.mesh(model.mesh));
        for (const part of model.parts) quiet(this.warmPart(part, { paintData, seed: Number(gloves.seed) || 0, wear: Number(gloves.wear) || 0 }, quality));
      }));
    }
    if (inspect) {
      quiet(this.fetchJson("inspects/index.json").then(async index => {
        const name = typeof inspect === "string" && index.weapons?.[weapon]?.includes(inspect) ? inspect : (await this.inspectClips(weapon))[0]?.name;
        if (name && index.clips?.[name]) quiet(this.clipData((await this.fetchJson(index.clips[name])).data));
      }));
    } else if (agent && !pose) {
      quiet(this.fetchJson("poses/index.json"));
    }
    if (!inspect && !agent) return;
    // the arms of a first-person view are the named agent's, else the first agent's of the catalog
    const agentKey = agent ? Promise.resolve(agent) : this.fetchJson("index.json").then(all => Object.entries(all.weapons).find(([, w]) => w.kind === "agent")?.[0]);
    quiet(agentKey.then(async key => {
      if (!key) return;
      const model = (await this.fetchJson(`weapons/${key}.json`)).models?.[inspect ? "firstperson" : "hd"];
      if (!model) return;
      quiet(this.mesh(model.mesh));
      // the agent's own gloves and hands are not drawn under other gloves (see inspectAnimation, equip)
      for (const part of model.parts) if (!((worn || (inspect && glovesItem)) && SHARED_ARMS.test(part.material))) quiet(this.warmPart(part, {}, quality));
    }));
  }

  /**
   * Loads and draws an item.
   * @param {object} item { weapon, paint, seed = 0, wear = 0, variant? ("hd" | "legacy") }
   * gloves: { weapon, paint, seed, wear } worn instead of the agent's own (equipped view, first person)
   */
  async load({ weapon, paint, seed = 0, wear = 0, variant, stattrak, stickers, keychains, agent, pose, inspect, defindex, patches, gloves }) {
    // a new weapon or finish is shown first with its lighter textures, then upgraded (both
    // swapped in whole): it appears as soon as possible
    // (a view change keeps the item's own textures, already loaded: only the hands come small first)
    if (this.progressive && this.item) this.quality = "tiny";
    const [weaponData, paintData] = await Promise.all([
      weapon === "@card" ? this.cardItem(stickerList(stickers)[0])
        : weapon === "@icon" ? this.iconItem(defindex) : this.fetchJson(`weapons/${weapon}.json`),
      paint ? this.fetchJson(`paints/${paint}.json`) : null,
    ]);
    const models = weaponData.models;
    // in hands (equipped view, first-person inspect), a knife is drawn as modelled ("held")
    const chosen = this.variantOf(weaponData, paintData, variant, agent || inspect);
    const model = models[chosen] ?? models.hd ?? Object.values(models)[0];
    // Everything known from here is asked for at once: the mesh, the textures and composite
    // programs of each part, the hands and the clip. The steps below wait for them in turn.
    if (weaponData.kind !== "agent" || agent) {
      for (const part of model.parts) this.warmPart(part, { paintData, seed, wear, stickers: !!stickers?.length }).catch(() => {});
      this.warm({ weapon, weaponData, variant: chosen, agent, pose, inspect, gloves, stickers, patches, keychains });
    }
    const primitives = model.primitives ?? await this.mesh(model.mesh);

    const parts = model.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {} }));
    parts.push(...await this.charmParts(weaponData, chosen, keychains));
    if (weaponData.aspect && weaponData.aspect !== 1) {  // an inventory image: the card takes its shape
      const m = new Float32Array([weaponData.aspect, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      for (const p of parts) p.model = m;
    }
    if (weaponData.kind === "agent" && !agent) {
      // an agent on its own, as the game's inspect view shows it: holding a Desert Eagle in its
      // main menu pistol pose
      // (an agent link's stickers are its patches)
      return this.load({ weapon: "weapon_deagle", agent: weapon, patches: stickers,
        pose: pose ?? (weaponData.team === "ct" ? "ct_main_menu_pistol01_idle" : "t_main_menu_pistol_idle") });
    }
    let anim = null;
    // worn gloves: only on arms (not when the item is gloves itself)
    const worn = gloves?.weapon && weaponData.kind !== "gloves" && (inspect || agent) ? await this.wornGloves(gloves) : null;
    if (inspect) {
      anim = await this.inspectAnimation(weapon, weaponData, parts, inspect, agent, worn);
      if (anim) parts.push(...anim.arms);
    } else if (agent) {
      parts.push(...await this.equip(weapon, weaponData, parts, agent, pose, worn));
    }
    const first = this.item === null || this.item.weapon !== weapon || (this.item.stattrak === null) !== (statTrakValue(stattrak) === null)
      || (this.item.agent ?? null) !== (anim ? null : agent ?? null) || Boolean(this.item.anim) !== Boolean(anim);  // a new view: framed anew
    const item = { weapon, paint, seed, wear, variant: chosen, weaponData, paintData, parts, stattrak: statTrakValue(stattrak),
      sharp: Boolean(this.item && this.item.weapon === weapon && this.item.paint === paint && this.item.variant === chosen),
      stickers: stickerList(stickers), keychains: keychains ?? [], agent: anim ? null : agent ?? null, pose: pose ?? null, anim,
      armsAgent: anim ? agent ?? null : null, worn: worn ? worn.spec : null,
      patches: stickerList(patches).slice(0, 3), bank: (this.item?.bank ?? 0) ^ 1,
      pendulum: weaponData.liquidPendulum ? new LiquidPendulum(weaponData.liquidPendulum) : null };
    // painted aside: the item on screen stays (and keeps moving) until this one is complete
    this.loading = item;
    const [painted] = await Promise.all([this.prepare(item), this.prepareStickers(item), this.renderer.ready()]);
    if (this.loading !== item || !painted) return this.item;  // a newer load took over
    this.loading = null;
    if (anim && this.item?.anim !== anim) this.inspectTime = 0;  // a new clip: shown from its start, not where the last one was
    this.item = item;
    if (first) this.frame();
    this.render();
    if (this.quality !== this.targetQuality) this.upgrade();
    return this.item;
  }

  /**
   * A sticker, patch or graffiti on its own, as the game shows it: on a flat card (its paper
   * backing, a patch's card, a light wall for graffiti), drawn with the weapon's sticker shading
   * (one slot covering the card). Returns a weapons/<name>.json-like description.
   */
  async cardItem(sticker) {
    const data = sticker ? await this.fetchJson(`stickers/${sticker.id}.json`) : null;
    const place = data?.place ?? { offset: [0, 0], scale: CARD_STICKER_SCALE, rotation: 0 };  // a sticker: a margin of paper round it
    const target = {
      F_STICKERS: 1, g_tColor: data?.card?.g_tColor, g_tNormal: data?.card?.g_tNormal,
      g_tStickerScratches: data?.card?.g_tStickerScratches,  // the weapons' scratches: the wear is scraped as on a weapon
      g_vColorTint: data?.kind === "graffiti" ? [0.72, 0.71, 0.68] : [1, 1, 1],
    };
    return {
      name: "@card", kind: "card", displayName: data?.displayName ?? "", view: { front: [0, 0, 1], up: [0, 1, 0] },
      stickerSlots: { hd: [{ slot: 0, ...place }] },
      models: { hd: { primitives: [this.cardPrimitive()], parts: [{ role: "plain", shader: "csgo_vertexlitgeneric", target, attributes: {} }] } },
    };
  }

  /**
   * An item drawn as its inventory image (index.json "icons"): the game's own picture of it,
   * unlit, its transparent parts cut out.
   */
  async iconItem(defindex) {
    const index = await this.fetchJson("index.json");
    const [displayName, url, width = 1, height = 1] = index.icons?.[defindex] ?? ["", null];
    const target = { g_tColor: url ? { url } : null, F_UNLIT: 1, F_ALPHA_TEST: 1, g_flAlphaTestReference: 0.5 };
    return {
      name: "@icon", kind: "card", displayName, view: { front: [0, 0, 1], up: [0, 1, 0] }, aspect: width / height,
      models: { hd: { primitives: [this.cardPrimitive()], parts: [{ role: "plain", shader: "unlit", target, attributes: {} }] } },
    };
  }

  /**
   * A square of 15 cm facing +z with rounded corners (as the game's sticker card), its texture
   * coordinates (both sets) top-left to bottom-right.
   */
  cardPrimitive() {
    if (this.card) return this.card;
    const gl = this.gl;
    const h = 0.075, r = h * 2 * CARD_CORNER, steps = 6;
    // outline: each corner a quarter circle, then a fan from the centre
    const outline = [];
    for (const [cx, cy, a0] of [[h - r, h - r, 0], [-h + r, h - r, 90], [-h + r, -h + r, 180], [h - r, -h + r, 270]]) {
      for (let i = 0; i <= steps; i++) {
        const a = ((a0 + (90 * i) / steps) * Math.PI) / 180;
        outline.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
    }
    const pts = [[0, 0], ...outline];
    const pos = pts.flatMap(([x, y]) => [x, y, 0]);
    const uv = pts.flatMap(([x, y]) => [x / (2 * h) + 0.5, 0.5 - y / (2 * h)]);
    const indices = outline.map((_, i) => [0, 1 + i, 1 + ((i + 1) % outline.length)]).flat();  // counter-clockwise from +z: front facing
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const attribute = (location, data, size) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    };
    attribute(0, pos, 3);
    attribute(1, pts.flatMap(() => [0, 0, 1]), 3);
    attribute(2, pts.flatMap(() => [1, 0, 0, 1]), 4);
    attribute(3, uv, 2);
    attribute(4, uv, 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.card = { vao, count: indices.length, indexType: gl.UNSIGNED_SHORT, material: "card", role: "plain", stickerUv: true,
      bounds: { min: [-h, -h, 0], max: [h, h, 0] }, surface: { area: 4 * h * h, centroid: [0, 0, 0] } };
    return this.card;
  }

  /**
   * An agent's bones in a pose: the skinning matrices as a float texture (4 texels per bone, the
   * columns), and the bones' world matrices by name (column-major).
   */
  async agentBones(agentData, poseName) {
    const skeleton = agentData.skeleton;
    const pose = poseName ? (await this.fetchJson(`poses/${poseName}.json`).catch(() => null))?.bones ?? {} : {};
    const world = poseWorlds(skeleton, pose);
    const data = new Float32Array(skeleton.bones.length * 16);
    world.forEach((w, i) => data.set(mulColumns(w, rowsToColumns(skeleton.inverseBind[i])), i * 16));
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, skeleton.bones.length * 4, 1, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return { texture, world: Object.fromEntries(skeleton.bones.map((n, i) => [n, world[i]])),
      skin: Object.fromEntries(skeleton.bones.map((n, i) => [n, data.subarray(i * 16, i * 16 + 16)])) };
  }

  /**
   * Downloads an agent whole, at the device's resolution: its body and first-person arms (meshes and
   * textures), so that showing it, equipped or in first person, is then immediate. Resolves when done.
   */
  preloadAgent(name) {
    return this.cached(`agent:${name}`, async () => {
      const data = await this.fetchJson(`weapons/${name}.json`);
      const slots = ["g_tColor", "g_tMetalness", "g_tNormal", "g_tAmbientOcclusion", "g_tTintMask", "g_tSelfIllumMask"];
      await Promise.all(Object.values(data.models ?? {}).filter(m => m.mesh).map(m => Promise.all([
        this.mesh(m.mesh),
        ...m.parts.flatMap(part => slots.map(k => this.texture(part.target?.[k], k === "g_tColor", this.targetQuality === "high"))),
      ])));
    });
  }

  /** The pose an agent holds a weapon in: its buy menu pose, else its class's main menu idle. */
  async poseFor(weapon, team) {
    const index = await this.fetchJson("poses/index.json");
    const base = weapon.replace(/^weapon_/, "");
    const knife = weapon.startsWith("weapon_knife") || weapon === "weapon_bayonet";
    if (knife) return names(index).includes("sh_buymenu_knife") ? "sh_buymenu_knife" : `${team}_main_menu_knife_idle`;
    const keys = [...(BUY_POSE_KEYS[base] ?? [base]), CLASS_POSES.find(([re]) => re.test(base))[1]];
    for (const key of keys) {
      const buy = names(index).filter(n => n === `${team}_buymenu_${key}` || n.startsWith(`${team}_buymenu_${key}_0`)).sort().pop()
        ?? names(index).filter(n => n.startsWith(`sh_buymenu_${key}`)).sort().pop();
      if (buy) return buy;
    }
    return team === "ct" ? "ct_main_menu_pistol01_idle" : "t_main_menu_pistol_idle";
  }

  /**
   * The "equipped" view: the weapon in an agent's hands. The agent is posed (its buy menu pose
   * for this weapon) and the weapon placed so that its "weapon" bone lies on the agent's "wpn"
   * bone, as the game merges them. Returns the agent's parts; the weapon's get their place.
   */
  async equip(weapon, weaponData, weaponParts, agentName, poseName, worn = null) {
    const agentData = await this.fetchJson(`weapons/${agentName}.json`);
    const pose = poseName ?? await this.poseFor(weapon, agentData.team ?? "t");
    const bones = await this.agentBones(agentData, pose);
    const wpn = bones.world.wpn;
    const own = weaponData.weaponBone ?? weaponData.keychain?.hd?.bone;
    if (wpn && own) {
      const m = new Float32Array(mulColumns(wpn, invertRigid(rowsToColumns(own))));
      for (const p of weaponParts) { p.model = p.model ? new Float32Array(mulColumns(m, p.model)) : m; p.held = true; }
    }
    const model = agentData.models.hd;
    const primitives = await this.mesh(model.mesh);
    const parts = model.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {}, bones: bones.texture, agent: true }));
    if (!worn) return parts;
    // worn gloves: in place of the agent's own, skinned to its bones by name
    this.poseGloves(worn, bones.world, bones.skin);
    // as "thirdperson_hide_default_gloves": the agent's default gloves and the hands under them go
    return [...parts.filter(p => !SHARED_ARMS.test(p.info.material)), ...worn.parts.map(p => ({ ...p, agent: true }))];
  }

  /**
   * Gloves worn on an agent's arms ({ weapon, paint, seed, wear }): their parts, painted with their
   * own finish (part.paint), skinned by bone name to the arms (poseGloves). Null for unknown gloves.
   */
  async wornGloves(spec) {
    const [data, paintData] = await Promise.all([
      this.fetchJson(`weapons/${spec.weapon}.json`).catch(() => null),
      spec.paint ? this.fetchJson(`paints/${spec.paint}.json`).catch(() => null) : null,
    ]);
    if (data?.kind !== "gloves" || !data.skin) return null;
    const model = data.models.held ?? data.models.hd;
    const primitives = await this.mesh(model.mesh);
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, data.skin.bones.length * 4, 1, 0, gl.RGBA, gl.FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const paint = { paintData, seed: Number(spec.seed) || 0, wear: Number(spec.wear) || 0 };
    const identity = new Float32Array(IDENTITY);
    const parts = model.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {}, bones: texture,
      model: identity, paint, worn: true }));
    return { spec: { weapon: spec.weapon, paint: spec.paint ?? null, seed: paint.seed, wear: paint.wear }, skin: data.skin, texture, parts,
      out: new Float32Array(data.skin.bones.length * 16) };
  }

  /** Skins worn gloves to arms: world matrices by bone name, else a skinning matrix by name (fallback). */
  poseGloves(worn, world, fallback = {}) {
    const sk = worn.skin;
    sk.bones.forEach((b, i) => worn.out.set(world[b] ? mulColumns(world[b], rowsToColumns(sk.inverseBind[i])) : fallback[b] ?? IDENTITY, i * 16));
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, worn.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sk.bones.length * 4, 1, gl.RGBA, gl.FLOAT, worn.out);
  }

  /**
   * A first-person inspect animation (inspects/index.json: the game's "lookat" clips of each
   * weapon's viewmodel): the clip, an agent's first-person arms skinned to it, the weapon on its
   * "wpn" bone. clip: a clip name, or true for the weapon's first one. Null when the weapon has none.
   */
  async inspectAnimation(weapon, weaponData, weaponParts, clip, agentName, worn = null) {
    const index = await this.fetchJson("inspects/index.json").catch(() => null);
    // a clip of another weapon (the page kept it while the weapon changed): this one's first
    const name = typeof clip === "string" && index?.weapons?.[weapon]?.includes(clip) ? clip : (await this.inspectClips(weapon))[0]?.name;
    const own = weaponData.weaponBone;  // gloves have none: they follow the hands' bones
    if (!name || !index?.clips?.[name] || (!own && weaponData.kind !== "gloves")) return null;
    const header = await this.fetchJson(index.clips[name]);
    const data = await this.clipData(header.data);
    // the arms: an agent's first-person meshes (the first agent with some, if none is named)
    const all = await this.fetchJson("index.json");
    const agentKey = agentName ?? Object.entries(all.weapons).find(([, w]) => w.kind === "agent")?.[0];
    const agentData = agentKey ? await this.fetchJson(`weapons/${agentKey}.json`) : null;
    const fp = agentData?.models?.firstperson;
    let arms = [];
    if (fp) {
      const primitives = await this.mesh(fp.mesh);
      const gl = this.gl;
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, fp.skeleton.bones.length * 4, 1, 0, gl.RGBA, gl.FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      // inspecting gloves, or wearing other ones: the agent's own are replaced
      const gloves = weaponData.kind === "gloves" || Boolean(worn);
      // sleeves included: drawn with back faces culled, as the game does (the camera sits inside their tube)
      arms = fp.parts.map((part, i) => ({ info: part, primitive: primitives[i], textures: {}, bones: texture, arms: true, cull: /sleeve/.test(part.material) }))
        // the game's body group "firstperson_hide_default_gloves": the agent's arms and hands go, its
        // sleeves stay (the gloves bring their own forearm)
        .filter(p => !(gloves && SHARED_ARMS.test(p.info.material)));
      // the forearm that gloves bring is the agent's skin, as in the game (its tattoos, its tone):
      // drawn with the material of the agent's own bare arms where it has some
      const bare = fp.parts.find(p => BARE_ARMS.test(p.material));
      const skinned = info => (bare && BARE_ARMS.test(info.material) ? { ...info, material: bare.material, target: bare.target } : info);
      if (worn) arms.push(...worn.parts.map(p => ({ ...p, info: skinned(p.info), arms: true })));
      if (weaponData.kind === "gloves") for (const p of weaponParts) p.info = skinned(p.info);
    }
    for (const p of weaponParts) {
      p.held = true;
      if (p.attached) p.charmBase = p.model;  // a charm: its place on the weapon, kept for the swing
    }
    // the weapon's own bones, moved by the clip (bolt, magazine, a butterfly knife's handles), or
    // worn gloves' hand bones
    let weaponBones = null;
    if (weaponData.skin && weaponParts.some(p => p.info.skinned && p.primitive.skinned)) {
      const gl = this.gl;
      weaponBones = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, weaponBones);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, weaponData.skin.bones.length * 4, 1, 0, gl.RGBA, gl.FLOAT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      for (const p of weaponParts) if (p.info.skinned && p.primitive.skinned) p.bones = weaponBones;
    }
    // a copy: the arms are added to the item's parts afterwards and must not follow the weapon
    const anim = { header, data, own: own ? invertRigid(rowsToColumns(own)) : null, weaponParts: [...weaponParts], arms,
      weaponSkin: weaponBones ? weaponData.skin : null, weaponBones,
      gloves: weaponData.kind === "gloves", skeleton: fp?.skeleton ?? null,
      // gloves on the arms (the item itself, or worn ones): skinned to the arms' bones by name
      worn: weaponData.kind === "gloves" && weaponBones ? { skin: weaponData.skin, texture: weaponBones, out: new Float32Array(weaponData.skin.bones.length * 16) }
        : fp ? worn : null,
      bonesTexture: arms[0]?.bones ?? null, frame: -1 };
    this.poseInspect(anim, 0);
    // what the hands do once the inspect is over: the game's idle loop of the weapon (knives move;
    // a gun's is a single pose, i.e. nothing to play). Fetched aside: the inspect does not wait for it.
    const idle = index?.idles?.[weapon];
    if (idle && index.clips[idle]) {
      this.fetchJson(index.clips[idle]).then(async h => {
        if (!(h.frames > 1 && h.bones.length === header.bones.length && h.bones.every((b, i) => b === header.bones[i]))) return;
        const clip = await this.clipData(h.data);
        // a loop that does not end where it starts (the gloves' "pedestal_gloves_loop": the left
        // hand's fingers end otherwise) is eased in again at every turn, not only the first
        const per = h.bones.length * 7, last = (h.frames - 1) * per;
        let open = false;
        for (let i = 0; i < per && !open; i += 7) {
          let same = 0, flipped = 0;  // a rotation and its negated quaternion are the same
          for (let k = 3; k < 7; k++) { same = Math.max(same, Math.abs(clip[i + k] - clip[last + i + k])); flipped = Math.max(flipped, Math.abs(clip[i + k] + clip[last + i + k])); }
          open = Math.min(same, flipped) > 0.05;
        }
        anim.idle = { header: h, data: clip, open };
      }).catch(() => {});
    }
    return anim;
  }

  /**
   * Puts an inspect animation at a frame: the arms' bones and the weapon's place.
   * rest: { frame, weight } mixes in the idle loop at its own frame (the inspect is over).
   */
  poseInspect(anim, frame, rest = null) {
    const key = rest ? `${frame}|${rest.frame}|${rest.weight}` : frame;
    if (anim.frame === key) return;
    anim.frame = key;
    const { header, data } = anim;
    const n = header.bones.length;
    const world = new Array(n);
    const f0 = Math.floor(frame), f1 = Math.min(header.frames - 1, f0 + 1), k = frame - f0;
    const sample = (clip, a0, a1, t, i) => {
      const a = clip.subarray((a0 * n + i) * 7, (a0 * n + i) * 7 + 7);
      return t > 0 && a1 !== a0 ? blendTrs(a, clip.subarray((a1 * n + i) * 7, (a1 * n + i) * 7 + 7), t) : a;
    };
    const idle = rest ? anim.idle : null;
    const r0 = idle ? Math.floor(rest.frame) : 0, r1 = idle ? (r0 + 1) % idle.header.frames : 0, rk = idle ? rest.frame - r0 : 0;
    const of = i => {
      if (!world[i]) {
        let trs = sample(data, f0, f1, k, i);
        if (idle) trs = blendTrs(trs, sample(idle.data, r0, r1, rk, i), rest.weight);
        const local = trsColumns(trs);
        const p = header.parents[i];
        world[i] = p >= 0 ? mulColumns(of(p), local) : local;
      }
      return world[i];
    };
    const byName = Object.fromEntries(header.bones.map((b, i) => [b, of(i)]));
    // the forearm twist bones, driven by the hands as the game does (the clips lack them)
    const arms = anim.skeleton;
    if (arms) {
      for (const side of ["L", "R"]) {
        const forearm = byName[`arm_lower_${side}`], hand = byName[`hand_${side}`];
        const handIndex = arms.bones.indexOf(`hand_${side}`);
        if (!forearm || !hand || handIndex < 0) continue;
        for (const name of [`arm_lower_${side}_TWIST`, `arm_lower_${side}_TWIST1`]) {
          const k = arms.bones.indexOf(name);
          if (k >= 0 && !byName[name]) byName[name] = twistWorld(forearm, hand, arms.bind[k], arms.bind[handIndex]);
        }
      }
    }
    const armSkin = {};  // the arms' skinning matrices by bone name (filled below)
    if (anim.gloves && anim.weaponSkin) {
      const identity = new Float32Array(IDENTITY);
      for (const p of anim.weaponParts) p.model = identity;
    }
    const wpn = anim.gloves ? null : byName.wpn;
    if (wpn) {
      const rigid = mulColumns(wpn, anim.own);
      const m = new Float32Array(rigid);
      const identity = new Float32Array(trsColumns([0, 0, 0, 0, 0, 0, 1]));
      const charm = anim.weaponParts.find(p => p.charmBase);
      const swung = charm ? new Float32Array(mulColumns(rigid, swingCharm(anim, rigid, charm.charmBase, frame))) : null;
      for (const p of anim.weaponParts) p.model = p.bones === anim.weaponBones && anim.weaponBones ? identity : p.charmBase ? swung : m;
      if (anim.weaponSkin) {
        // a bone the clip moves: placed relative to the weapon's root, the root on "wpn"
        const root = byName.weapon ? mulColumns(wpn, invertRigid(byName.weapon)) : null;
        const sk = anim.weaponSkin;
        const out = new Float32Array(sk.bones.length * 16);
        sk.bones.forEach((b, i) => out.set(root && byName[b] ? mulColumns(mulColumns(root, byName[b]), inverseBind(sk)[i]) : rigid, i * 16));
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, anim.weaponBones);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sk.bones.length * 4, 1, gl.RGBA, gl.FLOAT, out);
      }
    }
    if (anim.skeleton && anim.bonesTexture) {
      // A bone of the character skeleton the viewmodel lacks (clavicle, spine...) moves with its
      // nearest ancestor the clip has (same skinning matrix: rigidly attached), else with the arm
      // of its side; else its vertices collapse (unseen in first person).
      const sk = anim.skeleton;
      const skin = new Array(sk.bones.length);
      const skinOf = i => {
        if (skin[i] !== undefined) return skin[i];
        const b = sk.bones[i];
        if (byName[b]) skin[i] = mulColumns(byName[b], inverseBind(sk)[i]);
        else {
          let a = sk.parents[i];
          while (a >= 0 && !byName[sk.bones[a]]) a = sk.parents[a];
          if (a >= 0) skin[i] = skinOf(a);
          else {
            const side = /_L$|_l$/.test(b) ? "arm_upper_L" : /_R$|_r$/.test(b) ? "arm_upper_R" : null;
            const k = side ? sk.bones.indexOf(side) : -1;
            skin[i] = k >= 0 && byName[side] ? skinOf(k) : new Array(16).fill(0);
          }
        }
        return skin[i];
      };
      const out = new Float32Array(sk.bones.length * 16);
      sk.bones.forEach((b, i) => { armSkin[b] = skinOf(i); out.set(armSkin[b], i * 16); });
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, anim.bonesTexture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, sk.bones.length * 4, 1, gl.RGBA, gl.FLOAT, out);
    }
    if (anim.worn) this.poseGloves(anim.worn, byName, armSkin);  // after the arms: falls back on their matrices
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
    this.environmentName = name ?? null;
    if (!name) {
      this.renderer.envMap = null;
      this.render();
      return;
    }
    const index = await this.fetchJson("environments/index.json");
    const entry = index[name];
    if (!entry) throw new Error(`unknown environment "${name}"`);
    // a "flat" scene (filmed in the game: an image and a video loop) is shown by the page behind the
    // canvas (<skin-viewer>'s backdrop); the engine only takes its light. Others draw their image.
    const flat = entry.imageKind === "flat";
    const map = await this.cached(`env:${name}`, async () => {
      const [bin, bitmap] = await Promise.all([
        this.fetchOk(entry.env).then(r => r.arrayBuffer()),
        flat ? null : this.fetchOk(entry.image).then(r => r.blob()).then(async b => {
          // a panorama wider than the GPU takes (8192: some phones stop at 4096) is scaled down
          const max = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE);
          const bitmap = await createImageBitmap(b);
          if (bitmap.width <= max) return bitmap;
          const scaled = await createImageBitmap(bitmap, { resizeWidth: max, resizeHeight: Math.round(bitmap.height * max / bitmap.width), resizeQuality: "high" });
          bitmap.close();
          return scaled;
        }),
      ]);
      let offset = 0;
      const levels = entry.levels.map(([width, height]) => {
        const data = new Uint16Array(bin, offset, width * height * 3);
        offset += width * height * 3 * 2;
        return { data, width, height };
      });
      const photo = entry.imageKind === "photo";
      return { env: createMipChainTexture(this.gl, levels), image: bitmap ? createTexture(this.gl, bitmap, { srgb: false, mipmaps: true }) : null,
        levels: levels.length, photo, flat, imageAspect: bitmap ? bitmap.width / bitmap.height : 16 / 9 };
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
    await this.prepare(item);
    if (this.item !== item) return;  // another item was loaded meanwhile
    this.render();
    this.onUpgrade?.(this.item);
  }

  /** Changes seed and/or wear of the loaded item (fast path). */
  /**
   * Changes seed, wear or StatTrak counter of the loaded item (and the pattern and float of the
   * gloves worn, `gloves: { seed, wear }`): a repaint, nothing to download.
   * draft: paints at a lower resolution (a quarter of the GPU work), for changes made while
   * dragging a slider; the last change is then repainted without it.
   */
  async setItem({ seed, wear, stattrak, stickers, gloves } = {}, { draft = false } = {}) {
    if (!this.item) return;
    this.draft = draft;
    // the gloves worn: their own pattern and float (the same pair: a repaint too)
    const worn = this.item.worn && gloves ? this.item.parts.find(p => p.worn)?.paint : null;
    if (worn) {
      worn.seed = this.item.worn.seed = Number(gloves.seed) || 0;
      worn.wear = this.item.worn.wear = Number(gloves.wear) || 0;
    }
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
  async prepareStickers(item = this.item) {
    // the item's own stickers, then the sticker sealed in a slab hung on it (its own layer)
    const own = item.stickers;
    const slab = item.parts.some(p => p.attached && p.info.target?.F_STICKERS) && item.keychains?.[0]?.wrappedSticker
      ? stickerList([{ slot: 0, stickerId: item.keychains[0].wrappedSticker }]) : [];
    const patches = item.patches ?? [];
    const stickers = [...own, ...slab, ...patches];
    if (!stickers.length) {
      item.stickerState = null;
      for (const part of item.parts) part.stickers = null;
      return;
    }
    const data = await Promise.all(stickers.map(s => this.fetchJson(`stickers/${s.id}.json`).catch(() => null)));
    const key = stickers.map(s => s.id).join(",") + ":" + this.quality;
    const arrays = await this.cached(`stickers:${key}`, async () => {
      const load = async (name, srgb, fallback) => Promise.all(data.map(async d => (await this.texture(d?.values?.[name], srgb)) ?? fallback));
      const [color, nr, sfx, spectrum, glitter] = await Promise.all([
        load("g_tColor", true, this.defaults.clear), load("g_tNormalRoughness", false, this.defaults.stickerNR),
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
    if (item !== this.item && item !== this.loading) return;
    let scratches = null;
    const tints = data.some(d => d?.kind === "graffiti") ? await this.fetchJson("stickers/tints.json") : {};
    await Promise.all(item.parts.map(async part => {
      const target = part.info.target ?? {};
      if (part.agent && target.F_PATCHES && patches.length) {  // an agent's patches, on its body
        const base = own.length + slab.length;
        part.stickers = { ...patchUniforms(target, patches), base, patches: true, inputs: this.defaults.white };
        return;
      }
      const mine = part.attached ? slab : own;
      if (!target.F_STICKERS || !part.primitive.stickerUv || !mine.length) { part.stickers = null; return; }
      const [inputs, scratch] = await Promise.all([this.texture(target.g_tStickerWepInputs, false),
        this.texture(target.g_tStickerScratches, false)]);
      scratches ??= scratch;
      const base = part.attached ? own.length : 0;
      const slots = part.attached ? null : item.weaponData.stickerSlots?.[item.variant] ?? null;
      const card = item.weaponData.kind === "card";  // the whole card takes the sticker
      part.stickers = inputs || card
        ? { ...stickerUniforms(target, mine, data.slice(base, base + mine.length), slots, tints), inputs: inputs ?? (card ? this.defaults.cardInputs : this.defaults.white), base }
        : null;
    }));
    item.stickerState = { arrays, scratches: scratches ?? this.defaults.white, sampler: this.stickerSampler, count: stickers.length };
  }

  /** Runs the paint recipe of each part and the composite passes. */
  async prepare(item = this.item) {
    // Only the latest call may write: an older one (e.g. a seed change while textures load) stops at its next step.
    const token = item.prepareToken = (item.prepareToken ?? 0) + 1;
    const current = () => token === item.prepareToken && (item === this.item || item === this.loading);
    const { parts } = item;
    // Every part's new look is applied at once, when all of them are ready: the item on screen
    // never shows half painted (nor a hand holding nothing while the weapon loads).
    const staged = [];
    await Promise.all(parts.map(async part => {
      const next = {};
      staged.push([part, next]);
      const target = part.info.target;
      // a part may carry its own finish (worn gloves), else the item's
      const { paintData, seed, wear } = part.paint ?? item;
      const style = paintData?.style ?? 0;
      if (part.info.role !== "paint" || !paintData || !paintApplies(paintData.recipe, part.info.attributes)) {
        const tex = (ref, srgb) => this.texture(ref, srgb);
        const [albedo, roughMetal, normal, occlusion, tintMask, glitter, selfIllum, decal, detail] = await Promise.all([
          tex(target.g_tColor, true), tex(target.g_tMetalness, false),
          tex(target.g_tNormal, false), tex(target.g_tAmbientOcclusion, false),
          tex(target.g_tTintMask, false), tex(target.g_tGlitterNormal, false),
          tex(target.g_tSelfIllumMask, false),
          target.F_DECAL_TEXTURE && part.primitive.stickerUv ? tex(target.g_tDecal, true) : null,
          target.g_tDetail ? tex(target.g_tDetail, true) : null,
        ]);
        if (!current()) return;
        next.textures = {
          albedo: albedo ?? this.defaults.white, roughMetal: roughMetal ?? this.defaults.white,
          normal: normal ?? this.defaults.normal, occlusion: occlusion ?? this.defaults.white,
          tintMask: tintMask ?? this.defaults.white, glitter: glitter ?? this.defaults.normal,
          selfIllum: selfIllum ?? this.defaults.white,
          decal, detail,
        };
        const first = v => (Array.isArray(v) ? v[0] : v) ?? 0;
        // csgo_weapon's self-illumination (the StatTrak display), alpha test and depth bias
        next.selfIllum = first(target.F_SELF_ILLUM) ? (first(target.g_flSelfIllumBrightness) || 1) * (first(target.F_STATTRAK) ? STATTRAK_GLOW : 1) : 0;
        next.alphaTest = first(target.F_ALPHA_TEST) ? first(target.g_flAlphaTestReference) || 0.5 : 0;
        next.zBias = first(target.g_flZBias);
        next.roughMetalSrgb = false;
        const shader = part.info.shader ?? "";
        next.layout = shader.startsWith("csgo_character") ? 1 : shader === "csgo_weapon" ? 2 : shader === "csgo_simple_liquid" ? 3
          : GENERIC_SHADERS.has(shader) ? 4 : shader === "unlit" ? 5 : 0;
        next.metal = [roughMetal ? 1 : 0, first(target.g_flMetalness)];
        next.adjustments = colorAdjustments(target, part.info.dynamic, part.seed ?? seed);
        next.liquidValues = next.layout === 3 ? liquidValues(target, part.info.dynamic) : null;  // per view, in render()
        next.pearlescentScale = next.adjustments.pearlescentScale;
        next.iridescence = next.adjustments.iridescence;
        return;
      }

      const model = { target, attributes: { composite_inputs: part.info.compositeInputs }, targetAttributes: part.info.attributes };
      const result = runRecipe(paintData.recipe, model, { seed, wear });
      const compositor = await this.compositor(paintData.compositeShader ?? "csgo_customweapon");
      const shaders = compositor.index;
      // a first picture is painted at 1024, unless every texture it reads is already loaded at full size (a view change)
      const cap = (this.quality !== "high" && !item.sharp) || this.targetQuality !== "high" || this.draft ? 1024 : 2048;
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
        const rt = compositor.target(`${item.bank}:${parts.indexOf(part)}:${pass.target}`, size);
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
      next.textures = {
        albedo: rendered.g_tColor ?? this.defaults.white,
        roughMetal: rendered.g_tMetalness ?? this.defaults.white,
        normal: normal ?? this.defaults.normal,
        occlusion: occlusion ?? this.defaults.white,
      };
      const generated = name => rendered[name] !== undefined && material[name]?.generated !== undefined;
      next.roughMetalSrgb = true;
      next.normalSrgb = generated("g_tNormal");
      next.occlusionSrgb = generated("g_tAmbientOcclusion");
      const first = v => (Array.isArray(v) ? v[0] : v) ?? 0;
      // Gloves render with csgo_character: roughness in the normal map, cloth sheen.
      next.layout = shaders.shader === "csgo_customglove" ? 1 : 0;
      next.sheenScale = next.layout ? first(material.g_flSheenScale ?? 0.667) : 0;
      next.pearlescentScale = first(material.g_flPearlescentScale);
      next.iridescence = first(material.F_IRIDESCENCE)
        ? [first(material.g_flIridescentStrength), first(material.g_flIridescentScale), first(material.g_flIridescentHueShift)]
        : [0, 0, 0];
      next.rolled = result.rolled;
    }));
    if (!current()) return false;
    for (const [part, next] of staged) Object.assign(part, next);
    return true;
  }

  // -- camera and drawing ---------------------------------------------------------------------

  /**
   * Frames the weapon from its side: the camera looks along the model's thinnest axis, the
   * longest axis runs across the screen and the remaining one points up. Guns are modelled
   * lying down and knives standing up; both end up horizontal.
   */
  frame() {
    const framed = this.item.agent ? this.item.parts.filter(p => p.agent) : this.item.parts.filter(p => !p.attached);
    const bounds = framed.reduce((b, p) => ({
      min: b.min.map((v, i) => Math.min(v, p.primitive.bounds.min[i])),
      max: b.max.map((v, i) => Math.max(v, p.primitive.bounds.max[i])),
    }), { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
    const size = vec3.sub(bounds.max, bounds.min);
    const unit = i => [0, 1, 2].map(k => (k === i ? 1 : 0));
    const centre = vec3.scale(vec3.add(bounds.min, bounds.max), 0.5);
    const [thin, mid] = [0, 1, 2].sort((a, b) => size[a] - size[b]);
    const view = this.item.agent ? null : this.item.weaponData.view;  // held: the agent is framed
    if (view) {
      // items the pipeline posed (gloves, charms, dual pistols) carry their camera
      this.orbit.front = view.front;
      this.orbit.up = view.up;
    } else if (UPRIGHT_KINDS.has(this.item.weaponData.kind) || this.item.agent) {
      // standing items (cases, coins, pins, music kits, agents): the game's up (glTF y) stays up,
      // seen from the thinner horizontal side (their face)
      this.orbit.up = [0, 1, 0];
      this.orbit.front = size[0] < size[2] ? [1, 0, 0] : [0, 0, 1];
    } else {
      this.orbit.front = unit(thin);
      this.orbit.up = unit(mid);
    }
    // The item turns round the centre of its surface, which never moves: a point on the item
    // (the bounding box centre can be in the air, beside a pistol's grip).
    const shown = this.item.agent ? framed : this.item.parts.filter(p => !p.attached && (p.info.role !== "stattrak" || this.item.stattrak !== null));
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
    // a standing agent fills the view's height; `fill` (> 1) frames any item closer
    this.orbit.margin = Math.max(1.05, (this.item.agent ? 1.25 : 1.8) / (this.fill ?? 1));
    this.framed = { yaw: this.orbit.yaw, pitch: this.orbit.pitch };  // a panorama scene turns from here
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
  fit(margin = this.orbit.margin ?? 1.8) {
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
    if (this.item?.anim) {
      // first person: the eye at the viewmodel's origin, looking along the game's forward (glTF +z)
      const aspect = this.canvas.width / Math.max(1, this.canvas.height);
      // the game's defaults (viewmodel_fov 60, viewmodel_offset_x/y/z 1, 1, -1, read in the game
      // 2026-11-08): the FOV is horizontal at 4:3; the offsets move the viewmodel right, forward
      // and down by inches, i.e. the eye the other way (glTF: x left, y up, z forward)
      const gloves = this.item.anim.gloves ? this.glovesCamera ?? GLOVES_CAMERA : null;
      const vm = this.viewmodel ?? (rigKind(this.item) === "knife" ? VIEWMODEL_KNIFE : VIEWMODEL);
      // the gloves keep their width on screens narrower than 16:9
      const fov = gloves ? 2 * Math.atan(Math.tan((gloves.fov * Math.PI) / 360) * Math.max(1, gloves.aspect / aspect))
        : 2 * Math.atan(Math.tan((vm.fov * Math.PI) / 360) * 0.75);
      const position = gloves ? gloves.position.map(v => v * INCH) : [vm.offset[0] * INCH, -vm.offset[2] * INCH, -vm.offset[1] * INCH];
      const look = gloves ? gloves.look : [0, 0, 1];
      const up = gloves?.up ?? [0, 1, 0], forward = vec3.scale(look, -1), right = vec3.normalize(vec3.cross(up, forward));
      const tanUp = Math.tan(fov / 2);
      // zoomed with the wheel: a part of the view, as for items (zoomAt)
      const crop = this.orbit.crop ?? { x: 0, y: 0, zoom: 1 };
      const z = crop.zoom;
      const lens = multiply([z, 0, 0, 0, 0, z, 0, 0, 0, 0, 1, 0, -crop.x * z, -crop.y * z, 0, 1], perspective(fov, aspect, 0.01, 10));
      return { viewProjection: multiply(lens, lookAt(position, vec3.add(position, look), up)), position,
        basis: [right, up, forward], tanHalfFov: [tanUp * aspect, tanUp], crop };
    }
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

  /** The length of the loaded inspect animation in seconds (0 without one). */
  inspectDuration() {
    const h = this.item?.anim?.header;
    return h ? (h.frames - 1) / h.fps : 0;
  }

  /**
   * The inspect clips of a weapon (inspects/index.json), as [{ name, label }]: the game's
   * "lookat" variants (a knife often has several), in their order.
   */
  async inspectClips(weapon) {
    const index = await this.fetchJson("inspects/index.json").catch(() => null);
    const kinds = { draw: "after drawing", transfix: "transfix", transfixcancel: "transfix, cancelled" };
    return (index?.weapons?.[weapon] ?? []).map(name => {
      const m = /^lookat0(\d)_(?:(draw|transfix|transfixcancel)_)?/.exec(name);
      const label = m ? `Inspect ${m[1]}${m[2] ? ` (${kinds[m[2]]})` : ""}` : name;
      return { name, label, plain: Boolean(m && !m[2]) };
    }).sort((a, b) => (b.plain - a.plain) || a.name.localeCompare(b.name));
  }

  /** Whether the hands keep moving once the inspect is over (the weapon has an idle loop). */
  inspectIdles() {
    return Boolean(this.item?.anim?.idle);
  }

  /** Whether the item moves by itself (a liquid): the page then calls tick() and render() each frame. */
  animated() {
    return Boolean(this.item?.anim || this.item?.parts.some(p => p.liquidValues));
  }

  /** Sets the clock that liquids move with (seconds; null keeps them still, as in screenshots). */
  tick(seconds) {
    this.clock = seconds;
  }

  render() {
    if (!this.item) return;
    const anim = this.item.anim;
    if (anim) {  // the inspect animation at inspectTime (played once, then held), or at a fixed frame (screenshots)
      const h = anim.header;
      // between two of the clip's frames (30 per second): the motion stays smooth at any frame rate
      const frame = this.inspectFrame ?? (this.inspectTime ?? 0) * h.fps;
      // past its end: the idle loop, eased in from the inspect's last pose
      const over = this.inspectFrame == null && anim.idle ? (this.inspectTime ?? 0) - (h.frames - 1) / h.fps : 0;
      const ih = anim.idle?.header, turn = over > 0 ? over % ((ih.frames - 1) / ih.fps) : 0;
      const ease = Math.min(1, (anim.idle?.open ? turn : over) / 0.35);
      this.poseInspect(anim, Math.max(0, Math.min(h.frames - 1, frame)),
        over > 0 ? { frame: turn * ih.fps, weight: ease * ease * (3 - 2 * ease) } : null);
    }
    // parts still being painted (a newer prepare() took over) are not drawn yet; the StatTrak
    // module only on StatTrak items, its display showing the counter
    const stattrak = this.item.stattrak;
    const parts = this.item.parts
      .filter(p => p.textures?.albedo && (p.info.role !== "stattrak" || stattrak !== null) && (!this.partFilter || this.partFilter(p)))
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
    this.renderer.stickers = this.item.stickerState ?? null;
    // a sticker on its card, as in the game's inspect view (CS2 capture of a sticker item,
    // 2026-11-09): lit far more than a weapon (its paper shows near white), and a new, glossy
    // sticker reflects little (the room behind the camera is dark; ours would veil it)
    const card = this.item.weapon === "@card";
    const kind = rigKind(this.item);
    const game = this.lighting === "game" || (this.lighting === "auto" && this.environmentName === "warehouse" && GAME_GAINS[kind] !== undefined);
    const gain = this.gameGain ?? GAME_GAINS[kind] ?? [4, 4];
    this.renderer.lightDiffuse = card && !game ? CARD_LIGHT : 1.0;
    this.renderer.holoShift = card ? HOLO_SHIFT_CARD : HOLO_SHIFT_WEAPON;
    // the scene stays still while the item turns, as in the game's inspect view
    this.renderer.skyTurn = [0, 0];
    this.renderer.rig = game ? GAME_RIGS[kind].map(({ axis, light }) =>
      ({ axis, light: [light[0] * gain[0], light[1] * gain[0], light[2] * gain[0], light[3]] })) : null;
    this.renderer.envDiffuseScale = game ? gain[1] : 1;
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
