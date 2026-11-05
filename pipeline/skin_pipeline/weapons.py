"""Weapon models: meshes split into the HD and legacy variants, and the materials of each part."""

import os

import numpy as np
import re

from . import meshes, vrf

# Values of the weapon's render material the engine uses. Everything else (stickers...) is dropped.
RENDER_TEXTURES = ("g_tColor", "g_tNormal", "g_tAmbientOcclusion", "g_tMetalness", "g_tRoughness", "g_tTintMask",
                   "g_tGlitterNormal")

_MODEL_TOKENS = re.compile(r"m_nIndexCount = (\d+)|m_material = resource:\"([^\"]+)\"|m_boneName = \"([^\"]+)\"|(m_bones = )")


def model_info(vpk, model):
    """Draw calls and skeletons of a model, from its text dump.

    Returns (calls, skeletons): calls = [(index_count, material, mesh_index)] in the .glb
    primitive order; skeletons[mesh_index] = bone names. Each embedded mesh lists its draw
    calls, then its skeleton.
    """
    text = vrf.resource_blocks(vpk, model + "_c")
    calls, skeletons, count = [], [], None
    for m in _MODEL_TOKENS.finditer(text):
        if m.group(1):
            count = int(m.group(1))
        elif m.group(2) and count is not None:
            calls.append((count, m.group(2), len(skeletons)))
            count = None
        elif m.group(4):
            skeletons.append([])
        elif m.group(3) and skeletons:
            skeletons[-1].append(m.group(3))
    return calls, skeletons


def draw_calls(vpk, model):
    """[(index_count, material)] of every draw call of a model, in mesh order (the .glb primitive order)."""
    return [(count, material) for count, material, _ in model_info(vpk, model)[0]]


def _render_values(material):
    values = material.values()
    return {k: v for k, v in values.items() if not k.startswith("g_t") or k in RENDER_TEXTURES}


def build_variants(vpk, weapon, glb_path, materials):
    """Splits a weapon model into variants ('hd', 'legacy') of parts.

    materials: dict .vmat -> Material, holding every render and composite-inputs material.
    Returns {variant: {"primitives": [...arrays + material + role], "parts": [...]}}.
    """
    calls, skeletons = model_info(vpk, weapon.model)
    if weapon.material:  # workshop charms: one blank model, a material per charm
        calls = [(count, weapon.material, mesh) for count, _, mesh in calls]
    prims = meshes.model_primitives(glb_path)
    if [len(p["indices"]) for p in prims] != [c for c, _, _ in calls]:
        raise ValueError(f"{weapon.name}: draw calls do not match the exported meshes")
    bones = None
    if weapon.kind == "gloves":  # the pose of the gloves' inventory icon: hands open
        bones = meshes.pose(glb_path, prims, "icon_pose")
    for prim, (_, _, mesh_index) in zip(prims, calls):
        prim["bone_names"] = skeletons[mesh_index] if mesh_index < len(skeletons) else []
    if weapon.kind == "weapon":
        meshes.drop_stray_ammo(prims)
    pairs = list(zip(prims, calls))
    if weapon.kind == "gloves":
        pairs = _glove_parts(pairs, materials, bones)
    if weapon.name == "weapon_elite":
        pairs = _dual_pistols(pairs)
    if is_knife(weapon):
        pairs = _knife_parts(pairs, mirror=weapon.name in MIRRORED_KNIVES, dagger_pair=weapon.name == "weapon_knife_push")

    variants = {}
    for prim, (_, material_path, _) in pairs:
        if not len(prim["indices"]):  # emptied (e.g. spare ammunition removed)
            continue
        variant = "legacy" if "legacy" in prim["mesh"] else "hd"
        material = materials[material_path]
        inputs_path = material.attributes.get("composite_inputs")
        inputs_path = inputs_path if isinstance(inputs_path, str) else None
        painted = bool(inputs_path) or material.attributes.get("composite_target") == "true"
        role = "paint" if painted else ("sticker_gaps" if "sticker_gaps" in material_path else "plain")
        part = {"material": material_path, "role": role, "shader": material.shader.removesuffix(".vfx"),
                "target": _render_values(material),
                "attributes": dict(material.attributes)}
        if inputs_path:
            part["compositeInputs"] = materials[inputs_path].values()
        if material.dynamic:
            part["dynamic"] = material.dynamic
        prim.update(material=material_path, role=role)
        v = variants.setdefault(variant, {"primitives": [], "parts": []})
        v["primitives"].append(prim)
        v["parts"].append(part)
    return variants


# Camera of the items the pipeline poses, in glTF coordinates: looking along -front, up is up.
# Other items are framed by the engine from their shape (side view, longest axis across).
VIEWS = {
    "gloves": {"front": [0, 0, 1], "up": [0, 1, 0]},   # posed fingers up, facing +z
    "charm": {"front": [1, 0, 0], "up": [0, 1, 0]},    # modelled hanging from the origin along -y, facing +x
    "weapon_elite": {"front": [1, 0, 0], "up": [0, 1, 0]},  # posed barrels up
}


# Knives shown twice (both faces): their two sides differ the most.
MIRRORED_KNIVES = {"weapon_knife_karambit", "weapon_knife_widowmaker"}


def is_knife(weapon):
    return weapon.name.startswith("weapon_knife") or weapon.name == "weapon_bayonet"


def view_of(weapon):
    if is_knife(weapon):
        return {"front": [0, 0, 1], "up": [0, 1, 0]}  # posed by meshes.pose_knife
    return VIEWS.get(weapon.name) or VIEWS.get(weapon.kind)


def _knife_parts(pairs, mirror, dagger_pair=False):
    """Knives posed upright (meshes.pose_knife), per model variant; the Shadow Daggers side by side."""
    out = []
    for mesh in sorted({p["mesh"] for p, _ in pairs}):
        group = [(p, c) for p, c in pairs if p["mesh"] == mesh]
        if dagger_pair:
            posed = meshes.pose_dagger_pair([p for p, _ in group])
            out += [(piece, group[piece["source"]][1]) for piece in posed]
            continue
        # vertical, handle down (as the game reveals a new item); curved blades (Karambit, Talon):
        # their longest axis runs from the ring to the tip, so they need less turn
        angle = 70.0 if mirror else 90.0
        posed = meshes.pose_knife([p for p, _ in group], angle=angle, mirror=mirror, face=1.0 if mirror else -1.0)
        calls = [c for _, c in group]
        out += list(zip(posed, calls + calls if mirror else calls))
    return out


def _dual_pistols(pairs):
    """Dual Berettas: the holster is not shown in the game's inspect view; the guns are posed
    by meshes.pose_pair, separately for each model variant."""
    pairs = [(p, c) for p, c in pairs if "holster" not in c[1]]
    out = []
    for mesh in sorted({p["mesh"] for p, _ in pairs}):
        group = [(p, c) for p, c in pairs if p["mesh"] == mesh]
        for (_, call), halves in zip(group, meshes.pose_pair([p for p, _ in group])):
            out += [(h, call) for h in halves if len(h["indices"])]
    return out


def _glove_parts(pairs, materials, bones):
    """Gloves: the detailed (viewmodel) mesh, gloves only (no hand or arm), each glove stood up
    from its hand's bones (meshes.stand_gloves)."""
    names = {p["mesh"] for p, _ in pairs}
    mesh = "viewmodel" if "viewmodel" in names else sorted(names)[0]
    kept = [(p, c) for p, c in pairs if p["mesh"] == mesh and len(p["indices"])
            and materials[c[1]].attributes.get("composite_target") == "true"]
    # each triangle goes with the hand of its bones (a material can be drawn on both gloves)
    gloves, out = {"L": [], "R": []}, []
    for p, call in kept:
        tris = p["indices"].reshape(-1, 3)
        side_of = p["sides"][tris[:, 0]]
        for side in ("L", "R"):
            mine = tris[side_of == side]
            if len(mine):
                piece = {**p, **{k: p[k].copy() for k in ("positions", "normals", "tangents", "uvs")}, "indices": mine.reshape(-1)}
                gloves[side].append(piece)
                out.append((piece, call))
    meshes.stand_gloves(gloves, bones)
    return out


def materials_of(vpk, model):
    """Render materials of a model (from its draw calls)."""
    return sorted({m for _, m in draw_calls(vpk, model)})


def glb_path(work_dir, model):
    return os.path.join(work_dir, os.path.splitext(model)[0] + ".glb")
