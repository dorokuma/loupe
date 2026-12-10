<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Loupe：Herdr 原生图片预览与近期产出画廊插件" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="56" height="56" alt="Loupe 标志" />
</picture>

# Loupe

**[Herdr](https://herdr.dev) 原生图片预览与近期产出画廊插件。**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[安装](#安装) · [核心特性](#核心特性) · [工作原理](#工作原理) · [架构与实现细节](#架构与实现细节)

[English](README.md) · 简体中文

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe 预览：herdr-app 终端上方的悬浮图片预览窗与右侧 Recent 画廊侧栏" />
</div>

## 安装

点击终端里 Agent 输出的任意图片路径，或打开右侧 **Loupe · Recent** 画廊面板（快捷键空闲时默认绑定 `Ctrl+Shift+I`），即可即时查看图片。插件开箱即用，客户端无需额外配置，也无需安装 Node.js 或 `node_modules`。

**macOS / Linux**（在终端中执行）：

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows**（在 Windows 原生 PowerShell 中执行，请勿在 WSL 内运行）：

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

安装脚本与 `herdr-app` 采用相同的配置目录解析顺序：优先读取 `$HERDR_APP_HOME`，其次为 `$XDG_CONFIG_HOME/herdr-app`，未设置时在 macOS 与 Linux 下默认使用 `~/.config/herdr-app`，在 Windows 下默认使用 `%USERPROFILE%\.config\herdr-app`。脚本会自动校验发布包 `sha256` 摘要，以带回滚日志的事务方式原地更新 `Magpie.json` 与 `keys.json`（完整保留用户原有改动、文件权限及 Windows 下的无 BOM UTF-8 编码），并记录安装清单以便干净卸载。

如需卸载并还原布局与快捷键配置：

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
| **点击即开的悬浮预览窗**<br>终端输出的 `file://`、`http(s)://`、Markdown 图片链接或普通图片路径均可点击直达可拖拽 GPUI 悬浮窗，支持适应窗口、1:1 原寸、自由缩放、一键复制路径及 `Esc` 关闭。 | **Recent 近期产出画廊**<br>右侧抽屉自动汇总当前聚焦终端、Agent `brain` 目录、当前工作目录与系统临时目录中的最新图片，提供实时大图预览，并以 `TERM`、`AGY`、`TMP` 徽标区分来源。 |
| **跨平台扫描与远端透传**<br>本地 Linux 使用 GNU `find -printf`，macOS 使用 POSIX `find` 搭配 BSD `stat -f`，Windows 客户端通过 `powershell.exe` Base64 编码传参执行，远端主机统一经 `herdr-core` 的 `exec(..., { on: machine })` 透传拉取。 | **纯 QuickJS 运行时与安全缓存**<br>纯 QuickJS ESM 实现，零 Node.js 运行时依赖；通过严格白名单校验缓存文件名，绝不修改原始图片，并对网络下载实施协议、超时与体积上限保护。 |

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
    H --> V["GPUI 悬浮预览窗"]
```

- **`discover.js`**：按客户端与目标主机平台，从当前聚焦终端与常见 Agent 产出目录扫描近期图片。
- **`cache.js`**：将目标图片按内容哈希命名复制至 `data/loupe/`，解析校验真实图片魔数与文件头，并在纯 QuickJS 环境中维护有界 LRU 索引，全程不调用 `node`。
- **`link.js`**：拦截终端图片链接点击事件，完成拉取缓存后唤起悬浮预览窗；**`main.js`** 负责悬浮窗与 **Loupe · Recent** 侧栏视图渲染。

## 架构与实现细节

<details>
<summary><b>支持格式与扫描范围</b></summary>

支持预览 `png`、`jpg` / `jpeg`、`webp`、`gif` 与 `svg` 五类图片格式。终端点击识别支持 `file://` URI、`http://` 与 `https://` 链接、带引号路径、Markdown 图片语法以及裸路径，同时兼容 POSIX 路径（`/path/to/img.png`、`~/img.png`）与 Windows 盘符路径（`C:\path\img.png`、`file:///C:/path/img.png`）。

**Recent** 画廊侧栏自动扫描并合并三类来源：

- **当前聚焦终端输出**：通过 `hc read` 读取最近 150 行终端内容，按出现顺序倒序提取（标记为 `TERM`）。
- **Agent 工作目录**：扫描 `pig` 与 `agy` 的 `brain` 产出目录，如 `~/.gemini/antigravity-cli/brain`、`~/.agy-pro-home/.../brain`、`~/.agy-pro-jp-home/.../brain`（标记为 `AGY`）。
- **工作目录与临时目录**：当前终端所在工作目录及系统临时目录（标记为 `TMP`）。

扫描过程自动过滤 `.system_generated`、`.user_uploaded`、`node_modules`、`.git` 等内部或高噪目录以及 Loupe 自身的缓存目录，结果按文件修改时间（`mtime`）降序排列，最多保留最新 40 条记录。

</details>

<details>
<summary><b>跨平台扫描与远端透传机制</b></summary>

本地客户端根据 `herdrWindow()?.platform` 自动分流执行策略：

- **Linux**：调用 `find` 搭配 GNU `-printf` 高效输出元数据。
- **macOS**：调用 POSIX `find` 搭配 BSD `-exec stat -f`（不传递 GNU 专属的 `-printf` 参数），并同时覆盖 `/tmp` 与 `/private/tmp`。
- **Windows**：调用 `powershell.exe -NoProfile -NonInteractive -Command` 并采用 UTF-8 Base64 编码传递脚本载荷，规避空格、引号与多语言字符转义风险，扫描 `brain` 目录、当前工作目录与 `$env:TEMP`。

针对远端主机，所有探测与拉取统一经 `exec(..., { on: machine })` 转发，在远端使用兼容 GNU `-printf` 与 BSD `stat -f` 自动回退的 POSIX `find` 命令。所有目录路径均作为独立 `argv` 数组元素直接传参，不经过 `sh -c` 解析展开，避免含 `$(...)` 等特殊字符的目录名触发命令注入。

</details>

<details>
<summary><b>缓存隔离、统一超时控制与 Windows 无 BOM 写入</b></summary>

所有缓存文件统一存放在 `${appHome()}/data/loupe/` 目录下。`cache.js` 在运行期完全不依赖 `node`：`index.json` 读写、LRU 容量淘汰、单条删除与缓存清空均在纯 QuickJS 内通过按 `appHome` 隔离的内存串行队列执行，写盘采用同目录临时文件配合原子重命名，并通过 `finally` 确保异常清理。

删除、淘汰与清空操作均使用白名单规则（`<hex12>-<stem>.<ext>`）校验缓存文件名：任何路径穿越片段、隐藏文件、`index.json` 或不符合哈希命名格式的外部文件均被拒绝删除，且仅在底层 `unlink` 删除成功后才会同步移除索引记录。

文件传输与下载环节均设有严格的体积与超时边界：

- **远端拉取**：不大于 4 MiB 的图片采用单次 Base64 读取；4 至 20 MiB 的图片按固定 4 MiB 分块调用 `dd` 受控传输。
- **本地复制**：POSIX 平台使用内核排他的 `mktemp`，Windows 平台使用 PowerShell `CreateNew`，全程校验字节上限。
- **HTTP(S) 下载**：固定使用 `curl --globoff --proto =http,https --proto-redir =http,https --max-time 20 --max-filesize 20971520` 限制协议、重定向与最大 20 MiB 体积。
- **统一超时控制**：单次拉取链路各阶段共享同一总超时截止时间（`remainingMs <= 0`），防止慢速网络在超时后延迟弹窗或写入过期索引。

在 Windows 平台上，`install.ps1` 会自动以无 BOM UTF-8 编码写回 `Magpie.json`、`keys.json` 与 `install-manifest.json`。若需在 Windows PowerShell 5.1 中手动修改 Herdr 的 JSON 配置文件，请使用 `[IO.File]::WriteAllText($path, $json, (New-Object Text.UTF8Encoding $false))`，切勿使用会写入 BOM 头的 `Set-Content -Encoding UTF8`。

</details>

<details>
<summary><b>目录结构、本地开发与打包校验</b></summary>

```text
loupe/
├── mods/loupe/
│   ├── main.js          # 右侧画廊面板与悬浮预览窗视图
│   ├── discover.js      # 跨平台近期图片扫描与发现
│   ├── cache.js         # 纯 QuickJS 缓存管理：索引、LRU、远端/本地/URL 拉取
│   ├── link.js          # 终端图片链接点击拦截处理器
│   ├── image-meta.js    # 图片魔数头校验、尺寸解析与 FNV-1a 哈希
│   ├── mod.json         # Herdr mod 清单
│   ├── VERSION          # 随包分发的版本号元数据
│   └── icons/           # 6 个单色界面 SVG 图标
├── tests/               # 离线单元测试套件（node --test tests/*.test.mjs）
├── scripts/release-check.sh
├── install.sh           # 支持事务回滚的安装与卸载脚本（Linux 与 macOS）
├── install.ps1          # 支持事务回滚的安装与卸载脚本（Windows PowerShell）
└── assets/              # 深浅双色 Hero 头图、Logo 与界面预览图
```

克隆仓库并在本地执行完整检查或安装：

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check                 # 依次运行单元测试、release-check --ci 与 herdr-app check
./install.sh               # Linux/macOS 本地安装（Windows 请运行 .\install.ps1）
```

`make check` 会依次执行 `node --test tests/*.test.mjs`、`scripts/release-check.sh --ci`（JS 语法、JSON 合法性、QuickJS 纯净度、双处 `VERSION` 一致性及 README 无硬编码版本号检查）与 `herdr-app check mods/loupe`。执行 `bash scripts/release-check.sh --out dist` 还会在通过检查后导出四个发布构建产物：`loupe-X.Y.Z.tar.gz`、对应的 `.sha256` 校验文件、`install.sh` 与 `install.ps1`。

</details>

## 开源协议

基于 [MIT License](LICENSE) 开源。
