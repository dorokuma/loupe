# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
