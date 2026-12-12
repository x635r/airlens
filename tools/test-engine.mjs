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
}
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

/* ------------------------------------------------------------------ 输出 */
if (failures.length) {
  console.error("\n失败项：");
  for (const f of failures) console.error("  ✗ " + f);
}
console.log(`\n${fail} 失败 / ${pass + fail} 项`);
process.exit(fail ? 1 : 0);
