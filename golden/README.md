# Golden shots: reference images from CS2

The engine's paint math comes from the game files, but its lighting is its own. To check
the result against the real thing, and to tune the lighting, we capture reference images
from the game itself once per CS2 update, then compare the engine's renders to them.

## Plan

The capture uses only the official client and console commands, no plugin and no modified
server:

1. A headless X server runs on an NVIDIA GPU (`xorg-headless.conf`: a 1920×1080 virtual
   screen, no monitor).
2. A container (`Dockerfile`) runs the Steam client on that screen. The Steam UI uses Mesa
   in software (32-bit), CS2 uses the GPU through Vulkan (64-bit NVIDIA libraries bound
   from the host, as in `shot/run.sh`).
3. CS2 starts with `-novid -fullscreen -w 1920 -h 1080 -netconport 2121`.
4. For each reference item, the rig builds an inspect link carrying the item data
   (definition index, paint, seed, wear; the encoder is the inverse of `core/inspect.js`)
   and sends `csgo_econ_action_preview <hex>` through the console port. The game shows the
   item in its inspect view; the rig grabs the screen (`import -window root`).
5. `tests/golden/` keeps the list of items and, locally, the images (never committed:
   they are the game's output). A comparison script renders the same items with the
   engine and reports the differences.

Reference set (first version): a few seeds of AK-47 | Case Hardened (661, 151, 555, 321),
one paint of every style on the AK-47, the same Case Hardened seed on a pistol and a knife,
and three wear values.

## Status

Working on the test server (GTX 1060, driver 535), first run on 2026-11-05:

- headless X server on the GPU (`xorg-headless.conf`), Steam client and CS2 in the
  `skin-engine-cs2` container, signed in once with a QR code (Steam keeps the session);
- `capture.py` hands inspect links made by `encodeInspectLink` to Steam, which forwards them to
  the running game; the inspect view shows the item and the screen is grabbed (about 12 s per
  item, resumable);
- 200 captures of the 97 pattern-based skins listed in the CSPatterns guide (two seeds each),
  compared side by side with the engine's renders.

- gloves: two finishes of each of the eight glove types, and one finish across five wear values;
- charms: eight charms at patterns 1000 and 90000 (links carry the charm in the keychain slot of
  the item `keychain`, defindex 1355: `encodeInspectLink({ defindex: 1355, keychains: [...] })`).

What the captures fixed so far: inverted recipe conditions (`m_bPassWhenTrue`), the weapon scale
per shader stage (`g_flUvScale1` vs `g_flWeaponLength1 / 36`), iridescence, the lighting (a
procedural environment, calibrated on the mean color of six weapons), the glove wear curve and
tint colors, the charms' view and their pattern-driven colors, glitter.

Comparing: render the same items with the shot service (`/v1/shot`, same seed and wear; for
weapons `span = length^0.555 / 0.609` matches the game's framing) and put them side by side.

## Running it

```bash
# 1. X server on the GPU (host, as root)
sudo Xorg :7 -config golden/xorg-headless.conf -noreset -nolisten tcp -novtswitch -sharevts vt7 &

# 2. Steam + CS2 (the namespace option is needed by the Steam runtime; this container only)
docker build -t skin-engine-cs2 golden
docker run -d --name skin-cs2 -u $(id -u):$(id -g) --shm-size 2g \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  <GPU devices and driver libraries, as in shot/run.sh> \
  -v /tmp/.X11-unix/X7:/tmp/.X11-unix/X7 -e DISPLAY=:7 -e HOME=/home/steam \
  -v $STEAM_HOME:/home/steam -v "$CS2_DIR:/home/steam/.steam/debian-installation/steamapps/common/Counter-Strike Global Offensive" \
  skin-engine-cs2 steam -cef-disable-gpu -cef-disable-gpu-compositing -no-browser-sandbox
#    First run: sign in (screenshot the screen with `import -window root`, scan the QR code),
#    copy the install's appmanifest_730.acf into $STEAM_HOME/.steam/debian-installation/steamapps/.
docker exec -d skin-cs2 steam -applaunch 730 -novid -fullscreen -width 1920 -height 1080

# 3. Captures: items.json = [{"name", "link"}], links from core/inspect.js encodeInspectLink
docker exec skin-cs2 python3 /path/to/golden/capture.py items.json out_dir 9
```

Notes: the CS2 window may open off-screen (`xdotool windowmove <id> 0 0`); close the news panel
once. CS2 keeps the GPU busy: a screenshot service on the same GPU can lose its WebGL context
(the service recovers by itself). Running CS2 on the acceptor 3 account likely takes over that
account's game session while it runs.

## Scene backgrounds

`capture_bg.py` captures what the game shows behind an inspected item: each vanity map seen from
its inspect camera (`[PR#]cam_0`), without the menu's characters. Launch CS2 with
`-console +con_enable 1`, then `python3 capture_bg.py cams.json out_dir` in the container (about
70 s a map), and copy the images to `$WORK_DIR/scene_captures/` before `build.sh environments`.
