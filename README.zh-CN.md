<div align="center">

<img src="assets/hero-dark.svg#gh-dark-mode-only" width="100%" alt="Loupe：Herdr 原生图片预览与近期画廊插件" />
<img src="assets/hero-light.svg#gh-light-mode-only" width="100%" alt="Loupe：Herdr 原生图片预览与近期画廊插件" />

**面向 [Herdr](https://herdr.dev) 的原生图片悬浮预览与近期画廊插件。**

[![Latest Release](https://img.shields.io/github/v/release/dorokuma/loupe?style=flat-square&labelColor=18181b&color=e8a94c)](https://github.com/dorokuma/loupe/releases)
[![Herdr Mod](https://img.shields.io/badge/herdr-mod-5e95d7?style=flat-square&labelColor=18181b)](https://herdr.dev)
[![GPUI Native](https://img.shields.io/badge/GPUI-native-d4b06a?style=flat-square&labelColor=18181b)](https://gpui-kit.com)
[![License: MIT](https://img.shields.io/badge/license-MIT-a1a1aa?style=flat-square&labelColor=18181b)](LICENSE)

[快速开始](#快速开始) · [核心功能](#核心功能) · [格式与来源](#支持格式与扫描来源) · [本地开发](#本地开发)

[English](README.md) · 简体中文

</div>

<div align="center">
  <img src="assets/preview.png" width="100%" alt="Loupe 预览：herdr-app 终端上方的悬浮图片预览窗与右侧 Loupe 近期图片画廊侧栏" />
</div>

Loupe 为 Herdr 增加两个功能：点击终端里的图片链接直接弹出悬浮 GPUI 预览窗，以及汇总终端与工作区近期图片的 **Loupe** 侧边栏画廊。原图全程只读不改，桌面端也无需 Node.js。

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

1. **点击终端链接**：终端输出的图片路径或图片直链，点击即可弹出悬浮预览窗。
2. **开关 Loupe 侧边栏画廊**：布局包含 `sidebar-footer`（如 Magpie）时，安装器会在侧边栏底部的设置图标旁加入常驻的画廊图标按钮；如果 `Ctrl+Shift+I` 未被占用且未设置过 Loupe 快捷键，也会自动绑定。点击图标或按 `Ctrl+Shift+I`，随时展开或收起右侧 **Loupe** 近期图片画廊。
3. **画廊里空格预览**：先点击一行聚焦面板，再用 `↑` / `↓` 选图，按 `Space` 或 `Enter` 弹出大图（也可以双击列表行、双击顶部预览区或点击展开按钮），操作方式和 macOS 空格预览一致。

画廊筛选与快捷操作：

- **`All` / `Smart` / `Current` 三态一键切换**：点击面板顶栏的范围胶囊按钮，可在全部近期图片（`All`，默认）、智能排序（`Smart`：优先把当前会话图片放在 `This session` 分组，其余放在 `Other recent`，当前会话无图时自动回退为按时间倒序并显示提示）与仅当前会话（`Current`，显示当前终端短 ID）之间循环切换，选择会跨会话持久化。
- **原生应用图标、终端徽章、悬停预览与详情卡**：列表行显示来源应用的原生图标与终端 ID 徽章（当前聚焦终端高亮显示）。悬停顶部预览区可看大图预览；悬停列表行可看缩略图预览（未缓存的本机图片会懒缓存为 `previewOnly`，不会写入查看历史；远端和网页图片悬停时不自动拉取）；悬停时间列或预览标题栏可弹出可交互详情卡，提供单行操作（`Image`、`Path`、`Finder` / `Folder` / `Web`、`Jump`、`Open` / `Play`）。
- **跳回对话、打开目录、复制图片与复制路径**：点击定位按钮可一键跳回所属对话终端并选中对应输出行（Jump to conversation）；点击文件夹按钮可在 Finder、Explorer 或 Linux 文件管理器中定位图片（网页图片直接在浏览器打开）；支持复制路径（带 `Copied!` 反馈）和**复制图片**（macOS 通过 AppKit、Windows 通过 PowerShell `-STA`、Linux 通过 `wl-copy` 或 `xclip` 写入系统剪贴板；远端与网页图会先缓存到本机；SVG 写入矢量 SVG 数据；MP4 不支持作为图片复制并给出提示）。快捷键：`Cmd+C`（Windows/Linux 为 `Ctrl+C`）复制图片，`Cmd+Shift+C`（`Ctrl+Shift+C`）复制路径。

悬浮预览窗操作与跨平台特性：

- `Ctrl` + 滚轮（macOS 为 `Cmd` + 滚轮）以鼠标位置为中心缩放；图片超出窗口后可按住左键拖拽或滚动滚轮平移。
- 顶栏提供 `Fit`、`1:1`、`-` / `+` 缩放、`←` / `→` 翻页（点刷新加载列表后可用）、跳回对话、打开所在文件夹、复制图片（`Cmd+C` / `Ctrl+C`）、复制路径（`Cmd+Shift+C` / `Ctrl+Shift+C`，带 `Copied!` 反馈）与关闭按钮（`Space`、`Esc` 或 `×`）。
- **本机、远端与网页图片，零 Node.js 依赖**：运行在 Herdr 内置 QuickJS 引擎上，支持 macOS、Linux、Windows 客户端及 `herdr-core` 远端主机；预览副本保存在 `data/loupe/`，绝不修改或删除原图。

## 支持格式与扫描来源

- **支持格式与体积上限**：`png`、`jpg` / `jpeg`、`webp`、`gif`、`svg`、`mp4`。本机文件上限 **25 MiB**，`herdr-core` 远端文件与 `http` / `https` 网页直链上限 **20 MiB**。GIF 使用 Herdr 原生动画，上限 **16 MiB**（包括预览与历史缓存副本）。如果 GIF 只显示第一帧，请检查系统的动画设置。Windows 需在「设置 → 辅助功能 → 视觉效果 → 动画效果」中打开开关（Win11 默认关闭）；macOS 需关闭「系统设置 → 辅助功能 → 显示 → 减弱动态效果」。Windows 与 macOS 只在启动时读取这些设置，修改后需重启 Herdr；Linux 实时生效，无需重启。
- **MP4 通过系统默认外部播放器打开，绝不在 Loupe 内嵌播放**：终端链接、发现与历史均纳入 MP4，侧栏和浮窗显示明确的外部播放器卡片。点击 **Open in external player** 或按 `Enter` 启动；侧栏 `Space` 打开浮窗卡片，浮窗 `Space` / `Esc` 关闭。先校验并缓存到本机，再打开本机缓存文件，不向播放器直接传递远端路径或 URL。macOS/Windows 需配置 MP4 默认播放器；Linux 还需图形会话与 `xdg-open`（xdg-utils）。缺少启动器或关联时会警告。关闭、翻页或隐藏会取消尚未触发的打开请求；已经启动的外部播放器独立运行。启动前会再次检查缓存副本为普通可读、单链接文件（拒绝符号链接、硬链接与 Windows ReparsePoint），该检查用于尽力降低缓存目录内替换风险，不能消除校验与打开之间的竞态。
- **终端链接点击**：识别终端可点击的文件链接（`file://` URI、`/path/to/img.png` 或 `~/img.png` 等 POSIX 路径、`C:\path\img.png` 等 Windows 盘符路径，兼容末尾 `:行号` 与 `#L` 后缀），以及路径以图片扩展名结尾的 `http(s)` 链接（如 `https://example.com/plot.png?raw=1`）。
- **`Loupe` 画廊扫描来源**：合并以下全部来源后，统一按文件真实时间戳（网页图为首次缓存时间）排序保留最新 **40 张**，自动跳过 `.git`、`node_modules` 与缓存目录；再次查看旧图不会篡改排序时间：
  - `TERM`：当前聚焦终端最近 150 行输出中真实存在的图片路径与网页直链（支持 Markdown 语法、带引号路径与软换行路径）。
  - `AGY`：本机 Antigravity / `agy` 的 `brain` 目录（`All` 与 `Smart` 范围扫描最近 14 天；`Current` 范围仅扫描当前活跃会话最近 30 天）。
  - `CWD`：当前聚焦终端的工作目录（最近 7 天；`All` 与 `Smart` 范围包含，`Current` 范围跳过共享工作目录 `CWD`）。
  - `HIST`：之前在 Loupe 中打开过的图片历史（记录在 `data/loupe/index.json`，`Smart` 范围优先排序，`Current` 范围下仅保留所属会话记录）。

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
