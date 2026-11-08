/**
 * Decodes CS2 inspect links that carry the item data ("masked" links, used since 2025):
 *
 *   steam://rungame/730/76561202255233023/+csgo_econ_action_preview%20<HEX>
 *
 * HEX is a CEconItemPreviewDataBlock protobuf message framed as
 *   [key byte] [message] [4-byte checksum], every byte XORed with the key byte.
 * Decoding (and encoding) is offline: no request to Steam or to the game coordinator. Older links of the
 * form S…A…D… only reference an item and cannot be decoded without the game coordinator.
 */

// CEconItemPreviewDataBlock and its Sticker message (field number -> name).
const ITEM_FIELDS = {
  1: "accountId", 2: "itemId", 3: "defindex", 4: "paintIndex", 5: "rarity", 6: "quality",
  7: "paintWear", 8: "paintSeed", 9: "killEaterScoreType", 10: "killEaterValue", 11: "customName",
  12: "stickers", 13: "inventory", 14: "origin", 15: "questId", 16: "dropReason", 17: "musicIndex",
  18: "entIndex", 19: "petIndex", 20: "keychains",
};
const STICKER_FIELDS = {
  1: "slot", 2: "stickerId", 3: "wear", 4: "scale", 5: "rotation", 6: "tintId",
  7: "offsetX", 8: "offsetY", 9: "offsetZ", 10: "pattern", 11: "highlightReel", 12: "wrappedSticker",
};
const FLOAT_FIELDS = new Set(["paintWear", "wear", "scale", "rotation", "offsetX", "offsetY", "offsetZ"]);
const REPEATED = { stickers: STICKER_FIELDS, keychains: STICKER_FIELDS };

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The checksum of a framed message (key byte 0 + message), as the game computes it. */
function checksum(framed, messageLength) {
  const crc = crc32(framed);
  return ((crc & 0xffff) ^ Math.imul(messageLength, crc)) >>> 0;
}

function readVarint(bytes, pos) {
  let value = 0n;
  let shift = 0n;
  for (;;) {
    const b = bytes[pos++];
    if (b === undefined) throw new Error("truncated inspect data");
    value |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) return [value, pos];
    shift += 7n;
  }
}

const bitsToFloat = bits => new DataView(Uint32Array.of(bits).buffer).getFloat32(0, true);

function decodeMessage(bytes, fields) {
  const out = {};
  let pos = 0;
  while (pos < bytes.length) {
    let key;
    [key, pos] = readVarint(bytes, pos);
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    const name = fields[field] ?? `field${field}`;
    let value;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(bytes, pos);
      value = FLOAT_FIELDS.has(name) ? bitsToFloat(Number(v & 0xffffffffn)) : v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    } else if (wire === 5) {
      const bits = new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getUint32(0, true);
      pos += 4;
      value = FLOAT_FIELDS.has(name) ? bitsToFloat(bits) : bits;
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(bytes, pos);
      const chunk = bytes.subarray(pos, pos + Number(len));
      pos += Number(len);
      value = REPEATED[name] ? decodeMessage(chunk, REPEATED[name]) : new TextDecoder().decode(chunk);
    } else if (wire === 1) {
      pos += 8;
      continue;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
    if (REPEATED[name]) (out[name] ??= []).push(value);
    else out[name] = value;
  }
  return out;
}

/** Extracts the hex payload from a full inspect link, a "+csgo_econ_action_preview" command or bare hex. */
export function inspectPayload(link) {
  const text = decodeURIComponent(String(link)).trim();
  const m = text.match(/(?:preview\s+|^)([0-9A-Fa-f]{10,})\s*$/);  // short for items with a single field (a case: defindex only)
  return m ? m[1] : null;
}

/**
 * Decodes an inspect link. Returns the item fields (defindex, paintIndex, paintSeed,
 * paintWear, stickers, keychains...) or throws if the link carries no item data.
 *
 * A third of the links seen in the wild (2026-11, links handed out by markets) carry a checksum
 * that is not the game's, around a well-formed message: the same message under two key bytes
 * with two different checksums. Those links are decoded all the same (the game shows them);
 * strict: true rejects them.
 */
export function decodeInspectLink(link, { strict = false } = {}) {
  const hex = inspectPayload(link);
  if (!hex) throw new Error("this inspect link does not carry item data (S…A…D… links need the game coordinator)");
  const raw = Uint8Array.from(hex.match(/../g), h => parseInt(h, 16));
  const key = raw[0];
  const bytes = raw.map(b => b ^ key);
  const message = bytes.subarray(1, bytes.length - 4);
  const stored = new DataView(bytes.buffer, bytes.length - 4, 4).getUint32(0, false);
  const valid = checksum(bytes.subarray(0, bytes.length - 4), message.length) === stored;
  if (!valid && strict) throw new Error("inspect link checksum mismatch");
  const item = decodeMessage(message, ITEM_FIELDS);
  if (!valid && item.defindex === undefined) throw new Error("inspect link checksum mismatch");
  return item;
}

function writeVarint(out, value) {
  let v = BigInt(value);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
}

const floatToBits = f => new DataView(Float32Array.of(f).buffer).getUint32(0, true);

/**
 * Builds an inspect link that carries an item: the inverse of decodeInspectLink.
 * Stickers and keychains (charms) are written with the fields they have: slot, id, wear,
 * scale, rotation, offsets (floats, as the game's protobuf: fixed 32-bit) and pattern.
 * Fields are written in field-number order, as the game does, so encoding a decoded link
 * gives the same link back.
 */
export function encodeInspectLink({ defindex, paintIndex = 0, paintSeed = 0, paintWear = 0, rarity = 0, quality = 0,
  killEaterScoreType, killEaterValue, customName, stickers = [], keychains = [], musicIndex, petIndex }) {
  const message = [];
  const field = (out, number, wire) => writeVarint(out, (number << 3) | wire);
  for (const [number, value] of [[3, defindex], [4, paintIndex], [5, rarity], [6, quality]]) {
    if (value) { field(message, number, 0); writeVarint(message, value); }
  }
  if (paintWear) { field(message, 7, 0); writeVarint(message, floatToBits(paintWear)); }
  if (paintSeed) { field(message, 8, 0); writeVarint(message, paintSeed); }
  if (killEaterScoreType !== undefined) { field(message, 9, 0); writeVarint(message, killEaterScoreType); }
  if (killEaterValue !== undefined) { field(message, 10, 0); writeVarint(message, killEaterValue); }
  if (customName) {
    const text = new TextEncoder().encode(customName);
    field(message, 11, 2); writeVarint(message, text.length); message.push(...text);
  }
  const sub = s => {
    const out = [];
    for (const [number, name] of Object.entries(STICKER_FIELDS)) {
      const value = s[name];
      if (value === undefined || value === null) continue;
      if (FLOAT_FIELDS.has(name)) {
        field(out, Number(number), 5);
        const bits = floatToBits(value);
        out.push(bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, bits >>> 24);
      } else if (value || number === "1") {  // the slot even when 0: the game skips stickers without one
        field(out, Number(number), 0);
        writeVarint(out, value);
      }
    }
    return out;
  };
  const stickerMessages = [[12, stickers]];
  for (const [number, list] of stickerMessages) {
    for (const s of list) {
      const bytes = sub(s);
      field(message, number, 2);
      writeVarint(message, bytes.length);
      message.push(...bytes);
    }
  }
  if (musicIndex) { field(message, 17, 0); writeVarint(message, musicIndex); }
  if (petIndex) { field(message, 19, 0); writeVarint(message, petIndex); }
  for (const s of keychains) {
    const bytes = sub(s);
    field(message, 20, 2);
    writeVarint(message, bytes.length);
    message.push(...bytes);
  }
  const framed = Uint8Array.from([0, ...message]);
  const sum = checksum(framed, message.length);
  const bytes = [...framed, sum >>> 24, (sum >>> 16) & 0xff, (sum >>> 8) & 0xff, sum & 0xff];
  const hex = bytes.map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `steam://rungame/730/76561202255233023/+csgo_econ_action_preview%20${hex}`;
}

const CHARM_DEFINDEX = 1355;
const MUSIC_KIT_DEFINDEX = 1314;
// Items shown as a flat card in the game's inspect view: a sticker, a patch, a graffiti (sealed or not).
const CARD_DEFINDEXES = new Set([1209, 4609, 1348, 1349]);

/**
 * Maps decoded item fields to engine names using assets/index.json (weapons, gloves, charms).
 * @returns {{ weapon: string, paint: string|null, seed: number, wear: number, stickers: object[], keychains: object[] }}
 */
export function itemFromInspect(decoded, index) {
  // A charm on its own: the item "keychain", the charm in its keychain slot, its pattern as seed.
  const charm = decoded.defindex === CHARM_DEFINDEX && decoded.keychains?.[0];
  if (charm) {
    const name = Object.entries(index.weapons).find(([, w]) => w.charmId === charm.stickerId)?.[0];
    if (!name) throw new Error(`unknown charm ${charm.stickerId}`);
    // a sticker slab: the sticker sealed in it, in its sticker slot
    const stickers = charm.wrappedSticker ? [{ slot: 0, stickerId: charm.wrappedSticker }] : undefined;
    return { weapon: name, paint: null, seed: charm.pattern ?? 0, wear: 0, ...(stickers ? { stickers } : {}) };
  }
  // A sticker, patch or graffiti on its own: the engine draws it on a card ("@card").
  if (CARD_DEFINDEXES.has(decoded.defindex)) {
    const kit = decoded.stickers?.[0];
    if (!kit?.stickerId) throw new Error("sticker item without its sticker");
    return { weapon: "@card", paint: null, seed: 0, wear: 0, keychains: [],
      stickers: [{ slot: 0, stickerId: kit.stickerId, wear: kit.wear ?? 0, ...(kit.tintId ? { tintId: kit.tintId } : {}) }] };
  }
  // A music kit: the item "musickit", the kit in its musicIndex.
  if (decoded.defindex === MUSIC_KIT_DEFINDEX) {
    const name = Object.entries(index.weapons).find(([, w]) => w.musicIndex === decoded.musicIndex)?.[0];
    if (!name) throw new Error(`unknown music kit ${decoded.musicIndex}`);
    return { weapon: name, paint: null, seed: 0, wear: 0, stickers: [], keychains: [] };
  }
  const weapon = Object.entries(index.weapons).find(([, w]) => w.defindex === decoded.defindex)?.[0];
  // an item without a model of its own (a key, a pass, a capsule...): its inventory image
  if (!weapon && index.icons?.[decoded.defindex]) return { weapon: "@icon", defindex: decoded.defindex, paint: null, seed: 0, wear: 0, stickers: [], keychains: [] };
  if (!weapon) throw new Error(`unknown weapon defindex ${decoded.defindex}`);
  const paint = Object.entries(index.paints).find(([, p]) => p.index === decoded.paintIndex)?.[0] ?? null;
  // StatTrak: the link carries a kill counter (fields 9 and 10), whatever its value
  const stattrak = decoded.killEaterValue ?? (decoded.killEaterScoreType !== undefined ? 0 : undefined);
  return { weapon, paint, seed: decoded.paintSeed ?? 0, wear: decoded.paintWear ?? 0, ...(stattrak !== undefined ? { stattrak } : {}),
    stickers: decoded.stickers ?? [], keychains: decoded.keychains ?? [], ...(decoded.customName ? { customName: decoded.customName } : {}) };
}
