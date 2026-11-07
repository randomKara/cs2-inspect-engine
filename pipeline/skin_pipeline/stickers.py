"""Stickers and patches: what an inspect link's stickerId names, with the material the game
applies in a weapon's sticker slot.

Each sticker kit (items_game.txt sticker_kits) points to a material of the shader
csgo_weapon_sticker, whose values are those of the weapon shader's slot 0
(g_tSticker0, g_bHolographicSticker0...): the game copies them into the slot the sticker
goes to. Output:

    stickers/index.json       {id: [name, display name, kind]}
    stickers/<id>.json        {id, name, displayName, kind, material, values}

values: the slot-0 parameters with "Sticker0" removed from their names (g_bHolographic,
g_vWearBias...; g_tSticker0 becomes g_tColor), textures as {"texture": path} references.
"""

import json
import os

# Textures of a sticker slot the renderer reads.
TEXTURES = ("g_tSticker0", "g_tNormalRoughnessSticker0", "g_tSfxMaskSticker0", "g_tHoloSpectrumSticker0",
            "g_tGlitterNormalSticker0")


def slot_values(material):
    """The slot-0 values of a sticker material, without the slot number in their names."""
    out = {}
    for name, value in material.values().items():
        if "Sticker0" not in name or (name.startswith("g_t") and name not in TEXTURES):
            continue
        out["g_tColor" if name == "g_tSticker0" else name.replace("Sticker0", "")] = value
    return out


def build(catalog, materials, ids=None, log=print):
    """{id: sticker json} for the given kit ids (default: all) whose material exists."""
    kits = [k for i, k in sorted(catalog.sticker_kits.items()) if ids is None or i in ids]
    out = {}
    for kit in kits:
        material = materials.get(kit.material)
        if material is None:
            continue
        out[kit.index] = {
            "id": kit.index, "name": kit.name, "displayName": kit.display_name, "kind": kit.kind,
            "rarity": kit.rarity, "material": kit.material, "shader": material.shader.removesuffix(".vfx"),
            "values": slot_values(material),
        }
    missing = len(kits) - len(out)
    if missing:
        log(f"  {missing} sticker materials not found")
    return out


def write(out_dir, stickers):
    """stickers/<id>.json and stickers/index.json (merged with an existing index)."""
    folder = os.path.join(out_dir, "stickers")
    os.makedirs(folder, exist_ok=True)
    for sid, data in stickers.items():
        with open(os.path.join(folder, f"{sid}.json"), "w") as f:
            json.dump(data, f, separators=(",", ":"))
    path = os.path.join(folder, "index.json")
    index = json.load(open(path)) if os.path.exists(path) else {}
    index.update({str(sid): [d["name"], d["displayName"], d["kind"]] for sid, d in stickers.items()})
    with open(path, "w") as f:
        json.dump(dict(sorted(index.items(), key=lambda kv: int(kv[0]))), f, separators=(",", ":"))
