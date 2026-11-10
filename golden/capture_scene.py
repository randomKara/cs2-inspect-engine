"""Puts CS2's view on a scene's inspect camera, as the game shows it behind an item, and grabs it
(runs in the skin-cs2 container, game running with -console +con_enable 1).

    python3 capture_scene.py cams.json out_dir <map>

The vanity map is loaded on a local server, the preview characters and items removed, the HUD
hidden, the view put at "[PR#]cam_0" with its field of view; particles stay on (rain, clouds:
what makes the scene alive). Then out_dir/<map>.png is grabbed and "ready" printed: the view
stays, for golden/film_scene.sh to film it. The images are the game's output: keep them local,
never commit them.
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
# the screen's size (the game fullscreen on it, 1920x1080 or 3840x2160): positions below are at
# 1080p and scaled by K (the game's UI scales with the screen too; CONSOLE_TPL taken at that size)
_root = subprocess.run(["xwininfo", "-root"], capture_output=True, text=True).stdout   # the screen, not the output's mode
SW, SH = (int(next(l.split(":")[1] for l in _root.splitlines() if l.strip().startswith(k))) for k in ("Width", "Height"))
K = SW / 1920


def console_open():
    crop = f"{round(140 * K)}x{round(16 * K)}+{round(20 * K)}+{round(24 * K)}"
    subprocess.run(["import", "-window", "root", "-crop", crop, "+repage", "/tmp/console_now.png"], check=True)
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



SETTLE = float(os.environ.get("SETTLE", "20"))   # the exposure adapts for a while after the view is set

cams = json.load(open(sys.argv[1])); out = sys.argv[2]; name = sys.argv[3]
cam = cams[name]
ox, oy, oz = cam["origin"]; pitch, yaw, _ = cam["angles"]
fov = math.degrees(2 * math.atan(math.tan(math.radians(cam["vfov"] / 2)) * 4 / 3))  # the game's fov: across, at 4:3
console(f"sv_cheats 1; map {name}"); time.sleep(55)
console(f'sv_cheats 1; ent_create info_player_counterterrorist {{"origin" "{ox} {oy} {oz - 64}"}}; spectate; jointeam 1 1')
time.sleep(2); w = win(); x("mousemove", "--window", w, str(round(1660 * K)), str(round(1032 * K))); time.sleep(0.3); x("click", "--window", w, "1"); time.sleep(2)
console(f"spec_mode 6; cl_drawhud 0; r_drawviewmodel 0; r_show_build_info 0; fov_cs_debug {fov:.2f}; "
        f"cl_ent_remove_all csgo_previewplayer; cl_ent_remove_all csgo_previewmodel; spec_goto {ox} {oy} {oz} {pitch} {yaw}")
console("ent_fire pet_post* kill")
set_console(False)
x("mousemove", "--window", win(), str(SW - 1), str(SH - 1))  # the pointer out of the way
time.sleep(SETTLE)
os.makedirs(out, exist_ok=True)
subprocess.run(["import", "-window", "root", os.path.join(out, f"{name}.png")], check=True)
print("ready", name, flush=True)
