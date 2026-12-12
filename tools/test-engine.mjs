// AirLens 计算引擎与访问层单元测试
// 运行：node tools/test-engine.mjs
//
// 断言值全部可以从 HJ 633—2026 表 3 手算得到，注释里给出算式。
// 故意不用测试框架：本机无外网，装不了 node_modules，而逻辑只有几个纯函数。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadModule(rel) {
  const src = readFileSync(join(root, rel), "utf8");
  const sandbox = { module: { exports: {} }, console };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: rel });
  return sandbox.module.exports;
}

const E = loadModule("js/engine.js");
const A = loadModule("js/api.js");

let pass = 0, fail = 0;
const failures = [];

function eq(name, got, want, tol = 0) {
  const ok = typeof want === "number" && typeof got === "number"
    ? Math.abs(got - want) <= tol
    : JSON.stringify(got) === JSON.stringify(want);
  if (ok) { pass++; }
  else { fail++; failures.push(`${name}\n    得到 ${JSON.stringify(got)}\n    期望 ${JSON.stringify(want)}`); }
}

function ok(name, cond, detail = "") {
  if (cond) pass++;
  else { fail++; failures.push(`${name}${detail ? "\n    " + detail : ""}`); }
}

/* ---------------------------------------------------------------- 表 3 边界
   IAQI=100 是 2026 版与 2012 版唯一的差异点，也是整张表最该被锁死的两格。 */
eq("PM2.5 60 → IAQI 100（2026 版，旧版为 75）", E.iaqi(60, E.HJ.pm25), 100);
eq("PM2.5 75 → 2026 版已越过 100 档", E.iaqi(75, E.HJ.pm25), Math.ceil(100 + 50 / 55 * 15));
eq("PM10 120 → IAQI 100（2026 版，旧版为 150）", E.iaqi(120, E.HJ.pm10), 100);
eq("PM2.5 0 → 0", E.iaqi(0, E.HJ.pm25), 0);
eq("PM2.5 35 → 50", E.iaqi(35, E.HJ.pm25), 50);
eq("PM2.5 500 → 500（表顶）", E.iaqi(500, E.HJ.pm25), 500);
eq("PM2.5 900 → 封顶 500", E.iaqi(900, E.HJ.pm25), 500);
eq("PM2.5 null → null", E.iaqi(null, E.HJ.pm25), null);
eq("PM2.5 NaN → null", E.iaqi(NaN, E.HJ.pm25), null);

/* 报告 §6 的两组手算，必须逐位一致 */
eq("PM2.5 106 → 142（向上取整）", E.iaqi(106, E.HJ.pm25), 142);
eq("PM2.5 135 → 179（向上取整）", E.iaqi(135, E.HJ.pm25), 179);

/* 向上取整是 4.2.6 的硬要求：任何落在两档之间的值都不许出现小数 */
for (const c of [1, 7.3, 36.5, 61, 100.1, 149.9, 251.2, 499.9]) {
  const v = E.iaqi(c, E.HJ.pm25);
  ok(`PM2.5 ${c} 的 IAQI 为整数`, Number.isInteger(v), String(v));
}

/* SO₂ 1h > 800 时 IAQI 记 200（脚注 b），不是继续插值到 300 */
eq("SO2 800 → 200", E.iaqi(800, E.HJ.so2), 200);
eq("SO2 2000 → 200（脚注 b 封顶）", E.iaqi(2000, E.HJ.so2), 200);

/* CO 单位是 mg/m³，10 mg/m³ = IAQI 100 */
eq("CO 10 → 100", E.iaqi(10, E.HJ.co), 100);

/* O₃ 1h 200 → 100 */
eq("O3 200 → 100", E.iaqi(200, E.HJ.o3), 100);

/* ------------------------------------------------------------ AQI 与首要污染物 */
{
  const r = E.calcCN({ pm25: 106, pm10: 180, o3: 40, no2: 30, so2: 10, co: 0.8 });
  eq("calcCN 取最大值 142", r.aqi, 142);
  eq("首要污染物为 pm25", r.primary, ["pm25"]);
  eq("O3 40 的分指数独立计算（40/160×50=12.5→13）", r.iaqi.o3, 13);
}
{
  /* 关键：缺失的污染物返回 null，且不能被当成 0 参与比较（否则会把 AQI 压低）。 */
  const r = E.calcCN({ pm25: 106, pm10: null, o3: null, no2: null, so2: null, co: null });
  eq("缺失项返回 null", [r.iaqi.pm10, r.iaqi.o3, r.iaqi.co], [null, null, null]);
  eq("缺失项不影响 AQI", r.aqi, 142);
  eq("缺失项不影响首要污染物", r.primary, ["pm25"]);
  eq("valid 统计有效项数", r.valid, 1);
}
{
  /* 全 null：aqi 仍是 0，但 valid === 0。
     调用方必须用 valid 判断，否则会渲染成「0 · 优 · 绿色」——
     把「没有数据」说成「空气极好」，这是本项目最不能犯的错。 */
  const r = E.calcCN({ pm25: null, pm10: null, o3: null, no2: null, so2: null, co: null });
  eq("全 null 时 valid 为 0", r.valid, 0);
  eq("全 null 时 aqi 仍为 0（调用方必须看 valid）", r.aqi, 0);
  eq("全 null 时无首要污染物", r.primary, []);
}
{
  /* 负浓度（上游异常或传感器漂移）不能算出负 IAQI，也不能被当成有效数据推高 AQI */
  const r = E.calcCN({ pm25: -5, pm10: -1, o3: 0, no2: 0, so2: 0, co: 0 });
  eq("负浓度 IAQI 归零", r.iaqi.pm25, 0);
  eq("负浓度不影响 AQI", r.aqi, 0);
}

/* ------------------------------------------------- 浮点误差不得多进一档（4.2.6）
   这些点在数学上恰好是整数 IAQI，但浮点乘法会生出 7.000000000000001 这类尾巴。
   直接 Math.ceil 会多进 1，与标准的「向上进位到整数」相悖。
   实测 5007 个采样点里有 8 个受影响 —— 概率低但确实是错的。 */
eq("PM2.5 4.9 精确 IAQI 7（不是 8）", E.iaqi(4.9, E.HJ.pm25), 7);
eq("PM2.5 9.8 精确 IAQI 14（不是 15）", E.iaqi(9.8, E.HJ.pm25), 14);
eq("PM2.5 16.1 精确 IAQI 23（不是 24）", E.iaqi(16.1, E.HJ.pm25), 23);
eq("PM2.5 128.3 精确 IAQI 169（不是 170）", E.iaqi(128.3, E.HJ.pm25), 169);
eq("PM2.5 135.3 精确 IAQI 179（不是 180）", E.iaqi(135.3, E.HJ.pm25), 179);
ok("ceilIAQI 消掉浮点尾巴但保留真实小数",
  E.ceilIAQI(7.000000000000001) === 7 && E.ceilIAQI(7.2) === 8 && E.ceilIAQI(7.0) === 7);
{
  const r = E.calcCN({ pm25: 10, pm10: 20, o3: 30, no2: 20, so2: 5, co: 0.3 });
  ok("AQI ≤ 50 时无首要污染物", r.primary.length === 0 && r.aqi <= 50);
}
{
  // 两项并列最大且 > 50：都应记为首要污染物（4.3.1）
  const pm = E.iaqi(60, E.HJ.pm25);
  const pm10 = E.iaqi(120, E.HJ.pm10);
  eq("构造并列：PM2.5 60 与 PM10 120 同为 100", [pm, pm10], [100, 100]);
  const r = E.calcCN({ pm25: 60, pm10: 120, o3: null, no2: null, so2: null, co: null });
  eq("并列时两者都记为首要污染物", r.primary.sort(), ["pm10", "pm25"]);
  eq("并列时 AQI 仍为 100", r.aqi, 100);
}

/* ----------------------------------------------------------- 上游字段归一化 */
{
  const raw = E.toRaw({
    pm2_5: 92.2, pm10: 98.3, ozone: 3, nitrogen_dioxide: 55,
    sulphur_dioxide: 7, carbon_monoxide: 1320
  });
  eq("CO μg/m³ → mg/m³", raw.co, 1.32, 1e-9);
  eq("pm2_5 → pm25（字段名最容易写错的地方）", raw.pm25, 92.2);
  eq("carbon_monoxide 缺失 → null", E.toRaw({}).co, null);
  eq("current 缺失 → null", E.toRaw(null), null);
}

/* --------------------------------------------------------------- 色带指针 */
eq("scalePos 0 → 0", E.scalePos(0), 0);
eq("scalePos 50 → 16.667", E.scalePos(50), 100 / 6, 1e-9);
eq("scalePos 500 → 100", E.scalePos(500), 100);
eq("scalePos 超出上限仍为 100", E.scalePos(999), 100);
ok("scalePos 单调递增", E.scalePos(40) < E.scalePos(60) && E.scalePos(190) < E.scalePos(210));

/* ------------------------------------------------------------ 地面站逆推 */
eq("EPA 分指数 50 → 12 μg/m³", E.epaInv(50, [[0, 0], [12, 50], [35.4, 100]]), 12, 1e-9);
eq("EPA 分指数 0 → 0", E.epaInv(0, [[0, 0], [12, 50]]), 0);
eq("超出分指数表 → null", E.epaInv(999, [[0, 0], [12, 50], [35.4, 100]]), null);
{
  const st = E.stationRaw({ iaqi: { pm25: { v: 50 } }, idx: 1437, city: { name: "上海" }, time: { s: "2026-12-12 15:00:00" } });
  eq("stationRaw 逆推 pm25", st.pm25, 12, 1e-9);
  eq("stationRaw 保留站名", st.station, "上海");
  eq("stationRaw 缺 iaqi → null", E.stationRaw({}), null);
  eq("stationRaw 缺 pm25 分指数 → null", E.stationRaw({ iaqi: { pm10: { v: 40 } } }), null);
}
{
  /* WAQI 用 -1 表示「无数据」，不是省略字段。不挡掉会逆推出负浓度。 */
  eq("WAQI 分指数 -1 → null", E.stationRaw({ iaqi: { pm25: { v: -1 } } }), null);
  eq("WAQI 分指数为 0 是有效值（清洁站）", E.stationRaw({ iaqi: { pm25: { v: 0 } } }).pm25, 0);
  eq("WAQI 分指数 501 超出 EPA 表 → null", E.stationRaw({ iaqi: { pm25: { v: 501 } } }), null);
}

/* ------------------------------------------------------------ 等级划分 */
eq("levelOf 50 → 优", E.levelOf(50).name, "优");
eq("levelOf 51 → 良", E.levelOf(51).name, "良");
eq("levelOf 150 → 轻度污染", E.levelOf(150).name, "轻度污染");
eq("levelOf 151 → 中度污染", E.levelOf(151).name, "中度污染");
eq("levelOf 301 → 严重污染", E.levelOf(301).name, "严重污染");
eq("levelOf null 不崩溃", E.levelOf(null).name, "优");

/* 欧洲 EAQI 是 0–100 分六段，每段 20 —— 不能套用中国 0–500 的分段。
   原站正是套用了中国分段，导致 EAQI 61 显示成「良」。 */
eq("eaLevelOf 20 → 优", E.euLevelOf(20).name, "优");
eq("eaLevelOf 21 → 良", E.euLevelOf(21).name, "良");
eq("eaLevelOf 41 → 轻度污染（0–20/20–40/40–60/…）", E.euLevelOf(41).name, "轻度污染");
eq("eaLevelOf 61 → 中度污染（中国分段会误判为良）", E.euLevelOf(61).name, "中度污染");
eq("eaLevelOf 100 → 重度污染", E.euLevelOf(100).name, "重度污染");
eq("eaLevelOf 101 → 严重污染", E.euLevelOf(101).name, "严重污染");
eq("eaLevelOf 61 与 levelOf 61 结果不同（证明两套表真的分开）",
  E.euLevelOf(61).name !== E.levelOf(61).name, true);
eq("euScalePos 120 → 100", E.euScalePos(120), 100);
eq("euScalePos 60 → 50", E.euScalePos(60), 50);
ok("ACTION_LEVELS 四套标准都有配置",
  ["cn", "us", "eu", "raw"].every((k) => E.ACTION_LEVELS[k] && E.ACTION_LEVELS[k].ticks.length >= 6));
eq("EU 色带 7 个刻度（0 到 120）", E.ACTION_LEVELS.eu.ticks, [0, 20, 40, 60, 80, 100, 120]);
eq("CN 色带 7 个刻度（0 到 500）", E.ACTION_LEVELS.cn.ticks, [0, 50, 100, 150, 200, 300, 500]);

/* ----------------------------------------------------------- 访问层 URL 构造
   这些断言的作用是防止以后有人悄悄加一个第三方域，破坏「无统计、无 CDN」的承诺。 */
{
  const allow = new Set(["air-quality-api.open-meteo.com", "api.open-meteo.com",
    "geocoding-api.open-meteo.com", "api.waqi.info"]);
  const urls = [
    A.aqUrl(39.9, 116.4), A.wxUrl(39.9, 116.4), A.geoUrl("成都"), A.waqiUrl(39.9, 116.4, "tok")
  ];
  for (const u of urls) {
    const host = new URL(u).host;
    ok(`只访问白名单域：${host}`, allow.has(host), u);
  }
  ok("aqUrl 使用 unixtime（时区正确性的前提）", A.aqUrl(1, 2).includes("timeformat=unixtime"));
  ok("aqUrl 带 past_days=1", A.aqUrl(1, 2).includes("past_days=1"));
  ok("wxUrl 风速单位为 m/s", A.wxUrl(1, 2).includes("wind_speed_unit=ms"));
  ok("geoUrl 对中文做编码", A.geoUrl("成都").includes(encodeURIComponent("成都")));
  ok("waqiUrl 用 geo: 前缀避免重名城市", A.waqiUrl(39.9, 116.4, "t").includes("/feed/geo:39.9;116.4/"));
  ok("waqiUrl 对 token 做编码", A.waqiUrl(1, 2, "a b&c").includes("token=a%20b%26c"));
}

/* --------------------------------------------------------- 搜索排序与折叠
   上游对「上海」会返回 6 条同名结果，其中 5 条是人口数据缺失的小村庄。
   直接列出来等于让用户自己猜 —— 这里锁死排序与折叠行为。 */
{
  const raw = [
    { name: "上海", admin1: "上海市", country: "中国", population: 24874500, latitude: 31.2222 },
    { name: "上海", admin1: "浙江", country: "中国", population: null, latitude: 29.3296 },
    { name: "上海", admin1: "云南", country: "中国", population: null, latitude: 27.0741 },
    { name: "上海", admin1: "云南", country: "中国", population: null, latitude: 26.5058 },
    { name: "上海", admin1: "云南", country: "中国", population: null, latitude: 26.0577 },
    { name: "上海", admin1: "四川", country: "中国", population: null, latitude: 27.5656 }
  ];
  const r = A.rankPlaces(raw, "上海");
  eq("首条是人口最多的上海直辖市", r.primary[0].admin1, "上海市");
  eq("首条人口 2487 万", r.primary[0].population, 24874500);
  eq("5 个同名小村被折叠", r.extra.length, 5);
  eq("主列表只剩 1 条", r.primary.length, 1);
  ok("折叠项仍然可取用（不丢信息）",
    r.extra.every((x) => typeof x.latitude === "number"));
}
{
  /* 人口相近时不应折叠（避免误伤真正同级的候选城市） */
  const raw = [
    { name: "Springfield", admin1: "Illinois", country: "USA", population: 114394 },
    { name: "Springfield", admin1: "Missouri", country: "USA", population: 169176 }
  ];
  const r = A.rankPlaces(raw, "Springfield");
  eq("人口相近时两条都保留", r.primary.length, 2);
  eq("人口多的排前面", r.primary[0].admin1, "Missouri");
  eq("无折叠项", r.extra.length, 0);
}
{
  /* 首条人口不足 50 万时不折叠：说明这是个小地方，同名项都可能同量级 */
  const raw = [
    { name: "小村", admin1: "A", population: 300 },
    { name: "小村", admin1: "B", population: null }
  ];
  const r = A.rankPlaces(raw, "小村");
  eq("小地方不折叠", r.primary.length, 2);
}
{
  /* 人口绝对优先于名称匹配。
     这条曾经排错过：搜 "Chengdu" 时「Chengdu · 江西」（精确匹配、人口 null）
     压过了「成都 · 四川 · 2093 万人」，用户被带到江西。
     一个 2000 万人的城市不该因为拼写差异排在几十户的村子后面。 */
  const raw = [
    { name: "成都", admin1: "四川", country: "中国", population: 20937757 },
    { name: "Chengdu", admin1: "江西", country: "中国", population: null },
    { name: "成都", admin1: "江西", country: "中国", population: null },
    { name: "成都", admin1: "四川", country: "中国", population: null },
    { name: "Chengdun", admin1: "湖北", country: "中国", population: null }
  ];
  const r = A.rankPlaces(raw, "Chengdu");
  eq("搜 Chengdu 首选成都而不是江西同名村", r.primary[0].admin1, "四川");
  eq("首选名称规范为中文「成都」", r.primary[0].name, "成都");
}
{
  /* 人口相同时才看名称精确匹配 */
  const raw = [
    { name: "Spring", admin1: "B", population: 100000 },
    { name: "Springfield", admin1: "A", population: 100000 }
  ];
  eq("人口相同时名称精确匹配优先", A.rankPlaces(raw, "Springfield").primary[0].name, "Springfield");
}
{
  const raw = [
    { name: "上海", admin1: "云南", population: null },
    { name: "上海", admin1: "上海市", population: 24874500 }
  ];
  eq("人口大的放前面", A.rankPlaces(raw, "上海").primary[0].admin1, "上海市");
}

/* ----------------------------------------------------- WAQI demo 地理围栏
   demo token 对所有坐标都返回上海站，所以只在上海附近才允许使用。
   越界必须有明确分界，否则会出现「包头显示上海数据」这种造假。 */
{
  ok("上海中心在 demo 范围内", A.inDemoBox(31.2222, 121.4581));
  ok("上海浦东在范围内", A.inDemoBox(31.22, 121.54));
  ok("北京不在范围内", !A.inDemoBox(39.9, 116.4));
  ok("苏州（约 85km）不在范围内", !A.inDemoBox(31.30, 120.58));
  ok("东京不在范围内", !A.inDemoBox(35.68, 139.65));
}

/* ----------------------------------------------------- 定位相关 URL 构造 */
{
  ok("IP 定位走 ipwho.is", A.HOSTS.IP.includes("ipwho.is"));
  ok("反查地名走 OSM Nominatim", A.HOSTS.RGEOC.includes("nominatim.openstreetmap.org"));
  ok("不使用会 302 到未预期域的 bigdatacloud",
    !Object.values(A.HOSTS).some(function (h) { return h.indexOf("bigdatacloud") >= 0; }));
}

/* ------------------------------------------------------------------ 输出 */
if (failures.length) {
  console.error("\n失败项：");
  for (const f of failures) console.error("  ✗ " + f);
}
console.log(`\n${fail} 失败 / ${pass + fail} 项`);
process.exit(fail ? 1 : 0);
