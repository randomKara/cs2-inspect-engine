"""Weapon models: meshes split into the HD and legacy variants, and the materials of each part."""

import os

import numpy as np
import re

from . import meshes, vrf
from .meshes import VERTEX_ARRAYS

# Values of the weapon's render material the engine uses. Everything else (stickers...) is dropped.
RENDER_TEXTURES = ("g_tColor", "g_tNormal", "g_tAmbientOcclusion", "g_tMetalness", "g_tRoughness", "g_tTintMask",
                   "g_tGlitterNormal", "g_tSelfIllumMask",
                   # csgo_weapon's detail texture (charms: an art placed by the pattern)
                   "g_tDetail",
                   # stickers (csgo_weapon F_STICKERS): where they may go and their wear, the scratches
                   "g_tStickerWepInputs", "g_tStickerScratches",
                   # csgo_vertexlitgeneric (cases, coins, pins): a decal over the color, on the second UVs
                   "g_tDecal")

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


# csgo_simple_liquid (the Butane Buddy charm) names its textures its own way: color (alpha: the
# solid printed parts, else glass), normal, and the mask of where the liquid can be.
LIQUID_TEXTURES = {"g_tColorA": "g_tColor", "g_tNormalA": "g_tNormal", "g_tLiquidMask": "g_tTintMask"}


def _render_values(material):
    values = material.values()
    if material.shader.startswith("csgo_simple_liquid"):
        values = {LIQUID_TEXTURES.get(k, k): v for k, v in values.items()}
    return {k: v for k, v in values.items() if not k.startswith("g_t") or k in RENDER_TEXTURES}


# The StatTrak counter: a separate model the game fixes at each weapon's "stattrak" attachment
# ("stattrak_legacy" on the CS:GO-era model); knives have their own, smaller one.
STATTRAK_MODEL = "weapons/models/shared/stattrak/stattrak_module.vmdl"
STATTRAK_KNIFE_MODEL = "weapons/models/shared/stattrak/stattrak_module_knife.vmdl"
_ATTACHMENT = re.compile(r'key = "(\w+)"\s*value =\s*\{\s*m_name = "\w+"\s*m_influenceNames =\s*\[\s*"(\w*)".*?'
                         r'm_vInfluenceRotations =\s*\[\s*\[([^\]]*)\].*?m_vInfluenceOffsets =\s*\[\s*\[([^\]]*)\]', re.S)


def attachments(vpk, model):
    """{name: (bone, offset (inches), rotation (x, y, z, w))} of a model's attachments."""
    text = vrf.resource_blocks(vpk, model + "_c")
    numbers = lambda t: [float(x) for x in t.replace(",", " ").split()]
    return {m.group(1): (m.group(2), numbers(m.group(4)), numbers(m.group(3))) for m in _ATTACHMENT.finditer(text)}


# A liquid (csgo_simple_liquid) reads the up vector of a "liquid_surface" bone that the model's
# cloth simulation (PHYS block, m_pFeModel) swings: a node hanging under it on a rod. See
# docs/cloth.md.
_FE_LIST = lambda name: re.compile(name + r" =\s*\[(.*?)\n\t\t\]", re.S)


def liquid_pendulum(vpk, model):
    """{"anchor" (glTF metres), "length" (inches), "gravity" (in/s²), "hold" (glTF metres)} of the
    pendulum that swings a model's liquid_surface bone, or None. hold: the centre of the cloth's
    static nodes, where the game moves it from (a charm's ring)."""
    text = vrf.resource_blocks(vpk, model + "_c")
    fe = text[text.find("m_pFeModel"):]
    names = re.findall(r'"([^"]*)"', _FE_LIST("m_CtrlName").search(fe).group(1)) if "m_CtrlName" in fe else []
    if "liquid_surface" not in names:
        return None
    node = names.index("liquid_surface")
    rods = [tuple(int(n) for n in m.group(1).split(",")) + (float(m.group(2)),)
            for m in re.finditer(r"nNode = \[ (\d+, \d+) \]\s*flMaxDist = ([-\d.]+)", _FE_LIST("m_Rods").search(fe).group(1))]
    end, length = next((b if a == node else a, d) for a, b, d in rods if node in (a, b))
    gravity = [float(g) for g in re.findall(r"flGravity = ([-\d.]+)", _FE_LIST("m_NodeIntegrator").search(fe).group(1))]
    poses = re.findall(r"\[\s*([-\d.]+), ([-\d.]+), ([-\d.]+), [-\d.]+,", _FE_LIST("m_InitPose").search(fe).group(1))
    statics = int(re.search(r"m_nStaticNodes = (\d+)", fe).group(1))
    to_gltf = lambda p: [round(float(v), 6) for v in meshes.SOURCE_TO_GLTF @ np.asarray(p) * meshes.INCH]
    points = np.array([[float(v) for v in pose] for pose in poses])  # Source inches
    return {"anchor": to_gltf(points[node]), "length": length, "gravity": gravity[end],
            "hold": to_gltf(points[:statics].mean(axis=0)) if statics else to_gltf(points[node])}


def stattrak_module(vpk, weapon, skeleton_glb, module_glbs, pairs):
    """The StatTrak module's primitives placed at the weapon's attachments, one copy per model
    variant: (primitive, call) pairs with role "stattrak". Empty when the weapon has none."""
    found = attachments(vpk, weapon.model)
    model = STATTRAK_KNIFE_MODEL if is_knife(weapon) else STATTRAK_MODEL
    bones = meshes.node_worlds(skeleton_glb)
    out = []
    for mesh in sorted({p["mesh"] for p, _ in pairs}):
        name = "stattrak_legacy" if "legacy" in mesh and "stattrak_legacy" in found else "stattrak"
        if name not in found or found[name][0] not in bones:
            continue
        bone, offset, rotation = found[name]
        calls = [(count, material, i) for count, material, i in model_info(vpk, model)[0]]
        prims = meshes.model_primitives(module_glbs[model])
        meshes.attach(prims, bones[bone], offset, rotation)
        for p, call in zip(prims, calls):
            p.update(mesh=mesh, bones=None, bone_names=[], stattrak=True)
            out.append((p, call))
    return out


_STICKER_SLOT = re.compile(r'\{\s*Index = (\d+)\s*Mesh = "(\w+)".*?Offset = \[ ([-\d.e]+), ([-\d.e]+) \]\s*Scale = ([-\d.e]+)'
                           r'\s*Rotation = ([-\d.e]+)', re.S)


def sticker_slots(vpk, model):
    """Sticker slots of a model, from its StickerMarkup keyvalues: {variant: [{slot, offset, scale,
    rotation}]}. What an inspect link's sticker slot means on each mesh: slots beyond the four
    default places (free placement) point to one of them, and only on some models (e.g. the
    MAC-10's slot 4 is its slot 1 place; the AK-47 has none). Checked in the game, 2026-11-08."""
    text = vrf.resource_blocks(vpk, model + "_c")
    start = text.find("StickerMarkup =", text.find("m_keyValueText"))
    if start < 0:
        return {}
    out = {}
    for index, mesh, x, y, scale, rotation in _STICKER_SLOT.findall(text[start:]):
        variant = "legacy" if "legacy" in mesh else "hd"
        out.setdefault(variant, []).append({"slot": int(index), "offset": [float(x), float(y)],
                                            "scale": float(scale), "rotation": float(rotation)})
    return out


def weapon_bone(weapon, skeleton_glb):
    """The glTF world matrix (row-major) of the model's "weapon" bone, which the game merges with
    a character's "wpn" bone when the weapon is held; None for models the pipeline poses."""
    if weapon.kind != "weapon" or weapon.name in VIEWS or not skeleton_glb or not os.path.exists(skeleton_glb):
        return None  # knives: their "held" variant is as modelled
    bones = meshes.node_worlds(skeleton_glb)
    m = bones.get("weapon")
    return [round(float(x), 6) for x in np.asarray(m).reshape(-1)] if m is not None else None


def keychain_frames(vpk, weapon, skeleton_glb, variants):
    """Where a charm hangs on each model variant: {variant: {"bone": 4x4 glTF world matrix of the
    attachment's bone (row-major), "offset": inches, "rotation": quaternion}} from the model's
    "keychain" attachment ("keychain_legacy" on the CS:GO-era mesh). An inspect link's keychain
    offsets, when set, replace "offset" (same frame: the bone's, Source axes, inches; measured in
    the game 2026-11-08). Empty for items without the attachment or posed by the pipeline."""
    if weapon.kind != "weapon" or is_knife(weapon) or weapon.name in VIEWS or not skeleton_glb or not os.path.exists(skeleton_glb):
        return {}
    found = attachments(vpk, weapon.model)
    bones = meshes.node_worlds(skeleton_glb)
    out = {}
    for variant in variants:
        name = "keychain_legacy" if variant == "legacy" and "keychain_legacy" in found else "keychain"
        if name in found and found[name][0] in bones:
            bone, offset, rotation = found[name]
            out[variant] = {"bone": [round(float(x), 6) for x in np.asarray(bones[bone]).reshape(-1)],
                            "offset": offset, "rotation": rotation}
    return out


def build_variants(vpk, weapon, glb_path, materials, skeleton_glb=None, module_glbs=None):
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
    skin = None
    held_gloves = []
    if weapon.kind == "gloves":
        # worn (first-person inspects): the viewmodel gloves as modelled, skinned to the arms' bones,
        # with their own forearm (bare_arms material): the game then hides the agent's arms and hands
        # (body group "firstperson_hide_default_gloves": its sleeves only)
        names, inverse_bind, per_prim = meshes.skin_arrays(glb_path)
        if len(per_prim) == len(prims):
            for p, sp, call in zip(prims, per_prim, calls):
                worn = materials[call[1]].attributes.get("composite_target") == "true" or "/bare_arms/" in call[1]
                if sp is not None and p["mesh"] == "viewmodel" and worn:
                    held_gloves.append(({**p, **{k: p[k].copy() for k in VERTEX_ARRAYS}, "joints": sp[0], "weights": sp[1],
                                         "held": True}, call))
            skin = {"bones": names, "inverseBind": inverse_bind} if held_gloves else None
        # hands open, thumbs apart: the model's "tools_preview_pose" (its "icon_pose" keeps the thumbs
        # up against the index fingers; chosen by the user against product shots, 2026-11-11)
        bones = meshes.pose(glb_path, prims, "tools_preview_pose")
    for prim, (_, _, mesh_index) in zip(prims, calls):
        prim["bone_names"] = skeletons[mesh_index] if mesh_index < len(skeletons) else []
    if weapon.kind == "weapon" and skeleton_glb and os.path.exists(skeleton_glb):
        # the model's own bones (bolt, magazine, a butterfly knife's handles): inspect animations move them
        names, inverse_bind, per_prim = meshes.skin_arrays(skeleton_glb)
        if len(per_prim) == len(prims) and all(sp is None or len(sp[0]) == len(p["positions"]) for sp, p in zip(per_prim, prims)):
            for p, sp in zip(prims, per_prim):
                if sp is not None:
                    p["joints"], p["weights"] = sp
            skin = {"bones": names, "inverseBind": inverse_bind}
    if weapon.kind == "weapon":
        meshes.drop_stray_ammo(prims)
    pairs = list(zip(prims, calls))
    if weapon.kind == "weapon" and skeleton_glb and module_glbs:
        pairs += stattrak_module(vpk, weapon, skeleton_glb, module_glbs, pairs)
    if weapon.kind == "gloves":
        pairs = _glove_parts(pairs, materials, bones) + held_gloves
    if weapon.name == "weapon_elite":
        for p, _ in pairs:
            p["joints"] = p["weights"] = None
        pairs = _dual_pistols(pairs)
    held = []
    if is_knife(weapon):
        # as modelled (in the hand): variant "held", for the equipped view and first-person inspects
        source = "legacy" if all("legacy" in p["mesh"] for p, _ in pairs) else "hd"  # some knives only have a legacy mesh
        held = [({**p, **{k: p[k].copy() for k in VERTEX_ARRAYS}, "held": True}, c) for p, c in pairs
                if ("legacy" in p["mesh"]) == (source == "legacy")]
        for p, _ in pairs:  # posed for the inspect view: no longer in their bind pose
            p["joints"] = p["weights"] = None
        pairs = _knife_parts(pairs, mirror=weapon.name in MIRRORED_KNIVES, dagger_pair=weapon.name == "weapon_knife_push")
    pairs = pairs + held

    variants = {}
    for prim, (_, material_path, _) in pairs:
        if not len(prim["indices"]):  # emptied (e.g. spare ammunition removed)
            continue
        variant = "held" if prim.get("held") else "legacy" if "legacy" in prim["mesh"] else "hd"
        material = materials[material_path]
        inputs_path = material.attributes.get("composite_inputs")
        inputs_path = inputs_path if isinstance(inputs_path, str) and inputs_path != "none" else None
        painted = bool(inputs_path) or material.attributes.get("composite_target") == "true"
        role = "paint" if painted else ("sticker_gaps" if "sticker_gaps" in material_path else "plain")
        if prim.get("stattrak"):  # shown only on StatTrak items; the display shows the counter
            role = "stattrak"
        part = {"material": material_path, "role": role, "shader": material.shader.removesuffix(".vfx"),
                "target": _render_values(material),
                "attributes": dict(material.attributes)}
        if inputs_path:
            part["compositeInputs"] = materials[inputs_path].values()
        if material.dynamic:
            part["dynamic"] = material.dynamic
        if role == "stattrak":  # which way the counter faces (knives: engraved on one face of the blade)
            n = prim["normals"][np.unique(prim["indices"])].mean(axis=0)
            part["facing"] = [round(float(x), 3) for x in n / max(float(np.linalg.norm(n)), 1e-9)]
        prim.update(material=material_path, role=role,
                    sticker_uv=bool(material.features.get("F_STICKERS") or material.features.get("F_DECAL_TEXTURE")))
        if prim.get("joints") is not None:
            part["skinned"] = True
        v = variants.setdefault(variant, {"primitives": [], "parts": []})
        v["primitives"].append(prim)
        v["parts"].append(part)
    if skin:
        variants["_skin"] = skin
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
                piece = {**p, **{k: p[k].copy() for k in VERTEX_ARRAYS}, "indices": mine.reshape(-1)}
                gloves[side].append(piece)
                out.append((piece, call))
    meshes.stand_gloves(gloves, bones)
    return out


def materials_of(vpk, model):
    """Render materials of a model (from its draw calls)."""
    return sorted({m for _, m in draw_calls(vpk, model)})


def glb_path(work_dir, model):
    return os.path.join(work_dir, os.path.splitext(model)[0] + ".glb")
