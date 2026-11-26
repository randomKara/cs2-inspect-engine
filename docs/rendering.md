# Rendering

This page describes how a painted weapon is produced, what is exact and what is approximate.

## 1. From item to textures

An item is a weapon, a paint, a seed (0–1000) and a wear value (the float, 0–1).

### Paint recipe

Each paint has a composite material (`weapons/paints/**/<paint>.vcompmat`). It defines
**containers** of values and a list of **mutators**. The pipeline turns it into a JSON
recipe (see [data-format.md](data-format.md#paint-recipe)); `core/recipe.js` runs it.

| Container | Holds |
|---|---|
| `paint` | the paint's material (`.vmat`): style, colors, pattern texture, scales... |
| `econ_instance` | the item: `g_nRandomSeed`, `g_flWearAmount`, and the pattern placement with its random bounds |
| `grunge_wear` | wear and grunge placement with their random bounds |
| `composite_inputs` | the weapon's composite inputs: masks, AO/cavity, base color, size (`g_flUvScale1`, `g_flWeaponLength1`) |
| `target`, `target_instance` | the weapon's render material |
| `exposed_params`, `override_vars` | per-paint overrides (newer paints) |

The mutators, in order: roll the seed, initialise the final material from the weapon's,
then **generate** two textures (`g_tColor` in color mode, `g_tMetalness` in roughness mode)
by starting from the paint's values and copying keys from the other containers, and finally
copy a few values to the final material (custom normal map, pearlescence...). Conditions
(`if`) compare container values like the game does (`true` matches `"1"` and `"true"`).

### Seed rolls

The roll list is given by the composite material itself. For the legacy paints (and the
current ones, which use the same list):

```
pattern offset (x, y), pattern rotation,
wear scale, wear offset (x, y), wear rotation,
grunge scale, grunge offset (x, y), grunge rotation
```

Each component is one call to Valve's `RandomFloat(min, max)` on a stream seeded with the
paint seed (`core/random.js`). The bounds come from the loose variables of the containers.

**A variable without bounds still consumes its draws** and keeps its value. This keeps
the order of the following draws fixed for every paint, and matches the fade-percentage
calculators the community has validated against the game. It is the one rule here not read
from the files: if the golden shots ever disagree, this is the first thing to check.

### Texture-coordinate transforms

The shader does not use a plain matrix: every input is rounded to the hundredth, then the
texture is rotated around the centre of the scaled square and offset
(`core/transform.js`, a line-by-line port of the compiled expression). Pattern, wear,
grunge and overlay use the same expression, each with its own scale, rotation and offset.

The scale is multiplied by the weapon's size factor unless `g_bIgnoreWeaponSizeScale` is
set. The compiled shader carries two variants of every transform, and they belong to the two
stages: the **vertex shader** (styles mapped on the UVs: the pattern coordinates are computed
per vertex) uses `g_flUvScale1`; the **pixel shader** (styles projected from the position map:
spray paint, anodized airbrushed, halftones) uses `g_flWeaponLength1 / 36`. Checked against
CS2 captures: AK-47 | Case Hardened (UV) and UMP-45 | Moonrise (projected) only match this
way. In the engine the vertex shader's uniforms are prefixed `vs_`, since WebGL links both
stages' uniforms by name.

> The weapon size also scales **wear and grunge**, not only the pattern. The first
> prototype missed this.

### Composite passes

For each generated texture the engine:

1. computes the static combo from the pass's `F_*` values (`S_PAINT_STYLE` = `F_PAINT_STYLE`,
   and so on) and loads that combo's program (`assets/shaders/<id>.frag`);
2. computes the uniforms (`core/shader-values.js`): colors through `SrgbGammaToLinear`, the
   albedo "levels" constants, `1 - x` durabilities, transforms, flags from features;
   anything else takes the shader's default, read from the shader by the pipeline;
3. binds every texture the program samples, each with the sampler state the shader names
   (`g_sTrilinearClamp`, `g_sTrilinearWrap`, or the pattern's sampler, whose address modes
   come from `g_nPatternTextureHorizontalSampling` / `...VerticalSampling`);
4. draws the UV square into an sRGB render target and builds its mipmaps.

**sRGB reads.** The shader declares which textures are read with sRGB decoding:
`g_tAmbientOcclusion`, `g_tColor`, `g_tGrunge`, `g_tOverlay`, the color ramps, and
`g_tPattern` for the custom-texture styles (custom paint, patina, gunsmith); for the other
styles the pattern is a mask, read linearly. Getting this wrong shifts colors and wear
everywhere (the first prototype read the AO texture linearly).

**Position maps.** The spray-paint styles project their pattern with a position map
(`g_tPosition`, an HDR texture). The pipeline stores it as raw half floats (`.f16`,
RGB16F); 8 bits are not enough (neighbouring texels differ by 0.0005).

**Render targets.** Both passes render to sRGB targets, as in the game. The roughness pass
output is converted to linear inside the shader, so the stored bytes are the raw values;
the final shader re-encodes what it samples (`uRoughMetalSrgb`).

**Repeating.** The textures are sampled with repeat addressing on the mesh: the legacy
models have UVs outside [0, 1] (the AK-47 magazine reaches v = -4), and the game paints
one square and repeats it.

## 2. From textures to pixels

`render/weapon.js` draws each primitive of the model:

- albedo from the color pass, roughness (R) and metalness (G) from the roughness pass,
  pearlescence (A) as a view-dependent hue shift (an approximation of the game's effect);
- normal from the weapon's (or the paint's) normal map, in the game's hemi-octahedral
  encoding, decoded as ValveResourceFormat does (checked to 0.003 on the AK-47);
- ambient occlusion from the weapon's AO texture.

Parts without a paint (sticker gaps, unpainted materials) use their own render material.

- gloves use the game's `csgo_character` layout instead: roughness in the normal map's blue
  channel, metalness (G) and cloth (B) in the metalness map; where cloth is set the specular
  color becomes `sqrt(albedo) * g_flSheenScale` (as in the game) with a cloth lobe (Charlie
  distribution) instead of GGX.

### Lighting

Two analytic parts that follow the camera, so nothing is downloaded or prefiltered:

- a rig of six spherical-Gaussian lights (key, fill, rim, top, floor, ambient) with closed-form
  diffuse irradiance and GGX specular (M. Pettineo's "SG series");
- a procedural room (`ENVIRONMENT`: a bright ceiling with a light strip, blue-grey walls, a
  dark floor) seen in reflections and lighting the diffuse, blurred with the roughness, with
  Karis' analytic fit of the split-sum BRDF.

Tone mapping is Khronos PBR Neutral, which keeps hues and saturation of the base colors, then
sRGB encoding.

This is **not** the game's lighting: the game renders the inspect view in its own scene (a
warehouse corridor), with environment maps and post-processing. Colors of the painted texture
are exact; their look under light is close but not identical.

Calibration (2026-11-05), against captures of the game's inspect view (see
[golden/](../golden/README.md)): on six weapons covering metal, paint and polymer, the mean
color of the weapon's pixels matches the game's within 3 % per channel, and the dark tenth
(shadows) within about 10 levels; gloves were checked by eye against 16 captures. Earlier, the
Steam market icons (game renders with the paint kit's `seed` and `wear_default`) showed sharp
highlights with deep metallic colors, which the sharp rig keeps.

## 3. Verified, approximate, open

| | Status |
|---|---|
| Seed rolls, transforms (pattern, wear, grunge) | exact; tested (tests/core.test.js), matches ChainSkins' GPU uniforms |
| Paint shaders | the game's own code, mechanically converted |
| Paint logic (containers, mutators, conditions) | port of the composite material format; covers every mutator type found in the game's paint files |
| sRGB reads, sampler states | from the shader declarations; pattern rule by style |
| Normal decoding | checked against ValveResourceFormat |
| Weapon render (lighting, pearlescence) | approximation, calibrated against CS2 inspect captures |
| Gloves (composite, pose, cloth) | the game's glove composite shader; pose and cloth lobe approximate (no inspect animation); the item view shows the model's `tools_preview_pose` (hands open, thumbs apart), each glove turned 20 degrees, palms towards each other (`stand_gloves` in the pipeline) |
| Stickers | the game's sticker shading; placement checked on 14 market links and 40 test links in CS2 |
| Charms on weapons | placement checked in CS2; the chain's swing is not simulated |
| Cases, coins, pins, music kits | csgo_vertexlitgeneric / csgo_complex read as their textures say; studio lighting |
| Agents, equipped view | the game's meshes and poses; skinning exact; patches on agents not yet drawn |
| Pattern sRGB reads | from the per-style declarations of the shader reconstruction: linear for styles 1, 2, 4, 5 and `S_USE_ALL_MASKS`, sRGB for patina age |
| Unbounded roll variables consume draws | consistent with community data; to confirm with golden shots |
| `g_flUvScale1` (vertex shader) vs `g_flWeaponLength1 / 36` (pixel shader) | checked against CS2 captures |

## The game's lights and scenes

Lighting (`lighting` of `/v1/shot`, `engine.lighting`): "studio" is the hand-tuned rig; "game" the
lights of CS2's inspect view (maps/warehouse_vanity: for each kind of item, the dynamic and
stationary lights that reach its slot, seen from its camera, `render/game-lights.js`); "auto"
(default) uses the game's for weapons and knives in the Warehouse scene, the studio elsewhere.
Gains per kind (direct lights, room light from the scene's probe), fitted on the golden set
(2026-11-09): weapons 4, 4 (score 45 against 42 with the studio), knives 3, 8 (47 against 29).
Gloves, display items and agents are not fitted yet. Same shader, same cost: no speed lost.

The StatTrak display: its self-illumination x2.5 (`STATTRAK_GLOW`), as bright as the game's digits
with its bloom (measured on a capture); no bloom pass, to stay fast.

Scenes: each vanity map is filmed in the game from its inspect camera, with the game's field
of view, everything on (rain, the passing train, clouds): `golden/capture_scene.py` puts the view
there, the screen is filmed 40 s and a 12 s seamless loop is cut (1 s cross-fade), WebM (VP9) and
MP4 (H.264), plus its first frame. `imageKind` "flat": `<skin-viewer>` shows the picture behind
the canvas at once and the video once it plays (paused off screen, not loaded under
prefers-reduced-motion or Save-Data); the engine only takes the scene's light (its probe). About
2 MB a scene instead of an 8192-pixel texture: switching is instant. Panoramas
(`capture_pano.py`, `stitch_pano.py`) showed what the vanity maps never show (a wide view reveals
unfinished sets: Overpass's sky) and ghosted what moves; they remain for other uses.

## Stickers (csgo_weapon F_STICKERS)

The weapon shader's sticker block is ported from the game's decompiled `csgo_weapon` pixel
shader (static combo S_STICKERS): each sticker is projected through the mesh's second texture
coordinates (TEXCOORD_1, a side view of the whole gun), `((uv2 - 0.5) - offset) * scale`, turned
by its rotation (turns); drawn where the weapon's sticker mask (`g_tStickerWepInputs` r) allows
and its own alpha (×12.75, the wear order above 0.078) covers; then the material's PBR color
fitting (albedo levels: the shader's constants), foil (metallic, tint from `g_vColorTint`,
`g_flTintSaturate` used as 1 - value as its Expression says), holo (a spectrum texture looked up
by the view and the key light), glitter, paper backing and wear (scratches, cavity, wear bias).
Up to five, in the link's order, each over the previous ones; their textures are layers of
texture arrays. Left out: the editor's peel animation and highlights, the mip-dependent edge
parallax (a slight thickening).

Placement, measured against CS2 captures (2026-11-08, `golden/`): a link's sticker slot names a
place of the model's `StickerMarkup` keyvalues for the mesh shown (hd or legacy), and the link's
offsets move it in the same units. Slots beyond the four default places exist on some models
only (the MAC-10's slot 4 is its slot 1 place; the M4A4's legacy mesh has 4-6; the AK-47 none):
an unknown slot is not drawn, as in the game. The link's `scale` has no visible effect. A link's
rotation is in degrees. Charms: a link's keychain offsets are a point of the weapon model's own
frame (inches), all zero meaning the model's `keychain` attachment.

Items with no 3D model of their own in the game's inspect view (a sticker, a patch, a graffiti)
are drawn on a card with the same sticker shading: a sticker's paper backing, a patch's card, a
light wall for graffiti (the texture tinted by the link's tint, `stickers/tints.json`).

A sticker's card is scraped as on a weapon (checked against CS2 captures of the same sticker on an
AK-47 at wear 0, 0.3, 0.5, 0.7, 0.9, 2026-11-09): it uses the weapons' scratches
(`sticker_default_scratches`, in each sticker's `card`) and a neutral sticker mask (1, 0.5: allowed
everywhere, no cavity bias, as the weapons' unmasked parts).

The card, fitted on the golden set (`golden/`, 18 stickers of every finish captured in CS2,
2026-11-09; mean score 26 -> 70): the sticker fills it (`CARD_STICKER_SCALE` 1), rounded corners
(`CARD_CORNER`, 4.5 % of its width), its lights' diffuse x2 (`CARD_LIGHT`: the game lights its
display slot more than a weapon). Its triangles used to face away from the camera: every
reflection was then seen at a grazing angle (Fresnel), which turned foil and gold stickers grey
or black.

Holo stickers: the spectrum is looked up at `hm.y + dot(v, n) + dot(v, L)` as in the game, `L`
being the game's per-view light, which is not our key light and differs per inspect setup: an
offset is added, fitted on CS2 captures (`HOLO_SHIFT_CARD` 0.1 on three holo stickers on their
card, `HOLO_SHIFT_WEAPON` 0.35 on an AK-47 with a holo sticker).

## Agents, equipped view, first-person inspects

Agents are skinned on the GPU (4 bones per vertex, bone matrices in a float texture). Poses are
the first frame of the game's UI animations (`poses/`: main menu idles per weapon class, buy menu
poses per weapon), read once from one agent exported with its 2,000+ clips; every agent shares the
bone names. An agent on its own holds a Desert Eagle in its main menu pistol pose, as the game's
inspect view shows it. The equipped view puts the weapon's "weapon" bone on the agent's "wpn"
bone in the weapon's buy menu pose.

First-person inspects play the weapon's viewmodel "lookat" clips (`inspects/`), resampled at 30
frames per second: an agent's first-person arms and sleeves are skinned to the viewmodel skeleton
by bone name (bones the viewmodel lacks follow their nearest ancestor that it has, except the forearm
twist bones `arm_lower_<side>_TWIST`/`_TWIST1`, which the game drives procedurally: they take a share
of the hand's twist round the forearm, a third and two thirds as they sit along it; without them
wrists and glove cuffs wrapped like a sweet wrapper when the hand turned), the sleeves
drawn with back faces culled as in the game (the camera sits inside their tubes); the weapon's
"weapon" bone follows "wpn", and its own bones the clip moves (a bolt, a magazine, a butterfly
knife's handles and blade) are skinned from the clip. The camera is the game's default viewmodel
camera: `viewmodel_fov` 60 (horizontal at 4:3) and `viewmodel_offset_x/y/z` 1, 1, -1 inches
(right, forward, up), read in the game's console. A knife is held low and shows little more
than the hands with those: it is raised as far as the game's own settings allow and brought
slightly closer (`viewmodel_fov` 56, offsets 1, 1, 2), so that the forearms show. Once the inspect
is over the hands go on with the weapon's idle loop (`inspects/index.json` "idles": knives move,
a gun's idle is a single pose). The forearm that gloves bring is drawn with the material of the
agent's own bare arms (its skin tone and tattoos), as in the game. Knives
use a "held" variant (as modelled, not posed for the inspect view). Gloves play the game's
glove inspect (`pedestal_gloves_anim`), worn on the arms in place of the agent's own. It then
goes on with the game's `pedestal_gloves_loop` (the same motion; it does not end where it starts,
so each turn is eased in over 0.35 s from the last pose instead of jumping). Gloves,
inspected or worn (`gloves`), bring their own forearm (the viewmodel mesh's `bare_arms` part) and
the agent keeps its sleeves only, as the game's body groups `firstperson_hide_default_gloves` /
`thirdperson_hide_default_gloves` do (drawing the agent's bare hands under them showed skin and
nails through the fingers). The gloves' inspect is seen through the game's `cam_gloves`
(maps/warehouse_vanity: vertical FOV 40 at an aspect of 1.064, i.e. 24.5° vertical at 16:9),
placed by fitting its position on frames of the game (Driver Gloves and Sport Gloves inspected in
CS2 through an inspect link, 2026-11-08: fingertips within ~8 px at 1280×720). The game's
view is off to one side and rolled by 10°: the engine keeps its height and distance but moves the
eye towards the middle of the two arms, level and turned so that the gloves stay centred (their
middle within 3% of the picture's over the clip). Weapons
without a clip of their own take their class's (M4A1-S: the M4A4's, USP-S: the P2000's).
Verified 2026-11-08 against the game (de_dust2 with bots, the AK-47 and P2000 inspects filmed on
the rig): an overlay of the game's frame and ours at the same time of the clip matches to a few
pixels (hands, fingers, weapon). A clip plays once and holds its last frame, as the game does.
Clips are sampled at 30 frames per second; between two frames the bones are interpolated
(translations lerped, rotations nlerped), so the motion stays smooth at 60 Hz and above. The
gloves' view widens the game's framing (which crops the right glove) so that both gloves stay
in view for the whole clip (37.5° vertical, same eye).

## Liquid (csgo_simple_liquid)

One item uses it: the Butane Buddy charm. `render/weapon.js` (layout 3) is a port of the game's
pixel shader, decompiled from `shaders_vulkan_dir.vpk` (`csgo_simple_liquid_vulkan_50_ps.vcs`,
static combo S_OPAQUE_REFRACT + S_USE_TEST_VALUES; the combo without S_OPAQUE_REFRACT compiles to
the same code): the liquid's level along gravity (`g_vLiquidLevel*MinMidMax`, picked by how the
model is turned), its wobbling surface, the bubbles, the water line, the liquid seen at the back,
the hue turn round the grey axis, the refraction through glass and liquid, and how the lighting
is composed. It runs in glTF axes with lengths in inches, as the game's. What differs:

- the map's cube map, which the glass refracts (the game's glass is opaque: what looks like
  transparency is the map seen through it), is the backdrop the canvas is drawn over
  (`liquidBehind`: the backdrop's gradient where the refracted direction meets it, far behind;
  the studio environment without a backdrop): set by `<skin-viewer background>` and the shot
  service, `engine.setBackdrop()` otherwise;
- the map's lights, light probes and ambient are the studio's, rain is left out;
- the clock is the page's (`engine.tick()`, run by `<skin-viewer>`): the surface and the bubbles
  move; screenshots keep it at 0;
- gravity is the screen's down however the item is turned. `$bone_upvector$liquid_surface`
  comes from the model's cloth pendulum (`liquidPendulum`, docs/cloth.md), integrated as the
  game's solver does: a turn swings the surface, which settles in about a second. Only that
  pendulum runs, not the rest of the charm's cloth (the body swinging on its ring), and its
  damping is calibrated on game footage, the client's own value being unknown (approximate).
  Screenshots show it at rest.

The material's dynamic values are evaluated as in the game: the seed sets the level
(`g_flLiquidLevelHeight`, 0.45-0.8) and the hue (`g_flLiquidColorHueShift`, 0-320°). Parameters
the material leaves out take the shader's defaults (`LIQUID_DEFAULTS`, from its .vfx).
`/v1/shot?debug=5` shows invalid colors (NaN red, negative green) when checking a port.
