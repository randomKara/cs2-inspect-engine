"""Agents (characters): skinned bodies and the poses the game shows them in.

An agent is drawn skinned on the GPU (render/weapon.js), so one mesh serves every pose:

    weapons/item_<defindex>.json   kind "agent": parts, mesh, and its skeleton:
                                   {"bones": [names], "parents": [index or -1],
                                    "bind": [[tx, ty, tz, qx, qy, qz, qw] per bone (local, glTF)],
                                    "inverseBind": [16 floats per bone, row-major]}
    meshes/<hash>.glb              JOINTS_0 / WEIGHTS_0 per vertex (indices into "bones")
    poses/index.json               {pose name: file}
    poses/<name>.json              {"bones": {bone: [tx, ty, tz, qx, qy, qz, qw]}} (local, glTF)

Only the third-person meshes are kept (the body and its gloves); the first-person arms and the
weapon skeletons of the animation graph are left out. Poses are the first frame of the game's
menu animations: the main menu idles (per weapon class) and the buy menu poses (one per weapon),
holding the weapon at the "wpn" bone. Every agent shares one skeleton layout (bone names), so a
pose read from one agent's export applies to all.
"""

import json
import mmap
import os
import struct

import numpy as np

from . import meshes

_COMPONENT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
_COUNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def _open_glb(path):
    """(json, binary) of a .glb, the binary memory-mapped (animated exports weigh about 1 GB)."""
    f = open(path, "rb")
    head = f.read(20)
    json_len = struct.unpack_from("<I", head, 12)[0]
    doc = json.loads(f.read(json_len))
    mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    return doc, memoryview(mm)[20 + json_len + 8:]


def _accessor(doc, binary, index):
    acc = doc["accessors"][index]
    view = doc["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(_COMPONENT[acc["componentType"]])
    comps = _COUNT[acc["type"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    stride = view.get("byteStride", dtype.itemsize * comps)
    if stride == dtype.itemsize * comps:
        return np.frombuffer(binary, dtype=dtype, count=acc["count"] * comps, offset=start).reshape(acc["count"], comps).copy()
    rows = np.frombuffer(binary, dtype=np.uint8, count=stride * (acc["count"] - 1) + dtype.itemsize * comps, offset=start)
    rows = np.lib.stride_tricks.as_strided(rows, shape=(acc["count"], dtype.itemsize * comps), strides=(stride, 1))
    return np.ascontiguousarray(rows).view(dtype).reshape(acc["count"], comps)


def _local(node):
    t = node.get("translation", [0, 0, 0])
    r = node.get("rotation", [0, 0, 0, 1])
    return [round(float(v), 6) for v in list(t) + list(r)]


def read_agent(glb_path, keep=lambda name: "thirdperson" in name):
    """The agent's skeleton and its primitives whose mesh `keep` accepts (default: third-person),
    in the .glb's primitive order, with "joints" as indices into the skeleton, "weights"
    normalised, "order" among the model's primitives (its draw calls)."""
    doc, binary = meshes.read_glb(glb_path)
    nodes = doc["nodes"]
    parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    keep = {n["mesh"]: n for n in nodes if "mesh" in n and "skin" in n and keep(n.get("name", "").rsplit(".", 1)[-1])}
    bones, inverse_bind = [], {}
    index_of = {}

    def bone(node_index):
        name = nodes[node_index]["name"]
        if name not in index_of:
            index_of[name] = len(bones)
            bones.append(node_index)
        return index_of[name]

    prims = []
    k = 0  # among the model's own primitives (the animation graph's weapon skeletons have no UVs)
    for mesh_index, mesh in enumerate(doc["meshes"]):
        for prim in mesh["primitives"]:
            if "TEXCOORD_0" not in prim["attributes"]:
                continue
            k += 1
            if mesh_index not in keep:
                continue
            node = keep[mesh_index]
            skin = doc["skins"][node["skin"]]
            ibm = _accessor(doc, binary, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
            remap = np.array([bone(j) for j in skin["joints"]])
            for n, j in enumerate(skin["joints"]):
                inverse_bind.setdefault(index_of[nodes[j]["name"]], ibm[n])
            a = prim["attributes"]
            w = _accessor(doc, binary, a["WEIGHTS_0"]).astype(np.float64)
            if doc["accessors"][a["WEIGHTS_0"]]["componentType"] != 5126:
                w /= np.iinfo(_COMPONENT[doc["accessors"][a["WEIGHTS_0"]]["componentType"]]).max
            w /= np.maximum(w.sum(axis=1, keepdims=True), 1e-9)
            count = doc["accessors"][a["POSITION"]]["count"]
            prims.append({
                "order": k - 1, "mesh_index": mesh_index, "mesh": node["name"].rsplit(".", 1)[-1],
                "positions": _accessor(doc, binary, a["POSITION"]).astype(np.float32),
                "normals": _accessor(doc, binary, a["NORMAL"]).astype(np.float32),
                "tangents": _accessor(doc, binary, a["TANGENT"]).astype(np.float32),
                "uvs": _accessor(doc, binary, a["TEXCOORD_0"]).astype(np.float32),
                "uvs2": _accessor(doc, binary, a["TEXCOORD_1"]).astype(np.float32) if "TEXCOORD_1" in a else np.zeros((count, 2), np.float32),
                "indices": _accessor(doc, binary, prim["indices"]).reshape(-1).astype(np.uint32),
                "joints": remap[_accessor(doc, binary, a["JOINTS_0"]).astype(np.int64)],
                "weights": w.astype(np.float32),
                "bones": None,
            })
    # every ancestor of a used bone, so that the hierarchy is complete
    for name in list(index_of):
        i = next(n for n, node in enumerate(nodes) if node.get("name") == name)
        while i in parent and "name" in nodes[parent[i]] and nodes[parent[i]].get("mesh") is None:
            i = parent[i]
            bone(i)
    names = [nodes[b]["name"] for b in bones]
    node_to_bone = {b: n for n, b in enumerate(bones)}
    parents = [node_to_bone.get(parent.get(b), -1) for b in bones]
    world = meshes.node_worlds(glb_path)
    skeleton = {
        "bones": names, "parents": parents, "bind": [_local(nodes[b]) for b in bones],
        "inverseBind": [[round(float(x), 7) for x in (inverse_bind[i] if i in inverse_bind else np.linalg.inv(world[names[i]])).reshape(-1)]
                        for i in range(len(bones))],
    }
    return skeleton, prims


def extract_poses(glb_path, wanted):
    """{pose name: {bone: [t, q]}}: the first frame of each animation whose last path component is
    in `wanted` (or every UI animation when wanted is None), read from an export with animations."""
    doc, binary = _open_glb(glb_path)
    nodes = doc["nodes"]
    out = {}
    for anim in doc.get("animations", []):
        name = anim.get("name", "").rsplit("/", 1)[-1]
        if (wanted is None and "ui_anims" not in anim.get("name", "")) or (wanted is not None and name not in wanted):
            continue
        local = {}
        for channel in anim["channels"]:
            node = nodes[channel["target"]["node"]]
            path = channel["target"]["path"]
            if "name" not in node or path not in ("translation", "rotation"):
                continue
            value = _accessor(doc, binary, anim["samplers"][channel["sampler"]]["output"])[0]
            entry = local.setdefault(node["name"], _local(node))
            if path == "translation":
                entry[0:3] = [round(float(v), 6) for v in value]
            else:
                entry[3:7] = [round(float(v), 6) for v in value]
        out[name] = local
    return out


def write_poses(out_dir, poses):
    folder = os.path.join(out_dir, "poses")
    os.makedirs(folder, exist_ok=True)
    index_path = os.path.join(folder, "index.json")
    index = json.load(open(index_path)) if os.path.exists(index_path) else {}
    for name, bones in poses.items():
        with open(os.path.join(folder, f"{name}.json"), "w") as f:
            json.dump({"name": name, "bones": bones}, f, separators=(",", ":"))
        index[name] = f"poses/{name}.json"
    with open(index_path, "w") as f:
        json.dump(dict(sorted(index.items())), f, separators=(",", ":"))
