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
_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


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


# Per-vertex arrays of a primitive. uvs2: the second texture coordinates (TEXCOORD_1), where the
# game projects stickers (csgo_weapon reads them as the sticker coordinates); zeros if absent.
VERTEX_ARRAYS = ("positions", "normals", "tangents", "uvs", "uvs2")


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
                "uvs2": (accessor(doc, binary, a["TEXCOORD_1"]).astype(np.float32) if "TEXCOORD_1" in a
                         else np.zeros((doc["accessors"][a["POSITION"]]["count"], 2), np.float32)),
                "indices": accessor(doc, binary, prim["indices"]).reshape(-1).astype(np.uint32),
                "bones": bones,
            })
    return out


def skin_arrays(path):
    """The skinning of a .glb exported with its skeleton: (bone names, inverse bind matrices
    (row-major 16 each), and per primitive (joints as indices into the names, normalised weights)
    or None). Primitives in file order, as model_primitives() reads them."""
    doc, binary = read_glb(path)
    nodes = doc["nodes"]
    skin_of = {n["mesh"]: n["skin"] for n in nodes if "mesh" in n and "skin" in n}
    names, ibm, per_prim = [], {}, []
    for mesh_index, mesh in enumerate(doc["meshes"]):
        skin = doc["skins"][skin_of[mesh_index]] if mesh_index in skin_of else None
        remap = None
        if skin:
            inverse = accessor(doc, binary, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
            remap = []
            for k, j in enumerate(skin["joints"]):
                name = nodes[j]["name"]
                if name not in names:
                    names.append(name)
                    ibm[name] = [round(float(x), 7) for x in inverse[k].reshape(-1)]
                remap.append(names.index(name))
            remap = np.array(remap)
        for prim in mesh["primitives"]:
            a = prim["attributes"]
            if remap is None or "JOINTS_0" not in a:
                per_prim.append(None)
                continue
            w = accessor(doc, binary, a["WEIGHTS_0"]).astype(np.float64)
            if doc["accessors"][a["WEIGHTS_0"]]["componentType"] != 5126:
                w /= np.iinfo(_COMPONENT[doc["accessors"][a["WEIGHTS_0"]]["componentType"]]).max
            w /= np.maximum(w.sum(axis=1, keepdims=True), 1e-9)
            per_prim.append((remap[accessor(doc, binary, a["JOINTS_0"]).astype(np.int64)], w.astype(np.float32)))
    return names, [ibm[n] for n in names], per_prim


def _trs(t=(0, 0, 0), r=(0, 0, 0, 1), sc=(1, 1, 1)):
    """4x4 matrix of a glTF translation, rotation (quaternion x, y, z, w) and scale."""
    x, y, z, w = r
    rot = np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])
    m = np.eye(4)
    m[:3, :3] = rot * np.asarray(sc)
    m[:3, 3] = t
    return m


def node_worlds(path):
    """World matrices (4x4, glTF space) of the named nodes of a .glb, in its rest pose."""
    doc, _ = read_glb(path)
    nodes = doc["nodes"]
    parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    world = {}

    def world_of(i):
        if i not in world:
            n = nodes[i]
            local = np.array(n["matrix"]).reshape(4, 4).T if "matrix" in n else \
                _trs(n.get("translation", [0, 0, 0]), n.get("rotation", [0, 0, 0, 1]), n.get("scale", [1, 1, 1]))
            world[i] = world_of(parent[i]) @ local if i in parent else local
        return world[i]

    return {n["name"]: world_of(i) for i, n in enumerate(nodes) if "name" in n}


# Source2Viewer converts Source coordinates (x forward, y left, z up, inches) to glTF ones
# (y up, metres) by x -> z, y -> x, z -> y and a scale of 0.0254.
SOURCE_TO_GLTF = np.array([[0, 1, 0], [0, 0, 1], [1, 0, 0]], dtype=np.float64)
INCH = 0.0254


def attach(primitives, bone_world, offset, rotation):
    """Places a model's primitives (glTF space of their own model) at an attachment of another
    model: `offset` (inches) and `rotation` (quaternion x, y, z, w), both in the Source frame of
    the bone whose glTF world matrix is `bone_world`."""
    local = _trs(np.asarray(offset) * INCH, rotation)
    m = np.asarray(bone_world) @ local
    to_source = np.eye(4)
    to_source[:3, :3] = SOURCE_TO_GLTF.T  # glTF axes of the attached model back to Source axes
    m = m @ to_source
    rot, t = m[:3, :3], m[:3, 3]
    for p in primitives:
        p["positions"] = (p["positions"] @ rot.T + t).astype(np.float32)
        n = p["normals"] @ rot.T
        p["normals"] = (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)).astype(np.float32)
        tg = p["tangents"][:, :3] @ rot.T
        tg /= np.maximum(np.linalg.norm(tg, axis=1, keepdims=True), 1e-9)
        p["tangents"] = np.concatenate([tg, p["tangents"][:, 3:]], axis=1).astype(np.float32)
    return primitives


def pose(path, primitives, animation):
    """Bakes a pose into the primitives of a skinned .glb (exported with its animations): the
    first frame of `animation` (e.g. the gloves' "tools_preview_pose": hands open, thumbs apart)
    is applied to positions, normals and tangents by linear blend skinning.
    primitives: model_primitives(path), in the same order.
    Returns the posed bones: name -> 4x4 world matrix.
    """
    doc, binary = read_glb(path)
    anim = next((a for a in doc.get("animations", []) if a.get("name") == animation), None)
    if anim is None:
        raise ValueError(f"{path}: no animation {animation!r}")
    nodes = doc["nodes"]
    trs = [{"t": n.get("translation", [0, 0, 0]), "r": n.get("rotation", [0, 0, 0, 1]), "s": n.get("scale", [1, 1, 1])}
           for n in nodes]
    for channel in anim["channels"]:
        value = accessor(doc, binary, anim["samplers"][channel["sampler"]]["output"])[0]
        key = {"translation": "t", "rotation": "r", "scale": "s"}.get(channel["target"]["path"])
        if key:
            trs[channel["target"]["node"]][key] = value.tolist()
    parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    world = {}

    def world_of(i):
        if i not in world:
            local = np.array(nodes[i]["matrix"]).reshape(4, 4).T if "matrix" in nodes[i] else _trs(trs[i]["t"], trs[i]["r"], trs[i]["s"])
            world[i] = world_of(parent[i]) @ local if i in parent else local
        return world[i]

    skin_of_mesh = {n["mesh"]: n["skin"] for n in nodes if "mesh" in n and "skin" in n}
    k = 0
    for mesh_index, mesh in enumerate(doc["meshes"]):
        skin = doc["skins"][skin_of_mesh[mesh_index]] if mesh_index in skin_of_mesh else None
        if skin:
            inverse = accessor(doc, binary, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
            joints = np.stack([world_of(j) @ inverse[n] for n, j in enumerate(skin["joints"])])
        for prim in mesh["primitives"]:
            p = primitives[k]
            k += 1
            a = prim["attributes"]
            if not skin or "JOINTS_0" not in a:
                continue
            idx = accessor(doc, binary, a["JOINTS_0"]).astype(np.int64)
            w = accessor(doc, binary, a["WEIGHTS_0"]).astype(np.float64)
            if doc["accessors"][a["WEIGHTS_0"]]["componentType"] != 5126:
                w = w / np.iinfo(_COMPONENT[doc["accessors"][a["WEIGHTS_0"]]["componentType"]]).max
            w = w / np.maximum(w.sum(axis=1, keepdims=True), 1e-9)
            # which side of the body each vertex belongs to (its main bone: "hand_L", "finger_index_0_R"...)
            names = [nodes[j].get("name", "") for j in skin["joints"]]
            main = idx[np.arange(len(idx)), w.argmax(axis=1)]
            p["sides"] = np.array(["L" if "_L" in names[j] else "R" if "_R" in names[j] else "" for j in main])
            m = np.einsum("vk,vkij->vij", w, joints[idx])           # one blended matrix per vertex
            pos = np.concatenate([p["positions"], np.ones((len(p["positions"]), 1))], axis=1)
            p["positions"] = np.einsum("vij,vj->vi", m, pos)[:, :3].astype(np.float32)
            rot = m[:, :3, :3]
            n = np.einsum("vij,vj->vi", rot, p["normals"])
            p["normals"] = (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-9)).astype(np.float32)
            t = np.einsum("vij,vj->vi", rot, p["tangents"][:, :3])
            t = t / np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-9)
            p["tangents"] = np.concatenate([t, p["tangents"][:, 3:]], axis=1).astype(np.float32)
    return {n["name"]: world_of(i) for i, n in enumerate(nodes) if "name" in n}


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
        arrays = {k: primitive[k].copy() for k in VERTEX_ARRAYS}
        pieces.append({**primitive, **arrays, "indices": keep.reshape(-1), "side": side})
    return pieces


def stand_gloves(gloves, bones, gap=0.03, thumb=20.0):
    """Shows a pair of gloves as product shots do: each upright (wrist to middle finger along +y),
    its back facing the camera (+z), thumbs towards the centre and turned `thumb` degrees towards
    the camera, the left glove on the left.

    gloves: {"L": [primitives], "R": [primitives]}; bones: posed bone matrices (pose()). Each
    glove is placed from its hand's bones: the wrist ("hand_L"), the middle finger's last joint,
    and the index and little finger bases, which give its width.
    """
    at = lambda name: np.asarray(bones[name])[:3, 3]
    placed = {}
    for side, parts in gloves.items():
        if not parts:
            continue
        wrist, tip = at(f"hand_{side}"), at(f"finger_middle_2_{side}")
        up = tip - wrist
        up /= np.linalg.norm(up)
        across = at(f"finger_index_0_{side}") - at(f"finger_pinky_0_{side}")  # towards the thumb
        across -= up * across.dot(up)
        across /= np.linalg.norm(across)
        source = np.stack([across, up, np.cross(across, up)], axis=1)
        # thumbs towards the centre: the left glove's thumb points right (+x), the right one's left
        target_across = np.array([1.0, 0.0, 0.0]) if side == "L" else np.array([-1.0, 0.0, 0.0])
        target_up = np.array([0.0, 1.0, 0.0])
        target = np.stack([target_across, target_up, np.cross(target_across, target_up)], axis=1)
        # then turned around the vertical so the thumb side comes towards the camera
        rotation = (_rotation(1, thumb if side == "L" else -thumb) @ target @ source.T).astype(np.float32)
        for p in parts:
            _transform(p, rotation, wrist.astype(np.float32), np.zeros(3, np.float32))
        used = np.concatenate([p["positions"][np.unique(p["indices"])] for p in parts])
        placed[side] = (parts, used)
    # side by side, bottoms aligned, `gap` apart
    for side, (parts, used) in placed.items():
        lo, hi = used.min(axis=0), used.max(axis=0)
        shift = np.array([hi[0] + gap / 2 if side == "L" else lo[0] - gap / 2, lo[1], (lo[2] + hi[2]) / 2], np.float32)
        for p in parts:
            p["positions"] -= shift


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


def pose_knife(primitives, angle=90.0, mirror=False, gap=0.08, face=1.0, tip="far"):
    """Knives as the game reveals a new item: the blade pointing up at `angle` degrees above
    horizontal (90 = vertical, handle down), the camera looking along -z at one face (`face`, +1
    or -1: which of the two sides of the thinnest axis). With `mirror` (Karambit, Talon), a copy turned half a turn around the vertical
    axis stands on the right, so both faces show. Returns the primitives (copies appended).

    The blade is the end of the longest axis farther from the origin (models hold the knife at
    the grip).
    """
    points = np.concatenate([p["positions"][np.unique(p["indices"])] for p in primitives])
    lo, hi = points.min(axis=0), points.max(axis=0)
    size = hi - lo
    long, thin = int(np.argmax(size)), int(np.argmin(size))
    axis = lambda i, sign=1.0: np.eye(3, dtype=np.float64)[i] * sign
    if tip == "narrow":  # the tip is the end where the knife is narrowest
        span = hi[long] - lo[long]
        width = lambda sel: np.ptp(points[sel], axis=0)[[i for i in range(3) if i != long]].max() if sel.any() else 0.0
        top, bottom = points[:, long] > hi[long] - 0.15 * span, points[:, long] < lo[long] + 0.15 * span
        sign = 1.0 if width(top) <= width(bottom) else -1.0
    else:  # the tip is the end farther from the origin (models hold the knife at the grip)
        sign = 1.0 if abs(hi[long]) >= abs(lo[long]) else -1.0
    blade = axis(long, sign)
    towards_viewer = axis(thin, -face)
    side = np.cross(towards_viewer, blade)
    a = np.radians(angle)
    blade_to = np.array([-np.cos(a), np.sin(a), 0.0])
    viewer_to = np.array([0.0, 0.0, 1.0])
    side_to = np.cross(viewer_to, blade_to)
    rotation = (np.stack([blade_to, side_to, viewer_to], axis=1) @ np.stack([blade, side, towards_viewer], axis=0)).astype(np.float32)
    centre = ((lo + hi) / 2).astype(np.float32)
    for p in primitives:
        _transform(p, rotation, centre, np.zeros(3, np.float32))
    if not mirror:
        return primitives
    points = np.concatenate([p["positions"][np.unique(p["indices"])] for p in primitives])
    width = points[:, 0].max() - points[:, 0].min()
    turn = _rotation(1, 180.0)
    copies = []
    for p in primitives:
        q = {**p, **{k: p[k].copy() for k in VERTEX_ARRAYS}}
        _transform(q, turn, np.zeros(3, np.float32), np.array([width * (1 + gap), 0, 0], np.float32))
        copies.append(q)
    return primitives + copies


def pose_dagger_pair(primitives, gap=0.15):
    """Shadow Daggers: the model holds two daggers, one bone each. Each is posed upright on its
    own (pose_knife, the tip being the narrow end: the handle is a wide T), then they stand side
    by side. Each returned piece has "source": the index of the primitive it comes from.
    """
    daggers, attached = {}, []
    for source, p in enumerate(primitives):
        if p.get("stattrak"):  # the StatTrak module (no bone) goes with the first dagger
            attached.append({**p, "source": source})
            continue
        tris = p["indices"].reshape(-1, 3)
        bone_of = p["bones"][tris[:, 0]] if p["bones"] is not None else np.zeros(len(tris), int)
        for bone in np.unique(bone_of):
            daggers.setdefault(int(bone), []).append({**p, **{k: p[k].copy() for k in VERTEX_ARRAYS},
                                                      "indices": tris[bone_of == bone].reshape(-1), "source": source})
    if attached and daggers:
        daggers[min(daggers)].extend(attached)
    x = 0.0
    out = []
    for group in daggers.values():
        pose_knife(group, tip="narrow")
        pts = np.concatenate([p["positions"][np.unique(p["indices"])] for p in group])
        shift = np.array([pts[:, 0].min() - x, 0, 0], np.float32)
        for p in group:
            p["positions"] -= shift
        x += (pts[:, 0].max() - pts[:, 0].min()) * (1 + gap)
        out += group
    return out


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
             **{k: p[k][used] for k in VERTEX_ARRAYS + (("joints", "weights") if p.get("joints") is not None else ())}}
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
        if p.get("sticker_uv"):  # parts that can carry stickers (csgo_weapon F_STICKERS)
            attrs["TEXCOORD_1"] = add(p["uvs2"], 34962, "VEC2", 5126)
        if p.get("joints") is not None:  # skinned (agents): 4 bones per vertex, weights as normalised bytes
            order = np.argsort(-p["weights"], axis=1)[:, :4]
            joints = np.take_along_axis(p["joints"], order, axis=1)
            weights = np.take_along_axis(p["weights"], order, axis=1)
            weights = weights / np.maximum(weights.sum(axis=1, keepdims=True), 1e-9)
            w8 = np.round(weights * 255).astype(np.int32)
            w8[:, 0] += 255 - w8.sum(axis=1)  # exactly 255 in all
            attrs["JOINTS_0"] = add(joints.astype(np.uint8 if joints.max() < 256 else np.uint16), 34962, "VEC4",
                                    5121 if joints.max() < 256 else 5123)
            attrs["WEIGHTS_0"] = add(w8.astype(np.uint8), 34962, "VEC4", 5121, normalized=True)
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
