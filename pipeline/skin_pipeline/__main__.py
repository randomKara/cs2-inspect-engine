"""Command line of the pipeline. Run through pipeline/build.sh, which sets up the containers.

    python -m skin_pipeline build   --game DIR --work DIR --out DIR [--weapons a,b] [--paints a,b] [--max-texture N]
                                    [--stickers all|ids] [--only-stickers] [--only-thumbs]
    python -m skin_pipeline shaders --name NAME --dump DIR --combos FILE --vfx FILE --out DIR
    python -m skin_pipeline environments --game DIR --work DIR --out DIR
    python -m skin_pipeline variants --work DIR --out DIR [--workers N]
"""

import argparse

from . import environments, shaders, textures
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
    b.add_argument("--stickers", help='sticker kit ids, comma-separated, or "all"')
    b.add_argument("--only-stickers", action="store_true", help="build the stickers only")
    b.add_argument("--agents", help='agent item names (item_<defindex>), comma-separated, or "all"')
    b.add_argument("--inspects", action="store_true", help="the first-person inspect animations")
    b.add_argument("--only-thumbs", action="store_true", help="the inventory images (thumbs.json) of the items built")

    s = sub.add_parser("shaders", help="convert dumped composite shaders to WebGL2")
    s.add_argument("--name", default="csgo_customweapon", help="shader name (assets/shaders/<name>/)")
    s.add_argument("--dump", required=True, help="folder of <combo id>.glsl written by shaderdump")
    s.add_argument("--combos", required=True, help="output of `shaderdump list`")
    s.add_argument("--vfx", required=True, help="VRF reconstruction of csgo_customweapon (.vfx)")
    s.add_argument("--out", required=True)

    e = sub.add_parser("environments", help="backgrounds and lighting from the game's menu scenes")
    e.add_argument("--game", required=True)
    e.add_argument("--work", required=True)
    e.add_argument("--out", required=True)

    v = sub.add_parser("variants", help="complete an asset folder: the textures' missing sizes and AVIF copies")
    v.add_argument("--work", required=True)
    v.add_argument("--out", required=True)
    v.add_argument("--workers", type=int, default=4)

    args = parser.parse_args()
    split = lambda v: [x for x in v.split(",") if x] if v else None
    if args.command == "build":
        ids = "all" if args.stickers == "all" else [int(x) for x in split(args.stickers) or []]
        Build(args.game, args.work, args.out, max_texture=args.max_texture).run(
            split(args.weapons), split(args.paints), sticker_ids=ids, only_stickers=args.only_stickers, agent_names=split(args.agents),
            inspect_clips=args.inspects, only_thumbs=args.only_thumbs)
    elif args.command == "variants":
        store = textures.TextureStore(None, args.work, args.out, workers=args.workers)
        textures.relink(args.out, store.add_variants())
    elif args.command == "environments":
        environments.build(f"{args.game}/game/csgo", args.work, args.out)
    else:
        shaders.build(args.dump, args.combos, args.vfx, args.out, name=args.name)


if __name__ == "__main__":
    main()
