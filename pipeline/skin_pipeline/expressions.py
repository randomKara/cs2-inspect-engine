"""Decodes the compiled expressions of materials (Source 2 "VfxEval" bytecode) to text.

A compiled material can compute some of its parameters at draw time from a render attribute:
charms, for instance, set their hue from their pattern ("$KeychainSeed"). The material stores
each one as bytecode for a small stack machine; this module turns it back into an expression
the engine evaluates (core/expression.js), e.g. "lerp(0, 45, $KeychainSeed)".

The opcodes and the function table follow ValveResourceFormat's VfxEval (MIT). Only what
materials use is supported: constants, attributes, arithmetic, comparisons, function calls,
swizzles and local variables. Branches raise ValueError.
"""

import struct

# Function table, in bytecode order: (name, argument count).
FUNCTIONS = [
    ("sin", 1), ("cos", 1), ("tan", 1), ("frac", 1), ("floor", 1), ("ceil", 1), ("saturate", 1),
    ("clamp", 3), ("lerp", 3), ("dot4", 2), ("dot3", 2), ("dot2", 2), ("log", 1), ("log2", 1),
    ("log10", 1), ("exp", 1), ("exp2", 1), ("sqrt", 1), ("rsqrt", 1), ("sign", 1), ("abs", 1),
    ("pow", 2), ("step", 2), ("smoothstep", 3), ("float4", 4), ("float3", 3), ("float2", 2),
    ("time", 0), ("min", 2), ("max", 2), ("SrgbLinearToGamma", 1), ("SrgbGammaToLinear", 1),
    ("random", 2), ("normalize", 1), ("length", 1), ("sqr", 1), ("rotation2d", 1),
    ("rotate2d", 2), ("sincos", 1),
]
OPERATORS = {0x0D: "==", 0x0E: "!=", 0x0F: ">", 0x10: ">=", 0x11: "<", 0x12: "<=",
             0x13: "+", 0x14: "-", 0x15: "*", 0x16: "/", 0x17: "%"}


def murmur2(data, seed=0x31415926):
    """MurmurHash2, as Source 2 hashes attribute names (lower case)."""
    m, h = 0x5BD1E995, (seed ^ len(data)) & 0xFFFFFFFF
    i = 0
    while len(data) - i >= 4:
        k = struct.unpack_from("<I", data, i)[0]
        k = (k * m) & 0xFFFFFFFF
        k ^= k >> 24
        k = (k * m) & 0xFFFFFFFF
        h = ((h * m) & 0xFFFFFFFF) ^ k
        i += 4
    rest = data[i:]
    if len(rest) == 3:
        h ^= rest[2] << 16
    if len(rest) >= 2:
        h ^= rest[1] << 8
    if rest:
        h = ((h ^ rest[0]) * m) & 0xFFFFFFFF
    h ^= h >> 13
    h = (h * m) & 0xFFFFFFFF
    return h ^ (h >> 15)


def decode(code, attributes=()):
    """Bytecode -> expression text. attributes: names the expression may read (e.g. "$KeychainSeed")."""
    names = {murmur2(n.lower().encode()): n for n in attributes}
    stack, local_values, pos = [], {}, 0
    while pos < len(code):
        op = code[pos]
        pos += 1
        if op == 0x00:  # end
            break
        if op == 0x07:  # float constant
            stack.append(f"{struct.unpack_from('<f', code, pos)[0]:.6g}")
            pos += 4
        elif op in (0x19, 0x1D):  # render attribute / material parameter, by name hash
            key = struct.unpack_from("<I", code, pos)[0]
            pos += 4
            if key not in names:
                raise ValueError(f"unknown attribute hash {key:08x}")
            stack.append(names[key])
        elif op in OPERATORS:
            right, left = stack.pop(), stack.pop()
            stack.append(f"({left} {OPERATORS[op]} {right})")
        elif op == 0x18:
            stack.append(f"(-{stack.pop()})")
        elif op == 0x06:  # function call
            name, count = FUNCTIONS[code[pos]]
            pos += 2
            args = [stack.pop() for _ in range(count)][::-1]
            stack.append(f"{name}({', '.join(args)})")
        elif op == 0x08:  # store local
            local_values[code[pos]] = stack.pop()
            pos += 1
        elif op == 0x09:  # load local
            stack.append(local_values[code[pos]])
            pos += 1
        elif op == 0x1E:  # swizzle
            mask = code[pos]
            pos += 1
            letters = "".join("xyzw"[(mask >> (2 * k)) & 3] for k in range(4))
            while len(letters) > 1 and letters[-1] == letters[-2]:
                letters = letters[:-1]
            stack.append(f"{stack.pop()}.{letters}")
        else:
            raise ValueError(f"unsupported opcode 0x{op:02x}")
    if len(stack) != 1:
        raise ValueError("malformed expression")
    return stack[0]
