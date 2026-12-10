<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img src="assets/hero-light.svg" width="100%" alt="Loupe：Herdr 原生图片预览与近期画廊插件" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img src="assets/logo-light.svg" width="56" height="56" alt="Loupe 标志" />
</picture>

# Loupe

**面向 [Herdr](https://herdr.dev) 的原生图片悬浮预览与近期画廊插件。**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[快速开始](#快速开始) · [核心功能](#核心功能) · [格式与来源](#支持格式与扫描来源) · [本地开发](#本地开发)

[English](README.md) · 简体中文

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe 预览：herdr-app 终端上方的悬浮图片预览窗与右侧 Recent 画廊侧栏" />
</div>

Loupe 为 Herdr 增加两个功能：点击终端里的图片链接直接弹出悬浮 GPUI 预览窗，以及一个汇总工作区近期图片的 **Loupe · Recent** 侧栏。原图全程只读不改，桌面端也无需 Node.js。

## 快速开始

### 安装

**macOS / Linux**：

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows**（请在 Windows 原生 PowerShell 中运行，不要在 WSL 里执行）：

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

安装脚本依次在 `$HERDR_APP_HOME`、`$XDG_CONFIG_HOME/herdr-app` 和默认路径查找 `herdr-app` 配置（macOS / Linux 默认为 `~/.config/herdr-app`，Windows 为 `%USERPROFILE%\.config\herdr-app`）。脚本先校验发布包 `sha256` 再解压，并将 Loupe 写入 `layouts/Magpie.json`（搭配 [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie) 使用）和 `keys.json`，不会覆盖已有修改。macOS 与 Linux 需要系统装有 `python3`，Windows 不需要。

### 卸载

卸载只撤销 Loupe 自己写入的配置，其它改动原样保留：

```bash
# macOS / Linux（需要系统装有 python3）
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

如果运行中的 Herdr 当前正使用 Magpie 布局，安装和卸载后会自动重载布局，改动立刻生效；使用其它布局或未启动时则静默跳过。若界面未刷新，手动切换布局或重启 Herdr 即可。

## 核心功能

打开图片有三种常用方式：

1. **点击终端链接**：终端输出的图片路径或图片直链，点一下就弹出悬浮预览窗。
2. **开关 Recent 画廊**：布局包含 `sidebar-footer`（如 Magpie）时，安装器会在侧边栏底部的设置图标旁加入常驻的画廊图标按钮；如果 `Ctrl+Shift+I` 未被占用且未设置过 Loupe 快捷键，也会自动绑定。点图标或按 `Ctrl+Shift+I`，随时展开或收起右侧 **Loupe · Recent** 面板。
3. **画廊里空格预览**：先点击一行聚焦面板，再用 `↑` / `↓` 选图，按 `Space` 或 `Enter` 弹出大图（也可以双击该行或点展开按钮），操作方式和 macOS 空格预览一致。

悬浮预览窗支持这些操作：

- `Ctrl` + 滚轮（macOS 为 `Cmd` + 滚轮）以鼠标位置为中心缩放。图片放大超出窗口后，按住左键拖拽或直接滚动滚轮即可平移。
- 从终端链接单独打开时，窗口只显示当前图片；点刷新按钮扫出近期列表后，就能用 `←` / `→`（或顶栏箭头）翻页。
- 顶栏提供 `Fit` 适应窗口、`1:1` 原寸、`-` / `+` 缩放、复制路径、`←` / `→` 翻页和刷新按钮。按 `Space`、`Esc` 或点 `×` 关闭。窗口很窄或暂无图片时，刷新和关闭按钮依然可用。

其它特性：

- **本机、远端与网页图片**：支持 macOS、Linux 和 Windows 客户端，连接 `herdr-core` 远端主机时同样可以预览远端图片。
- **原图只读，无需 Node.js**：直接运行在 Herdr 内置的 QuickJS 引擎上，不依赖 Node.js 或 `node_modules`。预览副本存放在独立的 `data/loupe/` 缓存目录，绝不修改或删除原图。

## 支持格式与扫描来源

- **支持格式与体积上限**：`png`、`jpg` / `jpeg`、`webp`、`gif`、`svg`。本机文件上限 **25 MiB**，`herdr-core` 远端文件与 `http` / `https` 网页图片上限 **20 MiB**。
- **终端链接点击**：识别终端可点击的文件链接（`file://` URI、`/path/to/img.png` 或 `~/img.png` 等 POSIX 路径、`C:\path\img.png` 等 Windows 盘符路径，兼容末尾 `#L` 行号后缀），以及路径以图片扩展名结尾的 `http(s)` 链接（如 `https://example.com/plot.png?raw=1`）。
- **`Loupe · Recent` 扫描来源**（按修改时间保留最新 40 张，跳过 `.git`、`node_modules` 与缓存目录）：
  - `TERM`：当前聚焦终端最近 150 行输出中的图片链接（支持 Markdown 图片语法、带引号路径与软换行路径），置顶展示。
  - `AGY`：本机 Antigravity / `agy` 的 `brain` 目录（最近 14 天）。
  - `CWD`：当前聚焦终端的工作目录（最近 7 天）。
  - `TMP`：终端所在主机的系统临时目录（最近 7 天）。

## 本地开发

克隆仓库即可在本地运行检查，或从源码安装：

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check   # 运行单元测试、release-check --ci 与 herdr-app check
./install.sh # macOS / Linux 本地安装（Windows 请运行 .\install.ps1）
```

## 开源协议

基于 [MIT License](LICENSE) 开源。
