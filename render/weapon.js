/**
 * Draws the weapon with the painted textures.
 *
 * Lighting has two parts, both analytic, so the scene needs no environment map, no
 * prefiltering and no download:
 *   - a small rig of spherical Gaussian (SG) lights: soft area lights whose diffuse and GGX
 *     specular response have closed forms (M. Pettineo, "SG Series" (2016), after Wang et al.);
 *   - a procedural environment, seen in reflections and lighting the diffuse: a cool room
 *     (bright ceiling strip, blue-grey walls, dark floor) like the game's inspect scene,
 *     blurred with the roughness, with Karis' analytic approximation of the split-sum BRDF.
 * Both follow the camera, so every angle is lit like a product shot.
 */

import { compileProgram, setUniform } from "./gl.js";

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec4 aTangent;
layout(location = 3) in vec2 aUv;
layout(location = 4) in vec2 aUv2;   // sticker projection coordinates (TEXCOORD_1)
layout(location = 5) in uvec4 aJoints;  // skinned meshes (agents): 4 bones
layout(location = 6) in vec4 aWeights;
uniform bool uSkinned;
uniform highp sampler2D tBones;      // the bones' skinning matrices, 4 texels (columns) each
uniform mat4 uViewProjection;
uniform mat4 uModel;        // an attached model (a charm on its weapon): its place; identity otherwise
uniform int uStatTrak;      // StatTrak display: the counter value (-1: not a display)
uniform float uZBias;       // csgo_weapon g_flZBias: drawn slightly in front (the display on its module)
out vec3 vPosition;
out vec3 vNormal;
out vec4 vTangent;
out vec2 vUv;
out vec2 vUv2;
mat4 boneMatrix(uint i) {
  int x = int(i) * 4;
  return mat4(texelFetch(tBones, ivec2(x, 0), 0), texelFetch(tBones, ivec2(x + 1, 0), 0),
              texelFetch(tBones, ivec2(x + 2, 0), 0), texelFetch(tBones, ivec2(x + 3, 0), 0));
}

void main() {
  vec4 position = vec4(aPosition, 1.0);
  vec3 normal = aNormal, tangent = aTangent.xyz;
  if (uSkinned) {
    mat4 skin = aWeights.x * boneMatrix(aJoints.x) + aWeights.y * boneMatrix(aJoints.y)
              + aWeights.z * boneMatrix(aJoints.z) + aWeights.w * boneMatrix(aJoints.w);
    position = skin * position;
    normal = mat3(skin) * normal;
    tangent = mat3(skin) * tangent;
  }
  vPosition = (uModel * position).xyz;
  vUv2 = aUv2;
  vNormal = mat3(uModel) * normal;
  vTangent = vec4(mat3(uModel) * tangent, aTangent.w);
  vUv = aUv;
  // The StatTrak display, as the game's vertex shader: vertices with v < 0 belong to digit k
  // (u's integer part - 1); the digit's u moves to its cell of the atlas (0: blank, 1 + d: digit d),
  // leading zeros blank.
  if (uStatTrak >= 0 && aUv.y < 0.0) {
    float k = floor(aUv.x) - 1.0;
    int digit = clamp(int(k), 0, 5);
    int power = digit == 0 ? 100000 : digit == 1 ? 10000 : digit == 2 ? 1000 : digit == 3 ? 100 : digit == 4 ? 10 : 1;
    int q = uStatTrak / power;
    float cell = (q != 0 || digit == 5) ? 1.0 + float(q - (q / 10) * 10) : 0.0;
    vUv.x = aUv.x - k * 0.0625 + cell * 0.0625;
  }
  gl_Position = uViewProjection * vec4(vPosition, 1.0);
  gl_Position.z += uZBias * 0.01 * gl_Position.w;  // negative: towards the camera, as in the game
}
`;

/**
 * csgo_simple_liquid's scalar parameters, in the order they are packed into uLq[] (vec4s); the
 * fragment shader reads each by its game name. Defaults: the shader's own (its .vfx).
 */
export const LIQUID_SCALARS = [
  "g_flMaskMinimum", "g_flMaskMaximum", "g_flLiquidWobbleSpeed", "g_flLiquidWobbleScale", "g_flLiquidWobbleWavelength",
  "g_flLiquidLevelHeight", "g_flLiquidLevelHeightDelta", "g_flLiquidColorHueShift", "g_flLiquidBrightness",
  "g_flLiquidInnerGlow", "g_flLiquidEmissiveStrength", "g_flSurfaceTension", "g_flLiquidSharpness",
  "g_flBrightenEmptyArea", "g_flLiquidBackOffset", "g_flLiquidBackCylinderOrSphere", "g_flLiquidBackFade",
  "g_flWaterLineStrength", "g_flFresnelGlassThickness", "g_flLiquidSpecularStrength", "g_flLiquidSurfaceSpecularStrength",
  "g_flLiquidRoughness", "g_flCubeRefractTransparency", "g_flCubeRefractLiquidTransparency", "g_flCubeRefractBrightness",
  "g_flRefractRoughnessMultiplier", "g_flGlassRefraction", "g_flLiquidRefraction", "g_flLiquidSurfaceRefraction",
  "g_flBubbleScale", "g_flBubbleSpaceScale", "g_flBubblesMinimum", "g_flBubblesMaximum", "g_flBubbleDepthFalloff",
  "g_flBubbleStrength", "g_flBubbleSpeed", "g_flBubbleOpacity", "g_flTestAgitation", "g_flReflectance",
];
export const LIQUID_DEFAULTS = {
  g_flMaskMaximum: 1, g_flLiquidWobbleSpeed: 1, g_flLiquidWobbleScale: 0.01, g_flLiquidWobbleWavelength: 1,
  g_flLiquidLevelHeightDelta: 0.3, g_flLiquidBrightness: 1, g_flLiquidInnerGlow: 0.1, g_flSurfaceTension: 0.5,
  g_flLiquidSharpness: 30, g_flBrightenEmptyArea: 3, g_flLiquidBackOffset: 6, g_flWaterLineStrength: 0.5,
  g_flFresnelGlassThickness: 0.4, g_flLiquidRoughness: 0.3, g_flLiquidSpecularStrength: 1,
  g_flLiquidSurfaceSpecularStrength: 1, g_flCubeRefractBrightness: 1, g_flCubeRefractLiquidTransparency: 0.5,
  g_flCubeRefractTransparency: 0.5, g_flRefractRoughnessMultiplier: 1, g_flGlassRefraction: 1.03,
  g_flLiquidRefraction: 0.75, g_flLiquidSurfaceRefraction: 0.8, g_flBubbleScale: 0.6, g_flBubbleSpaceScale: 0.75,
  g_flBubblesMinimum: 0.15, g_flBubblesMaximum: 0.65, g_flBubbleDepthFalloff: 1.5, g_flBubbleStrength: 5,
  g_flBubbleSpeed: 1, g_flBubbleOpacity: 1, g_flTestAgitation: 0.3, g_flReflectance: 0.04,
};
const LIQUID_DEFINES = LIQUID_SCALARS.map((name, i) => `#define ${name} uLq[${i >> 2}].${"xyzw"[i & 3]}`).join("\n");

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec3 vPosition;
in vec3 vNormal;
in vec4 vTangent;
in vec2 vUv;
in vec2 vUv2;
out vec4 outColor;

uniform sampler2D tAlbedo;     // linear color (sRGB texture)
uniform sampler2D tRoughMetal; // weapons: r roughness, g metalness, b iridescence mask, a pearlescence
                               // characters (gloves): g metalness, b cloth
uniform sampler2D tNormal;     // hemi-octahedral normal in rg (characters: roughness in b)
uniform sampler2D tOcclusion;  // ambient occlusion in r
uniform sampler2D tTintMask;   // csgo_weapon color adjustments mask (r)
uniform bool uAdjust;          // F_ENABLE_ADJUSTMENTS
uniform vec4 uAdjustments;     // hue shift (radians), saturation, contrast, brightness
uniform vec3 uColorTint;       // g_vColorTint, linear
uniform sampler2D tGlitter;    // g_tGlitterNormal: flake normals (rg, hemi-octahedral) and coverage (a)
uniform vec4 uGlitter;         // intensity (0 = off), scale (with g_flUvScale1), rainbow spread, rainbow balance
uniform int uLayout;           // 0: weapon paint composites, 1: csgo_character textures,
                               // 2: a csgo_weapon material used directly (charms, unpainted parts),
                               // 4: csgo_vertexlitgeneric / csgo_complex (cases, coins, pins, music kits)
uniform vec2 uMetal;           // layout 4: x 1 if a metalness texture is bound, else y is the metalness
uniform bool uDecal;           // F_DECAL_TEXTURE: g_tDecal blended over the color, on the second UVs
uniform sampler2D tDecal;      // also csgo_weapon's detail texture (never on the same part as a decal)
uniform vec4 uDetail;          // csgo_weapon detail: blend factor, masked by the tint mask (0/1), mode (0 multiply, 1 replace), on (0/1)
uniform vec4 uDetailXform[2];  // its texture coordinates: rows (a, b, 0, tx), (c, d, 0, ty) of core/transform.js
uniform vec4 uRoughMetal;      // layout 2: roughness contrast and brightness, metalness remap range
uniform sampler2D tSelfIllum;  // csgo_weapon self-illumination mask (r)
uniform float uSelfIllum;      // its brightness (0 = off)
uniform float uAlphaTest;      // alpha-test reference (0 = off)
// layout 3, csgo_simple_liquid: its parameters (glTF axes; lengths in inches, as the game's)
uniform vec4 uLq[${Math.ceil(LIQUID_SCALARS.length / 4)}];
${LIQUID_DEFINES}
uniform vec3 g_vLiquidLevelUpwardsMinMidMax;
uniform vec3 g_vLiquidLevelDownwardsMinMidMax;
uniform vec3 g_vLiquidLevelSidewardsMinMidMax;
uniform vec3 g_vLiquidColor;
uniform vec3 g_vBubbleColorInner;
uniform vec3 g_vBubbleColorOuter;
uniform vec3 uLqGravity;       // g_vTestGravityDir
uniform vec3 uLqCenter;        // g_flLiquidCenterOffset
uniform float uLqTime;         // the game's clock (seconds): moves the surface and the bubbles
// what the game's cube map holds around the item: here the backdrop behind the canvas (sRGB stops
// of its radial gradient), seen at infinity through the camera
uniform bool uBackdropOn;
uniform vec3 uBackdrop[3];
uniform vec2 uTanHalfFov;      // tan(fov / 2) across and up
uniform vec3 uCrop;            // the camera's zoom: centre (first view's -1..1) and factor
uniform bool uRoughMetalSrgb;  // composite outputs stored through an sRGB target: re-encoded on read
uniform bool uNormalSrgb;
uniform bool uOcclusionSrgb;
uniform float uSheenScale;     // cloth specular color scale (characters)
uniform float uPearlescentScale;
uniform vec3 uIridescence;     // strength (0 = off), scale, hue shift: the game's g_flIridescent*
uniform vec3 uCameraPosition;
uniform float uExposure;
uniform mat3 uCameraBasis;     // columns: camera right, up, forward (towards the viewer) in model space
uniform vec3 uEnvSky;          // environment: ceiling, walls (horizon), floor; a: strength of the ceiling strip
uniform vec3 uEnvHorizon;
uniform vec3 uEnvGround;
uniform float uEnvStrip;
uniform float uEnvDiffuse;     // scale of the environment's diffuse lighting
uniform float uLightDiffuse;   // scale of the lights' diffuse (a sticker card: lit brighter)
uniform float uEnvSpecular;    // scale of the environment's reflection (a sticker card: the game's dark room behind the camera)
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
  if (nDotL <= 0.0) return vec3(0.0);
  float nDotV = max(dot(n, v), 0.001);
  vec3 h = normalize(axis + v);
  float sin2 = max(1.0 - pow(dot(n, h), 2.0), 0.0078125);
  float inv = 1.0 / max(roughness * roughness, 0.07);
  float d = (2.0 + inv) * pow(sin2, inv * 0.5) / (2.0 * PI);
  float vis = 1.0 / (4.0 * (nDotL + nDotV - nDotL * nDotV));
  return color * d * vis * nDotL * sgIntegral(sharpness) / (2.0 * PI);
}

// The procedural room, for a camera-space direction, blurred as for a GGX lobe of that roughness.
// A game scene's environment (environments/<name>.bin): equirectangular, its centre in front of
// the camera; mip i blurred for roughness i / (levels - 1).
uniform bool uEnvMap;
uniform sampler2D tEnv;
uniform mat3 uSkyTurn;         // a panorama scene turns with the view (camera space -> the scene's)
uniform float uEnvLevels;

vec2 equirect(vec3 d) {
  return vec2(0.5 + atan(d.x, -d.z) / (2.0 * PI), acos(clamp(d.y, -1.0, 1.0)) / PI);
}

vec3 environment(vec3 d, float roughness) {
  if (uEnvMap) return textureLod(tEnv, equirect(normalize(uSkyTurn * d)), clamp(roughness, 0.0, 1.0) * (uEnvLevels - 1.0)).rgb;
  float y = d.y;
  float blur = 0.08 + roughness * roughness * 0.9;
  vec3 c = mix(uEnvGround, uEnvHorizon, smoothstep(-0.35 - blur, 0.0 + blur * 0.3, y));
  c = mix(c, uEnvSky, smoothstep(0.1 - blur * 0.5, 0.75 + blur * 0.25, y));
  // a long light strip on the ceiling, along the camera's right axis, behind the viewer
  float k = mix(80.0, 2.0, sqrt(roughness));
  float strip = pow(max(0.0, y), k) * (1.0 + k) * 0.25 * mix(1.0, 0.25, roughness);
  return c + vec3(0.9, 0.95, 1.0) * uEnvStrip * strip;
}

// Karis, "Physically Based Shading on Mobile" (2014): analytic fit of the split-sum BRDF.
vec3 envBrdf(vec3 f0, float roughness, float nDotV) {
  const vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  const vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = roughness * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * nDotV)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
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

// csgo_weapon's color adjustments (F_ENABLE_ADJUSTMENTS), as in the game's shader: contrast
// and brightness, a hue rotation around the grey axis (weighted by saturation), saturation,
// all masked by the tint mask.
// Rotation of a color around the grey axis, weighted by its saturation (the game's hue shift).
vec3 rotateHue(vec3 c, float angle) {
  float peak = max(c.r, max(c.g, c.b));
  float saturation = peak == 0.0 ? 0.0 : (peak - min(c.r, min(c.g, c.b))) / peak;
  vec3 k = vec3(0.57735);
  float cs = cos(angle), sn = sin(angle);
  vec3 rotated = c * cs + cross(k, c) * sn + k * dot(k, c) * (1.0 - cs);
  return mix(vec3(dot(c, LUMA)), rotated, pow(saturation, 0.125));
}

vec3 adjustColor(vec3 color, float mask) {
  vec3 c = clamp(mix(vec3(0.5), color, uAdjustments.z) * uAdjustments.w, 0.0, 1.0);
  vec3 hued = rotateHue(c, uAdjustments.x);
  vec3 adjusted = clamp(mix(vec3(dot(hued, LUMA)), hued, uAdjustments.y), 0.0, 1.0);
  return mix(color, adjusted, mask);
}

// Pearlescence: a view-dependent hue shift (approximation of the game's effect).
vec3 pearlescent(vec3 albedo, float amount, float nDotV) {
  if (amount == 0.0) return albedo;
  float angle = amount * (1.0 - nDotV) * 0.0175;
  vec3 k = vec3(0.57735);
  float c = cos(angle);
  return albedo * c + cross(k, albedo) * sin(angle) + k * dot(k, albedo) * (1.0 - c);
}

vec3 srgbToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}

// What the game's cube map shows in direction d (world): the backdrop's gradient where that
// direction meets it, far behind the item (the canvas is drawn over it), in the radiance that the
// tone mapping turns back into its color; without a backdrop, the studio's environment.
vec3 liquidBehind(vec3 d, float roughness) {
  vec3 c = transpose(uCameraBasis) * d;
  if (uEnvMap || !uBackdropOn) return environment(c, roughness);  // a scene: its cube map, as in the game
  vec2 ndc = c.z < -1e-4 ? (c.xy / -c.z) / uTanHalfFov : normalize(c.xy + 1e-6) * 4.0;
  ndc = (ndc - uCrop.xy) * uCrop.z;  // where it is on the canvas, the camera zoomed
  vec2 css = vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);  // CSS: y down
  float r = length((css - vec2(0.5, 0.4)) / vec2(0.75, 0.65));
  vec3 g = r < 0.55 ? mix(uBackdrop[0], uBackdrop[1], r / 0.55) : mix(uBackdrop[1], uBackdrop[2], clamp((r - 0.55) / 0.45, 0.0, 1.0));
  return srgbToLinear(g) / uExposure;
}

// Stickers (csgo_weapon F_STICKERS), ported from the game's pixel shader (decompiled; the peel
// animation, the editor's highlights and the edge parallax left out). Up to five, drawn in order,
// each over the previous ones. Their textures are layers of arrays (one layer per sticker).
uniform int uStickerCount;
uniform int uStickerBase;                   // this part's first layer in the arrays (a sticker slab hung on a stickered weapon)
uniform bool uPatches;                      // csgo_character F_PATCHES (agents): patches on the main UVs
uniform float uStickerSquash[5];            // patches: the y squash of their place
uniform sampler2D tStickerInputs;           // g_tStickerWepInputs: r where stickers may go, g cavity
uniform sampler2D tStickerScratches;        // g_tStickerScratches (r)
uniform mediump sampler2DArray tStickerColor;    // g_tSticker: color (sRGB), alpha = coverage and wear order
uniform mediump sampler2DArray tStickerNR;       // g_tNormalRoughness: rg normal, b roughness, a self-illum
uniform mediump sampler2DArray tStickerSfx;      // g_tSfxMask: rgb holo mask (amount, spectrum u, v), a glitter mask
uniform mediump sampler2DArray tStickerSpectrum; // g_tHoloSpectrum (sRGB)
uniform mediump sampler2DArray tStickerGlitter;  // g_tGlitterNormal: rg flake normal, a mask
uniform vec4 uStickerPlace[5];   // offset (projection units), scale, rotation (turns)
uniform float uHoloShift;        // holo spectrum offset of the inspect setup (see the holo lookup)
uniform vec4 uStickerWear[5];    // wear, wear bias x, y, wear scratches
uniform vec4 uStickerLook[5];    // color boost, sfx color boost, tint saturate, glitter scale
uniform vec3 uStickerTint[5];    // g_vColorTint (linear)
uniform int uStickerFlags[5];    // 1 PBR fitting, 2 legacy tint, 4 metallic, 8 holographic, 16 paper backing,
                                 // 32 preserve roughness, 64 glitter, 128 self-illum, 256 clamp spectrum v,
                                 // 512 color times tint (graffiti)
const vec3 ALBEDO_LEVELS = vec3(0.045, 0.736966, 0.85);         // the shader's g_vAlbedoLevels
const vec3 METALLIC_LEVELS = vec3(0.45, 0.736966, 0.92);        // g_vMetallicAlbedoLevels
const vec3 DARK_METALLIC_LEVELS = vec3(0.1, 0.736966, 0.92);    // g_vDarkMetallicAlbedoLevels
const vec3 HOLO_LEVELS = vec3(0.05, 0.621497, 0.85);            // g_vHoloAlbedoLevels

// The game's "automatic PBR color fitting": a color brought into a plausible albedo range.
// n: the color's direction (normalized * 1.06), lum: its luminance, peak: its brightest channel,
// x0: the floor level, levels: (floor, curve, ceiling), boost: the color boost.
vec3 pbrFit(vec3 color, float lum, float peak, float x0, vec3 levels, float boost) {
  vec3 n = normalize(max(vec3(0.0003), color)) * 1.06;
  vec3 v = max(n * x0 * 1.732 / length(n) / dot(n, LUMA), n * mix(levels.x, levels.z, clamp(pow(peak * boost, levels.y), 0.0, 1.0)));
  return mix(vec3(x0), mix(v, min(vec3(levels.z), v + vec3(lum)), max(0.0, boost - 1.0) * 0.015873017),
             pow(smoothstep(0.0003, x0, lum), 0.5));
}

vec3 decodeStickerNormal(vec2 e) {
  float a = e.x + e.y - 1.0039216, b = e.x - e.y;
  return normalize(vec3(a, b, 1.0 - abs(a) - abs(b)));
}

void main() {
  vec4 albedoTexel = texture(tAlbedo, vUv);
  if (uAlphaTest > 0.0 && albedoTexel.a < uAlphaTest) discard;
  if (uLayout == 5) {  // an inventory image, as it is
    outColor = vec4(linearToSrgb(albedoTexel.rgb), 1.0);
    return;
  }
  vec3 albedo = albedoTexel.rgb * uColorTint;
  if (uAdjust) albedo = adjustColor(albedo, texture(tTintMask, vUv).r);
  if (uDetail.w > 0.5) {  // the game's csgo_weapon detail (a charm's art, placed by its pattern)
    vec2 duv = vec2(dot(vUv, uDetailXform[0].xy) + uDetailXform[0].w, dot(vUv, uDetailXform[1].xy) + uDetailXform[1].w);
    vec3 d = texture(tDecal, duv).rgb;
    float k = uDetail.x * (uDetail.y > 0.5 ? texture(tTintMask, vUv).r : 1.0);
    albedo = mix(albedo, uDetail.z > 0.5 ? d : albedo * d, k);
  }
  vec4 rm = texture(tRoughMetal, vUv);
  if (uRoughMetalSrgb) rm.rgb = linearToSrgb(rm.rgb);
  vec3 encodedNormal = texture(tNormal, vUv).rgb;
  if (uNormalSrgb) encodedNormal = linearToSrgb(encodedNormal);
  float roughness = uLayout == 1 || uLayout == 4 ? encodedNormal.b : rm.r;
  float metalness = rm.g;
  if (uLayout == 4) {
    if (encodedNormal.b <= 0.0) roughness = 0.6;  // a two-channel normal map: no roughness in it
    metalness = uMetal.x > 0.5 ? rm.g : uMetal.y;
  }
  if (uDecal) {
    vec4 decal = texture(tDecal, vUv2);
    albedo = mix(albedo, decal.rgb, decal.a);
  }
  if (uLayout == 2) {  // csgo_weapon: g_fTextureRoughnessContrast / Brightness, g_vMetalnessRemapRange
    roughness = clamp(((roughness - 0.5) * uRoughMetal.x + 0.5) * uRoughMetal.y, 0.0, 1.0);
    metalness = mix(uRoughMetal.z, uRoughMetal.w, metalness);
  }
  roughness = clamp(roughness, 0.03, 1.0);
  metalness = clamp(metalness, 0.0, 1.0);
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
  // csgo_weapon's own pearlescence: a hue rotation by scale * (1 - N.V) radians, masked by rm.b
  if (uLayout == 2 && uPearlescentScale != 0.0) albedo = rotateHue(albedo, uPearlescentScale * (1.0 - dot(v, ng)) * rm.b);

  // Glitter (csgo_weapon F_GLITTER), ported from the game's shader: flakes from a normal texture,
  // masked by the metalness map's blue channel, a rainbow sparkle added to the diffuse light.
  vec3 sparkle = vec3(0.0);
  vec3 stickerLight = vec3(0.0);  // stickers' self-illumination
  float glitterMask = uGlitter.x > 0.0 ? rm.b : 0.0;
  float strength = glitterMask * min(1.0, uGlitter.x);
  if (strength > 0.0) {
    vec2 guv = vUv * 1.75 * uGlitter.y;
    vec4 flake = texture(tGlitter, guv);
    float fa = flake.x + flake.y - 1.0039216, fb = flake.x - flake.y;
    vec3 fn = normalize(vec3(fa, fb, 1.0 - abs(fa) - abs(fb)));
    vec3 weighted = fn * fn.z;
    vec3 fnt = weighted + nt;
    vec3 flakeNormal = normalize(t * fnt.x + b * fnt.y + ng * fnt.z);
    float spread = uGlitter.z, balance = uGlitter.w;
    vec3 s = sin(reflect(v, flakeNormal) * mix(12.0, 5.6, spread));
    float threshold = mix(0.99, 0.8, spread);
    float inv = 1.0 / (1.0 - threshold);
    vec3 above = max(vec3(0.0), s - threshold) * inv;
    vec3 below = max(vec3(0.0), -s - threshold) * inv;
    vec3 rainbow = vec3(pow(dot(clamp(-s, 0.0, 1.0), LUMA), 4.0))
      + vec3(dot(clamp(vec3(0.15) - s, 0.0, 1.0), LUMA) * max(0.0, balance))
      + (above + pow(above.yzx + below * max(0.0, -balance), vec3(4.0 - 3.5 * max(0.0, spread)))) * 4.0 * max(0.0, 1.0 - balance);
    sparkle = (rainbow * 0.05 + rainbow * normalize(max(vec3(0.0003), albedo)) * 1.06 * 0.95)
      * flake.w * dot(v, n) * uGlitter.x * glitterMask;
    float k = strength * flake.w * abs(1.0 - weighted.z);
    roughness *= 1.0 - k * 0.25;
    albedo *= mix(1.0 + k * 2.5, 1.0, smoothstep(0.0, 0.8, dot(albedo, LUMA)));
    metalness = max(metalness, k * 0.5 * strength);
  }
  float underSticker = 0.0;  // how much stickers cover: no iridescence there
  if (uStickerCount > 0) {
    vec4 inputs = uPatches ? vec4(1.0) : texture(tStickerInputs, vUv);
    float allowed = inputs.r;
    vec3 ntBlur = decodeNormal(textureLod(tNormal, vUv, 3.0).rg);  // the weapon's normal, blurred, under the sticker
    float occBlur = textureLod(tOcclusion, vUv, 3.0).r;
    for (int i = 0; i < 5; i++) {
      if (i >= uStickerCount || allowed <= 0.0) break;
      vec4 place = uStickerPlace[i];
      if (place.z == 0.0) continue;
      vec2 d = (((uPatches ? vUv : vUv2) - 0.5) - place.xy) * abs(place.z);
      if (uPatches) d.y *= uStickerSquash[i];
      float angle = place.w * 6.2831802, cs = cos(angle), sn = sin(angle);
      vec2 suv = vec2(d.x * cs - d.y * sn, d.x * sn + d.y * cs) + 0.5;
      if (clamp(suv, 0.0, 1.0) != suv) continue;
      vec3 layer = vec3(suv, float(i + uStickerBase));
      vec4 col = texture(tStickerColor, layer, -1.0);
      if (uPatches) {  // the game's patch: its color over the body, rough and flat (csgo_character)
        float a = col.a;
        albedo = mix(albedo, col.rgb, a);
        roughness = mix(roughness, 0.7, a);
        nt = normalize(mix(nt, vec3(0.0, 0.0, 1.0), a));
        occlusion = mix(occlusion, 1.0, a);
        underSticker = max(underSticker, a);
        continue;
      }
      float rawAlpha = col.a;
      float coverage = clamp(rawAlpha * 12.75, 0.0, 1.0) * allowed;
      if (coverage <= 0.0) continue;
      int flags = uStickerFlags[i];
      bool fitting = (flags & 1) != 0, legacyTint = (flags & 2) != 0, metallic = (flags & 4) != 0;
      bool holo = (flags & 8) != 0, paper = (flags & 16) != 0, preserveRough = (flags & 32) != 0;
      bool glitter = (flags & 64) != 0, selfIllum = (flags & 128) != 0, clampV = (flags & 256) != 0;
      vec4 wearV = uStickerWear[i], look = uStickerLook[i];
      vec3 tint = uStickerTint[i];
      vec4 nr = texture(tStickerNR, layer, -1.0);
      vec3 sn3 = decodeStickerNormal(nr.xy);
      vec3 sNormal = normalize(ntBlur + sn3 * coverage * 2.0);
      float sOcclusion = min(pow(occBlur, 0.75), coverage * 0.5 + 0.5);
      float sRough = nr.z;
      float sMetal = metallic ? 1.0 : 0.0;
      vec3 sSparkle = vec3(0.0);
      if (glitter) {
        vec4 sfxG = texture(tStickerSfx, layer, -1.0);
        float gMask = 1.0 - sfxG.a;
        if (gMask > 0.0) {
          vec2 guv = suv * look.w * 1.75;
          vec4 flake = texture(tStickerGlitter, vec3(guv, float(i + uStickerBase)));
          vec3 fn = decodeStickerNormal(flake.xy);
          vec3 w = fn * fn.z;
          vec3 fN = normalize(t * w.x + b * w.y + ng * w.z);
          vec3 sv = sin(reflect(-v, fN) * 12.0);
          vec3 above = max(vec3(0.0), sv - 0.99) * 100.0;
          vec3 rainbow = vec3(pow(dot(clamp(-sv, 0.0, 1.0), LUMA), 4.0)) + vec3(dot(clamp(vec3(0.15) - sv, 0.0, 1.0), LUMA) * 0.25)
            + (above + pow(above.yzx, vec3(4.0))) * 3.0;
          vec3 base = fitting ? pbrFit(col.rgb, dot(clamp(col.rgb, 0.0, 1.0), LUMA), max(col.r, max(col.g, col.b)), ALBEDO_LEVELS.x, ALBEDO_LEVELS, 1.0) : col.rgb;
          sSparkle = rainbow * flake.w * base * look.y * gMask;
          sMetal = max(sMetal, gMask * 0.5);
        }
      }
      vec3 c = col.rgb;
      if (fitting) {
        vec3 tintM = mix(vec3(1.0), tint, sMetal);
        float sat = look.z * sMetal;
        float x0 = mix(ALBEDO_LEVELS.x, DARK_METALLIC_LEVELS.x, sMetal);
        if (legacyTint) {
          vec3 c1 = clamp(mix(c, vec3(dot(c, LUMA)), sat) * tintM, 0.0, 1.0);
          float lum = dot(clamp(c1 * look.x, 0.0, 1.0), LUMA);
          vec3 levels = mix(ALBEDO_LEVELS, mix(METALLIC_LEVELS, DARK_METALLIC_LEVELS, smoothstep(0.55, 0.0156, lum)), sMetal);
          c = pbrFit(c1, lum, max(c1.r, max(c1.g, c1.b)), x0, levels, look.x);
        } else {
          float lum = dot(clamp(c * look.x, 0.0, 1.0), LUMA);
          vec3 levels = mix(ALBEDO_LEVELS, mix(METALLIC_LEVELS, DARK_METALLIC_LEVELS, smoothstep(0.55, 0.0156, lum)), sMetal);
          c = pbrFit(mix(tintM * c, tintM, sat), lum, max(c.r, max(c.g, c.b)), x0, levels, look.x);
        }
      } else if (metallic) {
        c = mix(c, vec3(dot(c, LUMA)), look.z) * tint * (legacyTint ? look.x : 1.0);
      }
      if ((flags & 512) != 0) c *= tint;  // a graffiti: its tint
      vec3 sEmissive = selfIllum ? c * nr.w * 2.0 : vec3(0.0);
      if (holo) {
        vec3 hm = texture(tStickerSfx, layer, -1.0).rgb;
        if (hm.x > 0.0) {
          // the game's view light (PerViewLighting) is not our key light: its term is offset per inspect
          // setup (uHoloShift: a weapon's slot, the display slot of a sticker card), fitted on CS2 captures
          vec2 huv = vec2(hm.y + dot(v, ng) + dot(v, uLightAxis[0]) + uHoloShift, hm.z);
          if (clampV) {
            float h = float(textureSize(tStickerSpectrum, 0).y);
            huv.y = clamp(huv.y, 0.5 / h, 1.0 - 0.5 / h);
          }
          vec3 spec = texture(tStickerSpectrum, vec3(huv, float(i + uStickerBase)), -1.0).rgb;
          float lum = dot(clamp(spec * look.y, 0.0, 1.0), LUMA);
          c = mix(c, pbrFit(spec, lum, max(spec.r, max(spec.g, spec.b)), HOLO_LEVELS.x, HOLO_LEVELS, look.y), hm.x);
          sMetal *= 1.0 - hm.x;
        }
      }
      float alpha = coverage;
      if (wearV.x > 0.0) {
        float wear = wearV.x;
        vec2 bias = wearV.yz;
        float scratch = 1.0 - min(wearV.w, texture(tStickerScratches, suv).r);
        float scratchW = mix(scratch, scratch * 0.5, wear);
        float local = clamp(mix(wear, wear + 2.0 * (inputs.g - 0.5) * smoothstep(1.0, 0.85, wear), wear), 0.0, 1.0);
        float edge = paper ? 0.5 : ((bias.y * (bias.y > 0.0 ? 0.5 : 0.25)) + 0.5) * 0.5;
        float order = clamp(local - pow(clamp((rawAlpha - 0.078431375) * 1.0851064, 0.0, 1.0), bias.x * bias.x), 0.0, 1.0);
        if (paper) {
          float k = clamp(order * 2.0, 0.0, 1.0) + bias.y * local;
          c = mix(vec3(mix(0.7, 0.2 + 0.4 * scratchW, local)), c, smoothstep(k, k + 0.1, scratchW));
        }
        float cut = clamp(order * (1.0 + edge) - edge, 0.0, 1.0);
        if (!(metallic || preserveRough)) sRough = mix(sRough, 0.8, step(scratchW, smoothstep(0.0, 0.35, local)));
        c = mix(c, c * scratchW, local * 0.3);
        alpha *= smoothstep(cut, cut + 0.1, scratchW);
      }
      alpha *= coverage;  // the game multiplies the coverage in twice (its mip fade, then the color's alpha)
      albedo = mix(albedo, clamp(c, 0.0, 1.0), alpha);
      roughness = mix(roughness, clamp(sRough, 0.03, 1.0), alpha);
      metalness = mix(metalness, sMetal, alpha);
      nt = normalize(mix(nt, sNormal, alpha));
      occlusion = mix(occlusion, sOcclusion, alpha);
      sparkle += sSparkle * alpha;
      stickerLight += sEmissive * alpha;
      underSticker = max(underSticker, alpha);
    }
    vec3 ngFront = gl_FrontFacing ? ng : -ng;  // ng was turned to the viewer above; n is built as then
    n = normalize(t * nt.x + b * nt.y + ngFront * nt.z);
    if (!gl_FrontFacing) n = -n;
  }
  vec3 f0 = mix(vec3(0.04), albedo, metalness);
  if (uIridescence.x > 0.0) f0 = iridescent(f0, ng, v, uLightAxis[0], rm.b * (1.0 - underSticker));
  // Cloth (csgo_character): where cloth is set, the specular color becomes sqrt(albedo) * sheen
  // scale and the lobe a cloth one (below) instead of GGX.
  vec3 sheenColor = clamp(sqrt(albedo) * uSheenScale, 0.0, 1.0);
  vec3 diffuseColor = albedo * (1.0 - metalness);

  vec3 color = vec3(0.0);
  vec3 diffuseLight = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    vec3 amp = uLight[i].rgb;
    float sharp = uLight[i].a;
    diffuseLight += amp * uLightDiffuse * sgIrradiance(uLightAxis[i], sharp, n) / PI;
    color += amp * sgSpecular(uLightAxis[i], sharp, n, v, roughness, f0) * (1.0 - cloth);
    if (cloth > 0.0) color += cloth * amp * sheen(uLightAxis[i], sharp, n, v, roughness, sheenColor);
  }
  // environment: camera-space normal and reflection
  mat3 toCamera = transpose(uCameraBasis);
  float nDotV = clamp(dot(n, v), 0.001, 1.0);
  vec3 envSpecular = environment(toCamera * reflect(-v, n), roughness) * envBrdf(f0, roughness, nDotV);
  // a sticker card's room reflection is cut down on its paper and plastic, never on metal (foil, gold: their color is that reflection)
  color += envSpecular * mix(uEnvSpecular, 1.0, metalness) * (1.0 - cloth);
  // cloth under the environment: Charlie's directional albedo is about 0.1-0.2 for usual roughness
  if (cloth > 0.0) color += cloth * sheenColor * environment(toCamera * n, 1.0) * 0.15;
  diffuseLight += environment(toCamera * n, 1.0) * uEnvDiffuse;
  color += (diffuseColor + sparkle) * diffuseLight;
  color *= mix(1.0, occlusion, 0.8);
  if (uSelfIllum > 0.0) color += albedo * texture(tSelfIllum, vUv).r * uSelfIllum;
  color += stickerLight;

  // csgo_simple_liquid, ported from the game's pixel shader (decompiled; rain and the map's own
  // lights left out). Same math, in glTF axes with lengths in inches; the map's cube map is the
  // backdrop (liquidBehind), its lights and probes are the studio's (above).
  if (uLayout == 3) {
    const float INCH = 0.0254;
    vec3 P = vPosition / INCH;                       // world position (_20308)
    vec3 V = normalize(P - uCameraPosition / INCH);  // camera to point (_10145)
    vec3 N = n;                                      // normal-mapped normal (_23415)
    vec3 G = normalize(uLqGravity);                  // gravity (_24402)
    vec3 up = -G;
    vec3 rel = P - uLqCenter;                        // position from the liquid's centre (input_0)
    vec4 normalTexel = texture(tNormal, vUv);        // rg normal, b roughness (_19718)
    float rough = normalTexel.b;                     // _23988
    float mask = clamp((texture(tTintMask, vUv).r - g_flMaskMinimum) * (1.0 / (g_flMaskMaximum + 0.001)), 0.0, 1.0);
    float rim = clamp(1.0 - dot(-V, N), 0.0, 1.0);   // _13948
    float glassEdge = clamp(2.0 * (rim - g_flFresnelGlassThickness), 0.0, 1.0);  // _20985
    vec3 baseColor = albedoTexel.rgb * mix(vec3(1.0), vec3(0.2), vec3(glassEdge * mask));
    float clock = fract((uLqTime + 1.0) * 0.005) * 200.0;           // input_2 (vertex tint x = 1)
    float t = 3.0 * clock * floor(g_flLiquidWobbleSpeed * 200.0);   // _12833
    float bubbleTime = t * 0.005;
    float agitation = pow(g_flTestAgitation, 2.0) + 0.01;          // _5345
    // the screen-plane coordinates of the point around the centre, turned with gravity (_7986)
    vec3 relView = transpose(uCameraBasis) * rel;
    vec3 gravityView = normalize(vec3((transpose(uCameraBasis) * G).xy, 0.0));
    vec2 plane = vec2(dot(relView, cross(gravityView, vec3(0.0, 0.0, 1.0))), dot(relView, gravityView));
    float facingUp = dot(vec3(0.0, 1.0, 0.0), up);                  // the model's up against gravity (_14629)
    vec3 levels = mix(mix(g_vLiquidLevelDownwardsMinMidMax, g_vLiquidLevelSidewardsMinMidMax, vec3(clamp(facingUp + 1.0, 0.0, 1.0))),
      g_vLiquidLevelUpwardsMinMidMax, vec3(clamp(facingUp, 0.0, 1.0)));
    float fill = g_flLiquidLevelHeight;                              // the vertex tint is white: delta has no effect
    float level = mix(mix(levels.x, levels.y, clamp(fill * 2.0, 0.0, 1.0)), levels.z, clamp((fill - 0.5) * 2.0, 0.0, 1.0))
      + dot(uLqCenter, up);                                          // _17433
    float alongGravity = length(N * up);                             // _22288
    float tension = ((rim * mix(0.25, 1.0, alongGravity)) + (pow(rim, 5.0) * 0.8)) * g_flSurfaceTension;  // _4623
    float tilt = mix(0.5, 1.0, abs(facingUp));                       // _14290
    float wavelength = (g_flLiquidWobbleWavelength * tilt) * mix(0.2, 0.6, agitation);
    float ta = t * 0.104, tb = t * -0.104, across = 1.0 - alongGravity;
    float waves = ((((((((agitation * exp(sin(dot(vec2(-1.24211, 1.142074) * wavelength, plane) + (t * 0.034)) - 1.0)) * 0.125)
      + (exp(sin(dot(vec2(2.8211, 2.920740) * wavelength, plane) + (t * 0.044)) - 1.0) * 0.333333))
      + ((agitation * exp(sin(dot(vec2(-3.24211, -3.642074) * wavelength, plane) + (t * 0.024)) - 1.0)) * 0.111111))
      + ((agitation * exp(sin(dot(vec2(3.74211, -3.642074) * wavelength, plane) + (t * 0.029)) - 1.0)) * 0.111111))
      * exp((sin(dot(vec2(-8.74211, 13.642074) * wavelength, plane) + ta) * across) * 0.14))
      * exp((sin(dot(vec2(13.74211, 14.642074) * wavelength, plane) + tb) * across) * 0.13))
      * exp((sin(dot(vec2(-23.742109, -13.642074) * wavelength, plane) + ta) * across) * 0.1))
      * exp((sin(dot(vec2(31.742109, -20.642075) * wavelength, plane) + tb) * across) * 0.08);  // _23968
    float wobble = ((((waves * g_flLiquidWobbleScale) * pow(agitation, 2.0)) * tilt * 15.0) * (1.5 - rim)) - (agitation * 0.25);  // _3143
    float height = dot(P, up);                                       // _11687
    float viewGravity = dot(V, G);                                   // _8828

    // bubbles: four layers of round cells drifting up (_8199 ... _23013)
    vec2 cells = plane * g_flBubbleSpaceScale + (normalTexel.xy - vec2(0.5)) * 0.25;
    float bubbleSize = (1.5 * (g_flBubbleScale * mix(g_flBubblesMinimum, g_flBubblesMaximum, pow(g_flTestAgitation, 9.0) + 0.25)))
      / (1.0 + abs((((level + tension) + wobble) - height) * g_flBubbleDepthFalloff));  // _3053 (vertex tint y = 1)
    cells.y += (0.4 * wobble) * bubbleSize;
    float sy = (sin(cells.y) * 0.25) + (sin(cells.y * 23.1984) * 0.02);
    float sx = (sin(cells.x * 1.294) * 0.25) + (sin(cells.x * 18.1984) * 0.04);
    float bubbleEdge = 4.0 * (1.0 - rough);
    float inv = 1.0 / max(bubbleSize, 0.001);
    vec2 c1 = ((fract((((cells + vec2(0.2 - sy, 0.356 + sx)) * 0.6) + (((vec2(0.1, 1.0) * bubbleTime) * 0.25) * g_flBubbleSpeed)) * 1.74) * 2.0) - vec2(1.0)) * inv;
    vec2 c2 = ((fract((((cells + vec2(-0.2 + sy, -0.56 - sx)) * 0.55) + (((vec2(-0.1, 1.0) * bubbleTime) * 0.3) * g_flBubbleSpeed)) * 2.74) * 2.0) - vec2(1.0)) * inv;
    vec2 c3 = ((fract((((cells + vec2(0.35 - sy * 0.5, 0.6 - sx * 0.5)) * 0.5) + (((vec2(0.13, 1.0) * bubbleTime) * 0.35) * g_flBubbleSpeed)) * 4.74) * 2.0) - vec2(1.0)) * inv;
    vec2 c4 = ((fract((((cells + vec2(-0.42 + sy * 0.5, -0.76 + sx * 0.5)) * 0.45) + (((vec2(-0.14, 1.0) * bubbleTime) * 0.4) * g_flBubbleSpeed)) * 5.34) * 2.0) - vec2(1.0)) * inv;
    float l1 = length(c1), l2 = length(c2), l3 = length(c3), l4 = length(c4);
    float b1 = clamp(bubbleEdge * (1.0 - l1), 0.0, 1.0), b2 = clamp(bubbleEdge * (1.0 - l2), 0.0, 1.0);
    float b3 = clamp(bubbleEdge * (1.0 - l3), 0.0, 1.0), b4 = clamp(bubbleEdge * (1.0 - l4), 0.0, 1.0);
    vec2 d1 = c1 * l1 * l1, d2 = c2 * l2 * l2, d3 = c3 * l3 * l3, d4 = c4 * l4 * l4;
    vec3 bubbleColor = mix(g_vBubbleColorInner, g_vBubbleColorOuter, vec3(length(d1))) * b1
      + mix(g_vBubbleColorInner, g_vBubbleColorOuter, vec3(length(d2))) * b2
      + mix(g_vBubbleColorInner, g_vBubbleColorOuter, vec3(length(d3))) * b3
      + mix(g_vBubbleColorInner, g_vBubbleColorOuter, vec3(length(d4))) * b4;
    float bubbles = (b1 + b2 + b3 + b4) * bubbleSize;               // _19498

    // the surface, the water line and the liquid behind (_3921 ... _21761)
    float surface = ((level + wobble) + (bubbles * 0.025)) + (abs(viewGravity) * -0.05);  // _3921
    float sharp = (g_flLiquidSharpness * mask) * mix(1.0, 0.2, pow(rough, 1.5));        // _4095
    float above = height - ((surface + tension) + 1.5 * (min(0.3, clamp(1.0 - abs(G.y), 0.0, 1.0)) * (rim - 0.2)));  // _5526
    float facing = 1.0 - rim;                                        // _16978
    float facing2 = facing * facing;                                 // _19871
    float waterLine = ((1.0 - clamp((abs(above - 0.05) * facing2) * sharp, 0.0, 1.0)) * facing2) * g_flWaterLineStrength;  // _4472
    float overSurface = clamp((above * sharp) * 0.25, 0.0, 1.0);     // _12614
    float underSurface = 1.0 - overSurface;                          // _3697
    vec3 relBack = rel;
    relBack.y *= g_flLiquidBackCylinderOrSphere;                     // the game's z (up)
    float backOffset = (((1.5 * g_flLiquidBackOffset) * pow(clamp(viewGravity, 0.0, 1.0), 2.0)) * facing) * length(relBack);  // _5854
    float aboveBack = above - backOffset;                            // _14945
    float overBack = clamp((aboveBack * sharp) * 0.125, 0.0, 1.0);   // _13659
    float backFade = 1.0 - clamp((clamp(above / max(backOffset, 1e-5), 0.0, 1.0) * g_flLiquidBackFade) * 0.5, 0.0, 1.0);  // _5461
    float back = (1.0 - overBack) * backFade;                        // _7534
    float liquidAmount = clamp((waterLine + underSurface) + back, 0.0, 1.0);  // _21055
    float surfaceSeen = clamp((back - underSurface) * mask, 0.0, 1.0);        // _9387
    float liquidMask = clamp(liquidAmount * mask, 0.0, 1.0);                  // _21761
    float under = clamp(underSurface, 0.0, 1.0);                              // _9466
    vec2 bubbleNormal = ((((d1 * b1) + (d2 * b2)) + (d3 * b3) + (d4 * b4)) * bubbleSize) * under;  // _4221
    float noLine = 1.0 - waterLine;                                  // _16782

    // the liquid's color: hue turned round the grey axis, saturation kept (_12355 ... _4789)
    vec3 liquidRaw = (g_vLiquidColor * g_flLiquidBrightness) * clamp(noLine, 0.0, 1.0);
    float hc = cos(g_flLiquidColorHueShift), hs = sin(g_flLiquidColorHueShift);
    float mx = max(liquidRaw.r, max(liquidRaw.g, liquidRaw.b));
    float saturation = mx == 0.0 ? 0.0 : (mx - min(liquidRaw.r, min(liquidRaw.g, liquidRaw.b))) / mx;
    const vec3 GREY = vec3(0.57735);
    vec3 liquid = mix(vec3(dot(liquidRaw, vec3(0.2125, 0.7154, 0.0721))),
      ((liquidRaw * hc) + (cross(GREY, liquidRaw) * hs)) + ((GREY * dot(GREY, liquidRaw)) * (1.0 - hc)), vec3(pow(saturation, 0.125)))
      * mix(vec3(1.0), bubbleColor * 4.0, vec3(clamp(g_flBubbleOpacity * (bubbles * under), 0.0, 1.0)));
    vec3 surfaceColor = baseColor * mix(vec3(1.0), liquid, vec3(liquidMask));
    surfaceColor += ((((liquid * g_flLiquidBrightness) * pow(facing, 3.0)) * liquidMask) / vec3(1.0 + max(surface - height, 0.0))) * g_flLiquidInnerGlow;
    surfaceColor *= 1.0 + ((g_flBrightenEmptyArea * mask) * clamp(1.0 - liquidAmount, 0.0, 1.0));  // _8673

    // the surface's normal, bent by bubbles and the waves (_15116), and the refraction (_7431)
    vec3 camUp = uCameraBasis[1];
    float toSurface = ((clamp(1.0 - ((clamp(above, 0.0, 1.0) - clamp(aboveBack, 0.0, 1.0)) * 0.5), 0.0, 1.0) * clamp(liquidAmount, 0.0, 1.0)) * surfaceSeen)
      * (0.25 + (backFade * 0.666667));
    vec3 bubbled = normalize(mix(N, -V, vec3(-0.3)) + (((camUp * bubbleNormal.y) + (cross(camUp, V) * bubbleNormal.x)) * g_flBubbleStrength));
    vec3 liquidNormal = normalize(mix(bubbled, normalize(vec3(0.0, 0.0, wobble * 0.5) - G), vec3(toSurface)));  // the game's x axis is glTF's z
    float ior = mix(mix(g_flGlassRefraction, g_flLiquidRefraction, liquidAmount), g_flLiquidSurfaceRefraction, surfaceSeen);  // _11859
    float notEdge = 1.0 - glassEdge;                                 // _7133
    vec3 f0l = mix(vec3(g_flReflectance), surfaceColor, vec3(albedoTexel.a));  // _24253
    vec3 bent = mix(N, mix(N, liquidNormal, vec3(0.75)), vec3(liquidAmount));  // _14278
    vec3 refracted = refract(V, bent, ior);
    vec3 through = mix(reflect(V, bent), refracted, vec3(length(refracted)));  // _7431
    float refractRough = mix(0.1, 1.0, clamp(rough * g_flRefractRoughnessMultiplier, 0.0, 1.0));  // _23698
    float transparency = mix(g_flCubeRefractTransparency, g_flCubeRefractLiquidTransparency, liquidAmount);  // _18406
    vec3 seen = mix(surfaceColor * mix(1.25, 0.75, rim), vec3(1.0), vec3(clamp(transparency - 1.0, 0.0, 1.0)))
      * liquidBehind(through, refractRough) * g_flCubeRefractBrightness;  // _19791
    float seenAmount = clamp(transparency * mask, 0.0, 1.0);         // _10033
    vec3 emitted = ((liquid * liquidMask) * g_flLiquidEmissiveStrength) + seen * seenAmount;  // _7811

    // lighting, as the game composes it: diffuse (the liquid shows what is behind it), specular
    // of the glass, a light seen through it, then the liquid surface's own specular
    float lr = max(rough, 0.03);
    vec3 envDiffuseL = environment(toCamera * N, 1.0) * uEnvDiffuse;
    vec3 directDiffuse = vec3(0.0), directSpecular = vec3(0.0), surfaceSpecular = vec3(0.0);
    float lr2 = max(max(mix(mix(rough, clamp(g_flLiquidRoughness, 0.0, 1.0), clamp((overSurface - overBack) * 2.0, 0.0, 1.0)), 0.75,
      (((1.0 - clamp((abs(above - 0.09) * facing2) * sharp, 0.0, 1.0)) * facing2) * g_flWaterLineStrength) * 2.0), 0.0), 0.03);  // _11005
    lr2 = min(lr2, 1.0);  // the water line's mix can overshoot; the game's cube mips clamp it, our lobes need it
    for (int i = 0; i < 6; i++) {
      directDiffuse += uLight[i].rgb * sgIrradiance(uLightAxis[i], uLight[i].a, N) / PI;
      directSpecular += uLight[i].rgb * sgSpecular(uLightAxis[i], uLight[i].a, N, -V, lr, f0l);
      surfaceSpecular += uLight[i].rgb * sgSpecular(uLightAxis[i], uLight[i].a, liquidNormal, -V, lr2, f0l);
    }
    float nv = clamp(dot(N, -V), 0.001, 1.0);
    vec3 brdf = envBrdf(f0l, lr, nv);
    color = (directDiffuse + envDiffuseL * (vec3(1.0) - brdf)) * mix(surfaceColor * (1.0 - albedoTexel.a), seen, vec3(seenAmount)) + emitted;
    color += directSpecular + environment(toCamera * reflect(V, N), lr) * brdf;
    // the key light seen through the glass (the game's sun)
    vec3 glintDir = refract(V, bent, mix(ior, 1.0, 0.5));  // zero past the critical angle
    float glint = pow(clamp(dot(glintDir / max(length(glintDir), 1e-6), uLightAxis[0]), 0.0, 1.0), 40.0 / (rough + 0.2));
    color += surfaceColor * uLight[0].rgb * (((glint + (pow(glint, 400.0 / (rough + 0.2)) * 4.0)) * mask) * 4.0) * transparency * 2.0 * g_flCubeRefractBrightness * mask;
    vec3 surfaceLight = emitted + surfaceSpecular
      + environment(toCamera * reflect(V, liquidNormal), lr2) * envBrdf(f0l, lr2, clamp(dot(liquidNormal, -V), 0.001, 1.0));
    color += (surfaceLight * mix(albedoTexel.rgb, color, vec3(0.5))) * mix(g_flLiquidSpecularStrength, g_flLiquidSurfaceSpecularStrength * clamp(viewGravity * 4.0, 0.0, 1.0), overSurface)
      * liquidMask * noLine * notEdge;
  }

  if (uDebug == 5) color = vec3(any(isnan(color)) || any(isinf(color)) ? 1.0 : 0.0, any(lessThan(color, vec3(0.0))) ? 1.0 : 0.0, 0.0);
  else if (uDebug == 1) color = albedo;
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
 * With ENVIRONMENT, tuned against captures of the game's inspect view (a cool, dim room with a
 * bright ceiling), see docs/rendering.md.
 */
export const STUDIO_RIG = [
  { axis: [0.55, 0.65, 0.55], light: [3.2, 3.25, 3.4, 18.0] },
  { axis: [-0.75, 0.25, 0.6], light: [0.45, 0.5, 0.6, 6.0] },
  { axis: [0.1, 0.45, -0.9], light: [2.2, 2.3, 2.6, 16.0] },
  { axis: [0.0, 1.0, 0.1], light: [0.3, 0.32, 0.36, 4.0] },
  { axis: [0.0, -1.0, 0.2], light: [0.04, 0.045, 0.05, 2.0] },
  { axis: [0.0, 0.0, 1.0], light: [0.05, 0.055, 0.065, 1.0] },
];

/** The procedural room (linear colors): ceiling, walls, floor, ceiling strip strength. */
export const ENVIRONMENT = {
  sky: [0.62, 0.65, 0.74], horizon: [0.4, 0.42, 0.47], ground: [0.15, 0.15, 0.16], strip: 2.0, diffuse: 1.7,
};

// The scene's background behind the item: its image (already tone mapped) along each pixel's
// view ray, the camera's own frame (it does not turn with the item).
const SKY_VERTEX = `#version 300 es
out vec2 vNdc;
void main() {
  vNdc = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(vNdc, 1.0, 1.0);
}
`;
const SKY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform sampler2D tSky;
uniform vec2 uTanHalfFov;  // the background's own, wider than the item's: a far scene, not magnified
uniform vec3 uCrop;        // the camera's zoom, as for the item
uniform bool uPhoto;       // a flat picture of the scene (the game's inspect view), covering the canvas
uniform mat3 uSkyTurn;     // a panorama turns with the view (the item seen from all round, in its scene)
uniform float uAspect;     // canvas width / height, over the picture's
out vec4 outColor;
const float PI = 3.14159265;
void main() {
  if (uPhoto) {  // centred, covering the canvas (CSS object-fit: cover)
    vec2 s = uAspect > 1.0 ? vec2(1.0, 1.0 / uAspect) : vec2(uAspect, 1.0);
    outColor = vec4(texture(tSky, vec2(0.5 + vNdc.x * 0.5 * s.x, 0.5 - vNdc.y * 0.5 * s.y)).rgb, 1.0);
    return;
  }
  vec3 d = uSkyTurn * normalize(vec3((uCrop.xy + vNdc / uCrop.z) * uTanHalfFov, -1.0));
  vec2 uv = vec2(0.5 + atan(d.x, -d.z) / (2.0 * PI), acos(clamp(d.y, -1.0, 1.0)) / PI);
  // a little blur, as the game's depth of field: the scene is a 1024-pixel panorama
  vec2 px = vec2(1.0) / vec2(textureSize(tSky, 0));
  vec3 c = textureLod(tSky, uv, 0.0).rgb * 0.36;
  c += (textureLod(tSky, uv + vec2(px.x, 0.0) * 1.5, 0.0).rgb + textureLod(tSky, uv - vec2(px.x, 0.0) * 1.5, 0.0).rgb
      + textureLod(tSky, uv + vec2(0.0, px.y) * 1.5, 0.0).rgb + textureLod(tSky, uv - vec2(0.0, px.y) * 1.5, 0.0).rgb) * 0.16;
  outColor = vec4(c, 1.0);  // sRGB bytes, written as they are
}
`;

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** Column-major mat3: camera-space directions turned by the view's [yaw, pitch] away from its framing. */
function skyTurn([yaw, pitch] = [0, 0]) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  // Ry(yaw) * Rx(pitch)
  return new Float32Array([cy, 0, -sy, sy * sp, cp, cy * sp, sy * cp, -sp, cy * cp]);
}

export class WeaponRenderer {
  constructor(gl) {
    this.gl = gl;
    this.program = compileProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER, "weapon");
    this.sky = null;      // { program, uniforms } once a scene is shown
    this.envMap = null;   // { env, image, levels }: a game scene behind the item (setEnvironment)
    this.exposure = 1.0;
    this.debug = 0;
    this.background = [0, 0, 0, 0];  // premultiplied RGBA; transparent by default
    this.environment = structuredClone(ENVIRONMENT);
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
    const map = this.envMap;
    const crop = camera.crop ? [camera.crop.x, camera.crop.y, camera.crop.zoom] : [0, 0, 1];
    if (map) {
      this.sky ??= compileProgram(gl, SKY_VERTEX, SKY_FRAGMENT, "sky");
      gl.useProgram(this.sky.program);
      gl.disable(gl.DEPTH_TEST);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, map.image);
      gl.bindSampler(0, null);
      gl.uniform1i(this.sky.uniforms.tSky.location, 0);
      // the background through a 75° (vertical) lens, whatever the item's zoom
      const [tx, ty] = camera.tanHalfFov ?? [1, 1];
      const skyTan = Math.tan((75 * Math.PI) / 360);
      setUniform(gl, this.sky.uniforms.uTanHalfFov, [skyTan * (tx / ty), skyTan]);
      setUniform(gl, this.sky.uniforms.uCrop, crop);
      setUniform(gl, this.sky.uniforms.uPhoto, map.photo);
      gl.uniformMatrix3fv(this.sky.uniforms.uSkyTurn.location, false, skyTurn(map.photo ? [0, 0] : this.skyTurn));
      setUniform(gl, this.sky.uniforms.uAspect, (viewport[0] / Math.max(1, viewport[1])) / (map.imageAspect || 1));
      gl.bindVertexArray(null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.enable(gl.DEPTH_TEST);
    }
    gl.useProgram(program);
    setUniform(gl, uniforms.uEnvMap, Boolean(map));
    if (uniforms.uSkyTurn) gl.uniformMatrix3fv(uniforms.uSkyTurn.location, false, skyTurn(map && !map.photo ? this.skyTurn : [0, 0]));
    if (map) {
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, map.env);
      gl.bindSampler(7, null);
      gl.uniform1i(uniforms.tEnv.location, 7);
      setUniform(gl, uniforms.uEnvLevels, map.levels);
    }

    setUniform(gl, uniforms.uViewProjection, camera.viewProjection);
    setUniform(gl, uniforms.uCameraPosition, camera.position);
    setUniform(gl, uniforms.uExposure, this.exposure);
    setUniform(gl, uniforms.uTanHalfFov, camera.tanHalfFov ?? [1, 1]);
    setUniform(gl, uniforms.uCrop, crop);
    setUniform(gl, uniforms.uBackdropOn, Boolean(this.backdrop));
    if (this.backdrop) gl.uniform3fv(uniforms.uBackdrop.location, this.backdrop.flat());
    setUniform(gl, uniforms.uLqTime, this.time ?? 0);
    setUniform(gl, uniforms.uDebug, this.debug);
    const [right, up, forward] = camera.basis;
    gl.uniformMatrix3fv(uniforms.uCameraBasis.location, false, [...right, ...up, ...forward]);
    const env = this.environment;
    setUniform(gl, uniforms.uEnvSky, env.sky);
    setUniform(gl, uniforms.uEnvHorizon, env.horizon);
    setUniform(gl, uniforms.uEnvGround, env.ground);
    setUniform(gl, uniforms.uEnvStrip, env.strip);
    setUniform(gl, uniforms.uEnvDiffuse, env.diffuse * (this.envDiffuseScale ?? 1));
    if (uniforms.uLightDiffuse) setUniform(gl, uniforms.uLightDiffuse, this.lightDiffuse ?? 1);
    if (uniforms.uEnvSpecular) setUniform(gl, uniforms.uEnvSpecular, this.envSpecular ?? 1);
    if (uniforms.uHoloShift) setUniform(gl, uniforms.uHoloShift, this.holoShift ?? 0.35);
    const axes = [];
    const lights = [];
    for (const { axis, light } of this.rig ?? STUDIO_RIG) {  // the game's lights (game-lights.js) or the studio's
      const world = [0, 1, 2].map(i => right[i] * axis[0] + up[i] * axis[1] + forward[i] * axis[2]);
      const len = Math.hypot(...world);
      axes.push(...world.map(c => c / len));
      lights.push(...light);
    }
    gl.uniform3fv(uniforms.uLightAxis.location, axes);
    gl.uniform4fv(uniforms.uLight.location, lights);

    const units = { tAlbedo: 0, tRoughMetal: 1, tNormal: 2, tOcclusion: 3, tTintMask: 4, tGlitter: 5, tSelfIllum: 6 };
    for (const [name, unit] of Object.entries(units)) gl.uniform1i(uniforms[name].location, unit);
    // stickers: units 8-14 (samplers of different types may not share a unit, even unused)
    gl.uniform1i(uniforms.tDecal.location, 15);
    gl.uniform1i(uniforms.tBones.location, 16);  // vertex shader only
    // meshes without bones leave aJoints disabled: its generic value must be an integer one
    gl.vertexAttribI4ui(5, 0, 0, 0, 0);
    const stickerUnits = { tStickerInputs: 8, tStickerScratches: 9, tStickerColor: 10, tStickerNR: 11, tStickerSfx: 12,
      tStickerSpectrum: 13, tStickerGlitter: 14 };
    for (const [name, unit] of Object.entries(stickerUnits)) if (uniforms[name]) gl.uniform1i(uniforms[name].location, unit);
    const st = this.stickers;  // { arrays: {color, nr, sfx, spectrum, glitter}, scratches, sampler, count }
    if (st) {
      for (const [name, key] of [["tStickerColor", "color"], ["tStickerNR", "nr"], ["tStickerSfx", "sfx"],
        ["tStickerSpectrum", "spectrum"], ["tStickerGlitter", "glitter"]]) {
        gl.activeTexture(gl.TEXTURE0 + stickerUnits[name]);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, st.arrays[key]);
        gl.bindSampler(stickerUnits[name], st.sampler);
      }
      gl.activeTexture(gl.TEXTURE9);
      gl.bindTexture(gl.TEXTURE_2D, st.scratches);
      gl.bindSampler(9, st.sampler);
    }

    const drawPart = part => {
      const t = part.textures;
      [t.albedo, t.roughMetal, t.normal, t.occlusion, t.tintMask ?? t.albedo, t.glitter ?? t.normal, t.selfIllum ?? t.albedo].forEach((tex, unit) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.bindSampler(unit, part.sampler);
      });
      setUniform(gl, uniforms.uRoughMetalSrgb, part.roughMetalSrgb);
      setUniform(gl, uniforms.uNormalSrgb, part.normalSrgb ?? false);
      setUniform(gl, uniforms.uOcclusionSrgb, part.occlusionSrgb ?? false);
      setUniform(gl, uniforms.uLayout, part.layout ?? 0);
      setUniform(gl, uniforms.uSheenScale, part.sheenScale ?? 0);
      const adjust = part.adjustments;
      setUniform(gl, uniforms.uAdjust, adjust?.enabled ?? false);
      setUniform(gl, uniforms.uAdjustments, adjust ? [adjust.hue, adjust.saturation, adjust.contrast, adjust.brightness] : [0, 1, 1, 1]);
      setUniform(gl, uniforms.uColorTint, adjust?.tint ?? [1, 1, 1]);
      setUniform(gl, uniforms.uGlitter, adjust?.glitter ?? [0, 1, 0, 0]);
      setUniform(gl, uniforms.uRoughMetal, adjust?.roughMetal ?? [1, 1, 0, 1]);
      setUniform(gl, uniforms.uStatTrak, part.statTrak ?? -1);
      const liquid = part.liquid;
      if (liquid) {
        gl.uniform4fv(uniforms.uLq.location, liquid.scalars);
        for (const [name, value] of Object.entries(liquid.vectors)) setUniform(gl, uniforms[name], value);
      }
      setUniform(gl, uniforms.uZBias, part.zBias ?? 0);
      gl.uniformMatrix4fv(uniforms.uModel.location, false, part.model ?? IDENTITY);
      setUniform(gl, uniforms.uSkinned, Boolean(part.bones && part.primitive.skinned));
      if (part.bones && part.primitive.skinned) {
        gl.activeTexture(gl.TEXTURE16);
        gl.bindTexture(gl.TEXTURE_2D, part.bones);
      }
      setUniform(gl, uniforms.uMetal, part.metal ?? [1, 0]);
      setUniform(gl, uniforms.uDecal, Boolean(part.textures.decal));
      const detail = part.textures.detail && part.adjustments?.detail;
      if (uniforms.uDetail) setUniform(gl, uniforms.uDetail, detail ? [detail.blend, detail.mask, detail.mode, 1] : [0, 0, 0, 0]);
      if (detail) gl.uniform4fv(uniforms["uDetailXform[0]"]?.location ?? uniforms.uDetailXform.location, detail.xform);
      if (part.textures.decal || detail) {
        gl.activeTexture(gl.TEXTURE15);
        gl.bindTexture(gl.TEXTURE_2D, part.textures.decal ?? part.textures.detail);
        gl.bindSampler(15, part.sampler);
      }
      setUniform(gl, uniforms.uSelfIllum, part.selfIllum ?? 0);
      setUniform(gl, uniforms.uAlphaTest, part.alphaTest ?? 0);
      setUniform(gl, uniforms.uPearlescentScale, part.pearlescentScale ?? 0);
      setUniform(gl, uniforms.uIridescence, part.iridescence ?? [0, 0, 0]);
      const ps = st && part.stickers;  // this part's sticker uniforms (engine.js stickerUniforms)
      setUniform(gl, uniforms.uStickerCount, ps ? ps.count : 0);
      setUniform(gl, uniforms.uStickerBase, ps?.base ?? 0);
      setUniform(gl, uniforms.uPatches, Boolean(ps?.patches));
      if (ps?.squash) gl.uniform1fv(uniforms.uStickerSquash.location, ps.squash);
      if (ps) {
        gl.activeTexture(gl.TEXTURE8);
        gl.bindTexture(gl.TEXTURE_2D, ps.inputs);
        gl.bindSampler(8, part.sampler);
        gl.uniform4fv(uniforms["uStickerPlace[0]"]?.location ?? uniforms.uStickerPlace.location, ps.place);
        gl.uniform4fv(uniforms.uStickerWear.location, ps.wear);
        gl.uniform4fv(uniforms.uStickerLook.location, ps.look);
        gl.uniform3fv(uniforms.uStickerTint.location, ps.tint);
        gl.uniform1iv(uniforms.uStickerFlags.location, ps.flags);
      }
      if (part.cull) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(part.primitive.vao);
      gl.drawElements(gl.TRIANGLES, part.primitive.count, part.primitive.indexType, 0);
    };
    for (const part of parts) drawPart(part);
    gl.bindVertexArray(null);
    for (let unit = 0; unit < 16; unit++) gl.bindSampler(unit, null);
  }
}
