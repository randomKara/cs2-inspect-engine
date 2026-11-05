/**
 * Background presets, shared by <skin-viewer> (CSS behind its transparent canvas) and the
 * screenshot service (painted under the render). Each is a radial gradient: three colors from
 * the centre (slightly above the middle) to the corners.
 */
export const BACKGROUNDS = {
  studio: ["#36424f", "#1b2029", "#0c0f13"],
  night: ["#232c3d", "#0d121b", "#05070b"],
  dusk: ["#4d3a44", "#22181e", "#0d090b"],
  forest: ["#2f4239", "#16211c", "#0a0f0d"],
  light: ["#ffffff", "#e8ecf1", "#c9d0da"],
};

/** CSS for a preset name, a color ("#1a1d22") or "transparent"; null when unknown. */
export function backgroundCss(value) {
  if (!value || value === "transparent") return "transparent";
  const colors = BACKGROUNDS[value];
  if (colors) return `radial-gradient(ellipse 75% 65% at 50% 40%, ${colors[0]} 0%, ${colors[1]} 55%, ${colors[2]} 100%)`;
  return /^#[0-9a-f]{3,8}$/i.test(value) ? value : null;
}

/** Paints a preset (or a color) on a 2D canvas context of the given size. */
export function paintBackground(ctx, value, width, height) {
  const colors = BACKGROUNDS[value];
  if (!colors) {
    if (!/^#[0-9a-f]{3,8}$/i.test(value ?? "")) return;
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, width, height);
    return;
  }
  // an ellipse 75% x 65% of the size, centred at (50%, 40%): a circle scaled vertically
  const rx = width * 0.75, ry = height * 0.65;
  ctx.save();
  ctx.translate(width / 2, height * 0.4);
  ctx.scale(1, ry / rx);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
  g.addColorStop(0, colors[0]);
  g.addColorStop(0.55, colors[1]);
  g.addColorStop(1, colors[2]);
  ctx.fillStyle = g;
  ctx.fillRect(-width, -height * 4, width * 2, height * 8);
  ctx.restore();
}

/**
 * The three sRGB colors (0-1) of a preset (or a color, three times), for the engine's
 * setBackdrop(); null for "transparent" or an unknown value.
 */
export function backgroundColors(value) {
  const hex = h => {
    const x = h.length <= 5 ? h.slice(1, 4).split("").map(c => c + c).join("") : h.slice(1, 7);
    return [0, 2, 4].map(i => parseInt(x.slice(i, i + 2), 16) / 255);
  };
  if (BACKGROUNDS[value]) return BACKGROUNDS[value].map(hex);
  return /^#[0-9a-f]{3,8}$/i.test(value ?? "") ? [hex(value), hex(value), hex(value)] : null;
}
