/**
 * Composite passes: paints the weapon's textures on the GPU, as the game does.
 *
 * The pixel shaders are the game's own csgo_customweapon combos, converted to WebGL2 by the
 * pipeline (assets/shaders/<combo id>.frag). The vertex shader below is a port of the
 * game's: it draws the unit UV square and computes the pattern, wear, grunge and overlay
 * coordinates once per vertex. Its uniforms are prefixed vs_: the game's vertex and pixel
 * shaders compute the same transforms with different weapon scales (core/shader-values.js).
 */

import { compileProgram, createRenderTarget, createSampler, createTextureArray, setUniform } from "./gl.js";

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aUv;
uniform vec4 vs_g_vPatternTexCoordXform0, vs_g_vPatternTexCoordXform1;
uniform vec4 vs_g_vWearTexCoordXform0, vs_g_vWearTexCoordXform1;
uniform vec4 vs_g_vGrungeTexCoordXform0, vs_g_vGrungeTexCoordXform1;
uniform vec4 vs_g_vOverlayTexCoordXform0, vs_g_vOverlayTexCoordXform1;
uniform int vs_g_bOverlayUsesPatternUVs, vs_g_bOverlayUsesUniqueUVs;
out vec4 input_0;
out vec4 input_1;
out vec4 input_2;
out vec2 input_3;

vec2 xform(vec2 uv, vec4 row0, vec4 row1) {
  return vec2(dot(uv, row0.xy) + row0.w, dot(uv, row1.xy) + row1.w);
}

void main() {
  vec2 pattern = xform(aUv, vs_g_vPatternTexCoordXform0, vs_g_vPatternTexCoordXform1);
  vec2 overlay = aUv;
  if (vs_g_bOverlayUsesPatternUVs != 0) {
    overlay = vs_g_bOverlayUsesUniqueUVs != 0 ? xform(aUv, vs_g_vOverlayTexCoordXform0, vs_g_vOverlayTexCoordXform1) : pattern;
  }
  input_0 = vec4(1.0);  // vertex color: white
  input_1 = vec4(aUv, pattern);
  input_2 = vec4(xform(aUv, vs_g_vWearTexCoordXform0, vs_g_vWearTexCoordXform1),
                 xform(aUv, vs_g_vGrungeTexCoordXform0, vs_g_vGrungeTexCoordXform1));
  input_3 = overlay;
  gl_Position = vec4(aUv * 2.0 - 1.0, 0.0, 1.0);
}
`;

// csgo_customglove, S_BACKWARDS_COMPATIBILITY = 0: the pixel shader only reads the mesh UV.
const GLOVE_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aUv;
out vec4 input_0;

void main() {
  input_0 = vec4(aUv, aUv);
  gl_Position = vec4(aUv * 2.0 - 1.0, 0.0, 1.0);
}
`;

// csgo_customglove, S_BACKWARDS_COMPATIBILITY = 1 (recent glove paints): a port of the game's
// vertex shader, which computes the pattern, layer, damage and grime coordinates.
const MODERN_GLOVE_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aUv;
uniform vec2 g_vUvScale1, g_vUvOffset1, g_vUvScale2, g_vUvOffset2, g_vUvScale3, g_vUvOffset3, g_vUvScale4, g_vUvOffset4;
uniform vec4 g_vDamageTexCoordXform0, g_vDamageTexCoordXform1, g_vGrimeTexCoordXform0, g_vGrimeTexCoordXform1;
uniform vec4 g_vPatternTexCoordXform0, g_vPatternTexCoordXform1;
uniform vec2 g_vPatternTexCoordScale;
uniform int g_bFlipFixup;
uniform float g_fPatternNormalDistortion;
out vec4 input_0;
out vec4 input_1;
out vec4 input_2;
out vec4 input_3;
out vec4 input_4;
out vec3 input_5;
out vec4 input_6;

vec2 xform(vec2 uv, vec4 row0, vec4 row1) {
  return vec2(dot(uv, row0.xy) + row0.w, dot(uv, row1.xy) + row1.w);
}

void main() {
  vec2 flipped = g_bFlipFixup != 0 ? vec2(-aUv.x, aUv.y) : aUv;
  input_0 = vec4(aUv, aUv);
  input_1 = vec4(xform(flipped, g_vPatternTexCoordXform0, g_vPatternTexCoordXform1), vec2(g_fPatternNormalDistortion) * g_vPatternTexCoordScale);
  input_2 = vec4(aUv * g_vUvScale1 + g_vUvOffset1, aUv * g_vUvScale2 + g_vUvOffset2);
  input_3 = vec4(aUv * g_vUvScale3 + g_vUvOffset3, aUv * g_vUvScale4 + g_vUvOffset4);
  input_4 = vec4(xform(aUv, g_vDamageTexCoordXform0, g_vDamageTexCoordXform1), xform(aUv, g_vGrimeTexCoordXform0, g_vGrimeTexCoordXform1));
  input_5 = vec3(0.0, 0.0, 1.0);
  input_6 = vec4(1.0, 0.0, 0.0, 1.0);
  gl_Position = vec4(aUv * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** The vertex shader of a composite program; glove combos with S_BACKWARDS_COMPATIBILITY = 1 (odd ids) differ. */
function vertexShader(shader, comboId) {
  if (shader !== "csgo_customglove") return VERTEX_SHADER;
  return Number(comboId) % 2 ? MODERN_GLOVE_VERTEX_SHADER : GLOVE_VERTEX_SHADER;
}

/** RsTextureAddressMode_t, used by the pattern's "dynamic" sampler. */
const ADDRESS_MODES = ["wrap", "mirror", "clamp", "border", "mirrorOnce"];

export class Compositor {
  /**
   * @param {WebGL2RenderingContext} gl
   * @param {object} index      assets/shaders/index.json
   * @param {(path: string) => Promise<string>} fetchText
   */
  constructor(gl, index, fetchText) {
    this.gl = gl;
    this.index = index;
    this.fetchText = fetchText;
    this.programs = new Map();
    this.samplers = new Map();
    this.targets = new Map();
    this.anisotropy = gl.getExtension("EXT_texture_filter_anisotropic");

    // Two triangles covering the UV square.
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  /** Compiles (once) the program of a static combo. */
  async program(comboId) {
    if (!this.programs.has(comboId)) {
      const info = this.index.programs[comboId];
      if (!info) throw new Error(`static combo ${comboId} is not compiled in the game's shader`);
      const promise = this.fetchText(info.file).then(async source => {
        const vertex = vertexShader(this.index.shader, comboId);
        const p = compileProgram(this.gl, vertex, source, `${this.index.shader} ${comboId}`);
        await p.ready();  // compiled aside: the page stays responsive, downloads go on
        return { program: p.program, uniforms: p.uniforms, textures: info.textures };
      });
      this.programs.set(comboId, promise);
    }
    return this.programs.get(comboId);
  }

  sampler(name, uniforms) {
    let state;
    if (name.includes("dynamic")) {
      const mode = v => ADDRESS_MODES[Math.round(Array.isArray(v) ? v[0] : v || 0)] ?? "wrap";
      state = { filter: "trilinear", wrapU: mode(uniforms.g_nPatternTextureHorizontalSampling), wrapV: mode(uniforms.g_nPatternTextureVerticalSampling) };
    } else {
      const lower = name.toLowerCase();
      const filter = lower.includes("point") ? "point" : lower.includes("bilinear") ? "bilinear" : lower.includes("aniso") ? "aniso" : "trilinear";
      const wrap = lower.includes("clamp") ? "clamp" : lower.includes("mirror") ? "mirror" : "wrap";
      state = { filter, wrapU: wrap, wrapV: wrap };
    }
    const key = JSON.stringify(state);
    if (!this.samplers.has(key)) this.samplers.set(key, createSampler(this.gl, state, this.anisotropy));
    return this.samplers.get(key);
  }

  /** The texture array of a "layers" binding, built once per set of layer textures. */
  layerArray(key, textures, srgb) {
    if (!this.arrays) this.arrays = new Map();
    if (!this.arrays.has(key)) this.arrays.set(key, createTextureArray(this.gl, textures, { srgb }));
    return this.arrays.get(key);
  }

  /** A reusable render target of a given size and purpose ("g_tColor", "g_tMetalness"). */
  target(name, size) {
    const key = `${name}:${size}`;
    if (!this.targets.has(key)) this.targets.set(key, createRenderTarget(this.gl, size, { srgb: true }));
    return this.targets.get(key);
  }

  /**
   * Draws one pass into its render target and builds its mipmaps.
   * @param {object} program  result of program()
   * @param {object} uniforms uniform name -> value (shaderUniforms output)
   * @param {(binding: object) => WebGLTexture} textureFor  GL texture of a binding (program().textures)
   * @param {object} target   render target (target())
   */
  draw(program, uniforms, textureFor, target) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.viewport(0, 0, target.size, target.size);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(program.program);

    for (const [name, u] of Object.entries(program.uniforms)) {
      if (u.type === gl.SAMPLER_2D || u.type === gl.SAMPLER_2D_ARRAY) continue;
      const value = uniforms[name];
      if (value !== undefined && (typeof value !== "object" || Array.isArray(value))) setUniform(gl, u, value);
    }
    program.textures.forEach((binding, unit) => {
      const u = program.uniforms[binding.uniform];
      if (!u) return;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(binding.layers ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, textureFor(binding));
      gl.bindSampler(unit, this.sampler(binding.sampler, uniforms));
      gl.uniform1i(u.location, unit);
    });

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.bindVertexArray(null);
    program.textures.forEach((_, unit) => gl.bindSampler(unit, null));

    gl.bindTexture(gl.TEXTURE_2D, target.texture);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}
