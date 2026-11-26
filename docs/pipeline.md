# Pipeline

`pipeline/build.sh` turns a CS2 install into the asset folder. Run it again after each CS2
update; unchanged files are not extracted twice (the scratch folder is kept).

## Requirements

- Docker (`DOCKER="sudo docker"` if your user is not in the docker group).
- A CS2 install: the folder that contains `game/csgo/pak01_dir.vpk`. SteamCMD works:
  `steamcmd +force_install_dir ~/cs2 +login <user> +app_update 730 +quit`.
  Updating an anonymous install can fail with `state is 0x6` (`content_log.txt`: `Access Denied` on the
  old depot manifests). Remove the depots listed under `InstalledDepots` in
  `steamapps/appmanifest_730.acf` (except 731) and run `app_update 730 validate`: the files on disk are
  checked and only changed chunks are downloaded.
- Source2Viewer-CLI from [ValveResourceFormat](https://github.com/ValveResourceFormat/ValveResourceFormat/releases)
  (Linux build), unpacked in a folder.

The two images it uses are built or pulled on first run: `skin-engine-pipeline` (Python,
Pillow, NumPy, OpenEXR; `pipeline/Dockerfile`) and `mcr.microsoft.com/dotnet/sdk:10.0`
(for `shaderdump`).

## Usage

```bash
export CS2_DIR=~/cs2 VRF_DIR=~/vrf            # WORK_DIR=./work OUT_DIR=./assets by default
./pipeline/build.sh                            # shaders, then every weapon and paint
./pipeline/build.sh shaders                    # composite shaders only
./pipeline/build.sh assets --weapons weapon_ak47 --paints aq_oiled,cu_ak47_asiimov
./pipeline/build.sh assets --max-texture 1024  # smaller textures
```

`index.json` is merged with the existing one, so partial builds add to the catalog.

New stickers after a game update: `./pipeline/build.sh assets --only-stickers --stickers <kit ids>`.
`items_game.txt` and the English strings are extracted again when `pak01_dir.vpk` is newer than the copy in the work folder.

## Steps

### Shaders (`build.sh shaders`, about 30 s)

1. Extract `csgo_customweapon_vulkan_50_{features,ps,vs}.vcs` from `shaders_vulkan_dir.vpk`,
   and ValveResourceFormat's reconstruction of the shader source (`.vfx`).
2. `shaderdump all` (`pipeline/shaderdump`, C# on the ValveResourceFormat library)
   decompiles every compiled static combo of the pixel shader to GLSL through SPIRV-Cross:
   1,152 programs.
3. `skin_pipeline shaders` converts them to GLSL ES 3.00 (`shaders.py`) and writes
   `shaders/index.json`: the combo list, every parameter's default and the sRGB textures,
   read from the reconstruction.

### Assets (`build.sh assets`)

1. **Text files** (`build.py`): `items_game.txt`, `csgo_english.txt` and every paint's
   `.vcompmat`, decompiled.
2. **Catalog** (`catalog.py`): weapons (definition index, model, paint size data,
   inventory camera, English name), paint kits (index, legacy flag, wear range, rarity,
   English name) and paint/weapon pairs from item sets and loot lists.
3. **Paints** (`paints.py`): each composite material with its includes merged, its
   specific materials read from their compiled form (`materials.py`: the DATA block of the
   `.vmat_c`, exactly what the game loads), turned into a recipe.
4. **Weapons** (`weapons.py`, `meshes.py`): each model exported to glTF by
   Source2Viewer-CLI, split into the `hd` and `legacy` variants by mesh name, each primitive
   matched with its material through the model's draw calls (index counts must agree),
   re-written as a compact `.glb`.
5. **Textures** (`textures.py`): every referenced texture extracted raw (`--texture_decode_flags
   none`: channels as the shader reads them), written as WebP in three sizes (2048, 1024, 512),
   with an AVIF copy of each when the texture is stored lossy, or as half floats for HDR maps.
   `build.sh variants` adds the sizes and copies an older asset folder lacks, from the work
   folder, and rewrites the references in the JSON files (no game install needed).
6. **JSON**: `paints/`, `weapons/`, `index.json`.

A paint or weapon the pipeline cannot read is skipped with a message; the build goes on.

### Pitfalls

- **Alpha is data.** Many textures carry data in alpha (or have alpha 0 everywhere while RGB
  holds masks). Pillow premultiplies RGBA when it resizes, which zeroes the color of such
  textures: `textures.py` resizes each channel separately, and WebP is written with
  `exact=True` so the encoder keeps RGB under transparent pixels.
- **Decompiling a material exports its textures.** Source2Viewer-CLI writes every texture
  of a `.vmat_c` it decompiles; reading the DATA block instead is instant.
- **`-o` with one file.** Given a single input and a folder that does not exist yet,
  Source2Viewer-CLI treats `-o` as a file name; `vrf.py` creates the folder first.

## Timings (8-core server)

| | |
|---|---|
| shaders | ~30 s |
| one weapon, 12 paints (70 textures) | ~80 s |
| every weapon and paint (~2,800 textures) | about two hours (extraction is the slow part) |

## Output size

About 1 MB of mesh and JSON per weapon variant, and 5–12 MB of textures for a first view
(1024 or 2048 sizes), part of which is shared by every paint (wear, grunge). The whole
folder for every weapon and paint is a few GB.
