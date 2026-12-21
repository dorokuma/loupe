#!/usr/bin/env bash
# The release gate for Loupe.
#
#   scripts/release-check.sh --ci          quality only, no release state:
#                                          Versions, Docs, Sources, Tests.
#                                          The tree may be dirty. For PR/main CI.
#   scripts/release-check.sh --out DIR     the same, and pack the four release
#                                          assets (archive, .sha256, install.sh,
#                                          install.ps1) into DIR to upload.
#
# Exits 0 only when every check passed. The last line says what that means:
#   CI OK           the quality gate passed
#   READY           the four release assets are packed in DIR
#   NOT READY       something failed; each failure is listed above
#
# Needs git, node 22+, python3, curl and tar. `herdr-app check` runs when Herdr
# is installed and is reported as skipped when it is not.

set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

MODE=ci OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --ci) MODE=ci ;;
    --out) [ $# -gt 1 ] && [ -n "$2" ] && [[ "$2" != -* ]] || { echo "--out needs a folder" >&2; exit 2; }; OUT="$2"; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

pass=0 fail=0 skip=0
ok()      { printf '  ok    %s\n' "$1"; pass=$((pass + 1)); }
bad()     { printf '  FAIL  %s\n' "$1"; shift; for l in "$@"; do printf '        %s\n' "$l"; done; fail=$((fail + 1)); }
skipped() { printf '  skip  %s\n' "$1"; skip=$((skip + 1)); }
section() { printf '\n%s\n' "$1"; }
check()   { local what="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$what"; else bad "$what"; fi; }
sha()     { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
is_semver() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; }
verdict() {
  printf '\n%d passed, %d failed, %d skipped\n' "$pass" "$fail" "$skip"
  if [ "$fail" -gt 0 ]; then echo "NOT READY: $1"; exit 1; fi
  if [ "$skip" -gt 0 ]; then echo "$2 ($skip skipped, see 'skip' above)"; else echo "$2"; fi
  exit 0
}

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

section "Tools"
for t in git node python3 tar; do command -v "$t" >/dev/null 2>&1 || bad "$t is installed"; done
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$NODE_MAJOR" -ge 22 ]; then ok "node $(node -p process.versions.node)"; else bad "node 22 or newer" "found $(node --version)"; fi
fi
[ "$fail" -eq 0 ] || verdict "a tool is missing" ""

V=$(tr -d '[:space:]' < VERSION 2>/dev/null || true)

section "Versions"
if is_semver "$V"; then ok "VERSION is $V"; else bad "VERSION is X.Y.Z" "got '$V'"; verdict "no version to check" ""; fi
MV=$(tr -d '[:space:]' < mods/loupe/VERSION 2>/dev/null || true)
if [ "$MV" = "$V" ]; then ok "mods/loupe/VERSION is $V too"
else bad "mods/loupe/VERSION equals VERSION" "it is '${MV:-missing}': the installed mod would report the wrong version"; fi

section "Docs"
DOC_FILES=()
for d in README.md README.zh-CN.md; do [ -f "$d" ] && DOC_FILES+=("$d"); done
if [ "${#DOC_FILES[@]}" -eq 0 ]; then
  ok "no README present to pin a release version"
else
  PINNED=$(grep -nE 'releases/download/v[0-9]|img\.shields\.io/badge/release-|loupe-[0-9]+\.[0-9]+\.[0-9]+\.tar\.gz' "${DOC_FILES[@]}" || true)
  if [ -z "$PINNED" ]; then ok "READMEs name no release version (badge and install lines read releases/latest)"
  else bad "READMEs name no release version" "these would go stale at the next release:" $(cut -d: -f1,2 <<<"$PINNED"); fi
fi

section "Sources"
for f in mods/loupe/*.js; do
  if ERR=$(node --check "$f" 2>&1); then ok "$f parses"; else bad "$f parses" "$(head -3 <<<"$ERR")"; fi
done
if PURITY_HITS=$(node -e '
const fs = require("fs"), path = require("path");
function stripComments(src) {
  let out = "", i = 0, n = src.length, canRegex = true;
  const tplStack = [];
  const prevWord = () => { const m = out.slice(-32).match(/([A-Za-z0-9_$]+)\s*$/); return m ? m[1] : ""; };
  while (i < n) {
    const ch = src[i], nx = src[i + 1];
    if (tplStack.length > 0 && ch === "}" && tplStack[tplStack.length - 1] === 0) {
      tplStack.pop(); out += "}"; i++;
      while (i < n) {
        const tc = src[i];
        if (tc === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
        if (tc === "`") { out += "`"; i++; canRegex = false; break; }
        if (tc === "$" && src[i + 1] === "{") { out += "${"; i += 2; tplStack.push(0); canRegex = true; break; }
        out += tc; i++;
      }
      continue;
    }
    if (ch === "/" && nx === "/") { out += "  "; i += 2; while (i < n && src[i] !== "\n") { out += " "; i++; } continue; }
    if (ch === "/" && nx === "*") {
      out += "  "; i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { out += src[i] === "\n" ? "\n" : " "; i++; }
      if (i < n) { out += "  "; i += 2; }
      continue;
    }
    if (ch === "\x27" || ch === "\"") {
      const q = ch; out += ch; i++;
      while (i < n) {
        if (src[i] === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
        if (src[i] === q) { out += q; i++; break; }
        out += src[i]; i++;
      }
      canRegex = false; continue;
    }
    if (ch === "`") {
      out += "`"; i++;
      while (i < n) {
        const tc = src[i];
        if (tc === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
        if (tc === "`") { out += "`"; i++; canRegex = false; break; }
        if (tc === "$" && src[i + 1] === "{") { out += "${"; i += 2; tplStack.push(0); canRegex = true; break; }
        out += tc; i++;
      }
      continue;
    }
    if (ch === "/" && canRegex) {
      out += "/"; i++; let inClass = false;
      while (i < n) {
        const rc = src[i];
        if (rc === "\\") { out += src.slice(i, i + 2); i += 2; continue; }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) { out += "/"; i++; break; }
        else if (rc === "\n") break;
        out += rc; i++;
      }
      while (i < n && /[a-z]/i.test(src[i])) { out += src[i]; i++; }
      canRegex = false; continue;
    }
    if (tplStack.length > 0) {
      if (ch === "{") tplStack[tplStack.length - 1]++;
      else if (ch === "}") tplStack[tplStack.length - 1]--;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      if (/[A-Za-z0-9_$\])]/.test(ch)) {
        canRegex = /^(return|throw|case|default|typeof|void|delete|in|instanceof|of|await|yield|else|do|new)$/.test(prevWord());
      } else { canRegex = true; }
    }
    i++;
  }
  return out;
}
function walk(dir, res = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, res);
    else if (ent.isFile() && ent.name.endsWith(".js")) res.push(p);
  }
  return res.sort();
}
const re = /\bfrom\s*["\x27]node:|(?<![.\w$])import\s*(?:\(\s*["\x27`]|["\x27])node:|(?<![.\w$])require\s*\(|\bBuffer\b|\bTextDecoder\b|\bTextEncoder\b|\batob\s*\(|\bbtoa\s*\(|\bsetTimeout\s*\(|\bsetInterval\s*\(|\bprocess\.|(?<![.\w$])new\s+URL\s*\(|\boverflow_(?:[xy]_)?scrollbar\s*\(/g;
const hits = [];
for (const f of walk("mods")) {
  const clean = stripComments(fs.readFileSync(f, "utf8"));
  for (const m of clean.matchAll(re)) {
    const ln = clean.slice(0, m.index).split("\n").length;
    hits.push(`${f}:${ln}: ${m[0].replace(/\s+/g, " ")}`);
  }
}
if (hits.length) { console.log(hits.join("\n")); process.exit(1); }
' 2>&1); then
  ok "mods/*.js stay pure QuickJS ESM (no node:, require(), Buffer, timers, TextDecoder, new URL, process)"
else
  PURITY_LINES=()
  while IFS= read -r l; do [ -n "$l" ] && PURITY_LINES+=("$l"); done <<<"$PURITY_HITS"
  bad "mods/*.js stay pure QuickJS ESM" "${PURITY_LINES[@]}"
fi
for f in mods/loupe/mod.json; do
  check "$f is valid JSON" python3 -c 'import json,sys;json.load(open(sys.argv[1],encoding="utf-8"))' "$f"
done
HERDR_BIN=$(PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin" command -v herdr-app 2>/dev/null || true)
if [ -n "$HERDR_BIN" ]; then
  if ERR=$("$HERDR_BIN" check mods/loupe 2>&1); then ok "herdr-app check mods/loupe"; else bad "herdr-app check mods/loupe" "$(tail -5 <<<"$ERR")"; fi
else
  skipped "herdr-app check (Herdr is not installed here): run this gate once on a machine that has it"
fi
# The Windows installer must at least parse; CI parses it with the real AST.
if command -v pwsh >/dev/null 2>&1; then
  if pwsh -NoProfile -Command '$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path "install.ps1").Path,[ref]$null,[ref]$e);if($e){exit 1}' >/dev/null 2>&1; then
    ok "install.ps1 parses (PowerShell AST)"
  else bad "install.ps1 parses (PowerShell AST)"; fi
else
  skipped "install.ps1 PowerShell AST parse (pwsh not installed; windows-latest CI parses it)"
fi

section "Tests"
if env -u FORCE_COLOR NO_COLOR=1 NODE_OPTIONS=--experimental-vm-modules node --test --test-reporter=spec tests/*.test.mjs >"$WORK/tests" 2>&1; then
  N=$(awk '$1 == "ℹ" && $2 == "pass" {print $3}' "$WORK/tests")
  S=$(awk '$1 == "ℹ" && $2 == "skipped" {print $3}' "$WORK/tests")
  if [[ "${N:-}" =~ ^[0-9]+$ ]] && [[ "${S:-}" =~ ^[0-9]+$ ]]; then
    if [ "$S" -eq 0 ]; then
      ok "node --test tests/*.test.mjs: $N passed"
    else
      SKIP_LINES=$(grep -E '^[[:space:]]*﹣' "$WORK/tests" || true)
      SKIP_LINE_COUNT=$(printf '%s\n' "$SKIP_LINES" | awk 'NF {n++} END {print n+0}')
      UNEXPECTED_SKIPS=$(printf '%s\n' "$SKIP_LINES" | grep -Ev '# Linux-only([[:space:]]|$)' || true)
      if [ "$(uname -s)" != "Linux" ] && [ "$SKIP_LINE_COUNT" -eq "$S" ] && [ -z "$UNEXPECTED_SKIPS" ]; then
        ok "node --test tests/*.test.mjs: $N passed"
        skipped "$S Linux-only test(s) skipped on $(uname -s)"
      else
        bad "no test is skipped under the gate" "$S skipped:" "$(printf '%s\n' "$SKIP_LINES" | head -5)"
      fi
    fi
  else
    bad "node --test summary was parsed" "expected numeric pass/skipped counts, got pass='${N:-}' skipped='${S:-}'"
  fi
else
  cat "$WORK/tests"
  bad "node --test tests/*.test.mjs" "see the output above"
fi

# ------------------------------------------------------------------------------
if [ -n "$OUT" ] && [ "$fail" -eq 0 ]; then
  section "Release assets"
  A="loupe-$V.tar.gz"
  PACKROOT="loupe-$V"
  STAGE="$WORK/pack/$PACKROOT"
  mkdir -p "$STAGE"
  # Pack the shipped tree: mod, installers, docs, gate, tests. Excludes the
  # git dir and any local scratch so the archive is deterministic.
  for item in mods install.sh install.ps1 README.md README.zh-CN.md LICENSE VERSION CHANGELOG.md Makefile scripts tests assets .gitattributes; do
    [ -e "$item" ] || continue
    cp -R "$item" "$STAGE/"
  done
  # Never ship generated editor artifacts.
  rm -f "$STAGE/mods/loupe/gpui-kit.d.ts" "$STAGE/mods/loupe/jsconfig.json"
  if ( cd "$WORK/pack" && tar czf "$WORK/$A" "$PACKROOT" ); then
    printf '%s  %s\n' "$(sha "$WORK/$A")" "$A" > "$WORK/$A.sha256"
    ok "packed $A ($(sha "$WORK/$A" | cut -c1-12)…)"
    INV=$(tar xzOf "$WORK/$A" "$PACKROOT/mods/loupe/VERSION" 2>/dev/null | tr -d '[:space:]')
    if [ "$INV" = "$V" ]; then ok "the archive's mods/loupe/VERSION is $V"; else bad "the archive's mods/loupe/VERSION is $V" "it is '${INV:-missing}'"; fi
  else
    bad "packed $A"
  fi
  EXPORTED=yes
  mkdir -p "$OUT" 2>"$WORK/out-err" || { bad "the export folder $OUT can be created" "$(head -2 "$WORK/out-err")"; EXPORTED=no; }
  if [ "$EXPORTED" = yes ]; then
    for I in "$WORK/$A" "$WORK/$A.sha256" install.sh install.ps1; do
      if ! cp "$I" "$OUT/" 2>"$WORK/out-err"; then bad "$(basename "$I") is exported to $OUT" "$(head -2 "$WORK/out-err")"; EXPORTED=no; fi
    done
    chmod +x "$OUT/install.sh" 2>/dev/null || true
  fi
  if [ "$EXPORTED" = yes ]; then
    printf '\nLeft in %s:\n  %s\n  %s\n  %s\n  %s\n' "$OUT" "$A" "$A.sha256" install.sh install.ps1
  fi
fi

if [ -n "$OUT" ]; then
  verdict "the quality gate or the pack failed" "READY: the four release assets are in $OUT"
fi
verdict "the quality gate found failures" "CI OK: syntax, JSON, docs and tests all pass"