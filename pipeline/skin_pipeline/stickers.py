"""Stickers and patches: what an inspect link's stickerId names, with the material the game
applies in a weapon's sticker slot.

Each sticker kit (items_game.txt sticker_kits) points to a material of the shader
csgo_weapon_sticker, whose values are those of the weapon shader's slot 0
(g_tSticker0, g_bHolographicSticker0...): the game copies them into the slot the sticker
goes to. Output:

    stickers/index.json       {id: [name, display name, kind]}
    stickers/<id>.json        {id, name, displayName, kind, material, values, card, place}
    stickers/tints.json       graffiti tints: {id: "#rrggbb"}

Kinds: sticker, patch (its csgo_character slot-0 texture as a sticker, "place" on its card),
graffiti (a texture, no material: tinted by the link's tintId). "card": what the game shows the
item on in its inspect view (a sticker's paper backing, a patch's card).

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


def patch_values(material):
    """A patch (csgo_character F_PATCHES, slot 0) as sticker values, and where it sits on its card."""
    v = material.values()
    values = {"g_tColor": {"texture": material.textures["g_tPatch0"]}, "g_bAutomaticPBRColorFitting": 0}
    offset = v.get("g_vPatch0Offset", [0, 0])
    place = {"offset": [offset[0], offset[1]], "scale": v.get("g_flPatch0Scale", 1) or 1, "rotation": v.get("g_flPatch0Rotation", 0)}
    return values, place


# The scratches every weapon's sticker block uses (csgo_weapon g_tStickerScratches): a sticker on
# its card is scraped with them too.
DEFAULT_SCRATCHES = "materials/default/stickers/sticker_default_scratches_psd_a9ad199b.vtex"


def card(material):
    """What the item shows itself on in the game's inspect view: the material's own color and normal
    (a sticker's paper backing, a patch's dark card), and the scratches its wear is scraped with."""
    out = {k: {"texture": material.textures[k]} for k in ("g_tColor", "g_tNormal") if k in material.textures}
    out["g_tStickerScratches"] = {"texture": DEFAULT_SCRATCHES}
    return out


def build(catalog, materials, ids=None, log=print):
    """{id: sticker json} for the given kit ids (default: all) whose material exists."""
    kits = [k for i, k in sorted(catalog.sticker_kits.items()) if ids is None or i in ids]
    out = {}
    for kit in kits:
        base = {"id": kit.index, "name": kit.name, "displayName": kit.display_name, "kind": kit.kind,
                "rarity": kit.rarity, "material": kit.material}
        if kit.kind == "graffiti":  # its texture, tinted (stickers/tints.json)
            out[kit.index] = {**base, "shader": "graffiti", "values": {"g_tColor": {"texture": kit.material},
                                                                        "g_bAutomaticPBRColorFitting": 0, "g_bPaperBacking": 0}}
            continue
        material = materials.get(kit.material)
        if material is None:
            continue
        if kit.kind == "patch" and "g_tPatch0" in material.textures:
            values, place = patch_values(material)
            out[kit.index] = {**base, "shader": material.shader.removesuffix(".vfx"), "values": values, "place": place,
                              "card": card(material)}
            continue
        out[kit.index] = {**base, "shader": material.shader.removesuffix(".vfx"), "values": slot_values(material),
                          "card": card(material)}
    missing = len(kits) - len(out)
    if missing:
        log(f"  {missing} sticker materials not found")
    return out


def write_tints(out_dir, tints):
    os.makedirs(os.path.join(out_dir, "stickers"), exist_ok=True)
    with open(os.path.join(out_dir, "stickers", "tints.json"), "w") as f:
        json.dump({str(k): v for k, v in sorted(tints.items())}, f, separators=(",", ":"))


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
