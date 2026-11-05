"""Command line of the pipeline. Run through pipeline/build.sh, which sets up the containers.

    python -m skin_pipeline build   --game DIR --work DIR --out DIR [--weapons a,b] [--paints a,b] [--max-texture N]
    python -m skin_pipeline shaders --name NAME --dump DIR --combos FILE --vfx FILE --out DIR
"""

import argparse

from . import shaders
from .build import Build


def main():
    parser = argparse.ArgumentParser(prog="skin_pipeline")
    sub = parser.add_subparsers(dest="command", required=True)

    b = sub.add_parser("build", help="weapons, paints, meshes and textures")
    b.add_argument("--game", required=True, help="CS2 install folder (contains game/csgo)")
    b.add_argument("--work", required=True, help="scratch folder for extracted files")
    b.add_argument("--out", required=True, help="asset folder to write")
    b.add_argument("--weapons", help="comma-separated weapon names (default: all used by the paints)")
    b.add_argument("--paints", help="comma-separated paint names (default: all)")
    b.add_argument("--max-texture", type=int, default=2048)

    s = sub.add_parser("shaders", help="convert dumped composite shaders to WebGL2")
    s.add_argument("--name", default="csgo_customweapon", help="shader name (assets/shaders/<name>/)")
    s.add_argument("--dump", required=True, help="folder of <combo id>.glsl written by shaderdump")
    s.add_argument("--combos", required=True, help="output of `shaderdump list`")
    s.add_argument("--vfx", required=True, help="VRF reconstruction of csgo_customweapon (.vfx)")
    s.add_argument("--out", required=True)

    args = parser.parse_args()
    split = lambda v: [x for x in v.split(",") if x] if v else None
    if args.command == "build":
        Build(args.game, args.work, args.out, max_texture=args.max_texture).run(split(args.weapons), split(args.paints))
    else:
        shaders.build(args.dump, args.combos, args.vfx, args.out, name=args.name)


if __name__ == "__main__":
    main()
