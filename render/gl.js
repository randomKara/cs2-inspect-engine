/**
 * Small WebGL2 helpers: programs, textures, samplers and render targets.
 * Everything else in render/ is written against these few functions.
 */

export function createContext(canvas, { alpha = true, antialias = true, preserveDrawingBuffer = false } = {}) {
  const gl = canvas.getContext("webgl2", { alpha, antialias, premultipliedAlpha: true, preserveDrawingBuffer, powerPreference: "high-performance" });
  if (!gl) throw new Error("WebGL2 is not available in this browser");
  return gl;
}

/**
 * Compiles and links a program: { program, uniforms, ready() }. The calls return at once and
 * the driver compiles aside: `await ready()` waits for it without freezing the page (a large
 * shader takes up to seconds on some drivers; KHR_parallel_shader_compile), and rejects on a
 * compile error. Reading `uniforms` before that waits for the compilation, blocking.
 */
export function compileProgram(gl, vertexSource, fragmentSource, label = "program") {
  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    return s;
  };
  const vs = shader(gl.VERTEX_SHADER, vertexSource);
  const fs = shader(gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  let uniforms = null;
  const finish = () => {
    if (uniforms) return uniforms;
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
      const log = [gl.getShaderInfoLog(vs), gl.getShaderInfoLog(fs), gl.getProgramInfoLog(program)].filter(Boolean).join("\n");
      throw new Error(`${label}: shader compilation failed\n${log}`);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return (uniforms = uniformLocations(gl, program));
  };
  return {
    program,
    get uniforms() { return finish(); },
    ready() {
      return new Promise((resolve, reject) => {
        const poll = () => {
          if (parallel && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR) && !gl.isContextLost()) return setTimeout(poll, 4);
          try { finish(); resolve(); } catch (error) { reject(error); }
        };
        poll();
      });
    },
  };
}

function uniformLocations(gl, program) {
  const out = {};
  const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(program, i);
    const name = info.name.replace(/\[0\]$/, "");
    out[name] = { location: gl.getUniformLocation(program, info.name), type: info.type, size: info.size };
  }
  return out;
}

/** Sets a uniform from a number, boolean or array, whatever its GLSL type. */
export function setUniform(gl, u, value) {
  const v = typeof value === "boolean" ? Number(value) : value;
  const arr = typeof v === "number" ? [v] : v;
  switch (u.type) {
    case gl.FLOAT: gl.uniform1f(u.location, arr[0]); break;
    case gl.FLOAT_VEC2: gl.uniform2f(u.location, arr[0] ?? 0, arr[1] ?? 0); break;
    case gl.FLOAT_VEC3: gl.uniform3f(u.location, arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0); break;
    case gl.FLOAT_VEC4: gl.uniform4f(u.location, arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0, arr[3] ?? 0); break;
    case gl.INT: case gl.BOOL: case gl.SAMPLER_2D: gl.uniform1i(u.location, arr[0] | 0); break;
    case gl.INT_VEC2: case gl.BOOL_VEC2: gl.uniform2i(u.location, arr[0] | 0, arr[1] | 0); break;
    case gl.INT_VEC3: case gl.BOOL_VEC3: gl.uniform3i(u.location, arr[0] | 0, arr[1] | 0, arr[2] | 0); break;
    case gl.INT_VEC4: case gl.BOOL_VEC4: gl.uniform4i(u.location, arr[0] | 0, arr[1] | 0, arr[2] | 0, arr[3] | 0); break;
    case gl.UNSIGNED_INT: gl.uniform1ui(u.location, arr[0] >>> 0); break;
    case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.location, false, arr); break;
    case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.location, false, arr); break;
    default: throw new Error(`unsupported uniform type 0x${u.type.toString(16)}`);
  }
}

/**
 * Uploads an image (ImageBitmap, canvas, typed array) as a mipmapped texture.
 * srgb: the shader reads it with sRGB decoding, as the game's SrgbRead(true) textures.
 */
export function createTexture(gl, source, { srgb = false, width, height, mipmaps = true } = {}) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  const internal = srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8;
  if (ArrayBuffer.isView(source)) {
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
  } else {
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }
  if (mipmaps) gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmaps ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  tex.width = width ?? source.width;   // kept for building texture arrays (createTextureArray)
  tex.height = height ?? source.height;
  tex.srgb = srgb;
  return tex;
}

/**
 * Half-float RGB texture (position maps). It has a single level: TEXTURE_MAX_LEVEL 0 keeps
 * it complete under mipmapped samplers, since RGB16F mipmaps cannot be generated.
 */
export function createHalfFloatTexture(gl, data, width, height) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB16F, width, height, 0, gl.RGB, gl.HALF_FLOAT, data);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  return tex;
}

/** A 1x1 texture of one color, for shader inputs a material does not provide. */
export function solidTexture(gl, rgba, srgb = false) {
  const px = new Uint8Array(rgba.map(c => Math.round(Math.min(1, Math.max(0, c)) * 255)));
  return createTexture(gl, px, { width: 1, height: 1, srgb, mipmaps: false });
}

const WRAP = { wrap: "REPEAT", mirror: "MIRRORED_REPEAT", clamp: "CLAMP_TO_EDGE", border: "CLAMP_TO_EDGE", mirrorOnce: "MIRRORED_REPEAT" };

/**
 * Sampler object for a sampler state. filter: "point" | "bilinear" | "trilinear" | "aniso",
 * wrapU / wrapV: keys of WRAP.
 */
export function createSampler(gl, { filter = "trilinear", wrapU = "wrap", wrapV = "wrap" }, anisotropyExt = null) {
  const s = gl.createSampler();
  const min = { point: gl.NEAREST_MIPMAP_NEAREST, bilinear: gl.LINEAR_MIPMAP_NEAREST }[filter] ?? gl.LINEAR_MIPMAP_LINEAR;
  gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, min);
  gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, filter === "point" ? gl.NEAREST : gl.LINEAR);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl[WRAP[wrapU] ?? "REPEAT"]);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl[WRAP[wrapV] ?? "REPEAT"]);
  if (anisotropyExt && (filter === "aniso" || filter === "trilinear")) {
    gl.samplerParameterf(s, anisotropyExt.TEXTURE_MAX_ANISOTROPY_EXT, 8);
  }
  return s;
}

/** Color render target with mipmaps, used for the generated (composite) textures. */
export function createRenderTarget(gl, size, { srgb = true } = {}) {
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  const levels = Math.floor(Math.log2(size)) + 1;
  gl.texStorage2D(gl.TEXTURE_2D, levels, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, size, size);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const framebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { texture, framebuffer, size };
}

/**
 * A mipmapped 2D texture array made of existing textures, one per layer, scaled to the largest
 * (GPU blits). Used where a shader reads a numbered series of textures as one array.
 */
/**
 * A linear RGB half-float texture from a mip chain the caller computed (each level half the
 * previous): levels = [{ data: Uint16Array, width, height }]. Wraps across, clamps up and down
 * (an equirectangular environment).
 */
export function createMipChainTexture(gl, levels) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
  levels.forEach((l, i) => gl.texImage2D(gl.TEXTURE_2D, i, gl.RGB16F, l.width, l.height, 0, gl.RGB, gl.HALF_FLOAT, l.data));
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels.length - 1);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export function createTextureArray(gl, layers, { srgb = false } = {}) {
  const width = Math.max(...layers.map(t => t.width || 1));
  const height = Math.max(...layers.map(t => t.height || 1));
  const array = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, array);
  const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, levels, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, width, height, layers.length);
  const read = gl.createFramebuffer(), draw = gl.createFramebuffer();
  layers.forEach((tex, layer) => {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, array, 0, layer);
    gl.blitFramebuffer(0, 0, tex.width || 1, tex.height || 1, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.LINEAR);
  });
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  gl.deleteFramebuffer(read);
  gl.deleteFramebuffer(draw);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, array);
  gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
  return array;
}
