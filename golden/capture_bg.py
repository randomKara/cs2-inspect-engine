"""Captures the backgrounds of CS2's inspect view (runs in the skin-cs2 container, game running
with -console +con_enable 1).

    python3 capture_bg.py cams.json out_dir [map ...]

cams.json: {map: {"origin", "angles", "vfov"}}, the scene's inspect camera ("[PR#]cam_0" in
maps/<map>/entities/default_ents, as Source2Viewer decompiles it). For each vanity map: loads it
on a local server, joins as a spectator, removes the preview characters and items (client-side
entities), puts the view at that camera with the HUD hidden, and grabs the screen. The pipeline
takes the images from <work>/scene_captures/<map>.png (environments step). They are the game's
output: keep them local, never commit them.
"""
import json, math, os, subprocess, sys, time

def x(*a): subprocess.run(["xdotool", *a], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def win(): return subprocess.run(["xdotool", "search", "--class", "cs2"], capture_output=True, text=True).stdout.split()[-1]
def console(cmd):
    w = win()
    x("key", "--window", w, "grave"); time.sleep(0.8)
    x("type", "--delay", "12", "--window", w, cmd); x("key", "--window", w, "Return"); time.sleep(0.8)
    x("key", "--window", w, "grave"); time.sleep(0.8)

cams = json.load(open(sys.argv[1])); out = sys.argv[2]; only = sys.argv[3:]
for name, cam in cams.items():
    if only and name not in only: continue
    ox, oy, oz = cam["origin"]; pitch, yaw, _ = cam["angles"]
    fov = math.degrees(2 * math.atan(math.tan(math.radians(cam["vfov"] / 2)) * 4 / 3))  # the game's fov: across, at 4:3
    console(f"sv_cheats 1; map {name}"); time.sleep(55)
    console(f'sv_cheats 1; ent_create info_player_counterterrorist {{"origin" "{ox} {oy} {oz - 64}"}}; mp_warmup_end; spectate; jointeam 1 1')
    time.sleep(2); w = win(); x("mousemove", "--window", w, "1660", "1032"); time.sleep(0.3); x("click", "--window", w, "1"); time.sleep(2)
    console(f"spec_mode 6; cl_drawhud 0; r_drawviewmodel 0; r_show_build_info 0; fov_cs_debug {fov:.2f}; "
            f"cl_ent_remove_all csgo_previewplayer; cl_ent_remove_all csgo_previewmodel; spec_goto {ox} {oy} {oz} {pitch} {yaw}")
    time.sleep(5)
    subprocess.run(["import", "-window", "root", os.path.join(out, f"{name}.png")], check=True)
    print("captured", name, flush=True)
