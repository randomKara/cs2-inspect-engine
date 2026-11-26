# API

Three ways to use the engine. All of them need an asset folder built by the pipeline.

## 1. `<skin-viewer>` web component

```html
<script type="module" src="https://your-host/viewer/skin-viewer.js"></script>

<skin-viewer assets="https://your-host/assets/"
             weapon="weapon_ak47" paint="aq_oiled" seed="661" wear="0.15"></skin-viewer>

<skin-viewer assets="https://your-host/assets/"
             inspect="steam://rungame/730/76561202255233023/+csgo_econ_action_preview%20…"></skin-viewer>
```

| Attribute | |
|---|---|
| `assets` | base URL of the asset folder (with a trailing `/`) |
| `weapon` | weapon name, e.g. `weapon_ak47` (see `index.json`) |
| `paint` | paint name, e.g. `aq_oiled`; empty for the vanilla weapon |
| `seed` | paint seed, 0–1000 |
| `wear` | float, 0–1 |
| `variant` | `hd` or `legacy`; default: `legacy` for legacy paints when the weapon has it |
| `inspect` | an inspect link carrying the item data; replaces weapon, paint, seed and wear |
| `stattrak` | a kill count: shows the StatTrak module and its counter (inspect links carry it) |
| `background` | a game scene (`italy`, `dust2`, `mirage`, `inferno`, `anubis`, `ancient`, `ancient_night`, `nuke`, `overpass`, `vertigo`, `train`, `cache`, `office`, `baggage`, `warehouse`: CS2's menu backgrounds, which also light the item), or `studio`, `night`, `dusk`, `forest`, `light`, a `#hex` color, or `transparent` (default: the page shows through); can change at any time |
| `quality` | `auto` (default), `high` (2048) or `low` (1024; default on phones). Agents and first-person arms are always full resolution |
| `agent` | `item_<defindex>` of an agent: the "equipped" view (the agent holding the item) |
| `anim` | the first-person inspect: `1` (the weapon's first clip) or a clip name (`inspectClips()`); played once when shown, then held at its last frame (a knife goes on with the game's idle loop) |
| `fill` | frames the item closer: `1` (default) leaves a wide margin, `1.5` nearly fills the viewer |
| `wheel` | `click`: the mouse wheel zooms only after the viewer has been clicked (until a click elsewhere), so a page scrolling past it is not caught; default: always |
| `gloves` | gloves worn instead of the agent's own (equipped view and first person, not on a gloves item): `sporty_gloves,<paint>,<seed>,<wear>`, JSON `{ "weapon", "paint", "seed", "wear" }`, or an inspect link of gloves |

Changing `seed` or `wear` re-paints without loading anything. A sticker on its own (`weapon="@card"`, `stickers='[{"slot":0,"stickerId":70,"wear":0.7}]'`) is the same: a new `wear` (scrape, 0–1) of the same sticker re-paints it. Attributes set together
(in the same task) are applied together.

| Event | `detail` |
|---|---|
| `skin-load` | `{ weapon, paint, seed, wear, ms }`: the item is on screen |
| `skin-upgrade` | `{ weapon, paint }`: the full-resolution version replaced the first one |
| `skin-error` | the `Error` |
| `inspect-end` | the inspect animation has played to its end |

| Method / property | |
|---|---|
| `snapshot(type = "image/webp", quality = 0.92)` | `Promise<Blob>` of the current view |
| `playInspect()` | plays the inspect animation again from its start |
| `togglePause()` | pauses or resumes it; returns whether it is now paused (`paused`) |
| `inspectClips()` | `Promise<[{ name, label }]>`: the loaded weapon's inspect animations (knives often have several) |
| `preloadAgent(name)` | downloads an agent whole (body, arms, full resolution): showing it is then immediate |
| `prefetch({ weapon, paint })` | starts downloading an item's descriptions and mesh (e.g. on hover in a menu) |
| `engine` | the underlying `SkinEngine` |

A new item is painted aside and replaces the one on screen in one go, once complete: the view
never shows it half loaded (a hand holding nothing, an agent appearing part by part). A new weapon
or finish appears first with its lighter textures, then at full resolution. While something moves
(an inspect, a liquid), the resolution goes down (to 75% at most) when frames take longer than about
24 ms, and back up when the GPU keeps up. `stats` gives `{ fps, scale, pixels, gpu }` while
something moves (the preview shows it with `?stats=1`). In first person the wheel zooms into the
view as for items. The preview's three icons pick the view: the item alone, held by an agent, inspect.

The explorer (`examples/explorer/`) also has a seed grid: it re-paints the loaded item for
100 seeds and copies each frame into a thumbnail (about 70 ms for 100 seeds on a GTX 1060).

The element is 16:9 by default; size it with CSS (`width`, `height`, `aspect-ratio`).
Drag to turn, wheel or pinch to zoom.

## 2. JavaScript: `SkinEngine`

```js
import { SkinEngine } from "https://your-host/render/engine.js";

const engine = await SkinEngine.create(canvas, { assets: "https://your-host/assets/" });
await engine.load({ weapon: "weapon_ak47", paint: "aq_oiled", seed: 661, wear: 0.15 });
await engine.setItem({ seed: 662 });            // fast path
engine.setView({ yaw: 30, pitch: 10, zoom: 1.2 });
engine.render();
```

`create(canvas, options)` options: `assets`, `quality` (`auto` | `high` | `low`),
`progressive` (default `true`: a first picture from the 512 textures, then the device's
quality), `onUpgrade(item)`, `avif` (`false`: WebP files only), `preserveDrawingBuffer`
(the `<skin-viewer>` element does not keep its frames: use its `snapshot()`).

| Member | |
|---|---|
| `load({ weapon, paint, seed, wear, variant })` | loads (cached) and draws an item |
| `setItem({ seed, wear })` | re-paints the loaded item |
| `setView({ yaw, pitch, zoom })` | view relative to the default side view (degrees) |
| `resize(width, height, pixelRatio)` | resizes the drawing buffer and redraws |
| `render()` | draws a frame |
| `inspectTime`, `inspectFrame` | the inspect animation's time (seconds, set by `<skin-viewer>`), or a fixed frame (screenshots) |
| `inspectDuration()`, `inspectClips(weapon)` | the loaded clip's length (seconds); a weapon's clips `[{ name, label }]` |
| `preloadAgent(name)`, `prefetch(item)` | see `<skin-viewer>` |
| `animated()`, `tick(seconds)` | whether the item moves by itself (a liquid); the clock it moves with (`null`, the default, keeps it still): set it, then `render()`, each frame. `<skin-viewer>` does this while it is on screen |
| `orbit` | `{ yaw, pitch, distance, target, fov }`, radians: change it, then `render()` |
| `renderer.background` | clear color, premultiplied RGBA (transparent by default) |
| `renderer.exposure`, `renderer.debug` | exposure; debug view 0 render, 1 albedo, 2 roughness, 3 metalness, 4 normals |
| `item.parts[i].rolled` | the values drawn from the seed (pattern offset, rotation...) |

Core functions can be used without rendering, in a browser or in Node:

```js
import { decodeInspectLink, encodeInspectLink, itemFromInspect } from "./core/inspect.js";
import { runRecipe } from "./core/recipe.js";
import { UniformRandomStream } from "./core/random.js";
import { texCoordTransform } from "./core/transform.js";
```

`encodeInspectLink({ defindex, paintIndex, paintSeed, paintWear })` builds a link the game
accepts (`csgo_econ_action_preview`); `decodeInspectLink` reads one, offline.

## 3. HTTP service (`shot/`)

```
GET /v1/shot?weapon=weapon_ak47&paint=aq_oiled&seed=661&wear=0.15
GET /v1/shot?inspect=<inspect link, URL-encoded>      any item: weapons (stickers, charm), gloves, charms, agents,
                                                      cases, coins, pins, music kits, stickers, patches, graffiti
GET /v1/shot?weapon=weapon_ak47&paint=aq_oiled&agent=item_5105      held by an agent
GET /v1/shot?weapon=weapon_ak47&paint=aq_oiled&anim=1&frame=40      first-person inspect
GET /v1/shot?weapon=kc_db_8ball&seed=54321           a charm: its name, its pattern as seed
GET /v1/health
```

| Parameter | Default | |
|---|---|---|
| `weapon`, `paint`, `seed`, `wear`, `variant` | | as for the web component |
| `inspect` | | instead of the four above (a StatTrak link shows its module and counter) |
| `stattrak` | | a kill count: shows the StatTrak module with that counter |
| `agent` | | `item_<defindex>`: the "equipped" view, that agent holding the weapon (its buy menu pose) |
| `pose` | | a pose of `assets/poses/index.json` (the game's menu animations), for `agent` or an agent item |
| `gloves` | | `<gloves>,<paint>,<seed>,<wear>` (e.g. `sporty_gloves,sporty_blue_pink,12,0.1`): worn on the arms with `agent` or `anim` |
| `anim`, `frame` | | the first-person inspect animation: `1` (the weapon's first clip) or a clip of `assets/inspects/index.json`, at a frame (30 per second; default 60) |
| `width`, `height` | 1280, 720 | at most `MAX_PIXELS` (3840×2160) |
| `format` | `webp` | `webp`, `png` or `jpeg` |
| `quality` | 0.92 | lossy formats |
| `yaw`, `pitch` | 0 | degrees, relative to the side view |
| `zoom` | 1 | > 1 is closer |
| `span` | | view width in model units (meters): same framing for every weapon, as the game's inspect view |
| `background` | transparent | 6-digit hex color, or a preset: `studio`, `night`, `dusk`, `forest`, `light` (viewer/backgrounds.js) |
| `debug` | 0 | 1 albedo, 2 roughness, 3 metalness, 4 normals (for checking a port) |

Responses carry `X-Cache: hit | miss` and, for renders, `X-Render-Ms`. Errors are JSON
`{ "error": "..." }` with status 400 (bad parameter), 404 (unknown item), 429 (rate
limited: uncached renders per client IP and minute) or 500.

The same server hosts `/viewer/`, `/render/`, `/core/`, `/examples/` and `/assets/` with
open CORS, so a page anywhere can embed the viewer from it, and `/preview/` (the root
redirects there): a one-page demo with an item box (weapons, knives, gloves, charms), finish,
pattern, float, an inspect-link field and a link to the same view rendered by `/v1/shot`. Its
state is in the URL (`/preview/?weapon=…&paint=…&seed=…&wear=…`), so a view can be shared.

Static files are sent compressed (Brotli, else gzip: code, JSON, meshes, animations; kept in
`CACHE_DIR/static`) and carry an `ETag`: textures and meshes are immutable, the rest is
revalidated (304) instead of downloaded again.

### The preview in an iframe

`/preview/` can be embedded (`<iframe src="https://…/preview/?…">`) and driven by its URL and by
`postMessage`. URL parameters: `weapon`, `paint`, `seed`, `wear` or `inspect` (a link), `view`
(`item`, `equipped`, `fp`), `agent`, `clip`, `gloves` (as for `/v1/shot`), `bg` (a background
of the web component), `ui=none` (the 3D view alone: no search bar, form or icons) and `fill`
(the web component's `fill`: > 1 frames the item closer when it first appears, e.g. `fill=1.6`).

Messages to the iframe (`iframe.contentWindow.postMessage(message, "*")`):

| Message | |
|---|---|
| `{ type: "skin-engine:set", ... }` | any of `weapon`, `paint`, `seed`, `wear`, `inspect`, `view`, `agent`, `clip`, `gloves` (as in the URL, an object, or `null` for the agent's own), `background`, `ui` (`none` or `full`), `fill` |
| `{ type: "skin-engine:play" }` | plays the first-person inspect from its start (switches to it if needed) |
| `{ type: "skin-engine:pause", paused }` | pauses (`true`), resumes (`false`) or toggles (omitted) |
| `{ type: "skin-engine:get" }` | answered by a `skin-engine:state` message |

Messages from the iframe to its parent page: `skin-engine:ready` (once), `skin-engine:state`
(after every change: `weapon`, `paint`, `seed`, `wear`, `inspect`, `view`, `agent`, `clip`,
`gloves`, `background`, `ui`, `name`, `url`), `skin-engine:load` (an item is on screen, with
`ms`), `skin-engine:error` (`message`) and `skin-engine:inspect-end`.

```js
const frame = document.querySelector("iframe");
addEventListener("message", e => { if (e.data?.type === "skin-engine:load") console.log(e.data.name); });
frame.contentWindow.postMessage({ type: "skin-engine:set", weapon: "weapon_ak47", paint: "aq_oiled", view: "fp",
  agent: "item_5105", gloves: "sporty_gloves,sporty_blue_pink,0,0.1" }, "*");
```

In the page itself, gloves are worn from the Gloves box under the view, or with the hand
button in the corner of any glove finish in the item menu.

The service is built for a shared GPU: each page is replaced after `RENDERS_PER_PAGE` (50)
renders to free its GPU memory, a render made on a lost WebGL context (or blank) is retried
once and never cached, and the process exits (for the container to restart it) when Chromium
turns the GPU off.

| Environment | Default | |
|---|---|---|
| `PORT` | 8080 | |
| `ASSETS_DIR` | `/assets` (image) | asset folder |
| `CACHE_DIR` | `/cache` (image) | screenshot cache |
| `PAGES` | 2 | parallel renders (one browser page each) |
| `GPU` | `vulkan` | `vulkan` (NVIDIA through ANGLE) or `swiftshader` (CPU) |
| `RATE_PER_MINUTE` | 30 | uncached renders per IP and minute |
| `MAX_PIXELS` | 8294400 | |

`shot/run.sh` starts the container with the host's NVIDIA GPU (device nodes and driver
libraries bound in, no nvidia-container-toolkit needed) or with SwiftShader otherwise.
Measured on a GTX 1060: about 1 s for the first shot (shaders and textures), then about
50–80 ms per 1280×720 shot of an already loaded weapon, encoding included.

## Turning and game scenes

Dragging turns the item itself, freely (it can be turned upside down), round the centre of its
surface (a point on the item, computed per model), which never moves: the camera, the lights
and the background stay, as in the game's inspect view. The wheel (or a pinch) zooms the
camera, like a lens, towards the pointer: the item does not move, and the view never gets wider
than the first one. Right-drag moves the zoomed camera across. `<skin-viewer>.resetView()`
goes back to the first view. `engine.turn(dx, dy)` does the same
from code. `engine.setEnvironment(name)` (or `<skin-viewer background="italy">`, or
`/v1/shot?background=italy`) shows the item in one of the game's menu scenes: the scene behind
it, its light in the reflections and through glass.
