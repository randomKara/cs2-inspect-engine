"""Converts the .glb files exported by Source2Viewer-CLI into the engine's compact meshes.

The engine only needs positions, normals, tangents, the first UV set and indices. Normals
and tangents are stored as normalised bytes (KHR_mesh_quantization), which halves the file
size with no visible difference. The output stays a regular .glb that any glTF viewer opens.
"""

import json
import re
import struct

import numpy as np

_COMPONENT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_glb(path):
    """Returns (json, binary chunk) of a .glb file."""
    with open(path, "rb") as f:
        data = f.read()
    magic, _version, _length = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise ValueError(f"{path} is not a .glb file")
    json_len, _ = struct.unpack_from("<I4s", data, 12)
    doc = json.loads(data[20:20 + json_len])
    bin_offset = 20 + json_len
    bin_len, _ = struct.unpack_from("<I4s", data, bin_offset)
    return doc, data[bin_offset + 8:bin_offset + 8 + bin_len]


def accessor(doc, binary, index):
    acc = doc["accessors"][index]
    view = doc["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(_COMPONENT[acc["componentType"]])
    comps = _COUNT[acc["type"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", dtype.itemsize * comps)
    rows = np.frombuffer(binary, dtype=np.uint8, count=stride * (acc["count"] - 1) + dtype.itemsize * comps, offset=start)
    rows = np.lib.stride_tricks.as_strided(rows, shape=(acc["count"], dtype.itemsize * comps), strides=(stride, 1))
    return np.ascontiguousarray(rows).view(dtype).reshape(acc["count"], comps)


def model_primitives(path):
    """Reads every primitive of every mesh: [{mesh, positions, normals, tangents, uvs, indices, bones}].

    bones: the dominant bone of each vertex (None when the mesh is not skinned).
    """
    doc, binary = read_glb(path)
    out = []
    for mesh in doc["meshes"]:
        for prim in mesh["primitives"]:
            a = prim["attributes"]
            bones = None
            if "JOINTS_0" in a and "WEIGHTS_0" in a:
                joints = accessor(doc, binary, a["JOINTS_0"])
                weights = accessor(doc, binary, a["WEIGHTS_0"])
                bones = joints[np.arange(len(joints)), weights.argmax(axis=1)]
            out.append({
                "mesh": mesh["name"].rsplit(".", 1)[-1],
                "positions": accessor(doc, binary, a["POSITION"]).astype(np.float32),
                "normals": accessor(doc, binary, a["NORMAL"]).astype(np.float32),
                "tangents": accessor(doc, binary, a["TANGENT"]).astype(np.float32),
                "uvs": accessor(doc, binary, a["TEXCOORD_0"]).astype(np.float32),
                "indices": accessor(doc, binary, prim["indices"]).reshape(-1).astype(np.uint32),
                "bones": bones,
            })
    return out


_AMMO_BONE = re.compile(r"^(shell|bullet|round|ammo|cartridge)\d*$", re.I)


def drop_stray_ammo(primitives, margin=0.04):
    """Removes spare ammunition parked away from the weapon in the rest pose (the XM1014's shells,
    the R8's speed loader).

    The export has no skeleton, so animated pieces sit where their bones rest. A piece is the
    triangles of one dominant bone. It is dropped when its bone is named like ammunition
    (`shell1`, `bullet2`...) and its centre lies outside the bounding box of the body (the bone
    with most vertices) enlarged by `margin` times the weapon's length, so rounds that rest in
    place (a revolver's cylinder) stay. Glb joint indices are the mesh's bone indices plus one.
    """
    skinned = [p for p in primitives if p["bones"] is not None and p.get("bone_names")]
    if not skinned:
        return primitives
    body = np.bincount(np.concatenate([p["bones"] for p in skinned])).argmax()
    body_pos = np.concatenate([p["positions"][p["bones"] == body] for p in skinned])
    lo, hi = body_pos.min(axis=0), body_pos.max(axis=0)
    pad = (hi - lo).max() * margin
    lo, hi = lo - pad, hi + pad
    # the weapon's large pieces: bones with at least 10 % of all its triangles
    all_bones = np.concatenate([p["bones"][p["indices"].reshape(-1, 3)[:, 0]] for p in skinned])
    counts = np.bincount(all_bones)
    large = set(np.nonzero(counts >= 0.1 * len(all_bones))[0].tolist())
    core = np.concatenate([p["positions"][p["indices"].reshape(-1, 3)[np.isin(p["bones"][p["indices"].reshape(-1, 3)[:, 0]], list(large))].reshape(-1)]
                           for p in skinned])
    core_lo, core_hi = core.min(axis=0) - pad, core.max(axis=0) + pad
    for p in skinned:
        tri = p["indices"].reshape(-1, 3)
        tri_bone = p["bones"][tri[:, 0]]
        keep = np.ones(len(tri), bool)
        for bone in np.unique(tri_bone):
            index = int(bone) - 1
            if index < 0 or index >= len(p["bone_names"]) or not _AMMO_BONE.match(p["bone_names"][index]):
                continue
            centre = p["positions"][tri[tri_bone == bone].reshape(-1)].mean(axis=0)
            if np.any(centre < lo) or np.any(centre > hi):
                keep &= tri_bone != bone
        # Small pieces floating apart from the large ones, whatever their bone (the R8's parked
        # speed loader): their box does not touch the box of the weapon's large pieces.
        for bone in np.unique(tri_bone):
            mine = tri_bone == bone
            if bone in large:
                continue
            pos = p["positions"][tri[mine].reshape(-1)]
            if np.any(pos.min(axis=0) > core_hi) or np.any(pos.max(axis=0) < core_lo):
                keep &= ~mine
        p["indices"] = tri[keep].reshape(-1)
    return primitives


def _rotation(axis, degrees):
    a = np.radians(degrees)
    c, s = np.cos(a), np.sin(a)
    i, j = [k for k in range(3) if k != axis]
    m = np.eye(3, dtype=np.float32)
    m[i, i], m[i, j], m[j, i], m[j, j] = c, -s, s, c
    return m


def split_by_side(primitive, x=0.0):
    """Splits a primitive in two by the side (left or right of `x`) of each triangle's centre."""
    tris = primitive["indices"].reshape(-1, 3)
    centre_x = primitive["positions"][tris, 0].mean(axis=1) - x
    pieces = []
    for side in (-1.0, 1.0):
        keep = tris[np.sign(centre_x) == side]
        arrays = {k: primitive[k].copy() for k in ("positions", "normals", "tangents", "uvs")}
        pieces.append({**primitive, **arrays, "indices": keep.reshape(-1), "side": side})
    return pieces


def pack_hands(hands, gap=0.02, turn=90.0, wrist=0.04):
    """Shows the hands fingers up, the backs of both facing the camera (+z), thumbs towards the
    centre, side by side, `gap` apart.

    hands: one {"gloves": [...], "others": [...], "side": -1 | 1} per hand; the gloves set the transform, the
    others (bare hand and arm) are cut `wrist` x the glove's height below the glove.
    The rest pose has the arms hanging down, palms facing each other: each hand is turned half
    a turn around z, then `turn` degrees around y (the other way for the right hand), about the
    glove's centre, and moved along x.
    """
    glove_points = lambda h: np.concatenate([g["positions"][np.unique(g["indices"])] for g in h["gloves"]])
    for hand in hands:
        # the two hands turn opposite ways: both show their back, thumbs towards the centre
        rotation = _rotation(1, turn if hand.get("side", -1) < 0 else -turn) @ _rotation(2, 180.0)
        parts = hand["gloves"] + hand["others"]
        used = glove_points(hand)
        centre = (used.min(axis=0) + used.max(axis=0)) / 2
        for p in parts:
            p["positions"] = (p["positions"] - centre) @ rotation.T + centre
            p["normals"] = p["normals"] @ rotation.T
            p["tangents"] = np.concatenate([p["tangents"][:, :3] @ rotation.T, p["tangents"][:, 3:]], axis=1)
        used = glove_points(hand)
        bottom = used[:, 1].min() - wrist * (used[:, 1].max() - used[:, 1].min())
        for p in hand["others"]:
            tris = p["indices"].reshape(-1, 3)
            p["indices"] = tris[(p["positions"][tris, 1] >= bottom).all(axis=1)].reshape(-1)
        # the model's right hand (x < 0, facing away) goes on the right of the screen, and the left one on the left
        lo, hi = used[:, 0].min(), used[:, 0].max()
        shift = lo - gap / 2 if hand.get("side", -1) < 0 else hi + gap / 2
        for p in parts:
            p["positions"][:, 0] -= shift


def _transform(p, rotation, origin, offset):
    p["positions"] = (p["positions"] - origin) @ rotation.T + offset
    p["normals"] = p["normals"] @ rotation.T
    p["tangents"] = np.concatenate([p["tangents"][:, :3] @ rotation.T, p["tangents"][:, 3:]], axis=1)


def pose_pair(primitives, tilt=14.0):
    """Dual pistols, shown as in the game's inspect view: a mirrored pair, barrels up and leaning
    towards each other, grips crossing below. The rest pose has them lying parallel, one beside the other
    along x: each primitive is split at the pair's centre, and each gun is stood up on its own.
    Returns, for each primitive, its two halves (left, right).
    """
    points = np.concatenate([p["positions"][np.unique(p["indices"])] for p in primitives])
    middle = (points[:, 0].min() + points[:, 0].max()) / 2
    halves = [split_by_side(p, middle) for p in primitives]
    for k, side in enumerate((-1.0, 1.0)):
        guns = [h[k] for h in halves if len(h[k]["indices"])]
        used = np.concatenate([g["positions"][np.unique(g["indices"])] for g in guns])
        centre = (used.min(axis=0) + used.max(axis=0)) / 2
        length = used[:, 2].max() - used[:, 2].min()
        # barrel (z) up; the gun on the +z side turns round (mirror pair, grips towards the
        # centre); then the muzzles lean towards each other
        turn = _rotation(1, 180.0) if side > 0 else np.eye(3, dtype=np.float32)
        rotation = _rotation(0, -side * tilt) @ turn @ _rotation(0, -90.0)
        offset = np.array([middle, 0.0, side * 0.06 * length], np.float32)
        for g in guns:
            _transform(g, rotation, centre, offset)
    return halves


def _snorm8(v):
    return np.clip(np.round(v * 127), -127, 127).astype(np.int8)


def write_glb(path, primitives):
    """Writes primitives as one glTF mesh. Each primitive: arrays + "material" (name) and "role"."""
    chunks, views, accessors, prims = [], [], [], []
    offset = 0

    def add(array, target, gltf_type, component, normalized=False, minmax=False, stride=None):
        nonlocal offset
        raw = np.ascontiguousarray(array).tobytes()
        pad = (-len(raw)) % 4
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(raw), "target": target})
        if stride:
            views[-1]["byteStride"] = stride
        acc = {"bufferView": len(views) - 1, "componentType": component, "count": len(array), "type": gltf_type}
        if normalized:
            acc["normalized"] = True
        if minmax:
            acc["min"] = array.min(axis=0).tolist()
            acc["max"] = array.max(axis=0).tolist()
        accessors.append(acc)
        chunks.append(raw + b"\0" * pad)
        offset += len(raw) + pad
        return len(accessors) - 1

    materials = []
    for p in primitives:
        # Keep only the vertices the primitive draws (exported meshes share one vertex buffer).
        used, remapped = np.unique(p["indices"], return_inverse=True)
        p = {**p, "indices": remapped.astype(np.uint32),
             **{k: p[k][used] for k in ("positions", "normals", "tangents", "uvs")}}
        n = len(p["positions"])
        # Vertex attributes must be 4-byte aligned: each 3-byte normal is padded to 4 bytes.
        normals = np.zeros((n, 4), np.int8)
        normals[:, :3] = _snorm8(p["normals"])
        attrs = {
            "POSITION": add(p["positions"], 34962, "VEC3", 5126, minmax=True),
            "NORMAL": add(normals, 34962, "VEC3", 5120, normalized=True, stride=4),
            "TANGENT": add(_snorm8(p["tangents"]), 34962, "VEC4", 5120, normalized=True),
            "TEXCOORD_0": add(p["uvs"], 34962, "VEC2", 5126),
        }
        idx = p["indices"].astype(np.uint16 if n < 65536 else np.uint32)
        indices = add(idx.reshape(-1, 1), 34963, "SCALAR", 5123 if idx.dtype == np.uint16 else 5125)
        materials.append({"name": p["material"], "extras": {"role": p["role"]}})
        prims.append({"attributes": attrs, "indices": indices, "material": len(materials) - 1})

    doc = {
        "asset": {"version": "2.0", "generator": "skin-engine pipeline"},
        "extensionsUsed": ["KHR_mesh_quantization"],
        "extensionsRequired": ["KHR_mesh_quantization"],
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": prims}],
        "materials": materials,
        "buffers": [{"byteLength": offset}],
        "bufferViews": views,
        "accessors": accessors,
    }
    body = json.dumps(doc, separators=(",", ":")).encode()
    body += b" " * ((-len(body)) % 4)
    binary = b"".join(chunks)
    total = 12 + 8 + len(body) + 8 + len(binary)
    with open(path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(body), b"JSON") + body)
        f.write(struct.pack("<I4s", len(binary), b"BIN\0") + binary)
