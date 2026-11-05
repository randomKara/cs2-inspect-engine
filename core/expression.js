/**
 * Evaluates the material expressions the pipeline decodes from the game's compiled materials
 * (pipeline/skin_pipeline/expressions.py), e.g. a charm's "lerp(0, 45, $KeychainSeed)".
 *
 * A small recursive-descent parser over numbers, variables ($Name), + - * / %, comparisons,
 * unary minus, function calls and swizzles (.x .xy). Nothing is passed to eval(). Vectors are
 * arrays; arithmetic works per component.
 */

const FUNCTIONS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, floor: Math.floor, ceil: Math.ceil, abs: Math.abs,
  sqrt: Math.sqrt, exp: Math.exp, exp2: x => 2 ** x, log: Math.log, log2: Math.log2, log10: Math.log10,
  sign: Math.sign, rsqrt: x => 1 / Math.sqrt(x), sqr: x => x * x, min: Math.min, max: Math.max,
  frac: x => x - Math.floor(x),
  saturate: x => Math.min(1, Math.max(0, x)),
  clamp: (x, a, b) => Math.min(b, Math.max(a, x)),
  lerp: (a, b, t) => a + (b - a) * t,
  pow: (a, b) => a ** b,
  step: (edge, x) => (x >= edge ? 1 : 0),
  smoothstep: (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); },
};
const VECTORS = { float2: 2, float3: 3, float4: 4 };
const OPS = {
  "+": (a, b) => a + b, "-": (a, b) => a - b, "*": (a, b) => a * b, "/": (a, b) => a / b, "%": (a, b) => a % b,
  "==": (a, b) => +(a === b), "!=": (a, b) => +(a !== b), ">": (a, b) => +(a > b), ">=": (a, b) => +(a >= b),
  "<": (a, b) => +(a < b), "<=": (a, b) => +(a <= b),
};
const PRECEDENCE = { "==": 1, "!=": 1, ">": 1, ">=": 1, "<": 1, "<=": 1, "+": 2, "-": 2, "*": 3, "/": 3, "%": 3 };

/** Applies f per component when an argument is a vector. */
function map(f, args) {
  const n = Math.max(...args.map(a => (Array.isArray(a) ? a.length : 1)));
  if (n === 1 && !args.some(Array.isArray)) return f(...args);
  return Array.from({ length: n }, (_, i) => f(...args.map(a => (Array.isArray(a) ? a[i] ?? 0 : a))));
}

const TOKEN = /\s*(\d+\.?\d*(?:e[-+]?\d+)?|\.\d+(?:e[-+]?\d+)?|\$[A-Za-z_]\w*(?:\$[A-Za-z_]\w*)*|[A-Za-z_]\w*|==|!=|>=|<=|[-+*/%<>(),.])/gy;

function tokenize(text) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  let m;
  while (TOKEN.lastIndex < text.length && (m = TOKEN.exec(text))) tokens.push(m[1]);
  if (TOKEN.lastIndex < text.trimEnd().length) throw new Error(`cannot read expression "${text}"`);
  return tokens;
}

/**
 * @param {string} text  expression
 * @param {object} vars  variable name (with its $; "$bone_upvector$liquid_surface" for a bone's) -> number or vector
 * @returns {number|number[]}
 */
export function evaluate(text, vars = {}) {
  const tokens = tokenize(text);
  let pos = 0;
  const peek = () => tokens[pos];
  const take = expected => {
    const t = tokens[pos++];
    if (expected && t !== expected) throw new Error(`expected "${expected}" in "${text}"`);
    return t;
  };

  function primary() {
    const t = take();
    let value;
    if (t === "(") { value = binary(0); take(")"); }
    else if (t === "-") value = map(x => -x, [primary()]);
    else if (/^[\d.]/.test(t)) value = Number(t);
    else if (t.startsWith("$")) {
      if (!(t in vars)) throw new Error(`unknown variable ${t}`);
      value = vars[t];
    } else if (peek() === "(") {
      take("(");
      const args = [];
      if (peek() !== ")") { args.push(binary(0)); while (peek() === ",") { take(","); args.push(binary(0)); } }
      take(")");
      if (VECTORS[t]) value = args.flat().slice(0, VECTORS[t]);
      else if (FUNCTIONS[t]) value = map(FUNCTIONS[t], args);
      else throw new Error(`unknown function ${t}`);
    } else throw new Error(`unexpected "${t}" in "${text}"`);
    while (peek() === ".") {  // swizzle
      take(".");
      const v = Array.isArray(value) ? value : [value];
      const picked = [...take()].map(c => v["xyzw".indexOf(c)] ?? 0);
      value = picked.length === 1 ? picked[0] : picked;
    }
    return value;
  }

  function binary(minPrecedence) {
    let left = primary();
    while (PRECEDENCE[peek()] > minPrecedence) {
      const op = take();
      const right = binary(PRECEDENCE[op]);
      left = map(OPS[op], [left, right]);
    }
    return left;
  }

  const result = binary(0);
  if (pos !== tokens.length) throw new Error(`unexpected "${peek()}" in "${text}"`);
  return result;
}
