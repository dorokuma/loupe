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

**Native image preview window and recent-output gallery mod for [Herdr](https://herdr.dev).**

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

Click any local, remote, or web image link printed in a terminal to inspect it in a floating GPUI window, or open the **Loupe · Recent** side panel (`Ctrl+Shift+I` when unbound) to browse recently generated images. Source files stay read-only and untouched, and no Node.js runtime is required.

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

The installer follows `herdr-app` config resolution (`$HERDR_APP_HOME`, then `$XDG_CONFIG_HOME/herdr-app`, defaulting to `~/.config/herdr-app` on macOS/Linux or `%USERPROFILE%\.config\herdr-app` on Windows), verifies the release archive `sha256` checksum, and registers Loupe in `layouts/Magpie.json` (used alongside [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie)) and `keys.json` while preserving your existing edits. On macOS and Linux, both install and `--uninstall` require `python3`.

### Uninstall

To remove Loupe and restore your layout and keybindings:

```bash
# macOS / Linux (requires python3)
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

## Features

- **Click-to-Preview Floating Window**: Click any matching image file link or direct image URL in a terminal to open a draggable floating viewer with Fit-to-window, `1:1` actual size, smooth zoom, one-click path copy, and `Esc` to close.
- **`Loupe · Recent` Side Gallery**: Browse the latest images generated in your active workspace from a collapsible right-side drawer with live large previews and source badges.
- **Local, Remote & Web Images**: Works out of the box across macOS, Linux, and Windows desktops as well as remote SSH/daemon machines connected through `herdr-core`.
- **Read-Only & Zero Node.js**: Runs natively on Herdr's embedded QuickJS engine with zero `node_modules`. Previews use an isolated cache under Herdr's data folder (`data/loupe/`) and never modify or delete your original images.

## Formats and Sources

- **Image formats & size limits**: `png`, `jpg` / `jpeg`, `webp`, `gif`, and `svg` (up to **25 MiB** for local files, and up to **20 MiB** for remote `herdr-core` hosts and `http` / `https` web images).
- **Terminal link clicks**: Opens clickable terminal file links (`file://` URIs, POSIX paths like `/path/to/img.png` or `~/img.png`, Windows drive paths like `C:\path\img.png`, including trailing `:line:col` or `#L` anchors) and `http://` / `https://` URLs whose path ends with a supported image extension (such as `https://example.com/plot.png?raw=1`).
- **`Loupe · Recent` scan sources** (up to 40 newest images sorted by modification time, skipping `.git`, `node_modules`, and internal cache folders):
  - `TERM`: Image links extracted from the last 150 lines of the focused terminal (including Markdown image syntax, quoted paths, and soft-wrapped file paths), prioritized at the top of the list.
  - `AGY`: Local Antigravity / `agy` `brain` directories (last 14 days).
  - `CWD`: The focused terminal's current working directory (last 7 days).
  - `TMP`: The system temporary directory on the focused terminal's host (last 7 days).

## Development

Clone the repository to run the verification suite or install from source:

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check   # Runs unit tests, release-check --ci, and herdr-app check
./install.sh # Install locally on macOS/Linux (use .\install.ps1 on Windows)
```

## License

Released under the [MIT License](LICENSE).
