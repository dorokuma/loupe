# AGENTS.md

档位：L1

## 检查
- `make check`：`node --test tests/*.test.mjs`（QuickJS 纯度 / 三端分流 / 缓存并发与安全 / 双模式渲染 / 链接处理）→ `bash scripts/release-check.sh --ci`（语法、JSON、QuickJS 纯度、双 VERSION、README 无版本硬编码）→ `herdr-app check mods/loupe`。

## 铁律
- `mods/loupe/*.js` 必须是纯 QuickJS ESM：禁 `node:*`、`require()`、`Buffer`、`atob/btoa`、`setTimeout/setInterval`、`process`。
- `mods/loupe/cache.js` 运行时严禁调用 `node`（桌面客户端无 Node.js 运行时）；索引事务用纯 QuickJS + `fs/promises` + 内存串行队列 + 临时文件替换。
- 远端一律 `exec(..., { on: machine })`；本地按 `herdrWindow()?.platform` 分流 Linux/macOS/Windows（Windows 走 `powershell.exe`，Base64 传参）。
- 缓存只写 `${appHome()}/data/loupe/`，删除/淘汰仅限白名单生成的文件名，绝不触碰原图。

## 关联
- 决策与踩坑：`.agents/notes/`