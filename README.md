# AirLens · 空气对照镜

> 把 CAMS 模型值、地面监测站与 HJ 633—2026 国标算法放在同一张表里对照 ——
> 看清模型值和实测到底差多少，而不是只给一个好看的 AQI。

**线上**：https://airlens-3kv.pages.dev

> 为什么不是 `airlens.pages.dev`：该子域名已被他人占用（301 跳转到 `airlens.cloud`），
> Cloudflare 因此给我的项目分配了 `airlens-3kv` 作为子域名。

---

## 它解决什么问题

查空气质量最容易踩的坑是：**你看到的那个数字，可能不是监测站测出来的。**

Open-Meteo 这类免 key 接口在中国区返回的是 CAMS 全球模式值，水平分辨率约 40 km。
实测对照（2026-12-06，北京同一时刻）：

| 来源 | PM₂.₅ | 性质 |
| --- | --- | --- |
| CAMS 模型 | 92–135 μg/m³ | 卫星同化 + 数值模式 |
| 地面监测站聚合（在意空气快照） | 24 μg/m³ | 多地环保监测中心实测 |
| WAQI 地面站 | 需 token | 同上，按坐标取最近站 |

**差 3.8–5.6 倍。** 这不是数据错误，是两种方法的固有差异：模型给的是网格平均，
城市里真实的街道级浓度可能高得多，也可能因为局地扩散而低得多。

所以这个站点不替你挑一个数字，而是把差异摆出来，并告诉你：

- 现在这个数字是模型值还是实测值
- 两者差多少，是否超过 40% 的告警阈值
- 地面站的值是「分指数逆推的浓度」，不是直接实测的浓度

---

## 功能

| 模块 | 说明 |
| --- | --- |
| 多源对照 | CAMS 模型值 / WAQI 地面站 / 离线快照并排，自动算偏差并分级告警；上海默认带 WAQI 实测（演示 token） |
| 独立信号 | 沙尘浓度 + 气溶胶光学厚度，判断污染来自本地排放还是远程传输（不参与 AQI 计算） |
| 国标 AQI 引擎 | 按 HJ 633—2026 式(1)(2) 自算，六项污染物 + 首要污染物 + 并列判定 |
| 四套标准切换 | 中国 HJ 633 / 美国 EPA / 欧洲 EAQI / 原始浓度 |
| 趋势图 | 过去 24h 回溯 + 未来 5 天预报，手写 SVG，标注 IAQI=100 对应浓度线 |
| 城市搜索 | Open-Meteo Geocoding，中文可用；同名地点按人口排序，小地名折叠，不再让「上海村」淹没「上海市」 |
| 自动定位 | 打开即按 IP 定位到所在城市；失败时按系统时区推测（仅限一区一城的时区），再不行就明说没定位到 |
| 收藏 | 最多 8 个，按 S 键或点击切换，AQI 数值随访问刷新 |
| 分享链接 | URL 带 lat/lon/city，可直接分享某个地点 |
| 移动端适配 | 侧栏折叠，数据首屏可见 |

---

## 状态

| 项 | 值 |
| --- | --- |
| 维护状态 | 活跃 |
| 最后验证 | 2026-12-12，47 静态 + 113 引擎 + 88 浏览器 + 25 线上全部通过 |
| 已知限制 | 见下 |

### 已知限制

- **没有后端**。上游 CORS 若变化，页面会整体失败（会明确显示失败原因，不显示可疑的 0）。
- **WAQI 需自备 token**。免费但不免注册；不填则只有模型值，页面会明确标注「单源」。
- **地面站浓度是逆推的**。WAQI 给分指数不给浓度，按 US EPA 分段表反推，带 ±0.5 档取整误差。
- **中国区无花粉数据**。Open-Meteo 花粉只覆盖 CAMS Europe 区域，中国区全为 null，故不做该模块。
- **无历史归档**。不存任何数据，每次访问实时取。
- **离线快照仅北京**，且是 2026-12-06 的一次性抓取，非实时。

---

## 技术栈

- 零构建、零依赖、零框架：原生 HTML + CSS + ES5 语法 JS（无 bundler、无 npm install）
- 三个 JS 文件按职责分层：`engine.js`（纯计算，无 DOM）→ `api.js`（取数，无 DOM）→ `app.js`（渲染与交互）
- 验证工具用 Node 内置能力（`vm` 加载纯函数、`node:http` 起服务、手写断言）
- 浏览器验证复用工作区已有的 `playwright-core` + 本机 Edge，不新增依赖
- 部署：Cloudflare Pages 直传 API（不走 Git 集成构建）

---

## 入口命令

```powershell
# 全部验证（静态检查 + 引擎单测）；约 1 秒
powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1

# 加真实浏览器验证（会真实请求上游，约 40 秒）
powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1 -Browser

# 同时刷新 docs/ 下的截图
powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1 -Browser -Shots

# 本地预览
powershell -NoProfile -ExecutionPolicy Bypass -File tools/serve.ps1 -Port 8099

# 部署（先 dry-run 看会传哪些文件）
python -I tools/deploy.py --dry-run
python -I tools/deploy.py

# 部署后验证线上（CSP 生效后必须有这一步，本地全绿不等于线上能用）
node tools/verify-live.mjs
```

**部署方式说明**：`tools/deploy.py` 会 staging 出干净的 `dist/` 再用 `npx wrangler pages deploy` 推。
不用 Pages 直传 API，是因为实测它会把 `_headers` 当普通静态文件上传 —— 文件能访问但响应头规则不生效。
`--direct` 保留了这条退路，代价是没有 CSP 等安全头。

单独跑某一项：

```bash
node tools/check.mjs            # 静态约束
node tools/test-engine.mjs      # 计算引擎
node tools/verify-browser.mjs   # 浏览器端（本地起服务 + 真实取数）
node tools/verify-live.mjs      # 线上站点（已部署 URL + CSP 合规）
```

---

## 环境要求

| 依赖 | 版本 | 用途 |
| --- | --- | --- |
| Node.js | ≥ 20（实测 24.19.0） | 跑验证脚本 |
| Python | 3.x（实测 3.13.5） | 部署脚本（仅标准库）与本机预览 |
| Microsoft Edge | 任意近期版本 | 浏览器验证（`playwright-core` 用 `channel:"msedge"`） |
| Cloudflare 账号 | — | 仅部署时需要 |

**本机注意**：

- `.ps1` 含中文必须 UTF-8 BOM，否则 PowerShell 5.1 按 GBK 读成乱码直接语法报错。
- `verify-browser.mjs` 从 `D:/dev/projects/web/chronospatial/node_modules/playwright-core` 复用依赖
  （本机无外网，装不了新的）。找不到时会明确报错退出码 2，不静默跳过。

---

## 数据来源

| 数据源 | 用途 | 鉴权 | 性质 |
| --- | --- | --- | --- |
| `air-quality-api.open-meteo.com` | 六项污染物 + 美/欧 AQI + 144h 时序 | 免 key | CAMS 模式值 |
| `api.open-meteo.com` | 气温、湿度、风速风向、降水、UV | 免 key | 模式值 |
| `geocoding-api.open-meteo.com` | 城市搜索 | 免 key | — |
| `api.waqi.info` | 地面监测站（按坐标取最近站） | 用户 token；上海用内置演示 token | 实测（多地环保监测中心聚合） |
| `ipwho.is` | IP 定位（选默认城市） | 免 key | 城市级，IPv6 可能不准 |
| `api.bigdatacloud.net` | 坐标反查地名（中文） | 免 key | 港澳台/海外返回当地语言 |

详细的字段、单位、CORS、踩坑记录见 [`docs/DATASOURCES.md`](docs/DATASOURCES.md)。
国标表值转录与四源交叉验证见 [`docs/AQI-STANDARD.md`](docs/AQI-STANDARD.md)。

### 跨项目依赖

| 依赖对象 | 路径 | 用途 |
| --- | --- | --- |
| 研究包（只读） | `D:/dev/archive/air-research-full-2026-12-06.zip` | 国标转录、数据源实测记录、上游接口调研的原始材料 |
| playwright-core | `D:/dev/projects/web/chronospatial/node_modules/playwright-core` | 浏览器验证（只读引用，不复制） |

**本项目不被任何其他项目引用。** 无构建产物输出到其他项目。

---

## 目录结构

```
airlens/
├── index.html            单页骨架（无内联脚本/样式）
├── css/styles.css        全部样式（含响应式与 reduced-motion）
├── js/
│   ├── engine.js         AQI 计算引擎（纯函数，可在 Node 里测）
│   ├── api.js            上游访问层（URL 构造 + 超时 + 错误语义）
│   └── app.js            状态、渲染、交互
├── assets/favicon.svg
├── docs/
│   ├── AQI-STANDARD.md       HJ 633—2026 表值转录与验证
│   ├── DATASOURCES.md        数据源实测记录
│   ├── OPTIMIZATION-AUDIT.md 原站缺陷清单与修法
│   ├── UPSTREAM-AUDIT.md     私有接口调研与合规结论
│   └── screenshot-*.png
├── tools/
│   ├── build.ps1         验证入口（可带 -Browser / -Shots / -Deploy）
│   ├── serve.ps1         本地预览
│   ├── check.mjs         静态约束检查
│   ├── test-engine.mjs   引擎单元测试（113 项，含搜索排序、WAQI 围栏）
│   ├── verify-browser.mjs 真实浏览器验证（88 项，含定位、搜索、WAQI 围栏）
│   ├── verify-live.mjs   线上站点验证（19 项，含 CSP 与指针可见性）
│   └── deploy.py         Cloudflare Pages 部署（staging + wrangler）
├── AGENTS.md
└── HANDOFF.md
```

---

## 安全与隐私

- **无埋点、无第三方脚本、无 CDN**。`tools/check.mjs` 有断言锁死外部域名白名单。
- **无后端**，所有请求由浏览器直连上游，本站除你的 IP 外不接触任何信息。
- **唯一写入 localStorage 的**：收藏列表、WAQI token、上次查看的城市、标准偏好。
- WAQI token 只发往 `api.waqi.info`，但它是明文存在浏览器里的 —— 公共电脑上不要填。
- 部署时下发 `_headers`，包含 CSP（`connect-src` 只放四个数据源域）、`nosniff`、`X-Frame-Options: DENY`、
  `Referrer-Policy: no-referrer`。

---

## 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-12-12 | 从研究包 `01-website/index.html` 重建：拆分分层、修 6 项 P0 缺陷、补 3 层自动化验证、迁到 Cloudflare Pages |
