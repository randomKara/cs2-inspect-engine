/**
 * Texture coordinate transforms of the csgo_customweapon composite shader.
 *
 * The game does not place a pattern with a plain matrix: every input is first
 * rounded to the hundredth, then the texture is rotated around the centre of
 * the unit square and offset. This is a line-by-line port of the compiled
 * expression of g_vPatternTexCoordXform0/1 (the wear, grunge and overlay
 * transforms use the same expression with their own inputs).
 *
 * The result is a 2x3 matrix stored as two rows, used in the shader as
 *   u' = dot(uv, row0.xy) + row0.w
 *   v' = dot(uv, row1.xy) + row1.w
 */

/** The shader rounds inputs this way: floor((v + 0.005) * 100) / 100. */
export const roundHundredth = v => Math.floor((v + 0.005) * 100) / 100;

/**
 * @param {number} scale     texture scale, already multiplied by the weapon size factor
 * @param {number} rotation  rotation in degrees
 * @param {number} offsetX
 * @param {number} offsetY
 * @returns {Float32Array} 8 floats: row0 (a, b, 0, tx) then row1 (c, d, 0, ty)
 */
export function texCoordTransform(scale, rotation, offsetX, offsetY) {
  const s = roundHundredth(scale);
  const angle = (roundHundredth(rotation) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  // Translation that keeps the rotation centred on (0.5, 0.5) of the scaled square.
  const half = 0.5 / (s !== 0 ? s : 1);
  const cosNeg = Math.cos(-angle);
  const sinNeg = Math.sin(-angle);
  const cx = half * cosNeg - half * sinNeg;
  const cy = cx * sinNeg + half * cosNeg;

  const tx = s * cos * cx + s * -sin * cy + (roundHundredth(offsetX) - 0.5);
  const ty = s * sin * cx + s * cos * cy + (roundHundredth(offsetY) - 0.5);
  return new Float32Array([cos * s, -sin * s, 0, tx, sin * s, cos * s, 0, ty]);
}

/** Applies a transform to one UV pair (handy for tests and CPU-side tools). */
export function applyTransform(m, u, v) {
  return [u * m[0] + v * m[1] + m[3], u * m[4] + v * m[5] + m[7]];
}
