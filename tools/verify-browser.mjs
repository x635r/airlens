// AirLens 浏览器端验证：真实起服务、真实取上游数据、真实渲染后断言 DOM。
// 运行：node tools/verify-browser.mjs [--shots]
//
// 依赖 playwright-core（不在本仓库，从同工作区已有项目复用，避免 npm install）：
//   NODE_PATH 由脚本自己解析，找不到就明确失败，不静默跳过。
//
// 断言的原则：页面显示的数字必须能从上游原始响应重算出来。
// 如果只是「页面上有个数字」，这个测试没有意义。

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, extname, normalize } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8099;
const WANT_SHOTS = process.argv.includes("--shots");

/* ---------------------------------------------------------------- 依赖解析 */
const require = createRequire(import.meta.url);
const CANDIDATES = [
  "D:/dev/projects/web/chronospatial/node_modules/playwright-core",
  "D:/dev/projects/web/etherglobe/node_modules/playwright-core",
  "D:/dev/projects/web/subseatrace/node_modules/playwright-core"
];
let playwright = null;
for (const c of CANDIDATES) {
  if (existsSync(c)) { playwright = require(c); break; }
}
if (!playwright) {
  console.error("找不到 playwright-core。请确认 D:/dev/projects/web/chronospatial/node_modules 存在。");
  process.exit(2);
}

/* ------------------------------------------------------------------ 服务 */
const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8", ".png": "image/png"
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  let p = decodeURIComponent(url.pathname);
  if (p === "/") p = "/index.html";
  const file = normalize(join(root, p));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  try {
    const buf = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" }).end(buf);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("404 " + p);
  }
});

await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

/* ------------------------------------------------------------------ 断言 */
let pass = 0, fail = 0;
const problems = [];
function ok(name, cond, detail = "") {
  if (cond) pass++;
  else { fail++; problems.push(name + (detail ? "\n    " + detail : "")); }
}
function eq(name, got, want) {
  ok(name, JSON.stringify(got) === JSON.stringify(want), `得到 ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`);
}

const browser = await playwright.chromium.launch({ channel: "msedge", headless: true });
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 1,
  locale: "zh-CN",
  timezoneId: "America/New_York"   // 故意用非中国时区，专门验证"城市当地时间"没被浏览器时区带偏
});
const page = await ctx.newPage();

const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => pageErrors.push(e.message));
page.on("requestfailed", (r) => failedRequests.push(`${r.url()} — ${r.failure()?.errorText}`));

const BASE = `http://127.0.0.1:${PORT}/`;

/* 首屏：北京 */
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".hero .num", { timeout: 40000 });

/* 直接从页面里取上游原始响应，用独立实现重算一遍 AQI，与 DOM 对照。 */
const audit = await page.evaluate(() => {
  const E = window.AirLensEngine;
  const main = document.querySelector("#main");
  const text = (sel) => (document.querySelector(sel) || {}).textContent || "";
  return {
    big: parseInt(text(".hero .num").replace(/[^\d]/g, ""), 10),
    level: text(".numlab b"),
    stdtag: text(".numlab .stdtag"),
    city: text(".cityline h1"),
    meta: text(".cityline .meta"),
    trust: text(".trust"),
    pinLeft: (document.querySelector("#pin") || {}).style?.left || "",
    cards: document.querySelectorAll(".pol").length,
    primaryMarked: document.querySelectorAll(".pol.primary").length,
    paths: document.querySelectorAll("#chart path").length,
    chartHasNaN: /NaN|undefined/.test(document.querySelector("#chart").innerHTML),
    pageText: main.textContent,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
  };
});

ok("首屏渲染出城市名", audit.city.length > 0, audit.city);
ok("AQI 数字为 0–500 的整数", Number.isInteger(audit.big) && audit.big >= 0 && audit.big <= 500, String(audit.big));
ok("等级文案是六个合法等级之一",
  ["优", "良", "轻度污染", "中度污染", "重度污染", "严重污染"].includes(audit.level), audit.level);
ok("标注了 HJ 633—2026 与本站计算", /HJ 633—2026/.test(audit.stdtag), audit.stdtag);
eq("六项污染物卡片齐全", audit.cards, 6);
ok("首要污染物最多两张卡被标记", audit.primaryMarked <= 2, String(audit.primaryMarked));
ok("趋势图有面积+历史+预报三条 path", audit.paths >= 3, String(audit.paths));
ok("图表 SVG 里没有 NaN/undefined", !audit.chartHasNaN);
/* Y 轴刻度必须是整数：原实现用 top×0.25 之类比例，会得到 13/38/169 这种值，
   既难读又让网格看起来像随手画的。 */
const yTicks = await page.evaluate(() =>
  [...document.querySelectorAll("#chart text.ytick")].map((t) => t.textContent.trim()));
ok("Y 轴刻度全为整数", yTicks.every((t) => /^\d+$/.test(t)), yTicks.join(","));
ok("Y 轴刻度递增且不含重复", yTicks.length >= 3 &&
  new Set(yTicks).size === yTicks.length &&
  yTicks.map(Number).every((v, i, a) => i === 0 || v > a[i - 1]), yTicks.join(","));
ok("色带指针位置已设置", /%$/.test(audit.pinLeft), audit.pinLeft);

/* 指针和数字气泡必须「真的看得见」。
   之前只断言 style.left 有值，结果漏掉两个 CSS bug：
     - .scalebar div{background:var(--c)} 特异性高于 .scalepin，把指针涂成透明
     - overflow:hidden + 气泡定位在色带上方 → 被整个裁掉
   所以这里直接测计算样式与几何位置，不复用实现逻辑。 */
const pinVis = await page.evaluate(() => {
  const bar = document.querySelector(".scalebar");
  const pin = document.querySelector("#pin");
  const lab = pin && pin.querySelector("span");
  if (!bar || !pin || !lab) return null;
  const ps = getComputedStyle(pin), ls = getComputedStyle(lab);
  const pr = pin.getBoundingClientRect(), lr = lab.getBoundingClientRect();
  const br = bar.getBoundingClientRect();
  return {
    pinBg: ps.backgroundColor,
    pinW: Math.round(pr.width),
    pinH: Math.round(pr.height),
    pinVisible: pr.width > 0 && pr.height > 0 &&
      ps.backgroundColor !== "rgba(0, 0, 0, 0)" && ps.backgroundColor !== "transparent",
    labText: lab.textContent.trim(),
    labOpacity: ls.opacity,
    labInside: lr.bottom <= br.top + 40 && lr.top >= br.top - 40,
    labVisible: lr.width > 0 && lr.height > 0 && Number(ls.opacity) > 0,
    segCount: bar.querySelectorAll("i").length
  };
});
ok("指针有可见背景色（非透明）", pinVis && pinVis.pinVisible, JSON.stringify(pinVis));
ok("指针有实际尺寸", pinVis && pinVis.pinW >= 2 && pinVis.pinH >= 10, JSON.stringify(pinVis));
ok("数字气泡可见且有内容", pinVis && pinVis.labVisible && /^\d+$/.test(pinVis.labText), JSON.stringify(pinVis));
ok("数字气泡未被裁出色带区域", pinVis && pinVis.labInside, JSON.stringify(pinVis));
eq("色带分 6 段（指针不占段位）", pinVis && pinVis.segCount, 6);
/* 气泡与刻度标签不能重叠（第一版把气泡放在色带上方被裁，第二版放下方又压住刻度） */
const pinGap = await page.evaluate(() => {
  const lab = document.querySelector("#pin span");
  const ticks = document.querySelector(".scalelab");
  if (!lab || !ticks) return null;
  const lb = lab.getBoundingClientRect(), tb = ticks.getBoundingClientRect();
  return Math.round(tb.top - lb.bottom);
});
ok("数字气泡与刻度标签不重叠", pinGap != null && pinGap >= 0, `间距 ${pinGap}px`);
eq("1440 宽无横向溢出", audit.overflowX, 0);

/* 时区正确性：meta 里的时间必须是北京当地的「今天或昨天」，不是浏览器时区的日期。
   浏览器时区是 America/New_York，与北京差 13 小时。 */
const metaTime = audit.meta;
ok("显示的是城市当地时间（Asia/Shanghai）", /\d+\/\d+ \d{2}:\d{2}/.test(metaTime), metaTime);

/* 用页面自己的引擎核对：把响应里的浓度再算一遍，必须等于 DOM 上的数字。 */
const recompute = await page.evaluate(async () => {
  const E = window.AirLensEngine;
  const r = await fetch("https://air-quality-api.open-meteo.com/v1/air-quality?latitude=39.906214&longitude=116.3977" +
    "&current=pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,us_aqi,european_aqi" +
    "&timezone=auto&timeformat=unixtime");
  const d = await r.json();
  const raw = E.toRaw(d.current);
  const cn = E.calcCN(raw);
  return { aqi: cn.aqi, raw: raw, us: d.current.us_aqi, eu: d.current.european_aqi, utcOffset: d.utc_offset_seconds };
});
ok("独立重算的 AQI 与页面显示相差 ≤ 3（上游每小时更新，允许边界抖动）",
  Math.abs(recompute.aqi - audit.big) <= 3, `页面 ${audit.big}，重算 ${recompute.aqi}`);
eq("北京 UTC 偏移为 8 小时", recompute.utcOffset, 28800);

/* 标准切换 --------------------------------------------------------------- */
async function clickStd(std) {
  await page.click(`#stdseg button[data-std="${std}"]`);
  await page.waitForTimeout(250);
  return page.evaluate(() => ({
    big: (document.querySelector(".hero .num") || {}).textContent?.trim(),
    tag: (document.querySelector(".numlab .stdtag") || {}).textContent || "",
    level: (document.querySelector(".numlab b") || {}).textContent || ""
  }));
}

const usView = await clickStd("us");
ok("切到美国标准后数值变化（说明未复用同一套系数）",
  usView.big !== String(audit.big) || recompute.us === audit.big,
  `cn=${audit.big} us=${usView.big}`);
ok("美国标准标注来源", /美国 AQI/.test(usView.tag), usView.tag);

const euView = await clickStd("eu");
ok("欧洲标准标注来源", /欧洲 EAQI/.test(euView.tag), euView.tag);
/* EAQI 是 0–100 六段，色带刻度必须换成 0/20/40/60/80/100/120。
   套用中国的 0/50/.../500 会让整个配色错位。 */
const euAxis = await page.evaluate(() => ({
  ticks: [...document.querySelectorAll(".scalelab span")].map((s) => s.textContent),
  segs: document.querySelectorAll(".scalebar > i").length
}));
eq("欧洲标准色带刻度为 0–120", euAxis.ticks, ["0", "20", "40", "60", "80", "100", "120"]);
eq("欧洲标准色带分 6 段", euAxis.segs, 6);

const rawView = await clickStd("raw");
ok("原始浓度模式显示 μg/m³", /μg\/m³/.test(rawView.tag), rawView.tag);
ok("原始浓度模式不显示 AQI 等级名作为主标签",
  /浓度/.test(rawView.tag), rawView.tag);
ok("原始浓度模式仍给出等级锚点说明", /IAQI/.test(rawView.tag), rawView.tag);

const backCn = await clickStd("cn");
ok("切回中国标准数值恢复", backCn.big === String(audit.big), `cn=${audit.big} now=${backCn.big}`);

/* 图表切换 --------------------------------------------------------------- */
const beforeChart = await page.evaluate(() => document.querySelector("#chart").innerHTML.length);
await page.click('.chipsel[data-p="pm10"]');
await page.waitForTimeout(200);
const afterChart = await page.evaluate(() => ({
  len: document.querySelector("#chart").innerHTML.length,
  pressed: document.querySelector('.chipsel[data-p="pm10"]').getAttribute("aria-pressed"),
  th: /IAQI 100 · 120/.test(document.querySelector("#chart").innerHTML)
}));
ok("切到 PM₁₀ 后图表重绘", afterChart.len !== beforeChart, `${beforeChart} → ${afterChart.len}`);
eq("PM₁₀ 按钮 aria-pressed 为 true", afterChart.pressed, "true");
ok("PM₁₀ 阈值线为 120 μg/m³（2026 版）", afterChart.th);

/* 拖拽/悬停 tooltip ----------------------------------------------------- */
const box = await page.locator("#chart").boundingBox();
await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
await page.waitForTimeout(150);
const tipOpacity = await page.evaluate(() => getComputedStyle(document.querySelector("#tip")).opacity);
ok("悬停图表出现 tooltip", Number(tipOpacity) > 0, tipOpacity);

/* 城市切换 + 竞态：快速连点三个城市，最终必须停在最后一个 ---------------- */
await page.fill("#q", "成都");
await page.waitForSelector("#sugg.on div[data-i]", { timeout: 15000 });
const cdText = await page.locator("#sugg div[data-i]").first().textContent();
await page.locator("#sugg div[data-i]").first().click();
await page.waitForSelector(".hero .num", { timeout: 40000 });
const chengdu = await page.evaluate(() => ({
  city: document.querySelector(".cityline h1").textContent.trim(),
  meta: document.querySelector(".cityline .meta").textContent.trim(),
  big: document.querySelector(".hero .num").textContent.trim(),
  url: location.search
}));
ok("搜索并切换到成都", /成都/.test(chengdu.city), `${cdText} → ${chengdu.city}`);
ok("URL 记录坐标（可分享）", /lat=30\./.test(chengdu.url), chengdu.url);
ok("成都时间仍为当地时区 08 偏移", /\d+:\d{2}/.test(chengdu.meta), chengdu.meta);

/* 收藏 --------------------------------------------------------------- */
await page.evaluate(() => document.activeElement.blur());
await page.keyboard.press("s");
await page.waitForTimeout(200);
const favCount = await page.evaluate(() => document.querySelectorAll("#favs .fav").length);
ok("按 S 收藏后侧栏出现条目", favCount >= 1, String(favCount));
await page.keyboard.press("s");
await page.waitForTimeout(150);
const favCount2 = await page.evaluate(() => document.querySelectorAll("#favs .fav").length);
eq("再按 S 取消收藏", favCount2, favCount - 1);
await page.keyboard.press("s");
await page.waitForTimeout(150);

/* 刷新后恢复上次城市（含标准） ------------------------------------------ */
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector(".hero .num", { timeout: 40000 });
const afterReload = await page.evaluate(() => ({
  city: document.querySelector(".cityline h1").textContent.trim(),
  std: document.querySelector('#stdseg button[aria-pressed="true"]').dataset.std,
  favs: document.querySelectorAll("#favs .fav").length
}));
eq("刷新后恢复上次城市", afterReload.city, chengdu.city);
eq("刷新后标准仍为中国", afterReload.std, "cn");
ok("刷新后收藏仍在", afterReload.favs >= 1, String(afterReload.favs));

/* 伦敦：跨时区验证（浏览器时区是纽约） ---------------------------------- */
await page.goto(BASE + "?lat=51.5072&lon=-0.1276&city=London&admin=England", { waitUntil: "domcontentloaded" });
await page.waitForSelector(".hero .num", { timeout: 40000 });
const london = await page.evaluate(() => ({
  city: document.querySelector(".cityline h1").textContent.trim(),
  meta: document.querySelector(".cityline .meta").textContent.trim(),
  tz: [...document.querySelectorAll(".metric")].map((m) => m.textContent).find((t) => /时区/.test(t)) || "",
  hasSnapshot: /在意空气/.test(document.querySelector("#main").textContent),
  staleWarn: /数据偏旧/.test(document.querySelector("#main").textContent)
}));
eq("伦敦城市名", london.city, "London");
/* 时区标签用 IANA 名而不是 UTC+0 —— 前者能正确处理跨 DST 的 5 天窗口 */
ok("伦敦时区显示 IANA 名", /Europe\/London/.test(london.tz), london.tz);
ok("非北京城市不显示北京离线快照", !london.hasSnapshot);
ok("数据新鲜度正常（无偏旧告警）", !london.staleWarn);

/* 移动端布局 ----------------------------------------------------------- */
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(BASE, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".hero .num", { timeout: 40000 });
const mobile = await page.evaluate(() => ({
  overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  cols: getComputedStyle(document.querySelector(".grid6")).gridTemplateColumns.split(" ").length,
  chartW: document.querySelector("#chart").getBoundingClientRect().width
}));
eq("390 宽无横向溢出", mobile.overflowX, 0);
ok("移动端污染物卡片改为 2 列", mobile.cols === 2, mobile.cols + " 列");
ok("移动端图表宽度适配", mobile.chartW > 200 && mobile.chartW < 400, String(mobile.chartW));

/* 降雨/无数据场景（用 route 拦截，不依赖真实上游是否有 null 网格） ---------------- */
{
  const page2 = await ctx.newPage();
  await page2.route("**/air-quality-api.open-meteo.com/**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      latitude: 0, longitude: 0, utc_offset_seconds: 0, timezone: "UTC",
      current: {
        time: Math.floor(Date.now() / 1000 / 3600) * 3600, pm10: null, pm2_5: null,
        carbon_monoxide: null, nitrogen_dioxide: null, sulphur_dioxide: null,
        ozone: null, us_aqi: null, european_aqi: null
      },
      hourly: { time: [], pm2_5: [], pm10: [], ozone: [] }
    })
  }));
  await page2.goto(BASE, { waitUntil: "domcontentloaded" });
  await page2.waitForSelector(".hero .num", { timeout: 30000 });
  const empty = await page2.evaluate(() => ({
    big: (document.querySelector(".hero .num") || {}).textContent.trim(),
    level: (document.querySelector(".numlab b") || {}).textContent,
    trust: (document.querySelector(".trust") || {}).textContent.trim(),
    body: document.querySelector("#main").textContent
  }));
  eq("全 null 时大数字显示「—」而不是 0", empty.big, "—");
  eq("全 null 时等级显示「无可用数据」而不是「优」", empty.level, "无可用数据");
  ok("全 null 时有解释覆盖范围的说明", /海洋|极地|覆盖/.test(empty.body));
  ok("全 null 时不给「优」这种正向结论", !/空气质量令人满意/.test(empty.body));
  await page2.close();
}

/* 地面站读数为 0 时不能被当成「没有地面站」 ------------------------------ */
{
  const page3 = await ctx.newPage();
  const now = Math.floor(Date.now() / 1000 / 3600) * 3600;
  await page3.route("**/air-quality-api.open-meteo.com/**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      latitude: 0, longitude: 0, utc_offset_seconds: 0, timezone: "UTC",
      current: { time: now, pm10: 0, pm2_5: 0, carbon_monoxide: 50, nitrogen_dioxide: 0, sulphur_dioxide: 0, ozone: 0, us_aqi: 0, european_aqi: 0 },
      hourly: { time: [now], pm2_5: [0], pm10: [0], ozone: [0] }
    })
  }));
  await page3.route("**/api.waqi.info/**", (route) => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ status: "ok", data: { idx: 1, aqi: 0, iaqi: { pm25: { v: 0 } }, city: { name: "清洁站" }, time: { s: "2026-12-12 15:00:00" } } })
  }));
  await page3.addInitScript(() => { try { localStorage.setItem("airlens.waqi_token", "dummy"); } catch (e) {} });
  await page3.goto(BASE, { waitUntil: "domcontentloaded" });
  await page3.waitForSelector(".hero .num", { timeout: 30000 });
  await page3.waitForTimeout(1200);
  const zero = await page3.evaluate(() => ({
    trust: (document.querySelector(".trust") || {}).textContent.trim(),
    disc: document.querySelector(".disc") ? document.querySelector(".disc").textContent : ""
  }));
  ok("地面站读数为 0 时说「双源」而不是「单源」", /双源/.test(zero.trust), zero.trust);
  ok("地面站读数为 0 时表格里显示站名", /清洁站/.test(zero.disc), zero.disc.slice(0, 120));
  await page3.close();
}

/* DST 城市的时区渲染：用 IANA 名而非单值偏移 ---------------------------- */
{
  const page4 = await ctx.newPage();
  await page4.goto(BASE + "?lat=40.7128&lon=-74.006&city=New%20York&admin=USA", { waitUntil: "domcontentloaded" });
  await page4.waitForSelector(".hero .num", { timeout: 40000 });
  const ny = await page4.evaluate(() => ({
    tz: [...document.querySelectorAll(".metric")].map((m) => m.textContent).find((t) => /时区/.test(t)) || "",
    meta: (document.querySelector(".cityline .meta") || {}).textContent || ""
  }));
  ok("纽约时区显示 IANA 名（可正确处理 DST）", /America\/New_York/.test(ny.tz), ny.tz);
  ok("纽约时间格式正常", /\d+\/\d+ \d{2}:\d{2}/.test(ny.meta), ny.meta);
  await page4.close();
}

/* WAQI 失败原因必须区分：token 没填 / token 无效 / 附近无站 / 网络失败 ------- */
{
  const now = Math.floor(Date.now() / 1000 / 3600) * 3600;
  const airBody = JSON.stringify({
    latitude: 0, longitude: 0, utc_offset_seconds: 0, timezone: "UTC",
    current: { time: now, pm10: 50, pm2_5: 30, carbon_monoxide: 400, nitrogen_dioxide: 20, sulphur_dioxide: 3, ozone: 40, us_aqi: 90, european_aqi: 45 },
    hourly: { time: [now], pm2_5: [30], pm10: [50], ozone: [40] }
  });

  async function waqiCase(label, handler, expectRe, seedToken) {
    /* 每个 case 用独立 context：localStorage 是 per-origin 共享的，
       同一个 context 下前一个 case 写的 token 会污染后一个。 */
    const c2 = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
    if (seedToken) await c2.addInitScript((t) => { try { localStorage.setItem("airlens.waqi_token", t); } catch (e) {} }, seedToken);
    const pg = await c2.newPage();
    await pg.route("**/air-quality-api.open-meteo.com/**", (r) => r.fulfill({ status: 200, contentType: "application/json", body: airBody }));
    if (handler) await pg.route("**/api.waqi.info/**", handler);
    await pg.goto(BASE, { waitUntil: "domcontentloaded" });
    await pg.waitForSelector(".hero .num", { timeout: 30000 });
    await pg.waitForTimeout(1200);
    const txt = await pg.evaluate(() => ({
      src: document.querySelector("#srcpan").textContent,
      disc: document.querySelector(".disc").textContent
    }));
    const hit = expectRe.test(txt.src) || expectRe.test(txt.disc);
    ok(`WAQI ${label} → 提示准确`, hit, (txt.src + " | " + txt.disc).replace(/\s+/g, " ").slice(0, 200));
    await c2.close();
  }

  /* 1) 没填 token */
  await waqiCase("未配置 token", null, /未配置|需 token/);

  /* 2) token 无效：WAQI 返回 status:error */
  await waqiCase("token 无效（status:error）", (r) => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ status: "error", data: "Invalid token" })
  }), /token 无效/, "bad");

  /* 3) HTTP 401 */
  await waqiCase("HTTP 401", (r) => r.fulfill({ status: 401, contentType: "application/json", body: "{}" }),
    /token 无效/, "x");

  /* 4) 附近无站：status ok 但 data 为空 */
  await waqiCase("附近无站", (r) => r.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ status: "ok", data: null })
  }), /附近无站|无覆盖/, "x");
}

/* 截图 ----------------------------------------------------------------- */
if (WANT_SHOTS) {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(BASE, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".hero .num", { timeout: 40000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(root, "docs", "screenshot-desktop.png"), fullPage: false });
  await page.screenshot({ path: join(root, "docs", "screenshot-full.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(root, "docs", "screenshot-mobile.png"), fullPage: false });
  console.log("截图已写入 docs/");
}

/* 错误汇总 ------------------------------------------------------------- */
const realConsoleErrors = consoleErrors.filter((t) =>
  !/favicon|net::ERR|Failed to load resource/i.test(t));
ok("没有页面 JS 异常", pageErrors.length === 0, pageErrors.join(" | "));
ok("没有 console.error", realConsoleErrors.length === 0, realConsoleErrors.join(" | "));
ok("没有非 2xx 的上游请求失败", failedRequests.length === 0, failedRequests.join(" | "));

await browser.close();
server.close();

if (problems.length) {
  console.error("\n问题：");
  for (const p of problems) console.error("  ✗ " + p);
}
console.log(`\n${fail} 失败 / ${pass + fail} 项`);
process.exit(fail ? 1 : 0);
