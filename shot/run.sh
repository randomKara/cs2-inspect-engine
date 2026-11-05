#!/usr/bin/env bash
# Runs the screenshot service with the host's NVIDIA GPU, without nvidia-container-toolkit:
# the device nodes and the driver's user-space libraries are bound into the container.
# Without an NVIDIA GPU it falls back to SwiftShader (CPU rendering, slower).
#
#   ASSETS_DIR=./assets PORT=8080 ./shot/run.sh
set -euo pipefail
DOCKER="${DOCKER:-docker}"
ASSETS_DIR="$(cd "${ASSETS_DIR:-./assets}" && pwd)"
PORT="${PORT:-8080}"
args=(--rm -d --name "${NAME:-skin-engine-shot}" -p "127.0.0.1:$PORT:8080" -v "$ASSETS_DIR:/assets:ro" -e PAGES="${PAGES:-2}")

if [[ -e /dev/nvidia0 ]]; then
  for dev in /dev/nvidia0 /dev/nvidiactl /dev/nvidia-modeset /dev/nvidia-uvm; do
    [[ -e $dev ]] && args+=(--device "$dev")
  done
  lib=/usr/lib/x86_64-linux-gnu
  for f in "$lib"/libnvidia-*.so.* "$lib"/libEGL_nvidia.so.0 "$lib"/libGLESv2_nvidia.so.2 "$lib"/libGLX_nvidia.so.0; do
    [[ -e $f ]] && args+=(-v "$f:$f:ro")
  done
  for f in /usr/share/glvnd/egl_vendor.d/10_nvidia.json /usr/share/vulkan/icd.d/nvidia_icd.json; do
    [[ -e $f ]] && args+=(-v "$f:$f:ro")
  done
  args+=(-e GPU=vulkan)
else
  args+=(-e GPU=swiftshader)
fi
$DOCKER run "${args[@]}" skin-engine-shot
