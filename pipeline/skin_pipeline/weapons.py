"""Weapon models: meshes split into the HD and legacy variants, and the materials of each part."""

import os
import re

from . import meshes, vrf

# Values of the weapon's render material the engine uses. Everything else (stickers...) is dropped.
RENDER_TEXTURES = ("g_tColor", "g_tNormal", "g_tAmbientOcclusion", "g_tMetalness", "g_tRoughness")

_DRAW = re.compile(r"m_nIndexCount = (\d+)|m_material = resource:\"([^\"]+)\"")


def draw_calls(vpk, model):
    """[(index_count, material)] of every draw call of a model, in mesh order (the .glb primitive order)."""
    text = vrf.resource_blocks(vpk, model + "_c")
    calls, count = [], None
    for m in _DRAW.finditer(text):
        if m.group(1):
            count = int(m.group(1))
        elif count is not None:
            calls.append((count, m.group(2)))
            count = None
    return calls


def _render_values(material):
    values = material.values()
    return {k: v for k, v in values.items() if not k.startswith("g_t") or k in RENDER_TEXTURES}


def build_variants(vpk, weapon, glb_path, materials):
    """Splits a weapon model into variants ('hd', 'legacy') of parts.

    materials: dict .vmat -> Material, holding every render and composite-inputs material.
    Returns {variant: {"primitives": [...arrays + material + role], "parts": [...]}}.
    """
    calls = draw_calls(vpk, weapon.model)
    prims = meshes.model_primitives(glb_path)
    if [len(p["indices"]) for p in prims] != [c for c, _ in calls]:
        raise ValueError(f"{weapon.name}: draw calls do not match the exported meshes")

    variants = {}
    for prim, (_, material_path) in zip(prims, calls):
        variant = "legacy" if "legacy" in prim["mesh"] else "hd"
        material = materials[material_path]
        inputs_path = material.attributes.get("composite_inputs")
        role = "paint" if inputs_path else ("sticker_gaps" if "sticker_gaps" in material_path else "plain")
        part = {"material": material_path, "role": role, "target": _render_values(material)}
        if inputs_path:
            part["compositeInputs"] = materials[inputs_path].values()
        prim.update(material=material_path, role=role)
        v = variants.setdefault(variant, {"primitives": [], "parts": []})
        v["primitives"].append(prim)
        v["parts"].append(part)
    return variants


def materials_of(vpk, model):
    """Render materials of a model (from its draw calls)."""
    return sorted({m for _, m in draw_calls(vpk, model)})


def glb_path(work_dir, model):
    return os.path.join(work_dir, os.path.splitext(model)[0] + ".glb")
