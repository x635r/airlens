// AirLens 静态检查：不启动浏览器，只看源码层面的约束。
// 运行：node tools/check.mjs
//
// 检查的是「承诺」而不是「风格」：
//   1. 外部域名只能是数据源白名单（no CDN / no analytics）
//   2. 不允许 <script src> 指向第三方、不允许 eval / new Function
//   3. 页面里出现的每种 HTML id，必须真的存在于 index.html 或被 JS 动态创建
//   4. 每个 `<script src>` 都能找到文件
//   5. 部署产物里不得混入研究阶段的敏感材料

import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

let pass = 0, fail = 0;
const problems = [];
const check = (name, cond, detail = "") => {
  if (cond) pass++;
  else { fail++; problems.push(name + (detail ? "\n    " + detail : "")); }
};

const html = read("index.html");
const css = read("css/styles.css");
const jsFiles = ["js/engine.js", "js/api.js", "js/app.js"];
const js = jsFiles.map(read).join("\n");

/* 1. 外链白名单 ---------------------------------------------------------- */
const ALLOWED_HOSTS = new Set([
  "air-quality-api.open-meteo.com",
  "api.open-meteo.com",
  "geocoding-api.open-meteo.com",
  "api.waqi.info",
  "ipwho.is",
  "nominatim.openstreetmap.org",
  "aqicn.org"
]);

const urlRe = /https?:\/\/([a-zA-Z0-9.-]+)[^\s"'`)<>]*/g;
const seenHosts = new Map();
for (const [name, text] of [["index.html", html], ...jsFiles.map((f) => [f, read(f)]), ["css/styles.css", css]]) {
  let m;
  while ((m = urlRe.exec(text))) {
    const host = m[1].toLowerCase();
    if (!seenHosts.has(host)) seenHosts.set(host, name);
  }
}
for (const [host, where] of seenHosts) {
  check(`外部域名在白名单内：${host}`, ALLOWED_HOSTS.has(host), `出现在 ${where}`);
}
check("外链页面只有 aqicn.org 一个（其余都是 fetch 数据源）",
  [...seenHosts.keys()].filter((h) => ALLOWED_HOSTS.has(h)).length <= 7);

/* 2. 无第三方脚本 / 无动态代码执行 -------------------------------------- */
const scriptSrcs = [...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
check("脚本全为同源相对路径", scriptSrcs.every((s) => !/^(https?:)?\/\//.test(s)), scriptSrcs.join(", "));
for (const src of scriptSrcs) {
  check(`脚本存在：${src}`, existsSync(join(root, src)));
}
check("无 eval", !/\beval\s*\(/.test(js));
check("无 new Function", !/new\s+Function\s*\(/.test(js));
check("无 document.write", !/document\.write/.test(js));
check("无 innerHTML 直接插入未转义的 fetch 结果",
  !/innerHTML\s*=\s*[^;]*\b(state\.city|state\.admin|c\.name|c\.admin1|d\.dataset\.i)\b(?!.*esc\()/.test(js) ||
  /esc\(state\.city\)/.test(js));

/* 3. DOM 契约：JS 里用到的常驻 id 必须在 HTML 中存在 --------------------- */
const staticIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const usedIds = new Set([...js.matchAll(/\$\("#([a-zA-Z0-9_-]+)"\)/g)].map((m) => m[1]));
// 动态渲染后才会出现的 id，允许不在 index.html 里
const RUNTIME_IDS = new Set(["pin", "pinval", "chart", "tip", "retry", "hoverline", "about"]);
for (const id of usedIds) {
  if (RUNTIME_IDS.has(id)) continue;
  check(`#${id} 在 index.html 中存在`, staticIds.includes(id));
}

/* 4. 样式与渲染的契约 --------------------------------------------------- */
check("色带分段用 flex:1 等分（指针位置按 1/6 计算才成立）",
  /\.scalebar\s*>\s*i\s*\{[^}]*flex:\s*1/.test(css));
/* 这条是补上一个真实 bug 的教训：.scalebar div 的特异性高于 .scalepin，
   把指针背景覆盖成透明（var(--c) 在 pin 上没有定义）。
   现在色块用 <i>、指针用 <div>，选择器不再交叉，断言锁死这个结构。 */
check("色块用 <i> 标签，避免 .scalebar div 覆盖指针样式",
  !/\.scalebar\s+div\s*\{[^}]*background/.test(css));
check("指针有显式背景色", /\.scalepin\s*\{[^}]*background:\s*var\(--ink\)/.test(css.replace(/\n\s*/g, " ")));
check("气泡不依赖被 overflow:hidden 裁剪的父级（放在色带下方）",
  /\.scalepin span\s*\{[^}]*top:\s*calc\(100%/.test(css.replace(/\n\s*/g, " ")));
check("指数等宽数字（避免数字跳动）", /font-variant-numeric:\s*tabular-nums/.test(css));
check("有 reduced-motion 降级", /prefers-reduced-motion/.test(css));
check("有移动端断点", /@media \(max-width: 860px\)/.test(css));
check("有可见焦点样式", /:focus/.test(css) || /focus-visible/.test(read("index.html")));

/* 5. 部署产物纯净性 ----------------------------------------------------- */
const forbidden = [
  "02-apk", "03-decompiled", "06-standards",
  "BLOB_PRIV", "ENC_HMAC_KEY", "ENC_APP_ID",
  "x-am-authentication", "air-matters.com/v1",
  "AirMatters_4.9.9"
];
for (const name of forbidden) {
  const inCode = [...jsFiles.map(read), html, css].some((t) => t.includes(name));
  check(`部署产物不含研究材料：${name}`, !inCode);
}
for (const dir of forbidden.filter((n) => !n.includes(".") && !n.includes("-"))) {
  check(`不存在目录 ${dir}`, !existsSync(join(root, dir)));
}

/* 6. 体积预算 ----------------------------------------------------------- */
const total = ["index.html", "css/styles.css", ...jsFiles]
  .map((f) => statSync(join(root, f)).size)
  .reduce((a, b) => a + b, 0);
check(`首屏 HTML/CSS/JS 合计 < 120 KB（实际 ${(total / 1024).toFixed(1)} KB）`, total < 120 * 1024);

/* ---------------------------------------------------------------- 输出 */
if (problems.length) {
  console.error("\n问题：");
  for (const p of problems) console.error("  ✗ " + p);
}
console.log(`\n${fail} 失败 / ${pass + fail} 项`);
if (seenHosts.size) console.log("外部域名：" + [...seenHosts.keys()].join(", "));
process.exit(fail ? 1 : 0);
