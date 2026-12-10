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

装上后点击终端里的本地、远端或网页图片链接，即可直接弹出悬浮预览窗；打开右侧 **Loupe · Recent** 侧栏（快捷键空闲时默认绑定 `Ctrl+Shift+I`），还能直接浏览最近生成的图片。全程只读不改原图，桌面端无需安装 Node.js。

## 快速开始

### 安装

**macOS / Linux**：

```bash
curl -fsSL https://dorokuma.github.io/loupe | bash
```

**Windows**（请在 Windows 原生 PowerShell 中执行，勿在 WSL 内运行）：

```powershell
irm https://dorokuma.github.io/loupe.ps1 | iex
```

安装脚本遵循 `herdr-app` 的配置目录顺序（依次查找 `$HERDR_APP_HOME` 与 `$XDG_CONFIG_HOME/herdr-app`，默认位于 `~/.config/herdr-app` 或 `%USERPROFILE%\.config\herdr-app`），自动校验发布包 `sha256` 摘要，并在保留原有配置修改的前提下将 Loupe 注入 `layouts/Magpie.json`（配合 [`herdr-magpie`](https://github.com/dorokuma/herdr-magpie) 使用）与 `keys.json`。macOS 与 Linux 下的安装与卸载脚本需系统装有 `python3`。

### 卸载

如需卸载插件并还原布局与快捷键配置：

```bash
# macOS / Linux（需系统装有 python3）
curl -fsSL https://github.com/dorokuma/loupe/releases/latest/download/install.sh | bash -s -- --uninstall
```

```powershell
# Windows
$env:LOUPE_UNINSTALL=1; try { irm https://dorokuma.github.io/loupe.ps1 | iex } finally { Remove-Item Env:LOUPE_UNINSTALL -ErrorAction SilentlyContinue }
```

## 核心功能

- **点击即开悬浮预览**：点击终端中的图片文件链接或带图片扩展名的直链网址，立即打开可拖拽 GPUI 悬浮窗，支持适应窗口、`1:1` 原寸、自由缩放、一键复制路径及 `Esc` 关闭。
- **`Loupe · Recent` 侧栏画廊**：在右侧抽屉自动汇总当前工作区最新生成的图片，支持大图实时预览并标注来源徽标。
- **支持本机、远端与网页图片**：同时兼容 macOS、Linux 与 Windows 客户端，连接 `herdr-core` 远端主机时也能直接拉取预览远端图片。
- **原图只读与零 Node.js 依赖**：直接运行在 Herdr 内置的 QuickJS 引擎上，无需 Node.js 或 `node_modules`。预览副本独立存放在 `data/loupe/` 缓存目录，绝不修改或删除原始图片。

## 支持格式与扫描来源

- **支持格式与体积上限**：`png`、`jpg` / `jpeg`、`webp`、`gif` 与 `svg`（本机文件上限 **25 MiB**，`herdr-core` 远端主机与 `http` / `https` 网页图片上限 **20 MiB**）。
- **终端链接点击**：识别终端可点击的文件链接（`file://` URI、`/path/to/img.png` 或 `~/img.png` 等 POSIX 路径、`C:\path\img.png` 等 Windows 盘符路径，兼容末尾 `:line:col` 或 `#L` 行号后缀）以及 URL 路径以支持的图片扩展名结尾的 `http://` / `https://` 链接（如 `https://example.com/plot.png?raw=1`）。
- **`Loupe · Recent` 扫描来源**（按修改时间排序保留最新 40 张，自动跳过 `.git`、`node_modules` 与缓存目录）：
  - `TERM`：当前聚焦终端最近 150 行输出中的图片链接（支持 Markdown 图片语法、带引号路径与终端软换行路径），优先置顶展示。
  - `AGY`：本机 Antigravity / `agy` 的 `brain` 目录（最近 14 天）。
  - `CWD`：当前聚焦终端所在工作目录（最近 7 天）。
  - `TMP`：当前终端所在主机的系统临时目录（最近 7 天）。

## 本地开发

克隆仓库即可在本地运行检查或通过源码安装：

```bash
git clone https://github.com/dorokuma/loupe.git
cd loupe
make check   # 运行单元测试、release-check --ci 与 herdr-app check
./install.sh # macOS/Linux 本地安装（Windows 请运行 .\install.ps1）
```

## 开源协议

基于 [MIT License](LICENSE) 开源。
