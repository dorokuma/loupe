// Loupe: right-side "recent images" panel + draggable floating window.
// Pure QuickJS ESM. All process/file work happens via injected herdr APIs only.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import {
  theme, settings, props, checking, run, closeOverlay, openOverlay,
  exec, hc, home, appHome, shared, setShared, notify, focused, spaces,
  panes, terminals, terminalRows, nextCommand,
  layout, window as herdrWindow, writeTextFile,
} from "herdr";
import * as fs from "fs/promises";
import { discoverRecentImages, extractAgyConversationId, buildTerminalConvMap } from "./discover.js";
import { cacheImageSource, deleteCachedEntry, clearAllCache, promoteCachedEntry, sanitizeProgram, utf8ToBase64, psQuote, MAX_GIF_BYTES, MAX_LOCAL_BYTES, MAX_REMOTE_BYTES, isGeneratedCacheName } from "./cache.js";
import { computeFitBox, computeInitialWindowSize, parseImageMeta } from "./image-meta.js";

const ICON = (name) => `mods/loupe/icons/${name}.svg`;

function cleanAppHome() {
  return String(appHome() ?? "").replace(/[\\/]+$/, "");
}

function isVideoItem(item, pv = null) {
  const format = String(pv?.format || item?.format || "").toLowerCase();
  return format ? format === "mp4" : /\.mp4$/i.test(String(item?.displayPath || item?.pathOrUrl || "").replace(/[?#].*$/, ""));
}
function isGifItem(item, pv = null) {
  const format = String(pv?.format || item?.format || "").toLowerCase();
  return format ? format === "gif" : /\.gif$/i.test(String(item?.displayPath || item?.pathOrUrl || "").replace(/[?#].*$/, ""));
}
function isOversizedGif(item, pv = null) {
  return isGifItem(item, pv) && (Number(pv?.bytes || item?.bytes) || 0) > MAX_GIF_BYTES;
}
function hasValidCachedMeta(item) {
  return Boolean(item?.cacheFile && item.relPath && (item.width > 0 || item.format === "mp4"));
}

// Only a generated MP4 directly under this client's cache may be launched.
function externalCachePath(item) {
  const root = cleanAppHome();
  const name = item?.cacheFile;
  if (!isGeneratedCacheName(name) || !name.endsWith(".mp4") || item.relPath !== `data/loupe/${name}`) throw new Error("Unsafe MP4 cache path");
  const absolute = localPlatform() === "windows" ? /^[A-Za-z]:[\\/]/.test(root) : root.startsWith("/");
  if (!absolute || /[\x00-\x1f]/.test(root) || root.split(/[\\/]/).some((part) => part === "." || part === "..")) {
    throw new Error("Cannot resolve an absolute local cache path for external playback");
  }
  const path = `${root}/data/loupe/${name}`;
  return localPlatform() === "windows" ? path.replace(/\//g, "\\") : path;
}

async function resolveExternalMedia(item, pv, stale, deadline) {
  const deps = { exec, fs, appHomeDir: cleanAppHome(), platform: localPlatform(), writeTextFile };
  // Validate the root before starting any transfer, not after its side effects.
  externalCachePath({ cacheFile: "000000000000-media.mp4", relPath: "data/loupe/000000000000-media.mp4" });
  let full = hasValidCachedMeta(pv) ? pv : item;
  if (hasValidCachedMeta(full)) {
    // A pointer that is not a generated .mp4 name (legacy wrong-ext entry,
    // mismatched relPath) is NOT a hard error: fall through and re-cache from
    // the source below, which now always names validated MP4 copies .mp4.
    let cachedPath = null;
    try { cachedPath = externalCachePath(full); } catch (_) { cachedPath = null; }
    const exists = cachedPath ? await fs.exists(cachedPath) : false;
    if (stale()) return null;
    let cachedOk = false;
    if (cachedPath && exists) {
      // Cap matching the SOURCE route: remote/URL 20 MiB, local 25 MiB. A
      // known record length must match the on-disk bytes exactly, so a
      // truncated or replaced copy never reaches the player. The URL test
      // uses the SAME source fallback as the re-cache below: a floating-window
      // URL item arrives from cacheImageSource with ONLY displayPath.
      const srcUrl = item.pathOrUrl || item.displayPath || "";
      const limit = item.machine || item.kind === "url" || /^https?:\/\//i.test(srcUrl)
        ? MAX_REMOTE_BYTES : MAX_LOCAL_BYTES;
      let bytes = null;
      try { bytes = await fs.readFile(cachedPath); } catch (_) { bytes = null; }
      if (stale()) return null;
      const known = Number(full.bytes) || 0;
      cachedOk = Boolean(bytes) && bytes.length > 0 && bytes.length <= limit &&
        (known === 0 || bytes.length === known) &&
        parseImageMeta(bytes)?.format === "mp4";
      if (!cachedOk) {
        // Corrupt/truncated cache: drop it so the re-cache below cannot
        // fast-hit the same broken bytes, then repair from the source.
        try { await deleteCachedEntry(full.cacheFile, deps, deadline); } catch (_) { /* best effort */ }
        if (stale()) return null;
      }
    }
    if (cachedOk) {
      const promoted = await promoteCachedEntry(full.cacheFile, deps, deadline);
      if (stale()) return null;
      if (promoted) return cachedPath;
    }
  }
  full = await cacheImageSource({
    kind: item.kind || "file", pathOrUrl: item.pathOrUrl || item.displayPath,
    machine: item.machine ?? null, label: item.source,
    terminal: item.terminal || null, raw: item.raw || null, program: sanitizeProgram(item.program),
  }, deps, deadline);
  if (stale()) return null;
  if (full.format !== "mp4") throw new Error("Not a supported MP4 container");
  return externalCachePath(full);
}

// Best-effort substitution guard (NOT a TOCTOU elimination): the cache file
// must be a regular, readable, single-link local file before the launcher sees
// it - a symlink or a hard-linked copy could point outside the cache dir.
const LINUX_OPEN_MEDIA_SCRIPT =
  'p=$1; [ -f "$p" ] && [ ! -L "$p" ] && [ -r "$p" ] || exit 2; ' +
  '[ "$(stat -c %h "$p" 2>/dev/null)" = "1" ] || exit 2; ' +
  '[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || exit 5; ' +
  'command -v xdg-open >/dev/null 2>&1 || exit 127; ' +
  'xdg-open "$p" </dev/null >/dev/null 2>&1 & pid=$!; ' +
  'for _ in 1 2 3 4; do ' +
  'if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; exit $?; fi; ' +
  'sleep 0.1 2>/dev/null || { sleep 1; break; }; done; ' +
  'if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; exit $?; fi; exit 0';

// macOS wrapper: same regular-file / non-link / single-link guard as Linux,
// then exec open with the path as a POSITIONAL argument (never interpolated).
const MACOS_OPEN_MEDIA_SCRIPT =
  'p=$1; [ -f "$p" ] && [ ! -L "$p" ] && [ -r "$p" ] || exit 2; ' +
  '[ "$(stat -f %l "$p" 2>/dev/null)" = "1" ] || exit 2; ' +
  'exec open -- "$p"';

// Win32 hard-link guard (parity with Linux `stat -c %h` / macOS `stat -f %l`):
// a small compiled P/Invoke opens the file with CreateFile(FILE_READ_ATTRIBUTES,
// FILE_SHARE_READ|WRITE|DELETE, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS),
// reads BY_HANDLE_FILE_INFORMATION.nNumberOfLinks and always CloseHandles.
// 0 = single-link regular file; 2 = cannot open/read; 6 = link count != 1.
const WINDOWS_LINK_CHECK_CS = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class LoupeLinkCheck {",
  '  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]',
  "  public static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);",
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  "  public static extern bool GetFileInformationByHandle(IntPtr hFile, out BY_HANDLE_FILE_INFORMATION lpInformation);",
  '  [DllImport("kernel32.dll", SetLastError=true)]',
  "  public static extern bool CloseHandle(IntPtr hObject);",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct BY_HANDLE_FILE_INFORMATION {",
  "    public uint dwFileAttributes;",
  "    public uint ftCreationTimeLow; public uint ftCreationTimeHigh;",
  "    public uint ftLastAccessTimeLow; public uint ftLastAccessTimeHigh;",
  "    public uint ftLastWriteTimeLow; public uint ftLastWriteTimeHigh;",
  "    public uint dwVolumeSerialNumber;",
  "    public uint nFileSizeHigh; public uint nFileSizeLow;",
  "    public uint nNumberOfLinks;",
  "    public uint nFileIndexHigh; public uint nFileIndexLow;",
  "  }",
  "  public static int Run(string path) {",
  "    IntPtr h = CreateFile(path, 0x80u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero);",
  "    if (h == new IntPtr(-1)) return 2;",
  "    try {",
  "      BY_HANDLE_FILE_INFORMATION info;",
  "      if (!GetFileInformationByHandle(h, out info)) return 2;",
  "      if (info.nNumberOfLinks != 1u) return 6;",
  "      return 0;",
  "    } finally { CloseHandle(h); }",
  "  }",
  "}",
].join("\n");

function buildWindowsOpenMediaCommand(path) {
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop';",
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(utf8ToBase64(path))}'));`,
    "if(-not [IO.Path]::IsPathRooted($p)){ [Console]::Error.WriteLine('MP4 file not found'); exit 2 };",
    "try{",
    "  if(-not [IO.File]::Exists($p)){ [Console]::Error.WriteLine('MP4 file not found'); exit 2 };",
    "  if(([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0){ [Console]::Error.WriteLine('MP4 cache file is a link, not a regular file'); exit 6 };",
    "}catch{ [Console]::Error.WriteLine('MP4 file not found'); exit 2 };",
    // Hard-link count guard: compile the P/Invoke helper and require exactly
    // one link. Any failure exits non-zero with an explicit message.
    "$cs=@'",
    WINDOWS_LINK_CHECK_CS,
    "'@",
    "$n=0",
    "try{ Add-Type -TypeDefinition $cs -Language CSharp -ErrorAction Stop; $n=[LoupeLinkCheck]::Run($p) }",
    "catch{ [Console]::Error.WriteLine('MP4 cache file link check failed'); exit 4 };",
    "if($n -eq 6){ [Console]::Error.WriteLine('MP4 cache file is a link, not a regular file'); exit 6 };",
    "if($n -ne 0){ [Console]::Error.WriteLine('MP4 cache file could not be opened'); exit 2 };",
    "try{ Start-Process -FilePath $p | Out-Null; exit 0 } catch{ [Console]::Error.WriteLine($_.Exception.Message); exit 3 }",
  ].join("\n");
}

async function openExternalMediaPath(path) {
  if (checking?.()) return;
  const platform = localPlatform();
  let result;
  if (platform === "windows") {
    result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsOpenMediaCommand(path)], { timeout: 8000 });
  } else if (platform === "macos") {
    result = await exec("sh", ["-c", MACOS_OPEN_MEDIA_SCRIPT, "loupe-open-media", path], { timeout: 8000 });
  } else {
    result = await exec("sh", ["-c", LINUX_OPEN_MEDIA_SCRIPT, "loupe-open-media", path], { timeout: 8000 });
  }
  if (result?.code === 0) return;
  const stderr = String(result?.stderr || "").trim();
  if (platform === "linux") {
    const errors = {
      2: "MP4 file not found or unreadable",
      5: "Cannot open external video player: no graphical display session (DISPLAY / WAYLAND_DISPLAY)",
      127: "No external launcher found: install xdg-utils (xdg-open) and a video player",
      3: "No default external video player is configured for MP4",
    };
    throw new Error(errors[result?.code] || stderr || "External video player failed to launch");
  }
  if (platform === "windows" && result?.code === 2) throw new Error("MP4 file not found on disk");
  if (platform === "windows" && result?.code === 6) throw new Error("MP4 cache file is not a regular file");
  if (platform === "macos" && result?.code === 2) throw new Error("MP4 file not found or unreadable");
  if (/no application knows how to open|unable to find application|no application is associated/i.test(stderr)) {
    throw new Error(`No default external video player is configured for MP4 on ${platform === "macos" ? "macOS" : "Windows"}`);
  }
  throw new Error(stderr || "Could not open MP4 in external video player");
}

function isDarkTheme(t) {
  const hex = String(t?.background || "").trim();
  const m = hex.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (m) {
    const h = m[1].length === 3 ? m[1].replace(/(.)/g, "$1$1") : m[1].slice(0, 6);
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
  }
  try { return settings?.()?.appearance === "dark"; } catch (_) { return true; }
}

function loupeLogo(t, size) {
  return image(ICON(isDarkTheme(t) ? "logo-dark" : "logo-light")).w(size).h(size).flex_none();
}
const PANEL_REFRESH_MS = 5000;
const PREVIEW_BUDGET_MS = 25000;
const PREVIEW_STAGE_H = 180;

// A GIF can sit frozen on its first frame when the OS has reduced motion on
// or the Herdr window lacks focus. The floating window points at the fix in
// one dim line; the tooltip carries the per-platform setting paths.
const GIF_MOTION_HINT = "GIF not animating? Turn on system animations, then restart Herdr.";
const GIF_MOTION_TOOLTIP = "Windows: Settings → Accessibility → Visual effects → Animation effects (off by default on Windows 11). macOS: System Settings → Accessibility → Display → turn off Reduce motion. Restart Herdr after changing either; Linux follows the system setting live.";

/**
 * focused() has no `machine` field. Resolve the real machine through the
 * focused space (spaces() exposes `machine`: string | null). null = this
 * computer; a remote name makes exec/fs routes use herdr-core on that host.
 */
function focusedMachine() {
  try {
    const f = focused?.();
    if (!f) return null;
    const list = typeof spaces === "function" ? spaces() : [];
    const space = list.find((s) => s && s.id === f.space);
    return space && typeof space.machine === "string" ? space.machine : null;
  } catch (_) { return null; }
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}
function fmtAgo(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return "";
  const d = Math.max(0, Math.floor(Date.now() / 1000 - s));
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return `${Math.floor(d / 86400)}d ago`;
}
function displayTimeSec(item, pv = null) {
  if (!item && !pv) return 0;
  const preferPv = pv && !item?.hasRealStat;
  const mt = Number(preferPv ? (pv.mtimeSec || item?.mtimeSec) : (item?.mtimeSec || pv?.mtimeSec)) || 0;
  if (mt > 0) return Math.floor(mt);
  const ct = Number(preferPv ? (pv.createdAtSec || item?.createdAtSec) : (item?.createdAtSec || pv?.createdAtSec)) || 0;
  if (ct > 0) return Math.floor(ct);
  const fc = Number(preferPv ? (pv.firstCachedAt || item?.firstCachedAt) : (item?.firstCachedAt || pv?.firstCachedAt)) || 0;
  if (fc > 0) return Math.floor(fc / 1000);
  return 0;
}
function fmtDateTime(sec) {
  const s = Number(sec) || 0;
  if (s <= 0 || typeof Date !== "function") return null;
  const d = new Date(s * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function shortTerminalId(tid) {
  const s = String(tid || "").trim();
  if (!s) return "";
  const slash = s.lastIndexOf("/");
  const tail = slash >= 0 ? s.slice(slash + 1) : s;
  return tail.length > 7 ? tail.slice(0, 7) : tail;
}
function liveTerminalContext() {
  const liveTerms = (() => { try { return typeof terminals === "function" ? (terminals() || []) : []; } catch (_) { return []; } })();
  const livePanes = (() => { try { return typeof panes === "function" ? (panes() || []) : []; } catch (_) { return []; } })();
  const byAddr = new Map();
  for (const term of liveTerms) {
    if (!term?.address) continue;
    byAddr.set(term.address, { terminal: term, pane: null, program: sanitizeProgram(term.program) });
  }
  for (const pane of livePanes) {
    if (!pane?.terminal) continue;
    const paneProg = sanitizeProgram(pane.program);
    const prev = byAddr.get(pane.terminal);
    if (prev) {
      prev.pane = pane;
      if (!prev.program && paneProg) prev.program = paneProg;
    } else {
      byAddr.set(pane.terminal, { terminal: null, pane, program: paneProg });
    }
  }
  const mergedTerminals = liveTerms.map((term) => {
    const info = byAddr.get(term?.address);
    const mergedProg = sanitizeProgram(term?.program) || info?.program || null;
    const mergedCwd = term?.cwd || info?.pane?.cwd || null;
    if (mergedProg !== term?.program || mergedCwd !== term?.cwd) {
      return { ...term, program: mergedProg, cwd: mergedCwd };
    }
    return term;
  });
  for (const [addr, info] of byAddr) {
    if (!info.terminal && info.pane) {
      mergedTerminals.push({ address: addr, cwd: info.pane.cwd || null, program: info.program, state: "live" });
    }
  }
  const { convToTerminal, terminalToConvs } = buildTerminalConvMap(mergedTerminals);
  return { liveTerms, livePanes, mergedTerminals, byAddr, convToTerminal, terminalToConvs };
}
function resolveItemBadge(item, liveCtx, focusTerm, t) {
  const convId = item?.convId || extractAgyConversationId(item?.pathOrUrl || item?.displayPath);
  const terminal = item?.terminal || (convId ? liveCtx.convToTerminal.get(convId) : null) || null;
  const liveInfo = terminal ? liveCtx.byAddr.get(terminal) : null;
  const fallbackAgy = (item?.source === "agy" || convId)
    ? { key: "antigravity", name: "Antigravity", icon: "icons/antigravity.svg", tint: false }
    : null;
  const program = sanitizeProgram(liveInfo?.program) || sanitizeProgram(item?.program) || sanitizeProgram(fallbackAgy);
  const isCurrent = Boolean(terminal && focusTerm && terminal === focusTerm);
  const isLive = Boolean(liveInfo);
  let label;
  if (terminal) label = shortTerminalId(terminal);
  else if (item?.source === "agy" || convId) label = "AGY";
  else if (item?.kind === "url") label = "URL";
  else if (item?.source === "cwd") label = "CWD";
  else if (item?.source === "hist") label = "HIST";
  else label = String(item?.source || "FILE").toUpperCase().slice(0, 4);
  const color = isCurrent ? t.accent : (isLive ? t.muted : t.dim);
  const where = liveInfo?.terminal?.labels?.where || liveInfo?.pane?.name || null;
  return { terminal, convId, program, label, color, isCurrent, isLive, where };
}
function renderBadgeIcon(badge, item, t, size = 14) {
  if (badge?.program?.icon) {
    return badge.program.tint
      ? svg(badge.program.icon).size(size).flex_none().text_color(badge.isCurrent ? t.accent : t.muted)
      : image(badge.program.icon).size(size).flex_none();
  }
  if (item?.kind === "url") return image(ICON("src-url")).size(size).flex_none();
  if (item?.source === "cwd") return image(ICON("src-cwd")).size(size).flex_none();
  if (badge?.terminal || item?.source === "terminal") return image(ICON("src-term")).size(size).flex_none();
  if (item?.source === "hist") return image(ICON("src-hist")).size(size).flex_none();
  return image(ICON("src-cwd")).size(size).flex_none();
}
function formatItemTooltip(item, pv = null, badge = null) {
  if (!item) return "";
  const path = item.displayPath || item.pathOrUrl || "";
  const w = pv?.width || item.width || 0;
  const h = pv?.height || item.height || 0;
  const fmt = String(pv?.format || item.format || "").toUpperCase();
  const dimPart = isVideoItem(item, pv) ? `${w && h ? `${w}x${h} ` : ""}MP4 (external player)`
    : (w && h ? `${w}x${h}${fmt ? ` ${fmt}` : ""}` : (fmt || "Unknown size"));
  const bytes = pv?.bytes || item.bytes || 0;
  const src = item.sourceTag || item.source || (item.kind === "url" ? "url" : "file");
  const where = item.machine ? `${src} · remote:${item.machine}` : `${src} · local`;
  const lines = [
    baseName(path) || path,
    path,
    `${dimPart} · ${bytes ? fmtBytes(bytes) : "size unknown"} · ${where}`,
  ];
  const metaParts = [];
  if (badge?.program?.name) metaParts.push(`App: ${badge.program.name}`);
  if (badge?.terminal) {
    const tLabel = shortTerminalId(badge.terminal);
    metaParts.push(`Terminal: ${tLabel}${badge.where ? ` (${badge.where})` : ""}`);
  }
  if (metaParts.length > 0) lines.push(metaParts.join(" · "));
  const preferPv = pv && !item.hasRealStat;
  const created = fmtDateTime(preferPv ? (pv.createdAtSec || item.createdAtSec) : (item.createdAtSec || pv?.createdAtSec));
  const modified = fmtDateTime(preferPv ? (pv.mtimeSec || item.mtimeSec) : (item.mtimeSec || pv?.mtimeSec));
  const viewedMs = Math.max(Number(item.lastAccessedAt) || 0, Number(pv?.lastAccessedAt) || 0);
  const viewed = fmtDateTime(viewedMs > 0 ? Math.floor(viewedMs / 1000) : 0);
  if (created) lines.push(`Created: ${created}`);
  if (modified) lines.push(`Modified: ${modified}`);
  if (viewed) lines.push(`Last viewed: ${viewed}`);
  return lines.join("\n");
}
function baseName(p) {
  const s = String(p || "").replace(/[?#].*$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return i >= 0 ? s.slice(i + 1) : s;
}
function isVisibleInLayout(root, modName, fallback = true) {
  if (!root || typeof root !== "object") return fallback;
  let found = false, visible = false;
  const walk = (node, vis) => {
    if (!node || typeof node !== "object") return;
    const v = vis && node.hidden !== true;
    // The persistent sidebar trigger carries the SAME mod name; only the
    // gallery panel node decides visibility, never the always-on trigger.
    if (node.content && node.content.mod === modName && !(node.content.props && node.content.props.mode === "trigger")) { found = true; if (v) visible = true; }
    if (Array.isArray(node.children)) {
      const active = node.type === "stack" && typeof node.active === "string" ? node.active : "";
      for (const c of node.children) walk(c, active ? (v && c && c.id === active) : v);
    }
  };
  walk(root, true);
  return found ? visible : fallback;
}
function panelInLayout(fallback = true) {
  try { return isVisibleInLayout(layout?.(), "loupe", fallback); }
  catch (_) { return fallback; }
}
function panelVisible(fallback = true) {
  try {
    if (herdrWindow && herdrWindow()?.visible === false) return false;
    return panelInLayout(fallback);
  } catch (_) { return fallback; }
}
function zoom() {
  try { return Math.max(0.25, Number(settings?.()?.zoom) || 1); } catch (_) { return 1; }
}

/**
 * The LOCAL client platform: "windows" | "macos" | "linux" (default). Remote
 * work always goes through `exec(..., { on: machine })` on the target machine
 * and never consults this.
 */
function localPlatform() {
  try {
    const p = herdrWindow?.()?.platform;
    return p === "windows" ? "windows" : (p === "macos" ? "macos" : "linux");
  } catch (_) { return "linux"; }
}

/** A small text button used by the floating window's top bar. */
function barButton(t, id, txt, act, tip = "") {
  const el = div().id(id).h(26).min_w(30).px(8).rounded(6).flex_none()
    .flex().items_center().justify_center().text_size(12).text_color(t.foreground)
    .cursor_pointer().hover((s) => s.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => act(cx)).child(txt);
  if (tip) el.tooltip(tip).accessibility_label(tip);
  return el;
}

function keyName(e) {
  return String(e?.key || e?.keystroke || "").toLowerCase();
}

/** A BARE action key carries NO modifier at all. The host's `key` string
 *  never includes modifiers, so Shift+Space / Ctrl+Enter chords arrive with
 *  the same key name - only the full modifier fields can tell them apart. */
function isBare(e) {
  const m = e?.modifiers || {};
  return !(m.control || m.alt || m.platform || m.shift || m.function);
}

function isPlainSpace(e) {
  const key = keyName(e);
  return (key === "space" || key === " ") && isBare(e);
}

/**
 * Arrow-key direction: -1 left, 1 right, 0 neither. GPUI spells the arrow keys
 * "left" / "right"; the "arrow*" spellings are accepted too, so a host that
 * names them differently cannot silently disable paging.
 */
function arrowDir(e) {
  const raw = keyName(e).replace(/[^a-z]/g, "");
  if (raw === "left" || raw === "arrowleft") return -1;
  if (raw === "right" || raw === "arrowright") return 1;
  return 0;
}

/** A small icon button used in both modes. */
function iconButton(id, iconName, tip, onClick, t, opts = null) {
  const size = opts?.size || 26;
  const iconSize = opts?.iconSize || 15;
  const color = opts?.color || t.muted;
  const hoverColor = opts?.hoverColor || t.foreground;
  const el = div().id(id).size(size).rounded(opts?.rounded ?? 6).flex_none()
    .flex().items_center().justify_center()
    .text_color(color).cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(hoverColor))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => onClick(cx)).child(svg(ICON(iconName)).size(iconSize));
  if (tip) el.tooltip(tip).accessibility_label(tip);
  return el;
}

function revealTooltipFor(item, pv = null) {
  if (!item) return "Reveal";
  const target = item.displayPath || item.pathOrUrl || "";
  const isUrl = item.kind === "url" || /^https?:\/\//i.test(target);
  if (isUrl) return "Open in browser";
  const plat = localPlatform();
  if (item.machine != null) {
    const hasCache = Boolean(pv?.relPath || item.relPath);
    if (!hasCache) return "Remote file (preview first to reveal local cache)";
    return plat === "macos" ? "Reveal cached copy in Finder"
      : (plat === "windows" ? "Show cached copy in Explorer" : "Open cached copy folder");
  }
  return plat === "macos" ? "Reveal in Finder"
    : (plat === "windows" ? "Show in Explorer" : "Open containing folder");
}

function parentDirOf(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (i < 0) return ".";
  if (i === 0) return s[0] === "/" ? "/" : ".";
  if (i === 2 && /^[A-Za-z]:/.test(s)) return s.slice(0, 3);
  return s.slice(0, i);
}

function buildWindowsRevealCommand(filePath) {
  const b64 = utf8ToBase64(String(filePath));
  return [
    `$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(b64)}')).Replace('/','\\');`,
    `Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + $p.Replace('"','') + '"');`,
    "exit 0",
  ].join(" ");
}

function buildWindowsOpenUrlCommand(url) {
  const b64 = utf8ToBase64(String(url));
  return [
    `$u=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${psQuote(b64)}'));`,
    "Start-Process $u;",
    "exit 0",
  ].join(" ");
}

const LINUX_REVEAL_DIR_SCRIPT =
  'd=$1; [ -d "$d" ] || exit 2; ' +
  '[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || exit 5; ' +
  'command -v xdg-open >/dev/null 2>&1 || exit 127; ' +
  'xdg-open "$d" </dev/null >/dev/null 2>&1 & pid=$!; ' +
  'for _ in 1 2 3 4; do ' +
  'if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; exit $?; fi; ' +
  'sleep 0.1 2>/dev/null || { sleep 1; break; }; done; ' +
  'if ! kill -0 "$pid" 2>/dev/null; then wait "$pid"; exit $?; fi; exit 0';

async function revealLocalPath(filePath) {
  const plat = localPlatform();
  const raw = String(filePath || "");
  if (plat === "macos") {
    const safePath = raw.startsWith("-") ? `./${raw}` : raw;
    return exec("open", ["-R", safePath], { timeout: 5000 });
  }
  if (plat === "windows") {
    return exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsRevealCommand(raw)], { timeout: 5000 });
  }
  const dir = parentDirOf(raw);
  const safeDir = dir.startsWith("-") ? `./${dir}` : dir;
  return exec("sh", ["-c", LINUX_REVEAL_DIR_SCRIPT, "loupe-reveal-dir", safeDir], { timeout: 5000 });
}

async function revealItem(item, pv, cx, onMissingCache = null) {
  if (!item || checking?.()) return;
  try {
    const target = item.displayPath || item.pathOrUrl || "";
    const isUrl = item.kind === "url" || /^https?:\/\//i.test(target);
    if (isUrl) {
      if (!/^https?:\/\/[^\s]+$/i.test(target) || /[\x00-\x1f]/.test(target)) {
        notify({ title: "Loupe", body: "Invalid URL", level: "warning" });
        return;
      }
      if (typeof cx?.open_url === "function") {
        cx.open_url(target);
        return;
      }
      const plat = localPlatform();
      if (plat === "macos") await exec("open", [target], { timeout: 5000 });
      else if (plat === "windows") {
        await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", buildWindowsOpenUrlCommand(target)], { timeout: 5000 });
      }
      else await exec("xdg-open", [target], { timeout: 5000 });
      return;
    }
    const rel = pv?.relPath || item.relPath;
    const cachedPath = rel ? `${cleanAppHome()}/${rel}` : "";
    if (item.machine != null) {
      if (cachedPath && typeof fs?.exists === "function" && await fs.exists(cachedPath)) {
        const res = await revealLocalPath(cachedPath);
        if (res && res.code !== 0) notify({ title: "Loupe", body: res.stderr || "Could not reveal cached file", level: "warning" });
      } else {
        if (cachedPath && typeof onMissingCache === "function") onMissingCache();
        notify({ title: "Loupe", body: "Remote file is not cached locally yet — preview it first to reveal its cached copy", level: "info" });
      }
      return;
    }
    let revealPath = null;
    if (target && typeof fs?.exists === "function" && await fs.exists(target)) revealPath = target;
    else if (cachedPath && typeof fs?.exists === "function" && await fs.exists(cachedPath)) revealPath = cachedPath;
    else if (target && typeof fs?.exists !== "function") revealPath = target;
    if (!revealPath) {
      notify({ title: "Loupe", body: "File not found on disk", level: "warning" });
      return;
    }
    const res = await revealLocalPath(revealPath);
    if (res && res.code !== 0) {
      notify({ title: "Loupe", body: res.stderr || "Could not reveal file", level: "warning" });
    }
  } catch (e) {
    notify({ title: "Loupe", body: e && e.message ? e.message : String(e), level: "warning" });
  }
}

function isNeedleBoundary(text, pos, len) {
  if (pos > 0 && /[A-Za-z0-9_.-]/.test(text.charAt(pos - 1))) return false;
  const end = pos + len;
  if (end < text.length) {
    const next = text.charAt(end);
    if (/[A-Za-z0-9_\\/-]/.test(next)) return false;
    if (next === "." && /[A-Za-z0-9_-]/.test(text.charAt(end + 1) || "")) return false;
  }
  return true;
}

function findBoundedNeedle(text, needle) {
  if (!text || !needle) return -1;
  let searchEnd = text.length;
  while (searchEnd >= needle.length) {
    const pos = text.lastIndexOf(needle, searchEnd - needle.length);
    if (pos < 0) return -1;
    if (isNeedleBoundary(text, pos, needle.length)) return pos;
    searchEnd = pos + needle.length - 1;
  }
  return -1;
}

function subSpanFor(line, pos, len) {
  const segs = line.segments;
  if (!Array.isArray(segs) || segs.length <= 1 || pos < 0 || len <= 0) {
    return { startRow: line.startRow, endRow: line.endRow, endCol: line.endCol };
  }
  const lastChar = pos + len - 1;
  let startSeg = null;
  let endSeg = null;
  for (const seg of segs) {
    if (!startSeg && pos >= seg.start && pos < seg.end) startSeg = seg;
    if (lastChar >= seg.start && lastChar < seg.end) { endSeg = seg; break; }
  }
  if (!startSeg || !endSeg) {
    return { startRow: line.startRow, endRow: line.endRow, endCol: line.endCol };
  }
  return { startRow: startSeg.row, endRow: endSeg.row, endCol: endSeg.endCol };
}

function searchTerminalRows(terminal, exactNeedles, fallbackNeedles = "", maxRows = 4096) {
  if (typeof terminalRows !== "function") return { probed: false, match: null };
  const probe = terminalRows(terminal, 0, 1);
  if (!probe || !Number.isFinite(probe.total) || probe.total <= 0) return { probed: false, match: null };
  const fallbacks = (Array.isArray(fallbackNeedles) ? fallbackNeedles : [fallbackNeedles])
    .filter((s) => typeof s === "string" && s.length > 0);
  const total = probe.total;
  const floor = Math.max(0, total - maxRows);
  const seenStartRows = new Set();
  let exactMatch = null;
  let fallbackMatch = null;
  let bestFallbackIdx = Infinity;
  let end = total;

  while (end > floor && !exactMatch) {
    const count = Math.min(128, end - floor);
    const from = end - count;
    const res = terminalRows(terminal, from, count);
    if (!res || !Array.isArray(res.rows) || res.rows.length === 0) break;

    let actualFrom = from;
    let chunkRows = res.rows;
    if (from > 0) {
      const lookback = Math.min(32, from);
      const pre = terminalRows(terminal, from - lookback, lookback);
      if (pre && Array.isArray(pre.rows) && pre.rows.length === lookback) {
        let k = pre.rows.length;
        while (k > 0 && pre.rows[k - 1]?.wrapped) k--;
        if (k < pre.rows.length) {
          actualFrom = from - (pre.rows.length - k);
          chunkRows = pre.rows.slice(k).concat(res.rows);
        }
      }
    }

    const lines = [];
    let cur = null;
    for (let idx = 0; idx < chunkRows.length; idx++) {
      const r = chunkRows[idx];
      const rowNo = actualFrom + idx;
      const rowText = Array.isArray(r?.cells) ? r.cells.map((c) => c?.text || "").join("") : "";
      let colCount = rowText.length;
      if (Array.isArray(r?.cells)) {
        colCount = 0;
        for (const c of r.cells) colCount += c?.wide ? 2 : 1;
      }
      const endCol = Math.max(0, colCount - 1);
      if (!cur) {
        cur = {
          startRow: rowNo,
          endRow: rowNo,
          endCol,
          text: rowText,
          segments: [{ row: rowNo, start: 0, end: rowText.length, endCol }],
        };
      } else {
        const startOff = cur.text.length;
        cur.endRow = rowNo;
        cur.endCol = endCol;
        cur.text += rowText;
        cur.segments.push({ row: rowNo, start: startOff, end: cur.text.length, endCol });
      }
      if (!r?.wrapped) {
        lines.push(cur);
        cur = null;
      }
    }
    if (cur) lines.push(cur);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (seenStartRows.has(line.startRow)) continue;
      seenStartRows.add(line.startRow);
      for (const needle of exactNeedles) {
        const pos = findBoundedNeedle(line.text, needle);
        if (pos >= 0) {
          exactMatch = subSpanFor(line, pos, needle.length);
          break;
        }
      }
      if (exactMatch) break;
      for (let fi = 0; fi < fallbacks.length && fi < bestFallbackIdx; fi++) {
        const fb = fallbacks[fi];
        const pos = findBoundedNeedle(line.text, fb);
        if (pos >= 0) {
          bestFallbackIdx = fi;
          fallbackMatch = subSpanFor(line, pos, fb.length);
          break;
        }
      }
    }
    if (actualFrom <= floor) break;
    end = actualFrom < from ? actualFrom : (count > 8 ? end - (count - 8) : from);
  }
  return { probed: true, match: exactMatch || fallbackMatch };
}

function buildJumpNeedles(item) {
  const targetPath = item?.displayPath || item?.pathOrUrl || "";
  const exact = [];
  const push = (s) => {
    if (typeof s !== "string") return;
    const t = s.trim();
    if (t && !exact.includes(t)) exact.push(t);
  };
  push(item?.raw);
  push(targetPath);
  if (/^[A-Za-z]:[\\/]/.test(targetPath)) {
    push(targetPath.replace(/\\/g, "/"));
    push(targetPath.replace(/\//g, "\\"));
  }
  try {
    const h = String(home?.() || "").replace(/[\\/]+$/, "");
    const normTarget = targetPath.replace(/\\/g, "/");
    const normHome = h.replace(/\\/g, "/");
    if (normHome && normTarget.startsWith(normHome + "/")) push("~" + normTarget.slice(normHome.length));
  } catch (_) {}
  const base = baseName(targetPath);
  return { exact, fallback: base && !exact.includes(base) ? base : "" };
}

function normJumpPath(s) {
  if (typeof s !== "string" || !s) return "";
  let out = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:(\/|$)/.test(out)) out = out.charAt(0).toLowerCase() + out.slice(1);
  return out || (s.startsWith("/") ? "/" : "");
}

function pathWithinCwd(filePath, cwdPath) {
  const f = normJumpPath(filePath);
  const c = normJumpPath(cwdPath);
  if (!f || !c || c === "/" || /^[a-z]:$/.test(c)) return false;
  return f === c || f.startsWith(c + "/");
}

async function jumpToConversation(item, cx) {
  if (!item || checking?.()) return;
  const targetPath = item.displayPath || item.pathOrUrl || "";
  const itemMachine = item.machine ?? null;
  const convId = item.convId || extractAgyConversationId(targetPath);
  const livePanes = (() => { try { return typeof panes === "function" ? (panes() || []) : []; } catch (_) { return []; } })();
  const liveTerms = (() => { try { return typeof terminals === "function" ? (terminals() || []) : []; } catch (_) { return []; } })();
  const liveSpaces = (() => { try { return typeof spaces === "function" ? (spaces() || []) : []; } catch (_) { return []; } })();
  const termByAddr = new Map();
  for (const t of liveTerms) if (t?.address) termByAddr.set(t.address, t);
  const spaceById = new Map();
  for (const s of liveSpaces) if (s?.id) spaceById.set(s.id, s);
  const machineMatches = (pane, term) => {
    const t = term || (pane?.terminal ? termByAddr.get(pane.terminal) : null);
    const hasExplicit = (t && "machine" in t) || (pane && "machine" in pane) || (pane?.space && spaceById.has(pane.space));
    if (!hasExplicit) return true;
    const m = typeof t?.machine === "string" ? t.machine
      : (typeof pane?.machine === "string" ? pane.machine
        : (pane?.space && typeof spaceById.get(pane.space)?.machine === "string" ? spaceById.get(pane.space).machine : null));
    return m === itemMachine;
  };
  const { convToTerminal } = buildTerminalConvMap(liveTerms);
  const isLive = (tid) => {
    if (!tid) return false;
    if (livePanes.length === 0 && liveTerms.length === 0) return true;
    return livePanes.some((p) => p && p.terminal === tid) || liveTerms.some((t) => t && t.address === tid);
  };

  let targetTerminal = null;
  if (item.terminal && isLive(item.terminal)) {
    targetTerminal = item.terminal;
  }

  const { exact, fallback } = buildJumpNeedles(item);
  if (!targetTerminal && convId) {
    const mapped = convToTerminal.get(convId) || null;
    if (mapped && machineMatches(null, termByAddr.get(mapped))) targetTerminal = mapped;
    if (!targetTerminal) {
      for (const t of liveTerms) {
        if (!t?.address || !machineMatches(null, t)) continue;
        const blob = JSON.stringify([t.address, t.name, t.title, t.argv, t.foreground, t.labels, t.report]);
        if (blob.includes(convId)) { targetTerminal = t.address; break; }
      }
    }
    if (!targetTerminal) {
      for (const p of livePanes) {
        if (!p?.terminal || !machineMatches(p, null)) continue;
        if (`${p.title || ""}\0${p.name || ""}\0${p.cwd || ""}`.includes(convId)) {
          targetTerminal = p.terminal;
          break;
        }
      }
    }
    if (!targetTerminal) {
      for (const p of livePanes) {
        if (!p?.terminal || !machineMatches(p, null)) continue;
        const r = searchTerminalRows(p.terminal, [convId, ...exact], fallback, 256);
        if (r.match) { targetTerminal = p.terminal; break; }
      }
    }
  }

  if (!targetTerminal && livePanes.length > 0) {
    const paneCwdOf = (p) => p?.cwd || termByAddr.get(p?.terminal)?.cwd || "";
    const ordered = [...livePanes]
      .filter((p) => p && p.terminal && machineMatches(p, null))
      .sort((a, b) => (pathWithinCwd(targetPath, paneCwdOf(b)) ? 1 : 0) - (pathWithinCwd(targetPath, paneCwdOf(a)) ? 1 : 0));
    for (const p of ordered) {
      const useFallback = pathWithinCwd(targetPath, paneCwdOf(p)) ? fallback : "";
      const r = searchTerminalRows(p.terminal, exact, useFallback, 256);
      if (r.match) { targetTerminal = p.terminal; break; }
    }
  }

  if (!targetTerminal) {
    notify({
      title: "Loupe",
      body: item.terminal ? "Original terminal is no longer open" : "No matching conversation terminal found",
      level: "info",
    });
    return;
  }

  run("pane.focus", { terminal: targetTerminal });

  const fallbackNeedles = convId ? [fallback, convId].filter(Boolean) : fallback;
  let search = searchTerminalRows(targetTerminal, exact, fallbackNeedles, 4096);
  for (let retry = 0; !search.probed && retry < 3; retry++) {
    if (typeof cx?.sleep === "function") await cx.sleep(80);
    else break;
    search = searchTerminalRows(targetTerminal, exact, fallbackNeedles, 4096);
  }

  const targetPane = (() => {
    try { return (typeof panes === "function" ? panes() || [] : []).find((p) => p && p.terminal === targetTerminal); }
    catch (_) { return null; }
  })();
  if (targetPane && targetPane.scroll === null) {
    notify({ title: "Loupe", body: "Focused terminal (full-screen TUI active; cannot jump into scrollback)", level: "info" });
    return;
  }

  if (search.match) {
    run("terminal.select", {
      terminal: targetTerminal,
      at: { row: search.match.startRow, col: 0 },
      to: { row: search.match.endRow, col: search.match.endCol },
      mode: "line",
    });
    return;
  }

  notify({ title: "Loupe", body: "Focused terminal (line is no longer in scrollback history)", level: "info" });
}

/** Open an item in a floating window (shared by panel and link handler). */
async function popWindow(item, isStale = null) {
  if (!item) return;
  const popDeadline = Date.now() + PREVIEW_BUDGET_MS;
  try {
    let full = item;
    if (!full.relPath || (!full.width && full.format !== "mp4")) {
      full = await cacheImageSource(
        {
          kind: item.kind || "file",
          pathOrUrl: item.pathOrUrl,
          machine: item.machine ?? null,
          label: item.source,
          weakAttribution: item.weakOwner === true,
          terminal: item.terminal || null,
          raw: item.raw || null,
          program: sanitizeProgram(item.program),
        },
        { exec, fs, appHomeDir: cleanAppHome(), platform: localPlatform(), writeTextFile },
        Date.now() + PREVIEW_BUDGET_MS,
      );
      // A newer open request superseded this one (or the panel closed): drop
      // the late result instead of replacing a newer window or re-popping a
      // closed one under the same key.
      if (isStale && isStale()) return;
      if (Date.now() >= popDeadline) return; // drop popup at/past the shared budget
    }
    const { width: w, height: h } = computeInitialWindowSize(full);
    openOverlay({
      mod: "loupe", kind: "window", key: "loupe",
      width: w, height: h,
      props: { mode: "window", item: full },
    });
  } catch (e) {
    // A superseded request must not warn either: when a newer open already
    // landed (or the panel closed / hid), the stale failure stays silent.
    if (isStale && isStale()) return;
    notify({ title: "Loupe", body: e && e.message ? e.message : String(e), level: "warning" });
  }
}

/* ------------------------------------------------------------------ */
/* Floating window mode                                                */
/* ------------------------------------------------------------------ */
/** Center any axis that fits; otherwise stop panning exactly at the edges. */
function clampPan(panX, panY, drawW, drawH, vw, vh) {
  const maxX = (drawW - vw) / 2;
  const maxY = (drawH - vh) / 2;
  return {
    panX: maxX > 0 ? Math.max(-maxX, Math.min(maxX, panX)) : 0,
    panY: maxY > 0 ? Math.max(-maxY, Math.min(maxY, panY)) : 0,
  };
}

function hasPoint(p) {
  return Number.isFinite(p?.x) && Number.isFinite(p?.y);
}

function wheelPoint(e) {
  if (hasPoint(e.local_position)) return e.local_position;
  if (hasPoint(e.position) && hasPoint(e.bounds)) {
    return { x: e.position.x - e.bounds.x, y: e.position.y - e.bounds.y };
  }
  return null;
}

class WindowMode {
  constructor(host) {
    this.host = host;
    this.closed = false; this.externalSeq = 0; this.openingExternal = false;
    const p = props() || {};
    this.item = p.item || null;
    this.mode = "fit";
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;
    this.dragging = false;
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragOriginPanX = 0;
    this.dragOriginPanY = 0;
    this.viewport = { width: 0, height: 0 };
    this.winWidth = 0;    // measured overlay width for the narrow-bar guard
    // Recent-image gallery this window discovers for itself: opened without an
    // item (mod.open / the command palette) or after Refresh it scans exactly
    // like PanelMode, shows the newest image, and ← / → walk the rest.
    this.gallery = [];
    this.index = -1;
    this.scanning = false;
    this.loading = false;
    this.error = null;
    this.scanGen = 0;   // monotonically increasing scan generation
    this.loadSeq = 0;   // monotonically increasing load request id
    this.userSelectSeq = 0; // bumped by every USER page()/select() call
    this.targetKey = null;  // identity of the requested or displayed item
    this.copied = false;
    this.copySeq = 0;
    this.copyTimer = null;
  }

  close() {
    this.closed = true;
    this.invalidateExternal();
    this.loadSeq++; this.scanGen++;
    try { this.copyTimer?.cancel?.(); } catch (_) {}
    this.item = null;
    closeOverlay(props()?.overlay);
  }

  invalidateExternal() { this.externalSeq++; this.openingExternal = false; }

  openExternalCurrent(cx) {
    const item = this.item;
    if (checking?.() || this.closed || this.host.closed || this.loading || !isVideoItem(item) || this.openingExternal) return;
    const seq = ++this.externalSeq, key = this.itemIdentity(item);
    const deadline = Date.now() + PREVIEW_BUDGET_MS;
    const stale = () => this.closed || this.host.closed || seq !== this.externalSeq || this.itemIdentity(this.item) !== key || Date.now() >= deadline;
    this.openingExternal = true; this.host.cxNotify();
    const started = this.host.spawn(async () => {
      try {
        const path = await resolveExternalMedia(item, null, stale, deadline);
        if (!path || stale()) return;
        await openExternalMediaPath(path);
      } catch (e) {
        if (!stale()) notify({ title: "Loupe", body: e?.message || String(e), level: "warning" });
      } finally {
        if (seq === this.externalSeq) { this.openingExternal = false; this.host.cxNotify(); }
      }
    }, cx);
    if (!started) { this.openingExternal = false; this.host.cxNotify(); }
  }

  /** Identity of a gallery entry: machine + path, so the same path on a
   *  different machine never collides. Matches discovery entries (pathOrUrl)
   *  and cached items (displayPath, machine). On this machine only, Windows
   *  drive paths are folded to forward slashes: a terminal link carries
   *  `C:/foo/bar.png` while a directory scan reports `C:\foo\bar.png`, and
   *  the raw strings would never match. Only the identity key is folded -
   *  cache keys, signed URLs and remote paths stay untouched. */
  itemIdentity(it) {
    if (!it) return null;
    const raw = it.displayPath || it.pathOrUrl || "";
    const p = !it.machine && /^[A-Za-z]:[\\/]/.test(raw)
      ? raw.charAt(0).toLowerCase() + raw.slice(1).replace(/\\/g, "/")
      : raw;
    return `${it.machine ?? ""}\u0000${p}`;
  }

  /** Keep the displayed image aligned with the latest gallery on failure. */
  reportLoadError(message) {
    const shownKey = this.itemIdentity(this.item);
    this.index = shownKey === null ? -1 : this.gallery.findIndex((entry) => this.itemIdentity(entry) === shownKey);
    this.targetKey = shownKey;
    this.error = message;
    notify({ title: "Loupe", body: message, level: "warning" });
  }

  /**
   * Show the gallery entry at `idx`; the previous image stays until it lands.
   * A user action raises the generation so an in-flight scan respects it.
   */
  select(idx, fromUser = false, opts = null) {
    const item = this.gallery[idx];
    if (!item) return;
    // Only a REAL identity change cancels an in-flight external open: a
    // refresh that re-selects the SAME item (preserveView) must not abort a
    // launch the user already started. Paging and close change the identity.
    // A window opened via props.item keeps targetKey === null until the first
    // select(), so fall back to the identity of the item on the canvas.
    const nextKey = this.itemIdentity(item);
    const currentKey = this.targetKey ?? this.itemIdentity(this.item);
    if (nextKey !== currentKey) this.invalidateExternal();
    if (fromUser) this.userSelectSeq++;
    this.index = idx;
    this.targetKey = this.itemIdentity(item);
    this.error = null;
    this.loading = true;
    // Whether the view survives this switch is decided NOW (against the item
    // still on the canvas) but APPLIED only when the image lands: resetting at
    // request time would let zooms/drags made on the still-visible old image
    // during the wait be inherited by the new one.
    const keepView = opts?.preserveView === true && this.targetKey === this.itemIdentity(this.item);
    const forceRefresh = Boolean(opts && opts.force === true);
    if (!keepView && this.copied) {
      this.copied = false;
      this.copySeq++;
      try { this.copyTimer?.cancel?.(); } catch (_) {}
    }
    this.host.cxNotify();
    const seq = ++this.loadSeq;
    const deadlineMs = Date.now() + PREVIEW_BUDGET_MS;
    const timeoutMessage = "image load timed out after " + PREVIEW_BUDGET_MS / 1000 + "s";
    const started = this.host.spawn(async () => {
      try {
        const cached = await cacheImageSource(
          {
            kind: item.kind || "file",
            pathOrUrl: item.pathOrUrl,
            machine: item.machine ?? null,
            label: item.source,
            weakAttribution: item.weakOwner === true,
            terminal: item.terminal || null,
            raw: item.raw || null,
            program: sanitizeProgram(item.program),
            ...(forceRefresh ? { force: true } : {}),
          },
          { exec, fs, appHomeDir: cleanAppHome(), platform: localPlatform(), writeTextFile },
          deadlineMs,
        );
        if (seq !== this.loadSeq || this.host.closed) return; // a newer page won
        if (Date.now() >= deadlineMs) throw new Error(timeoutMessage);
        if (keepView) {
          // Same image re-verified (e.g. Refresh): end any stale drag, then
          // clampPan tightens the pan to the NEW image's dimensions.
          this.dragging = false;
        } else {
          // Switching images: land in Fit, centered, with no drag, so a zoom
          // or drag made on the old image while this one loaded cannot carry
          // over into the new view.
          this.mode = "fit";
          this.scale = 1;
          this.panX = 0;
          this.panY = 0;
          this.dragging = false;
          this.copied = false;
          this.copySeq++;
        }
        this.item = cached;
        this.panTo(this.panX, this.panY);
      } catch (e) {
        if (seq !== this.loadSeq || this.host.closed) return;
        const message = Date.now() >= deadlineMs ? timeoutMessage : (e?.message || String(e));
        this.reportLoadError(message);
      } finally {
        // Only the owning request clears the spinner; an older one must not
        // clear a newer page's loading state.
        if (seq === this.loadSeq) { this.loading = false; this.host.cxNotify(); }
      }
    });
    if (!started && seq === this.loadSeq && !this.host.closed) {
      this.loading = false;
      this.reportLoadError("could not start the image load");
      this.host.cxNotify();
    }
  }

  /** Walk the gallery; wraps so paging never dead-ends. Needs >1 entry. */
  page(delta) {
    const n = this.gallery.length;
    if (n < 2 || this.host.closed) return;
    const from = this.index < 0 ? 0 : this.index;
    this.select(((from + delta) % n + n) % n, true);
  }

  /**
   * Rescan recent images with the SAME focused terminal/machine context the
   * panel uses, then show the current image when it is still listed, else the
   * newest one. Guarded by checking() so a check never starts a scan.
   */
  refresh(cx) {
    if (checking?.() || this.host.closed || this.scanning) return;
    const f = focused?.() || {};
    const machine = focusedMachine();
    this.scanning = true;
    this.error = null;
    this.host.cxNotify();
    const gen = ++this.scanGen;
    // Generation of user selections BEFORE this scan: if the user pages while
    // the scan runs, the refresh must respect the NEW choice, not re-select the
    // item that was showing when the scan started.
    const selectSeqAtStart = this.userSelectSeq;
    const scope = (() => {
      try { return shared?.("loupe.scope") === "current" ? "current" : "all"; }
      catch (_) { return "all"; }
    })();
    const ctx = {
      exec, hc, fs,
      homeDir: home(), appHomeDir: cleanAppHome(),
      platform: localPlatform(),
      focusCtx: { terminal: f.terminal || null, machine, cwd: f.cwd || null },
      scope,
      liveTerminals: liveTerminalContext().mergedTerminals,
    };
    const started = this.host.spawn(async () => {
      try {
        const items = await discoverRecentImages(ctx);
        if (gen !== this.scanGen || this.host.closed) return; // stale scan
        this.gallery = items;
        if (!items.length) {
          // Withdraw pending loads so a late result cannot refill or overwrite,
          // but keep the already-shown image on the canvas: opening a cached
          // image, then Refreshing in a terminal with no recent images, must
          // not blank the window.
          this.loadSeq++;
          this.loading = false;
          this.gallery = [];
          this.index = -1;
          this.targetKey = null;
          return;
        }
        // A live load (even if it predates this scan) or a newer user choice
        // owns the selection. Otherwise use the image already on the canvas.
        const loadingNow = this.loading || this.userSelectSeq !== selectSeqAtStart;
        const key = loadingNow ? this.targetKey : this.itemIdentity(this.item);
        const idx = items.findIndex((entry) => this.itemIdentity(entry) === key);
        if (idx < 0) this.select(0); // Target gone; invalidate its load and pick the newest.
        else if (loadingNow) {
          // Re-selecting would interrupt an in-flight load or override the user's
          // new choice; only keep the mapping fresh.
          this.index = idx;
          this.targetKey = key;
        } else {
          // Re-read the same source even if mtime and size match, without
          // resetting the view. The usual stale-load guards still apply.
          this.select(idx, false, { preserveView: true, force: true });
        }
      } catch (e) {
        if (gen !== this.scanGen || this.host.closed) return;
        this.error = e && e.message ? e.message : String(e);
      } finally {
        if (gen === this.scanGen) { this.scanning = false; this.host.cxNotify(); }
      }
    });
    if (!started) this.scanning = false;
  }

  canvasBox() {
    const z = zoom();
    const vw = this.viewport.width / z, vh = this.viewport.height / z;
    const natW = this.item?.width || 800, natH = this.item?.height || 600;
    // Keep the Fit inset, but use the full canvas for centering and panning.
    const scale = this.mode === "fit"
      ? Math.min(8, Math.max(1, vw - 16) / natW, Math.max(1, vh - 16) / natH)
      : this.scale;
    const drawW = natW * scale, drawH = natH * scale;
    const measured = vw > 0 && vh > 0;
    return { vw, vh, drawW, drawH, scale, measured, canPan: measured && (drawW > vw || drawH > vh) };
  }

  imagePosition({ vw, vh, drawW, drawH }) {
    const { panX, panY } = clampPan(this.panX, this.panY, drawW, drawH, vw, vh);
    return {
      imgLeft: Math.round((vw - drawW) / 2 + panX),
      imgTop: Math.round((vh - drawH) / 2 + panY),
    };
  }

  panTo(x, y, { vw, vh, drawW, drawH } = this.canvasBox()) {
    const { panX, panY } = clampPan(x, y, drawW, drawH, vw, vh);
    const changed = panX !== this.panX || panY !== this.panY;
    this.panX = panX;
    this.panY = panY;
    return changed;
  }

  zoomBy(factor, focalX, focalY) {
    const before = this.canvasBox();
    const { vw, vh, drawW: w0, drawH: h0, measured } = before;
    const baseScale = measured || this.mode === "manual" ? before.scale : 1;
    const nextScale = Math.min(8, Math.max(0.1, baseScale * factor));
    // Fit can be below the minimum manual scale; zooming out must not enlarge it.
    if (nextScale === baseScale || (factor < 1 && nextScale > baseScale)) return;
    const { imgLeft, imgTop } = this.imagePosition(before);
    this.mode = "manual";
    this.scale = nextScale;
    if (measured) {
      const x = focalX ?? vw / 2, y = focalY ?? vh / 2;
      const u = (x - imgLeft) / w0, v = (y - imgTop) / h0;
      const after = this.canvasBox();
      const { drawW: w1, drawH: h1 } = after;
      this.panTo(x - u * w1 - (vw - w1) / 2, y - v * h1 - (vh - h1) / 2, after);
    }
    this.host.cxNotify();
  }

  resetFit() {
    this.mode = "fit";
    this.panX = 0;
    this.panY = 0;
    this.dragging = false;
  }

  setFit() { this.resetFit(); this.host.cxNotify(); }

  setOneToOne() {
    this.mode = "manual";
    this.scale = 1;
    this.panTo(this.panX, this.panY);
    this.host.cxNotify();
  }

  scrollCanvas(e) {
    const dy = e.delta?.y || 0;
    // GPUI reports event geometry in window pixels, not zoomed style units.
    const z = zoom();
    if (e.modifiers?.control || e.modifiers?.platform) {
      if (dy === 0) return;
      const p = wheelPoint(e);
      const factor = dy > 0 ? 1.1 : 1 / 1.1;
      if (p) this.zoomBy(factor, p.x / z, p.y / z);
      else this.zoomBy(factor);
    } else if (this.panTo(this.panX + (e.delta?.x || 0) / z, this.panY + dy / z)) {
      this.host.cxNotify();
    }
  }

  startDrag(e) {
    const box = this.canvasBox();
    const p = e.position ?? e.local_position;
    if (!box.canPan || !hasPoint(p)) return;
    this.panTo(this.panX, this.panY, box);
    this.dragging = true;
    this.dragStartX = p.x;
    this.dragStartY = p.y;
    this.dragOriginPanX = this.panX;
    this.dragOriginPanY = this.panY;
    this.host.cxNotify();
  }

  moveDrag(e) {
    if (!this.dragging) return;
    if (e.pressed_button !== "left") { this.endDrag(); return; }
    const p = e.position ?? e.local_position;
    if (!hasPoint(p)) return;
    const z = zoom();
    const x = this.dragOriginPanX + (p.x - this.dragStartX) / z;
    const y = this.dragOriginPanY + (p.y - this.dragStartY) / z;
    if (this.panTo(x, y)) this.host.cxNotify();
  }

  endDrag() {
    if (!this.dragging) return;
    this.dragging = false;
    this.host.cxNotify();
  }

  copyPath(cx) {
    const text = this.item?.displayPath || this.item?.pathOrUrl || "";
    try {
      if (typeof cx?.write_to_clipboard === "function") cx.write_to_clipboard(text);
      else this.host.cxWriteToClipboard(text);
    } catch (_) { /* clipboard unavailable */ }
    this.copied = true;
    const seq = ++this.copySeq;
    const notifyView = (c) => {
      if (typeof c?.notify === "function") {
        try { c.notify(); return; } catch (_) {}
      }
      this.host.cxNotify();
    };
    const resetCopied = (cx2) => {
      if (this.host.closed || seq !== this.copySeq) return;
      this.copied = false;
      notifyView(cx2);
    };
    notifyView(cx);
    try { this.copyTimer?.cancel?.(); } catch (_) {}
    const timerObj = typeof cx?.timer?.after === "function"
      ? cx.timer
      : (typeof this.host.cxRef?.timer?.after === "function" ? this.host.cxRef.timer : null);
    let armed = false;
    if (timerObj) {
      try {
        this.copyTimer = timerObj.after(1500, (cx2) => resetCopied(cx2));
        armed = true;
      } catch (_) { armed = false; }
    }
    if (!armed) {
      let ranCallback = false;
      const started = this.host.spawn(async (cx2) => {
        ranCallback = true;
        const sleeper = typeof cx2?.sleep === "function" ? cx2
          : (typeof cx?.sleep === "function" ? cx : this.host.cxRef);
        if (typeof sleeper?.sleep === "function") await sleeper.sleep(1500);
        resetCopied(cx2);
      }, cx);
      const hasAnySleep = typeof cx?.sleep === "function" || typeof this.host.cxRef?.sleep === "function";
      if (!started || (!ranCallback && !hasAnySleep && typeof cx?.spawn === "function" && cx.spawn.length === 0)) {
        this.copied = false;
        notifyView(cx);
      }
    }
  }

  revealCurrent(cx) {
    if (!this.item || this.host.closed) return;
    const item = this.item;
    this.host.spawn(async (cx2) => { await revealItem(item, item, cx2 || cx); }, cx);
  }

  jumpCurrent(cx) {
    if (!this.item || this.host.closed) return;
    const item = this.item;
    this.host.spawn(async (cx2) => { await jumpToConversation(item, cx2 || cx); }, cx);
  }

  /**
   * One top bar for every state, so an EMPTY window still has the drag handle,
   * the title, Refresh and the × that closes it. Paging controls appear only
   * when there is more than one image to page through.
   */
  topBar(t, liveCtx = null) {
    if (isVideoItem(this.item)) return this.videoTopBar(t);
    const canPage = this.gallery.length > 1;
    const narrow = (this.winWidth > 0 ? this.winWidth / zoom() : 420) < 580;
    const ctx = liveCtx || (this.item ? liveTerminalContext() : null);
    const winItemBadge = this.item ? resolveItemBadge(this.item, ctx, null, t) : null;
    const winItemTip = this.item ? formatItemTooltip(this.item, null, winItemBadge) : "";
    const title = div().flex_1().min_w(0).overflow_hidden().text_size(13).font_semibold()
      .text_color(t.foreground).truncate()
      .when(Boolean(this.item), (el) => el.tooltip(winItemTip))
      .child(this.item ? baseName(this.item.displayPath || this.item.pathOrUrl) : "Loupe");
    const copyOpts = this.copied ? { color: t.accent, hoverColor: t.accent } : null;
    const copyTip = this.copied ? "Copied!" : "Copy path";
    const copyIcon = this.copied ? "check" : "copy";
    const revealTip = revealTooltipFor(this.item, this.item);
    if (!narrow) {
      const bar = h_flex().flex_none().h(40).px(12).gap(8).items_center().cursor_grab()
        .border_b(1).border_color(t.border)
        .child(loupeLogo(t, 16))
        // The title shrinks and never grows past its share; in a narrow bar it
        // can collapse to zero width so the fixed controls always fit.
        .child(title);
      if (this.item) {
        bar.child(div().text_size(11).text_color(t.dim).flex_none()
          .child(this.loading ? "Loading..." : `${this.item.width || "?"}x${this.item.height || "?"}`));
      }
      if (canPage) {
        bar.child(barButton(t, "lp-prev", "\u2190", () => this.page(-1), "Previous image"))
          .child(div().id("lp-page-index").text_size(11).text_color(t.dim).flex_none()
            .child(`${this.index < 0 ? "-" : this.index + 1}/${this.gallery.length}`))
          .child(barButton(t, "lp-next", "\u2192", () => this.page(1), "Next image"));
      }
      bar.child(iconButton("lp-refresh", "refresh", "Refresh gallery", (cx) => this.refresh(cx), t));
      if (this.item) {
        bar.child(barButton(t, "lp-minus", "-", () => this.zoomBy(1 / 1.25), "Zoom out"))
          .child(barButton(t, "lp-fit", "Fit", () => this.setFit(), "Fit to window"))
          .child(barButton(t, "lp-one", "1:1", () => this.setOneToOne(), "Actual size (1:1)"))
          .child(barButton(t, "lp-plus", "+", () => this.zoomBy(1.25), "Zoom in"))
          .child(div().w(1).h(16).bg(t.border).flex_none())
          .child(iconButton("lp-jump", "locate", "Jump to conversation", (cx) => this.jumpCurrent(cx), t))
          .child(iconButton("lp-reveal", "folder", revealTip, (cx) => this.revealCurrent(cx), t))
          .child(iconButton("lp-copy", copyIcon, copyTip, (cx) => this.copyPath(cx), t, copyOpts));
        bar.child(div().text_size(11).text_color(t.dim).w(44).flex_none()
          .child(this.mode === "fit" ? "Fit" : `${Math.round(this.scale * 100)}%`));
      }
      bar.child(iconButton("lp-close", "close", "Close window", () => this.close(), t));
      return bar;
    }
    // Row 1: icon + title (flex-truncated) + paging (when a gallery exists) +
    // Refresh + ×. The two metadata readouts fold away here.
    const row1 = h_flex().flex_none().h(40).px(12).gap(8).items_center().cursor_grab()
      .border_b(1).border_color(t.border)
      .child(loupeLogo(t, 16))
      .child(title);
    if (canPage) {
      row1.child(barButton(t, "lp-prev", "\u2190", () => this.page(-1), "Previous image"))
        .child(div().id("lp-page-index").text_size(11).text_color(t.dim).flex_none()
          .child(`${this.index < 0 ? "-" : this.index + 1}/${this.gallery.length}`))
        .child(barButton(t, "lp-next", "\u2192", () => this.page(1), "Next image"));
    }
    row1.child(iconButton("lp-refresh", "refresh", "Refresh gallery", (cx) => this.refresh(cx), t))
      .child(iconButton("lp-close", "close", "Close window", () => this.close(), t));
    if (!this.item) return row1;

    // Row 2: the compact action row -, +, Fit, 1:1, jump, reveal and copy path.
    const row2 = h_flex().flex_none().h(36).px(12).gap(6).items_center()
      .border_b(1).border_color(t.border)
      .child(barButton(t, "lp-minus", "-", () => this.zoomBy(1 / 1.25), "Zoom out"))
      .child(barButton(t, "lp-plus", "+", () => this.zoomBy(1.25), "Zoom in"))
      .child(barButton(t, "lp-fit", "Fit", () => this.setFit(), "Fit to window"))
      .child(barButton(t, "lp-one", "1:1", () => this.setOneToOne(), "Actual size (1:1)"))
      .child(div().w(1).h(16).bg(t.border).flex_none())
      .child(iconButton("lp-jump", "locate", "Jump to conversation", (cx) => this.jumpCurrent(cx), t))
      .child(iconButton("lp-reveal", "folder", revealTip, (cx) => this.revealCurrent(cx), t))
      .child(iconButton("lp-copy", copyIcon, copyTip, (cx) => this.copyPath(cx), t, copyOpts));
    return v_flex().flex_none().child(row1).child(row2);
  }

  videoTopBar(t) {
    const title = baseName(this.item.displayPath || this.item.pathOrUrl);
    const bar = h_flex().flex_none().h(40).px(12).gap(8).items_center().cursor_grab().border_b(1).border_color(t.border)
      .child(loupeLogo(t, 16)).child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(title));
    if (this.gallery.length > 1) {
      // Same page-index contract as the static top bar: "-" while no gallery
      // entry is selected, dim + flex_none so the readout never stretches.
      bar.child(barButton(t, "lp-prev", "←", () => this.page(-1), "Previous image"))
        .child(div().id("lp-page-index").text_size(11).text_color(t.dim).flex_none()
          .child(`${this.index < 0 ? "-" : this.index + 1}/${this.gallery.length}`))
        .child(barButton(t, "lp-next", "→", () => this.page(1), "Next image"));
    }
    bar.child(iconButton("lp-refresh", "refresh", "Refresh gallery", (cx) => this.refresh(cx), t))
      .child(iconButton("lp-close", "close", "Close window", () => this.close(), t));
    const actions = h_flex().flex_none().h(36).px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().text_size(11).text_color(t.dim).child(this.item.width && this.item.height ? this.item.width + "x" + this.item.height + " MP4" : "MP4"))
      .child(iconButton("lp-play-external", "video", "Open MP4 in system default video player (Enter)", (cx) => this.openExternalCurrent(cx), t))
      .child(iconButton("lp-jump", "locate", "Jump to conversation", (cx) => this.jumpCurrent(cx), t))
      .child(iconButton("lp-reveal", "folder", revealTooltipFor(this.item, this.item), (cx) => this.revealCurrent(cx), t))
      .child(iconButton("lp-copy", this.copied ? "check" : "copy", this.copied ? "Copied!" : "Copy path", (cx) => this.copyPath(cx), t, this.copied ? { color: t.accent, hoverColor: t.accent } : null));
    return v_flex().flex_none().child(bar).child(actions);
  }

  videoCard(t) {
    return v_flex().id("lp-video-card").flex_1().min_h(0).px(16).gap(12).items_center().justify_center()
      .child(svg(ICON("video")).size(30).text_color(t.accent))
      .child(div().text_size(15).text_color(t.foreground).child("MP4 Video · External player"))
      .child(div().text_size(12).text_color(t.muted).child("Loupe does not play MP4 inline. Opens in your system default media player."))
      .child(div().id("lp-open-external").px(14).py(8).rounded(7).bg(t.raised).text_color(t.foreground).cursor_pointer()
        .tooltip("Open MP4 in system default video player (Enter)").accessibility_label("Open MP4 in system default video player (Enter)")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.openExternalCurrent(cx)).child(this.openingExternal ? "Opening…" : "Open in external player"));
  }

  /** Empty state: says what it is doing and offers a real scan, not a toast. */
  emptyBody(t) {
    const busy = this.loading || this.scanning;
    const text = busy ? "Loading..." : (this.error || "No recent image to show");
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(12)
      .child(loupeLogo(t, 36))
      .child(div().text_size(13).text_color(busy ? t.muted : (this.error ? t.accent : t.muted)).child(text))
      .child(div().id("lp-empty-refresh").px(14).py(7).rounded(7).bg(t.raised).text_color(t.foreground)
        .cursor_pointer().on_click((_e, cx) => { this.refresh(cx); }).child("Refresh"));
  }

  canvas() {
    const box = this.canvasBox();
    const { imgLeft, imgTop } = this.imagePosition(box);
    const canvas = div().id("lp-canvas").relative().flex_1().min_h(0).overflow_hidden()
      .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.startDrag(e); })
      .on_mouse_move((e) => this.moveDrag(e))
      .on_mouse_up("left", () => this.endDrag())
      // Element-level move/up only arrive while hovering THIS element: a drag
      // released outside the canvas (e.g. on the status bar) would otherwise
      // leave the old anchor armed, and re-entering with left held would yank
      // the image. Ending the drag on hover-leave covers that boundary.
      .on_hover((hovered) => { if (!hovered && this.dragging) this.endDrag(); })
      .on_size_change((size, cx) => {
        this.viewport = { width: size.width, height: size.height };
        if (size.width > 0) this.winWidth = size.width;
        this.panTo(this.panX, this.panY);
        cx.notify();
      })
      .on_scroll_wheel((e) => this.scrollCanvas(e))
      .on_pinch((e) => {
        if (e.touch_phase === "moved" && Math.abs(e.delta) > 0.001) this.zoomBy(1 + e.delta);
      });
    if (box.canPan) {
      if (this.dragging) canvas.cursor_grabbing();
      else canvas.cursor_grab();
    }
    if (isOversizedGif(this.item)) return canvas.child(div().size_full().flex().items_center().justify_center().child("GIF exceeds 16 MiB inline animation limit"));
    return canvas.child(image(this.item.relPath).id(`lp-win-img:${this.item.cacheFile || this.item.relPath}`).absolute().left(imgLeft).top(imgTop).w(box.drawW).h(box.drawH));
  }

  /** One dim line under the canvas: how to unfreeze a GIF that shows only its first frame. */
  gifHintRow(t) {
    return h_flex().flex_none().px(12).py(3).items_center()
      .child(div().id("lp-gif-hint").flex_1().truncate().text_size(11).text_color(t.dim)
        .tooltip(GIF_MOTION_TOOLTIP)
        .child(GIF_MOTION_HINT));
  }

  render(t) {
    const liveCtx = this.item ? liveTerminalContext() : null;
    const root = v_flex().id("lp-window-root").track_focus(this.host.handle).size_full().bg(t.popover)
      .on_key_down((e, cx) => {
        // Open/close keys reject held repeats (a long-pressed Space must not
        // let the repeat key immediately close the window it just opened) and
        // any modifier chord; arrows page only as bare keys.
        if (!e.is_held && isBare(e) && (keyName(e) === "escape" || isPlainSpace(e))) { this.close(); cx.stop_propagation(); return; }
        if (!e.is_held && isBare(e) && keyName(e) === "enter" && isVideoItem(this.item)) { this.openExternalCurrent(cx); cx.stop_propagation(); return; }
        const dir = isBare(e) ? arrowDir(e) : 0;
        if (dir !== 0 && this.gallery.length > 1) { this.page(dir); cx.stop_propagation(); }
      })
      .child(this.topBar(t, liveCtx));
    if (!this.item) return root.child(this.emptyBody(t));
    const winBottomBadge = this.item ? resolveItemBadge(this.item, liveCtx, null, t) : null;
    const body = root.child(isVideoItem(this.item) ? this.videoCard(t) : this.canvas());
    // A non-oversized GIF can still be frozen on its first frame by system
    // settings or focus; point at the fix once, below the image.
    if (isGifItem(this.item) && !isOversizedGif(this.item)) body.child(this.gifHintRow(t));
    return body
      // Bottom bar: full original path/URL + size.
      .child(h_flex().flex_none().h(28).px(12).items_center().border_t(1).border_color(t.border)
        .tooltip(formatItemTooltip(this.item, null, winBottomBadge))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_1().truncate().text_size(11).text_color(t.dim)
          .child(this.item.displayPath || this.item.pathOrUrl || ""))
        .child(div().text_size(11).text_color(t.dim).flex_none().child(fmtBytes(this.item.bytes))));
  }
}

/* ------------------------------------------------------------------ */
/* Right-side panel mode                                               */
/* ------------------------------------------------------------------ */
class PanelMode {
  constructor(host) {
    this.host = host;
    this.bare = (props() || {}).bare === true;
    this.items = [];
    this.selected = 0;
    this.preview = null; // cached item for the inline preview
    this.previewFor = null;
    this.previewError = null;
    this.loading = false;
    this.error = null;
    this.listScroll = ScrollHandle.new();
    this.lastFocusKey = "";
    this.lastValidFocus = null; // keep last real terminal focus when sidebar/panel is clicked
    this.termFirstSeen = new Map();
    this.scanGen = 0;       // monotonically increasing focus generation
    this.scanInFlight = 0;  // active scan counter
    this.inFlightGen = 0;   // generation of the latest in-flight scan
    this.previewSeq = 0;    // monotonically increasing preview request id
    this.externalSeq = 0; this.openingExternalKey = null;
    this.openSeq = 0;       // monotonically increasing Quick Look open request id
    this.panelWidth = 320;  // overridden by measured width via on_size_change
    this.copiedFor = null;
    this.copySeq = 0;
    this.copyTimer = null;
    this.lastLinkAt = (() => {
      try { return Number(shared?.("loupe.last")?.at) || 0; }
      catch (_) { return 0; }
    })();
    this.scope = (() => {
      try { return shared?.("loupe.scope") === "current" ? "current" : "all"; }
      catch (_) { return "all"; }
    })();
  }

  setScope(next, cx, opts = null) {
    const val = next === "current" ? "current" : "all";
    const changed = this.scope !== val;
    if (!changed && !opts?.force) return;
    this.scope = val;
    if (changed) {
      try { if (!checking?.()) setShared?.("loupe.scope", val); } catch (_) {}
    }
    if (typeof cx?.notify === "function") {
      try { cx.notify(); } catch (_) {}
    } else {
      this.host.cxNotify();
    }
    this.refresh(cx, { rescan: true, allowOccluded: true });
  }

  toggleScope(cx) {
    this.setScope(this.scope === "current" ? "all" : "current", cx, { force: true });
  }

  close() {
    this.host?.notePanelHidden?.();
    run("layout.hide", { id: "loupe" });
  }

  itemKey(item) {
    return item ? `${item.machine ?? ""}|${item.pathOrUrl || ""}` : "";
  }

  previewKey(item) {
    if (!item) return "";
    if (item.hasRealStat) return `${item.machine ?? ""}|${item.pathOrUrl || ""}|${item.mtimeSec || 0}:${item.bytes || 0}`;
    return `${item.machine ?? ""}|${item.pathOrUrl || ""}`;
  }

  currentFocusCtx(liveCtx = null) {
    const f = focused?.() || {};
    const machine = focusedMachine();
    let focusCtx;
    if (f.terminal || f.cwd) {
      focusCtx = { terminal: f.terminal || null, machine, cwd: f.cwd || null };
      this.lastValidFocus = focusCtx;
    } else if (this.lastValidFocus) {
      const ctx = liveCtx || liveTerminalContext();
      const prevTerm = this.lastValidFocus.terminal;
      const termAlive = !prevTerm || ctx.byAddr.size === 0 || ctx.byAddr.has(prevTerm);
      focusCtx = termAlive
        ? this.lastValidFocus
        : { ...this.lastValidFocus, terminal: null };
    } else {
      focusCtx = { terminal: null, machine, cwd: null };
    }
    const focusKey = `${focusCtx.terminal || ""}|${focusCtx.cwd || ""}|${focusCtx.machine || ""}|${this.scope}`;
    return { focusCtx, focusKey };
  }

  syncOnRender(cx) {
    if (checking?.() || this.host.closed) return;
    if (!panelVisible()) {
      if (this.host.panelWasVisible) this.host.notePanelHidden();
      return;
    }
    try {
      const extScope = shared?.("loupe.scope");
      if (extScope === "current" || extScope === "all") this.scope = extScope;
    } catch (_) {}
    const becameVisible = !this.host.panelWasVisible;
    this.host.panelWasVisible = true;
    let linkChanged = false;
    try {
      const lastAt = Number(shared?.("loupe.last")?.at) || 0;
      if (lastAt > this.lastLinkAt) {
        this.lastLinkAt = lastAt;
        linkChanged = true;
      }
    } catch (_) {}
    const { focusKey } = this.currentFocusCtx();
    const focusChanged = Boolean(this.lastFocusKey) && focusKey !== this.lastFocusKey;
    const coldEmpty = !this.lastFocusKey && this.items.length === 0 && this.scanGen === 0;
    if (becameVisible || focusChanged || coldEmpty || linkChanged) {
      this.refresh(cx, { fromRender: true });
    } else if (!this.lastFocusKey && this.items.length > 0) {
      // Seed focus key when items were externally populated without an initial scan.
      this.lastFocusKey = focusKey;
    }
  }

  refresh(cx, opts = null) {
    const forced = opts?.force === true;
    const rescan = forced || opts?.rescan === true;
    const allowOccluded = rescan || opts?.allowOccluded === true;
    const canShow = () => (allowOccluded ? panelInLayout() : panelVisible());
    if (checking?.() || this.host.closed || !canShow()) return;
    const liveCtx = liveTerminalContext();
    const { focusCtx, focusKey } = this.currentFocusCtx(liveCtx);
    // Merge in-flight scans for the LATEST generation only: a slow abandoned
    // remote scan (older gen) must not wedge periodic refreshes on a fast local focus.
    if (this.inFlightGen > 0 && focusKey === this.lastFocusKey && !rescan) return;
    const gen = ++this.scanGen;
    const prevFocusKey = this.lastFocusKey;
    this.lastFocusKey = focusKey;
    this.scanInFlight++;
    this.inFlightGen = gen;
    this.loading = true;
    if (!opts?.fromRender) cx?.notify?.();
    const ctx = {
      exec, hc, fs,
      homeDir: home(), appHomeDir: cleanAppHome(),
      platform: localPlatform(),
      focusCtx,
      termFirstSeen: this.termFirstSeen,
      scope: this.scope,
      liveTerminals: liveCtx.mergedTerminals,
    };
    const started = this.host.spawn(async () => {
      try {
        const items = await discoverRecentImages(ctx);
        // Drop stale results from an older focus and from a hidden/closed panel.
        if (gen !== this.scanGen || this.host.closed) return;
        if (!canShow()) { if (!panelInLayout()) this.host.notePanelHidden(); return; }
        const prevKey = this.itemKey(this.items[this.selected]);
        const prevPreviewKey = this.previewKey(this.items[this.selected]);
        this.items = items;
        if (prevKey) {
          const kept = this.items.findIndex((it) => this.itemKey(it) === prevKey);
          this.selected = kept >= 0 ? kept : 0;
        } else if (this.selected >= this.items.length) {
          this.selected = 0;
        }
        // The selected item changed (scope switch, reorder, file gone): an
        // in-flight external open for the OLD item must never launch later,
        // and its key must be released NOW so the new selection is not
        // blocked until the old request happens to finish.
        if (this.previewKey(this.items[this.selected]) !== prevPreviewKey) this.invalidateExternal();
        this.error = null;
      } catch (e) {
        if (gen !== this.scanGen || this.host.closed) return;
        this.error = e && e.message ? e.message : String(e);
      } finally {
        // Always release the in-flight slot, even on an early stale/hidden
        // return or an exception, so future refreshes are never wedged.
        this.scanInFlight--;
        if (gen === this.inFlightGen) this.inFlightGen = 0;
        // Only the current generation owns the loading indicator.
        if (gen === this.scanGen) this.loading = false;
        this.host.cxNotify();
        if (gen === this.scanGen && !this.host.closed && canShow()) this.ensurePreview(null, { force: forced, allowOccluded });
      }
    }, cx);
    if (!started) {
      // cx.spawn did not schedule (or threw synchronously): undo the slot,
      // focus key, and loading state we just set, or future refreshes would wedge.
      this.scanInFlight--;
      if (gen === this.inFlightGen) this.inFlightGen = 0;
      if (gen === this.scanGen) {
        this.loading = false;
        this.lastFocusKey = prevFocusKey;
      }
    }
  }

  ensurePreview(cx, opts = null) {
    const forced = opts?.force === true;
    const allowOccluded = forced || opts?.allowOccluded === true;
    const canShow = () => (allowOccluded ? panelInLayout() : panelVisible());
    const item = this.items[this.selected];
    if (!item || this.host.closed || !canShow()) {
      this.preview = null; this.previewFor = null; this.previewError = null; this.previewReqId = 0; return;
    }
    const key = this.previewKey(item);
    const sameKey = this.previewFor === key;
    if (!forced && sameKey && this.preview) return;
    if (!forced && sameKey && this.previewPending) return; // merge duplicate downloads
    this.previewFor = key;
    if (!sameKey) this.preview = null;
    this.previewError = null;
    this.previewPending = true;
    // Each request gets a unique identity so A→B→A (same key for A) cannot
    // let the FIRST A task overwrite the THIRD task's result or clear its
    // pending flag (both writes are guarded by key AND request id).
    const reqId = ++this.previewSeq;
    this.previewReqId = reqId;
    const deadlineMs = Date.now() + PREVIEW_BUDGET_MS;
    const started = this.host.spawn(async () => {
      try {
        if (!forced && item.kind === "url" && hasValidCachedMeta(item)) {
          const abs = `${cleanAppHome()}/${item.relPath}`;
          if (typeof fs?.exists === "function" && await fs.exists(abs)) {
            if (!this.host.closed && canShow() &&
                this.previewFor === key && this.previewReqId === reqId) {
              this.preview = {
                cacheFile: item.cacheFile,
                relPath: item.relPath,
                width: item.width,
                height: item.height || 0,
                format: item.format || "png",
                bytes: item.bytes || 0,
                createdAtSec: item.createdAtSec || 0,
                mtimeSec: item.mtimeSec || 0,
                firstCachedAt: item.firstCachedAt || 0,
                lastAccessedAt: item.lastAccessedAt || 0,
                terminal: item.terminal || null,
                raw: item.raw || null,
                program: sanitizeProgram(item.program),
                displayPath: item.pathOrUrl,
                sourceTag: item.source || "hist",
                machine: item.machine ?? null,
              };
              this.previewError = null;
            }
            return;
          }
        }
        const itemProg = sanitizeProgram(item.program)
          || (item.terminal ? sanitizeProgram(liveTerminalContext().byAddr.get(item.terminal)?.program) : null);
        const cached = await cacheImageSource(
          {
            kind: item.kind || "file",
            pathOrUrl: item.pathOrUrl,
            machine: item.machine ?? null,
            label: item.source,
            previewOnly: true,
            force: forced,
            weakAttribution: item.weakOwner === true,
            terminal: item.terminal || null,
            raw: item.raw || null,
            program: itemProg,
          },
          { exec, fs, appHomeDir: cleanAppHome(), platform: localPlatform(), writeTextFile },
          deadlineMs,
        );
        if (Date.now() >= deadlineMs) {
          if (!this.host.closed && canShow() &&
              this.previewFor === key && this.previewReqId === reqId) {
            this.preview = null;
            this.previewError = "timed out";
          }
          return;
        }
        if (!this.host.closed && canShow() &&
            this.previewFor === key && this.previewReqId === reqId) {
          this.preview = cached;
          this.previewError = null;
        }
      } catch (e) {
        // If this entry comes from local viewing history and its cached copy
        // still exists on disk, fall back to the cached copy even when the
        // original file moved or the remote host is offline.
        let fallback = null;
        if (item.source === "hist" && item.relPath && item.cacheFile) {
          try {
            const abs = `${cleanAppHome()}/${item.relPath}`;
            if (await fs.exists(abs)) {
              fallback = {
                cacheFile: item.cacheFile,
                relPath: item.relPath,
                width: item.width || 0,
                height: item.height || 0,
                format: item.format || "",
                bytes: item.bytes || 0,
                createdAtSec: item.createdAtSec || 0,
                mtimeSec: item.mtimeSec || 0,
                firstCachedAt: item.firstCachedAt || 0,
                lastAccessedAt: item.lastAccessedAt || 0,
                terminal: item.terminal || null,
                raw: item.raw || null,
                program: sanitizeProgram(item.program),
                displayPath: item.pathOrUrl,
                sourceTag: "hist",
                machine: item.machine ?? null,
              };
            }
          } catch (_) { /* ignore fallback probe error */ }
        }
        if (!this.host.closed && canShow() &&
            this.previewFor === key && this.previewReqId === reqId) {
          if (fallback) {
            this.preview = fallback;
            this.previewError = null;
          } else {
            this.preview = null;
            this.previewError = e && e.message ? e.message : "cannot load image";
          }
        }
      } finally {
        // Only the owning request clears its pending flag; a newer request to
        // the same key must not be undone by an older task's completion.
        if (this.previewFor === key && this.previewReqId === reqId) this.previewPending = false;
        this.host.cxNotify();
      }
    });
    if (!started && this.previewReqId === reqId) {
      // Not scheduled / synchronous throw: drop our pending state.
      this.previewPending = false;
    }
  }

  async clearCache(cx) {
    // Clearing the cache invalidates any in-flight external open: the file it
    // is about to launch may be gone, and its key must not block a retry.
    this.invalidateExternal();
    try {
      await clearAllCache({ fs, exec, appHomeDir: cleanAppHome(), writeTextFile });
      this.items = this.items.filter((it) => it?.source !== "hist");
      for (const it of this.items) {
        if (it?.relPath) it.relPath = null;
        if (it?.cacheFile) it.cacheFile = null;
      }
      this.selected = this.items.length ? Math.max(0, Math.min(this.selected, this.items.length - 1)) : 0;
      this.preview = null;
      this.previewFor = null;
      this.previewError = this.items.length ? "Cache cleared" : null;
    } catch (e) { this.error = e && e.message ? e.message : String(e); }
    this.host.cxNotify();
  }

  async deleteOne(cx) {
    this.invalidateExternal();
    if (!this.preview) return;
    const deletedFile = this.preview.cacheFile;
    const curItem = this.items[this.selected];
    try { await deleteCachedEntry(deletedFile, { fs, exec, appHomeDir: cleanAppHome(), writeTextFile }); }
    catch (_) { /* ignore */ }
    this.items = this.items.filter((it) => !(it?.source === "hist" && it?.cacheFile === deletedFile));
    for (const it of this.items) {
      if (it?.cacheFile === deletedFile) {
        it.relPath = null;
        it.cacheFile = null;
      }
    }
    this.selected = this.items.length ? Math.max(0, Math.min(this.selected, this.items.length - 1)) : 0;
    this.preview = null;
    this.previewFor = null;
    if (curItem?.source === "hist" && this.items.length > 0) {
      this.previewError = null;
      this.ensurePreview(cx, { allowOccluded: true });
    } else {
      this.previewError = "Removed from cache";
    }
    this.host.cxNotify();
  }

  copyItem(item, cx) {
    if (!item) return;
    const text = item.displayPath || item.pathOrUrl || "";
    try {
      if (typeof cx?.write_to_clipboard === "function") cx.write_to_clipboard(text);
      else this.host.cxWriteToClipboard(text);
    } catch (_) { /* clipboard unavailable */ }
    const key = this.itemKey(item);
    this.copiedFor = key;
    const seq = ++this.copySeq;
    const notifyView = (c) => {
      if (typeof c?.notify === "function") {
        try { c.notify(); return; } catch (_) {}
      }
      this.host.cxNotify();
    };
    const resetCopied = (cx2) => {
      if (this.host.closed || seq !== this.copySeq) return;
      this.copiedFor = null;
      notifyView(cx2);
    };
    notifyView(cx);
    try { this.copyTimer?.cancel?.(); } catch (_) {}
    const timerObj = typeof cx?.timer?.after === "function"
      ? cx.timer
      : (typeof this.host.cxRef?.timer?.after === "function" ? this.host.cxRef.timer : null);
    let armed = false;
    if (timerObj) {
      try {
        this.copyTimer = timerObj.after(1500, (cx2) => resetCopied(cx2));
        armed = true;
      } catch (_) { armed = false; }
    }
    if (!armed) {
      let ranCallback = false;
      const started = this.host.spawn(async (cx2) => {
        ranCallback = true;
        const sleeper = typeof cx2?.sleep === "function" ? cx2
          : (typeof cx?.sleep === "function" ? cx : this.host.cxRef);
        if (typeof sleeper?.sleep === "function") await sleeper.sleep(1500);
        resetCopied(cx2);
      }, cx);
      const hasAnySleep = typeof cx?.sleep === "function" || typeof this.host.cxRef?.sleep === "function";
      if (!started || (!ranCallback && !hasAnySleep && typeof cx?.spawn === "function" && cx.spawn.length === 0)) {
        this.copiedFor = null;
        notifyView(cx);
      }
    }
  }

  copyPath(cx) {
    this.copyItem(this.items[this.selected], cx);
  }

  revealItem(item, pv, cx) {
    if (!item || this.host.closed) return;
    const key = this.previewKey(item);
    this.host.spawn(async (cx2) => {
      await revealItem(item, pv, cx2 || cx, () => {
        if (item.relPath) { item.relPath = null; item.cacheFile = null; }
        if (this.previewFor === key) {
          this.preview = null;
          this.previewFor = null;
          this.host.cxNotify();
        }
      });
    }, cx);
  }

  jumpItem(item, pv, cx) {
    if (!item || this.host.closed) return;
    const target = pv && (pv.terminal || pv.raw)
      ? { ...item, terminal: item.terminal || pv.terminal || null, raw: item.raw || pv.raw || null }
      : item;
    this.host.spawn(async (cx2) => { await jumpToConversation(target, cx2 || cx); }, cx);
  }

  select(i, cx) {
    this.invalidateExternal();
    this.selected = i;
    this.host.cxNotify();
    this.ensurePreview(cx, { allowOccluded: true });
  }

  async openSelected() {
    const item = this.items[this.selected];
    if (!item) return;
    // Request generation: only the LATEST open request may pop. A slow image
    // (e.g. a remote pull) that lands after a newer open must not replace the
    // newer window, nor re-open one the user already closed, under the shared
    // key "loupe".
    const seq = ++this.openSeq;
    const stale = () => seq !== this.openSeq || this.host.closed || !panelVisible();
    // Already-previewed entry: promote it to viewing history and pop the LOCAL
    // cached copy instantly — no re-download, no remote pull, works offline.
    const pv = this.preview;
    const pvKey = hasValidCachedMeta(pv) ? this.previewKey(item) : null;
    if (pvKey && this.previewFor === pvKey) {
      const promoted = await promoteCachedEntry(pv.cacheFile, { fs, appHomeDir: cleanAppHome(), writeTextFile }, Date.now() + PREVIEW_BUDGET_MS).catch(() => false);
      // The promotion is async: invalidateOpen() (or a newer openSelected)
      // while it was suspended must early-return HERE too — an expired request
      // may never fall through to the popWindow below.
      if (stale()) return;
      if (promoted) { popWindow(pv, stale); return; }
      // The preview's cached copy is gone (deleted/evicted): strip the dead
      // pointer so popWindow re-caches from the source instead of popping a
      // broken cached item.
      popWindow({ ...item, relPath: null, cacheFile: null }, stale);
      return;
    }
    // Otherwise open the source: the active cache commit promotes a
    // preview-only copy into viewing history before opening it.
    popWindow(item, stale);
  }

  /** Bump the open generation so EVERY in-flight Quick Look request turns
   * stale: the host calls this when the gallery hides, and a request that
   * lands after the panel hid (or after it hid and showed again) can never
   * pop a window. */
  invalidateOpen() { this.openSeq++; }

  invalidateExternal() { this.externalSeq++; this.openingExternalKey = null; }

  openExternalItem(item, pv, cx) {
    if (checking?.() || this.host.closed || !panelVisible() || !isVideoItem(item, pv) || this.openingExternalKey) return;
    const key = this.itemKey(item), version = this.previewKey(item), seq = ++this.externalSeq;
    const deadline = Date.now() + PREVIEW_BUDGET_MS;
    const stale = () => this.host.closed || !panelVisible() || seq !== this.externalSeq || this.previewKey(this.items[this.selected]) !== version || Date.now() >= deadline;
    this.openingExternalKey = key; this.host.cxNotify();
    const started = this.host.spawn(async () => {
      try {
        const path = await resolveExternalMedia(item, pv, stale, deadline);
        if (!path || stale()) return;
        await openExternalMediaPath(path);
      } catch (e) {
        if (!stale()) notify({ title: "Loupe", body: e?.message || String(e), level: "warning" });
      } finally {
        if (seq === this.externalSeq) { this.openingExternalKey = null; this.host.cxNotify(); }
      }
    }, cx);
    if (!started) { this.openingExternalKey = null; this.host.cxNotify(); }
  }

  onKeyDown(e, cx) {
    if (!this.items.length) return;
    const key = keyName(e);
    let delta = 0;
    if (key === "down" || key === "arrowdown") delta = isBare(e) ? 1 : 0;
    else if (key === "up" || key === "arrowup") delta = isBare(e) ? -1 : 0;
    if (delta) {
      const i = Math.max(0, Math.min(this.items.length - 1, this.selected + delta));
      if (i !== this.selected) {
        this.select(i, cx);
        try { this.listScroll?.scroll_to_item?.(i); } catch (_) {}
      }
    } else if (!e.is_held && isBare(e) && (key === "enter" || isPlainSpace(e))) {
      if (key === "enter" && isVideoItem(this.items[this.selected], this.preview)) this.openExternalItem(this.items[this.selected], this.preview, cx);
      else this.openSelected();
    }
    else return;
    cx.stop_propagation();
  }

  render(t) {
    const body = v_flex().id("lp-panel-root").track_focus(this.host.handle).size_full().min_h(0)
      .on_key_down((e, cx) => this.onKeyDown(e, cx));
    if (!this.bare) body.bg(t.background).rounded(10).border_1().border_color(t.border);

    const liveCtx = liveTerminalContext();
    const { focusCtx } = this.currentFocusCtx(liveCtx);
    const focusTerm = focusCtx.terminal || null;
    const curInfo = focusTerm ? liveCtx.byAddr.get(focusTerm) : null;
    const curProg = sanitizeProgram(curInfo?.program);
    const scopeLabel = this.scope === "current"
      ? (focusTerm ? shortTerminalId(focusTerm) : "Current")
      : "All";
    const scopeTip = this.scope === "current"
      ? `Filtered to current conversation${focusTerm ? ` (${shortTerminalId(focusTerm)})` : ""} — click to show all`
      : `Showing all recent images — click to filter to current conversation${focusTerm ? ` (${shortTerminalId(focusTerm)})` : ""}`;
    const scopeBtn = h_flex().id("lp-scope-toggle").h(22).px(7).gap(4).rounded(6).flex_none()
      .items_center().border(1).cursor_pointer().text_size(11)
      .tooltip(scopeTip).accessibility_label(scopeTip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.toggleScope(cx));
    if (this.scope === "current") {
      scopeBtn.bg(t.selected || t.hover).border_color(t.accent).text_color(t.accent).font_semibold();
      if (curProg?.icon) {
        scopeBtn.child(curProg.tint
          ? svg(curProg.icon).size(12).flex_none().text_color(t.accent)
          : image(curProg.icon).size(12).flex_none());
      }
      scopeBtn.child(scopeLabel);
    } else {
      scopeBtn.bg(t.raised).border_color(t.border).text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .child(scopeLabel);
    }

    // Header
    body.child(h_flex().flex_none().h(40).px(10).gap(6).items_center().border_b(1).border_color(t.border)
      .child(loupeLogo(t, 16))
      .child(div().flex_none().text_size(13).font_semibold().text_color(t.foreground).child("Loupe"))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`(${this.items.length})`))
      .child(div().flex_1().min_w(0))
      .child(scopeBtn)
      .child(iconButton("lp-panel-refresh", "refresh", "Refresh recent images", (cx) => this.refresh(cx, { force: true }), t))
      .child(iconButton("lp-panel-clear", "trash", "Clear Loupe cache", (cx) => this.clearCache(cx), t))
      .child(iconButton("lp-panel-close", "close", "Close Loupe panel", () => this.close(), t)));

    if (this.error) body.child(div().flex_none().px(10).py(6).text_size(11).text_color(t.accent).child(this.error));

    // Inline preview card
    if (this.items.length === 0) {
      const emptyMsg = this.loading
        ? "Scanning…"
        : (this.scope === "current" ? "No images in this conversation" : "No recent images");
      const emptyBox = v_flex().flex_none().py(28).gap(8).items_center().justify_center()
        .child(div().text_size(12).text_color(t.muted).child(emptyMsg));
      if (!this.loading && this.scope === "current") {
        emptyBox.child(div().id("lp-scope-show-all").px(10).py(4).rounded(6)
          .bg(t.raised).border(1).border_color(t.border).text_size(11).text_color(t.foreground)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .tooltip("Show all recent images").accessibility_label("Show all recent images")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.setScope("all", cx))
          .child("Show all"));
      }
      body.child(emptyBox);
    } else {
      const item = this.items[this.selected];
      const pv = this.preview;
      const pvBadge = resolveItemBadge(item, liveCtx, focusTerm, t);
      const itemTip = formatItemTooltip(item, pv, pvBadge);
      const pvCopied = this.copiedFor === this.itemKey(item);
      // Measured via .on_size_change on the stable preview container (logical
      // px); divide by zoom to get image-space width. Never hardcode 320.
      // Keep the preview stage height fixed (PREVIEW_STAGE_H) across images,
      // loading, and error states so clicking rows never jumps the list below.
      const availW = Math.max(40, this.panelWidth / zoom() - 32);
      const { drawW, drawH } = computeFitBox({
        width: pv?.width || item.width || 800,
        height: pv?.height || item.height || 600,
        availW, availH: PREVIEW_STAGE_H - 12, mode: "fit", maxUpscale: 2,
      });
      const card = v_flex().id("loupe-preview").flex_none().px(10).py(8).gap(6).border_b(1).border_color(t.border)
        .on_size_change((size, cx2) => {
          const w = Number(size?.width) || 0;
          if (w > 0 && Math.abs(w - this.panelWidth) > 0.5) { this.panelWidth = w; cx2?.notify?.(); }
        });
      const stage = div().id("loupe-preview-stage").h(PREVIEW_STAGE_H).flex_none()
        .flex().items_center().justify_center().bg(t.raised).rounded(8)
        .tooltip(itemTip);
      if (isVideoItem(item, pv)) {
        if (this.previewError) stage.px(10).child(div().text_size(11).text_color(t.muted).child("MP4 unavailable: " + this.previewError));
        else stage.child(v_flex().px(10).gap(8).items_center()
          .child(svg(ICON("video")).size(22).text_color(t.accent))
          .child(div().text_size(12).text_color(t.foreground).child("MP4 Video · External player"))
          .child(div().text_size(11).text_color(t.muted).child("Not played inline — opens in system default player"))
          .child(div().id("lp-pv-play").px(10).py(6).rounded(6).bg(t.hover).text_color(t.foreground).cursor_pointer()
            .tooltip("Open MP4 in system default video player (Enter)").accessibility_label("Open MP4 in system default video player (Enter)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.openExternalItem(item, pv, cx))
            .child(this.openingExternalKey === this.itemKey(item) ? "Opening…" : "Open in external player")));
      } else if (isOversizedGif(item, pv)) {
        stage.px(10).child(div().text_size(11).text_color(t.muted).child("Preview unavailable: GIF exceeds 16 MiB limit"));
      } else if (pv && pv.relPath) {
        stage.child(image(pv.relPath).id(`lp-pv-img:${pv.cacheFile || pv.relPath}`).w(drawW).h(drawH).flex_none());
      } else if (this.previewPending) {
        stage.child(div().text_size(11).text_color(t.dim).child("Loading preview…"));
      } else {
        const msg = this.previewError ? `Preview unavailable: ${this.previewError}` : "Preview unavailable";
        stage.px(10).child(div().text_size(11).text_color(t.muted).truncate().child(msg));
      }
      card.child(stage);
      card.child(h_flex().gap(4).items_center()
        .child(h_flex().gap(4).flex_none().items_center()
          .child(renderBadgeIcon(pvBadge, item, t, 14))
          .child(div().text_size(10).font_semibold().text_color(pvBadge.color).child(pvBadge.label)))
        .child(div().flex_1().truncate().text_size(11).text_color(t.foreground).tooltip(itemTip).child(baseName(item.pathOrUrl)))
        .child(iconButton("lp-pv-open", "expand", "Open in floating window", () => this.openSelected(), t))
        .child(iconButton("lp-pv-jump", "locate", "Jump to conversation", (cx) => this.jumpItem(item, pv, cx), t))
        .child(iconButton("lp-pv-reveal", "folder", revealTooltipFor(item, pv), (cx) => this.revealItem(item, pv, cx), t))
        .child(iconButton("lp-pv-copy", pvCopied ? "check" : "copy", pvCopied ? "Copied!" : "Copy path", (cx) => this.copyItem(item, cx), t, pvCopied ? { color: t.accent, hoverColor: t.accent } : null))
        .child(iconButton("lp-pv-del", "trash", "Remove from Loupe cache", (cx) => this.deleteOne(cx), t)));
      card.child(div().text_size(10).text_color(t.dim).truncate().tooltip(itemTip)
        .child(isVideoItem(item, pv) ? `${pv?.width || item.width ? `${pv?.width || item.width}x${pv?.height || item.height} · ` : ""}MP4 (external) · ${fmtBytes(pv?.bytes || item.bytes)} · ${fmtAgo(displayTimeSec(item, pv))}`
          : `${pv?.width || item.width || "?"}x${pv?.height || item.height || "?"} · ${fmtBytes(pv?.bytes || item.bytes)} · ${fmtAgo(displayTimeSec(item, pv))}`));
      body.child(card);
    }

    // Scrollable list with a paired Scrollbar.
    const rows = this.items.map((item, i) => {
      const active = i === this.selected;
      const pv = active ? this.preview : null;
      const rowBadge = resolveItemBadge(item, liveCtx, focusTerm, t);
      const rowTip = formatItemTooltip(item, pv, rowBadge);
      const rowCopied = this.copiedFor === this.itemKey(item);
      const row = h_flex().id(`lp-row-${i}`).px(10).py(6).gap(6).items_center()
        .cursor_pointer().tooltip(rowTip)
        .on_mouse_down("left", (e, cx) => {
          this.host.handle.focus();
          this.select(i, cx);
          if (e.click_count >= 2) this.openSelected();
          cx.stop_propagation();
        })
        .when(active, (el) => el.bg(t.hover))
        .when(item.kind !== "url" && item.machine === null, (el) => el.drag_paths([item.pathOrUrl]))
        .child(h_flex().w(46).flex_none().items_center().gap(4)
          .child(renderBadgeIcon(rowBadge, item, t, 14))
          .child(div().min_w(0).truncate().text_size(10)
            .when(rowBadge.isCurrent, (el) => el.font_semibold())
            .text_color(rowBadge.color)
            .child(rowBadge.label)))
        .child(v_flex().flex_1().min_w(0)
          .child(isVideoItem(item, pv) ? h_flex().gap(4).items_center()
            .child(div().flex_1().min_w(0).text_size(11).text_color(t.foreground).truncate().child(baseName(item.pathOrUrl)))
            .child(div().text_size(9).px(4).rounded(3).bg(t.raised).text_color(t.muted).child("MP4"))
            : div().text_size(11).text_color(t.foreground).truncate().child(baseName(item.pathOrUrl)))
          .child(div().text_size(10).text_color(t.dim).truncate().child(item.pathOrUrl)))
        .when(active, (el) => el.child(h_flex().gap(2).flex_none().items_center()
          .when(Boolean(item.terminal || pv?.terminal || extractAgyConversationId(item.pathOrUrl) || item.kind !== "url"),
            (g) => g.child(iconButton(`lp-row-jump-${i}`, "locate", "Jump to conversation", (cx) => this.jumpItem(item, pv, cx), t, { size: 20, iconSize: 12, rounded: 4 })))
          .child(iconButton(`lp-row-reveal-${i}`, "folder", revealTooltipFor(item, pv), (cx) => this.revealItem(item, pv, cx), t, { size: 20, iconSize: 12, rounded: 4 }))
          .child(iconButton(`lp-row-copy-${i}`, rowCopied ? "check" : "copy", rowCopied ? "Copied!" : "Copy path", (cx) => this.copyItem(item, cx), t, { size: 20, iconSize: 12, rounded: 4, color: rowCopied ? t.accent : t.muted, hoverColor: rowCopied ? t.accent : t.foreground }))))
        .child(div().text_size(10).text_color(t.dim).flex_none().child(fmtAgo(displayTimeSec(item))));
      return row;
    });
    body.child(div().relative().flex_1().min_h(0)
      .child(div().id("loupe-list").size_full().overflow_y_scroll().track_scroll(this.listScroll)
        .children(rows))
      .child(Scrollbar.vertical("loupe-list").absolute().inset_0()));
    return body;
  }
}

/* ------------------------------------------------------------------ */
/* Persistent trigger button (sidebar footer, props.mode === "trigger") */
/* ------------------------------------------------------------------ */
class TriggerMode {
  constructor(host) { this.host = host; }

  /**
   * A bare toggle button for the layout's sidebar footer: no focus grab, no
   * scan, no timer - the footer must never steal the terminal's keyboard nor
   * start work on its own. Clicking toggles the right-side gallery.
   */
  render(t) {
    // Open state: the right-side gallery is currently expanded. The button
    // matches the native sidebar settings button (26x26, rounded(7), 15px
    // icon) inside a 43px slot: the 1px divider hugs the left edge and the
    // button is centered in the remaining 42px (8px left, 26px button, 8px
    // right), matching sidebar-footer's px(8) so gear->divider, divider->icon
    // and icon->right-border are strictly equidistant (8px box / 13.5px glyph).
    // Same-family grey palette as the native gear button, never a bright accent.
    // Unlike panel callers, the trigger only lights up for a known visible panel.
    const open = panelVisible(false);
    return h_flex().id("lp-trigger-root").w_full().h_full().items_center().border_t(1).border_color(t.border)
      .child(div().w(1).h(14).bg(t.border).flex_none())
      .child(h_flex().flex_1().h_full().items_center().justify_center()
        .child(div().id("lp-trigger").flex_none().w(26).h(26).rounded(7)
          .flex().items_center().justify_center()
          .text_color(t.dim).cursor_pointer()
          .tooltip("Loupe (Ctrl+Shift+I)")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .when(open, (el) => el.bg(t.hover).text_color(t.foreground))
          .on_click((_e, _cx) => run("layout.toggle:loupe"))
          .child(svg(ICON("gallery")).size(15))));
  }
}

/* ------------------------------------------------------------------ */
/* View host                                                          */
/* ------------------------------------------------------------------ */
export default class Loupe extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.closed = false;
    this.panelWasVisible = panelVisible(); // panel-visibility transition tracker
    this.cxRef = cx;
    this.panelWidth = 320;
    this.windowMode = null;
    this.panelMode = null;
    this.triggerMode = null;
    this.timer = null;
    const p = props() || {};
    const isWindow = p.mode === "window" || Boolean(p.overlay);
    if (isWindow) this.windowMode = new WindowMode(this);
    else if (p.mode === "trigger") this.triggerMode = new TriggerMode(this);
    else this.panelMode = new PanelMode(this);

    // No side effects during `herdr-app check`.
    if (checking?.()) return;

    // Do not steal typing from the terminal when the side panel appears.
    if (this.windowMode) {
      try { this.handle.focus(); } catch (_) { /* not focusable in overlay */ }
    }
    if (this.windowMode && !this.windowMode.item) {
      // Opened without an item (mod.open / command palette): discover the
      // recent images and show the newest, so an empty window is useful and
      // never a dead end. Spawned like the panel bootstrap, never in init's
      // synchronous path.
      try {
        cx.spawn(async (cx2) => {
          this.cxRef = cx2;
          if (this.closed || !this.windowMode || this.windowMode.item) return;
          this.windowMode.refresh(cx2);
        });
      } catch (_) { /* no task scope: the window keeps its empty state */ }
    }
    if (this.panelMode) {
      try {
        this.timer = cx.timer.every(PANEL_REFRESH_MS, (cx2) => {
          if (this.closed) return;
          if (!panelVisible()) { this.notePanelHidden(); return; }
          this.panelWasVisible = true;
          // Periodic refresh is unconditional: new output must appear even
          // when a previous scan already produced results. refresh() merges
          // in-flight tasks and applies generation guards.
          this.panelMode.refresh(cx2);
        });
      } catch (_) { this.timer = null; }
      cx.spawn(async (cx2) => {
        this.cxRef = cx2;
        if (this.closed) return;
        if (panelVisible()) {
          try {
            const last = shared("loupe.last");
            if (last && this.panelMode.items.length === 0) this.panelMode.refresh(cx2);
          } catch (_) { /* no shared state yet */ }
          this.panelMode.ensurePreview(cx2);
        }
        if (typeof nextCommand === "function") {
          while (!this.closed) {
            let cmd = null;
            try { cmd = await nextCommand(); } catch (_) { break; }
            if (!cmd || this.closed) break;
            if (cmd === "toggle_scope") this.panelMode?.toggleScope(cx2);
            else if (cmd === "scope_current") this.panelMode?.setScope("current", cx2, { force: true });
            else if (cmd === "scope_all") this.panelMode?.setScope("all", cx2, { force: true });
            else if (cmd === "refresh") this.panelMode?.refresh(cx2, { force: true });
          }
        }
      });
    }
  }

  cxNotify() { try { this.cxRef?.notify?.(); } catch (_) { /* stale cx */ } }
  /**
   * The gallery panel just went hidden (the trigger stays visible): bump the
   * open generation so any in-flight Quick Look request turns stale and can
   * never pop a window after the panel is gone.
   */
  notePanelHidden() {
    // Invalidate the SAME generation openSelected() reads (PanelMode.openSeq),
    // not a field on the host: otherwise a request that lands after the panel
    // hid - or after it hid and showed again - would still pop. EVERY hidden
    // detection invalidates unconditionally: gating on panelWasVisible would
    // miss a hide that happens before any visible timer tick re-registers the
    // panel (hide -> show -> slow open -> hide again before the next tick).
    this.panelWasVisible = false;
    this.panelMode?.invalidateOpen?.();
    this.panelMode?.invalidateExternal?.();
  }
  cxWriteToClipboard(text) { try { this.cxRef?.write_to_clipboard?.(text); } catch (_) { /* unavailable */ } }
  /** @returns {boolean} true only if cx.spawn actually scheduled the task. */
  spawn(fn, runCx = null) {
    const candidates = [];
    if (typeof runCx?.spawn === "function") candidates.push(runCx);
    if (typeof this.cxRef?.spawn === "function" && this.cxRef !== runCx) candidates.push(this.cxRef);
    for (const c of candidates) {
      try {
        c.spawn(async (cx2) => { if (cx2) this.cxRef = cx2; await fn(cx2); });
        return true;
      } catch (_) { /* try fallback cxRef */ }
    }
    return false;
  }
  async close() {
    try { this.timer?.cancel?.(); } catch (_) {}
    this.closed = true;
    this.timer = null;
    try { this.panelMode?.copyTimer?.cancel?.(); } catch (_) {}
    try { this.windowMode?.copyTimer?.cancel?.(); } catch (_) {}
    if (this.panelMode) {
      this.panelMode.scanGen++;
      this.panelMode.inFlightGen = 0;
      this.panelMode.previewFor = null;
      this.panelMode.preview = null;
      try { this.panelMode.listScroll?.release?.(); } catch (_) {}
      this.panelMode.invalidateOpen(); this.panelMode.invalidateExternal();
    }
    if (this.windowMode) {
      this.windowMode.closed = true;
      this.windowMode.invalidateExternal();
      this.windowMode.scanGen++; this.windowMode.loadSeq++;
      this.windowMode.item = null;
    }
  }

  render(cx) {
    const t = theme();
    if (this.windowMode) return this.windowMode.render(t);
    if (this.triggerMode) return this.triggerMode.render(t);
    if (this.panelMode) {
      this.panelMode.host = this;
      this.panelMode.syncOnRender(cx);
      return this.panelMode.render(t);
    }
    return div().size_full();
  }
}
