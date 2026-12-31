import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeContext, loadModule } from "./harness.mjs";

const JPEG_SOF_LATE = (() => {
  const b = new Uint8Array(40000);
  b[0] = 0xff; b[1] = 0xd8;
  const L = 0x8200; // 33280; SOF lands at 33284 (> 32 KiB)
  b[2] = 0xff; b[3] = 0xe1; b[4] = (L >> 8) & 0xff; b[5] = L & 0xff;
  b[6] = 0x45; b[7] = 0x78; b[8] = 0x69; b[9] = 0x66;
  const sof = 4 + L;
  b[sof] = 0xff; b[sof + 1] = 0xc0;
  b[sof + 2] = 0x00; b[sof + 3] = 0x11; b[sof + 4] = 0x08;
  b[sof + 5] = 0x02; b[sof + 6] = 0x58; b[sof + 7] = 0x02; b[sof + 8] = 0x58;
  return b;
})();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 5, 8, 2]);
// Minimal COMPLETE MP4: ftyp + moov(sound trak). Loupe requires at least one
// intact moov, so bare-ftyp fixtures are no longer valid MP4.
const MP4 = (() => {
  const box = (type, data = Buffer.alloc(0)) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(8 + data.length); head.write(type, 4, 4, "ascii");
    return Buffer.concat([head, data]);
  };
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom"), Buffer.alloc(4), Buffer.from("mp42")]));
  const tkhd = Buffer.alloc(84); // version 0; sound track only -> honest 0x0
  const hdlr = Buffer.alloc(12); hdlr.write("soun", 8);
  const trak = box("trak", Buffer.concat([box("tkhd", tkhd), box("mdia", box("hdlr", hdlr))]));
  return new Uint8Array(Buffer.concat([ftyp, box("moov", trak)]));
})();
const APP = "/root/.config/herdr-app";

/** In-memory fs/promises stand-in with deterministic unlink failure injection. */
function memFs(initial = {}) {
  const store = new Map(Object.entries(initial));
  let failUnlinkFor = null;
  const unlinkCalls = [];
  const fs = {
    // EXACTLY the six fs/promises methods the Herdr host declares:
    // readFile / writeFile / readdir / mkdir / unlink / exists. No stat, no rename.
    mkdir: async (p) => { if (!store.has(p)) store.set(p, true); },
    exists: async (p) => store.has(p),
    readFile: async (p, enc) => {
      if (!store.has(p)) throw new Error("ENOENT " + p);
      const v = store.get(p);
      return typeof v === "string" && enc === "utf8" ? v : v;
    },
    writeFile: async (p, c) => { store.set(p, c); },
    unlink: async (p) => {
      unlinkCalls.push(p);
      if (failUnlinkFor && p === failUnlinkFor) throw new Error("EACCES " + p);
      if (!store.has(p)) throw new Error("ENOENT " + p);
      store.delete(p);
    },
    readdir: async (p) => [...store.keys()]
      .filter((k) => k.startsWith(p + "/") && k.slice(p.length + 1).indexOf("/") < 0)
      .map((k) => k.slice(p.length + 1)),
  };
  // Host writeTextFile contract: atomically replace ONLY if the file still
  // equals `expected` (null = must not exist). Validate strictly so a stale or
  // mis-chained snapshot fails loudly; consecutive saves in one transaction
  // must hand the previous write's text back as the next `expected`.
  fs.writeTextFile = async (p, text, expected) => {
    const current = store.has(p) && typeof store.get(p) === "string" ? store.get(p) : null;
    if (current !== expected) {
      throw new Error(`writeTextFile stale snapshot for ${p}: expected ${JSON.stringify(expected)}, current ${JSON.stringify(current)}`);
    }
    store.set(p, text);
    return null;
  };
  fs.store = store;
  fs.unlinkCalls = unlinkCalls;
  fs.setFailUnlink = (p) => { failUnlinkFor = p; };
  return { fs, store };
}

/** exec stub: POSIX stat/copy/mktemp/rm plus Windows PowerShell and curl. */
function execStub(fs, custom = async () => { throw new Error("unexpected exec"); }) {
  const exec = async (cmd, args, opts) => {
    if (exec.calls) exec.calls.push({ cmd, args: Array.from(args || []), on: opts?.on || null });
    if (cmd === "sh" && args[2] === "loupe-alloc") {
      // Exclusive O_EXCL temp allocation via noclobber redirect.
      const p = args[3];
      if (fs.store.has(p)) return { code: 9, stdout: "", stderr: "" };
      fs.store.set(p, new Uint8Array(0));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "rm") {
      const p = args[args.length - 1];
      if (String(p).includes(".tmp") && fs.store.has(p)) fs.store.delete(p);
      return { code: 0, stdout: "", stderr: "" };
    }
    return custom(cmd, args, opts);
  };
  exec.calls = [];
  return exec;
}

test("MP4 cache: local/remote/URL validated copies, safe names, zero-dimension fast hit and forged URL refusal", async () => {
  const { cacheImageSource, isGeneratedCacheName } = await loadCache();
  const mp4 = MP4;
  for (const target of [
    { kind: "file", pathOrUrl: "/work/movie.mp4" },
    { kind: "file", pathOrUrl: "/remote/movie.mp4", machine: "vps/t7" },
    { kind: "url", pathOrUrl: "https://x.test/movie.mp4?sig=1" },
  ]) {
    const { fs, store } = memFs();
    let cacheReads = 0;
    const read = fs.readFile; fs.readFile = async (path, ...args) => { if (path.endsWith(".mp4")) cacheReads++; return read(path, ...args); };
    let name = null;
    const exec = execStub(fs, async (cmd, args, opts) => {
      if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${mp4.length}\n` + (name ? `#cached\n${name}\t${mp4.length}\n` : "") };
      if (args[2] === "loupe-copy") { store.set(args[4], mp4); return { code: 0, stdout: String(mp4.length) }; }
      if (args[2] === "loupe-remote") { assert.equal(opts.on, target.machine); return { code: 0, stdout: `1000\t${mp4.length}\n` + Buffer.from(mp4).toString("base64") }; }
      if (cmd === "curl") { store.set(args[args.indexOf("-o") + 1], mp4); return { code: 0 }; }
      throw new Error("unexpected " + cmd);
    });
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
    const item = await cacheImageSource(target, deps);
    assert.equal(item.format, "mp4"); assert.equal(item.width, 0); assert.equal(item.height, 0);
    assert.ok(isGeneratedCacheName(item.cacheFile) && item.cacheFile.endsWith(".mp4"));
    assert.deepEqual(store.get(APP + "/" + item.relPath), mp4);
    name = item.cacheFile;
    if (!target.machine && target.kind === "file") {
      cacheReads = 0;
      const hit = await cacheImageSource(target, deps);
      assert.equal(hit.cacheFile, name); assert.equal(cacheReads, 0, "unknown dimensions do not force a full-file read");
      assert.equal(exec.calls.filter((call) => call.args[2] === "loupe-copy").length, 1);
    }
  }
  const { fs, store } = memFs();
  const exec = execStub(fs, async (_cmd, args) => { store.set(args[args.indexOf("-o") + 1], new Uint8Array(Buffer.from("<html>404</html>"))); return { code: 0 }; });
  await assert.rejects(cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/fake.mp4" }, { exec, fs, appHomeDir: APP }), /invalid header/);
  assert.equal([...store.keys()].filter((path) => path.endsWith(".mp4") || path.includes(".tmp-")).length, 0);
  assert.equal(isGeneratedCacheName("0123456789ab-../escape.mp4"), false);
});

test("MP4 cache: validated format picks the cache extension - misnamed MP4 lands as .mp4, real images keep source ext", async () => {
  const { cacheImageSource, isGeneratedCacheName } = await loadCache();
  // Local misnamed source: MP4 content under a .gif name commits as .mp4.
  const { fs, store } = memFs();
  let copies = 0;
  const exec = execStub(fs, async (cmd, args) => {
    if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${MP4.length}\n` };
    if (args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: String(MP4.length) }; }
    throw new Error("unexpected " + cmd);
  });
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
  const target = { kind: "file", pathOrUrl: "/work/clip.gif" };
  const item = await cacheImageSource(target, deps);
  assert.equal(item.format, "mp4");
  assert.ok(item.cacheFile.endsWith(".mp4") && isGeneratedCacheName(item.cacheFile), "MP4 content caches under .mp4 even when the source name says .gif");
  assert.deepEqual(store.get(APP + "/" + item.relPath), MP4);
  // Repeat view fast-hits the .mp4 name without re-copying the source.
  const hit = await cacheImageSource(target, deps);
  assert.equal(hit.cacheFile, item.cacheFile);
  assert.equal(copies, 1, "second view fast-hits instead of re-copying");
  // Remote misnamed source: same .mp4 rule.
  const { fs: rfs } = memFs();
  const rexec = execStub(rfs, async (cmd, args, opts) => {
    if (args[2] === "loupe-remote") { assert.equal(opts.on, "vps/t7"); return { code: 0, stdout: `1000\t${MP4.length}\n${Buffer.from(MP4).toString("base64")}` }; }
    throw new Error("unexpected " + cmd);
  });
  const rItem = await cacheImageSource({ kind: "file", pathOrUrl: "/remote/clip.svg", machine: "vps/t7" }, { exec: rexec, fs: rfs, appHomeDir: APP, writeTextFile: rfs.writeTextFile });
  assert.equal(rItem.format, "mp4");
  assert.ok(rItem.cacheFile.endsWith(".mp4") && isGeneratedCacheName(rItem.cacheFile));
  // Real images keep the source extension (existing behavior unchanged).
  const { fs: pfs } = memFs();
  const pexec = execStub(pfs, async (cmd, args) => {
    if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (args[2] === "loupe-copy") { pfs.store.set(args[4], PNG); return { code: 0, stdout: String(PNG.length) }; }
    throw new Error("unexpected " + cmd);
  });
  const pngItem = await cacheImageSource({ kind: "file", pathOrUrl: "/work/plot.png" }, { exec: pexec, fs: pfs, appHomeDir: APP, writeTextFile: pfs.writeTextFile });
  assert.equal(pngItem.format, "png");
  assert.ok(pngItem.cacheFile.endsWith(".png"), "real PNG keeps the source extension");
});

test("GIF 16 MiB limit is CONTENT-based: transfer caps stay route-based, oversized real GIFs reject at validation, .gif-named MP4 passes", async () => {
  const { cacheImageSource, MAX_GIF_BYTES, MAX_LOCAL_BYTES, MAX_REMOTE_BYTES } = await loadCache();
  const gifAt = (size) => { const g = new Uint8Array(size); g.set([71,73,70,56,57,97,3,0,5,0]); return g; };
  // Big MP4: ftyp + moov(sound trak) + one oversized free box reaching `size`.
  const bigMp4 = (size) => {
    const box = (type, data = Buffer.alloc(0)) => {
      const head = Buffer.alloc(8); head.writeUInt32BE(8 + data.length); head.write(type, 4, 4, "ascii");
      return Buffer.concat([head, data]);
    };
    const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom"), Buffer.alloc(4), Buffer.from("mp42")]));
    const tkhd = Buffer.alloc(84); const hdlr = Buffer.alloc(12); hdlr.write("soun", 8);
    const trak = box("trak", Buffer.concat([box("tkhd", tkhd), box("mdia", box("hdlr", hdlr))]));
    const moov = box("moov", trak);
    const pad = size - ftyp.length - moov.length - 8;
    return new Uint8Array(Buffer.concat([ftyp, moov, box("free", Buffer.alloc(pad))]));
  };
  // Boundary: a REAL GIF exactly at 16 MiB is still cached (UI/fast-hit rules unchanged).
  {
    const { fs, store } = memFs();
    const payload = gifAt(MAX_GIF_BYTES);
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") { assert.equal(Number(args[4]), MAX_LOCAL_BYTES, "local transfer cap is route-based, not extension-based"); return { code: 0, stdout: "1000\t" + payload.length }; }
      if (args[2] === "loupe-copy") { assert.equal(Number(args[5]), MAX_LOCAL_BYTES); store.set(args[4], payload); return { code: 0, stdout: String(payload.length) }; }
      throw new Error("unexpected transfer");
    });
    const item = await cacheImageSource({ kind: "file", pathOrUrl: "/work/boundary.gif" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(item.bytes, MAX_GIF_BYTES); assert.equal(item.format, "gif");
  }
  // A real GIF over 16 MiB is rejected at CONTENT validation (after transfer), never published.
  {
    const { fs, store } = memFs();
    const payload = gifAt(MAX_GIF_BYTES + 1);
    let copies = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") return { code: 0, stdout: "1000\t" + payload.length };
      if (args[2] === "loupe-copy") { copies++; store.set(args[4], payload); return { code: 0, stdout: String(payload.length) }; }
      throw new Error("unexpected transfer");
    });
    await assert.rejects(cacheImageSource({ kind: "file", pathOrUrl: "/work/big.gif" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), /GIF exceeds 16 MiB limit/);
    assert.equal(copies, 1, "the 16 MiB GIF limit is enforced on CONTENT after the transfer");
    assert.equal([...store.keys()].filter((p) => /\.(gif|mp4)$/.test(p)).length, 0, "no formal copy is published");
    assert.equal([...store.keys()].filter((p) => p.includes(".tmp-")).length, 0, "the staged temp is cleaned up");
  }
  // A .gif-NAMED MP4 between 16 and 25 MiB now passes content sniffing and caches as .mp4.
  {
    const { fs, store } = memFs();
    const payload = bigMp4(17 * 1024 * 1024);
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") { assert.equal(Number(args[4]), MAX_LOCAL_BYTES); return { code: 0, stdout: "1000\t" + payload.length }; }
      if (args[2] === "loupe-copy") { store.set(args[4], payload); return { code: 0, stdout: String(payload.length) }; }
      throw new Error("unexpected transfer");
    });
    const item = await cacheImageSource({ kind: "file", pathOrUrl: "/work/clip.gif" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(item.format, "mp4");
    assert.ok(item.cacheFile.endsWith("-clip.mp4"), ".gif-named MP4 content is cached under its validated .mp4 name");
    assert.equal(item.bytes, payload.length);
    assert.deepEqual(store.get(APP + "/" + item.relPath), payload);
  }
  // Remote: the route cap (20 MiB) applies to .gif names too - no extension pre-clamp.
  {
    const { fs } = memFs();
    const exec = execStub(fs, async (_cmd, args, opts) => {
      if (args[2] === "loupe-remote") { assert.equal(opts.on, "vps/t7"); return { code: 4 }; }
      if (args[2] === "loupe-size") return { code: 0, stdout: "1000\t" + (21 * 1024 * 1024) };
      throw new Error("unexpected transfer");
    });
    await assert.rejects(cacheImageSource({ kind: "file", pathOrUrl: "/work/big.gif", machine: "vps/t7" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), /remote image exceeds 20 MiB limit/);
    assert.equal(exec.calls.filter((c) => c.args[2] === "loupe-dd").length, 0, "rejected before any chunk pull");
  }
  // URL: curl cap is 20 MiB for .GIF names; an oversized real GIF rejects at validation.
  {
    const { fs, store } = memFs();
    const payload = gifAt(17 * 1024 * 1024);
    const exec = execStub(fs, async (cmd, args) => {
      if (cmd === "curl") { assert.equal(Number(args[args.indexOf("--max-filesize") + 1]), MAX_REMOTE_BYTES); store.set(args[args.indexOf("-o") + 1], payload); return { code: 0 }; }
      throw new Error("unexpected transfer");
    });
    await assert.rejects(cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/big.GIF?x=1" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), /GIF exceeds 16 MiB limit/);
    assert.equal([...store.keys()].filter((p) => p.includes(".tmp-")).length, 0, "the staged temp is cleaned up");
  }
  // Windows: the transfer cap is route-based; an oversized real GIF rejects at validation.
  {
    const { fs, store } = memFs();
    const payload = gifAt(17 * 1024 * 1024);
    let tmpPath = null;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[3].includes("CreateNew")) { const match = args[3].match(/\$t='([^']+)'/); tmpPath = APP + "/data/loupe/" + match[1]; store.set(tmpPath, new Uint8Array()); return { code: 0 }; }
      assert.ok(args[3].includes("$max=" + MAX_LOCAL_BYTES), "windows transfer cap is route-based");
      store.set(tmpPath, payload);
      return { code: 0, stdout: `1000\t${payload.length}\t1000` };
    });
    await assert.rejects(cacheImageSource({ kind: "file", pathOrUrl: "/work/big.gif" }, { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile }), /GIF exceeds 16 MiB limit/);
    assert.equal([...store.keys()].filter((p) => /\.(gif|mp4)$/.test(p)).length, 0, "no formal copy is published");
  }
});

test("MP4 alt-name fast-hit: legacy wrong-ext copy coexisting hits the .mp4 alternate once; renamed-PNG alternate never hits", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const key = { kind: "file", machine: null, pathOrUrl: "/work/clip.gif", mtimeSec: 1000, size: MP4.length };
  const wrongName = makeCacheFileName(key);
  const altName = makeCacheFileName({ ...key, formatExt: "mp4" });
  assert.ok(wrongName.endsWith("-clip.gif") && altName.endsWith("-clip.mp4"));
  const target = { kind: "file", pathOrUrl: "/work/clip.gif" };
  // Legacy state: the wrong-ext copy AND the .mp4 alternate BOTH exist - the
  // alternate must serve every access instead of re-copying the source.
  {
    const { fs, store } = memFs();
    store.set(`${APP}/data/loupe/${wrongName}`, MP4);
    store.set(`${APP}/data/loupe/${altName}`, MP4);
    let copies = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${MP4.length}\n` };
      if (args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: String(MP4.length) }; }
      throw new Error("unexpected " + _cmd);
    });
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
    const first = await cacheImageSource(target, deps);
    assert.equal(first.cacheFile, altName);
    assert.equal(copies, 0, "both copies present: the validated .mp4 alternate serves the first access");
    const second = await cacheImageSource(target, deps);
    assert.equal(second.cacheFile, altName);
    assert.equal(copies, 0, "repeat access never re-copies while the legacy wrong-ext file lingers");
  }
  // Fresh cache with ONLY the legacy wrong-ext copy: first access re-stages
  // under .mp4; second access hits the alternate - exactly ONE copy ever.
  {
    const { fs, store } = memFs();
    store.set(`${APP}/data/loupe/${wrongName}`, MP4);
    let copies = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${MP4.length}\n` };
      if (args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: String(MP4.length) }; }
      throw new Error("unexpected " + _cmd);
    });
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
    const a = await cacheImageSource(target, deps);
    assert.equal(a.cacheFile, altName); assert.equal(copies, 1);
    const b = await cacheImageSource(target, deps);
    assert.equal(b.cacheFile, altName); assert.equal(copies, 1, "second access copies once, not twice");
  }
  // A renamed-PNG alternate (same length, parseable) must NEVER count as a hit.
  {
    const pngSameLen = new Uint8Array(MP4.length); pngSameLen.set(PNG);
    const { fs, store } = memFs();
    store.set(`${APP}/data/loupe/${altName}`, pngSameLen);
    let copies = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${MP4.length}\n` };
      if (args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: String(MP4.length) }; }
      throw new Error("unexpected " + _cmd);
    });
    const c = await cacheImageSource(target, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(c.format, "mp4");
    assert.equal(c.cacheFile, altName);
    assert.equal(copies, 1, "a disguised PNG alternate is re-staged, not served");
    assert.deepEqual(store.get(`${APP}/data/loupe/${altName}`), MP4, "the repaired .mp4 copy replaces the forgery");
  }
});

async function loadCache() {
  const ctx = makeContext();
  return (await loadModule("cache.js", ctx, {})).namespace;
}

test("cache.js needs NO node runtime: no 'node' exec ever issued (pure QuickJS index queue)", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  store.set("/tmp/plot.png", PNG);
  await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/plot.png", machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.ok(exec.calls.length > 0, "transfer execs issued");
  assert.ok(!exec.calls.some((c) => c.cmd === "node"), "no `node -e` / `node` subprocess — the client has no Node.js");
  assert.ok(!exec.calls.some((c) => c.cmd === "flock"), "no flock (QuickJS serial queue instead)");
  assert.ok(store.has(`${APP}/data/loupe/index.json`), "index.json written by pure QuickJS");
});

test("local cache: bounded sh copy, header validation, index update and delete only cached copy", async () => {
  const { cacheImageSource, deleteCachedEntry, clearAllCache } = await loadCache();
  const { fs, store } = memFs();
  store.set("/tmp/plot.png", PNG);
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
  const item = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/plot.png", machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(item.format, "png");
  assert.equal(item.width, 3);
  assert.equal(item.relPath, `data/loupe/${item.cacheFile}`);
  assert.ok(exec.calls.some((c) => c.cmd === "sh" && c.args[2] === "loupe-copy"), "bounded head -c copy used");
  assert.ok(store.has(`${APP}/data/loupe/${item.cacheFile}`));
  assert.equal(await deleteCachedEntry("../../escape.png", { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), false);
  assert.equal(await deleteCachedEntry(item.cacheFile, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), true);
  assert.ok(store.has("/tmp/plot.png"), "original untouched");
  assert.equal(await clearAllCache({ exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), 0);
});

test("previewOnly: indexed cache creation, legacy history preservation and active-open promotion", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const target = { kind: "file", pathOrUrl: "/work/preview.png" };
  const legacy = { kind: "file", pathOrUrl: "/work/legacy.png" };
  const legacyName = makeCacheFileName({ ...legacy, mtimeSec: 1000, size: PNG.length });
  const idxPath = `${APP}/data/loupe/index.json`;
  const { fs, store } = memFs({
    [target.pathOrUrl]: PNG, [legacy.pathOrUrl]: PNG,
    [`${APP}/data/loupe/${legacyName}`]: PNG,
    [idxPath]: JSON.stringify({ entries: [{ cacheFile: legacyName, original: legacy.pathOrUrl, bytes: PNG.length, lastAccessedAt: 1 }] }),
  });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
  const [preview] = await Promise.all([
    cacheImageSource({ ...target, previewOnly: true }, deps),
    cacheImageSource({ ...legacy, previewOnly: true }, deps),
  ]);
  const records = () => JSON.parse(store.get(idxPath)).entries;
  const record = () => records().find((e) => e.cacheFile === preview.cacheFile);
  assert.equal(record().previewOnly, true, "a new automatic preview is tracked but is not history");
  assert.notEqual(records().find((e) => e.cacheFile === legacyName).previewOnly, true, "legacy history is never downgraded by a preview");
  await cacheImageSource({ ...target, previewOnly: true }, deps);
  assert.equal(record().previewOnly, true, "another preview keeps it preview-only");
  await cacheImageSource(target, deps);
  assert.notEqual(record().previewOnly, true, "an active open promotes the same cache key");
  await cacheImageSource({ ...target, previewOnly: true }, deps);
  assert.notEqual(record().previewOnly, true, "a later preview cannot downgrade promoted history");
  assert.equal(records().length, 2, "concurrent commits and subsequent hits neither lose nor duplicate entries");
  const files = [...store.keys()].filter((p) => p.startsWith(`${APP}/data/loupe/`) && p !== idxPath).sort();
  assert.deepEqual(files, records().map((e) => `${APP}/data/loupe/${e.cacheFile}`).sort(), "every copy is indexed and no private temp survives");
  assert.ok(records().every((e) => e.lastAccessedAt > 1));
  assert.ok(store.has(target.pathOrUrl) && store.has(legacy.pathOrUrl), "originals are untouched");
});

test("remote cache: <=4MiB one-shot base64; >4MiB 4MiB dd chunks reassembled (exact length)", async () => {
  const { cacheImageSource, CHUNK_BYTES } = await loadCache();
  const { fs } = memFs();
  const b64 = Buffer.from(PNG).toString("base64");
  const smallExec = execStub(fs, async (cmd, args, opts) => {
    assert.equal(opts?.on, "vps/t7");
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${b64}`, stderr: "" };
    throw new Error("unexpected " + cmd);
  });
  const small = await cacheImageSource({ kind: "file", pathOrUrl: "/remote/a.png", machine: "vps/t7" }, { exec: smallExec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(small.width, 3);
  assert.equal(small.bytes, PNG.length);

  const { fs: fs2, store: store2 } = memFs();
  const big = new Uint8Array(CHUNK_BYTES + 500); big.set(PNG, 0);
  const calls = [];
  const bigExec = execStub(fs2, async (cmd, args, opts) => {
    calls.push(args[2]);
    assert.equal(opts?.on, "vps/t7");
    if (args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
    if (args[2] === "loupe-size") return { code: 0, stdout: `1000\t${big.length}\n`, stderr: "" };
    if (args[2] === "loupe-dd") {
      const skip = Number(args[4]);
      return { code: 0, stdout: Buffer.from(big.slice(skip * CHUNK_BYTES, (skip + 1) * CHUNK_BYTES)).toString("base64"), stderr: "" };
    }
    throw new Error("unexpected " + args[2]);
  });
  const large = await cacheImageSource({ kind: "file", pathOrUrl: "/remote/big.png", machine: "vps/t7" }, { exec: bigExec, fs: fs2, appHomeDir: APP, writeTextFile: fs2.writeTextFile });
  assert.equal(large.bytes, big.length);
  assert.equal(calls.filter((x) => x === "loupe-dd").length, 2);
  assert.equal(store2.get(`${APP}/data/loupe/${large.cacheFile}`).length, big.length);
});

test("URL cache: curl args restrict protocols/size; HTML 404 rejected", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  let curlArgs = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "curl") {
      curlArgs = args;
      store.set(args[args.indexOf("-o") + 1], PNG);
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error("unexpected " + cmd);
  });
  const item = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/c.png?sig=1" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(item.format, "png");
  assert.deepEqual(Array.from(curlArgs).slice(0, 6), ["-fsSL","--globoff","--proto","=http,https","--proto-redir","=http,https"]);
  assert.equal(curlArgs[6], "--max-time");
  assert.ok(Number(curlArgs[7]) > 0 && Number(curlArgs[7]) <= 20, "curl max-time from remaining budget");
  assert.ok(Array.from(curlArgs).includes("--max-filesize") && Array.from(curlArgs).includes("20971520"));
  assert.equal(Array.from(curlArgs)[curlArgs.length - 2], "--");

  const { fs: fs2, store: store2 } = memFs();
  const htmlExec = execStub(fs2, async (cmd, args) => {
    if (cmd === "curl") { store2.set(args[args.indexOf("-o") + 1], Buffer.from("<html>404</html>")); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  });
  await assert.rejects(
    cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/missing.png" }, { exec: htmlExec, fs: fs2, appHomeDir: APP, writeTextFile: fs2.writeTextFile }),
    /invalid header/,
  );
});

test("Windows platform: local copy and curl both go through powershell.exe/System32 curl", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  let stageDest = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "powershell.exe") {
      const text = String(args[3]);
      // Stage command: BOTH src and the ABSOLUTE dest cross as Base64 (#3).
      if (text.includes("[IO.FileInfo]") && text.includes("ERR:")) {
        const b64s = [...text.matchAll(/FromBase64String\('([^']+)'\)/g)].map((m) => m[1]);
        const src = Buffer.from(b64s[0], "base64").toString();
        const dest = Buffer.from(b64s[1], "base64").toString();
        if (!src.includes("plot.png")) throw new Error("unexpected source " + src);
        assert.ok(dest.startsWith(`${APP}/data/loupe/`), "Windows copy uses the ABSOLUTE cache path, not a bare basename");
        stageDest = dest;
        store.set(dest, PNG);
        return { code: 0, stdout: `1000\t${PNG.length}\n` };
      }
      // Alloc command: tmpName plain, dir Base64.
      if (text.includes("[IO.File]::Open")) {
        const allocTmp = text.match(/\$t='([^']+)'/);
        store.set(`${APP}/data/loupe/${allocTmp[1]}`, new Uint8Array(0));
        return { code: 0, stdout: "OK" };
      }
      return { code: 0, stdout: "OK" };
    }
    throw new Error("unexpected " + cmd);
  });
  const local = await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/plot.png", machine: null }, { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile });
  assert.equal(local.width, 3);
  assert.equal(local.mtimeSec, 1000, "cache key uses SOURCE mtime, not Date.now() (#3)");
  assert.ok(stageDest && stageDest.startsWith(`${APP}/data/loupe/`), "Windows copy targeted the absolute cache path (not a bare basename)");
  assert.ok(exec.calls.filter((c) => c.cmd === "powershell.exe").length >= 2, "both alloc and stage used PowerShell with the absolute path");
  assert.ok(exec.calls.some((c) => c.cmd === "powershell.exe" && c.args[1] === "-NonInteractive"), "PowerShell used for local Windows copy");
  assert.ok(!exec.calls.some((c) => c.cmd === "sh"), "POSIX sh never used on the Windows client");
  // URL download on Windows: curl.exe is RESOLVED from $env:SystemRoot (#9),
  // not hardcoded to C:\Windows (the system drive can differ).
  const { fs: fs2, store: store2 } = memFs();
  let resolveCalls = 0;
  let curlArgs = null;
  const exec2 = execStub(fs2, async (cmd, args) => {
    if (cmd === "powershell.exe") {
      const text = String(args[3]);
      if (text.includes("[IO.Path]::Combine") && text.includes("SystemRoot")) {
        resolveCalls++;
        return { code: 0, stdout: "D:\\Windows\\System32\\curl.exe\n" };
      }
      // tmp allocation for the Windows URL download.
      return { code: 0, stdout: "OK" };
    }
    if (cmd === "D:\\Windows\\System32\\curl.exe") { curlArgs = args; store2.set(args[args.indexOf("-o") + 1], PNG); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  });
  const url = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/w.png" }, { exec: exec2, fs: fs2, appHomeDir: APP, platform: "windows", writeTextFile: fs2.writeTextFile });
  assert.equal(url.width, 3);
  assert.equal(resolveCalls, 1, "system curl.exe resolved once via PowerShell (not hardcoded)");
  assert.ok(exec2.calls.some((c) => c.cmd === "D:\\Windows\\System32\\curl.exe"), "resolved System32 curl.exe used (not bare PATH curl)");
  assert.ok(!exec2.calls.some((c) => c.cmd === "curl.exe" || c.cmd === "curl"), "no bare/PATH curl ever invoked on Windows");
  assert.ok(Array.from(curlArgs).includes("--globoff") && Array.from(curlArgs).includes("--proto") && Array.from(curlArgs).includes("--max-filesize"), "protocol/size restrictions preserved");
  // A caller-injected systemCurl bypasses resolution entirely.
  const { fs: fs3, store: store3 } = memFs();
  const exec3 = execStub(fs3, async (cmd, args) => {
    if (cmd === "powershell.exe") return { code: 0, stdout: "OK" };
    if (cmd === "E:\\tools\\curl.exe") { store3.set(args[args.indexOf("-o") + 1], PNG); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  });
  await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/w2.png" }, { exec: exec3, fs: fs3, appHomeDir: APP, platform: "windows", systemCurl: "E:\\tools\\curl.exe", writeTextFile: fs3.writeTextFile });
  assert.ok(exec3.calls.some((c) => c.cmd === "E:\\tools\\curl.exe"), "injected systemCurl is honored");
  assert.ok(!exec3.calls.some((c) => c.cmd === "powershell.exe" && String(c.args[3]).includes("SystemRoot")), "no resolution when systemCurl is injected");
});

test("Windows staging failure (over limit) unlinks the allocated temp before throwing (#5)", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  let allocatedTmp = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "powershell.exe") {
      const text = String(args[3]);
      // Stage command reports over-limit without writing the copy.
      if (text.includes("[IO.FileInfo]") && text.includes("ERR:")) return { code: 0, stdout: "ERR:4" };
      // Alloc command: `$t='<tmp>'; ... CreateNew`.
      if (text.includes("CreateNew")) {
        const m = text.match(/\$t='([^']+)'/);
        allocatedTmp = `${APP}/data/loupe/${m[1]}`;
        store.set(allocatedTmp, new Uint8Array(0));
        return { code: 0, stdout: "OK" };
      }
      return { code: 0, stdout: "OK" };
    }
    throw new Error("unexpected " + cmd);
  });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/big.png", machine: null }, { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile }),
    /exceeds 25 MiB/,
  );
  assert.ok(allocatedTmp, "a private Windows temp was allocated");
  assert.equal(store.has(allocatedTmp), false, "the Windows temp was unlinked before the throw");
  assert.equal([...store.keys()].some((k) => k.includes(".tmp-loupe-")), false, "no temp residue after a failed Windows stage");
});

test("generated-name whitelist accepts _/-/CJK stems; blocks traversal, hidden, uppercase, wrong ext", async () => {
  const { isGeneratedCacheName, sanitizeStem, makeCacheFileName, clearAllCache } = await loadCache();
  for (const good of ["abcdef123456-plot.png", "0123456789ab-a_b.jpeg", "ffffffffffff-image.webp",
    "abcdef123456-_plot.png", "abcdef123456--plot.png", "abcdef123456-____.png"]) {
    assert.equal(isGeneratedCacheName(good), true, good);
  }
  const cjkName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/图片.png", mtimeSec: 1, size: 2 });
  assert.equal(isGeneratedCacheName(cjkName), true, cjkName);
  for (const bad of ["index.json", ".tmp-loupe-abc", "../../escape.png", "a/b.png", "a\\b.png",
    "plot.png", "ABCDEF123456-plot.png", "abcdef123456-.png", "abcdef123456-plot.txt", "abcdef123456-plot.png.bak"]) {
    assert.equal(isGeneratedCacheName(bad), false, bad);
  }
  // A hostile persisted index with traversal must be ignored (production read path).
  const { fs, store } = memFs({
    [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries: [
      { cacheFile: "../../outside.png", bytes: 1 },
      { cacheFile: "abcdef123456-real.png", bytes: 2 },
    ] }),
    [`${APP}/data/loupe/abcdef123456-real.png`]: PNG,
    [`${APP}/data/loupe/notes.txt`]: "user file",
    [`${APP}/data/loupe/.tmp-loupe-x`]: "temp",
    "/tmp/outside.png": PNG,
  });
  const exec = execStub(fs);
  const removed = await clearAllCache({ exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(removed, 1, "only the generated file is cleared");
  assert.ok(store.has("/tmp/outside.png"), "outside file survives hostile index");
  assert.ok(store.has(`${APP}/data/loupe/notes.txt`), "user file survives");
  assert.ok(store.has(`${APP}/data/loupe/.tmp-loupe-x`), "temp file survives clear");
});

test("clearAllCache: failed unlink keeps that entry in index (no residue escape)", async () => {
  const { clearAllCache } = await loadCache();
  const n1 = "abcdef123456-aaa.png", n2 = "abcdef123456-bbb.png";
  const { fs, store } = memFs({
    [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries: [
      { cacheFile: n1, bytes: 1 }, { cacheFile: n2, bytes: 2 },
    ] }),
    [`${APP}/data/loupe/${n1}`]: PNG,
    [`${APP}/data/loupe/${n2}`]: PNG,
  });
  fs.setFailUnlink(`${APP}/data/loupe/${n1}`);
  const exec = execStub(fs);
  const removed = await clearAllCache({ exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(removed, 1, "only the deletable file counted");
  assert.ok(store.has(`${APP}/data/loupe/${n1}`), "failed-unlink file retained");
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.ok(idx.entries.some((e) => e.cacheFile === n1), "failed-unlink entry RETAINED in index");
  assert.ok(!idx.entries.some((e) => e.cacheFile === n2), "successfully deleted entry removed");
});

test("clearAllCache: a failed directory read never commits an empty index (#5)", async () => {
  const { clearAllCache } = await loadCache();
  const n1 = "abcdef123456-aaa.png", n2 = "abcdef123456-bbb.png";
  const idxPath = `${APP}/data/loupe/index.json`;
  const seeded = JSON.stringify({ entries: [
    { cacheFile: n1, bytes: 1, lastAccessedAt: 1 }, { cacheFile: n2, bytes: 2, lastAccessedAt: 2 },
  ] });
  const seedStore = () => ({ [idxPath]: seeded, [`${APP}/data/loupe/${n1}`]: PNG, [`${APP}/data/loupe/${n2}`]: PNG });

  // Case 1: the FIRST readdir fails -> the error propagates and the existing
  // snapshot is untouched (previously it was read as "empty directory").
  {
    const { fs, store } = memFs(seedStore());
    const realReaddir = fs.readdir;
    let calls = 0;
    fs.readdir = async (p2) => {
      calls++;
      if (calls === 1) { const e = new Error("EIO readdir failed"); e.code = "EIO"; throw e; }
      return realReaddir(p2);
    };
    await assert.rejects(
      clearAllCache({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
      /cache enumeration failed/,
    );
    assert.equal(store.get(idxPath), seeded, "index untouched — no empty-index commit");
    assert.ok(store.has(`${APP}/data/loupe/${n1}`), "nothing was deleted on a failed enumeration");
  }

  // Case 2: n1 cannot be unlinked, n2 can, then the FINAL readdir fails. The
  // still-present n1 must stay in the index (it was emptied before the fix).
  {
    const { fs, store } = memFs(seedStore());
    fs.setFailUnlink(`${APP}/data/loupe/${n1}`);
    const realReaddir = fs.readdir;
    let calls = 0;
    fs.readdir = async (p2) => {
      calls++;
      if (calls === 2) { const e = new Error("EIO readdir failed"); e.code = "EIO"; throw e; }
      return realReaddir(p2);
    };
    await assert.rejects(
      clearAllCache({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
      /cache enumeration failed/,
    );
    assert.ok(store.has(`${APP}/data/loupe/${n1}`), "undeleted residue still on disk");
    const idx = JSON.parse(store.get(idxPath));
    assert.ok(idx.entries.some((e) => e.cacheFile === n1), "undeleted residue is still accounted for in the index");
  }

  // Case 3: a failure is a failure — neither a CONCRETE errno nor a TEXT-ONLY
  // host diagnostic may be read as "the directory is absent". The fixture path
  // really does contain the word ENOENT, so a whole-message scan mistakes it
  // for the error field and commits an EMPTY index (losing every entry).
  for (const [label, mk] of [
    ["with code", (p2) => { const e = new Error(`EACCES: permission denied, scandir '${p2}'`); e.code = "EACCES"; return e; }],
    ["without code", (p2) => new Error(`permission denied, scandir '${p2}'`)],
  ]) {
    const home = "/home/ENOENT/cache";
    const enoentIdx = `${home}/data/loupe/index.json`;
    const seeded2 = JSON.stringify({ entries: [{ cacheFile: n1, bytes: 1, lastAccessedAt: 1 }] });
    const { fs, store } = memFs({ [enoentIdx]: seeded2, [`${home}/data/loupe/${n1}`]: PNG });
    fs.readdir = async (p2) => { throw mk(p2); };
    await assert.rejects(
      clearAllCache({ exec: execStub(fs), fs, appHomeDir: home, writeTextFile: fs.writeTextFile }),
      /cache enumeration failed/,
      `EACCES (${label}) must fail the enumeration`,
    );
    assert.equal(store.get(enoentIdx), seeded2, `index untouched (${label}) — an EACCES path is not 'missing'`);
    assert.ok(store.has(`${home}/data/loupe/${n1}`), `nothing was deleted on a failed enumeration (${label})`);
  }

  // ENOENT really is "nothing there": still a clean, empty result, in both the
  // coded and the text-only host diagnostic forms.
  for (const mk of [
    (p2) => { const e = new Error("ENOENT " + p2); e.code = "ENOENT"; return e; },
    (p2) => new Error(`ENOENT: no such file or directory, scandir '${p2}'`),
  ]) {
    const { fs } = memFs();
    fs.readdir = async (p2) => { throw mk(p2); };
    assert.equal(await clearAllCache({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }), 0);
  }

  // Case 4: a TEXT-ONLY diagnostic whose quoted PATH itself contains a colon
  // and a space ("/tmp/a: no such file or directory/cache") is a permission
  // failure, not a missing directory. The errno phrase may only be judged at
  // the START of the error field, never inside the quoted path (#3).
  {
    const { fs, store } = memFs(seedStore());
    fs.readdir = async () => {
      throw new Error("permission denied, scandir '/tmp/a: no such file or directory/cache'");
    };
    await assert.rejects(
      clearAllCache({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
      /cache enumeration failed/,
      "a colon-space path inside the diagnostic is not a missing directory",
    );
    assert.equal(store.get(idxPath), seeded, "index untouched — the copies were never enumerated");
    assert.ok(store.has(`${APP}/data/loupe/${n1}`), "nothing was deleted on a failed enumeration");
  }
});

test("malicious index via evictIfNeeded: traversal entry is never deleted", async () => {
  const { evictIfNeeded, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const names = Array.from({ length: MAX_CACHE_FILES + 5 }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/a${i}.png`, mtimeSec: i, size: 1 }));
  const entries = [{ cacheFile: "../../outside.png", bytes: 1, lastAccessedAt: 1 },
    ...names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }))];
  const initial = { [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  initial["/tmp/outside.png"] = PNG;
  const { fs, store } = memFs(initial);
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, []);
  assert.ok(store.has("/tmp/outside.png"), "traversal target outside cache NOT deleted");
  const cacheDir = `${APP}/data/loupe`;
  for (const p of fs.unlinkCalls) {
    assert.equal(p.startsWith(cacheDir + "/"), true, `unlink stayed inside cache dir: ${p}`);
    assert.equal(p.indexOf(".."), -1, `no traversal in unlink path: ${p}`);
  }
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.ok(!idx.entries.some((e) => e.cacheFile === "../../outside.png"), "hostile entry filtered from index");
});

test("host writeTextFile: consecutive commits + multi-save eviction chain expected, no rawText leak (#4)", async () => {
  const { cacheImageSource, MAX_CACHE_FILES, makeCacheFileName, promoteCachedEntry } = await loadCache();
  // Seed the index at capacity so each new commit triggers a real eviction
  // save INSIDE the same serial transaction (multi-save), then a second
  // commit is a CONSECUTIVE commit on the updated index.
  const names = Array.from({ length: MAX_CACHE_FILES }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/seed${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  initial["/tmp/n1.png"] = PNG;
  initial["/tmp/n2.png"] = PNG;
  const { fs, store } = memFs(initial);
  const writes = [];
  const realWrite = fs.writeTextFile;
  fs.writeTextFile = async (p, text, expected) => { writes.push({ p, text, expected }); return realWrite(p, text, expected); };
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
  await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/n1.png" }, deps);
  const preview = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/n2.png", previewOnly: true }, deps);
  assert.ok(writes.length >= 3, "multiple saves occurred (commit + eviction + next commit)");
  // The first save's expected is the SEEDED index text; each later save's
  // expected must equal the immediately preceding write's text.
  let prev = initial[`${APP}/data/loupe/index.json`];
  for (const w of writes) {
    assert.equal(w.p, `${APP}/data/loupe/index.json`);
    assert.equal(w.expected, prev, "expected chains from the previous write in order");
    prev = w.text;
  }
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.equal(Object.prototype.hasOwnProperty.call(idx, "rawText"), false, "rawText never leaks into index.json");
  assert.ok(idx.entries.length <= MAX_CACHE_FILES, "eviction kept the cache at capacity");
  assert.equal(idx.entries.find((e) => e.cacheFile === preview.cacheFile)?.previewOnly, true, "preview commits retain the same LRU close-out");
  assert.equal(await promoteCachedEntry(preview.cacheFile, deps), true, "promote succeeds once the copy exists");
  assert.equal(idx.entries.find((e) => e.cacheFile === preview.cacheFile).previewOnly, true, "in-flight snapshot unchanged: the promotion writes its own transaction");
  assert.equal(JSON.parse(store.get(`${APP}/data/loupe/index.json`)).entries.find((e) => e.cacheFile === preview.cacheFile).previewOnly, false, "the promotion committed previewOnly=false");
});

test("promoteCachedEntry: missing copy and illegal names return false without touching the index", async () => {
  const { promoteCachedEntry, cacheImageSource, makeCacheFileName } = await loadCache();
  const target = { kind: "file", pathOrUrl: "/work/promote.png" };
  const idxPath = `${APP}/data/loupe/index.json`;
  const { fs, store } = memFs({
    [target.pathOrUrl]: PNG,
    [idxPath]: JSON.stringify({ entries: [] }),
  });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };
  assert.equal(await promoteCachedEntry("../../escape.png", deps), false, "illegal name is rejected");
  const ghostName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/work/ghost.png", mtimeSec: 1000, size: PNG.length });
  store.set(idxPath, JSON.stringify({ entries: [{ cacheFile: ghostName, original: "/work/ghost.png", previewOnly: true, lastAccessedAt: 5 }] }));
  assert.equal(await promoteCachedEntry(ghostName, deps), false, "indexed-but-absent copy is rejected");
  const preview = await cacheImageSource({ ...target, previewOnly: true }, deps);
  const rec = () => JSON.parse(store.get(idxPath)).entries.find((e) => e.cacheFile === preview.cacheFile);
  assert.equal(rec().previewOnly, true);
  const before = store.get(idxPath);
  assert.equal(await promoteCachedEntry(preview.cacheFile, deps), true, "present copy promotes");
  assert.equal(rec().previewOnly, false, "index now says viewing history");
  assert.ok(rec().lastAccessedAt >= 1, "lastAccessedAt refreshed on promotion");
  const promotedText = store.get(idxPath);
  const writesBefore = exec.calls.length;
  assert.equal(await promoteCachedEntry(preview.cacheFile, deps), true, "already-promoted entry stays true");
  assert.equal(store.get(idxPath), promotedText, "no redundant rewrite for an already-promoted entry");
  assert.equal(exec.calls.length, writesBefore, "promotion issues zero exec transfers");
  await fs.unlink(`${APP}/data/loupe/${preview.cacheFile}`);
  assert.equal(await promoteCachedEntry(preview.cacheFile, deps), false, "removed copy fails promotion");
  assert.ok(store.has("/work/promote.png"), "original never touched by promotion");
  assert.ok(before !== promotedText, "promotion actually committed a new index");
});

test("61st commit that crosses the deadline in the index write still finishes the quota eviction (#3)", async () => {
  const { cacheImageSource, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const idxPath = `${APP}/data/loupe/index.json`;
  const names = Array.from({ length: MAX_CACHE_FILES }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/full${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [idxPath]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  initial["/tmp/61st.png"] = PNG;
  const { fs, store } = memFs(initial);
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const deadline = Date.now() + 1000;
  let now = Date.now();
  const realWriteTextFile = fs.writeTextFile;
  let saves = 0;
  fs.writeTextFile = async (p2, text, expected) => {
    const res = await realWriteTextFile(p2, text, expected);
    // The HOST write of the 61st entry crosses the deadline. Before the fix the
    // eviction loop then saw a spent budget, skipped the eviction and still
    // returned success with 61 files / 61 entries.
    if (p2 === idxPath && ++saves === 1) now = deadline + 1;
    return res;
  };
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const item = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/61st.png" },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, deadline);
  assert.equal(typeof item.cacheFile, "string", "the call still returned a normal result");
  const idx = JSON.parse(store.get(idxPath));
  assert.ok(idx.entries.length <= mod.MAX_CACHE_FILES,
    `index length ${idx.entries.length} stays <= ${mod.MAX_CACHE_FILES}`);
  assert.ok(saves >= 2, "the quota close-out save happened after the deadline crossing");
  assert.ok(idx.entries.some((e) => e.cacheFile === item.cacheFile), "the new entry is indexed");
  const cacheDir = `${APP}/data/loupe`;
  const disk = [...store.keys()].filter((k) => k.startsWith(cacheDir + "/") && /^[0-9a-f]{12}-/.test(k.slice(cacheDir.length + 1)));
  assert.ok(disk.length <= mod.MAX_CACHE_FILES, `disk copy count ${disk.length} stays <= ${mod.MAX_CACHE_FILES}`);
});

test("quota close-out with EVERY older copy undeletable withdraws the new copy and throws (#3)", async () => {
  const { cacheImageSource, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const idxPath = `${APP}/data/loupe/index.json`;
  const names = Array.from({ length: MAX_CACHE_FILES }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/locked${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [idxPath]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  initial["/tmp/61st-locked.png"] = PNG;
  const { fs, store } = memFs(initial);
  // Windows-style lock: EVERY older copy refuses to unlink (EACCES). The quota
  // close-out cannot reach the limit, so it must withdraw the new copy instead
  // of returning success for a 61-file cache.
  const locked = new Set(names.map((n) => `${APP}/data/loupe/${n}`));
  fs.unlink = async (p2) => {
    fs.unlinkCalls.push(p2);
    if (locked.has(p2)) throw new Error("EACCES " + p2);
    if (!store.has(p2)) throw new Error("ENOENT " + p2);
    store.delete(p2);
  };
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/61st-locked.png", mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/tmp/61st-locked.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /cache quota exceeded: unable to evict locked entries/,
  );
  assert.equal(store.has(dest), false, "the new copy was withdrawn from disk");
  const idx = JSON.parse(store.get(idxPath));
  assert.equal(idx.entries.length, MAX_CACHE_FILES, "the index is back to the locked entries only");
  assert.equal(idx.entries.some((e) => e.cacheFile === cacheFile), false, "no index entry for the withdrawn copy");
  assert.ok(store.has(`${APP}/data/loupe/${names[0]}`), "the locked copies are untouched (no data loss)");
});

test("eviction removes OLDEST lastAccessedAt first and only decrements on successful unlink", async () => {
  const { evictIfNeeded, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const names = Array.from({ length: MAX_CACHE_FILES + 2 }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/a${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  const { fs, store } = memFs(initial);
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, []);
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.equal(idx.entries.length, MAX_CACHE_FILES);
  const survivorNames = new Set(idx.entries.map((e) => e.cacheFile));
  assert.equal(survivorNames.has(names[0]), false, "oldest (index 0) was evicted");
  assert.equal(survivorNames.has(names[MAX_CACHE_FILES + 1]), true, "newest kept");
  assert.equal(store.has(`${APP}/data/loupe/${names[0]}`), false, "oldest file deleted");
});

test("LRU: failed unlink keeps entry in index (residue still counts against quota)", async () => {
  const { evictIfNeeded, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const names = Array.from({ length: MAX_CACHE_FILES + 2 }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/u${i}.png`, mtimeSec: i, size: 5 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 5, lastAccessedAt: 1000 + i }));
  const initial = { [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  const { fs, store } = memFs(initial);
  fs.setFailUnlink(`${APP}/data/loupe/${names[0]}`);
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, []);
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.ok(store.has(`${APP}/data/loupe/${names[0]}`), "failed-unlink file still on disk");
  assert.ok(idx.entries.some((e) => e.cacheFile === names[0]), "failed-unlink entry REMAINS in index (counts against quota)");
  assert.ok(!idx.entries.some((e) => e.cacheFile === names[1]), "next-oldest succeeded and was removed");
});

test("shared deadline aborts before pulling any transfer (<=0 boundary)", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs } = memFs();
  let calls = 0;
  const exec = execStub(fs, async () => { calls++; return { code: 0, stdout: "" }; });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/tmp/deadline.png", machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, Date.now() - 1),
    /budget exhausted/,
  );
  assert.equal(calls, 0, "no exec issued once budget spent");
});

test("budget crosses deadline while reading index: real staged temp cleaned, no new copy, old index intact (#8)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const src = "/tmp/budget.png";
  // A DIFFERENT entry already lives in the index; its file is untouched.
  const otherName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/other.png", mtimeSec: 1, size: 1 });
  const idxPath = `${APP}/data/loupe/index.json`;
  const oldIndex = JSON.stringify({ entries: [{ cacheFile: otherName, bytes: 1, lastAccessedAt: 1 }] });
  const { fs, store } = memFs({
    [src]: PNG,
    [idxPath]: oldIndex,
    [`${APP}/data/loupe/${otherName}`]: PNG,
  });
  const deadline = Date.now() + 1000;
  let stagedTmp = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { stagedTmp = args[4]; store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const origRead = fs.readFile;
  let crossed = false;
  fs.readFile = async (p, enc) => {
    // Expire the budget exactly when commitIndex reads index.json (AFTER a
    // real staged temp exists and was read).
    if (p === idxPath && !crossed) { crossed = true; while (Date.now() < deadline) {} }
    return origRead(p, enc);
  };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, deadline),
    /budget exhausted/,
  );
  assert.equal(crossed, true, "the clock crossed the deadline at the publish boundary");
  assert.ok(stagedTmp && store.has(stagedTmp) === false, "a REAL staged temp was created and then cleaned up");
  const leftovers = [...store.keys()].filter((k) => k.startsWith(`${APP}/data/loupe/.tmp-loupe-`));
  assert.equal(leftovers.length, 0, "zero tmp residue after the abort");
  assert.equal(store.get(idxPath), oldIndex, "old index.json untouched — no new entry published");
  const dest = `${APP}/data/loupe/${makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length })}`;
  assert.equal(store.has(dest), false, "no new formal copy was published");
});

test("budget expires AFTER the formal copy write: the complete copy another host already accounted for is kept (#8)", async () => {
  const { makeCacheFileName } = await loadCache();
  const src = "/tmp/budget2.png";
  const idxPath = `${APP}/data/loupe/index.json`;
  const oldIndex = JSON.stringify({ entries: [] });
  const { fs, store } = memFs({ [src]: PNG, [idxPath]: oldIndex });
  let now = Date.now();
  const deadline = now + 1000;
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  // Host B's index: the SAME key, because B stage-hit the copy A had just
  // published. `QUEUES` only serializes one host, so B can commit here.
  const winning = JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 9 }] });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const origWrite = fs.writeFile;
  fs.writeFile = async (p, c) => {
    const r = await origWrite(p, c);
    if (p === dest) {
      // While this transaction is suspended right after the formal copy lands,
      // host B hits that complete copy, publishes its own same-key index entry
      // and returns; only THEN does this host's budget expire.
      store.set(idxPath, winning);
      now = deadline + 1;
    }
    return r;
  };
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  await assert.rejects(
    mod.cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, deadline),
    /budget exhausted/,
  );
  assert.equal(store.has(dest), true, "the complete copy is kept: another host may already have accounted for it");
  assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "its bytes are intact");
  assert.equal(fs.unlinkCalls.includes(dest), false, "the winner's copy was never even unlinked");
  assert.equal(store.get(idxPath), winning, "B's winning index was never overwritten");
  assert.deepEqual([...store.keys()].filter((k) => k.includes(".tmp-loupe-")), [], "no private .tmp-loupe-* residue");
});

test("publish write failure withdraws a NEW partial copy and keeps a pre-existing one (#4)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const src = "/tmp/partial.png";
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const idxPath = `${APP}/data/loupe/index.json`;
  const stageExec = (fs, store) => execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });

  // Case 1: brand-new destination. A partial write (disk full) lands a few
  // bytes and then throws: that fragment has no index entry, so it must go.
  {
    const { fs, store } = memFs({ [src]: PNG });
    store.set(src, PNG);
    const exec = stageExec(fs, store);
    const realWrite = fs.writeFile;
    fs.writeFile = async (p2, c) => {
      if (p2 === dest) { store.set(p2, PNG.slice(0, 4)); throw new Error("ENOSPC: no space left on device"); }
      return realWrite(p2, c);
    };
    await assert.rejects(
      cacheImageSource({ kind: "file", pathOrUrl: src }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
      /publish write failed/,
    );
    assert.equal(store.has(dest), false, "the partially written NEW copy was withdrawn");
    assert.equal(store.has(idxPath), false, "no index was written for the failed publish");
    assert.equal([...store.keys()].some((k) => k.includes(".tmp-loupe-")), false, "no staged temp residue");
  }

  // Case 2: destination already exists (a corrupt prior copy being replaced).
  // The pre-existing file must NOT be deleted on a failed write.
  {
    const corrupt = Buffer.from("<html>corrupt</html>");
    const { fs, store } = memFs({
      [src]: PNG,
      [dest]: corrupt,
      [idxPath]: JSON.stringify({ entries: [{ cacheFile, bytes: corrupt.length, lastAccessedAt: 1 }] }),
    });
    const exec = stageExec(fs, store);
    const realWrite = fs.writeFile;
    fs.writeFile = async (p2, c) => {
      if (p2 === dest) throw new Error("ENOSPC: no space left on device");
      return realWrite(p2, c);
    };
    await assert.rejects(
      cacheImageSource({ kind: "file", pathOrUrl: src }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
      /publish write failed/,
    );
    assert.ok(store.has(dest), "the pre-existing destination was NOT deleted");
    assert.equal(String(store.get(dest)), String(corrupt), "its bytes are untouched");
    assert.equal(fs.unlinkCalls.includes(dest), false, "no unlink of a pre-existing destination");
  }

  // Case 3: a REMOTE small file always arrives with `bytes`, so the commit
  // used to rewrite the formal path even when it already held a valid copy of
  // this exact versioned key — an ENOSPC there truncated the good copy. The
  // commit must REUSE the valid copy: no write to the formal path at all.
  {
    const remoteSrc = "/remote/hit.png";
    const remoteFile = makeCacheFileName({ kind: "file", machine: "vps/hit", pathOrUrl: remoteSrc, mtimeSec: 1000, size: PNG.length });
    const remoteDest = `${APP}/data/loupe/${remoteFile}`;
    const b64 = Buffer.from(PNG).toString("base64");
    const { fs, store } = memFs({
      [remoteDest]: PNG,
      [idxPath]: JSON.stringify({ entries: [{ cacheFile: remoteFile, bytes: PNG.length, lastAccessedAt: 1 }] }),
    });
    let destWrites = 0;
    const realWrite = fs.writeFile;
    fs.writeFile = async (p2, c) => {
      if (p2 === remoteDest) { destWrites++; throw new Error("ENOSPC: no space left on device"); }
      return realWrite(p2, c);
    };
    const exec = execStub(fs, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${b64}`, stderr: "" };
      throw new Error("unexpected exec " + cmd);
    });
    const item = await cacheImageSource({ kind: "file", pathOrUrl: remoteSrc, machine: "vps/hit" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(item.cacheFile, remoteFile, "the valid existing copy is what the caller gets back");
    assert.equal(destWrites, 0, "a valid existing copy is never rewritten (ENOSPC cannot truncate it)");
    assert.deepEqual(Array.from(store.get(remoteDest)), Array.from(PNG), "its bytes are preserved exactly");
    const idx3 = JSON.parse(store.get(idxPath));
    assert.equal(idx3.entries.length, 1, "still exactly one index entry for the key");
    assert.ok(idx3.entries[0].lastAccessedAt >= 1, "the existing entry was refreshed, not duplicated");
  }
});

test("late SOF JPEG (>32 KiB EXIF) caches successfully through the production entry", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${JPEG_SOF_LATE.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], JPEG_SOF_LATE); return { code: 0, stdout: `${JPEG_SOF_LATE.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  store.set("/tmp/camera.jpg", JPEG_SOF_LATE);
  const item = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/camera.jpg", machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(item.format, "jpeg");
  assert.equal(item.width, 600);
  assert.equal(item.height, 600);
  assert.equal(item.bytes, JPEG_SOF_LATE.length, "full bytes cached, not truncated at 32 KiB");
});

test("validateImage: cache hit whose file disappeared re-stages once (retries budget)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const { fs, store } = memFs();
  const src = "/tmp/vanish.png";
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const idxPath = `${APP}/data/loupe/index.json`;
  store.set(src, PNG);
  store.set(dest, PNG);
  store.set(idxPath, JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] }));
  let statCalls = 0;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") { statCalls++; return { code: 0, stdout: `1000\t${PNG.length}\n` }; }
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  // The lock-free probe (stat) and the validation read both see the hit; the
  // file vanishes right AFTER that read, BEFORE the queued commit — exactly
  // what a concurrent clear/evict does. The commit reports HIT_VANISHED and
  // the production entry re-stages once.
  const origRead = fs.readFile;
  let evacuated = false;
  fs.readFile = async (p, enc) => {
    const v = await origRead(p, enc);
    if (p === dest && !evacuated) { evacuated = true; store.delete(dest); }
    return v;
  };
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(item.cacheFile, cacheFile, "re-staged copy committed under the same key");
  assert.ok(store.has(dest), "formal copy exists after re-stage");
  const idx = JSON.parse(store.get(idxPath));
  assert.equal(idx.entries.length, 1);
  assert.ok(statCalls >= 2, "full re-stage happened after the vanished hit");
  assert.equal([...store.keys()].some((k) => k.includes(".tmp-loupe-")), false, "no tmp residue");
});

test("production validation: cache hit with a CORRUPT cached file is re-staged, not trusted", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const { fs, store } = memFs();
  const src = "/tmp/corrupt-hit.png";
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  store.set(src, PNG);
  store.set(dest, Buffer.from("<html>not an image</html>"));
  store.set(`${APP}/data/loupe/index.json`, JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] }));
  let copies = 0;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { copies++; store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(item.format, "png");
  assert.ok(copies >= 1, "invalid cached hit triggered a real re-stage instead of returning garbage");
  // #5: the formal copy at the returned path must now hold VALID bytes, not
  // the stale corrupt HTML that triggered the re-stage.
  const finalBytes = store.get(`${APP}/data/loupe/${item.cacheFile}`);
  assert.ok(finalBytes, "a formal copy exists at the returned path");
  assert.equal(Buffer.compare(Buffer.from(finalBytes), Buffer.from(PNG)), 0, "corrupt copy was overwritten with the re-staged valid PNG bytes");
});

test("remote small-file length mismatch is rejected (declared size vs decoded bytes)", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs } = memFs();
  const b64 = Buffer.from(PNG).toString("base64");
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length + 500}\n${b64}` };
    throw new Error("unexpected " + cmd);
  });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/remote/mismatch.png", machine: "vps/t7" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /length mismatch/,
  );
});

test("remote chunk length mismatch (short chunk) is rejected per segment", async () => {
  const { cacheImageSource, CHUNK_BYTES } = await loadCache();
  const { fs } = memFs();
  const size = CHUNK_BYTES + 100;
  const exec = execStub(fs, async (cmd, args) => {
    if (args[2] === "loupe-remote") return { code: 4, stdout: "" };
    if (args[2] === "loupe-size") return { code: 0, stdout: `1000\t${size}\n` };
    if (args[2] === "loupe-dd") {
      const skip = Number(args[4]);
      const n = skip === 0 ? CHUNK_BYTES : CHUNK_BYTES - 1;
      const chunk = new Uint8Array(n); chunk.set(PNG, 0);
      return { code: 0, stdout: Buffer.from(chunk).toString("base64") };
    }
    throw new Error("unexpected " + args[2]);
  });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/remote/short.png", machine: "vps/t7" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /chunk length mismatch/,
  );
});

test("chunked deadline aborts EXACTLY between chunks: first fits, second never issued", async () => {
  const { cacheImageSource, CHUNK_BYTES } = await loadCache();
  const { fs } = memFs();
  let chunkCalls = 0;
  const bigSize = CHUNK_BYTES * 5;
  const deadline = Date.now() + 40;
  const exec = execStub(fs, async (cmd, args) => {
    if (args[2] === "loupe-remote") return { code: 4, stdout: "" };
    if (args[2] === "loupe-size") return { code: 0, stdout: `1000\t${bigSize}\n` };
    if (args[2] === "loupe-dd") {
      chunkCalls++;
      if (chunkCalls > 1) throw new Error("should not have issued chunk " + chunkCalls);
      while (Date.now() < deadline) { /* spin */ }
      const chunk = new Uint8Array(CHUNK_BYTES); chunk.set(PNG, 0);
      return { code: 0, stdout: Buffer.from(chunk).toString("base64") };
    }
    throw new Error("unexpected " + args[2]);
  });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/remote/big2.png", machine: "vps/t7" },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }, deadline),
    /budget exhausted/,
  );
  assert.equal(chunkCalls, 1, "exactly one chunk read before budget exhausted; zero-chunk not allowed");
});

test("URL cache versions by actual downloaded content (equal-length replacement refreshes)", async () => {
  const { cacheImageSource } = await loadCache();
  const base = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 5, 8, 2]);
  const first = new Uint8Array(40); first.set(base, 0);
  const second = new Uint8Array(first); second[35] = 99;
  let payload = first;
  const { fs, store } = memFs();
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "curl") { store.set(args[args.indexOf("-o") + 1], payload); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  });
  const a = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/same.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  payload = second;
  const b = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/same.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.notEqual(a.cacheFile, b.cacheFile, "same URL with different content yields a fresh cache key");
  assert.match(a.cacheFile, /^[0-9a-f]{12}-same\.png$/, "clean single extension");
});

test("reapStaleTmp: exact 12-hex generated names by embedded timestamp; near-miss kept (#6)", async () => {
  const { reapStaleTmp, makeTmpName } = await loadCache();
  // A REAL generated name: 13+-digit ms + exactly 12 lowercase hex.
  const old = `.tmp-loupe-${Date.now() - 10 * 60 * 1000}-a1b2c3d4e5f6`;
  const fresh = `.tmp-loupe-${Date.now()}-f1e2d3c4b5a6`;
  assert.match(makeTmpName(), /^\.tmp-loupe-\d{13,}-[0-9a-f]{12}$/, "generator emits exactly 12 lowercase hex");
  const userFile = `.tmp-loupe-my-note.txt`; // shares prefix but not the generated shape
  // 8-hex suffix (an OLD generator shape) must NEVER be reaped.
  const nearMiss8 = `.tmp-loupe-${Date.now() - 10 * 60 * 1000}-a1b2c3d4`;
  const keep = ["abcdef123456-real.png", "index.json", "notes.txt", "plot.png.bak", fresh, userFile, nearMiss8];
  const drop = [old];
  const initial = {};
  for (const n of [...keep, ...drop]) initial[`${APP}/data/loupe/${n}`] = "x";
  const { fs, store } = memFs(initial);
  const n = await reapStaleTmp({ fs, appHomeDir: APP });
  assert.equal(n, drop.length, "only the expired generated temp reaped");
  for (const name of keep) assert.ok(store.has(`${APP}/data/loupe/${name}`), `${name} survived`);
  for (const name of drop) assert.ok(!store.has(`${APP}/data/loupe/${name}`), `${name} removed`);
});

test("REAL fs/promises: 8 concurrent writers on one mod instance — 8/8 entries, no loss, no residue", async () => {
  // The real deployment loads the mod ONCE per appHome, so every cache call
  // (link handler + panel preview) shares one module instance and therefore
  // one in-memory queue. This exercises that production serial queue against a
  // real /tmp cache dir with 8 genuinely overlapping writers.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lp-queue-real-"));
  try {
  const appHome = root;
  const cacheDir = path.join(root, "data", "loupe");
  // Deliberately DO NOT pre-create cacheDir — the production entry must.
  assert.equal(fs.existsSync(cacheDir), false, "cache parent absent before production call");
  // Serialize real stat/copy/mktemp/rm through async child processes so the
  // single event loop is never blocked and all 8 tasks genuinely overlap.
  const realExec = async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-alloc") {
      try { fs.writeFileSync(args[3], new Uint8Array(0), { flag: "wx" }); return { code: 0 }; }
      catch (_) { return { code: 9 }; }
    }
    if (cmd === "sh" && args[2] === "loupe-stat") {
      const st = fs.statSync(args[3]);
      return { code: 0, stdout: `${Math.floor(st.mtimeMs / 1000)}\t${st.size}\n` };
    }
    if (cmd === "sh" && args[2] === "loupe-copy") {
      fs.copyFileSync(args[3], args[4]);
      return { code: 0, stdout: String(fs.statSync(args[4]).size) };
    }
    if (cmd === "rm") { try { fs.unlinkSync(args[args.length - 1]); } catch (_) {} return { code: 0 }; }
    throw new Error("unexpected real exec " + cmd);
  };
  // Real optimistic atomic write: read current text, reject if it no longer
  // equals `expected`, then same-dir temp + rename so 8 overlapping writers
  // never lose an update and never publish a stale snapshot.
  const writeTextFile = async (p, text, expected) => {
    let current = null;
    try { current = await fs.promises.readFile(p, "utf8"); } catch (_) { current = null; }
    if (current !== expected) throw new Error(`stale snapshot for ${p}`);
    const tmp = `${p}.wtf-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await fs.promises.writeFile(tmp, text);
    await fs.promises.rename(tmp, p);
    return null;
  };
  const realFs = {
    mkdir: (p, o) => fs.promises.mkdir(p, o),
    exists: async (p) => { try { await fs.promises.access(p); return true; } catch (_) { return false; } },
    readFile: (p, enc) => fs.promises.readFile(p, enc),
    writeFile: (p, c) => fs.promises.writeFile(p, c),
    unlink: (p) => fs.promises.unlink(p),
    readdir: (p) => fs.promises.readdir(p),
    writeTextFile,
  };
  const sources = [];
  for (let i = 0; i < 8; i++) {
    const p = path.join(root, `src${i}.png`);
    fs.writeFileSync(p, Buffer.from(PNG));
    sources.push(p);
  }
  const ctx = makeContext();
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const pending = Promise.all(Array.from({ length: 8 }, (_, i) =>
    mod.cacheImageSource(
      { kind: "file", pathOrUrl: sources[i], machine: null },
      { exec: realExec, fs: realFs, appHomeDir: appHome, writeTextFile: realFs.writeTextFile },
    )));
  await pending;
  const idx = JSON.parse(fs.readFileSync(path.join(cacheDir, "index.json"), "utf8"));
  assert.equal(idx.entries.length, 8, "all 8 concurrent writes present — no lost update");
  const residue = fs.readdirSync(cacheDir).filter((f) => f.startsWith(".tmp-loupe-") || f.startsWith("tmp-loupe-idx-"));
  assert.equal(residue.length, 0, "no `.tmp-loupe-*` / `tmp-loupe-idx-*` residue after 8 writers");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test("regression: a concurrent transfer never reaps another transfer's in-flight tmp", async () => {
  // Staged temps are created outside the serial queue, so reaping every temp it
  // saw deleted a live `.tmp-loupe-*` and made the owner's publish rename fail
  // with ENOENT (reproduced with 8 overlapping writers on a real cache dir).
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs();
  let releaseA;
  const gate = new Promise((r) => { releaseA = r; });
  let aTmp = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700000000\t${PNG.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") {
      const src = args[3], tmp = args[4];
      if (src === "/work/a.png") { aTmp = tmp; await gate; }
      store.set(tmp, PNG); // the generated name already carries its timestamp
      return { code: 0, stdout: `${PNG.length}\n`, stderr: "" };
    }
    throw new Error("unexpected " + cmd);
  });
  const a = cacheImageSource({ kind: "file", pathOrUrl: "/work/a.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  for (let i = 0; i < 500 && !aTmp; i++) await new Promise((r) => setImmediate(r));
  assert.ok(aTmp && store.has(aTmp), "A allocated a private tmp and is mid-flight");
  const b = await cacheImageSource({ kind: "file", pathOrUrl: "/work/b.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.ok(store.has(aTmp), "the concurrent call must not reap A's live tmp");
  releaseA();
  const aRes = await a;
  assert.match(aRes.cacheFile, /^[0-9a-f]{12}-a\.png$/);
  assert.ok(store.has(`${APP}/data/loupe/${aRes.cacheFile}`), "A published its copy");
  assert.match(b.cacheFile, /^[0-9a-f]{12}-b\.png$/);
});

test("quota close-out whose withdrawal ALSO fails keeps the 61st index entry (#3)", async () => {
  const { cacheImageSource, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const idxPath = `${APP}/data/loupe/index.json`;
  const names = Array.from({ length: MAX_CACHE_FILES }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/lockall${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [idxPath]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  initial["/tmp/61st-lockall.png"] = PNG;
  const { fs, store } = memFs(initial);
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/61st-lockall.png", mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  // EVERY unlink fails: the 60 older copies (locked directory) AND the new 61st
  // copy (Windows sharing violation / EPERM). The close-out cannot bring the
  // cache under quota, so it must fail loudly — but the 61st file is STILL ON
  // DISK, so its committed index record must stay too. Dropping it (what the
  // withdraw loop used to do) hides a real 61st file from every later eviction.
  fs.unlink = async (p2) => { fs.unlinkCalls.push(p2); throw new Error("EACCES " + p2); };
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/tmp/61st-lockall.png" }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /cache quota exceeded: unable to evict locked entries; withdrawal failed for/,
  );
  assert.ok(store.has(dest), "the undeletable 61st copy is still on disk");
  const idx = JSON.parse(store.get(idxPath));
  assert.equal(idx.entries.length, MAX_CACHE_FILES + 1, "the index still accounts for every file on disk");
  assert.ok(idx.entries.some((e) => e.cacheFile === cacheFile), "the 61st entry was NOT dropped while its file survives");
});

test("existing copy reuse: bytes must MATCH; a header-only truncated copy is repaired (#4)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const { parseImageMeta } = (await loadModule("image-meta.js", makeContext(), {})).namespace;
  const idxPath = `${APP}/data/loupe/index.json`;
  const src = "/remote/reuse.png";
  const machine = "vps/reuse";
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const b64 = Buffer.from(PNG).toString("base64");
  const idx = JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] });
  const remoteExec = (fs, store) => execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${b64}`, stderr: "" };
    throw new Error("unexpected exec " + cmd);
  });

  // (a) A PNG truncated to its 24-byte signature + IHDR STILL parses (width and
  // height live there), so a header parse alone returns a broken file while the
  // index records the full size. The full bytes are in hand: repair the copy.
  {
    const truncated = PNG.slice(0, 24);
    assert.ok(parseImageMeta(truncated), "fixture: the truncated copy is header-valid (the false positive)");
    assert.equal(parseImageMeta(truncated).width, 3, "fixture: width still parses from the header");
    const { fs, store } = memFs({ [dest]: truncated, [idxPath]: idx });
    const exec = remoteExec(fs, store);
    const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(item.cacheFile, cacheFile, "same versioned key");
    assert.equal(Buffer.compare(Buffer.from(store.get(dest)), Buffer.from(PNG)), 0,
      "the truncated copy was repaired to the complete bytes instead of being returned");
    assert.equal(item.bytes, PNG.length, "the reported size matches the repaired copy");
  }

  // (c) An identical existing copy is a true hit: reused with ZERO writes.
  {
    const { fs, store } = memFs({ [dest]: PNG, [idxPath]: idx });
    const exec = remoteExec(fs, store);
    const writes = [];
    const origWrite = fs.writeFile;
    fs.writeFile = async (p2, c) => { writes.push(p2); return origWrite(p2, c); };
    const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(item.cacheFile, cacheFile, "the valid existing copy is what the caller gets back");
    assert.equal(writes.length, 0, "an identical copy is reused with zero writes");
    assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "its bytes are untouched");
  }
});

test("existing copy read error (EIO) never overwrites the valid copy (#4)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const idxPath = `${APP}/data/loupe/index.json`;
  const src = "/remote/reuse-io.png";
  const machine = "vps/reuse";
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const b64 = Buffer.from(PNG).toString("base64");
  const idx = JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] });
  const { fs, store } = memFs({ [dest]: PNG, [idxPath]: idx });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${b64}`, stderr: "" };
    throw new Error("unexpected exec " + cmd);
  });
  // Reading the existing copy fails with a real I/O error (EIO). That is a READ
  // failure, not a content failure: it must propagate as a read error and must
  // NEVER be mistaken for a corrupt copy and overwritten.
  const origRead = fs.readFile;
  let destReads = 0;
  fs.readFile = async (p2, enc) => {
    if (p2 === dest) { destReads++; const e = new Error(`EIO: i/o error, open '${p2}'`); e.code = "EIO"; throw e; }
    return origRead(p2, enc);
  };
  const writes = [];
  const origWrite = fs.writeFile;
  fs.writeFile = async (p2, c) => { writes.push(p2); return origWrite(p2, c); };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /cache read failed/,
  );
  assert.equal(destReads, 1, "the existing copy was read exactly once");
  assert.equal(writes.includes(dest), false, "a read error never overwrites the existing copy");
  assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "the existing copy is byte-for-byte intact");
});

test("cache hit needs the FULL source size: a truncated local copy is re-fetched and repaired (#1)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const { parseImageMeta } = (await loadModule("image-meta.js", makeContext(), {})).namespace;
  const idxPath = `${APP}/data/loupe/index.json`;
  const truncated = PNG.slice(0, 24);
  assert.ok(parseImageMeta(truncated), "fixture: a 24-byte PNG header still parses (the false hit)");

  // The source stat reports the FULL size while the cached copy holds only the
  // 24-byte header. The header parses, so a parse-only hit handed the caller a
  // broken file and accounted 24 bytes. The size mismatch must re-stage.
  {
    const src = "/tmp/hit-trunc.png";
    const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
    const dest = `${APP}/data/loupe/${cacheFile}`;
    const { fs, store } = memFs({
      [dest]: truncated,
      [idxPath]: JSON.stringify({ entries: [{ cacheFile, bytes: 24, lastAccessedAt: 1 }] }),
    });
    let copies = 0;
    const exec = execStub(fs, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-copy") {
        copies++;
        store.set(args[4], PNG);
        return { code: 0, stdout: `${PNG.length}\n`, stderr: "" };
      }
      throw new Error("unexpected exec " + cmd);
    });
    const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(copies, 1, "the truncated copy forced a re-fetch instead of being returned as a hit");
    assert.equal(Buffer.compare(Buffer.from(store.get(dest)), Buffer.from(PNG)), 0, "the copy was repaired to the full bytes");
    assert.equal(item.bytes, PNG.length, "the reported size is the full source size");
    const idx = JSON.parse(store.get(idxPath));
    assert.equal(idx.entries[0].bytes, PNG.length, "the index accounts for the full size");
  }

  // A COMPLETE copy stays a true hit: no transfer and no rewrite.
  {
    const src = "/tmp/hit-full.png";
    const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
    const dest = `${APP}/data/loupe/${cacheFile}`;
    const { fs, store } = memFs({
      [dest]: PNG,
      [idxPath]: JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] }),
    });
    let copies = 0;
    const writes = [];
    const exec = execStub(fs, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-copy") { copies++; store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
      throw new Error("unexpected exec " + cmd);
    });
    const origWrite = fs.writeFile;
    fs.writeFile = async (p2, c) => { writes.push(p2); return origWrite(p2, c); };
    const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
    assert.equal(copies, 0, "a complete copy is still served without a transfer");
    assert.equal(writes.length, 0, "a complete copy is never rewritten");
    assert.equal(item.bytes, PNG.length);
  }
});

test("cache hit needs the FULL remote size: a truncated chunked copy is re-read and repaired (#1)", async () => {
  const { cacheImageSource, makeCacheFileName, CHUNK_BYTES } = await loadCache();
  const { parseImageMeta } = (await loadModule("image-meta.js", makeContext(), {})).namespace;
  const idxPath = `${APP}/data/loupe/index.json`;
  const src = "/remote/big-trunc.png";
  const machine = "vps/hit";
  const big = new Uint8Array(CHUNK_BYTES + 500); big.set(PNG, 0);
  const truncated = PNG.slice(0, 24);
  assert.ok(parseImageMeta(truncated), "fixture: the truncated copy is header-valid");
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: 1000, size: big.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const { fs, store } = memFs({
    [dest]: truncated,
    [idxPath]: JSON.stringify({ entries: [{ cacheFile, bytes: 24, lastAccessedAt: 1 }] }),
  });
  let chunks = 0;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-size") return { code: 0, stdout: `1000\t${big.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-dd") {
      chunks++;
      const skip = Number(args[4]);
      return { code: 0, stdout: Buffer.from(big.slice(skip * CHUNK_BYTES, (skip + 1) * CHUNK_BYTES)).toString("base64"), stderr: "" };
    }
    throw new Error("unexpected exec " + cmd);
  });
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(chunks, 2, "both chunks were re-read instead of trusting the truncated hit");
  assert.equal(store.get(dest).length, big.length, "the copy was repaired to the full size");
  assert.equal(item.bytes, big.length);

  // A COMPLETE chunked copy is still a transfer-free hit: zero chunk reads and
  // no rewrite of the formal copy.
  {
    const { fs: fs2, store: store2 } = memFs({
      [dest]: big,
      [idxPath]: JSON.stringify({ entries: [{ cacheFile, bytes: big.length, lastAccessedAt: 1 }] }),
    });
    let chunks2 = 0;
    const exec2 = execStub(fs2, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-size") return { code: 0, stdout: `1000\t${big.length}\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-dd") { chunks2++; return { code: 0, stdout: "", stderr: "" }; }
      throw new Error("unexpected exec " + cmd);
    });
    const writes2 = [];
    const origWrite2 = fs2.writeFile;
    fs2.writeFile = async (p2, c) => { writes2.push(p2); return origWrite2(p2, c); };
    const item2 = await cacheImageSource({ kind: "file", pathOrUrl: src, machine },
      { exec: exec2, fs: fs2, appHomeDir: APP, writeTextFile: fs2.writeTextFile });
    assert.equal(chunks2, 0, "a complete copy is served without reading any chunk");
    assert.equal(writes2.length, 0, "a complete copy is never rewritten");
    assert.equal(item2.bytes, big.length);
    assert.equal(store2.get(dest).length, big.length);
  }
});

/** Local-file stage for the commit-race fixtures below: stat + bounded copy. */
function raceStageExec(mem) {
  return execStub(mem.fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { mem.store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
}

/** The cache key shared by the three commit-race fixtures below. */
async function raceKey() {
  const { makeCacheFileName } = await loadCache();
  const src = "/tmp/race-gone.png";
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  return { src, cacheFile, idxPath: `${APP}/data/loupe/index.json`, dest: `${APP}/data/loupe/${cacheFile}` };
}

test("commit: exists=true but readFile ENOENT aborts BEFORE publishing (no write, no unlink) (#2)", async () => {
  const { cacheImageSource } = await loadCache();
  const { src, idxPath, dest } = await raceKey();
  const mem = memFs({ [idxPath]: JSON.stringify({ entries: [] }) });
  const { fs, store } = mem;
  // The commit's exists probe still reports the formal copy (another host
  // deleted it right after that probe), so readFile is what sees ENOENT. That
  // disagreement cannot prove this transaction still OWNS the name: the copy it
  // would rebuild may be hit — and indexed — by another host before its own
  // stale-snapshot save is rejected, so it must abort with no side effect.
  const origExists = fs.exists;
  fs.exists = async (p2) => (p2 === dest ? true : origExists(p2));
  const writes = [];
  const origWrite = fs.writeFile;
  fs.writeFile = async (p2, c) => { writes.push(p2); return origWrite(p2, c); };
  let saves = 0;
  fs.writeTextFile = async (p2) => { saves++; store.set(p2, "{}"); throw new Error("writeTextFile stale snapshot"); };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec: raceStageExec(mem), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    (e) => e.code === "CONCURRENT_CHANGE" && /vanished during commit/.test(e.message),
    "the disagreement aborts the transaction with a dedicated code",
  );
  assert.equal(writes.length, 0, "nothing was published under the contested name");
  assert.equal(store.has(dest), false, "no copy was rebuilt");
  assert.equal(saves, 0, "index.json was never written");
  assert.equal(store.get(idxPath), JSON.stringify({ entries: [] }), "the old index is intact");
  assert.deepEqual([...store.keys()].filter((k) => k.includes(".tmp-loupe-")), [], "no temp residue");
});

test("commit: a stale save whose WINNING index holds the SAME key keeps that host's copy (#2)", async () => {
  const { cacheImageSource } = await loadCache();
  const { src, cacheFile, idxPath, dest } = await raceKey();
  // A genuinely NEW copy (the exists probe saw nothing): our write lands, and
  // another host then hits that complete copy and publishes an entry for the
  // SAME key. Our optimistic save is rejected as stale, but that copy is the
  // winner's — in use and accounted for — so it must not be withdrawn.
  const mem = memFs({ [idxPath]: JSON.stringify({ entries: [] }) });
  const { fs, store } = mem;
  const winning = JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 9 }] });
  const indexReads = [];
  const origRead = fs.readFile;
  fs.readFile = async (p2, enc) => { if (p2 === idxPath) indexReads.push(p2); return origRead(p2, enc); };
  fs.writeTextFile = async (p2) => { store.set(p2, winning); throw new Error("writeTextFile stale snapshot"); };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec: raceStageExec(mem), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /index commit failed/,
  );
  assert.equal(store.has(dest), true, "the copy the winning index accounts for is preserved");
  assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "its bytes are untouched");
  assert.equal(fs.unlinkCalls.includes(dest), false, "the winner's copy was never even unlinked");
  assert.equal(indexReads.length, 1, "index.json was read ONCE: no post-rejection re-read can race an unlink");
  assert.equal(store.get(idxPath), winning, "the winning index was never overwritten");
  assert.deepEqual([...store.keys()].filter((k) => k.includes(".tmp-loupe-")), [], "no temp residue");
});

test("commit: a stale save whose winning index lacks the key still KEEPS the complete copy (#2)", async () => {
  const { cacheImageSource } = await loadCache();
  const { src, idxPath, dest } = await raceKey();
  const mem = memFs({ [idxPath]: JSON.stringify({ entries: [] }) });
  const { fs, store } = mem;
  // Same rejected save, but the winning index claims a DIFFERENT file only.
  // Calling our copy "unclaimed" would need a SECOND index read, and that read
  // can fail (EIO reads as an empty list) or go stale before the unlink — in
  // which case a copy the winner has already hit and accounted for is deleted.
  // The copy was complete and content-addressed the moment it was written, so
  // it stays: no unlink, no second read, winning index intact.
  const foreign = JSON.stringify({ entries: [{ cacheFile: "abcdef123456-other.png", bytes: 7, lastAccessedAt: 9 }] });
  const indexReads = [];
  const origRead = fs.readFile;
  fs.readFile = async (p2, enc) => { if (p2 === idxPath) indexReads.push(p2); return origRead(p2, enc); };
  fs.writeTextFile = async (p2) => { store.set(p2, foreign); throw new Error("writeTextFile stale snapshot"); };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec: raceStageExec(mem), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /index commit failed/,
  );
  assert.equal(store.has(dest), true, "the complete copy is left on disk");
  assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "its bytes are intact");
  assert.equal(fs.unlinkCalls.includes(dest), false, "the copy was never even unlinked");
  assert.equal(indexReads.length, 1, "index.json was read ONCE: no post-rejection re-read can race an unlink");
  assert.equal(store.get(idxPath), foreign, "the other host's index was never overwritten");
  assert.deepEqual([...store.keys()].filter((k) => k.includes(".tmp-loupe-")), [], "no temp residue");
});

test("commit: an index re-read failing with EIO after a rejected save never deletes a copy (#2)", async () => {
  const { cacheImageSource } = await loadCache();
  const { src, idxPath, dest } = await raceKey();
  const mem = memFs({ [idxPath]: JSON.stringify({ entries: [] }) });
  const { fs, store } = mem;
  // The exact window the old withdrawal relied on: the save is rejected, then
  // every later index read fails with EIO. readIndex turns that into an EMPTY
  // list, i.e. "no host claims this name", which used to justify deleting a
  // copy another host had already hit and indexed. No later read may happen.
  let reads = 0;
  const origRead = fs.readFile;
  fs.readFile = async (p2, enc) => {
    if (p2 === idxPath && reads++ > 0) throw new Error("EIO: i/o error, read " + p2);
    return origRead(p2, enc);
  };
  fs.writeTextFile = async () => { throw new Error("writeTextFile stale snapshot"); };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec: raceStageExec(mem), fs, appHomeDir: APP, writeTextFile: fs.writeTextFile }),
    /index commit failed/,
  );
  assert.equal(store.has(dest), true, "the complete copy survives the EIO re-read");
  assert.deepEqual(Array.from(store.get(dest)), Array.from(PNG), "its bytes are intact");
  assert.equal(fs.unlinkCalls.includes(dest), false, "no unlink was attempted on the copy");
  assert.equal(reads, 1, "index.json was read exactly once (the initial snapshot)");
  assert.equal(store.get(idxPath), JSON.stringify({ entries: [] }), "the old index is intact");
  assert.deepEqual([...store.keys()].filter((k) => k.includes(".tmp-loupe-")), [], "no temp residue");
});

test("existing copy reuse: equal-length DIFFERENT bytes are repaired, identical bytes write nothing (#4)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const idxPath = `${APP}/data/loupe/index.json`;
  const src = "/remote/same-len.png";
  const machine = "vps/eq";
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const b64 = Buffer.from(PNG).toString("base64");
  const idx = JSON.stringify({ entries: [{ cacheFile, bytes: PNG.length, lastAccessedAt: 1 }] });
  // Same LENGTH as the source, different bytes (width 4 instead of 3): a length
  // check alone would call this a hit, so the comparison must be byte-wise.
  const other = new Uint8Array(PNG); other[19] = 4;
  assert.equal(other.length, PNG.length, "fixture: same length, different content");
  const { fs, store } = memFs({ [dest]: other, [idxPath]: idx });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${b64}`, stderr: "" };
    throw new Error("unexpected exec " + cmd);
  });
  const writes = [];
  const origWrite = fs.writeFile;
  fs.writeFile = async (p2, c) => { writes.push(p2); return origWrite(p2, c); };
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(writes.filter((p2) => p2 === dest).length, 1, "the differing copy is repaired exactly once");
  assert.equal(Buffer.compare(Buffer.from(store.get(dest)), Buffer.from(PNG)), 0, "the copy now holds the source bytes");
  assert.equal(item.width, 3, "the returned metadata comes from the source bytes");
  assert.equal(item.bytes, PNG.length);
});

test("3-col stat persists createdAtSec/mtimeSec/firstCachedAt/terminal/raw and preserves file timestamps on re-access/promote", async () => {
  const { cacheImageSource, promoteCachedEntry } = await loadCache();
  const { fs, store } = memFs({ "/tmp/ts.png": PNG });
  let now = 1_700_010_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700005000\t${PNG.length}\t1700001000\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
  const first = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/ts.png", machine: null, previewOnly: true, terminal: "t5", raw: "./ts.png" },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(first.createdAtSec, 1700001000);
  assert.equal(first.mtimeSec, 1700005000);
  assert.equal(first.firstCachedAt, 1_700_010_000_000);
  assert.equal(first.terminal, "t5");
  assert.equal(first.raw, "./ts.png");

  // Promote after 10 minutes: previewOnly flips to false and lastAccessedAt advances,
  // while createdAtSec/mtimeSec/firstCachedAt/terminal/raw remain unchanged.
  now += 600_000;
  const ok = await mod.promoteCachedEntry(first.cacheFile, { fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(ok, true);
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.equal(idx.entries[0].previewOnly, false);
  assert.equal(idx.entries[0].createdAtSec, 1700001000);
  assert.equal(idx.entries[0].mtimeSec, 1700005000);
  assert.equal(idx.entries[0].firstCachedAt, 1_700_010_000_000);
  assert.equal(idx.entries[0].lastAccessedAt, 1_700_010_600_000);
  assert.equal(idx.entries[0].terminal, "t5");
  assert.equal(idx.entries[0].raw, "./ts.png");
});

test("fast cache-hit path skips full-file read and throttles index.json writes within ACCESS_TOUCH_INTERVAL_MS", async () => {
  const { fs, store } = memFs({ "/tmp/fast.png": PNG });
  let now = 1_700_020_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700002000\t${PNG.length}\t1700001000\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });

  const first = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/fast.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  const dest = `${APP}/data/loupe/${first.cacheFile}`;
  const destReads = [];
  let indexWrites = 0;
  const origRead = fs.readFile;
  fs.readFile = async (p, enc) => { if (p === dest) destReads.push(p); return origRead(p, enc); };
  const origWtf = fs.writeTextFile;
  fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };

  // Within 60s with previewOnly=true: fast-hit skips reading image bytes AND skips index rewrite.
  now += 5_000;
  const second = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/fast.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(destReads.length, 0, "fast-hit avoids reading full cached image bytes");
  assert.equal(indexWrites, 0, "fast-hit throttles index.json writes within 60s");
  assert.equal(second.width, 3);
  assert.equal(second.createdAtSec, 1700001000);

  // Active open (previewOnly=false) still commits promotion while skipping full image read.
  now += 5_000;
  await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/fast.png", machine: null, previewOnly: false, terminal: "t9" },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(destReads.length, 0, "promotion commit from valid cache still skips reading image bytes");
  assert.equal(indexWrites, 1, "active open promotes previewOnly flag in index.json");
  const idxAfterPromote = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.equal(idxAfterPromote.entries[0].previewOnly, false);
  assert.equal(idxAfterPromote.entries[0].terminal, "t9");

  // Past ACCESS_TOUCH_INTERVAL_MS (60s): fast-hit refreshes lastAccessedAt in index.json.
  now += 61_000;
  await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/fast.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(destReads.length, 0, "still skips full image read");
  assert.equal(indexWrites, 2, "past 60s updates lastAccessedAt in index.json");
});

test("regression: force:true skips the POSIX size-matched fast cache and re-commits; force:false still fast-hits", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const { fs, store } = memFs({ "/tmp/force.png": PNG });
  let now = 1_700_040_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/force.png", mtimeSec: 1700002000, size: PNG.length });
  let name = null;
  let copies = 0;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") {
      // Production STAT_SCRIPT emits the `#cached` size table once the cache
      // dir holds a matching copy, so parseCachedSizes() is NON-null here:
      // this test drives the real POSIX cachedSizes !== null branch.
      return { code: 0, stdout: `1700002000\t${PNG.length}\t1700001000\n` + (name ? `#cached\n${name}\t${PNG.length}\n` : ""), stderr: "" };
    }
    if (cmd === "sh" && args[2] === "loupe-copy") { copies++; store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
  // First view stages the copy and commits the index entry (plain deps; the
  // counters are installed only afterwards).
  const first = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/force.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(first.cacheFile, cacheFile);
  assert.equal(copies, 1);
  name = first.cacheFile;
  const dest = `${APP}/data/loupe/${cacheFile}`;
  let indexWrites = 0;
  let destReads = 0;
  const origWtf = fs.writeTextFile;
  fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };
  const origRead = fs.readFile;
  fs.readFile = async (p, ...rest) => { if (p === dest) destReads++; return origRead(p, ...rest); };
  // deps built AFTER the wraps so the commit path goes through the counters.
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };

  // force absent/false within 60s: the size-matched POSIX fast cache still hits.
  now += 5_000;
  const plain = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/force.png", machine: null, previewOnly: true },
    deps,
  );
  assert.equal(plain.cacheFile, cacheFile);
  assert.equal(indexWrites, 0, "force:false keeps the throttled fast-hit (no index rewrite)");
  assert.equal(destReads, 0, "force:false fast-hit never reads the full cached bytes");

  // force:true: the size-matched POSIX branch must NOT take the fast-hit early
  // return; it re-validates the copy and re-commits (refresh) instead.
  now += 5_000;
  const forced = await mod.cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/force.png", machine: null, previewOnly: true, force: true },
    deps,
  );
  assert.equal(forced.cacheFile, cacheFile);
  assert.equal(copies, 1, "force skips the fast cache, but a VALID size-matched copy is reused without a new transfer");
  assert.equal(indexWrites, 1, "force:true bypasses the fast cache and re-commits the index (refresh)");
  assert.ok(destReads >= 1, "force:true re-validates the cached copy instead of trusting the index fast-hit");
  assert.equal(forced.cachedAt, now, "the refreshed result carries the current access time, not the throttled one");
});

test("regression: force:true skips fast cache on local destAlt and remote >4 MiB dest/destAlt; force:false still fast-hits", async () => {
  let now = 1_700_045_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const { CHUNK_BYTES, makeCacheFileName } = mod;

  // 1) Local destAlt (.gif-named MP4 cached under .mp4 alternate)
  {
    const { fs, store } = memFs();
    const altName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/alt.gif", mtimeSec: 1700002100, size: MP4.length, formatExt: "mp4" });
    let copies = 0;
    const exec = execStub(fs, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700002100\t${MP4.length}\t1700001000\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: `${MP4.length}\n`, stderr: "" }; }
      throw new Error("unexpected exec " + cmd);
    });
    const first = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/tmp/alt.gif", machine: null, previewOnly: true },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
    );
    assert.equal(first.cacheFile, altName);
    assert.equal(copies, 1);

    let indexWrites = 0;
    const origWtf = fs.writeTextFile;
    fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };

    now += 5_000;
    const plain = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/tmp/alt.gif", machine: null, previewOnly: true, force: false },
      deps,
    );
    assert.equal(plain.cacheFile, altName);
    assert.equal(indexWrites, 0, "local destAlt force:false keeps throttled fast-hit");

    now += 5_000;
    const forced = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/tmp/alt.gif", machine: null, previewOnly: true, force: true },
      deps,
    );
    assert.equal(forced.cacheFile, altName);
    assert.equal(copies, 1, "local destAlt force:true reuses validated alternate copy");
    assert.equal(indexWrites, 1, "local destAlt force:true bypasses fast-hit and re-commits index");
    assert.equal(forced.cachedAt, now, "local destAlt force:true refreshes cachedAt");
  }

  // 2) Remote >4 MiB chunked dest (PNG)
  {
    const bigPng = new Uint8Array(CHUNK_BYTES + 64);
    bigPng.set(PNG, 0);
    const cacheFile = makeCacheFileName({ kind: "file", machine: "vps/f", pathOrUrl: "/srv/big.png", mtimeSec: 1700002200, size: bigPng.length });
    const { fs } = memFs();
    let ddReads = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
      if (args[2] === "loupe-size") return { code: 0, stdout: `1700002200\t${bigPng.length}\t1700001000\n`, stderr: "" };
      if (args[2] === "loupe-dd") {
        ddReads++;
        const s = Number(args[4]);
        return { code: 0, stdout: Buffer.from(bigPng.slice(s * CHUNK_BYTES, (s + 1) * CHUNK_BYTES)).toString("base64"), stderr: "" };
      }
      throw new Error("unexpected exec");
    });
    const first = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.png", machine: "vps/f", previewOnly: true },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
    );
    assert.equal(first.cacheFile, cacheFile);
    assert.equal(ddReads, 2);

    let indexWrites = 0;
    const origWtf = fs.writeTextFile;
    fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };

    now += 5_000;
    const plain = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.png", machine: "vps/f", previewOnly: true, force: false },
      deps,
    );
    assert.equal(plain.cacheFile, cacheFile);
    assert.equal(indexWrites, 0, "remote >4 MiB dest force:false keeps throttled fast-hit");
    assert.equal(ddReads, 2);

    now += 5_000;
    const forced = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.png", machine: "vps/f", previewOnly: true, force: true },
      deps,
    );
    assert.equal(forced.cacheFile, cacheFile);
    assert.equal(ddReads, 2, "remote >4 MiB dest force:true reuses validated copy without re-pulling chunks");
    assert.equal(indexWrites, 1, "remote >4 MiB dest force:true bypasses fast-hit and re-commits index");
    assert.equal(forced.cachedAt, now, "remote >4 MiB dest force:true refreshes cachedAt");
  }

  // 3) Remote >4 MiB chunked destAlt (.gif-named MP4)
  {
    const padLen = CHUNK_BYTES + 64 - MP4.length - 8;
    const freeHead = Buffer.alloc(8);
    freeHead.writeUInt32BE(8 + padLen);
    freeHead.write("free", 4, 4, "ascii");
    const bigMp4 = new Uint8Array(Buffer.concat([Buffer.from(MP4), freeHead, Buffer.alloc(padLen)]));
    const altName = makeCacheFileName({ kind: "file", machine: "vps/f", pathOrUrl: "/srv/big.gif", mtimeSec: 1700002300, size: bigMp4.length, formatExt: "mp4" });
    const { fs } = memFs();
    let ddReads = 0;
    const exec = execStub(fs, async (_cmd, args) => {
      if (args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
      if (args[2] === "loupe-size") return { code: 0, stdout: `1700002300\t${bigMp4.length}\t1700001000\n`, stderr: "" };
      if (args[2] === "loupe-dd") {
        ddReads++;
        const s = Number(args[4]);
        return { code: 0, stdout: Buffer.from(bigMp4.slice(s * CHUNK_BYTES, (s + 1) * CHUNK_BYTES)).toString("base64"), stderr: "" };
      }
      throw new Error("unexpected exec");
    });
    const first = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.gif", machine: "vps/f", previewOnly: true },
      { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
    );
    assert.equal(first.cacheFile, altName);
    assert.equal(ddReads, 2);

    let indexWrites = 0;
    const origWtf = fs.writeTextFile;
    fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };
    const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };

    now += 5_000;
    const plain = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.gif", machine: "vps/f", previewOnly: true, force: false },
      deps,
    );
    assert.equal(plain.cacheFile, altName);
    assert.equal(indexWrites, 0, "remote >4 MiB destAlt force:false keeps throttled fast-hit");
    assert.equal(ddReads, 2);

    now += 5_000;
    const forced = await mod.cacheImageSource(
      { kind: "file", pathOrUrl: "/srv/big.gif", machine: "vps/f", previewOnly: true, force: true },
      deps,
    );
    assert.equal(forced.cacheFile, altName);
    assert.equal(ddReads, 2, "remote >4 MiB destAlt force:true reuses validated alternate copy");
    assert.equal(indexWrites, 1, "remote >4 MiB destAlt force:true bypasses fast-hit and re-commits index");
    assert.equal(forced.cachedAt, now, "remote >4 MiB destAlt force:true refreshes cachedAt");
  }
});

test("persist and sanitize program metadata in index.json; reject unsafe icon paths", async () => {
  const { cacheImageSource } = await loadCache();
  const { fs, store } = memFs({ "/tmp/prog1.png": PNG, "/tmp/prog2.png": PNG });
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700000100\t${PNG.length}\t1700000050\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });

  const validProg = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  const r1 = await cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/prog1.png", machine: null, terminal: "t11", program: validProg },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(r1.program)), validProg);
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.deepEqual(idx.entries[0].program, validProg);

  const evilProg = { key: "evil", name: "Evil", icon: "../../etc/passwd.svg", tint: true };
  const r2 = await cacheImageSource(
    { kind: "file", pathOrUrl: "/tmp/prog2.png", machine: null, terminal: "t12", program: evilProg },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(r2.program.icon, null, "traversal icon path rejected");
  assert.equal(r2.program.key, "evil");
});

test("real subprocess & disk: 0-byte and 24-byte truncated cached copies self-heal even when index.json matches tryFastCacheHit", async () => {
  const { execFile } = await import("node:child_process");
  const { cacheImageSource } = await loadCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lp-trunc-real-"));
  try {
    const src = path.join(root, "real-plot.png");
    fs.writeFileSync(src, PNG);
    const runProc = (cmd, args) => new Promise((resolve) => {
      execFile(cmd, args, { encoding: "utf8" }, (err, stdout = "", stderr = "") => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr });
      });
    });
    const realFs = {
      mkdir: (p, o) => fs.promises.mkdir(p, o),
      exists: async (p) => { try { await fs.promises.access(p); return true; } catch (_) { return false; } },
      readFile: (p, enc) => fs.promises.readFile(p, enc),
      writeFile: (p, c) => fs.promises.writeFile(p, c),
      unlink: (p) => fs.promises.unlink(p),
      readdir: (p) => fs.promises.readdir(p),
    };
    const writeTextFile = async (p, text, expected) => {
      let cur = null;
      try { cur = await fs.promises.readFile(p, "utf8"); } catch (_) { cur = null; }
      if (cur !== expected) throw new Error("stale snapshot");
      await fs.promises.writeFile(p, text, "utf8");
      return null;
    };
    const deps = {
      exec: runProc,
      fs: realFs,
      appHomeDir: root + (process.platform === "win32" ? "\\" : "/"),
      platform: process.platform === "win32" ? "windows" : "linux",
      writeTextFile,
    };
    const first = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, deps);
    const cachedDiskPath = path.join(root, "data", "loupe", first.cacheFile);
    assert.equal(fs.readFileSync(cachedDiskPath).length, PNG.length);

    // Truncate cached copy on disk to 0B and 24B while index.json still claims full 26B + dimensions.
    for (const badBytes of [new Uint8Array(0), PNG.slice(0, 24)]) {
      fs.writeFileSync(cachedDiskPath, badBytes);
      assert.equal(fs.statSync(cachedDiskPath).size, badBytes.length);
      const healed = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null, previewOnly: true }, deps);
      assert.equal(healed.bytes, PNG.length);
      assert.equal(Buffer.compare(fs.readFileSync(cachedDiskPath), Buffer.from(PNG)), 0, `repaired ${badBytes.length}B truncated cache file`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("weakAttribution preserves index.json creator, strong attribution upgrades icon within 60s, and fast-hit checks deadline", async () => {
  let now = 1_700_050_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const { cacheImageSource, sanitizeProgram, CHUNK_BYTES, makeCacheFileName } = (await loadModule("cache.js", ctx, {})).namespace;

  assert.equal(sanitizeProgram({ key: "  ", icon: "./bad.svg" }), null);
  assert.equal(sanitizeProgram({ key: "x", icon: "icons//bad.svg" }).icon, null);
  assert.equal(sanitizeProgram({ key: "x", icon: "icons\\bad.svg" }).icon, null);

  const { fs: mfs, store } = memFs({ "/work/owned.png": PNG });
  const exec = execStub(mfs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1700000100\t${PNG.length}\t1700000050\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
  const deps = { exec, fs: mfs, appHomeDir: APP, writeTextFile: mfs.writeTextFile };

  // 1) Initial strong commit without icon, then icon upgrade within 60s
  await cacheImageSource({ kind: "file", pathOrUrl: "/work/owned.png", terminal: "t-orig", program: { key: "antigravity", name: "Antigravity" } }, deps);
  now += 2_000;
  const upgraded = await cacheImageSource({
    kind: "file", pathOrUrl: "/work/owned.png", terminal: "t-orig",
    program: { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg" },
  }, deps);
  assert.equal(upgraded.program.icon, "icons/antigravity.svg");

  // 2) Weak CWD guess (both within 60s fast-hit and past 60s commitIndex) never overwrites t-orig / Antigravity
  now += 2_000;
  const weakFast = await cacheImageSource({
    kind: "file", pathOrUrl: "/work/owned.png", previewOnly: true, weakAttribution: true,
    terminal: "t-cwd", program: { key: "shell", name: "zsh", icon: "icons/shell.svg", tint: true },
  }, deps);
  assert.equal(weakFast.terminal, "t-orig");
  assert.equal(weakFast.program.key, "antigravity");
  now += 70_000;
  await cacheImageSource({
    kind: "file", pathOrUrl: "/work/owned.png", previewOnly: true, weakAttribution: true,
    terminal: "t-cwd", program: { key: "shell", name: "zsh", icon: "icons/shell.svg", tint: true },
  }, deps);
  const saved = JSON.parse(store.get(`${APP}/data/loupe/index.json`)).entries[0];
  assert.equal(saved.terminal, "t-orig");
  assert.equal(saved.program.key, "antigravity");

  // 3) Fast-hit early return enforces expired deadline
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: "/work/owned.png", previewOnly: true }, deps, now - 1),
    /image transfer budget exhausted/,
  );

  // 4) Remote chunked cache self-heals 24B truncation even when index.json has full tryFastCacheHit metadata
  const big = new Uint8Array(CHUNK_BYTES + 64); big.set(PNG, 0);
  const rName = makeCacheFileName({ kind: "file", machine: "vps/r", pathOrUrl: "/srv/big.png", mtimeSec: 1000, size: big.length });
  const rDest = `${APP}/data/loupe/${rName}`;
  const rMem = memFs({
    [rDest]: PNG.slice(0, 24),
    [`${APP}/data/loupe/index.json`]: JSON.stringify({
      entries: [{ cacheFile: rName, original: "/srv/big.png", machine: "vps/r", bytes: big.length, mtimeSec: 1000, width: 3, height: 5, format: "png", lastAccessedAt: now }],
    }),
  });
  let ddReads = 0;
  const rExec = execStub(rMem.fs, async (_c, args) => {
    if (args[2] === "loupe-remote") return { code: 4, stdout: "", stderr: "" };
    if (args[2] === "loupe-size") return { code: 0, stdout: `1000\t${big.length}\n`, stderr: "" };
    if (args[2] === "loupe-dd") {
      ddReads++;
      const s = Number(args[4]);
      return { code: 0, stdout: Buffer.from(big.slice(s * CHUNK_BYTES, (s + 1) * CHUNK_BYTES)).toString("base64"), stderr: "" };
    }
    throw new Error("unexpected");
  });
  await cacheImageSource({ kind: "file", pathOrUrl: "/srv/big.png", machine: "vps/r", previewOnly: true },
    { exec: rExec, fs: rMem.fs, appHomeDir: APP, writeTextFile: rMem.fs.writeTextFile });
  assert.equal(ddReads, 2, "truncated remote chunk cache re-pulled despite matching index.json");
  assert.equal(rMem.store.get(rDest).length, big.length);
});

test("remote <=4 MiB #hit probe skips transfer on cache hit, honors force:true, and falls back when corrupt", async () => {
  let now = 1_700_070_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const { cacheImageSource, makeCacheFileName } = mod;
  const { fs, store } = memFs();
  const b64 = Buffer.from(PNG).toString("base64");
  const cacheFile = makeCacheFileName({ kind: "file", machine: "vps/s", pathOrUrl: "/srv/small.png", mtimeSec: 1700003000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const seenProbeArgs = [];
  let transfers = 0;

  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-remote") {
      seenProbeArgs.push(Array.from(args));
      if (args.length >= 6 && args[5] === "1700003000" && args[6] === String(PNG.length)) {
        return { code: 0, stdout: `1700003000\t${PNG.length}\t1700001000\n#hit\n`, stderr: "" };
      }
      transfers++;
      return { code: 0, stdout: `1700003000\t${PNG.length}\t1700001000\n${b64}`, stderr: "" };
    }
    throw new Error("unexpected exec " + cmd);
  });

  // 1) Cold miss: sends 5-arg probe and receives base64.
  const first = await cacheImageSource(
    { kind: "file", pathOrUrl: "/srv/small.png", machine: "vps/s", previewOnly: true },
    { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile },
  );
  assert.equal(first.cacheFile, cacheFile);
  assert.equal(transfers, 1);
  assert.equal(seenProbeArgs[0].length, 5);

  let destReads = 0;
  let indexWrites = 0;
  const origRead = fs.readFile;
  const origWtf = fs.writeTextFile;
  fs.readFile = async (p, ...rest) => { if (p === dest) destReads++; return origRead(p, ...rest); };
  fs.writeTextFile = async (p, text, expected) => { indexWrites++; return origWtf(p, text, expected); };
  const deps = { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile };

  // 2) Warm hit (force: false): receives #hit, zero base64 transfer, zero dest read, zero index rewrite.
  now += 5_000;
  const second = await cacheImageSource(
    { kind: "file", pathOrUrl: "/srv/small.png", machine: "vps/s", previewOnly: true },
    deps,
  );
  assert.equal(second.cacheFile, cacheFile);
  assert.equal(seenProbeArgs[1][5], "1700003000");
  assert.equal(seenProbeArgs[1][6], String(PNG.length));
  assert.equal(transfers, 1);
  assert.equal(destReads, 0);
  assert.equal(indexWrites, 0);

  // 3) Forced refresh: receives #hit, re-validates local bytes & rewrites index, still zero base64 transfer.
  now += 5_000;
  const forced = await cacheImageSource(
    { kind: "file", pathOrUrl: "/srv/small.png", machine: "vps/s", previewOnly: true, force: true },
    deps,
  );
  assert.equal(forced.cacheFile, cacheFile);
  assert.equal(transfers, 1);
  assert.ok(destReads >= 1);
  assert.equal(indexWrites, 1);
  assert.equal(forced.cachedAt, now);

  // 4) Locally corrupted file during #hit falls back to full remote transfer and repairs it.
  store.set(dest, new Uint8Array([1, 2, 3]));
  now += 5_000;
  const repaired = await cacheImageSource(
    { kind: "file", pathOrUrl: "/srv/small.png", machine: "vps/s", previewOnly: true, force: true },
    deps,
  );
  assert.equal(repaired.cacheFile, cacheFile);
  assert.equal(transfers, 2);
  assert.equal(store.get(dest).length, PNG.length);
});

test("local destAlt fast-hits with zero dest reads when STAT_SCRIPT #cached matches size", async () => {
  let now = 1_700_075_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const { cacheImageSource, makeCacheFileName } = mod;
  const { fs, store } = memFs();
  const altName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "/tmp/altfast.gif", mtimeSec: 1700004000, size: MP4.length, formatExt: "mp4" });
  const altDest = `${APP}/data/loupe/${altName}`;
  let copies = 0;
  let lastStatArgs = null;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") {
      lastStatArgs = Array.from(args);
      return { code: 0, stdout: `1700004000\t${MP4.length}\t1700001000\n` + (store.has(altDest) ? `#cached\n${altName}\t${MP4.length}\n` : ""), stderr: "" };
    }
    if (cmd === "sh" && args[2] === "loupe-copy") { copies++; store.set(args[4], MP4); return { code: 0, stdout: `${MP4.length}\n`, stderr: "" }; }
    throw new Error("unexpected exec " + cmd);
  });
  await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/altfast.gif", machine: null, previewOnly: true }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(copies, 1);
  assert.equal(lastStatArgs[7], "-altfast.mp4", "STAT_SCRIPT receives optional alt .mp4 suffix in $5");

  let destReads = 0;
  const origRead = fs.readFile;
  fs.readFile = async (p, ...rest) => { if (p === altDest) destReads++; return origRead(p, ...rest); };
  now += 5_000;
  const hit = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/altfast.gif", machine: null, previewOnly: true }, { exec, fs, appHomeDir: APP, writeTextFile: fs.writeTextFile });
  assert.equal(hit.cacheFile, altName);
  assert.equal(hit.format, "mp4");
  assert.equal(copies, 1);
  assert.equal(destReads, 0, "destAlt fast-hit skips full file read when #cached size matches");
});

test("macOS local STAT_SCRIPT_MACOS runs single-shot BSD stat and handles empty cache dir", async () => {
  const isDarwin = process.platform === "darwin";
  let capturedArgs = null;
  let firstStatStdout = "";
  let src = "/tmp/pic.png";
  let root = null;
  let cdir = null;
  let nodeFs = null;
  let nodePath = null;
  let execFileSync = null;
  if (isDarwin) {
    ({ execFileSync } = await import("node:child_process"));
    const os = await import("node:os");
    nodePath = await import("node:path");
    nodeFs = await import("node:fs");
    root = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "loupe-macstat-"));
    src = nodePath.join(root, "pic.png");
    cdir = nodePath.join(root, "cache");
    nodeFs.writeFileSync(src, PNG);
    nodeFs.mkdirSync(cdir);
  }
  try {
    const { cacheImageSource } = await loadCache();
    const mem = memFs({ [src]: PNG });
    const exec = execStub(mem.fs, async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-stat") {
        capturedArgs = Array.from(args);
        if (isDarwin) {
          firstStatStdout = execFileSync("sh", [args[0], args[1], args[2], src, args[4], cdir, args[6], args[7]], { encoding: "utf8" });
          return { code: 0, stdout: firstStatStdout, stderr: "" };
        }
        firstStatStdout = `1700001000\t${PNG.length}\t1700000500\n#cached\n`;
        return { code: 0, stdout: firstStatStdout, stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-copy") {
        mem.store.set(args[4], PNG);
        return { code: 0, stdout: `${PNG.length}\n`, stderr: "" };
      }
      throw new Error("unexpected " + cmd);
    });
    const res = await cacheImageSource(
      { kind: "file", pathOrUrl: src, machine: null, previewOnly: true },
      { exec, fs: mem.fs, appHomeDir: APP, platform: "macos", writeTextFile: mem.fs.writeTextFile },
    );
    assert.equal(res.bytes, PNG.length);
    assert.ok(capturedArgs[1].includes('stat -f "%m %z %B"'), "macOS uses single-shot BSD stat -f");
    assert.ok(!capturedArgs[1].includes("stat -c"), "macOS avoids failing GNU stat -c");
    assert.ok(!capturedArgs[1].includes("wc -c"), "macOS avoids redundant wc -c");
    assert.equal(capturedArgs[7], "-pic.mp4", "macOS stat script receives optional alt .mp4 suffix in $5");
    assert.ok(capturedArgs[1].trimEnd().endsWith("exit 0"), "macOS stat script exits 0 cleanly");
    if (isDarwin) {
      assert.ok(firstStatStdout.endsWith("#cached\n"), "empty cache dir emits #cached with no unmatched glob entry");
      nodeFs.writeFileSync(nodePath.join(cdir, res.cacheFile), PNG);
      const hitStdout = execFileSync(
        "sh",
        [capturedArgs[0], capturedArgs[1], capturedArgs[2], src, capturedArgs[4], cdir, capturedArgs[6], capturedArgs[7]],
        { encoding: "utf8" },
      );
      assert.ok(hitStdout.includes(`${res.cacheFile}\t${PNG.length}\n`), "BSD stat -f %z reports matching cached file size");
    }
  } finally {
    if (root) nodeFs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows local stageLocalWindows hits cache in one stat call, honors force:true, and re-copies on change", async () => {
  let now = 1_700_080_000_000;
  const ctx = makeContext({ Date: { now: () => now } });
  const mod = (await loadModule("cache.js", ctx, {})).namespace;
  const { cacheImageSource, makeCacheFileName } = mod;
  const { fs, store } = memFs();
  let curMtime = 1000;
  let statCalls = 0;
  let allocCalls = 0;
  let copyCalls = 0;
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: "C:/pics/win.png", mtimeSec: 1000, size: PNG.length });
  const dest = `${APP}/data/loupe/${cacheFile}`;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "powershell.exe") {
      const text = String(args[3]);
      if (text.includes("$cs=if($cf.Exists)")) {
        statCalls++;
        const candMatch = text.match(/\$c='([^']+)'/);
        const cand = candMatch ? candMatch[1] : "";
        const cs = store.has(`${APP}/data/loupe/${cand}`) ? store.get(`${APP}/data/loupe/${cand}`).length : -1;
        return { code: 0, stdout: `${curMtime}\t${PNG.length}\t900\t${cand}\t${cs}\n` };
      }
      if (text.includes("CreateNew")) {
        allocCalls++;
        const allocTmp = text.match(/\$t='([^']+)'/);
        store.set(`${APP}/data/loupe/${allocTmp[1]}`, new Uint8Array(0));
        return { code: 0, stdout: "OK" };
      }
      if (text.includes("[IO.FileInfo]") && text.includes("ERR:")) {
        copyCalls++;
        const b64s = [...text.matchAll(/FromBase64String\('([^']+)'\)/g)].map((m) => m[1]);
        store.set(Buffer.from(b64s[1], "base64").toString(), PNG);
        return { code: 0, stdout: `${curMtime}\t${PNG.length}\t900\n` };
      }
    }
    throw new Error("unexpected " + cmd);
  });

  // Cold miss: 0 stat calls, 1 alloc, 1 copy.
  await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/win.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile });
  assert.deepEqual([statCalls, allocCalls, copyCalls], [0, 1, 1]);

  let destReads = 0;
  const origRead = fs.readFile;
  fs.readFile = async (p, ...rest) => { if (p === dest) destReads++; return origRead(p, ...rest); };

  // Warm hit (force: false): 1 stat call, 0 alloc, 0 copy, 0 destRead.
  now += 5_000;
  const hit = await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/win.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile });
  assert.equal(hit.cacheFile, cacheFile);
  assert.deepEqual([statCalls, allocCalls, copyCalls, destReads], [1, 1, 1, 0]);

  // Forced refresh: 1 stat call, re-validates locally, still 0 alloc/copy.
  now += 5_000;
  const forced = await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/win.png", machine: null, previewOnly: true, force: true },
    { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile });
  assert.equal(forced.cacheFile, cacheFile);
  assert.deepEqual([statCalls, allocCalls, copyCalls], [2, 1, 1]);
  assert.ok(destReads >= 1);

  // Changed mtime: falls through to alloc + copy.
  curMtime = 2000;
  now += 5_000;
  await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/win.png", machine: null, previewOnly: true },
    { exec, fs, appHomeDir: APP, platform: "windows", writeTextFile: fs.writeTextFile });
  assert.deepEqual([statCalls, allocCalls, copyCalls], [3, 2, 2]);
});



