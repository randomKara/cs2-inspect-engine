/**
 * From the values of one composite pass to the uniforms and static combo of the game's
 * csgo_customweapon pixel shader.
 *
 * Material values are what an artist sets (colors in gamma space, rotations in degrees...).
 * The shader reads derived values: each "Expression(...)" of the shader source is ported
 * here by name. Values neither set nor derived take the shader's default, read by the
 * pipeline from the shader itself (assets/shaders/index.json, "defaults").
 */

import { texCoordTransform } from "./transform.js";

/** sRGB gamma to linear, per channel (the shader's SrgbGammaToLinear). */
export const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

/** The shader's "levels" encoding: float3(-x, -1.4427 * log(max(.0001, 1 - y)), 2 - z). */
const levels = ([x, y, z]) => [-x, -1.4427 * Math.log(Math.max(0.0001, 1 - y)), 2 - z];

const vec = (v, n) => {
  const a = Array.isArray(v) ? v : [v ?? 0];
  return Array.from({ length: n }, (_, i) => a[i] ?? 0);
};
const num = v => Number((Array.isArray(v) ? v[0] : v) ?? 0);

/**
 * How the weapon's size scales a texture. The compiled shader has two variants of every
 * texture transform, one per stage: the vertex shader (UV-mapped styles: the pattern follows
 * the UVs) scales by g_flUvScale1, the pixel shader (styles projected from the position map:
 * spray paint, anodized airbrushed, halftones) by g_flWeaponLength1 / 36. Both checked against
 * CS2 captures: AK-47 | Case Hardened (UV) and UMP-45 | Moonrise (projected).
 */
export const SIZE_MODES = {
  uvScale: v => num(v.g_flUvScale1 ?? 1),
  length: v => num(v.g_flWeaponLength1 ?? 36) / 36,
};

function transform(v, prefix, { rotation = 0, sizeMode = "uvScale", scaleName, offsetName, rotationName } = {}) {
  const size = num(v.g_bIgnoreWeaponSizeScale) ? 1 : SIZE_MODES[sizeMode](v);
  const scale = num(v[scaleName ?? `g_fl${prefix}TexCoordScale`] ?? 1) * size;
  const rot = num(v[rotationName ?? `g_fl${prefix}TexCoordRotation`]) + rotation;
  const [ox, oy] = vec(v[offsetName ?? `g_v${prefix}TexCoordOffset`], 2);
  return texCoordTransform(scale, rot, ox, oy);
}

/**
 * Uniform values for one pass.
 * @param {object} values   the pass values (runRecipe output)
 * @param {object} defaults shader parameter defaults: name -> number[]
 * @returns {object} uniform name -> number | number[]. Transforms for the vertex shader are
 *   prefixed "vs_" (see SIZE_MODES); the unprefixed ones are the pixel shader's.
 */
export function shaderUniforms(values, defaults) {
  const v = values;
  const get = name => v[name] ?? defaults[name];
  const out = {};
  for (const [name, def] of Object.entries(defaults)) out[name] = v[name] ?? def;

  for (let i = 0; i < 4; i++) out[`g_vColor${i}`] = vec(get(`g_vColor${i}`), 3).map(srgbToLinear);

  out.bRoughnessMode = num(v.F_ROUGHNESS_MODE);
  out.bSpraypaintHalftone = num(v.F_SPRAYPAINT_HALFTONE);
  out.g_bRoughnessPerColor = num(v.F_ROUGHNESS_PER_COLOR);
  out.nOverlayBlendMode = num(v.F_OVERLAY_BLEND_MODE);
  out.nOverlayMaskMode = num(v.F_OVERLAY_MASK);
  out.g_fColorBoostFactor = 64 - 1;

  out.g_vAlbedoLevels = levels([-0.045, 0.4, 1.15]);
  out.g_vDarkMetallicAlbedoLevels = levels([-0.1, 0.4, 1.08]);
  out.g_vMetallicAlbedoLevels = levels([-0.45, 0.4, 1.08]);
  out.g_vMetallicPaintAlbedoLevels = levels([-0.08, 0.6, 1]);
  out.g_vPaintAlbedoLevels = levels([-0.045, 0.6, 1]);
  out.g_vHalftonePatternLevels = levels(vec(get("g_vHalftonePatternLevels"), 3));

  const blend = vec(get("g_vSprayBlend"), 2);
  out.g_vSprayBiasBlend = [num(get("g_bBiasSpray")) ? 1 : 0, blend[0], blend[1]];
  out.g_fOverlayDurability = 1 - num(get("g_fOverlayDurability"));
  out.g_vPaintDurability = vec(get("g_vPaintDurability"), 4).map(x => 1 - x);
  out.g_bOverlayUsesPatternUVs = num(get("g_bOverlayUsesPatternUVs")) || num(get("g_bOverlayUsesUniqueUVs")) ? 1 : 0;

  const merged = { ...defaults, ...v };
  const pair = (name, m) => { out[`${name}0`] = Array.from(m.subarray(0, 4)); out[`${name}1`] = Array.from(m.subarray(4, 8)); };
  for (const [prefix, sizeMode] of [["vs_", "uvScale"], ["", "length"]]) {
    pair(`${prefix}g_vPatternTexCoordXform`, transform(merged, "Pattern", { sizeMode }));
    pair(`${prefix}g_vWearTexCoordXform`, transform(merged, "Wear", { sizeMode }));
    pair(`${prefix}g_vGrungeTexCoordXform`, transform(merged, "Grunge", { sizeMode }));
    pair(`${prefix}g_vOverlayTexCoordXform`, transform(merged, "Overlay", { sizeMode }));
  }
  for (const k of ["A", "B", "C"]) {
    const rotation = num(merged[`g_flHalftoneRotationOffset${k}`]);
    pair(`g_vPatternTexCoordXformHalftone${k}`, transform(merged, "Pattern", { sizeMode: "length", rotation }));
  }
  out.vs_g_bOverlayUsesPatternUVs = out.g_bOverlayUsesPatternUVs;
  out.vs_g_bOverlayUsesUniqueUVs = num(get("g_bOverlayUsesUniqueUVs"));
  return out;
}

/** The static combo the game compiles for these values: S_* switch -> value. */
export function staticCombo(values, combos) {
  const out = {};
  for (const c of combos) {
    const feature = "F_" + c.name.slice(2);
    out[c.name] = Math.min(c.max, Math.max(c.min, num(values[feature] ?? c.min)));
  }
  return out;
}

/** Mixed-radix id of a static combo (first combo varies fastest), as numbered by the game. */
export function staticComboId(combo, combos) {
  let id = 0;
  let stride = 1;
  for (const c of combos) {
    id += (combo[c.name] - c.min) * stride;
    stride *= c.max - c.min + 1;
  }
  return id;
}

/**
 * Textures the shader reads with sRGB decoding. The game declares this per texture; the
 * pattern is a color image for the custom-texture styles (6, 7, 8) and a mask otherwise.
 */
export function readsSrgb(textureName, paintStyle, srgbTextures) {
  if (textureName === "g_tPattern") return paintStyle >= 6;
  return srgbTextures.includes(textureName);
}
