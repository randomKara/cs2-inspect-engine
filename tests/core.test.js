// Unit tests of core/. Run with: node --test tests/
// Reference values were checked against the game's compiled expressions and against
// ChainSkins' viewer (the uniforms it sends to the GPU for AK-47 | Case Hardened, seed 661).

import { matrixColorCorrect2, matrixColorTint2 } from "../core/color-matrix.js";
import { evaluate } from "../core/expression.js";
import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeInspectLink, encodeInspectLink, inspectPayload, itemFromInspect } from "../core/inspect.js";
import { UniformRandomStream } from "../core/random.js";
import { runRecipe } from "../core/recipe.js";
import { shaderUniforms, srgbToLinear, staticCombo, staticComboId } from "../core/shader-values.js";
import { roundHundredth, texCoordTransform } from "../core/transform.js";

const close = (actual, expected, eps, label) => {
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < eps, `${label}[${i}]: ${v} != ${expected[i]}`));
};

// The roll list of the game's shared paint composite (weapons/paints/legacy/_shared_paint_generic).
const ROLLS = [
  "econ_instance.g_vPatternTexCoordOffset.xy",
  "econ_instance.g_flPatternTexCoordRotation.x",
  "grunge_wear.g_flWearTexCoordScale.x",
  "grunge_wear.g_vWearTexCoordOffset.xy",
  "grunge_wear.g_flWearTexCoordRotation.x",
  "grunge_wear.g_flGrungeTexCoordScale.x",
  "grunge_wear.g_vGrungeTexCoordOffset.xy",
  "grunge_wear.g_flGrungeTexCoordRotation.x",
];

/** A hand-written recipe with the structure of a legacy paint (no game data). */
function legacyRecipe({ patternBounds = true } = {}) {
  const unit = { min: [0, 0], max: [1, 1] };
  return {
    containers: {
      target: { kind: "target" },
      composite_inputs: { kind: "target_attribute", attribute: "composite_inputs" },
      paint: { kind: "values", values: { F_PAINT_STYLE: 7, g_flPatternTexCoordScale: 1, g_vColor0: [1, 1, 1, 1] } },
      econ_instance: {
        kind: "values",
        values: { g_nRandomSeed: 0, g_flWearAmount: 0, g_flPatternTexCoordRotation: 0, g_vPatternTexCoordOffset: [0, 0] },
        bounds: patternBounds ? { g_flPatternTexCoordRotation: { min: [0], max: [360] }, g_vPatternTexCoordOffset: unit } : {},
      },
      grunge_wear: {
        kind: "values",
        values: {},
        bounds: {
          g_flWearTexCoordScale: { min: [1.6], max: [1.8] }, g_vWearTexCoordOffset: unit, g_flWearTexCoordRotation: { min: [0], max: [360] },
          g_flGrungeTexCoordScale: { min: [1.6], max: [1.8] }, g_vGrungeTexCoordOffset: unit, g_flGrungeTexCoordRotation: { min: [0], max: [360] },
        },
      },
      override_vars: { kind: "values", values: {} },
    },
    mutators: [
      { op: "group", mutators: [{ op: "roll", seed: "econ_instance.g_nRandomSeed", vars: ROLLS }] },
      { op: "init", from: "target" },
      {
        op: "generate", target: "g_tColor", from: "paint", resolution: 4096, steps: [
          { op: "copyKeys", from: "composite_inputs" },
          { op: "copyKeys", from: "econ_instance" },
          { op: "copyKeys", from: "grunge_wear" },
          { op: "set", name: "F_SEPARATE_CHANNEL_INPUTS", value: 1, if: [{ container: "composite_inputs", var: "F_SEPARATE_CHANNEL_INPUTS", equals: "1" }] },
        ],
      },
      {
        op: "generate", target: "g_tMetalness", from: "paint", resolution: 4096, steps: [
          { op: "copyKeys", from: "composite_inputs" },
          { op: "copy", from: "target", property: "g_tMetalness", to: "g_tMetalness" },
          { op: "set", name: "F_ROUGHNESS_MODE", value: true },
        ],
      },
      { op: "copy", from: "paint", property: "g_tNormal", to: "g_tNormal", if: [{ container: "paint", var: "g_tNormal" }] },
    ],
  };
}

const AK47_LEGACY = {
  target: { g_tMetalness: { texture: "target_metalness" } },
  attributes: { composite_inputs: { g_flUvScale1: 0.549, g_flWeaponLength1: 37.746 } },
};

test("random stream: seed 661 pattern rolls", () => {
  const rng = new UniformRandomStream(661);
  close([rng.nextFloat(0, 1), rng.nextFloat(0, 1)], [0.3163, 0.487], 1e-4, "offset");
  close([rng.nextFloat(0, 360)], [105.37], 1e-2, "rotation");
});

test("random stream: floats stay in range and are deterministic", () => {
  for (const seed of [0, 1, 42, 1000]) {
    const a = new UniformRandomStream(seed);
    const b = new UniformRandomStream(seed);
    for (let i = 0; i < 100; i++) {
      const v = a.nextFloat(1.6, 1.8);
      assert.equal(v, b.nextFloat(1.6, 1.8));
      assert.ok(v >= 1.6 && v < 1.8);
    }
  }
});

test("texture transform: inputs are rounded to the hundredth", () => {
  assert.equal(roundHundredth(0.3163), 0.32);
  assert.equal(roundHundredth(105.374), 105.37);
  assert.equal(roundHundredth(0.995), 1);
});

test("texture transform: AK-47 legacy, seed 661 (matches ChainSkins' uniforms)", () => {
  const m = texCoordTransform(1 * 0.549, 105.37, 0.3163, 0.487);
  close(m.subarray(0, 4), [-0.14578, -0.53033, 0, 0.18016], 1e-4, "row0");
  close(m.subarray(4, 8), [0.53033, -0.14578, 0, 0.45156], 1e-4, "row1");
});

test("recipe: rolls, passes and the final material", () => {
  const { passes, material, rolled } = runRecipe(legacyRecipe(), AK47_LEGACY, { seed: 661, wear: 0.15 });
  close(rolled.g_vPatternTexCoordOffset, [0.3163, 0.487], 1e-4, "offset");
  assert.ok(Math.abs(rolled.g_flPatternTexCoordRotation - 105.37) < 1e-2);
  assert.ok(rolled.g_flWearTexCoordScale >= 1.6 && rolled.g_flWearTexCoordScale < 1.8);
  assert.deepEqual(passes.map(p => p.target), ["g_tColor", "g_tMetalness"]);
  assert.equal(passes[0].values.g_flUvScale1, 0.549);
  assert.equal(passes[0].values.g_flWearAmount, 0.15);
  assert.equal(passes[0].values.F_SEPARATE_CHANNEL_INPUTS, undefined, "condition false: not set");
  assert.equal(passes[1].values.F_ROUGHNESS_MODE, true);
  assert.deepEqual(passes[1].values.g_tMetalness, { texture: "target_metalness" });
  assert.deepEqual(material.g_tColor, { generated: 0 });
  assert.equal(material.g_tNormal, undefined, "paint has no normal map: not copied");
});

test("recipe: variables without bounds still consume their draws", () => {
  const fixed = runRecipe(legacyRecipe({ patternBounds: false }), AK47_LEGACY, { seed: 661, wear: 0 });
  const free = runRecipe(legacyRecipe(), AK47_LEGACY, { seed: 661, wear: 0 });
  assert.equal(fixed.rolled.g_vPatternTexCoordOffset, undefined);
  assert.equal(fixed.rolled.g_flWearTexCoordScale, free.rolled.g_flWearTexCoordScale);
  assert.deepEqual(fixed.passes[0].values.g_vPatternTexCoordOffset, [0, 0]);
});

test("recipe: equality conditions compare like the game", () => {
  const model = { ...AK47_LEGACY, attributes: { composite_inputs: { ...AK47_LEGACY.attributes.composite_inputs, F_SEPARATE_CHANNEL_INPUTS: 1 } } };
  const { passes } = runRecipe(legacyRecipe(), model, { seed: 1, wear: 0 });
  assert.equal(passes[0].values.F_SEPARATE_CHANNEL_INPUTS, 1);
});

test("shader values: colors, levels and static combo", () => {
  const values = { F_PAINT_STYLE: 7, F_ROUGHNESS_MODE: true, g_vColor1: [0.756863, 0.733333, 0.698039, 1], g_flUvScale1: 0.549,
    g_flPatternTexCoordScale: 1, g_flPatternTexCoordRotation: 105.37, g_vPatternTexCoordOffset: [0.3163, 0.487] };
  const u = shaderUniforms(values, { g_flPaintRoughness: 0.6 });
  close(u.g_vColor1, [0.756863, 0.733333, 0.698039].map(srgbToLinear), 1e-9, "color");
  close(u.g_vMetallicPaintAlbedoLevels, [0.08, 1.3219, 1], 1e-4, "levels");
  close(u.vs_g_vPatternTexCoordXform0, [-0.14578, -0.53033, 0, 0.18016], 1e-4, "vertex shader xform (g_flUvScale1)");
  assert.equal(u.bRoughnessMode, 1);
  assert.equal(u.g_flPaintRoughness, 0.6);
  const combos = [{ name: "S_PAINT_STYLE", min: 0, max: 8 }, { name: "S_OVERRIDE_NORMAL", min: 0, max: 1 }, { name: "S_SEPARATE_CHANNEL_INPUTS", min: 0, max: 1 }];
  const combo = staticCombo({ F_PAINT_STYLE: 3, F_SEPARATE_CHANNEL_INPUTS: 1 }, combos);
  assert.deepEqual(combo, { S_PAINT_STYLE: 3, S_OVERRIDE_NORMAL: 0, S_SEPARATE_CHANNEL_INPUTS: 1 });
  assert.equal(staticComboId(combo, combos), 3 + 1 * 9 * 2);
});

test("shader values: the weapon size scales wear and grunge too", () => {
  const scale = m => Math.hypot(m[0], m[1]);
  const u = shaderUniforms({ g_flUvScale1: 0.5, g_flWeaponLength1: 18, g_flWearTexCoordScale: 1.7 }, {});
  assert.ok(Math.abs(scale(u.vs_g_vWearTexCoordXform0) - 0.85) < 1e-6, "vertex shader: g_flUvScale1");
  assert.ok(Math.abs(scale(u.g_vWearTexCoordXform0) - 0.85) < 1e-6, "pixel shader: g_flWeaponLength1 / 36");
  const ignored = shaderUniforms({ g_flUvScale1: 0.5, g_flWearTexCoordScale: 1.7, g_bIgnoreWeaponSizeScale: 1 }, {});
  assert.ok(Math.abs(scale(ignored.vs_g_vWearTexCoordXform0) - 1.7) < 1e-6);
});

test("shader values: vertex and pixel shader transforms use different weapon scales", () => {
  const u = shaderUniforms({ g_flUvScale1: 0.882, g_flWeaponLength1: 29.23, g_flPatternTexCoordScale: 1 }, {});
  assert.ok(Math.abs(Math.hypot(...u.vs_g_vPatternTexCoordXform0.slice(0, 2)) - 0.88) < 1e-6);
  assert.ok(Math.abs(Math.hypot(...u.g_vPatternTexCoordXform0.slice(0, 2)) - 0.81) < 1e-6);
});

test("inspect link: offline decoding of a masked link", () => {
  const link = "steam://rungame/730/76561202255233023/+csgo_econ_action_preview%200018FB03202C280630033894DC9EF40340014DECA130";
  assert.equal(inspectPayload(link), "0018FB03202C280630033894DC9EF40340014DECA130");
  const item = decodeInspectLink(link);
  assert.equal(item.defindex, 507);
  assert.equal(item.paintIndex, 44);
  assert.equal(item.paintSeed, 1);
  assert.ok(item.paintWear > 0 && item.paintWear < 1);
  const index = { weapons: { weapon_knife_karambit: { defindex: 507 } }, paints: { aq_oiled: { index: 44 } } };
  assert.deepEqual(itemFromInspect(item, index), { weapon: "weapon_knife_karambit", paint: "aq_oiled", seed: 1, wear: item.paintWear, stickers: [], keychains: [] });
});

test("inspect link: corrupted data is rejected", () => {
  assert.throws(() => decodeInspectLink("0018FB03202C280630033894DC9EF40340014DECA131", { strict: true }), /checksum/);
  assert.throws(() => decodeInspectLink("steam://rungame/730/1/+csgo_econ_action_preview S1A2D3"), /item data/);
});

test("inspect link: encoding is the inverse of decoding", () => {
  const link = "steam://rungame/730/76561202255233023/+csgo_econ_action_preview%200018FB03202C280630033894DC9EF40340014DECA130";
  const item = decodeInspectLink(link);
  assert.equal(encodeInspectLink(item), link);
  const ak = { defindex: 7, paintIndex: 44, paintSeed: 661, paintWear: 0.15 };
  const back = decodeInspectLink(encodeInspectLink(ak));
  assert.equal(back.defindex, 7);
  assert.equal(back.paintSeed, 661);
  assert.equal(back.paintWear, Math.fround(0.15));
});

test("recipe: inverted conditions (m_bPassWhenTrue = false)", () => {
  const recipe = {
    containers: { target: { kind: "target" }, exposed: { kind: "values", values: { strength: 0.65, off: 0 } } },
    mutators: [
      { op: "init", from: "target" },
      { op: "set", name: "F_IRIDESCENCE", value: 1, if: [{ container: "exposed", var: "strength", equals: "0", not: true }] },
      { op: "set", name: "F_GLITTER", value: 1, if: [{ container: "exposed", var: "off", equals: "0", not: true }] },
    ],
  };
  const { material } = runRecipe(recipe, { target: {}, attributes: {} }, { seed: 0, wear: 0 });
  assert.equal(material.F_IRIDESCENCE, 1);
  assert.equal(material.F_GLITTER, undefined);
});

test("material expressions: charm parameters from the pattern", () => {
  const seed = { $KeychainSeed: 0.25 };
  assert.equal(evaluate("lerp(0, 45, $KeychainSeed)", seed), 11.25);
  assert.equal(evaluate("(0.5 + ($KeychainSeed * 3.5))", seed), 1.375);
  assert.ok(Math.abs(evaluate("lerp(0.3, 1.2, abs(cos((($KeychainSeed * 2) * 3.14))))", seed) - 0.30072) < 1e-4);
  assert.deepEqual(evaluate("float2(frac(($KeychainSeed * 7)), frac(($KeychainSeed * 13)))", seed), [0.75, 0.25]);
  assert.equal(evaluate("lerp((-30), (-5), $KeychainSeed)", seed), -23.75);
  assert.equal(evaluate("float2(0, $KeychainSeed).y", seed), 0.25);
  assert.throws(() => evaluate("alert(1)", seed));
});

test("inspect links: charms round-trip and map to their model", () => {
  const link = encodeInspectLink({ defindex: 1355, rarity: 3, quality: 4, keychains: [{ slot: 0, stickerId: 10, pattern: 54321 }] });
  const decoded = decodeInspectLink(link);
  assert.equal(decoded.keychains[0].stickerId, 10);
  assert.equal(decoded.keychains[0].pattern, 54321);
  const index = { weapons: { kc_missinglink_sam_catchup: { defindex: 1355, charmId: 10 } }, paints: {} };
  assert.deepEqual(itemFromInspect(decoded, index), { weapon: "kc_missinglink_sam_catchup", paint: null, seed: 54321, wear: 0 });
});

test("color matrices match ValveResourceFormat's tests", () => {
  const close = (got, want) => got.flat().forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-4, `${i}: ${v} vs ${want[i]}`));
  close(matrixColorTint2([1, 0, 0], 1), [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  close(matrixColorTint2([0.8, 0.2, 0.1], 0.5), [0.1645362, 0.44809985, 0.004551423, 0.5782959, 0.039536193, 0.57309985,
    0.004551423, 0.053295918, 0.039536167, 0.44809955, 0.12955141, -0.034203995, 0, 0, 0, 1]);
  close(matrixColorTint2([0.3, 0.6, 0.9], 1), [0.35118392, 0.20231664, 0.0020549623, 0.071405314, 0.017850554, 0.5356501,
    0.002054963, 0.2714053, 0.01785054, 0.20231657, 0.3353883, 0.47140527, 0, 0, 0, 1]);
  close(matrixColorTint2([0.5, 0.5, 0.5], 1), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  close(matrixColorCorrect2([1, 1, 1], [0.5, 0.5, 0.5]), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  close(matrixColorCorrect2([1.2, 0.8, 1.5], [0.3, 0.4, 0.5]), [1.468918, 0.32775292, 0.003329038, -0.095573515,
    0.028917892, 1.767753, 0.0033290382, -0.11957352, 0.028917892, 0.32775256, 1.4433291, -0.14357352, 0, 0, 0, 1]);
});

test("inspect links: StatTrak items carry their kill counter", () => {
  const index = { weapons: { weapon_ak47: { defindex: 7 } }, paints: { cu_ak47_cobra: { index: 282 } } };
  const st = decodeInspectLink("steam://rungame/730/76561202255233023/+csgo_econ_action_preview%20" +
    encodeInspectLink({ defindex: 7, paintIndex: 282, paintSeed: 661 }).split("%20")[1]);
  assert.equal(itemFromInspect(st, index).stattrak, undefined);
  // fields 9 (score type, 0) and 10 (value, 67) as MIAM's links write them
  const raw = [0, 0x18, 7, 0x20, 0x9a, 0x02, 0x48, 0, 0x50, 67];
  const sum = (() => { let c = ~0; for (const b of raw) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return (~c) >>> 0; })();
  const check = ((sum & 0xffff) ^ ((raw.length - 1) * sum)) >>> 0;
  const hex = [...raw, check >>> 24, (check >>> 16) & 255, (check >>> 8) & 255, check & 255].map(b => b.toString(16).padStart(2, "0")).join("");
  assert.equal(itemFromInspect(decodeInspectLink(hex), index).stattrak, 67);
});

test("inspect links: stickers round-trip, slot 0 written (the game skips stickers without a slot)", () => {
  const stickers = [{ slot: 0, stickerId: 38, wear: 0.5, rotation: 15, offsetX: -0.1, offsetY: 0.02 }, { slot: 3, stickerId: 202 }];
  const link = encodeInspectLink({ defindex: 7, paintIndex: 44, paintSeed: 661, paintWear: 0.15, stickers });
  const back = decodeInspectLink(link, { strict: true }).stickers;
  assert.equal(back.length, 2);
  assert.equal(back[0].slot, 0);
  assert.equal(back[0].stickerId, 38);
  assert.ok(Math.abs(back[0].offsetX + 0.1) < 1e-6 && back[0].rotation === 15);
  assert.deepEqual(back[1], { slot: 3, stickerId: 202 });
  assert.equal(encodeInspectLink({ defindex: 7, paintIndex: 44, paintSeed: 661, paintWear: 0.15, stickers: back }), link);
});

test("inspect links: every kind of item maps to something the engine draws", () => {
  const index = { weapons: {
    musickit_3: { defindex: 1314, musicIndex: 3 }, item_4001: { defindex: 4001 }, item_5105: { defindex: 5105 },
    kc_sticker_display_case: { defindex: 1355, charmId: 37 },
  }, paints: {} };
  const item = fields => itemFromInspect(decodeInspectLink(encodeInspectLink(fields), { strict: true }), index);
  assert.equal(item({ defindex: 1314, musicIndex: 3 }).weapon, "musickit_3");
  assert.equal(item({ defindex: 4001 }).weapon, "item_4001");   // a case
  assert.equal(item({ defindex: 5105 }).weapon, "item_5105");   // an agent
  for (const defindex of [1209, 4609, 1348, 1349]) {               // sticker, patch, graffiti: on a card
    const card = item({ defindex, stickers: [{ slot: 0, stickerId: 1701, tintId: 3 }] });
    assert.equal(card.weapon, "@card");
    assert.deepEqual(card.stickers, [{ slot: 0, stickerId: 1701, wear: 0, tintId: 3 }]);
  }
  // a sticker slab: the charm, its sealed sticker in its sticker slot
  const slab = item({ defindex: 1355, keychains: [{ slot: 0, stickerId: 37, wrappedSticker: 3150 }] });
  assert.equal(slab.weapon, "kc_sticker_display_case");
  assert.deepEqual(slab.stickers, [{ slot: 0, stickerId: 3150 }]);
});
