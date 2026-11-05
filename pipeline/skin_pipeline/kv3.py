"""Parser for KeyValues3 text files (.vcompmat, .vmdl and other decompiled Source 2 resources).

Only the text encoding is supported, which is what Source2Viewer-CLI writes when it
decompiles a resource. The parser maps KV3 onto plain Python values:

    { k = v }        -> dict
    [ a, b ]         -> list
    "text" / \"\"\"   -> str
    1, 1.5           -> int / float
    true / false     -> bool
    null             -> None
    #[ 01 ff ]       -> bytes
    flag:"value"     -> the value, the flag (resource_name, soundevent...) is dropped
"""

import re

_TOKEN = re.compile(
    r"""
    (?P<ws>\s+|//[^\n]*|/\*.*?\*/)
  | (?P<multiline>\"\"\"\n?(?P<mtext>.*?)\n?\"\"\")
  | (?P<string>"(?P<stext>(?:[^"\\]|\\.)*)")
  | (?P<binary>\#\[(?P<btext>[^\]]*)\])
  | (?P<punct>[{}\[\]=,])
  | (?P<flag>[A-Za-z_][A-Za-z0-9_]*:(?=["A-Za-z_\[{#]))
  | (?P<atom>[^\s{}\[\]=,"]+)
    """,
    re.VERBOSE | re.DOTALL,
)

_UNESCAPE = re.compile(r"\\(.)")


class KV3Error(ValueError):
    pass


def _tokens(text):
    pos = 0
    while pos < len(text):
        m = _TOKEN.match(text, pos)
        if not m:
            raise KV3Error(f"unexpected character at offset {pos}: {text[pos:pos + 20]!r}")
        pos = m.end()
        kind = m.lastgroup
        if kind == "ws" or kind == "flag":
            continue
        if kind == "multiline":
            yield "str", m.group("mtext")
        elif kind == "string":
            yield "str", _UNESCAPE.sub(r"\1", m.group("stext"))
        elif kind == "binary":
            yield "bytes", bytes.fromhex(m.group("btext"))
        elif kind == "punct":
            yield m.group("punct"), None
        else:
            yield "atom", m.group("atom")


def _atom(word):
    if word == "true":
        return True
    if word == "false":
        return False
    if word == "null":
        return None
    try:
        return int(word)
    except ValueError:
        pass
    try:
        return float(word)
    except ValueError:
        return word  # bare identifier, e.g. an enum value


class _Parser:
    def __init__(self, text):
        self.tokens = list(_tokens(text))
        self.i = 0

    def peek(self):
        return self.tokens[self.i] if self.i < len(self.tokens) else (None, None)

    def take(self, expected=None):
        tok = self.peek()
        if expected and tok[0] != expected:
            raise KV3Error(f"expected {expected!r}, got {tok!r} at token {self.i}")
        self.i += 1
        return tok

    def value(self):
        kind, val = self.take()
        if kind == "{":
            obj = {}
            while self.peek()[0] != "}":
                key_kind, key = self.take()
                if key_kind not in ("atom", "str"):
                    raise KV3Error(f"bad key {key!r}")
                self.take("=")
                obj[key] = self.value()
                if self.peek()[0] == ",":
                    self.take()
            self.take("}")
            return obj
        if kind == "[":
            items = []
            while self.peek()[0] != "]":
                items.append(self.value())
                if self.peek()[0] == ",":
                    self.take()
            self.take("]")
            return items
        if kind in ("str", "bytes"):
            return val
        if kind == "atom":
            return _atom(val)
        raise KV3Error(f"unexpected token {kind!r}")


def loads(text):
    """Parses a KV3 text document and returns its root value."""
    if text.startswith("<!--"):
        text = text[text.index("-->") + 3:]
    return _Parser(text).value()


def load(path):
    with open(path, encoding="utf-8") as f:
        return loads(f.read())
