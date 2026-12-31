// Unified safe image cache: local files, remote files (chunked base64), and
// HTTP(S) URLs. Everything lands under ${appHome()}/data/loupe/ .
//
// ZERO Node.js RUNTIME DEPENDENCY: the desktop client (macOS/Windows/Linux)
// typically has no `node` installed, so this module NEVER calls `node -e`.
// All index mutations (commit / delete / clear / LRU evict) run as pure
// QuickJS code through an in-memory serial queue keyed by appHome, publishing
// index.json via the host's atomic write (writeTextFile / fs.writeFile).
// Destructive steps remove index entries ONLY after `unlink` succeeds, and
// every filename passes the generated-name whitelist (no traversal, no user
// files, no index.json). Pure QuickJS ESM: no Buffer/URL/atob/btoa/timers/node:*.
import { parseImageMeta, base64ToBytes, fnv1a64Hex, fnv1a64Bytes } from "./image-meta.js";

export const MAX_GIF_BYTES = 16 * 1024 * 1024;
export const MAX_LOCAL_BYTES = 25 * 1024 * 1024;
export const MAX_REMOTE_BYTES = 20 * 1024 * 1024;
export const CHUNK_BYTES = 4 * 1024 * 1024;
/** Default wall-clock budget for a cache mutation when none is supplied. */
export const CACHE_BUDGET_MS = 30000;
export const MAX_CACHE_FILES = 60;
export const MAX_CACHE_TOTAL_BYTES = 100 * 1024 * 1024;
export const ACCESS_TOUCH_INTERVAL_MS = 60 * 1000;
/** A temp younger than this may belong to a live transfer, so it is never reaped. */
export const TMP_GRACE_MS = 5 * 60 * 1000;
/**
 * Exact generated temp name; the timestamp lets the reaper work without stat.
 * The suffix is EXACTLY 12 lowercase hex (8 random + 4 sequential), matching
 * makeTmpName(). A looser 6..12 alphanumeric pattern would reap user files
 * whose suffix merely looks like a temp (#6).
 */
const GENERATED_TMP_RE = /^\.tmp-loupe-(\d{13,})-[0-9a-f]{12}$/;
export const ALLOWED_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "svg", "mp4"]);

export function cacheDirOf(appHomeDir) {
  return `${String(appHomeDir).replace(/[\\/]+$/, "")}/data/loupe`;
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
  return /^[0-9a-f]{12}-[A-Za-z0-9_-][A-Za-z0-9._-]{0,39}\.(?:png|jpg|jpeg|webp|gif|svg|mp4)$/.test(name);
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

/**
 * Build a versioned, traversal-safe cache filename. `contentVersion` overrides
 * mtime:size. `formatExt` (a validated meta.format) WINS over the source-path
 * extension: MP4 content must land under `.mp4` even when the source name lies
 * (a `.gif`-named video), because external playback keys off the extension.
 */
export function makeCacheFileName({ kind, machine, pathOrUrl, mtimeSec = 0, size = 0, contentVersion = null, formatExt = null }) {
  const canonicalSource = String(pathOrUrl);
  const version = contentVersion != null ? String(contentVersion) : `${mtimeSec}:${size}`;
  const hash12 = fnv1a64Hex(`${kind}|${machine ?? "local"}|${canonicalSource}|${version}`).slice(0, 12);
  const stem = sanitizeStem(canonicalSource);
  const ext = formatExt && ALLOWED_EXT.has(formatExt) ? formatExt : extOf(canonicalSource);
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
 * Host diagnostics that report a genuinely MISSING path, matched by FIELD
 * position ONLY: the errno token or the phrase must OPEN the message (optionally
 * behind `Error: `). Merely APPEARING inside a quoted path is NOT a missing
 * path — `permission denied, scandir '/home/ENOENT/cache'` is an EACCES whose
 * path spells ENOENT (#5), and a legitimate POSIX path may also contain a colon
 * and a space (`permission denied, scandir '/tmp/a: no such file or directory/cache'`),
 * so a `: `-separated field anywhere in the line would read that EACCES as
 * absent and drop the whole accounting (#3).
 */
const MISSING_DIAGNOSTIC_RE = /^(?:Error:\s*)?(?:ENOENT\b|no such file or directory\b)/i;
/**
 * True only for a genuinely absent path: the ONE error that means "empty".
 * Guards BOTH call sites — a missing directory in `readdir` and a copy that
 * vanished between `exists` and `readFile` — so the rule lives in one place.
 */
function isMissingPathError(e) {
  if (!e) return false;
  // A concrete errno is authoritative: ONLY ENOENT means "absent". Never OR it
  // with message text — an EACCES/EPERM/EIO diagnostic whose PATH merely
  // contains "enoent" would otherwise be read as absent and silently drop the
  // accounting (#5).
  if (typeof e.code === "string" && e.code.length > 0) return e.code === "ENOENT";
  // No code at all (text-only host diagnostics): judge the error FIELD only,
  // never a substring of the quoted path.
  return MISSING_DIAGNOSTIC_RE.test(String(e.message));
}
/** Byte-for-byte equality of two buffers: length first, then first difference. */
function sameBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  // Both copies are already in memory, so compare them directly and stop at the
  // first difference: a pair of whole-file digests inside the serial queue
  // costs two full passes to answer the same question (#4).
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** Message of a thrown value, for a stable error prefix. */
function errText(e) {
  return e && e.message ? String(e.message) : String(e);
}
export function sanitizeProgram(p) {
  if (!p || typeof p !== "object") return null;
  const key = typeof p.key === "string" ? p.key.trim().slice(0, 64) : "";
  const name = typeof p.name === "string" ? p.name.trim().slice(0, 64) : "";
  const rawIcon = typeof p.icon === "string" ? p.icon.trim() : "";
  const icon = (
    rawIcon.length > 0 &&
    rawIcon.length <= 128 &&
    !rawIcon.includes("..") &&
    !rawIcon.includes("//") &&
    !rawIcon.includes("\\") &&
    !rawIcon.startsWith("/") &&
    !rawIcon.startsWith(".") &&
    /^[A-Za-z0-9._/-]+\.svg$/i.test(rawIcon)
  )
    ? rawIcon
    : null;
  if (!key && !icon) return null;
  return { key, name, icon, tint: p.tint === true };
}

let TMP_SEQ = 0;
/**
 * Exact generated temp name: `.tmp-loupe-<13+-digit-ms>-<12 lowercase hex>`
 * (8 random hex + 4 sequential hex). The millisecond timestamp is embedded in
 * the NAME so the reaper judges age from `readdir` alone — the host
 * `fs/promises` has no `stat`. noclobber O_EXCL alloc in allocTmp makes
 * collisions harmless even within one millisecond.
 */
export function makeTmpName() {
  const ts = Date.now();
  const rand = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
  const seq = (TMP_SEQ++ & 0xffff).toString(16).padStart(4, "0");
  return `.tmp-loupe-${ts}-${rand}${seq}`;
}
/**
 * Allocate a genuinely private temp with O_EXCL semantics via `sh` noclobber
 * (`set -C; : > file` fails if the path already exists). No two concurrent
 * transfers — even in the same millisecond — can share a path: the random
 * suffix plus a monotonic per-process counter make collisions astronomically
 * unlikely, and noclobber turns the residual case into a clean retry.
 */
async function allocTmp(exec, cacheDir, deadlineMs) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const name = makeTmpName();
    const path = `${cacheDir}/${name}`;
    const r = await exec("sh", ["-c", 'set -C; : > "$1" 2>/dev/null || exit 9', "loupe-alloc", path],
      { timeout: timeoutFor(deadlineMs, 5000) });
    if (!r || r.code === 0) return path;
    if (r.code === 9) continue; // name collided: regenerate
    throw new Error("could not allocate a private image temp file");
  }
  throw new Error("could not allocate a private image temp file");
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
const QUEUES = new Map(); // appHomeDir -> { tail: Promise }

/**
 * Run one index mutation serially per appHome. `tx(fs, ctx)` receives
 * { dir, indexPath, save(), deadlineMs, spent() } and returns a result.
 * The queue never wedges: a throwing tx rejects only its own caller and the
 * tail is always reset.
 */
function serialTx(deps, tx, deadlineMs) {
  const key = String(deps.appHomeDir).replace(/[\\/]+$/, "");
  const fs = deps.fs;
  let q = QUEUES.get(key);
  if (!q) { q = { tail: Promise.resolve(null) }; QUEUES.set(key, q); }
  const indexPath = `${cacheDirOf(key)}/index.json`;
  const run = async () => {
    if (budgetSpent(deadlineMs)) throw new Error("image transfer budget exhausted");
    const ctx = {
      dir: cacheDirOf(key),
      indexPath,
      deadlineMs,
      spent: () => remainingMs(deadlineMs) <= 0,
      save: async (index, expectedRawText) => {
        // Host-native optimistic atomic write: writeTextFile(path, text,
        // expected) replaces atomically ONLY if the file still equals the
        // snapshot we last read/wrote. Passing a stale `expected` is rejected
        // by the host, so a concurrent external edit can never be clobbered.
        // Return the exact text we wrote so the next save in the SAME
        // transaction uses it as its expected snapshot (null would reject the
        // second write: the file now exists).
        // Serialize ONLY the entries: readIndex attaches `rawText` to its
        // result, and that must never leak into index.json.
        const nextText = JSON.stringify({ entries: index.entries });
        if (typeof deps.writeTextFile === "function") {
          await deps.writeTextFile(indexPath, nextText, expectedRawText);
        } else {
          // Lightweight mocks without the host API: plain same-dir write.
          await fs.writeFile(indexPath, nextText);
        }
        return nextText;
      },
    };
    return await tx(fs, ctx);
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
  try { raw = await fs.readFile(indexPath, "utf8"); }
  catch (_) { return { entries: [], rawText: null }; }
  // Keep the EXACT raw text so writeTextFile's `expected` matches byte-for-byte
  // (a JSON.parse/stringify round-trip would change whitespace/key order).
  try {
    const o = JSON.parse(raw);
    if (o && typeof o === "object" && Array.isArray(o.entries)) {
      o.entries = o.entries.filter((e) => e && isGeneratedCacheName(e.cacheFile));
      o.rawText = raw;
      return o;
    }
  } catch (_) { /* corrupt: start empty */ }
  return { entries: [], rawText: raw };
}

/**
 * LRU eviction, deadline-aware. Only successful unlinks decrement the quota.
 * `mustFinish` is for the quota close-out INSIDE a commit that already
 * published: the deadline may have crossed during that publish, but the caller
 * cannot return success while leaving the cache over quota (a 61st file would
 * survive the transaction).
 */
async function evictLocked(fs, ctx, index, protect, expected, mustFinish = false, withdraw = []) {
  let count = index.entries.length;
  let total = index.entries.reduce((s, e) => s + (e.bytes || 0), 0);
  const protectedSet = new Set(protect);
  const cands = index.entries
    .filter((e) => !protectedSet.has(e.cacheFile))
    .sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));
  let snapshot = expected;
  for (const e of cands) {
    if (count <= MAX_CACHE_FILES && total <= MAX_CACHE_TOTAL_BYTES) break;
    if (!mustFinish && ctx.spent()) break;
    try { await fs.unlink(`${ctx.dir}/${e.cacheFile}`); } catch (_) { continue; }
    total -= e.bytes || 0;
    count--;
    const j = index.entries.findIndex((x) => x.cacheFile === e.cacheFile);
    if (j >= 0) index.entries.splice(j, 1);
    // Each save hands back the text it wrote; that becomes the next expected.
    snapshot = await ctx.save(index, snapshot);
  }
  // A must-finish close-out may NOT return success while over quota: if every
  // older copy refused to unlink (a locked file on Windows, EPERM, EIO), the
  // cache would keep a 61st file and a 61st entry. Withdraw the copies THIS
  // transaction added and fail loudly instead (#3). The independent
  // evictIfNeeded path never sets mustFinish, so its deadline semantics and its
  // accounting of undeleted files are untouched.
  if (mustFinish && (count > MAX_CACHE_FILES || total > MAX_CACHE_TOTAL_BYTES)) {
    const stuck = [];
    for (const name of withdraw) {
      let gone = false;
      try { await fs.unlink(`${ctx.dir}/${name}`); gone = true; }
      catch (_) {
        // A failed withdrawal (locked directory, Windows sharing violation,
        // EPERM, EIO) leaves the file ON DISK. Un-accounting it would hide a
        // real 61st copy from every later eviction and lose the quota record,
        // so its committed index entry stays until the copy is really gone.
        // Only a CONFIRMED absence may be dropped (#3).
        try { gone = !(await fs.exists(`${ctx.dir}/${name}`)); } catch (_) { gone = false; }
      }
      if (!gone) { stuck.push(name); continue; }
      const k = index.entries.findIndex((x) => x.cacheFile === name);
      if (k >= 0) index.entries.splice(k, 1);
      snapshot = await ctx.save(index, snapshot);
    }
    throw new Error("cache quota exceeded: unable to evict locked entries" +
      (stuck.length ? "; withdrawal failed for " + stuck.join(", ") : ""));
  }
  return snapshot;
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
    ...(meta.monochrome ? { monochrome: true } : {}),
    original: String(target.pathOrUrl ?? ""),
    machine: target.machine ?? null,
    label: target.label ?? null,
    lastAccessedAt: Date.now(),
  };
  return await serialTx(deps, async (fs2, ctx) => {
    if (ctx.spent()) throw new Error("image transfer budget exhausted");
    const dir = ctx.dir;
    const dest = `${dir}/${name}`;
    // A SNAPSHOT only, never re-derived: a readFile ENOENT below proves the
    // copy is GONE, and this transaction then aborts instead of rebuilding a
    // same-name copy whose ownership it cannot prove (#2).
    const destExisted = await fs2.exists(dest);

    // Read index FIRST so the budget re-check at the publish boundary can
    // abort before writing either the formal copy or index.json (#8): if the
    // clock crosses the deadline while reading, the old index stays intact.
    const index = await readIndex(fs2, ctx.indexPath);
    if (ctx.spent()) throw new Error("image transfer budget exhausted");

    // Bytes were already validated during staging (parseImageMeta succeeded).
    // The host `fs/promises` has no stat/rename: publish by writing bytes
    // straight to the final name. A pre-existing copy is replaced only when it
    // is CORRUPT (a re-staged key must stay repairable); a valid one is reused.
    if (staged.tmp || staged.bytes) {
      // A pre-existing copy of this key is REUSED only when it is provably the
      // SAME bytes we are about to publish: the name is versioned, so an equal
      // copy already IS this image and rewriting it can only truncate a good
      // copy on ENOSPC. A header parse alone is NOT proof — a PNG truncated to
      // its 24-byte signature + IHDR still parses (width and height live
      // there), so trusting it would hand the caller a broken file while the
      // index recorded the full size. A mismatching copy is repaired (#4).
      let reusable = false;
      let pending = null;
      if (destExisted) {
        // A READ failure is not a CONTENT failure: an EIO/EPERM while reading
        // the existing copy must be reported as-is, never mistaken for
        // corruption and overwritten (#4). Only a copy that vanished between
        // `exists` and `readFile` counts as "needs writing".
        let existing = null;
        try { existing = await fs2.readFile(dest); }
        catch (e) {
          if (!isMissingPathError(e)) throw new Error("cache read failed: " + errText(e));
          // `exists` said PRESENT and the read says GONE: the two disagree, so
          // this stale snapshot cannot prove the name is still ours to rebuild.
          // Another host may hit — or already be serving — the very copy we
          // would write under that name, record the same key, and then our
          // stale-snapshot save would delete a copy the winner is using. Abort
          // BEFORE any side effect: no write, no unlink, old index intact; the
          // caller re-stages against a fresh index (#2). A read failure that is
          // NOT a missing path keeps its as-is EIO/EPERM diagnostic above (#4).
          const vanished = new Error("cache file vanished during commit");
          vanished.code = "CONCURRENT_CHANGE";
          throw vanished;
        }
        if (existing && parseImageMeta(existing)) {
          if (staged.bytes) {
            reusable = sameBytes(existing, staged.bytes);
          } else if (staged.tmp) {
            // Read the staged bytes once: they are both the comparison target
            // and (when they differ) the repair payload below.
            pending = await fs2.readFile(staged.tmp);
            reusable = sameBytes(existing, pending);
          }
        }
        // Same publish-boundary rule as below: no side effect yet, so a spent
        // budget aborts with the old index and the old copy untouched (#8).
        if (ctx.spent()) throw new Error("image transfer budget exhausted");
      }
      if (!reusable) {
        const bytes = pending || (staged.tmp ? await fs2.readFile(staged.tmp) : staged.bytes);
        // Re-check the budget AFTER the (potentially slow) staged read, BEFORE
        // writing the formal copy: a deadline that expired during the read must
        // abort with the old index and no formal copy left behind (#8).
        if (ctx.spent()) throw new Error("image transfer budget exhausted");
        try { await fs2.writeFile(dest, bytes); } catch (e) {
          // A brand-new formal copy can exist as a PARTIAL write (disk full,
          // quota, I/O error). It has no index entry and no quota record, so
          // withdraw it before throwing. An OVERWRITE of a pre-existing copy is
          // left alone: that copy is still the valid, versioned one (#4).
          if (!destExisted) { try { await fs2.unlink(dest); } catch (_) { /* absent / best effort */ } }
          throw new Error("publish write failed: " + (e && e.message ? e.message : String(e)));
        }
        // Re-check AFTER the formal copy write, BEFORE index.json: a deadline
        // that expired here still aborts — but it must NOT withdraw the copy it
        // just wrote. Once `fs.writeFile(dest, bytes)` has returned, `dest` is
        // a COMPLETE, immutable, content-addressed copy that ANOTHER host may
        // already have hit and accounted for: `QUEUES` serializes only THIS
        // host, so a second host can stage-hit this very file and publish the
        // same key while this transaction is suspended here, and unlinking it
        // would leave that winning index pointing at a missing file. Same rule
        // as the rejected `ctx.save` below: keep the complete copy and withdraw
        // only an unaccounted PARTIAL write (the write-failure branch above). A
        // later commit of the same key REUSES this copy (versioned name + byte
        // comparison) and `clearAllCache` still reclaims it. The private
        // `.tmp-loupe-*` staged file is cleaned by the caller's `finally`.
        if (ctx.spent()) throw new Error("image transfer budget exhausted");
      }
    } else if (!destExisted) {
      // Pure cache-hit path and the copy vanished before commit: let the
      // production caller re-stage exactly once.
      const e = new Error("cache hit vanished before commit");
      e.code = "HIT_VANISHED";
      throw e;
    }

    const i = index.entries.findIndex((e2) => e2.cacheFile === name);
    const nowMs = Date.now();
    const existingEntry = i >= 0 ? index.entries[i] : null;
    const firstCachedAt = Number(existingEntry?.firstCachedAt) > 0
      ? Number(existingEntry.firstCachedAt)
      : (Number(existingEntry?.lastAccessedAt) > 0 ? Number(existingEntry.lastAccessedAt) : nowMs);
    const fileMtime = staged.info?.mtimeSec > 0
      ? staged.info.mtimeSec
      : (Number(existingEntry?.mtimeSec) > 0 ? Math.floor(Number(existingEntry.mtimeSec)) : Math.floor(firstCachedAt / 1000));
    const fileCreated = staged.info?.createdAtSec > 0
      ? staged.info.createdAtSec
      : (Number(existingEntry?.createdAtSec) > 0 ? Math.floor(Number(existingEntry.createdAtSec)) : fileMtime);
    rec.createdAtSec = fileCreated;
    rec.mtimeSec = fileMtime;
    rec.firstCachedAt = firstCachedAt;
    rec.lastAccessedAt = nowMs;
    const weakAttr = target.weakAttribution === true;
    const termId = weakAttr
      ? (existingEntry?.terminal || target.terminal || null)
      : (target.terminal || existingEntry?.terminal || null);
    if (termId) rec.terminal = termId;
    const rawStr = weakAttr
      ? (existingEntry?.raw || target.raw || null)
      : (target.raw || existingEntry?.raw || null);
    if (rawStr) rec.raw = rawStr;
    const prog = weakAttr
      ? (sanitizeProgram(existingEntry?.program) || sanitizeProgram(target.program))
      : (sanitizeProgram(target.program) || sanitizeProgram(existingEntry?.program));
    if (prog) rec.program = prog;
    // Preview copies stay indexed for LRU/cleanup, but never downgrade an
    // existing viewing-history entry. Resolve this against the queued snapshot
    // so an active open promotes the key even when previews commit alongside it.
    rec.previewOnly = target.previewOnly === true && (i < 0 || index.entries[i].previewOnly === true);
    if (i >= 0) {
      Object.assign(index.entries[i], rec);
      if (!prog && "program" in index.entries[i]) delete index.entries[i].program;
      if (!rec.monochrome && "monochrome" in index.entries[i]) delete index.entries[i].monochrome;
    } else {
      index.entries.push(rec);
    }
    let expected = index.rawText;
    try {
      // The first save's expected is the exact bytes we read; its return is
      // the snapshot for any later save in this same queue task.
      expected = await ctx.save(index, expected);
    } catch (e) {
      // Index save failed AFTER our copy landed: do NOT try to withdraw it.
      // A rejected save means ANOTHER host won the snapshot race, and the only
      // way to argue the copy is still unclaimed is a SECOND index read — one
      // that can fail (EIO reads as an empty list) or go stale before the
      // unlink. Either way this host could delete a complete copy the winner
      // has already hit and accounted for, leaving a winning index that points
      // at a missing file. Nothing can close that window: `QUEUES` only
      // serializes THIS host and `fs/promises` has no cross-host lock. So the
      // withdrawal is dropped rather than re-tried. It is safe to keep the
      // file: the moment `fs.writeFile(dest, bytes)` returned, `dest` was a
      // COMPLETE, immutable, content-addressed copy. The winner keeps its file;
      // a later commit of the same key REUSES it (versioned name + byte
      // comparison) and a stale index can adopt it; `clearAllCache` still
      // reclaims every generated name. Only an unaccounted PARTIAL write — the
      // case above, where no valid copy exists yet — is withdrawn. The private
      // `.tmp-loupe-*` staged file is still cleaned by the caller's `finally`.
      throw new Error("index commit failed: " + (e && e.message ? e.message : String(e)));
    }
    // Quota close-out of THIS transaction: mustFinish, because the entry is
    // already published — returning success while a deadline crossed during
    // the index write blocks eviction would leave the cache over the limit
    // (61 files, a 61st index entry) (#3).
    // Withdrawable by the close-out ONLY when this transaction created the
    // entry: an overwritten pre-existing copy keeps its (still valid) bytes.
    await evictLocked(fs2, ctx, index, [name], expected, true, i < 0 ? [name] : []);
    return { cacheFile: name, meta, record: rec };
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
function checkGifSize(meta, size) {
  if (meta.format === "gif" && size > MAX_GIF_BYTES) throw new Error("GIF exceeds 16 MiB limit");
}

async function validateImage(fs, absPath, withHash = false) {
  const bytes = await fs.readFile(absPath);
  const meta = parseImageMeta(bytes);
  if (!meta) throw new Error("not a supported image (invalid header)");
  checkGifSize(meta, bytes.length);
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
  const mt = Math.floor(mtimeSec);
  const birth = parts.length >= 3 ? Number(parts[2]) : NaN;
  const createdAtSec = Number.isFinite(birth) && birth > 0 ? Math.floor(birth) : mt;
  return { mtimeSec: mt, size, createdAtSec };
}

// Probe: file exists/readable, non-empty, within the limit; mtime, size, and birth time out.
// `stat -c %Y` (GNU) with a BSD/macOS `stat -f %m` fallback covers both worlds.
// When `$3` (cacheDir) exists, also emit `#cached` followed by `<name>\t<bytes>`
// for matching `*$4` (and optional `*$5` alt .mp4) files so fast-hit verifies
// on-disk length with zero fs.readFile.
const STAT_SCRIPT =
  'src=$1; [ -f "$src" ] && [ -r "$src" ] || exit 2; ' +
  'sz=$(wc -c < "$src" | tr -d " "); [ "$sz" -gt 0 ] || exit 3; [ "$sz" -le "$2" ] || exit 4; ' +
  'mt=$(date -r "$src" +%s 2>/dev/null || stat -c %Y "$src" 2>/dev/null || stat -f %m "$src" 2>/dev/null || echo 0); ' +
  'bt=$(stat -c %W "$src" 2>/dev/null || stat -f %B "$src" 2>/dev/null || echo 0); ' +
  'case "$bt" in ""|0|*[!0-9]*) bt=$mt ;; esac; ' +
  'printf "%s\\t%s\\t%s\\n" "$mt" "$sz" "$bt"; ' +
  'if [ -n "$3" ] && [ -d "$3" ]; then printf "#cached\\n"; ' +
  'for cf in "$3"/*"$4"; do if [ -f "$cf" ]; then printf "%s\\t%s\\n" "${cf##*/}" "$(wc -c < "$cf" | tr -d " ")"; fi; done; ' +
  'if [ -n "$5" ] && [ "$5" != "$4" ]; then for cf in "$3"/*"$5"; do if [ -f "$cf" ]; then printf "%s\\t%s\\n" "${cf##*/}" "$(wc -c < "$cf" | tr -d " ")"; fi; done; fi; fi; exit 0';

// Single-shot macOS BSD stat: avoids failed GNU `stat -c`, `wc -c`, and `date -r` forks.
const STAT_SCRIPT_MACOS =
  'src=$1; max=$2; cdir=$3; suf=$4; asuf=$5; ' +
  '[ -f "$src" ] && [ -r "$src" ] || exit 2; ' +
  'st=$(stat -f "%m %z %B" -- "$src" 2>/dev/null) || exit 2; ' +
  'mt=${st%% *}; rest=${st#* }; sz=${rest%% *}; bt=${rest#* }; ' +
  'case "$sz" in ""|*[!0-9]*) exit 2 ;; esac; ' +
  '[ "$sz" -gt 0 ] || exit 3; [ "$sz" -le "$max" ] || exit 4; ' +
  'case "$bt" in ""|0|*[!0-9]*) bt=$mt ;; esac; ' +
  'printf "%s\\t%s\\t%s\\n" "$mt" "$sz" "$bt"; ' +
  'if [ -n "$cdir" ] && [ -d "$cdir" ]; then printf "#cached\\n"; ' +
  'for cf in "$cdir"/*"$suf"; do if [ -f "$cf" ]; then printf "%s\\t%s\\n" "${cf##*/}" "$(stat -f %z -- "$cf" 2>/dev/null || echo 0)"; fi; done; ' +
  'if [ -n "$asuf" ] && [ "$asuf" != "$suf" ]; then for cf in "$cdir"/*"$asuf"; do if [ -f "$cf" ]; then printf "%s\\t%s\\n" "${cf##*/}" "$(stat -f %z -- "$cf" 2>/dev/null || echo 0)"; fi; done; fi; fi; exit 0';

function parseCachedSizes(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const marker = lines.indexOf("#cached");
  if (marker < 0) return null;
  const map = new Map();
  for (let i = marker + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const sz = Number(line.slice(tab + 1).trim());
    if (Number.isFinite(sz) && sz >= 0) map.set(line.slice(0, tab), sz);
  }
  return map;
}

// Bounded copy: never read more than MAX+1 bytes even if the source grows
// after the stat probe. We check the staged length BEFORE loading it into RAM.
const COPY_LIMIT_SCRIPT =
  'head -c "$(( $3 + 1 ))" < "$1" > "$2" || exit 5; ' +
  'sz=$(wc -c < "$2" | tr -d " "); [ "$sz" -le "$3" ] || exit 4; printf "%s\\n" "$sz"';

const STAT_ONLY_SCRIPT =
  'sz=$(wc -c < "$1" | tr -d " "); ' +
  'mt=$(date -r "$1" +%s 2>/dev/null || stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0); ' +
  'bt=$(stat -c %W "$1" 2>/dev/null || stat -f %B "$1" 2>/dev/null || echo 0); ' +
  'case "$bt" in ""|0|*[!0-9]*) bt=$mt ;; esac; ' +
  'printf "%s\\t%s\\t%s\\n" "$mt" "$sz" "$bt"';

const DD_SCRIPT = 'dd if="$1" bs=4194304 skip="$2" count=1 2>/dev/null | base64 | tr -d "\\r\\n"';

const REMOTE_PROBE_SMALL =
  'src=$1; [ -f "$src" ] || exit 2; sz=$(wc -c < "$src" | tr -d " "); ' +
  '[ "$sz" -gt 0 ] || exit 3; [ "$sz" -le "$2" ] || exit 4; ' +
  'mt=$(date -r "$src" +%s 2>/dev/null || stat -c %Y "$src" 2>/dev/null || stat -f %m "$src" 2>/dev/null || echo 0); ' +
  'bt=$(stat -c %W "$src" 2>/dev/null || stat -f %B "$src" 2>/dev/null || echo 0); ' +
  'case "$bt" in ""|0|*[!0-9]*) bt=$mt ;; esac; ' +
  'printf "%s\\t%s\\t%s\\n" "$mt" "$sz" "$bt"; ' +
  'if [ -n "$3" ] && [ -n "$4" ] && [ "$mt" = "$3" ] && [ "$sz" = "$4" ]; then printf "#hit\\n"; exit 0; fi; ' +
  'head -c "$2" "$src" | base64 | tr -d "\\r\\n"';

async function tryFastCacheHit(fs, appHomeDir, cacheFile, info) {
  const index = await readIndex(fs, indexPathOf(appHomeDir));
  const indexed = index.entries.find((e) => e.cacheFile === cacheFile);
  if (!indexed) return null;
  if (indexed.bytes !== info.size || indexed.mtimeSec !== info.mtimeSec) return null;
  if (indexed.format === "gif" && info.size > MAX_GIF_BYTES) return null;
  if (indexed.format !== "mp4" && (!(indexed.width > 0) || !(indexed.height > 0))) return null;
  if (typeof indexed.format !== "string" || !indexed.format) return null;
  // MP4 copies MUST live under the .mp4 name (external playback requires it):
  // a legacy wrong-ext entry never fast-hits, so it re-stages correctly.
  if (indexed.format === "mp4" && !cacheFile.endsWith(".mp4")) return null;
  return {
    cacheFile,
    info,
    meta: {
      format: indexed.format,
      width: indexed.width,
      height: indexed.height,
      bytes: indexed.bytes,
      ...(indexed.monochrome ? { monochrome: true } : {}),
    },
    tmp: null,
    fastHit: true,
    indexed,
  };
}

/**
 * Stage a local POSIX file into a `.tmp-loupe-*` file (no lock; the serial
 * queue only covers index mutations). Every step is inside try/finally so the
 * private tmp never survives a failure.
 */
async function stageLocal(target, deps, cacheDir, deadlineMs, platform) {
  const { exec, fs } = deps;
  const src = target.pathOrUrl;
  // Transfer caps are ROUTE-based (25 MiB local), NEVER extension-based: the
  // real GIF limit (16 MiB) is enforced on CONTENT in validateImage /
  // checkGifSize, so a .gif-NAMED MP4 still reaches content sniffing and is
  // cached under its validated .mp4 name.
  const maxBytes = MAX_LOCAL_BYTES;
  const limitError = "local image exceeds 25 MiB limit";
  if (platform === "windows") return stageLocalWindows(target, deps, cacheDir, deadlineMs);
  const cacheSuffix = `-${sanitizeStem(src)}.${extOf(src)}`;
  const altSuffix = extOf(src) === "mp4" ? "" : `-${sanitizeStem(src)}.mp4`;
  const statScript = platform === "macos" ? STAT_SCRIPT_MACOS : STAT_SCRIPT;
  const statArgs = ["-c", statScript, "loupe-stat", src, String(maxBytes), cacheDir, cacheSuffix];
  if (altSuffix) statArgs.push(altSuffix);
  const probe = await exec("sh", statArgs,
    { timeout: timeoutFor(deadlineMs, 15000) });
  if (probe.code !== 0) {
    if (probe.code === 4) throw new Error(limitError);
    throw new Error("local image not found or unreadable");
  }
  const info = statLine(probe.stdout);
  if (!info) throw new Error("could not stat local image");
  const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
  const dest = `${cacheDir}/${cacheFile}`;
  // MP4 content under a non-.mp4 source name is committed under the .mp4 name
  // (external playback requires it); probe that alternate too so repeat views
  // fast-hit instead of re-copying the source on every visit.
  const altCacheFile = extOf(src) === "mp4" ? null
    : makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size, formatExt: "mp4" });
  const destAlt = altCacheFile ? `${cacheDir}/${altCacheFile}` : null;
  const cachedSizes = parseCachedSizes(probe.stdout);
  if (await fs.exists(dest)) {
    if (cachedSizes !== null) {
      // Real POSIX sh reported actual on-disk cached byte lengths: only accept
      // fast-hit or header validation when the cached file matches info.size.
      // A 0B or 24B truncated cache copy falls straight through to re-copy below.
      if (cachedSizes.get(cacheFile) === info.size) {
        // force:true skips the fast-hit here EXACTLY as in the no-size-table
        // branch below: an equal-size replacement must not ride the stale hit.
        if (target.force !== true) {
          const fast = await tryFastCacheHit(fs, deps.appHomeDir, cacheFile, info);
          if (fast) return fast;
        }
        try {
          const hit = await validateImage(fs, dest);
          // A wrong-ext MP4 hit is never reusable: re-stage under the .mp4 name.
          if (hit && hit.bytes === info.size && !(hit.format === "mp4" && !cacheFile.endsWith(".mp4"))) return { cacheFile, info, meta: hit, tmp: null };
        } catch (_) { /* corrupt / vanished hit: re-stage below, then overwrite */ }
      }
    } else {
      if (target.force !== true) {
        const fast = await tryFastCacheHit(fs, deps.appHomeDir, cacheFile, info);
        if (fast) return fast;
      }
      // A hit must be as LARGE as the source, not merely parseable: a PNG
      // truncated to its 24-byte signature + IHDR still parses (width and height
      // live there), so a header-only check returned a broken copy and recorded
      // its short length. A size mismatch re-stages below and repairs it (#1).
      try {
        const hit = await validateImage(fs, dest);
        if (hit && hit.bytes === info.size && !(hit.format === "mp4" && !cacheFile.endsWith(".mp4"))) return { cacheFile, info, meta: hit, tmp: null };
      } catch (_) { /* corrupt / vanished hit: re-stage below, then overwrite */ }
    }
  }
  // INDEPENDENT of the canonical-name branch above: a LEGACY wrong-ext copy of
  // this key can still sit in the cache dir, and the .mp4 alternate must be
  // probed even then (an else-if would re-copy the source on EVERY visit).
  // The alternate only counts as a hit when its CONTENT is MP4: a same-length
  // renamed PNG must never masquerade as this source's video cache.
  if (destAlt && await fs.exists(destAlt)) {
    // Repeat view of a misnamed MP4 source: when the POSIX stat table already
    // verified on-disk size, try fast-hit before reading the full file bytes.
    if (cachedSizes !== null) {
      if (cachedSizes.get(altCacheFile) === info.size) {
        if (target.force !== true) {
          const fast = await tryFastCacheHit(fs, deps.appHomeDir, altCacheFile, info);
          if (fast && fast.meta?.format === "mp4") return fast;
        }
        try {
          const hit = await validateImage(fs, destAlt);
          if (hit && hit.bytes === info.size && hit.format === "mp4") {
            return { cacheFile: altCacheFile, info, meta: hit, tmp: null };
          }
        } catch (_) { /* corrupt / vanished alternate: re-stage below */ }
      }
    } else {
      try {
        const hit = await validateImage(fs, destAlt);
        if (hit && hit.bytes === info.size && hit.format === "mp4") {
          if (target.force !== true) {
            const fast = await tryFastCacheHit(fs, deps.appHomeDir, altCacheFile, info);
            if (fast) return fast;
          }
          return { cacheFile: altCacheFile, info, meta: hit, tmp: null };
        }
      } catch (_) { /* corrupt / vanished alternate: re-stage below */ }
    }
  }
  // Private temp allocated by the host kernel; no same-millisecond collision.
  const tmp = await allocTmp(exec, cacheDir, deadlineMs);
  try {
    const copied = await exec("sh", ["-c", COPY_LIMIT_SCRIPT, "loupe-copy", src, tmp, String(maxBytes)],
      { timeout: timeoutFor(deadlineMs, 20000) });
    if (copied.code === 4) throw new Error(limitError);
    if (copied.code !== 0) throw new Error("local copy failed");
    const stagedSize = Number((copied.stdout || "").trim().split(/\r?\n/)[0]);
    if (!Number.isFinite(stagedSize) || stagedSize <= 0 || stagedSize > maxBytes) {
      throw new Error(limitError);
    }
    const meta = await validateImage(fs, tmp);
    if (meta.bytes !== stagedSize) throw new Error("local copy length mismatch");
    // Validated MP4 content always commits under the .mp4 name.
    return { cacheFile: meta.format === "mp4" && altCacheFile ? altCacheFile : cacheFile, info, meta, tmp };
  } catch (e) {
    await exec("rm", ["-f", "--", tmp], { timeout: 5000 }).catch(() => {});
    throw e;
  }
}

function isTmpName(name) {
  return GENERATED_TMP_RE.test(name);
}

/**
 * Windows local staging: powershell.exe -NoProfile -NonInteractive -Command,
 * all values handed over Base64, copy is size-limited. The DESTINATION is an
 * ABSOLUTE path (cacheDir + name) so the copy can never land outside the cache
 * directory regardless of the child's working directory (#3). Output line:
 * `<mtimeSec>\t<stagedSize>` (mtime from the SOURCE FileInfo, for a stable
 * cache key) or an `ERR:<code>` marker.
 */
function buildWindowsStageCommand(srcB64, destB64, maxBytes) {
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(srcB64)}'));`,
    `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(destB64)}'));`,
    `$max=${maxBytes};`,
    "try{",
    "  $f=[IO.FileInfo]::new($p);",
    "  if(-not $f.Exists){ 'ERR:2'; exit 0 }",
    "  if($f.Length -eq 0){ 'ERR:3'; exit 0 }",
    "  if($f.Length -gt $max){ 'ERR:4'; exit 0 }",
    "  $mt=[Math]::Floor(($f.LastWriteTimeUtc-[DateTime]'1970-01-01').TotalSeconds);",
    "  $bt=[Math]::Floor(($f.CreationTimeUtc-[DateTime]'1970-01-01').TotalSeconds);",
    "  $in=[IO.File]::OpenRead($f.FullName);",
    "  try{ $out=[IO.File]::Create($t);",
    "    try{ $buf=New-Object byte[] 65536; $total=0;",
    "      while($true){ $n=$in.Read($buf,0,65536); if($n -le 0){break}; $total+=$n;",
    "        if($total -gt $max){ 'ERR:4'; exit 0 }",
    "        $out.Write($buf,0,$n); }",
    "    } finally { $out.Dispose() } }",
    "  finally{ $in.Dispose() }",
    "  '{0}\t{1}\t{2}' -f $mt,([IO.FileInfo]::new($t)).Length,$bt",
    "}catch{ 'ERR:5' }",
  ].join("\n");
}

export function psQuote(s) {
  // Escape only: callers wrap the result in single quotes themselves.
  return String(s).replace(/'/g, "''");
}

/** Private temp name for the Windows host: the same reapable generated shape. */
function windowsTmpName() {
  return makeTmpName();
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

function buildWindowsStatCommand(srcB64, cacheDirB64, candName, maxBytes) {
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(srcB64)}'));`,
    `$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(cacheDirB64)}'));`,
    `$c='${psQuote(candName)}';`,
    `$max=${maxBytes};`,
    "try{",
    "  $f=[IO.FileInfo]::new($p);",
    "  if(-not $f.Exists){ 'ERR:2'; exit 0 }",
    "  if($f.Length -eq 0){ 'ERR:3'; exit 0 }",
    "  if($f.Length -gt $max){ 'ERR:4'; exit 0 }",
    "  $mt=[Math]::Floor(($f.LastWriteTimeUtc-[DateTime]'1970-01-01').TotalSeconds);",
    "  $bt=[Math]::Floor(($f.CreationTimeUtc-[DateTime]'1970-01-01').TotalSeconds);",
    "  $cf=[IO.FileInfo]::new((Join-Path $d $c));",
    "  $cs=if($cf.Exists){$cf.Length}else{-1};",
    "  '{0}\t{1}\t{2}\t{3}\t{4}' -f $mt,$f.Length,$bt,$c,$cs",
    "}catch{ 'ERR:5' }",
  ].join("\n");
}

async function findIndexedCandidate(fs, appHomeDir, cacheDir, { src, machine, maxBytes = Infinity }) {
  const index = await readIndex(fs, indexPathOf(appHomeDir));
  const matches = index.entries
    .filter((e) => e &&
      e.original === src &&
      (e.machine ?? null) === machine &&
      Number(e.mtimeSec) > 0 &&
      Number(e.bytes) > 0 &&
      Number(e.bytes) <= maxBytes &&
      !(e.format === "mp4" && !e.cacheFile.endsWith(".mp4")))
    .sort((a, b) => (Number(b.lastAccessedAt) || 0) - (Number(a.lastAccessedAt) || 0));
  for (const e of matches) {
    if (await fs.exists(`${cacheDir}/${e.cacheFile}`)) return e;
  }
  return null;
}

async function stageLocalWindows(target, deps, cacheDir, deadlineMs) {
  const { exec, fs } = deps;
  const src = target.pathOrUrl;
  const maxBytes = MAX_LOCAL_BYTES; // route-based cap; the GIF limit is content-based
  const limitError = "local image exceeds 25 MiB limit";
  // Check local index for an existing cached copy first: on a hit, one light
  // PowerShell stat confirms (mtime, size, cached length) with zero alloc/copy.
  // On a miss, skip straight to alloc + copy so cold loads keep 2 calls.
  const cand = await findIndexedCandidate(fs, deps.appHomeDir, cacheDir, { src, machine: null, maxBytes });
  if (cand) {
    const statRes = await exec("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
        buildWindowsStatCommand(utf8ToBase64(src), utf8ToBase64(cacheDir), cand.cacheFile, maxBytes)],
      { timeout: timeoutFor(deadlineMs, 15000) });
    if (statRes && statRes.code === 0) {
      const out = String(statRes.stdout || "").trim();
      if (out === "ERR:2" || out === "ERR:3") throw new Error("local image not found or unreadable");
      if (out === "ERR:4") throw new Error(limitError);
      if (!out.startsWith("ERR:")) {
        const parts = out.split(/\r?\n/)[0].split("\t");
        const mtimeSec = Math.floor(Number(parts[0]));
        const size = Number(parts[1]);
        const birthRaw = parts.length >= 3 ? Number(parts[2]) : NaN;
        const candName = parts.length >= 4 ? parts[3] : "";
        const candSize = parts.length >= 5 ? Number(parts[4]) : NaN;
        if (Number.isFinite(mtimeSec) && Number.isFinite(size) && size > 0 && size <= maxBytes) {
          const info = {
            mtimeSec,
            size,
            createdAtSec: Number.isFinite(birthRaw) && birthRaw > 0 ? Math.floor(birthRaw) : mtimeSec,
          };
          const cacheFile = makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
          const altCacheFile = extOf(src) === "mp4" ? null
            : makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size, formatExt: "mp4" });
          const hitName = (candName === cacheFile || (altCacheFile && candName === altCacheFile)) && candSize === info.size
            ? candName : null;
          if (hitName) {
            const hitDest = `${cacheDir}/${hitName}`;
            if (await fs.exists(hitDest)) {
              if (target.force !== true) {
                const fast = await tryFastCacheHit(fs, deps.appHomeDir, hitName, info);
                if (fast && (hitName !== altCacheFile || fast.meta?.format === "mp4")) return fast;
              }
              try {
                const hit = await validateImage(fs, hitDest);
                const formatOk = hitName === altCacheFile
                  ? hit.format === "mp4"
                  : !(hit.format === "mp4" && !cacheFile.endsWith(".mp4"));
                if (hit && hit.bytes === info.size && formatOk) {
                  return { cacheFile: hitName, info, meta: hit, tmp: null };
                }
              } catch (_) { /* corrupt / vanished hit: fall through to copy */ }
            }
          }
        }
      }
    }
  }
  // One PowerShell round-trip: stat, limit check and bounded copy together,
  // so limit errors stay distinguishable (ERR:2..ERR:5) from a success.
  const tmpName = windowsTmpName();
  const tmpPath = `${cacheDir}/${tmpName}`;
  // Whitelist guard BEFORE allocation: never create an unsafe path.
  if (!isTmpName(tmpName)) throw new Error("unsafe temp path");
  // Exclusive private temp creation (CreateNew throws when it already exists).
  const created = await exec("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", buildWindowsAllocTmpCommand(tmpName, cacheDir)],
    { timeout: timeoutFor(deadlineMs, 5000) });
  if (!created || created.code !== 0) throw new Error("could not allocate a private image temp file");
  // From here the private temp EXISTS. Every failure exit (copy error, over
  // limit, bad length, validation, timeout) must unlink it before rethrowing:
  // the outer caller's `finally` never sees this tmp on a stage() throw (#5).
  try {
    const res = await exec("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", buildWindowsStageCommand(utf8ToBase64(src), utf8ToBase64(tmpPath), maxBytes)],
      { timeout: timeoutFor(deadlineMs, 20000) });
    if (!res || res.code !== 0) throw new Error("local copy failed");
    const out = String(res.stdout || "").trim();
    if (out === "ERR:2" || out === "ERR:3") throw new Error("local image not found or unreadable");
    if (out === "ERR:4") throw new Error(limitError);
    if (out.startsWith("ERR:")) throw new Error("local copy failed");
    const parts = out.split(/\r?\n/)[0].split("\t");
    const mtimeSec = Math.floor(Number(parts[0]));
    const stagedSize = Number(parts[1]);
    const birthRaw = parts.length >= 3 ? Number(parts[2]) : NaN;
    const createdAtSec = Number.isFinite(birthRaw) && birthRaw > 0
      ? Math.floor(birthRaw)
      : (Number.isFinite(mtimeSec) ? mtimeSec : 0);
    if (!Number.isFinite(stagedSize) || stagedSize <= 0 || stagedSize > maxBytes) {
      throw new Error(limitError);
    }
    const meta = await validateImage(fs, tmpPath);
    if (meta.bytes !== stagedSize) throw new Error("local copy length mismatch");
    // Cache key uses the SOURCE version (mtime:size), so an unchanged local
    // image keeps the same cache key across installs (#3). Validated MP4
    // content commits under the .mp4 name even when the source name lies.
    return {
      cacheFile: makeCacheFileName({ kind: "file", machine: null, pathOrUrl: src, mtimeSec: Number.isFinite(mtimeSec) ? mtimeSec : 0, size: stagedSize, formatExt: meta.format === "mp4" ? "mp4" : null }),
      info: { mtimeSec: Number.isFinite(mtimeSec) ? mtimeSec : 0, size: stagedSize, createdAtSec },
      meta,
      tmp: tmpPath,
    };
  } catch (e) {
    try { await fs.unlink(tmpPath); } catch (_) { /* best effort */ }
    throw e;
  }
}

/** Pure QuickJS base64 (needed by the Windows staging path too). */
export function utf8ToBase64(str) {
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
  const maxBytes = MAX_REMOTE_BYTES; // route-based cap; the GIF limit is content-based
  // When an indexed <=4 MiB cached copy exists locally, pass its (mtime, size)
  // to the remote probe so unchanged files reply with `#hit` (zero image transfer).
  const cand = await findIndexedCandidate(fs, deps.appHomeDir, cacheDir, { src, machine, maxBytes: CHUNK_BYTES });
  const probeArgs = ["-c", REMOTE_PROBE_SMALL, "loupe-remote", src, String(CHUNK_BYTES)];
  if (cand) probeArgs.push(String(Math.floor(Number(cand.mtimeSec))), String(Number(cand.bytes)));
  let probe = await exec("sh", probeArgs,
    { on: machine, timeout: timeoutFor(deadlineMs, 20000) });
  if (probe.code === 4) {
    // Large file chunk path: first get the real size, then read bounded chunks.
    const sizeProbe = await exec("sh", ["-c", STAT_ONLY_SCRIPT, "loupe-size", src],
      { on: machine, timeout: timeoutFor(deadlineMs, 15000) });
    const info = statLine(sizeProbe.stdout);
    if (!info || info.size > maxBytes) throw new Error("remote image exceeds 20 MiB limit");
    const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
    const dest = `${cacheDir}/${cacheFile}`;
    // Same .mp4-name rule as the local path: misnamed MP4 sources commit under
    // the .mp4 name; probe that alternate so repeat views fast-hit.
    const altCacheFile = extOf(src) === "mp4" ? null
      : makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size, formatExt: "mp4" });
    const destAlt = altCacheFile ? `${cacheDir}/${altCacheFile}` : null;
    if (await fs.exists(dest)) {
      // Same FULL-size rule as the local hit: verify actual on-disk byte length
      // first so a truncated 0B/24B copy is always re-read and repaired (#1),
      // then reuse fastHit metadata throttling when the copy is complete.
      try {
        const m = await validateImage(fs, dest);
        // A wrong-ext MP4 hit is never reusable: re-stage under the .mp4 name.
        if (m && m.bytes === info.size && !(m.format === "mp4" && !cacheFile.endsWith(".mp4"))) {
          if (target.force !== true) {
            const fast = await tryFastCacheHit(fs, deps.appHomeDir, cacheFile, info);
            if (fast) return fast;
          }
          return { cacheFile, info, meta: m, tmp: null };
        }
      } catch (_) { /* corrupt / vanished hit: re-stage below, then overwrite */ }
    }
    // Independent probe (NOT an else-if): a legacy wrong-ext copy can still be
    // present while the .mp4 alternate exists; skipping it here would re-pull
    // the source on every visit. The alternate hits ONLY on validated MP4
    // content, never on a same-length renamed PNG.
    if (destAlt && await fs.exists(destAlt)) {
      try {
        const m = await validateImage(fs, destAlt);
        if (m && m.bytes === info.size && m.format === "mp4") {
          if (target.force !== true) {
            const fast = await tryFastCacheHit(fs, deps.appHomeDir, altCacheFile, info);
            if (fast) return fast;
          }
          return { cacheFile: altCacheFile, info, meta: m, tmp: null };
        }
      } catch (_) { /* corrupt / vanished alternate: re-stage below */ }
    }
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
    checkGifSize(bigMeta, total.length);
    // Validated MP4 content always commits under the .mp4 name.
    return { cacheFile: bigMeta.format === "mp4" && altCacheFile ? altCacheFile : cacheFile, info, meta: { ...bigMeta, bytes: total.length }, bytes: total };
  }
  if (probe.code !== 0) throw new Error("remote image not found or unreadable");
  let head = probe.stdout.split("\n")[0];
  let b64 = probe.stdout.slice(head.length + 1);
  let info = statLine(head + "\n");
  if (!info) throw new Error("could not stat remote image");
  if (b64.trim() === "#hit") {
    const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size });
    const altCacheFile = extOf(src) === "mp4" ? null
      : makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size, formatExt: "mp4" });
    const hitName = cand && (cand.cacheFile === cacheFile || (altCacheFile && cand.cacheFile === altCacheFile))
      ? cand.cacheFile : null;
    if (hitName) {
      const hitDest = `${cacheDir}/${hitName}`;
      if (await fs.exists(hitDest)) {
        if (target.force !== true) {
          const fast = await tryFastCacheHit(fs, deps.appHomeDir, hitName, info);
          if (fast && (hitName !== altCacheFile || fast.meta?.format === "mp4")) return fast;
        }
        try {
          const m = await validateImage(fs, hitDest);
          const formatOk = hitName === altCacheFile
            ? m.format === "mp4"
            : !(m.format === "mp4" && !cacheFile.endsWith(".mp4"));
          if (m && m.bytes === info.size && formatOk) return { cacheFile: hitName, info, meta: m, tmp: null };
        } catch (_) { /* corrupt / vanished hit: fall back to full remote transfer */ }
      }
    }
    probe = await exec("sh", ["-c", REMOTE_PROBE_SMALL, "loupe-remote", src, String(CHUNK_BYTES)],
      { on: machine, timeout: timeoutFor(deadlineMs, 20000) });
    if (probe.code !== 0) throw new Error("remote image not found or unreadable");
    head = probe.stdout.split("\n")[0];
    b64 = probe.stdout.slice(head.length + 1);
    info = statLine(head + "\n");
    if (!info) throw new Error("could not stat remote image");
  }
  const bytes = base64ToBytes(b64);
  if (bytes.length !== info.size) throw new Error("remote transfer length mismatch");
  const meta = parseImageMeta(bytes);
  if (!meta) throw new Error("not a supported image (invalid header)");
  // Validated MP4 content commits under the .mp4 name even when the source
  // name lies; real images keep the source extension (existing behavior).
  const cacheFile = makeCacheFileName({ kind: "file", machine, pathOrUrl: src, mtimeSec: info.mtimeSec, size: info.size, formatExt: meta.format === "mp4" ? "mp4" : null });
  return { cacheFile, info, meta: { ...meta, bytes: bytes.length }, bytes };
}

// Cached absolute path to the Windows system curl.exe (resolved once per realm).
let WINDOWS_CURL = null;

/**
 * Resolve the REAL Windows system curl.exe path. `$env:SystemRoot` may not be
 * C:\Windows, so never hardcode it. An injected `deps.systemCurl` wins; else
 * ask the host's PowerShell once and cache the result for this QuickJS realm.
 */
async function resolveWindowsCurl(exec, deps, deadlineMs) {
  if (deps.systemCurl) return String(deps.systemCurl);
  if (WINDOWS_CURL) return WINDOWS_CURL;
  const r = await exec("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command",
      "[IO.Path]::Combine($env:SystemRoot,'System32','curl.exe')"],
    { timeout: timeoutFor(deadlineMs, 5000) });
  const p = String((r && r.stdout) || "").trim().split(/\r?\n/)[0];
  if (!r || r.code !== 0 || !p || !/curl\.exe$/i.test(p)) {
    throw new Error("could not resolve the Windows system curl.exe");
  }
  WINDOWS_CURL = p;
  return p;
}

/**
 * Download an HTTP(S) URL with curl, restricted protocols and file size.
 * Unix uses `curl`; Windows uses the resolved `$env:SystemRoot\System32\curl.exe`.
 */
async function stageUrl(target, deps, cacheDir, deadlineMs, platform) {
  const { exec, fs } = deps;
  const url = target.pathOrUrl;
  const maxBytes = MAX_REMOTE_BYTES; // route-based cap; the GIF limit is content-based
  let tmpName = null;
  if (!/^https?:\/\/[^\s]+$/i.test(url) || /[\x00-\x1f]/.test(url)) throw new Error("invalid http(s) URL");
  // Windows: use a CONTROLLED absolute System32 curl.exe so a rogue
  // `curl.exe` earlier on PATH (e.g. Git for Windows) can never be picked up.
  // Never hardcode C:\Windows: the system drive/System32 differs on some
  // hosts. Ask the host's own PowerShell for the real path once (#9).
  const curl = platform === "windows"
    ? await resolveWindowsCurl(exec, deps, deadlineMs)
    : "curl";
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
      "--max-time", "20", "--max-filesize", String(maxBytes),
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
    }).replace(/\.(png|jpg|jpeg|webp|gif|svg|mp4)\.(png|jpg|jpeg|webp|gif|svg|mp4)$/, `.${detectedExt}`)
      .replace(/\.(png|jpg|jpeg|webp|gif|svg|mp4)$/, `.${detectedExt}`);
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
 * another transfer is mid-flight must never unlink a LIVE temp. Age is the
 * safety property: every generated temp encodes its creation millisecond in
 * its NAME, so this reaper needs only `readdir` (the host has no `stat`). A
 * temp younger than TMP_GRACE_MS belongs to a transfer that may still be
 * running and is left alone. The exact regex also guarantees a user file that
 * merely shares the prefix (e.g. `.tmp-loupe-my-note.txt`) is NEVER touched.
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
    const m = GENERATED_TMP_RE.exec(name);
    if (!m) continue; // not an exactly-generated temp: preserve user files
    if (deadlineMs != null && remainingMs(deadlineMs) <= 0) break;
    const ts = Number(m[1]);
    if (!Number.isFinite(ts)) continue;
    if (now - ts < TMP_GRACE_MS) continue; // live / too young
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
      const weakAttr = target.weakAttribution === true;
      const cleanTargetProg = sanitizeProgram(target.program);
      const needsCommitForFastHit = (hit) => {
        const idx = hit.indexed;
        if (!idx) return true;
        if (target.previewOnly !== true && idx.previewOnly === true) return true;
        const cleanIdxProg = sanitizeProgram(idx.program);
        if (weakAttr) {
          if (target.terminal && !idx.terminal) return true;
          if (cleanTargetProg && !cleanIdxProg) return true;
        } else {
          if (target.terminal && target.terminal !== idx.terminal) return true;
          if (cleanTargetProg && (!cleanIdxProg || (cleanTargetProg.icon && !cleanIdxProg.icon) || cleanTargetProg.key !== cleanIdxProg.key)) return true;
        }
        if (target.raw && (weakAttr ? !idx.raw : target.raw !== idx.raw)) return true;
        if (hit.info?.createdAtSec > 0 && !idx.createdAtSec) return true;
        if (Date.now() - (Number(idx.lastAccessedAt) || 0) >= ACCESS_TOUCH_INTERVAL_MS) return true;
        return false;
      };
      if (staged.fastHit && !needsCommitForFastHit(staged)) {
        if (await deps.fs.exists(`${cacheDir}/${staged.cacheFile}`)) {
          if (budgetSpent(deadline)) throw new Error("image transfer budget exhausted");
          const idx = staged.indexed;
          const cleanIdxProg = sanitizeProgram(idx.program);
          return {
            cacheFile: staged.cacheFile,
            relPath: `data/loupe/${staged.cacheFile}`,
            createdAtSec: staged.info?.createdAtSec || Number(idx.createdAtSec) || Number(idx.mtimeSec) || 0,
            mtimeSec: staged.info?.mtimeSec || Number(idx.mtimeSec) || 0,
            firstCachedAt: Number(idx.firstCachedAt) || Number(idx.lastAccessedAt) || 0,
            lastAccessedAt: Number(idx.lastAccessedAt) || 0,
            terminal: weakAttr ? (idx.terminal || target.terminal || null) : (target.terminal || idx.terminal || null),
            raw: weakAttr ? (idx.raw || target.raw || null) : (target.raw || idx.raw || null),
            program: weakAttr ? (cleanIdxProg || cleanTargetProg || null) : (cleanTargetProg || cleanIdxProg || null),
            bytes: staged.meta.bytes || 0,
            ...staged.meta,
            displayPath: target.pathOrUrl,
            sourceTag: target.label || (target.machine ? `remote:${target.machine}` : "file"),
            machine: target.machine ?? null,
            cachedAt: Number(idx.lastAccessedAt) || Date.now(),
          };
        }
        staged = await stage();
      }
      let result;
      try {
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
      } finally {
        // Whoever owns a staged private tmp cleans it here: on success it was
        // already copied to the formal name, on any failure (including a
        // budget expiry inside the queue) no orphan may remain (#8).
        if (staged && staged.tmp) {
          try { await deps.fs.unlink(staged.tmp); } catch (_) { /* already gone */ }
        }
      }
      const { cacheFile, meta, record } = result;
      return {
        cacheFile,
        relPath: `data/loupe/${cacheFile}`,
        createdAtSec: record?.createdAtSec ?? (staged.info ? staged.info.createdAtSec : 0),
        mtimeSec: record?.mtimeSec ?? (staged.info ? staged.info.mtimeSec : 0),
        firstCachedAt: record?.firstCachedAt || 0,
        lastAccessedAt: record?.lastAccessedAt || Date.now(),
        terminal: record?.terminal || null,
        raw: record?.raw || null,
        program: weakAttr
          ? (sanitizeProgram(record?.program) || cleanTargetProg || null)
          : (cleanTargetProg || sanitizeProgram(record?.program) || null),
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
      // evictLocked chains the expected snapshot across its saves and returns
      // the last text written; use it for the final unconditional save.
      const expected = await evictLocked(fs2, ctx, index, protect, index.rawText);
      await ctx.save(index, expected);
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
        await ctx.save(index, index.rawText);
      }
      return deleted;
    }, deadline);
    return deleted;
  })();
}

/**
 * Promote a preview-only index entry into viewing history WITHOUT any transfer:
 * the cached copy must still exist, so the caller can open it instantly instead
 * of re-downloading (remote SSH pull, Windows PowerShell copy) or failing when
 * the original is gone. Returns true when the entry is (now) real history.
 */
export function promoteCachedEntry(cacheFile, deps, deadlineMs = null) {
  const deadline = deadlineMs == null ? defaultDeadline() : deadlineMs;
  return (async () => {
    if (!deps || !deps.appHomeDir || !isGeneratedCacheName(cacheFile)) return false;
    return await serialTx(deps, async (fs2, ctx) => {
      if (!(await fs2.exists(`${ctx.dir}/${cacheFile}`))) return false;
      const index = await readIndex(fs2, ctx.indexPath);
      const entry = index.entries.find((x) => x.cacheFile === cacheFile);
      if (!entry) return false;
      if (entry.previewOnly === true) {
        entry.previewOnly = false;
        entry.lastAccessedAt = Date.now();
        await ctx.save(index, index.rawText);
      }
      return true;
    }, deadline);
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
      let expected = index.rawText;
      let names;
      // A FAILED enumeration is not an empty directory: treating it as one
      // would commit an empty index and drop the accounting (and quota) for
      // copies we could not even see. Only ENOENT really means "nothing there";
      // anything else keeps the current snapshot and reports the error (#5).
      try { names = await fs2.readdir(ctx.dir); }
      catch (e) {
        if (!isMissingPathError(e)) throw new Error("cache enumeration failed: " + errText(e));
        names = [];
      }
      for (const name of names) {
        if (!isGeneratedCacheName(name)) continue;
        if (ctx.spent()) break;
        try { await fs2.unlink(`${ctx.dir}/${name}`); removed++; } catch (_) { continue; }
        index.entries = index.entries.filter((e) => e.cacheFile !== name);
        expected = await ctx.save(index, expected);
      }
      // After clearing, drop index entries whose file is gone (covers residue
      // that survived a failed unlink earlier and entries never re-checked).
      // A failed re-read must NOT become "nothing is left": that would drop
      // still-present residue from the index. Keep the last committed snapshot
      // and surface the error instead (#5).
      let after;
      try { after = new Set(await fs2.readdir(ctx.dir)); }
      catch (e) {
        if (!isMissingPathError(e)) throw new Error("cache enumeration failed: " + errText(e));
        after = new Set();
      }
      const remaining = index.entries.filter((e) => after.has(e.cacheFile));
      const out = { entries: remaining };
      await ctx.save(out, expected);
      return removed;
    }, deadline);
    return removed;
  })();
}
