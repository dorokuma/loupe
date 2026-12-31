// Pure QuickJS ESM helpers for image metadata and geometry.
// Deliberately uses ONLY `Uint8Array` / `DataView` / plain JS: no Buffer, no
// TextDecoder/TextEncoder, no atob/btoa, no URL, no node:*, no timers.

const HEX = "0123456789abcdef";

const BASE64_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) table[alphabet.charCodeAt(i)] = i;
  table[43] = 62; // '+'
  table[47] = 63; // '/'
  return table;
})();

/** Decode a base64 string (standard alphabet) into bytes without `atob`/`Buffer`. */
export function base64ToBytes(b64) {
  if (typeof b64 !== "string") throw new Error("base64ToBytes: expected a string");
  let len = b64.length;
  while (len > 0 && /\s/.test(b64.charAt(len - 1))) len--; // trailing whitespace
  const out = new Uint8Array(Math.floor((len * 3) / 4));
  let acc = 0, bits = 0, outPos = 0, validChars = 0, padCount = 0;
  for (let i = 0; i < len; i++) {
    const c = b64.charCodeAt(i);
    if (c === 10 || c === 13 || c === 32 || c === 9) continue; // tolerate whitespace
    if (c === 61) { // '=' padding
      padCount++;
      if (padCount > 2) throw new Error("base64ToBytes: invalid length");
      continue;
    }
    if (padCount > 0) throw new Error("base64ToBytes: invalid character");
    if (c > 127 || BASE64_TABLE[c] < 0) throw new Error("base64ToBytes: invalid character");
    validChars++;
    acc = (acc << 6) | BASE64_TABLE[c];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outPos++] = (acc >> bits) & 0xff;
    }
  }
  if (validChars % 4 === 1 || (padCount > 0 && (validChars + padCount) % 4 !== 0)) {
    throw new Error("base64ToBytes: invalid length");
  }
  return out.subarray(0, outPos);
}

// Multiply two 32-bit ints into a 64-bit (hi,lo), using 16-bit limbs so each
// intermediate product stays below 2^32. Accumulation carries never overflow.
function mul32(a, b) {
  const al = a & 0xffff, ah = a >>> 16, bl = b & 0xffff, bh = b >>> 16;
  const acc = [0, 0, 0, 0]; // little-endian 16-bit limbs
  const addAt = (idx, val) => {
    let i = idx;
    while (val > 0 && i < acc.length) {
      const s = acc[i] + (val & 0xffff);
      acc[i] = s & 0xffff;
      val = (val >>> 16) + (s >>> 16);
      i++;
    }
  };
  addAt(0, al * bl);
  addAt(1, al * bh);
  addAt(1, ah * bl);
  addAt(2, ah * bh);
  return { hi: ((acc[3] << 16) | acc[2]) >>> 0, lo: ((acc[1] << 16) | acc[0]) >>> 0 };
}
// FNV prime = 0x100000001b3 = 0x100 * 2^32 + 0x1b3. Multiplying a 64-bit
// (hi,lo) by it and discarding the overflow beyond 64 bits reduces to:
function mulPrime(aHi, aLo) {
  const ll = mul32(aLo, 0x1b3);
  const lh = mul32(aLo, 0x100);
  const hl = mul32(aHi, 0x1b3);
  return { hi: (ll.hi + lh.lo + hl.lo) >>> 0, lo: ll.lo };
}

function hex64(hi, lo) {
  let out = "";
  out += HEX[(hi >>> 28) & 0xf] + HEX[(hi >>> 24) & 0xf] + HEX[(hi >>> 20) & 0xf] + HEX[(hi >>> 16) & 0xf];
  out += HEX[(hi >>> 12) & 0xf] + HEX[(hi >>> 8) & 0xf] + HEX[(hi >>> 4) & 0xf] + HEX[hi & 0xf];
  out += HEX[(lo >>> 28) & 0xf] + HEX[(lo >>> 24) & 0xf] + HEX[(lo >>> 20) & 0xf] + HEX[(lo >>> 16) & 0xf];
  out += HEX[(lo >>> 12) & 0xf] + HEX[(lo >>> 8) & 0xf] + HEX[(lo >>> 4) & 0xf] + HEX[lo & 0xf];
  return out;
}

/**
 * FNV-1a 64-bit directly over raw bytes — no string coercion. Arrays of
 * 20 MiB must never become comma-decimal text before hashing.
 */
export function fnv1a64Bytes(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error("fnv1a64Bytes: expected Uint8Array");
  // offset basis 0xcbf29ce484222325, prime 0x100000001b3.
  let hi = 0xcbf29ce4 >>> 0;
  let lo = 0x84222325 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]) >>> 0;
    const next = mulPrime(hi, lo);
    hi = next.hi;
    lo = next.lo;
  }
  return hex64(hi, lo);
}

/** FNV-1a 64-bit hash of a string's UTF-8 bytes, as 16 lowercase hex chars. */
export function fnv1a64Hex(str) {
  const s = String(str);
  let hi = 0xcbf29ce4 >>> 0;
  let lo = 0x84222325 >>> 0;
  const feed = (byte) => {
    lo = (lo ^ byte) >>> 0;
    const next = mulPrime(hi, lo);
    hi = next.hi;
    lo = next.lo;
  };
  for (let i = 0; i < s.length; i++) {
    // Hash UTF-8 bytes of each code point (same traversal as fnv1a64Bytes).
    let cp = s.charCodeAt(i);
    if (cp < 0x80) {
      feed(cp & 0xff);
    } else if (cp < 0x800) {
      feed(0xc0 | (cp >> 6)); feed(0x80 | (cp & 0x3f));
    } else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
        feed(0xf0 | (cp >> 18)); feed(0x80 | ((cp >> 12) & 0x3f));
        feed(0x80 | ((cp >> 6) & 0x3f)); feed(0x80 | (cp & 0x3f));
      } else {
        feed(0xe0 | (cp >> 12)); feed(0x80 | ((cp >> 6) & 0x3f)); feed(0x80 | (cp & 0x3f));
      }
    } else {
      feed(0xe0 | (cp >> 12)); feed(0x80 | ((cp >> 6) & 0x3f)); feed(0x80 | (cp & 0x3f));
    }
  }
  return hex64(hi, lo);
}

function ascii(bytes, start, end) {
  let s = "";
  for (let i = start; i < end && i < bytes.length; i++) s += String.fromCharCode(bytes[i] & 0xff);
  return s;
}

function validDims(width, height) {
  return Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= 65535 && height <= 65535;
}

function parsePng(b, view) {
  if (b.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) if (b[i] !== sig[i]) return null;
  let off = 8;
  while (off + 8 <= b.length) {
    const len = view.getUint32(off, false);
    const type = ascii(b, off + 4, off + 8);
    const dataOff = off + 8;
    if (type === "IHDR") {
      if (len < 8 || dataOff + 8 > b.length) return null;
      const width = view.getUint32(dataOff, false);
      const height = view.getUint32(dataOff + 4, false);
      return validDims(width, height) ? { format: "png", width, height } : null;
    }
    // Chunk length beyond the buffer => malformed.
    if (len > b.length - dataOff) return null;
    off = dataOff + len + 4; // skip CRC
  }
  return null;
}

function parseGif(b, view) {
  if (b.length < 10) return null;
  const head = ascii(b, 0, 6);
  if (head !== "GIF87a" && head !== "GIF89a") return null;
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return validDims(width, height) ? { format: "gif", width, height } : null;
}

function parseWebp(b, view) {
  if (b.length < 30) return null;
  if (ascii(b, 0, 4) !== "RIFF" || ascii(b, 8, 12) !== "WEBP") return null;
  const fourcc = ascii(b, 12, 16);
  if (fourcc === "VP8X") {
    if (b.length < 30) return null;
    const width = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
    const height = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    return validDims(width, height) ? { format: "webp", width, height } : null;
  }
  if (fourcc === "VP8 ") {
    if (b.length < 30) return null;
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return validDims(width, height) ? { format: "webp", width, height } : null;
  }
  if (fourcc === "VP8L") {
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const width = 1 + (((b[22] & 0x3f) << 8) | b[21]);
    const height = 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6));
    return validDims(width, height) ? { format: "webp", width, height } : null;
  }
  return null;
}

function parseJpeg(b, view) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let off = 2;
  while (off + 1 < b.length) {
    if (b[off] !== 0xff) return null; // markers must start with 0xff
    // Skip fill bytes 0xff.
    while (off < b.length && b[off] === 0xff) off++;
    if (off >= b.length) return null;
    const marker = b[off++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) return null; // EOI before any SOF
    if (off + 2 > b.length) return null;
    const segLen = view.getUint16(off, false);
    if (segLen < 2 || off + segLen > b.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (segLen < 7) return null;
      const height = view.getUint16(off + 3, false);
      const width = view.getUint16(off + 5, false);
      return validDims(width, height) ? { format: "jpeg", width, height } : null;
    }
    off += segLen;
  }
  return null;
}

function svgUnitToPx(value, unit) {
  const factors = { px: 1, pt: 96 / 72, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, pc: 16 };
  const f = factors[unit] ?? 1;
  const px = Math.round(value * f);
  return px > 0 && px <= 65535 ? px : null;
}

function parseSvg(b) {
  // Decode only the leading portion: SVG dimensions live in the opening tag.
  const n = Math.min(b.length, 32768);
  let s = "";
  let i = 0;
  if (n >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3; // UTF-8 BOM
  for (; i < n; i++) s += String.fromCharCode((b[i] & 0x7f) === b[i] ? b[i] : 0xfffd);
  // Strip XML declaration and comments so attributes inside them are ignored.
  s = s.replace(/<\?[^>]*\?>/g, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const open = s.match(/<svg\b[^>]*>/i);
  if (!open) return null;
  const tag = open[0];
  const attr = (name) => {
    const m = tag.match(new RegExp("(?:^|\\s)" + name + "\\s*=\\s*[\"']([^\"']*)[\"']", "i"));
    return m ? m[1].trim() : null;
  };
  const parseLen = (raw) => {
    if (!raw) return null;
    const m = raw.match(/^([0-9]+(?:\.[0-9]+)?)\s*(px|pt|mm|cm|in|pc)?$/i);
    if (!m) return null; // percentages / complex values handled by viewBox fallback
    return svgUnitToPx(parseFloat(m[1]), (m[2] || "px").toLowerCase());
  };
  const usesCurrentColor = /\bcurrentColor\b/i.test(s);
  const hasExplicitColor = /\b(?:fill|stroke|stop-color)\s*=\s*["']\s*(?!none\b|transparent\b|currentColor\b|inherit\b)[^"']+/i.test(s);
  const monochrome = usesCurrentColor && !hasExplicitColor;
  let width = parseLen(attr("width"));
  let height = parseLen(attr("height"));
  if (!width || !height) {
    const vb = attr("viewBox");
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        const w = Math.round(parts[2]);
        const h = Math.round(parts[3]);
        if (!width && w > 0 && w <= 65535) width = w;
        if (!height && h > 0 && h <= 65535) height = h;
      }
    }
  }
  if (!width || !height) {
    // A syntactically valid SVG without intrinsic size: use a sane default.
    return { format: "svg", width: 800, height: 600, estimated: true, ...(monochrome ? { monochrome: true } : {}) };
  }
  return { format: "svg", width, height, ...(monochrome ? { monochrome: true } : {}) };
}

// ISO-BMFF boxes are traversed by length, never by scanning media payloads.
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso8", "mp41", "mp42", "mp4v", "avc1", "hev1", "hvc1", "av01", "M4V ", "mmp4", "dash", "msdh", "f4v "]);
const NON_MP4_BRANDS = new Set(["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1", "M4A ", "M4B ", "M4P ", "qt  "]);

function readBoxes(b, view, start, end) {
  const boxes = [];
  let off = start;
  let truncated = false;
  // Bounded walk: fragmented/segmented MP4s legitimately carry a moof+mdat
  // pair per segment (a minute of video easily exceeds the old 64 cap), so the
  // bound sits high (2048) but still finite to stop a malformed scan. Reaching
  // the bound is NOT malformed: the boxes read so far come back with a
  // truncated flag and parseMp4 decides from them (a valid ftyp+moov already
  // seen keeps the file acceptable). A short or garbled box header is still
  // fatal, and the walk never scans past the bound.
  while (off < end) {
    if (boxes.length >= 2048) { truncated = true; break; }
    if (off + 8 > end) return null;
    let size = view.getUint32(off, false), header = 8;
    if (size === 1) {
      if (off + 16 > end || view.getUint32(off + 8, false) !== 0) return null;
      size = view.getUint32(off + 12, false);
      header = 16;
    } else if (size === 0) size = end - off;
    if (size < header || size > end - off) return null;
    boxes.push({ type: ascii(b, off + 4, off + 8), dataOff: off + header, end: off + size });
    off += size;
  }
  return { boxes, truncated };
}

function mp4TrackDims(b, view, trak) {
  const trakChildren = readBoxes(b, view, trak.dataOff, trak.end);
  if (!trakChildren) return null;
  const children = trakChildren.boxes;
  const tkhd = children.find((box) => box.type === "tkhd");
  const mdia = children.find((box) => box.type === "mdia");
  if (!tkhd || !mdia) return null;
  const media = readBoxes(b, view, mdia.dataOff, mdia.end);
  const hdlr = media?.boxes.find((box) => box.type === "hdlr");
  if (!hdlr || hdlr.dataOff + 12 > hdlr.end || ascii(b, hdlr.dataOff + 8, hdlr.dataOff + 12) !== "vide") return null;
  const version = b[tkhd.dataOff];
  if (version !== 0 && version !== 1) return null;
  const off = tkhd.dataOff + (version === 1 ? 88 : 76);
  if (off + 8 > tkhd.end) return null;
  const width = Math.round(view.getUint32(off, false) / 65536);
  const height = Math.round(view.getUint32(off + 4, false) / 65536);
  return validDims(width, height) ? { width, height } : null;
}

function parseMp4(b, view) {
  const top = readBoxes(b, view, 0, b.length);
  if (!top) return null;
  const boxes = top.boxes;
  const ftyp = boxes[0];
  // ftyp must have a complete, bounded major/minor/compatible-brand table.
  if (!ftyp || ftyp.type !== "ftyp" || view.getUint32(0, false) === 0 ||
      ftyp.end > 4096 || ftyp.end - ftyp.dataOff < 8 || (ftyp.end - ftyp.dataOff) % 4 !== 0) return null;
  const major = ascii(b, ftyp.dataOff, ftyp.dataOff + 4);
  if (NON_MP4_BRANDS.has(major)) return null;
  const brands = [major];
  for (let off = ftyp.dataOff + 8; off < ftyp.end; off += 4) brands.push(ascii(b, off, off + 4));
  if (brands.some((brand) => !/^[ -~]{4}$/.test(brand)) || !brands.some((brand) => MP4_BRANDS.has(brand))) return null;
  // Loupe validates COMPLETE on-disk files, so a bare ftyp (truncated
  // download, header-only forgery) is NOT a playable container: require at
  // least one intact moov. Video dimensions stay honest - 0x0 is returned
  // only when no vide tkhd can be extracted, never fabricated.
  // A truncated walk (more than 2048 top-level boxes) is NOT a rejection: the
  // boxes already read stand on their own. Without any moov among them there
  // is no complete container to validate, so that case still rejects.
  const moovs = boxes.filter((box) => box.type === "moov");
  if (moovs.length === 0) return null;
  for (const moov of moovs) {
    const moovChildren = readBoxes(b, view, moov.dataOff, moov.end);
    if (!moovChildren) return null;
    const children = moovChildren.boxes;
    for (const trak of children.filter((box) => box.type === "trak")) {
      const dims = mp4TrackDims(b, view, trak);
      if (dims) return { format: "mp4", ...dims };
    }
  }
  return { format: "mp4", width: 0, height: 0, estimated: true };
}

/**
 * Parse image pixel dimensions from a byte buffer.
 * Returns `{ format, width, height, estimated? }` or `null` for invalid/foreign data.
 */
export function parseImageMeta(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Detect by signature first (SVG has no binary magic).
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG") return parsePng(bytes, view);
  if (ascii(bytes, 0, 3) === "GIF") return parseGif(bytes, view);
  if (ascii(bytes, 0, 4) === "RIFF") return parseWebp(bytes, view);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return parseJpeg(bytes, view);
  if (bytes.length >= 16 && ascii(bytes, 4, 8) === "ftyp") return parseMp4(bytes, view);
  const trimmed = ascii(bytes, 0, Math.min(bytes.length, 512)).replace(/^\s+/, "");
  if (trimmed.startsWith("<") || trimmed.toLowerCase().indexOf("<svg") >= 0) return parseSvg(bytes);
  return null;
}

/**
 * Compute display size for rendering. Returns integer logical pixels.
 * `mode`: "fit" | "manual". `scale`: manual zoom factor.
 */
export function computeFitBox({ width, height, availW, availH, mode = "fit", scale = 1, maxUpscale = 8 }) {
  if (!validDims(width, height)) return { drawW: 1, drawH: 1 };
  availW = Math.max(1, Number(availW) || 1);
  availH = Math.max(1, Number(availH) || 1);
  let s;
  if (mode === "manual") {
    s = Math.min(maxUpscale, Math.max(0.1, Number(scale) || 1));
  } else {
    s = Math.min(availW / width, availH / height, Math.max(1, Number(maxUpscale) || 1));
    if (!(s > 0)) s = 1;
  }
  return {
    drawW: Math.max(1, Math.round(width * s)),
    drawH: Math.max(1, Math.round(height * s)),
  };
}

/** Window initial size, clamped to [420..960]x[320..740], aspect-preserved. */
export function computeInitialWindowSize({ width, height, format }) {
  if (format === "mp4") return { width: 600, height: 380 };
  if (!validDims(width, height)) return { width: 760, height: 560 };
  const MIN_W = 420, MAX_W = 960, MIN_H = 320, MAX_H = 740;
  // Reserve 40px top bar + 28px bottom bar from the height budget. Never
  // upscale a small image: show it at natural size (clamped to the minimum
  // window), and only shrink images that exceed the budget.
  const budgetW = MAX_W;
  const budgetH = MAX_H - 68;
  const s = Math.min(1, budgetW / width, budgetH / height);
  let w = Math.round(width * s);
  let h = Math.round(height * s) + 68;
  w = Math.min(MAX_W, Math.max(MIN_W, w));
  h = Math.min(MAX_H, Math.max(MIN_H, h));
  return { width: w, height: h };
}