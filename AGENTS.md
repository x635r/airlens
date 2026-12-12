# AirLens · 项目规范（L3）

> 被 ZCode / dsh / Kimi Code 自动加载（各自以最近的 `.git` 为根）。
> 工作区级规范在 `D:/dev/AGENTS.md`，**进入本目录后不会自动加载**。
> 项目细节在 `README.md`，当前进度在 `HANDOFF.md`。

## 这是什么

空气质量的「多源对照镜」：把 CAMS 模型值、地面监测站、HJ 633—2026 国标算法放在同一视图里，
让用户看清模型值和实测能差几倍。**不是**一个「查 AQI」的普通应用 —— 诚实标注数据性质是它的立身之本。

## 构建与运行

零构建。没有 `package.json`，不要 `npm install`。

| 命令 | 作用 |
| --- | --- |
| `powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1` | 静态检查 + 引擎单测（约 1 秒） |
| 同上加 `-Browser` | 真实浏览器取数验证（约 40 秒） |
| 同上加 `-Browser -Shots` | 同时刷新 `docs/screenshot-*.png` |
| `powershell ... -File tools/serve.ps1 -Port 8099` | 本地预览（**必须起服务，不能双击 index.html**） |
| `python -I tools/deploy.py --dry-run` / `python -I tools/deploy.py` | 部署 Cloudflare Pages（staging + wrangler） |
| `node tools/verify-live.mjs` | 部署后验证线上（CSP 下真实取数） |

## 技术栈与目录

| 路径 | 内容 |
| --- | --- |
| `js/engine.js` | AQI 计算 + 归一化 + 地面站逆推。**纯函数，禁止出现 document/fetch** |
| `js/api.js` | 四个上游的 URL 构造、超时、错误语义。**禁止出现 DOM 操作** |
| `js/app.js` | 状态、渲染、交互。唯一能碰 DOM 的地方 |
| `docs/AQI-STANDARD.md` | `HJ` 常量的权威依据。改表值必须先改这里 |
| `tools/check.mjs` | 外链白名单、DOM 契约、产物纯净性断言 |

## 这个项目的坑

| 症状 | 原因 | 绕行 |
| --- | --- | --- |
| 异地城市「现在」分界线错位数小时 | Open-Meteo 默认返回无偏移 ISO 串，`new Date()` 按浏览器时区解析 | 请求必须带 `timeformat=unixtime`，渲染用 `utc_offset_seconds`（`cityDate()`） |
| 风速显示偏大 3.6 倍 | Open-Meteo 默认风速单位是 km/h | 请求带 `wind_speed_unit=ms` |
| 图表 hover 第二次渲染后失效 | `render()` 重建 `<svg>`，监听器绑在旧元素上 | 比对 `chartState.boundEl`，元素换了就重绑 |
| 双击 index.html 一直「加载失败」 | `file://` 下 fetch 被 CORS 拦 | 跑 `tools/serve.ps1` |
| `build.ps1` 输出中文乱码 + 语法报错 | 缺 UTF-8 BOM，PowerShell 5.1 按 GBK 读 | 用 `python -I -c` 补 BOM，或从本文件所在目录复制已有 BOM 文件 |
| 浏览器验证报找不到 playwright-core | 本机无外网装不了依赖 | 从 `D:/dev/projects/web/chronospatial/node_modules` 复用（脚本已内置路径） |
| `build.ps1` 输出中文全是「澶辫触」 | node 写 UTF-8，PowerShell 控制台默认代码页 936 | 脚本里已加 `[Console]::OutputEncoding = [Text.Encoding]::UTF8` |
| 部署后 `_headers` 里写的 CSP 不生效 | Pages **直传 API** 把 `_headers` 当普通静态文件 | 必须走 `npx wrangler pages deploy`；`tools/deploy.py` 已改成 staging + wrangler |

## 跨项目依赖

- **只读引用** `D:/dev/projects/web/chronospatial/node_modules/playwright-core`（浏览器验证）。
- **只读引用** `D:/dev/archive/air-research-full-2026-12-06.zip`（国标转录与调研原始材料）。
  不要把该包内容复制进本仓库：`tools/check.mjs` 会检查产物纯净性。
- 无其他项目引用本项目的产物。

## 底线

- **不调用任何需要绕过签名/鉴权的接口。** 详见 `docs/UPSTREAM-AUDIT.md`。
- 改 AQI 表值必须同时改 `docs/AQI-STANDARD.md` 与 `tools/test-engine.mjs` 的断言，
  否则 `build.ps1` 不应通过。
- 新增任何外部域名前先改 `tools/check.mjs` 的白名单，让改动显式化。

## 接力

会话结束前按 `D:/dev/docs/templates/HANDOFF.md` 覆写本项目根目录的 `HANDOFF.md`。
