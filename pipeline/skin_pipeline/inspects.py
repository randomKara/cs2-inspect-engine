"""First-person inspect animations: the game's "lookat" clips of the viewmodel (the arms holding
the weapon), as played when a player inspects a weapon.

    inspects/index.json        {"clips": {clip: file}, "weapons": {weapon name: [clips]}, "idles": {weapon name: clip}, "arms": item}
    inspects/<clip>.json       {"name", "fps", "frames", "bones": [names], "parents": [index or -1],
                                "data": file of frames x bones x 7 float32 (local translation, quaternion; glTF)}
    inspects/<clip>.bin

Clips are animation/anims/viewmodel/<class>/<folder>/lookat0N_<key>.vnmclip, exported by
Source2Viewer-CLI with the viewmodel skeleton. The weapon follows the skeleton's "wpn" bone (its
own "weapon" bone placed on it), the arms are skinned to the same bones.

"idles" are the loops the game plays while a weapon is simply held (idle_<key>, or idle1_<key> for
knives), in the same format: what the hands do once an inspect is over.
"""

import json
import os
import re

import numpy as np

from . import meshes, vrf

CLIP_ROOT = "animation/anims/viewmodel/"
_LOOKAT = re.compile(r"/lookat0\d_[a-z0-9_]+\.vnmclip_c$|/arms/inspects/pedestal_gloves_anim\.vnmclip_c$")
# held, at rest: idle_<key> / idle1_<key> (not the states of some weapons: slide back, emptied...)
# (gloves: the loop the game goes on with once their inspect has been played)
_IDLE = re.compile(r"/idle1?_(?!slide_back|from_activity|left)[a-z0-9_]+\.vnmclip_c$|/arms/inspects/pedestal_gloves_loop\.vnmclip_c$")

# weapon name (without weapon_) -> viewmodel folder, where the names differ
FOLDERS = {
    "ak47": "rifle_ak", "m4a1": "rifle_m4a4", "m4a1_silencer": "rifle_m4a4", "glock": "pistol_glock18", "hkp2000": "pistol_hkp2000",
    "usp_silencer": "pistol_hkp2000", "fiveseven": "pistol_fiveseven", "cz75a": "pistol_cz75a", "taser": "pistol_taser",
    "bayonet": "knife_bayonet", "knife_m9_bayonet": "knife_m9", "knife_gypsy_jackknife": "knife_navaja",
    "knife_widowmaker": "knife_talon", "knife_survival_bowie": "knife_bowie", "knife_ursus": "knife_ursus",
    "knife_stiletto": "knife_stiletto", "knife_tactical": "knife_tactical", "knife_falchion": "knife_falchion",
    "knife_push": "knife_push", "knife_gut": "knife_gut", "knife_flip": "knife_flip", "knife_karambit": "knife_karambit",
    "knife_outdoor": "knife_outdoor", "knife_cord": "knife_cord", "knife_canis": "knife_canis", "knife_skeleton": "knife_skeleton",
    "knife_css": "knife_css", "knife_kukri": "knife_kukri", "knife_butterfly": "knife_butterfly", "knife": "knife_default_ct",
    "knife_t": "knife_default_t",
}


def clip_paths(vpk):
    return [p for p in vrf.list_files(vpk, CLIP_ROOT, ["vnmclip_c"]) if _LOOKAT.search(p) or _IDLE.search(p)]


def folder_of(weapon_name, folders, kind="weapon"):
    """The viewmodel folder of a weapon: an explicit one, else the folder ending with its name
    (rifle_awp, pistol_deagle...), else the default of its class."""
    if kind == "gloves":  # the gloves' inspect: the arms turning the hands over
        return "inspects" if "inspects" in folders else None
    base = weapon_name.removeprefix("weapon_")
    if base in FOLDERS and FOLDERS[base] in folders:
        return FOLDERS[base]
    hits = [f for f in folders if f.split("_", 1)[-1] == base]
    if hits:
        return hits[0]
    if base.startswith("knife"):
        return "_default_knife"
    pistols = {"glock", "hkp2000", "usp_silencer", "p250", "fiveseven", "tec9", "cz75a", "deagle", "revolver", "elite", "taser"}
    default = "_default_pistol" if base in pistols else "_default_rifle"  # the class's own clip
    return default if default in folders else None


def read_clip(glb_path):
    """{"fps", "frames", "bones", "parents", "data" (float32 frames x bones x 7)} of an exported clip."""
    doc, binary = meshes.read_glb(glb_path)
    nodes = doc["nodes"]
    parent = {c: i for i, n in enumerate(nodes) for c in n.get("children", [])}
    bone_nodes = [i for i, n in enumerate(nodes) if "name" in n and "mesh" not in n and i in parent]
    index = {n: k for k, n in enumerate(bone_nodes)}
    anim = doc["animations"][0]
    times = [meshes.accessor(doc, binary, s["input"]).reshape(-1) for s in anim["samplers"]]
    duration = max(float(t.max()) for t in times)
    longest = max(len(t) for t in times)
    fps = round((longest - 1) / duration) if duration > 0 else 30
    frames = max(1, int(round(duration * fps)) + 1)
    grid = np.arange(frames) / fps
    data = np.zeros((frames, len(bone_nodes), 7), np.float32)
    for k, i in enumerate(bone_nodes):  # the bind pose where a bone has no track
        n = nodes[i]
        data[:, k, 0:3] = n.get("translation", [0, 0, 0])
        data[:, k, 3:7] = n.get("rotation", [0, 0, 0, 1])
    for channel, sampler, t in zip(anim["channels"], anim["samplers"], times):
        node = channel["target"]["node"]
        path = channel["target"]["path"]
        if node not in index or path not in ("translation", "rotation"):
            continue
        values = meshes.accessor(doc, binary, sampler["output"]).astype(np.float64)
        cols = slice(0, 3) if path == "translation" else slice(3, 7)
        if len(t) == 1:
            data[:, index[node], cols] = values[0]
            continue
        resampled = np.stack([np.interp(grid, t, values[:, c]) for c in range(values.shape[1])], axis=1)
        if path == "rotation":
            resampled /= np.linalg.norm(resampled, axis=1, keepdims=True)
        data[:, index[node], cols] = resampled
    return {"fps": fps, "frames": frames, "bones": [nodes[i]["name"] for i in bone_nodes],
            "parents": [index.get(parent.get(i), -1) for i in bone_nodes], "data": data}


def build(vpk, work_dir, out_dir, weapon_names, log=print, kinds=None):
    paths = clip_paths(vpk)
    clip_dir = os.path.join(work_dir, "vmclips")
    todo = [p for p in paths if not os.path.exists(os.path.join(clip_dir, p[:-len(".vnmclip_c")] + ".glb"))]
    for i in range(0, len(todo), 20):
        vrf.export_glb(vpk, todo[i:i + 20], clip_dir)
    folder = os.path.join(out_dir, "inspects")
    os.makedirs(folder, exist_ok=True)
    clips, by_folder, idle_of = {}, {}, {}
    for p in sorted(paths):
        glb = os.path.join(clip_dir, p[:-len(".vnmclip_c")] + ".glb")
        if not os.path.exists(glb):
            continue
        name = os.path.basename(p)[:-len(".vnmclip_c")]
        try:
            clip = read_clip(glb)
        except (KeyError, ValueError, IndexError) as e:
            log(f"  inspect clip {name} skipped: {e!r}")
            continue
        clip["data"].tofile(os.path.join(folder, f"{name}.bin"))
        with open(os.path.join(folder, f"{name}.json"), "w") as f:
            json.dump({"name": name, "fps": clip["fps"], "frames": clip["frames"], "bones": clip["bones"],
                       "parents": clip["parents"], "data": f"inspects/{name}.bin"}, f, separators=(",", ":"))
        clips[name] = f"inspects/{name}.json"
        if _IDLE.search(p):
            idle_of.setdefault(p.split("/")[-2], name)  # sorted paths: idle1 before idle2
        else:
            by_folder.setdefault(p.split("/")[-2], []).append(name)
    folders = sorted(by_folder)
    weapons, idles = {}, {}
    for w in weapon_names:
        f = folder_of(w, folders, (kinds or {}).get(w, "weapon"))
        if f:
            weapons[w] = sorted(by_folder[f])
            if f in idle_of:
                idles[w] = idle_of[f]
    with open(os.path.join(folder, "index.json"), "w") as f:
        json.dump({"clips": clips, "weapons": weapons, "idles": idles, "arms": "viewmodel_arms"}, f, separators=(",", ":"))
    log(f"{len(clips)} inspect and idle clips, {len(weapons)} weapons, {len(idles)} with an idle")
    return weapons

