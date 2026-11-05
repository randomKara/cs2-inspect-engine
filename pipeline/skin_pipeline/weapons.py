"""Weapon models: meshes split into the HD and legacy variants, and the materials of each part."""

import os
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
    for prim, (_, _, mesh_index) in zip(prims, calls):
        prim["bone_names"] = skeletons[mesh_index] if mesh_index < len(skeletons) else []
    if weapon.kind == "weapon":
        meshes.drop_stray_ammo(prims)
    pairs = list(zip(prims, calls))
    if weapon.kind == "gloves":
        pairs = _glove_parts(pairs, materials)
    if weapon.name == "weapon_elite":
        pairs = _dual_pistols(pairs)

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


def view_of(weapon):
    return VIEWS.get(weapon.name) or VIEWS.get(weapon.kind)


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


def _glove_parts(pairs, materials):
    """Gloves: the detailed (viewmodel) mesh, both gloves plus the bare hands (fingerless gloves
    show the fingers), posed as in the game's inspect view (meshes.pack_hands).
    """
    names = {p["mesh"] for p, _ in pairs}
    mesh = "viewmodel" if "viewmodel" in names else sorted(names)[0]
    pairs = [(p, c) for p, c in pairs if p["mesh"] == mesh]
    # Primitives can span both hands (one material for both arms, a strap of the right glove
    # drawn on the left one): split them by side, then pose each hand with all its pieces.
    pieces = [(piece, c) for p, c in pairs for piece in meshes.split_by_side(p)]
    pieces = [(p, c) for p, c in pieces if len(p["indices"])]
    is_glove = lambda c: materials[c[1]].attributes.get("composite_target") == "true"
    hands = [{"gloves": [p for p, c in pieces if p["side"] == side and is_glove(c)],
              "others": [p for p, c in pieces if p["side"] == side and not is_glove(c)], "side": side}
             for side in (-1.0, 1.0)]
    meshes.pack_hands([h for h in hands if h["gloves"]])
    return [(p, c) for p, c in pieces if len(p["indices"])]


def materials_of(vpk, model):
    """Render materials of a model (from its draw calls)."""
    return sorted({m for _, m in draw_calls(vpk, model)})


def glb_path(work_dir, model):
    return os.path.join(work_dir, os.path.splitext(model)[0] + ".glb")
