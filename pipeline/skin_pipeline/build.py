"""Builds the engine's asset folder from a CS2 install.

    assets/
      index.json            weapons and paints, with display names
      weapons/<name>.json   mesh and materials of each model variant
      stickers/<id>.json    sticker and patch materials (stickers.py)
      paints/<name>.json    paint recipe
      meshes/<hash>.glb     compact meshes
      textures/<hash>-<size>.webp
      shaders/              composite shaders (see `shaders` step)

All game paths in the output are kept for reference; every texture reference also carries
the URL of its WebP file. See docs/data-format.md.
"""

import glob
import hashlib
import json
import os
import shutil
import time

from . import agents, inspects, materials, meshes, stickers, vrf, weapons
from .catalog import Catalog
from .paints import PaintReader
from .textures import TextureStore

FORMAT_VERSION = 1


class Build:
    def __init__(self, game_dir, work_dir, out_dir, max_texture=2048, log=print):
        self.vpk = os.path.join(game_dir, "game/csgo/pak01_dir.vpk")
        self.work = work_dir
        self.raw = os.path.join(work_dir, "raw")
        self.out = out_dir
        self.log = log
        self.textures = TextureStore(self.vpk, work_dir, out_dir, max_size=max_texture)
        self.materials = {}

    # -- extraction -------------------------------------------------------------------------

    def extract_text(self):
        """items_game, English strings and every paint composite material (small text files)."""
        if not os.path.exists(os.path.join(self.raw, "scripts/items/items_game.txt")):
            self.log("extracting items_game.txt and English strings")
            vrf.extract(self.vpk, self.raw, ["scripts/items/items_game.txt", "resource/csgo_english.txt"], decompile=False)
        if not glob.glob(os.path.join(self.raw, "gloves/paints/*.vcompmat")):
            self.log("extracting paint composite materials")
            vrf.extract(self.vpk, self.raw, ["weapons/paints/", "gloves/paints/"], extensions=["vcompmat_c"])

    def load_materials(self, paths, strict=True):
        todo = [p for p in set(paths) if p not in self.materials]
        if todo:
            self.materials.update(materials.read_compiled(self.vpk, todo))
        missing = [p for p in todo if p not in self.materials]
        if missing and strict:
            raise FileNotFoundError(f"materials not found in the VPK: {missing[:5]}")
        if missing:
            self.log(f"  {len(missing)} materials not found, e.g. {missing[0]}")

    # -- paints -----------------------------------------------------------------------------

    def paint_files(self):
        """paint name (lower case: items_game.txt and file names differ in case) -> .vcompmat resource path."""
        out = {}
        found = glob.glob(os.path.join(self.raw, "weapons/paints/**/*.vcompmat"), recursive=True)
        found += glob.glob(os.path.join(self.raw, "gloves/paints/**/*.vcompmat"), recursive=True)
        for path in found:
            name = os.path.basename(path)[:-len(".vcompmat")]
            if not name.startswith("_"):
                out[name.lower()] = os.path.relpath(path, self.raw)
        return out

    def _composite_shader(self, recipe):
        """The composite shader of a paint: the shader of the material its first pass starts from."""
        first = next(m for m in recipe["mutators"] if m["op"] == "generate")
        material = recipe["containers"][first["from"]].get("material")
        return self.materials[material].shader.removesuffix(".vfx") if material else "csgo_customweapon"

    def build_paints(self, catalog, names):
        reader = PaintReader(self.raw, lambda p: self.materials[p])
        files = self.paint_files()
        kits = [catalog.paint_kits[n] for n in names if n.lower() in files]
        self.load_materials([m for k in kits for m in reader.specific_materials(files[k.name.lower()])], strict=False)
        out = {}
        for kit in kits:
            try:
                recipe = reader.recipe(files[kit.name.lower()])
            except (ValueError, KeyError) as e:
                self.log(f"  paint {kit.name} skipped: {e}")
                continue
            out[kit.name] = {
                "name": kit.name, "index": kit.index, "displayName": kit.display_name,
                "legacyModel": kit.legacy_model, "wear": [kit.wear_min, kit.wear_max],
                "rarity": kit.rarity, "weapons": kit.weapons,
                "style": recipe["containers"]["paint"]["values"].get("F_PAINT_STYLE", 0),
                "compositeShader": self._composite_shader(recipe),
                "composite": files[kit.name.lower()], "recipe": recipe,
            }
        return out

    # -- weapons ----------------------------------------------------------------------------

    def build_weapons(self, catalog, names):
        # Every model plain (meshes), and with its skeleton and animations (gloves: their icon
        # pose; weapons and knives: the bone their StatTrak attachment hangs from); the StatTrak modules.
        plain = os.path.join(self.work, "models")
        animated = os.path.join(self.work, "models_animated")
        wanted = {catalog.weapons[n].model for n in names} | {weapons.STATTRAK_MODEL, weapons.STATTRAK_KNIFE_MODEL}
        for folder, models, anims in ((plain, wanted, False),
                                      (animated, {catalog.weapons[n].model for n in names if catalog.weapons[n].kind in ("gloves", "weapon")}, True)):
            todo = [m + "_c" for m in sorted(models) if not os.path.exists(weapons.glb_path(folder, m))]
            if todo:
                self.log(f"exporting {len(todo)} models{' with skeletons' if anims else ''}")
                vrf.export_glb(self.vpk, todo, folder, animations=anims)
        module_glbs = {m: weapons.glb_path(plain, m) for m in (weapons.STATTRAK_MODEL, weapons.STATTRAK_KNIFE_MODEL)}
        render = {n: weapons.materials_of(self.vpk, catalog.weapons[n].model) + [catalog.weapons[n].material or ""]
                  for n in names}
        render["(stattrak)"] = [m for model in module_glbs for m in weapons.materials_of(self.vpk, model)]
        render = {n: [m for m in ms if m] for n, ms in render.items()}
        self.load_materials([m for ms in render.values() for m in ms], strict=False)
        self.load_materials([self.materials[m].attributes["composite_inputs"] for ms in render.values() for m in ms
                             if m in self.materials and isinstance(self.materials[m].attributes.get("composite_inputs"), str)],
                            strict=False)
        os.makedirs(os.path.join(self.out, "meshes"), exist_ok=True)
        out = {}
        for name in names:
            w = catalog.weapons[name]
            glb = weapons.glb_path(animated if w.kind == "gloves" else plain, w.model)
            try:
                variants = weapons.build_variants(self.vpk, w, glb, self.materials,
                                                  skeleton_glb=weapons.glb_path(animated, w.model), module_glbs=module_glbs)
            except (ValueError, KeyError, FileNotFoundError) as e:
                self.log(f"  weapon {name} skipped: {e}")
                continue
            models_out = {}
            skin = variants.pop("_skin", None)
            for variant, data in variants.items():
                tmp = os.path.join(self.work, "mesh.tmp.glb")
                meshes.write_glb(tmp, data["primitives"])
                digest = hashlib.sha1(open(tmp, "rb").read()).hexdigest()[:16]
                mesh = f"meshes/{digest}.glb"
                shutil.move(tmp, os.path.join(self.out, mesh))
                models_out[variant] = {"mesh": mesh, "parts": data["parts"]}
            out[name] = {
                "name": name, "defindex": w.defindex, "displayName": w.display_name, "model": w.model, "kind": w.kind,
                **({"charmId": w.charm_id} if w.charm_id is not None else {}),
                **({"musicIndex": w.music_index} if w.music_index is not None else {}),
                "paintData": {"uvScale": w.uv_scale, "weaponLength": w.weapon_length},
                "camera": {"angles": w.camera_angles, "offset": w.camera_offset},
                **({"view": weapons.view_of(w)} if weapons.view_of(w) else {}),
                **({"liquidPendulum": pendulum} if (pendulum := self.liquid_pendulum(w, variants)) else {}),
                **({"stickerSlots": slots} if w.kind == "weapon" and (slots := weapons.sticker_slots(self.vpk, w.model)) else {}),
                **({"skin": skin} if skin else {}),
                **({"weaponBone": bone} if (bone := weapons.weapon_bone(w, weapons.glb_path(animated, w.model))) else {}),
                **({"keychain": frames} if (frames := weapons.keychain_frames(self.vpk, w, weapons.glb_path(animated, w.model), variants)) else {}),
                "models": models_out,
            }
        return out

    def liquid_pendulum(self, weapon, variants):
        """The cloth pendulum of a model with a liquid part (weapons.liquid_pendulum), else None."""
        if not any(p.get("shader", "").startswith("csgo_simple_liquid") for v in variants.values() for p in v["parts"]):
            return None
        return weapons.liquid_pendulum(self.vpk, weapon.model)

    # -- textures ---------------------------------------------------------------------------

    @staticmethod
    def texture_refs(node, found):
        if isinstance(node, dict):
            if "texture" in node and isinstance(node["texture"], str):
                found.add(node["texture"])
            for v in node.values():
                Build.texture_refs(v, found)
        elif isinstance(node, list):
            for v in node:
                Build.texture_refs(v, found)
        return found

    def link_textures(self, node):
        """Adds the WebP URLs to every {"texture": path} reference."""
        if isinstance(node, dict):
            if isinstance(node.get("texture"), str):
                entry = self.textures.entry(node["texture"])
                if entry:
                    node.update(url=entry["files"]["full"], width=entry["width"], height=entry["height"])
                    if "format" in entry:
                        node["format"] = entry["format"]
                    if "average" in entry:
                        node["average"] = entry["average"]
                    if "small" in entry["files"]:
                        node["small"] = entry["files"]["small"]
            for v in node.values():
                self.link_textures(v)
        elif isinstance(node, list):
            for v in node:
                self.link_textures(v)

    # -- main -------------------------------------------------------------------------------

    def build_agents(self, catalog, names):
        """Agents: skinned third-person bodies (agents.read_agent) and the menu poses (once)."""
        plain = os.path.join(self.work, "models_skinned")
        todo = [catalog.weapons[n].model + "_c" for n in names if not os.path.exists(weapons.glb_path(plain, catalog.weapons[n].model))]
        if todo:
            self.log(f"exporting {len(todo)} agents")
            vrf.export_glb(self.vpk, todo, plain, animations=True, animation_list="__skeleton_only__")
        poses_dir = os.path.join(self.out, "poses")
        if not os.path.exists(os.path.join(poses_dir, "index.json")) and names:
            # the menu animations, read once from one agent exported with every animation (~1 GB)
            anim_dir = os.path.join(self.work, "agent_anims")
            found = [g for g in glob.glob(os.path.join(anim_dir, "**", "*.glb"), recursive=True) if not g.endswith("_physics.glb")]
            source = catalog.weapons[names[0]].model
            glb = found[0] if found else weapons.glb_path(anim_dir, source)
            if not os.path.exists(glb):
                self.log("exporting one agent with its animations")
                vrf.export_glb(self.vpk, [source + "_c"], anim_dir, animations=True)
            poses = agents.extract_poses(glb, None)
            agents.write_poses(self.out, poses)
            self.log(f"{len(poses)} poses")
        out = {}
        for name in names:
            w = catalog.weapons[name]
            glb = weapons.glb_path(plain, w.model)
            try:
                calls, _ = weapons.model_info(self.vpk, w.model)
                skeleton, third = agents.read_agent(glb)
                fp_skeleton, first = agents.read_agent(glb, keep=lambda n: n.startswith("firstperson"))
                models = {"hd": self.skinned_model(third, calls)}
                if first:  # the arms seen in first person (inspect animations)
                    models["firstperson"] = {**self.skinned_model(first, calls), "skeleton": fp_skeleton}
            except (ValueError, KeyError, FileNotFoundError, IndexError) as e:
                self.log(f"  agent {name} skipped: {e!r}")
                continue
            out[name] = {"name": name, "defindex": w.defindex, "displayName": w.display_name, "model": w.model, "kind": "agent",
                         "paintData": {"uvScale": 1, "weaponLength": 36}, "camera": {"angles": None, "offset": None},
                         "view": {"front": [0, 0, 1], "up": [0, 1, 0]}, "skeleton": skeleton,
                         "team": "ct" if "/ctm_" in w.model else "t", "models": models}
        return out

    def skinned_model(self, prims, calls):
        """A skinned mesh (agents.read_agent primitives) and its parts' materials."""
        for p in prims:
            p["material"] = calls[p["order"]][1]
        self.load_materials([p["material"] for p in prims], strict=False)
        parts = []
        for p in prims:
            material = self.materials[p["material"]]
            p.update(role="plain")
            parts.append({"material": p["material"], "role": "plain", "shader": material.shader.removesuffix(".vfx"),
                          "target": weapons._render_values(material), "attributes": dict(material.attributes)})
        tmp = os.path.join(self.work, "mesh.tmp.glb")
        meshes.write_glb(tmp, prims)
        digest = hashlib.sha1(open(tmp, "rb").read()).hexdigest()[:16]
        mesh = f"meshes/{digest}.glb"
        shutil.move(tmp, os.path.join(self.out, mesh))
        return {"mesh": mesh, "parts": parts}

    def build_icons(self, catalog):
        """index.json "icons": {defindex: [display name, image url]} of the items drawn as their
        inventory image (catalog.icon_items)."""
        images = set(vrf.list_files(self.vpk, "panorama/images/econ/", ["vtex_c"]))
        drawn = {w.defindex for w in catalog.weapons.values()} | {1209, 4609, 1348, 1349, 1314, 1355}
        icons = catalog.icon_items(drawn, lambda t: t + "_c" in images)
        refs = {t for _, t in icons.values()}
        self.log(f"{len(icons)} items drawn as their inventory image")
        self.textures.convert(refs, log=self.log)
        path = os.path.join(self.out, "index.json")
        index = json.load(open(path))
        index["icons"] = {}
        for d, (name, texture) in sorted(icons.items()):
            entry = self.textures.entry(texture)
            if entry:
                index["icons"][str(d)] = [name, entry["files"]["full"], entry["width"], entry["height"]]
        with open(path, "w") as f:
            json.dump(index, f, separators=(",", ":"))

    def build_thumbs(self, catalog):
        """thumbs.json {key: [url, width, height]}: the game's inventory images of the items built
        (catalog.thumbnails), for menus."""
        index = json.load(open(os.path.join(self.out, "index.json")))
        paints_of = {}
        for paint, p in index["paints"].items():
            for w in p["weapons"]:
                paints_of.setdefault(w, []).append(paint)
        images = set(vrf.list_files(self.vpk, "panorama/images/econ/", ["vtex_c"]))
        thumbs = catalog.thumbnails(sorted(index["weapons"]), lambda n: paints_of.get(n, []), lambda t: t + "_c" in images)
        self.log(f"{len(thumbs)} inventory images")
        self.textures.convert(set(thumbs.values()), log=self.log)
        out = {}
        for key, texture in sorted(thumbs.items()):
            entry = self.textures.entry(texture)
            if entry:
                out[key] = [entry["files"]["full"], entry["width"], entry["height"]]
        with open(os.path.join(self.out, "thumbs.json"), "w") as f:
            json.dump(out, f, separators=(",", ":"))

    def build_stickers(self, catalog, ids):
        """Sticker kits (all when ids is "all"): their materials, then their textures."""
        kits = catalog.sticker_kits if ids == "all" else {i: catalog.sticker_kits[i] for i in ids if i in catalog.sticker_kits}
        self.log(f"{len(kits)} stickers")
        self.load_materials([k.material for k in kits.values() if k.kind != "graffiti"], strict=False)
        data = stickers.build(catalog, self.materials, ids=set(kits), log=self.log)
        refs = self.texture_refs(data, set())
        self.log(f"converting {len(refs)} sticker textures")
        self.textures.convert(refs, log=self.log)
        self.link_textures(data)
        stickers.write(self.out, data)
        stickers.write_tints(self.out, catalog.graffiti_tints)
        return data

    def run(self, weapon_names=None, paint_names=None, sticker_ids=None, only_stickers=False, agent_names=None, inspect_clips=False,
            only_thumbs=False):
        start = time.time()
        if only_thumbs:
            self.extract_text()
            models = set(vrf.list_files(self.vpk, "models/", ["vmdl_c"])) | set(vrf.list_files(self.vpk, "agents/", ["vmdl_c"]))
            catalog = Catalog(os.path.join(self.raw, "scripts/items/items_game.txt"), os.path.join(self.raw, "resource/csgo_english.txt"),
                              model_exists=lambda m: m + "_c" in models)
            self.build_thumbs(catalog)
            self.log(f"done in {time.time() - start:.0f}s")
            return
        if only_stickers:
            self.extract_text()
            catalog = Catalog(os.path.join(self.raw, "scripts/items/items_game.txt"), os.path.join(self.raw, "resource/csgo_english.txt"))
            self.build_stickers(catalog, sticker_ids or "all")
            self.log(f"done in {time.time() - start:.0f}s")
            return
        self.extract_text()
        models = set(vrf.list_files(self.vpk, "models/", ["vmdl_c"])) | set(vrf.list_files(self.vpk, "agents/", ["vmdl_c"]))
        catalog = Catalog(os.path.join(self.raw, "scripts/items/items_game.txt"), os.path.join(self.raw, "resource/csgo_english.txt"),
                          model_exists=lambda m: m + "_c" in models)
        paint_names = paint_names or sorted(catalog.paint_kits)
        # Every paintable weapon by default: knives are missing from the loot lists that pair paints with weapons.
        # agents are posed characters: built by their own step (not yet in the default build)
        weapon_names = weapon_names or sorted(n for n, w in catalog.weapons.items() if w.kind != "agent")
        if agent_names == ["all"]:
            agent_names = sorted(n for n, w in catalog.weapons.items() if w.kind == "agent")
        self.log(f"{len(paint_names)} paints, {len(weapon_names)} weapons")

        paints = self.build_paints(catalog, paint_names)
        self.log(f"{len(paints)} paint recipes")
        weapon_data = self.build_weapons(catalog, [n for n in weapon_names if catalog.weapons[n].kind != "agent"])
        agent_names = [n for n in (agent_names or []) if n in catalog.weapons and catalog.weapons[n].kind == "agent"]
        weapon_data.update(self.build_agents(catalog, agent_names))
        if inspect_clips:
            held = {n: w.kind for n, w in catalog.weapons.items() if w.kind in ("weapon", "gloves")}
            inspects.build(self.vpk, self.work, self.out, sorted(held), log=self.log, kinds=held)
        self.log(f"{len(weapon_data)} weapons")

        refs = self.texture_refs(paints, set()) | self.texture_refs(weapon_data, set())
        self.log(f"converting {len(refs)} textures")
        self.textures.convert(refs, log=self.log)
        self.textures.averages(refs)
        self.link_textures(paints)
        self.link_textures(weapon_data)

        for folder, items in (("paints", paints), ("weapons", weapon_data)):
            os.makedirs(os.path.join(self.out, folder), exist_ok=True)
            for name, data in items.items():
                with open(os.path.join(self.out, folder, f"{name}.json"), "w") as f:
                    json.dump(data, f, separators=(",", ":"))
        self.write_index(catalog, paints, weapon_data)
        self.build_icons(catalog)
        self.build_thumbs(catalog)
        if sticker_ids:
            self.build_stickers(catalog, sticker_ids)
        self.log(f"done in {time.time() - start:.0f}s")

    def write_index(self, catalog, paints, weapon_data):
        """index.json lists everything built so far (it merges with an existing index)."""
        path = os.path.join(self.out, "index.json")
        index = {"version": FORMAT_VERSION, "weapons": {}, "paints": {}}
        if os.path.exists(path):
            with open(path) as f:
                index.update({k: v for k, v in json.load(f).items() if k in ("weapons", "paints", "icons")})
        for name, w in weapon_data.items():
            index["weapons"][name] = {"defindex": w["defindex"], "displayName": w["displayName"],
                                      "kind": w.get("kind", "weapon"), "variants": sorted(w["models"]),
                                      **({"charmId": w["charmId"]} if "charmId" in w else {}),
                                      **({"musicIndex": w["musicIndex"]} if "musicIndex" in w else {})}
        for name, p in paints.items():
            index["paints"][name] = {"index": p["index"], "displayName": p["displayName"], "style": p["style"],
                                     "legacyModel": p["legacyModel"], "wear": p["wear"], "rarity": p["rarity"],
                                     "weapons": p["weapons"]}
        index["version"] = FORMAT_VERSION
        with open(path, "w") as f:
            json.dump(index, f, separators=(",", ":"))
