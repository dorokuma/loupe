import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { makeContext, loadModule } from "./harness.mjs";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 5, 8, 2]);
const PNG_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 9, 0, 0, 0, 7, 8, 2]);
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

test("GIF regression: oversized animation never reaches image; stable IDs survive redraw and change with media", async () => {
  const limit = 16 * 1024 * 1024;
  const item = { format: "gif", width: 3, height: 5, bytes: limit + 1, cacheFile: "0123456789ab-a.gif", relPath: "data/loupe/0123456789ab-a.gif", pathOrUrl: "/tmp/a.gif" };
  let p = { mode: "window", item };
  const log = [], images = [];
  const herdr = herdrMock({ checking: () => true, props: () => p });
  const mocks = { herdr, "fs/promises": fsMock().fs, ...gpui(log) };
  mocks["gpui-kit"].image = (path) => { images.push(path); return makeEl(log); };
  const main = (await loadModule("main.js", makeContext(), mocks, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {} };
  const win = new main.default(); win.init({}, cx);
  win.render();
  assert.equal(images.filter((path) => path === item.relPath).length, 0, "oversized window GIF is not decoded");
  item.bytes = limit;
  win.render(); win.windowMode.zoomBy(1.25); win.render();
  assert.equal(images.filter((path) => path === item.relPath).length, 2);
  assert.equal(log.filter(([name, value]) => name === "id" && value === "lp-win-img:" + item.cacheFile).length, 2);
  win.windowMode.item = { ...item, cacheFile: "abcdef012345-b.gif", relPath: "data/loupe/abcdef012345-b.gif" };
  win.render();
  assert.ok(log.some(([name, value]) => name === "id" && value === "lp-win-img:abcdef012345-b.gif"));
  p = {};
  const panel = new main.default(); panel.init({}, cx);
  panel.panelMode.items = [item]; panel.panelMode.preview = { ...item, bytes: limit + 1 };
  images.length = 0; panel.render();
  assert.equal(images.filter((path) => path === item.relPath).length, 0, "oversized panel GIF is not decoded");
  panel.panelMode.preview.bytes = limit; panel.render(); panel.render();
  assert.equal(images.filter((path) => path === item.relPath).length, 2);
  assert.equal(log.filter(([name, value]) => name === "id" && value === "lp-pv-img:" + item.cacheFile).length, 2);
});

test("GIF motion hint: floating window shows it for GIFs only, never for PNG or an oversized GIF", async () => {
  const limit = 16 * 1024 * 1024;
  const gif = { format: "gif", width: 3, height: 5, bytes: 100, cacheFile: "0123456789ab-a.gif", relPath: "data/loupe/0123456789ab-a.gif", pathOrUrl: "/tmp/a.gif" };
  const png = { ...gif, format: "png", cacheFile: "0123456789ab-a.png", relPath: "data/loupe/0123456789ab-a.png", pathOrUrl: "/tmp/a.png" };
  const log = [];
  const herdr = herdrMock({ checking: () => true, props: () => ({ mode: "window", item: gif }) });
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui(log) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {} };
  const win = new main.default(); win.init({}, cx);
  const hints = () => log.filter(([name, value]) => name === "id" && value === "lp-gif-hint").length;
  win.render();
  assert.equal(hints(), 1, "GIF window renders the motion hint");
  assert.ok(log.some(([name, text]) => name === "child" && text === "GIF not animating? Turn on system animations, then restart Herdr."), "hint text is rendered");
  win.windowMode.item = png; log.length = 0;
  win.render();
  assert.equal(hints(), 0, "PNG window has no motion hint");
  win.windowMode.item = { ...gif, bytes: limit + 1 }; log.length = 0;
  win.render();
  assert.equal(hints(), 0, "oversized GIF shows the limit card, not the motion hint");
});

test("MP4 UI and external launch: honest cards, local-only safe argv, OS failures, history and keyboard routing", async () => {
  const mp4 = MP4;
  const setup = async ({ platform = "linux", mode = "window", result = { code: 0 }, app = platform === "windows" ? "C:/Users/Me/cache ' $ space" : "/tmp/cache ' $(touch sentinel) space", source = { kind: "file", pathOrUrl: "/work/movie.mp4" } } = {}) => {
    const item = { ...source, format: "mp4", width: 0, height: 0, bytes: mp4.length, cacheFile: "0123456789ab-movie.mp4", relPath: "data/loupe/0123456789ab-movie.mp4" };
    const { store, fs } = fsMock();
    store.set(app + "/" + item.relPath, mp4);
    store.set(app + "/data/loupe/index.json", JSON.stringify({ entries: [{ ...item, original: source.pathOrUrl, previewOnly: true }] }));
    const read = fs.readFile; fs.exists = async (path) => store.has(path.replace(/\\/g, "/")); fs.readFile = (path, ...args) => read(path.replace(/\\/g, "/"), ...args);
    let check = true;
    const log = [], images = [], launches = [], tasks = [];
    const herdr = herdrMock({ checking: () => check, props: () => mode === "window" ? { mode, item } : {}, appHome: () => app, window: () => ({ visible: true, platform }), exec: async (...args) => { launches.push(args); return result; } }, store);
    const mocks = { herdr, "fs/promises": fs, ...gpui(log) }; mocks["gpui-kit"].image = (path) => { images.push(path); return makeEl(log); };
    const main = (await loadModule("main.js", makeContext(), mocks, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, spawn(fn) { tasks.push(fn(cx)); } };
    const inst = new main.default(); inst.init({}, cx);
    if (inst.panelMode) { inst.panelMode.items = [item]; inst.panelMode.preview = item; inst.panelMode.previewFor = inst.panelMode.previewKey(item); }
    check = false;
    return { inst, item, herdr, log, images, launches, tasks, cx, store, app };
  };
  for (const platform of ["linux", "macos", "windows"]) {
    const s = await setup({ platform }); s.inst.render();
    assert.equal(s.images.filter((path) => path.endsWith(".mp4")).length, 0);
    assert.ok(s.log.some(([name, text]) => name === "child" && text === "MP4 Video · External player"));
    assert.ok(!s.log.some(([name, id]) => name === "id" && ["lp-minus", "lp-fit", "lp-one", "lp-plus"].includes(id)));
    s.inst.windowMode.openExternalCurrent(s.cx); s.inst.windowMode.openExternalCurrent(s.cx);
    await Promise.all(s.tasks);
    assert.equal(s.launches.length, 1, "repeated open is merged");
    const [cmd, args, opts] = s.launches[0]; assert.equal(opts.on, undefined, "external launch is always on this client");
    const absolute = s.app + "/" + s.item.relPath;
    if (platform === "linux") { assert.equal(cmd, "sh"); assert.equal(args[3], absolute); assert.equal(args[1].includes(s.app), false); assert.ok(args[1].includes('xdg-open "$p" </dev/null >/dev/null 2>&1 &')); assert.ok(args[1].includes('[ ! -L "$p" ]') && args[1].includes("stat -c %h"), "symlink and hard-link guards run before xdg-open"); }
    else if (platform === "macos") { assert.equal(cmd, "sh"); assert.equal(args[3], absolute); assert.ok(args[1].includes('[ ! -L "$p" ]') && args[1].includes("stat -f %l") && args[1].includes('exec open -- "$p"'), "macOS launches open with a positional path behind the same guards"); }
    else { assert.equal(cmd, "powershell.exe"); const script = args[3]; assert.ok(script.includes("$ErrorActionPreference='Stop'") && script.includes("catch{") && script.includes("exit 3")); assert.ok(script.includes("ReparsePoint"), "Windows rejects ReparsePoint links"); assert.ok(script.includes("Add-Type") && script.includes("CreateFile") && script.includes("GetFileInformationByHandle") && script.includes("nNumberOfLinks") && script.includes("CloseHandle") && script.includes("0x02000000"), "Windows hard-link guard is a real Win32 P/Invoke link-count check"); assert.equal(script.split("FromBase64String").length - 1, 1, "the path crosses ONLY as one Base64 variable"); assert.equal(script.includes(s.app), false); const b64 = script.match(/FromBase64String\('([^']+)'\)/)[1]; assert.equal(Buffer.from(b64, "base64").toString("utf8"), absolute.replace(/\//g, "\\")); }
    assert.notEqual(JSON.parse(s.store.get(s.app + "/data/loupe/index.json")).entries[0].previewOnly, true);
  }
  const failures = [
    { platform: "linux", result: { code: 2 }, message: /not found/ },
    { platform: "linux", result: { code: 3 }, message: /No default external/ },
    { platform: "linux", result: { code: 4 }, message: /failed to launch/ },
    { platform: "linux", result: { code: 5 }, message: /graphical display/ },
    { platform: "linux", result: { code: 127 }, message: /xdg-utils/ },
    { platform: "macos", result: { code: 1, stderr: "No application knows how to open this file" }, message: /No default external.*macOS/ },
    { platform: "macos", result: { code: 2 }, message: /not found/ },
    { platform: "windows", result: { code: 2 }, message: /not found on disk/ },
    { platform: "windows", result: { code: 4, stderr: "MP4 cache file link check failed" }, message: /link check failed/ },
    { platform: "windows", result: { code: 6 }, message: /not a regular file/ },
    { platform: "windows", result: { code: 3, stderr: "No application is associated with the specified file" }, message: /No default external.*Windows/ },
  ];
  for (const failure of failures) {
    const s = await setup(failure); s.inst.windowMode.openExternalCurrent(s.cx); await Promise.all(s.tasks);
    assert.equal(s.launches.length, 1);
    const warnings = s.herdr.calls.filter(([name]) => name === "notify"); assert.equal(warnings.length, 1); assert.equal(warnings[0][1].level, "warning"); assert.match(warnings[0][1].body, failure.message);
  }
  for (const source of [{ kind: "file", pathOrUrl: "/remote/movie.mp4", machine: "vps/t7" }, { kind: "url", pathOrUrl: "https://x.test/movie.mp4?sig=1" }]) {
    const s = await setup({ mode: "panel", source }); s.inst.panelMode.render(s.herdr.theme());
    assert.equal(s.images.filter((path) => path.endsWith(".mp4")).length, 0);
    assert.ok(s.log.some(([name, id]) => name === "id" && id === "lp-pv-play"));
    s.inst.panelMode.onKeyDown({ key: "enter" }, s.cx); await Promise.all(s.tasks);
    assert.equal(s.launches.length, 1); assert.equal(s.launches[0][1][3], s.app + "/" + s.item.relPath);
    assert.equal(s.herdr.calls.filter(([name]) => name === "openOverlay").length, 0);
    await s.inst.panelMode.openSelected();
    const open = s.herdr.calls.find(([name]) => name === "openOverlay"); assert.ok(open); assert.equal(open[1].width, 600); assert.equal(open[1].height, 380);
  }
  const invalid = await setup({ app: "relative/path" }); invalid.inst.windowMode.openExternalCurrent(invalid.cx); await Promise.all(invalid.tasks);
  assert.equal(invalid.launches.length, 0); assert.match(invalid.herdr.calls.find(([name]) => name === "notify")[1].body, /absolute local cache path/);
  const linkStore = fsMock(); const h = herdrMock({ exec: execWithPng(linkStore.store, mp4) }, linkStore.store);
  const link = (await loadModule("link.js", makeContext(), { herdr: h, "fs/promises": linkStore.fs }, { fresh: true })).namespace;
  await link.handleLink({ link: { kind: "file", path: "/work/movie.mp4", raw: "/work/movie.mp4" }, source: { machine: null } });
  const spec = h.calls.find(([name]) => name === "openOverlay")[1]; assert.equal(spec.width, 600); assert.equal(spec.height, 380); assert.equal(spec.props.item.format, "mp4");
});

test("MP4 pending open: close/page/hide/select/host shutdown cancel slow remote launch without stale warnings", async () => {
  const mp4 = MP4;
  for (const action of ["window-close", "window-page", "panel-hide", "panel-select", "host-close"]) {
    const source = { kind: "file", pathOrUrl: "/remote/slow.mp4", machine: "vps/t7", format: "mp4" };
    const { fs, store } = fsMock();
    let release, reached; const gate = new Promise((resolve) => { release = resolve; }); const waiting = new Promise((resolve) => { reached = resolve; });
    const tasks = [], launches = [], log = [];
    const baseExec = execWithPng(store, PNG);
    let check = true;
    const herdr = herdrMock({ checking: () => check, props: () => action.startsWith("panel") ? {} : { mode: "window", item: source }, exec: async (cmd, args, opts) => {
      if (args[2] === "loupe-remote") { assert.equal(opts.on, source.machine); reached(); await gate; return { code: 0, stdout: `1000\t${mp4.length}\n` + Buffer.from(mp4).toString("base64") }; }
      if (args[2] === "loupe-open-media" || cmd === "open" || cmd === "powershell.exe") { launches.push([cmd, args]); return { code: 0 }; }
      return baseExec(cmd, args, opts);
    } }, store);
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(log) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
    const inst = new main.default(); inst.init({}, cx); check = false;
    const other = { kind: "file", pathOrUrl: "/work/next.png", machine: null };
    if (inst.panelMode) { inst.panelMode.items = [source, other]; inst.panelMode.openExternalItem(source, null, cx); inst.panelMode.openExternalItem(source, null, cx); }
    else { inst.windowMode.gallery = [source, other]; inst.windowMode.index = 0; inst.windowMode.openExternalCurrent(cx); inst.windowMode.openExternalCurrent(cx); }
    await waiting;
    assert.equal(tasks.length, 1, "duplicate open starts only one transfer");
    if (action === "window-close") inst.windowMode.close();
    else if (action === "window-page") inst.windowMode.page(1);
    else if (action === "panel-hide") inst.notePanelHidden();
    else if (action === "panel-select") inst.panelMode.select(1, cx);
    else await inst.close();
    release(); await Promise.all(tasks);
    assert.equal(launches.length, 0, action);
    assert.equal(herdr.calls.filter(([name]) => name === "notify").length, 0, "stale result does not warn");
    if (action === "window-close" || action === "host-close") assert.equal(inst.windowMode.item, null);
    if (action === "window-page") assert.equal(inst.windowMode.item.displayPath, other.pathOrUrl);
  }
});

test("MP4 pending open: refreshing the SAME item keeps the in-flight launch; paging to another item cancels it", async () => {
  const mp4 = MP4;
  for (const action of ["same-refresh", "page"]) {
    const source = { kind: "file", pathOrUrl: "/work/slow.mp4", machine: null, format: "mp4" };
    const { fs, store } = fsMock();
    let release; const gate = new Promise((r) => { release = r; });
    let holdLeft = 1; // only the FIRST stat suspends: later loads run through
    const tasks = [], launches = [];
    const exec = async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-stat") { if (holdLeft > 0) { holdLeft--; await gate; } return { code: 0, stdout: `1000\t${mp4.length}\n` }; }
      if (cmd === "sh" && args[2] === "loupe-alloc") { store.set(args[3], new Uint8Array(0)); return { code: 0, stdout: "" }; }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "" }; }
      if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], mp4); return { code: 0, stdout: String(mp4.length) }; }
      if (args[2] === "loupe-open-media") { launches.push(args); return { code: 0, stdout: "" }; }
      return { code: 1, stdout: "", stderr: "" };
    };
    let check = true;
    const herdr = herdrMock({ checking: () => check, props: () => ({ mode: "window", item: source }), exec }, store);
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default(); inst.init({}, cx); check = false;
    // popWindow/props.item state: the source is the displayed item while
    // targetKey is still null - no select() has run since the window opened.
    inst.windowMode.gallery = [source, { kind: "file", pathOrUrl: "/work/next.mp4", machine: null }];
    inst.windowMode.index = 0;
    inst.windowMode.item = source;
    assert.equal(inst.windowMode.targetKey, null, "a props.item open leaves targetKey null");
    inst.windowMode.openExternalCurrent(cx);
    for (let i = 0; i < 500 && holdLeft > 0; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(holdLeft, 0, "the external open is suspended in its stat probe");
    assert.equal(inst.windowMode.openingExternal, true);
    if (action === "same-refresh") {
      // WindowMode refresh re-selects the SAME item with preserveView.
      inst.windowMode.select(0, false, { preserveView: true });
      assert.equal(inst.windowMode.openingExternal, true, "a same-item refresh does not cancel the in-flight launch");
    } else {
      inst.windowMode.page(1);
      assert.equal(inst.windowMode.openingExternal, false, "paging to another item cancels the in-flight launch");
    }
    release(); await Promise.all(tasks);
    if (action === "same-refresh") {
      assert.equal(launches.length, 1, "the refreshed same-item open still launches");
      assert.equal(herdr.calls.filter(([name]) => name === "notify").length, 0, "no stale warning");
      assert.equal(inst.windowMode.openingExternal, false);
    } else {
      assert.equal(launches.length, 0, "the paged-away open never launches");
      assert.equal(herdr.calls.filter(([name]) => name === "notify").length, 0);
    }
  }
});

test("MP4 external launch: corrupt or truncated cache falls back to source re-cache, not a hard error", async () => {
  for (const mode of ["truncated-to-ftyp", "same-length-garbage"]) {
    const app = "/tmp/loupe-corrupt";
    const item = { kind: "file", pathOrUrl: "/work/movie.mp4", format: "mp4", width: 0, height: 0, bytes: MP4.length, cacheFile: "0123456789ab-movie.mp4", relPath: "data/loupe/0123456789ab-movie.mp4" };
    const { fs, store } = fsMock();
    // Corrupt cached copy on disk; the index still records the FULL length.
    const corrupt = mode === "truncated-to-ftyp"
      ? new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 109, 112, 52, 50]) // bare ftyp only
      : (() => { const bad = Uint8Array.from(MP4); bad[20] = 0; bad[21] = 0; bad[22] = 0xff; bad[23] = 0xff; return bad; })(); // moov size past EOF
    store.set(app + "/" + item.relPath, corrupt);
    store.set(app + "/data/loupe/index.json", JSON.stringify({ entries: [{ ...item, original: "/work/movie.mp4", previewOnly: true }] }));
    const launches = [], tasks = [];
    let check = true;
    const baseExec = execWithPng(store, MP4);
    const herdr = herdrMock({ checking: () => check, props: () => ({ mode: "window", item }), appHome: () => app, window: () => ({ visible: true, platform: "linux" }), exec: async (cmd, args, opts) => {
      if (args[2] === "loupe-open-media") { launches.push(args); return { code: 0 }; }
      return baseExec(cmd, args, opts);
    } }, store);
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default(); inst.init({}, cx); check = false;
    inst.windowMode.openExternalCurrent(cx); await Promise.all(tasks);
    assert.equal(launches.length, 1, mode + ": corrupted cache re-caches from source instead of failing");
    const launched = launches[0][3];
    assert.ok(launched.endsWith(".mp4") && !launched.includes("0123456789ab"), "launch uses the freshly generated .mp4 cache name");
    assert.deepEqual(store.get(launched), MP4, "the repaired copy holds the full valid MP4");
    assert.equal(store.has(app + "/" + item.relPath), false, "the corrupt cached copy is dropped");
  }
});

test("MP4 external launch: .gif-named MP4 source caches under .mp4 and launches externally", async () => {
  const app = "/tmp/loupe-disguise";
  const item = { kind: "file", pathOrUrl: "/work/clip.gif", format: "mp4", width: 0, height: 0, bytes: MP4.length };
  const { fs, store } = fsMock();
  store.set(app + "/data/loupe/index.json", JSON.stringify({ entries: [] }));
  const launches = [], tasks = [];
  let check = true;
  const baseExec = execWithPng(store, MP4);
  const herdr = herdrMock({ checking: () => check, props: () => ({ mode: "window", item }), appHome: () => app, window: () => ({ visible: true, platform: "linux" }), exec: async (cmd, args, opts) => {
    if (args[2] === "loupe-open-media") { launches.push(args); return { code: 0 }; }
    return baseExec(cmd, args, opts);
  } }, store);
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default(); inst.init({}, cx); check = false;
  inst.windowMode.openExternalCurrent(cx); await Promise.all(tasks);
  assert.equal(launches.length, 1, "a .gif-named MP4 source opens externally");
  const launched = launches[0][3];
  assert.ok(launched.endsWith("-clip.mp4"), "the cache copy carries the validated .mp4 extension");
  assert.deepEqual(store.get(launched), MP4);
});

test("MP4 external open: displayPath-only URL item re-caches under the 20 MiB remote cap (not the 25 MiB local cap)", async () => {
  const app = "/tmp/loupe-r2-displaypath";
  // 21 MiB "MP4": valid ftyp+moov plus one oversized free box (> 20 MiB, <= 25 MiB).
  const box = (type, data = Buffer.alloc(0)) => { const head = Buffer.alloc(8); head.writeUInt32BE(8 + data.length); head.write(type, 4, 4, "ascii"); return Buffer.concat([head, data]); };
  const ftyp = box("ftyp", Buffer.concat([Buffer.from("isom"), Buffer.alloc(4), Buffer.from("mp42")]));
  const tkhd = Buffer.alloc(84); const hdlr = Buffer.alloc(12); hdlr.write("soun", 8);
  const trak = box("trak", Buffer.concat([box("tkhd", tkhd), box("mdia", box("hdlr", hdlr))]));
  const moov = box("moov", trak);
  const size = 21 * 1024 * 1024;
  const big = new Uint8Array(Buffer.concat([ftyp, moov, box("free", Buffer.alloc(size - ftyp.length - moov.length - 8))]));
  // A floating-window URL item: cacheImageSource output shape - ONLY displayPath.
  const item = { displayPath: "https://x.test/movie.mp4", format: "mp4", width: 0, height: 0, bytes: size, cacheFile: "0123456789ab-movie.mp4", relPath: "data/loupe/0123456789ab-movie.mp4" };
  const { fs, store } = fsMock();
  store.set(app + "/" + item.relPath, big);
  store.set(app + "/data/loupe/index.json", JSON.stringify({ entries: [{ ...item, original: item.displayPath }] }));
  const launches = [], tasks = [];
  let check = true;
  const baseExec = execWithPng(store, MP4, { custom: async (cmd, args) => {
    if (cmd === "curl") { assert.equal(Number(args[args.indexOf("--max-filesize") + 1]), 20 * 1024 * 1024, "the URL route cap is 20 MiB for displayPath-only URL items"); store.set(args[args.indexOf("-o") + 1], MP4); return { code: 0 }; }
    throw new Error("unexpected " + cmd);
  } });
  const herdr = herdrMock({ checking: () => check, props: () => ({ mode: "window", item }), appHome: () => app, window: () => ({ visible: true, platform: "linux" }), exec: async (cmd, args, opts) => {
    if (args[2] === "loupe-open-media") { launches.push(args); return { code: 0 }; }
    return baseExec(cmd, args, opts);
  } }, store);
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default(); inst.init({}, cx); check = false;
  inst.windowMode.openExternalCurrent(cx); await Promise.all(tasks);
  assert.equal(launches.length, 1);
  const launched = launches[0][3];
  assert.notEqual(launched, app + "/" + item.relPath, "the over-cap cached copy is not launched as-is");
  assert.equal(store.has(app + "/" + item.relPath), false, "the 21 MiB copy is dropped as over the 20 MiB remote cap");
  assert.ok(launched.endsWith(".mp4") && !launched.includes("0123456789ab"), "launch uses the freshly downloaded .mp4 cache name");
  assert.deepEqual(store.get(launched), MP4);
});

test("WindowMode video top bar: unselected index shows dash, page index styling matches the static bar, copied accent applies", async () => {
  const item = { kind: "file", pathOrUrl: "/work/movie.mp4", format: "mp4", width: 0, height: 0, bytes: MP4.length };
  const log = [];
  const herdr = herdrMock({ props: () => ({ mode: "window", item }) });
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui(log) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn() {} };
  const inst = new main.default(); inst.init({}, cx);
  inst.windowMode.gallery = [item, { ...item, pathOrUrl: "/work/second.mp4" }];
  inst.windowMode.index = -1;
  inst.render();
  const idx = log.findIndex(([m, v]) => m === "id" && v === "lp-page-index");
  assert.ok(idx >= 0, "video bar shows the page index control for a gallery");
  assert.deepEqual(log.slice(idx + 1, idx + 5), [["text_size", 11], ["text_color", "#888"], ["flex_none"], ["child", "-/2"]],
    "index -1 renders the dash with dim + flex_none like the static bar");
  inst.windowMode.index = 0;
  log.length = 0;
  inst.render();
  const idx2 = log.findIndex(([m, v]) => m === "id" && v === "lp-page-index");
  assert.equal(log[idx2 + 4][1], "1/2");
  // Copied accent on the video bar copy button, same as the static bar.
  inst.windowMode.copied = true;
  log.length = 0;
  inst.render();
  const copyIdx = log.findIndex(([m, v]) => m === "id" && v === "lp-copy");
  assert.ok(copyIdx >= 0);
  assert.ok(log.slice(copyIdx, copyIdx + 8).some(([m, v]) => m === "text_color" && v === "#07f"), "copied state accents the video-bar copy button");
});

test("MP4 external open: refresh selection change, clearCache and deleteOne release the in-flight key and cancel the launch", async () => {
  const { fs, store } = fsMock();
  store.set("/proj", true);
  let round = 0, gateHit = 0, hold = false, releaseHold = null;
  const launches = [];
  const exec = async (cmd, args) => {
    if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
      round++;
      if (round === 1) return { code: 0, stdout: "200.0\t100\t/proj/slow.mp4\n100.0\t100\t/proj/other.png\n", stderr: "" };
      return { code: 0, stdout: "300.0\t100\t/proj/other.png\n250.0\t100\t/proj/second.mp4\n200.0\t100\t/proj/third.mp4\n", stderr: "" };
    }
    if (cmd === "sh" && args[2] === "loupe-stat") {
      if (hold) { gateHit++; await new Promise((resolve) => { releaseHold = resolve; }); }
      return { code: 0, stdout: "1000\t" + MP4.length + "\n", stderr: "" };
    }
    if (cmd === "sh" && args[2] === "loupe-alloc") { store.set(args[3], new Uint8Array(0)); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], MP4); return { code: 0, stdout: String(MP4.length), stderr: "" }; }
    if (args[2] === "loupe-open-media") { launches.push(args); return { code: 0, stdout: "", stderr: "" }; }
    return { code: 1, stdout: "", stderr: "" };
  };
  const herdr = herdrMock({
    exec,
    focused: () => ({ terminal: null, cwd: "/proj" }),
    spaces: () => [{ active: true, machine: null }],
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
  }, store);
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default(); inst.init({}, cx);
  const until = async (fn) => { for (let i = 0; i < 500 && !fn(); i++) await new Promise((resolve) => setImmediate(resolve)); return fn(); };
  inst.panelMode.refresh(cx);
  while (tasks.length) await tasks.shift();
  assert.equal(inst.panelMode.items.length, 2);
  // Phase A: a refresh that changes the selection releases the in-flight key.
  hold = true;
  const openIdx = tasks.length;
  inst.panelMode.openExternalItem(inst.panelMode.items[0], null, cx);
  assert.ok(await until(() => gateHit === 1), "external open is in flight");
  assert.equal(inst.panelMode.openingExternalKey, inst.panelMode.itemKey(inst.panelMode.items[0]));
  hold = false;
  inst.panelMode.refresh(cx);
  await Promise.all(tasks.slice(openIdx + 1));
  assert.equal(inst.panelMode.items[inst.panelMode.selected] ? inst.panelMode.items[inst.panelMode.selected].pathOrUrl : null, "/proj/other.png");
  assert.equal(inst.panelMode.openingExternalKey, null, "selection change releases the in-flight external key");
  releaseHold(); await tasks[openIdx];
  assert.equal(launches.length, 0, "the stale open never launches");
  assert.equal(herdr.calls.filter(([name]) => name === "notify").length, 0, "stale result does not warn");
  // Phase B: clearCache releases the key and cancels the in-flight open.
  hold = true;
  const openIdxB = tasks.length;
  inst.panelMode.openExternalItem(inst.panelMode.items[1], null, cx);
  assert.ok(await until(() => gateHit === 2), "second external open is in flight");
  hold = false;
  await inst.panelMode.clearCache(cx);
  assert.equal(inst.panelMode.openingExternalKey, null, "clearCache releases the in-flight external key");
  releaseHold(); await tasks[openIdxB];
  assert.equal(launches.length, 0, "the cleared-cache open never launches");
  // Phase C: deleteOne releases the key too.
  hold = true;
  const openIdxC = tasks.length;
  inst.panelMode.openExternalItem(inst.panelMode.items[2], null, cx);
  assert.ok(await until(() => gateHit === 3), "third external open is in flight");
  hold = false;
  inst.panelMode.preview = { ...inst.panelMode.items[2], cacheFile: "0123456789ab-third.mp4", relPath: "data/loupe/0123456789ab-third.mp4" };
  await inst.panelMode.deleteOne(cx);
  assert.equal(inst.panelMode.openingExternalKey, null, "deleteOne releases the in-flight external key");
  releaseHold(); await tasks[openIdxC];
  assert.equal(launches.length, 0, "the deleted-cache open never launches");
});

test("Linux real launcher: safe positional path, missing file/display/xdg/player, detached foreground process and MP4 find", { skip: process.platform !== "linux" ? "Linux-only real launcher test" : false }, async (t) => {
  const { spawnSync, execFileSync } = await import("node:child_process");
  const os = await import("node:os"), path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loupe-media-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), pidFile = path.join(root, "player.pid"), sentinel = path.join(root, "INJECTED");
  fs.mkdirSync(bin);
  // The restricted PATH below intentionally hides xdg-open; give it a REAL stat
  // so the new link-count guard is exercised rather than skipped for lack of tool.
  const statPath = execFileSync("sh", ["-c", "command -v stat"], { encoding: "utf8" }).trim();
  fs.symlinkSync(statPath, path.join(bin, "stat"));
  t.after(() => { if (fs.existsSync(pidFile)) { try { process.kill(Number(fs.readFileSync(pidFile, "utf8"))); } catch (error) { if (error.code !== "ESRCH") throw error; } } });
  const media = path.join(root, "movie ' $(touch INJECTED);.mp4"); fs.writeFileSync(media, "fixture");
  const mp4 = MP4;
  const item = { format: "mp4", cacheFile: "0123456789ab-movie.mp4", relPath: "data/loupe/0123456789ab-movie.mp4", pathOrUrl: media };
  const memory = fsMock(); const app = "/root/.config/herdr-app";
  memory.store.set(app + "/" + item.relPath, mp4); memory.store.set(app + "/data/loupe/index.json", JSON.stringify({ entries: [{ ...item, original: media }] }));
  let check = true, script; const tasks = [];
  const h = herdrMock({ checking: () => check, props: () => ({ mode: "window", item }), exec: async (_cmd, args) => { script = args[1]; return { code: 0 }; } }, memory.store);
  const main = (await loadModule("main.js", makeContext(), { herdr: h, "fs/promises": memory.fs, ...gpui([]) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { tasks.push(fn(cx)); } };
  const inst = new main.default(); inst.init({}, cx); check = false; inst.windowMode.openExternalCurrent(cx); await Promise.all(tasks); assert.ok(script);
  const run = ({ file = media, display = "mock", searchPath = bin } = {}) => spawnSync("/bin/sh", ["-c", script, "loupe-open-media", file], { cwd: root, env: { ...process.env, DISPLAY: display, WAYLAND_DISPLAY: "", PATH: searchPath }, encoding: "utf8", timeout: 2500 });
  assert.equal(run({ file: path.join(root, "absent.mp4") }).status, 2);
  const sym = path.join(root, "sym.mp4"); fs.symlinkSync(media, sym);
  assert.equal(run({ file: sym }).status, 2, "symlinked cache target is rejected before launch");
  const hardSrc = path.join(root, "hard-src.mp4"); fs.writeFileSync(hardSrc, "fixture2");
  const hard = path.join(root, "hard.mp4"); fs.linkSync(hardSrc, hard);
  assert.equal(run({ file: hard }).status, 2, "hard-linked (nlink>1) cache copy is rejected");
  assert.equal(run({ display: "" }).status, 5);
  assert.equal(run().status, 127);
  const launcher = path.join(bin, "xdg-open"); fs.writeFileSync(launcher, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  assert.equal(run({ searchPath: bin + ":/usr/bin:/bin" }).status, 3);
  fs.writeFileSync(launcher, "#!/bin/sh\nprintf '%s' \"$$\" > '" + pidFile + "'\nexec /bin/sleep 3\n", { mode: 0o755 });
  const start = Date.now(); const detached = run({ searchPath: bin + ":/usr/bin:/bin" });
  assert.equal(detached.status, 0); assert.ok(Date.now() - start < 2000, "launcher returns without waiting for foreground player");
  const pid = Number(fs.readFileSync(pidFile, "utf8")); assert.doesNotThrow(() => process.kill(pid, 0), "player remains alive after launcher returns");
  assert.equal(fs.existsSync(sentinel), false, "special characters in media path are never evaluated");
  const discover = (await loadModule("discover.js", makeContext(), {})).namespace;
  const found = execFileSync("find", Array.from(discover.buildFindArgs(root, 3, 7)), { encoding: "utf8" });
  assert.ok(found.includes(media), "real find/stat emits MP4 from a special-character path");
});

function herdrMock(overrides = {}, textStore = null) {
  const calls = [];
  // Host writeTextFile contract: replace atomically ONLY if the file still
  // equals `expected` (null = must not exist). Strictly validate that here so
  // a stale/incorrect snapshot fails loudly in tests. `textStore` is the SAME
  // Map fsMock uses, so readIndex sees exactly what writeTextFile published.
  const store = textStore || new Map();
  const writeTextFile = async (p, text, expected) => {
    const current = store.has(p) && typeof store.get(p) === "string" ? store.get(p) : null;
    if (current !== expected) {
      throw new Error(`writeTextFile stale snapshot for ${p}: expected ${JSON.stringify(expected)}, current ${JSON.stringify(current)}`);
    }
    store.set(p, text);
    calls.push(["writeTextFile", p, text, expected]);
    return null;
  };
  const mock = {
    calls,
    __textStore: store,
    writeTextFile,
    exec: async (...a) => { calls.push(["exec", ...a]); return { code: 0, stdout: "", stderr: "" }; },
    hc: async (...a) => { calls.push(["hc", ...a]); return { code: 0, stdout: "", stderr: "" }; },
    openOverlay: (spec) => { calls.push(["openOverlay", spec]); return "ov1"; },
    closeOverlay: (id) => { calls.push(["closeOverlay", id]); },
    notify: (n) => { calls.push(["notify", n]); return "n1"; },
    setShared: (k, v) => { calls.push(["setShared", k, v]); },
    shared: () => null,
    appHome: () => "/root/.config/herdr-app",
    home: () => "/root",
    checking: () => false,
    theme: () => ({
      background: "#111", popover: "#222", raised: "#333", hover: "#444", selected: "#383838",
      border: "#555", foreground: "#eee", muted: "#aaa", dim: "#888",
      accent: "#07f", solid: "#fff", solid_foreground: "#000",
    }),
    settings: () => ({ zoom: 1 }),
    props: () => ({}),
    run: (...a) => calls.push(["run", ...a]),
    focused: () => null,
    spaces: () => [],
    machines: () => [],
    panes: () => [],
    terminals: () => [],
    terminalRows: () => null,
    nextCommand: () => Promise.resolve(null),
    layout: () => null,
    window: () => ({ visible: true, platform: "linux" }),
    ...overrides,
  };
  return mock;
}

function fsMock(store = new Map()) {
  const fs = {
    // Exactly the six host-declared fs/promises methods (no stat/rename).
    mkdir: async () => {},
    exists: async (p) => store.has(p),
    readFile: async (p, enc) => {
      if (!store.has(p)) throw new Error("ENOENT " + p);
      const v = store.get(p);
      return typeof v === "string" && enc === "utf8" ? v : v;
    },
    writeFile: async (p, c) => { store.set(p, c); },
    unlink: async (p) => { store.delete(p); },
    readdir: async (p) => [...store.keys()].filter((k) => k.startsWith(p + "/")).map((k) => k.slice(p.length + 1)),
  };
  return { fs, store };
}

/** exec stub that implements the production transfer markers + noclobber alloc/rm. */
function execWithPng(store, payload = PNG, opts = {}) {
  return async (cmd, args, o) => {
    if (cmd === "sh" && args[2] === "loupe-alloc") {
      const p = args[3];
      if (store.has(p)) return { code: 9, stdout: "", stderr: "" };
      store.set(p, new Uint8Array(0));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "", stderr: "" }; }
    if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${payload.length}\n`, stderr: "" };
    if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], payload); return { code: 0, stdout: `${payload.length}\n` }; }
    if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${payload.length}\n${Buffer.from(payload).toString("base64")}`, stderr: "" };
    if (opts.custom) return opts.custom(cmd, args, o);
    throw new Error("unexpected exec " + cmd);
  };
}

function makeEl(log) {
  const el = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return (...args) => {
        log.push([String(prop), ...args]);
        if (prop === "when" && args[0]) args[1](el);
        return el;
      };
    },
  });
  return el;
}

const gpui = (log) => ({
  "gpui-kit": { View: class {}, div: () => makeEl(log), svg: () => makeEl(log), image: () => makeEl(log) },
  "gpui-base": { v_flex: () => makeEl(log), h_flex: () => makeEl(log), Scrollbar: { vertical: () => makeEl(log) }, ScrollHandle: { new: () => ({}) }, Popup: { new: () => makeEl(log) } },
});

test("handleLink: caches, opens a keyed window with props.item, sets shared, returns handled", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store) }, store);
  const ctx = makeContext();
  const mocks = { herdr, "fs/promises": fs };
  const link = (await loadModule("link.js", ctx, mocks, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "/tmp/plot.png:12", path: "/tmp/plot.png", line: 12 },
    source: { terminal: "t7", machine: null, cwd: "/work", pane: null, tab: null, space: null },
  });
  assert.equal(result, "handled");
  const open = herdr.calls.find(([c]) => c === "openOverlay");
  assert.ok(open, "openOverlay called");
  const spec = open[1];
  assert.equal(spec.mod, "loupe");
  assert.equal(spec.kind, "window");
  assert.equal(spec.key, "loupe");
  assert.equal(spec.props.mode, "window");
  assert.equal(spec.props.item.relPath, `data/loupe/${spec.props.item.cacheFile}`);
  assert.ok(spec.width >= 420 && spec.width <= 960 && spec.height >= 320 && spec.height <= 740);
  assert.ok(herdr.calls.some(([c, k]) => c === "setShared" && k === "loupe.last"));
});

test("handleLink: link.path===null falls back to parsing link.raw", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store) }, store);
  const ctx = makeContext();
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "file:///tmp/fallback.png", path: null },
    source: { terminal: "t7", machine: null, cwd: "/work", pane: null, tab: null, space: null },
  });
  assert.equal(result, "handled");
  const open = herdr.calls.find(([c]) => c === "openOverlay");
  assert.equal(open[1].props.item.displayPath, "/tmp/fallback.png");
});

test("handleLink: failure notifies warning and still returns handled", async () => {
  const { store } = fsMock();
  const herdr = herdrMock({ exec: async () => { throw new Error("boom"); } });
  const ctx = makeContext();
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fsMock(store).fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "/tmp/x.png", path: "/tmp/x.png" },
    source: { terminal: "t7", machine: null, cwd: "/work", pane: null, tab: null, space: null },
  });
  assert.equal(result, "handled");
  const note = herdr.calls.find(([c]) => c === "notify");
  assert.equal(note[1].level, "warning");
  assert.ok(!herdr.calls.some(([c]) => c === "openOverlay"));
});

test("main.js: checking()==true runs init with zero exec/hc/timer side effects", async () => {
  const herdr = herdrMock({ checking: () => true, props: () => ({}) });
  const calls = [];
  const ctx = makeContext();
  const mocks = { herdr, "fs/promises": fsMock().fs, ...gpui(calls) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every: () => { calls.push(["timer"]); } }, spawn: () => { calls.push(["spawn"]); }, write_to_clipboard: () => {} };
  const inst = new main.default();
  inst.init({}, cx);
  assert.ok(!herdr.calls.some(([c]) => ["exec", "hc", "notify", "openOverlay", "setShared"].includes(c)), "no process/shared side effects during check");
  assert.ok(!calls.some(([c]) => c === "timer" || c === "spawn"), "no timers/tasks during check");
});

test("main.js WindowMode renders without throwing and handles Escape/zoom", async () => {
  const item = { relPath: "data/loupe/x.png", displayPath: "/tmp/x.png", width: 800, height: 600, bytes: 100, format: "png", cacheFile: "x.png" };
  const herdr = herdrMock({ checking: () => false, props: () => ({ mode: "window", item, overlay: "ov1" }) });
  const calls = [];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMock().fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  assert.doesNotThrow(() => inst.render());
  const wm = inst.windowMode;
  assert.ok(wm);
  wm.scale = 1; wm.zoomBy(1.25);
  assert.equal(wm.scale, 1.25);
  wm.setFit(); assert.equal(wm.mode, "fit");
  wm.setOneToOne(); assert.equal(wm.scale, 1);
  wm.close();
  assert.ok(herdr.calls.some(([c]) => c === "closeOverlay"));
});

test("main.js PanelMode renders empty and populated states without throwing", async () => {
  const herdr = herdrMock({ checking: () => true, props: () => ({}) });
  const calls = [];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMock().fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  assert.ok(pm);
  assert.doesNotThrow(() => inst.render());
  pm.items = [{ kind: "file", pathOrUrl: "/tmp/a.png", source: "terminal", mtimeSec: Math.floor(Date.now() / 1000), bytes: 10, machine: null, width: 100, height: 80 }];
  pm.selected = 0;
  assert.doesNotThrow(() => inst.render());
});

test("main.js: panel list uses Scrollbar.vertical('loupe-list') and the preview id 'loupe-preview'", async () => {
  const herdr = herdrMock({ checking: () => true, props: () => ({}) });
  const calls = [];
  const scrollbarArgs = [];
  const mocks = {
    herdr, "fs/promises": fsMock().fs,
    "gpui-kit": { View: class {}, div: () => makeEl(calls), svg: () => makeEl(calls), image: () => makeEl(calls) },
    "gpui-base": { v_flex: () => makeEl(calls), h_flex: () => makeEl(calls), Scrollbar: { vertical: (id) => { scrollbarArgs.push(id); return makeEl(calls); } }, ScrollHandle: { new: () => ({}) }, Popup: { new: () => makeEl(calls) } },
  };
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  // Populated state renders the preview card and the list.
  inst.panelMode.items = [{ kind: "file", pathOrUrl: "/tmp/a.png", source: "terminal", mtimeSec: 1, bytes: 10, machine: null, width: 100, height: 80 }];
  inst.panelMode.selected = 0;
  inst.render();
  assert.deepEqual(scrollbarArgs, ["loupe-list"], "scrollbar bound to the loupe list id");
  assert.ok(calls.some(([m, v]) => m === "id" && v === "loupe-preview"), "preview container id is loupe-preview");
  assert.ok(calls.some(([m, v]) => m === "id" && v === "loupe-list"), "list container id is loupe-list");
});

test("main.js: PanelMode resolves focused machine via spaces(); portal width uses measured size", async () => {
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: "vps/t7" }],
  });
  const calls = [];
  const sizeHandlers = [];
  const el = () => new Proxy({}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      if (prop === "on_size_change") return (fn) => { sizeHandlers.push(fn); return el(); };
      return (...args) => { calls.push([String(prop), ...args]); return el(); };
    },
  });
  const mocks = {
    herdr, "fs/promises": fsMock().fs,
    "gpui-kit": { View: class {}, div: el, svg: el, image: el },
    "gpui-base": { v_flex: el, h_flex: el, Scrollbar: { vertical: el }, ScrollHandle: { new: () => ({}) }, Popup: { new: el } },
  };
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  pm.items = [{ kind: "file", pathOrUrl: "/tmp/a.png", source: "terminal", mtimeSec: 1, bytes: 10, machine: "vps/t7", width: 100, height: 80 }];
  pm.selected = 0;
  assert.doesNotThrow(() => inst.render());
  assert.ok(sizeHandlers.length >= 1, "preview container binds on_size_change");
  sizeHandlers[sizeHandlers.length - 1]({ width: 640, height: 240 }, { notify: () => {} });
  assert.equal(pm.panelWidth, 640, "measured width replaces hardcoded 320");
});

test("main.js: three concurrent refresh()es — stale results dropped, third result verified", async () => {
  const state = { hcCalls: 0, cwd: "/old", releaseSlow: null };
  const imgFor = (n) => `/tmp/gen${n}.png`;
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: state.cwd }),
    spaces: () => [{ id: "s1", machine: null }],
    hc: async () => {
      const n = ++state.hcCalls;
      if (n === 1) return await new Promise((resolve) => { state.releaseSlow = () => resolve({ code: 0, stdout: `term ${imgFor(1)}\n` }); });
      return { code: 0, stdout: `term ${imgFor(n)}\n` };
    },
  });
  const ctx = makeContext();
  const fsState = fsMock();
  for (const n of [1, 2, 3]) fsState.store.set(imgFor(n), new Uint8Array([1]));
  const mocks = { herdr, "fs/promises": fsState.fs, ...gpui([]) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const taskCx = { notify: () => {}, write_to_clipboard: () => {}, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)) };
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)), write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  const notify = () => {};
  const flush = () => new Promise((r) => setImmediate(r));

  pm.refresh(notify);
  assert.equal(pm.scanInFlight, 1);
  state.cwd = "/new";
  pm.refresh(notify);
  assert.equal(pm.scanInFlight, 2);
  await flush();
  assert.equal(pm.scanGen, 2);
  assert.equal(pm.scanInFlight, 1, "gen-2 released its slot");
  assert.ok(pm.items.some((x) => x.pathOrUrl === imgFor(2)), "gen-2 result applied");
  assert.ok(typeof state.releaseSlow === "function", "slow task started its hc call");
  state.releaseSlow();
  await flush();
  assert.equal(pm.scanInFlight, 0, "stale gen-1 released its slot (no wedge)");
  assert.equal(pm.loading, false, "loading cleared");
  assert.ok(!pm.items.some((x) => x.pathOrUrl === imgFor(1)), "stale gen-1 image NOT applied");
  state.cwd = "/third";
  pm.refresh(notify);
  assert.ok(pm.scanInFlight >= 1, "third refresh accepted");
  await flush(); await flush();
  assert.equal(pm.scanGen, 3);
  assert.equal(state.hcCalls, 3, "third refresh actually re-ran hc (not just a counter bump)");
  assert.ok(pm.items.some((x) => x.pathOrUrl === imgFor(3)), "third refresh's real image applied");
  assert.equal(pm.scanInFlight, 0, "all slots released");
  await inst.close();
  assert.equal(inst.closed, true, "close invalidates in-flight tasks");
});

test("main.js: spawn failure withdraws scanInFlight and previewPending (no wedge)", async () => {
  const herdr = herdrMock({ checking: () => false, props: () => ({}), focused: () => ({ space: "s1", terminal: "t1", cwd: "/x" }), spaces: () => [{ id: "s1", machine: null }], hc: async () => ({ code: 0, stdout: "" }) });
  const ctx = makeContext();
  const mocks = { herdr, "fs/promises": fsMock().fs, ...gpui([]) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  let allowSpawn = true;
  const taskCx = { notify: () => {}, write_to_clipboard: () => {}, spawn: () => {} };
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} },
    spawn: (fn) => { if (!allowSpawn) throw new Error("no spawn"); return Promise.resolve().then(() => fn(taskCx)); },
    write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  allowSpawn = false;
  pm.refresh(() => {});
  assert.equal(pm.scanInFlight, 0, "scan slot withdrawn when spawn did not schedule");
  assert.equal(pm.loading, false, "loading withdrawn too");
  pm.items = [{ kind: "file", pathOrUrl: "/tmp/a.png", machine: null, source: "terminal", mtimeSec: 1, bytes: 10 }];
  pm.selected = 0;
  pm.ensurePreview(() => {});
  assert.equal(pm.previewPending, false, "previewPending withdrawn when spawn did not schedule");
});

test("main.js: preview A→B→A — real async downloads, first A finishes LAST, final preview is second A", async () => {
  const store = new Map();
  const { fs: fsMem } = fsMock(store);
  const mkPng = (w, h, extra = 0) => {
    const b = new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52,0,0,0,w,0,0,0,h,8,2]);
    if (extra) return new Uint8Array([...b, ...new Uint8Array(extra)]);
    return b;
  };
  const A1 = mkPng(3, 5), B = mkPng(9, 7), A2 = mkPng(4, 8, 3);
  const defers = [];
  const sharedPath = "/tmp/same.png";
  let sameReads = 0;
  const contentQueue = [];
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/x" }),
    spaces: () => [{ id: "s1", machine: null }],
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        const p = args[3];
        if (store.has(p)) return { code: 9, stdout: "", stderr: "" };
        store.set(p, new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0 }; }
      if (cmd === "sh" && args[2] === "loupe-stat") {
        const p = args[3];
        let payload;
        if (p === sharedPath) payload = sameReads++ === 0 ? A1 : A2;
        else if (p === "/tmp/other.png") payload = B;
        else throw new Error("unexpected stat path " + p);
        contentQueue.push(payload);
        return { code: 0, stdout: `1000\t${payload.length}\n` };
      }
      if (cmd === "sh" && args[2] === "loupe-copy") {
        const payload = contentQueue.shift();
        await new Promise((resolve) => defers.push(resolve));
        store.set(args[4], payload);
        return { code: 0, stdout: `${payload.length}\n` };
      }
      throw new Error("unexpected exec " + cmd);
    },
  }, store);
  const ctx = makeContext();
  const mocks = { herdr, "fs/promises": fsMem, ...gpui([]) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const taskCx = { notify: () => {}, write_to_clipboard: () => {}, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)) };
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)), write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  const itemA = { kind: "file", pathOrUrl: sharedPath, machine: null, source: "terminal", mtimeSec: 1 };
  const itemB = { kind: "file", pathOrUrl: "/tmp/other.png", machine: null, source: "terminal", mtimeSec: 2 };
  const itemA3 = { kind: "file", pathOrUrl: sharedPath, machine: null, source: "terminal", mtimeSec: 3 };
  const keyA = `${itemA.machine ?? ""}|${itemA.pathOrUrl}`;

  pm.items = [itemA]; pm.selected = 0; pm.ensurePreview(taskCx);
  pm.items = [itemB]; pm.selected = 0; pm.ensurePreview(taskCx);
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.equal(defers.length, 2, "A and B downloads started");
  defers[1]();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(pm.preview.width, 9, "B landed first (9x7)");
  pm.items = [itemA3]; pm.selected = 0; pm.ensurePreview(taskCx);
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.equal(defers.length, 3, "third real download started (A again)");
  assert.equal(pm.previewFor, keyA);
  assert.equal(pm.previewPending, true, "new A3 is pending");

  defers[0]();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(pm.previewPending, true, "stale A1 completion did NOT clear new A3's pending flag (identity protection)");
  assert.ok(!pm.preview || pm.preview.width !== 3, "stale A1 did NOT overwrite the in-flight preview");

  defers[2]();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const winner = pm.preview;
  assert.ok(winner && winner.width === 4, "current A3 preview landed (4x8)");
  assert.equal(pm.previewFor, keyA, "previewFor remains the last selection");
  assert.equal(pm.previewPending, false, "pending cleared by the current request");
  // #4: the production path MUST publish index.json through the host's
  // optimistic writeTextFile (same-dir atomic replace), and each save's
  // expected must match the prior write's text exactly (null only for the
  // first create). Consecutive commits therefore all succeed.
  const wts = herdr.calls.filter(([c]) => c === "writeTextFile");
  assert.ok(wts.length >= 2, "index published via host writeTextFile for each commit");
  let last = null;
  for (const [, p, text, expected] of wts) {
    assert.equal(p, "/root/.config/herdr-app/data/loupe/index.json");
    assert.equal(expected, last, "expected snapshot chains from the previous write");
    last = text;
  }
});

test("main.js: PanelMode refresh() actually routes remote scans to the focused machine", async () => {
  const execCalls = [];
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: "vps/t7" }],
    hc: async () => ({ code: 0, stdout: "" }),
    exec: async (cmd, args, opts) => {
      execCalls.push({ cmd, dir: cmd === "find" && args[0] === "-H" ? args[1] : args[0], on: opts?.on || null, marker: args[2] });
      if (cmd === "sh") return { code: 0, stdout: "/home/remote\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const ctx = makeContext();
  const mocks = { herdr, "fs/promises": fsMock().fs, ...gpui([]) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const taskCx = { notify: () => {}, write_to_clipboard: () => {}, spawn: () => {} };
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)), write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  pm.refresh({ notify: () => {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.ok(execCalls.some((c) => c.cmd === "find" && c.on === "vps/t7"), "refresh() routed directory find to remote machine vps/t7");
  const remoteScans = execCalls.filter((c) => c.cmd === "find" && (c.dir === "/work" || c.dir === "/tmp"));
  assert.ok(remoteScans.length > 0 && remoteScans.every((c) => c.on === "vps/t7"), "cwd and /tmp scans routed to remote machine (brain dirs stay local)");
});

test("handleLink: remote ABSOLUTE path never probes $HOME (works even when HOME probe fails)", async () => {
  const { store, fs } = fsMock();
  const execs = [];
  const herdr = herdrMock({
    exec: async (cmd, args, opts) => {
      execs.push({ cmd, args: Array.from(args || []), on: opts?.on });
      if (cmd === "sh" && args[0] === "-c" && String(args[1]).includes("$HOME")) throw new Error("HOME probe should not run for absolute path");
      if (cmd === "sh" && args[2] === "loupe-remote") return { code: 0, stdout: `1000\t${PNG.length}\n${Buffer.from(PNG).toString("base64")}`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        const p = args[3];
        if (store.has(p)) return { code: 9, stdout: "", stderr: "" };
        store.set(p, new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0 }; }
      throw new Error("unexpected " + cmd);
    },
  }, store);
  const ctx = makeContext();
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "/data/absolute.png", path: null },
    source: { terminal: "t9", machine: "vps/t7", cwd: "/data", pane: null, tab: null, space: "s1" },
  });
  assert.equal(result, "handled");
  assert.ok(!execs.some((e) => e.cmd === "sh" && e.args[0] === "-c" && String(e.args[1]).includes("$HOME")), "no $HOME probe for a remote absolute path");
  const open = herdr.calls.find(([c]) => c === "openOverlay");
  assert.equal(open[1].props.item.displayPath, "/data/absolute.png");
});

test("handleLink: remote ~/ with HOME resolution failure notifies warning, no overlay", async () => {
  const herdr = herdrMock({
    exec: async () => { throw new Error("offline"); },
    notify: (n) => { herdr.calls.push(["notify", n]); return "n1"; },
  });
  const ctx = makeContext();
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fsMock().fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "~/pics/x.png", path: null },
    source: { terminal: "t9", machine: "vps/t7", cwd: "/data", pane: null, tab: null, space: "s1" },
  });
  assert.equal(result, "handled");
  assert.ok(!herdr.calls.some(([c]) => c === "openOverlay"), "no overlay on remote HOME failure");
  const note = herdr.calls.find(([c]) => c === "notify");
  assert.match(note[1].body, /remote home/);
});

test("handleLink: local raw ~/ path expands via local home() (regression)", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store), home: () => "/home/local-user" }, store);
  const ctx = makeContext();
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "~/pics/x.png", path: null },
    source: { terminal: "t7", machine: null, cwd: "/work", pane: null, tab: null, space: null },
  });
  assert.equal(result, "handled");
  const open = herdr.calls.find(([c]) => c === "openOverlay");
  assert.equal(open[1].props.item.displayPath, "/home/local-user/pics/x.png", "~/ expanded with LOCAL home");
});

test("handleLink: budget spent at the boundary → no overlay, no shared write, warning", async () => {
  const { store, fs } = fsMock();
  const idxPath = "/root/.config/herdr-app/data/loupe/index.json";
  store.set(idxPath, JSON.stringify({ entries: [] }));
  let now = Date.now();
  const deadline = now + 100000;
  const fakeDate = { now: () => now };
  const herdr = herdrMock({
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        const p = args[3];
        if (store.has(p)) return { code: 9, stdout: "", stderr: "" };
        store.set(p, new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0 }; }
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `1000\t${PNG.length}\n` };
      if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], PNG); now = deadline + 1; return { code: 0, stdout: `${PNG.length}\n` } }
      throw new Error("unexpected " + cmd);
    },
  }, store);
  const ctx = makeContext({ Date: fakeDate });
  const link = (await loadModule("link.js", ctx, { herdr, "fs/promises": fs }, { fresh: true })).namespace;
  const result = await link.handleLink({
    link: { kind: "file", raw: "/tmp/slow.png", path: "/tmp/slow.png" },
    source: { terminal: "t7", machine: null, cwd: "/work" },
  });
  assert.equal(result, "handled");
  assert.ok(!herdr.calls.some(([c]) => c === "openOverlay"), "no popup past the budget");
  assert.ok(!herdr.calls.some(([c]) => c === "setShared"), "no shared write past the budget");
  const note = herdr.calls.find(([c]) => c === "notify");
  assert.ok(note && /budget exhausted/.test(note[1].body), "budget error surfaced as warning");
});

test("main.js: an empty floating window keeps a closable top bar (drag, Refresh, ×, Escape)", async () => {
  // hc returns NO images, so a click on Refresh really runs a scan that finds
  // nothing - the assertion below proves the button starts a scan, not a toast.
  const herdr = herdrMock({
    checking: () => false, props: () => ({ mode: "window", overlay: "ov1" }),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: null }],
    hc: async (...a) => { herdr.calls.push(["hc", ...a]); return { code: 0, stdout: "", stderr: "" }; },
  });
  const calls = [];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMock().fs, ...gpui(calls) }, { fresh: true })).namespace;
  // spawn runs the spawned task so the Refresh click can actually complete.
  const tasks = [];
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} },
    spawn: (fn) => { tasks.push(Promise.resolve().then(() => fn(cx))); }, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  assert.equal(inst.windowMode.item, null, "the window really is empty");
  assert.doesNotThrow(() => inst.render());

  const ids = calls.filter(([m]) => m === "id").map(([, v]) => v);
  assert.ok(ids.includes("lp-close"), "empty window draws the × close button");
  assert.ok(ids.includes("lp-refresh"), "empty window draws a top-bar Refresh button");
  assert.ok(ids.includes("lp-empty-refresh"), "empty body keeps its own Refresh button");
  assert.ok(calls.some(([m]) => m === "cursor_grab"), "empty top bar is still a drag handle");
  assert.ok(calls.some(([m]) => m === "track_focus"), "empty window tracks focus so keys reach it");
  assert.ok(!ids.includes("lp-prev") && !ids.includes("lp-next"), "no paging controls without a gallery");
  const imageActions = ["lp-minus", "lp-plus", "lp-fit", "lp-one", "lp-jump", "lp-reveal", "lp-copy-img", "lp-copy"];
  assert.deepEqual(ids.filter((id) => imageActions.includes(id)), [], "the empty top bar has no zoom or copy controls");

  const keyHandlers = calls.filter(([m]) => m === "on_key_down").map(([, fn]) => fn);
  assert.ok(keyHandlers.length >= 1, "empty window registers on_key_down");
  const stop = { called: false, stop_propagation() { this.called = true; } };
  keyHandlers[0]({ key: "escape", keystroke: "escape", modifiers: {} }, stop);
  assert.ok(herdr.calls.some(([c, id]) => c === "closeOverlay" && id === "ov1"), "Escape closes the empty window");
  assert.equal(stop.called, true, "Escape is consumed by the window");

  // The empty-body Refresh button must ACTUALLY start a scan (no toast fallback).
  const refreshId = calls.findIndex(([m, v]) => m === "id" && v === "lp-empty-refresh");
  assert.notEqual(refreshId, -1, "the empty-body Refresh button is drawn");
  const clickRefresh = calls.slice(refreshId).find(([m]) => m === "on_click")[1];
  assert.equal(typeof clickRefresh, "function", "the empty-body Refresh button is wired");
  while (tasks.length) { await Promise.all(tasks.splice(0)); } // bootstrap scan fully done
  assert.equal(inst.windowMode.scanning, false, "precondition: no scan is in flight");
  herdr.calls.length = 0;
  clickRefresh({}, cx);
  assert.equal(inst.windowMode.scanning, true, "clicking Refresh really starts a scan");
  assert.ok(!herdr.calls.some(([c]) => c === "notify"), "no toast: a real scan runs instead");
  await Promise.all(tasks);
  assert.ok(herdr.calls.some(([c]) => c === "hc"), "the click drove an actual hc scan");
  assert.equal(inst.windowMode.gallery.length, 0, "the empty scan result leaves the gallery empty");
});

test("main.js: an empty floating window scans on open, shows the newest image and pages with ← / →", async () => {
  const store = new Map();
  store.set("/tmp/old.png", PNG_B);
  store.set("/tmp/new.png", PNG);
  const { fs: fsMem } = fsMock(store);
  const payloadFor = (p) => (p === "/tmp/new.png" ? PNG : PNG_B);
  let hcReads = 0;
  const herdr = herdrMock({
    checking: () => false, props: () => ({ mode: "window", overlay: "ov1" }),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: null }],
    // Terminal scrollback: the LAST line is the newest image.
    hc: async () => { hcReads++; return { code: 0, stdout: "/tmp/old.png\n/tmp/new.png\n", stderr: "" }; },
    exec: async (cmd, args) => {
      if (cmd === "find") return { code: 0, stdout: "", stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-term-stat") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        const p = args[3];
        if (store.has(p)) return { code: 9, stdout: "", stderr: "" };
        store.set(p, new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "", stderr: "" }; }
      if (cmd === "sh" && args[2] === "loupe-stat") {
        const payload = payloadFor(args[3]);
        return { code: 0, stdout: `1000\t${payload.length}\n`, stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-copy") {
        const payload = payloadFor(args[3]);
        store.set(args[4], payload);
        return { code: 0, stdout: `${payload.length}\n`, stderr: "" };
      }
      throw new Error("unexpected exec " + cmd);
    },
  }, store);
  const calls = [];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMem, ...gpui(calls) }, { fresh: true })).namespace;
  const taskCx = { notify: () => {}, write_to_clipboard: () => {}, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)) };
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn: (fn) => Promise.resolve().then(() => fn(taskCx)), write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  const wm = inst.windowMode;
  assert.equal(wm.item, null, "opened empty");
  const flush = () => new Promise((r) => setImmediate(r));
  for (let i = 0; i < 40; i++) await flush();

  assert.equal(wm.gallery.length, 2, "the window discovered both recent images");
  assert.equal(wm.gallery[0].pathOrUrl, "/tmp/new.png", "newest first");
  assert.equal(wm.index, 0, "the newest entry is selected");
  assert.ok(wm.item && wm.item.relPath, "the newest image was cached and shown");
  assert.equal(wm.item.displayPath, "/tmp/new.png");
  assert.equal(wm.loading, false, "loading cleared once the image landed");
  assert.equal(hcReads, 1, "the scan read the focused terminal with hc");

  // With a gallery, the top bar grows ← / → and the 1/N index.
  assert.doesNotThrow(() => inst.render());
  const ids = calls.filter(([m]) => m === "id").map(([, v]) => v);
  assert.ok(ids.includes("lp-prev") && ids.includes("lp-next") && ids.includes("lp-page-index"), "paging controls are drawn");
  assert.ok(calls.some(([m, v]) => m === "child" && v === "1/2"), "the index reads 1/2");

  wm.page(1);
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(wm.index, 1);
  assert.equal(wm.item.displayPath, "/tmp/old.png", "→ moved to the second image");

  const keyHandlers = calls.filter(([m]) => m === "on_key_down").map(([, fn]) => fn);
  keyHandlers[0]({ key: "right", keystroke: "right", modifiers: {} }, { stop_propagation() {} });
  for (let i = 0; i < 20; i++) await flush();
  assert.equal(wm.index, 0, "ArrowRight wraps back to the first image");
  assert.equal(wm.item.displayPath, "/tmp/new.png");
});

// ---------------------------------------------------------------------------
// WindowMode refresh, paging, and toolbar regressions.
// ---------------------------------------------------------------------------

const WINDOW_A = { kind: "file", pathOrUrl: "/tmp/a.png", machine: null, source: "terminal" };
const WINDOW_B = { ...WINDOW_A, pathOrUrl: "/tmp/b.png" };
const WINDOW_NOW = 1_700_000_000_000;
const windowFocus = () => ({ space: "s1", terminal: "t1", cwd: "/work" });
const stdout = (s = "") => ({ code: 0, stdout: s, stderr: "" });
const flushWindow = () => new Promise((resolve) => setImmediate(resolve));

function shownItem(entry = WINDOW_A) {
  // Same fields as a cache result passed by the panel/link, not a discovery entry.
  return { displayPath: entry.pathOrUrl, machine: entry.machine, relPath: "data/loupe/a.png", width: 3, height: 5, bytes: PNG.length };
}

function windowExec(store, find = () => "") {
  return execWithPng(store, PNG, { custom(cmd, args) {
    if (cmd === "find") return stdout(find(args[0] === "-H" ? args[1] : args[0]));
    if (cmd === "sh" && args[2] === "loupe-term-stat") return { code: 1, stdout: "", stderr: "" };
    if (cmd === "sh" && args[1] === 'printf "%s" "$HOME"') return stdout("/remote-home");
    throw new Error("unexpected exec " + cmd);
  } });
}

async function makeWindowMode(herdr, store, { now = () => WINDOW_NOW, calls = [] } = {}) {
  const ctx = makeContext({ Date: { now } });
  const mocks = { herdr, "fs/promises": fsMock(store).fs, ...gpui(calls) };
  const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
  const tasks = [];
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {}, write_to_clipboard() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  return { inst, wm: inst.windowMode, tasks, cx };
}

function recordedHandler(calls, method) {
  const handler = calls.find(([name]) => name === method)?.at(-1);
  assert.equal(typeof handler, "function", `view registers ${method}`);
  return handler;
}

async function canvasView(appZoom = 1) {
  const item = { ...shownItem(), width: 800, height: 600 };
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item }),
    settings: () => ({ zoom: appZoom }),
  });
  const calls = [];
  const { wm, inst } = await makeWindowMode(herdr, new Map(), { calls });
  const cx = { notify() {}, stop_propagation() {} };
  const render = () => { calls.length = 0; inst.render(); return calls; };
  recordedHandler(render(), "on_size_change")({ width: 400 * appZoom, height: 300 * appZoom }, cx);
  return { wm, cx, render, herdr };
}

test("main.js WindowMode: Ctrl/Cmd wheel zoom direction ignores zero vertical delta", async () => {
  const { wm, cx, render } = await canvasView();
  const wheel = recordedHandler(render(), "on_scroll_wheel");
  for (const modifier of ["control", "platform"]) {
    const scroll = (y) => wheel({ modifiers: { [modifier]: true }, delta: { x: 16, y } }, cx);
    wm.setOneToOne();
    scroll(1);
    assert.equal(wm.scale, 1.1, `${modifier}: wheel up increases the scale`);
    scroll(-1);
    assert.ok(Math.abs(wm.scale - 1) < 1e-9, `${modifier}: wheel down decreases the scale`);
    wm.setFit();
    scroll(0);
    assert.equal(wm.mode, "fit", `${modifier}: horizontal-only input does not switch zoom modes`);
  }
});

test("main.js WindowMode: wheel zoom keeps the rendered image point under the cursor", async () => {
  const zoom = 1.25;
  const { wm, cx, render } = await canvasView(zoom);
  const imageBox = () => {
    const calls = render();
    const i = calls.findIndex(([m]) => m === "absolute");
    assert.ok(i >= 0, "canvas renders an absolutely positioned image");
    const attrs = Object.fromEntries(calls.slice(i + 1, i + 5));
    return attrs;
  };
  const wheel = recordedHandler(render(), "on_scroll_wheel");
  const fit = imageBox();
  wheel({ modifiers: { control: true }, delta: { y: -1 } }, cx);
  assert.ok(imageBox().w < fit.w, "the first down detent shrinks the fitted image");
  wm.setOneToOne();

  const lx = 83, ly = 206;
  const point = { x: lx * zoom, y: ly * zoom };
  for (const location of [
    { local_position: point },
    { position: { x: point.x + 30, y: point.y + 170 }, bounds: { x: 30, y: 170 } },
  ]) {
    const before = imageBox();
    wheel({ ...location, modifiers: { control: true }, delta: { y: 1 } }, cx);
    const after = imageBox();
    assert.ok(after.w > before.w && after.h > before.h, "the image grew");
    const u0 = (lx - before.left) / before.w, v0 = (ly - before.top) / before.h;
    const u1 = (lx - after.left) / after.w, v1 = (ly - after.top) / after.h;
    assert.ok(Math.abs(u1 - u0) * after.w < 1, "horizontal cursor anchor drifts by less than 1px");
    assert.ok(Math.abs(v1 - v0) * after.h < 1, "vertical cursor anchor drifts by less than 1px");
  }
});

test("main.js WindowMode: left drag and plain wheel pan within the canvas edges, Fit resets them", async () => {
  const { wm, cx, render } = await canvasView();
  wm.setOneToOne();
  wm.zoomBy(2);
  const canvas = () => {
    const calls = render();
    const i = calls.findIndex(([m, id]) => m === "id" && id === "lp-canvas");
    assert.ok(i >= 0, "canvas is present");
    return calls.slice(i);
  };
  const handlers = canvas();
  const down = recordedHandler(handlers, "on_mouse_down");
  const move = recordedHandler(handlers, "on_mouse_move");
  const up = recordedHandler(handlers, "on_mouse_up");
  const wheel = recordedHandler(handlers, "on_scroll_wheel");
  const press = { position: { x: 112, y: 176 } };
  const pan = () => [wm.panX, wm.panY];
  assert.equal(handlers.find(([m]) => m === "on_mouse_down")[1], "left");
  assert.equal(handlers.find(([m]) => m === "on_mouse_up")[1], "left");
  down(press, cx);
  assert.equal(wm.dragging, true);
  assert.ok(canvas().some(([m]) => m === "cursor_grabbing"));
  move({ position: { x: 147, y: 136 }, pressed_button: "left" }, cx);
  assert.deepEqual(pan(), [35, -40], "pan follows the pointer displacement");
  move({ position: { x: 2000, y: -2000 }, pressed_button: "left" }, cx);
  assert.deepEqual(pan(), [600, -450], "clamped to (1600-400)/2 and -(1200-300)/2");
  up({}, cx);
  assert.equal(wm.dragging, false);
  assert.ok(canvas().some(([m]) => m === "cursor_grab"));

  wheel({ delta: { x: -70, y: 60 } }, cx);
  assert.deepEqual(pan(), [530, -390], "ordinary wheel pans rather than zooming");
  assert.equal(wm.scale, 2);
  recordedHandler(handlers, "on_size_change")({ width: 2000, height: 300 }, cx);
  assert.deepEqual(pan(), [0, -390], "resizing centers just the newly fitting axis");
  down(press, cx);
  move({ position: { x: 140, y: 200 } }, cx);
  assert.equal(wm.dragging, false, "movement without a held left button cancels a lost release");
  assert.deepEqual(pan(), [0, -390]);
  down(press, cx);
  wm.setFit();
  assert.deepEqual([...pan(), wm.dragging], [0, 0, false]);
  assert.ok(!canvas().some(([m]) => m === "cursor_grab" || m === "cursor_grabbing"));
});

test("main.js: focused panel navigates and opens Quick Look; Space closes the window", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store) }, store);
  const calls = [], tasks = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(calls) }, { fresh: true })).namespace;
  let focused = 0;
  const handle = { focus() { focused++; } };
  const cx = {
    focus_handle: () => handle, notify() {}, timer: { every() {} }, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks.splice(0));
  assert.equal(focused, 0, "showing the panel must not steal the terminal's focus");
  const pm = inst.panelMode;
  pm.items = [WINDOW_A, WINDOW_B];
  inst.render();
  assert.ok(calls.some(([m, v]) => m === "track_focus" && v === handle));
  const row = calls.findIndex(([m, id]) => m === "id" && id === "lp-row-0");
  assert.ok(row >= 0);
  recordedHandler(calls.slice(row), "on_mouse_down")({ click_count: 1 }, cx);
  assert.equal(focused, 1, "clicking a gallery row gives the panel keyboard focus");
  await Promise.all(tasks.splice(0));

  const key = recordedHandler(calls, "on_key_down");
  key({ key: "down" }, cx);
  assert.equal(pm.selected, 1);
  key({ key: "up" }, cx);
  assert.equal(pm.selected, 0);
  key({ key: "ArrowDown" }, cx);
  await Promise.all(tasks.splice(0));
  assert.equal(pm.preview?.displayPath, WINDOW_B.pathOrUrl, "arrow selection loads B's preview");
  const records = () => JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json")).entries;
  assert.ok(records().every((e) => e.previewOnly === true), "automatic panel previews are not viewing history");
  const opened = () => herdr.calls.filter(([m]) => m === "openOverlay").map(([, spec]) => spec.props.item.displayPath);
  for (const mod of ["control", "alt", "platform"]) key({ key: "space", modifiers: { [mod]: true } }, cx);
  assert.deepEqual(opened(), [], "chords with Space do not open Quick Look");
  key({ key: "space" }, cx);
  await flushWindow();
  key({ key: "enter" }, cx);
  await flushWindow();
  assert.deepEqual(opened(), [WINDOW_B.pathOrUrl, WINDOW_B.pathOrUrl]);
  assert.notEqual(records().find((e) => e.original === WINDOW_B.pathOrUrl)?.previewOnly, true, "Quick Look promotes the cached preview through promoteCachedEntry");
  assert.equal(records().find((e) => e.original === WINDOW_A.pathOrUrl)?.previewOnly, true, "the un-opened preview remains outside history");

  const window = await canvasView();
  const windowKey = recordedHandler(window.render(), "on_key_down");
  windowKey({ key: "space", modifiers: { control: true } }, window.cx);
  assert.ok(!window.herdr.calls.some(([m]) => m === "closeOverlay"));
  windowKey({ key: "space" }, window.cx);
  assert.deepEqual(window.herdr.calls.filter(([m]) => m === "closeOverlay"), [["closeOverlay", "ov1"]]);
});

test("main.js: Quick Look of an already-previewed entry opens locally with zero re-fetch", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store) }, store);
  const calls = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(calls) }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, write_to_clipboard() {}, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks.splice(0));
  const pm = inst.panelMode;
  pm.items = [WINDOW_B];
  pm.selected = 0;
  pm.ensurePreview(cx);
  await Promise.all(tasks.splice(0));
  assert.ok(pm.preview?.cacheFile && pm.preview?.relPath && pm.preview?.width, "the panel preview is fully cached locally");
  // The original disappears and every transfer exec would fail: opening must
  // still succeed purely from the already-downloaded preview copy.
  store.delete(WINDOW_B.pathOrUrl);
  const execCount = () => herdr.calls.filter(([c]) => c === "exec").length;
  const before = execCount();
  pm.openSelected();
  await flushWindow();
  const opens = herdr.calls.filter(([m]) => m === "openOverlay");
  assert.equal(opens.length, 1, "exactly one Quick Look window");
  assert.equal(opens[0][1].props.item.displayPath, WINDOW_B.pathOrUrl);
  assert.equal(opens[0][1].props.item.relPath, pm.preview.relPath, "opens the local preview copy, not a fresh cache result");
  assert.equal(execCount(), before, "no re-fetch: zero exec while the preview is cached");
  const rec = () => JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json")).entries.find((e) => e.original === WINDOW_B.pathOrUrl);
  assert.notEqual(rec().previewOnly, true, "the opened preview became viewing history");
});

test("main.js: an invalidateOpen() while the promotion is suspended drops the stale open - no overlay, no exec", async () => {
  const { store, fs } = fsMock();
  const pngExec = execWithPng(store);
  const execLog = [];
  const herdr = herdrMock({ exec: async (cmd, args, o) => { execLog.push([cmd, args]); return pngExec(cmd, args, o); } }, store);
  // Suspend promoteCachedEntry INSIDE its queued transaction. The gate MUST be
  // installed BEFORE loadModule: main.js captures the herdr bindings at link
  // time, so mutating herdr.writeTextFile afterwards is never seen by the
  // module. It fires on every index.json save that carries a text snapshot
  // (expected !== null): the preview commit writes with expected===null and
  // never blocks, while the promotion's previewOnly flip always saves against
  // the preview's snapshot.
  const baseWtf = herdr.writeTextFile;
  let gate = null;
  herdr.writeTextFile = async (p, text, expected) => {
    if (p.endsWith("/data/loupe/index.json") && expected !== null && gate) await gate.promise;
    return baseWtf(p, text, expected);
  };
  const calls = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(calls) }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, write_to_clipboard() {}, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks.splice(0));
  const pm = inst.panelMode;
  pm.items = [WINDOW_B];
  pm.selected = 0;
  pm.ensurePreview(cx);
  await Promise.all(tasks.splice(0));
  assert.ok(pm.preview?.cacheFile && pm.preview?.width, "the panel preview is fully cached locally");
  const opens = () => herdr.calls.filter(([m]) => m === "openOverlay");

  // Arm the gate BEFORE the first open: its promotion suspends on the gate.
  gate = Promise.withResolvers();
  const execBefore = execLog.length;
  const opening = pm.openSelected();
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(opens().length, 0, "the open is suspended inside the promotion");
  pm.invalidateOpen(); // The panel hid / a newer request invalidates it.
  gate.resolve();
  await opening;
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(opens().length, 0, "the invalidated open never pops a window");
  assert.equal(execLog.length, execBefore, "the invalidated open triggers no exec either");
});

test("main.js: a vanished preview cache falls back to a re-cached open with the dead pointer stripped", async () => {
  const { store, fs } = fsMock();
  store.set(WINDOW_B.pathOrUrl, PNG);
  // execWithPng does NOT record into herdr.calls (only the default mock exec
  // does): wrap it so the transfer markers are observable for the assertions.
  const pngExec = execWithPng(store);
  const execLog = [];
  const herdr = herdrMock({ exec: async (cmd, args, o) => { execLog.push([cmd, args]); return pngExec(cmd, args, o); } }, store);
  const calls = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(calls) }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, write_to_clipboard() {}, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks.splice(0));
  const pm = inst.panelMode;
  pm.items = [WINDOW_B];
  pm.selected = 0;
  pm.ensurePreview(cx);
  await Promise.all(tasks.splice(0));
  assert.ok(pm.preview?.cacheFile && pm.preview?.width, "the panel preview is fully cached locally");
  // Make the strip load-bearing: a HIST/HIST merge puts the preview's cache
  // pointer and size ON the list item itself. With the dead relPath/cacheFile
  // present, openSelected must strip them or popWindow would pop a dead copy.
  pm.items = [{ ...WINDOW_B, cacheFile: pm.preview.cacheFile, relPath: pm.preview.relPath, width: pm.preview.width, height: pm.preview.height }];
  // The cached preview copy vanishes (delete/evict) while the ORIGINAL stays:
  // promoteCachedEntry must return false and the fallback must not pop the
  // item through its now-dead relPath/cacheFile pointer.
  store.delete(`/root/.config/herdr-app/data/loupe/${pm.preview.cacheFile}`);
  // The preview's OWN transfer already ran during ensurePreview; only exec
  // AFTER the open counts as the fallback's re-fetch.
  const execAfterPreview = execLog.length;
  pm.openSelected();
  await Promise.all(tasks.splice(0));
  for (let i = 0; i < 20; i++) await flushWindow();
  const opens = herdr.calls.filter(([m]) => m === "openOverlay");
  assert.equal(opens.length, 1, "exactly one Quick Look window");
  const openedItem = opens[0][1].props.item;
  assert.equal(openedItem.displayPath, WINDOW_B.pathOrUrl);
  assert.ok(openedItem.cacheFile && openedItem.relPath, "the fallback re-cached a fresh copy before popping");
  // The re-cache transfer ran (loupe-stat/alloc/copy): without the pointer
  // strip, popWindow would have popped the dead relPath with zero exec.
  assert.ok(execLog.slice(execAfterPreview).some(([cmd, args]) => cmd === "sh" && args?.[2] === "loupe-copy"), "the fallback re-fetched from the source (exec ran after the open)");
  assert.ok(store.has(`/root/.config/herdr-app/data/loupe/${openedItem.cacheFile}`), "the re-cached copy exists on disk again");
  const rec = () => JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json"))
    .entries.find((e) => e.original === WINDOW_B.pathOrUrl);
  assert.notEqual(rec().previewOnly, true, "the re-cached open became viewing history");
});

const windowWarnings = (herdr) => herdr.calls.filter(([c, n]) => c === "notify" && n.level === "warning").map(([, n]) => [n.title, n.body]);

test("main.js WindowMode: user pages to B during a refresh - the refresh does not discard B", async (t) => {
  for (const [order, pageBeforeScan, copyBeforeScan] of [
    ["refresh finishes before B", false, false],
    ["B finishes before refresh", false, true],
    ["refresh starts with B already loading", true, false],
  ]) {
    await t.test(order, async () => {
      const store = new Map();
      store.set(WINDOW_A.pathOrUrl, PNG);
      store.set(WINDOW_B.pathOrUrl, PNG_B);
      const scan = Promise.withResolvers();
      const copy = Promise.withResolvers();
      const a = shownItem(); // Opening a cached image does not schedule an auto-scan.
      const exec = windowExec(store);
      let scanStarted = false, copyStarted = false;
      const herdr = herdrMock({
        props: () => ({ mode: "window", overlay: "ov1", item: a }),
        focused: windowFocus,
        hc: async () => {
          scanStarted = true;
          await scan.promise;
          // hc supplies oldest-to-newest lines; discovery produces [B, A].
          return stdout("/tmp/a.png\n/tmp/b.png\n");
        },
        exec: async (cmd, args, opts) => {
          if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_B.pathOrUrl) {
            copyStarted = true;
            await copy.promise;
          }
          return exec(cmd, args, opts);
        },
      }, store);
      const { wm, tasks } = await makeWindowMode(herdr, store);
      wm.gallery = [WINDOW_A, WINDOW_B];
      wm.index = 0;
      assert.equal(tasks.length, 0, "no initialization scan can race the test");
      if (pageBeforeScan) {
        wm.page(1);
        await flushWindow();
        assert.ok(copyStarted && wm.loading);
      }
      wm.refresh();
      const scanTask = tasks.at(-1);
      if (!pageBeforeScan) {
        await flushWindow();
        assert.ok(scanStarted && wm.scanning, "refresh started before user paging");
        wm.page(1);
      }
      const copyTask = tasks[pageBeforeScan ? 0 : 1];
      await flushWindow();
      assert.ok(scanStarted && wm.scanning && copyStarted && wm.loading);
      assert.equal(wm.index, 1);
      assert.equal(wm.item, a, "the canvas still shows A while B loads");
      const loadSeq = wm.loadSeq;

      if (copyBeforeScan) {
        copy.resolve();
        await copyTask;
        assert.equal(wm.item.displayPath, WINDOW_B.pathOrUrl);
        assert.equal(wm.scanning, true);
      }
      scan.resolve();
      await scanTask;
      const afterScan = [wm.index, wm.loadSeq, wm.loading, wm.item.displayPath];
      copy.resolve();
      await Promise.all(tasks);
      assert.deepEqual(Array.from(wm.gallery, (entry) => entry.pathOrUrl), [WINDOW_B.pathOrUrl, WINDOW_A.pathOrUrl]);
      assert.equal(afterScan[1], loadSeq, "refresh did not start a replacement load");
      assert.deepEqual(afterScan, [0, loadSeq, !copyBeforeScan, copyBeforeScan ? WINDOW_B.pathOrUrl : WINDOW_A.pathOrUrl]);
      assert.equal(wm.gallery[wm.index]?.pathOrUrl, WINDOW_B.pathOrUrl);
      assert.equal(wm.item.displayPath, WINDOW_B.pathOrUrl, "the user's B landed on the canvas");
      assert.equal(wm.loading, false);
    });
  }
});

test("main.js WindowMode: empty scan result withdraws in-flight loads (late image never backfills)", async () => {
  const store = new Map();
  const scan = Promise.withResolvers();
  const copy = Promise.withResolvers();
  const exec = windowExec(store);
  let copyStarted = false;
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1" }),
    focused: windowFocus,
    hc: async () => scan.promise,
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-copy") {
        copyStarted = true;
        await copy.promise;
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const { wm, tasks } = await makeWindowMode(herdr, store);
  await flushWindow();
  assert.ok(wm.scanning, "the empty window's auto-scan is held at hc");
  wm.gallery = [WINDOW_A];
  wm.select(0);
  await flushWindow();
  assert.ok(copyStarted && wm.loading, "A's actual cache transfer is also held");
  scan.resolve(stdout());
  await tasks[1]; // The scan, spawned by the window's bootstrap task.
  const empty = [wm.gallery.length, wm.index, wm.loading];
  copy.resolve();
  await Promise.all(tasks);
  assert.equal(wm.item, null, "the late load did not backfill into the emptied window");
  assert.deepEqual(empty, [0, -1, false], "the scan reset the gallery, index and pending load before the copy returned");
});

test("main.js WindowMode: empty scan keeps the shown image; a late load never overwrites it", async () => {
  const store = new Map();
  const scan = Promise.withResolvers();
  const copy = Promise.withResolvers();
  const a = shownItem(); // A is already displayed (e.g. opened via a link cache).
  const exec = windowExec(store);
  let scanStarted = false, bStarted = false;
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: a }),
    focused: windowFocus,
    hc: async () => { scanStarted = true; await scan.promise; return stdout(); },
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_B.pathOrUrl) {
        bStarted = true;
        await copy.promise;
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const { wm, tasks } = await makeWindowMode(herdr, store);
  wm.item = a;
  wm.gallery = [WINDOW_A, WINDOW_B];
  wm.index = 0;
  assert.equal(tasks.length, 0, "no initialization scan can race the test");
  wm.refresh();
  const scanTask = tasks[0];
  wm.select(1); // Start loading B; held inside its cache transfer.
  await flushWindow();
  assert.ok(scanStarted && wm.scanning && bStarted && wm.loading);
  assert.equal(wm.item, a, "the canvas still shows A while B loads");

  scan.resolve(stdout());
  await scanTask;
  assert.equal(wm.gallery.length, 0, "the empty scan cleared the gallery");
  assert.equal(wm.index, -1, "the page index reset");
  assert.equal(wm.targetKey, null);
  assert.equal(wm.loading, false, "the in-flight B load was withdrawn");
  assert.equal(wm.item, a, "the already-shown A stays on the canvas");

  copy.resolve();
  await Promise.all(tasks);
  assert.equal(wm.item, a, "B resolved late and did NOT overwrite the canvas");
  assert.equal(wm.index, -1);
});

test("main.js WindowMode: refresh re-verifies a same-path overwrite of different length and keeps the zoom", async () => {
  const store = new Map();
  const calls = [];
  // Complete, fully decodable PNGs (valid IHDR/IDAT/IEND + CRC32, verified
  // with an independent decoder): a black 40x50 (86 bytes) and a white 30x35
  // (94 bytes), so the overwrite changes the byte length like a real
  // generator rewrite does AND the refreshed image is smaller on BOTH axes
  // (at 2x: an 80x100 draw shrinks to 60x70), which tightens every pan bound.
  const first = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACgAAAAyCAIAAACh0Q7HAAAAHUlEQVR42u3BMQEAAADCoPVPbQsvoAAAAAAAgL8BF6IAAd9J4t0AAAAASUVORK5CYII=", "base64"));
  store.set(WINDOW_A.pathOrUrl, first);
  store.set(WINDOW_B.pathOrUrl, PNG_B);
  const replacement = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAB4AAAAjCAIAAAAMti2GAAAAJUlEQVR42u3MMQEAAAwCIPuX1hS7BgFIz0StVqvVarVarVY/rwcwJ0Jnh2oZlAAAAABJRU5ErkJggg==", "base64"));
  assert.ok(replacement.length !== first.length, "the overwrite must change the byte length");
  let payload = first;
  const exec = windowExec(store);
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: shownItem() }),
    focused: windowFocus,
    hc: async () => stdout(WINDOW_A.pathOrUrl + "\n" + WINDOW_B.pathOrUrl + "\n"),
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[3] === WINDOW_A.pathOrUrl) {
        if (args[2] === "loupe-stat") return stdout("1700000000\t" + payload.length + "\n");
        if (args[2] === "loupe-copy") {
          store.set(args[4], payload);
          return stdout(payload.length + "\n");
        }
      }
      if (cmd === "sh" && args[2] === "loupe-stat" && args[3] === WINDOW_B.pathOrUrl) {
        return stdout("1700000000\t" + PNG_B.length + "\n");
      }
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_B.pathOrUrl) {
        store.set(args[4], PNG_B);
        return stdout(PNG_B.length + "\n");
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const { inst, wm, tasks } = await makeWindowMode(herdr, store, { calls });
  wm.gallery = [WINDOW_B, WINDOW_A];
  wm.select(1);
  await tasks[0];
  const firstRelPath = wm.item.relPath;
  assert.deepEqual(store.get(herdr.appHome() + "/" + firstRelPath), first);
  assert.deepEqual([wm.item.width, wm.item.height], [40, 50]);
  // A MEASURED canvas on which this image fits at scale exactly 1 (56x66 >=
  // 40+16 x 50+16), so zoomBy(2) lands on manual 2x - and at 2x the 80x100
  // draw OVERFLOWS the canvas, so the real mouse handlers below can genuinely
  // start a drag.
  wm.viewport = { width: 56, height: 66 };
  wm.zoomBy(2);
  assert.deepEqual([wm.mode, wm.scale], ["manual", 2], "the measured canvas fits at scale 1, so 2x is a real zoom-in");
  inst.render();
  // The canvas is the ONLY element registering on_mouse_move, and its
  // on_mouse_down sits immediately before it (the top bar's buttons register
  // same-named handlers that only stop propagation).
  const moveIdx = calls.findIndex(([m]) => m === "on_mouse_move");
  assert.ok(moveIdx > 0, "the canvas registered on_mouse_move");
  const downIdx = calls.slice(0, moveIdx).reduce((acc, c, i) => (c[0] === "on_mouse_down" ? i : acc), -1);
  assert.ok(downIdx >= 0, "the canvas registered on_mouse_down");
  const mouseDown = calls[downIdx].at(-1);
  const mouseMove = calls[moveIdx].at(-1);
  // A REAL drag through the registered handlers: press inside the canvas and
  // move - the oversized image yields a legal non-zero pan (inside the 80x100
  // draw's +/-12 x / +/-17 y bounds). The SMALLER refreshed image must clamp
  // it tighter (+/-2) and end the drag.
  mouseDown({ position: { x: 10, y: 10 } }, { stop_propagation() {} });
  assert.equal(wm.dragging, true, "the real press starts the drag (the image overflows the canvas at 2x)");
  mouseMove({ position: { x: 6, y: 3 }, pressed_button: "left" });
  assert.deepEqual([wm.panX, wm.panY], [-4, -7], "the real drag pans within the bigger image's bounds");
  const refreshId = calls.findIndex(([m, v]) => m === "id" && v === "lp-refresh");
  assert.notEqual(refreshId, -1);
  const clickRefresh = calls.slice(refreshId).find(([m]) => m === "on_click")[1];

  payload = replacement; // Same mtime, new size: the stat key changes.
  clickRefresh({}, {});
  await tasks[1]; // The scan spawns the image load.
  assert.ok(tasks[2], "refresh re-triggered the load for the matched entry");
  await tasks[2];
  assert.deepEqual({
    newRelPath: wm.item.relPath !== firstRelPath,
    dims: [wm.item.width, wm.item.height],
    page: wm.index,
    zoom: [wm.mode, wm.scale],
  }, { newRelPath: true, dims: [30, 35], page: 1, zoom: ["manual", 2] });
  assert.equal(wm.dragging, false, "the same-item refresh ends the drag");
  assert.deepEqual([wm.panX, wm.panY], [-2, -2],
    "the smaller refreshed image clamps the real drag's pan (-4,-7) to its tighter new bounds (+/-2)");
  assert.deepEqual(store.get(herdr.appHome() + "/" + wm.item.relPath), replacement);
  assert.equal(wm.item.displayPath, WINDOW_A.pathOrUrl);
  assert.equal(wm.loading, false);
  assert.deepEqual(windowWarnings(herdr), []);

  wm.page(1);
  await tasks[3];
  assert.equal(wm.item.displayPath, WINDOW_B.pathOrUrl);
  assert.deepEqual([wm.item.width, wm.item.height], [9, 7]);
  assert.equal(wm.mode, "fit", "changing pages still resets the view");

  // Page back to A with a PLAIN read: the stat key now matches the refreshed
  // copy, so the ordinary cache hit shows the NEW image.
  wm.page(-1);
  await tasks[4];
  assert.equal(wm.item.displayPath, WINDOW_A.pathOrUrl);
  assert.deepEqual([wm.item.width, wm.item.height], [30, 35], "paging back to A shows the refreshed image, not the stale base copy");
  assert.notEqual(wm.item.relPath, firstRelPath, "the plain read served the refreshed copy, not the old stat file");
  assert.deepEqual(store.get(herdr.appHome() + "/" + wm.item.relPath), replacement);
  assert.equal(wm.loading, false);
  assert.deepEqual(windowWarnings(herdr), []);
});

test("main.js WindowMode: refresh forces the cache within 60s; ordinary paging still fast-hits", async (t) => {
  let now = WINDOW_NOW;
  const { fs: memoryFs, store } = fsMock();
  store.set(WINDOW_A.pathOrUrl, PNG);
  store.set(WINDOW_B.pathOrUrl, PNG);
  const calls = [], targets = [], tasks = [];
  let cacheFile = null, destReads = 0, copies = 0;
  const baseRead = memoryFs.readFile;
  memoryFs.readFile = async (path, ...args) => {
    if (cacheFile && path.endsWith("/" + cacheFile)) destReads++;
    return baseRead(path, ...args);
  };
  const baseExec = windowExec(store);
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: shownItem() }),
    focused: windowFocus,
    hc: async () => stdout(WINDOW_A.pathOrUrl + "\n" + WINDOW_B.pathOrUrl + "\n"),
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-stat") {
        return stdout(`1000\t${PNG.length}\n` + (cacheFile ? `#cached\n${cacheFile}\t${PNG.length}\n` : ""));
      }
      if (cmd === "sh" && args[2] === "loupe-copy") copies++;
      return baseExec(cmd, args, opts);
    },
  }, store);
  const ctx = makeContext({ Date: { now: () => now } });
  const mocks = { herdr, "fs/promises": memoryFs, ...gpui(calls) };
  const cache = (await loadModule("cache.js", ctx, mocks)).namespace;
  // Observe the exact argument at the import boundary, but delegate to the
  // REAL cache: both force propagation and its fast-hit effect are tested.
  mocks["./cache.js"] = { ...cache, cacheImageSource(target, ...args) {
    targets.push({ ...target });
    return cache.cacheImageSource(target, ...args);
  } };
  const main = new vm.SourceTextModule(fs.readFileSync(new URL("../mods/loupe/main.js", import.meta.url), "utf8"), { context: ctx });
  await main.link(async (specifier) => {
    if (specifier.startsWith("./") && !mocks[specifier]) return loadModule(specifier.slice(2), ctx, mocks);
    const exports = mocks[specifier];
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context: ctx });
  });
  await main.evaluate();
  const cx = { focus_handle: () => ({ focus() {} }), notify() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.namespace.default(); inst.init({}, cx);
  t.after(async () => { await Promise.all(tasks); await inst.close(); });
  const wm = inst.windowMode;
  wm.gallery = [WINDOW_A, WINDOW_B];
  wm.select(0, true);
  assert.equal(tasks.length, 1);
  await tasks[0];
  assert.equal(targets.length, 1);
  assert.equal(targets[0].force, undefined);
  const first = wm.item;
  cacheFile = first.cacheFile;
  assert.equal(first.cachedAt, WINDOW_NOW);
  assert.equal(copies, 1);
  const writes = () => herdr.calls.filter(([name]) => name === "writeTextFile").length;
  assert.equal(writes(), 1);

  now += 5_000;
  wm.page(1); await tasks[1];
  assert.equal(targets.length, 2);
  assert.equal(targets[1].force, undefined);
  assert.equal(wm.item.displayPath, WINDOW_B.pathOrUrl);
  assert.equal(copies, 2);
  assert.equal(writes(), 2);
  now += 5_000;
  wm.page(-1); await tasks[2];
  assert.equal(targets.length, 3);
  assert.equal(targets[2].force, undefined, "ordinary paging does not force the cache");
  assert.equal(wm.item.cacheFile, cacheFile);
  assert.equal(wm.item.cachedAt, first.cachedAt, "ordinary paging keeps the throttled access time");
  assert.equal(destReads, 0, "ordinary paging skips full cached-image reads");
  assert.equal(writes(), 2, "ordinary paging skips the index rewrite within 60s");

  now += 5_000;
  inst.render();
  const refreshId = calls.findIndex(([name, id]) => name === "id" && id === "lp-refresh");
  assert.notEqual(refreshId, -1);
  const clickRefresh = calls.slice(refreshId).find(([name]) => name === "on_click")[1];
  clickRefresh({}, cx);
  assert.equal(wm.scanning, true);
  await tasks[3];
  assert.equal(tasks.length, 5, "refresh schedules exactly one matched-item load");
  await tasks[4];
  assert.equal(targets.length, 4);
  assert.equal(targets[3].pathOrUrl, WINDOW_A.pathOrUrl);
  assert.equal(targets[3].force, true, "WindowMode.refresh must pass force:true through select to cacheImageSource");
  assert.equal(wm.item.cacheFile, cacheFile, "unchanged mtime/size keeps the same cache key");
  assert.ok(destReads >= 1, "forced refresh re-validates the cached bytes instead of fast-hitting");
  assert.equal(writes(), 3, "forced refresh re-commits the index within 60s");
  assert.equal(wm.item.cachedAt, now);
  assert.equal(copies, 2, "a valid cached copy is reused without another transfer");
  assert.equal(wm.loading, false);
  assert.equal(wm.scanning, false);
  assert.deepEqual(windowWarnings(herdr), []);
});

test("main.js WindowMode: refresh keeps the shown image by machine+path identity (remote focus, non-first index)", async () => {
  const store = new Map();
  const brain = "/mock-home/.gemini/antigravity-cli/brain";
  store.set(brain, true);
  const same = brain + "/run/same.png";
  const remote = "vps/t7";
  const shown = shownItem({ pathOrUrl: same, machine: remote });
  const herdr = herdrMock({
    home: () => "/mock-home",
    props: () => ({ mode: "window", overlay: "ov1", item: shown }),
    focused: windowFocus, spaces: () => [{ id: "s1", machine: remote }],
    hc: async () => stdout(same + "\n"),
    // The newer LOCAL file with the same path must be ranked ahead of the
    // focused REMOTE terminal entry, not mistaken for the shown cached item.
    exec: windowExec(store, (dir) => dir === brain ? "1700000001\t" + PNG.length + "\t" + same + "\n" : ""),
  }, store);
  const { wm, tasks } = await makeWindowMode(herdr, store);
  wm.refresh();
  await tasks[0]; // The re-verification load for the matched remote entry.
  await Promise.all(tasks);
  assert.deepEqual(Array.from(wm.gallery, ({ machine, pathOrUrl }) => [machine, pathOrUrl]), [[null, same], [remote, same]]);
  assert.equal(wm.index, 1, "refresh retained the non-first entry from the correct machine");
  assert.equal(wm.item.displayPath, shown.displayPath);
  assert.equal(wm.item.machine, remote, "the canvas kept the correct machine's cached image");
});

test("main.js WindowMode: raw C:\\a.png from a directory scan matches the forward-slash canvas item; zoom kept, no select(0)", async () => {
  // The terminal shows NO image at all: only the local Windows DIRECTORY scan
  // can find the shown file, and PowerShell reports drive paths with RAW
  // backslashes (C:\dir\a.png). The cached canvas item carries forward
  // slashes (C:/dir/a.png), so the identity fold is the ONLY thing that can
  // match them - a raw comparison would fall through to select(0), jump to
  // the first entry and reset the manual zoom. The matched entry is the
  // NON-first one (a newer file ranks ahead), proving no index-0 reset.
  const store = new Map();
  store.set("C:/work", true);
  const win = "C:\\dir\\a.png";
  const exec = windowExec(store);
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: shownItem({ pathOrUrl: "C:/dir/a.png" }) }),
    // The focused cwd IS the Windows directory, so scanDirs takes the drive
    // branch and runs the PowerShell scan (never POSIX find) for it.
    focused: () => ({ space: "s1", terminal: "t1", cwd: "C:\\work" }),
    spaces: () => [{ id: "s1", machine: null }],
    // The terminal carries no image: the match must come from the directory
    // scan, whose entries keep their raw backslash spelling.
    hc: async () => stdout(),
    exec: async (cmd, args, opts) => {
      if (cmd === "powershell.exe") {
        // Directory-scan result; a.png is deliberately NOT the first entry.
        return stdout("1700000002\t" + PNG_B.length + "\tC:\\dir\\newer.png\n"
          + "1700000001\t" + PNG.length + "\t" + win + "\n");
      }
      if (cmd === "sh" && args[3] === win) {
        // The re-verified load of the matched entry runs on the RAW
        // backslash path, exactly as a real directory entry arrives.
        if (args[2] === "loupe-stat") return stdout("1700000001\t" + PNG.length + "\n");
        if (args[2] === "loupe-copy") { store.set(args[4], PNG); return stdout(PNG.length + "\n"); }
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const { wm, tasks } = await makeWindowMode(herdr, store);
  wm.zoomBy(2); // engage manual zoom (scale=2) from fit
  assert.deepEqual([wm.mode, wm.scale], ["manual", 2], "precondition: manual zoom at 2x");
  wm.refresh();
  await tasks[0]; // scan + the re-verification load for the matched entry
  await Promise.all(tasks);
  assert.equal(wm.index, 1, "the raw-backslash scan entry matched the forward-slash canvas item at index 1 (no select(0) reset)");
  assert.equal(wm.gallery[wm.index]?.pathOrUrl, win, "the matched gallery entry is the raw C:\dir\a.png");
  assert.equal(wm.item.displayPath, win,
    "load succeeded: the canvas item keeps the RAW directory-scan path (displayPath echoes target.pathOrUrl with backslashes intact - a forward-slash displayPath is NOT the success criterion)");
  assert.deepEqual([wm.item.width, wm.item.height], [3, 5], "still the 3x5 image, not a different file");
  assert.deepEqual([wm.mode, wm.scale], ["manual", 2], "the manual zoom is preserved (no fit reset)");
  assert.equal(wm.loading, false);
  assert.deepEqual(windowWarnings(herdr), [], "no load failure");
});

test("main.js WindowMode: paging to a failing image warns and rolls back (including the deadline)", async (t) => {
  await t.test("B is missing after refresh reorders the gallery", async () => {
    const store = new Map();
    store.set("/tmp/a.png", PNG);
    store.set("/tmp/b.png", PNG_B);
    store.set("/tmp/c.png", PNG);
    const scan = Promise.withResolvers();
    let missing = Promise.withResolvers();
    const exec = windowExec(store);
    let reads = 0, probedB = false;
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1" }), focused: windowFocus,
      hc: async () => ++reads === 1 ? stdout("/tmp/c.png\n/tmp/b.png\n/tmp/a.png\n") : scan.promise,
      exec: async (cmd, args, opts) => {
        if (cmd === "sh" && args[2] === "loupe-stat" && args[3] === WINDOW_B.pathOrUrl) {
          probedB = true;
          return missing.promise;
        }
        return exec(cmd, args, opts);
      },
    }, store);
    const { wm, tasks } = await makeWindowMode(herdr, store);
    await flushWindow();
    assert.equal(wm.index, 0);
    assert.equal(wm.item?.displayPath, WINDOW_A.pathOrUrl, "A's real cache copy is shown before paging");
    assert.equal(wm.gallery[1]?.pathOrUrl, WINDOW_B.pathOrUrl);
    wm.refresh();
    const scanTask = tasks.at(-1);
    wm.page(1);
    await flushWindow();
    assert.ok(wm.loading && probedB, "B is awaiting its file probe");
    assert.equal(wm.index, 1);
    scan.resolve(stdout("/tmp/a.png\n/tmp/c.png\n/tmp/b.png\n"));
    await scanTask;
    assert.equal(wm.gallery[2]?.pathOrUrl, WINDOW_A.pathOrUrl, "the refreshed gallery moved A to index 2");
    missing.resolve({ code: 2, stdout: "", stderr: "no such file or directory" });
    await Promise.all(tasks);
    assert.equal(wm.gallery[wm.index]?.pathOrUrl, WINDOW_A.pathOrUrl, "failed page uses A's index in the latest gallery");
    assert.equal(wm.item.displayPath, WINDOW_A.pathOrUrl);
    assert.equal(wm.targetKey, wm.itemIdentity(wm.item), "the next refresh will also target A");
    assert.deepEqual(windowWarnings(herdr), [["Loupe", "local image not found or unreadable"]]);
    assert.equal(wm.loading, false);

    // An unresolved B probe does not block the user from paging back to A.
    missing = Promise.withResolvers();
    probedB = false;
    wm.page(1);
    await flushWindow();
    assert.ok(wm.loading && probedB);
    assert.equal(wm.index, 0);
    wm.page(-1);
    assert.equal(wm.index, 2);
    missing.resolve({ code: 2, stdout: "", stderr: "no such file or directory" });
    await Promise.all(tasks);
    assert.equal(wm.item.displayPath, WINDOW_A.pathOrUrl);
    assert.equal(windowWarnings(herdr).length, 1, "a superseded failure does not warn");
  });

  await t.test("B reaches the view at the deadline", async () => {
    const store = new Map();
    let now = WINDOW_NOW;
    const a = shownItem();
    const herdr = herdrMock({ props: () => ({ mode: "window", overlay: "ov1", item: a }), exec: windowExec(store) }, store);
    const write = herdr.writeTextFile;
    // The real cache transaction publishes B, then the deadline expires
    // before the result reaches WindowMode. No real timer or sleep is needed.
    herdr.writeTextFile = async (...args) => { await write(...args); now += 25_000; };
    const { wm, tasks } = await makeWindowMode(herdr, store, { now: () => now });
    wm.gallery = [WINDOW_A, WINDOW_B];
    wm.index = 0;
    wm.page(1);
    await tasks[0];
    const index = JSON.parse(store.get(herdr.appHome() + "/data/loupe/index.json"));
    assert.equal(index.entries[0].original, WINDOW_B.pathOrUrl, "B was published before the view rejected the late result");
    assert.equal(windowWarnings(herdr).length, 1, "a result arriving at the deadline must warn");
    assert.equal(windowWarnings(herdr)[0][0], "Loupe");
    assert.match(windowWarnings(herdr)[0][1], /timed out/i);
    assert.equal(wm.item, a);
    assert.equal(wm.index, 0);
    assert.equal(wm.targetKey, wm.itemIdentity(a));
    assert.equal(wm.loading, false);
  });
});

test("main.js WindowMode: narrow top bar (420px / 336px) splits into two rows with wired controls", async () => {
  // Keep each builder's attributes and the children actually attached to it.
  const mkEl = (kind) => () => {
    const el = new Proxy({ kind, kids: [], attrs: new Map() }, {
      get(node, prop) {
        if (prop in node || prop === "then") return node[prop];
        return (arg) => {
          if (prop === "child") node.kids.push(arg);
          else node.attrs.set(prop, arg);
          return el;
        };
      },
    });
    return el;
  };
  const navIds = ["lp-prev", "lp-page-index", "lp-next", "lp-refresh", "lp-close"];
  const actionIds = ["lp-minus", "lp-plus", "lp-fit", "lp-one", "lp-jump", "lp-reveal", "lp-copy-img", "lp-copy"];
  const idOf = (node) => node?.attrs?.get("id");
  const idsOf = (row) => row.kids.map(idOf).filter(Boolean);
  const readouts = (nodes) => [
    nodes.some((node) => node.kids?.includes("3x5")),
    nodes.some((node) => node.attrs?.get("w") === 44),
  ];
  for (const appZoom of [1, 1.25]) {
    const width = (420 / appZoom) + "px";
    const store = new Map();
    store.set("/tmp/a.png", PNG);
    store.set("/tmp/b.png", PNG_B);
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item: shownItem() }),
      settings: () => ({ zoom: appZoom }),
      focused: windowFocus, spaces: () => [{ id: "s1", machine: null }],
      hc: async () => stdout("/tmp/a.png\n/tmp/b.png\n"),
      exec: windowExec(store),
    }, store);
    const ctx = makeContext({ Date: { now: () => WINDOW_NOW } });
    const mocks = {
      herdr, "fs/promises": fsMock(store).fs,
      "gpui-kit": { View: class {}, div: mkEl("div"), svg: mkEl("svg"), image: mkEl("image") },
      "gpui-base": {
        v_flex: mkEl("v_flex"), h_flex: mkEl("h_flex"),
        Scrollbar: { vertical: mkEl("scrollbar") }, ScrollHandle: { new: () => ({}) },
        Popup: { new: mkEl("popup") },
      },
    };
    const main = (await loadModule("main.js", ctx, mocks, { fresh: true })).namespace;
    const tasks = [], copySeen = [];
    const cx = {
      focus_handle: () => ({ focus() {} }), notify() {},
      write_to_clipboard(text) { copySeen.push(text); },
      spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
    };
    const inst = new main.default();
    inst.init({}, cx);
    const wm = inst.windowMode;
    wm.gallery = [WINDOW_A, WINDOW_B];
    wm.index = 0;

    if (appZoom === 1) {
      wm.winWidth = 900;
      const [wide] = inst.render().kids;
      assert.equal(wide.kind, "h_flex", "wide top bar is a single row");
      assert.deepEqual(idsOf(wide).sort(), [...navIds, ...actionIds].sort(), "wide row keeps every control");
      assert.deepEqual(readouts(wide.kids), [true, true], "wide row retains both metadata readouts");
    }

    wm.winWidth = 420;
    const [bar] = inst.render().kids;
    assert.equal(bar.kind, "v_flex", width + ": the top bar stacks its rows");
    assert.deepEqual(bar.kids.map((row) => row.kind), ["h_flex", "h_flex"], width + ": exactly two direct rows");
    const [nav, actions] = bar.kids;
    assert.deepEqual(idsOf(nav), navIds, width + ": row one owns paging, Refresh and close");
    assert.deepEqual(idsOf(actions), actionIds, width + ": row two owns zoom and copy");
    const page = nav.kids.find((node) => idOf(node) === "lp-page-index");
    assert.deepEqual(page.kids, ["1/2"], width + ": row one renders the page count");
    assert.equal(page.attrs.has("on_click"), false, width + ": the page count is read-only");
    const controls = [...nav.kids, ...actions.kids];
    assert.deepEqual(readouts(controls), [false, false], width + ": both metadata readouts fold");
    const title = nav.kids.find((node) => node.kids?.includes("a.png"));
    assert.ok(title?.attrs.has("flex_1") && title.attrs.get("min_w") === 0 && title.attrs.has("overflow_hidden"),
      width + ": the title, not the key controls, can collapse");

    const click = (id) => {
      const onClick = controls.find((node) => idOf(node) === id)?.attrs.get("on_click");
      assert.equal(typeof onClick, "function", width + ": " + id + " is wired");
      onClick({}, cx);
    };
    click("lp-plus");
    assert.deepEqual([wm.mode, wm.scale], ["manual", 1.25], width + ": + engages manual zoom from fit");
    click("lp-one");
    assert.deepEqual([wm.mode, wm.scale], ["manual", 1], width + ": 1:1 pins scale to 1");
    click("lp-minus");
    assert.ok(Math.abs(wm.scale - 0.8) < 1e-9, width + ": - zooms out");
    click("lp-fit");
    assert.equal(wm.mode, "fit", width + ": Fit returns to fit mode");
    click("lp-copy");
    assert.deepEqual(copySeen, [WINDOW_A.pathOrUrl], width + ": copy uses the shown path");
    click("lp-next");
    await Promise.all(tasks.splice(0));
    assert.deepEqual([wm.index, wm.item?.displayPath], [1, WINDOW_B.pathOrUrl], width + ": Next shows B");
    click("lp-prev");
    await Promise.all(tasks.splice(0));
    assert.deepEqual([wm.index, wm.item?.displayPath], [0, WINDOW_A.pathOrUrl], width + ": Prev shows A");
    click("lp-refresh");
    assert.ok(wm.scanning, width + ": Refresh starts a scan");
    await Promise.all(tasks.splice(0)); // The scan schedules the re-verification load.
    assert.equal(tasks.length, 1, width + ": Refresh queues a reload");
    await Promise.all(tasks.splice(0));
    assert.deepEqual([wm.scanning, wm.loading, wm.item?.displayPath], [false, false, WINDOW_A.pathOrUrl],
      width + ": the scan and reload complete with A still shown");
    click("lp-close");
    assert.deepEqual(herdr.calls.filter(([c]) => c === "closeOverlay"), [["closeOverlay", "ov1"]], width + ": close targets this overlay");
  }
});

// ---------------------------------------------------------------------------
// Reviewer must-fix regressions (v0.1.2 round 2) + persistent trigger button.
// ---------------------------------------------------------------------------

test("main.js WindowMode: switching images lands in Fit even when the old image was zoomed and dragged while the new one loads", async () => {
  const store = new Map();
  const copy = Promise.withResolvers();
  const exec = windowExec(store);
  let bStarted = false;
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: { ...shownItem(), width: 800, height: 600 } }),
    focused: windowFocus,
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_B.pathOrUrl) {
        bStarted = true;
        await copy.promise;
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const { wm, tasks } = await makeWindowMode(herdr, store);
  wm.viewport = { width: 400, height: 300 };
  wm.gallery = [WINDOW_A, WINDOW_B];
  wm.index = 0;
  wm.select(1); // B's transfer is held inside its cache copy.
  for (let i = 0; i < 5; i++) await flushWindow();
  assert.ok(bStarted && wm.loading, "B is in flight while A stays on the canvas");

  // The user zooms and drags the STILL-VISIBLE A while B loads.
  wm.setOneToOne();
  wm.zoomBy(2);
  wm.startDrag({ position: { x: 100, y: 100 } });
  wm.moveDrag({ position: { x: 160, y: 140 }, pressed_button: "left" });
  assert.equal(wm.mode, "manual");
  assert.equal(wm.dragging, true);
  assert.notDeepEqual([wm.panX, wm.panY], [0, 0], "precondition: the drag moved A");

  copy.resolve();
  await tasks[0];
  assert.equal(wm.item.displayPath, WINDOW_B.pathOrUrl, "B landed on the canvas");
  assert.deepEqual([wm.mode, wm.scale, wm.panX, wm.panY, wm.dragging],
    ["fit", 1, 0, 0, false], "the new image lands in Fit with a centered, drag-free view");
});

test("main.js PanelMode: a slow Quick Look request that lands after a newer open is dropped", async () => {
  const store = new Map();
  const exec = execWithPng(store);
  const copyA = Promise.withResolvers();
  let aStarted = false;
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: null }],
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_A.pathOrUrl) {
        aStarted = true;
        await copyA.promise;
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const calls = [], tasks = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock(store).fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  pm.items = [WINDOW_A, WINDOW_B];
  pm.selected = 0;
  inst.render();
  const key = recordedHandler(calls, "on_key_down");

  key({ key: "space" }, cx); // Open slow image A: its cache copy is held.
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.ok(aStarted, "A's transfer is in flight");

  pm.selected = 1;
  key({ key: "enter" }, cx); // B opens immediately (its copy is NOT held).
  for (let i = 0; i < 20; i++) await flushWindow();
  const opened = () => herdr.calls.filter(([m]) => m === "openOverlay").map(([, spec]) => spec.props.item.displayPath);
  assert.deepEqual(opened(), [WINDOW_B.pathOrUrl], "B's window opened first");

  copyA.resolve(); // A's late result must NOT open a second window.
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(opened().length, 1, "the superseded A request did not open or re-open a window");
});

test("main.js PanelMode: a superseded Quick Look request that FAILS late stays silent", async () => {
  const store = new Map();
  const exec = execWithPng(store);
  const copyA = Promise.withResolvers();
  let aStarted = false;
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: null }],
    exec: async (cmd, args, opts) => {
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_A.pathOrUrl) {
        aStarted = true;
        await copyA.promise;
        return { code: 2, stdout: "", stderr: "no such file or directory" };
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const calls = [], tasks = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock(store).fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {},
    timer: { every() {} },
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  const pm = inst.panelMode;
  pm.items = [WINDOW_A, WINDOW_B];
  pm.selected = 0;
  inst.render();
  const key = recordedHandler(calls, "on_key_down");

  key({ key: "space" }, cx); // Open slow image A: its cache copy is held.
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.ok(aStarted, "A's transfer is in flight");

  pm.selected = 1;
  key({ key: "enter" }, cx); // B opens immediately (its copy is NOT held).
  for (let i = 0; i < 20; i++) await flushWindow();
  const opened = () => herdr.calls.filter(([m]) => m === "openOverlay").map(([, spec]) => spec.props.item.displayPath);
  assert.deepEqual(opened(), [WINDOW_B.pathOrUrl], "B's window opened first");

  copyA.resolve(); // A fails LATE: superseded, so the warning must stay silent.
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(opened().length, 1, "the superseded A request did not open a window");
  assert.deepEqual(windowWarnings(herdr), [], "the stale failure never warns");
});

test("main.js PanelMode: a hidden gallery behind the visible trigger is invisible - no scans, late opens dropped", async () => {
  const store = new Map();
  const exec = execWithPng(store);
  const copyA = Promise.withResolvers();
  const copyB = Promise.withResolvers();
  let aStarted = false, bStarted = false, findCalls = 0;
  const row = (panel) => ({ id: "sheet", type: "container", children: [
    { id: "sidebar-footer-row", type: "row", children: [
      { id: "sidebar-footer", type: "block", content: { mod: "statusbar" } },
      { id: "loupe-trigger", type: "block", content: { mod: "loupe", props: { mode: "trigger" } } },
    ] },
    panel,
  ] });
  const hidden = { id: "loupe", type: "block", hidden: true, content: { mod: "loupe" } };
  const shown = { id: "loupe", type: "block", content: { mod: "loupe" } };
  let panelLayout = row(hidden);
  const herdr = herdrMock({
    checking: () => false, props: () => ({}),
    layout: () => panelLayout,
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/work" }),
    spaces: () => [{ id: "s1", machine: null }],
    exec: async (cmd, args, opts) => {
      if (cmd === "find") findCalls++;
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_A.pathOrUrl) {
        aStarted = true;
        await copyA.promise;
      }
      if (cmd === "sh" && args[2] === "loupe-copy" && args[3] === WINDOW_B.pathOrUrl) {
        bStarted = true;
        await copyB.promise;
      }
      return exec(cmd, args, opts);
    },
  }, store);
  const calls = [], tasks = [];
  let timerCb = null;
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock(store).fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {},
    timer: { every(_ms, cb) { timerCb = cb; return {}; } },
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks); // bootstrap with the gallery hidden: nothing scans
  assert.equal(findCalls, 0, "a hidden gallery never scans, even with a visible trigger");
  assert.equal(inst.panelMode.scanGen, 0);

  // Show the gallery and start a slow Quick Look open for image A.
  panelLayout = row(shown);
  inst.panelMode.items = [WINDOW_A, WINDOW_B];
  inst.panelMode.selected = 0;
  inst.panelMode.openSelected();
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.ok(aStarted, "A's transfer is in flight");

  // Hide the gallery again (the trigger stays): the timer tick must notice,
  // and A's late result must never pop.
  panelLayout = row(hidden);
  timerCb(cx);
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(findCalls, 0, "the hidden panel's timer tick starts no scan");
  assert.equal(inst.panelMode.scanGen, 0);

  // Re-show the panel BEFORE A lands: hiding must have invalidated A's open
  // generation for good, so the late A never pops even while the panel is
  // visible again (the trigger stays resident either way).
  panelLayout = row(shown);

  copyA.resolve();
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(herdr.calls.filter(([m]) => m === "openOverlay").length, 0,
    "the in-flight open never pops, even after the panel hid and showed again");

  // SECOND hide cycle with NO visible timer tick in between: re-show the
  // panel, start slow request B, then hide AGAIN before any visible tick can
  // re-register the tracker. The second hidden detection must still
  // invalidate B - a boolean only refreshed by visible ticks must not gate
  // the invalidation.
  inst.panelMode.selected = 1;
  inst.panelMode.openSelected();
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.ok(bStarted, "B's transfer is in flight");

  panelLayout = row(hidden); // hide again BEFORE the next visible tick
  timerCb(cx);
  panelLayout = row(shown);  // re-show: B lands while the panel is visible

  copyB.resolve();
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(herdr.calls.filter(([m]) => m === "openOverlay").length, 0,
    "the second hide cycle also intercepts B - no late window after two hide/show rounds");
});

test("main.js: Shift chords and held repeats never open or close; bare keys still do", async () => {
  const { store, fs } = fsMock();
  const herdr = herdrMock({ exec: execWithPng(store) }, store);
  const calls = [], tasks = [];
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui(calls) }, { fresh: true })).namespace;
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, stop_propagation() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  await Promise.all(tasks.splice(0));
  const pm = inst.panelMode;
  pm.items = [WINDOW_A, WINDOW_B];
  inst.render();
  const key = recordedHandler(calls, "on_key_down");
  const openedCount = () => herdr.calls.filter(([m]) => m === "openOverlay").length;

  for (const mod of ["shift", "control", "alt", "platform", "function"]) {
    key({ key: "space", modifiers: { [mod]: true } }, cx);
    key({ key: "enter", modifiers: { [mod]: true } }, cx);
    key({ key: "down", modifiers: { [mod]: true } }, cx);
    key({ key: "up", modifiers: { [mod]: true } }, cx);
  }
  key({ key: "space", is_held: true }, cx);
  key({ key: "enter", is_held: true }, cx);
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(openedCount(), 0, "modifier chords and held repeats never open Quick Look");
  assert.equal(pm.selected, 0, "modified arrows do not page the panel");
  key({ key: "enter" }, cx); // Positive control: a bare Enter does open.
  for (let i = 0; i < 20; i++) await flushWindow();
  assert.equal(openedCount(), 1, "a bare Enter still opens Quick Look (the filter is not a no-op)");

  const window = await canvasView();
  const windowKey = recordedHandler(window.render(), "on_key_down");
  windowKey({ key: "escape", modifiers: { shift: true } }, window.cx);
  windowKey({ key: "space", is_held: true }, window.cx);
  windowKey({ key: "escape", is_held: true }, window.cx);
  assert.ok(!window.herdr.calls.some(([m]) => m === "closeOverlay"), "Shift+Escape and held repeats never close the window");
  windowKey({ key: "escape" }, window.cx);
  assert.deepEqual(window.herdr.calls.filter(([m]) => m === "closeOverlay"), [["closeOverlay", "ov1"]], "a bare Escape still closes");
});

test("main.js WindowMode: leaving the canvas mid-drag ends the drag (no stale-anchor yank on re-entry)", async () => {
  const { wm, cx, render } = await canvasView();
  wm.setOneToOne();
  wm.zoomBy(2);
  const canvas = () => {
    const calls = render();
    const i = calls.findIndex(([m, id]) => m === "id" && id === "lp-canvas");
    assert.ok(i >= 0, "canvas is present");
    return calls.slice(i);
  };
  const handlers = canvas();
  const down = recordedHandler(handlers, "on_mouse_down");
  const move = recordedHandler(handlers, "on_mouse_move");
  const hover = recordedHandler(handlers, "on_hover");
  down({ position: { x: 112, y: 176 } }, cx);
  assert.equal(wm.dragging, true, "the drag started inside the canvas");
  hover(false); // GPUI stops delivering move/up once the pointer leaves.
  assert.equal(wm.dragging, false, "hover-leave ends the drag");
  const before = [wm.panX, wm.panY];
  move({ position: { x: 300, y: 10 }, pressed_button: "left" }, cx);
  assert.deepEqual([wm.panX, wm.panY], before, "re-entering with left held does not pull the image on the old anchor");
});

test("main.js: props.mode==='trigger' renders the pure-icon 43px gallery trigger, centered right of the divider, and toggles the layout with no scans", async () => {
  const panel = { id: "loupe", type: "block", content: { mod: "loupe" } };
  const root = { id: "sheet", type: "container", children: [
    { id: "loupe-footer-row", type: "row", children: [
      { id: "loupe-trigger", type: "block", content: { mod: "loupe", props: { mode: "trigger" } } },
    ] },
    panel,
  ] };
  const herdr = herdrMock({ props: () => ({ mode: "trigger" }), layout: () => root });
  const calls = [];
  const nodeCalls = new WeakMap();
  const makeNode = () => {
    const ownCalls = [];
    const node = makeEl({ push(call) { calls.push(call); ownCalls.push(call); } });
    nodeCalls.set(node, ownCalls);
    return node;
  };
  const childrenOf = (node) => nodeCalls.get(node)
    .filter(([m]) => m === "child").map(([, child]) => child);
  const idOf = (node) => nodeCalls.get(node)?.find(([m]) => m === "id")?.[1];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, {
    herdr, "fs/promises": fsMock().fs,
    "gpui-kit": { View: class {}, div: makeNode, svg: (src) => { calls.push(["svg", src]); return makeNode(); }, image: makeNode },
    "gpui-base": { v_flex: makeNode, h_flex: makeNode, Scrollbar: { vertical: makeNode }, ScrollHandle: { new: () => ({}) }, Popup: { new: makeNode } },
  }, { fresh: true })).namespace;
  let focusGrabs = 0;
  const cx = {
    focus_handle: () => ({ focus() { focusGrabs++; } }), notify() {},
    timer: { every() { calls.push(["timer"]); } }, spawn() { calls.push(["spawn"]); },
    write_to_clipboard() {},
  };
  const inst = new main.default();
  inst.init({}, cx);
  assert.equal(inst.windowMode, null);
  assert.equal(inst.panelMode, null);
  const renderButton = () => {
    const footer = inst.render();
    assert.equal(idOf(footer), "lp-trigger-root", "the footer wrapper is drawn");
    const [divider, center] = childrenOf(footer);
    const dividerCalls = nodeCalls.get(divider);
    assert.ok(
      dividerCalls?.some(([m, v]) => m === "w" && v === 1)
      && dividerCalls.some(([m, v]) => m === "h" && v === 14)
      && dividerCalls.some(([m, v]) => m === "bg" && v === "#555"),
      "the vertical divider beside the gear button is the first footer child",
    );
    const centerCalls = nodeCalls.get(center);
    assert.ok(centerCalls, "the right-hand container is the second footer child");
    for (const method of ["flex_1", "h_full", "items_center", "justify_center"]) {
      assert.ok(centerCalls.some(([m]) => m === method), `the right-hand container itself calls ${method}`);
    }
    const button = childrenOf(center).find((child) => idOf(child) === "lp-trigger");
    assert.ok(button, "lp-trigger is a direct child of the right-hand container");
    return nodeCalls.get(button);
  };
  const styles = (button) => button.filter(([m]) => m === "text_color" || m === "bg");
  const shown = renderButton();
  assert.ok(!calls.some(([m, v]) => m === "child" && v === "Loupe"), "the button is a pure icon: no Loupe text");
  assert.ok(calls.some(([m, v]) => m === "svg" && v === "mods/loupe/icons/gallery.svg"), "the gallery.svg frame icon is rendered");
  assert.ok(calls.some(([m, v]) => m === "border_t" && v === 1) && calls.some(([m, v]) => m === "border_color" && v === "#555"), "a continuous 1px top divider closes the footer seam");
  assert.ok(!calls.some(([m]) => m === "px"), "no side padding: the divider hugs the left edge of the slot");
  assert.ok(calls.some(([m, v]) => m === "w" && v === 26) && calls.some(([m, v]) => m === "h" && v === 26), "the button is a 26px native-sized trigger inside its 43px slot");
  assert.deepEqual(styles(shown), [["text_color", "#888"], ["bg", "#444"], ["text_color", "#eee"]],
    "a visible gallery activates the trigger with hover and foreground colors");
  panel.hidden = true;
  assert.deepEqual(styles(renderButton()), [["text_color", "#888"]], "a hidden gallery leaves the trigger dim");
  root.children.pop();
  assert.deepEqual(styles(renderButton()), [["text_color", "#888"]], "without a gallery the trigger stays dim");
  assert.ok(shown.some(([m, v]) => m === "tooltip" && v === "Loupe (Ctrl+Shift+I)"), "the tooltip names the shortcut");
  const click = shown.find(([m]) => m === "on_click")?.[1];
  assert.equal(typeof click, "function", "the trigger button is wired");
  herdr.calls.length = 0;
  click({}, { stop_propagation() {} });
  assert.deepEqual(herdr.calls.filter(([c]) => c === "run"), [["run", "layout.toggle:loupe"]], "a click toggles the loupe layout");
  assert.equal(focusGrabs, 0, "the trigger never steals focus");
  assert.ok(!calls.some(([m]) => m === "timer" || m === "spawn" || m === "track_focus"), "no timers, tasks or focus tracking");
  assert.ok(!herdr.calls.some(([c]) => ["exec", "hc", "notify", "openOverlay", "setShared"].includes(c)), "no scans or side effects");
});

test("main.js PanelMode: failed preview shows error message instead of infinite Loading, and refresh keeps selected item by identity", async () => {
  const { fs, store } = fsMock();
  store.set("/proj", true);
  let scanRound = 0;
  const exec = async (cmd, args) => {
    if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
      scanRound++;
      if (scanRound === 1) return { code: 0, stdout: "200.0\t100\t/proj/a.png\n100.0\t100\t/proj/b.png\n", stderr: "" };
      return { code: 0, stdout: "300.0\t100\t/proj/new.png\n200.0\t100\t/proj/a.png\n100.0\t100\t/proj/b.png\n", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unreadable image" };
  };
  const herdr = herdrMock({
    exec,
    focused: () => ({ terminal: null, cwd: "/proj" }),
    spaces: () => [{ active: true, machine: null }],
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
  });
  const calls = [];
  const makeNode = () => makeEl(calls);
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, {
    herdr, "fs/promises": fs,
    "gpui-kit": { View: class {}, div: makeNode, svg: makeNode, image: makeNode },
    "gpui-base": { v_flex: makeNode, h_flex: makeNode, Scrollbar: { vertical: makeNode }, ScrollHandle: { new: () => ({}) }, Popup: { new: makeNode } },
  }, { fresh: true })).namespace;
  const tasks = [];
  const cx = {
    focus_handle: () => ({ focus() {} }), notify() {},
    timer: { every() {} }, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
    write_to_clipboard() {},
  };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.refresh(cx);
  while (tasks.length) await tasks.shift();
  // Select b.png (index 1) and wait for preview failure.
  inst.panelMode.select(1, cx);
  while (tasks.length) await tasks.shift();
  assert.equal(inst.panelMode.previewPending, false);
  assert.ok(inst.panelMode.previewError, "failed preview records error text");
  calls.length = 0;
  inst.render();
  assert.ok(!calls.some(([m, v]) => m === "child" && v === "Loading preview…"), "failed preview never stays stuck on Loading preview…");
  assert.ok(calls.some(([m, v]) => m === "child" && typeof v === "string" && v.startsWith("Preview unavailable")), "renders Preview unavailable status");
  const stageIdx = calls.findIndex(([m, v]) => m === "id" && v === "loupe-preview-stage");
  assert.ok(stageIdx >= 0 && calls.slice(stageIdx, stageIdx + 5).some(([m, v]) => m === "h" && v === 180), "preview stage keeps fixed 180px height");
  // Second refresh prepends new.png at index 0; selection must follow b.png to index 2.
  inst.panelMode.refresh(cx);
  while (tasks.length) await tasks.shift();
  assert.equal(inst.panelMode.items[inst.panelMode.selected]?.pathOrUrl, "/proj/b.png", "selection follows item identity across refresh");
});

test("main.js PanelMode: header renders the optical logo and switches logo-dark / logo-light by theme luminance", async () => {
  let bg = "#11151e";
  const herdr = herdrMock({
    theme: () => ({ background: bg, raised: "#222", hover: "#333", border: "#444", foreground: "#eee", muted: "#999", dim: "#777", accent: "#e8a94c" }),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
  });
  const imageSrcs = [];
  const makeNode = () => makeEl([]);
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, {
    herdr, "fs/promises": fsMock().fs,
    "gpui-kit": {
      View: class {}, div: makeNode, svg: makeNode,
      image: (src) => { imageSrcs.push(src); return makeNode(); },
    },
    "gpui-base": { v_flex: makeNode, h_flex: makeNode, Scrollbar: { vertical: makeNode }, ScrollHandle: { new: () => ({}) }, Popup: { new: makeNode } },
  }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  inst.render();
  assert.ok(imageSrcs.includes("mods/loupe/icons/logo-dark.svg"), "dark theme selects logo-dark.svg");
  imageSrcs.length = 0;
  bg = "#fbfcfd";
  inst.render();
  assert.ok(imageSrcs.includes("mods/loupe/icons/logo-light.svg"), "light theme selects logo-light.svg");
});

// ---------------------------------------------------------------------------
// Step 2: Sync-on-render, tooltips, copy feedback, reveal, and jump tests.
// ---------------------------------------------------------------------------

function makeTrackers() {
  const calls = [];
  const nodeCalls = new WeakMap();
  const makeNode = (tag) => () => {
    const own = [];
    const node = makeEl({
      push(c) {
        calls.push(c);
        own.push(c);
      },
    });
    if (tag) own.push(["__tag", tag]);
    nodeCalls.set(node, own);
    return node;
  };
  const ui = {
    "gpui-kit": {
      View: class {},
      div: makeNode("div"),
      svg: (src) => {
        calls.push(["svg", src]);
        const own = [["svg", src]];
        const node = makeEl({ push(c) { calls.push(c); own.push(c); } });
        nodeCalls.set(node, own);
        return node;
      },
      image: (src) => {
        calls.push(["image", src]);
        const own = [["image", src]];
        const node = makeEl({ push(c) { calls.push(c); own.push(c); } });
        nodeCalls.set(node, own);
        return node;
      },
    },
    "gpui-base": {
      v_flex: makeNode("v_flex"),
      h_flex: makeNode("h_flex"),
      Scrollbar: { vertical: makeNode("scrollbar") },
      ScrollHandle: { new: () => ({}) },
      Popup: {
        new: (id, trigger) => {
          calls.push(["Popup.new", id, trigger]);
          const own = [["Popup.new", id, trigger], ["id", id]];
          const node = makeEl({ push(c) { calls.push(c); own.push(c); } });
          nodeCalls.set(node, own);
          allNodes.push(node);
          return node;
        },
      },
    },
  };
  const findById = (id) => {
    const match = allNodes.find((n) => nodeCalls.get(n)?.some(([m, v]) => m === "id" && v === id));
    return match ? nodeCalls.get(match) : null;
  };
  // Track every allocated node so findById works without WeakMap iteration.
  const allNodes = [];
  const wrap = (fn, tag) => (...args) => {
    const n = fn(...args);
    if (tag) nodeCalls.get(n).push(["__arg", args[0]]);
    allNodes.push(n);
    return n;
  };
  ui["gpui-kit"].div = wrap(ui["gpui-kit"].div);
  ui["gpui-kit"].svg = wrap(ui["gpui-kit"].svg, true);
  ui["gpui-kit"].image = wrap(ui["gpui-kit"].image, true);
  ui["gpui-base"].v_flex = wrap(ui["gpui-base"].v_flex);
  ui["gpui-base"].h_flex = wrap(ui["gpui-base"].h_flex);
  ui["gpui-base"].Scrollbar.vertical = wrap(ui["gpui-base"].Scrollbar.vertical, true);
  return {
    ui,
    calls,
    nodeCalls,
    findById,
    reset() { calls.length = 0; allNodes.length = 0; },
  };
}

test("main.js PanelMode: syncOnRender scans immediately on hidden->visible and focus changes without overwriting cxRef", async () => {
  let panelHidden = true;
  let curFocus = { space: "s1", terminal: "t1", cwd: "/w1" };
  let curMachine = null;
  let hcCalls = 0;
  const herdr = herdrMock({
    checking: () => false,
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: panelHidden, content: { mod: "loupe" } }),
    focused: () => curFocus,
    spaces: () => [{ id: "s1", machine: curMachine }],
    hc: async () => { hcCalls++; return { code: 0, stdout: "", stderr: "" }; },
  });
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
  const tasks = [];
  const asyncCx = { notify() {}, write_to_clipboard() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(asyncCx))); } };
  const initCx = {
    focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, write_to_clipboard() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(asyncCx))); },
  };
  const syncCx = (tag) => ({ tag, notify() {}, stop_propagation() {}, write_to_clipboard() {} });

  const inst = new main.default();
  inst.init({}, initCx);
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 0, "hidden panel does not scan on init");

  const s1 = syncCx("s1");
  inst.render(s1);
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 0, "hidden panel does not scan on render");
  assert.notEqual(inst.cxRef, s1, "render() must never overwrite cxRef with sync render Context");

  // Transition hidden -> visible triggers immediate refresh()
  panelHidden = false;
  const s2 = syncCx("s2");
  inst.render(s2);
  assert.notEqual(inst.cxRef, s2, "render(s2) preserves AsyncContext in cxRef");
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 1, "hidden -> visible triggers refresh immediately");
  assert.equal(inst.cxRef, asyncCx, "spawned task stores AsyncContext in cxRef");

  // Re-render with identical focus/visibility does NOT trigger duplicate scan
  const s3 = syncCx("s3");
  inst.render(s3);
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 1, "steady-state render does not re-scan");
  assert.equal(inst.cxRef, asyncCx, "render(s3) never clobbers AsyncContext");

  // Focus cwd change triggers immediate refresh()
  curFocus = { space: "s1", terminal: "t1", cwd: "/w2" };
  inst.render(syncCx("s4"));
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 2, "cwd focus change triggers refresh immediately");

  // Focus terminal & machine change triggers immediate refresh()
  curFocus = { space: "s1", terminal: "t2", cwd: "/w2" };
  curMachine = "vps/a";
  inst.render(syncCx("s5"));
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 3, "terminal/machine focus change triggers refresh immediately");

  // Closing via PanelMode.close() resets panelWasVisible so reopening scans again immediately
  panelHidden = true;
  inst.panelMode.close();
  assert.equal(inst.panelWasVisible, false);
  panelHidden = false;
  inst.render(syncCx("s6"));
  await Promise.all(tasks.splice(0));
  assert.equal(hcCalls, 4, "re-opening panel after close() triggers refresh immediately");
});

test("main.js: iconButton, barButton, rows, preview stage, and floating window render structured multi-line tooltips", async () => {
  const item = {
    kind: "file", pathOrUrl: "/remote/shot.png", displayPath: "/remote/shot.png",
    source: "terminal", machine: "vps/a", relPath: "data/loupe/abc.png", cacheFile: "abc.png",
    width: 800, height: 600, format: "png", bytes: 4096,
    createdAtSec: 1700000100, mtimeSec: 1700000200, lastAccessedAt: 1700000300_000,
    terminal: "t1", raw: "/remote/shot.png",
  };
  const item2 = { ...item, pathOrUrl: "/remote/other.png", displayPath: "/remote/other.png" };
  const herdr = herdrMock({
    checking: () => true,
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
  });
  const t = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...t.ui }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.items = [item, item2];
  inst.panelMode.selected = 0;
  inst.panelMode.preview = item;
  inst.render(cx);

  for (const id of ["lp-panel-refresh", "lp-panel-clear", "lp-panel-close", "lp-pv-open", "lp-pv-jump", "lp-pv-reveal", "lp-pv-copy-img", "lp-pv-copy", "lp-pv-del"]) {
    const calls = t.findById(id);
    assert.ok(calls, `${id} rendered`);
    const tip = calls.find(([m]) => m === "tooltip")?.[1];
    const aria = calls.find(([m]) => m === "accessibility_label")?.[1];
    assert.ok(typeof tip === "string" && tip.length > 0, `${id} has tooltip`);
    assert.equal(aria, tip, `${id} sets matching accessibility_label`);
  }
  const stageCalls = t.findById("loupe-preview-stage");
  assert.equal(stageCalls?.find(([m]) => m === "tooltip"), undefined, "previewable stage has no blocking plain tooltip");
  assert.ok(t.findById("lp-stage-pop"), "preview stage is wrapped in lp-stage-pop");
  for (const id of ["lp-pv-name-pop", "lp-pv-meta-pop", "lp-row-pop-0", "lp-row-pop-1", "lp-row-time-pop-0", "lp-row-time-pop-1"]) {
    assert.ok(t.findById(id), `${id} Popup wrapper rendered`);
  }
  for (const id of ["lp-row-0", "lp-row-main-0", "lp-row-main-1", "lp-row-time-0", "lp-row-time-1", "lp-pv-name", "lp-pv-meta"]) {
    assert.equal(t.findById(id)?.find(([m]) => m === "tooltip"), undefined, `${id} has no plain-text blanket tooltip`);
  }
  // Open rich Info card on row 0 time cell
  inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(item) };
  t.reset();
  inst.render(cx);
  const infoCard = t.findById("lp-info-card");
  assert.ok(infoCard, "info hover renders lp-info-card");
  assert.ok(infoCard.some(([m, v]) => m === "w" && v === 280), "info card uses compact fixed width 280");
  assert.ok(t.findById("lp-info-title")?.some(([m]) => m === "font_semibold"), "info card title is semibold");
  assert.ok(t.calls.some(([m, v]) => m === "child" && v === "shot.png"), "info card shows filename");
  assert.ok(t.calls.some(([m, v]) => m === "child" && v === "PNG"), "info card shows PNG format badge");
  assert.ok(t.calls.some(([m, v]) => m === "child" && v === "4.0 KB"), "info card shows formatted size");
  assert.ok(t.calls.some(([m, v]) => m === "child" && v === "remote:vps/a"), "info card shows remote location pill");
  assert.ok(t.calls.some(([m, v]) => m === "child" && v === "/remote"), "info card shows compact folder path");
  for (const lbl of ["Created", "Modified", "Viewed"]) {
    assert.ok(t.calls.some(([m, v]) => m === "child" && v === lbl), `info card includes ${lbl} timestamp row`);
  }

  // Floating window tooltips on barButton & window root bottom bar / title
  const herdrWin = herdrMock({
    checking: () => false,
    props: () => ({ mode: "window", overlay: "ov1", item }),
    window: () => ({ visible: true, platform: "macos" }),
  });
  const tw = makeTrackers();
  const mainWin = (await loadModule("main.js", makeContext(), { herdr: herdrWin, "fs/promises": fsMock().fs, ...tw.ui }, { fresh: true })).namespace;
  const instWin = new mainWin.default();
  instWin.init({}, cx);
  instWin.windowMode.winWidth = 900;
  instWin.windowMode.gallery = [item, item2];
  instWin.windowMode.index = 0;
  instWin.render(cx);
  for (const id of ["lp-prev", "lp-next", "lp-minus", "lp-fit", "lp-one", "lp-plus", "lp-jump", "lp-reveal", "lp-copy-img", "lp-copy", "lp-close"]) {
    const calls = tw.findById(id);
    assert.ok(calls?.some(([m, v]) => m === "tooltip" && typeof v === "string" && v.length > 0), `Window ${id} has tooltip`);
    assert.ok(calls?.some(([m, v]) => m === "accessibility_label" && typeof v === "string" && v.length > 0), `Window ${id} has accessibility_label`);
  }
  assert.ok(tw.calls.some(([m, v]) => m === "tooltip" && typeof v === "string" && v.includes("Created:") && v.includes("Modified:") && v.includes("Last viewed:")),
    "WindowMode shows full item tooltip on bottom bar / title");
});

test("main.js: copy path switches icon to check.svg with Copied! feedback and resets after 1500ms timer", async () => {
  const item = { kind: "file", pathOrUrl: "/tmp/a.png", displayPath: "/tmp/a.png", source: "terminal", mtimeSec: 1700000100, bytes: 26, width: 3, height: 5, machine: null };
  const copiedText = [];
  let timerMs = 0, timerCb = null;
  const timerCx = { notifies: 0, notify() { this.notifies++; } };
  const herdr = herdrMock({
    checking: () => true,
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
  });
  const tp = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...tp.ui }, { fresh: true })).namespace;
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    write_to_clipboard(txt) { copiedText.push(txt); },
    timer: { every() {}, after(ms, cb) { timerMs = ms; timerCb = cb; return { cancel() {} }; } },
    spawn() {},
  };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.items = [item];
  inst.panelMode.selected = 0;
  inst.render(cx);

  const clickPvCopy = tp.findById("lp-pv-copy").find(([m]) => m === "on_click")[1];
  clickPvCopy({}, cx);
  assert.deepEqual(copiedText, ["/tmp/a.png"]);
  assert.equal(timerMs, 1500);
  assert.equal(typeof timerCb, "function");

  tp.reset();
  inst.render(cx);
  const pvTip = tp.findById("lp-pv-copy").find(([m]) => m === "tooltip")[1];
  assert.equal(pvTip, "Copied!");
  assert.ok(tp.calls.some(([m, v]) => m === "svg" && v === "mods/loupe/icons/check.svg"), "check.svg shown while copied");

  timerCb(timerCx);
  assert.equal(timerCx.notifies, 1, "timer callback notifies via its live cx2");
  tp.reset();
  inst.render(cx);
  assert.equal(tp.findById("lp-pv-copy").find(([m]) => m === "tooltip")[1], "Copy path");

  // WindowMode copy feedback
  copiedText.length = 0;
  timerCb = null;
  const herdrWin = herdrMock({ checking: () => false, props: () => ({ mode: "window", overlay: "ov1", item: { ...item, relPath: "data/loupe/a.png" } }) });
  const tw = makeTrackers();
  const mainWin = (await loadModule("main.js", makeContext(), { herdr: herdrWin, "fs/promises": fsMock().fs, ...tw.ui }, { fresh: true })).namespace;
  const instWin = new mainWin.default();
  instWin.init({}, cx);
  instWin.windowMode.winWidth = 900;
  instWin.render(cx);
  tw.findById("lp-copy").find(([m]) => m === "on_click")[1]({}, cx);
  assert.deepEqual(copiedText, ["/tmp/a.png"]);
  tw.reset();
  instWin.render(cx);
  assert.equal(tw.findById("lp-copy").find(([m]) => m === "tooltip")[1], "Copied!");
  assert.ok(tw.calls.some(([m, v]) => m === "svg" && v === "mods/loupe/icons/check.svg"));
  timerCb(timerCx);
  tw.reset();
  instWin.render(cx);
  assert.equal(tw.findById("lp-copy").find(([m]) => m === "tooltip")[1], "Copy path");
});

test("main.js: Reveal opens local files (macOS/Windows/Linux), URLs (cx.open_url + exec fallback), and remote cache", async () => {
  const flush = () => new Promise((r) => setImmediate(r));
  for (const [platform, targetPath, expCmd, expArgs] of [
    ["macos", "/tmp/shot.png", "open", ["-R", "/tmp/shot.png"]],
    ["macos", "-dash.png", "open", ["-R", "./-dash.png"]],
    ["windows", "C:/work/shot, final.png", "powershell.exe", null],
    ["linux", "/work/dir/shot.png", "xdg-open", ["/work/dir"]],
    ["linux", "-dashdir/shot.png", "xdg-open", ["./-dashdir"]],
  ]) {
    const execCalls = [];
    const { store, fs } = fsMock();
    store.set(targetPath, PNG);
    const item = { relPath: "data/loupe/x.png", displayPath: targetPath, pathOrUrl: targetPath, machine: null, width: 3, height: 5, bytes: 26 };
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item }),
      window: () => ({ visible: true, platform }),
      exec: async (cmd, args, opts) => { execCalls.push([cmd, Array.from(args), opts]); return { code: 0, stdout: "", stderr: "" }; },
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cx)); }, write_to_clipboard() {} };
    const inst = new main.default();
    inst.init({}, cx);
    inst.windowMode.revealCurrent(cx);
    await flush();
    await flush();
    if (platform === "windows") {
      assert.equal(execCalls[0][0], "powershell.exe", "windows reveal uses powershell.exe");
      assert.deepEqual(execCalls[0][1].slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
      const psCmd = execCalls[0][1][3];
      const b64 = Buffer.from(targetPath, "utf8").toString("base64");
      assert.ok(psCmd.includes(`FromBase64String('${b64}')`), "windows reveal passes comma path via Base64");
      assert.ok(psCmd.includes("Start-Process -FilePath 'explorer.exe'") && psCmd.includes("exit 0"), "windows reveal wraps explorer.exe /select and exits 0");
      assert.equal(herdr.calls.some(([c]) => c === "notify"), false, "comma path on windows produces zero warning");
    } else if (platform === "linux") {
      assert.equal(execCalls[0][0], "sh", "linux reveal runs via detached shell wrapper");
      assert.equal(execCalls[0][1][0], "-c");
      assert.ok(execCalls[0][1][1].includes('xdg-open "$d" </dev/null >/dev/null 2>&1 &'), "linux reveal detaches xdg-open stdio");
      assert.equal(execCalls[0][1][2], "loupe-reveal-dir");
      assert.equal(execCalls[0][1][3], expArgs[0], "linux reveal passes parent dir positionally");
    } else {
      assert.deepEqual(execCalls[0].slice(0, 2), [expCmd, expArgs], `${platform} reveal command`);
    }
  }

  // HTTP(S) URL: uses cx.open_url when present, OS exec fallback when absent
  {
    const execCalls = [];
    const openedUrls = [];
    const urlItem = { kind: "url", pathOrUrl: "https://example.com/a.png", displayPath: "https://example.com/a.png", relPath: "data/loupe/u.png", width: 3, height: 5, bytes: 26, machine: null };
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item: urlItem }),
      window: () => ({ visible: true, platform: "macos" }),
      exec: async (cmd, args) => { execCalls.push([cmd, Array.from(args)]); return { code: 0, stdout: "", stderr: "" }; },
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
    const cxWithOpenUrl = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cxWithOpenUrl)); }, open_url(u) { openedUrls.push(u); } };
    const inst = new main.default();
    inst.init({}, cxWithOpenUrl);
    inst.windowMode.revealCurrent(cxWithOpenUrl);
    await flush();
    assert.deepEqual(openedUrls, ["https://example.com/a.png"], "cx.open_url handles URL directly");
    assert.equal(execCalls.length, 0);

    const cxNoOpenUrl = { notify() {}, spawn(fn) { Promise.resolve().then(() => fn(cxNoOpenUrl)); } };
    inst.windowMode.revealCurrent(cxNoOpenUrl);
    await flush();
    assert.deepEqual(execCalls[0], ["open", ["https://example.com/a.png"]], "exec open fallback when cx.open_url is absent");
  }

  // Remote file: reveals local cached copy when present, warns gently with info when absent
  {
    const execCalls = [];
    const { store, fs } = fsMock();
    const cachedRel = "data/loupe/aaaaaaaaaaaa-remote.png";
    store.set(`/root/.config/herdr-app/${cachedRel}`, PNG);
    const remoteItem = { kind: "file", pathOrUrl: "/srv/remote.png", displayPath: "/srv/remote.png", machine: "vps/r", relPath: cachedRel, width: 3, height: 5, bytes: 26 };
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item: remoteItem }),
      window: () => ({ visible: true, platform: "macos" }),
      exec: async (cmd, args) => { execCalls.push([cmd, Array.from(args)]); return { code: 0, stdout: "", stderr: "" }; },
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cx)); } };
    const inst = new main.default();
    inst.init({}, cx);
    inst.windowMode.revealCurrent(cx);
    await flush();
    assert.deepEqual(execCalls[0], ["open", ["-R", `/root/.config/herdr-app/${cachedRel}`]], "remote cached copy revealed on local Finder");

    store.delete(`/root/.config/herdr-app/${cachedRel}`);
    inst.windowMode.revealCurrent(cx);
    await flush();
    const note = herdr.calls.find(([c]) => c === "notify");
    assert.equal(note?.[1]?.level, "info", "uncached remote file shows gentle info notice");
  }
});

test("main.js & link.js: jumpToConversation handles link persistence, wrapped CJK rows, alt-screen, missing lines, and AGY convId", async () => {
  const flush = () => new Promise((r) => setImmediate(r));

  // 1) handleLink persists source.terminal and link.raw into index.json and props.item
  {
    const { store, fs } = fsMock();
    const herdr = herdrMock({ exec: execWithPng(store) }, store);
    const link = (await loadModule("link.js", makeContext(), { herdr, "fs/promises": fs }, { fresh: true })).namespace;
    await link.handleLink({
      link: { kind: "file", raw: "/tmp/linked.png:42", path: "/tmp/linked.png", line: 42 },
      source: { terminal: "term-link-9", machine: null, cwd: "/work" },
    });
    const open = herdr.calls.find(([c]) => c === "openOverlay")[1];
    assert.equal(open.props.item.terminal, "term-link-9");
    assert.equal(open.props.item.raw, "/tmp/linked.png:42");
    const idx = JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json"));
    assert.equal(idx.entries[0].terminal, "term-link-9");
    assert.equal(idx.entries[0].raw, "/tmp/linked.png:42");
  }

  // 2) Wrapped row with wide CJK glyphs computes visual column width cleanly
  const toCells = (s) => Array.from(s).map((ch) => ({ text: ch, wide: /[\u4e00-\u9fff]/.test(ch) }));
  {
    const item = { kind: "file", pathOrUrl: "/work/out_图.png", displayPath: "/work/out_图.png", relPath: "data/loupe/x.png", terminal: "t7", width: 3, height: 5, bytes: 26 };
    const rows = [
      { cells: toCells("echo hello"), wrapped: false },
      { cells: toCells("图片: /work/"), wrapped: true },
      { cells: toCells("out_图.png"), wrapped: false }, // 4 + 2 + 4 = 10 visual cols -> endCol = 9
    ];
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item }),
      panes: () => [{ id: "p7", terminal: "t7", scroll: { offset: 0 }, cwd: "/work" }],
      terminals: () => [{ address: "t7", name: "shell" }],
      terminalRows: (_tid, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) }),
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cx)); } };
    const inst = new main.default();
    inst.init({}, cx);
    inst.windowMode.jumpCurrent(cx);
    await flush();
    const runs = JSON.parse(JSON.stringify(herdr.calls.filter(([c]) => c === "run").map(([, cmd, payload]) => [cmd, payload])));
    assert.deepEqual(runs[0], ["pane.focus", { terminal: "t7" }]);
    assert.deepEqual(runs[1], ["terminal.select", { terminal: "t7", at: { row: 1, col: 0 }, to: { row: 2, col: 9 }, mode: "line" }]);
  }

  // 3) Alt-screen (scroll === null) and missing scrollback line degrade gracefully to pane.focus + info toast
  for (const scenario of ["alt-screen", "missing-line"]) {
    const item = { kind: "file", pathOrUrl: "/work/gone.png", displayPath: "/work/gone.png", relPath: "data/loupe/x.png", terminal: "t8", width: 3, height: 5, bytes: 26 };
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item }),
      panes: () => [{ id: "p8", terminal: "t8", scroll: scenario === "alt-screen" ? null : { offset: 0 }, cwd: "/work" }],
      terminals: () => [{ address: "t8", name: "tui" }],
      terminalRows: () => ({ total: 1, rows: [{ cells: toCells("unrelated prompt"), wrapped: false }] }),
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cx)); } };
    const inst = new main.default();
    inst.init({}, cx);
    inst.windowMode.jumpCurrent(cx);
    await flush();
    const runs = JSON.parse(JSON.stringify(herdr.calls.filter(([c]) => c === "run")));
    assert.deepEqual(runs, [["run", "pane.focus", { terminal: "t8" }]], `${scenario}: still focuses terminal`);
    assert.ok(!runs.some(([, cmd]) => cmd === "terminal.select"), `${scenario}: never emits bogus terminal.select`);
    const note = herdr.calls.find(([c]) => c === "notify")?.[1];
    assert.equal(note?.level, "info", `${scenario}: emits gentle info notice`);
  }

  // 4) AGY brain <conversation-id> matches live terminal without stored item.terminal
  {
    const convId = "conv-99887766";
    const agyItem = { kind: "file", pathOrUrl: `/root/.gemini/antigravity-cli/brain/${convId}/fig.png`, displayPath: `/root/.gemini/antigravity-cli/brain/${convId}/fig.png`, relPath: "data/loupe/agy.png", terminal: null, width: 3, height: 5, bytes: 26 };
    const rows = [
      { cells: toCells("starting session"), wrapped: false },
      { cells: toCells(`Session ID: ${convId}`), wrapped: false },
    ];
    const herdr = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item: agyItem }),
      panes: () => [{ id: "p9", terminal: "t-agy", scroll: { offset: 0 }, cwd: "/work" }],
      terminals: () => [{ address: "t-agy", name: "agy", argv: ["agy", "--resume", convId] }],
      terminalRows: (_tid, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) }),
    });
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { Promise.resolve().then(() => fn(cx)); } };
    const inst = new main.default();
    inst.init({}, cx);
    inst.windowMode.jumpCurrent(cx);
    await flush();
    const runs = JSON.parse(JSON.stringify(herdr.calls.filter(([c]) => c === "run").map(([, cmd, payload]) => [cmd, payload])));
    assert.deepEqual(runs[0], ["pane.focus", { terminal: "t-agy" }]);
    assert.deepEqual(runs[1], ["terminal.select", { terminal: "t-agy", at: { row: 1, col: 0 }, to: { row: 1, col: `Session ID: ${convId}`.length - 1 }, mode: "line" }]);
  }
});

test("handleLink persists terminal program metadata into index.json", async () => {
  const { store, fs } = fsMock();
  const codexProg = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  const herdr = herdrMock({
    exec: execWithPng(store),
    panes: () => [{ id: "p11", terminal: "t11", program: codexProg }],
  }, store);
  const link = (await loadModule("link.js", makeContext(), { herdr, "fs/promises": fs }, { fresh: true })).namespace;
  await link.handleLink({
    link: { kind: "file", raw: "/tmp/codex-shot.png", path: "/tmp/codex-shot.png" },
    source: { terminal: "t11", machine: null, cwd: "/work", pane: "p11", tab: null, space: null },
  });
  const idx = JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json"));
  assert.deepEqual(idx.entries[0].program, codexProg);
});

test("main.js PanelMode: three-state scope toggle cycles All -> Smart -> Current -> All, handles empty state and nextCommand", async () => {
  const cCur = "81273295-19be-47a4-bc09-bada762b2a78";
  const brain = "/root/.gemini/antigravity-cli/brain";
  const app = "/root/.config/herdr-app";
  const agyProg = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const { store, fs } = fsMock();
  store.set("/tmp/cur.png", PNG);
  store.set(`${brain}`, true);
  store.set(`${brain}/${cCur}`, true);
  store.set("/proj", true);

  let savedScope = null;
  let cmdQueue = [];
  let cmdWaiter = null;
  const herdr = herdrMock({
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t1q", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    terminals: () => [{ address: "t1q", state: "live", foreground: { argv: ["agy", "--conversation", cCur] }, program: agyProg }],
    shared: (k) => (k === "loupe.scope" ? savedScope : null),
    setShared: (k, v) => { herdr.calls.push(["setShared", k, v]); if (k === "loupe.scope") savedScope = v; },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    exec: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") return { code: 0, stdout: "1700000100\t1700000100\t10\t/proj/other.png\n", stderr: "" };
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === `${brain}/${cCur}`) return { code: 0, stdout: `1700000200\t1700000200\t10\t${brain}/${cCur}/fig.png\n`, stderr: "" };
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === brain) return { code: 0, stdout: `1700000200\t1700000200\t10\t${brain}/${cCur}/fig.png\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    nextCommand: () => {
      if (cmdQueue.length) return Promise.resolve(cmdQueue.shift());
      return new Promise((resolve) => { cmdWaiter = resolve; });
    },
  }, store);
  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); }, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  try {
    assert.equal(inst.panelMode.scope, "all", "scope defaults to all");

    // Initial render triggers scan in "all" scope -> includes CWD + AGY
    inst.render(cx);
    assert.ok(tasks.length >= 2, "init command loop and render refresh spawned");
    await tasks[1];
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.equal(inst.panelMode.items.length, 2, "All mode shows both AGY and CWD images");

    tr.reset();
    inst.render(cx);
    const toggleBtn = tr.findById("lp-scope-toggle");
    assert.ok(toggleBtn?.some(([m, v]) => m === "child" && v === "All"), "All pill displayed");
    const clickToggle = toggleBtn.find(([m]) => m === "on_click")[1];
    clickToggle({}, cx);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    assert.equal(inst.panelMode.scope, "smart");
    assert.equal(savedScope, "smart");
    assert.equal(inst.panelMode.items.length, 2, "Smart mode keeps fallback items below active session");
    assert.equal(inst.panelMode.items[0].pathOrUrl, `${brain}/${cCur}/fig.png`, "Smart mode pins active session image first");

    tr.reset();
    inst.render(cx);
    const smartBtn = tr.findById("lp-scope-toggle");
    assert.ok(smartBtn?.some(([m, v]) => m === "child" && v === "Smart"), "Smart pill displayed");
    smartBtn.find(([m]) => m === "on_click")[1]({}, cx);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));

    assert.equal(inst.panelMode.scope, "current");
    assert.equal(savedScope, "current");
    assert.equal(inst.panelMode.items.length, 1, "Current mode filters out shared /proj CWD image");
    assert.equal(inst.panelMode.items[0].pathOrUrl, `${brain}/${cCur}/fig.png`);

    tr.reset();
    inst.render(cx);
    const activeBtn = tr.findById("lp-scope-toggle");
    assert.ok(activeBtn?.some(([m, v]) => m === "child" && v === "t1q"), "Current pill shows focused terminal id");
    assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "icons/antigravity.svg"), "Current pill renders active terminal icon");

    // Empty state in current mode shows dedicated message + Show all button
    inst.panelMode.items = [];
    inst.panelMode.loading = false;
    tr.reset();
    inst.render(cx);
    assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "No images in this conversation"));
    const showAllBtn = tr.findById("lp-scope-show-all");
    assert.ok(showAllBtn, "Show all recovery button rendered in empty current mode");
    showAllBtn.find(([m]) => m === "on_click")[1]({}, cx);
    assert.equal(inst.panelMode.scope, "all");

    // nextCommand supports scope_smart and scope_current, then closes loop cleanly
    assert.ok(cmdWaiter, "nextCommand loop waiting for command");
    let deliver = cmdWaiter;
    cmdWaiter = null;
    deliver("scope_smart");
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.equal(inst.panelMode.scope, "smart");

    assert.ok(cmdWaiter, "nextCommand loop waiting for scope_current");
    deliver = cmdWaiter;
    cmdWaiter = null;
    deliver("scope_current");
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.equal(inst.panelMode.scope, "current");
  } finally {
    await inst.close();
    if (cmdWaiter) {
      const w = cmdWaiter;
      cmdWaiter = null;
      w(null);
    }
    if (tasks[0]) await tasks[0];
  }
});

test("main.js PanelMode: list rows render native App icons + terminal ID badges with accent highlight on current terminal", async () => {
  const cActive = "81273295-19be-47a4-bc09-bada762b2a78";
  const agyProg = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const codexProg = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  const shellProg = { key: "shell", name: "zsh", icon: "icons/shell.svg", tint: true };
  const herdr = herdrMock({
    checking: () => true,
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t1q", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    terminals: () => [
      { address: "t1q", state: "live", foreground: { argv: ["agy", "--conversation", cActive] }, labels: { where: "Coding / Herdr-Plugins" }, program: agyProg },
      { address: "t11", state: "live", program: codexProg },
      { address: "t2", state: "live", program: shellProg },
    ],
  });
  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...tr.ui }, { fresh: true })).namespace;
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn() {}, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.items = [
    { kind: "file", pathOrUrl: `/root/.gemini/antigravity-cli/brain/${cActive}/a.png`, source: "agy", terminal: "t1q", convId: cActive, program: agyProg, mtimeSec: 500, bytes: 10 },
    { kind: "file", pathOrUrl: "/tmp/b.png", source: "terminal", terminal: "t11", program: codexProg, mtimeSec: 400, bytes: 10 },
    { kind: "file", pathOrUrl: "/tmp/s.png", source: "terminal", terminal: "t2", program: shellProg, mtimeSec: 350, bytes: 10 },
    { kind: "file", pathOrUrl: "/proj/c.png", source: "cwd", mtimeSec: 300, bytes: 10 },
    { kind: "file", pathOrUrl: "/root/.gemini/antigravity-cli/brain/closed-conv-1234/d.png", source: "agy", mtimeSec: 200, bytes: 10 },
    { kind: "url", pathOrUrl: "https://example.com/e.png", source: "hist", mtimeSec: 100, bytes: 10 },
    { kind: "file", pathOrUrl: "/work/h.png", source: "hist", mtimeSec: 90, bytes: 10 },
    { kind: "file", pathOrUrl: "/tmp/raw.png", source: "terminal", mtimeSec: 80, bytes: 10 },
  ];
  inst.panelMode.selected = 0;
  inst.render(cx);

  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "icons/antigravity.svg"), "renders Antigravity native icon");
  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "icons/codex.svg"), "renders Codex native icon");
  assert.ok(tr.calls.some(([m, v]) => m === "svg" && v === "icons/shell.svg"), "renders tinted Shell svg");
  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "mods/loupe/icons/src-cwd.svg"), "renders colored src-cwd.svg for CWD");
  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "mods/loupe/icons/src-url.svg"), "renders colored src-url.svg for URL");
  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "mods/loupe/icons/src-hist.svg"), "renders colored src-hist.svg for HIST");
  assert.ok(tr.calls.some(([m, v]) => m === "image" && v === "mods/loupe/icons/src-term.svg"), "renders colored src-term.svg for fallback terminal");

  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "t1q"), "shows focused terminal id t1q");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "t11"), "shows other terminal id t11");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "t2"), "shows shell terminal id t2");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "CWD"), "shows CWD fallback label");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "HIST"), "shows HIST fallback label");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "AGY"), "shows AGY fallback label for closed conversation");

  inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(inst.panelMode.items[0]) };
  tr.reset();
  inst.render(cx);
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Antigravity · t1q"), "info card includes app and terminal id");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Coding / Herdr-Plugins"), "info card includes space context");
});

test("main.js PanelMode: explicit refresh and scope commands work when window is locked while background polling pauses and hidden panel stays gated", async () => {
  const { store, fs } = fsMock();
  store.set("/proj", true);
  store.set("/proj/pic.png", PNG);
  const exec = execWithPng(store, PNG, {
    custom: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") return { code: 0, stdout: "1700000100\t1700000100\t26\t/proj/pic.png\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  let winVisible = false;
  let panelHidden = false;
  let hcCount = 0;
  let cmdWaiter = null;
  const herdr = herdrMock({
    props: () => ({}),
    window: () => ({ visible: winVisible, platform: "linux" }),
    layout: () => ({ id: "loupe", type: "block", hidden: panelHidden, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    hc: async () => { hcCount++; return { code: 0, stdout: "", stderr: "" }; },
    exec,
    nextCommand: () => new Promise((resolve) => { cmdWaiter = resolve; }),
  }, store);
  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, timer: { every() {} }, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); }, write_to_clipboard() {} };
  const inst = new main.default();
  inst.init({}, cx);
  try {
    // 1) Header title is "Loupe" (never "Loupe · Recent"), and passive syncOnRender pauses when window.visible=false.
    inst.render(cx);
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Loupe"), "short Loupe header prevents truncation");
    assert.ok(!tr.calls.some(([m, v]) => m === "child" && v === "Loupe · Recent"), "legacy long header removed");
    assert.equal(hcCount, 0, "passive syncOnRender stays paused while window is occluded/locked");
    assert.equal(inst.panelMode.items.length, 0);

    // 2) Explicit Refresh button click scans and loads preview even while window.visible=false.
    const refreshBtn = tr.findById("lp-panel-refresh");
    refreshBtn.find(([m]) => m === "on_click")[1]({}, cx);
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
    assert.ok(hcCount >= 1, "explicit lp-panel-refresh runs while window.visible=false");
    assert.equal(inst.panelMode.items.length, 1);
    assert.equal(inst.panelMode.preview?.width, 3, "preview also loads on forced refresh");

    // 3) CLI nextCommand("refresh") and nextCommand("scope_all") also scan while window.visible=false.
    const prevHc = hcCount;
    assert.ok(cmdWaiter, "nextCommand loop waiting");
    const send1 = cmdWaiter; cmdWaiter = null;
    send1("refresh");
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.ok(hcCount > prevHc, "nextCommand refresh scans while window.visible=false");

    const prevHc2 = hcCount;
    assert.ok(cmdWaiter, "nextCommand loop waiting for scope_all");
    const send2 = cmdWaiter; cmdWaiter = null;
    send2("scope_all");
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.ok(hcCount > prevHc2, "nextCommand scope_all scans even when already in 'all'");

    // 4) Layout node hidden=true blocks even forced refreshes.
    panelHidden = true;
    winVisible = true;
    const prevHc3 = hcCount;
    inst.panelMode.refresh(cx, { force: true });
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
    assert.equal(hcCount, prevHc3, "hidden layout node blocks even forced refresh");
  } finally {
    await inst.close();
    if (cmdWaiter) { const w = cmdWaiter; cmdWaiter = null; w(null); }
    if (tasks[0]) await tasks[0];
  }
});

test("main.js PanelMode: in-place v1->v2 overwrite refreshes inline preview and Quick Look popup to v2; scrubs dirty icons and preserves HIST creator", async () => {
  const flush = () => new Promise((r) => setImmediate(r));
  const { store, fs } = fsMock();
  store.set("/proj", true);
  store.set("/proj/plot.png", PNG); // v1: 3x5
  let fileMtime = 1700001000;
  let currentBytes = PNG;
  const agyProg = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const dirtyProg = { key: "shell", name: "zsh", icon: "../../evil.png", tint: true };

  const herdr = herdrMock({
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t-zsh", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    terminals: () => [{ address: "t-zsh", state: "live", cwd: "/proj", program: dirtyProg }],
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    exec: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
        return { code: 0, stdout: `${fileMtime}\t${fileMtime}\t${currentBytes.length}\t/proj/plot.png\n`, stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        if (store.has(args[3])) return { code: 9, stdout: "", stderr: "" };
        store.set(args[3], new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `${fileMtime}\t${currentBytes.length}\t${fileMtime}\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-copy") { store.set(args[4], currentBytes); return { code: 0, stdout: `${currentBytes.length}\n`, stderr: "" }; }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: "", stderr: "" };
    },
  }, store);

  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  let periodicCancelled = 0;
  const tasks = [];
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    timer: { every() { return { cancel() { periodicCancelled++; } }; } },
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
    write_to_clipboard() {},
  };
  const inst = new main.default();
  inst.init({}, cx);
  try {
    // Pre-seed v1 as created by t-orig (Antigravity) in viewing history
    const link = (await loadModule("link.js", makeContext(), {
      herdr: herdrMock({ exec: herdr.exec, panes: () => [{ id: "p0", terminal: "t-orig", program: agyProg }] }, store),
      "fs/promises": fs,
    }, { fresh: true })).namespace;
    await link.handleLink({ link: { kind: "file", raw: "/proj/plot.png", path: "/proj/plot.png" }, source: { terminal: "t-orig", machine: null, cwd: "/proj" } });

    // 1) Initial PanelMode render previews v1 (3x5); weak CWD owner t-zsh does NOT overwrite t-orig in index.json; dirty icon never rendered
    inst.panelMode.scope = "current";
    tr.reset();
    inst.render(cx);
    assert.equal(tr.calls.some(([, v]) => typeof v === "string" && v.includes("evil")), false, "dirty scope pill icon blocked");
    inst.panelMode.setScope("all", cx, { force: true });
    for (let i = 0; i < 12; i++) await flush();
    assert.deepEqual([inst.panelMode.preview?.width, inst.panelMode.preview?.height], [3, 5]);
    const idxV1 = JSON.parse(store.get("/root/.config/herdr-app/data/loupe/index.json")).entries[0];
    assert.equal(idxV1.terminal, "t-orig", "weak CWD preview did not clobber persisted t-orig owner");
    assert.equal(idxV1.program.key, "antigravity");

    // 2) Overwrite /proj/plot.png in place with v2 (9x7 PNG_B, new mtime) and refresh: both inline preview and openSelected() show v2!
    const paddedV2 = new Uint8Array(PNG_B.length + 8);
    paddedV2.set(PNG_B, 0);
    currentBytes = paddedV2;
    fileMtime = 1700009000;
    store.set("/proj/plot.png", paddedV2);

    inst.panelMode.refresh(cx, { force: true });
    for (let i = 0; i < 14; i++) await flush();
    assert.deepEqual([inst.panelMode.preview?.width, inst.panelMode.preview?.height], [9, 7], "inline preview updated to v2 dimensions");

    await inst.panelMode.openSelected();
    for (let i = 0; i < 10; i++) await flush();
    const pop = herdr.calls.filter(([c]) => c === "openOverlay").at(-1)?.[1];
    assert.deepEqual([pop?.props?.item?.width, pop?.props?.item?.height], [9, 7], "double-click / Quick Look opens v2, never stale v1");
  } finally {
    await inst.close();
    assert.equal(periodicCancelled, 1, "Loupe.close() cancels the periodic refresh timer");
    await Promise.allSettled(tasks);
  }
});

test("main.js: soft-wrapped 24-row paragraph selects only matched sub-row, enforces filename boundaries, and Copied! resets without cx.timer", async () => {
  const flush = () => new Promise((r) => setImmediate(r));
  const toCells = (s) => Array.from(s).map((ch) => ({ text: ch, wide: false }));

  // 1) 24-row soft-wrapped paragraph + boundary false-positives (/work/a.png.bak and 21.png)
  const paraRows = Array.from({ length: 24 }, (_, i) => ({
    cells: toCells(i === 0 ? "Saved output to /work/1.png and continuing long log..." : `wrapped prose line ${i} with 21.png and /work/1.png.bak `),
    wrapped: i < 23,
  }));
  const rows = [
    { cells: toCells("earlier 21.png and /work/1.png.bak"), wrapped: false },
    ...paraRows,
    { cells: toCells("later mention of 21.png and /work/1.png.bak"), wrapped: false },
  ];
  const item = { kind: "file", pathOrUrl: "/work/1.png", displayPath: "/work/1.png", relPath: "data/loupe/x.png", width: 3, height: 5, bytes: 26, machine: null };
  const herdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item }),
    panes: () => [
      { id: "p-other", terminal: "t-other", scroll: { offset: 0 }, cwd: "/work2" },
      { id: "p-main", terminal: "t-main", scroll: { offset: 0 }, cwd: "/work" },
    ],
    terminals: () => [{ address: "t-other" }, { address: "t-main" }],
    terminalRows: (tid, from, count) => {
      const src = tid === "t-other"
        ? [{ cells: toCells("wrong dir 1.png"), wrapped: false }]
        : rows;
      return { total: src.length, rows: src.slice(from, from + count) };
    },
  });
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fsMock().fs, ...gpui([]) }, { fresh: true })).namespace;
  let sleepResolve = null;
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    write_to_clipboard() {},
    sleep: () => new Promise((r) => { sleepResolve = r; }),
    spawn(fn) { Promise.resolve().then(() => fn(cx)); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  inst.windowMode.jumpCurrent(cx);
  await flush();
  const runs = JSON.parse(JSON.stringify(herdr.calls.filter(([c]) => c === "run").map(([, cmd, payload]) => [cmd, payload])));
  assert.deepEqual(runs[0], ["pane.focus", { terminal: "t-main" }], "/work2 excluded by directory boundary check");
  assert.deepEqual(runs[1], ["terminal.select", {
    terminal: "t-main",
    at: { row: 1, col: 0 },
    to: { row: 1, col: paraRows[0].cells.length - 1 },
    mode: "line",
  }], "selects ONLY physical row 1..1 (not 1..24), and ignores later 21.png / 1.png.bak");

  // 2) Copied! fallback when cx.timer is absent: resets via cx.sleep(1500) without wedging
  inst.windowMode.copyPath(cx);
  assert.equal(inst.windowMode.copied, true, "copied becomes true while sleep fallback awaits");
  await flush();
  assert.equal(typeof sleepResolve, "function", "fell back to cx.sleep when cx.timer was absent");
  sleepResolve();
  await flush();
  assert.equal(inst.windowMode.copied, false, "Copied! resets cleanly after sleep fallback resolves");
});

test("main.js PanelMode: row switching and scope toggle stay on fast-hit while Refresh passes force:true", async (t) => {
  const flush = () => new Promise((r) => setImmediate(r));
  const pathA = "/proj/a.png";
  const pathB = "/proj/b.png";
  const { store, fs: memoryFs } = fsMock();
  store.set("/proj", true);
  store.set(pathA, PNG);
  store.set(pathB, PNG_B);

  let now = 1_700_060_000_000;
  let winVisible = true;
  let cacheFileA = null;
  let destReadsA = 0;
  let copies = 0;
  let hcCount = 0;
  const targets = [];
  const calls = [];
  const tasks = [];

  const baseRead = memoryFs.readFile;
  memoryFs.readFile = async (p, ...args) => {
    if (cacheFileA && p.endsWith("/" + cacheFileA)) destReadsA++;
    return baseRead(p, ...args);
  };

  const herdr = herdrMock({
    props: () => ({}),
    window: () => ({ visible: winVisible, platform: "linux" }),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    hc: async () => { hcCount++; return { code: 0, stdout: "", stderr: "" }; },
    exec: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
        return {
          code: 0,
          stdout: `1700002000\t1700002000\t${PNG.length}\t${pathA}\n1700001000\t1700001000\t${PNG_B.length}\t${pathB}\n`,
          stderr: "",
        };
      }
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        if (store.has(args[3])) return { code: 9, stdout: "", stderr: "" };
        store.set(args[3], new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-stat") {
        const src = args[3];
        const sz = src === pathA ? PNG.length : PNG_B.length;
        const mt = src === pathA ? 1700002000 : 1700001000;
        const cached = src === pathA && cacheFileA ? `#cached\n${cacheFileA}\t${sz}\n` : "";
        return { code: 0, stdout: `${mt}\t${sz}\t${mt}\n${cached}`, stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-copy") {
        copies++;
        const bytes = args[3] === pathA ? PNG : PNG_B;
        store.set(args[4], bytes);
        return { code: 0, stdout: `${bytes.length}\n`, stderr: "" };
      }
      if (cmd === "rm") {
        store.delete(args[args.length - 1]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  }, store);

  const ctx = makeContext({ Date: { now: () => now } });
  const mocks = { herdr, "fs/promises": memoryFs, ...gpui(calls) };
  const cache = (await loadModule("cache.js", ctx, mocks)).namespace;
  mocks["./cache.js"] = {
    ...cache,
    cacheImageSource(target, ...args) {
      targets.push({ ...target });
      return cache.cacheImageSource(target, ...args);
    },
  };
  const main = new vm.SourceTextModule(fs.readFileSync(new URL("../mods/loupe/main.js", import.meta.url), "utf8"), { context: ctx });
  await main.link(async (specifier) => {
    if (specifier.startsWith("./") && !mocks[specifier]) return loadModule(specifier.slice(2), ctx, mocks);
    const exports = mocks[specifier];
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context: ctx });
  });
  await main.evaluate();

  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    write_to_clipboard() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.namespace.default();
  inst.init({}, cx);
  t.after(async () => { await inst.close(); await Promise.allSettled(tasks); });

  const drain = async () => {
    for (let i = 0; i < 12; i++) await flush();
  };
  const writes = () => herdr.calls.filter(([name]) => name === "writeTextFile").length;

  // 1) Initial load caches item A (force: false).
  inst.render(cx);
  await drain();
  assert.equal(inst.panelMode.items.length, 2);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].pathOrUrl, pathA);
  assert.equal(targets[0].force, false);
  const first = inst.panelMode.preview;
  cacheFileA = first.cacheFile;
  assert.equal(first.cachedAt, now);
  assert.equal(copies, 1);
  assert.equal(writes(), 1);

  // 2) Ordinary row switching works even while occluded and keeps fast-hit path.
  winVisible = false;
  now += 5_000;
  inst.panelMode.select(1, cx);
  await drain();
  assert.equal(targets.length, 2);
  assert.equal(targets[1].pathOrUrl, pathB);
  assert.equal(targets[1].force, false);
  assert.equal(copies, 2);
  assert.equal(writes(), 2);

  now += 5_000;
  inst.panelMode.select(0, cx);
  await drain();
  assert.equal(targets.length, 3);
  assert.equal(targets[2].pathOrUrl, pathA);
  assert.equal(targets[2].force, false, "row selection does not force the cache");
  assert.equal(inst.panelMode.preview.cacheFile, cacheFileA);
  assert.equal(inst.panelMode.preview.cachedAt, first.cachedAt, "ordinary row switch keeps throttled cachedAt");
  assert.equal(destReadsA, 0, "ordinary row switch skips full cached-image reads");
  assert.equal(writes(), 2, "ordinary row switch skips index rewrite within 60s");

  // 3) Forced scope rescan runs while occluded without forcing cache re-validation.
  const prevHc = hcCount;
  now += 5_000;
  inst.panelMode.setScope("all", cx, { force: true });
  await drain();
  assert.ok(hcCount > prevHc, "setScope rescans even when occluded and scope is unchanged");
  assert.equal(targets.length, 3, "setScope keeps existing preview without forcing cache re-validation");
  assert.equal(destReadsA, 0);
  assert.equal(writes(), 2);

  // 4) Clicking Refresh bypasses previewFor === key and passes force: true.
  calls.length = 0;
  winVisible = true;
  now += 5_000;
  inst.render(cx);
  const refreshIdx = calls.findIndex(([name, id]) => name === "id" && id === "lp-panel-refresh");
  assert.notEqual(refreshIdx, -1);
  calls.slice(refreshIdx).find(([name]) => name === "on_click")[1]({}, cx);
  await drain();

  assert.equal(targets.length, 4, "Refresh bypasses previewFor === key early return");
  assert.equal(targets[3].pathOrUrl, pathA);
  assert.equal(targets[3].force, true, "PanelMode.refresh must pass force:true to cacheImageSource");
  assert.equal(inst.panelMode.preview.cacheFile, cacheFileA);
  assert.ok(destReadsA >= 1, "forced refresh re-validates cached bytes instead of fast-hitting");
  assert.equal(writes(), 3, "forced refresh re-commits index.json within 60s");
  assert.equal(inst.panelMode.preview.cachedAt, now);
  assert.equal(copies, 2, "valid cached copy is reused without another transfer");
});

test("main.js: clearCache/deleteOne update items, listScroll scrolls & releases, loupe.last triggers refresh, and WindowMode shares liveTerminalContext per frame", async () => {
  const flush = () => new Promise((r) => setImmediate(r));
  const { store, fs: memoryFs } = fsMock();
  const app = "/root/.config/herdr-app";
  const c1 = "111111111111-one.png";
  const c2 = "222222222222-two.png";
  const cwdPath = "/proj/cwd.png";
  store.set("/proj", true);
  store.set(`${app}/data/loupe/${c1}`, PNG);
  store.set(`${app}/data/loupe/${c2}`, PNG_B);
  store.set(`${app}/data/loupe/index.json`, JSON.stringify({
    entries: [
      { cacheFile: c1, original: "/old/one.png", machine: null, mtimeSec: 1700003000, bytes: PNG.length, width: 3, height: 5, format: "png", lastAccessedAt: 1700003000000 },
      { cacheFile: c2, original: "/old/two.png", machine: null, mtimeSec: 1700002000, bytes: PNG_B.length, width: 9, height: 7, format: "png", lastAccessedAt: 1700002000000 },
    ],
  }));

  let lastLink = { at: 100, relPath: `data/loupe/${c1}` };
  let findCalls = 0;
  let scrolled = [];
  let released = 0;
  let termCalls = 0;
  let paneCalls = 0;
  const herdr = herdrMock({
    props: () => ({}),
    window: () => ({ visible: true, platform: "macos" }),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => ({ space: "s1", terminal: "t1", cwd: "/proj" }),
    spaces: () => [{ id: "s1", machine: null }],
    terminals: () => { termCalls++; return [{ address: "t1", state: "live" }]; },
    panes: () => { paneCalls++; return [{ id: "p1", terminal: "t1" }]; },
    shared: (k) => (k === "loupe.last" ? lastLink : null),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    exec: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
        findCalls++;
        return { code: 0, stdout: `1700001000\t1700001000\t${PNG.length}\t${cwdPath}\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  }, store);

  const ui = gpui([]);
  ui["gpui-base"].ScrollHandle = {
    new: () => ({
      scroll_to_item: (i) => scrolled.push(i),
      release: () => { released++; },
    }),
  };
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": memoryFs, ...ui }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const inst = new main.default();
  inst.init({}, cx);
  inst.render(cx);
  for (let i = 0; i < 12; i++) await flush();

  // 1) loupe.last bump triggers immediate refresh on next render.
  const beforeLink = findCalls;
  lastLink = { at: 200, relPath: `data/loupe/${c1}` };
  inst.render(cx);
  for (let i = 0; i < 12; i++) await flush();
  assert.ok(findCalls > beforeLink, "advancing loupe.last.at triggers immediate PanelMode refresh");

  // 2) Keyboard down scrolls list via listScroll.scroll_to_item.
  inst.panelMode.selected = 0;
  inst.panelMode.onKeyDown({ key: "down", modifiers: {} }, cx);
  assert.deepEqual(scrolled, [1], "keyboard arrow navigation scrolls list to active item");

  // 3) deleteOne on HIST item removes it immediately and previews the next item.
  inst.panelMode.selected = 0;
  inst.panelMode.preview = { ...inst.panelMode.items[0] };
  await inst.panelMode.deleteOne(cx);
  for (let i = 0; i < 10; i++) await flush();
  assert.equal(inst.panelMode.items.some((it) => it.cacheFile === c1), false, "deleted HIST item removed immediately");
  assert.equal(inst.panelMode.items[0].pathOrUrl, "/old/two.png");
  assert.equal(inst.panelMode.previewError, null);

  // 4) clearCache removes remaining HIST items, keeps CWD item without re-caching it.
  await inst.panelMode.clearCache(cx);
  assert.deepEqual(Array.from(inst.panelMode.items, (it) => it.pathOrUrl), [cwdPath]);
  assert.equal(inst.panelMode.items[0].relPath ?? null, null);
  assert.equal(inst.panelMode.previewError, "Cache cleared");

  // 5) Loupe.close() releases ScrollHandle.
  await inst.close();
  assert.equal(released, 1, "Loupe.close() releases PanelMode.listScroll");

  // 6) WindowMode.render queries terminals()/panes() only once per frame.
  termCalls = 0;
  paneCalls = 0;
  const winItem = { displayPath: "/old/one.png", pathOrUrl: "/old/one.png", relPath: `data/loupe/${c1}`, width: 3, height: 5, bytes: PNG.length, machine: null };
  const winHerdr = herdrMock({
    props: () => ({ mode: "window", overlay: "ov1", item: winItem }),
    window: () => ({ visible: true, platform: "macos" }),
    terminals: () => { termCalls++; return [{ address: "t1", state: "live" }]; },
    panes: () => { paneCalls++; return [{ id: "p1", terminal: "t1" }]; },
  }, store);
  const winMain = (await loadModule("main.js", makeContext(), { herdr: winHerdr, "fs/promises": memoryFs, ...gpui([]) }, { fresh: true })).namespace;
  const winInst = new winMain.default();
  winInst.init({}, cx);
  winInst.render(cx);
  assert.equal(termCalls, 1, "WindowMode.render fetches terminals() once per frame");
  assert.equal(paneCalls, 1, "WindowMode.render fetches panes() once per frame");
});

test("main.js PanelMode: smart scope persists via localStorage, renders group headers / fallback notice, auto-selects 0 on terminal switch, and offsets scroll_to_item", async () => {
  const lsMap = new Map([["loupe.scope", "smart"]]);
  const ls = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
  };
  let curFocus = { space: "s1", terminal: "t1", cwd: "/proj" };
  let termImages = ["/proj/t1-old.png"];
  const scrolled = [];
  const { store, fs } = fsMock();
  store.set("/proj/t1-old.png", PNG);
  store.set("/proj/t2-new.png", PNG_B);
  store.set("/proj/other.png", PNG);
  store.set("/proj", true);
  let sharedScope = null;
  const herdr = herdrMock({
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    focused: () => curFocus,
    spaces: () => [{ id: "s1", machine: null }],
    terminals: () => [
      { address: "t1", state: "live", cwd: "/proj" },
      { address: "t2", state: "live", cwd: "/proj" },
      { address: "t3", state: "live", cwd: "/empty" },
    ],
    shared: (k) => (k === "loupe.scope" ? sharedScope : null),
    setShared: (k, v) => { if (k === "loupe.scope") sharedScope = v; },
    hc: async (_args) => ({ code: 0, stdout: termImages.join("\n"), stderr: "" }),
    exec: async (cmd, args) => {
      if (cmd === "find" && (args[0] === "-H" ? args[1] : args[0]) === "/proj") {
        return { code: 0, stdout: "1700009000\t1700009000\t10\t/proj/other.png\n", stderr: "" };
      }
      if (cmd === "sh" && args[2] === "loupe-stat") {
        return { code: 0, stdout: `1700001000\t${PNG.length}\t1700001000\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    },
  }, store);

  const tr = makeTrackers();
  tr.ui["gpui-base"].ScrollHandle = { new: () => ({ scroll_to_item: (i) => scrolled.push(i), release() {} }) };
  const main = (await loadModule("main.js", makeContext({ localStorage: ls }), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  const tasks = [];
  const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
  const drain = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };

  const inst = new main.default();
  inst.init({}, cx);
  assert.equal(inst.panelMode.scope, "smart", "restores persisted smart scope from localStorage");
  assert.equal(sharedScope, "smart", "syncs restored scope into shared state");

  tr.reset();
  inst.render(cx);
  await drain();
  assert.equal(inst.panelMode.items[0].pathOrUrl, "/proj/t1-old.png");
  assert.equal(inst.panelMode.items[1].pathOrUrl, "/proj/other.png");

  tr.reset();
  inst.render(cx);
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "This session (1)"), "renders current session group header");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Other recent"), "renders other recent group header");

  // Offset mapping: listChildren = [group-current(0), row0(1), group-other(2), row1(3)]
  inst.panelMode.selected = 0;
  inst.panelMode.onKeyDown({ key: "down", modifiers: {} }, cx);
  assert.deepEqual(scrolled, [3], "scroll_to_item accounts for both group headers");

  // Same-terminal refresh preserves user selection (row 1 = other.png)
  inst.panelMode.refresh(cx, { rescan: true });
  await drain();
  assert.equal(inst.panelMode.selected, 1, "same-terminal refresh keeps selected item");

  // Switching terminal in smart mode auto-selects index 0 (new session's image)
  curFocus = { space: "s1", terminal: "t2", cwd: "/proj" };
  termImages = ["/proj/t2-new.png"];
  inst.render(cx);
  await drain();
  assert.equal(inst.panelMode.selected, 0, "terminal switch auto-selects index 0 in smart mode");
  assert.equal(inst.panelMode.items[0].pathOrUrl, "/proj/t2-new.png");
  assert.equal(scrolled[scrolled.length - 1], 0, "terminal switch scrolls list back to top");

  // Empty session fallback notice
  curFocus = { space: "s1", terminal: "t3", cwd: "/proj" };
  termImages = [];
  inst.render(cx);
  await drain();
  assert.equal(inst.panelMode.items[0].pathOrUrl, "/proj/other.png", "empty session falls back to recent list");
  tr.reset();
  inst.render(cx);
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "No images in t3 · showing recent"), "renders fallback notice");

  // Switching scope persists to localStorage
  inst.panelMode.setScope("current", cx);
  assert.equal(lsMap.get("loupe.scope"), "current", "scope change persists to localStorage");
});

test("main.js PanelMode: preview stage single-click focuses panel and double-click opens floating window or external MP4 player", async () => {
  const pngItem = {
    kind: "file", pathOrUrl: "/tmp/a.png", displayPath: "/tmp/a.png",
    source: "terminal", machine: null, relPath: "data/loupe/0123456789ab-a.png", cacheFile: "0123456789ab-a.png",
    width: 100, height: 80, format: "png", bytes: PNG.length,
  };
  const mp4Item = {
    kind: "file", pathOrUrl: "/tmp/v.mp4", displayPath: "/tmp/v.mp4",
    source: "terminal", machine: null, relPath: "data/loupe/0123456789ab-v.mp4", cacheFile: "0123456789ab-v.mp4",
    width: 320, height: 240, format: "mp4", bytes: MP4.length,
  };
  const app = "/root/.config/herdr-app";
  const { store, fs } = fsMock();
  store.set(`${app}/${pngItem.relPath}`, PNG);
  store.set(`${app}/${mp4Item.relPath}`, MP4);
  store.set(`${app}/data/loupe/index.json`, JSON.stringify({
    entries: [
      { ...pngItem, original: pngItem.pathOrUrl, previewOnly: true },
      { ...mp4Item, original: mp4Item.pathOrUrl, previewOnly: true },
    ],
  }));
  const launches = [];
  const herdr = herdrMock({
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    window: () => ({ visible: true, platform: "macos" }),
    exec: async (cmd, args) => { launches.push([cmd, args]); return { code: 0, stdout: "", stderr: "" }; },
  }, store);
  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  let focusCalls = 0;
  const tasks = [];
  const cx = {
    focus_handle: () => ({ focus() { focusCalls++; } }),
    notify() {}, stop_propagation() {}, write_to_clipboard() {},
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.items = [pngItem, mp4Item];
  inst.panelMode.selected = 0;
  inst.panelMode.preview = pngItem;
  inst.panelMode.previewFor = inst.panelMode.previewKey(pngItem);

  // Single-click focuses panel without opening overlay
  inst.render(cx);
  const pngStage = tr.findById("loupe-preview-stage");
  assert.ok(pngStage.some(([m]) => m === "cursor_pointer"), "preview stage shows pointer cursor");
  assert.equal(pngStage.find(([m]) => m === "tooltip"), undefined, "previewable stage uses large preview Popup instead of plain tooltip");
  assert.equal(typeof pngStage.find(([m]) => m === "on_hover")?.[1], "function", "preview stage wires on_hover for large preview");
  const mdPng = pngStage.find(([m]) => m === "on_mouse_down")?.[2];
  assert.equal(typeof mdPng, "function");
  mdPng({ click_count: 1 }, cx);
  assert.equal(focusCalls, 1, "single-click focuses panel handle");
  assert.equal(herdr.calls.some(([c]) => c === "openOverlay"), false, "single-click does not open overlay");

  // Double-click opens floating window
  mdPng({ click_count: 2 }, cx);
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  assert.equal(focusCalls, 2);
  assert.equal(herdr.calls.some(([c]) => c === "openOverlay"), true, "double-click opens floating window");

  // MP4 preview stage shows MP4 hint and double-click launches external player
  inst.panelMode.selected = 1;
  inst.panelMode.preview = mp4Item;
  inst.panelMode.previewFor = inst.panelMode.previewKey(mp4Item);
  tr.reset();
  inst.render(cx);
  const mp4Stage = tr.findById("loupe-preview-stage");
  assert.equal(mp4Stage.find(([m]) => m === "tooltip")?.[1], "Double-click or press Enter to open in external player");
  mp4Stage.find(([m]) => m === "on_mouse_down")[2]({ click_count: 2 }, cx);
  await Promise.all(tasks);
  assert.equal(launches.length, 1, "double-click on MP4 preview launches external player");
  assert.equal(launches[0][0], "sh");
});

test("main.js PanelMode: unified hover renders large stage preview, compact aspect-fit row thumbs, styled fixed-width info card, warm hand-off, and scope reset", async () => {
  const cachedItem = {
    kind: "file", pathOrUrl: "/Users/me/very/deep/nested/workspace/screenshots/设计稿预览-超长文件名-版本迭代对比审查-2026-12-30-final-v2.png",
    displayPath: "/Users/me/very/deep/nested/workspace/screenshots/设计稿预览-超长文件名-版本迭代对比审查-2026-12-30-final-v2.png",
    source: "hist", machine: null, relPath: "data/loupe/0123456789ab-cached.png", cacheFile: "0123456789ab-cached.png",
    width: 1200, height: 600, format: "png", bytes: PNG.length, mtimeSec: 1700000200, createdAtSec: 1700000100, hasRealStat: true,
  };
  const localItem = {
    kind: "file", pathOrUrl: "/tmp/lazy.png", displayPath: "/tmp/lazy.png",
    source: "cwd", machine: null, mtimeSec: 90, bytes: PNG.length, hasRealStat: true,
  };
  const portraitItem = {
    kind: "file", pathOrUrl: "/tmp/portrait.png", displayPath: "/tmp/portrait.png",
    source: "hist", machine: null, relPath: "data/loupe/0123456789ab-port.png", cacheFile: "0123456789ab-port.png",
    width: 400, height: 800, format: "png", bytes: PNG.length, mtimeSec: 85, hasRealStat: true,
  };
  const remoteItem = {
    kind: "file", pathOrUrl: "/srv/remote.png", displayPath: "/srv/remote.png",
    source: "terminal", machine: "vps/a", mtimeSec: 80, bytes: PNG.length, hasRealStat: true,
  };
  const urlItem = {
    kind: "url", pathOrUrl: "https://example.com/web.png", displayPath: "https://example.com/web.png",
    source: "terminal", machine: null, mtimeSec: 70, bytes: 0,
  };
  const app = "/root/.config/herdr-app";
  const { store, fs } = fsMock();
  store.set("/tmp/lazy.png", PNG_B);
  store.set(`${app}/${cachedItem.relPath}`, PNG);
  store.set(`${app}/${portraitItem.relPath}`, PNG);
  store.set(`${app}/data/loupe/index.json`, JSON.stringify({
    entries: [
      { ...cachedItem, original: cachedItem.pathOrUrl, previewOnly: true },
      { ...portraitItem, original: portraitItem.pathOrUrl, previewOnly: true },
    ],
  }));
  let copyCalls = 0;
  let remoteCalls = 0;
  const clipboard = [];
  const timers = [];
  const timer = {
    after(ms, fn) {
      const entry = { ms, fn, cancelled: false, cancel() { entry.cancelled = true; } };
      timers.push(entry);
      return entry;
    },
    every() { return { cancel() {} }; },
  };
  const runTimer = (entry) => { if (!entry.cancelled) entry.fn(cx); };
  const herdr = herdrMock({
    home: () => "/Users/me",
    props: () => ({}),
    layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
    exec: async (cmd, args, opts) => {
      if (opts?.on) { remoteCalls++; return { code: 1, stdout: "", stderr: "" }; }
      if (cmd === "sh" && args[2] === "loupe-alloc") {
        if (store.has(args[3])) return { code: 9, stdout: "", stderr: "" };
        store.set(args[3], new Uint8Array(0));
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "rm") { store.delete(args[args.length - 1]); return { code: 0, stdout: "", stderr: "" }; }
      if (cmd === "sh" && args[2] === "loupe-stat") return { code: 0, stdout: `90\t${PNG_B.length}\t90\n`, stderr: "" };
      if (cmd === "sh" && args[2] === "loupe-copy") { copyCalls++; store.set(args[4], PNG_B); return { code: 0, stdout: `${PNG_B.length}\n`, stderr: "" }; }
      return { code: 1, stdout: "", stderr: "" };
    },
  }, store);

  const tr = makeTrackers();
  const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
  const tasks = [];
  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {}, stop_propagation() {}, write_to_clipboard(text) { clipboard.push(text); },
    timer,
    spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); },
  };
  const inst = new main.default();
  inst.init({}, cx);
  inst.panelMode.items = [cachedItem, localItem, portraitItem, remoteItem, urlItem];
  inst.panelMode.selected = 0;
  inst.panelMode.preview = cachedItem;
  inst.panelMode.previewFor = inst.panelMode.previewKey(cachedItem);
  await Promise.all(tasks.splice(0));

  // 1) Top preview stage hover opens large preview Popup with 200ms delay & tight p(4) frame
  inst.panelMode.onHoverTrigger("large", "stage", cachedItem, true, cx);
  assert.equal(timers[timers.length - 1].ms, 200, "large preview uses 200ms open delay");
  runTimer(timers[timers.length - 1]);
  tr.reset();
  inst.render(cx);
  const largeCard = tr.findById("lp-hover-large");
  assert.ok(largeCard, "renders lp-hover-large on top stage hover");
  assert.ok(largeCard.some(([m, v]) => m === "p" && v === 4), "large preview uses compact p(4) frame");
  const largeW = largeCard.find(([m]) => m === "w")?.[1];
  const largeStageH = tr.findById("lp-hv-large-stage")?.find(([m]) => m === "h")?.[1];
  assert.equal(largeW, 827, "default panelHeight=0 scales 1200x600 to availW=819 + 8px padding");
  assert.equal(largeStageH, 410, "default large preview keeps exact 2:1 aspect ratio");
  assert.ok(tr.calls.some(([m, v]) => m === "id" && String(v).startsWith("lp-hv-large-img:")));

  // Measuring panelHeight=1000 via lp-panel-root expands large preview up to 920px wide
  const rootSizeCb = tr.findById("lp-panel-root")?.find(([m]) => m === "on_size_change")?.[1];
  assert.equal(typeof rootSizeCb, "function", "lp-panel-root tracks panel height");
  rootSizeCb({ width: 320, height: 1000 }, cx);
  tr.reset();
  inst.render(cx);
  assert.equal(tr.findById("lp-hover-large")?.find(([m]) => m === "w")?.[1], 928, "tall window expands large preview to 920 + 8px padding");
  assert.equal(tr.findById("lp-hv-large-stage")?.find(([m]) => m === "h")?.[1], 460, "tall window keeps exact 2:1 ratio");

  // Active row removes redundant inline buttons, uses left accent bar, and top toolbar uses compact 22px buttons
  for (const id of ["lp-row-jump-0", "lp-row-reveal-0", "lp-row-copy-0"]) {
    assert.equal(tr.findById(id), null, `${id} removed from active list row`);
  }
  for (const id of ["lp-pv-open", "lp-pv-jump", "lp-pv-reveal", "lp-pv-copy-img", "lp-pv-copy", "lp-pv-del"]) {
    assert.ok(tr.findById(id)?.some(([m, v]) => m === "size" && v === 22), `${id} uses compact 22px toolbar button`);
  }
  const activeRowCalls = tr.findById("lp-row-0");
  assert.ok(activeRowCalls?.some(([m, v]) => m === "border_l" && v === 2), "active row shows 2px left accent bar");
  assert.ok(activeRowCalls?.some(([m, v]) => m === "py" && v === 5), "active row uses balanced py(5)");
  assert.ok(activeRowCalls?.some(([m, v]) => m === "pl" && v === 8) && activeRowCalls?.some(([m, v]) => m === "pr" && v === 10), "active row keeps text aligned");
  const inactiveRowCalls = tr.findById("lp-row-1");
  assert.ok(inactiveRowCalls?.some(([m, v]) => m === "px" && v === 10), "inactive row uses px(10)");
  assert.ok(inactiveRowCalls?.some(([m, v]) => m === "py" && v === 5), "inactive row uses balanced py(5)");
  assert.ok(tr.calls.some(([m, v]) => m === "line_height" && v === 1.3), "row filename uses balanced line_height(1.3)");
  assert.ok(tr.calls.some(([m, v]) => m === "line_height" && v === 1.25), "row path uses balanced line_height(1.25)");

  // Dynamic badge column width adapts tightly to label length: 2 -> 31, 3 -> 38, 4 -> 42
  const savedItems = inst.panelMode.items;
  inst.panelMode.items = [{ ...cachedItem, source: "terminal", terminal: "t5" }];
  tr.reset(); inst.render(cx);
  assert.equal(tr.findById("lp-row-badge-0")?.find(([m]) => m === "w")?.[1], 31, "2-char badge uses w(31)");
  inst.panelMode.items = [{ ...cachedItem, source: "cwd", terminal: null }];
  tr.reset(); inst.render(cx);
  assert.equal(tr.findById("lp-row-badge-0")?.find(([m]) => m === "w")?.[1], 38, "3-char badge uses w(38)");
  inst.panelMode.items = [{ ...cachedItem, source: "hist", terminal: null }];
  tr.reset(); inst.render(cx);
  assert.equal(tr.findById("lp-row-badge-0")?.find(([m]) => m === "w")?.[1], 42, "4-char badge uses w(42)");
  inst.panelMode.items = savedItems;
  inst.panelMode.onHoverTrigger("large", "stage", cachedItem, true, cx);
  runTimer(timers[timers.length - 1]);

  // 2) Warm hand-off: sliding from large preview to active row 0 thumb uses 40ms delay and single popup
  inst.panelMode.onHoverTrigger("thumb", "row-0", cachedItem, true, cx);
  assert.equal(timers[timers.length - 1].ms, 40, "warm hand-off uses 40ms delay");
  runTimer(timers[timers.length - 1]);
  tr.reset();
  inst.render(cx);
  assert.equal(tr.findById("lp-hover-large"), null, "only one hover popup open at a time");
  assert.ok(tr.findById("lp-hover-card"), "active row 0 also renders thumb Popup uniformly");

  // 3) Portrait row adapts narrowly (no horizontal pillarbox padding)
  inst.panelMode.onHoverTrigger("thumb", "row-2", portraitItem, true, cx);
  runTimer(timers[timers.length - 1]);
  tr.reset();
  inst.render(cx);
  const portCard = tr.findById("lp-hover-card");
  assert.ok(portCard, "portrait row renders thumb card");
  const portW = portCard.find(([m]) => m === "w")?.[1];
  const portH = tr.findById("lp-hv-stage")?.find(([m]) => m === "h")?.[1];
  assert.equal(portH, 260, "400x800 portrait scales to max height 260");
  assert.equal(portW, 176, "portrait card shrinks to min stage 168 + 8px frame instead of wide 340px box");

  // 4) Quick hover + leave cancels open timer -> zero popup, zero I/O
  inst.panelMode.clearHoverPreview();
  inst.panelMode.onRowHover(localItem, true, cx);
  const cancelEntry = timers[timers.length - 1];
  assert.equal(cancelEntry.ms, 160, "cold thumb hover uses 160ms delay");
  inst.panelMode.onRowHover(localItem, false, cx);
  assert.equal(cancelEntry.cancelled, true, "leaving before delay cancels hover open timer");
  runTimer(cancelEntry);
  assert.equal(inst.panelMode.hoverOpen, null);
  assert.equal(copyCalls, 0);

  // 5) Sustained hover on uncached local row lazy-caches previewOnly and renders Popup content
  inst.panelMode.onRowHover(localItem, true, cx);
  runTimer(timers[timers.length - 1]);
  await Promise.all(tasks.splice(0));
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  assert.equal(copyCalls, 1, "local hover lazily caches image once");
  assert.ok(inst.panelMode.hoverPreview?.relPath, "hoverPreview populated");
  tr.reset();
  inst.render(cx);
  assert.ok(tr.findById("lp-hover-card"), "Popup renders lp-hover-card for hovered row");
  assert.ok(tr.calls.some(([m, v]) => m === "id" && String(v).startsWith("lp-hv-img:")), "hover card renders preview image");

  // 6) Moving onto hover card keeps it alive across close grace timer
  inst.panelMode.onRowHover(localItem, false, cx);
  const closeEntry = timers[timers.length - 1];
  assert.equal(closeEntry.ms, 180);
  inst.panelMode.onHoverCardHover(true, cx);
  assert.equal(closeEntry.cancelled, true, "hovering card cancels close timer");
  runTimer(closeEntry);
  assert.ok(inst.panelMode.hoverOpen, "hover card stays open while pointer is over it");

  // 7) Leaving hover card clears popup after grace timer
  inst.panelMode.onHoverCardHover(false, cx);
  runTimer(timers[timers.length - 1]);
  assert.equal(inst.panelMode.hoverOpen, null);

  // 8) Cached item hits instantly with zero extra cache copy
  inst.panelMode.onRowHover(localItem, true, cx);
  runTimer(timers[timers.length - 1]);
  assert.equal(copyCalls, 1, "second hover reuses memory previewCache with zero extra copy");

  // 9) Warm hand-off to Info card on row 0 time cell compacts long CJK filename & deep path
  inst.panelMode.onHoverTrigger("info", "time-0", cachedItem, true, cx);
  assert.equal(timers[timers.length - 1].ms, 40, "sliding thumb->info uses 40ms warm hand-off");
  runTimer(timers[timers.length - 1]);
  tr.reset();
  inst.render(cx);
  const infoCard = tr.findById("lp-info-card");
  assert.ok(infoCard, "renders lp-info-card on time cell hover");
  assert.ok(infoCard.some(([m, v]) => m === "w" && v === 280), "info card stays fixed at 280px");
  const titleText = tr.findById("lp-info-title")?.find(([m]) => m === "child")?.[1] || "";
  assert.ok(titleText.includes("…") && Array.from(titleText).length <= 32, `CJK filename middle-truncated cleanly: ${titleText}`);
  assert.ok(tr.calls.some(([m, v]) => m === "child" && typeof v === "string" && v.startsWith("~/") && v.includes("…")), "deep local folder compacted with ~ and ellipsis");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "1200 × 600"), "resolution highlighted");
  assert.ok(!tr.calls.some(([m, v]) => m === "child" && v === "local"), "local items omit redundant local pill");
  const infoSpecs = tr.findById("lp-info-specs");
  assert.ok(infoSpecs?.some(([m]) => m === "bg"), "lp-info-specs uses tonal background");
  assert.ok(!infoSpecs?.some(([m]) => m === "border"), "lp-info-specs drops outer border");
  assert.ok(tr.findById("lp-info-details"), "lp-info-details wraps metadata rows");
  assert.ok(tr.calls.some(([m]) => m === "justify_between"), "metadata rows right-align values with justify_between");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Created"), "different created/modified shows Created");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Modified"), "different created/modified shows Modified");
  const infoActions = tr.findById("lp-info-actions");
  assert.ok(infoActions, "lp-info-actions rendered");
  assert.ok(infoActions?.some(([m]) => m === "bg") && infoActions?.some(([m, v]) => m === "p" && v === 2), "lp-info-actions is a single segmented tonal tray with p(2)");
  assert.ok(infoActions?.some(([m]) => m === "justify_between"), "lp-info-actions spaces single-row buttons evenly");
  assert.ok(!infoActions?.some(([m]) => m === "border_t"), "lp-info-actions drops top hairline divider");
  assert.equal(tr.findById("lp-info-copy-row"), null, "removed second row lp-info-copy-row");
  assert.equal(tr.findById("lp-info-nav-row"), null, "removed second row lp-info-nav-row");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Image"), "info card includes compact Image label");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Path"), "info card includes compact Path label");
  assert.ok(!tr.findById("lp-info-copy")?.some(([m]) => m === "border"), "segmented action buttons drop individual borders");
  assert.ok(!tr.findById("lp-info-copy-img")?.some(([m]) => m === "border"), "Copy Image button drops individual border");

  // Timestamp deduplication: identical Created and Modified shows only Created
  const sameTsItem = { ...cachedItem, mtimeSec: cachedItem.createdAtSec };
  inst.panelMode.items = [sameTsItem, localItem, portraitItem, remoteItem, urlItem];
  inst.panelMode.preview = sameTsItem;
  inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(sameTsItem) };
  tr.reset();
  inst.render(cx);
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Created"), "identical timestamps still show Created");
  assert.ok(!tr.calls.some(([m, v]) => m === "child" && v === "Modified"), "identical timestamps omit duplicate Modified row");
  inst.panelMode.items = [cachedItem, localItem, portraitItem, remoteItem, urlItem];
  inst.panelMode.preview = cachedItem;
  inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(cachedItem) };
  tr.reset();
  inst.render(cx);

  // 9b) Info card hover bridge & 4 interactive action buttons (Copy / Finder / Jump / Open)
  const bridge = tr.findById("lp-info-bridge");
  assert.ok(bridge?.some(([m, v]) => m === "pr" && v === 8), "lp-info-bridge spans the 8px gap seamlessly");
  assert.equal(typeof bridge?.find(([m]) => m === "on_hover")?.[1], "function", "lp-info-bridge owns hover keep-alive");
  assert.equal(typeof bridge?.find(([m]) => m === "on_mouse_down")?.[2], "function", "lp-info-bridge stops click-through");
  for (const id of ["lp-info-copy-img", "lp-info-copy", "lp-info-reveal", "lp-info-jump", "lp-info-open"]) {
    assert.ok(tr.findById(id), `${id} action button rendered inside lp-info-card`);
  }
  // Clicking Copy writes full path, keeps info card open, flips tooltip/icon, and keeps Path label stable
  tr.findById("lp-info-copy").find(([m]) => m === "on_click")[1]({}, cx);
  assert.equal(clipboard[clipboard.length - 1], cachedItem.pathOrUrl, "info Copy writes full path to clipboard");
  assert.ok(inst.panelMode.hoverOpen, "clicking Copy keeps info card open to show feedback");
  tr.reset();
  inst.render(cx);
  const copyAfter = tr.findById("lp-info-copy");
  assert.ok(copyAfter?.some(([m, v]) => m === "tooltip" && v === "Copied!"), "Copy button tooltip switches to Copied!");
  assert.ok(tr.calls.some(([m, v]) => m === "child" && v === "Path"), "Copy button keeps stable Path label without shifting row width");
  assert.ok(tr.calls.some(([m, v]) => m === "svg" && v === "mods/loupe/icons/check.svg"), "Copy button swaps to check.svg");

  // Clicking Reveal and Jump closes the info card cleanly
  tr.findById("lp-info-reveal").find(([m]) => m === "on_click")[1]({}, cx);
  assert.equal(inst.panelMode.hoverOpen, null, "clicking Reveal closes info card");
  inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(cachedItem) };
  tr.reset(); inst.render(cx);
  tr.findById("lp-info-jump").find(([m]) => m === "on_click")[1]({}, cx);
  assert.equal(inst.panelMode.hoverOpen, null, "clicking Jump closes info card");

  // Clicking Open on unselected row 2 (portraitItem) opens portraitItem overlay WITHOUT changing selected=0
  inst.panelMode.selected = 0;
  inst.panelMode.hoverOpen = { kind: "info", id: "time-2", key: inst.panelMode.previewKey(portraitItem) };
  tr.reset(); inst.render(cx);
  herdr.calls.length = 0;
  tr.findById("lp-info-open").find(([m]) => m === "on_click")[1]({}, cx);
  await Promise.all(tasks.splice(0));
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  assert.equal(inst.panelMode.hoverOpen, null, "clicking Open closes info card");
  assert.equal(inst.panelMode.selected, 0, "opening unselected row from Info card keeps panel selection intact");
  assert.ok(
    herdr.calls.some(([c, spec]) => c === "openOverlay" && spec?.props?.item?.displayPath === portraitItem.pathOrUrl),
    "info Open pops floating window for the hovered unselected item",
  );

  // 10) Remote & uncached URL show click-to-load hint with zero remote/network transfer
  inst.panelMode.onRowHover(remoteItem, true, cx);
  runTimer(timers[timers.length - 1]);
  assert.equal(remoteCalls, 0, "hover never fetches remote files");
  assert.equal(inst.panelMode.hoverPreviewError, "Remote file — click to load preview");

  inst.panelMode.onRowHover(urlItem, true, cx);
  runTimer(timers[timers.length - 1]);
  assert.equal(inst.panelMode.hoverPreviewError, "Web image — click to load preview");

  // 11) Selecting a row / hiding / closing clears hover preview immediately
  inst.panelMode.select(1, cx);
  assert.equal(inst.panelMode.hoverOpen, null, "select() clears active hover preview");
  inst.panelMode.onRowHover(remoteItem, true, cx);
  runTimer(timers[timers.length - 1]);
  inst.notePanelHidden();
  assert.equal(inst.panelMode.hoverOpen, null, "notePanelHidden() clears active hover preview");
  await inst.close();
  assert.equal(inst.panelMode.hoverOpen, null, "close() clears active hover preview");

  // 12) Changing scope to smart resets selection to 0 (even on same terminal)
  const inst2 = new main.default();
  inst2.init({}, cx);
  inst2.panelMode.items = [cachedItem, localItem];
  inst2.panelMode.selected = 1;
  inst2.panelMode.setScope("smart", cx);
  await Promise.all(tasks.splice(0));
  assert.equal(inst2.panelMode.selected, 0, "switching All -> Smart resets selection to index 0");
});

test("main.js: Copy Image works across macOS/Windows/Linux, caches remote/URL items, rejects MP4, updates feedback, and supports Cmd/Ctrl+C", async () => {
  const makeTimer = () => {
    const entries = [];
    return {
      entries,
      after(ms, fn) {
        const entry = { ms, fn, cancelled: false, cancel() { entry.cancelled = true; } };
        entries.push(entry);
        return entry;
      },
      every() { return { cancel() {} }; },
      runLast(cx) {
        const e = entries[entries.length - 1];
        if (e && !e.cancelled) e.fn(cx);
      },
    };
  };

  // 1) macOS: local PNG, JPEG, and SVG pass positional args safely (never interpolated)
  for (const [path, fmt] of [
    ["/tmp/a 'quoted' $shot.png", "png"],
    ["/tmp/photo.jpg", "jpeg"],
    ["/tmp/icon.svg", "svg"],
  ]) {
    const { store, fs } = fsMock();
    store.set(path, PNG);
    const execs = [];
    const timer = makeTimer();
    const tasks = [];
    const herdr = herdrMock({
      window: () => ({ visible: true, platform: "macos" }),
      layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
      exec: async (...a) => { execs.push(a); return { code: 0, stdout: "", stderr: "" }; },
    }, store);
    const tr = makeTrackers();
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, timer, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default();
    inst.init({}, cx);
    await Promise.all(tasks.splice(0));
    const item = { kind: "file", pathOrUrl: path, displayPath: path, machine: null, source: "cwd", format: fmt === "jpeg" ? "jpeg" : fmt };
    inst.panelMode.items = [item];
    inst.panelMode.selected = 0;
    inst.panelMode.preview = item;
    inst.panelMode.copyImageItem(item, item, cx);
    await Promise.all(tasks.splice(0));
    const osa = execs.filter(([c]) => c === "osascript");
    assert.equal(osa.length, 1, `macOS ${fmt} runs osascript once`);
    const [cmd, args, opts] = osa[0];
    assert.equal(cmd, "osascript");
    assert.equal(opts.on, undefined, "clipboard exec is always local");
    assert.deepEqual([...args.slice(0, 3)], ["-l", "JavaScript", "-e"]);
    assert.equal(args[3].includes(path), false, "path is never interpolated into JXA script");
    assert.equal(args[4], path);
    assert.equal(args[5], fmt);
  }

  // 2) Windows: Base64-encoded path and STA WinForms PNG clipboard command
  {
    const winPath = "C:\\Users\\me\\pic 'quote'.png";
    const { store, fs } = fsMock();
    store.set(winPath, PNG);
    const execs = [];
    const tasks = [];
    const timer = makeTimer();
    const herdr = herdrMock({
      window: () => ({ visible: true, platform: "windows" }),
      appHome: () => "C:\\Users\\me\\.config\\herdr-app",
      layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
      exec: async (...a) => { execs.push(a); return { code: 0, stdout: "", stderr: "" }; },
    }, store);
    const tr = makeTrackers();
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, timer, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default();
    inst.init({}, cx);
    await Promise.all(tasks.splice(0));
    const item = { kind: "file", pathOrUrl: winPath, displayPath: winPath, machine: null, source: "cwd", format: "png" };
    inst.panelMode.copyImageItem(item, item, cx);
    await Promise.all(tasks.splice(0));
    const ps = execs.filter(([c]) => c === "powershell.exe");
    assert.equal(ps.length, 1, "Windows copy runs powershell once");
    const [cmd, args] = ps[0];
    assert.equal(cmd, "powershell.exe");
    assert.ok(args.includes("-STA"), "Windows clipboard uses -STA");
    const script = args[args.length - 1];
    assert.ok(script.includes("System.Windows.Forms") && script.includes("SetDataObject") && script.includes("'PNG'"));
    const b64 = script.match(/FromBase64String\('([^']+)'\)/)[1];
    assert.equal(Buffer.from(b64, "base64").toString("utf8"), winPath);
  }

  // 3) Linux: sh positional args + exit 127 warning
  {
    const linuxPath = "/tmp/pic.png";
    const { store, fs } = fsMock();
    store.set(linuxPath, PNG);
    const execs = [];
    const tasks = [];
    const herdr = herdrMock({
      window: () => ({ visible: true, platform: "linux" }),
      layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
      exec: async (...a) => { execs.push(a); return { code: 127, stdout: "", stderr: "" }; },
    }, store);
    const tr = makeTrackers();
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, timer: makeTimer(), spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default();
    inst.init({}, cx);
    await Promise.all(tasks.splice(0));
    const item = { kind: "file", pathOrUrl: linuxPath, displayPath: linuxPath, machine: null, source: "cwd", format: "png" };
    inst.panelMode.copyImageItem(item, item, cx);
    await Promise.all(tasks.splice(0));
    const shCopy = execs.filter(([c, a]) => c === "sh" && a?.[2] === "loupe-copy-image");
    assert.equal(shCopy.length, 1, "Linux copy runs loupe-copy-image once");
    assert.equal(shCopy[0][1][3], linuxPath);
    assert.equal(shCopy[0][1][4], "png");
    assert.ok(herdr.calls.some(([c, n]) => c === "notify" && /wl-copy|xclip/.test(n?.body || "")), "exit 127 warns user to install wl-copy/xclip");
  }

  // 4) Remote item: caches locally first on first copy, reuses cache on second copy
  {
    const app = "/root/.config/herdr-app";
    const { store, fs } = fsMock();
    let remoteFetches = 0;
    const clipExecs = [];
    const tasks = [];
    const timer = makeTimer();
    const b64Png = Buffer.from(PNG).toString("base64");
    const herdr = herdrMock({
      window: () => ({ visible: true, platform: "macos" }),
      appHome: () => app,
      layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
      exec: async (cmd, args, opts) => {
        if (opts?.on === "vps/a") {
          remoteFetches++;
          return { code: 0, stdout: `100\t${PNG.length}\t100\n${b64Png}\n`, stderr: "" };
        }
        if (cmd === "sh" && args[2] === "loupe-alloc") {
          if (store.has(args[3])) return { code: 9, stdout: "", stderr: "" };
          store.set(args[3], new Uint8Array(0));
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "osascript") {
          clipExecs.push(args);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    }, store);
    const tr = makeTrackers();
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard() {}, timer, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default();
    inst.init({}, cx);
    await Promise.all(tasks.splice(0));
    const remoteItem = { kind: "file", pathOrUrl: "/srv/remote.png", displayPath: "/srv/remote.png", machine: "vps/a", source: "terminal", format: "png" };
    inst.panelMode.items = [remoteItem];
    inst.panelMode.selected = 0;
    inst.panelMode.copyImageItem(remoteItem, null, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(remoteFetches, 1, "uncached remote image fetched once");
    assert.equal(clipExecs.length, 1, "cached remote copy sent to clipboard");
    assert.ok(clipExecs[0][4].startsWith(`${app}/data/loupe/`), "clipboard copies local cached file");
    inst.panelMode.copyImageItem(remoteItem, null, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(remoteFetches, 1, "second copy reuses remembered local cache without re-fetching");
    assert.equal(clipExecs.length, 2);
  }

  // 5) MP4 hides copy-image buttons & warns without invoking clipboard; PNG toolbar + Info + Window + Cmd+C/Cmd+Shift+C feedback
  {
    const { store, fs } = fsMock();
    store.set("/tmp/a.png", PNG);
    const clipExecs = [];
    const clipboard = [];
    const tasks = [];
    const timer = makeTimer();
    const herdr = herdrMock({
      window: () => ({ visible: true, platform: "macos" }),
      layout: () => ({ id: "loupe", type: "block", hidden: false, content: { mod: "loupe" } }),
      exec: async (cmd, args) => {
        if (cmd === "osascript") { clipExecs.push(args); return { code: 0, stdout: "", stderr: "" }; }
        return { code: 0, stdout: "", stderr: "" };
      },
    }, store);
    const tr = makeTrackers();
    const main = (await loadModule("main.js", makeContext(), { herdr, "fs/promises": fs, ...tr.ui }, { fresh: true })).namespace;
    const cx = { focus_handle: () => ({ focus() {} }), notify() {}, stop_propagation() {}, write_to_clipboard(s) { clipboard.push(s); }, timer, spawn(fn) { tasks.push(Promise.resolve().then(() => fn(cx))); } };
    const inst = new main.default();
    inst.init({}, cx);
    await Promise.all(tasks.splice(0));
    const pngItem = { kind: "file", pathOrUrl: "/tmp/a.png", displayPath: "/tmp/a.png", machine: null, source: "cwd", format: "png", width: 10, height: 10, bytes: PNG.length };
    const mp4Item = { kind: "file", pathOrUrl: "/tmp/v.mp4", displayPath: "/tmp/v.mp4", machine: null, source: "cwd", format: "mp4", width: 10, height: 10, bytes: MP4.length };
    inst.panelMode.items = [mp4Item, pngItem];
    inst.panelMode.selected = 0;
    inst.panelMode.preview = mp4Item;
    inst.panelMode.hoverOpen = { kind: "info", id: "time-0", key: inst.panelMode.previewKey(mp4Item) };
    inst.render(cx);
    assert.equal(tr.findById("lp-pv-copy-img"), null, "MP4 hides lp-pv-copy-img");
    assert.equal(tr.findById("lp-info-copy-img"), null, "MP4 hides lp-info-copy-img");
    inst.panelMode.copyImageItem(mp4Item, mp4Item, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(clipExecs.length, 0, "MP4 copy image never invokes clipboard script");
    assert.ok(herdr.calls.some(([c, n]) => c === "notify" && /Cannot copy MP4 video as an image.*Cmd\+Shift\+C/.test(n?.body || "")), "MP4 copy image warns user with path shortcut");

    // Cmd+C on MP4 row in PanelMode warns instead of swallowing silently
    herdr.calls.length = 0;
    let panelStop = false;
    inst.panelMode.onKeyDown({ key: "c", is_held: false, modifiers: { platform: true } }, { ...cx, stop_propagation() { panelStop = true; } });
    await Promise.all(tasks.splice(0));
    assert.equal(panelStop, true, "PanelMode Cmd+C on MP4 stops propagation");
    assert.equal(clipExecs.length, 0, "PanelMode Cmd+C on MP4 never invokes clipboard script");
    assert.ok(herdr.calls.some(([c, n]) => c === "notify" && /Cannot copy MP4 video as an image.*Cmd\+Shift\+C/.test(n?.body || "")), "PanelMode Cmd+C on MP4 warns user");

    // Select PNG and click lp-pv-copy-img -> Image copied! + check.svg -> resets after 1500ms
    inst.panelMode.selected = 1;
    inst.panelMode.preview = pngItem;
    inst.panelMode.hoverOpen = { kind: "info", id: "time-1", key: inst.panelMode.previewKey(pngItem) };
    tr.reset(); inst.render(cx);
    tr.findById("lp-pv-copy-img").find(([m]) => m === "on_click")[1]({}, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(clipExecs.length, 1);
    tr.reset(); inst.render(cx);
    assert.equal(tr.findById("lp-pv-copy-img")?.find(([m]) => m === "tooltip")?.[1], "Image copied!");
    assert.equal(tr.findById("lp-info-copy-img")?.find(([m]) => m === "tooltip")?.[1], "Image copied!");
    assert.ok(tr.calls.some(([m, v]) => m === "svg" && v === "mods/loupe/icons/check.svg"));
    timer.runLast(cx);
    tr.reset(); inst.render(cx);
    assert.equal(tr.findById("lp-pv-copy-img")?.find(([m]) => m === "tooltip")?.[1], "Copy image");

    // Cmd+C triggers Copy Image; Cmd+Shift+C triggers Copy Path
    inst.panelMode.onKeyDown({ key: "c", is_held: false, modifiers: { platform: true } }, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(clipExecs.length, 2, "Cmd+C invokes Copy Image on macOS");
    inst.panelMode.onKeyDown({ key: "c", is_held: false, modifiers: { platform: true, shift: true } }, cx);
    assert.equal(clipboard[clipboard.length - 1], "/tmp/a.png", "Cmd+Shift+C copies path on macOS");

    // Floating window lp-copy-img feedback + Cmd+C
    const herdrWin = herdrMock({
      props: () => ({ mode: "window", overlay: "ov1", item: pngItem }),
      window: () => ({ visible: true, platform: "macos" }),
      exec: async (cmd, args) => {
        if (cmd === "osascript") { clipExecs.push(args); return { code: 0, stdout: "", stderr: "" }; }
        return { code: 0, stdout: "", stderr: "" };
      },
    }, store);
    const tw = makeTrackers();
    const mainWin = (await loadModule("main.js", makeContext(), { herdr: herdrWin, "fs/promises": fs, ...tw.ui }, { fresh: true })).namespace;
    const winInst = new mainWin.default();
    winInst.init({}, cx);
    await Promise.all(tasks.splice(0));
    winInst.windowMode.winWidth = 900;
    winInst.windowMode.item = pngItem;
    winInst.render(cx);
    tw.findById("lp-copy-img").find(([m]) => m === "on_click")[1]({}, cx);
    await Promise.all(tasks.splice(0));
    assert.equal(clipExecs.length, 3, "window lp-copy-img copies image");
    tw.reset(); winInst.render(cx);
    assert.equal(tw.findById("lp-copy-img")?.find(([m]) => m === "tooltip")?.[1], "Image copied!");
    timer.runLast(cx);
    tw.reset(); winInst.render(cx);
    assert.equal(tw.findById("lp-copy-img")?.find(([m]) => m === "tooltip")?.[1], "Copy image");

    // Cmd+C on MP4 in WindowMode warns instead of swallowing silently
    herdrWin.calls.length = 0;
    winInst.windowMode.item = mp4Item;
    tw.reset(); winInst.render(cx);
    const winKeyHandler = tw.findById("lp-window-root")?.find(([m]) => m === "on_key_down")?.[1];
    assert.equal(typeof winKeyHandler, "function", "WindowMode exposes on_key_down");
    let winStop = false;
    winKeyHandler({ key: "c", is_held: false, modifiers: { platform: true } }, { ...cx, stop_propagation() { winStop = true; } });
    await Promise.all(tasks.splice(0));
    assert.equal(winStop, true, "WindowMode Cmd+C on MP4 stops propagation");
    assert.equal(clipExecs.length, 3, "WindowMode Cmd+C on MP4 never invokes clipboard script");
    assert.ok(herdrWin.calls.some(([c, n]) => c === "notify" && /Cannot copy MP4 video as an image.*Cmd\+Shift\+C/.test(n?.body || "")), "WindowMode Cmd+C on MP4 warns user");

    // Monochrome currentColor SVG renders via svg().text_color() with 4x vector upscale (24->96), while PNG uses image()
    const monoSvg = {
      kind: "file", pathOrUrl: "/tmp/copy-image.svg", displayPath: "/tmp/copy-image.svg",
      machine: null, source: "cwd", format: "svg", monochrome: true, width: 24, height: 24, bytes: 375,
      cacheFile: "0123456789ab-copy-image.svg", relPath: "data/loupe/0123456789ab-copy-image.svg",
    };
    inst.panelMode.items = [monoSvg, pngItem];
    inst.panelMode.selected = 0;
    inst.panelMode.preview = monoSvg;
    tr.reset(); inst.render(cx);
    const monoEl = tr.findById(`lp-pv-img:${monoSvg.cacheFile}`);
    assert.ok(monoEl, "monochrome SVG renders in preview stage");
    assert.ok(monoEl.some(([m, v]) => m === "w" && v === 96) && monoEl.some(([m, v]) => m === "h" && v === 96), "24x24 SVG upscales 4x to 96x96 in preview stage");
    assert.ok(monoEl.some(([m]) => m === "text_color"), "monochrome SVG applies theme text_color");
    assert.ok(tr.calls.some(([m, v]) => m === "svg" && v === monoSvg.relPath), "monochrome SVG uses svg() element");
    assert.ok(!tr.calls.some(([m, v]) => m === "image" && v === monoSvg.relPath), "monochrome SVG does not use image() element");
  }
});

