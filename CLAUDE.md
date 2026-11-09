# CLAUDE.md

Guidance for agents working in this repository. Read README.md and docs/ first.

## Rules

- **Never commit game files or anything derived from them**: `assets/`, `work/`, decompiled
  shaders, golden images. They are rebuilt by `pipeline/`. Code and docs only.
- English everywhere (code, comments, docs, UI). License: MIT + Commons Clause (free products only, see LICENSE).
- No runtime dependency and no build step for `core/`, `render/`, `viewer/`: plain ES modules
  that a browser loads as they are. `shot/` depends on `playwright-core` only.
- Keep speed first: a seed or wear change must not download or compile anything.
- Prefer the game's own data and code (shaders, expressions, recipes) over re-creating looks.
  When something is approximated or assumed, say so in docs/rendering.md ("Verified,
  approximate, open").

## Commands

```bash
npm test                                         # unit tests of core/ (node --test) and pipeline parsers (unittest)
CS2_DIR=… VRF_DIR=… DOCKER="sudo docker" ./pipeline/build.sh [shaders|assets] [--weapons a] [--paints b]
docker build -f shot/Dockerfile -t skin-engine-shot . && ASSETS_DIR=./assets ./shot/run.sh
python3 -m http.server 8765    # then /examples/explorer/ (needs assets/)
```

Browser checks: headless Chromium through Playwright; on the NVIDIA server use
`--use-angle=vulkan --enable-features=Vulkan,VulkanFromANGLE` with the device nodes and driver
libraries bound into the container (see shot/run.sh). Without a GPU, SwiftShader works but is
about 300x slower for composites.
- The `skin-engine-shot` image copies `core/`, `render/`, `viewer/`, `examples/`, `shot/`: rebuild it (and restart the container) after changing them.
