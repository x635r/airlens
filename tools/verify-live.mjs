// 线上站点验证：对着已部署的 URL 跑一遍真实取数 + CSP 合规检查。
// 运行：node tools/verify-live.mjs [url]
//
// 为什么需要这个脚本：本地验证时没有 CSP，而部署后 CSP 会真的拦截请求。
// 「本地全绿」不等于「线上能用」—— 这个脚本就是为了补上这个缺口。

import { createRequire } from "node:module";
import { existsSync } from "node:fs";

const require = createRequire(import.meta.url);
const CANDIDATES = [
  "D:/dev/projects/web/chronospatial/node_modules/playwright-core",
  "D:/dev/projects/web/etherglobe/node_modules/playwright-core"
];
let playwright = null;
for (const c of CANDIDATES) if (existsSync(c)) { playwright = require(c); break; }
if (!playwright) {
  console.error("找不到 playwright-core。");
  process.exit(2);
}

const URL_UNDER_TEST = process.argv[2] || "https://airlens-3kv.pages.dev/";

let pass = 0, fail = 0;
const problems = [];
const ok = (name, cond, detail = "") => { if (cond) pass++; else { fail++; problems.push(name + (detail ? "\n    " + detail : "")); } };

const browser = await playwright.chromium.launch({ channel: "msedge", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
const page = await ctx.newPage();

const cspViolations = [];
const pageErrors = [];
const consoleErrors = [];
page.on("console", (m) => {
  const t = m.text();
  if (m.type() === "error") {
    if (/Content Security Policy/i.test(t)) cspViolations.push(t);
    else consoleErrors.push(t);
  }
});
page.on("pageerror", (e) => pageErrors.push(e.message));

await page.goto(URL_UNDER_TEST, { waitUntil: "domcontentloaded", timeout: 45000 });
await page.waitForSelector(".hero .num", { timeout: 45000 });
await page.waitForTimeout(1500);

const r = await page.evaluate(() => {
  const txt = (s) => (document.querySelector(s) || {}).textContent || "";
  return {
    big: parseInt(txt(".hero .num").replace(/[^\d]/g, ""), 10),
    level: txt(".numlab b"),
    city: txt(".cityline h1"),
    trust: txt(".trust"),
    cards: document.querySelectorAll(".pol").length,
    paths: document.querySelectorAll("#chart path").length,
    chartOk: !/NaN|undefined/.test(document.querySelector("#chart").innerHTML),
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    hasAbout: !!document.querySelector("#about"),
    aboutMentions: /HJ 633—2026/.test(document.querySelector("#about")?.textContent || ""),
    brandOk: document.title.includes("AirLens")
  };
});

ok("页面标题正确", r.brandOk);
ok("渲染出城市与 AQI", r.city.length > 0 && Number.isInteger(r.big), `${r.city} / ${r.big}`);
ok("等级文案合法", ["优", "良", "轻度污染", "中度污染", "重度污染", "严重污染"].includes(r.level), r.level);
ok("六项污染物齐全", r.cards === 6, String(r.cards));
ok("趋势图三条 path 已绘制", r.paths >= 3, String(r.paths));
ok("图表无 NaN", r.chartOk);
ok("方法与局限章节存在", r.hasAbout && r.aboutMentions);
ok("无横向溢出", r.overflowX === 0, String(r.overflowX));

/* 色带指针必须「真的看得见」—— 这是本地二轮审计发现的 P0，
   线上同样要验，因为 CSS 如果在部署时被压缩/改写，特异性问题可能复现。 */
const pinVis = await page.evaluate(() => {
  const pin = document.querySelector("#pin");
  const lab = pin && pin.querySelector("span");
  if (!pin || !lab) return null;
  const ps = getComputedStyle(pin);
  const pr = pin.getBoundingClientRect(), lr = lab.getBoundingClientRect();
  const ticks = document.querySelector(".scalelab");
  const tb = ticks ? ticks.getBoundingClientRect() : null;
  return {
    bg: ps.backgroundColor,
    w: Math.round(pr.width), h: Math.round(pr.height),
    lab: lab.textContent.trim(),
    labOk: lr.width > 0 && lr.height > 0,
    gap: tb ? Math.round(tb.top - lr.bottom) : null,
    segs: document.querySelectorAll(".scalebar > i").length
  };
});
ok("线上指针有可见背景", pinVis && pinVis.bg !== "rgba(0, 0, 0, 0)", JSON.stringify(pinVis));
ok("线上指针有尺寸", pinVis && pinVis.w >= 2 && pinVis.h >= 10, JSON.stringify(pinVis));
ok("线上数字气泡可见", pinVis && pinVis.labOk && /^\d+$/.test(pinVis.lab), JSON.stringify(pinVis));
ok("线上气泡不与刻度重叠", pinVis && pinVis.gap != null && pinVis.gap >= 0, JSON.stringify(pinVis));
ok("线上色带 6 段", pinVis && pinVis.segs === 6, JSON.stringify(pinVis));

/* CSP 关键项：这三条如果被拦，说明 connect-src 写错了一个字 */
ok("无 CSP 违规", cspViolations.length === 0, cspViolations.join(" | "));
ok("无页面 JS 异常", pageErrors.length === 0, pageErrors.join(" | "));
const realConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource/i.test(t));
ok("无 console.error", realConsole.length === 0, realConsole.join(" | "));

/* 搜索是一次跨域请求，CSP 最容易在这里暴露问题 */
await page.fill("#q", "上海");
await page.waitForSelector("#sugg.on div[data-i]", { timeout: 20000 });
const suggCount = await page.evaluate(() => document.querySelectorAll("#sugg div[data-i]").length);
ok("CSP 下城市搜索可用", suggCount > 0, String(suggCount));
await page.locator("#sugg div[data-i]").first().click();
await page.waitForSelector(".hero .num", { timeout: 45000 });
await page.waitForTimeout(800);
const after = await page.evaluate(() => ({
  city: document.querySelector(".cityline h1").textContent.trim(),
  big: parseInt(document.querySelector(".hero .num").textContent.replace(/[^\d]/g, ""), 10)
}));
ok("切换城市后仍能取数（CSP 未拦 air-quality 域）",
  /上海/.test(after.city) && Number.isInteger(after.big), `${after.city} / ${after.big}`);

ok("切换城市后仍无 CSP 违规", cspViolations.length === 0, cspViolations.join(" | "));

/* 搜索同名地点的折叠 —— 线上 CSP 下 geocoding 域必须放行 */
await page.fill("#q", "上海");
await page.waitForSelector("#sugg.on div[data-i]", { timeout: 20000 });
await page.waitForTimeout(600);
const sugg = await page.evaluate(() => {
  const all = [...document.querySelectorAll("#sugg div[data-i]")];
  return {
    visible: all.filter((d) => d.style.display !== "none").map((d) => d.textContent.replace(/\s+/g, " ").trim()),
    hidden: all.filter((d) => d.style.display === "none").length,
    more: (document.querySelector(".sugg-more") || {}).textContent?.replace(/\s+/g, " ").trim() || ""
  };
});
ok("线上「上海」主结果只有 1 条且带人口",
  sugg.visible.length === 1 && /上海市/.test(sugg.visible[0]) && /万人/.test(sugg.visible[0]),
  JSON.stringify(sugg.visible));
ok("线上同名小村被折叠且有展开入口",
  sugg.hidden >= 1 && /另有.*同名地点/.test(sugg.more),
  `hidden=${sugg.hidden} more=${sugg.more}`);

/* IP 定位：线上真实环境跑一遍（本机出口可能在海外，只验证「结果合理且告知来源」） */
const loc = await page.evaluate(() => ({
  hasLocBtn: !!document.querySelector("#locbtn"),
  note: (document.querySelector("#locnote") || {}).textContent.trim(),
  city: (document.querySelector(".cityline h1") || {}).textContent.trim(),
  tz: [...document.querySelectorAll(".metric")].map((m) => m.textContent).find((t) => /时区/.test(t)) || ""
}));
ok("线上有「用精确定位」按钮", loc.hasLocBtn);
ok("线上城市名非空", loc.city.length > 0, loc.city);
ok("线上时区显示 IANA 名", /[A-Za-z]+\/[A-Za-z_]+/.test(loc.tz), loc.tz);
/* 定位提示要么说定位成功、要么说没能定位 —— 不能既没提示又停在写死的位置 */
ok("线上对位置来源有明确交代或无定位尝试",
  loc.note === "" || /定位|推测|没能/.test(loc.note), loc.note);

await browser.close();

if (problems.length) {
  console.error("\n问题：");
  for (const p of problems) console.error("  ✗ " + p);
}
console.log(`\n${fail} 失败 / ${pass + fail} 项  （${URL_UNDER_TEST}）`);
process.exit(fail ? 1 : 0);
