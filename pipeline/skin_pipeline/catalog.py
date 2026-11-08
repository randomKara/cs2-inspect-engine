"""Weapons, paint kits and which paint exists on which weapon, read from items_game.txt."""

import json
import os
import re
from dataclasses import dataclass, field

from . import keyvalues


@dataclass
class Weapon:
    """An item with a 3D model: a weapon or knife, a pair of gloves or a charm (kind)."""
    defindex: int
    name: str                 # weapon_ak47
    display_name: str         # AK-47
    model: str                # weapons/models/ak47/weapon_rif_ak47.vmdl
    uv_scale: float           # paint_data UVScale (g_flUvScale1 of the legacy composite inputs)
    weapon_length: float      # paint_data WeaponLength
    camera_angles: list = None   # inventory icon camera (pitch, yaw, roll), degrees
    camera_offset: list = None   # inventory icon camera offset
    kind: str = "weapon"         # "weapon" | "gloves" | "charm" | "case" | "collectible" | "musickit" | "agent"
    charm_id: int = None         # charms: keychain definition index (inspect links: keychains[0].stickerId)
    material: str = None         # charms: material replacing the model's own (workshop charms)
    music_index: int = None      # music kits: their index (inspect links: musicIndex; defindex 1314)


@dataclass
class PaintKit:
    index: int
    name: str                 # aq_oiled
    display_name: str         # Case Hardened
    legacy_model: bool        # use_legacy_model: painted on the CS:GO-era mesh
    wear_min: float
    wear_max: float
    rarity: str = ""
    weapons: list = field(default_factory=list)


@dataclass
class StickerKit:
    """A sticker or a patch (items_game sticker_kits): what an inspect link's stickerId names."""
    index: int
    name: str                 # cologne2014_cloud9_holo
    display_name: str         # Cloud9 (Holo) | Cologne 2014
    material: str             # stickers/cologne2014/cloud9_holo.vmat (patches: patches/...)
    kind: str = "sticker"     # "sticker" | "patch" | "graffiti"
    rarity: str = ""


# Keys like "[aq_oiled]weapon_ak47" or "[sporty_light_blue]sporty_gloves" in item sets and loot
# lists say a paint exists on an item.
_PAIR = re.compile(r"^\[([^\]]+)\]([a-z0-9_]+)$")


# Glove paints are not listed with their gloves in items_game.txt (the glove cases' loot lists
# live elsewhere); their name starts with the glove type. Longest prefix first.
_GLOVE_PREFIXES = [
    ("bloodhound_hydra_", "studded_hydra_gloves"),
    ("bloodhound_", "studded_bloodhound_gloves"),
    ("operation10_", "studded_brokenfang_gloves"),
    ("handwrap_", "leather_handwraps"),
    ("motorcycle_", "motorcycle_gloves"),
    ("specialist_", "specialist_gloves"),
    ("slick_", "slick_gloves"),
    ("sporty_", "sporty_gloves"),
]


# Every charm is the item "keychain" (defindex 1355); the charm itself is in the keychain slot.
CHARM_DEFINDEX = 1355
MUSIC_KIT_DEFINDEX = 1314


def _number_list(text):
    return [float(v) for v in text.split()] if text else None


class Catalog:
    def __init__(self, items_game_path, english_path, model_exists=None):
        self.game = keyvalues.load(items_game_path)["items_game"]
        tokens = keyvalues.load(english_path)
        tokens = next(iter(tokens.values()))["Tokens"]
        self.tokens = {k.lower(): v for k, v in tokens.items()}
        self.weapons = self._read_weapons()
        self.weapons.update(self._read_charms())
        if model_exists:
            self.weapons.update(self._read_display_items(model_exists))
        self.paint_kits = self._read_paint_kits()
        self.sticker_kits = self._read_sticker_kits()
        # graffiti tints: id -> sRGB hex (inspect links: stickers[0].tintId)
        self.graffiti_tints = {int(t["id"]): t["hex_color"] for t in self.game.get("graffiti_tints", {}).values()
                               if isinstance(t, dict) and "id" in t}
        self._link_pairs()

    def text(self, token):
        """Localized English string of a '#Token' (falls back to the token itself)."""
        return self.tokens.get(token.lstrip("#").lower(), token)

    def _resolved(self, entry):
        """An item merged with its prefab chain (an item's own keys win)."""
        merged = {}
        chain = [entry]
        prefab = entry.get("prefab")
        while prefab:
            # "prefab" can list several space-separated prefabs; the first one carries the weapon data.
            parent = self.game["prefabs"].get(prefab.split()[0])
            if not parent:
                break
            chain.append(parent)
            prefab = parent.get("prefab")
        for part in reversed(chain):
            for k, v in part.items():
                if isinstance(v, dict) and isinstance(merged.get(k), dict):
                    merged[k] = {**merged[k], **v}
                else:
                    merged[k] = v
        return merged

    def _prefab_chain(self, entry):
        names, prefab = [], entry.get("prefab")
        while prefab:
            names.extend(prefab.split())
            prefab = self.game["prefabs"].get(prefab.split()[0], {}).get("prefab")
        return names

    def _read_weapons(self):
        weapons = {}
        for defindex, entry in self.game["items"].items():
            if not defindex.isdigit():
                continue
            if "hands_paintable" in self._prefab_chain(entry):
                item = self._resolved(entry)
                weapons[entry["name"]] = Weapon(
                    defindex=int(defindex), name=entry["name"],
                    display_name=self.text(item.get("item_name", entry["name"])),
                    model=item["model_player"], uv_scale=1.0, weapon_length=36.0, kind="gloves")
                continue
            if not entry.get("name", "").startswith("weapon_"):
                continue
            item = self._resolved(entry)
            paint = item.get("paint_data", {}).get("PaintableMaterial0")
            paintable = item.get("capabilities", {}).get("paintable") == "1"
            if (not paint and not paintable) or "model_player" not in item:
                continue
            paint = paint or {}  # e.g. the Zeus x27: paintable, no paint_data (default scale and length)
            image = item.get("inventory_image_data", {})
            weapons[entry["name"]] = Weapon(
                defindex=int(defindex),
                name=entry["name"],
                display_name=self.text(item.get("item_name", entry["name"])),
                model=item["model_player"],
                uv_scale=float(paint.get("UVScale", 1)),
                weapon_length=float(paint.get("WeaponLength", 36)),
                camera_angles=_number_list(image.get("camera_angles")),
                camera_offset=_number_list(image.get("camera_offset")),
            )
        return weapons

    def _read_charms(self):
        """Charms (keychain_definitions). Highlight reels take the model of their "base" charm."""
        definitions = self.game.get("keychain_definitions", {})
        by_name = {d["name"]: d for d in definitions.values() if "name" in d}
        charms = {}
        for index, entry in definitions.items():
            if not index.isdigit() or "name" not in entry:
                continue
            merged = {**by_name.get(entry.get("base"), {}), **entry}
            model = merged.get("pedestal_display_model")
            if not model:
                continue
            charms[entry["name"]] = Weapon(
                defindex=CHARM_DEFINDEX, name=entry["name"],
                display_name=self.text(merged.get("loc_name", entry["name"])),
                model=model, uv_scale=1.0, weapon_length=36.0, kind="charm",
                charm_id=int(index), material=merged.get("keychain_material") if merged.get("keychain_material") not in (None, "", "none") else None)
        return charms

    def _read_display_items(self, model_exists):
        """Items the game shows as a model of their own in its inspect view: cases (model_player),
        coins, pins, trophies (their "pedestal display model", else the model named like their
        inventory image), music kits (music_definitions) and agents (model_player under agents/).
        Named item_<defindex> (musickit_<index> for music kits)."""
        out = {}
        for defindex, entry in self.game["items"].items():
            if not defindex.isdigit() or entry.get("name", "").startswith("weapon_"):
                continue
            item = self._resolved(entry)
            if "hands_paintable" in self._prefab_chain(entry):
                continue
            player = item.get("model_player", "")
            pedestal = item.get("attributes", {}).get("pedestal display model")
            pedestal = pedestal.get("value") if isinstance(pedestal, dict) else pedestal
            image = item.get("image_inventory", "")
            guess = f"models/inventory_items/{image.split('/')[-1]}.vmdl" if image else None
            if player.startswith("agents/models/"):
                if "customplayertradable" not in self._prefab_chain(entry):
                    continue  # the map-based defaults: not items anyone owns
                model, kind = player, "agent"
            elif player.startswith("models/props/crates/"):
                model, kind = player, "case"
            elif pedestal and model_exists(pedestal):
                model, kind = pedestal, "collectible"
            elif guess and model_exists(guess):
                model, kind = guess, "collectible"
            else:
                continue
            name = f"item_{defindex}"
            out[name] = Weapon(defindex=int(defindex), name=name, display_name=self.text(item.get("item_name", entry.get("name", name))),
                               model=model, uv_scale=1.0, weapon_length=36.0, kind=kind)
        for index, entry in self.game.get("music_definitions", {}).items():
            model = entry.get("pedestal_display_model") if index.isdigit() else None
            if model and model_exists(model):
                name = f"musickit_{index}"
                out[name] = Weapon(defindex=MUSIC_KIT_DEFINDEX, name=name, display_name=self.text(entry.get("loc_name", name)),
                                   model=model, uv_scale=1.0, weapon_length=36.0, kind="musickit", music_index=int(index))
        return out

    def thumbnails(self, names, paints_of, image_exists):
        """The game's inventory images of items, for menus: {key: texture}. Keys: an item's name
        (weapons and gloves: their vanilla image; charms, cases, coins, music kits, agents: their
        own) and "<weapon>/<paint>" for a weapon or gloves with a finish (the game's
        default_generated "light" image, the one it shows for low wear). `paints_of(name)`: the
        finishes built for that weapon."""
        out = {}
        charms = {int(i): d for i, d in self.game.get("keychain_definitions", {}).items() if i.isdigit()}
        music = {int(i): d for i, d in self.game.get("music_definitions", {}).items() if i.isdigit()}

        def add(key, image):
            texture = f"panorama/images/{image}_png.vtex" if image else None
            if texture and image_exists(texture):
                out[key] = texture

        for name in names:
            w = self.weapons.get(name)
            if not w:
                continue
            if w.kind in ("weapon", "gloves"):
                add(name, f"econ/weapons/base_weapons/{name}")
                for paint in paints_of(name):
                    add(f"{name}/{paint}", f"econ/default_generated/{name}_{paint}_light")
            elif w.kind == "charm":
                add(name, charms.get(w.charm_id, {}).get("image_inventory"))
            elif w.kind == "musickit":
                add(name, music.get(w.music_index, {}).get("image_inventory"))
            else:
                entry = self.game["items"].get(str(w.defindex))
                add(name, self._resolved(entry).get("image_inventory") if entry else None)
        return out

    def icon_items(self, drawn, image_exists):
        """Items the engine has no model for (keys, passes, capsules, souvenir packages, tools...):
        {defindex: (display name, inventory image texture)}. The game shows most of them as their
        inventory image too. `drawn`: defindexes already drawn otherwise."""
        out = {}
        for defindex, entry in self.game["items"].items():
            if not defindex.isdigit() or int(defindex) in drawn:
                continue
            item = self._resolved(entry)
            image = item.get("image_inventory")
            texture = f"panorama/images/{image}_png.vtex" if image else None  # image: "econ/..."
            if texture and image_exists(texture):
                out[int(defindex)] = (self.text(item.get("item_name", entry.get("name", defindex))), texture)
        return out

    def _read_paint_kits(self):
        rarity = self.game.get("paint_kits_rarity", {})
        kits = {}
        for index, entry in self.game["paint_kits"].items():
            if not index.isdigit() or int(index) == 0 or "name" not in entry:
                continue
            kits[entry["name"]] = PaintKit(
                index=int(index),
                name=entry["name"],
                display_name=self.text(entry.get("description_tag", entry["name"])),
                legacy_model=entry.get("use_legacy_model") == "1",
                wear_min=float(entry.get("wear_remap_min", 0.06)),
                wear_max=float(entry.get("wear_remap_max", 0.8)),
                rarity=rarity.get(entry["name"], ""),
            )
        return kits

    def _read_sticker_kits(self):
        kits = {}
        for index, entry in self.game.get("sticker_kits", {}).items():
            if not index.isdigit() or int(index) == 0:
                continue
            if entry.get("sticker_material") and entry.get("name", "").startswith("spray_"):
                # graffiti: a texture of its own, no material (sprayed by the game, tinted)
                material, kind = f"materials/decals/sprays/{entry['sticker_material']}.vtex", "graffiti"
            elif entry.get("sticker_material"):
                material, kind = f"stickers/{entry['sticker_material']}.vmat", "sticker"
            elif entry.get("patch_material"):
                material, kind = f"patches/{entry['patch_material']}.vmat", "patch"
            else:
                continue
            kits[int(index)] = StickerKit(
                index=int(index), name=entry.get("name", index),
                display_name=self.text(entry.get("item_name", entry.get("name", index))),
                material=material.lower(), kind=kind, rarity=entry.get("item_rarity", ""))
        return kits

    def _link_pairs(self):
        def walk(node):
            for key, value in node.items():
                m = _PAIR.match(key)
                if m:
                    yield m.group(1), m.group(2)
                if isinstance(value, dict):
                    yield from walk(value)

        pairs = set()
        for section in ("item_sets", "client_loot_lists", "revolving_loot_lists"):
            pairs.update(walk(self.game.get(section, {})))
        for kit in self.paint_kits.values():
            if kit.index >= 10000:  # glove paints
                glove = next((g for prefix, g in _GLOVE_PREFIXES if kit.name.startswith(prefix)), None)
                if glove:
                    pairs.add((kit.name, glove))
        # finishes the market knows (knives are absent from items_game.txt): pipeline/data/market_pairs.json
        market = os.path.join(os.path.dirname(__file__), "..", "data", "market_pairs.json")
        if os.path.exists(market):
            weapon_by_def = {w.defindex: w.name for w in self.weapons.values() if w.kind != "charm"}
            kit_by_index = {k.index: k.name for k in self.paint_kits.values()}
            for defindex, index in json.load(open(market))["pairs"]:
                if defindex in weapon_by_def and index in kit_by_index:
                    pairs.add((kit_by_index[index], weapon_by_def[defindex]))
        for paint, weapon in sorted(pairs):
            if paint in self.paint_kits and weapon in self.weapons:
                self.paint_kits[paint].weapons.append(weapon)
