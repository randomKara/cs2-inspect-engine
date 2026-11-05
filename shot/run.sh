#!/usr/bin/env bash
# Runs the screenshot service with the host's NVIDIA GPU, without nvidia-container-toolkit:
# the device nodes and the driver's user-space libraries are bound into the container.
# Without an NVIDIA GPU it falls back to SwiftShader (CPU rendering, slower).
#
#   ASSETS_DIR=./assets PORT=8080 ./shot/run.sh
#
# Optional: NAME (container name), NETWORK (a Docker network to join, e.g. the one of a reverse
# proxy), CACHE_DIR (host folder for the screenshot cache), RESTART (e.g. unless-stopped),
# RATE_PER_MINUTE (uncached renders per client IP, default 30), PORT="" to publish no host port,
# BIND_ADDR (host address the port is published on, default 127.0.0.1; e.g. a reverse proxy's
# bridge address), DOCKER ("sudo docker").
set -euo pipefail
DOCKER="${DOCKER:-docker}"
ASSETS_DIR="$(cd "${ASSETS_DIR:-./assets}" && pwd)"
PORT="${PORT-8080}"
BIND_ADDR="${BIND_ADDR:-127.0.0.1}"
args=(-d --name "${NAME:-skin-engine-shot}" -v "$ASSETS_DIR:/assets:ro" -e PAGES="${PAGES:-2}" -e RATE_PER_MINUTE="${RATE_PER_MINUTE:-30}")
[[ -n "$PORT" ]] && args+=(-p "$BIND_ADDR:$PORT:8080")
[[ -n "${NETWORK:-}" ]] && args+=(--network "$NETWORK")
# the service runs as an unprivileged user in the container: the cache folder must be writable by it
# (best effort: a folder already owned by that user cannot be changed by the caller, and needs not be)
[[ -n "${CACHE_DIR:-}" ]] && args+=(-v "$(mkdir -p "$CACHE_DIR" && { chmod a+rwx "$CACHE_DIR" 2>/dev/null || true; } && cd "$CACHE_DIR" && pwd):/cache")
if [[ -n "${RESTART:-}" ]]; then args+=(--restart "$RESTART"); else args+=(--rm); fi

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
