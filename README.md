<div align="center">

<img src="assets/hero-dark.svg#gh-dark-mode-only" width="100%" alt="Loupe: native image preview window and recent-output gallery for Herdr" />
<img src="assets/hero-light.svg#gh-light-mode-only" width="100%" alt="Loupe: native image preview window and recent-output gallery for Herdr" />

<br />

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[Quick Start](#quick-start) · [Features](#features) · [Formats & Sources](#formats-and-sources) · [Development](#development)

English · [简体中文](README.zh-CN.md)

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe preview: floating image viewer over a herdr-app terminal with the Loupe recent gallery panel on the right" />
</div>

Loupe adds two views to Herdr: a floating GPUI window that previews any image link you click in a terminal, and a **Loupe** side gallery that collects recently generated images from your terminals and workspace. Originals stay read-only and untouched, and no Node.js runtime is required.

## Quick Start

### Install

**macOS / Linux**:

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows** (run in native Windows PowerShell, not WSL):

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

The installer locates your `herdr-app` config in `$HERDR_APP_HOME`, then `$XDG_CONFIG_HOME/herdr-app`, then the default path (`~/.config/herdr-app` on macOS/Linux, `%USERPROFILE%\.config\herdr-app` on Windows). It verifies the release archive `sha256` checksum before unpacking, then registers Loupe in `layouts/Magpie.json` (used alongside [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie)) and `keys.json` while keeping your existing edits. macOS and Linux require `python3`; Windows does not.

### Uninstall

Uninstall reverts only the changes Loupe made and leaves all other config edits intact:

```bash
# macOS / Linux (requires python3)
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

When a running Herdr window is currently using the Magpie layout, both install and uninstall reload it automatically so changes appear right away. Other layouts or stopped instances are skipped; switch layouts or restart Herdr if Loupe does not appear.

## Features

Three ways to open an image:

1. **Click a link in the terminal.** Click any image path or direct image URL printed in Herdr to open a floating preview window over your terminal.
2. **Toggle the Loupe side gallery.** When your layout includes a `sidebar-footer` (such as Magpie), the installer places a gallery icon button beside the settings gear at the bottom of the sidebar. `Ctrl+Shift+I` is also bound if that key is free and no Loupe shortcut exists yet. Click the icon or press `Ctrl+Shift+I` to show or hide the right-side **Loupe** recent gallery.
3. **Quick Look from the gallery.** Click a row once to focus the panel, then move with `↑` / `↓` and press `Space` or `Enter` (or double-click a row, double-click the top preview stage, or click its expand icon) to open the floating window, similar to macOS Quick Look.

Gallery controls and item actions:

- **Three-state `All` / `Smart` / `Current` scope toggle**: click the panel header pill to cycle between `All` recent images (default), `Smart` (prioritizes images from the active conversation under `This session` and groups others under `Other recent`, falling back to recent time order with a notice when the active session has none), and `Current` (strictly filtered to the active terminal ID). The selected scope persists across sessions.
- **Native app icons, badges, hover previews, and Info card**: each item displays its originating app icon and terminal ID badge (highlighted when active). Hover the top preview stage for a larger preview, hover a list row for a compact thumbnail preview (local uncached files are lazily cached as `previewOnly` without entering viewing history; remote and web images are never fetched on hover), and hover a row timestamp or the preview header for an interactive Info card with metadata and single-row actions (`Image`, `Path`, `Finder` / `Folder` / `Web`, `Jump`, and `Open` / `Play`).
- **Jump, reveal, Copy Image, and Copy Path**: click **Jump to conversation** to focus the originating terminal and select the matching line in scrollback, reveal the file in Finder / Explorer / your Linux file manager (or open web URLs in your browser), copy the path with instant `Copied!` confirmation, or **Copy Image** to place the image on your system clipboard (macOS via AppKit, Windows via PowerShell `-STA`, Linux via `wl-copy` or `xclip`; remote and web images are cached locally first; SVGs are copied as SVG data; MP4 videos show a warning). Press `Cmd+C` (`Ctrl+C` on Windows/Linux) to copy the image, or `Cmd+Shift+C` (`Ctrl+Shift+C`) to copy the path.

Inside the floating window:

- Zoom with `Ctrl` + scroll wheel (`Cmd` + scroll on macOS), centered on your pointer. Drag oversized images with the left mouse button or scroll normally to pan.
- Top-bar controls include `Fit`, `1:1`, `-` / `+` zoom, `←` / `→` paging (after Refresh loads the gallery), Jump to conversation, Reveal, Copy image (`Cmd+C` / `Ctrl+C`), Copy path (`Cmd+Shift+C` / `Ctrl+Shift+C`, with `Copied!` feedback), and Close (`Space`, `Esc`, or `×`).
- **Local, remote, and web images with zero Node.js**: runs on Herdr's built-in QuickJS runtime across macOS, Linux, and Windows, plus remote `herdr-core` hosts. Preview copies live under `data/loupe/` and never alter originals.

## Formats and Sources

- **Formats & size limits**: `png`, `jpg` / `jpeg`, `webp`, `gif`, `svg`, and `mp4`. Local files up to **25 MiB**; remote `herdr-core` hosts and `http` / `https` direct links up to **20 MiB**. GIF uses Herdr’s native animation, with a **16 MiB** limit (including previews and previously cached copies). If a GIF shows only its first frame, check your system animation settings. On Windows, turn on **Settings → Accessibility → Visual effects → Animation effects** (off by default on Windows 11); on macOS, turn off **System Settings → Accessibility → Display → Reduce motion**. Herdr reads these settings only at startup on Windows and macOS, so restart it after changing them; Linux picks up changes immediately.
- **MP4 uses the system default external player**, not inline video playback in Loupe. Terminal links, discovery, and history show an external-player card in both the panel and floating window. Click **Open in external player** or press `Enter`; `Space` in the panel opens the floating card, and `Space` / `Esc` closes that window. Loupe validates and caches the file locally before launching it; remote/URL videos are never passed directly to the player. Configure an MP4 player on macOS/Windows; Linux additionally needs a graphical session and `xdg-open` (xdg-utils). Missing launchers/associations produce a warning. Closing, paging, or hiding cancels pending opens; an already-started external player keeps running independently. Before launching, Loupe re-checks the cached copy is a regular, readable, single-link file (symlinks, hard links, and Windows ReparsePoints are rejected); this is a best-effort guard against cache-directory substitution that cannot eliminate the validation-to-launch race.
- **Terminal link clicks**: handles clickable terminal file links (`file://` URIs, POSIX paths like `/path/to/img.png` or `~/img.png`, Windows drive paths like `C:\path\img.png`, including trailing `:line` or `#L` anchors) and `http(s)` URLs ending in a supported image extension (such as `https://example.com/plot.png?raw=1`).
- **`Loupe` gallery scan sources**: merges all sources below, sorts them together by real file timestamp (or first-cached time for web URLs) to keep the **40 newest** images, and skips `.git`, `node_modules`, and cache folders. Viewing an older image again never bumps its sort order:
  - `TERM`: existing image paths and URLs in the last 150 lines of the focused terminal (Markdown links, quoted paths, and soft-wrapped paths).
  - `AGY`: local Antigravity / `agy` `brain` directories (last 14 days in `All` and `Smart` scopes, or last 30 days for the active conversation in `Current` scope).
  - `CWD`: the focused terminal's working directory (last 7 days; included in `All` and `Smart`, skipped in `Current` scope so unrelated workspace files stay out).
  - `HIST`: images previously opened in Loupe from `data/loupe/index.json` (prioritized in `Smart` and filtered to the active conversation in `Current` scope).

## Development

Clone the repository to run the verification suite or install from source:

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check   # unit tests, release-check --ci, and herdr-app check
./install.sh # local install on macOS/Linux (use .\install.ps1 on Windows)
```

## License

Released under the [MIT License](LICENSE).
