# 数据源实测记录

> 所有结论来自实际请求，不是查文档抄的。命令可直接复制重跑。
> 复测时间：2026-12-12（原记录 2026-12-06，本次复核了会变化的项）。

---

## 汇总

| 数据源 | 采纳 | 免费 | 免 key | CORS | 中国地面实测 | 备注 |
|---|---|---|---|---|---|---|
| Open-Meteo Air Quality | ✅ 主源 | ✅ | ✅ | ✅ | ❌ 模型 | 全球覆盖，中国区约 40 km |
| Open-Meteo Weather | ✅ | ✅ | ✅ | ✅ | — | 判断扩散条件 |
| Open-Meteo Geocoding | ✅ | ✅ | ✅ | ✅ | — | 中文可用，同名城市需区分 |
| WAQI | ⚠️ 可选 | ✅ | ❌ 需自备 | ✅ | ✅ 真实测站 | demo token 不可用于多城市 |
| OpenAQ v3 | ❌ | ✅ | ❌ | — | 部分 | 需注册 key |
| CNEMC 国控站 | ❌ | ✅ | — | ❌ 无 CORS | ✅ | 需服务端代理，本站无后端 |
| Open-Meteo 花粉 | ❌ | ✅ | ✅ | ✅ | ❌ 全 null | 仅覆盖欧洲 |
| AirMatter 私有接口 | ❌ 明确不用 | ❌ | — | — | ✅ | 绕签，见 `UPSTREAM-AUDIT.md` |

---

## 1. Open-Meteo Air Quality — ✅ 主源

```
GET https://air-quality-api.open-meteo.com/v1/air-quality
    ?latitude=39.9&longitude=116.4
    &current=pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,us_aqi,european_aqi
    &hourly=...&past_days=1&forecast_days=5&timezone=auto&timeformat=unixtime
```

| 项 | 实测结果 |
|---|---|
| 鉴权 | 无需 key |
| CORS | `access-control-allow-origin: *` |
| 单位 | 污染物 μg/m³（CO 也是 μg/m³） |
| 时间序列 | `past_days=1&forecast_days=5` → 144 个小时点 |
| 数据性质 | **CAMS 全球模式值**，非地面实测 |

样本（北京 2026-12-12 15:00）：

```json
{"current":{"time":1797058800,"interval":3600,"pm2_5":92.2,"pm10":98.3,"us_aqi":363}}
```

### 1.1 必须用 `timeformat=unixtime`

默认返回的是 **无时区偏移的 ISO 字符串**（`"2026-12-12T15:00"`）+ 一个独立的 `utc_offset_seconds`。
如果直接 `new Date("2026-12-12T15:00")`，JS 会按**浏览器本地时区**解析 —— 查看异地城市时，
"现在"的位置会整体偏移，历史段与预报段的分界线错开数小时。

改法：请求里加 `timeformat=unixtime`，返回 UTC 秒；渲染时用 `utc_offset_seconds` 换算成城市当地时间。
本站 `js/app.js` 的 `cityDate()/fmtCityTime()` 就是做这件事，`verify-browser.mjs` 里用
`timezoneId: "America/New_York"` 专门回归这一项。

### 1.2 多坐标批量

`latitude=39.9,31.23,51.5&longitude=116.4,121.47,-0.12` 会返回**数组**，顺序与输入一致。
`js/api.js` 的 `fetchAirMany()` 用它，留作多城对照功能的接口（当前 UI 未启用）。

### 1.3 ⚠️ 模型值会与实测差数倍

同一时刻北京：CAMS 模型 PM₂.₅ 92 μg/m³，地面监测站聚合值 24 μg/m³（2026-12-06 快照）。
**差 3.8 倍。** 这是本站坚持「多源对照」而不是「单源展示」的直接原因，也是页面文案反复强调的点。

---

## 2. Open-Meteo Weather — ✅

```
GET https://api.open-meteo.com/v1/forecast?latitude=&longitude=
    &current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,precipitation,uv_index
    &wind_speed_unit=ms&timezone=auto&timeformat=unixtime
```

无需 key，CORS `*`。**注意默认风速单位是 km/h**，加 `wind_speed_unit=ms` 才是 m/s。
原实现没加这个参数，却把值标成 `m/s`，导致风速显示偏大 3.6 倍。

---

## 3. Open-Meteo Geocoding — ✅

```
GET https://geocoding-api.open-meteo.com/v1/search?name=成都&count=6&language=zh&format=json
```

中文直接命中，返回 `admin1`（省/州）与 `country` 可供区分歧义。实测「成都」返回四川成都、
江西吉安（同名）、四川另一个同名点 —— 下拉里必须显示省份，否则用户分不清。

---

## 4. WAQI (aqicn.org) — ⚠️ 可用但需自备 token

### 4.1 demo token 是假的

```
GET https://api.waqi.info/feed/{city}/?token=demo
```

对 `shanghai`、`beijing`、`chengdu`、`guangzhou`、`london` 五个城市分别请求，**全部返回同一个响应**：

```json
{"status":"ok","data":{"aqi":65,"idx":1437,
 "attributions":[{"name":"Shanghai Environment Monitoring Center(上海市环境监测中心)"}]}}
```

`idx: 1437` 是上海站。demo token 只挂了上海一个站的缓存，**不能用于多城市演示**。
本站因此不内置任何 token。

### 4.2 按坐标取最近站

`/feed/geo:{lat};{lon}/` 比 `/feed/{city}/` 好：避免同名城市，且无需自己维护 city slug 表。

### 4.3 结构限制：给的是分指数不是浓度

`iaqi.{pm25,pm10,o3,no2,so2,co}.v` 是 **AQI 分指数**。要跟 CAMS 模型浓度比，必须按 EPA 分段表逆推：

```js
const EPA_PM25 = [[0,0],[12,50],[35.4,100],[55.4,150],[150.4,200],[250.4,300],[500.4,500]];
```

逆推引入两个误差源：AQI 已被取整（±0.5 档），且 EPA 断点与 HJ 断点不同。
所以页面上「模型 vs 地面站」只能看量级，不能当精确比值 —— 这句话在界面上必须写出来。

---

## 5. OpenAQ v3 — ❌ 无 key 不可用

```
GET https://api.openaq.org/v3/locations?coordinates=31.23,121.47&radius=25000&limit=3
→ HTTP 401 {"message":"Unauthorized. A valid API key must be provided in the X-API-Key header."}
```

## 6. 花粉 — ❌ 中国区无数据

`alder_pollen / birch_pollen / grass_pollen / mugwort_pollen / olive_pollen / ragweed_pollen`
单位声明存在（grains/m³），但中国区六个字段**全为 null**，因为花粉只覆盖 CAMS Europe 区域。

## 7. CNEMC 国控站 — ❌ 无 CORS

全国城市空气质量实时发布平台（`106.37.208.233:20035`）与各省平台无 CORS 头、无 JSON API 承诺。
浏览器直连会被同源策略拦截，正确做法是服务端代理 —— 本站刻意不做后端，故放弃。
替代路径：WAQI 已聚合国控站数据。

---

## 8. 复测命令

```bash
# 主源（含时区与 unixtime）
curl -s "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=39.9&longitude=116.4&current=pm2_5,us_aqi,european_aqi&timezone=auto&timeformat=unixtime"

# CORS 头
curl -sI "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=39.9&longitude=116.4&current=pm2_5" \
  -H "Origin: https://example.com" | grep -i access-control

# 多坐标批量返回数组
curl -s "https://air-quality-api.open-meteo.com/v1/air-quality?latitude=39.9,31.23&longitude=116.4,121.47&current=pm2_5&timeformat=unixtime"

# demo token 串城市验证（三个城市 idx 相同即为假）
for c in shanghai beijing london; do
  curl -s "https://api.waqi.info/feed/$c/?token=demo" | python -c "import json,sys;d=json.load(sys.stdin)['data'];print('$c',d['idx'])"
done

# 风速单位（默认 km/h）
curl -s "https://api.open-meteo.com/v1/forecast?latitude=39.9&longitude=116.4&current=wind_speed_10m" | head -c 200
```

---

## 9. IP 定位与反向地理编码（三轮新增）

### 9.1 ipwho.is — ✅ 用于选默认城市

```
GET https://ipwho.is/
```

| 项 | 实测 |
|---|---|
| 鉴权 | 无需 key |
| CORS | `access-control-allow-origin: *` |
| 返回 | `city` / `region` / `country` / `latitude` / `longitude` / `timezone` |
| 精度 | 城市级 |

⚠️ **IPv6 出口可能定位到机房城市**。本机实测返回 `Los Angeles`（实际在中国），
原因是出口 IPv6 属于 Akari Networks 的洛杉矶节点。所以 IP 定位只作为**默认值来源**，
不当作事实 —— 界面上明说「已按网络位置定位」，用户搜索会覆盖它。

`ipapi.co` 实测 429 限流，未采用。`get.geojs.io` 可用但字段为字符串，未采用。

### 9.2 BigDataCloud reverse-geocode-client — ✅ 用于坐标转地名

```
GET https://api.bigdatacloud.net/data/reverse-geocode-client
    ?latitude=31.2304&longitude=121.4737&localityLanguage=zh
```

| 项 | 实测 |
|---|---|
| 鉴权 | 无需 key（客户端端点） |
| CORS | `access-control-allow-origin: *` |
| 中文本地化 | 中国大陆返回「上海市」「北京市」；港澳台/海外返回当地语言 |

五个探针实测：

| 坐标 | `city` | `locality` | `principalSubdivision` |
| --- | --- | --- | --- |
| 上海 | 上海市 | 黃浦區 | 上海市 |
| 北京 | 北京市 | 東城區 | 北京市 |
| 香港 | 香港 | 油尖旺區 | （空） |
| 纽约 | 纽约 | 曼哈頓 | 纽约州 |
| 东京 | 東京都 | 杉並區 | 東京都 |

**注意返回的是繁体**（黃浦區、東京都）—— 这是该服务中文语言包的特性，不是 bug。
强行做繁简转换会引入新的错误面（地名转错比显示繁体更糟），故保留原样。
