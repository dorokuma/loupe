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
    printf 'noise on stderr\n' >&2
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

// Windows stub: a .cmd hands the raw command line to a PowerShell recorder
// that rebuilds the native argv with CommandLineToArgvW (the same parse a
// native exe undergoes) and emulates check/status/do. Written by Node so the
// fixture never depends on PowerShell string generation.
const stubCmd = [
  "@echo off",
  "set \"LOUPE_STUB_ARGS=%*\"",
  "powershell -NoProfile -ExecutionPolicy Bypass -File \"%~dp0record.ps1\"",
  "exit %ERRORLEVEL%",
  "",
].join("\r\n");

const stubRecord = [
  "$ErrorActionPreference = 'Stop'",
  "$raw = [string]$env:LOUPE_STUB_ARGS",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class NativeArgv {",
  "  [DllImport(\"shell32.dll\")]",
  "  public static extern IntPtr CommandLineToArgvW(string cmdLine, out int numArgs);",
  "  public static string[] Parse(string cmdLine) {",
  "    int n;",
  "    IntPtr p = CommandLineToArgvW(cmdLine, out n);",
  "    string[] outv = new string[n];",
  "    for (int i = 0; i < n; i++) outv[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(p, i * IntPtr.Size));",
  "    return outv;",
  "  }",
  "}",
  "'@",
  "$argv = @([NativeArgv]::Parse('herdr-app.cmd ' + $raw) | Select-Object -Skip 1)",
  "$log = [string]$env:LOUPE_STUB_LOG",
  "[IO.File]::AppendAllText($log, ((ConvertTo-Json -Compress -InputObject @($argv)) + [Environment]::NewLine))",
  "$verb = if ($argv.Count -gt 0) { $argv[0] } else { '' }",
  "switch ($verb) {",
  "  'check' { exit 0 }",
  "  'status' {",
  "    $bytes = [Convert]::FromBase64String([string]$env:LOUPE_STUB_PAYLOAD_B64)",
  "    $stdout = [Console]::OpenStandardOutput(); $stdout.Write($bytes, 0, $bytes.Length); $stdout.Flush()",
  "    $noise = [Text.Encoding]::UTF8.GetBytes('noise on stderr')",
  "    $stderr = [Console]::OpenStandardError(); $stderr.Write($noise, 0, $noise.Length); $stderr.Flush()",
  "    exit [int]$env:LOUPE_STUB_STATUS_RC",
  "  }",
  "  'do' { exit 0 }",
  "  default { exit 9 }",
  "}",
  "",
].join("\r\n");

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
}

test("installer layout reload requires successful status and a strict, exact Magpie object", () => {
  const dir = mkdtempSync(join(tmpdir(), "loupe-test-status-"));
  try {
    if (process.platform === "win32") {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "herdr-app.cmd"), stubCmd);
      writeFileSync(join(bin, "record.ps1"), stubRecord);
      const path = join(dir, "cases.json");
      const inputs = cases.map(({ body, rawNul, ...row }) => ({
        code: 0, shouldSwitch: false, ...row, payload: Buffer.from(body + (rawNul ? "\0" : "")).toString("base64"),
      }));
      writeFileSync(path, JSON.stringify(inputs));
      for (const shell of ["powershell.exe", "pwsh.exe"]) {
        run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
          rootPath("./install-layout.ps1"), rootPath("../install.ps1"), path, bin],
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
