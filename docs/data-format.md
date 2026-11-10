# Asset format (version 1)

The pipeline writes one folder of static files. All paths inside JSON files are relative
to that folder.

```
assets/
  index.json                every item (weapons, knives, gloves, charms) and paint, small enough to load first
  thumbs.json               the game's inventory images, for menus: {key: [url, width, height]}; keys: an item's
                            name (a vanilla weapon, a charm, case, coin, music kit, agent) and
                            "<weapon>/<paint>" (the game's default_generated "light" image of that finish)
  weapons/<item>.json       e.g. weapons/weapon_ak47.json, weapons/sporty_gloves.json, weapons/kc_db_8ball.json
  paints/<paint>.json       e.g. paints/aq_oiled.json
  meshes/<hash>.glb
  textures/<hash>-<size>.webp | .avif | textures/<hash>-<size>.f16
  shaders/<shader>/index.json         one folder per composite shader: csgo_customweapon, csgo_customglove
  shaders/<shader>/<static combo id>.frag
```

Files under `meshes/` and `textures/` are named after their content and never change:
serve them with `Cache-Control: immutable`. The JSON files change with each build.

## index.json

```json
{
  "version": 1,
  "weapons": {
    "weapon_ak47": { "defindex": 7, "displayName": "AK-47", "kind": "weapon", "variants": ["hd", "legacy"] },
    "sporty_gloves": { "defindex": 5030, "displayName": "Sport Gloves", "kind": "gloves", "variants": ["hd"] },
    "kc_db_8ball": { "defindex": 1355, "displayName": "8 Ball IGL", "kind": "charm", "charmId": 78, "variants": ["hd"] }
  },
  "paints": {
    "aq_oiled": {
      "index": 44, "displayName": "Case Hardened", "style": 7, "legacyModel": true,
      "wear": [0, 1], "rarity": "mythical", "weapons": ["weapon_ak47", "weapon_fiveseven", "weapon_mac10"]
    }
  }
}
```

- `defindex` / `index`: the game's item definition index and paint kit index, as found in
  inspect links and market data. Every charm is the item `keychain` (1355); `charmId` is the
  charm's index in `keychain_definitions`, found in the keychain slot of inspect links.
- `kind`: `weapon` (guns and knives), `gloves` or `charm`; the engine frames each kind as the
  game shows it (weapons from the side, gloves from the front, charms hanging).
- `style`: `F_PAINT_STYLE`: 0 solid, 1 hydrographic, 2 spray paint, 3 anodized,
  4 anodized multicolored, 5 anodized airbrushed, 6 custom paint, 7 patina, 8 gunsmith.
- `legacyModel`: the paint is designed for the CS:GO-era UV layout; the engine then uses
  the weapon's `legacy` variant.
- `wear`: the wear range of the paint (`wear_remap_min`, `wear_remap_max`).
- `weapons`: weapons the paint is sold on, from the game's item sets and loot lists. Knife
  finishes are not listed there, so this list can be empty; any paint renders on any weapon.
  Glove paints are paired with their gloves by name prefix (`sporty_` → `sporty_gloves`...).

## Texture references

Anywhere in weapon and paint files, a texture is an object:

```json
{ "texture": "materials/.../oiled_psd_9f35e709.vtex", "url": "textures/491d88552cd6c530-2048.webp",
  "small": "textures/491d88552cd6c530-1024.webp", "tiny": "textures/491d88552cd6c530-512.webp",
  "avif": true, "width": 2048, "height": 2048 }
```

`texture` is the game's resource name (for reference). `average` is the average color the game
stores in the texture (read by shaders as `TextureAverageColor`). `url` is the full-size file (at most
2048 pixels), `small` a copy at most 1024 pixels and `tiny` one at most 512 (each absent when
the texture is already that small): the engine paints a first picture from the tiny files (a
sixteenth of the bytes), then loads the size the device shows (small on phones). `avif: true`:
each of these files has an AVIF copy beside it (same name, `.avif`), about 40 % smaller and
without WebP's chroma subsampling; the engine asks for it where the browser decodes AVIF
exactly (checked on a real decode, colors under alpha 0 included), else for the WebP. Textures
stored lossless (masks, flat colors) have none. Channels are stored raw, exactly as the shaders read them: a normal map holds its
hemi-octahedral `rg`, a packed texture its packed channels.

HDR textures (position maps) have `"format": "rgb16f"`: `url` is then raw little-endian
half floats, RGB, row by row, `width × height × 3 × 2` bytes.

A value that is not a texture is a number, a boolean or an array of numbers.

## weapons/&lt;weapon&gt;.json

```json
{
  "name": "weapon_ak47", "defindex": 7, "displayName": "AK-47",
  "model": "weapons/models/ak47/weapon_rif_ak47.vmdl",
  "paintData": { "uvScale": 0.549, "weaponLength": 37.746201 },
  "camera": { "angles": [-2, -135, 0], "offset": [18, 3.7, -2.5] },
  "models": {
    "legacy": { "mesh": "meshes/5f59….glb", "parts": [ { "material": "…/ak47.vmat", "role": "paint", "target": {…}, "compositeInputs": {…} } ] },
    "hd":     { "mesh": "meshes/72b7….glb", "parts": [ … ] }
  }
}
```

- `models.<variant>.parts` is in the order of the mesh's primitives.
- Knives and gloves also have a `held` variant, as modelled (in the hand). The gloves' one is
  skinned to the arms' bones (`skin`) and includes the gloves' own forearm (a `plain` part, the
  `bare_arms` material): worn gloves replace the agent's arms and hands, its sleeves stay.
- `shader`: the part's render shader (`csgo_weapon`, `csgo_character`...); `attributes`: the
  material's numeric attributes (gloves: `left`, `seed_offset`).
- `dynamic`: parameters the material computes at draw time, as expressions evaluated by
  `core/expression.js`; charms read `$KeychainSeed` = pattern / 100000, e.g.
  `{"g_fHueShift": "lerp(0, 45, $KeychainSeed)"}`.
- `role`: `paint` (receives the skin), `sticker_gaps`, `plain` (drawn with its own material), or
  `stattrak`: the StatTrak module, placed by the pipeline at the model's `stattrak` attachment
  (`stattrak_legacy` on CS:GO-era models; knives have their own module, engraved on the blade),
  drawn only for StatTrak items; its display (`F_STATTRAK`) shows the counter, digits picked in
  the atlas as the game's vertex shader does. `facing`: the display's mean normal (the engine
  turns a knife round when its counter faces away).
- `target`: the part's render material values (`F_*`, `g_*` and the render textures
  `g_tColor`, `g_tNormal`, `g_tAmbientOcclusion`, `g_tMetalness`).
- `compositeInputs`: the values of the material named by the render material's
  `composite_inputs` attribute: masks, AO/cavity, size factors.
- `view` (items the pipeline poses): `{front, up}`, the camera looks along `-front` with `up` up;
  other items are framed from their shape. The poses: knives upright, handle down (as the game
  reveals a new item), the Karambit and Talon twice (both faces), the Shadow Daggers side by
  side; gloves in their game "icon_pose" (skinned from the model's skeleton), each stood up from
  its hand's bones, backs facing the camera, thumbs inwards, no hand or arm; charms hanging;
  the Dual Berettas as a crossed pair.
- `liquidPendulum` (items with a liquid, the Butane Buddy): the cloth pendulum that swings the
  `liquid_surface` bone, from the model's PHYS block (docs/cloth.md): `anchor` (the bone, glTF
  metres), `length` (inches), `gravity` (in/s²), `hold` (the cloth's static nodes, glTF metres:
  where the game moves it from).
- `camera`: the game's inventory-icon camera (Source coordinates), kept for a future
  "inventory" view.

### Meshes

Standard glTF 2.0 binary files, one mesh, one primitive per part, with
`KHR_mesh_quantization`: `POSITION` float, `NORMAL` and `TANGENT` normalised bytes (normals
padded to 4 bytes per vertex), `TEXCOORD_0` float (UVs can be outside [0, 1]), indices
16 or 32 bits. Material names are the game's material paths; `extras.role` repeats the
part role. Coordinates are glTF's (Y up), in game units (inches).

## paints/&lt;paint&gt;.json

```json
{
  "name": "aq_oiled", "index": 44, "displayName": "Case Hardened", "legacyModel": true,
  "wear": [0, 1], "rarity": "mythical", "weapons": [...], "style": 7,
  "composite": "weapons/paints/legacy/aq_oiled.vcompmat", "compositeShader": "csgo_customweapon",
  "recipe": { "containers": {...}, "mutators": [...] }
}
```

### Paint recipe

`containers`: alias → one of

| kind | meaning |
|---|---|
| `{"kind": "values", "values": {...}, "bounds": {...}, "material": "..."}` | fixed values: the paint's material (`material` names it) or loose variables. `bounds[name] = {"min": [...], "max": [...]}` for the variables the seed can roll |
| `{"kind": "target"}` | the weapon part's `target` values |
| `{"kind": "target_attribute", "attribute": "composite_inputs"}` | the part's `compositeInputs` |
| `{"kind": "target_attribute_value", "attribute": "left"}` | one numeric attribute of the part (`{left: 1}`), gloves |

`applies`: match filters, `[{"attribute", "not"?}]`: the paint goes on a part only if each
attribute exists in the part's material `attributes` (or, with `"not": true`, does not); other
parts keep their own material. SSG 08 paints, for instance, skip the scope (`scope_material`).

`mutators`: run in order; each may carry `"if": [conditions]` (all must hold):

| op | fields | effect |
|---|---|---|
| `group` | `mutators` | runs the nested list |
| `roll` | `seed` (`container.var`), `vars` (`container.var.swizzle`) | draws each component from the seed, in order |
| `init` | `from` | the final material starts as a copy of a container |
| `generate` | `target`, `from`, `resolution`, `steps` | builds the values of one composite pass: a copy of `from`, then `steps` (copyKeys / copy / set); the final material's `target` points to the pass |
| `copyKeys` | `from` | copies every value of a container |
| `copy` | `from`, `property`, `to` | copies one value if it exists |
| `set` | `name`, `value` | sets one value |

Condition: `{"container", "var", "equals"}` (text comparison, `true` ≡ `"1"`) or
`{"container", "var"}` (the value exists); `"not": true` inverts it (the game's
`m_bPassWhenTrue = false`).

## shaders/&lt;shader&gt;/index.json

```json
{
  "shader": "csgo_customweapon",
  "combos": [ { "name": "S_PAINT_STYLE", "min": 0, "max": 8 }, … ],
  "defaults": { "g_flPaintRoughness": 0.6, "g_vColor0": [0.5, 0.5, 0.5], … },
  "srgbTextures": ["g_tAmbientOcclusion", "g_tColor", …],
  "programs": { "7": { "file": "shaders/csgo_customweapon/7.frag", "textures": [ { "uniform": "g_tPattern", "texture": "g_tPattern", "sampler": "AddressU_dynamic_AddressV_dynamic" } ] } }
}
```

- `combos`: the static combos in the game's order; a combo id is the mixed-radix number of
  the values, the first combo varying fastest.
- `programs`: every compiled combo. `textures` lists the `sampler2D` uniforms of the
  fragment shader, the game texture slot each stands for, and the sampler state to use.
- The `.frag` files are GLSL ES 3.00 fragment shaders; the vertex shaders are in
  `render/composite.js`: weapons `input_1 = (uv, pattern uv)`, `input_2 = (wear uv, grunge uv)`,
  `input_3 = overlay uv`; gloves (combo `S_BACKWARDS_COMPATIBILITY = 0`, the one every glove
  paint uses) `input_0 = (uv, uv)`, the pixel shader computing its own coordinates.
- A texture read with two samplers gets one uniform per pair: `g_tLayerMask_with_g_sPoint`.

## environments/

Built by `pipeline/build.sh environments` from the game's menu scenes (the `*_vanity` map
packages): each one's reflection probe (`env_cubemap_array`), decoded by Source2Viewer to an
equirectangular HDR image. `index.json` lists `{name: {displayName, image, thumb, env, levels}}`:
`<name>.jpg` is the background: with `imageKind` "photo", the game's own view of the scene from
its inspect camera (captured in CS2 with `golden/capture_bg.py`, shown flat, covering the
canvas); with "panorama", the probe tone mapped like the engine. `<name>-thumb.jpg` is a small one, `<name>.bin` the lighting: linear RGB half floats, the mip chain `levels`
([width, height] from 256x128 down), level i blurred for roughness i / (levels - 1). The image's
centre faces the camera, its top is up.
