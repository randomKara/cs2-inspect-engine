/**
 * Reads the pipeline's meshes (.glb with KHR_mesh_quantization) into GPU buffers.
 * Only what the pipeline writes is supported: one mesh, non-interleaved attributes.
 */

const COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const LOCATIONS = { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 };

export function parseGlb(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error("not a .glb file");
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLength)));
  const binOffset = 20 + jsonLength + 8;
  return { json, bin: new Uint8Array(buffer, binOffset, view.getUint32(20 + jsonLength, true)) };
}

/**
 * Uploads every primitive. Returns [{ vao, count, indexType, material, role, bounds }].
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
      gl.vertexAttribPointer(location, COUNT[acc.type], acc.componentType, !!acc.normalized, bv.byteStride ?? 0, 0);
    }
    const { acc, bytes } = accessor(prim.indices);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    const position = json.accessors[prim.attributes.POSITION];
    const material = json.materials[prim.material];
    return {
      vao,
      count: acc.count,
      indexType: acc.componentType,
      material: material.name,
      role: material.extras?.role ?? "plain",
      bounds: { min: position.min, max: position.max },
    };
  });
}
