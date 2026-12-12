# AirLens · 交接状态（HANDOFF.md）

> 跨会话、跨 Harness 的唯一状态凭据。会话结束前**覆写**，保持 40 行以内。

## 当前进度

MVP 完成并已上线：https://airlens.pages.dev
从 `archive/air-research-full-2026-12-06.zip` 的 `01-website/index.html` 重建，
修掉 6 项 P0 缺陷（时区、色带刻度、raw 模式、僵死检测、localStorage、请求竞态），
拆成 engine/api/app 三层，补齐 3 层自动化验证。

## 已验证通过

| 命令 | 结果 |
| --- | --- |
| `node tools/check.mjs` | 40 项通过（外链白名单、DOM 契约、产物纯净性、体积预算） |
| `node tools/test-engine.mjs` | 65 项通过（表值边界、手算 106→142 / 135→179、并列首要污染物） |
| `node tools/verify-browser.mjs --shots` | 42 项通过（真实取数、跨时区、标准切换、竞态、收藏、移动端） |
| `powershell -File tools/build.ps1` | 静态检查 + 单测全绿 |
| `python -I tools/deploy.py --dry-run` | 6 个文件待传 |

## 阻塞问题

无。

## 下一步

1. **验证线上 `_headers` 是否生效**：`curl -sI https://airlens.pages.dev | grep -i content-security`。
   若 Pages 未应用 `_headers`（直传 API 偶尔不认），改用 `wrangler pages deploy`。
2. **填 WAQI token 后回归「双源对照」路径** —— 目前本地验证全是单源场景，
   `trustInfo` 的 hi/mid/lo 三个分支没有被真实数据覆盖。
3. 考虑加多城对照（`api.js` 的 `fetchAirMany()` 已实现，UI 未接）。
4. 可选：把离线快照扩成多城市静态样本，让「模型 vs 实测」在非北京城市也有对照。

## 上次会话

- 日期：2026-12-12
- Harness / 模型：ZCode · deepseek-v4.1-flash
- 备注：一次性完成重建、审计、验证、建库、部署；主任务已完成。
