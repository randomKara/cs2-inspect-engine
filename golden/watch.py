"""Follows CS2 updates: when the game's build changes, rebuilds the assets, replays the golden set in
the game and in the engine, and switches to the new assets only when the renders still match.

    python3 golden/watch.py            # run from cron (hourly); does nothing while the build is unchanged
    python3 golden/watch.py --force    # run the whole check now

Steps for a new build (the capture rig's Steam client keeps the shared game files up to date):
1. assets rebuilt into a staging copy (pipeline/build.sh assets, its cache in WORK_DIR);
2. a staging screenshot service on them (port STAGING_PORT);
3. the golden set (golden/sets/market.json) captured again in the game (golden/capture.py --console);
4. rendered by the staging service and scored (golden/compare.py), compared with the last accepted run;
5. no regression (mean score down by less than MAX_MEAN_DROP, no item down by more than
   MAX_ITEM_DROP): the staging assets replace the live ones and both services restart; else the
   live assets stay. Either way a Discord message (MIAM's bot, through miam_api) says what happened.

Everything it writes stays outside the repository (STATE_DIR, GOLDEN_DIR): game files and their
derivatives are never committed. Runs on the server as the user that may call `sudo docker`.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CS2_DIR = os.environ.get("CS2_DIR", f"{HOME}/cs2data/cs2")
VRF_DIR = os.environ.get("VRF_DIR", f"{HOME}/cs2data/vrf")
WORK_DIR = os.environ.get("WORK_DIR", f"{HOME}/cs2data/work")
MANIFEST = os.environ.get("RIG_MANIFEST", f"{HOME}/cs2data/steam-home/.steam/debian-installation/steamapps/appmanifest_730.acf")
STATE_DIR = os.environ.get("STATE_DIR", f"{HOME}/cs2data/state")
GOLDEN_DIR = os.environ.get("GOLDEN_DIR", f"{HOME}/cs2data/golden/market")
ASSETS = os.environ.get("ASSETS_DIR", f"{REPO}/assets")
STAGING = os.environ.get("STAGING_DIR", f"{HOME}/cs2data/assets-staging")
STAGING_PORT = int(os.environ.get("STAGING_PORT", "8792"))
RIG = os.environ.get("RIG_CONTAINER", "skin-cs2")
MAX_MEAN_DROP, MAX_ITEM_DROP = 2.0, 15.0
DOCKER = ["sudo", "docker"]
# the live services (shot/run.sh), as deployed
SERVICES = [
    {"NAME": "cs2_inspect_engine", "PORT": "8782", "BIND_ADDR": "172.24.0.1", "CACHE_DIR": f"{HOME}/cs2data/shot-cache-public"},
    {"NAME": "skin_engine", "PORT": "8781", "NETWORK": "miam_core", "CACHE_DIR": f"{HOME}/cs2data/shot-cache"},
]


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)


def run(cmd, **kw):
    log("$", " ".join(cmd) if isinstance(cmd, list) else cmd)
    return subprocess.run(cmd, check=True, **kw)


def game_build():
    text = open(MANIFEST).read()
    return re.search(r'"buildid"\s+"(\d+)"', text).group(1)


def state(name, default=None):
    path = os.path.join(STATE_DIR, name)
    return json.load(open(path)) if os.path.exists(path) else default


def save_state(name, value):
    os.makedirs(STATE_DIR, exist_ok=True)
    json.dump(value, open(os.path.join(STATE_DIR, name), "w"), indent=1)


def notify(title, lines, color=0x3498DB):
    """A Discord message to the owner, through miam_api's notifier (miam_core.notify -> miam_bot)."""
    embed = {"title": title, "description": "\n".join(lines)[:3900], "color": color}
    code = ("import asyncio, json, sys\n"
            "from core.config import CSFLOAT_TRADE_WATCH_DISCORD_IDS as ids\n"
            "from miam_core.notify import send_alert\n"
            "e = json.loads(sys.stdin.read())\n"
            "print(asyncio.run(send_alert([{'type': 'user', 'id': str(ids[1])}], [e])))\n")
    try:
        subprocess.run([*DOCKER, "exec", "-i", "-e", "PYTHONPATH=/app/src:/app/libs", "miam_api", "python3", "-c", code],
                       input=json.dumps(embed), text=True, check=True, timeout=60)
    except Exception as e:  # noqa: BLE001 — the check goes on without its message
        log("notify failed:", e)


def scores(out_dir):
    rows = json.load(open(os.path.join(out_dir, "scores.json")))
    return {r["id"]: r["score"] for r in rows if "score" in r}


def check(force=False):
    build = game_build()
    done = state("assets_build.json", {}).get("build")
    if build == done and not force:
        return
    log(f"game build {build}, assets built from {done}")
    notify("CS2 : nouvelle version détectée", [f"Build du jeu **{build}** (assets : {done}).",
                                              "Reconstruction des assets et tests contre le jeu en cours (~1 h)."])
    run_dir = os.path.join(GOLDEN_DIR, f"run-{build}")
    os.makedirs(run_dir, exist_ok=True)

    # 1. assets, rebuilt into a staging copy of the live ones
    if os.path.exists(STAGING):
        shutil.rmtree(STAGING)
    run(["cp", "-a", ASSETS, STAGING])
    env = {**os.environ, "CS2_DIR": CS2_DIR, "VRF_DIR": VRF_DIR, "WORK_DIR": WORK_DIR, "OUT_DIR": STAGING, "DOCKER": "sudo docker"}
    with open(os.path.join(run_dir, "build.log"), "w") as f:
        run([f"{REPO}/pipeline/build.sh", "assets"], env=env, stdout=f, stderr=subprocess.STDOUT)

    # 2. a staging screenshot service on them
    subprocess.run([*DOCKER, "rm", "-f", "skin-engine-staging"], capture_output=True)
    run([f"{REPO}/shot/run.sh"], env={**os.environ, "NAME": "skin-engine-staging", "PORT": str(STAGING_PORT),
                                      "BIND_ADDR": "127.0.0.1", "ASSETS_DIR": STAGING, "CACHE_DIR": f"{run_dir}/cache",
                                      "RATE_PER_MINUTE": "1000", "DOCKER": "sudo docker"})
    time.sleep(8)

    # 3. the golden set in the new game
    items = json.load(open(f"{REPO}/golden/sets/market.json"))
    with open(os.path.join(run_dir, "items.json"), "w") as f:
        json.dump([{"name": i["id"], "link": i["link"]} for i in items], f)
    run([*DOCKER, "exec", RIG, "rm", "-rf", "/tmp/golden-run"])
    run([*DOCKER, "exec", RIG, "mkdir", "-p", "/tmp/golden-run"])
    for src, dst in ((f"{REPO}/golden/capture.py", "capture.py"), (f"{run_dir}/items.json", "items.json")):
        run([*DOCKER, "cp", src, f"{RIG}:/tmp/golden-run/{dst}"])
    run([*DOCKER, "exec", "-e", "DISPLAY=:7", RIG, "python3", "/tmp/golden-run/capture.py", "/tmp/golden-run/items.json",
         "/tmp/golden-run/game", "6", "--console"])
    run([*DOCKER, "cp", f"{RIG}:/tmp/golden-run/game", f"{run_dir}/"])

    # 4. the engine's renders, scored
    shutil.copy(f"{REPO}/golden/sets/market.json", f"{run_dir}/set.json")
    run([*DOCKER, "run", "--rm", "--network", "host", "-v", f"{REPO}/golden:/golden:ro", "-v", f"{run_dir}:/gt",
         "skin-golden-compare", "sh", "-c",
         f"python3 /golden/compare.py render /gt/set.json /gt/ours --shot http://127.0.0.1:{STAGING_PORT} && "
         "python3 /golden/compare.py score /gt/set.json /gt/game /gt/ours /gt/out"])
    subprocess.run([*DOCKER, "rm", "-f", "skin-engine-staging"], capture_output=True)
    new = scores(f"{run_dir}/out")
    old = state("accepted_scores.json", {})
    common = [k for k in new if k in old]
    mean_new = sum(new.values()) / max(1, len(new))
    drop = (sum(old[k] for k in common) - sum(new[k] for k in common)) / max(1, len(common)) if common else 0.0
    worst = sorted(((old[k] - new[k], k) for k in common), reverse=True)[:5]
    lines = [f"Build **{build}** · score moyen **{mean_new:.1f}** sur {len(new)} objets"
             + (f" (−{drop:.1f} par rapport à la version validée)" if drop > 0 else f" (+{-drop:.1f})" if common else ""),
             *[f"• {k} : {old[k]:.0f} → {new[k]:.0f}" for d, k in worst if d > 5],
             f"Rapport : {run_dir}/out/report.html"]
    regression = drop > MAX_MEAN_DROP or any(d > MAX_ITEM_DROP for d, _ in worst)
    if regression:
        notify("CS2 : rendus différents, assets non mis à jour", lines + ["Les assets en ligne restent ceux de la version précédente."], 0xE74C3C)
        save_state("last_run.json", {"build": build, "status": "regression", "mean": mean_new, "drop": drop})
        return

    # 5. switch to the new assets, restart the services
    run(["rsync", "-a", "--delete", f"{STAGING}/", f"{ASSETS}/"])
    for svc in SERVICES:
        subprocess.run([*DOCKER, "rm", "-f", svc["NAME"]], capture_output=True)
        subprocess.run(["sudo", "rm", "-rf", *[os.path.join(svc["CACHE_DIR"], n) for n in os.listdir(svc["CACHE_DIR"])]] if os.path.isdir(svc["CACHE_DIR"]) else ["true"])
        run([f"{REPO}/shot/run.sh"], env={**os.environ, **svc, "RESTART": "unless-stopped", "DOCKER": "sudo docker"})
    save_state("assets_build.json", {"build": build, "at": time.strftime("%Y-%m-%d %H:%M")})
    save_state("accepted_scores.json", new)
    save_state("last_run.json", {"build": build, "status": "accepted", "mean": mean_new, "drop": drop})
    notify("CS2 : assets mis à jour", lines + ["Nouveaux assets en ligne, services redémarrés."], 0x2ECC71)


def main():
    os.makedirs(STATE_DIR, exist_ok=True)
    lock = os.path.join(STATE_DIR, "watch.lock")
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        if time.time() - os.path.getmtime(lock) < 6 * 3600:
            return  # a run is going on
        os.remove(lock)
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    try:
        os.write(fd, str(os.getpid()).encode())
        check(force="--force" in sys.argv)
    except Exception as e:  # noqa: BLE001
        log("watch failed:", e)
        notify("CS2 : échec du suivi de mise à jour", [str(e)[:1500]], 0xE74C3C)
        raise
    finally:
        os.close(fd)
        os.remove(lock)


if __name__ == "__main__":
    main()
