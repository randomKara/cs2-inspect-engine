"""Scores the engine against CS2: renders each item of a set, aligns it on the game's capture and
measures the difference inside the item's silhouette.

    python3 golden/compare.py render SET OURS_DIR [--shot URL] [--params "lighting=game&background=warehouse"]
        # the engine's renders; with --params, a second, transparent render gives the silhouette (<id>.mask.png)
    python3 golden/compare.py score SET GAME_DIR OURS_DIR OUT    # alignment, scores, OUT/report.html, OUT/scores.json

Runs in the skin-golden-compare image (golden/compare/Dockerfile: numpy, OpenCV), with
--network host for the render step. SET: golden/sets/<name>.json, [{id, group, name, link}].
GAME_DIR: the captures (golden/capture.py, <id>.png, 1920x1080). Images are the game's output and
are never committed.

Alignment: the game frames each kind of item its own way, so instead of copying its cameras the
render (default framing) is matched on the capture: scale and position that best overlay the
render's edges on the capture's edges (normalized cross-correlation, coarse to fine). The render's
alpha is the item's silhouette; the scores only look inside it (eroded, so that a pixel of
misalignment does not count as a color error):

- de: mean CIE76 color difference (Lab), p90 its 90th percentile;
- exposure: mean lightness, ours minus the game's (L, 0-100);
- cast: mean a and b differences (green-red, blue-yellow);
- edges: correlation of the edges after alignment (1 = same shapes);
- score: 100 - 2.5 x de, clamped to 0-100 (a relative measure, to compare runs and items).
"""

import argparse
import html
import json
import os
import sys
import urllib.parse
import urllib.request

import cv2
import numpy as np

W, H = 1920, 1080


def render(args):
    items = json.load(open(args.set))
    os.makedirs(args.ours, exist_ok=True)
    for item in items:
        target = os.path.join(args.ours, f"{item['id']}.png")
        if os.path.exists(target) and not args.force:
            continue
        q = urllib.parse.urlencode({"inspect": item["link"], "width": W, "height": H, "format": "png"})
        try:
            renders = [(target, q + ("&" + args.params if args.params else ""))]
            if args.params:
                renders.append((os.path.join(args.ours, f"{item['id']}.mask.png"), q))
            for path, query in renders:
                with urllib.request.urlopen(f"{args.shot}/v1/shot?{query}", timeout=180) as r:
                    data = r.read()
                with open(path, "wb") as f:
                    f.write(data)
        except Exception as e:  # noqa: BLE001 — reported, the run goes on
            print("render failed", item["id"], e, flush=True)
            continue
        print("rendered", item["id"], flush=True)


def edges(gray):
    g = cv2.GaussianBlur(gray, (0, 0), 1.2)
    gx = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3)
    return cv2.magnitude(gx, gy)


SIFT = cv2.SIFT_create(nfeatures=4000)


def features(game_rgb, crop):
    """(scale, x, y) of the render's crop on the capture from matched SIFT features, or None."""
    g = cv2.cvtColor(game_rgb, cv2.COLOR_BGR2GRAY)
    o = cv2.cvtColor(crop[:, :, :3], cv2.COLOR_BGR2GRAY)
    # the render on a mid grey (its silhouette's contrast kept), features only inside it
    o = (o * (crop[:, :, 3] / 255.0) + 110 * (1 - crop[:, :, 3] / 255.0)).astype(np.uint8)
    mask = cv2.dilate((crop[:, :, 3] > 127).astype(np.uint8) * 255, np.ones((9, 9), np.uint8))
    ko, do = SIFT.detectAndCompute(o, mask)
    kg, dg = SIFT.detectAndCompute(g, None)
    if do is None or dg is None or len(ko) < 8:
        return None
    pairs = cv2.BFMatcher(cv2.NORM_L2).knnMatch(do, dg, k=2)
    good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < 0.8 * n.distance]
    if len(good) < 10:
        return None
    src = np.float32([ko[m.queryIdx].pt for m in good])
    dst = np.float32([kg[m.trainIdx].pt for m in good])
    m, inliers = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=6.0, maxIters=5000)
    if m is None or inliers is None or inliers.sum() < 10:
        return None
    scale = float(np.hypot(m[0, 0], m[1, 0]))
    angle = abs(np.degrees(np.arctan2(m[1, 0], m[0, 0])))
    if not 0.2 < scale < 3.0 or angle > 15:
        return None
    return scale, float(m[0, 2]), float(m[1, 2])


def align(game_rgb, ours_rgba):
    """(scale, x, y, correlation): where the render, scaled, sits on the capture."""
    alpha = ours_rgba[:, :, 3]
    ys, xs = np.nonzero(alpha > 127)
    if len(xs) < 50:
        return None
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    crop = ours_rgba[y0:y1, x0:x1]
    # the render's edges, its silhouette included (on the capture the item stands out from the room)
    ours_gray = cv2.cvtColor(crop[:, :, :3], cv2.COLOR_BGR2GRAY).astype(np.float32)
    ours_gray = (ours_gray * (crop[:, :, 3] / 255.0)).astype(np.float32)
    t_full = edges(ours_gray)
    g_full = edges(cv2.cvtColor(game_rgb, cv2.COLOR_BGR2GRAY).astype(np.float32))

    def search(scales, down):
        best = None
        g = cv2.resize(g_full, None, fx=down, fy=down, interpolation=cv2.INTER_AREA)
        for s in scales:
            k = s * down
            tw, th = int(round(t_full.shape[1] * k)), int(round(t_full.shape[0] * k))
            if tw < 8 or th < 8 or tw >= g.shape[1] or th >= g.shape[0]:
                continue
            t = cv2.resize(t_full, (tw, th), interpolation=cv2.INTER_AREA)
            r = cv2.matchTemplate(g, t, cv2.TM_CCOEFF_NORMED)
            _, v, _, loc = cv2.minMaxLoc(r)
            if best is None or v > best[0]:
                best = (v, s, loc[0] / down, loc[1] / down)
        return best

    # first, local features (SIFT, ratio test, RANSAC similarity): robust to the room's clutter,
    # finds the scale by itself; the edge search covers items with too few features
    feat = features(game_rgb, crop)
    if feat is not None:
        s0, fx, fy = feat
        coarse = search(s0 * np.geomspace(0.9, 1.11, 9), 0.25)
        if coarse is not None and abs(coarse[2] - fx) < 60 and abs(coarse[3] - fy) < 60:
            coarse = coarse
        else:
            coarse = (0.0, s0, fx, fy)
    else:
        coarse = search(np.geomspace(0.25, 2.6, 60), 0.25)
    if coarse is None:
        return None
    fine = search(coarse[1] * np.geomspace(0.96, 1.04, 9), 0.5) or coarse
    v, s, x, y = fine
    return {"scale": float(s), "x": float(x), "y": float(y), "edges": float(v), "bbox": [int(x0), int(y0), int(x1), int(y1)]}


def place(ours_rgba, a, shape):
    """The render scaled and moved onto the capture's frame (RGBA, transparent elsewhere)."""
    x0, y0, x1, y1 = a["bbox"]
    crop = ours_rgba[y0:y1, x0:x1]
    s = a["scale"]
    m = np.float32([[s, 0, a["x"]], [0, s, a["y"]]])
    return cv2.warpAffine(crop, m, (shape[1], shape[0]), flags=cv2.INTER_AREA if s < 1 else cv2.INTER_LINEAR,
                          borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))


def refine(game, placed):
    """Perspective refinement of the placed render (ECC on edge images, a homography): the game may
    hold an item slightly turned (a sticker's card is tilted). Returns the warped render, or the
    input when the refinement does not converge or moves it too much."""
    down = 0.5
    def prep(img, alpha=None):
        g = cv2.cvtColor(img[:, :, :3], cv2.COLOR_BGR2GRAY).astype(np.float32)
        if alpha is not None:
            g = g * (alpha / 255.0)
        e = edges(cv2.resize(g, None, fx=down, fy=down, interpolation=cv2.INTER_AREA))
        return cv2.GaussianBlur(e / (e.max() + 1e-6), (0, 0), 2.0).astype(np.float32)
    tpl, inp = prep(game), prep(placed, placed[:, :, 3].astype(np.float32))
    mask = cv2.resize((placed[:, :, 3] > 127).astype(np.uint8), (inp.shape[1], inp.shape[0]))
    mask = cv2.dilate(mask, np.ones((15, 15), np.uint8))
    w = np.eye(3, dtype=np.float32)
    try:
        _, w = cv2.findTransformECC(tpl, inp, w, cv2.MOTION_HOMOGRAPHY,
                                    (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 200, 1e-6), mask, 5)
    except cv2.error:
        return placed, False
    sc = np.diag([down, down, 1]).astype(np.float32)
    full = np.linalg.inv(sc) @ w @ sc   # game coords -> render coords
    corners = np.float32([[0, 0], [game.shape[1], 0], [game.shape[1], game.shape[0]], [0, game.shape[0]]]).reshape(-1, 1, 2)
    moved = np.abs(cv2.perspectiveTransform(corners, full) - corners).max()
    if not np.isfinite(moved) or moved > 400:
        return placed, False
    return cv2.warpPerspective(placed, full, (game.shape[1], game.shape[0]), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP,
                               borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0)), True


def lab(bgr):
    return cv2.cvtColor(bgr.astype(np.float32) / 255.0, cv2.COLOR_BGR2LAB)


def score_item(game, ours):
    a = align(game, ours)
    if a is None:
        return None, None
    placed = place(ours, a, game.shape)
    placed, a["refined"] = refine(game, placed)
    mask = (placed[:, :, 3] > 200).astype(np.uint8)
    mask = cv2.erode(mask, np.ones((7, 7), np.uint8))
    if mask.sum() < 200:
        return None, None
    lg, lo = lab(game), lab(placed[:, :, :3])
    sel = mask.astype(bool)
    d = np.linalg.norm(lg[sel] - lo[sel], axis=1)
    de = float(d.mean())
    res = {
        **a,
        "de": round(de, 2), "p90": round(float(np.percentile(d, 90)), 2),
        "exposure": round(float(lo[sel][:, 0].mean() - lg[sel][:, 0].mean()), 2),
        "cast": [round(float(lo[sel][:, 1].mean() - lg[sel][:, 1].mean()), 2), round(float(lo[sel][:, 2].mean() - lg[sel][:, 2].mean()), 2)],
        "pixels": int(sel.sum()),
        "score": round(max(0.0, min(100.0, 100 - 2.5 * de)), 1),
    }
    # pictures for the report: the item's box, game | ours (on the game's room) | difference
    ys, xs = np.nonzero(placed[:, :, 3] > 127)
    m = 24
    bx0, bx1 = max(0, xs.min() - m), min(game.shape[1], xs.max() + m)
    by0, by1 = max(0, ys.min() - m), min(game.shape[0], ys.max() + m)
    k = placed[:, :, 3:4] / 255.0
    over = (placed[:, :, :3] * k + game * (1 - k)).astype(np.uint8)
    heat = np.zeros(game.shape[:2], np.float32)
    heat[sel] = d
    heat = cv2.applyColorMap(np.clip(heat * 255 / 40, 0, 255).astype(np.uint8), cv2.COLORMAP_INFERNO)
    heat[~sel] = (game[~sel] * 0.25).astype(np.uint8)
    strip = np.hstack([game[by0:by1, bx0:bx1], over[by0:by1, bx0:bx1], heat[by0:by1, bx0:bx1]])
    if strip.shape[1] > 1500:
        strip = cv2.resize(strip, (1500, int(strip.shape[0] * 1500 / strip.shape[1])), interpolation=cv2.INTER_AREA)
    return res, strip


def score(args):
    items = json.load(open(args.set))
    os.makedirs(os.path.join(args.out, "img"), exist_ok=True)
    results = []
    for item in items:
        gp, op = os.path.join(args.game, f"{item['id']}.png"), os.path.join(args.ours, f"{item['id']}.png")
        row = {"id": item["id"], "group": item["group"], "name": item["name"]}
        if not os.path.exists(gp) or not os.path.exists(op):
            row["error"] = "missing " + ("capture" if not os.path.exists(gp) else "render")
            results.append(row)
            continue
        game = cv2.imread(gp, cv2.IMREAD_COLOR)
        ours = cv2.imread(op, cv2.IMREAD_UNCHANGED)
        mp = os.path.join(args.ours, f"{item['id']}.mask.png")
        if ours is not None and os.path.exists(mp):  # colors from the lit render, silhouette from the transparent one
            mask = cv2.imread(mp, cv2.IMREAD_UNCHANGED)
            ours = np.dstack([ours[:, :, :3], mask[:, :, 3]])
        if ours is None or ours.ndim != 3 or ours.shape[2] != 4:
            row["error"] = "render without alpha"
            results.append(row)
            continue
        if game.shape[:2] != (H, W):
            game = cv2.resize(game, (W, H), interpolation=cv2.INTER_AREA)
        res, strip = score_item(game, ours)
        if res is None:
            row["error"] = "not aligned"
        else:
            row.update(res)
            cv2.imwrite(os.path.join(args.out, "img", f"{item['id']}.jpg"), strip, [cv2.IMWRITE_JPEG_QUALITY, 85])
        results.append(row)
        print(f"{item['id']}: {row.get('score', row.get('error'))}", flush=True)
    json.dump(results, open(os.path.join(args.out, "scores.json"), "w"), indent=1)
    report(results, args.out)


def report(results, out):
    ok = [r for r in results if "score" in r]
    groups = {}
    for r in ok:
        groups.setdefault(r["group"], []).append(r["score"])
    rows = sorted(results, key=lambda r: r.get("score", -1))
    esc = html.escape
    cards = "".join(
        f"""<div class=card><h3>{esc(r['name'])} <small>{esc(r['group'])}</small></h3>
        {f"<p class=err>{esc(r['error'])}</p>" if 'error' in r else
         f"<p><b>{r['score']}</b> · ΔE {r['de']} (p90 {r['p90']}) · exposure {r['exposure']:+} · cast a {r['cast'][0]:+} b {r['cast'][1]:+} · edges {r['edges']:.2f}</p><img loading=lazy src='img/{esc(r['id'])}.jpg'>"}</div>"""
        for r in rows)
    summary = " · ".join(f"{g}: {np.mean(v):.1f} ({len(v)})" for g, v in sorted(groups.items()))
    mean = f"{np.mean([r['score'] for r in ok]):.1f}" if ok else "-"
    page = f"""<!doctype html><meta charset=utf-8><title>Golden report</title>
<style>body{{font:14px system-ui;background:#111;color:#ddd;margin:16px}} .card{{margin:0 0 18px}} h3{{margin:0 0 4px;font-size:15px}}
small{{color:#888;font-weight:400}} img{{max-width:100%;display:block}} .err{{color:#f77}}</style>
<h1>Engine vs CS2: mean score {mean} over {len(ok)} items</h1>
<p>Per group: {esc(summary)}</p><p>Each row: the game, ours over the game's room, the color difference (black 0, white ΔE 40). Worst first.</p>
{cards}"""
    open(os.path.join(out, "report.html"), "w").write(page)


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("render")
    r.add_argument("set"); r.add_argument("ours"); r.add_argument("--shot", default="http://127.0.0.1:8781")
    r.add_argument("--force", action="store_true")
    r.add_argument("--params", default="", help="extra /v1/shot parameters for the colors (lighting, background...)")
    s = sub.add_parser("score")
    s.add_argument("set"); s.add_argument("game"); s.add_argument("ours"); s.add_argument("out")
    args = p.parse_args()
    render(args) if args.cmd == "render" else score(args)


if __name__ == "__main__":
    sys.exit(main())
