// Unified safe image cache: local files, remote files (chunked base64), and
// HTTP(S) URLs. Everything lands under ${appHome()}/data/loupe/ .
//
// ZERO Node.js RUNTIME DEPENDENCY: the desktop client (macOS/Windows/Linux)
// typically has no `node` installed, so this module NEVER calls `node -e`.
// All index mutations (commit / delete / clear / LRU evict) run as pure
// QuickJS code through an in-memory serial queue keyed by appHome, publishing
// index.json via same-dir temp file + atomic replace with `finally` cleanup.
// Destructive steps remove index entries ONLY after `unlink` succeeds, and
// every filename passes the generated-name whitelist (no traversal, no user
// files, no index.json). Pure QuickJS ESM: no Buffer/URL/atob/btoa/timers/node:*.
import { parseImageMeta, base64ToBytes, fnv1a64Hex, fnv1a64Bytes } from "./image-meta.js";

export const MAX_LOCAL_BYTES = 25 * 1024 * 1024;
export const MAX_REMOTE_BYTES = 20 * 1024 * 1024;
export const CHUNK_BYTES = 4 * 1024 * 1024;
/** Default wall-clock budget for a cache mutation when none is supplied. */
export const CACHE_BUDGET_MS = 30000;
export const MAX_CACHE_FILES = 60;
export const MAX_CACHE_TOTAL_BYTES = 100 * 1024 * 1024;
/** A temp younger than this may belong to a live transfer, so it is never reaped. */
export const TMP_GRACE_MS = 5 * 60 * 1000;
export const ALLOWED_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg"]);

export function cacheDirOf(appHomeDir) {
  return `${String(appHomeDir).replace(/\/+$/, "")}/data/loupe`;
}
export function indexPathOf(appHomeDir) {
  return `${cacheDirOf(appHomeDir)}/index.json`;
}

/**
 * The one whitelist shared by eviction, clearing and single deletion.
 * A generated name is `<hex12>-<safeStem>.<ext>` and a direct child: no
 * separators, no `..`, no hidden files, never `index.json`.
 */
export function isGeneratedCacheName(name) {
  if (typeof name !== "string" || !name || name === "index.json" || name.charAt(0) === ".") return false;
  if (/[/\\]|\.\./.test(name)) return false;
  // sanitizeStem() may legitimately produce a leading '_' or '-' (e.g. from
  // `_plot.png` or a CJK filename); the only hard rule is a non-empty stem.
  return /^[0-9a-f]{12}-[A-Za-z0-9_-][A-Za-z0-9._-]{0,39}\.(?:png|jpg|jpeg|webp|gif|svg)$/.test(name);
}

/** Sanitize a filename stem: decode, strip query/hash, whitelist chars, no traversal. */
export function sanitizeStem(rawName) {
  let s = String(rawName ?? "");
  const cut = s.search(/[?#]/);
  if (cut >= 0) s = s.slice(0, cut);
  // Safe percent-decode of ASCII sequences (fallback: keep as-is).
  if (s.indexOf("%") >= 0) {
    try {
      let d = "";
      for (let i = 0; i < s.length; i++) {
        if (s.charAt(i) === "%" && /^[0-9a-fA-F]{2}$/.test(s.substr(i + 1, 2))) {
          const code = parseInt(s.substr(i + 1, 2), 16);
          d += code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : "_";
          i += 2;
        } else d += s.charAt(i);
      }
      s = d;
    } catch (_) { /* keep original */ }
  }
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 40);
  return s || "image";
}

export function extOf(pathOrUrl) {
  const clean = String(pathOrUrl).replace(/[?#].*$/, "");
  const m = clean.match(/\.([A-Za-z0-9]+)$/);
  const ext = m ? m[1].toLowerCase() : "";
  return ALLOWED_EXT.has(ext) ? ext : "png";
}

/** Build a versioned, traversal-safe cache filename. `contentVersion` overrides mtime:size. */
export function makeCacheFileName({ kind, machine, pathOrUrl, mtimeSec = 0, size = 0, contentVersion = null }) {
  const canonicalSource = String(pathOrUrl);
  const version = contentVersion != null ? String(contentVersion) : `${mtimeSec}:${size}`;
  const hash12 = fnv1a64Hex(`${kind}|${machine ?? "local"}|${canonicalSource}|${version}`).slice(0, 12);
  const stem = sanitizeStem(canonicalSource);
  const ext = extOf(canonicalSource);
  const name = `${hash12}-${stem}.${ext}`;
  if (!isGeneratedCacheName(name)) throw new Error("unsafe cache filename");
  return name;
}

async function ensureCacheDir(fs, appHomeDir) {
  // Parent dir MUST exist before any index access. Distinguish EEXIST (fine)
  // from any other error (a missing/unwritable parent) so we fail fast instead
  // of spinning until the deadline.
  try { await fs.mkdir(cacheDirOf(appHomeDir), { recursive: true }); }
  catch (e) {
    if (!(e && (e.code === "EEXIST" || /EEXIST|already exists/.test(String(e.message))))) throw e;
  }
}

/** Remaining wall-clock budget. ALL checks use `<= 0` for a spent deadline. */
function remainingMs(deadlineMs) {
  return deadlineMs == null ? Infinity : deadlineMs - Date.now();
}
/** Absolute deadline for an operation that has no caller-supplied budget. */
function defaultDeadline() { return Date.now() + CACHE_BUDGET_MS; }

/** exec timeout derived from the shared deadline; throws once it is spent. */
function timeoutFor(deadlineMs, capMs) {
  const left = Math.floor(remainingMs(deadlineMs));
  if (left <= 0) throw new Error("image transfer budget exhausted");
  return Math.max(1, Math.min(capMs, left));
}
/** True once the shared deadline is spent (uses the SAME <= 0 rule everywhere). */
function budgetSpent(deadlineMs) {
  return remainingMs(deadlineMs) <= 0;
}

/**
 * Allocate a genuinely private temp file via the host kernel (mktemp uses
 * O_CREAT|O_EXCL). No two concurrent transfers — even in the same millisecond
 * and from the same source — can ever share this path. Only ever used on
 * POSIX hosts; the Windows path uses a GUID private temp instead.
 */
async function allocTmp(exec, cacheDir, deadlineMs) {
  const r = await exec("mktemp", ["--", `${cacheDir}/.tmp-loupe-XXXXXXXXXXXX`],
    { timeout: timeoutFor(deadlineMs, 5000) });
  if (!r || r.code !== 0 || !r.stdout || !String(r.stdout).trim()) {
    throw new Error("could not allocate a private image temp file");
  }
  return String(r.stdout).trim().split(/\r?\n/)[0];
}

/* ------------------------------------------------------------------ */
/* In-memory serial index queue (NO node, NO flock — QuickJS only)     */
/* ------------------------------------------------------------------ */

/**
 * One task queue PER appHome directory, shared by every module instance in
 * this QuickJS realm. Each transaction reads index.json fresh, mutates, and
 * writes back through a same-dir temp file + atomic replace; `finally` removes
 * the temp file if the replace never happened. Destructive steps (unlink) run
 * inside the queue and only drop their index entry AFTER the unlink succeeds,
 * so a failed unlink leaves the entry (and its byte accounting) intact.
 */
const QUEUES = new Map(); // appHomeDir -> { tail: Promise, seq: number }
let TX_SEQ = 0;

function tmpIndexName(seq) {
  return `tmp-loupe-idx-${seq}-${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0")}`;
}

/**
 * Run one index mutation serially per appHome. `tx(fs, ctx)` receives
 * { dir, indexPath, save(), deadlineMs, spent() } and returns a result.
 * The queue never wedges: a throwing tx rejects only its own caller and the
 * tail is always reset.
 */
function serialTx(deps, tx, deadlineMs) {
  const key = String(deps.appHomeDir);
  const fs = deps.fs;
  let q = QUEUES.get(key);
  if (!q) { q = { tail: Promise.resolve(null) }; QUEUES.set(key, q); }
  const seq = ++TX_SEQ;
  const indexPath = `${cacheDirOf(key)}/index.json`;
  const tmpPath = `${cacheDirOf(key)}/${tmpIndexName(seq)}`;
  const run = async () => {
    if (budgetSpent(deadlineMs)) throw new Error("image transfer budget exhausted");
    const ctx = {
      dir: cacheDirOf(key),
      indexPath,
      tmpPath,
      deadlineMs,
      spent: () => remainingMs(deadlineMs) <= 0,
      save: async (index) => {
        // Same-dir temp + atomic replace; the finally below reaps the temp
        // when the replace never happened.
        await fs.writeFile(tmpPath, JSON.stringify(index));
        await fs.rename(tmpPath, indexPath);
      },
    };
    let renamed = false;
    try {
      return await tx(fs, ctx, () => { renamed = true; });
    } finally {
      if (!renamed) {
        // A save that never renamed, or an error mid-way: reap the temp so no
        // `tmp-loupe-idx-*` orphan lives.
        try { await fs.unlink(tmpPath); } catch (_) { /* absent: fine */ }
      }
    }
  };
  // Serialize: this task only starts after the previous one settles, no matter
  // whether the previous one rejected.
  const prev = q.tail;
  const next = prev.then(run, run);
  q.tail = next.catch(() => {});
  return next;
}

/** Read index.json from disk, tolerating absent/corrupt files. */
async function readIndex(fs, indexPath) {
  let raw;
  try { raw = await fs.readFile(indexPath, "utf8"); } catch (_) { return { entries: [] }; }
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === "object" && Array.isArray(o.entries)) {
      o.entries = o.entries.filter((e) => e && isGeneratedCacheName(e.cacheFile));
      return o;
    }
  } catch (_) { /* corrupt: start empty */ }
  return { entries: [] };
}

/** LRU eviction, deadline-aware. Only successful unlinks decrement the quota. */
async function evictLocked(fs, ctx, index, protect) {
  let count = index.entries.length;
  let total = index.entries.reduce((s, e) => s + (e.bytes || 0), 0);
  const protectedSet = new Set(protect);
  const cands = index.entries
    .filter((e) => !protectedSet.has(e.cacheFile))
    .sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));
  for (const e of cands) {
    if (count <= MAX_CACHE_FILES && total <= MAX_CACHE_TOTAL_BYTES) break;
    if (ctx.spent()) break;
    try { await fs.unlink(`${ctx.dir}/${e.cacheFile}`); } catch (_) { continue; }
    total -= e.bytes || 0;
    count--;
    const j = index.entries.findIndex((x) => x.cacheFile === e.cacheFile);
    if (j >= 0) index.entries.splice(j, 1);
    await ctx.save(index);
  }
}

/**
 * Commit a staged copy: move (or drop) the private tmp into its final name,
 * then merge the record into index.json, then LRU-evict. The whole thing runs
 * inside the per-appHome serial queue. `staged.tmp === null` is the cache-hit
 * path: the formal copy must still exist at commit time (else HIT_VANISHED and
 * the caller re-stages).
 */
async function commitIndex(deps, staged, target, deadlineMs) {
  const { fs } = deps;
  const meta = staged.meta;
  const name = staged.cacheFile;
  const rec = {
    cacheFile: name,
    bytes: meta.bytes || 0,
    format: meta.format || "png",
    width: meta.width || 0,
    height: meta.height || 0,
    original: String(target.pathOrUrl ?? ""),
    machine: target.machine ?? null,
    label: target.label ?? null,
    lastAccessedAt: Date.now(),
  };
  // Remote small/chunk path: bytes already in RAM. Materialize them into a
  // private tmp under cacheDir BEFORE the queue, so publish is one shape.
  if (!staged.tmp && staged.bytes) {
    const dir = cacheDirOf(deps.appHomeDir);
    const tmpPath = `${dir}/${windowsTmpName()}`;
    await fs.writeFile(tmpPath, staged.bytes);
    staged = { ...staged, tmp: tmpPath };
  }
  return await serialTx(deps, async (fs2, ctx, markRenamed) => {
    if (ctx.spent()) throw new Error("image transfer budget exhausted");
    const dir = ctx.dir;
    let destExisted = true;
    try { await fs2.stat(`${dir}/${name}`); } catch (_) { destExisted = false; }
    if (staged.tmp) {
      if (destExisted) {
        // A copy already lives under this key; drop our private duplicate.
        try { await fs2.unlink(staged.tmp); } catch (_) { /* already gone */ }
      } else {
        // Tight deadline check IMMEDIATELY before the destructive rename.
        if (ctx.spent()) throw new Error("image transfer budget exhausted");
        try { await fs2.rename(staged.tmp, `${dir}/${name}`); }
        catch (e) {
          try { await fs2.unlink(staged.tmp); } catch (_) { /* best effort */ }
          throw new Error("publish rename failed: " + (e && e.message ? e.message : String(e)));
        }
      }
    } else if (!destExisted) {
      const e = new Error("cache hit vanished before commit");
      e.code = "HIT_VANISHED";
      throw e;
    }
    const index = await readIndex(fs2, ctx.indexPath);
    const i = index.entries.findIndex((e2) => e2.cacheFile === name);
    if (i >= 0) Object.assign(index.entries[i], rec);
    else index.entries.push(rec);
    try {
      await ctx.save(index);
      markRenamed(); // the tx's own tmp was consumed by the atomic replace
    } catch (e) {
      // First index save failed AFTER a NEW publish: undo our copy in-queue so
      // no unaccounted orphan is left behind.
      if (!destExisted && staged.tmp) {
        try { await fs2.unlink(`${dir}/${name}`); } catch (_) { /* best effort */ }
      }
      throw new Error("index commit failed: " + (e && e.message ? e.message : String(e)));
    }
    await evictLocked(fs2, ctx, index, [name]);
    return { cacheFile: name, meta };
  }, deadlineMs);
}

/* ------------------------------------------------------------------ */
/* Image validation + stat helpers                                     */
/* ------------------------------------------------------------------ */

/**
 * Validate a real image header and return metadata. The full byte array is
 * handed to parseImageMeta so a JPEG with a >32 KiB EXIF/ICC prefix can still
 * reach its SOF marker; every format parser keeps its own boundary checks.
 */
async function validateImage(fs, absPath, withHash = false) {
  const bytes = await fs.readFile(absPath);
  const meta = parseImageMeta(bytes);
  if (!meta) throw new Error("not a supported image (invalid header)");
  return { ...meta, bytes: bytes.length, hash: withHash ? fnv1a64Bytes(bytes) : null };
}

function statLine(stdout) {
  const line = (stdout || "").trim().split(/\r?\n/)[0];
  if (!line) return null;
  const parts = line.split("\t");
  if (parts.length < 2) return null;
  const mtimeSec = Number(parts[0]);
  const size = Number(parts[1]);
  if (!Number.isFinite(mtimeSec) || !Number.isFinite(size)) return null;
  return { mtimeSec: Math.floor(mtimeSec), size };
}

// Probe: file exists/readable, non-empty, within the limit; mtime and size out.
// `stat -c %Y` (GNU) with a BSD/macOS `stat -f %m` fallback covers both worlds.
const STAT_SCRIPT =
  'src=$1; [ -f "$src" ] && [ -r "$src" ] || exit 2; ' +
  'sz=$(wc -c < "$src" | tr -d " "); [ "$sz" -gt 0 ] || exit 3; [ "$sz" -le "$2" ] || exit 4; ' +
  'mt=$(date -r "$src" +%s 2>/dev/null || stat -c %Y "$src" 2>/dev/null || stat -f %m "$src" 2>/dev/null || echo 0); ' +
  'printf "%s\\t%s\\n" "$mt" "$sz"';

// Bounded copy: never read more than MAX+1 bytes even if the source grows
// after the stat probe. We check the staged length BEFORE loading it into RAM.
const COPY_LIMIT_SCRIPT =
  'head -c "$(( $3 + 1 ))" < "$1" > "$2" || exit 5; ' +
  'sz=$(wc -c < "$2" | tr -d " "); [ "$sz" -le "$3" ] || exit 4; printf "%s\\n" "$sz"';

const STAT_ONLY_SCRIPT =
  'sz=$(wc -c < "$1" | tr -d " "); ' +
  'mt=$(date -r "$1" +%s 2>/dev/null || stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0); ' +
  'printf "%s\\t%s\\n" "$mt" "$sz"';

const DD_SCRIPT = 'dd if="$1" bs=4194304 skip="$2" count=1 2>/dev/null | base64 | tr -d "\\r\\n"';

const REMOTE_PROBE_SMALL =
  'src=$1; [ -f "$src" ] || exit 2; sz=$(wc -c < "$src" | tr -d " "); ' +
  '[ "$sz" -gt 0 ] || exit 3; [ "$sz" -le "$2" ] || exit 4; ' +
  'mt=$(date -r "$src" +%s 2>/dev/null || stat -c %Y "$src" 2>/dev/null || stat -f %m "$src" 2>/dev/null || echo 0); ' +
  'printf "%s\\t%s\\n" "$mt" "$sz"; head -c "$2" "$src" | base64 | tr -d "\\r\\n"';

/**
 * Stage a local POSIX file into a `.tmp-loupe-*` file (no lock; the serial
 * queue only covers index mutations). Every step is inside try/finally so the
 * private tmp never survives a failure.
 */
async function stageLocal(target, deps, cacheDir, deadlineMs, platform) {
  const { exec, fs } = deps;
  const src = target.pathOrUrl;
  if (platform === "windows") return stageLocalWindows(target, deps, cacheDir, deadlineMs);
  const probe = await exec("sh", ["-c", STAT_SCRIPT, "loupe-stat", src, String(MAX_LOCAL_BYTES)],
    { timeout: timeoutFor(deadlineMs, 15000) });
  if (probe.code !== 0) {
    if (probe.code === 4) throw new Error("local image exceeds 25 MiB limit");
    throw new Error("local image not found or unreadable");
  }
  const info = statLine(probe.stdout);
  if (!info) throw new Error("could not stat local image");
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
  const dest = `${cacheDir}/${cacheFile}`;
  try { await fs.stat(dest); return { cacheFile, info, meta: await validateImage(fs, dest), tmp: null }; }
  catch (_) { /* not cached yet */ }
  // Private temp allocated by the host kernel; no same-millisecond collision.
  const tmp = await allocTmp(exec, cacheDir, deadlineMs);
  try {
    const copied = await exec("sh", ["-c", COPY_LIMIT_SCRIPT, "loupe-copy", src, tmp, String(MAX_LOCAL_BYTES)],
      { timeout: timeoutFor(deadlineMs, 20000) });
    if (copied.code === 4) throw new Error("local image exceeds 25 MiB limit");
    if (copied.code !== 0) throw new Error("local copy failed");
    const stagedSize = Number((copied.stdout || "").trim().split(/\r?\n/)[0]);
    if (!Number.isFinite(stagedSize) || stagedSize <= 0 || stagedSize > MAX_LOCAL_BYTES) {
      throw new Error("local image exceeds 25 MiB limit");
    }
    const meta = await validateImage(fs, tmp);
    if (meta.bytes !== stagedSize) throw new Error("local copy length mismatch");
    return { cacheFile, info, meta, tmp };
  } catch (e) {
    await exec("rm", ["-f", "--", tmp], { timeout: 5000 }).catch(() => {});
    throw e;
  }
}

function isTmpName(name) {
  return /^\.tmp-loupe-[A-Za-z0-9_-]{1,64}$/.test(name);
}

/**
 * Windows local staging: powershell.exe -NoProfile -NonInteractive -Command,
 * all values handed over Base64, copy is size-limited, private temp via GUID.
 * Output line: stagedSize (or a `ERR:<code>` marker).
 */
function buildWindowsStageCommand(srcB64, tmpName, maxBytes) {
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    // src: Base64 (may contain any character). tmpName: plain, generated by
    // windowsTmpName() and restricted to [A-Za-z0-9._-], so it is embedded
    // directly instead of being base64-decoded into garbage.
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(srcB64)}'));`,
    `$t='${psQuote(tmpName)}';`,
    `$max=${maxBytes};`,
    "try{",
    "  $f=[IO.FileInfo]::new($p);",
    "  if(-not $f.Exists){ 'ERR:2'; exit 0 }",
    "  if($f.Length -eq 0){ 'ERR:3'; exit 0 }",
    "  if($f.Length -gt $max){ 'ERR:4'; exit 0 }",
    "  $in=[IO.File]::OpenRead($f);",
    "  try{ $out=[IO.File]::Create($t);",
    "    try{ $buf=New-Object byte[] 65536; $total=0;",
    "      while($true){ $n=$in.Read($buf,0,65536); if($n -le 0){break}; $total+=$n;",
    "        if($total -gt $max){ 'ERR:4'; exit 0 }",
    "        $out.Write($buf,0,$n); }",
    "    } finally { $out.Dispose() } }",
    "  finally{ $in.Dispose() }",
    "  ([IO.FileInfo]::new($t)).Length",
    "}catch{ 'ERR:5' }",
  ].join("\n");
}

function psQuote(s) {
  // Escape only: callers wrap the result in single quotes themselves.
  return String(s).replace(/'/g, "''");
}

/** GUID-shaped private temp name for the Windows host (no separators). */
function windowsTmpName() {
  return `.tmp-loupe-${Date.now().toString(16)}-${Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0")}`;
}

/** PowerShell script: create $cacheDir\<name> exclusively; exit 0 on success. */
function buildWindowsAllocTmpCommand(tmpName, cacheDir) {
  const dirB64 = utf8ToBase64(cacheDir);
  return [
    // tmpName is generated and ASCII-safe; the cache dir crosses as Base64.
    `$t='${psQuote(tmpName)}';`,
    `$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(dirB64)}'));`,
    "try{ [IO.File]::Open((Join-Path $d $t),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write).Dispose(); 'OK' }",
    "catch{ 'ERR'; exit 1 }",
  ].join("\n");
}

async function stageLocalWindows(target, deps, cacheDir, deadlineMs) {
  const { exec, fs } = deps;
  const src = target.pathOrUrl;
  // One PowerShell round-trip: stat, limit check and bounded copy together,
  // so limit errors stay distinguishable (ERR:2..ERR:5) from a success.
  const tmpName = windowsTmpName();
  const tmpPath = `${cacheDir}/${tmpName}`;
  // Exclusive private temp creation (CreateNew throws when it already exists).
  const created = await exec("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", buildWindowsAllocTmpCommand(tmpName, cacheDir)],
    { timeout: timeoutFor(deadlineMs, 5000) });
  if (!created || created.code !== 0) throw new Error("could not allocate a private image temp file");
  const res = await exec("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", buildWindowsStageCommand(utf8ToBase64(src), tmpName, MAX_LOCAL_BYTES)],
    { timeout: timeoutFor(deadlineMs, 20000) });
  if (!res || res.code !== 0) throw new Error("local copy failed");
  const out = String(res.stdout || "").trim();
  if (out === "ERR:2") throw new Error("local image not found or unreadable");
  if (out === "ERR:3") throw new Error("local image not found or unreadable");
  if (out === "ERR:4") throw new Error("local image exceeds 25 MiB limit");
  if (out.startsWith("ERR:")) throw new Error("local copy failed");
  const stagedSize = Number(out.split(/\r?\n/)[0]);
  if (!Number.isFinite(stagedSize) || stagedSize <= 0 || stagedSize > MAX_LOCAL_BYTES) {
    throw new Error("local image exceeds 25 MiB limit");
  }
  // Whitelist guard: the temp path must be a direct child of cacheDir.
  if (!isTmpName(tmpName)) {
    try { await fs.unlink(tmpPath); } catch (_) { /* best effort */ }
    throw new Error("unsafe temp path");
  }
  try {
    const meta = await validateImage(fs, tmpPath);
    if (meta.bytes !== stagedSize) throw new Error("local copy length mismatch");
    // The info line for cache keying comes from the staged bytes' source mtime.
    return { cacheFile: makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: Math.floor(Date.now() / 1000), size: stagedSize }), info: null, meta, tmp: tmpPath };
  } catch (e) {
    try { await fs.unlink(tmpPath); } catch (_) { /* best effort */ }
    throw e;
  }
}

/** Pure QuickJS base64 (needed by the Windows staging path too). */
function utf8ToBase64(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) { bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)); }
    else if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const lo = str.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else { bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)); }
    } else { bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)); }
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | ((b1 == null ? 0 : b1) >> 4)];
    out += b1 == null ? "=" : alphabet[((b1 & 15) << 2) | ((b2 == null ? 0 : b2) >> 6)];
    out += b2 == null ? "=" : alphabet[b2 & 63];
  }
  return out;
}

/**
 * Stage a remote file (always POSIX, routed via `on: machine`). Small files
 * come back in one base64 probe; files in 4..20 MiB are read in bounded 4 MiB
 * dd chunks. Bytes land in a private tmp written with fs.writeFile.
 */
async function stageRemote(target, deps, cacheDir, deadlineMs) {
  const { exec, fs } = deps;
  const machine = target.machine;
  const src = target.pathOrUrl;
  const probe = await exec("sh", ["-c", REMOTE_PROBE_SMALL, "loupe-remote", src, String(CHUNK_BYTES)],
    { on: machine, timeout: timeoutFor(deadlineMs, 20000) });
  if (probe.code === 4) {
    // Large file chunk path: first get the real size, then read bounded chunks.
    const sizeProbe = await exec("sh", ["-c", STAT_ONLY_SCRIPT, "loupe-size", src],
      { on: machine, timeout: timeoutFor(deadlineMs, 15000) });
    const info = statLine(sizeProbe.stdout);
    if (!info || info.size > MAX_REMOTE_BYTES) throw new Error("remote image exceeds 20 MiB limit");
    const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
    const dest = `${cacheDir}/${cacheFile}`;
    try { await fs.stat(dest); const m = await validateImage(fs, dest); return { cacheFile, info, meta: m, tmp: null }; }
    catch (_) { /* not cached */ }
    const total = new Uint8Array(info.size);
    let off = 0;
    const chunks = Math.ceil(info.size / CHUNK_BYTES);
    for (let skip = 0; skip < chunks; skip++) {
      const res = await exec("sh", ["-c", DD_SCRIPT, "loupe-dd", src, String(skip)],
        { on: machine, timeout: timeoutFor(deadlineMs, 20000) });
      if (res.code !== 0) throw new Error("remote chunk read failed");
      const bytes = base64ToBytes(res.stdout);
      const expected = Math.min(info.size - skip * CHUNK_BYTES, CHUNK_BYTES);
      if (bytes.length !== expected) throw new Error("remote chunk length mismatch");
      if (off + bytes.length > total.length) throw new Error("remote chunk overflow");
      total.set(bytes, off);
      off += bytes.length;
    }
    if (off !== info.size) throw new Error("remote size mismatch");
    const bigMeta = parseImageMeta(total);
    if (!bigMeta) throw new Error("not a supported image (invalid header)");
    return { cacheFile, info, meta: { ...bigMeta, bytes: total.length }, bytes: total };
  }
  if (probe.code !== 0) throw new Error("remote image not found or unreadable");
  const head = probe.stdout.split("\n")[0];
  const b64 = probe.stdout.slice(head.length + 1);
  const info = statLine(head + "\n");
  if (!info) throw new Error("could not stat remote image");
  const bytes = base64ToBytes(b64);
  if (bytes.length !== info.size) throw new Error("remote transfer length mismatch");
  const meta = parseImageMeta(bytes);
  if (!meta) throw new Error("not a supported image (invalid header)");
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
  return { cacheFile, info, meta: { ...meta, bytes: bytes.length }, bytes };
}

/**
 * Download an HTTP(S) URL with curl, restricted protocols and file size.
 * Unix uses `curl`; Windows uses the built-in `$env:SystemRoot\System32\curl.exe`.
 */
async function stageUrl(target, deps, cacheDir, deadlineMs, platform) {
  const { exec, fs } = deps;
  const url = target.pathOrUrl;
  let tmpName = null;
  if (!/^https?:\/\/[^\s]+$/i.test(url) || /[\x00-\x1f]/.test(url)) throw new Error("invalid http(s) URL");
  // Windows has no curl on PATH by default: use the built-in System32 one.
  const curl = platform === "windows" ? "curl.exe" : "curl";
  let tmp;
  if (platform === "windows") {
    // Private temp via the host kernel too: a GUID name created exclusively
    // (CreateNew throws when it exists), no same-millisecond collision.
    tmpName = windowsTmpName();
    tmp = `${cacheDir}/${tmpName}`;
    if (!isTmpName(tmpName)) throw new Error("unsafe temp path");
    const created = await exec("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", buildWindowsAllocTmpCommand(tmpName, cacheDir)],
      { timeout: timeoutFor(deadlineMs, 5000) });
    if (!created || created.code !== 0) throw new Error("could not allocate a private image temp file");
  } else {
    tmp = await allocTmp(exec, cacheDir, deadlineMs);
  }
  try {
    const res = await exec(curl, [
      "-fsSL", "--globoff", "--proto", "=http,https", "--proto-redir", "=http,https",
      "--max-time", "20", "--max-filesize", String(MAX_REMOTE_BYTES),
      "-o", tmp, "--", url,
    ], { timeout: timeoutFor(deadlineMs, 25000) });
    if (res.code !== 0) throw new Error("download failed (network, protocol or size limit)");
    const meta = await validateImage(fs, tmp, true);
    if (meta.bytes > MAX_REMOTE_BYTES) throw new Error("downloaded image exceeds 20 MiB limit");
    // Re-derive extension from the detected format to defeat content-type lies;
    // version from actual bytes so an equal-length replacement still refreshes.
    const detectedExt = meta.format === "jpeg" ? "jpg" : meta.format;
    const cacheFile = makeCacheFileName({
      kind: "url", machine: null,
      pathOrUrl: `${url}.${detectedExt}`,
      contentVersion: meta.hash,
    }).replace(/\.(png|jpg|jpeg|webp|gif|svg)\.(png|jpg|jpeg|webp|gif|svg)$/, `.${detectedExt}`)
      .replace(/\.(png|jpg|jpeg|webp|gif|svg)$/, `.${detectedExt}`);
    return { cacheFile, meta, tmp };
  } catch (e) {
    if (platform === "windows") { try { await fs.unlink(tmp); } catch (_) { /* best effort */ } }
    else await exec("rm", ["-f", "--", tmp], { timeout: 5000 }).catch(() => {});
    throw e;
  }
}
/* ------------------------------------------------------------------ */
/* Stale temp reaping                                                  */
/* ------------------------------------------------------------------ */

/**
 * Remove EXPIRED leftover `.tmp-loupe-*` and `tmp-loupe-idx-*` files at startup
 * / before a commit. Only whitelisted temp shapes inside cacheDir are touched;
 * generated cache copies, index.json and user files are never candidates.
 *
 * Staged temps are created OUTSIDE the serial queue, so a reap running while
 * another transfer is mid-flight used to unlink a LIVE temp and make that
 * transfer's publish rename fail with ENOENT (reproduced with 8 overlapping
 * writers). Age is therefore the safety property: a temp younger than
 * TMP_GRACE_MS belongs to a transfer that may still be running and is left
 * alone, while crash leftovers from an earlier session are reclaimed. When the
 * host cannot report an mtime the entry is left alone: cleanup degrades to a
 * no-op instead of ever deleting live data.
 */
export async function reapStaleTmp(deps, deadlineMs = null) {
  const { fs } = deps;
  const dir = cacheDirOf(deps.appHomeDir);
  let names;
  try { names = await fs.readdir(dir); } catch (_) { return 0; }
  const now = Date.now();
  let n = 0;
  for (const name of names) {
    if (typeof name !== "string") continue;
    const isTmp = name.startsWith(".tmp-loupe-") || /^tmp-loupe-idx-/.test(name);
    if (!isTmp) continue;
    if (deadlineMs != null && remainingMs(deadlineMs) <= 0) break;
    let st;
    try { st = await fs.stat(`${dir}/${name}`); } catch (_) { continue; }
    const mtimeMs = st && typeof st.mtimeMs === "number" ? st.mtimeMs : null;
    if (mtimeMs == null) continue;
    if (now - mtimeMs < TMP_GRACE_MS) continue;
    try { await fs.unlink(`${dir}/${name}`); n++; } catch (_) { /* gone: fine */ }
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * Cache an image source. `target`: { kind: "file"|"url", pathOrUrl, machine, label? }.
 * `deps`: { exec, fs, appHomeDir, platform? } (`platform`: "linux" default |
 * "macos" | "windows"; only affects LOCAL transfers). `deadlineMs`: shared
 * absolute transfer budget.
 */
export function cacheImageSource(target, deps, deadlineMs = null) {
  if (!target || !deps || !deps.appHomeDir) return Promise.reject(new Error("cacheImageSource: missing target/deps"));
  const deadline = deadlineMs == null ? defaultDeadline() : deadlineMs;
  const platform = deps.platform === "windows" ? "windows" : (deps.platform === "macos" ? "macos" : "linux");
  return (async () => {
    await ensureCacheDir(deps.fs, deps.appHomeDir);
    await reapStaleTmp(deps, deadline);
    const cacheDir = cacheDirOf(deps.appHomeDir);
      const stage = async () => {
        if (target.kind === "url" || /^https?:\/\//i.test(target.pathOrUrl || "")) {
          return stageUrl(target, deps, cacheDir, deadline, platform);
        }
        if (target.machine) return stageRemote(target, deps, cacheDir, deadline);
        return stageLocal(target, deps, cacheDir, deadline, platform);
      };
      let staged = await stage();
      let result;
      try {
        result = await commitIndex(deps, staged, target, deadline);
      } catch (e) {
        if (e && e.code === "HIT_VANISHED") {
          // A concurrent clear/delete/evict removed the file between the
          // lock-free hit probe and the queued commit. Re-stage once from
          // scratch and commit again; this time the transfer owns a tmp.
          staged = await stage();
          result = await commitIndex(deps, staged, target, deadline);
        } else throw e;
      }
      const { cacheFile, meta } = result;
      return {
        cacheFile,
        relPath: `data/loupe/${cacheFile}`,
        mtimeSec: staged.info ? staged.info.mtimeSec : 0,
        bytes: meta.bytes || 0,
        ...meta,
        displayPath: target.pathOrUrl,
        sourceTag: target.label || (target.machine ? `remote:${target.machine}` : "file"),
        machine: target.machine ?? null,
        cachedAt: Date.now(),
      };
  })();
}

/** Standalone LRU eviction through the serial queue. Default deadline. */
export function evictIfNeeded(deps, protect = [], deadlineMs = null) {
  const deadline = deadlineMs == null ? defaultDeadline() : deadlineMs;
  return (async () => {
    await ensureCacheDir(deps.fs, deps.appHomeDir);
    return await serialTx(deps, async (fs2, ctx) => {
      const index = await readIndex(fs2, ctx.indexPath);
      await evictLocked(fs2, ctx, index, protect);
      await ctx.save(index);
      return true;
    }, deadline);
  })();
}

/** Delete one cached copy inside appHome()/data/loupe/. Never touches the original. */
export function deleteCachedEntry(cacheFile, deps, deadlineMs = null) {
  const deadline = deadlineMs == null ? defaultDeadline() : deadlineMs;
  return (async () => {
    if (!isGeneratedCacheName(cacheFile)) return false;
    await ensureCacheDir(deps.fs, deps.appHomeDir);
    let deleted = false;
    await serialTx(deps, async (fs2, ctx) => {
      // Check the deadline right before the destructive unlink.
      if (ctx.spent()) throw new Error("image transfer budget exhausted");
      try { await fs2.unlink(`${ctx.dir}/${cacheFile}`); deleted = true; } catch (_) { /* absent */ }
      if (deleted) {
        const index = await readIndex(fs2, ctx.indexPath);
        index.entries = index.entries.filter((e) => e.cacheFile !== cacheFile);
        await ctx.save(index);
      }
      return deleted;
    }, deadline);
    return deleted;
  })();
}

/**
 * Clear all generated cached copies under appHome()/data/loupe/, never
 * originals, index.json, temp files or user files. Failed unlinks keep their
 * index entry (residue still counts against the quota).
 */
export function clearAllCache(deps, deadlineMs = null) {
  const deadline = deadlineMs == null ? defaultDeadline() : deadlineMs;
  return (async () => {
    await ensureCacheDir(deps.fs, deps.appHomeDir);
    let removed = 0;
    await serialTx(deps, async (fs2, ctx) => {
      const index = await readIndex(fs2, ctx.indexPath);
      let names;
      try { names = await fs2.readdir(ctx.dir); } catch (_) { names = []; }
      for (const name of names) {
        if (!isGeneratedCacheName(name)) continue;
        if (ctx.spent()) break;
        try { await fs2.unlink(`${ctx.dir}/${name}`); removed++; } catch (_) { continue; }
        index.entries = index.entries.filter((e) => e.cacheFile !== name);
        await ctx.save(index);
      }
      // After clearing, drop index entries whose file is gone (covers residue
      // that survived a failed unlink earlier and entries never re-checked).
      let after;
      try { after = new Set(await fs2.readdir(ctx.dir)); } catch (_) { after = new Set(); }
      const remaining = index.entries.filter((e) => after.has(e.cacheFile));
      const out = { entries: remaining };
      await ctx.save(out);
      return removed;
    }, deadline);
    return removed;
  })();
}
