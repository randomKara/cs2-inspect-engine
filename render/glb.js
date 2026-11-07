/**
 * Reads the pipeline's meshes (.glb with KHR_mesh_quantization) into GPU buffers.
 * Only what the pipeline writes is supported: one mesh, non-interleaved attributes.
 */

const COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const LOCATIONS = { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3, TEXCOORD_1: 4, JOINTS_0: 5, WEIGHTS_0: 6 };

export function parseGlb(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error("not a .glb file");
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)));
  const binOffset = 20 + jsonLength + 8;
  return { json, bin: new Uint8Array(buffer, binOffset, view.getUint32(20 + jsonLength, true)) };
}

/**
 * Uploads every primitive. Returns [{ vao, count, indexType, material, role, bounds, surface: { area, centroid } }].
 */
export function uploadGlb(gl, buffer) {
  const { json, bin } = parseGlb(buffer);
  const accessor = i => {
    const acc = json.accessors[i];
    const bv = json.bufferViews[acc.bufferView];
    return { acc, bv, bytes: bin.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength) };
  };

  return json.meshes[0].primitives.map(prim => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    for (const [name, index] of Object.entries(prim.attributes)) {
      const location = LOCATIONS[name];
      if (location === undefined) continue;
      const { acc, bv, bytes } = accessor(index);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(location);
      if (name === "JOINTS_0") gl.vertexAttribIPointer(location, COUNT[acc.type], acc.componentType, bv.byteStride ?? 0, 0);
      else gl.vertexAttribPointer(location, COUNT[acc.type], acc.componentType, !!acc.normalized, bv.byteStride ?? 0, 0);
    }
    const { acc, bytes } = accessor(prim.indices);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    const position = json.accessors[prim.attributes.POSITION];
    const material = json.materials[prim.material];
    // the centre of its surface (triangles weighted by their area): a point on the item, where it
    // turns round (an item's bounding box centre can be in the air)
    const pos = accessor(prim.attributes.POSITION);
    const stride = (pos.bv.byteStride ?? 12) / 4;
    const p = new Float32Array(pos.bytes.buffer, pos.bytes.byteOffset, pos.bytes.byteLength / 4);
    const idx = acc.componentType === 5125 ? new Uint32Array(bytes.buffer, bytes.byteOffset, acc.count)
      : new Uint16Array(bytes.buffer, bytes.byteOffset, acc.count);
    let area = 0;
    const centroid = [0, 0, 0];
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const a = idx[t] * stride, b = idx[t + 1] * stride, c = idx[t + 2] * stride;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const w = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      area += w;
      for (let k = 0; k < 3; k++) centroid[k] += w * (p[a + k] + p[b + k] + p[c + k]) / 3;
    }
    return {
      vao,
      count: acc.count,
      indexType: acc.componentType,
      material: material.name,
      role: material.extras?.role ?? "plain",
      stickerUv: prim.attributes.TEXCOORD_1 !== undefined,  // where stickers are projected (csgo_weapon)
      skinned: prim.attributes.JOINTS_0 !== undefined,     // agents: drawn posed by their bones
      bounds: { min: position.min, max: position.max },
      surface: { area, centroid: area > 0 ? centroid.map(v => v / area) : position.min.map((v, k) => (v + position.max[k]) / 2) },
    };
  });
}
