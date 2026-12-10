import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  const result = spawnSync(cmd, args, { env, encoding: "utf8", timeout: 60_000 });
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
