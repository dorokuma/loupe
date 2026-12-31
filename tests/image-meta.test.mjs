import test from "node:test";
import assert from "node:assert/strict";
import { makeContext, loadModule } from "./harness.mjs";

const ctx = makeContext();
const mod = await loadModule("image-meta.js", ctx, {});
const { parseImageMeta, base64ToBytes, fnv1a64Hex, fnv1a64Bytes, computeFitBox, computeInitialWindowSize } = mod.namespace;

test("MP4: bounded boxes, brands, video track dimensions and honest unknown-size window", () => {
  const box = ({ type, data = Buffer.alloc(0), extended = false }) => {
    const head = Buffer.alloc(extended ? 16 : 8);
    head.writeUInt32BE(extended ? 1 : head.length + data.length); head.write(type, 4, 4, "ascii");
    if (extended) head.writeUInt32BE(head.length + data.length, 12);
    return Buffer.concat([head, data]);
  };
  const ftyp = ({ major = "isom", compatible = "mp42" } = {}) => box({ type: "ftyp", data: Buffer.concat([Buffer.from(major), Buffer.alloc(4), Buffer.from(compatible)]) });
  const track = ({ version = 0, handler = "vide" } = {}) => {
    const tkhd = Buffer.alloc(version === 1 ? 96 : 84); tkhd[0] = version;
    tkhd.writeUInt32BE(1920 * 65536, version === 1 ? 88 : 76); tkhd.writeUInt32BE(1080 * 65536, version === 1 ? 92 : 80);
    const hdlr = Buffer.alloc(12); hdlr.write(handler, 8);
    return box({ type: "trak", data: Buffer.concat([box({ type: "tkhd", data: tkhd }), box({ type: "mdia", data: box({ type: "hdlr", data: hdlr }) })]) });
  };
  const parse = (data) => plain(parseImageMeta(new Uint8Array(data)));
  const unknown = { format: "mp4", width: 0, height: 0, estimated: true };
  // A COMPLETE file must carry at least one intact moov: a bare ftyp (truncated
  // download or header-only forgery) is rejected, not accepted as 0x0.
  assert.equal(parse(ftyp()), null);
  const minimal = Buffer.concat([ftyp(), box({ type: "moov", data: track({ handler: "vide" }) })]);
  assert.deepEqual(parse(minimal), { format: "mp4", width: 1920, height: 1080 });
  for (const version of [0, 1]) {
    const file = Buffer.concat([ftyp(), box({ type: "mdat", data: Buffer.alloc(1024 * 1024) }), box({ type: "moov", extended: true, data: Buffer.concat([track({ handler: "soun" }), track({ version })]) })]);
    assert.deepEqual(parse(file), { format: "mp4", width: 1920, height: 1080 });
  }
  // No vide track extractable: honest 0x0, never fabricated dimensions.
  assert.deepEqual(parse(Buffer.concat([ftyp(), box({ type: "moov", data: track({ handler: "soun" }) })])), unknown);
  // Legitimate fragmented/multi-segment MP4: moof+mdat pairs far past the old
  // 64-box cap still parse (the bound is now 2048, still finite).
  const segs = [];
  for (let i = 0; i < 40; i++) segs.push(box({ type: "moof", data: Buffer.alloc(16) }), box({ type: "mdat", data: Buffer.alloc(1024) }));
  assert.deepEqual(parse(Buffer.concat([ftyp(), box({ type: "moov", data: track() }), ...segs])), { format: "mp4", width: 1920, height: 1080 });
  // The bound stays finite, but REACHING it is not malformed: boxes already
  // read stand on their own, so ftyp+moov+2047 free (2049 top-level boxes,
  // truncated walk) keeps its validated metadata.
  const many = [];
  for (let i = 0; i < 2047; i++) many.push(box({ type: "free" }));
  assert.deepEqual(parse(Buffer.concat([ftyp(), box({ type: "moov", data: track() }), ...many])), { format: "mp4", width: 1920, height: 1080 });
  // Still strict: no moov among the bounded boxes, or a garbled tail, rejects.
  const manyNoMoov = [];
  for (let i = 0; i < 2049; i++) manyNoMoov.push(box({ type: "free" }));
  assert.equal(parse(Buffer.concat([ftyp(), ...manyNoMoov])), null);
  for (const major of ["avif", "heic", "M4A ", "qt  ", "zzzz", "iso\0"]) assert.equal(parse(ftyp({ major, compatible: major === "zzzz" ? "zzzz" : "isom" })), null, major);
  const truncated = ftyp().subarray(0, 16);
  const zero = ftyp(); zero.writeUInt32BE(0);
  const tooLarge = ftyp(); tooLarge.writeUInt32BE(4097);
  const high64 = box({ type: "ftyp", data: Buffer.alloc(8), extended: true }); high64.writeUInt32BE(1, 8);
  // Tail garbage after an otherwise complete file: <8 trailing bytes, or a box
  // whose declared size runs past EOF, are both fatal for a complete file.
  const oversizedTail = Buffer.concat([minimal, Buffer.from([0, 0, 0, 100, 0x6a, 0x75, 0x6e, 0x6b]), Buffer.alloc(10)]);
  for (const invalid of [truncated, zero, tooLarge, high64, Buffer.concat([ftyp(), Buffer.from("bad")]), Buffer.concat([ftyp(), ...Array.from({ length: 64 }, () => box({ type: "free" }))]), Buffer.concat([minimal, Buffer.from("bad")]), oversizedTail, Buffer.from("<html>404</html>")]) assert.equal(parse(invalid), null);
  deepEq(computeInitialWindowSize({ format: "mp4", width: 1920, height: 1080 }), { width: 600, height: 380 });
  deepEq(computeInitialWindowSize(unknown), { width: 600, height: 380 });
});

function u8(arr) { return new Uint8Array(arr); }
function b(arr) { return Buffer.from(arr); } // test-side only (not in sandbox)
// Objects returned from the vm realm fail deepStrictEqual across realms.
function plain(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function deepEq(actual, expected, msg) { assert.deepEqual(plain(actual), expected, msg); }

test("fnv1a64Bytes hashes raw bytes directly (no string/comma coercion), matches BigInt reference", () => {
  const ref = (bytes) => {
    let h = 0xcbf29ce484222325n; const p = 0x100000001b3n, mask = 0xffffffffffffffffn;
    for (const byte of bytes) { h = (h ^ BigInt(byte)) & mask; h = (h * p) & mask; }
    return h.toString(16).padStart(16, "0");
  };
  for (const arr of [[], [0], [1, 2, 3], Array.from({ length: 1000 }, (_, i) => i % 256)]) {
    const u8 = new Uint8Array(arr);
    assert.equal(fnv1a64Bytes(u8), ref(u8), arr.length + " bytes");
  }
  // Must reject non-Uint8Array rather than stringify it (the 20 MiB trap).
  assert.throws(() => fnv1a64Bytes("1,2,3"), /expected Uint8Array/);
});

test("FNV-1a 64 matches BigInt reference (incl. UTF-8)", () => {
  const ref = (s) => {
    let h = 0xcbf29ce484222325n; const p = 0x100000001b3n, mask = 0xffffffffffffffffn;
    for (const byte of Buffer.from(s, "utf8")) { h = (h ^ BigInt(byte)) & mask; h = (h * p) & mask; }
    return h.toString(16).padStart(16, "0");
  };
  for (const s of ["", "a", "abc", "file|local|/tmp/x.png|1700000000:12345", "图片.png", "🙂"]) {
    assert.equal(fnv1a64Hex(s), ref(s), s);
  }
});

test("base64ToBytes decodes standard and multiline base64 without Buffer", () => {
  for (const s of ["", "ab", "abc", "abcd", "iVBORw0KGgo=", "aGVsbG8=", "YWJj\nZGVm", "YWJ\n=", "YW\r\nJj\t ZGVm\n"]) {
    assert.deepEqual(Array.from(base64ToBytes(s)), Array.from(Buffer.from(s, "base64")), JSON.stringify(s));
  }
  assert.throws(() => base64ToBytes("a"), /invalid length/);
  assert.throws(() => base64ToBytes("YW=a"), /invalid character/);
  assert.throws(() => base64ToBytes("YWJ==="), /invalid length/);
  assert.throws(() => base64ToBytes("YWJ=="), /invalid length/);
  assert.throws(() => base64ToBytes("Y==="), /invalid length/);
});

test("parseImageMeta handles PNG, GIF, WebP, JPEG and SVG", () => {
  // PNG IHDR 3x5
  deepEq(parseImageMeta(u8([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 5, 8, 2])),
    { format: "png", width: 3, height: 5 });
  // GIF89a 7x9
  deepEq(parseImageMeta(u8([...b("GIF89a"), 7, 0, 9, 0])), { format: "gif", width: 7, height: 9 });
  // JPEG SOF0 16x8 (with an APP0 segment before it)
  deepEq(parseImageMeta(u8([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8, 0, 8, 0, 16, 1, 1, 17, 0])),
    { format: "jpeg", width: 16, height: 8 });
  // WebP VP8X: width=12,height=34
  const vp8x = new Uint8Array(30); vp8x.set(b("RIFF"), 0); vp8x.set(b("WEBP"), 8); vp8x.set(b("VP8X"), 12);
  vp8x[24] = 11; vp8x[27] = 33;
  deepEq(parseImageMeta(vp8x), { format: "webp", width: 12, height: 34 });
  // SVG width/height, viewBox fallback, unit conversion, no-size default
  deepEq(parseImageMeta(b('<svg width="120" height="80"></svg>')), { format: "svg", width: 120, height: 80 });
  deepEq(parseImageMeta(b('<svg viewBox="0 0 200 100"></svg>')), { format: "svg", width: 200, height: 100 });
  deepEq(parseImageMeta(b('<svg width="2in" height="10mm"></svg>')), { format: "svg", width: 192, height: 38 });
  deepEq(parseImageMeta(b("<svg></svg>")), { format: "svg", width: 800, height: 600, estimated: true });
  deepEq(
    parseImageMeta(b('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M0 0h24"/></svg>')),
    { format: "svg", width: 24, height: 24, monochrome: true },
  );
  deepEq(
    parseImageMeta(b('<svg viewBox="0 0 24 24" stroke-width="2" fill="#3B82F6"/>')),
    { format: "svg", width: 24, height: 24 },
  );
});

test("parseImageMeta rejects malformed headers (no false positives)", () => {
  assert.equal(parseImageMeta(new Uint8Array(3)), null);
  assert.equal(parseImageMeta(u8([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])), null); // truncated PNG
  assert.equal(parseImageMeta(b("not an image at all")), null);
  const zeroDim = u8([...b("GIF89a"), 0, 0, 5, 0]);
  assert.equal(parseImageMeta(zeroDim), null);
});

test("computeFitBox: fit / manual / clamps", () => {
  deepEq(computeFitBox({ width: 1000, height: 500, availW: 760, availH: 492, mode: "fit" }),
    { drawW: 760, drawH: 380 });
  deepEq(computeFitBox({ width: 100, height: 100, availW: 760, availH: 492, mode: "manual", scale: 1.25 }),
    { drawW: 125, drawH: 125 });
  deepEq(computeFitBox({ width: 100, height: 100, availW: 760, availH: 492, mode: "manual", scale: 99 }),
    { drawW: 800, drawH: 800 }); // maxUpscale default 8
});

test("computeInitialWindowSize clamps to [420..960]x[320..740]", () => {
  deepEq(computeInitialWindowSize({ width: 4000, height: 3000 }), { width: 896, height: 740 });
  deepEq(computeInitialWindowSize({ width: 100, height: 100 }), { width: 420, height: 320 });
  deepEq(computeInitialWindowSize({ width: 1920, height: 1080 }), { width: 960, height: 608 });
});
