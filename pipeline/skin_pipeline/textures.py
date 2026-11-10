"""Converts compiled game textures (.vtex) to WebP files named after their content.

Textures are decoded raw (channels exactly as the shaders read them) and written at up to
three sizes: full (capped at max_size), small (1024, for small screens) and tiny (512, what a
first picture is painted with while the rest downloads). Each size is lossless when that costs
at most 1.3x the lossy size, which keeps masks and flat images exact and photos small.

A texture stored lossy also gets an AVIF copy of each size (same name, .avif): about 40 %
smaller, and closer to the source since its channels are not subsampled (WebP halves the
resolution of two of the three: normal maps and packed masks suffer). The engine asks for
it where the browser decodes it right, else for the WebP.
"""

import hashlib
import io
import json
import os
import re
from concurrent.futures import ProcessPoolExecutor

import numpy as np
import OpenEXR
import pillow_avif  # noqa: F401  (registers the AVIF encoder in Pillow)
from PIL import Image

from . import vrf

LOSSY_QUALITY = 90
# Part of every file name: bump it when the encoding changes, so that clients holding the old
# files (served as immutable) fetch the new ones. 2: channels resized separately.
ENCODING_VERSION = b"2"
_FILE = re.compile(r"^\[\d+/\d+\] (\S+)$", re.M)
_REFLECTIVITY = re.compile(r"^Reflectivity\s*=\s*\(([^)]*)\)", re.M)
AVIF_QUALITY = 75
TINY_SIZE = 512
# an entry of the conversion cache made by this version of write_texture (older ones lack the tiny size and the AVIF copies)
ENTRY_VERSION = 4
FLOAT_MAX_SIZE = 512  # float maps (position maps of the spray styles) are smooth: 512 is plenty


def _encode(image):
    """Lossless if it costs at most 1.3x the lossy size (masks, flat colors), else lossy.

    A fast lossless probe (method 0) decides; only the winner is encoded carefully.
    """
    lossy = io.BytesIO()
    image.save(lossy, "WEBP", quality=LOSSY_QUALITY, method=4, exact=True)
    probe = io.BytesIO()
    image.save(probe, "WEBP", lossless=True, quality=0, method=0, exact=True)
    if probe.tell() > 1.3 * lossy.tell():
        return lossy.getvalue()
    lossless = io.BytesIO()
    image.save(lossless, "WEBP", lossless=True, quality=100, method=4, exact=True)
    return lossless.getvalue()


def _resize(image, size):
    """Downscales each channel on its own: resizing RGBA in Pillow premultiplies by alpha, which
    zeroes the color of data textures whose alpha is 0 (masks, packed maps)."""
    if max(image.size) <= size:
        return image
    ratio = size / max(image.size)
    target = (max(1, round(image.width * ratio)), max(1, round(image.height * ratio)))
    return Image.merge(image.mode, [band.resize(target, Image.LANCZOS) for band in image.split()])


def _is_lossless(webp):
    """Whether a WebP file is a lossless one (a VP8L chunk, alone or first in an extended file)."""
    with open(webp, "rb") as f:
        head = f.read(34)
    return head[12:16] == b"VP8L" or (head[12:16] == b"VP8X" and head[30:34] == b"VP8L")


def _encode_avif(image):
    """AVIF, channels at full resolution, colors kept under transparent pixels (alpha is data).
    Without alpha when it is 255 everywhere, as one channel when the three are the same."""
    bands = image.split()
    if bands[3].getextrema() == (255, 255):
        image = bands[0] if bands[0].tobytes() == bands[1].tobytes() == bands[2].tobytes() else image.convert("RGB")
    out = io.BytesIO()
    # one thread: the conversions already run in parallel, one process per core
    image.save(out, "AVIF", quality=AVIF_QUALITY, subsampling="4:4:4", speed=8, max_threads=1, alpha_premultiplied=False)
    return out.getvalue()


def _write(path, data):
    """Written beside, then renamed: a reader never sees half a file. The temporary name is this
    process's own: two textures of the same content (same name) may be converted at the same time."""
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def write_texture(png, out_dir, max_size, small_size):
    """Converts one decoded texture; returns its asset entry. Runs in worker processes."""
    if png.endswith(".exr"):
        return _write_float(png, out_dir)
    image = Image.open(png).convert("RGBA")
    digest = hashlib.sha1(ENCODING_VERSION + image.tobytes()).hexdigest()[:16]
    entry = {"width": image.width, "height": image.height, "files": {}, "v": ENTRY_VERSION}
    avif = None  # decided on the full size: a texture stored lossy gets AVIF copies
    for label, size in (("full", max_size), ("small", small_size), ("tiny", TINY_SIZE)):
        if label != "full" and max(image.size) <= size:
            continue
        scaled = _resize(image, size)
        name = f"textures/{digest}-{max(scaled.size)}.webp"
        target = os.path.join(out_dir, name)
        if not os.path.exists(target):
            _write(target, _encode(scaled))
        if avif is None:
            avif = not _is_lossless(target) and max(scaled.size) > 64
        copy = target[:-5] + ".avif"
        if avif and not os.path.exists(copy):
            _write(copy, _encode_avif(scaled))
        entry["files"][label] = name
    if avif:
        entry["avif"] = True
    return entry


def link(node, entry):
    """Writes a converted texture's files into a {"texture": path} reference of the asset JSON:
    url (full), small, tiny, and avif: true when each has an .avif copy beside it."""
    node.update(url=entry["files"]["full"], width=entry["width"], height=entry["height"])
    for key in ("format", "average"):
        if key in entry:
            node[key] = entry[key]
    for label in ("small", "tiny"):
        if label in entry["files"]:
            node[label] = entry["files"][label]
    if entry.get("avif"):
        node["avif"] = True


def _write_float(exr, out_dir):
    """HDR maps become raw little-endian half floats (RGB): WebGL2 samples them as RGB16F."""
    with OpenEXR.File(exr) as f:
        pixels = f.channels()["RGBA"].pixels[..., :3]
    step = max(1, max(pixels.shape[:2]) // FLOAT_MAX_SIZE)
    pixels = np.ascontiguousarray(pixels[::step, ::step]).astype("<f2")
    data = pixels.tobytes()
    name = f"textures/{hashlib.sha1(data).hexdigest()[:16]}-{pixels.shape[1]}.f16"
    with open(os.path.join(out_dir, name), "wb") as out:
        out.write(data)
    return {"width": pixels.shape[1], "height": pixels.shape[0], "format": "rgb16f", "files": {"full": name}}


class TextureStore:
    """Converts textures once and remembers where each went (vtex path -> asset entry)."""

    def __init__(self, vpk, work_dir, out_dir, max_size=2048, small_size=1024, workers=4):
        self.vpk = vpk
        self.work_dir = os.path.join(work_dir, "textures")
        self.out_dir = out_dir
        self.max_size = max_size
        self.small_size = small_size
        self.workers = workers
        self.entries = {}

    def _load_cache(self):
        """Textures converted by earlier builds (same encoding), whose files still exist."""
        path = os.path.join(self.work_dir, f"entries-{ENCODING_VERSION.decode()}-{self.max_size}-{self.small_size}.json")
        cache = json.load(open(path)) if os.path.exists(path) else {}
        for vtex, entry in cache.items():
            files = entry["files"].values()
            current = entry.get("v") == ENTRY_VERSION or "format" in entry  # older: no tiny size, no AVIF copies
            if vtex not in self.entries and current and all(os.path.exists(os.path.join(self.out_dir, f)) for f in files):
                self.entries[vtex] = entry
        return path

    def convert(self, vtex_paths, log=print):
        cache_path = self._load_cache()
        todo = sorted({p for p in vtex_paths if p not in self.entries})
        missing = [p for p in todo if not os.path.exists(self._png(p))]
        for i in range(0, len(missing), 100):
            vrf.extract(self.vpk, self.work_dir, [p + "_c" for p in missing[i:i + 100]])
        os.makedirs(os.path.join(self.out_dir, "textures"), exist_ok=True)
        ready = []
        for path in todo:
            if os.path.exists(self._png(path)):
                ready.append(path)
            else:
                log(f"  texture not decodable, skipped: {path}")
        with ProcessPoolExecutor(max_workers=self.workers) as pool:
            jobs = [pool.submit(write_texture, self._png(p), self.out_dir, self.max_size, self.small_size) for p in ready]
            for n, (path, job) in enumerate(zip(ready, jobs), 1):
                self.entries[path] = job.result()
                if n % 100 == 0:
                    log(f"  textures {n}/{len(ready)}")
        os.makedirs(self.work_dir, exist_ok=True)
        with open(cache_path, "w") as f:
            json.dump({k: {kk: vv for kk, vv in v.items() if kk != "average"} for k, v in self.entries.items()}, f)

    def averages(self, vtex_paths, batch=200):
        """The average color the game stores in each texture (its "reflectivity"), cached in the work dir.

        Shaders read it with TextureAverageColor(): the glove shader pivots its contrast on it.
        """
        cache_path = os.path.join(self.work_dir, "averages.json")
        cache = json.load(open(cache_path)) if os.path.exists(cache_path) else {}
        todo = sorted({p for p in vtex_paths if p not in cache})
        for i in range(0, len(todo), batch):
            text = vrf.dump_blocks(self.vpk, [p + "_c" for p in todo[i:i + batch]], "DATA")
            heads = list(_FILE.finditer(text))
            for n, head in enumerate(heads):
                end = heads[n + 1].start() if n + 1 < len(heads) else len(text)
                found = _REFLECTIVITY.search(text, head.end(), end)
                if found:
                    cache[head.group(1)[:-2]] = [round(float(x), 6) for x in found.group(1).split(",")]
        if todo:
            os.makedirs(self.work_dir, exist_ok=True)
            with open(cache_path, "w") as f:
                json.dump(cache, f)
        for path in vtex_paths:
            if path in self.entries and path in cache:
                self.entries[path]["average"] = cache[path]

    def add_variants(self, log=print):
        """Completes an asset folder built by an older version: every texture converted so far
        gets its missing sizes and AVIF copies (existing files are kept), from the decoded
        textures kept in the work folder. Returns the entries by texture path."""
        path = os.path.join(self.work_dir, f"entries-{ENCODING_VERSION.decode()}-{self.max_size}-{self.small_size}.json")
        cache = json.load(open(path)) if os.path.exists(path) else {}
        todo = [p for p, e in cache.items() if e.get("v") != ENTRY_VERSION and "format" not in e and os.path.exists(self._png(p))]
        log(f"textures: {len(todo)} of {len(cache)} to complete")
        with ProcessPoolExecutor(max_workers=self.workers) as pool:
            jobs = [pool.submit(write_texture, self._png(p), self.out_dir, self.max_size, self.small_size) for p in todo]
            for n, (vtex, job) in enumerate(zip(todo, jobs), 1):
                cache[vtex] = job.result()
                if n % 500 == 0:
                    log(f"  textures {n}/{len(todo)}")
                    with open(path + ".tmp", "w") as f:
                        json.dump(cache, f)
                    os.replace(path + ".tmp", path)
        with open(path + ".tmp", "w") as f:
            json.dump(cache, f)
        os.replace(path + ".tmp", path)
        return cache

    def _png(self, vtex):
        base = os.path.join(self.work_dir, os.path.splitext(vtex)[0])
        return base + ".exr" if os.path.exists(base + ".exr") else base + ".png"

    def entry(self, vtex):
        return self.entries.get(vtex)


def relink(out_dir, entries, log=print):
    """Rewrites the texture references of an asset folder's JSON files from the entries (after add_variants)."""
    def walk(node):
        changed = False
        if isinstance(node, dict):
            entry = entries.get(node["texture"]) if isinstance(node.get("texture"), str) and "url" in node else None
            if entry:
                before = dict(node)
                link(node, entry)
                changed = node != before
            for v in node.values():
                changed = walk(v) or changed
        elif isinstance(node, list):
            for v in node:
                changed = walk(v) or changed
        return changed

    paths = [os.path.join(out_dir, "index.json")]
    for folder in ("weapons", "paints", "stickers"):
        base = os.path.join(out_dir, folder)
        paths += [os.path.join(base, f) for f in sorted(os.listdir(base))] if os.path.isdir(base) else []
    count = 0
    for path in paths:
        if not path.endswith(".json") or not os.path.exists(path):
            continue
        text = open(path).read()
        data = json.loads(text)
        if walk(data):
            compact = '": ' not in text[:2000]  # written as the file was
            with open(path + ".tmp", "w") as f:
                json.dump(data, f, **({"separators": (",", ":")} if compact else {}))
            os.replace(path + ".tmp", path)
            count += 1
    log(f"texture references: {count} files updated")
