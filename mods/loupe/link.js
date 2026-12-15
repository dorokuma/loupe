// Terminal link handler: cache the clicked image and pop a floating window.
// Pure QuickJS ESM: no Buffer/URL/atob/btoa/timers/node:*.
import { exec, openOverlay, notify, setShared, appHome, home, panes, terminals, window as herdrWindow, writeTextFile } from "herdr";
import * as fs from "fs/promises";
import { parseRawLinkTarget, expandHome, resolveHomeFor, needsHomeExpansion } from "./discover.js";
import { cacheImageSource } from "./cache.js";
import { computeInitialWindowSize } from "./image-meta.js";

/** One shared total budget for probe + reads + publish (default ~25 s). */
export const LINK_BUDGET_MS = 25000;

function programForTerminal(tid) {
  if (!tid) return null;
  try {
    const p = typeof panes === "function" ? panes().find((x) => x && x.terminal === tid) : null;
    if (p?.program) return p.program;
    const t = typeof terminals === "function" ? terminals().find((x) => x && x.address === tid) : null;
    return t?.program || null;
  } catch (_) {
    return null;
  }
}

/**
 * @param {any} click LinkClick: { link, source }
 * @returns {Promise<"handled">}
 */
export async function handleLink(click) {
  try {
    const link = click?.link ?? {};
    const source = click?.source ?? {};
    // LinkClick.source carries the clicked terminal's real machine; focused()
    // has no `machine` field, so never derive it from the focused terminal here.
    const machine = source.machine ?? null;
    let platform = "linux";
    try { platform = herdrWindow?.()?.platform === "windows" ? "windows" : (herdrWindow?.()?.platform === "macos" ? "macos" : "linux"); }
    catch (_) { platform = "linux"; }
    const deadlineMs = Date.now() + LINK_BUDGET_MS;
    let kind = link.kind === "url" ? "url" : "file";
    let pathOrUrl = "";

    if (kind === "url") {
      pathOrUrl = link.url || link.raw || "";
    } else {
      if (typeof link.path === "string" && link.path.length > 0) {
        pathOrUrl = link.path;
      } else if (typeof link.raw === "string") {
        const parsed = parseRawLinkTarget(link.raw, source.cwd || null);
        // Only a leading '~/', encoded by parseRawLinkTarget as HOME_PLACEHOLDER,
        // actually needs the remote $HOME (see needsHomeExpansion).
        const needsHome = needsHomeExpansion(parsed);
        if (machine === null) {
          // Local terminal: expand '~/' against THIS machine's home().
          pathOrUrl = expandHome(parsed, home());
        } else if (needsHome) {
          // Remote terminal: ONLY a '~/' target needs the remote $HOME.
          // Absolute paths and cwd-expanded relative paths are already final —
          // probing HOME for them adds a needless dependency (empty/failed HOME
          // would otherwise break an otherwise-readable image).
          const refHome = await resolveHomeFor(exec, machine, null);
          if (refHome == null) throw new Error("could not resolve remote home directory");
          pathOrUrl = expandHome(parsed, refHome);
        } else {
          // No placeholder: the path is already absolute or cwd-resolved.
          pathOrUrl = parsed;
        }
      }
    }
    if (!pathOrUrl) throw new Error("no image target");

    const item = await cacheImageSource(
      {
        kind, pathOrUrl, machine,
        label: machine ? `remote:${machine}` : "terminal",
        terminal: source.terminal || null,
        raw: typeof link.raw === "string" && link.raw ? link.raw : null,
        program: programForTerminal(source.terminal || null),
      },
      { exec, fs, appHomeDir: appHome(), platform, writeTextFile },
      deadlineMs,
    );

    // The whole operation shares one deadline. If the budget ran out during
    // the transfer, drop the result: never pop a window past the deadline.
    if (Date.now() >= deadlineMs) throw new Error("image transfer budget exhausted");

    const { width, height } = computeInitialWindowSize(item);
    openOverlay({
      mod: "loupe",
      kind: "window",
      key: "loupe",
      width,
      height,
      props: { mode: "window", item },
    });
    setShared("loupe.last", { at: Date.now(), relPath: item.relPath });
    return "handled";
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    try {
      notify({ title: "Loupe", body: message, level: "warning" });
    } catch (_) { /* notification toast unavailable */ }
    return "handled";
  }
}