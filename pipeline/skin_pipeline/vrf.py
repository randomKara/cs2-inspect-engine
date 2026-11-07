"""Thin wrapper around Source2Viewer-CLI (ValveResourceFormat), which reads the game's VPK archives."""

import os
import subprocess

VRF = os.environ.get("VRF_CLI", "/vrf/Source2Viewer-CLI")


def _run(args, capture=False):
    cmd = ["nice", "-n", "19", VRF, *args]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"Source2Viewer-CLI failed ({result.returncode}): {' '.join(args)}\n{result.stderr[-2000:]}")
    return result.stdout if capture else None


def extract(vpk, out_dir, paths, extensions=None, decompile=True, raw_textures=True, threads=4):
    """Extracts files whose path starts with one of `paths` (VPK-relative, '/'-separated).

    Resources are decompiled (vmat -> text, vtex -> png) unless decompile is False.
    raw_textures keeps the channels exactly as the shader reads them (no normal-map
    reconstruction), which is what the engine's shaders expect.
    """
    if not paths:
        return
    os.makedirs(out_dir, exist_ok=True)  # an existing folder makes the CLI treat -o as a directory
    args = ["-i", vpk, "-o", out_dir, "-f", ",".join(paths), "--threads", str(threads)]
    if decompile:
        args.append("-d")
        if raw_textures:
            args += ["--texture_decode_flags", "none"]
    if extensions:
        args += ["-e", ",".join(extensions)]
    _run(args)


def list_files(vpk, prefix, extensions=None):
    """Lists VPK paths under `prefix`."""
    args = ["-i", vpk, "--vpk_list", "-f", prefix]
    if extensions:
        args += ["-e", ",".join(extensions)]
    out = _run(args, capture=True)
    return [line.split(" CRC:")[0] for line in out.splitlines() if " CRC:" in line]


def export_glb(vpk, model_paths, out_dir, animations=False, animation_list=None):
    """Exports models (.vmdl_c paths inside the VPK) to <out_dir>/<path>.glb, without materials.

    With `animations`, the skeleton, skin weights and the model's animations are exported too
    (gloves: their "icon_pose"); `animation_list` limits them (a name no model has: the skeleton
    and skins only, for characters whose animation graph holds some 2,000 clips).
    """
    os.makedirs(out_dir, exist_ok=True)
    _run(["-i", vpk, "-f", ",".join(model_paths), "-o", out_dir, "-d", "--gltf_export_format", "glb"]
         + (["--gltf_export_animations"] if animations else [])
         + (["--gltf_animation_list", animation_list] if animation_list else []))


def resource_blocks(vpk, path):
    """Returns the text dump of every block of one resource (used to read a model's draw calls)."""
    return _run(["-i", vpk, "-f", path, "-a"], capture=True)


def dump_blocks(vpk, paths, block):
    """Text dump of one block (e.g. DATA) of each resource in `paths` ('_c' paths inside the VPK)."""
    return _run(["-i", vpk, "-f", ",".join(paths), "-b", block], capture=True)
