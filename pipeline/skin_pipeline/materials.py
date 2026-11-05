"""Reads compiled materials (.vmat_c): the parameter values exactly as the game loads them.

Source2Viewer-CLI prints the DATA block of a compiled material as KV3 text; it holds the
shader name, every F_* / g_* parameter and the compiled texture of each g_t* slot. Reading
it is faster than decompiling the material and has no side effect (decompiling a material
also exports all its textures).
"""

import re
from dataclasses import dataclass, field

from . import expressions, kv3, vrf


@dataclass
class Material:
    shader: str = ""
    features: dict = field(default_factory=dict)    # F_* static switches, ints
    params: dict = field(default_factory=dict)      # g_* values: number or list of numbers
    textures: dict = field(default_factory=dict)    # g_t* -> compiled texture path (.vtex)
    attributes: dict = field(default_factory=dict)  # e.g. composite_inputs -> .vmat path
    dynamic: dict = field(default_factory=dict)     # g_* computed at draw time: name -> expression text

    def values(self):
        """All values as one dict, textures as {"texture": path} (the recipe format)."""
        out = dict(self.features)
        out.update(self.params)
        out.update({k: {"texture": v} for k, v in self.textures.items()})
        return out


def from_data(data):
    mat = Material(shader=data.get("m_shaderName", ""))
    for p in data.get("m_intParams", []):
        target = mat.features if p["m_name"].startswith("F_") else mat.params
        target[p["m_name"]] = p["m_nValue"]
    for p in data.get("m_floatParams", []):
        mat.params[p["m_name"]] = round(p["m_flValue"], 6)
    for p in data.get("m_vectorParams", []):
        mat.params[p["m_name"]] = [round(x, 6) for x in p["m_value"]]
    for p in data.get("m_textureParams", []):
        if p.get("m_pValue"):
            mat.textures[p["m_name"]] = p["m_pValue"]
    for p in data.get("m_stringAttributes", []):
        mat.attributes[p["m_name"]] = p["m_value"].replace("\\", "/")
    # numeric attributes (gloves: "left", "seed_offset"); a text attribute of the same name wins
    for p in data.get("m_intAttributes", []):
        mat.attributes.setdefault(p["m_name"], p["m_nValue"])
    for p in data.get("m_floatAttributes", []):
        mat.attributes.setdefault(p["m_name"], round(p["m_flValue"], 6))
    used = data.get("m_renderAttributesUsed", [])
    for p in data.get("m_dynamicParams", []):
        try:
            mat.dynamic[p["m_name"]] = expressions.decode(p["m_value"], used)
        except ValueError:
            pass  # an expression the engine cannot evaluate (e.g. with branches): the static value stays
    mat.params.pop("MaterialLayerReferenceShaderId_1", None)
    return mat


_FILE = re.compile(r"^\[\d+/\d+\] (\S+)$", re.M)
_DATA = '--- Data for block "DATA" ---'


def read_compiled(vpk, paths, batch=200):
    """Reads compiled materials from the VPK. paths: '.vmat' resource names. Returns path -> Material."""
    out = {}
    paths = sorted(set(paths))
    for i in range(0, len(paths), batch):
        chunk = [p + "_c" for p in paths[i:i + batch]]
        text = vrf.dump_blocks(vpk, chunk, "DATA")
        heads = list(_FILE.finditer(text))
        for n, head in enumerate(heads):
            end = heads[n + 1].start() if n + 1 < len(heads) else len(text)
            section = text[head.end():end]
            if _DATA not in section:
                continue
            body = section[section.index(_DATA) + len(_DATA):]
            name = head.group(1)[:-2]  # strip "_c"
            if name in paths[i:i + batch]:
                out[name] = from_data(kv3.loads(body.strip()))
    return out
