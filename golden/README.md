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

Working on the test server (GTX 1060, driver 535):

- headless X server with GPU acceleration: Vulkan renders and captures (checked with `vkcube`);
- the image; the Steam bootstrap installs.

Blocked:

- **User namespaces.** The Steam client refuses to start without user namespaces (its
  runtime uses bubblewrap). Docker's default seccomp profile forbids creating them, so the
  container needs `--security-opt seccomp=unconfined` (or a profile that allows `unshare`
  and `clone` with `CLONE_NEWUSER`), or Steam must run directly on the host. This lowers the
  isolation of that container, so it is the operator's call.
- **Login.** A Steam account that owns CS2 (free) must sign in once in the client; the
  client then remembers it. Signing in with a QR code from the Steam mobile app avoids
  typing a password: the rig can show the QR code as a screenshot.

## Running it (once unblocked)

```bash
sudo Xorg :7 -config golden/xorg-headless.conf -noreset -nolisten tcp -novtswitch -sharevts vt7 &
docker build -t skin-engine-cs2 golden
# then run the container with: the GPU (see shot/run.sh), /tmp/.X11-unix/X7, DISPLAY=:7,
# a persistent HOME for Steam, the CS2 install as a Steam library, and the namespace option above.
```
