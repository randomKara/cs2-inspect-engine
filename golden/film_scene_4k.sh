#!/bin/bash
# Films CS2's scenes in 4K, as the game shows them behind an inspected item, for the backgrounds
# (pipeline/skin_pipeline/environments.py reads them from $WORK/scene_videos/4k/).
#
#   golden/film_scene_4k.sh de_train_vanity de_dust2_vanity ...
#
# The rig (README.md) must run CS2 at 3840x2160 with the highest settings, and MSAA 4x rather than
# 8x: on a 6 GB card 8x leaves no memory for the textures, which then stream in at their lowest
# size. The X screen is enlarged without a restart: `xrandr --fb 3840x2160` on :7.
# Then, in the skin-cs2 container: CS2 launched with -width 3840 -height 2160 -console +con_enable 1,
# capture_scene.py and CONSOLE_TPL (the console's title bar, cropped at 4K) in /tmp/pano.
#
# Per scene: the still (<map>.png, capture_scene.py), then 40 s of the screen with the game slowed
# down (host_timescale TS: a GTX 1060 draws ~19 frames a second at 4K, slowed down to 0.4 the film
# is played back at a real 30), made into a 12 s seamless loop (1 s cross-fade): <map>.webm/.mp4
# (4K), <map>.1080.webm/.mp4 and <map>.poster.png (the loop's first frame, the still shown before
# it plays). The images are the game's output: keep them local, never commit them.
set -uo pipefail
OUT=${OUT:-$HOME/cs2data/work/scene_videos/4k}
TS=${TS:-0.4}
E=(-e DISPLAY=:7 -e CONSOLE_TPL=/tmp/pano/console_tpl_4k.png)
FF=(sudo docker run --rm -v "$OUT:/o" --entrypoint ffmpeg skin-ffmpeg -loglevel error -y)
console() {   # a console command through capture_scene.py's helpers
  sudo docker exec "${E[@]}" skin-cs2 python3 -c "
import sys; sys.argv=['x']; __file__='/tmp/pano/capture_scene.py'; src=open('/tmp/pano/capture_scene.py').read()
exec(src[:src.index('SETTLE =')]); console('$1')"
}
mkdir -p "$OUT"
for m in "$@"; do
  sudo docker exec "${E[@]}" -e SETTLE=40 skin-cs2 python3 /tmp/pano/capture_scene.py /tmp/pano/cams.json /tmp/pano/scenes4k "$m" | grep -q ready \
    || { echo "FAILED $m"; continue; }
  sudo docker cp "skin-cs2:/tmp/pano/scenes4k/$m.png" "$OUT/$m.png"
  console "host_timescale $TS" || { echo "FAILED timescale $m"; continue; }; sleep 3
  sudo docker run --rm --ipc host -v /tmp/.X11-unix:/tmp/.X11-unix -v "$OUT:/o" --entrypoint ffmpeg skin-ffmpeg -loglevel error \
    -f x11grab -draw_mouse 0 -framerate 30 -video_size 3840x2160 -i :7 -t 40 -c:v libx264 -crf 12 -preset ultrafast -y "/o/${m}_raw.mp4"
  console "host_timescale 1"
  L=12; F=1; raw="/o/${m}_raw.mp4"; o="/o/$m"
  "${FF[@]}" -i "$raw" -filter_complex \
    "[0:v]setpts=PTS*$TS,fps=30,trim=1:$((L + F + 1)),setpts=PTS-STARTPTS,split[a][b];[a]trim=$F:$((L + F)),setpts=PTS-STARTPTS[A];[b]trim=0:$F,setpts=PTS-STARTPTS[B];[A][B]xfade=transition=fade:duration=$F:offset=$((L - F)),format=yuv420p[v]" \
    -map "[v]" -c:v libvpx-vp9 -b:v 0 -crf 34 -row-mt 1 -tile-columns 2 -deadline good -cpu-used 2 -an "$o.webm" &&
  "${FF[@]}" -i "$raw" -vf "setpts=PTS*$TS,fps=30,trim=start=$((1 + F))" -frames:v 1 "$o.poster.png" &&
  "${FF[@]}" -i "$o.webm" -c:v libx264 -crf 24 -preset slow -pix_fmt yuv420p -movflags +faststart -an "$o.mp4" &&
  "${FF[@]}" -i "$o.webm" -vf scale=1920:1080:flags=lanczos -c:v libvpx-vp9 -b:v 0 -crf 33 -row-mt 1 -deadline good -cpu-used 2 -an "$o.1080.webm" &&
  "${FF[@]}" -i "$o.webm" -vf scale=1920:1080:flags=lanczos -c:v libx264 -crf 23 -preset slow -pix_fmt yuv420p -movflags +faststart -an "$o.1080.mp4" &&
  sudo rm -f "$OUT/${m}_raw.mp4" && echo "filmed $m" || echo "FAILED encode $m"
done
