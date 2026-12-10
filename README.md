<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Loupe: native image preview window and recent-output gallery for Herdr" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="56" height="56" alt="Loupe logo" />
</picture>

# Loupe

**Native image preview window and recent-image gallery mod for [Herdr](https://herdr.dev).**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[Quick Start](#quick-start) · [Features](#features) · [Formats & Sources](#formats-and-sources) · [Development](#development)

English · [简体中文](README.zh-CN.md)

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe preview: floating image viewer over a herdr-app terminal with the Recent gallery panel on the right" />
</div>

Loupe adds two things to Herdr: a floating GPUI window that shows any image you click in a terminal, and a **Loupe · Recent** side gallery of images generated recently in your workspace. Originals stay read-only and untouched, and no Node.js runtime is required.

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

The installer looks for your `herdr-app` config in `$HERDR_APP_HOME`, then `$XDG_CONFIG_HOME/herdr-app`, then the default directory (`~/.config/herdr-app` on macOS/Linux, `%USERPROFILE%\.config\herdr-app` on Windows). It verifies the release archive `sha256` checksum before unpacking, then registers Loupe in `layouts/Magpie.json` (used alongside [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie)) and `keys.json`, keeping all of your existing edits. macOS and Linux need `python3` installed; Windows does not.

### Uninstall

Uninstall removes Loupe's own changes only. Everything else you edited stays as it is:

```bash
# macOS / Linux (requires python3)
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

Both install and uninstall ask a running Herdr window to reload the Magpie layout after updating your config - but only when that window is currently showing the Magpie layout - so Loupe shows up right away. If it does not, switch layouts or restart Herdr.

## Features

Three ways to open an image:

1. **Click a link in the terminal.** Click any image file path or direct image URL that Herdr prints, and a floating preview window pops up on top of your terminal.
2. **Open the Recent gallery.** When your layout has a `sidebar-footer` (the Magpie layout does), the installer adds a persistent **Loupe** button at its bottom; `Ctrl+Shift+I` is written only when the key is free and no Loupe binding exists yet. Click the button or press `Ctrl+Shift+I` to show or hide the right-side **Loupe · Recent** panel any time.
3. **Quick Look from the gallery.** Click a row once to focus the panel, then press `↑` / `↓` to pick an image and `Space` or `Enter` (or double-click the row, or click its expand button) to pop it into the floating window, just like macOS Quick Look.

Inside the floating window:

- Zoom with `Ctrl` + scroll wheel (`Cmd` + scroll on macOS), centered on your pointer. When the image is larger than the window, hold the left button to drag it around, or scroll normally to pan.
- Opened from a single terminal link, the window starts with just that image: press its Refresh button to scan the recent list, then `←` / `→` (or the top-bar buttons) page through it.
- The top bar offers `Fit`, `1:1`, `-` / `+` zoom, copy path, `←` / `→` paging through recent images, and a refresh button. Close with `Space`, `Esc`, or the `×` button. Narrow windows and the empty state keep refresh and close available.

Also included:

- **Local, remote, and web images**: works across macOS, Linux, and Windows desktops, and previews images on remote SSH/daemon machines connected through `herdr-core`.
- **Read-only, zero Node.js**: runs on Herdr's built-in QuickJS engine with no `node_modules`. Preview copies live in an isolated cache under `data/loupe/`; originals are never modified or deleted.

## Formats and Sources

- **Formats & size limits**: `png`, `jpg` / `jpeg`, `webp`, `gif`, and `svg`. Local files up to **25 MiB**; remote `herdr-core` hosts and `http` / `https` web images up to **20 MiB**.
- **Terminal link clicks**: opens clickable terminal file links (`file://` URIs, POSIX paths like `/path/to/img.png` or `~/img.png`, Windows drive paths like `C:\path\img.png`, including trailing `#L` anchors) and `http(s)` URLs whose path ends with a supported image extension (such as `https://example.com/plot.png?raw=1`).
- **`Loupe · Recent` scan sources** (the 40 newest images by modification time, skipping `.git`, `node_modules`, and cache folders):
  - `TERM`: image links in the last 150 lines of the focused terminal (Markdown image syntax, quoted paths, and soft-wrapped paths), shown at the top of the list.
  - `AGY`: local Antigravity / `agy` `brain` directories (last 14 days).
  - `CWD`: the focused terminal's working directory (last 7 days).
  - `TMP`: the system temporary directory on the focused terminal's host (last 7 days).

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
