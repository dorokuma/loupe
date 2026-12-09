<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Loupe — Herdr 中面向 Agent 生成图片的原生光学灯箱" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="56" height="56" alt="Loupe 标志" />
</picture>

# Loupe

**[Herdr](https://herdr.dev) 中面向 Agent 生成图片的原生光学灯箱。**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[安装](#安装) · [核心特性](#核心特性) · [工作原理](#工作原理) · [更多细节](#更多细节)

[English](README.md) · 简体中文

</div>

---

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe 预览：悬浮于 herdr-app 终端之上的灯箱，右侧是 Recent 画廊抽屉" />
</div>

## 安装

点击 Agent 输出的任意图片路径，或打开 **Loupe · Recent** 面板 —— 无需配置、无需 Node.js、无需 `node_modules`。

**macOS / Linux** —— 在终端粘贴：

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows** —— 在 PowerShell 中粘贴（原生 Windows PowerShell，而非 WSL）：

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

安装器按 `herdr-app` 自身的方式解析配置目录：优先 `$HERDR_APP_HOME`，其次 `$XDG_CONFIG_HOME/herdr-app`，否则 macOS/Linux 用 `~/.config/herdr-app`、Windows 用 `%USERPROFILE%\.config\herdr-app`。它会校验发行包 `sha256`，原地修补 `Magpie.json` 与 `keys.json`（保留你的改动与文件权限），并记录自己新增的内容以便干净移除。

如需卸载：

```bash
# macOS / Linux
curl -fsSL https://dorokuma.github.io/loupe | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; irm https://dorokuma.github.io/loupe.ps1 | iex
```

## 核心特性

| | |
| --- | --- |
| **点击即开的灯箱**<br>终端里的任意 `file://`、`https://` 或裸图片路径都可在可拖拽悬浮窗中打开 —— 适应窗口、1:1、缩放、复制路径，`Esc` 关闭。 | **Recent 画廊抽屉**<br>侧栏扫描聚焦终端、Agent brain 目录、工作目录与临时目录，实时展示预览，并标注 `TERM` / `AGY` / `TMP` 来源徽标。 |
| **三端内核**<br>本地 Linux/macOS 使用 POSIX `find`（macOS 保留 BSD `stat -f`，绝不用 GNU `-printf`）；Windows 客户端使用 `powershell.exe`；远端机器一律经 `herdr-core` 访问。 | **零依赖与安全**<br>纯 QuickJS ESM，无需 Node.js 运行时；单一白名单守护每个缓存文件名，绝不触碰原图，下载受协议与体积限制。 |

## 工作原理

```mermaid
flowchart LR
    T["终端图片链接<br/>file:// · https://"] --> L["link.js"]
    P["Loupe 面板"] --> D["discover.js"]
    L --> C["cache.js"]
    D --> C
    C -->|"exec(..., { on: machine })"| R["远端 Linux / macOS"]
    C -->|"powershell.exe"| W["Windows 客户端"]
    C --> H[("appHome/data/loupe")]
    H --> V["GPUI 灯箱"]
```

- **`discover.js`** 按平台从聚焦终端与常见 Agent 输出目录发现最近图片。
- **`cache.js`** 把每张图片以哈希名复制进 `data/loupe/`，校验真实图片头，并维护有界 LRU 索引 —— 全程不调用 `node`。
- **`link.js`** 拦截点击的图片链接、完成缓存并打开灯箱；**`main.js`** 渲染窗口与面板。

## 更多细节

<details>
<summary><b>支持格式与图片来源</b></summary>

Loupe 支持 `png`、`jpg`/`jpeg`、`webp`、`gif`、`svg`。点击目标可以是 `file://` URI、`http(s)` URL、带引号的路径、Markdown 图片或裸路径 —— POSIX（`/…`、`~/…`）或 Windows（`C:\…`、`file:///C:/…`）皆可。

**Recent** 面板扫描：

- 聚焦终端的最后 150 行（经 `hc read`），由新到旧；
- `pig` / `agy` 的 brain 目录，例如 `~/.gemini/antigravity-cli/brain`、`~/.agy-pro-home/…/brain`、`~/.agy-pro-jp-home/…/brain`；
- 终端工作目录与系统临时目录。

Agent 内部目录（`.system_generated`、`.user_uploaded`、`node_modules`、`.git` 等）与 Loupe 自身缓存会被排除；结果按 mtime 排序并截断为 40 条。

</details>

<details>
<summary><b>三端架构</b></summary>

**本地客户端**按 `herdrWindow()?.platform` 分流：

- **Linux** —— `find` + GNU `-printf`。
- **macOS** —— `find` + BSD `-exec stat -f`（绝不传 GNU `-printf`），并把 `/tmp` 与 `/private/tmp` 一起扫描。
- **Windows** —— `powershell.exe -NoProfile -NonInteractive -Command`，以 Base64 传参（无转义陷阱、UTF-8 安全），扫描 brain 目录、工作目录与 `$env:TEMP`，排除 `.system_generated`、`.user_uploaded`、`node_modules`、`.git` 等。

**远端机器**一律通过 `exec(..., { on: machine })` 与 POSIX 兼容 `find` 访问，并在 GNU `-printf` 与 BSD `stat -f` 之间自动回退。路径以真实 `argv` 传递（绝不经过 `sh -c`），因此名为 `$(…)` 的目录也是惰性的。

</details>

<details>
<summary><b>缓存与安全</b></summary>

所有内容落在 `${appHome()}/data/loupe/`。`cache.js` 从不调用 `node`：`index.json` 读写、LRU 淘汰、单删与清空全部以纯 QuickJS 经“同一 `appHome` 的内存串行队列”完成，写盘用同目录临时文件 + 原子替换，并在 `finally` 清理。单一白名单（`<hex12>-<stem>.<ext>`）守护删除、淘汰与清空 —— 路径穿越、隐藏文件、`index.json` 与用户文件永不是候选，且只有 `unlink` 成功后才从索引移除。

远端拉图对 ≤ 4 MiB 用单次 base64，对 4–20 MiB 用有界 4 MiB `dd` 分块。本地复制在 POSIX 用内核排他的 `mktemp`、在 Windows 用 PowerShell `CreateNew`，始终限量。URL 下载使用 `curl --globoff --proto =http,https --proto-redir =http,https --max-time 20 --max-filesize 20971520`。每次传输共享同一墙钟预算（`remainingMs ≤ 0`），因此慢网络绝不会在超时后弹窗或写索引。

</details>

<details>
<summary><b>本地开发与发布</b></summary>

```text
loupe/
├── mods/loupe/
│   ├── main.js          # 面板与悬浮窗视图
│   ├── discover.js      # 跨平台最近图片发现
│   ├── cache.js         # 零 Node 缓存：索引、LRU、远端/本地/URL 拉取
│   ├── link.js          # 终端链接处理器
│   ├── image-meta.js    # 图片头解析、几何、FNV-1a
│   ├── mod.json         # Herdr mod 清单
│   ├── VERSION          # 随包发布的 mod 版本
│   └── icons/           # 六个单色 SVG 图标
├── tests/               # node --test tests/*.test.mjs
├── scripts/release-check.sh
├── install.sh           # Linux 与 macOS 安装器
├── install.ps1          # Windows 安装器
└── assets/              # 标志、Hero 与预览图
```

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check                 # 测试 + 发布门禁 + herdr-app check
./install.sh               # 或：bash scripts/release-check.sh --out dist
```

`make check` 运行测试套件（`node --test tests/*.test.mjs`）、`scripts/release-check.sh --ci`（语法、JSON、QuickJS 纯度、双 `VERSION`、README 无版本硬编码）与 `herdr-app check mods/loupe`。`scripts/release-check.sh --out DIR` 额外打包四个发布资产：`loupe-X.Y.Z.tar.gz`、其 `.sha256`、`install.sh` 与 `install.ps1`。

</details>

## 许可证

基于 [MIT 许可证](LICENSE) 发布。