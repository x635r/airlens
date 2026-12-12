# AirLens · 交接状态（HANDOFF.md）

> 跨会话、跨 Harness 的唯一状态凭据。会话结束前**覆写**，保持 40 行以内。

## 当前进度

MVP 完成并已上线：https://airlens-3kv.pages.dev
（`airlens.pages.dev` 被他人占用，Cloudflare 分配的正式子域名是 `airlens-3kv`）
从 `archive/air-research-full-2026-12-06.zip` 的 `01-website/index.html` 重建，
修掉 6 项 P0 缺陷（时区、色带刻度、raw 模式、僵死检测、localStorage、请求竞态），
拆成 engine/api/app 三层，补齐 3 层自动化验证。

## 已验证通过

| 命令 | 结果 |
| --- | --- |
| `node tools/check.mjs` | 47 项通过（外链白名单含定位服务、DOM 契约、色带结构） |
| `node tools/test-engine.mjs` | 104 项通过（表值、手算、浮点、全 null、WAQI -1、搜索排序折叠） |
| `node tools/verify-browser.mjs` | 81 项通过（真实取数、DST、无数据、WAQI 四失败、指针可见、定位三路径、搜索折叠） |
| `powershell -File tools/build.ps1` | 静态检查 + 单测全绿 |
| `python -I tools/deploy.py --dry-run` | 6 个文件待传 |
| `node tools/verify-live.mjs` | 14 项通过（线上 CSP 下真实取数 + 城市搜索） |
| `curl -sI https://airlens-3kv.pages.dev/` | CSP / X-Frame-Options / nosniff / Referrer-Policy 均已生效 |

## 阻塞问题

无。

## 下一步

1. **接通 `_headers` 的正式部署路径**。当前 `tools/deploy.py`（直传 API）**不会应用 `_headers`** ——
   它把 `_headers` 当普通静态文件上传，返回 200 但不生效（已实测）。
   现在生效的那次是用 `npx wrangler pages deploy dist --project-name=airlens` 推的。
   要么把 `deploy.py` 改成也走 wrangler，要么把这条写进脚本注释并在 README 里明确。
2. **填 WAQI token 后回归「双源对照」路径** —— 目前所有验证都是单源场景，
   `trustInfo` 的 hi/mid/lo 三个分支没有被真实数据覆盖。
3. 考虑加多城对照（`api.js` 的 `fetchAirMany()` 已实现，UI 未接）。
4. 可选：把离线快照扩成多城市静态样本，让「模型 vs 实测」在非北京城市也有对照。

## 上次会话

- 日期：2026-12-12
- Harness / 模型：ZCode · deepseek-v4.1-flash
- 备注：一次性完成重建、审计、验证、建库、部署；主任务已完成。
