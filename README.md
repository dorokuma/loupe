<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Loupe — a native optical lightbox for agent-generated images in Herdr" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="56" height="56" alt="Loupe logo" />
</picture>

# Loupe

**A native optical lightbox for agent-generated images in [Herdr](https://herdr.dev).**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[Install](#install) · [Highlights](#highlights) · [How it works](#how-it-works) · [Details](#details)

English · [简体中文](README.zh-CN.md)

</div>

---

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe preview: a floating lightbox over a herdr-app terminal, with the Recent gallery drawer on the right" />
</div>

## Install

Click any image path your agent prints, or open the **Loupe · Recent** panel — no configuration, no Node.js, no `node_modules`.

**macOS / Linux** — paste into a terminal:

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows** — paste into PowerShell (native Windows PowerShell, not WSL):

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

The installer resolves Herdr's config directory the way `herdr-app` itself does: `$HERDR_APP_HOME` when set, else `$XDG_CONFIG_HOME/herdr-app`, else `~/.config/herdr-app` on macOS/Linux or `%USERPROFILE%\.config\herdr-app` on Windows. It verifies the release `sha256`, patches `Magpie.json` and `keys.json` in place (preserving your edits and file permissions), and records what it added so it can be removed cleanly.

To remove it again:

```bash
# macOS / Linux
curl -fsSL https://dorokuma.github.io/loupe | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; irm https://dorokuma.github.io/loupe.ps1 | iex
```

## Highlights

| | |
| --- | --- |
| **Click-to-open lightbox**<br>Any `file://`, `https://` or bare image path in a terminal opens in a draggable floating window — fit, 1:1, zoom, copy path, `Esc` to close. | **Recent gallery drawer**<br>A side panel scans the focused terminal, agent brain dirs, the working directory and the temp dir, then shows a live preview with `TERM` / `AGY` / `TMP` source badges. |
| **Three-platform kernel**<br>Local Linux/macOS use POSIX `find` (macOS keeps BSD `stat -f`, never GNU `-printf`); the Windows client uses `powershell.exe`; every remote machine is reached through `herdr-core`. | **Zero-dependency & safe**<br>Pure QuickJS ESM with no Node.js runtime; a single whitelist guards every cached filename, originals are never touched, and downloads are protocol- and size-limited. |

## How it works

```mermaid
flowchart LR
    T["Terminal link<br/>file:// · https://"] --> L["link.js"]
    P["Loupe panel"] --> D["discover.js"]
    L --> C["cache.js"]
    D --> C
    C -->|"exec(..., { on: machine })"| R["Remote Linux / macOS"]
    C -->|"powershell.exe"| W["Windows client"]
    C --> H[("appHome/data/loupe")]
    H --> V["GPUI lightbox"]
```

- **`discover.js`** finds recent images from the focused terminal and the usual agent output dirs, per platform.
- **`cache.js`** copies each image into `data/loupe/` under a hashed name, validates the real image header, and keeps a bounded LRU index — without ever calling `node`.
- **`link.js`** intercepts a clicked image link, caches it, and opens the lightbox; **`main.js`** renders the window and the panel.

## Details

<details>
<summary><b>Supported formats &amp; where images come from</b></summary>

Loupe understands `png`, `jpg`/`jpeg`, `webp`, `gif` and `svg`. A click target may be a `file://` URI, an `http(s)` URL, a quoted path, a Markdown image, or a bare path — POSIX (`/…`, `~/…`) or Windows (`C:\…`, `file:///C:/…`).

The **Recent** panel scans:

- the focused terminal's last 150 lines (via `hc read`), newest first;
- the `pig` / `agy` brain directories, e.g. `~/.gemini/antigravity-cli/brain`, `~/.agy-pro-home/…/brain`, `~/.agy-pro-jp-home/…/brain`;
- the terminal's working directory and the system temp dir.

Agent-internal directories (`.system_generated`, `.user_uploaded`, `node_modules`, `.git`, …) and Loupe's own cache are excluded. Results are capped at 40 and sorted by mtime.

</details>

<details>
<summary><b>Three-platform architecture</b></summary>

The **local client** is split on `herdrWindow()?.platform`:

- **Linux** — `find` with GNU `-printf`.
- **macOS** — `find` with a BSD `-exec stat -f` emitter (GNU `-printf` is never passed), and `/tmp` is scanned together with `/private/tmp`.
- **Windows** — `powershell.exe -NoProfile -NonInteractive -Command` with a Base64 payload (no quoting games, UTF-8 safe), scanning the brain dirs, the working directory and `$env:TEMP`, excluding `.system_generated`, `.user_uploaded`, `node_modules`, `.git`, etc.

A **remote machine** is always reached with `exec(..., { on: machine })` and a POSIX-compatible `find` that falls back from GNU `-printf` to BSD `stat -f`. Paths are passed as real `argv` (never through `sh -c`), so a directory named `$(…)` is inert.

</details>

<details>
<summary><b>Cache &amp; safety</b></summary>

Everything lands in `${appHome()}/data/loupe/`. `cache.js` never calls `node`: `index.json` reads/writes, LRU eviction, single delete and clear all run as pure QuickJS through a per-`appHome` in-memory serial queue that publishes `index.json` via a same-dir temp file plus an atomic replace, with `finally` cleanup. A single whitelist (`<hex12>-<stem>.<ext>`) guards deletion, eviction and clearing — traversal, hidden files, `index.json` and user files are never candidates, and a file is dropped from the index only after its `unlink` succeeds.

Remote pulls use one-shot base64 for ≤ 4 MiB and bounded 4 MiB `dd` chunks for 4–20 MiB. Local copies use a kernel-exclusive `mktemp` on POSIX and a PowerShell `CreateNew` on Windows, always size-limited. URL downloads use `curl --globoff --proto =http,https --proto-redir =http,https --max-time 20 --max-filesize 20971520`. Every transfer shares one wall-clock budget (`remainingMs ≤ 0`), so a slow network can never pop a window or write an index past the deadline.

</details>

<details>
<summary><b>Local development &amp; release</b></summary>

```text
loupe/
├── mods/loupe/
│   ├── main.js          # panel + floating window views
│   ├── discover.js      # cross-platform recent-image discovery
│   ├── cache.js         # zero-Node cache: index, LRU, remote/local/URL pulls
│   ├── link.js          # terminal link handler
│   ├── image-meta.js    # header parsing, geometry, FNV-1a
│   ├── mod.json         # Herdr mod manifest
│   ├── VERSION          # shipped mod version
│   └── icons/           # six monochrome SVG icons
├── tests/               # node --test tests/*.test.mjs
├── scripts/release-check.sh
├── install.sh           # Linux & macOS installer
├── install.ps1          # Windows installer
└── assets/              # logo, hero and preview art
```

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check                 # tests + release gate + herdr-app check
./install.sh               # or: bash scripts/release-check.sh --out dist
```

`make check` runs the test suite (`node --test tests/*.test.mjs`), `scripts/release-check.sh --ci` (syntax, JSON, QuickJS purity, dual `VERSION`, no pinned README version) and `herdr-app check mods/loupe`. `scripts/release-check.sh --out DIR` additionally packs the four release assets: `loupe-X.Y.Z.tar.gz`, its `.sha256`, `install.sh` and `install.ps1`.

</details>

## License

Released under the [MIT License](LICENSE).