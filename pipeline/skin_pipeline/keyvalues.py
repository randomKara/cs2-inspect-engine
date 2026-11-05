"""Parser for classic KeyValues text (items_game.txt, and .vmat files as VRF decompiles them).

    "key"  "value"
    "key"  { ... }

Repeated keys are common in items_game.txt (for instance several "paint_kits" blocks).
Repeated blocks are merged into one dict; for repeated plain values the last one wins.
Platform conditionals such as [$WIN32] are ignored.
"""

import re

_TOKEN = re.compile(
    r"""
    (?P<ws>\s+|//[^\n]*)
  | (?P<cond>\[[^\]\n]*\])
  | (?P<string>"(?P<stext>(?:[^"\\]|\\.)*)")
  | (?P<punct>[{}])
  | (?P<word>[^\s{}"]+)
    """,
    re.VERBOSE,
)


def _tokens(text):
    pos = 0
    while pos < len(text):
        m = _TOKEN.match(text, pos)
        pos = m.end()
        kind = m.lastgroup
        if kind in ("ws", "cond"):
            continue
        if kind == "string":
            yield "str", m.group("stext").replace('\\"', '"')
        elif kind == "punct":
            yield m.group("punct"), None
        else:
            yield "str", m.group("word")


def _merge(obj, key, value):
    if isinstance(value, dict) and isinstance(obj.get(key), dict):
        for k, v in value.items():
            _merge(obj[key], k, v)
    else:
        obj[key] = value


def loads(text):
    """Parses KeyValues text and returns a dict of its top-level keys."""
    stack = [{}]   # open blocks, innermost last
    keys = []      # key of each open block except the root
    pending_key = None
    for kind, val in _tokens(text):
        if kind == "{":
            keys.append(pending_key)
            stack.append({})
            pending_key = None
        elif kind == "}":
            block = stack.pop()
            _merge(stack[-1], keys.pop(), block)
        elif pending_key is None:
            pending_key = val
        else:
            _merge(stack[-1], pending_key, val)
            pending_key = None
    return stack[0]


def load(path):
    with open(path, encoding="utf-8-sig", errors="replace") as f:
        return loads(f.read())
