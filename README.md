# cs2-inspect-engine

> **Live 3D Demo**: [https://cs2-inspect-engine.sextus-septimus.com](https://cs2-inspect-engine.sextus-septimus.com)

Fast, faithful previews of CS2 weapon skins, gloves and charms, in every browser.

- **Faithful.** The paint is computed by the game's own composite shaders (decompiled from
  the game files and converted to WebGL2), driven by a port of the game's composite
  material logic: same seed rolls, same pattern placement, same wear.
- **Fast.** Changing the seed or the wear re-paints on the GPU in about 2–5 ms with no
  download. A first view shows in about 0.2 s on a warm cache, then upgrades to full
  resolution in the background.
- **Everywhere.** Plain WebGL2 and ES modules, no build step and no dependency: Chrome,
  Firefox, Safari, Edge on Windows, macOS, Linux, Android and iOS.
- **Reusable.** A `<skin-viewer>` web component, a JavaScript engine, and an HTTP service
  that renders screenshots with the very same engine.

```html
<script type="module" src="https://your-host/viewer/skin-viewer.js"></script>
<skin-viewer assets="https://your-host/assets/" weapon="weapon_ak47" paint="aq_oiled" seed="661" wear="0.15"></skin-viewer>
```

```
GET https://your-host/v1/shot?weapon=weapon_ak47&paint=aq_oiled&seed=661&wear=0.15   -> image/webp
GET https://your-host/v1/shot?inspect=steam://rungame/730/...%20<hex>                 -> image/webp
```

## How it works

```
CS2 install ──► pipeline/ ──► assets/ ──► render/ (WebGL2) ──► viewer/  <skin-viewer>
 (game files)   (Docker)      (static)        ▲                └─► shot/  screenshots (headless Chromium)
                                              │
                                          core/ (seed rolls, paint recipes, shader values, inspect links)
```

1. **pipeline/** reads the game files once per CS2 update: weapon meshes, paint
   definitions (`.vcompmat`), compiled materials, textures, and the composite shader
   `csgo_customweapon`, whose 1,152 compiled variants are decompiled and converted to
   WebGL2. The output is a folder of static files (`assets/`).
2. **core/** is plain JavaScript without any rendering: Valve's random number generator,
   the texture-coordinate transforms, an interpreter of the paint recipes, the shader
   parameter expressions, and inspect-link decoding.
3. **render/** paints the weapon's textures on the GPU (the game's composite passes, one
   draw call each) and draws the weapon with a small studio lighting rig.
4. **viewer/** wraps the engine in a web component; **shot/** serves screenshots, the viewer
   and the assets from one container.

Details: [docs/architecture.md](docs/architecture.md) · [docs/rendering.md](docs/rendering.md) ·
[docs/data-format.md](docs/data-format.md) · [docs/api.md](docs/api.md) · [docs/pipeline.md](docs/pipeline.md) ·
[golden/README.md](golden/README.md) (reference shots captured in CS2).

## Quick start

Requirements: Docker, a CS2 install (any copy of the game files, e.g. from SteamCMD) and
[Source2Viewer-CLI](https://github.com/ValveResourceFormat/ValveResourceFormat/releases).

```bash
# 1. Build the assets (about an hour for every weapon and paint; a few minutes for one weapon)
CS2_DIR=~/cs2 VRF_DIR=~/vrf ./pipeline/build.sh                       # everything
CS2_DIR=~/cs2 VRF_DIR=~/vrf ./pipeline/build.sh all --weapons weapon_ak47 --paints aq_oiled

# 2. Serve the viewer, the assets and the screenshot API
docker build -f shot/Dockerfile -t skin-engine-shot .
ASSETS_DIR=./assets PORT=8080 ./shot/run.sh
open http://localhost:8080/examples/explorer/

# Tests (Node 20+ and Python 3, no install needed)
npm test
```

Any static web server can host `core/`, `render/`, `viewer/` and `assets/` if you do not
need screenshots. Asset files are named by content: serve `assets/textures` and
`assets/meshes` with a long cache lifetime, and compress `.glb`, `.bin`, `.json` and `.js`
(Brotli or gzip: a mesh shrinks to 40 %, an inspect animation to a quarter). `shot/server.js`
does both, and answers 304 to a page that comes back.

## Status

Working: every weapon finish style (solid, hydrographic, spray paint, anodized,
anodized multicolored, anodized airbrushed, custom paint, patina, gunsmith) through the
game's shaders, legacy and current weapon models, wear, inspect links, screenshots on GPU;
the eight glove types and their 72 finishes (the game's glove composite shader, bare hands
for fingerless gloves); 142 charms, with the colors their pattern sets, as the game computes
them. Lighting is calibrated against captures of the game's inspect view.

StatTrak: the counter module on every weapon and knife, with the count from the inspect link.

Any inspect link: weapons with their stickers (up to five, placed as the game does, foil, holo,
glitter, wear) and the charm hanging on them (sticker slabs included), gloves, charms, agents,
cases, coins, pins, trophies, music kits, and stickers, patches and graffiti on their own.
Agents hold the weapon in the game's menu poses (the "equipped" view), and every gun, knife and
pair of gloves has its first-person inspect animation, moving parts included.

Agents wear their patches. Name tags are shown as the game shows them (text). Not yet: gloves
worn by an agent in the equipped view, the Dual Berettas held, and the exact in-game lighting
(see [docs/rendering.md](docs/rendering.md#lighting)).

## Legal

The code in this repository is source-available under the [MIT license with the Commons
Clause](LICENSE): use it, change it and ship it in anything that your users can access free of
charge (advertising or donations are fine). Selling it, or selling access to a product or service
built on it, is not allowed without the author's permission. Versions published before this
change (up to commit d651295) remain under the plain MIT license.

The assets are not. Meshes, textures and shaders are Valve's work, extracted from your own
copy of the game by the pipeline; they are never committed here (`assets/` and `work/` are
ignored). Check Valve's terms before you publish them. This project is not affiliated with
or endorsed by Valve.
