/**
 * Draws the weapon with the painted textures.
 *
 * Lighting is a small studio rig of spherical Gaussians (SG): soft area lights whose
 * diffuse and GGX specular response have closed forms, so the scene needs no environment
 * map, no prefiltering and no download. The rig follows the camera, so every angle is lit
 * like a product shot. SG formulas: M. Pettineo, "SG Series" (2016), after Wang et al. 2009.
 */

import { compileProgram, setUniform } from "./gl.js";

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 aTangent;
layout(location = 3) in vec2 aUv;
uniform mat4 uViewProjection;
out vec3 vPosition;
out vec3 vNormal;
out vec4 vTangent;
out vec2 vUv;
void main() {
  vPosition = aPosition;
  vNormal = aNormal;
  vTangent = aTangent;
  vUv = aUv;
  gl_Position = uViewProjection * vec4(aPosition, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 vPosition;
in vec3 vNormal;
in vec4 vTangent;
in vec2 vUv;
out vec4 outColor;

uniform sampler2D tAlbedo;     // linear color (sRGB texture)
uniform sampler2D tRoughMetal; // weapons: r roughness, g metalness, b iridescence mask, a pearlescence
                               // characters (gloves): g metalness, b cloth
uniform sampler2D tNormal;     // hemi-octahedral normal in rg (characters: roughness in b)
uniform sampler2D tOcclusion;  // ambient occlusion in r
uniform int uLayout;           // 0: csgo_weapon textures, 1: csgo_character textures
uniform bool uRoughMetalSrgb;  // composite outputs stored through an sRGB target: re-encoded on read
uniform bool uNormalSrgb;
uniform bool uOcclusionSrgb;
uniform float uSheenScale;     // cloth sheen (characters)
uniform float uPearlescentScale;
uniform vec3 uIridescence;     // strength (0 = off), scale, hue shift: the game's g_flIridescent*
uniform vec3 uCameraPosition;
uniform float uExposure;
uniform vec3 uAmbientDiffuse;  // diffuse-only fill: lifts dielectrics without lighting up metal reflections
uniform vec3 uLightAxis[6];
uniform vec4 uLight[6];        // rgb: amplitude, a: sharpness
uniform int uDebug;

const float PI = 3.14159265;

vec3 linearToSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// Inverse of the game's hemi-octahedral encoding (checked against ValveResourceFormat).
vec3 decodeNormal(vec2 e) {
  vec2 ab = e * 2.0 - 1.0;
  vec2 p = vec2(ab.x + ab.y, ab.x - ab.y) * 0.5;
  return normalize(vec3(p, 1.0 - abs(p.x) - abs(p.y)));
}

// Spherical Gaussian amplitude * exp(sharpness * (dot(axis, v) - 1)).
float sgIntegral(float sharpness) { return 2.0 * PI / sharpness * (1.0 - exp(-2.0 * sharpness)); }

float sgInnerProduct(vec3 axis1, float sharp1, vec3 axis2, float sharp2) {
  float um = length(sharp1 * axis1 + sharp2 * axis2);
  return 2.0 * PI * exp(um - sharp1 - sharp2) * (1.0 - exp(-2.0 * um)) / um;
}

// Fitted irradiance of an SG light on a surface (Pettineo).
float sgIrradiance(vec3 axis, float sharpness, vec3 n) {
  float muDotN = dot(axis, n);
  float eml = exp(-sharpness);
  float em2l = eml * eml;
  float rl = 1.0 / sharpness;
  float scale = 1.0 + 2.0 * em2l - rl;
  float bias = (eml - em2l) * rl - em2l;
  float x = sqrt(1.0 - scale);
  float x0 = 0.36 * muDotN;
  float x1 = x / (4.0 * 0.36);
  float s = x0 + x1;
  float y = abs(x0) <= x1 ? s * s / x : clamp(muDotN, 0.0, 1.0);
  return (scale * y + bias) * sgIntegral(sharpness);
}

float ggxV1(float m2, float nDotX) { return 1.0 / (nDotX + sqrt(m2 + (1.0 - m2) * nDotX * nDotX)); }

// GGX specular of an SG light: the NDF as an SG, warped around the reflection vector.
vec3 sgSpecular(vec3 axis, float sharpness, vec3 n, vec3 v, float roughness, vec3 f0) {
  float a = max(roughness * roughness, 0.002);
  float m2 = a * a;
  float nDotV = max(dot(n, v), 0.001);
  vec3 lobeAxis = reflect(-v, n);
  float lobeSharp = (2.0 / m2) / (4.0 * nDotV);
  float lobeAmp = 1.0 / (PI * m2);
  float d = lobeAmp * sgInnerProduct(lobeAxis, lobeSharp, axis, sharpness);
  float nDotL = clamp(dot(n, lobeAxis), 0.0, 1.0);
  vec3 h = normalize(lobeAxis + v);
  vec3 f = f0 + (1.0 - f0) * pow(1.0 - clamp(dot(lobeAxis, h), 0.0, 1.0), 5.0);
  return d * ggxV1(m2, nDotL) * ggxV1(m2, nDotV) * f * nDotL;
}

// Cloth sheen of an SG light, evaluated at its axis: Charlie distribution (Estevez & Kulla 2017)
// with Neubelt's visibility term, times the light's integral.
vec3 sheen(vec3 axis, float sharpness, vec3 n, vec3 v, float roughness, vec3 color) {
  float nDotL = clamp(dot(n, axis), 0.0, 1.0);
  float nDotV = max(dot(n, v), 0.001);
  if (nDotL <= 0.0) return vec3(0.0);
  vec3 h = normalize(axis + v);
  float sin2 = max(1.0 - pow(dot(n, h), 2.0), 0.0078125);
  float inv = 1.0 / max(roughness * roughness, 0.07);
  float d = (2.0 + inv) * pow(sin2, inv * 0.5) / (2.0 * PI);
  float vis = 1.0 / (4.0 * (nDotL + nDotV - nDotL * nDotV));
  return color * d * vis * nDotL * sgIntegral(sharpness);
}

// Khronos PBR Neutral tone mapping: keeps hues and saturation of the base colors.
vec3 neutralToneMap(vec3 color) {
  const float startCompression = 0.8 - 0.04;
  const float desaturation = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) return color;
  float d = 1.0 - startCompression;
  float newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3(newPeak), g);
}

const vec3 LUMA = vec3(0.2125, 0.7154, 0.0721);

// Iridescence, ported from the game's csgo_weapon shader: the specular color takes a rainbow
// hue that turns with the view angle (against the normal and the main light), keeping its
// luminance, weighted by the paint's mask (composite roughness pass, blue channel).
vec3 iridescent(vec3 f0, vec3 n, vec3 v, vec3 lightDir, float mask) {
  float h = fract((dot(v, n) + dot(v, lightDir)) * uIridescence.y + uIridescence.z) * 6.0;
  vec3 hue = clamp(vec3(abs(h - 3.0) - 1.0, 2.0 - abs(h - 2.0), 2.0 - abs(h - 4.0)), 0.0, 1.0);
  float lum = dot(f0, LUMA);
  vec3 hn = normalize(max(hue, vec3(0.001)));
  vec3 tinted = hn * min(lum / dot(hn, LUMA), 3.0 * lum * max(hue.r, max(hue.g, hue.b)));
  return clamp(mix(f0, tinted, uIridescence.x * mask), 0.0, 1.0);
}

// Pearlescence: a view-dependent hue shift (approximation of the game's effect).
vec3 pearlescent(vec3 albedo, float amount, float nDotV) {
  if (amount == 0.0) return albedo;
  float angle = amount * (1.0 - nDotV) * 0.0175;
  vec3 k = vec3(0.57735);
  float c = cos(angle);
  return albedo * c + cross(k, albedo) * sin(angle) + k * dot(k, albedo) * (1.0 - c);
}

void main() {
  vec3 albedo = texture(tAlbedo, vUv).rgb;
  vec4 rm = texture(tRoughMetal, vUv);
  if (uRoughMetalSrgb) rm.rgb = linearToSrgb(rm.rgb);
  vec3 encodedNormal = texture(tNormal, vUv).rgb;
  if (uNormalSrgb) encodedNormal = linearToSrgb(encodedNormal);
  float roughness = clamp(uLayout == 1 ? encodedNormal.b : rm.r, 0.03, 1.0);
  float metalness = clamp(rm.g, 0.0, 1.0);
  float cloth = uLayout == 1 ? rm.b : 0.0;
  float occlusion = texture(tOcclusion, vUv).r;
  if (uOcclusionSrgb) occlusion = linearToSrgb(vec3(occlusion)).r;

  vec3 ng = normalize(vNormal);
  vec3 t = normalize(vTangent.xyz - ng * dot(ng, vTangent.xyz));
  vec3 b = cross(ng, t) * vTangent.w;
  vec3 nt = decodeNormal(encodedNormal.rg);
  vec3 n = normalize(t * nt.x + b * nt.y + ng * nt.z);
  vec3 v = normalize(uCameraPosition - vPosition);
  if (!gl_FrontFacing) { n = -n; ng = -ng; }

  if (uLayout == 0) albedo = pearlescent(albedo, uPearlescentScale * rm.a, clamp(dot(n, v), 0.0, 1.0));
  vec3 f0 = mix(vec3(0.04), albedo, metalness);
  if (uIridescence.x > 0.0) f0 = iridescent(f0, ng, v, uLightAxis[0], rm.b);
  // Cloth: the game blends the specular color towards sqrt(albedo) * sheen scale where cloth is set.
  vec3 sheenColor = clamp(sqrt(albedo) * uSheenScale, 0.0, 1.0);
  vec3 diffuseColor = albedo * (1.0 - metalness);

  vec3 color = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    vec3 amp = uLight[i].rgb;
    float sharp = uLight[i].a;
    color += diffuseColor / PI * amp * sgIrradiance(uLightAxis[i], sharp, n);
    color += amp * sgSpecular(uLightAxis[i], sharp, n, v, roughness, f0) * (1.0 - cloth);
    if (cloth > 0.0) color += cloth * amp * sheen(uLightAxis[i], sharp, n, v, roughness, sheenColor);
  }
  color += diffuseColor * uAmbientDiffuse;
  color *= mix(1.0, occlusion, 0.8);

  if (uDebug == 1) color = albedo;
  else if (uDebug == 2) color = vec3(roughness);
  else if (uDebug == 3) color = vec3(metalness);
  else if (uDebug == 4) color = n * 0.5 + 0.5;
  else color = neutralToneMap(color * uExposure);
  outColor = vec4(linearToSrgb(clamp(color, 0.0, 1.0)), 1.0);
}
`;

/**
 * Studio rig, in camera space (x right, y up, z towards the viewer): key, fill, rim,
 * top softbox, floor bounce and a dim all-around ambient. rgb = amplitude, a = sharpness.
 * Tuned against the game's inventory icons: a dark surrounding with sharp highlights, so
 * metallic finishes keep deep colors, plus a diffuse-only ambient for painted and polymer parts
 * (its level checked against captures of the game's inspect view, darker than the icons).
 */
export const STUDIO_RIG = [
  { axis: [0.55, 0.65, 0.55], light: [4.0, 3.9, 3.7, 18.0] },
  { axis: [-0.75, 0.25, 0.6], light: [0.6, 0.63, 0.7, 6.0] },
  { axis: [0.1, 0.45, -0.9], light: [2.5, 2.5, 2.6, 16.0] },
  { axis: [0.0, 1.0, 0.1], light: [0.3, 0.3, 0.32, 4.0] },
  { axis: [0.0, -1.0, 0.2], light: [0.05, 0.05, 0.05, 2.0] },
  { axis: [0.0, 0.0, 1.0], light: [0.08, 0.08, 0.09, 1.0] },
];
export const AMBIENT_DIFFUSE = [0.5, 0.52, 0.58];

export class WeaponRenderer {
  constructor(gl) {
    this.gl = gl;
    this.program = compileProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER, "weapon");
    this.exposure = 1.0;
    this.debug = 0;
    this.background = [0, 0, 0, 0];  // premultiplied RGBA; transparent by default
    this.ambientDiffuse = AMBIENT_DIFFUSE.slice();
  }

  /**
   * @param {Array} parts      [{ primitive, textures: {albedo, roughMetal, normal, occlusion}, roughMetalSrgb,
   *                             normalSrgb, occlusionSrgb, layout, sheenScale, pearlescentScale, iridescence }]
   * @param {object} camera    { viewProjection, position, basis: [right, up, forward] }
   */
  draw(parts, camera, viewport) {
    const gl = this.gl;
    const { program, uniforms } = this.program;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, viewport[0], viewport[1]);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(...this.background);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);

    setUniform(gl, uniforms.uViewProjection, camera.viewProjection);
    setUniform(gl, uniforms.uCameraPosition, camera.position);
    setUniform(gl, uniforms.uExposure, this.exposure);
    setUniform(gl, uniforms.uDebug, this.debug);
    setUniform(gl, uniforms.uAmbientDiffuse, this.ambientDiffuse);
    const [right, up, forward] = camera.basis;
    const axes = [];
    const lights = [];
    for (const { axis, light } of STUDIO_RIG) {
      const world = [0, 1, 2].map(i => right[i] * axis[0] + up[i] * axis[1] + forward[i] * axis[2]);
      const len = Math.hypot(...world);
      axes.push(...world.map(c => c / len));
      lights.push(...light);
    }
    gl.uniform3fv(uniforms.uLightAxis.location, axes);
    gl.uniform4fv(uniforms.uLight.location, lights);

    const units = { tAlbedo: 0, tRoughMetal: 1, tNormal: 2, tOcclusion: 3 };
    for (const [name, unit] of Object.entries(units)) gl.uniform1i(uniforms[name].location, unit);

    for (const part of parts) {
      const t = part.textures;
      [t.albedo, t.roughMetal, t.normal, t.occlusion].forEach((tex, unit) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.bindSampler(unit, part.sampler);
      });
      setUniform(gl, uniforms.uRoughMetalSrgb, part.roughMetalSrgb);
      setUniform(gl, uniforms.uNormalSrgb, part.normalSrgb ?? false);
      setUniform(gl, uniforms.uOcclusionSrgb, part.occlusionSrgb ?? false);
      setUniform(gl, uniforms.uLayout, part.layout ?? 0);
      setUniform(gl, uniforms.uSheenScale, part.sheenScale ?? 0);
      setUniform(gl, uniforms.uPearlescentScale, part.pearlescentScale ?? 0);
      setUniform(gl, uniforms.uIridescence, part.iridescence ?? [0, 0, 0]);
      gl.bindVertexArray(part.primitive.vao);
      gl.drawElements(gl.TRIANGLES, part.primitive.count, part.primitive.indexType, 0);
    }
    gl.bindVertexArray(null);
    for (let unit = 0; unit < 4; unit++) gl.bindSampler(unit, null);
  }
}
