"""Captures reference shots in CS2 (runs inside the skin-engine-cs2 container, game running).

    python3 golden/capture.py items.json out_dir [seconds_per_item]

items.json: [{"name": "...", "link": "steam://rungame/730/.../+csgo_econ_action_preview%20<hex>"}].
Each link is handed to the running Steam client, which forwards it to the game: the game
opens its inspect view on that item. After a pause the whole screen is grabbed.
"""

import json
import os
import subprocess
import sys
import time


def main():
    items = json.load(open(sys.argv[1]))
    out_dir = sys.argv[2]
    pause = float(sys.argv[3]) if len(sys.argv) > 3 else 8
    os.makedirs(out_dir, exist_ok=True)
    for item in items:
        target = os.path.join(out_dir, f"{item['name']}.png")
        if os.path.exists(target):  # already captured: lets an interrupted run resume
            continue
        subprocess.run(["steam", item["link"]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(pause)
        subprocess.run(["import", "-window", "root", target], check=True)
        print("captured", item["name"], flush=True)


if __name__ == "__main__":
    main()
