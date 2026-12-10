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

**面向 [Herdr](https://herdr.dev) 的原生图片悬浮预览与近期图片画廊插件。**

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

Loupe 给 Herdr 加了两样东西：一个悬浮 GPUI 预览窗，点终端里的图片链接就能看大图；还有一个 **Loupe · Recent** 侧栏，汇总工作区最近生成的图片。原图只读不改，桌面端不需要 Node.js。

## 快速开始

### 安装

**macOS / Linux**：

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows**（请在 Windows 原生 PowerShell 中运行，勿在 WSL 内执行）：

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

安装脚本按 `$HERDR_APP_HOME`、`$XDG_CONFIG_HOME/herdr-app`、默认目录的顺序查找 `herdr-app` 配置。默认目录在 macOS/Linux 是 `~/.config/herdr-app`，Windows 是 `%USERPROFILE%\.config\herdr-app`。解压前先校验发布包 `sha256` 摘要，然后在保留已有修改的前提下，把 Loupe 写入 `layouts/Magpie.json`（配合 [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie)）与 `keys.json`。macOS 与 Linux 需要系统装有 `python3`，Windows 不需要。

### 卸载

卸载只撤销 Loupe 自身的改动，你改过的其它配置原样保留：

```bash
# macOS / Linux（需系统装有 python3）
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

安装和卸载更新配置后，只有在运行中的 Herdr 当前正显示 Magpie 布局时才会让它重载该布局，装完即可见；显示其它布局或没有窗口在运行时则静默跳过。如果没出现，切换布局或重启 Herdr。

## 核心功能

打开图片有三种常用方式：

1. **点击终端链接**：终端里输出的图片路径或图片直链，点一下即弹出悬浮预览窗。
2. **打开 Recent 画廊**：布局含 `sidebar-footer`（如 Magpie）时，安装器会在其底部加入常驻的 **Loupe** 按钮；`Ctrl+Shift+I` 仅在按键未被占用且无既有 Loupe 绑定时写入。点按钮或按 `Ctrl+Shift+I`，随时展开或收起右侧 **Loupe · Recent** 面板。
3. **画廊里看大图**：先点击一行聚焦面板，再用 `↑` / `↓` 选图，按 `Space` 或 `Enter`（也可双击行，或点展开按钮），像 macOS Quick Look 一样弹出大图。

悬浮预览窗里可以这样操作：

- `Ctrl+滚轮`（macOS 为 `Cmd+滚轮`）以指针位置为焦点缩放。放大后按住左键拖拽平移，普通滚轮也能移动画面。
- 从终端链接单独打开时，窗口只显示该图；点刷新按钮扫出近期列表后，即可用 `←` / `→`（或顶栏按钮）翻页。
- 顶栏提供 `Fit` 适应窗口、`1:1` 原寸、`-` / `+` 缩放、复制路径、`←` / `→` 翻页与刷新按钮。按 `Space`、`Esc` 或点 `×` 关闭。窗口很窄或暂无图片时，刷新与关闭同样可用。

此外还有：

- **本机、远端与网页图片**：兼容 macOS、Linux 与 Windows 客户端，连接 `herdr-core` 远端主机时也能预览远端图片。
- **原图只读，零 Node.js**：运行在 Herdr 内置的 QuickJS 引擎上，无需 Node.js 或 `node_modules`。预览副本存放在 `data/loupe/` 缓存目录，绝不修改或删除原图。

## 支持格式与扫描来源

- **支持格式与体积上限**：`png`、`jpg` / `jpeg`、`webp`、`gif`、`svg`（本机文件上限 **25 MiB**，`herdr-core` 远端与 `http` / `https` 网页图片上限 **20 MiB**）。
- **终端链接点击**：识别终端可点击的文件链接（`file://` URI、`/path/to/img.png` 或 `~/img.png` 等 POSIX 路径、`C:\path\img.png` 等 Windows 盘符路径，兼容末尾 `#L` 行号后缀），以及 URL 路径以图片扩展名结尾的 `http(s)` 链接（如 `https://example.com/plot.png?raw=1`）。
- **`Loupe · Recent` 扫描来源**（按修改时间保留最新 40 张，跳过 `.git`、`node_modules` 与缓存目录）：
  - `TERM`：当前聚焦终端最近 150 行输出中的图片链接（支持 Markdown 图片语法、带引号路径与软换行路径），置顶展示。
  - `AGY`：本机 Antigravity / `agy` 的 `brain` 目录（最近 14 天）。
  - `CWD`：当前聚焦终端的工作目录（最近 7 天）。
  - `TMP`：终端所在主机的系统临时目录（最近 7 天）。

## 本地开发

克隆仓库即可在本地运行检查，或通过源码安装：

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check   # 运行单元测试、release-check --ci 与 herdr-app check
./install.sh # macOS/Linux 本地安装（Windows 请运行 .\install.ps1）
```

## 开源协议

基于 [MIT License](LICENSE) 开源。
