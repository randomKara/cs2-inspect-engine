"""Backgrounds from the game's own scenes: the maps CS2 shows behind its main menu (and behind an
item being inspected), the "vanity" maps. Each one's reflection probe (env_cubemap_array, which
Source2Viewer decodes to an equirectangular HDR image) becomes:

    environments/index.json          {name: {displayName, image, env, levels}}
    environments/<name>.jpg|webm|mp4 the background: the game's view from the scene's inspect camera, filmed
                                     (imageKind "flat": a picture and a video loop the page shows), else
                                     (imageKind "photo", captured in CS2), else the probe tone mapped
                                     (imageKind "panorama", equirectangular)
    environments/<name>-thumb.jpg    a small one, for pickers
    environments/<name>.bin          the lighting: linear RGB half floats, a mip chain from 256x128
                                     down, each level blurred for a rougher reflection

The image's centre faces the camera, its top is up. See docs/data-format.md.
"""

import glob
import shutil
import json
import os

import numpy as np
from PIL import Image

from . import vrf

# name: (map package, probe index in its cube map array, display name). The probe is the one of
# the menu scene.
ENVIRONMENTS = {
    "italy": ("cs_italy_vanity", 0, "Italy"),
    "dust2": ("de_dust2_vanity", 0, "Dust II"),
    "mirage": ("de_mirage_vanity", 0, "Mirage"),
    "inferno": ("de_inferno_vanity", 0, "Inferno"),
    "anubis": ("de_anubis_vanity", 0, "Anubis"),
    "ancient": ("de_ancient_vanity", 0, "Ancient"),
    "ancient_night": ("de_ancient_night_vanity", 1, "Ancient (night)"),
    "nuke": ("de_nuke_vanity", 1, "Nuke"),
    "overpass": ("de_overpass_vanity", 0, "Overpass"),
    "vertigo": ("de_vertigo_vanity", 0, "Vertigo"),
    "train": ("de_train_vanity", 0, "Train"),
    "cache": ("de_cache_vanity", 1, "Cache"),
    "office": ("cs_office_vanity", 0, "Office"),
    "baggage": ("ar_baggage_vanity", 0, "Baggage"),
    "warehouse": ("warehouse_vanity", 0, "Warehouse"),
}
ENV_SIZE = (256, 128)
LEVELS = 6


def read_exr(path):
    import Imath
    import OpenEXR
    f = OpenEXR.InputFile(path)
    window = f.header()["dataWindow"]
    w, h = window.max.x - window.min.x + 1, window.max.y - window.min.y + 1
    channel = lambda c: np.frombuffer(f.channel(c, Imath.PixelType(Imath.PixelType.FLOAT)), np.float32).reshape(h, w)
    return np.stack([channel(c) for c in "RGB"], -1).astype(np.float32)


def neutral_tone_map(c):
    """The engine's tone mapping (render/weapon.js neutralToneMap), on an (..., 3) array."""
    c = c.copy()
    x = c.min(-1, keepdims=True)
    c -= np.where(x < 0.08, x - 6.25 * x * x, 0.04)
    peak = c.max(-1, keepdims=True)
    start, d = 0.8 - 0.04, 0.2 + 0.04
    new_peak = 1 - d * d / (peak + d - start)
    compressed = c * new_peak / np.maximum(peak, 1e-6)
    g = 1 - 1 / (0.15 * (peak - new_peak) + 1)
    compressed = compressed * (1 - g) + new_peak * g
    return np.where(peak < start, c, compressed)


def to_srgb8(linear):
    c = np.clip(linear, 0, 1)
    c = np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1 / 2.4) - 0.055)
    return (c * 255 + 0.5).astype(np.uint8)


def _blur_rows(img, sigma):
    """Gaussian blur along x (wrapping round) then y (clamped), sigma in pixels."""
    if sigma < 0.3:
        return img
    r = int(np.ceil(sigma * 3))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    out = sum(np.roll(img, i, axis=1) * w for i, w in zip(range(-r, r + 1), k))
    padded = np.pad(out, ((r, r), (0, 0), (0, 0)), mode="edge")
    return sum(padded[r + i:r + i + img.shape[0]] * w for i, w in zip(range(-r, r + 1), k))


def lighting_levels(hdr):
    """The mip chain: level i is 256 / 2^i wide, blurred for roughness i / (LEVELS - 1)."""
    levels = []
    for i in range(LEVELS):
        w, h = ENV_SIZE[0] >> i, ENV_SIZE[1] >> i
        img = np.concatenate([np.asarray(Image.fromarray(hdr[..., c]).resize((w, h), Image.BOX))[..., None] for c in range(3)], -1)
        roughness = i / (LEVELS - 1)
        levels.append(_blur_rows(img, roughness * roughness * w * 0.12))
    return levels


def build(vpk_dir, work_dir, out_dir, log=print):
    target = os.path.join(out_dir, "environments")
    os.makedirs(target, exist_ok=True)
    index = {}
    for name, (package, probe, display) in ENVIRONMENTS.items():
        vpk = os.path.join(vpk_dir, "maps", package + ".vpk")
        if not os.path.exists(vpk):
            log(f"environment {name}: no {package}.vpk, skipped")
            continue
        folder = os.path.join(work_dir, "environments")
        vrf.extract(vpk, folder, [f"maps/{package}/cubemaps/"], raw_textures=False)
        # one EXR per probe (env_cubemap_array_f00.exr...), or one for a single probe
        files = sorted(glob.glob(os.path.join(folder, "maps", package, "cubemaps", "env_cubemap_array*.exr")))
        if not files:
            log(f"environment {name}: no cube map, skipped")
            continue
        hdr = read_exr(files[min(probe, len(files) - 1)])
        # The background: the game's own view of the scene from its inspect camera when it was
        # captured (golden/capture_bg.py: <work>/scene_captures/<package>.png), else the probe.
        capture = os.path.join(work_dir, "scene_captures", package + ".png")
        # best: a 360° panorama stitched from views taken in the game (golden/capture_pano.py,
        # golden/stitch_pano.py: <work>/scene_panos/<package>.jpg), clean (no particles) and whole
        pano = os.path.join(work_dir, "scene_panos", package + ".jpg")
        # best: the scene filmed in the game from its inspect camera, alive (golden/capture_scene.py,
        # then a seamless loop: <work>/scene_videos/<package>.jpg|webm|mp4), shown by the page
        filmed = os.path.join(work_dir, "scene_videos", package)
        # in 4K (game at 3840x2160, highest settings; golden/film_scene_4k.sh): <work>/scene_videos/4k/
        # <package>.png (the still), and when the scene moves .webm/.mp4 (a loop), .1080.webm/.mp4 (the same,
        # 1920x1080) and .poster.png (its first frame)
        filmed4k = os.path.join(work_dir, "scene_videos", "4k", package)
        video = video4k = None
        if os.path.exists(filmed4k + ".png"):
            moving = os.path.exists(filmed4k + ".webm")
            image = Image.open(filmed4k + (".poster.png" if moving else ".png")).convert("RGB")
            image.save(os.path.join(target, f"{name}-4k.webp"), quality=92, method=4)
            image.resize((1920, 1080), Image.LANCZOS).save(os.path.join(target, f"{name}.webp"), quality=90, method=4)
            w, h = image.size
            image.crop(((w - h) // 2, 0, (w + h) // 2, h)).resize((96, 96), Image.LANCZOS).save(os.path.join(target, f"{name}-thumb.jpg"), quality=85)
            video, video4k = {}, {}
            for ext in ("webm", "mp4"):   # <package>.1080.<ext>: the same loop for screens up to 1080p
                for src, dst, files in ((f"{filmed4k}.{ext}", f"{name}-4k.{ext}", video4k), (f"{filmed4k}.1080.{ext}", f"{name}.{ext}", video)):
                    if os.path.exists(src):
                        shutil.copyfile(src, os.path.join(target, dst))
                        files[ext] = f"environments/{dst}"
            kind = "flat"
        elif os.path.exists(filmed + ".jpg"):
            image = Image.open(filmed + ".jpg").convert("RGB")
            image.save(os.path.join(target, f"{name}.jpg"), quality=86, progressive=True)
            w, h = image.size
            image.crop(((w - h) // 2, 0, (w + h) // 2, h)).resize((96, 96), Image.LANCZOS).save(os.path.join(target, f"{name}-thumb.jpg"), quality=85)
            video = {}
            for ext in ("webm", "mp4"):
                if os.path.exists(f"{filmed}.{ext}"):
                    shutil.copyfile(f"{filmed}.{ext}", os.path.join(target, f"{name}.{ext}"))
                    video[ext] = f"environments/{name}.{ext}"
            kind = "flat"
        elif os.path.exists(pano):
            image = Image.open(pano).convert("RGB")
            image.save(os.path.join(target, f"{name}.jpg"), quality=88)
            w, h = image.size
            image.crop((w * 3 // 8, h * 3 // 8, w * 5 // 8, h * 5 // 8)).resize((96, 96), Image.LANCZOS).save(os.path.join(target, f"{name}-thumb.jpg"), quality=85)
            kind = "panorama"
        elif os.path.exists(capture):
            photo = Image.open(capture).convert("RGB")
            photo.save(os.path.join(target, f"{name}.jpg"), quality=86)
            w, h = photo.size
            photo.crop(((w - h) // 2, 0, (w + h) // 2, h)).resize((96, 96), Image.LANCZOS).save(os.path.join(target, f"{name}-thumb.jpg"), quality=85)
            kind = "photo"
        else:
            image = to_srgb8(neutral_tone_map(hdr))
            Image.fromarray(image).save(os.path.join(target, f"{name}.jpg"), quality=88)
            Image.fromarray(image).resize((128, 64), Image.LANCZOS).save(os.path.join(target, f"{name}-thumb.jpg"), quality=85)
            kind = "panorama"
        levels = lighting_levels(hdr)
        with open(os.path.join(target, f"{name}.bin"), "wb") as f:
            for level in levels:
                f.write(level.astype(np.float16).tobytes())
        still = "webp" if os.path.exists(filmed4k + ".png") else "jpg"
        index[name] = {"displayName": display, "image": f"environments/{name}.{still}", "imageKind": kind, "thumb": f"environments/{name}-thumb.jpg",
                       "env": f"environments/{name}.bin", "levels": [list(level.shape[1::-1]) for level in levels]}
        if video:
            index[name]["video"] = video
        if still == "webp":   # 4K: the still and the loop for screens above 1080p
            index[name]["image4k"] = f"environments/{name}-4k.webp"
            if video4k:
                index[name]["video4k"] = video4k
        log(f"environment {name}: {display}")
    with open(os.path.join(target, "index.json"), "w") as f:
        json.dump(index, f, separators=(",", ":"))
    return index
