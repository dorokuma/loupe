import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const fakeHerdr = String.raw`#!/usr/bin/env bash
case "$1" in
  check) exit 0 ;;
  status)
    printf 'status\n' >> "$LOUPE_TEST_CALLS"
    printf 'LOUPE_STDERR_SENTINEL\n' >&2
    if [ "$LOUPE_TEST_RAW_NUL" = 1 ]; then
      printf '{"layout":"Magpie"}\0'
    else
      printf '%s' "$LOUPE_TEST_STATUS"
    fi
    exit "$LOUPE_TEST_STATUS_RC" ;;
  do)
    [ "$#" = 3 ] || exit 9
    printf '%s %s\n' "$2" "$3" >> "$LOUPE_TEST_CALLS" ;;
  *) exit 9 ;;
esac
`;

// The Windows stub is a minimal NATIVE console exe (Main(string[] args))
// compiled by tests/install-layout.ps1 itself with Add-Type, so it records the
// argv the OS actually delivered - no .cmd wrapper, no CommandLineToArgvW
// reconstruction. It writes do.log entries as JSON objects {"argv":[...]}.

const cases = [
  { name: "raw NUL suffix", body: '{"layout":"Magpie"}', rawNul: true },
  { name: "nonzero status", body: '{"layout":"Magpie"}', code: 7 },
  { name: "single-quoted JSON", body: "{'layout':'Magpie'}" },
  { name: "wrong key case", body: '{"Layout":"Magpie"}' },
  { name: "NUL in key", body: '{"lay\\u0000out":"Magpie"}' },
  { name: "NUL in value", body: '{"layout":"Mag\\u0000pie"}' },
  { name: "NaN", body: '{"layout":"Magpie","v":NaN}' },
  { name: "Infinity", body: '{"layout":"Magpie","v":Infinity}' },
  { name: "line comment", body: '// c\n{"layout":"Magpie"}' },
  { name: "block comment", body: '/* c */{"layout":"Magpie"}' },
  { name: "trailing comma", body: '{"layout":"Magpie",}' },
  { name: "trailing value", body: '{"layout":"Magpie"} true' },
  { name: "array root", body: '[{"layout":"Magpie"}]' },
  { name: "non-string layout", body: '{"layout":["Magpie"]}' },
  { name: "exact layout", body: '{"layout":"Magpie"}', shouldSwitch: true },
  { name: "nested values and HTTPS URL", body: '{"zoom":1.0,"layout":"Magpie","errors":["https://example.com"],"other":{"layout":null}}', shouldSwitch: true },
  { name: "escaped key and value", body: '{"lay\\u006fut":"Mag\\u0070ie"}', shouldSwitch: true },
];
const rootPath = (file) => fileURLToPath(new URL(file, import.meta.url));

function run(cmd, args, env, label) {
  // 300s: slow Windows CI runners spawn the stub dozens of times (51+ in the
  // footer/upgrade scenarios) across BOTH engines; 180s still tripped
  // ETIMEDOUT there.
  const result = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 300_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, label + "\n" + result.stdout + result.stderr);
  // The installer must NEVER leak the stub's stderr sentinel on EITHER stream.
  assert.ok(!result.stdout.includes("LOUPE_STDERR_SENTINEL"),
    label + ": installer stdout leaked the stderr sentinel\n" + result.stdout);
  assert.ok(!result.stderr.includes("LOUPE_STDERR_SENTINEL"),
    label + ": installer stderr leaked the stderr sentinel\n" + result.stderr);
}

test("installer layout reload requires successful status and a strict, exact Magpie object", () => {
  const dir = mkdtempSync(join(tmpdir(), "loupe-test-status-"));
  try {
    if (process.platform === "win32") {
      const path = join(dir, "cases.json");
      const inputs = cases.map(({ body, rawNul, ...row }) => ({
        code: 0, shouldSwitch: false, ...row, payload: Buffer.from(body + (rawNul ? "\0" : "")).toString("base64"),
      }));
      writeFileSync(path, JSON.stringify(inputs));
      for (const shell of ["powershell.exe", "pwsh.exe"]) {
        run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
          rootPath("./install-layout.ps1"), rootPath("../install.ps1"), path],
          { ...process.env, TEMP: dir, TMP: dir }, shell);
      }
      return;
    }

    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "herdr-app"), fakeHerdr, { mode: 0o700 });
    const counts = [];
    for (const [i, row] of cases.entries()) {
      const home = join(dir, "home-" + i);
      const layouts = join(home, "layouts");
      mkdirSync(layouts, { recursive: true });
      writeFileSync(join(layouts, "Magpie.json"), '{"root":{"id":"sheet","type":"container","children":[]}}');
      const log = join(home, "calls");
      const env = {
        ...process.env, HERDR_APP_HOME: home, HOME: home, TMPDIR: dir,
        PATH: bin + delimiter + process.env.PATH, LOUPE_TEST_CALLS: log,
        LOUPE_TEST_RAW_NUL: row.rawNul ? "1" : "0", LOUPE_TEST_STATUS: row.body,
        LOUPE_TEST_STATUS_RC: String(row.code ?? 0), LOUPE_TEST_FAIL_STEP: "", LOUPE_TEST_ROLLBACK_FAIL: "",
      };
      for (const args of [[], ["--uninstall"]]) {
        writeFileSync(log, "");
        run("bash", [rootPath("../install.sh"), ...args], env, row.name);
        const calls = readFileSync(log, "utf8").trimEnd().split("\n");
        counts.push([row.name, args.length ? "uninstall" : "install", calls]);
      }
    }
    assert.deepEqual(counts, cases.flatMap((row) => ["install", "uninstall"].map((action) => [
      row.name, action, row.shouldSwitch ? ["status", 'layout.switch {"name":"Magpie"}'] : ["status"],
    ])));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("installer embeds a persistent Loupe trigger into sidebar-footer, idempotently, and restores it byte-for-byte on uninstall", () => {
  if (process.platform === "win32") return; // the PS counterpart is covered by windows-latest CI
  const dir = mkdtempSync(join(tmpdir(), "loupe-test-footer-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "herdr-app"), fakeHerdr, { mode: 0o700 });
    const mkHome = (name) => {
      const h = join(dir, name);
      mkdirSync(join(h, "layouts"), { recursive: true });
      return h;
    };
    const makeEnv = (home) => ({
      ...process.env, HERDR_APP_HOME: home, HOME: home, TMPDIR: dir,
      PATH: bin + delimiter + process.env.PATH, LOUPE_TEST_CALLS: join(home, "calls"),
      LOUPE_TEST_RAW_NUL: "0", LOUPE_TEST_STATUS: '{"layout":"Magpie"}',
      LOUPE_TEST_STATUS_RC: "0", LOUPE_TEST_FAIL_STEP: "", LOUPE_TEST_ROLLBACK_FAIL: "",
    });
    const home = mkHome("home");
    const layouts = join(home, "layouts");
    // Baseline WITHOUT link_handlers on purpose: the installer adds them and
    // the uninstaller must remove them again for a byte-identical restore.
    const baseline = {
      root: {
        id: "sheet", type: "container",
        children: [
          { id: "terminal", type: "block", size: { px: 100 } },
          { id: "sidebar-footer", type: "block", size: { px: 32 }, content: { mod: "statusbar" } },
        ],
      },
    };
    const baselineText = JSON.stringify(baseline, null, 2) + "\n";
    writeFileSync(join(layouts, "Magpie.json"), baselineText);
    writeFileSync(join(home, "keys.json"), '{\n  "global": {}\n}\n');
    const log = join(home, "calls");
    const env = makeEnv(home);
    const sha256 = (s) => createHash("sha256").update(s).digest("hex");

    // 1) install: sidebar-footer is wrapped in place into loupe-footer-row.
    writeFileSync(log, "");
    run("bash", [rootPath("../install.sh")], env, "footer install");
    const installed = JSON.parse(readFileSync(join(layouts, "Magpie.json"), "utf8"));
    const row = installed.root.children.find((c) => c.id === "loupe-footer-row");
    assert.ok(row, "sidebar-footer was wrapped into loupe-footer-row");
    assert.deepEqual(row.size, { px: 32 });
    assert.equal(row.children[0].id, "sidebar-footer");
    assert.deepEqual(row.children[0].size, { weight: 1 }, "the original footer flexes to fill the row");
    assert.deepEqual(row.children[1], {
      id: "loupe-trigger", type: "block", size: { px: 43 },
      content: { mod: "loupe", props: { mode: "trigger" } },
    });
    const manifest = JSON.parse(readFileSync(join(home, "data/loupe/install-manifest.json"), "utf8"));
    assert.deepEqual(manifest.footer, {
      rowId: "loupe-footer-row", triggerId: "loupe-trigger",
      wrappedId: "sidebar-footer", origSize: { px: 32 },
    }, "the manifest records STRUCTURED footer ownership with the pre-install size");
    assert.ok(installed.root.children.some((c) => c.id === "loupe"), "the panel block was still added");

    // 2) idempotent reinstall: identical bytes and ZERO layout reloads.
    const afterFirst = readFileSync(join(layouts, "Magpie.json"), "utf8");
    writeFileSync(log, "");
    run("bash", [rootPath("../install.sh")], env, "footer reinstall");
    assert.equal(readFileSync(join(layouts, "Magpie.json"), "utf8"), afterFirst, "reinstall rewrites nothing");
    assert.equal(readFileSync(log, "utf8").trim(), "",
      "reinstall makes NO layout calls at all - not even a reload probe (the config never changed)");

    // 3) uninstall: byte-for-byte baseline restore (sha256 equal).
    writeFileSync(log, "");
    run("bash", [rootPath("../install.sh"), "--uninstall"], env, "footer uninstall");
    const restored = readFileSync(join(layouts, "Magpie.json"), "utf8");
    assert.equal(restored, baselineText, "uninstall restores the baseline bytes exactly");
    assert.equal(sha256(restored), sha256(baselineText), "the restored Magpie.json sha256 matches the pre-install baseline");

    // 4) user-modified scenario: after install the user edits the footer and
    // adds a same-row widget. Reinstall must keep BOTH; uninstall must drop
    // only loupe-trigger and preserve everything the user owns.
    const home2 = mkHome("home-edited");
    const layouts2 = join(home2, "layouts");
    writeFileSync(join(layouts2, "Magpie.json"), baselineText);
    writeFileSync(join(home2, "keys.json"), '{\n  "global": {}\n}\n');
    const env2 = makeEnv(home2);
    const log2 = join(home2, "calls");
    writeFileSync(log2, "");
    run("bash", [rootPath("../install.sh")], env2, "footer install (edited)");
    const installed2 = JSON.parse(readFileSync(join(layouts2, "Magpie.json"), "utf8"));
    const row2 = installed2.root.children.find((c) => c.id === "loupe-footer-row");
    assert.ok(row2, "the edited home also got its footer wrapped");
    // Simulate the user: edit the wrapped footer and add a same-row widget.
    row2.children[0].content.extra = "user-edit";
    row2.children.push({ id: "my-widget", type: "block", size: { px: 50 } });
    const editedText = JSON.stringify(installed2, null, 2) + "\n";
    writeFileSync(join(layouts2, "Magpie.json"), editedText);

    // Reinstall: the trigger is already there, ownership is recorded - the
    // user's row is never rewritten.
    writeFileSync(log2, "");
    run("bash", [rootPath("../install.sh")], env2, "footer reinstall (edited)");
    assert.equal(readFileSync(join(layouts2, "Magpie.json"), "utf8"), editedText,
      "reinstall rewrites nothing when the row already holds trigger + user controls");
    assert.equal(readFileSync(log2, "utf8").trim(), "", "reinstall makes no layout calls at all");

    // Uninstall: only loupe-trigger goes; the row, the edited footer and the
    // user's widget all survive.
    writeFileSync(log2, "");
    run("bash", [rootPath("../install.sh"), "--uninstall"], env2, "footer uninstall (edited)");
    const afterUn = JSON.parse(readFileSync(join(layouts2, "Magpie.json"), "utf8"));
    const rowAfter = afterUn.root.children.find((c) => c.id === "loupe-footer-row");
    assert.ok(rowAfter, "the row survives because the user added a same-row widget");
    assert.equal(rowAfter.children.length, 2, "only loupe-trigger was removed");
    assert.deepEqual(rowAfter.children.map((c) => c.id), ["sidebar-footer", "my-widget"]);
    assert.equal(rowAfter.children[0].content.extra, "user-edit", "the user's footer edit is preserved");
    assert.ok(!JSON.stringify(afterUn).includes("loupe-trigger"), "no trigger survives anywhere");
    assert.ok(!afterUn.root.children.some((c) => c.id === "loupe"), "the panel block was removed");

    // 5) custom-data trap: a MOD widget carries its own content.props.children
    // list with a same-named "sidebar-footer" entry. The layout search may
    // only ever walk REAL layout children arrays, so the custom data is never
    // mistaken for the real footer and stays byte-identical.
    const home3 = mkHome("home-custom-data");
    const layouts3 = join(home3, "layouts");
    const customBlock = {
      id: "statusbar-widget", type: "block", size: { px: 40 },
      content: { mod: "statusbar", props: { children: [
        { id: "sidebar-footer", type: "block", size: { px: 99 }, content: { mod: "decoy" } },
      ] } },
    };
    // The custom block comes FIRST and the REAL footer sits nested one level
    // deeper, so a walker that dives into arbitrary fields matches the decoy
    // inside content.props.children BEFORE ever reaching the real footer.
    const baseline3 = {
      root: {
        id: "sheet", type: "container",
        children: [
          customBlock,
          { id: "footer-zone", type: "container", children: [
            { id: "sidebar-footer", type: "block", size: { px: 32 }, content: { mod: "statusbar" } },
          ] },
        ],
      },
    };
    const baseline3Text = JSON.stringify(baseline3, null, 2) + "\n";
    writeFileSync(join(layouts3, "Magpie.json"), baseline3Text);
    writeFileSync(join(home3, "keys.json"), '{\n  "global": {}\n}\n');
    const env3 = makeEnv(home3);
    writeFileSync(join(home3, "calls"), "");
    run("bash", [rootPath("../install.sh")], env3, "custom-data install");
    const installed3 = JSON.parse(readFileSync(join(layouts3, "Magpie.json"), "utf8"));
    const row3 = installed3.root.children[1].children.find((c) => c.id === "loupe-footer-row");
    assert.ok(row3, "the REAL sidebar-footer was wrapped in place inside footer-zone");
    assert.deepEqual(row3.children.map((c) => c.id), ["sidebar-footer", "loupe-trigger"]);
    assert.deepEqual(installed3.root.children.find((c) => c.id === "statusbar-widget"), customBlock,
      "the mod's content.props.children custom data is untouched");
    const manifest3 = JSON.parse(readFileSync(join(home3, "data/loupe/install-manifest.json"), "utf8"));
    assert.deepEqual(manifest3.footer, {
      rowId: "loupe-footer-row", triggerId: "loupe-trigger",
      wrappedId: "sidebar-footer", origSize: { px: 32 },
    }, "ownership was recorded from the REAL footer, not the decoy");
    writeFileSync(join(home3, "calls"), "");
    run("bash", [rootPath("../install.sh"), "--uninstall"], env3, "custom-data uninstall");
    assert.equal(readFileSync(join(layouts3, "Magpie.json"), "utf8"), baseline3Text,
      "uninstall restores the custom-data baseline byte-for-byte");

    // 6) no-conflict unwrap guard: with NO added sibling, but the user resized
    // loupe-footer-row from 32 to 48 px after install, uninstall must NOT
    // overwrite the user's row: it removes only the verified-own loupe-trigger
    // and keeps the 48px row (and the footer inside it) as the user left it.
    const home4 = mkHome("home-resized");
    const layouts4 = join(home4, "layouts");
    writeFileSync(join(layouts4, "Magpie.json"), baselineText);
    writeFileSync(join(home4, "keys.json"), '{\n  "global": {}\n}\n');
    const env4 = makeEnv(home4);
    writeFileSync(join(home4, "calls"), "");
    run("bash", [rootPath("../install.sh")], env4, "resized install");
    const installed4 = JSON.parse(readFileSync(join(layouts4, "Magpie.json"), "utf8"));
    const row4 = installed4.root.children.find((c) => c.id === "loupe-footer-row");
    assert.ok(row4, "the resized home also got its footer wrapped");
    row4.size = { px: 48 }; // the user resizes the row AFTER install
    writeFileSync(join(layouts4, "Magpie.json"), JSON.stringify(installed4, null, 2) + "\n");
    writeFileSync(join(home4, "calls"), "");
    run("bash", [rootPath("../install.sh"), "--uninstall"], env4, "resized uninstall");
    const afterUn4 = JSON.parse(readFileSync(join(layouts4, "Magpie.json"), "utf8"));
    const rowAfter4 = afterUn4.root.children.find((c) => c.id === "loupe-footer-row");
    assert.ok(rowAfter4, "the user's resized row survives uninstall");
    assert.deepEqual(rowAfter4.size, { px: 48 }, "the user's 48px height is NOT overwritten back to 32px");
    assert.deepEqual(rowAfter4.children.map((c) => c.id), ["sidebar-footer"], "only loupe-trigger was removed");
    assert.ok(!JSON.stringify(afterUn4).includes("loupe-trigger"), "no trigger survives anywhere");
    assert.ok(!afterUn4.root.children.some((c) => c.id === "loupe"), "the panel block was removed");

    // 7) conflicting same-name node: the layout ALREADY contains a user-owned
    // "loupe-footer-row" that is not a row shape (a plain block) BEFORE the
    // real sidebar-footer. Install must NOT wrap anything and must NOT create
    // a duplicate id: the footer wrapping is skipped entirely and no footer
    // ownership is registered; uninstall stays clean with no orphan trigger.
    const home5 = mkHome("home-conflict");
    const layouts5 = join(home5, "layouts");
    const baseline5 = {
      root: {
        id: "sheet", type: "container",
        children: [
          { id: "loupe-footer-row", type: "block", size: { px: 24 }, content: { mod: "userstuff" } },
          { id: "sidebar-footer", type: "block", size: { px: 32 }, content: { mod: "statusbar" } },
        ],
      },
    };
    const baseline5Text = JSON.stringify(baseline5, null, 2) + "\n";
    writeFileSync(join(layouts5, "Magpie.json"), baseline5Text);
    writeFileSync(join(home5, "keys.json"), '{\n  "global": {}\n}\n');
    const env5 = makeEnv(home5);
    writeFileSync(join(home5, "calls"), "");
    run("bash", [rootPath("../install.sh")], env5, "conflict install");
    const installed5 = JSON.parse(readFileSync(join(layouts5, "Magpie.json"), "utf8"));
    const sameName5 = installed5.root.children.filter((c) => c.id === "loupe-footer-row");
    assert.equal(sameName5.length, 1, "no duplicate loupe-footer-row is created next to the user's node");
    assert.deepEqual(sameName5[0], baseline5.root.children[0], "the user's block node is untouched");
    assert.ok(installed5.root.children.some((c) => c.id === "loupe"), "the panel block was still added");
    const manifest5 = JSON.parse(readFileSync(join(home5, "data/loupe/install-manifest.json"), "utf8"));
    assert.equal(manifest5.footer, null,
      "no footer ownership is registered for a conflicting same-name node");
    writeFileSync(join(home5, "calls"), "");
    run("bash", [rootPath("../install.sh"), "--uninstall"], env5, "conflict uninstall");
    assert.equal(readFileSync(join(layouts5, "Magpie.json"), "utf8"), baseline5Text,
      "uninstall restores the conflict baseline byte-for-byte with no orphan trigger");

    // The same conflict can be the real root itself, bare or wrapped.
    const conflictRoot = {
      id: "loupe-footer-row", type: "row", size: { px: 32 },
      children: [baseline5.root.children[1]],
    };
    for (const [shape, input] of [["bare", conflictRoot], ["wrapped", { root: conflictRoot }]]) {
      const conflictHome = mkHome("home-root-conflict-" + shape);
      const path = join(conflictHome, "layouts", "Magpie.json");
      writeFileSync(path, JSON.stringify(input));
      writeFileSync(join(conflictHome, "calls"), "");
      run("bash", [rootPath("../install.sh")], makeEnv(conflictHome), shape + " root conflict install");
      const output = JSON.parse(readFileSync(path, "utf8"));
      const root = output.root ?? output;
      const count = [root, ...root.children].filter((c) => c.id === "loupe-footer-row").length;
      assert.equal(count, 1, shape + " root conflict: no duplicate loupe-footer-row");
      assert.deepEqual(root.children, conflictRoot.children, shape + " root conflict: the footer is not wrapped");
      const conflictManifest = JSON.parse(readFileSync(join(conflictHome, "data/loupe/install-manifest.json"), "utf8"));
      assert.equal(conflictManifest.footer, null, shape + " root conflict: no footer ownership");
    }

    // 8) upgrade path: a v0.1.2/v0.1.3 install left a 78px loupe-trigger in
    //    the owned row. Reinstalling must update that node IN PLACE to the
    //    current 43px spec, reload the running layout, and never touch the
    //    rest of the owned row.
    const home6 = mkHome("home-upgrade");
    const layouts6 = join(home6, "layouts");
    writeFileSync(join(layouts6, "Magpie.json"), baselineText);
    writeFileSync(join(home6, "keys.json"), '{\n  "global": {}\n}\n');
    const env6 = makeEnv(home6);
    const log6 = join(home6, "calls");
    writeFileSync(log6, "");
    run("bash", [rootPath("../install.sh")], env6, "upgrade install (first)");
    const installed6 = JSON.parse(readFileSync(join(layouts6, "Magpie.json"), "utf8"));
    const row6 = installed6.root.children.find((c) => c.id === "loupe-footer-row");
    assert.deepEqual(row6.children[1].size, { px: 43 }, "a fresh install already writes the 43px spec");
    // Simulate the old release's trigger with a user customization.
    row6.children[1].size = { px: 78 };
    row6.children[1].hidden = true;
    writeFileSync(join(layouts6, "Magpie.json"), JSON.stringify(installed6, null, 2) + "\n");
    writeFileSync(log6, "");
    run("bash", [rootPath("../install.sh")], env6, "upgrade reinstall");
    const afterUp = JSON.parse(readFileSync(join(layouts6, "Magpie.json"), "utf8"));
    const rowUp = afterUp.root.children.find((c) => c.id === "loupe-footer-row");
    assert.deepEqual(rowUp.children.map((c) => c.id), ["sidebar-footer", "loupe-trigger"],
      "the owned row keeps exactly its two children");
    assert.deepEqual(rowUp.children[1].size, { px: 43 }, "the legacy 78px trigger is updated in place to 43px");
    assert.equal(rowUp.children[1].hidden, true, "the 78px migration preserves the user's hidden setting");
    assert.deepEqual(rowUp.children[0].size, { weight: 1 }, "the wrapped footer keeps flexing");
    assert.equal(readFileSync(log6, "utf8"), "status\nlayout.switch {\"name\":\"Magpie\"}\n",
      "the in-place spec update counts as a config change and reloads the layout");

    // 8b) The v0.1.4 spec (34px) upgrades to 43px the same way, again keeping
    //     every other field on the node.
    rowUp.children[1].size = { px: 34 };
    writeFileSync(join(layouts6, "Magpie.json"), JSON.stringify(afterUp, null, 2) + "\n");
    writeFileSync(log6, "");
    run("bash", [rootPath("../install.sh")], env6, "upgrade reinstall (34px)");
    const afterUp34 = JSON.parse(readFileSync(join(layouts6, "Magpie.json"), "utf8"));
    const rowUp34 = afterUp34.root.children.find((c) => c.id === "loupe-footer-row");
    assert.deepEqual(rowUp34.children[1].size, { px: 43 }, "the legacy 34px trigger is updated in place to 43px");
    assert.equal(rowUp34.children[1].hidden, true, "the 34px migration preserves the user's hidden setting");

    // 8c) The 58px spec upgrades to 43px the same way, again keeping every
    //     other field on the node.
    rowUp34.children[1].size = { px: 58 };
    writeFileSync(join(layouts6, "Magpie.json"), JSON.stringify(afterUp34, null, 2) + "\n");
    writeFileSync(log6, "");
    run("bash", [rootPath("../install.sh")], env6, "upgrade reinstall (58px)");
    const afterUp58 = JSON.parse(readFileSync(join(layouts6, "Magpie.json"), "utf8"));
    const rowUp58 = afterUp58.root.children.find((c) => c.id === "loupe-footer-row");
    assert.deepEqual(rowUp58.children[1].size, { px: 43 }, "the legacy 58px trigger is updated in place to 43px");
    assert.equal(rowUp58.children[1].hidden, true, "the 58px migration preserves the user's hidden setting");

    // 9) A same-id foreign trigger (even differing only in case) or a custom
    //    width is left untouched.
    const home7 = mkHome("home-foreign-trigger");
    const layouts7 = join(home7, "layouts");
    writeFileSync(join(layouts7, "Magpie.json"), baselineText);
    writeFileSync(join(home7, "keys.json"), '{\n  "global": {}\n}\n');
    const env7 = makeEnv(home7);
    writeFileSync(join(home7, "calls"), "");
    run("bash", [rootPath("../install.sh")], env7, "foreign install (first)");
    const installed7 = JSON.parse(readFileSync(join(layouts7, "Magpie.json"), "utf8"));
    const row7 = installed7.root.children.find((c) => c.id === "loupe-footer-row");
    for (const [mod, px] of [["othermod", 78], ["Loupe", 78], ["loupe", 52]]) {
      row7.children[1].content.mod = mod;
      row7.children[1].size = { px };
      const before = JSON.stringify(installed7, null, 2) + "\n";
      const layoutPath = join(layouts7, "Magpie.json");
      writeFileSync(layoutPath, before);
      run("bash", [rootPath("../install.sh")], env7, `${mod}/${px}px reinstall`);
      assert.equal(readFileSync(layoutPath, "utf8"), before, `${mod}/${px}px trigger must be left byte-identical`);
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
