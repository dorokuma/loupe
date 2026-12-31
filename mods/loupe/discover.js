// Lightweight image discovery for agent terminal output and brain dirs.
// Pure QuickJS ESM: no Buffer/URL/atob/btoa/timers/node:*.
// All process work is injected via `exec` / `hc` so this module stays testable.
//
// Three-way dispatch on the LOCAL platform (`herdrWindow()?.platform`):
//   remote (on != null)  POSIX `find` on the target machine (GNU -printf with a
//                        BSD/macOS `-exec stat -f` fallback), zero shell syntax;
//   local linux/macOS    direct POSIX `find` argv;
//   local windows        `powershell.exe -NoProfile -NonInteractive -Command`
//                        with Base64-encoded scan parameters (no quoting games).

import { cacheDirOf, isGeneratedCacheName, sanitizeProgram, utf8ToBase64, psQuote } from "./cache.js";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|mp4)$/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const NO_SHORT_C_BINS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh",
  "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
  "python", "python.exe", "python3", "python3.exe",
  "node", "node.exe", "codex", "codex.exe",
  "ssh", "ssh.exe", "git", "git.exe", "docker", "docker.exe", "su",
]);

export function extractAgyConversationId(pathOrUrl) {
  const m = String(pathOrUrl || "").match(/(?:\/|\\)(?:antigravity-cli|agy-cli)(?:\/|\\)brain(?:\/|\\)([A-Za-z0-9._-]{8,128})(?:\/|\\)/i);
  if (!m) return null;
  const id = m[1];
  return SAFE_CONV_ID_RE.test(id) && !id.includes("..") ? id : null;
}

/**
 * Extract conversation / session IDs from a Herdr terminal metadata object
 * (`terminals()` / `hc ls --json`).
 */
export function extractTerminalConversationIds(term) {
  if (!term || typeof term !== "object") return [];
  const ids = [];
  const add = (val) => {
    if (typeof val !== "string") return;
    const s = val.trim();
    if (SAFE_CONV_ID_RE.test(s) && !s.includes("..") && !ids.includes(s)) ids.push(s);
  };
  const scanText = (txt) => {
    if (typeof txt !== "string" || !txt) return;
    const agy = extractAgyConversationId(txt);
    if (agy) add(agy);
    const ms = txt.match(UUID_RE);
    if (ms) for (const m of ms) add(m);
  };
  const scanArgv = (argv) => {
    if (!Array.isArray(argv) || argv.length === 0) return;
    const rawBin = String(argv[0] ?? "").trim();
    const slash = Math.max(rawBin.lastIndexOf("/"), rawBin.lastIndexOf("\\"));
    const baseBin = (slash >= 0 ? rawBin.slice(slash + 1) : rawBin).replace(/^-+/, "").toLowerCase();
    const allowShortC = Boolean(baseBin) && !NO_SHORT_C_BINS.has(baseBin) && !/^python3?\.\d+(?:\.exe)?$/.test(baseBin);
    for (let i = 0; i < argv.length; i++) {
      const a = String(argv[i] ?? "");
      if (!a) continue;
      scanText(a);
      const eq = a.match(/^--?(?:conversation|resume|session(?:-id)?)=([^=\s]+)$/i);
      if (eq) { add(eq[1]); continue; }
      const isLongFlag = /^(?:--?(?:conversation|resume|session(?:-id)?)|resume)$/i.test(a);
      const isShortC = a === "-c" && allowShortC;
      if ((isLongFlag || isShortC) && i + 1 < argv.length) {
        add(String(argv[i + 1] ?? ""));
      }
    }
  };

  if (term.labels && typeof term.labels === "object") {
    const ar = term.labels["agent-resume"];
    if (typeof ar === "string" && ar.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(ar);
        if (parsed && typeof parsed === "object") {
          add(parsed.session);
          if (parsed.transcript) scanText(String(parsed.transcript));
        }
      } catch (_) {}
    }
    for (const v of Object.values(term.labels)) {
      if (typeof v !== "string") continue;
      scanText(v);
      const alma = v.match(/(?:^|:)id:([A-Za-z0-9._-]{8,})/);
      if (alma) add(alma[1]);
    }
  }
  scanArgv(term.foreground?.argv);
  scanArgv(term.argv);
  if (typeof term.title === "string") scanText(term.title);
  if (term.report != null) scanText(typeof term.report === "string" ? term.report : JSON.stringify(term.report));
  return ids;
}

/**
 * Map between conversation/session IDs and terminal addresses from `terminals()`.
 * Prefers `state === "live"` entries if multiple share the same conversation ID.
 */
export function buildTerminalConvMap(liveTerms) {
  const convToTerminal = new Map();
  const terminalToConvs = new Map();
  if (!Array.isArray(liveTerms)) return { convToTerminal, terminalToConvs };
  const ordered = [...liveTerms].sort((a, b) => ((b?.state === "live" ? 1 : 0) - (a?.state === "live" ? 1 : 0)));
  for (const term of ordered) {
    const addr = term?.address;
    if (typeof addr !== "string" || !addr) continue;
    const convIds = extractTerminalConversationIds(term);
    if (convIds.length === 0) continue;
    let set = terminalToConvs.get(addr);
    if (!set) { set = new Set(); terminalToConvs.set(addr, set); }
    for (const cid of convIds) {
      set.add(cid);
      if (!convToTerminal.has(cid)) convToTerminal.set(cid, addr);
    }
  }
  return { convToTerminal, terminalToConvs };
}

/** Windows temp-dir sentinel; expanded by the PowerShell host via $env:TEMP. */
export const TEMP_PLACEHOLDER = "$env:TEMP";

/** Normalize a possibly weird path: strip file URIs, %XX, :line:col / #L anchors, ~, relative cwd.
 *  Understands POSIX paths AND Windows drive paths (`C:\...`, `file:///C:/...`). */
export function parseRawLinkTarget(raw, cwd = null) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  // Strip surrounding quotes/backticks commonly found in terminal output.
  s = s.replace(/^[`'"\s]+|[`'"\s]+$/g, "");
  // file://localhost/path, file:///path, file:///C:/path, file://host/path (host ignored)
  const fileUri = s.match(/^file:\/\/(?:localhost)?(\/[^?#\s]*)/i);
  let isUrl = false;
  if (fileUri) {
    s = fileUri[1];
    // file:///C:/... -> drop the URI leading slash before the drive letter.
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  } else if (/^https?:\/\//i.test(s)) {
    isUrl = true;
  }
  // HTTP(S): keep the original %XX escapes. Decoding them corrupts signed query
  // strings and produces URLs curl rejects. file:// paths are decoded below.
  if (isUrl) return s;
  // Percent-decode file paths without `decodeURI` globals, byte-wise as UTF-8.
  if (s.indexOf("%") >= 0) s = safeDecodePercent(s);

  // Strip trailing coordinates: :line, :line:col, :line-col, #L5, #L5-L12.
  // The `(?<![:\\/\w])` guard keeps Windows drive letters (`C:\dir\img.png:12`)
  // intact while still trimming POSIX `/path/img.png:12:3`.
  s = s.replace(/:(\d+)(?::(\d+))?$/, "");
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, "");

  // Windows drive paths (C:\ / C:/) are already absolute; never cwd-join them.
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(s);
  if (!isWinDrive) {
    if (s.startsWith("~/")) s = s.replace(/^~/, HOME_PLACEHOLDER);
    if (cwd && !s.startsWith("/") && !s.startsWith(HOME_PLACEHOLDER)) {
      const base = cwd.replace(/\/+$/, "");
      s = `${base}/${s}`;
    }
    s = normalizePath(s);
  } else {
    // Normalize backslashes to forward slashes for uniform downstream handling;
    // lexical '.'/'..' collapse keeps the drive prefix.
    s = s.replace(/\\/g, "/");
    s = normalizeWindowsPath(s);
  }
  return s || null;
}

// A sentinel kept distinct from real paths; replaced by callers' homeDir when needed.
const HOME_PLACEHOLDER = "\u0000HOME\u0000";
/** True only when a parsed target still contains an unexpanded '~/' placeholder. */
export function needsHomeExpansion(path) {
  return typeof path === "string" && path.indexOf(HOME_PLACEHOLDER) >= 0;
}
export function expandHome(path, homeDir) {
  if (typeof path !== "string" || path.indexOf(HOME_PLACEHOLDER) < 0) return path;
  // With no trustworthy home, keep the literal '~/' rather than silently
  // expanding against THIS machine's home (wrong for remote terminals).
  if (homeDir == null || homeDir === "") return path.split(HOME_PLACEHOLDER).join("~");
  return path.split(HOME_PLACEHOLDER).join(homeDir);
}

/** Resolve the home used to expand '~/' from a terminal. A remote terminal's
 *  home is read on that machine; on failure we return null so the caller keeps
 *  the literal '~/' for the remote shell to expand, never the local home(). */
export async function resolveHomeFor(exec, machine, localHome) {
  if (!machine || typeof exec !== "function") return localHome;
  try {
    const res = await exec("sh", ["-c", 'printf "%s" "$HOME"'], { on: machine, timeout: 5000 });
    if (res && res.code === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim();
  } catch (_) { /* remote home unavailable: keep literal '~/' */ }
  return null;
}

function safeDecodePercent(s) {
  let out = "";
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s.charAt(i) === "%" && i + 2 < s.length && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 1, 2))) {
      bytes.push(parseInt(s.substr(i + 1, 2), 16));
      i += 2;
    } else {
      if (bytes.length) { out += decodeUtf8Bytes(bytes); bytes.length = 0; }
      out += s.charAt(i);
    }
  }
  if (bytes.length) out += decodeUtf8Bytes(bytes);
  return out;
}

function decodeUtf8Bytes(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x80) { out += String.fromCharCode(b); continue; }
    let cp = 0, need = 0;
    if ((b & 0xe0) === 0xc0) { cp = b & 0x1f; need = 1; }
    else if ((b & 0xf0) === 0xe0) { cp = b & 0x0f; need = 2; }
    else if ((b & 0xf8) === 0xf0) { cp = b & 0x07; need = 3; }
    else { out += "\ufffd"; continue; }
    if (i + need >= bytes.length) { out += "\ufffd"; break; }
    let ok = true;
    for (let j = 1; j <= need; j++) {
      const c = bytes[i + j];
      if ((c & 0xc0) !== 0x80) { ok = false; break; }
      cp = (cp << 6) | (c & 0x3f);
    }
    if (!ok) { out += "\ufffd"; i += need; continue; }
    if (cp <= 0xffff) out += String.fromCharCode(cp);
    else {
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
    i += need;
  }
  return out;
}

export function normalizePath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) return path;
  const parts = path.split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") { if (out.length) out.pop(); continue; }
    out.push(part);
  }
  return "/" + out.join("/");
}

const EXCLUDED_DIR_NAMES = [
  ".system_generated",
  ".user_uploaded",
  "node_modules",
  ".git",
  ".cache",
  ".venv",
  "venv",
  "target",
  "vendor",
];
const EXCLUDED_DIR_SEGMENTS = EXCLUDED_DIR_NAMES.map((name) => `/${name}/`);

/** Lexical normalization of a Windows drive path (`C:\a\./b` or `C:/a/./b`). */
export function normalizeWindowsPath(path) {
  if (typeof path !== "string" || !/^[A-Za-z]:[\\/]/.test(path)) return path;
  const slashPath = path.replace(/\\/g, "/");
  const drive = slashPath.slice(0, 3); // "C:/"
  const parts = slashPath.slice(3).split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") { if (out.length) out.pop(); continue; }
    out.push(part);
  }
  return drive + out.join("/");
}

/** Unified comparison path normalization for POSIX and Windows paths (slashes + lowercase drive). */
function foldPath(p) {
  if (typeof p !== "string") return "";
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    const norm = normalizeWindowsPath(p);
    return norm.charAt(0).toLowerCase() + norm.slice(1);
  }
  return normalizePath(p);
}

function isSameOrInsideDir(targetFold, dirFold, caseInsensitive) {
  if (!targetFold || !dirFold) return false;
  const t = caseInsensitive ? targetFold.toLowerCase() : targetFold;
  const d = caseInsensitive ? dirFold.toLowerCase() : dirFold;
  const prefix = d.endsWith("/") ? d : d + "/";
  return t === d || t.indexOf(prefix) === 0;
}

/** Exclusion rules for agent-internal image directories (POSIX and Windows). */
export function isExcludedAgentImage(absPath, { homeDir = "", appHomeDir = "" } = {}) {
  if (typeof absPath !== "string") return true;
  const p = foldPath(absPath);
  const isWin = /^[a-z]:\//.test(p);
  const segTarget = isWin ? p.toLowerCase() : p;
  for (const seg of EXCLUDED_DIR_SEGMENTS) if (segTarget.indexOf(seg) >= 0) return true;
  if (p.indexOf("/tmp/herdr-") === 0 || p.indexOf("/tmp/dispatch-") === 0 || p.indexOf("/tmp/hm-") === 0 || p.indexOf("/tmp/lp-") === 0) return true;
  if (homeDir) {
    const h = foldPath(homeDir);
    const herdrState = (h.endsWith("/") ? h : h + "/") + ".local/state/herdr-core";
    if (isSameOrInsideDir(p, herdrState, isWin)) return true;
  }
  if (appHomeDir && isSameOrInsideDir(p, foldPath(appHomeDir), isWin)) return true;
  return false;
}

/**
 * Extract image references from raw terminal text, newest-first, deduplicated.
 * Handles soft-wrapped long paths, Markdown images/links, file://, http(s),
 * backticks, quotes, POSIX and Windows drive paths.
 */
export function extractTerminalImageRefs(rawText, { cwd = null, homeDir = "", appHomeDir = "" } = {}) {
  if (typeof rawText !== "string" || !rawText) return [];
  const lines = rawText.split(/\r?\n/);
  // Rejoin soft-wrapped lines: previous line looks like an unfinished path/URL,
  // next line starts with path characters and the pair ends in an image ext.
  const joined = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prev = joined.length ? joined[joined.length - 1] : null;
    if (prev && !/\s$/.test(prev) && isOpenPathPrefix(prev) &&
        /^\S+/.test(line) && !/^\s/.test(line)) {
      joined[joined.length - 1] = prev + line.trim();
    } else {
      joined.push(line);
    }
  }

  const found = [];
  const seen = new Set();
  for (let lineNo = joined.length - 1; lineNo >= 0; lineNo--) {
    const line = joined[lineNo];
    const refLine = lineNo + 1;
    // 1) Markdown image/link: ![alt](target) / [name](target)
    for (const m of line.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) addRef(m[1], refLine);
    // 2) file:// URIs and http(s) URLs anywhere
    for (const m of line.matchAll(/file:\/\/[^\s`"')\]]+/gi)) addRef(m[0], refLine);
    for (const m of line.matchAll(/https?:\/\/[^\s`"')\]]+/gi)) addRef(m[0], refLine);
    // 3) Quote-matched paths: allow spaces ONLY when starting like a real path
    //    (/, ~/, ./, ../, C:\), while keeping space-free relative names.
    for (const m of line.matchAll(/`((?:(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])[^`\r\n]+|[^`\r\n\s]+)\.(?:png|jpe?g|webp|gif|svg|mp4))`/gi)) addRef(m[1], refLine);
    for (const m of line.matchAll(/"((?:(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])[^"\r\n]+|[^"\r\n\s]+)\.(?:png|jpe?g|webp|gif|svg|mp4))"/gi)) addRef(m[1], refLine);
    for (const m of line.matchAll(/'((?:(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])[^'\r\n]+|[^'\r\n\s]+)\.(?:png|jpe?g|webp|gif|svg|mp4))'/gi)) addRef(m[1], refLine);
    // 4a) Bare Windows drive paths: C:\dir\img.png (or C:/dir/img.png)
    for (const m of line.matchAll(/[A-Za-z]:\\(?:[\w\-.() ]+(?:\\|\/))+[\w\-. ]+\.(?:png|jpe?g|webp|gif|svg|mp4)/gi)) addRef(m[0], refLine);
    // 4b) Bare absolute, ~/, or relative paths containing '/' (Unicode/CJK safe)
    for (const m of line.matchAll(/(?:^|[\s(,=])((?:\/|~\/|\.{1,2}\/|[^\s`"'()[\],=<>:]+\/)[^\s`"'()[\],=<>:]+\.(?:png|jpe?g|webp|gif|svg|mp4))/gi)) addRef(m[1], refLine);
  }

  function addRef(raw, atLine) {
    if (!raw || !IMAGE_EXT_RE.test(raw.replace(/[#?].*$/, ""))) return;
    const parsed = parseRawLinkTarget(raw, cwd);
    if (!parsed) return;
    const abs = expandHome(parsed, homeDir);
    if (isExcludedAgentImage(abs, { homeDir, appHomeDir })) return;
    const key = /^https?:\/\//i.test(abs) ? abs : (/^[A-Za-z]:\//.test(abs) ? abs : normalizePath(abs));
    if (seen.has(key)) return;
    seen.add(key);
    found.push({
      kind: /^https?:\/\//i.test(abs) ? "url" : "file",
      pathOrUrl: abs,
      raw,
      line: atLine,
    });
  }
  // Lines were iterated backwards, so `found` is already newest-first.
  return found;
}

function isOpenPathPrefix(text) {
  const t = text.replace(/\s+$/, "");
  // Only join a wrapped *filesystem path* that ends mid-segment (ends with '/'
  // or a partial filename). A complete URL already ends at its own line.
  if (/^https?:\/\//i.test(t) || /\.(?:png|jpe?g|webp|gif|svg|mp4)$/i.test(t)) return false;
  return /(?:file:\/\/|\/|~\/|(?:^|[\s(,=])[\w.-]+\/|[A-Za-z]:\\)/.test(t) && !/[\s>)"'`]$/.test(t);
}

/**
 * Parse a 4-column (<birth>\t<mtime>\t<size>\t<path>) or legacy 3-column
 * (<mtime>\t<size>\t<path>) tab-separated stat/find line.
 */
export function parseFindLine(line) {
  const parts = String(line || "").split("\t");
  if (parts.length >= 4 &&
      /^(?:-|\?|%W|-?\d+(?:\.\d+)?)$/.test(parts[0]) &&
      /^\d+(?:\.\d+)?$/.test(parts[1]) &&
      /^\d+$/.test(parts[2])) {
    const birth = /^-?\d+(?:\.\d+)?$/.test(parts[0]) ? Number(parts[0]) : 0;
    const mtime = Number(parts[1]);
    const bytes = Number(parts[2]);
    const path = parts.slice(3).join("\t");
    if (!Number.isFinite(mtime) || !Number.isFinite(bytes) || !path) return null;
    const mtimeSec = Math.floor(mtime);
    const createdAtSec = Number.isFinite(birth) && birth > 0 ? Math.floor(birth) : mtimeSec;
    return { createdAtSec, mtimeSec, bytes, path };
  }
  if (parts.length >= 3) {
    const mtime = Number(parts[0]);
    const bytes = Number(parts[1]);
    const path = parts.slice(2).join("\t");
    if (!Number.isFinite(mtime) || !Number.isFinite(bytes) || !path) return null;
    const mtimeSec = Math.floor(mtime);
    return { createdAtSec: mtimeSec, mtimeSec, bytes, path };
  }
  return null;
}

/** The prune group shared by every `find` branch (real argv primitives). */
const PRUNE_GROUP = [
  ...EXCLUDED_DIR_NAMES.flatMap((name, idx) => (idx === 0 ? ["-name", name] : ["-o", "-name", name])),
  ")", "-prune", "-o",
];
const NAME_GROUP = [
  "-iname", "*.png", "-o", "-iname", "*.jpg", "-o", "-iname", "*.jpeg", "-o",
  "-iname", "*.webp", "-o", "-iname", "*.gif", "-o", "-iname", "*.svg", "-o", "-iname", "*.mp4", ")",
];

/**
 * Build the POSIX `find` argv directly: NO `sh -c` at all, so parentheses /
 * quotes are real find primitives and never shell syntax. `-H` follows only
 * symlinked scan roots without descending into nested symlinks. The directory
 * is argv[1] (after `find -H`), passed verbatim — a directory named `$(touch …)`
 * is inert. `style` picks the metadata emitter:
 *   "gnu"        `-exec stat -c` (GNU/Linux: birth, mtime, size, path)
 *   "bsd-remote" `-exec stat -f` (macOS/BSD: birth, mtime, size, path)
 */
export function buildFindArgs(dir, maxDepth, days, style = "gnu") {
  const head = [
    "-H",
    String(dir),
    "-maxdepth", String(maxDepth),
    "(", ...PRUNE_GROUP,
    "-type", "f", "-mtime", `-${days}`,
    "(", ...NAME_GROUP,
  ];
  if (style === "bsd-remote") {
    // BSD/macOS find has no -printf and BSD stat uses %z (bytes) and %B (birth).
    return [...head, "-exec", "stat", "-f", "%B\t%m\t%z\t%N", "{}", "+"];
  }
  return [...head, "-exec", "stat", "-c", "%W\t%Y\t%s\t%n", "{}", "+"];
}

const PRINTF_REJECTION = /^\s*(?:[^:\n]*\/)?find:\s*(?:(?:unknown|invalid|illegal|unrecognized|unexpected|bad)\s+(?:predicate|primary|option)\s+(?:--\s*)?['"‘’`]?-printf['"‘’`]?|-printf:\s*(?:unknown|invalid|illegal|not supported|unsupported))/i;
const STAT_C_REJECTION = /^\s*(?:[^:\n]*\/)?stat:\s*(?:(?:illegal|invalid|unknown|unrecognized|bad)\s+option\b|(?:-c|['"‘’`]-c['"‘’`]):\s*(?:illegal|invalid|unknown|unrecognized|not supported|unsupported))|^\s*usage:\s+stat\b/i;

/**
 * True ONLY when the target rejects GNU `stat -c` or `-printf`.
 * A plain `No such file or directory`, permission error, or any path-level
 * failure must NOT trigger a BSD retry (#7).
 */
function statOptionUnsupported(res) {
  if (!res || res.code === 0) return false;
  const lines = String(res.stderr || "").split(/\r?\n/);
  for (const line of lines) {
    if (/no such file or directory|permission denied|input\/output error|not a directory/i.test(line)) continue;
    if (PRINTF_REJECTION.test(line) || STAT_C_REJECTION.test(line)) return true;
  }
  return false;
}

/**
 * Run one find scan, choosing the metadata emitter by target capability.
 * Remote: try GNU `-exec stat -c` first, and fall back to BSD `-exec stat -f`
 * only when the target rejects `-c` or `-printf`.
 * Local: fixed by platform (linux -> GNU, macos -> BSD).
 */
async function runFind(exec, dir, depth, days, { on, isRemote, platform }) {
  const opts = isRemote ? { on, timeout: 15000 } : { timeout: 15000 };
  if (!isRemote) {
    return exec("find", buildFindArgs(dir, depth, days, platform === "macos" ? "bsd-remote" : "gnu"), opts);
  }
  const gnu = await exec("find", buildFindArgs(dir, depth, days, "gnu"), opts);
  if (gnu.code === 0 || !statOptionUnsupported(gnu)) return gnu;
  return exec("find", buildFindArgs(dir, depth, days, "bsd-remote"), opts);
}

async function scanDirs(exec, dirs, { maxDepth, days, on = null, fs = null, homeDir, appHomeDir, scanHomeDir = null, platform = "linux", tmpDirs = null }) {
  const results = [];
  const isRemote = on != null;
  const appFold = appHomeDir ? foldPath(appHomeDir) : "";
  const homeFold = scanHomeDir != null && scanHomeDir !== "" ? foldPath(scanHomeDir) : "";
  for (const rawDir of dirs) {
    if (!rawDir) continue;
    const isWinDir = /^[A-Za-z]:[\\/]/.test(rawDir);
    if (isWinDir && isRemote) continue;
    const dir = isWinDir ? normalizeWindowsPath(rawDir) : normalizePath(rawDir);
    if (!dir || dir === "/" || /^[A-Za-z]:\/$/.test(dir) || dir.indexOf("\u0000") >= 0) continue;
    if (dir.indexOf(HOME_PLACEHOLDER) >= 0) continue;
    const dirFold = foldPath(dir);
    if (appFold && isSameOrInsideDir(dirFold, appFold, isWinDir)) continue;
    const isHomeRoot = Boolean(homeFold) && (isWinDir
      ? dirFold.toLowerCase() === homeFold.toLowerCase()
      : dirFold === homeFold);
    const depth = isHomeRoot ? 1 : maxDepth;
    if (isWinDir) {
      if (fs && typeof fs.exists === "function") {
        try { if (!(await fs.exists(rawDir))) continue; } catch (_) { /* probe failed: attempt scan */ }
      }
      const win = await scanDirsWindows(exec, [rawDir], { maxDepth: depth, days, homeDir, appHomeDir });
      for (const e of win) results.push(e);
      continue;
    }
    if (!isRemote && fs && typeof fs.exists === "function") {
      try { if (!(await fs.exists(dir))) continue; } catch (_) { /* probe failed: attempt scan */ }
    }
    try {
      const res = await runFind(exec, dir, depth, days, { on, isRemote, platform });
      if (res.code !== 0) continue;
      for (const line of res.stdout.split(/\r?\n/)) {
        const entry = parseFindLine(line);
        if (!entry || !IMAGE_EXT_RE.test(entry.path)) continue;
        if (isExcludedAgentImage(entry.path, { homeDir, appHomeDir })) continue;
        results.push(entry);
      }
    } catch (_) {
      // A missing dir or unsupported find is not fatal; skip to next source.
    }
  }
  if (!isRemote && platform === "macos" && Array.isArray(tmpDirs)) {
    for (const alt of tmpDirs) {
      const dir = normalizePath(alt);
      if (appFold && isSameOrInsideDir(foldPath(dir), appFold, false)) continue;
      if (fs && typeof fs.exists === "function") {
        try { if (!(await fs.exists(dir))) continue; } catch (_) { /* probe failed: attempt scan */ }
      }
      try {
        const res = await exec("find", buildFindArgs(dir, 2, days, "bsd-remote"), { timeout: 15000 });
        if (res.code !== 0) continue;
        for (const line of res.stdout.split(/\r?\n/)) {
          const entry = parseFindLine(line);
          if (!entry || !IMAGE_EXT_RE.test(entry.path)) continue;
          if (isExcludedAgentImage(entry.path, { homeDir, appHomeDir })) continue;
          results.push(entry);
        }
      } catch (_) { /* private tmp absent on this box: fine */ }
    }
  }
  return results;
}

/**
 * Local Windows scan: one `powershell.exe -NoProfile -NonInteractive` call per
 * directory, with the payload handed over as Base64 (no quoting games, UTF-8
 * safe). Output is one tab-separated line per hit: birth\tmtime\tsize\tpath.
 */
export function buildWindowsScanCommand(dirs, days, maxDepth) {
  const payload = utf8ToBase64(JSON.stringify({ dirs, days, depth: maxDepth }));
  const exList = EXCLUDED_DIR_NAMES.map((name) => `'${psQuote(name)}'`).join(",");
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    `$a=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(payload)}'));`,
    "$o=$null;",
    "try{$o=$a|ConvertFrom-Json}catch{$o=$null};",
    "if($null -eq $o){exit 0};",
    `$ex=@(${exList});`,
    "$ext=@('.png','.jpg','.jpeg','.webp','.gif','.svg','.mp4');",
    "$cut=(Get-Date).AddDays(-[double]$o.days);",
    "$max=[int]$o.depth;if($max -lt 1){exit 0};",
    "$roots=@($o.dirs)|ForEach-Object{ if($_ -eq '$env:TEMP' -and $env:TEMP){$env:TEMP}elseif($_ -like '\\$env:*'){''}else{$_} };",
    "$roots=$roots|Where-Object{$_};",
    "foreach($dir in $roots){",
    "  if(-not (Test-Path -LiteralPath $dir -PathType Container)){continue};",
    "  $bn=[IO.Path]::GetFileName($dir.TrimEnd('\\','/'));",
    "  if($bn -and ($ex -contains $bn.ToLower())){continue};",
    "  $q=New-Object Collections.Queue;",
    "  $q.Enqueue(@($dir,1));",
    "  while($q.Count -gt 0){",
    "    $cur=$q.Dequeue();$p=$cur[0];$lvl=[int]$cur[1];",
    "    try{",
    "      foreach($it in (Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue)){",
    "        if($null -eq $it){continue};",
    "        if($it.PSIsContainer){",
    "          if(($lvl -lt $max) -and ($ex -notcontains $it.Name.ToLower())){$q.Enqueue(@($it.FullName,($lvl+1)))};",
    "        }elseif(($ext -contains $it.Extension.ToLower()) -and ($it.LastWriteTime -ge $cut)){",
    "          '{0}\t{1}\t{2}\t{3}' -f [Math]::Floor(($it.CreationTimeUtc-[DateTime]'1970-01-01').TotalSeconds),[Math]::Floor(($it.LastWriteTimeUtc-[DateTime]'1970-01-01').TotalSeconds),$it.Length,$it.FullName",
    "        }",
    "      }",
    "    }catch{ }",
    "  }",
    "}",
  ].join("\n");
}

function buildWindowsStatCommand(paths) {
  const payload = utf8ToBase64(JSON.stringify(paths));
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    `$a=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(payload)}'));`,
    "$paths=@();try{$paths=$a|ConvertFrom-Json}catch{$paths=@()};",
    "foreach($p in $paths){",
    "  try{",
    "    $f=[IO.FileInfo]::new($p);",
    "    if($f.Exists -and $f.Length -gt 0){",
    "      '{0}\t{1}\t{2}\t{3}' -f [Math]::Floor(($f.CreationTimeUtc-[DateTime]'1970-01-01').TotalSeconds),[Math]::Floor(($f.LastWriteTimeUtc-[DateTime]'1970-01-01').TotalSeconds),$f.Length,$p",
    "    }",
    "  }catch{ }",
    "}",
  ].join("\n");
}

const BATCH_STAT_MACOS =
  'n=$#; while [ "$n" -gt 0 ]; do p=$1; shift; n=$((n - 1)); [ -f "$p" ] && [ -s "$p" ] && set -- "$@" "$p"; done; ' +
  '[ "$#" -gt 0 ] || exit 0; ' +
  'stat -f "%B\t%m\t%z\t%N" -- "$@" 2>/dev/null || true';

const BATCH_STAT_POSIX =
  'n=$#; while [ "$n" -gt 0 ]; do p=$1; shift; n=$((n - 1)); [ -f "$p" ] && [ -s "$p" ] && set -- "$@" "$p"; done; ' +
  '[ "$#" -gt 0 ] || exit 0; ' +
  'if stat -c "%Y" / >/dev/null 2>&1; then stat -c "%W\t%Y\t%s\t%n" -- "$@" 2>/dev/null || true; ' +
  'else stat -f "%B\t%m\t%z\t%N" -- "$@" 2>/dev/null || true; fi';

const BATCH_STAT_CHUNK = 64;

/**
 * Batch-stat candidate files in bounded chunks. Returns Map<path, meta|null> on
 * success, or null if the probe failed or exec is unavailable.
 */
export async function batchStatFiles(exec, paths, { on = null, platform = "linux" } = {}) {
  const list = (Array.isArray(paths) ? paths : []).filter(
    (p) => typeof p === "string" && p.length > 0 && !/[\r\n\0]/.test(p),
  );
  if (list.length === 0) return new Map();
  if (typeof exec !== "function") return null;
  const isRemote = on != null;
  const out = new Map();
  let anyOk = false;
  try {
    for (let off = 0; off < list.length; off += BATCH_STAT_CHUNK) {
      const chunk = list.slice(off, off + BATCH_STAT_CHUNK);
      const requestedSet = new Set(chunk);
      let res;
      if (!isRemote && platform === "windows") {
        res = await exec("powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", buildWindowsStatCommand(chunk)],
          { timeout: 10000 });
      } else {
        const script = !isRemote && platform === "macos" ? BATCH_STAT_MACOS : BATCH_STAT_POSIX;
        const opts = isRemote ? { on, timeout: 8000 } : { timeout: 8000 };
        res = await exec("sh", ["-c", script, "loupe-term-stat", ...chunk], opts);
      }
      if (!res || res.code !== 0) continue;
      anyOk = true;
      for (const line of String(res.stdout || "").split(/\r?\n/)) {
        if (!line) continue;
        const entry = parseFindLine(line);
        if (entry) {
          out.set(entry.path, {
            createdAtSec: entry.createdAtSec,
            mtimeSec: entry.mtimeSec,
            bytes: entry.bytes,
          });
        } else if (line.indexOf("\t") < 0 && requestedSet.has(line)) {
          // Legacy mock fallback echoing plain existing paths.
          out.set(line, null);
        }
      }
    }
    return anyOk ? out : null;
  } catch (_) {
    return null;
  }
}

async function scanDirsWindows(exec, dirs, { maxDepth, days, homeDir, appHomeDir }) {
  if (typeof exec !== "function") return [];
  try {
    const res = await exec("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", buildWindowsScanCommand(dirs, days, maxDepth)],
      { timeout: 20000 });
    if (!res || res.code !== 0) return [];
    const out = [];
    for (const line of String(res.stdout || "").split(/\r?\n/)) {
      const entry = parseFindLine(line);
      if (!entry || !IMAGE_EXT_RE.test(entry.path)) continue;
      if (isExcludedAgentImage(entry.path, { homeDir, appHomeDir })) continue;
      out.push(entry);
    }
    return out;
  } catch (_) { return []; }
}

/**
 * Discover recent images from the focused terminal and agent scan directories.
 * `deps`: { exec, hc, homeDir, appHomeDir, focusCtx, platform }
 * platform: "linux" (default) | "macos" | "windows" — only affects LOCAL scans.
 */
export async function discoverRecentImages({
  exec, hc, fs = null, homeDir = "", appHomeDir = "", focusCtx = {}, platform = "linux", termFirstSeen = null, scope = "all", liveTerminals = null,
} = {}) {
  const out = [];
  const seen = new Set();
  const byKey = new Map();
  const currentOnly = scope === "current";
  const smartOrder = scope === "smart";
  const { convToTerminal, terminalToConvs } = buildTerminalConvMap(liveTerminals);
  const focusTerm = focusCtx.terminal || null;
  const focusConvSet = focusTerm ? (terminalToConvs.get(focusTerm) || new Set()) : new Set();
  const termByAddr = new Map();
  if (Array.isArray(liveTerminals)) {
    for (const t of liveTerminals) {
      if (t?.address) termByAddr.set(t.address, t);
    }
  }
  const machine = focusCtx.machine ?? null;
  const isWindows = machine === null && platform === "windows";

  const dedupeKey = (m, p) => `${m ?? "local"}|${foldPath(p)}`;

  const cwdMap = new Map();
  if (machine === null && Array.isArray(liveTerminals)) {
    for (const t of liveTerminals) {
      if (!t || typeof t.address !== "string" || !t.address || t.machine != null) continue;
      if (t.state === "exited" || t.state === "finished" || t.state === "stopped") continue;
      if (typeof t.cwd !== "string" || !t.cwd) continue;
      const norm = foldPath(t.cwd);
      if (!norm || norm === "/" || /^[A-Za-z]:\/$/.test(norm)) continue;
      let list = cwdMap.get(norm);
      if (!list) { list = []; cwdMap.set(norm, list); }
      list.push(t);
    }
  }
  const matchUniqueCwdTerminal = (filePath) => {
    if (machine !== null || cwdMap.size === 0 || typeof filePath !== "string" || !filePath) return null;
    const folded = foldPath(filePath);
    let bestDir = null;
    let bestList = null;
    for (const [dir, list] of cwdMap) {
      if (folded === dir || folded.startsWith(dir + "/")) {
        if (!bestDir || dir.length > bestDir.length) {
          bestDir = dir;
          bestList = list;
        }
      }
    }
    if (!bestList || bestList.length !== 1) return null;
    const owner = bestList[0];
    return { terminal: owner.address, program: sanitizeProgram(owner.program) };
  };

  let remoteHomePromise = null;
  const getTargetHome = () => {
    if (!machine) return Promise.resolve(homeDir);
    if (!remoteHomePromise) remoteHomePromise = resolveHomeFor(exec, machine, null);
    return remoteHomePromise;
  };

  const add = (entry) => {
    if (!entry || !entry.pathOrUrl) return;
    const key = dedupeKey(entry.machine ?? null, entry.pathOrUrl);
    if (seen.has(key)) {
      const existing = byKey.get(key);
      if (existing) {
        if (entry.source === "terminal" && existing.source !== "terminal") {
          existing.source = "terminal";
        }
        if (entry.source === "terminal" || (entry.source === "agy" && entry.terminal)) {
          existing.weakOwner = false;
        }
        if (existing.weakOwner && entry.source === "hist" && (entry.terminal || entry.program)) {
          if (entry.terminal) existing.terminal = entry.terminal;
          if (entry.program) existing.program = entry.program;
          existing.weakOwner = false;
        }
        if (!existing.terminal && entry.terminal) existing.terminal = entry.terminal;
        if (!existing.raw && entry.raw) existing.raw = entry.raw;
        if (!existing.convId && entry.convId) existing.convId = entry.convId;
        if (!existing.program && entry.program) existing.program = entry.program;
        // Never overwrite real filesystem timestamps/size with synthetic TERM fallbacks.
        if (entry.hasRealStat && !existing.hasRealStat) {
          existing.hasRealStat = true;
          if (entry.createdAtSec) existing.createdAtSec = entry.createdAtSec;
          if (entry.mtimeSec) existing.mtimeSec = entry.mtimeSec;
          if (entry.bytes) existing.bytes = entry.bytes;
        } else {
          if (!existing.createdAtSec && entry.createdAtSec) existing.createdAtSec = entry.createdAtSec;
          if (!existing.mtimeSec && entry.mtimeSec) existing.mtimeSec = entry.mtimeSec;
          if (!existing.bytes && entry.bytes) existing.bytes = entry.bytes;
          // Cached URL has no filesystem mtime: adopt persisted firstCachedAt over volatile termFirstSeen.
          if (existing.kind === "url" && existing.source === "terminal" && entry.source === "hist" && entry.firstCachedAt) {
            const cachedSec = Math.floor(entry.firstCachedAt / 1000);
            if (cachedSec > 0) {
              existing.mtimeSec = cachedSec;
              if (!existing.createdAtSec) existing.createdAtSec = cachedSec;
            }
          }
        }
        // Carry cached preview metadata ONLY when history matches the SAME file
        // version (or URL / un-statted item); never graft stale v1 dimensions
        // and cacheFile onto an overwritten v2 file.
        const sameVersion =
          existing.kind === "url" ||
          !existing.hasRealStat ||
          (entry.mtimeSec > 0 && entry.bytes > 0 && existing.mtimeSec === entry.mtimeSec && existing.bytes === entry.bytes);
        if (sameVersion) {
          if (!existing.relPath && entry.relPath) {
            existing.relPath = entry.relPath;
            existing.cacheFile = entry.cacheFile;
          }
          if (!existing.width && entry.width) existing.width = entry.width;
          if (!existing.height && entry.height) existing.height = entry.height;
          if (!existing.format && entry.format) existing.format = entry.format;
          if (!existing.firstCachedAt && entry.firstCachedAt) existing.firstCachedAt = entry.firstCachedAt;
          if (!existing.lastAccessedAt && entry.lastAccessedAt) existing.lastAccessedAt = entry.lastAccessedAt;
        }
      }
      return;
    }
    seen.add(key);
    byKey.set(key, entry);
    out.push(entry);
  };

  // Source 1: focused terminal via `hc read <tid> --lines 150` + batch stat.
  const discoverTerm = async () => {
    const items = [];
    if (!focusCtx.terminal || typeof hc !== "function") return items;
    try {
      const res = await hc(["read", focusCtx.terminal, "--lines", "150"]);
      if (res.code !== 0 || !res.stdout) return items;
      const refsHome = await getTargetHome();
      const refs = extractTerminalImageRefs(res.stdout, {
        cwd: focusCtx.cwd, homeDir: refsHome ?? "", appHomeDir,
      });
      const focusProg = sanitizeProgram(termByAddr.get(focusCtx.terminal)?.program);
      const fileRefs = refs.filter((r) => r && r.kind !== "url" && r.pathOrUrl);
      let existingSet = null;
      let statMap = null;
      if (fileRefs.length > 0) {
        if (machine == null && fs && typeof fs.exists === "function") {
          existingSet = new Set();
          await Promise.all(fileRefs.map(async (r) => {
            try { if (await fs.exists(r.pathOrUrl)) existingSet.add(r.pathOrUrl); }
            catch (_) { /* treat unreadable as absent */ }
          }));
          const livePaths = [...existingSet];
          if (livePaths.length > 0) {
            statMap = await batchStatFiles(exec, livePaths, { on: null, platform });
          }
        } else if (machine == null) {
          statMap = await batchStatFiles(exec, fileRefs.map((r) => r.pathOrUrl), { on: null, platform });
        } else {
          statMap = await batchStatFiles(exec, fileRefs.map((r) => r.pathOrUrl), { on: machine, platform });
          if (statMap !== null) existingSet = new Set(statMap.keys());
        }
      }
      const lookupStat = (p) => {
        if (!statMap) return null;
        if (statMap.has(p)) return statMap.get(p);
        const folded = foldPath(p);
        for (const [k, v] of statMap) {
          if (foldPath(k) === folded) return v;
        }
        return null;
      };
      const nowSec = Math.floor(Date.now() / 1000);
      for (const ref of refs) {
        if (ref.kind !== "url" && existingSet && !existingSet.has(ref.pathOrUrl)) continue;
        const st = ref.kind !== "url" ? lookupStat(ref.pathOrUrl) : null;
        const convId = ref.kind !== "url" ? extractAgyConversationId(ref.pathOrUrl) : null;
        if (st && st.mtimeSec > 0) {
          items.push({
            ...ref,
            machine,
            source: "terminal",
            terminal: focusCtx.terminal || null,
            raw: ref.raw || null,
            convId,
            program: focusProg,
            createdAtSec: st.createdAtSec || st.mtimeSec,
            mtimeSec: st.mtimeSec,
            bytes: st.bytes || 0,
            hasRealStat: true,
          });
          continue;
        }
        const k = dedupeKey(machine, ref.pathOrUrl);
        let ts = nowSec;
        if (termFirstSeen && typeof termFirstSeen.get === "function") {
          if (termFirstSeen.has(k)) ts = termFirstSeen.get(k);
          else termFirstSeen.set(k, nowSec);
        }
        items.push({
          ...ref,
          machine,
          source: "terminal",
          terminal: focusCtx.terminal || null,
          raw: ref.raw || null,
          convId,
          program: focusProg,
          createdAtSec: ts,
          mtimeSec: ts,
          bytes: 0,
          hasRealStat: false,
        });
      }
    } catch (_) { /* terminal gone: skip */ }
    return items;
  };

  // Source 2: local Antigravity brain dirs (targeted to active convId when scope==="current").
  const discoverAgy = async () => {
    const home = homeDir || "";
    const brains = isWindows
      ? [
          `${home}\\AppData\\Roaming\\antigravity-cli\\brain`,
          `${home}\\AppData\\Roaming\\agy-cli\\brain`,
        ]
      : [
          `${home}/.gemini/antigravity-cli/brain`,
          `${home}/.agy-pro-home/.gemini/antigravity-cli/brain`,
          `${home}/.agy-pro-jp-home/.gemini/antigravity-cli/brain`,
        ].filter((p) => p.length > 6);
    if (currentOnly) {
      if (!focusTerm || focusConvSet.size === 0) return [];
      const sep = isWindows ? "\\" : "/";
      const convDirs = [];
      for (const b of brains) {
        for (const cid of focusConvSet) {
          if (!cid || cid.includes("/") || cid.includes("\\") || cid.includes("..") || !SAFE_CONV_ID_RE.test(cid)) continue;
          convDirs.push(`${b}${sep}${cid}`);
        }
      }
      if (convDirs.length === 0) return [];
      const localDirs = await scanDirs(exec, convDirs, { maxDepth: 2, days: 30, fs, homeDir, appHomeDir, platform });
      const focusProg = sanitizeProgram(termByAddr.get(focusTerm)?.program);
      return localDirs.map((e) => ({
        ...e,
        kind: "file",
        pathOrUrl: e.path,
        machine: null,
        source: "agy",
        terminal: focusTerm,
        convId: extractAgyConversationId(e.path),
        program: focusProg,
        hasRealStat: true,
      }));
    }
    const localDirs = await scanDirs(exec, brains, { maxDepth: 3, days: 14, fs, homeDir, appHomeDir, platform });
    return localDirs.map((e) => {
      const convId = extractAgyConversationId(e.path);
      const tid = convId ? (convToTerminal.get(convId) || null) : null;
      const prog = tid ? sanitizeProgram(termByAddr.get(tid)?.program) : null;
      return {
        ...e,
        kind: "file",
        pathOrUrl: e.path,
        machine: null,
        source: "agy",
        terminal: tid,
        convId,
        program: prog,
        hasRealStat: true,
      };
    });
  };

  // Source 3: focused workspace (cwd, last 7 days; skipped in current-conversation scope).
  const discoverCwd = async () => {
    if (currentOnly) return [];
    const cwd = focusCtx.cwd
      ? (/^[A-Za-z]:[\\/]/.test(focusCtx.cwd) ? normalizeWindowsPath(focusCtx.cwd) : normalizePath(focusCtx.cwd))
      : null;
    const cwdIsRootish = cwd && (cwd === "/" || /^([A-Za-z]:\/)?$/.test(cwd));
    if (!cwd || cwdIsRootish || cwd === "/tmp") return [];
    const remoteHome = await getTargetHome();
    const cwdDirs = await scanDirs(exec, [cwd], {
      maxDepth: 3, days: 7, on: machine, fs, homeDir, appHomeDir,
      scanHomeDir: remoteHome, platform, tmpDirs: [],
    });
    return cwdDirs.map((e) => {
      const owner = machine === null ? matchUniqueCwdTerminal(e.path) : null;
      return {
        ...e,
        kind: "file",
        pathOrUrl: e.path,
        machine,
        source: "cwd",
        terminal: owner?.terminal || null,
        program: sanitizeProgram(owner?.program),
        weakOwner: Boolean(owner),
        hasRealStat: true,
      };
    });
  };

  // Source 4: Loupe viewing history from data/loupe/index.json.
  const discoverHist = async () => {
    const items = [];
    if (currentOnly && !focusTerm) return items;
    if (!fs || typeof fs.readFile !== "function" || !appHomeDir) return items;
    try {
      const cacheDir = cacheDirOf(appHomeDir);
      const idxPath = `${cacheDir}/index.json`;
      const raw = await fs.readFile(idxPath, "utf8");
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
      let cacheNames = null;
      if (typeof fs.readdir === "function") {
        try { cacheNames = new Set(await fs.readdir(cacheDir)); } catch (_) { cacheNames = null; }
      }
      const probeExists = async (p) => {
        if (typeof fs.exists !== "function") return true;
        try { return !!(await fs.exists(p)); } catch (_) { return false; }
      };
      const sortedEntries = entries
        .filter((e) => e && e.previewOnly !== true && typeof e.original === "string" && e.original && isGeneratedCacheName(e.cacheFile))
        .sort((a, b) => (
          ((Number(b?.mtimeSec) || 0) - (Number(a?.mtimeSec) || 0)) ||
          ((Number(b?.lastAccessedAt) || 0) - (Number(a?.lastAccessedAt) || 0))
        ));
      const histSeen = new Set();
      for (const e of sortedEntries) {
        const isUrl = /^https?:\/\//i.test(e.original);
        if (!isUrl && isExcludedAgentImage(e.original, { homeDir, appHomeDir })) continue;
        const convId = !isUrl ? extractAgyConversationId(e.original) : null;
        const itemTerm = (typeof e.terminal === "string" && e.terminal)
          ? e.terminal
          : (convId ? (convToTerminal.get(convId) || null) : null);
        if (currentOnly && !(itemTerm === focusTerm || (convId && focusConvSet.has(convId)))) continue;
        const hKey = dedupeKey(e.machine ?? null, e.original);
        if (histSeen.has(hKey)) continue;
        const hasCache = cacheNames ? cacheNames.has(e.cacheFile) : await probeExists(`${cacheDir}/${e.cacheFile}`);
        const rescue = !hasCache && !isUrl && !e.machine ? await probeExists(e.original) : false;
        if (!hasCache && !rescue) continue;
        histSeen.add(hKey);
        const firstCachedAt = Number(e.firstCachedAt) > 0 ? Number(e.firstCachedAt) : 0;
        const lastAccessedAt = Number(e.lastAccessedAt) > 0 ? Number(e.lastAccessedAt) : 0;
        const rawMtime = Number(e.mtimeSec) > 0 ? Math.floor(Number(e.mtimeSec)) : 0;
        const rawCreated = Number(e.createdAtSec) > 0 ? Math.floor(Number(e.createdAtSec)) : 0;
        const mtimeSec = rawMtime || rawCreated ||
          (firstCachedAt > 0 ? Math.floor(firstCachedAt / 1000) : 0) ||
          (lastAccessedAt > 0 ? Math.floor(lastAccessedAt / 1000) : 0);
        const createdAtSec = rawCreated || mtimeSec;
        const storedProg = sanitizeProgram(e.program);
        const liveProg = itemTerm ? sanitizeProgram(termByAddr.get(itemTerm)?.program) : null;
        const item = {
          kind: isUrl ? "url" : "file",
          pathOrUrl: e.original,
          machine: e.machine ?? null,
          source: "hist",
          createdAtSec,
          mtimeSec,
          firstCachedAt: firstCachedAt || lastAccessedAt || 0,
          lastAccessedAt,
          bytes: Number(e.bytes) || 0,
          width: Number(e.width) || 0,
          height: Number(e.height) || 0,
          format: typeof e.format === "string" ? e.format : "",
          ...(e.monochrome ? { monochrome: true } : {}),
          terminal: itemTerm,
          convId,
          program: liveProg || storedProg || null,
          raw: typeof e.raw === "string" && e.raw ? e.raw : null,
          hasRealStat: rawMtime > 0 || rawCreated > 0,
        };
        if (hasCache) {
          item.cacheFile = e.cacheFile;
          item.relPath = `data/loupe/${e.cacheFile}`;
        }
        items.push(item);
      }
    } catch (_) { /* missing or unreadable index: skip */ }
    return items;
  };

  const [termList, agyList, cwdList, histList] = await Promise.all([
    discoverTerm(),
    discoverAgy(),
    discoverCwd(),
    discoverHist(),
  ]);
  for (const list of [termList, agyList, cwdList, histList]) {
    for (const item of list) add(item);
  }

  for (const item of out) {
    if (!focusTerm) {
      item.sessionTier = 0;
    } else if (
      item.source === "terminal" ||
      (item.terminal === focusTerm && item.weakOwner !== true) ||
      (item.convId && focusConvSet.has(item.convId))
    ) {
      item.sessionTier = 2;
    } else if (item.terminal === focusTerm && item.weakOwner === true) {
      item.sessionTier = 1;
    } else {
      item.sessionTier = 0;
    }
  }

  if (smartOrder) {
    out.sort((a, b) =>
      ((b.sessionTier || 0) - (a.sessionTier || 0)) ||
      ((b.mtimeSec || b.createdAtSec || 0) - (a.mtimeSec || a.createdAtSec || 0))
    );
  } else {
    out.sort((a, b) => ((b.mtimeSec || b.createdAtSec || 0) - (a.mtimeSec || a.createdAtSec || 0)));
  }
  return out.slice(0, 40);
}
