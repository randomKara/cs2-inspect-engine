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
uniform mat4 uViewProjection;
uniform int uStatTrak;      // StatTrak display: the counter value (-1: not a display)
uniform float uZBias;       // csgo_weapon g_flZBias: drawn slightly in front (the display on its module)
out vec3 vPosition;
out vec3 vNormal;
out vec4 vTangent;
out vec2 vUv;
void main() {
  vPosition = aPosition;
  vNormal = aNormal;
  vTangent = aTangent;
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
  gl_Position = uViewProjection * vec4(aPosition, 1.0);
  gl_Position.z += uZBias * 0.01 * gl_Position.w;  // negative: towards the camera, as in the game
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
uniform sampler2D tTintMask;   // csgo_weapon color adjustments mask (r)
uniform bool uAdjust;          // F_ENABLE_ADJUSTMENTS
uniform vec4 uAdjustments;     // hue shift (radians), saturation, contrast, brightness
uniform vec3 uColorTint;       // g_vColorTint, linear
uniform sampler2D tGlitter;    // g_tGlitterNormal: flake normals (rg, hemi-octahedral) and coverage (a)
uniform vec4 uGlitter;         // intensity (0 = off), scale (with g_flUvScale1), rainbow spread, rainbow balance
uniform int uLayout;           // 0: weapon paint composites, 1: csgo_character textures,
                               // 2: a csgo_weapon material used directly (charms, unpainted parts)
uniform vec4 uRoughMetal;      // layout 2: roughness contrast and brightness, metalness remap range
uniform sampler2D tSelfIllum;  // csgo_weapon self-illumination mask (r)
uniform float uSelfIllum;      // its brightness (0 = off)
uniform float uAlphaTest;      // alpha-test reference (0 = off)
uniform vec4 uLiquid;          // layout 3 (csgo_simple_liquid): level (0-1), part's bottom and top (y), brightness
uniform vec3 uLiquidColor;     // its color, linear
uniform float uLiquidHue;      // and its hue turn (radians)
uniform vec4 uGlass;           // environment seen through the glass, its brightness, water line, liquid roughness
uniform int uLiquidPass;       // layout 3: 1 draws its solid parts only (mask 0), 2 its glass only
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
vec3 environment(vec3 d, float roughness) {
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

void main() {
  vec4 albedoTexel = texture(tAlbedo, vUv);
  if (uAlphaTest > 0.0 && albedoTexel.a < uAlphaTest) discard;
  vec3 albedo = albedoTexel.rgb * uColorTint;
  if (uAdjust) albedo = adjustColor(albedo, texture(tTintMask, vUv).r);
  vec4 rm = texture(tRoughMetal, vUv);
  if (uRoughMetalSrgb) rm.rgb = linearToSrgb(rm.rgb);
  vec3 encodedNormal = texture(tNormal, vUv).rgb;
  if (uNormalSrgb) encodedNormal = linearToSrgb(encodedNormal);
  float roughness = uLayout == 1 ? encodedNormal.b : rm.r;
  float metalness = rm.g;
  if (uLayout == 2) {  // csgo_weapon: g_fTextureRoughnessContrast / Brightness, g_vMetalnessRemapRange
    roughness = clamp(((roughness - 0.5) * uRoughMetal.x + 0.5) * uRoughMetal.y, 0.0, 1.0);
    metalness = mix(uRoughMetal.z, uRoughMetal.w, metalness);
  }
  // csgo_simple_liquid: g_tLiquidMask tells the glass (white, its greys: wear on the glass) from
  // the solid parts (black: color texture, metal where its alpha is set)
  float glassMask = uLayout == 3 ? texture(tTintMask, vUv).r : 0.0;
  bool isGlass = glassMask > 0.03;
  if (uLayout == 3) {
    if ((uLiquidPass == 1 && isGlass) || (uLiquidPass == 2 && !isGlass)) discard;
    roughness = 0.35;
    metalness = albedoTexel.a;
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
  vec3 f0 = mix(vec3(0.04), albedo, metalness);
  if (uIridescence.x > 0.0) f0 = iridescent(f0, ng, v, uLightAxis[0], rm.b);
  // Cloth (csgo_character): where cloth is set, the specular color becomes sqrt(albedo) * sheen
  // scale and the lobe a cloth one (below) instead of GGX.
  vec3 sheenColor = clamp(sqrt(albedo) * uSheenScale, 0.0, 1.0);
  vec3 diffuseColor = albedo * (1.0 - metalness);

  vec3 color = vec3(0.0);
  vec3 diffuseLight = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    vec3 amp = uLight[i].rgb;
    float sharp = uLight[i].a;
    diffuseLight += amp * sgIrradiance(uLightAxis[i], sharp, n) / PI;
    color += amp * sgSpecular(uLightAxis[i], sharp, n, v, roughness, f0) * (1.0 - cloth);
    if (cloth > 0.0) color += cloth * amp * sheen(uLightAxis[i], sharp, n, v, roughness, sheenColor);
  }
  // environment: camera-space normal and reflection
  mat3 toCamera = transpose(uCameraBasis);
  float nDotV = clamp(dot(n, v), 0.001, 1.0);
  vec3 envSpecular = environment(toCamera * reflect(-v, n), roughness) * envBrdf(f0, roughness, nDotV);
  color += envSpecular * (1.0 - cloth);
  // cloth under the environment: Charlie's directional albedo is about 0.1-0.2 for usual roughness
  if (cloth > 0.0) color += cloth * sheenColor * environment(toCamera * n, 1.0) * 0.15;
  diffuseLight += environment(toCamera * n, 1.0) * uEnvDiffuse;
  color += (diffuseColor + sparkle) * diffuseLight;
  color *= mix(1.0, occlusion, 0.8);
  if (uSelfIllum > 0.0) color += albedo * texture(tSelfIllum, vUv).r * uSelfIllum;

  // csgo_simple_liquid's glass, approximated: see-through, tinted by the color texture, with its
  // wear (the mask's greys) and reflections; below the seed's level the liquid, nearly opaque,
  // darker at the bottom, with a bright water line. Blended over what is behind it (premultiplied).
  float alpha = 1.0;
  if (uLayout == 3 && isGlass) {
    float h = (vPosition.y - uLiquid.y) / max(1e-6, uLiquid.z - uLiquid.y);
    float below = 1.0 - smoothstep(uLiquid.x - 0.003, uLiquid.x + 0.003, h);
    float wear = clamp((1.0 - glassMask) * 3.0, 0.0, 1.0);
    float fresnel = 0.04 + 0.96 * pow(1.0 - nDotV, 5.0);
    float facing = gl_FrontFacing ? 1.0 : 0.35;  // the far side, seen through the near one
    vec3 reflection = environment(toCamera * reflect(-v, n), 0.08) * mix(0.04, 1.0, fresnel);
    vec3 highlights = vec3(0.0);
    for (int i = 0; i < 6; i++) highlights += uLight[i].rgb * sgSpecular(uLightAxis[i], uLight[i].a, n, v, 0.08, vec3(0.04));
    vec3 ambient = environment(toCamera * n, 1.0) * uEnvDiffuse + diffuseLight * 0.3;
    vec3 liquid = rotateHue(uLiquidColor, uLiquidHue);
    // the liquid's own texture: the glass's wear and the normal map's relief show through it
    float relief = clamp(0.5 + 2.5 * (nt.x + nt.y), 0.0, 1.0);
    vec3 liquidLit = liquid * ambient * uLiquid.w * 0.3 * mix(0.4, 1.0, smoothstep(0.0, max(0.05, uLiquid.x), h))
      * (1.0 - 0.45 * wear) * mix(0.8, 1.1, relief);
    vec3 haze = albedo * ambient * 0.6 * (1.0 + wear);
    float line = uGlass.z * exp(-pow((h - uLiquid.x) / 0.01, 2.0));
    color = mix(haze, liquidLit, below) + liquid * ambient * line * 0.6 + (reflection + highlights) * facing;
    alpha = clamp(mix(0.32 + 0.35 * wear, 0.78, below) + fresnel * 0.4 + line * 0.3, 0.0, 1.0);
  }

  if (uDebug == 1) color = albedo;
  else if (uDebug == 2) color = vec3(roughness);
  else if (uDebug == 3) color = vec3(metalness);
  else if (uDebug == 4) color = n * 0.5 + 0.5;
  else color = neutralToneMap(color * uExposure);
  outColor = vec4(linearToSrgb(clamp(color, 0.0, 1.0)) * alpha, alpha);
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

export class WeaponRenderer {
  constructor(gl) {
    this.gl = gl;
    this.program = compileProgram(gl, VERTEX_SHADER, FRAGMENT_SHADER, "weapon");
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
    gl.useProgram(program);

    setUniform(gl, uniforms.uViewProjection, camera.viewProjection);
    setUniform(gl, uniforms.uCameraPosition, camera.position);
    setUniform(gl, uniforms.uExposure, this.exposure);
    setUniform(gl, uniforms.uDebug, this.debug);
    const [right, up, forward] = camera.basis;
    gl.uniformMatrix3fv(uniforms.uCameraBasis.location, false, [...right, ...up, ...forward]);
    const env = this.environment;
    setUniform(gl, uniforms.uEnvSky, env.sky);
    setUniform(gl, uniforms.uEnvHorizon, env.horizon);
    setUniform(gl, uniforms.uEnvGround, env.ground);
    setUniform(gl, uniforms.uEnvStrip, env.strip);
    setUniform(gl, uniforms.uEnvDiffuse, env.diffuse);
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

    const units = { tAlbedo: 0, tRoughMetal: 1, tNormal: 2, tOcclusion: 3, tTintMask: 4, tGlitter: 5, tSelfIllum: 6 };
    for (const [name, unit] of Object.entries(units)) gl.uniform1i(uniforms[name].location, unit);

    const drawPart = (part, liquidPass) => {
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
      setUniform(gl, uniforms.uLiquid, liquid?.level ?? [0, 0, 1, 1]);
      setUniform(gl, uniforms.uLiquidColor, liquid?.color ?? [0, 0, 0]);
      setUniform(gl, uniforms.uLiquidHue, liquid?.hue ?? 0);
      setUniform(gl, uniforms.uGlass, liquid?.glass ?? [0, 0, 0, 0]);
      setUniform(gl, uniforms.uZBias, part.zBias ?? 0);
      setUniform(gl, uniforms.uSelfIllum, part.selfIllum ?? 0);
      setUniform(gl, uniforms.uAlphaTest, part.alphaTest ?? 0);
      setUniform(gl, uniforms.uPearlescentScale, part.pearlescentScale ?? 0);
      setUniform(gl, uniforms.uIridescence, part.iridescence ?? [0, 0, 0]);
      gl.bindVertexArray(part.primitive.vao);
      setUniform(gl, uniforms.uLiquidPass, liquidPass);
      gl.drawElements(gl.TRIANGLES, part.primitive.count, part.primitive.indexType, 0);
    };
    // Opaque surfaces first (with the solid parts of liquid models); then the glass of liquid
    // models, blended over them without writing depth: its far side (inside) then its near side.
    const liquids = parts.filter(p => p.layout === 3);
    for (const part of parts) drawPart(part, part.layout === 3 ? 1 : 0);
    if (liquids.length) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      for (const culled of [gl.FRONT, gl.BACK]) {  // the faces turned away first
        gl.cullFace(culled);
        for (const part of liquids) drawPart(part, 2);
      }
      gl.disable(gl.CULL_FACE);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }
    gl.bindVertexArray(null);
    for (let unit = 0; unit < 7; unit++) gl.bindSampler(unit, null);
  }
}
