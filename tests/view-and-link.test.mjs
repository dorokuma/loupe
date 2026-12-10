import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeContext, loadModule } from "./harness.mjs";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 3, 0, 0, 0, 5, 8, 2]);
const PNG_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 9, 0, 0, 0, 7, 8, 2]);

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
      background: "#111", popover: "#222", raised: "#333", hover: "#444",
      border: "#555", foreground: "#eee", muted: "#aaa", dim: "#888",
      accent: "#07f", solid: "#fff", solid_foreground: "#000",
    }),
    settings: () => ({ zoom: 1 }),
    props: () => ({}),
    run: (...a) => calls.push(["run", ...a]),
    focused: () => null,
    spaces: () => [],
    machines: () => [],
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
      return (...args) => { log.push([String(prop), ...args]); return el; };
    },
  });
  return el;
}

const gpui = (log) => ({
  "gpui-kit": { View: class {}, div: () => makeEl(log), svg: () => makeEl(log), image: () => makeEl(log) },
  "gpui-base": { v_flex: () => makeEl(log), h_flex: () => makeEl(log), Scrollbar: { vertical: () => makeEl(log) }, ScrollHandle: { new: () => ({}) } },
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
    "gpui-base": { v_flex: () => makeEl(calls), h_flex: () => makeEl(calls), Scrollbar: { vertical: (id) => { scrollbarArgs.push(id); return makeEl(calls); } }, ScrollHandle: { new: () => ({}) } },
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
    "gpui-base": { v_flex: el, h_flex: el, Scrollbar: { vertical: el }, ScrollHandle: { new: () => ({}) } },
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
  const mocks = { herdr, "fs/promises": fsMock().fs, ...gpui([]) };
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
      execCalls.push({ cmd, dir: args[0], on: opts?.on || null, marker: args[2] });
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
  const herdr = herdrMock({ checking: () => false, props: () => ({ mode: "window", overlay: "ov1" }) });
  const calls = [];
  const ctx = makeContext();
  const main = (await loadModule("main.js", ctx, { herdr, "fs/promises": fsMock().fs, ...gpui(calls) }, { fresh: true })).namespace;
  // spawn is a no-op here: this test is about the rendered empty state only.
  const cx = { focus_handle: () => ({}), notify: () => {}, timer: { every() {} }, spawn: () => {}, write_to_clipboard() {} };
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

  const keyHandlers = calls.filter(([m]) => m === "on_key_down").map(([, fn]) => fn);
  assert.ok(keyHandlers.length >= 1, "empty window registers on_key_down");
  const stop = { called: false, stop_propagation() { this.called = true; } };
  keyHandlers[0]({ key: "escape", keystroke: "escape", modifiers: {} }, stop);
  assert.ok(herdr.calls.some(([c, id]) => c === "closeOverlay" && id === "ov1"), "Escape closes the empty window");
  assert.equal(stop.called, true, "Escape is consumed by the window");
});

test("main.js: an empty floating window scans on open, shows the newest image and pages with ← / →", async () => {
  const store = new Map();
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