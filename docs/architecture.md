# Architecture

## Goals

1. **Speed first.** Exploring seeds must feel instant; a first view must be quick on a phone.
2. **Same result as the game.** Reuse the game's own data and shaders wherever possible
   instead of re-creating looks by hand.
3. **One engine everywhere.** The browser viewer and the screenshot service run the same
   code, so a screenshot is exactly what the viewer shows.
4. **Reusable.** No framework, no build step, no runtime dependency.

## Why it is fast

The game paints a skin in two steps, and the engine keeps that split:

1. **Composite.** Draw the weapon's UV square once per output texture, with the paint's
   inputs (pattern, masks, wear, grunge, colors). This produces the painted color texture
   and a roughness/metalness texture. In the browser this is two full-screen draw calls.
2. **Render.** Draw the mesh with those textures, like any material.

A new seed or wear only changes a few uniforms of step 1: no texture is downloaded, no
shader is compiled, and nothing is re-uploaded. Measured on a GTX 1060 (headless Chromium,
2048×2048 composites): 2–5 ms from `setItem()` to the finished frame.

The rest of the speed comes from the files:

| | |
|---|---|
| Meshes | Only positions, normals, tangents, UVs; normals and tangents as bytes (KHR_mesh_quantization). AK-47 legacy: 0.8 MB. |
| Textures | WebP, each in three sizes (≤2048, ≤1024, ≤512). Lossless when it costs at most 1.3× the lossy size (masks), lossy otherwise, then with an AVIF copy (about 40 % smaller, channels not subsampled) used where the browser decodes it exactly. |
| Names | Content hashes: textures and meshes can be cached forever; textures shared by paints (wear, grunge) are downloaded once. |
| Progressive | A first picture from the 512 textures (a sixteenth of the bytes of the full ones), then the device's resolution in the background: 2048 on desktops, 1024 on phones and low-memory devices. |
| At once | When an item is asked for, everything it needs is requested together (meshes, textures, composite programs, hands, inspect clip), not one step after another; shaders compile aside (KHR_parallel_shader_compile) while files download. |
| Transfer | The server compresses meshes, animations, JSON and code (Brotli) and answers 304 to a page that comes back. |
| Lighting | Analytic spherical-Gaussian lights: no environment map to download or prefilter. |
| Drawing | On demand only (a change or a camera move), never in a loop. |

## Modules

```
core/                 no DOM, no GPU: runs in browsers and in Node
  random.js           Valve's CUniformRandomStream (Numerical Recipes ran1)
  transform.js        texture-coordinate transform of the composite shader
  recipe.js           runs a paint recipe: containers, mutators, seed rolls -> passes
  shader-values.js    pass values -> shader uniforms and static combo
  inspect.js          offline decoding of CS2 inspect links

render/               WebGL2
  gl.js               programs, textures, samplers, render targets
  composite.js        the composite passes (game shaders + ported vertex shader)
  weapon.js           mesh shading, studio rig of spherical-Gaussian lights
  glb.js              reads the pipeline's meshes
  engine.js           SkinEngine: loading, caching, item changes, camera

viewer/skin-viewer.js the <skin-viewer> web component
shot/                 HTTP service: screenshots + static hosting of viewer and assets
pipeline/             game files -> assets (Python + .NET, in Docker)
golden/               reference shots captured in CS2, for calibration
tests/                unit tests of core/
examples/explorer/    a seed explorer built on <skin-viewer>
```

## What comes from where

| Part | Source | Our code |
|---|---|---|
| Paint pixel shaders | the game's `csgo_customweapon` combos, decompiled (ValveResourceFormat + SPIRV-Cross) | mechanical conversion to WebGL2 (`pipeline/skin_pipeline/shaders.py`) |
| Composite vertex shader | the game's, read from the decompiled source | hand port (`render/composite.js`) |
| Paint logic (what is copied where, which values are rolled from the seed) | the paint's `.vcompmat` and its includes | interpreter (`core/recipe.js`) |
| Shader parameter expressions (sRGB colors, levels, transforms) | the shader's compiled expressions | hand port by name (`core/shader-values.js`) |
| Seed random numbers | Valve's generator, described in public code | `core/random.js` |
| Final lighting | — | our own studio rig (`render/weapon.js`); the game's renderer is not reproduced |

## Integration

- **Web page:** load `viewer/skin-viewer.js` and use the element. Several viewers on one
  page each have their own WebGL context; browsers limit the number of contexts (about
  16), so a long grid of items should use screenshots instead.
- **Images:** call `GET /v1/shot`; results are cached on disk by parameters.
- **JavaScript:** import `render/engine.js` and drive `SkinEngine` directly (see docs/api.md).
