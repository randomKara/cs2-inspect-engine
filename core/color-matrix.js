/**
 * The color matrices of Source 2 shader expressions: MatrixColorCorrect2, MatrixColorTint2 and
 * MatrixMultiply, as ValveResourceFormat implements them (VfxEvalFunctions.cs, MIT; checked
 * against its tests in tests/core.test.js).
 *
 * Matrices are 4x4 arrays of rows. Built in the row-vector convention of System.Numerics
 * (v' = v * M) and returned transposed, as the game does: the result applies to column vectors
 * (v' = M * v) and keeps its translation in the last column. toUniform() gives the array
 * WebGL needs for the game's shaders, which compute `vec4(rgb, 1) * matrix`.
 */

const LUMA = (() => {
  const w = [0.2125, 0.7154, 0.0721];
  const l = Math.hypot(...w);
  return w.map(x => x / l);
})();

const identity = () => [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const scale = ([x, y, z]) => [[x, 0, 0, 0], [0, y, 0, 0], [0, 0, z, 0], [0, 0, 0, 1]];
const translation = ([x, y, z]) => [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [x, y, z, 1]];
const transpose = m => m[0].map((_, j) => m.map(row => row[j]));

export function multiply(a, b) {
  return a.map(row => b[0].map((_, j) => row.reduce((sum, v, k) => sum + v * b[k][j], 0)));
}

/** System.Numerics Matrix4x4.CreateFromAxisAngle (row-vector convention). */
function axisAngle([x, y, z], angle) {
  const s = Math.sin(angle), c = Math.cos(angle);
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z;
  return [
    [xx + c * (1 - xx), xy - c * xy + s * z, xz - c * xz - s * y, 0],
    [xy - c * xy - s * z, yy + c * (1 - yy), yz - c * yz + s * x, 0],
    [xz - c * xz + s * y, yz - c * yz - s * x, zz + c * (1 - zz), 0],
    [0, 0, 0, 1],
  ];
}

// Rotation taking the luminance axis onto the z axis.
const ROTATION = (() => {
  const [x, y, z] = LUMA;
  const cross = [y * 1 - z * 0, z * 0 - x * 1, 0];
  const length = Math.hypot(...cross);
  return axisAngle(cross.map(c => c / length), Math.atan2(length, z));
})();

const apply = ([x, y, z], m) => [0, 1, 2].map(j => x * m[0][j] + y * m[1][j] + z * m[2][j] + m[3][j]);
const chain = (...ms) => ms.reduce(multiply);

/**
 * Contrast (around `offset`), brightness and saturation (around the luminance axis).
 * @param {number[]} csb  [contrast, saturation, brightness]
 * @param {number[]} offset  pivot of the contrast (the texture's average color)
 */
export function matrixColorCorrect2([contrast, saturation, brightness], offset) {
  const m = chain(
    translation(offset.map(v => -v)), scale([contrast, contrast, contrast]), translation(offset),
    scale([brightness, brightness, brightness]), scale(LUMA), ROTATION, scale([saturation, saturation, 1]),
    transpose(ROTATION), scale(LUMA.map(v => 1 / v)),
  );
  return transpose(m);
}

/** Tints towards a color while keeping luminance; strength scales the saturation change. */
export function matrixColorTint2(rgb, strength) {
  const max = Math.max(...rgb), min = Math.min(...rgb);
  const saturation = max === 0 ? 0 : (max - min) / max;
  const lumScale = scale(LUMA);
  const gray = apply(rgb, multiply(lumScale, ROTATION));
  const desat = 1 - saturation;
  const satFactor = 1 - saturation * saturation * strength;
  const m = chain(
    lumScale, ROTATION, translation([-gray[0], -gray[1], 0]), scale([desat, desat, satFactor]),
    translation([gray[0], gray[1], (1 - satFactor) * gray[2]]), transpose(ROTATION), scale(LUMA.map(v => 1 / v)),
  );
  return transpose(m);
}

/** The array for uniformMatrix4fv (no transpose) of a matrix used as `vec4(rgb, 1) * matrix`. */
export const toUniform = m => m.flat();

export { identity };
