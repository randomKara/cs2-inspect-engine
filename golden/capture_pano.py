"""Captures a scene of CS2's inspect view all round, for a 360° panorama (runs in the skin-cs2
container, game running with -console +con_enable 1).

    python3 capture_pano.py cams.json out_dir [map ...]

cams.json: {map: {"origin", "angles", "vfov"}}, each vanity map's inspect camera ("[PR#]cam_0" in
maps/<map>/entities/default_ents). As capture_bg.py, the map is loaded on a local server, the
preview characters and items are removed and the HUD hidden; particles are turned off too (rain,
dust: frozen in a still picture they only look wrong). From the inspect camera's position, the
view is turned to a grid of directions (every 45° across, -60° to +60° up and down, and straight
up and down) with a 90° field of view (at 4:3; wider across on the 16:9 screen) and each view is
grabbed: out_dir/<map>/p<pitch>_y<yaw>.png, plus shots.json (the directions and the field of
view). golden/stitch_pano.py turns them into the panorama. The images are the game's output: keep
them local, never commit them.
"""
import json, math, os, subprocess, sys, time


def x(*a): subprocess.run(["xdotool", *a], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def win():
    """The game's window id (a map load can hide it for a moment: retried for 20 s)."""
    for _ in range(20):
        ids = subprocess.run(["xdotool", "search", "--class", "cs2"], capture_output=True, text=True).stdout.split()
        if ids:
            return ids[-1]
        time.sleep(1)
    raise RuntimeError("CS2 window not found")
# The console key toggles it: a refused command or a map load can leave it open, and a blind
# toggle then shoots the console into the views. Its state is read on the screen instead: the
# "CONSOLE" label of its title bar, compared with a template (CONSOLE_TPL: a 140x16 crop at
# (20, 24) of a screenshot with the console open).
TPL = os.environ.get("CONSOLE_TPL", os.path.join(os.path.dirname(os.path.abspath(__file__)), "console_tpl.png"))


def console_open():
    subprocess.run(["import", "-window", "root", "-crop", "140x16+20+24", "+repage", "/tmp/console_now.png"], check=True)
    r = subprocess.run(["compare", "-metric", "MAE", TPL, "/tmp/console_now.png", "null:"], capture_output=True, text=True)
    return float(r.stderr.split("(")[1].split(")")[0]) < 0.12


def set_console(want):
    for _ in range(3):
        if console_open() == want:
            return
        x("key", "--window", win(), "grave"); time.sleep(0.8)


def console(cmd):
    set_console(True)
    w = win()
    x("type", "--delay", "12", "--window", w, cmd); x("key", "--window", w, "Return"); time.sleep(0.8)
    set_console(False)


FOV = 90.0          # the game's fov_cs_debug: across, at 4:3
PITCHES = [-60, -30, 0, 30, 60]
YAWS = list(range(0, 360, 45))
SETTLE = float(os.environ.get("SETTLE", "2.5"))   # seconds after each turn (the exposure adapts)

cams = json.load(open(sys.argv[1])); out = sys.argv[2]; only = sys.argv[3:]
for name, cam in cams.items():
    if only and name not in only:
        continue
    ox, oy, oz = cam["origin"]; pitch0, yaw0, _ = cam["angles"]
    folder = os.path.join(out, name)
    os.makedirs(folder, exist_ok=True)
    console(f"sv_cheats 1; map {name}"); time.sleep(55)
    console(f'sv_cheats 1; ent_create info_player_counterterrorist {{"origin" "{ox} {oy} {oz - 64}"}}; spectate; jointeam 1 1')
    time.sleep(2); w = win(); x("mousemove", "--window", w, "1660", "1032"); time.sleep(0.3); x("click", "--window", w, "1"); time.sleep(2)
    console(f"spec_mode 6; cl_drawhud 0; r_drawviewmodel 0; r_show_build_info 0; r_drawparticles 0; fov_cs_debug {FOV:.0f}; "
            "cl_ent_remove_all csgo_previewplayer; cl_ent_remove_all csgo_previewmodel")
    console("ent_fire pet_post* kill")
    shots = []
    views = [(p, y) for p in PITCHES for y in YAWS] + [(-89, 0), (89, 0)]
    for p, y in views:  # Source: pitch > 0 looks down
        console(f"spec_goto {ox} {oy} {oz} {p} {(yaw0 + y) % 360:.3f}")
        time.sleep(SETTLE)
        set_console(False)
        file = f"p{p}_y{y}.png"
        subprocess.run(["import", "-window", "root", os.path.join(folder, file)], check=True)
        shots.append({"file": file, "pitch": p, "yaw": y})
    json.dump({"map": name, "fov43": FOV, "width": 1920, "height": 1080, "camera": cam, "shots": shots},
              open(os.path.join(folder, "shots.json"), "w"), indent=1)
    print("captured", name, len(shots), "views", flush=True)
