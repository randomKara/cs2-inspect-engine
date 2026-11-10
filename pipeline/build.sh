#!/usr/bin/env bash
# Builds the engine's asset folder from a CS2 install, in two Docker containers:
# the Python pipeline (meshes, textures, paints) and shaderdump (.NET, composite shaders).
#
#   CS2_DIR=~/cs2 VRF_DIR=~/vrf ./pipeline/build.sh [all|assets|shaders|environments|variants] [--weapons a,b] [--paints a,b]
#
# CS2_DIR   CS2 install (the folder that contains game/csgo)
# VRF_DIR   folder holding Source2Viewer-CLI (https://github.com/ValveResourceFormat/ValveResourceFormat/releases)
# WORK_DIR  scratch folder, kept between runs so unchanged files are not extracted twice (default: ./work)
# OUT_DIR   asset folder to write (default: ./assets)
# DOCKER    docker command (default: docker; "sudo docker" if your user is not in the docker group)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(dirname "$here")"
: "${CS2_DIR:?set CS2_DIR to the CS2 install folder}"
: "${VRF_DIR:?set VRF_DIR to the folder of Source2Viewer-CLI}"
WORK_DIR="${WORK_DIR:-$root/work}"
OUT_DIR="${OUT_DIR:-$root/assets}"
step="${1:-all}"
shift || true
mkdir -p "$WORK_DIR" "$OUT_DIR"

user="$(id -u):$(id -g)"
DOCKER="${DOCKER:-docker}"   # e.g. DOCKER="sudo docker"
pipeline_image=skin-engine-pipeline
dotnet_image=mcr.microsoft.com/dotnet/sdk:10.0

$DOCKER image inspect "$pipeline_image" >/dev/null 2>&1 || $DOCKER build -t "$pipeline_image" "$here"

python_step() {
  $DOCKER run --rm -u "$user" --cpu-shares 256 \
    -v "$CS2_DIR:/game:ro" -v "$VRF_DIR:/vrf:ro" -v "$WORK_DIR:/work" -v "$OUT_DIR:/out" -v "$here:/pipeline:ro" \
    "$pipeline_image" "$@"
}

vrf() {
  $DOCKER run --rm -u "$user" --cpu-shares 256 -e DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 \
    -v "$CS2_DIR:/game:ro" -v "$VRF_DIR:/vrf:ro" -v "$WORK_DIR:/work" \
    --entrypoint /vrf/Source2Viewer-CLI "$pipeline_image" "$@"
}

shaderdump() {
  mkdir -p "$WORK_DIR/dotnet"
  $DOCKER run --rm -u "$user" --cpu-shares 256 -e HOME=/work/dotnet -e DOTNET_NOLOGO=1 -e DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    -v "$WORK_DIR:/work" -v "$here/shaderdump:/src" -w /src "$dotnet_image" sh -c \
    "dotnet build -c Release -o /work/dotnet/shaderdump -v quiet -nologo >/dev/null && dotnet /work/dotnet/shaderdump/ShaderDump.dll $*"
}

if [[ "$step" == all || "$step" == shaders ]]; then
  # Composite shaders: weapons and gloves. Each gets assets/shaders/<name>/.
  vpk=/game/game/csgo/shaders_vulkan_dir.vpk
  for name in csgo_customweapon csgo_customglove; do
    vrf -i "$vpk" -o /work/shaders -f "shaders/vfx/${name}_vulkan_50_" >/dev/null
    vrf -i "$vpk" -o /work/shaders -d -f "shaders/vfx/${name}_vulkan_50_features.vcs" >/dev/null
    ps=/work/shaders/shaders/vfx/${name}_vulkan_50_ps.vcs
    shaderdump list "$ps" > "$WORK_DIR/shaders/$name.combos.txt"
    rm -rf "$WORK_DIR/shaders/glsl/$name"
    shaderdump all "$ps" "/work/shaders/glsl/$name"
    python_step shaders --name "$name" --dump "/work/shaders/glsl/$name" --combos "/work/shaders/$name.combos.txt" \
      --vfx "/work/shaders/shaders/vfx/${name}_vulkan_50.vfx" --out /out
  done
fi

if [[ "$step" == all || "$step" == environments ]]; then
  # Backgrounds and lighting from the game's menu scenes (environments/).
  python_step environments --game /game --work /work --out /out
fi

if [[ "$step" == all || "$step" == assets ]]; then
  python_step build --game /game --work /work --out /out "$@"
fi

if [[ "$step" == variants ]]; then
  # Completes an asset folder built before the tiny size and the AVIF copies existed (from the work folder).
  python_step variants --work /work --out /out "$@"
fi
