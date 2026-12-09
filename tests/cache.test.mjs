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
  await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/plot.png", machine: null }, { exec, fs, appHomeDir: APP });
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
  const item = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/plot.png", machine: null }, { exec, fs, appHomeDir: APP });
  assert.equal(item.format, "png");
  assert.equal(item.width, 3);
  assert.equal(item.relPath, `data/loupe/${item.cacheFile}`);
  assert.ok(exec.calls.some((c) => c.cmd === "sh" && c.args[2] === "loupe-copy"), "bounded head -c copy used");
  assert.ok(store.has(`${APP}/data/loupe/${item.cacheFile}`));
  assert.equal(await deleteCachedEntry("../../escape.png", { exec, fs, appHomeDir: APP }), false);
  assert.equal(await deleteCachedEntry(item.cacheFile, { exec, fs, appHomeDir: APP }), true);
  assert.ok(store.has("/tmp/plot.png"), "original untouched");
  assert.equal(await clearAllCache({ exec, fs, appHomeDir: APP }), 0);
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
  const small = await cacheImageSource({ kind: "file", pathOrUrl: "/remote/a.png", machine: "vps/t7" }, { exec: smallExec, fs, appHomeDir: APP });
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
  const large = await cacheImageSource({ kind: "file", pathOrUrl: "/remote/big.png", machine: "vps/t7" }, { exec: bigExec, fs: fs2, appHomeDir: APP });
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
  const item = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/c.png?sig=1" }, { exec, fs, appHomeDir: APP });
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
    cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/missing.png" }, { exec: htmlExec, fs: fs2, appHomeDir: APP }),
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
  const local = await cacheImageSource({ kind: "file", pathOrUrl: "C:/pics/plot.png", machine: null }, { exec, fs, appHomeDir: APP, platform: "windows" });
  assert.equal(local.width, 3);
  assert.equal(local.mtimeSec, 1000, "cache key uses SOURCE mtime, not Date.now() (#3)");
  assert.ok(stageDest && stageDest.startsWith(`${APP}/data/loupe/`), "Windows copy targeted the absolute cache path (not a bare basename)");
  assert.ok(exec.calls.filter((c) => c.cmd === "powershell.exe").length >= 2, "both alloc and stage used PowerShell with the absolute path");
  assert.ok(exec.calls.some((c) => c.cmd === "powershell.exe" && c.args[1] === "-NonInteractive"), "PowerShell used for local Windows copy");
  assert.ok(!exec.calls.some((c) => c.cmd === "sh"), "POSIX sh never used on the Windows client");
  const { fs: fs2, store: store2 } = memFs();
  const exec2 = execStub(fs2, async (cmd, args) => {
    if (cmd === "powershell.exe") return { code: 0, stdout: "OK" };
    if (cmd === "C:\\Windows\\System32\\curl.exe") { store2.set(args[args.indexOf("-o") + 1], PNG); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  });
  const url = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/w.png" }, { exec: exec2, fs: fs2, appHomeDir: APP, platform: "windows" });
  assert.equal(url.width, 3);
  assert.ok(exec2.calls.some((c) => c.cmd === "C:\\Windows\\System32\\curl.exe"), "controlled absolute System32 curl.exe used (not bare PATH curl) (#6)");
  assert.ok(!exec2.calls.some((c) => c.cmd === "curl.exe" || c.cmd === "curl"), "no bare/PATH curl ever invoked on Windows");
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
  const removed = await clearAllCache({ exec, fs, appHomeDir: APP });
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
  const removed = await clearAllCache({ exec, fs, appHomeDir: APP });
  assert.equal(removed, 1, "only the deletable file counted");
  assert.ok(store.has(`${APP}/data/loupe/${n1}`), "failed-unlink file retained");
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.ok(idx.entries.some((e) => e.cacheFile === n1), "failed-unlink entry RETAINED in index");
  assert.ok(!idx.entries.some((e) => e.cacheFile === n2), "successfully deleted entry removed");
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
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP }, []);
  assert.ok(store.has("/tmp/outside.png"), "traversal target outside cache NOT deleted");
  const cacheDir = `${APP}/data/loupe`;
  for (const p of fs.unlinkCalls) {
    assert.equal(p.startsWith(cacheDir + "/"), true, `unlink stayed inside cache dir: ${p}`);
    assert.equal(p.indexOf(".."), -1, `no traversal in unlink path: ${p}`);
  }
  const idx = JSON.parse(store.get(`${APP}/data/loupe/index.json`));
  assert.ok(!idx.entries.some((e) => e.cacheFile === "../../outside.png"), "hostile entry filtered from index");
});

test("eviction removes OLDEST lastAccessedAt first and only decrements on successful unlink", async () => {
  const { evictIfNeeded, MAX_CACHE_FILES, makeCacheFileName } = await loadCache();
  const names = Array.from({ length: MAX_CACHE_FILES + 2 }, (_, i) =>
    makeCacheFileName({ kind: "file", machine: null, pathOrUrl: `/tmp/a${i}.png`, mtimeSec: i, size: 1 }));
  const entries = names.map((cacheFile, i) => ({ cacheFile, bytes: 1, lastAccessedAt: 1000 + i }));
  const initial = { [`${APP}/data/loupe/index.json`]: JSON.stringify({ entries }) };
  for (const n of names) initial[`${APP}/data/loupe/${n}`] = PNG;
  const { fs, store } = memFs(initial);
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP }, []);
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
  await evictIfNeeded({ exec: execStub(fs), fs, appHomeDir: APP }, []);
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
    cacheImageSource({ kind: "file", pathOrUrl: "/tmp/deadline.png", machine: null }, { exec, fs, appHomeDir: APP }, Date.now() - 1),
    /budget exhausted/,
  );
  assert.equal(calls, 0, "no exec issued once budget spent");
});

test("budget crosses deadline while reading index: no publish, old index intact, no tmp residue (#8)", async () => {
  const { cacheImageSource, makeCacheFileName } = await loadCache();
  const src = "/tmp/budget.png";
  const oldName = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: 1000, size: PNG.length });
  const idxPath = `${APP}/data/loupe/index.json`;
  const oldIndex = JSON.stringify({ entries: [{ cacheFile: oldName, bytes: PNG.length, lastAccessedAt: 1 }] });
  const { fs, store } = memFs({
    [src]: PNG,
    [idxPath]: oldIndex,
    [`${APP}/data/loupe/${oldName}`]: PNG,
  });
  const deadline = Date.now() + 1000;
  const exec = execStub(fs, async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); return { code: 0, stdout: `${PNG.length}\n` }; }
    throw new Error("unexpected exec " + cmd);
  });
  const origRead = fs.readFile;
  let crossed = false;
  fs.readFile = async (p, enc) => {
    // Expire the budget exactly when commitIndex reads index.json.
    if (p === idxPath && !crossed) { crossed = true; /* advance past deadline */ while (Date.now() < deadline) {} }
    return origRead(p, enc);
  };
  await assert.rejects(
    cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP }, deadline),
    /budget exhausted/,
  );
  assert.equal(crossed, true, "the clock crossed the deadline at the publish boundary");
  assert.equal(store.get(idxPath), oldIndex, "old index.json untouched — no new entry published");
  const leftovers = [...store.keys()].filter((k) => k.startsWith(`${APP}/data/loupe/.tmp-loupe-`));
  assert.equal(leftovers.length, 0, "staged temp cleaned up even though the queue aborted");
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
  const item = await cacheImageSource({ kind: "file", pathOrUrl: "/tmp/camera.jpg", machine: null }, { exec, fs, appHomeDir: APP });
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
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP });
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
  const item = await cacheImageSource({ kind: "file", pathOrUrl: src, machine: null }, { exec, fs, appHomeDir: APP });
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
    cacheImageSource({ kind: "file", pathOrUrl: "/remote/mismatch.png", machine: "vps/t7" }, { exec, fs, appHomeDir: APP }),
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
    cacheImageSource({ kind: "file", pathOrUrl: "/remote/short.png", machine: "vps/t7" }, { exec, fs, appHomeDir: APP }),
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
      { exec, fs, appHomeDir: APP }, deadline),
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
  const a = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/same.png" }, { exec, fs, appHomeDir: APP });
  payload = second;
  const b = await cacheImageSource({ kind: "url", pathOrUrl: "https://x.test/same.png" }, { exec, fs, appHomeDir: APP });
  assert.notEqual(a.cacheFile, b.cacheFile, "same URL with different content yields a fresh cache key");
  assert.match(a.cacheFile, /^[0-9a-f]{12}-same\.png$/, "clean single extension");
});

test("reapStaleTmp: exact generated names by embedded timestamp; prefix-sharing user file kept (#7)", async () => {
  const { reapStaleTmp } = await loadCache();
  const old = `.tmp-loupe-${Date.now() - 10 * 60 * 1000}-a1b2c3d4`;
  const fresh = `.tmp-loupe-${Date.now()}-f1e2d3c4`;
  const userFile = `.tmp-loupe-my-note.txt`; // shares prefix but not the generated shape
  const keep = ["abcdef123456-real.png", "index.json", "notes.txt", "plot.png.bak", fresh, userFile];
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
  const realFs = {
    mkdir: (p, o) => fs.promises.mkdir(p, o),
    exists: async (p) => { try { await fs.promises.access(p); return true; } catch (_) { return false; } },
    readFile: (p, enc) => fs.promises.readFile(p, enc),
    writeFile: (p, c) => fs.promises.writeFile(p, c),
    unlink: (p) => fs.promises.unlink(p),
    readdir: (p) => fs.promises.readdir(p),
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
      { exec: realExec, fs: realFs, appHomeDir: appHome },
    )));
  await pending;
  const idx = JSON.parse(fs.readFileSync(path.join(cacheDir, "index.json"), "utf8"));
  assert.equal(idx.entries.length, 8, "all 8 concurrent writes present — no lost update");
  const residue = fs.readdirSync(cacheDir).filter((f) => f.startsWith(".tmp-loupe-") || f.startsWith("tmp-loupe-idx-"));
  assert.equal(residue.length, 0, "no `.tmp-loupe-*` / `tmp-loupe-idx-*` residue after 8 writers");
  fs.rmSync(root, { recursive: true, force: true });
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
  const a = cacheImageSource({ kind: "file", pathOrUrl: "/work/a.png" }, { exec, fs, appHomeDir: APP });
  for (let i = 0; i < 500 && !aTmp; i++) await new Promise((r) => setImmediate(r));
  assert.ok(aTmp && store.has(aTmp), "A allocated a private tmp and is mid-flight");
  const b = await cacheImageSource({ kind: "file", pathOrUrl: "/work/b.png" }, { exec, fs, appHomeDir: APP });
  assert.ok(store.has(aTmp), "the concurrent call must not reap A's live tmp");
  releaseA();
  const aRes = await a;
  assert.match(aRes.cacheFile, /^[0-9a-f]{12}-a\.png$/);
  assert.ok(store.has(`${APP}/data/loupe/${aRes.cacheFile}`), "A published its copy");
  assert.match(b.cacheFile, /^[0-9a-f]{12}-b\.png$/);
});
