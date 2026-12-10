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

[Install](#install) · [Highlights](#highlights) · [How It Works](#how-it-works) · [Architecture & Reference](#architecture--reference)

English · [简体中文](README.zh-CN.md)

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe preview: floating image viewer over a herdr-app terminal with the Recent gallery panel on the right" />
</div>

## Install

Click any image path printed in a terminal, or open the **Loupe · Recent** side panel (`Ctrl+Shift+I` when unbound). Loupe requires zero manual configuration, zero Node.js runtime on the desktop client, and zero `node_modules`.

**macOS / Linux** (run in a terminal):

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows** (run in native Windows PowerShell, not WSL):

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

The installer resolves Herdr's configuration directory using the same precedence as `herdr-app`: `$HERDR_APP_HOME` when set, then `$XDG_CONFIG_HOME/herdr-app`, falling back to `~/.config/herdr-app` on macOS/Linux or `%USERPROFILE%\.config\herdr-app` on Windows. It verifies the release archive `sha256` digest, patches `Magpie.json` and `keys.json` transactionally in place (preserving existing edits, file permissions, and BOM-free UTF-8 encoding on Windows), and records an install manifest for clean removal.

To uninstall Loupe and restore your layout and keybindings:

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
| **Click-to-Open Floating Viewer**<br>Clicking any `file://`, `http(s)://`, Markdown image, or bare image path in a terminal opens a draggable floating GPUI window with Fit, `1:1`, zoom, path copy, and `Esc` to close. | **Recent Output Gallery**<br>A side drawer scans the focused terminal, agent `brain` directories, the active working directory, and the system temp directory, displaying live previews tagged with `TERM`, `AGY`, and `TMP` source badges. |
| **Cross-Platform Scanning & Remote Forwarding**<br>Local Linux uses GNU `find -printf`, macOS uses POSIX `find` with BSD `stat -f`, Windows runs `powershell.exe` with Base64-encoded commands, and remote machines execute over `herdr-core` via `exec(..., { on: machine })`. | **Pure QuickJS & Isolated Cache**<br>Runs as pure QuickJS ESM without Node.js. Every cached filename is checked against a strict allowlist, source images remain untouched, and HTTP(S) downloads enforce protocol, timeout, and file-size caps. |

## How It Works

```mermaid
flowchart LR
    T["Terminal link<br/>file:// · https://"] --> L["link.js"]
    P["Loupe panel"] --> D["discover.js"]
    L --> C["cache.js"]
    D --> C
    C -->|"exec(..., { on: machine })"| R["Remote Linux / macOS"]
    C -->|"powershell.exe"| W["Windows client"]
    C --> H[("appHome/data/loupe")]
    H --> V["GPUI viewer"]
```

- **`discover.js`** scans recent image outputs from the focused terminal and standard agent directories using platform-native commands.
- **`cache.js`** copies each image into `data/loupe/` under a content-hashed filename, validates magic bytes and image headers, and maintains a bounded LRU index in pure QuickJS without invoking `node`.
- **`link.js`** intercepts terminal image link clicks, stages the file in the cache, and opens the floating viewer; **`main.js`** renders both the floating window and the **Loupe · Recent** side panel.

## Architecture & Reference

<details>
<summary><b>Supported Formats &amp; Discovery Sources</b></summary>

Supported image formats are `png`, `jpg` / `jpeg`, `webp`, `gif`, and `svg`. Terminal click targets accept `file://` URIs, `http://` and `https://` URLs, quoted paths, Markdown image syntax, and bare paths in either POSIX (`/path/to/img.png`, `~/img.png`) or Windows (`C:\path\img.png`, `file:///C:/path/img.png`) notation.

The **Recent** panel aggregates images from three local or remote sources:

- **Focused terminal output**: The last 150 lines read via `hc read`, ordered newest first (`TERM`).
- **Agent workspace directories**: `pig` and `agy` `brain` folders such as `~/.gemini/antigravity-cli/brain`, `~/.agy-pro-home/.../brain`, and `~/.agy-pro-jp-home/.../brain` (`AGY`).
- **Working and temporary directories**: The focused terminal's current working directory and the system temporary directory (`TMP`).

Internal or noisy directories (`.system_generated`, `.user_uploaded`, `node_modules`, `.git`, and Loupe's own cache directory) are excluded automatically. Discovery results are sorted by modification time (`mtime`) and capped at 40 entries.

</details>

<details>
<summary><b>Cross-Platform Execution &amp; Remote Forwarding</b></summary>

Local client discovery dispatches on `herdrWindow()?.platform`:

- **Linux**: Runs `find` with GNU `-printf`.
- **macOS**: Runs POSIX `find` with BSD `-exec stat -f` (never passing GNU `-printf`) and scans both `/tmp` and `/private/tmp`.
- **Windows**: Runs `powershell.exe -NoProfile -NonInteractive -Command` with a UTF-8 Base64-encoded command payload to avoid shell escaping hazards across paths containing spaces or Unicode characters, scanning agent `brain` directories, the active working directory, and `$env:TEMP`.

Remote hosts are queried exclusively through `exec(..., { on: machine })` using a POSIX `find` probe that falls back automatically from GNU `-printf` to BSD `stat -f`. Search roots are passed as discrete `argv` array elements without `sh -c` shell evaluation, preventing directory names such as `$(...)` from triggering command injection.

</details>

<details>
<summary><b>Cache Isolation, Transfer Limits &amp; Windows UTF-8 Config</b></summary>

Cached files reside exclusively under `${appHome()}/data/loupe/`. `cache.js` never spawns `node`: `index.json` reads and writes, LRU eviction, single-item deletion, and full cache clearing execute in pure QuickJS behind a per-`appHome` in-memory serial queue. Index updates write to a same-directory temporary file and commit via atomic rename with `finally` cleanup.

Every file removal (single delete, LRU eviction, or clear) validates the target basename against a strict `<hex12>-<stem>.<ext>` allowlist. Path traversal segments, dotfiles, `index.json`, and user-owned files outside the pattern are rejected, and an entry is removed from `index.json` only after its `unlink` call succeeds.

Transfers enforce bounded resource and timeout controls:

- **Remote pulls**: Files up to 4 MiB transfer in a single Base64 pass; files from 4 to 20 MiB stream in bounded 4 MiB `dd` chunks.
- **Local copies**: Use exclusive `mktemp` creation on POSIX and PowerShell `CreateNew` on Windows with strict byte caps.
- **HTTP(S) downloads**: Invoke `curl --globoff --proto =http,https --proto-redir =http,https --max-time 20 --max-filesize 20971520`.
- **Unified timeout deadline**: Every multi-step fetch tracks a single end-to-end deadline (`remainingMs <= 0`), ensuring slow networks cannot open delayed windows or write stale index entries after timeout.

On Windows, `install.ps1` writes `Magpie.json`, `keys.json`, and `install-manifest.json` as BOM-free UTF-8. If you ever edit Herdr JSON configuration files manually from Windows PowerShell 5.1, use `[IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding $false))` rather than `Set-Content -Encoding UTF8` so no UTF-8 BOM is introduced.

</details>

<details>
<summary><b>Project Layout, Testing &amp; Release Packaging</b></summary>

```text
loupe/
├── mods/loupe/
│   ├── main.js          # Side panel and floating preview window views
│   ├── discover.js      # Cross-platform recent-image discovery
│   ├── cache.js         # Zero-Node QuickJS cache: index, LRU, remote/local/URL pulls
│   ├── link.js          # Terminal image link click handler
│   ├── image-meta.js    # Magic-byte header validation, dimensions, and FNV-1a hashing
│   ├── mod.json         # Herdr mod manifest
│   ├── VERSION          # Shipped mod version metadata
│   └── icons/           # Six monochrome SVG UI icons
├── tests/               # Offline verification suite (node --test tests/*.test.mjs)
├── scripts/release-check.sh
├── install.sh           # Transaction-safe installer & uninstaller (Linux & macOS)
├── install.ps1          # Transaction-safe installer & uninstaller (Windows PowerShell)
└── assets/              # Dark/light hero art, logos, and preview screenshot
```

Clone the repository and run the full verification suite or local installer:

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check                 # Runs unit tests, release-check --ci, and herdr-app check
./install.sh               # Install locally on Linux/macOS (or .\install.ps1 on Windows)
```

`make check` executes `node --test tests/*.test.mjs`, `scripts/release-check.sh --ci` (JS syntax, JSON validity, QuickJS runtime purity, dual `VERSION` parity, and unpinned README version checks), and `herdr-app check mods/loupe`. Running `bash scripts/release-check.sh --out dist` additionally packages the four release assets (`loupe-X.Y.Z.tar.gz`, its `.sha256` checksum, `install.sh`, and `install.ps1`).

</details>

## License

Released under the [MIT License](LICENSE).
