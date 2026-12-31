import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeContext, loadModule } from "./harness.mjs";

const ctx = makeContext();
const mod = await loadModule("discover.js", ctx, {});
const {
  parseRawLinkTarget, expandHome, normalizePath, isExcludedAgentImage,
  extractTerminalImageRefs, discoverRecentImages, resolveHomeFor, buildFindArgs,
  normalizeWindowsPath, buildWindowsScanCommand, TEMP_PLACEHOLDER,
  parseFindLine, batchStatFiles,
  extractAgyConversationId, extractTerminalConversationIds, buildTerminalConvMap,
} = mod.namespace;
test("MP4 discovery: complete and wrapped terminal paths, URL, POSIX/Windows scan and HIST dedupe", async () => {
  const output = "/work/one.mp4\n/work/\ntwo.MP4\nhttps://x.test/movie.mp4?sig=1\n/work/no.webm";
  const refs = plain(extractTerminalImageRefs(output, { cwd: "/work", homeDir: "/root" }));
  assert.deepEqual(new Set(refs.map((item) => item.pathOrUrl)), new Set(["/work/one.mp4", "/work/two.MP4", "https://x.test/movie.mp4?sig=1"]));
  assert.ok(buildFindArgs("/work", 3, 7).includes("*.mp4"));
  assert.ok(buildWindowsScanCommand(["C:/work"], 7, 3).includes("'.mp4'"));
  const cacheFile = "0123456789ab-one.mp4", app = "/root/.config/herdr-app";
  const items = plain(await discoverRecentImages({
    appHomeDir: app, homeDir: "/root", focusCtx: { terminal: "t1", machine: null, cwd: "/work" },
    hc: async () => ({ code: 0, stdout: "/work/one.mp4", stderr: "" }),
    exec: async (cmd) => ({ code: 0, stdout: cmd === "find" ? "1000\t20\t/work/one.mp4" : "", stderr: "" }),
    fs: { exists: async () => true, readdir: async () => [cacheFile], readFile: async () => JSON.stringify({ entries: [{ original: "/work/one.mp4", cacheFile, format: "mp4", width: 0, height: 0, bytes: 20, mtimeSec: 1000 }] }) },
  }));
  assert.equal(items.filter((item) => item.pathOrUrl === "/work/one.mp4").length, 1);
  assert.equal(items[0].cacheFile, cacheFile); assert.equal(items[0].format, "mp4");
});

const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

test("parseRawLinkTarget: file:// percent-decodes; http(s) keeps signed %XX escaping", () => {
  assert.equal(parseRawLinkTarget("file://localhost/tmp/fig%20one.png:12:3", "/w"), "/tmp/fig one.png");
  assert.equal(parseRawLinkTarget("file:///tmp/图.png#L5-L12", "/w"), "/tmp/图.png");
  assert.equal(parseRawLinkTarget("./charts/out.png#L5-L12", "/work/proj"), "/work/proj/charts/out.png");
  assert.equal(parseRawLinkTarget("https://x.com/a%20b.png?sig=a%2Bb%3D", "/w"),
    "https://x.com/a%20b.png?sig=a%2Bb%3D");
  assert.equal(expandHome(parseRawLinkTarget("~/pics/a.png", "/w"), "/root"), "/root/pics/a.png");
  assert.equal(expandHome(parseRawLinkTarget("~/pics/a.png", "/w"), null), "~/pics/a.png");
  assert.equal(normalizePath("/a/b/../c/./d"), "/a/c/d");
  assert.equal(normalizePath("/a/b/../../"), "/");
});

test("parseRawLinkTarget: Windows drive paths and file:///C:/ survive intact", () => {
  assert.equal(parseRawLinkTarget("C:\\Users\\me\\pics\\plot.png", "/work"), "C:/Users/me/pics/plot.png");
  assert.equal(parseRawLinkTarget("C:\\dir\\..\\pics\\fig.PNG", null), "C:/pics/fig.PNG");
  assert.equal(parseRawLinkTarget("file:///C:/Users/me/out.png", null), "C:/Users/me/out.png");
  assert.equal(parseRawLinkTarget("`C:\\Users\\me\\a b.png`", null), "C:/Users/me/a b.png");
  // Windows-relative must NOT be cwd-joined onto a POSIX cwd, and drive letter
  // + line suffix `:12` must not eat the drive.
  assert.equal(parseRawLinkTarget("C:\\work\\chart.png:12", "/w"), "C:/work/chart.png");
  assert.equal(normalizeWindowsPath("C:/a/./b/../c"), "C:/a/c");
  assert.equal(isExcludedAgentImage("C:\\proj\\.system_generated\\x.png"), true);
  assert.equal(isExcludedAgentImage("C:\\proj\\.git\\x.png"), true);
});

test("resolveHomeFor reads home on the target machine, never local home()", async () => {
  const exec = async (_cmd, _args, opts) => ({ code: 0, stdout: "/home/remote-user\n", stderr: "", on: opts?.on });
  assert.equal(await resolveHomeFor(exec, "vps/t7", "/root"), "/home/remote-user");
  const failing = async () => { throw new Error("offline"); };
  assert.equal(await resolveHomeFor(failing, "vps/t7", "/root"), null, "remote failure keeps literal '~/'");
  assert.equal(await resolveHomeFor(failing, null, "/root"), "/root", "local uses supplied home");
});

test("isExcludedAgentImage filters agent-internal and app-home paths", () => {
  const opts = { homeDir: "/root", appHomeDir: "/root/.config/herdr-app" };
  assert.equal(isExcludedAgentImage("/root/.gemini/antigravity-cli/brain/s/.user_uploaded/a.png", opts), true);
  assert.equal(isExcludedAgentImage("/root/.system_generated/logs/media/x.png", opts), true);
  assert.equal(isExcludedAgentImage("/root/.config/herdr-app/data/loupe/x.png", opts), true);
  assert.equal(isExcludedAgentImage("/root/.local/state/herdr-core/default/files/a.png", opts), true);
  assert.equal(isExcludedAgentImage("/tmp/herdr-foo/x.png", opts), true);
  assert.equal(isExcludedAgentImage("/tmp/dispatch-x/y.png", opts), true);
  for (const raw of ["/tmp/lp-test/x.png", "/tmp/work/../lp-test/x.png", "file:///tmp/lp-test/x.png"]) {
    assert.equal(isExcludedAgentImage(parseRawLinkTarget(raw), opts), true, raw);
  }
  assert.equal(isExcludedAgentImage(parseRawLinkTarget("C:\\tmp\\lp-test\\x.png"), opts), false, "Windows drive path is not the POSIX /tmp prefix");
  assert.equal(isExcludedAgentImage("/tmp/lp.png", opts), false, "only lp- directories are excluded");
  assert.equal(isExcludedAgentImage("/tmp/draw.png", opts), false);
});

test("extractTerminalImageRefs handles Markdown, file://, URL, soft-wrap and exclusions", () => {
  const text = [
    "old /tmp/old.png",
    "![plot](/workspace/proj/plot.png)",
    "see `file:///tmp/plot2.png`",
    "https://example.com/chart.png?sig=abc%20def",
    "wrap: /tmp/very/long/path/to/fig",
    "ure.png",
    "excluded /root/.gemini/antigravity-cli/brain/s/.user_uploaded/x.png",
    "C:\\Users\\me\\Desktop\\shot.png",
  ].join("\n");
  const refs = plain(extractTerminalImageRefs(text, {
    cwd: "/workspace/proj", homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
  }));
  const paths = refs.map((r) => r.pathOrUrl);
  assert.ok(paths.includes("/workspace/proj/plot.png"));
  assert.ok(paths.includes("/tmp/plot2.png"));
  assert.ok(paths.includes("https://example.com/chart.png?sig=abc%20def"), "URL %20 preserved");
  assert.ok(paths.includes("/tmp/very/long/path/to/figure.png"), "soft-wrapped path rejoined");
  assert.ok(paths.includes("C:/Users/me/Desktop/shot.png"), "Windows drive path extracted");
  assert.ok(!paths.some((p) => p.includes(".user_uploaded")));
  assert.ok(paths.indexOf("/workspace/proj/plot.png") < paths.indexOf("/tmp/old.png"));
});

const findDir = (args) => (args[0] === "-H" ? args[1] : args[0]);

test("buildFindArgs: exec('find', argv) with -H, real parens, positional dir, no sh -c", () => {
  const args = plain(buildFindArgs("/some dir/$(touch x)", 3, 7));
  assert.equal(args[0], "-H", "leading -H follows only symlinked scan roots");
  assert.equal(args[1], "/some dir/$(touch x)", "directory is argv[1] after -H, passed verbatim");
  assert.ok(args.includes(".venv") && args.includes("venv"), "prunes .venv and venv dirs");
  assert.ok(args.includes("(") && args.includes(")"), "real find group primitives, not shell-escaped strings");
  assert.ok(!args.some((a) => String(a).includes("\\(")), "no backslash-escaped parens");
  assert.ok(args.indexOf("-prune") < args.indexOf("-mtime"), "date predicate after prune");
  assert.ok(args.indexOf("-mtime") < args.indexOf("-iname"), "date predicate on file branch");
  assert.deepEqual(args.slice(args.indexOf("-mtime"), args.indexOf("-mtime") + 2), ["-mtime", "-7"]);
  assert.ok(args.includes("-maxdepth") && args[args.indexOf("-maxdepth") + 1] === "3");
  assert.ok(!args.includes("-printf"), "GNU find uses -exec stat -c, not -printf");
  assert.ok(args.includes("-exec") && args.includes("stat") && args.includes("-c"), "GNU stat -c emitter");
  assert.equal(args[args.indexOf("-c") + 1], "%W\t%Y\t%s\t%n");
  assert.equal(args[args.length - 1], "+", "exec terminated with +");
  assert.ok(args.indexOf("{}") < args.indexOf("+"), "{} precedes +");
});

test("buildFindArgs bsd-remote: NO GNU -c/-printf, uses BSD stat -f instead", () => {
  const args = plain(buildFindArgs("/data/pics", 3, 7, "bsd-remote"));
  assert.ok(!args.includes("-printf"), "BSD find must never receive GNU -printf");
  assert.ok(!args.includes("-c"), "BSD stat must never receive GNU -c");
  assert.ok(args.includes("-exec") && args.includes("stat") && args.includes("-f"), "BSD stat -f emitter");
  assert.equal(args[args.indexOf("-f") + 1], "%B\t%m\t%z\t%N");
  assert.ok(args.includes("{}"), "BSD -exec includes the {} filename placeholder");
  assert.equal(args.indexOf("+"), args.length - 1, "exec terminated with +");
  assert.ok(args.indexOf("{}") < args.indexOf("+"), "{} precedes +");
});

test("discoverRecentImages: fixed find argv, date on file branch, 50→40 cap", async () => {
  const calls = [];
  const hc = async (args) => {
    calls.push(["hc", args]);
    return { code: 0, stdout: "term output /tmp/term.png\n", stderr: "" };
  };
  const exec = async (cmd, args, opts) => {
    calls.push(["exec", cmd, args, opts?.on || null]);
    assert.equal(cmd, "find", "direct find exec, no sh -c");
    const dir = findDir(args);
    assert.ok(!String(dir).includes("$(..."), "dir passed as argv");
    if (dir.includes("/brain")) return { code: 0, stdout: `100.0\t10\t${dir}/s/brain.png\n`, stderr: "" };
    if (dir === "/tmp") throw new Error("/tmp must not be blindly scanned");
    if (dir.includes("proj")) {
      const rows = Array.from({ length: 50 }, (_, i) => `200.${i}\t20\t/proj/img${i}.png`).join("\n");
      return { code: 0, stdout: rows + "\n", stderr: "" };
    }
    if (dir === "/root") return { code: 0, stdout: `150.0\t30\t/root/home.png\n`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const items = await discoverRecentImages({
    exec, hc, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t7", machine: null, cwd: "/proj" },
  });
  assert.equal(items.length, 40, "50 discovered rows are truncated to 40 (no false green)");
  const paths = items.map((x) => x.pathOrUrl);
  assert.ok(paths.includes("/tmp/term.png"), "terminal source present");
  assert.ok(calls.some((c) => c[2] && findDir(c[2]) === "/proj"), "cwd was scanned");
  assert.ok(calls.some((c) => c[2] && String(findDir(c[2])).endsWith("/brain")), "brain dirs were scanned");
  for (let i = 1; i < items.length; i++) {
    assert.ok((items[i - 1].mtimeSec || 0) >= (items[i].mtimeSec || 0));
  }
});

test("shell-special directory name passed verbatim as find argv, never evaluated", async () => {
  const evil = '/tmp/$(touch /tmp/pwned_loupe)-"x`';
  const calls = [];
  const exec = async (_cmd, args) => { calls.push({ args }); return { code: 0, stdout: "", stderr: "" }; };
  const hc = async () => ({ code: 0, stdout: "", stderr: "" });
  await discoverRecentImages({
    exec, hc, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: null, machine: null, cwd: evil },
  });
  assert.ok(calls.length > 0, "exec called for scans");
  for (const call of calls) {
    assert.equal(call.args[call.args.indexOf("-maxdepth") - 1], findDir(call.args), "dir is positional argv");
    assert.ok(!call.args.slice(2).some((a) => String(a).includes("touch")), "payload only in dir argv");
  }
  assert.ok(calls.some((c) => findDir(c.args).includes("touch")), "evil dir passed verbatim");
});

test("scanHomeDir drives depth: home root uses maxdepth 1, other cwd uses 3", async () => {
  const seen = [];
  const hc = async () => ({ code: 0, stdout: "", stderr: "" });
  // Remote HOME resolves to /home/remote-user; cwd == home => depth 1.
  const homeExec = async (cmd, args, opts) => {
    if (cmd === "sh") return { code: 0, stdout: "/home/remote-user\n", stderr: "" };
    if (opts?.on === "vps" && findDir(args) === "/home/remote-user") {
      seen.push({ dir: findDir(args), depth: args[args.indexOf("-maxdepth") + 1] });
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  await discoverRecentImages({
    exec: homeExec, hc, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: null, machine: "vps", cwd: "/home/remote-user/" },
  });
  assert.ok(seen.some((s) => s.dir === "/home/remote-user" && s.depth === "1"),
    "normalized cwd === scanHomeDir uses maxdepth 1");

  const seen2 = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") return { code: 0, stdout: "/home/remote-user\n", stderr: "" };
      if (opts?.on === "vps" && findDir(args) === "/home/remote-user/proj") {
        seen2.push({ dir: findDir(args), depth: args[args.indexOf("-maxdepth") + 1] });
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: null, machine: "vps", cwd: "/home/remote-user/proj" },
  });
  assert.ok(seen2.some((s) => s.depth === "3"), "non-home cwd uses maxdepth 3");
});

test("cwd=/ and /tmp skipped (incl. trailing-slash equivalents), /tmp never blindly scanned", async () => {
  for (const root of ["/", "/tmp/", "/./", "/tmp"]) {
    const calls2 = [];
    await discoverRecentImages({
      exec: async (cmd, args, opts) => {
        if (cmd === "find") calls2.push({ dir: findDir(args), on: opts?.on || null, depth: args[args.indexOf("-maxdepth") + 1] });
        return { code: 0, stdout: cmd === "sh" ? "/home/remote" : "", stderr: "" };
      },
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
      focusCtx: { terminal: null, machine: "vps/t7", cwd: root },
    });
    assert.ok(!calls2.some((c) => c.dir === "/"), "cwd=/ skipped");
    assert.ok(!calls2.some((c) => c.dir === "/tmp"), "/tmp is never blindly scanned");
    assert.ok(calls2.filter((c) => c.dir.includes("brain")).every((c) => c.on === null), "local brains stay local");
  }
});

test("remote scans try GNU stat -c first, fall back to BSD stat -f on option rejection; local linux stays GNU", async () => {
  // GNU-capable remote: first find (GNU) succeeds -> no BSD retry, { on } kept.
  const gnuCalls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "find") gnuCalls.push({ on: opts?.on || null, gnu: args.includes("-c"), bsd: args.includes("-f") });
      return { code: 0, stdout: cmd === "sh" ? "/home/r" : "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    platform: "linux", focusCtx: { terminal: null, machine: "vps/gnu", cwd: "/proj" },
  });
  const gnuRemote = gnuCalls.filter((c) => c.on === "vps/gnu");
  assert.ok(gnuRemote.length > 0 && gnuRemote.every((c) => c.gnu && !c.bsd),
    "GNU-capable remote uses -exec stat -c directly, no BSD fallback");

  // BSD remote: first GNU stat -c fails with 'stat: illegal option -- c' -> BSD stat -f retry.
  const bsdCalls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd !== "find") return { code: 0, stdout: cmd === "sh" ? "/home/r" : "", stderr: "" };
      const gnu = args.includes("-c");
      bsdCalls.push({ on: opts?.on || null, gnu, bsd: args.includes("-f"), args: plain(args) });
      if (gnu) return { code: 1, stdout: "", stderr: "stat: illegal option -- c\nusage: stat [-FLnq] [-f format] [file ...]" };
      return { code: 0, stdout: "1699999000\t1700000000\t123\t/home/r/pic.png\n", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    platform: "linux", focusCtx: { terminal: null, machine: "vps/bsd", cwd: "/proj" },
  });
  const fallback = bsdCalls.filter((c) => c.bsd && c.on === "vps/bsd");
  assert.ok(fallback.length > 0, "BSD fallback issued after stat -c rejected");
  for (const c of fallback) {
    const a = c.args;
    assert.ok(a.includes("{}"), "BSD find has the {} filename placeholder");
    assert.equal(a[a.length - 1], "+", "BSD -exec batched with +");
    assert.ok(a.indexOf("{}") < a.indexOf("+"), "{} precedes +");
  }

  // Local linux never tries BSD.
  const localCalls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "find") localCalls.push({ on: opts?.on || null, gnu: args.includes("-c"), bsd: args.includes("-f") });
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    platform: "linux", focusCtx: { terminal: null, machine: null, cwd: "/proj" },
  });
  const local = localCalls.filter((c) => c.on === null);
  assert.ok(local.length > 0 && local.every((c) => c.gnu && !c.bsd), "local linux find scans stay GNU stat -c");
});

test("BSD find: production argv ({} + -f) is used and returns image paths (pure mock, no GNU stat)", async () => {
  const imgPath = "/remote/bsd/pic.png";
  const calls = [];
  // RECORD ONLY inside the mock: an assertion thrown here would be swallowed by
  // the scanner's own catch (discover.js), so the test could pass with zero
  // images. Every argv/result assertion runs AFTER the call returns (#6).
  const items = await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
      if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
      calls.push({ args: plain(args), bsd: args.includes("-f"), gnu: args.includes("-c"), on: opts?.on || null });
      if (args.includes("-c")) return { code: 1, stdout: "", stderr: "stat: illegal option -- c\nusage: stat [-FLnq]" };
      return { code: 0, stdout: `1699999000\t1700000000\t12345\t${imgPath}`, stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
    focusCtx: { terminal: null, machine: "vps/bsd", cwd: "/remote/bsd" },
  });
  const bsdCalls = calls.filter((c) => c.bsd);
  assert.ok(bsdCalls.length > 0, "BSD fallback was actually used");
  for (const c of bsdCalls) {
    // The BSD branch must use `-exec stat -f "%B\t%m\t%z\t%N" {} +` (BSD stat has no -c, and %s fails on macOS).
    assert.ok(c.args.includes("-exec"), "BSD fallback uses -exec");
    assert.ok(c.args.includes("stat"), "BSD fallback invokes stat");
    assert.ok(c.args.includes("-f"), "BSD stat uses -f, not GNU -c");
    assert.equal(c.args[c.args.indexOf("-f") + 1], "%B\t%m\t%z\t%N", "BSD stat emits birth, mtime, %z bytes, %N path");
    assert.ok(!c.args.includes("-c"), "never passes GNU stat -c to BSD");
    assert.ok(c.args.includes("{}"), "{} filename placeholder present");
    assert.equal(c.args[c.args.length - 1], "+", "batched with +");
    assert.ok(c.args.indexOf("{}") < c.args.indexOf("+"), "{} precedes +");
    assert.equal(c.on, "vps/bsd", "BSD fallback stays on the remote machine");
  }
  // The scan must actually RETURN the image: a silently-caught assertion above
  // could otherwise hide a zero-image result.
  assert.ok(items.length > 0, "the BSD scan returned at least one image");
  const hit = items.find((x) => x.pathOrUrl === imgPath);
  assert.ok(hit, "the BSD-reported image path is returned");
  assert.equal(hit.machine, "vps/bsd", "returned image carries the remote machine");
  assert.equal(hit.bytes, 12345, "size parsed from the BSD stat line");
  assert.equal(hit.createdAtSec, 1699999000, "birth time parsed from the BSD stat line");
  assert.equal(hit.mtimeSec, 1700000000, "mtime parsed from the BSD stat line");
});

test("remote find: a missing directory whose PATH contains -printf or -c never triggers the BSD retry (#7)", async () => {
  const dir = "/work/-printf-invalid";
  const calls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
      if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
      calls.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
      // The path merely CONTAINS "-printf-invalid"; the option itself was fine.
      if (findDir(args) === dir) return { code: 1, stdout: "", stderr: `find: '${dir}': No such file or directory` };
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
    focusCtx: { terminal: null, machine: "vps/diag", cwd: dir },
  });
  const hits = calls.filter((c) => c.dir === dir);
  assert.equal(hits.length, 1, "exactly one find for the -printf-named directory (no BSD retry)");
  assert.ok(hits[0].gnu && !hits[0].bsd, "only the GNU stat -c attempt ran");
  assert.equal(hits[0].on, "vps/diag", "the single attempt stayed on the remote machine");

  // A path with a SPACE before "-printf" or "-c" makes find/stat quote the whole argument.
  {
    const dir2 = "/work/invalid -printf";
    const calls2 = [];
    await discoverRecentImages({
      exec: async (cmd, args, opts) => {
        if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
        if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
        calls2.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
        if (findDir(args) === dir2) return { code: 1, stdout: "", stderr: `find: '${dir2}': No such file or directory` };
        return { code: 0, stdout: "", stderr: "" };
      },
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
      focusCtx: { terminal: null, machine: "vps/diag2", cwd: dir2 },
    });
    const hits2 = calls2.filter((c) => c.dir === dir2);
    assert.equal(hits2.length, 1, "exactly one find for the spaced -printf path (no BSD retry)");
    assert.ok(hits2[0].gnu && !hits2[0].bsd, "only the GNU stat -c attempt ran");
  }

  // A directory/path failure whose PATH carries both a rejection word and `-printf` or `-c`
  // inside quotes (ASCII `'…'` or GNU curly `‘…’`) must never retry BSD (#5, #7).
  for (const [openQ, closeQ] of [["'", "'"], ["‘", "’"]]) {
    const dir3 = "/work/invalid option -c -printf/loop/pics";
    const calls3 = [];
    await discoverRecentImages({
      exec: async (cmd, args, opts) => {
        if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
        if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
        calls3.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
        if (findDir(args) === dir3) return { code: 1, stdout: "", stderr: `stat: ${openQ}${dir3}${closeQ}: Too many levels of symbolic links` };
        return { code: 0, stdout: "", stderr: "" };
      },
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
      focusCtx: { terminal: null, machine: "vps/diag3", cwd: dir3 },
    });
    const hits3 = calls3.filter((c) => c.dir === dir3);
    assert.equal(hits3.length, 1, `a path-level ELOOP quoted as ${openQ}…${closeQ} triggers exactly one find`);
    assert.ok(hits3[0].gnu && !hits3[0].bsd, `only the GNU stat -c attempt ran (${openQ}…${closeQ})`);
    assert.equal(hits3[0].on, "vps/diag3", "the single attempt still stayed on the remote machine");
  }

  // The opposite direction still works: a REAL option rejection retries once.
  for (const stderr of [
    "stat: illegal option -- c\nusage: stat [-FLnq] [-f format] [file ...]",
    "stat: invalid option -- 'c'",
    "find: -printf: unknown primary or operator",
  ]) {
    const c2 = [];
    await discoverRecentImages({
      exec: async (cmd, args, opts) => {
        if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
        if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
        c2.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
        if (args.includes("-c")) return { code: 1, stdout: "", stderr };
        return { code: 0, stdout: "", stderr: "" };
      },
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
      focusCtx: { terminal: null, machine: "vps/bsd2", cwd: "/proj" },
    });
    const proj = c2.filter((c) => c.dir === "/proj");
    assert.equal(proj.length, 2, `a real option rejection still retries once: ${stderr}`);
    assert.ok(proj[1].bsd, `BSD fallback issued for: ${stderr}`);
  }
});

test("remote find: plain 'No such file or directory' does NOT retry BSD (exactly one exec)", async () => {
  const calls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
      if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
      calls.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
      return { code: 1, stdout: "", stderr: "find: '/proj': No such file or directory" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    platform: "linux", focusCtx: { terminal: null, machine: "vps/x", cwd: "/proj" },
  });
  const projCalls = calls.filter((c) => c.dir === "/proj");
  assert.equal(projCalls.length, 1, "plain missing-directory error triggers exactly one find (no BSD retry)");
  assert.ok(projCalls[0].gnu && !projCalls[0].bsd, "only the GNU stat -c attempt ran");
});

test("local macOS: BSD find for workspace/brains; never GNU -printf and never blind /tmp scan", async () => {
  const calls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, dir: findDir(args), gnu: args.includes("-printf"), bsd: args.includes("-exec") });
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/Users/me", appHomeDir: "/Users/me/.config/herdr-app",
    platform: "macos",
    focusCtx: { terminal: null, machine: null, cwd: "/Users/me/proj" },
  });
  assert.ok(calls.length > 0, "scans issued");
  assert.ok(calls.every((c) => !c.gnu), "macOS never receives GNU -printf");
  assert.ok(calls.every((c) => c.cmd !== "find" || c.bsd), "macOS find uses -exec stat -f");
  assert.ok(calls.some((c) => c.dir === "/Users/me/proj"), "cwd scanned");
  assert.ok(!calls.some((c) => c.dir === "/tmp" || c.dir === "/private/tmp"), "system temp dirs are not blindly scanned");
});

test("local Windows: powershell.exe scans with Base64 payload; POSIX find never used", async () => {
  const calls = [];
  await discoverRecentImages({
    exec: async (cmd, args) => {
      calls.push({ cmd, args: plain(args) });
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "C:\\Users\\me", appHomeDir: "C:\\Users\\me\\.config\\herdr-app",
    platform: "windows",
    focusCtx: { terminal: null, machine: null, cwd: "C:\\Users\\me\\proj" },
  });
  assert.ok(calls.length > 0, "windows scans issued");
  assert.ok(calls.every((c) => c.cmd === "powershell.exe"), "only powershell.exe is executed locally on Windows");
  assert.ok(!calls.some((c) => c.cmd === "find"), "POSIX find never used on the Windows client");
  for (const c of calls) {
    assert.deepEqual(c.args.slice(0, 2), ["-NoProfile", "-NonInteractive"]);
    assert.equal(c.args[2], "-Command");
    assert.ok(String(c.args[3]).includes("[Convert]::FromBase64String"), "payload crosses as Base64");
    assert.ok(!String(c.args[3]).includes("C:\\Users"), "no raw paths in the command text");
  }
});

test("buildWindowsScanCommand: UTF-8 output, day cutoff, exclusion list, TEMP expansion", () => {
  const script = buildWindowsScanCommand(["C:\\dir with 'quote'", "$env:TEMP"], 7, 3);
  assert.ok(script.includes("[Console]::OutputEncoding=[Text.Encoding]::UTF8"), "UTF-8 output encoding");
  assert.ok(script.includes("AddDays"), "day cutoff applied");
  assert.ok(script.includes(".system_generated") && script.includes("node_modules"), "exclusions embedded");
  assert.ok(script.includes("$env:TEMP"), "temp sentinel expanded inside the host");
  assert.ok(script.includes("Get-ChildItem") && script.includes("-LiteralPath"), "LiteralPath prevents wildcard injection");
  // The raw dir never appears in cleartext — only inside the Base64 literal.
  assert.ok(!script.includes("C:\\dir"), "payload is Base64, not cleartext");
});

test("REAL find: special-char cwd itself holds new/old/excluded images; sentinel inert", { skip: process.platform !== "linux" && process.platform !== "darwin" ? "POSIX find on Linux/macOS only" : false }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "loupe-find-real-"));
  // The cwd passed to find is ITSELF a shell command-substitution payload.
  // A bare filename (no '/') keeps it one path segment. If any code path ever
  // shell-evaluated the find argument, 'touch <name>' would create sentinel
  // in the scanner cwd; we assert it never appears.
  const sentinelName = `lp-pwned-${process.pid}-${Date.now()}`;
  const sentinel = path.join(process.cwd(), sentinelName);
  const nowSec = Math.floor(Date.now() / 1000);
  const cwd = path.join(base, `$(touch ${sentinelName})`);
  try {
    // ALL samples live directly under the special-char cwd that find scans.
    const NEW = path.join(cwd, "new.png");
    const OLD = path.join(cwd, "old.png");
    const EXCL = path.join(cwd, ".system_generated", "hidden.png");
    fs.mkdirSync(cwd, { recursive: true });
    assert.ok(fs.existsSync(sentinel) === false, "sentinel absent before scan");
    fs.writeFileSync(NEW, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(OLD, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    fs.mkdirSync(path.dirname(EXCL), { recursive: true });
    fs.writeFileSync(EXCL, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const oldTime = new Date((nowSec - 30 * 86400) * 1000);
    fs.utimesSync(OLD, oldTime, oldTime);
    const exec = async (cmd, args) => {
      if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
      // The special-char directory is args[1] (after -H), passed verbatim to find.
      assert.equal(args[0], "-H", "REAL find uses -H");
      assert.equal(args[1], cwd, "cwd (with $(touch ..)) passed as find argv[1]");
      const { execFileSync } = await import("node:child_process");
      try {
        const out = execFileSync("find", args, { encoding: "utf8", timeout: 10000 });
        return { code: 0, stdout: out, stderr: "" };
      } catch (e) {
        return { code: e.status || 1, stdout: e.stdout || "", stderr: e.stderr || "" };
      }
    };
    const hc = async () => ({ code: 0, stdout: "", stderr: "" });
    const items = await discoverRecentImages({
      exec, hc, homeDir: "/nonexistent-home", appHomeDir: "/nonexistent-app",
      platform: process.platform === "darwin" ? "macos" : "linux",
      focusCtx: { terminal: null, machine: null, cwd },
    });
    const newItem = items.find((x) => x.pathOrUrl === NEW);
    const paths = items.map((x) => x.pathOrUrl);
    assert.ok(newItem, "fresh image inside special cwd returned");
    assert.ok(newItem.mtimeSec > 0 && newItem.createdAtSec > 0, "real mtime and birth time captured on native platform");
    assert.equal(newItem.bytes, 4, "exact byte size captured by native stat (%z / %s)");
    assert.ok(!paths.includes(OLD), "30-day-old image filtered by -mtime -7");
    assert.ok(!paths.includes(EXCL), ".system_generated image excluded by -prune");
    assert.ok(fs.existsSync(sentinel) === false, "sentinel embedded in cwd was NOT created");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    try { fs.unlinkSync(sentinel); } catch (_) { /* absent is expected */ }
  }
});

test("remote drive-letter cwd: never enumerated by the LOCAL PowerShell host (#4)", async () => {
  const calls = [];
  const items = await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args: plain(args), on: opts?.on || null });
      if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
      if (cmd === "powershell.exe") return { code: 0, stdout: "1700000000\t123\tC:/proj/local-only.png", stderr: "" };
      return { code: 0, stdout: "1700000000\t123\t/home/r/pic.png", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/home/me", appHomeDir: "/home/me/.config/herdr-app",
    platform: "linux",
    focusCtx: { terminal: null, machine: "vps/a", cwd: "C:\\proj" },
  });
  assert.equal(calls.filter((c) => c.cmd === "powershell.exe").length, 0,
    "a remote focus never runs the LOCAL PowerShell scanner");
  assert.equal(items.some((x) => String(x.pathOrUrl).startsWith("C:/proj")), false,
    "no local drive enumeration is reported as the remote machine's");
});

test("remote find: 'Input/output error' beside a -printf/-c-looking path never retries BSD (#7)", async () => {
  const dir = "/work/invalid -printf";
  const calls = [];
  await discoverRecentImages({
    exec: async (cmd, args, opts) => {
      if (cmd === "sh") return { code: 0, stdout: "/home/r", stderr: "" };
      if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
      calls.push({ dir: findDir(args), gnu: args.includes("-c"), bsd: args.includes("-f"), on: opts?.on || null });
      // One diagnostic line holds BOTH a standalone-looking "-printf" token and
      // the word "invalid" (from the path) — but the failure is an I/O error on
      // a file, not a rejected option, so no BSD retry may be issued.
      if (findDir(args) === dir) return { code: 1, stdout: "", stderr: `find: '${dir}': Input/output error` };
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/nonexistent", appHomeDir: "/nonexistent-app", platform: "linux",
    focusCtx: { terminal: null, machine: "vps/ioerr", cwd: dir },
  });
  const hits = calls.filter((c) => c.dir === dir);
  assert.equal(hits.length, 1, "an I/O error is not an option rejection: exactly one find");
  assert.ok(hits[0].gnu && !hits[0].bsd, "only the GNU stat -c attempt ran");
  assert.equal(hits[0].on, "vps/ioerr", "the single attempt stayed on the remote machine");
});
test("discoverRecentImages: includes HIST from data/loupe/index.json, dedupes with TERM/CWD, and keeps TERM timestamps stable", async () => {
  const indexJson = JSON.stringify({
    entries: [
      {
        cacheFile: "aaaaaaaaaaaa-remote_chart.png",
        bytes: 4096, format: "png", width: 800, height: 600,
        original: "/tmp/remote_chart.png", machine: "hive",
        lastAccessedAt: 1700000500000,
      },
      {
        cacheFile: "bbbbbbbbbbbb-cwd.png",
        bytes: 1024, format: "png", width: 400, height: 300,
        original: "/proj/cwd.png", machine: null,
        lastAccessedAt: 1700000400000,
      },
      {
        cacheFile: "cccccccccccc-web.png",
        bytes: 2048, format: "png", width: 640, height: 480,
        original: "https://example.com/web.png", machine: null,
        lastAccessedAt: 1700000300000,
      },
    ],
  });
  const fsStub = {
    async readdir(p) {
      assert.equal(p, "/root/.config/herdr-app/data/loupe");
      return ["aaaaaaaaaaaa-remote_chart.png", "cccccccccccc-web.png"];
    },
    async exists(p) {
      return p === "/proj" ||
        p === "/tmp/explicit_term.png" ||
        p === "/root/.config/herdr-app/data/loupe/aaaaaaaaaaaa-remote_chart.png" ||
        p === "/root/.config/herdr-app/data/loupe/cccccccccccc-web.png";
    },
    async readFile(p) {
      if (p === "/root/.config/herdr-app/data/loupe/index.json") return indexJson;
      throw new Error("ENOENT");
    },
  };
  const hc = async () => ({ code: 0, stdout: "saved /tmp/explicit_term.png\n", stderr: "" });
  const exec = async (_cmd, args) => {
    if (findDir(args) === "/proj") return { code: 0, stdout: "1700000400.0\t1024\t/proj/cwd.png\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const termFirstSeen = new Map([["local|/tmp/explicit_term.png", 1700000100]]);
  const items = await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t1", machine: null, cwd: "/proj" },
    termFirstSeen,
  });
  const byPath = new Map(items.map((x) => [`${x.machine ?? "local"}|${x.pathOrUrl}`, x]));
  assert.equal(byPath.get("hive|/tmp/remote_chart.png")?.source, "hist", "cross-machine cached history appears");
  assert.equal(byPath.get("local|https://example.com/web.png")?.kind, "url", "cached web URL appears as url");
  assert.equal(byPath.get("local|/proj/cwd.png")?.source, "cwd", "active CWD keeps cwd label");
  assert.equal(byPath.get("local|/proj/cwd.png")?.relPath, undefined, "a HIST entry whose cached copy is missing cannot pollute the CWD merge");
  assert.equal(byPath.get("local|/tmp/explicit_term.png")?.mtimeSec, 1700000100, "TERM reuses stable first-seen timestamp");
});

test("discoverRecentImages: HIST hygiene filters dead, unsafe, preview-only and lp-test entries", async () => {
  const app = "/root/.config/herdr-app", probes = [];
  const entries = [
    { original: "/work/gone.png", cacheFile: "aaaaaaaaaaaa-gone.png" },
    { original: "/remote/gone.png", machine: "hive", cacheFile: "bbbbbbbbbbbb-remote.png" },
    { original: "https://example.com/gone.png", cacheFile: "cccccccccccc-url.png" },
    { original: "/work/live.png", cacheFile: "dddddddddddd-live.png" },
    { original: "/work/cached.png", cacheFile: "eeeeeeeeeeee-cached.png" },
    { original: "/remote/cached.png", machine: "hive", cacheFile: "ffffffffffff-remote.png" },
    { original: "https://example.com/cached.png", cacheFile: "000000000000-url.png" },
    { original: "/work/preview.png", cacheFile: "111111111111-preview.png", previewOnly: true },
    { original: "/tmp/other/../lp-test/fixture.png", cacheFile: "222222222222-fixture.png" },
    ...["../../escape.png", "bad.png", "AAAAAAAAAAAA-upper.png", "333333333333-wrong.txt", "index.json", "333333333333-a\\b.png"]
      .map((cacheFile) => ({ original: "/work/unsafe.png", cacheFile })),
  ];
  const cacheDir = `${app}/data/loupe`;
  // Present on disk: cached copies 4-8 plus the live/unsafe local originals.
  const present = new Set([...entries.slice(4, 9).map((e) => `${cacheDir}/${e.cacheFile}`), "/work/live.png", "/work/unsafe.png"]);
  const fsStub = {
    async readFile(p) {
      assert.equal(p, `${cacheDir}/index.json`);
      return JSON.stringify({ entries });
    },
    async readdir(p) {
      assert.equal(p, cacheDir);
      return entries.slice(4, 9).map((e) => e.cacheFile);
    },
    async exists(p) { probes.push(p); return present.has(p); },
  };
  const scan = (fs) => discoverRecentImages({
    fs, exec: async () => ({ code: 0, stdout: "", stderr: "" }), homeDir: "/root", appHomeDir: app,
  });
  const items = plain(await scan(fsStub));
  assert.deepEqual(items.map((e) => e.pathOrUrl), entries.slice(3, 7).map((e) => e.original),
    "only live local originals or present local cache copies survive, including legacy entries");
  const hist = (p) => items.find((e) => e.pathOrUrl === p);
  assert.ok(hist("/work/cached.png").relPath === `data/loupe/${entries[4].cacheFile}` && hist("/remote/cached.png").relPath && hist("https://example.com/cached.png").relPath,
    "entries with a present cached copy carry cacheFile and relPath");
  assert.equal(hist("/work/live.png").relPath, undefined, "rescued live original carries no dead cacheFile/relPath");
  assert.ok(!probes.includes("/remote/gone.png") && !probes.includes("https://example.com/gone.png"), "no local probes of remote originals or URLs");
  assert.ok(!probes.includes("/work/cached.png"), "cache presence is sufficient even if the original is gone");
  assert.ok(!probes.some((p) => p.includes("escape") || p.includes("bad.png") || p.includes("preview.png")), "unsafe and preview-only entries never reach exists");
  // A rescued local original (no cached copy) must NOT carry a dead cacheFile
  // and must NOT pollute a live active entry at the same path.
  const rescueEntries = [
    { original: "/work/dirty.png", cacheFile: "999999999999-dirty.png", bytes: 42, width: 640, height: 480, lastAccessedAt: 1700000900000 },
    { original: "/work/dead.png", cacheFile: "888888888888-dead.png", bytes: 7, lastAccessedAt: 1700000800000 },
  ];
  const rescueFs = {
    async readFile(p) { assert.equal(p, `${cacheDir}/index.json`); return JSON.stringify({ entries: rescueEntries }); },
    async readdir(p) { assert.equal(p, cacheDir); return []; },
    async exists(p) { return p === "/work/dirty.png"; },
  };
  const rescued = plain(await discoverRecentImages({
    fs: rescueFs, exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "/root", appHomeDir: app, focusCtx: { terminal: "t1", machine: null, cwd: null },
    hc: async () => ({ code: 0, stdout: "see /work/dirty.png\n", stderr: "" }),
  }));
  const dirty = rescued.find((e) => e.pathOrUrl === "/work/dirty.png");
  assert.ok(dirty, "live local original survives as history");
  assert.equal(dirty.source, "terminal", "active TERM label wins");
  assert.equal(dirty.cacheFile, undefined, "rescued entry never carries a dead cacheFile");
  assert.equal(dirty.relPath, undefined, "rescued entry never carries a dead relPath");
  assert.equal(rescued.filter((e) => e.pathOrUrl === "/work/dead.png").length, 0, "dead local original without cache is dropped");
  // Hosts without readdir/exists keep the fully backward-compatible behavior:
  // every non-excluded entry passes and carries its cacheFile/relPath.
  const noProbe = plain(await scan({ readFile: fsStub.readFile }));
  assert.deepEqual(noProbe.map((e) => e.pathOrUrl), entries.slice(0, 7).map((e) => e.original));
  assert.ok(noProbe.every((e) => e.relPath === `data/loupe/${e.cacheFile}`), "backward-compat entries keep cacheFile/relPath");
});

test("discoverRecentImages: one throwing HIST probe (dead mount) never truncates the rest", async () => {
  const app = "/root/.config/herdr-app", cacheDir = `${app}/data/loupe`;
  const entries = [
    { original: "/mnt/dead.png", cacheFile: "aaaaaaaaaaaa-dead.png", lastAccessedAt: 1700000300000 },
    { original: "/work/ok.png", cacheFile: "bbbbbbbbbbbb-ok.png", lastAccessedAt: 1700000200000 },
  ];
  const fsStub = {
    // No readdir (or it failed): the per-entry fs.exists fallback path is used.
    async readFile(p) { assert.equal(p, `${cacheDir}/index.json`); return JSON.stringify({ entries }); },
    async exists(p) {
      if (p === `${cacheDir}/aaaaaaaaaaaa-dead.png`) throw new Error("EIO: disconnected mount");
      return p === "/mnt/dead.png" || p === `${cacheDir}/bbbbbbbbbbbb-ok.png`;
    },
  };
  const items = plain(await discoverRecentImages({
    fs: fsStub, exec: async () => ({ code: 0, stdout: "", stderr: "" }), homeDir: "/root", appHomeDir: app,
  }));
  assert.deepEqual(items.map((e) => e.pathOrUrl), ["/mnt/dead.png", "/work/ok.png"],
    "the throwing probe is treated as absent, the next entry still returns");
  assert.equal(items[0].relPath, undefined, "throwing-cache entry with live original rescues without relPath");
  assert.equal(items[1].relPath, `data/loupe/${entries[1].cacheFile}`, "healthy entry keeps its cache pointer");
});

test("discoverRecentImages: TERM drops non-existent ghost file paths while keeping real files and URLs", async () => {
  const hc = async () => ({
    code: 0,
    stdout: "ghost /tmp/does-not-exist.png\nreal /tmp/real-shot.png\nweb https://example.com/live.png\n",
    stderr: "",
  });
  const fsStub = {
    async exists(p) { return p === "/tmp/real-shot.png"; },
    async readFile() { throw new Error("ENOENT"); },
  };
  const exec = async () => ({ code: 0, stdout: "", stderr: "" });
  const items = await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t1", machine: null, cwd: "/proj" },
  });
  const paths = items.map((x) => x.pathOrUrl);
  assert.ok(!paths.includes("/tmp/does-not-exist.png"), "ghost path from terminal prose is filtered out");
  assert.ok(paths.includes("/tmp/real-shot.png"), "existing terminal file path is kept");
  assert.ok(paths.includes("https://example.com/live.png"), "terminal image URL is kept");
});

test("parseFindLine: 4-col birth/mtime/size/path, fallback values, tabs in path, and 3-col legacy", () => {
  assert.deepEqual(plain(parseFindLine("1700000100\t1700000200\t4096\t/a/b.png")), {
    createdAtSec: 1700000100, mtimeSec: 1700000200, bytes: 4096, path: "/a/b.png",
  });
  for (const birth of ["0", "-1", "-", "%W", "?"]) {
    assert.deepEqual(plain(parseFindLine(`${birth}\t1700000200\t512\t/a/col.png`)), {
      createdAtSec: 1700000200, mtimeSec: 1700000200, bytes: 512, path: "/a/col.png",
    }, `fallback for birth=${birth}`);
  }
  assert.deepEqual(plain(parseFindLine("1700000100\t1700000200\t99\t/a/tab\tin\tname.png")), {
    createdAtSec: 1700000100, mtimeSec: 1700000200, bytes: 99, path: "/a/tab\tin\tname.png",
  });
  assert.deepEqual(plain(parseFindLine("1700000300.5\t777\t/a/legacy.png")), {
    createdAtSec: 1700000300, mtimeSec: 1700000300, bytes: 777, path: "/a/legacy.png",
  });
});

test("discoverRecentImages: skips absent local scan dirs and memoizes remote $HOME across parallel sources", async () => {
  // Missing local dirs are skipped before invoking find.
  const localFindDirs = [];
  await discoverRecentImages({
    exec: async (cmd, args) => { if (cmd === "find") localFindDirs.push(findDir(args)); return { code: 0, stdout: "", stderr: "" }; },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    fs: { async exists() { return false; }, async readFile() { throw new Error("ENOENT"); } },
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t1", machine: null, cwd: "/missing-cwd" },
  });
  assert.equal(localFindDirs.length, 0, "missing brain dirs and missing cwd issue zero find calls");

  // Remote $HOME lookup runs at most once even when both TERM and CWD resolve home in parallel.
  let homeProbes = 0;
  await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[0] === "-c" && String(args[1]).includes("$HOME")) {
        homeProbes++;
        return { code: 0, stdout: "/home/ruser\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "see ~/pic.png\n", stderr: "" }),
    fs: { async exists() { return false; }, async readFile() { throw new Error("ENOENT"); } },
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t9", machine: "vps/memo", cwd: "/home/ruser/proj" },
  });
  assert.equal(homeProbes, 1, "remote $HOME is probed only once per discovery cycle");
});

test("batchStatFiles and TERM real stat populate createdAtSec, mtimeSec, bytes, terminal, raw across platforms", async () => {
  // macOS local uses stat -f directly
  let macScript = "";
  const macMap = await batchStatFiles(
    async (cmd, args) => {
      assert.equal(cmd, "sh");
      macScript = args[1];
      return { code: 0, stdout: "1700000100\t1700000250\t2048\t/tmp/mac.png\n", stderr: "" };
    },
    ["/tmp/mac.png"],
    { platform: "macos" },
  );
  assert.ok(macScript.includes('stat -f "%B\t%m\t%z\t%N"'), "macOS uses BSD stat -f with %z and %B");
  assert.deepEqual(plain(macMap.get("/tmp/mac.png")), { createdAtSec: 1700000100, mtimeSec: 1700000250, bytes: 2048 });

  // Windows local uses PowerShell
  const winMap = await batchStatFiles(
    async (cmd, args) => {
      assert.equal(cmd, "powershell.exe");
      assert.ok(String(args[3]).includes("CreationTimeUtc"));
      return { code: 0, stdout: "1700000300\t1700000400\t5120\tC:\\Users\\me\\win.png\n", stderr: "" };
    },
    ["C:\\Users\\me\\win.png"],
    { platform: "windows" },
  );
  assert.deepEqual(plain(winMap.get("C:\\Users\\me\\win.png")), { createdAtSec: 1700000300, mtimeSec: 1700000400, bytes: 5120 });

  // discoverRecentImages TERM captures batch stat + terminal + raw
  const items = await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "sh" && args[2] === "loupe-term-stat") {
        return { code: 0, stdout: "1699990000\t1699995000\t4321\t/tmp/real-term.png\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "output [shot](/tmp/real-term.png#L12)\n", stderr: "" }),
    fs: { async exists(p) { return p === "/tmp/real-term.png"; }, async readFile() { throw new Error("ENOENT"); } },
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    platform: "macos",
    focusCtx: { terminal: "term-42", machine: null, cwd: "/missing" },
  });
  const hit = items.find((x) => x.pathOrUrl === "/tmp/real-term.png");
  assert.ok(hit, "TERM item returned");
  assert.equal(hit.createdAtSec, 1699990000);
  assert.equal(hit.mtimeSec, 1699995000);
  assert.equal(hit.bytes, 4321);
  assert.equal(hit.hasRealStat, true);
  assert.equal(hit.terminal, "term-42");
  assert.equal(hit.raw, "/tmp/real-term.png#L12");
});

test("discoverRecentImages: HIST uses real file/firstCachedAt timestamps, unaffected by newer lastAccessedAt", async () => {
  const indexJson = JSON.stringify({
    entries: [
      {
        cacheFile: "aaaaaaaaaaaa-old_file.png",
        bytes: 4096, format: "png", width: 800, height: 600,
        original: "/work/old_file.png", machine: null,
        createdAtSec: 1690000000, mtimeSec: 1690000500,
        firstCachedAt: 1695000000000,
        lastAccessedAt: 1799999999000, // viewed just now: must NOT override mtimeSec!
        terminal: "term-7", raw: "/work/old_file.png",
      },
      {
        cacheFile: "bbbbbbbbbbbb-url_item.png",
        bytes: 2048, format: "png", width: 400, height: 300,
        original: "https://example.com/cached.png", machine: null,
        firstCachedAt: 1692000000000,
        lastAccessedAt: 1799999999000, // viewed just now: URL falls back to firstCachedAt!
      },
    ],
  });
  const cacheDir = "/root/.config/herdr-app/data/loupe";
  const fsStub = {
    async readdir() { return ["aaaaaaaaaaaa-old_file.png", "bbbbbbbbbbbb-url_item.png"]; },
    async exists(p) { return p.startsWith(cacheDir + "/"); },
    async readFile() { return indexJson; },
  };
  const items = await discoverRecentImages({
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    fs: fsStub, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
  });
  const fileItem = items.find((x) => x.pathOrUrl === "/work/old_file.png");
  const urlItem = items.find((x) => x.pathOrUrl === "https://example.com/cached.png");
  assert.equal(fileItem.mtimeSec, 1690000500, "HIST file uses real file mtime, not lastAccessedAt");
  assert.equal(fileItem.createdAtSec, 1690000000, "HIST file uses real file birthtime");
  assert.equal(fileItem.lastAccessedAt, 1799999999000, "lastAccessedAt preserved separately for tooltip/LRU");
  assert.equal(fileItem.terminal, "term-7");
  assert.equal(urlItem.mtimeSec, 1692000000, "URL falls back to firstCachedAt, not bumped by lastAccessedAt");
  assert.equal(items[0].pathOrUrl, "https://example.com/cached.png", "newer URL ranks before older file regardless of lastAccessedAt");
});

test("extractTerminalConversationIds and buildTerminalConvMap map live terminals across argv, agent-resume, and alma.session", () => {
  const c1 = "7446f78b-cc22-4fab-a1ac-e23e922884bb";
  const c2 = "01a1f767-7243-7691-ac6b-0097a87f4daa";
  const c3 = "81273295-19be-47a4-bc09-bada762b2a78";
  const terms = [
    {
      address: "t4", state: "live",
      foreground: { argv: ["agy", "--conversation", c1] },
      program: { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
    },
    {
      address: "t11", state: "live",
      foreground: { argv: ["codex", "resume", c2] },
      labels: { "alma.session": `codex:id:${c2}` },
      program: { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false },
    },
    {
      address: "t1q", state: "live",
      labels: { "agent-resume": JSON.stringify({ agent: "agy", session: c3, transcript: `/home/u/.gemini/antigravity-cli/brain/${c3}/.system_generated/logs/transcript_full.jsonl` }) },
    },
    {
      address: "t-old", state: "finished",
      foreground: { argv: ["agy", "--conversation", c1] },
    },
  ];
  assert.deepEqual(plain(extractTerminalConversationIds(terms[0])), [c1]);
  assert.deepEqual(plain(extractTerminalConversationIds(terms[2])), [c3]);
  const { convToTerminal, terminalToConvs } = buildTerminalConvMap(terms);
  assert.equal(convToTerminal.get(c1), "t4", "live terminal preferred over finished duplicate");
  assert.equal(convToTerminal.get(c2), "t11");
  assert.equal(convToTerminal.get(c3), "t1q");
  assert.equal(terminalToConvs.get("t1q")?.has(c3), true);
  assert.equal(extractAgyConversationId(`/home/u/.gemini/antigravity-cli/brain/${c3}/fig.png`), c3);
});

test("discoverRecentImages: scope='all' annotates live AGY terminals and scope='current' isolates the focused conversation", async () => {
  const cActive = "81273295-19be-47a4-bc09-bada762b2a78";
  const cOther = "7446f78b-cc22-4fab-a1ac-e23e922884bb";
  const cDead = "deadbeef-1111-2222-3333-444455556666";
  const brain = "/root/.gemini/antigravity-cli/brain";
  const app = "/root/.config/herdr-app";
  const cacheDir = `${app}/data/loupe`;
  const progAgy = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const progCodex = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };

  const liveTerminals = [
    { address: "t1q", state: "live", foreground: { argv: ["agy", "--conversation", cActive] }, program: progAgy },
    { address: "t4", state: "live", foreground: { argv: ["agy", "--conversation", cOther] }, program: progAgy },
    { address: "t11", state: "live", program: progCodex },
  ];
  const entries = [
    { cacheFile: "aaaaaaaaaaaa-curr_hist.png", original: "https://example.com/cur.png", terminal: "t1q", program: progAgy, firstCachedAt: 1700000100000, bytes: 100 },
    { cacheFile: "bbbbbbbbbbbb-other_hist.png", original: "https://example.com/other.png", terminal: "t11", program: progCodex, firstCachedAt: 1700000200000, bytes: 100 },
  ];
  const present = new Set([
    brain, `${brain}/${cActive}`, "/proj", "/tmp/cur-term.png",
    `${cacheDir}/aaaaaaaaaaaa-curr_hist.png`, `${cacheDir}/bbbbbbbbbbbb-other_hist.png`,
  ]);
  const fsStub = {
    async exists(p) { return present.has(p); },
    async readdir() { return ["aaaaaaaaaaaa-curr_hist.png", "bbbbbbbbbbbb-other_hist.png"]; },
    async readFile() { return JSON.stringify({ entries }); },
  };
  const hc = async (args) => {
    assert.equal(args[1], "t1q");
    return { code: 0, stdout: "see /tmp/cur-term.png\n", stderr: "" };
  };
  const findDirs = [];
  const exec = async (cmd, args) => {
    if (cmd === "sh" && args[2] === "loupe-term-stat") {
      return { code: 0, stdout: "1700000000\t1700000300\t222\t/tmp/cur-term.png\n", stderr: "" };
    }
    if (cmd === "find") {
      findDirs.push(findDir(args));
      if (findDir(args) === brain) {
        return {
          code: 0,
          stdout: [
            `1700000050\t1700000050\t10\t${brain}/${cActive}/active.png`,
            `1700000060\t1700000060\t10\t${brain}/${cOther}/other-live.png`,
            `1700000070\t1700000070\t10\t${brain}/${cDead}/dead.png`,
          ].join("\n") + "\n",
          stderr: "",
        };
      }
      if (findDir(args) === `${brain}/${cActive}`) {
        return { code: 0, stdout: `1700000050\t1700000050\t10\t${brain}/${cActive}/active.png\n`, stderr: "" };
      }
      if (findDir(args) === "/proj") {
        return { code: 0, stdout: "1700000080\t1700000080\t10\t/proj/cwd-shot.png\n", stderr: "" };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  // scope = "all": live AGY items annotated with terminal t1q/t4, dead AGY keeps terminal null
  const allItems = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: app,
    focusCtx: { terminal: "t1q", machine: null, cwd: "/proj" },
    scope: "all", liveTerminals,
  }));
  const byAll = new Map(allItems.map((x) => [x.pathOrUrl, x]));
  assert.equal(byAll.get(`${brain}/${cActive}/active.png`).terminal, "t1q");
  assert.equal(byAll.get(`${brain}/${cOther}/other-live.png`).terminal, "t4");
  assert.equal(byAll.get(`${brain}/${cDead}/dead.png`).terminal, null);
  assert.ok(byAll.has("/proj/cwd-shot.png"), "CWD included in all scope");
  assert.ok(byAll.has("https://example.com/other.png"), "other terminal HIST included in all scope");

  // scope = "current": only focused TERM + focused AGY conv dir + focused HIST; CWD and unrelated AGY dirs skipped
  findDirs.length = 0;
  const curItems = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: app,
    focusCtx: { terminal: "t1q", machine: null, cwd: "/proj" },
    scope: "current", liveTerminals,
  }));
  const curPaths = curItems.map((x) => x.pathOrUrl);
  assert.deepEqual(findDirs, [`${brain}/${cActive}`], "current scope scans only focused convId brain dir and skips /proj CWD");
  assert.ok(curPaths.includes("/tmp/cur-term.png"), "keeps focused TERM item");
  assert.ok(curPaths.includes(`${brain}/${cActive}/active.png`), "keeps focused AGY conv image");
  assert.ok(curPaths.includes("https://example.com/cur.png"), "keeps focused HIST item");
  assert.ok(!curPaths.includes(`${brain}/${cOther}/other-live.png`), "excludes other live conversation");
  assert.ok(!curPaths.includes(`${brain}/${cDead}/dead.png`), "excludes closed conversation");
  assert.ok(!curPaths.includes("/proj/cwd-shot.png"), "excludes shared CWD files");
  assert.ok(!curPaths.includes("https://example.com/other.png"), "excludes other terminal HIST");
});

test("discoverRecentImages: attributes CWD files when cwd uniquely belongs to one live terminal, keeps shared cwd anonymous, and skips CWD in current scope", async () => {
  const progCodex = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  const progAgy = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const liveTerminals = [
    { address: "t11", state: "live", cwd: "/work/unique-proj", program: progCodex },
    { address: "t4", state: "live", cwd: "/work/shared", program: progAgy },
    { address: "t12", state: "live", cwd: "/work/shared", program: progAgy },
    { address: "t-old", state: "exited", cwd: "/work/unique-proj", program: progAgy },
  ];
  const present = new Set(["/work/unique-proj", "/work/shared"]);
  const fsStub = { async exists(p) { return present.has(p); } };
  const hc = async () => ({ code: 0, stdout: "", stderr: "" });
  const exec = async (cmd, args) => {
    if (cmd === "find" && findDir(args) === "/work/unique-proj") {
      return { code: 0, stdout: "1700000100\t1700000100\t42\t/work/unique-proj/out.png\n", stderr: "" };
    }
    if (cmd === "find" && findDir(args) === "/work/shared") {
      return { code: 0, stdout: "1700000200\t1700000200\t42\t/work/shared/pic.png\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  // Unique live owner: t11 owns /work/unique-proj (exited terminal ignored)
  const uniqItems = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "",
    focusCtx: { terminal: "t11", machine: null, cwd: "/work/unique-proj" },
    scope: "all", liveTerminals,
  }));
  assert.equal(uniqItems.length, 1);
  assert.equal(uniqItems[0].terminal, "t11");
  assert.deepEqual(uniqItems[0].program, progCodex);

  // Shared cwd: both t4 and t12 live on /work/shared -> remains CWD (terminal null)
  const sharedItems = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "",
    focusCtx: { terminal: "t4", machine: null, cwd: "/work/shared" },
    scope: "all", liveTerminals,
  }));
  assert.equal(sharedItems.length, 1);
  assert.equal(sharedItems[0].source, "cwd");
  assert.equal(sharedItems[0].terminal, null);
  assert.equal(sharedItems[0].program, null);

  // Current scope skips discoverCwd even when cwd is unique so unrelated repo images don't leak
  const curItems = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "",
    focusCtx: { terminal: "t11", machine: null, cwd: "/work/unique-proj" },
    scope: "current", liveTerminals,
  }));
  assert.equal(curItems.length, 0);
});

test("extractTerminalConversationIds blocks shell/codex -c and ../ traversal in discoverAgy", async () => {
  for (const argv of [
    ["sh", "-c", "../../secret"],
    ["/bin/bash", "-c", "abcdefgh1234"],
    ["-zsh", "-c", "session_12345"],
    ["codex", "-c", "model_reasoning=high"],
    ["python3", "-c", "import_something"],
    ["agy", "--conversation", "../../secret"],
    ["agy", "--resume=../escape1234"],
  ]) {
    assert.deepEqual(plain(extractTerminalConversationIds({ address: "t1", foreground: { argv } })), [], `rejected ${argv.join(" ")}`);
  }
  assert.deepEqual(
    plain(extractTerminalConversationIds({ address: "t2", foreground: { argv: ["agy", "-c", "conv-12345678"] } })),
    ["conv-12345678"],
  );

  const scannedDirs = [];
  const items = await discoverRecentImages({
    exec: async (cmd, args) => { if (cmd === "find") scannedDirs.push(findDir(args)); return { code: 0, stdout: "", stderr: "" }; },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    fs: { async exists() { return true; }, async readFile() { throw new Error("ENOENT"); } },
    homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t-sh", machine: null, cwd: "/proj" },
    scope: "current",
    liveTerminals: [{ address: "t-sh", state: "live", foreground: { argv: ["sh", "-c", "../../etc"] } }],
  });
  assert.equal(items.length, 0);
  assert.deepEqual(scannedDirs, [], "sh -c argument never triggers AGY brain directory scan");
});

test("discoverRecentImages: in-place overwrite never grafts stale v1 HIST metadata, deduplicates HIST newest-first, sanitizes dirty icons, and preserves real HIST owner over weak CWD guess", async () => {
  const app = "/root/.config/herdr-app";
  const cacheDir = `${app}/data/loupe`;
  const v1Cache = "111111111111-plot.png";
  const v2Cache = "222222222222-plot.png";
  const ownedCache = "333333333333-owned.png";
  const entries = [
    // Chronological order in index.json: 10-day-old v1 first, today's v2 second
    {
      cacheFile: v1Cache, original: "/proj/plot.png", machine: null,
      mtimeSec: 1690000000, createdAtSec: 1690000000, bytes: 26, width: 3, height: 5, format: "png",
      lastAccessedAt: 1690000000000, terminal: "t1",
      program: { key: "codex", name: "Codex", icon: "../../evil.png" },
    },
    {
      cacheFile: v2Cache, original: "/proj/plot.png", machine: null,
      mtimeSec: 1700009000, createdAtSec: 1700009000, bytes: 512, width: 64, height: 48, format: "png",
      lastAccessedAt: 1700009000000, terminal: "t1",
      program: { key: "codex", name: "Codex", icon: "../../evil.png" },
    },
    // Previously created by closed t-orig (Antigravity), now sitting in a unique CWD opened by t-zsh
    {
      cacheFile: ownedCache, original: "/proj/owned.png", machine: null,
      mtimeSec: 1700001000, createdAtSec: 1700001000, bytes: 26, width: 3, height: 5, format: "png",
      lastAccessedAt: 1700001000000, terminal: "t-orig",
      program: { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false },
    },
  ];
  // Disk now holds an even newer v3 of /proj/plot.png (mtime 1700019000, bytes 1024, not cached yet)
  const fsStub = {
    async exists(p) { return p === "/proj" || p === "/proj/plot.png" || p === "/proj/owned.png" || p.startsWith(cacheDir + "/"); },
    async readdir() { return [v1Cache, v2Cache, ownedCache]; },
    async readFile() { return JSON.stringify({ entries }); },
  };
  const liveTerminals = [
    { address: "t-zsh", state: "live", cwd: "/proj", program: { key: "shell", name: "zsh", icon: "icons/shell.svg", tint: true } },
  ];
  const allItems = plain(await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "find" && findDir(args) === "/proj") {
        return {
          code: 0,
          stdout: "1700019000\t1700019000\t1024\t/proj/plot.png\n1700001000\t1700001000\t26\t/proj/owned.png\n",
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    fs: fsStub, homeDir: "/root", appHomeDir: app,
    focusCtx: { terminal: "t-zsh", machine: null, cwd: "/proj" },
    scope: "all", liveTerminals,
  }));

  const plotAll = allItems.find((x) => x.pathOrUrl === "/proj/plot.png");
  assert.equal(plotAll.mtimeSec, 1700019000, "All mode uses live v3 mtime, never 10-day-old HIST");
  assert.equal(plotAll.bytes, 1024);
  assert.equal(plotAll.cacheFile, undefined, "stale v1/v2 cacheFile is NOT grafted onto overwritten v3 file");
  assert.equal(plotAll.width, undefined, "stale v1/v2 dimensions are NOT grafted onto overwritten v3 file");

  const ownedAll = allItems.find((x) => x.pathOrUrl === "/proj/owned.png");
  assert.equal(ownedAll.terminal, "t-orig", "persisted HIST creator beats weak unique-CWD guess");
  assert.equal(ownedAll.program.key, "antigravity");
  assert.equal(ownedAll.weakOwner, false);
  assert.equal(ownedAll.cacheFile, ownedCache, "unchanged mtime+bytes still inherits valid cacheFile");

  // Current scope on t1 (no TERM/CWD): HIST picks newest v2 (never 10-day-old v1) and scrubs dirty icon to null
  const curItems = plain(await discoverRecentImages({
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    fs: fsStub, homeDir: "/root", appHomeDir: app,
    focusCtx: { terminal: "t1", machine: null, cwd: "/proj" },
    scope: "current", liveTerminals,
  }));
  assert.equal(curItems.length, 1);
  assert.equal(curItems[0].mtimeSec, 1700009000);
  assert.equal(curItems[0].cacheFile, v2Cache);
  assert.equal(curItems[0].width, 64);
  assert.equal(curItems[0].program.icon, null, "dirty ../../evil.png icon scrubbed in discoverHist");
});

test("batchStatFiles chunks >64 paths, drops newline-injected paths, and Windows drive case folds cleanly", async () => {
  const batches = [];
  const many = Array.from({ length: 70 }, (_, i) => `/tmp/f${i}.png`).concat(["/tmp/bad\n1\t2\t3\t/tmp/fake.png"]);
  const map = await batchStatFiles(async (_cmd, args) => {
    const slice = args.slice(3);
    batches.push(slice);
    return { code: 0, stdout: slice.map((p) => `100\t200\t10\t${p}`).join("\n") + "\nunrequested_line\n", stderr: "" };
  }, many);
  assert.equal(batches.length, 2, "70 valid paths split into 64 + 6 chunks");
  assert.equal(batches[0].length, 64);
  assert.equal(batches[1].length, 6, "newline-injected path filtered out before exec");
  assert.equal(map.size, 70, "unrequested tabless stdout noise ignored");
});

test("Windows path exclusion: backslash paths match appHomeDir, homeDir state, and all 9 excluded dirs", () => {
  const opts = {
    homeDir: "C:\\Users\\alice",
    appHomeDir: "C:\\Users\\alice\\AppData\\Roaming\\herdr",
  };
  assert.equal(normalizeWindowsPath("C:\\Users\\alice\\..\\bob\\./img.png"), "C:/Users/bob/img.png");
  // appHomeDir self-cache exclusion across backslash/slash and drive letter case
  assert.equal(
    isExcludedAgentImage("C:\\Users\\alice\\AppData\\Roaming\\herdr\\data\\loupe\\img-01.png", opts),
    true,
    "Windows backslash path inside appHomeDir must be excluded",
  );
  assert.equal(
    isExcludedAgentImage("c:\\users\\alice\\appdata\\roaming\\herdr\\data\\loupe\\img-02.png", opts),
    true,
    "Windows drive/segment case differences still match appHomeDir",
  );
  assert.equal(
    isExcludedAgentImage("C:\\Users\\alice\\AppData\\Roaming\\herdr-other\\img.png", opts),
    false,
    "sibling directory with shared prefix is not excluded",
  );
  // homeDir herdr-core state dir on Windows
  assert.equal(
    isExcludedAgentImage("c:\\Users\\alice\\.local\\state\\herdr-core\\default\\a.png", opts),
    true,
    "Windows homeDir .local/state/herdr-core excluded",
  );
  // All 9 excluded directory segments work with native Windows backslashes
  for (const seg of [".system_generated", ".user_uploaded", "node_modules", ".git", ".cache", ".venv", "venv", "target", "vendor"]) {
    assert.equal(
      isExcludedAgentImage(`C:\\repo\\${seg}\\a.png`, opts),
      true,
      `Windows backslash path in ${seg} must be excluded`,
    );
  }
  assert.equal(isExcludedAgentImage("C:\\repo\\src\\chart.png", opts), false);
});

test("local Windows scanDirs enforces appHomeDir skip and scanHomeDir depth=1 before PowerShell", async () => {
  const decodePayload = (script) => {
    const m = String(script).match(/FromBase64String\('([^']+)'\)/);
    assert.ok(m, "Base64 payload present in PowerShell script");
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
  };

  // 1) cwd === homeDir on Windows -> depth clamped to 1 (not 3)
  const homePayloads = [];
  await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "powershell.exe") homePayloads.push(decodePayload(args[3]));
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "C:\\Users\\alice",
    appHomeDir: "C:\\Users\\alice\\AppData\\Roaming\\herdr",
    platform: "windows",
    focusCtx: { terminal: null, machine: null, cwd: "c:\\Users\\alice\\" },
  });
  const cwdHome = homePayloads.find((p) => p.dirs.some((d) => /alice$/i.test(d)));
  assert.ok(cwdHome, "Windows home cwd scan issued");
  assert.equal(cwdHome.depth, 1, "Windows home root cwd clamps scan depth to 1");

  // 2) cwd inside appHomeDir on Windows -> skipped completely before PowerShell
  const appPayloads = [];
  await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "powershell.exe") appPayloads.push(decodePayload(args[3]));
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "C:\\Users\\alice",
    appHomeDir: "C:\\Users\\alice\\AppData\\Roaming\\herdr",
    platform: "windows",
    focusCtx: { terminal: null, machine: null, cwd: "C:\\Users\\alice\\AppData\\Roaming\\herdr\\data\\loupe" },
  });
  assert.equal(
    appPayloads.some((p) => p.dirs.some((d) => /herdr/i.test(d))),
    false,
    "Windows cwd inside appHomeDir must never invoke PowerShell scan",
  );

  // 3) cwd is ancestor of appHomeDir -> returned files inside appHomeDir are still filtered out
  const items = plain(await discoverRecentImages({
    exec: async (cmd, args) => {
      if (cmd === "powershell.exe") {
        const p = decodePayload(args[3]);
        if (p.dirs.some((d) => /Roaming$/i.test(d))) {
          return {
            code: 0,
            stdout: [
              "1700000100\t1700000100\t100\tC:\\Users\\alice\\AppData\\Roaming\\herdr\\data\\loupe\\cached.png",
              "1700000200\t1700000200\t200\tC:\\Users\\alice\\AppData\\Roaming\\other\\real.png",
            ].join("\n"),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    hc: async () => ({ code: 0, stdout: "", stderr: "" }),
    homeDir: "C:\\Users\\alice",
    appHomeDir: "C:\\Users\\alice\\AppData\\Roaming\\herdr",
    platform: "windows",
    focusCtx: { terminal: null, machine: null, cwd: "C:\\Users\\alice\\AppData\\Roaming" },
  }));
  const paths = items.map((x) => x.pathOrUrl);
  assert.ok(!paths.some((p) => /data\\loupe/i.test(p)), "Loupe own cache file excluded from Windows CWD results");
  assert.ok(paths.includes("C:\\Users\\alice\\AppData\\Roaming\\other\\real.png"), "sibling file kept");
});

test("buildWindowsScanCommand prunes directories level-by-level with full 9-dir $ex and no Directory.Parent.Name bug", () => {
  const script = buildWindowsScanCommand(["C:\\repo"], 7, 3);
  for (const name of [".system_generated", ".user_uploaded", "node_modules", ".git", ".cache", ".venv", "venv", "target", "vendor"]) {
    assert.ok(script.includes(`'${name}'`), `PowerShell $ex includes ${name}`);
  }
  assert.ok(!script.includes("Directory.Parent.Name"), "no buggy Directory.Parent.Name filter");
  assert.ok(!script.includes("-Recurse"), "uses explicit level-by-level queue pruning instead of unpruned -Recurse");
  assert.ok(script.includes("Collections.Queue") && script.includes("$it.PSIsContainer") && script.includes("$ex -notcontains $it.Name.ToLower()"),
    "prunes excluded subdirectories before enqueuing them");
  // POSIX buildFindArgs also prunes .venv and venv
  const posixArgs = plain(buildFindArgs("/repo", 3, 7));
  assert.ok(posixArgs.includes(".venv") && posixArgs.includes("venv"), "POSIX find prune group also includes .venv and venv");
});

test("extractTerminalImageRefs supports ~/, CJK bare paths, spaced quoted paths, wrapped ~/, and rejects prose inside quotes", () => {
  const text = [
    "saved to ~/Desktop/shot.png",
    "saved to /Users/me/Desktop/设计稿.png",
    'saved to "/Users/me/Desktop/CleanShot 2026-12-25.png"',
    'echo "saved plot to /tmp/a.png"',
    "~/Downloads/\nwrapped_fig.png",
  ].join("\n");
  const refs = plain(extractTerminalImageRefs(text, { cwd: "/work", homeDir: "/Users/me" }));
  const paths = new Set(refs.map((r) => r.pathOrUrl));
  assert.ok(paths.has("/Users/me/Desktop/shot.png"), "bare ~/ path extracted and expanded");
  assert.ok(paths.has("/Users/me/Desktop/设计稿.png"), "CJK bare path extracted");
  assert.ok(paths.has("/Users/me/Desktop/CleanShot 2026-12-25.png"), "quoted path with spaces extracted");
  assert.ok(paths.has("/tmp/a.png"), "absolute path inside prose quotes extracted cleanly");
  assert.ok(!Array.from(paths).some((p) => p.includes("saved plot to")), "prose prefix inside quotes is never captured");
  assert.ok(paths.has("/Users/me/Downloads/wrapped_fig.png"), "wrapped ~/ path rejoined cleanly");
});

test("REAL find -H follows symlinked workspace root and prunes .venv", { skip: process.platform !== "linux" && process.platform !== "darwin" ? "POSIX find on Linux/macOS only" : false }, async () => {
  const { execFileSync } = await import("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "loupe-symroot-"));
  try {
    const real = path.join(root, "real");
    const venv = path.join(real, ".venv");
    const link = path.join(root, "link");
    fs.mkdirSync(venv, { recursive: true });
    fs.writeFileSync(path.join(real, "ok.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(venv, "skip.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    fs.symlinkSync(real, link);
    const items = await discoverRecentImages({
      exec: async (cmd, args) => {
        if (cmd !== "find") return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: execFileSync("find", args, { encoding: "utf8", timeout: 10000 }), stderr: "" };
      },
      hc: async () => ({ code: 0, stdout: "", stderr: "" }),
      homeDir: "/nonexistent-home", appHomeDir: "/nonexistent-app",
      platform: process.platform === "darwin" ? "macos" : "linux",
      focusCtx: { terminal: null, machine: null, cwd: link },
    });
    const paths = items.map((x) => x.pathOrUrl);
    assert.ok(paths.includes(path.join(link, "ok.png")), "find -H discovers PNGs inside symlinked workspace root");
    assert.ok(!paths.some((p) => p.includes(".venv")), ".venv directory is pruned");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("discoverRecentImages: scope='smart' prioritizes strong > weak CWD > other, protects current session from 40-item cap, and falls back when empty", async () => {
  const cActive = "81273295-19be-47a4-bc09-bada762b2a78";
  const brain = "/root/.gemini/antigravity-cli/brain";
  const agyProg = { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false };
  const otherProg = { key: "codex", name: "Codex", icon: "icons/codex.svg", tint: false };
  const liveTerminals = [
    { address: "t1q", state: "live", cwd: "/unique-proj", foreground: { argv: ["agy", "--conversation", cActive] }, program: agyProg },
    { address: "t9", state: "live", cwd: "/other-proj", program: otherProg },
  ];
  const present = new Set([brain, `${brain}/${cActive}`, "/unique-proj", "/other-proj"]);
  const fsStub = {
    async exists(p) { return present.has(p); },
    async readFile(p) {
      if (p.endsWith("/index.json")) {
        const entries = [];
        // 45 newer images belonging to another terminal (t9)
        for (let i = 0; i < 45; i++) {
          const cf = `${String(i).padStart(12, "0")}-o.png`;
          entries.push({
            cacheFile: cf, original: `/other-proj/o${i}.png`, machine: null,
            mtimeSec: 1700005000 + i, createdAtSec: 1700005000 + i, bytes: 10, width: 10, height: 10,
            format: "png", terminal: "t9", program: otherProg,
          });
        }
        return JSON.stringify({ entries });
      }
      throw new Error("ENOENT");
    },
    async readdir() {
      return Array.from({ length: 45 }, (_, i) => `${String(i).padStart(12, "0")}-o.png`);
    },
  };
  const exec = async (cmd, args) => {
    const dir = args[0] === "-H" ? args[1] : args[0];
    if (cmd === "find" && dir === brain) {
      return { code: 0, stdout: `1700000100\t1700000100\t10\t${brain}/${cActive}/cur-agy.png\n`, stderr: "" };
    }
    if (cmd === "find" && dir === "/unique-proj") {
      return { code: 0, stdout: "1700000200\t1700000200\t10\t/unique-proj/weak-cwd.png\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const hc = async () => ({ code: 0, stdout: "", stderr: "" });

  // Smart mode with active session images: strong (tier 2) > weak CWD (tier 1) > 45 newer others (tier 0)
  const smart = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t1q", machine: null, cwd: "/unique-proj" },
    scope: "smart", liveTerminals,
  }));
  assert.equal(smart.length, 40);
  assert.equal(smart[0].pathOrUrl, `${brain}/${cActive}/cur-agy.png`, "strong current-session AGY image pinned first despite older mtime");
  assert.equal(smart[0].sessionTier, 2);
  assert.equal(smart[1].pathOrUrl, "/unique-proj/weak-cwd.png", "weak unique-CWD image ranked second");
  assert.equal(smart[1].sessionTier, 1);
  assert.equal(smart[2].pathOrUrl, "/other-proj/o44.png", "newest other-session image follows in descending mtime order");
  assert.equal(smart[2].sessionTier, 0);

  // Empty active session (t_empty has no images): falls back seamlessly to pure descending mtime order
  const fallback = plain(await discoverRecentImages({
    exec, hc, fs: fsStub, homeDir: "/root", appHomeDir: "/root/.config/herdr-app",
    focusCtx: { terminal: "t_empty", machine: null, cwd: "/empty-proj" },
    scope: "smart", liveTerminals: [...liveTerminals, { address: "t_empty", state: "live", cwd: "/empty-proj" }],
  }));
  assert.equal(fallback.length, 40);
  assert.equal(fallback[0].pathOrUrl, "/other-proj/o44.png", "smart mode falls back to newest overall when current session is empty");
  assert.equal(fallback[0].sessionTier, 0);
  assert.ok(fallback.every((it) => it.sessionTier === 0));
});
