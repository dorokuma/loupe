# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.4] - 2026-12-26

### Fixed

- **Unified Windows/POSIX path exclusion & PowerShell directory pruning (`mods/loupe/discover.js`, `tests/discover.test.mjs`)**: unified Windows and POSIX path folding and the 9-directory exclusion table across `isExcludedAgentImage()` and `scanDirs()`, applied the `appHomeDir` skip and `scanHomeDir` `depth=1` clamp before entering the Windows scan branch, and replaced `Get-ChildItem -Recurse` / `Directory.Parent.Name` in `buildWindowsScanCommand()` with level-by-level queue pruning against the full 9-directory exclusion list.

## [0.3.3] - 2026-12-21

Thanks to [@KOP-XIAO](https://github.com/KOP-XIAO) for contributing the PanelMode force-refresh alignment and the non-Linux release-gate fix in [#2](https://github.com/dorokuma/loupe/pull/2).

### Fixed

- **PanelMode force-refresh aligned with v0.3.2 (`mods/loupe/main.js`)**: separated `force` / `rescan` / `allowOccluded` so ordinary row and scope switches keep the fast-hit path, while an explicit Refresh bypasses the `previewFor === key` early return and cache shortcuts, keeps the previous image during the refresh, and clears it on timeout or failure.
- **Non-Linux release gate (`scripts/release-check.sh`, `tests/view-and-link.test.mjs`)**: Linux still requires `0 skipped`; on non-Linux only explicitly `# Linux-only` skips are allowed, and the `herdr-app` lookup now covers `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.

## [0.3.2] - 2026-12-20

### Fixed

- **Honor floating-window Refresh within the 60-second cache throttle (`mods/loupe/main.js`)**: pass `force: true` from `WindowMode.refresh` through `WindowMode.select` to `cacheImageSource` when reloading the same item, so explicit refreshes bypass cache fast-hits while preserving the view; ordinary image switching keeps the fast-hit path.

## [0.3.1] - 2026-12-20

### Fixed

- **Honor `force: true` across all cache fast-hit paths (`mods/loupe/cache.js`)**: gated `tryFastCacheHit` behind `target.force !== true` on POSIX size-matched hits, local `.mp4` alternate (`destAlt`) hits, and remote >4 MiB chunked `dest` / `destAlt` hits so forced refreshes consistently bypass throttled fast-hits and re-commit fresh index metadata across all paths.

## [0.3.0] - 2026-12-16

### Added

- **MP4 opens in the system default external player (`mods/loupe/main.js`, `mods/loupe/cache.js`, `mods/loupe/image-meta.js`, `mods/loupe/discover.js`, `mods/loupe/mod.json`)**: MP4 joins terminal links, gallery scans and history, shown as an external-player card in the panel and floating window; Loupe validates the container, caches it locally, then opens the cached copy via `xdg-open` / `open` / PowerShell — never inline playback, and never handing a remote path or URL to the player. Before launching it re-checks the cached copy is a regular, readable, single-link file (symlinks, hard links and ReparsePoints rejected).
- **GIF 16 MiB limit with over-limit notice (`mods/loupe/cache.js`, `mods/loupe/main.js`)**: GIFs over 16 MiB — including previews and cached copies — are rejected at cache validation, and the floating window and panel preview show a clear limit message instead of a frozen or broken image.
- **GIF animation hint (`mods/loupe/main.js`, `README.md`, `README.zh-CN.md`)**: the floating window shows one dim hint line under every playable GIF — if it stays on the first frame, turn on system animations and restart Herdr — with per-platform paths in the tooltip (Windows: Accessibility → Visual effects → Animation effects; macOS: Accessibility → Display → Reduce motion off; Linux applies changes live).

### Changed

- **MP4 cache naming follows validated content (`mods/loupe/cache.js`)**: MP4 content is always cached under a `.mp4` name even when the source file carries another extension, and wrong-ext copies are never reused; the GIF limit is enforced on file content, while transfer caps stay route-based (25 MiB local, 20 MiB remote/URL).

## [0.2.0] - 2026-12-15

Thanks to [@KOP-XIAO](https://github.com/KOP-XIAO) for contributing the gallery UX, conversation scope filtering, badge layout, and timestamp foundation in [#1](https://github.com/dorokuma/loupe/pull/1).

### Added

- **One-click `All` / `Current` conversation scope filter (`mods/loupe/discover.js`, `mods/loupe/main.js`)**: added a header scope pill in the `Loupe` side gallery (plus `toggle_scope`, `scope_current`, `scope_all`, and `refresh` commands) that filters between all recent images and the focused conversation's `TERM` output, active `AGY` brain session (last 30 days), and `HIST` records while skipping shared `CWD` files (#1).
- **Native app icons, side-by-side terminal badges & rich hover tooltips (`mods/loupe/main.js`, `mods/loupe/icons/src-*.svg`, `mods/loupe/link.js`)**: gallery rows and the preview bar now show native app icons (`Antigravity`, `Codex`, tinted shell SVGs, and refreshed source fallback icons) beside short terminal ID badges with active-terminal accent highlighting, plus structured multi-line tooltips covering dimensions, size, source, app/terminal context, and created/modified/viewed timestamps (#1).
- **Jump to conversation, cross-platform Reveal & `Copied!` feedback (`mods/loupe/main.js`, `mods/loupe/icons/locate.svg`, `mods/loupe/icons/folder.svg`, `mods/loupe/icons/check.svg`)**: added one-click **Jump to conversation** (`pane.focus` + `terminal.select` across soft-wrapped CJK rows and `AGY` session IDs), cross-platform **Reveal** in Finder / Windows Explorer / Linux file managers (or browser for URLs), and `1500ms` `Copied!` check-icon feedback (#1).

### Changed

- **Unified real-timestamp gallery ranking (`mods/loupe/discover.js`, `mods/loupe/cache.js`)**: `TERM` files are batch-statted (`batchStatFiles`), local/remote/Windows cache probes capture file birth and modification timestamps alongside `firstCachedAt`, and all sources rank together by real file time (first-cached time for web URLs) so re-viewing an older image never bumps it above newer output (#1).
- **Short `Loupe` panel header & locked-window manual refresh (`mods/loupe/main.js`)**: shortened the panel header from `Loupe · Recent` to `Loupe` so controls never truncate in narrow sidebars, and allowed explicit Refresh/scope actions while background polling stays paused when the window is occluded (#1).

### Fixed

- **Truncated cache self-healing with zero-read fast hits (`mods/loupe/cache.js`)**: extended the POSIX `STAT_SCRIPT` probe to report cached copy byte lengths in the same subprocess and verified on-disk size before chunked remote fast-hits, repairing 0-byte or 24-byte header-truncated cache copies while keeping valid fast hits free of full-file reads; enforced transfer deadline checks on fast-hit early returns.
- **In-place image overwrite freshness across `discover` and `PanelMode` (`mods/loupe/discover.js`, `mods/loupe/main.js`)**: sorted and deduplicated `HIST` entries newest-first, gated history cache/dimension inheritance on matching `mtimeSec` + `bytes`, and keyed `PanelMode` previews by `mtimeSec:bytes` so regenerated same-path images never display stale v1 thumbnails or 10-day-old timestamps.
- **Conversation ID & program icon boundary hardening (`mods/loupe/discover.js`, `mods/loupe/cache.js`, `mods/loupe/main.js`)**: restricted `extractTerminalConversationIds` to single-segment safe IDs and blocked `-c` extraction on shells/interpreters/config CLIs (`sh`, `bash`, `codex`, `python`, etc.) to prevent path traversal in `discoverAgy`; exported strict `sanitizeProgram` icon whitelisting across `cache.js`, `discover.js`, and `main.js`; protected persisted `index.json` ownership from weak unique-`CWD` guesses.
- **Cross-platform Windows Reveal, soft-wrap line jump & timer lifecycle (`mods/loupe/main.js`, `mods/loupe/discover.js`)**: switched Windows file/URL Reveal to Base64-encoded `powershell.exe` `Start-Process` (fixing comma-path truncation and false `explorer.exe` exit-code-1 warnings), narrowed `jumpToConversation` selection to the exact matched sub-rows with filename boundary checks, chunked `batchStatFiles` by 64 with Windows drive-letter folding, added `Copied!` fallback reset when `cx.timer` is absent, and cancelled `this.timer` in `Loupe.close()`.

## [0.1.8] - 2026-12-10

### Fixed

- **Non-root `check-mod` PATH lookup (`Makefile`)**: replaced the hardcoded `/root/.local/bin` prefix in `make check-mod` with `$$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$$PATH` to match `install.sh` on non-root Linux and macOS setups.

## [0.1.7] - 2026-12-10

### Added

- **`HIST` viewing history in Recent (`mods/loupe/discover.js`, `mods/loupe/main.js`)**: `Loupe · Recent` now merges previously viewed images from `data/loupe/index.json` across terminals, remote hosts, and web URLs, and falls back to the local cached copy if an original file moves or its remote host is offline.
- **Themed optical logo (`mods/loupe/icons/logo-dark.svg`, `mods/loupe/icons/logo-light.svg`, `mods/loupe/main.js`)**: replaced the old monochrome magnifier in the panel header, floating window bar, and empty state with a 24px optical-grid aperture logo that automatically switches between dark and light variants based on theme background luminance.

### Changed

- **Cleaner Recent discovery without blind `/tmp` scans (`mods/loupe/discover.js`)**: removed unconditional `/tmp` and `%TEMP%` directory scanning so unrelated temp/test fixtures no longer flood Recent (explicit `/tmp/...` paths printed in the terminal are still captured by `TERM`).
- **Fixed 180px preview stage & stable panel state (`mods/loupe/main.js`)**: locked the inline preview stage height at `180px` across landscape, portrait, loading, and error states so clicking list items never jumps the list; preserved last valid terminal focus when clicking sidebar/panel UI; preserved selected item by `machine|path` identity across refreshes; kept `TERM` timestamps stable once first seen.
- **README header cleanup (`README.md`, `README.zh-CN.md`)**: removed the duplicate standalone logo under the hero banner, switched the hero banner to GitHub theme fragments (`#gh-dark-mode-only` / `#gh-light-mode-only`), and updated scan source docs from `TMP` to `HIST`.

### Fixed

- **Ghost `TERM` file paths (`mods/loupe/discover.js`)**: `TERM` now verifies that extracted file paths actually exist before adding them to Recent, keeping prose/log mentions of non-existent images out of the list.
- **Infinite `Loading preview…` on error (`mods/loupe/main.js`)**: failed previews now display `Preview unavailable: <reason>` instead of staying stuck on `Loading preview…`.
- **Test `/tmp` cleanup (`tests/cache.test.mjs`)**: wrapped the `lp-queue-real-*` concurrency test in `try / finally` so temporary test fixtures are always removed.

## [0.1.6] - 2026-12-10

### Changed

- **Strictly equidistant 43px trigger slot (`mods/loupe/main.js`, `install.sh`, `install.ps1`)**: matched the sidebar footer trigger button to the native `sheet-settings` geometry (`26x26`, `rounded(7)`, `15px` gallery icon) inside a `43px` slot (`1px` divider + `8px` gap + `26px` button + `8px` right margin). Together with `sidebar-footer`'s `px(8)`, the gear->divider, divider->Loupe and Loupe->right-border spacings are now strictly equal (`8px` by button box / `13.5px` by icon edge). Reinstalling over a `78px`, `34px`, or `58px` owned trigger updates its width to `43px` in place without touching other fields or user-owned controls.
- **README polish (`README.md`, `README.zh-CN.md`)**: refined both English and Simplified Chinese READMEs for clarity and accurate description of the icon-only footer trigger.

## [0.1.5] - 2026-12-10

### Changed

- **Equidistant symmetric 58px trigger slot (`mods/loupe/main.js`, `install.sh`, `install.ps1`)**: measured against real screenshots, the persistent `loupe-trigger` slot is now 58px wide with no side padding - the 1px divider hugs the left edge and the 24px gallery icon is centered in the flex-1 area to its right, so the gear→divider, divider→icon and icon→right-border gaps read as one visually even rhythm. Reinstalling over a v0.1.2/v0.1.3/v0.1.4 install updates the owned trigger node in place from `{ "px": 78 }` or `{ "px": 34 }` to `{ "px": 58 }`, keeping every other field on the node (a same-id node owned by another mod, a case-variant id, or a custom width such as 52px is never touched).

### Fixed

- **PowerShell 7 layout hot-reload (`install.ps1`)**: `Update-RunningLayout` called `JsonDocument.RootElement.TryGetProperty('layout', [ref]$prop)` with `$prop = $null`. `System.Text.Json.JsonElement` is a value type (struct), and PowerShell 7 cannot bind `$null` to an `[ref]` out parameter of a struct, so the call threw a method-binding exception that the local `catch` swallowed - `layout.switch` never fired under `pwsh.exe`. The out parameter is now pre-created with `[Activator]::CreateInstance('System.Text.Json.JsonElement' -as [type])`, restoring the Magpie reload on Windows PowerShell 7.
- **Windows CI layout-gate timeout (`tests/install-layout.test.mjs`)**: relaxed the dual-engine `spawnSync` timeout from 180s to 300s so slow Windows runners no longer trip `ETIMEDOUT`.

## [0.1.4] - 2026-12-10

### Added

- **Minimal native-style S2 gallery trigger button (`mods/loupe/main.js`)**: the persistent sidebar trigger is now a pure 24px icon inside its 34px slot - no text, no accent color. It renders the new monochrome `gallery.svg` frame icon (1.8px uniform stroke, `currentColor`) in the same soft neutral grey as the native gear menu button, with a continuous 1px top border so the footer divider runs unbroken across the bar, an elegant vertically-centered 1px divider next to the gear button, and a `Loupe (Ctrl+Shift+I)` tooltip. Hover and expanded-gallery states use the same restrained grey family (hover tint + foreground icon) instead of a bright blue.
- **Installers slim the trigger slot to 34px (`install.sh`, `install.ps1`)**: the embedded `loupe-trigger` block is now `{ "px": 34 }`, and reinstalling over a v0.1.2/v0.1.3 install updates the owned trigger node in place to the current spec (a same-id node owned by another mod is never touched).

### Fixed

- **Windows CI layout-gate timeout (`tests/install-layout.test.mjs`)**: relaxed the `spawnSync` timeout for the `powershell.exe` / `pwsh` branch from 60s to 180s, so slow Windows runners that spawn the stub dozens of times no longer trip `ETIMEDOUT`.

## [0.1.3] - 2026-12-10

### Fixed

- fix PowerShell multiline `-and` line-continuation syntax in `install.ps1`: all 9 leading `-and` operators inside parenthesized expressions moved to the end of the previous line, as required by the PowerShell parser.

## [0.1.2] - 2026-12-10

### Added

- **Floating-window zoom and pan**: Ctrl/Cmd + wheel zooms around the pointer, keeping the image point under it wherever the canvas edges allow. Drag an oversized image with the left mouse button or pan it with the plain wheel; Fit centers it again.
- **Quick Look keyboard preview**: click a gallery row to focus the panel, then use Up/Down to select an image and Space or Enter to open it. Press Space or Escape to close the floating window.
- **Persistent sidebar trigger button (Option 2)**: the installers now embed a compact always-visible `Loupe` button into the layout's `sidebar-footer` — the footer is wrapped in place into a 32px `loupe-footer-row` holding the original footer at weight 1 plus a 78px `loupe-trigger` block that toggles the gallery with one click. Layouts without a `sidebar-footer` are skipped silently, reinstalling is idempotent (no extra layout reload, and same-row controls you added survive), and `--uninstall` / `-Uninstall` removes the Loupe panel node, shortcut and trigger it added. After removing its own `loupe-trigger`, uninstall unwraps and restores the original `sidebar-footer` in place only if it is the sole remaining child, its `size` is still `{ weight: 1 }`, and the wrapping row's attributes and `{ px: 32 }` size are unchanged. Non-conflicting content edits stay with the restored footer. Otherwise, the wrapping row and its remaining children are left unchanged.

### Changed

- **A1 Pure Iris artwork**: replaced the dark and light logos and hero banners with the new vector designs.

### Fixed

- **Floating-window wheel direction**: scrolling up zooms in, scrolling down zooms out, and a zero vertical delta leaves zoom unchanged.

## [0.1.1] - 2026-12-10

### Fixed

- **The floating window always closes (`mods/loupe/main.js`)**: an empty window (opened from the command palette or `mod.open`) rendered a bare body with no top bar, no `×`, no `track_focus` and no `Escape` handler, so it could not be dismissed, and its `Refresh` button only raised a toast. Every state now draws the same top bar — drag handle, title, Refresh, `×` — and tracks focus, so `Escape` closes the window whatever it shows.
- **A running `herdr-app` reloads the layout after install/uninstall (`install.sh`, `install.ps1`)**: writing `layouts/Magpie.json` left the already-loaded tree untouched, so the first `Ctrl+Shift+I` reported `no node "loupe" in the shown layout` and terminal image links stayed plain until the person switched or restarted Herdr. When the transaction changed a config and `herdr-app status` shows `Magpie`, the installers now run `herdr-app do layout.switch {"name":"Magpie"}` — best effort, never fatal, silently skipped when no window is running or another layout is shown.

### Added

- **A self-sufficient floating window (`mods/loupe/main.js`)**: opening it without an item — or pressing its Refresh button — now scans the focused terminal, agent brain directories, the working directory and the temp dir with the same `focused()` / `focusedMachine()` context the panel uses (including a remote Linux machine through `hc read` and remote `find`), caches the newest image and shows it. A `←` / `→` pair, the `ArrowLeft` / `ArrowRight` keys and a `1/8` index page through the whole gallery, so the lightbox no longer needs the side panel.

## [0.1.0] - 2026-12-09

### Added

- **Loupe mod (`mods/loupe/`)**: a native optical lightbox for agent-generated images in Herdr — click any `file://`/`http(s)` image path in a terminal to open it in a draggable floating window (fit / 1:1 / zoom / copy path / Escape), or browse the `Loupe · Recent` side panel that scans the focused terminal, agent brain directories, the working directory and the temp dir.
- **Three-way cross-platform kernel (`discover.js`, `cache.js`)**: local Linux and macOS scan with POSIX `find` (macOS uses BSD `stat -f`, never GNU `-printf`); the Windows client scans with `powershell.exe -NoProfile -NonInteractive` and a Base64 payload; every remote machine is reached through `exec(..., { on: machine })` with a BSD/GNU-compatible probe. Path parsing understands POSIX and Windows drive paths plus `file:///C:/...`.
- **Zero-Node.js runtime cache (`cache.js`)**: `index.json`, LRU eviction, single delete and clear run as pure QuickJS through a per-`appHome` in-memory serial queue with same-dir temp + atomic replace and `finally` cleanup — the desktop client needs no Node.js at all. Remote pulls use one-shot base64 (≤4 MiB) or bounded `dd` chunks (4–20 MiB); URL downloads are protocol- and size-restricted `curl`; local copies are kernel-exclusive `mktemp` (POSIX) or PowerShell `CreateNew` (Windows). Generated filenames pass a single whitelist; originals are never touched.
- **Zero-Node.js installers (`install.sh`, `install.ps1`)**: local or remote (`curl … | bash` / `irm … | iex`) install with `sha256` verification, `python3` (not Node) AST patching of `Magpie.json` / `keys.json`, permission-preserving writes, FIFO/symlink refusal, semantically-unchanged files never rewritten, v0.1.13 `work-body` and v0.1.20 `sheet` mounts, idempotent `link_handlers` merge, `ctrl-shift-i` only when free, and a journaled transaction that rolls back in reverse order. `--uninstall` / `-Uninstall` removes only the unique canonical node and preserves later user edits.
- **Release infrastructure**: `VERSION`, `LICENSE` (MIT), this changelog, `.gitattributes` (LF for scripts/VERSION), `Makefile`, `scripts/release-check.sh` (`--ci` / `--out DIR` packing the four release assets), and `.github/workflows/release-gate.yml` (Linux `--ci` + tag pack, Windows `pwsh` JS/`install.ps1` AST/`node --test`).
- **Bilingual docs & visuals**: `README.md` / `README.zh-CN.md` with a dark/light `<picture>` hero, four flat-square badges, one-line install blocks and a Mermaid architecture sketch; `assets/logo-*.svg`, `assets/hero-*.svg` and a rendered `assets/preview.png`.
