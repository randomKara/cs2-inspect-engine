"""Converts the game's decompiled composite shaders (Vulkan GLSL 4.60) to WebGL2 (GLSL ES 3.00).

shaderdump (pipeline/shaderdump) writes one decompiled pixel shader per static combo of
csgo_customweapon. The engine runs them as they are, after these mechanical rewrites:

  - the uniform block struct becomes plain uniforms (`_Globals_.g_vColor0` -> `g_vColor0`);
  - separate `texture2D` + `sampler` objects become `sampler2D` uniforms. A texture read
    with two different samplers gets one uniform per pair (`g_tPattern_with_g_sTrilinearWrap`; GLSL reserves "__");
  - layout qualifiers WebGL2 rejects are dropped, and `saturate` is defined.

The metadata records, for each sampler2D uniform, which texture and which sampler state it
stands for, so the renderer can bind the right texture with the right filtering and wrapping.
"""

import glob
import json
import os
import re

# A uniform block instance: its type is the struct SPIRV-Cross named _<id>.
_BLOCK = re.compile(r"layout\([^)]*\)\s*uniform (_\d+) (\w+);\s*")
_TEXTURE = re.compile(r"layout\([^)]*\)\s*uniform texture2D (\w+);\s*")
_SAMPLER = re.compile(r"layout\([^)]*\)\s*uniform sampler (\w+);\s*")
_COMBINED = re.compile(r"sampler2D\((\w+), (\w+)\)")
_INPUT = re.compile(r"layout\(location = \d+\) in ")
_MEMBER = re.compile(r"^\s*(\w+) (\w+)(\[\d+\])?;\s*$")

_HEADER = """#version 300 es
precision highp float;
precision highp int;
#define saturate(x) clamp(x, 0.0, 1.0)
"""


def convert(source):
    """Returns (glsl_es_source, metadata) for one decompiled fragment shader."""
    body = source[source.index("#version 460") + len("#version 460"):]
    combos = re.search(r"// Static combos: (.*)", source)

    uniforms = []
    for block_type, instance in _BLOCK.findall(body):
        struct = re.search(rf"struct {block_type}\s*\{{([^}}]*)\}};\s*", body)
        for line in struct.group(1).splitlines():
            m = _MEMBER.match(line)
            if m:
                uniforms.append({"name": m.group(2), "type": m.group(1), "array": m.group(3) or ""})
        body = body.replace(struct.group(0), "")
        body = body.replace(f"{instance}.", "")
    body = _BLOCK.sub("", body)

    textures = _TEXTURE.findall(body)
    body = _TEXTURE.sub("", body)
    body = _SAMPLER.sub("", body)

    pairs = sorted(set(_COMBINED.findall(body)))
    samplers_per_texture = {}
    for tex, samp in pairs:
        samplers_per_texture.setdefault(tex, set()).add(samp)
    bindings = []
    for tex, samp in pairs:
        name = tex if len(samplers_per_texture[tex]) == 1 else f"{tex}_with_{samp}"
        bindings.append({"uniform": name, "texture": tex, "sampler": samp})
    lookup = {(b["texture"], b["sampler"]): b["uniform"] for b in bindings}
    body = _COMBINED.sub(lambda m: lookup[(m.group(1), m.group(2))], body)
    body = _INPUT.sub("in ", body)

    declarations = "".join(f"uniform {u['type']} {u['name']}{u['array']};\n" for u in uniforms)
    declarations += "".join(f"uniform sampler2D {b['uniform']};\n" for b in bindings)
    note = f"// Static combos: {combos.group(1)}\n" if combos else ""
    glsl = _HEADER + note + declarations + body.lstrip("\n")
    meta = {"uniforms": uniforms, "textures": bindings, "unusedTextures": sorted(set(textures) - {t for t, _ in pairs})}
    return glsl, meta


def static_combo_id(combos, values):
    """Mixed-radix id of a static combo, the first combo varying fastest (same as the game)."""
    combo_id, stride = 0, 1
    for c in combos:
        combo_id += (values.get(c["name"], c["min"]) - c["min"]) * stride
        stride *= c["max"] - c["min"] + 1
    return combo_id


def parse_combo_list(text):
    """Parses `shaderdump list` output into [{"name", "min", "max"}]."""
    combos = []
    for line in text.splitlines():
        m = re.match(r"(S_\w+) (-?\d+)\.\.(-?\d+)$", line.strip())
        if m:
            combos.append({"name": m.group(1), "min": int(m.group(2)), "max": int(m.group(3))})
    return combos


_PARAM = re.compile(r"^\s*(bool|int|float|float2|float3|float4) (\w+) <([^>]*)>;", re.M)
_DEFAULT = re.compile(r"Default[234]?\(([^)]*)\)")
_TEXTURE_DECL = re.compile(r"^\s*Texture2D (\w+) <([^>]*)>;", re.M)


def parse_parameters(vfx_text):
    """Reads parameter defaults and sRGB textures from VRF's shader reconstruction (.vfx).

    Returns (defaults, srgb_textures): name -> list of floats (first declaration wins),
    and the textures any combo declares with SrgbRead(true).
    """
    defaults = {}
    for kind, name, attrs in _PARAM.findall(vfx_text):
        if name in defaults:
            continue
        size = {"float2": 2, "float3": 3, "float4": 4}.get(kind, 1)
        m = _DEFAULT.search(attrs)
        values = [float(x) for x in m.group(1).split(",")] if m else []
        defaults[name] = (values + [0.0] * size)[:size] if size > 1 else (values or [0.0])[0]
    srgb = sorted({name for name, attrs in _TEXTURE_DECL.findall(vfx_text) if "SrgbRead(true)" in attrs})
    return defaults, srgb


def write_json(path, data):
    with open(path, "w") as f:
        json.dump(data, f, indent=1)


def build(dump_dir, combo_list_file, vfx_file, out_dir, name="csgo_customweapon", log=print):
    """Converts every dumped combo to <out_dir>/shaders/<name>/<id>.frag and writes its index.json."""
    combos = parse_combo_list(open(combo_list_file).read())
    defaults, srgb = parse_parameters(open(vfx_file).read())
    target = f"{out_dir}/shaders/{name}"
    os.makedirs(target, exist_ok=True)
    programs = {}
    for path in sorted(glob.glob(f"{dump_dir}/*.glsl")):
        combo_id = os.path.basename(path)[:-len(".glsl")]
        glsl, meta = convert(open(path).read())
        with open(f"{target}/{combo_id}.frag", "w") as f:
            f.write(glsl)
        programs[combo_id] = {"file": f"shaders/{name}/{combo_id}.frag", "textures": meta["textures"]}
    write_json(f"{target}/index.json", {
        "shader": name,
        "combos": combos,
        "defaults": defaults,
        "srgbTextures": srgb,
        "programs": programs,
    })
    log(f"{name}: {len(programs)} composite shaders")
