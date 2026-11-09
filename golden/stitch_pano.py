"""Stitches the views of golden/capture_pano.py into an equirectangular panorama.

    python3 golden/stitch_pano.py views_dir out.jpg [width]   # 8192 by default: the views hold ~6500 px round

Every view was taken from the same point (the scene's inspect camera), so no feature matching is
needed: each one is projected onto the sphere from its known direction and field of view. The
game adapts its exposure to what it looks at: a gain per view, fitted on the parts that views
share (least squares on log brightness, the straight-ahead view fixed), evens them out; views are
then blended with weights falling to zero at their edges. The panorama's centre is the inspect
camera's direction (glTF: -z), up at the top, as the engine's sky shader reads it.
Runs in the skin-golden-compare image (numpy, OpenCV).
"""

import json
import math
import os
import sys

import cv2
import numpy as np


def directions(w, h):
    """Unit directions (Source axes: x forward, y left, z up) of each panorama pixel."""
    u = (np.arange(w) + 0.5) / w
    v = (np.arange(h) + 0.5) / h
    lon_right = (u - 0.5) * 2 * np.pi          # to the right of the inspect camera
    lat = (0.5 - v) * np.pi
    lon, la = np.meshgrid(lon_right, lat)
    return np.stack([np.cos(la) * np.cos(lon), -np.cos(la) * np.sin(lon), np.sin(la)], axis=-1)


def view_basis(pitch, yaw):
    p, y = math.radians(pitch), math.radians(yaw)
    f = np.array([math.cos(p) * math.cos(y), math.cos(p) * math.sin(y), -math.sin(p)])
    r = np.array([math.sin(y), -math.cos(y), 0.0])
    u = np.cross(r, f)
    return f, r, u


def project(img, d, pitch, yaw, tan_x, tan_y):
    """The view sampled at the panorama's directions d: (colors float32, weight)."""
    f, r, u = view_basis(pitch, yaw)
    z = d @ f
    x = (d @ r) / np.maximum(z, 1e-6)
    y = (d @ u) / np.maximum(z, 1e-6)
    sx, sy = x / tan_x, y / tan_y              # -1..1 across the view
    ok = (z > 0.05) & (np.abs(sx) < 1) & (np.abs(sy) < 1)
    h, w = img.shape[:2]
    mx = ((sx * 0.5 + 0.5) * w - 0.5).astype(np.float32)
    my = ((0.5 - sy * 0.5) * h - 0.5).astype(np.float32)
    col = cv2.remap(img, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT).astype(np.float32)
    # weight: 1 inside, falling to 0 at the edges (feathered blend)
    wgt = np.clip(1 - np.maximum(np.abs(sx), np.abs(sy)), 0, 1) ** 1.5 * ok
    return col, wgt.astype(np.float32)


def main():
    folder, out = sys.argv[1], sys.argv[2]
    width = int(sys.argv[3]) if len(sys.argv) > 3 else 8192
    meta = json.load(open(os.path.join(folder, "shots.json")))
    tan_x = math.tan(math.radians(meta["fov43"] / 2)) * (16 / 9) / (4 / 3)
    tan_y = tan_x * 9 / 16
    shots = meta["shots"]
    images = [cv2.imread(os.path.join(folder, s["file"]), cv2.IMREAD_COLOR) for s in shots]

    # 1. gains from a small panorama: the views' mean log brightness where two of them overlap
    sw, sh = 512, 256
    ds = directions(sw, sh)
    small = [project(cv2.resize(im, (480, 270), interpolation=cv2.INTER_AREA), ds, s["pitch"], s["yaw"], tan_x, tan_y)
             for im, s in zip(images, shots)]
    lum = [np.log(np.maximum(cv2.cvtColor(c.astype(np.float32) / 255, cv2.COLOR_BGR2GRAY), 1e-3)) for c, _ in small]
    rows, rhs = [], []
    n = len(shots)
    for i in range(n):
        for j in range(i + 1, n):
            both = (small[i][1] > 0.15) & (small[j][1] > 0.15)
            if both.sum() < 200:
                continue
            row = np.zeros(n); row[i], row[j] = 1, -1
            rows.append(row); rhs.append(lum[j][both].mean() - lum[i][both].mean())
    ref = next(k for k, s in enumerate(shots) if s["pitch"] == 0 and s["yaw"] == 0)
    row = np.zeros(n); row[ref] = 1; rows.append(row * 10); rhs.append(0)
    log_gain = np.linalg.lstsq(np.array(rows), np.array(rhs), rcond=None)[0]
    gains = np.exp(log_gain)

    # 2. the full panorama
    d = directions(width, width // 2)
    acc = np.zeros((width // 2, width, 3), np.float32)
    wsum = np.zeros((width // 2, width), np.float32)
    for im, s, g in zip(images, shots, gains):
        col, wgt = project(im, d, s["pitch"], s["yaw"], tan_x, tan_y)
        acc += col * (g * wgt)[..., None]
        wsum += wgt
    pano = np.clip(acc / np.maximum(wsum, 1e-6)[..., None], 0, 255).astype(np.uint8)
    cv2.imwrite(out, pano, [cv2.IMWRITE_JPEG_QUALITY, 90])
    print(f"{out}: {width}x{width // 2}, gains {np.round(gains, 2).tolist()}, holes {(wsum == 0).mean() * 100:.2f} %")


if __name__ == "__main__":
    main()
