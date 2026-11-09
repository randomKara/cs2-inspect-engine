"""Captures reference shots in CS2 (runs inside the skin-engine-cs2 container, game running).

    python3 golden/capture.py items.json out_dir [seconds_per_item] [--console]

items.json: [{"name": "...", "link": "steam://rungame/730/.../+csgo_econ_action_preview%20<hex>"}].
Each item is opened in the game's inspect view, then the whole screen is grabbed after a pause.

Two ways to open it:
- default: the link is handed to the running Steam client, which forwards it to the game
  (about 50 s an item: Steam is slow to hand it over);
- --console: the command `csgo_econ_action_preview <hex>` is typed into the game's console
  (xdotool on the game's X display; about 10 s an item). The console must be enabled
  (`-console` or `con_enable 1`); the item view is closed with Escape before each item.
"""

import json
import os
import subprocess
import sys
import time


def open_with_console(link):
    hexa = link.split("%20")[-1].split(" ")[-1]
    key = lambda *k: subprocess.run(["xdotool", "key", *k], check=True)
    key("Escape")
    time.sleep(1)
    key("grave")
    time.sleep(1)
    subprocess.run(["xdotool", "type", "--delay", "20", f"csgo_econ_action_preview {hexa}"], check=True)
    time.sleep(0.5)
    key("Return")
    time.sleep(1)
    key("grave")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    console = "--console" in sys.argv
    items = json.load(open(args[0]))
    out_dir = args[1]
    pause = float(args[2]) if len(args) > 2 else (6 if console else 8)
    os.makedirs(out_dir, exist_ok=True)
    for item in items:
        target = os.path.join(out_dir, f"{item['name']}.png")
        if os.path.exists(target):  # already captured: lets an interrupted run resume
            continue
        if console:
            open_with_console(item["link"])
        else:
            subprocess.run(["steam", item["link"]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(pause)
        subprocess.run(["import", "-window", "root", target], check=True)
        print("captured", item["name"], flush=True)
    if console:
        subprocess.run(["xdotool", "key", "Escape"])


if __name__ == "__main__":
    main()
