import test from "node:test";
import assert from "node:assert/strict";
import { makeContext, loadModule } from "./harness.mjs";

const ctx = makeContext();
const mod = await loadModule("image-meta.js", ctx, {});
const { parseImageMeta, base64ToBytes, fnv1a64Hex, fnv1a64Bytes, computeFitBox, computeInitialWindowSize } = mod.namespace;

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

test("base64ToBytes decodes standard base64 without Buffer", () => {
  for (const s of ["", "ab", "abc", "abcd", "iVBORw0KGgo=", "aGVsbG8="]) {
    assert.deepEqual(Array.from(base64ToBytes(s)), Array.from(Buffer.from(s, "base64")), s);
  }
  assert.throws(() => base64ToBytes("a"), /invalid length/);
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
