/* ==========================================================================
   AirLens · 空气对照镜 — AQI 计算引擎（纯函数，无 DOM 依赖）

   标准依据：HJ 633—2026《环境空气质量指数（AQI）技术规定》，2026-03-01 实施，
   替代 HJ 633—2012。表 3 的转录与四源交叉验证见 docs/AQI-STANDARD.md。

   这个文件被两处使用：
     - 浏览器：<script> 加载，挂到 window.AirLensEngine
     - 测试：tools/test-engine.mjs 通过 vm 读取同名导出
   所以不要在这里碰 document / window / fetch。
   ========================================================================== */
(function (root) {
  "use strict";

  /* ---------------------------------------------------------------- 表 3
     实时报口径（HJ 633—2026 §4.2.3）：SO₂/NO₂/CO/O₃ 用 1 小时平均列；
     颗粒物按 §4.2.4 用日平均列的限值直接查 1 小时浓度。
     与 2012 版相比只有 IAQI=100 行的 PM₁₀(150→120)、PM₂.₅(75→60) 两格改变。
     so2 的 top:200 对应脚注 b（1h > 800 时 IAQI 记 200）；
     o3 的 800 以上无 8h 限值，1h 列最高 1200，超出按 500 封顶。 */
  var HJ = {
    pm25: { name: "PM₂.₅", unit: "μg/m³", bp: [0, 35, 60, 115, 150, 250, 350, 500], iaqi: [0, 50, 100, 150, 200, 300, 400, 500] },
    pm10: { name: "PM₁₀", unit: "μg/m³", bp: [0, 50, 120, 250, 350, 420, 500, 600], iaqi: [0, 50, 100, 150, 200, 300, 400, 500] },
    so2: { name: "SO₂", unit: "μg/m³", bp: [0, 150, 500, 650, 800], top: 200, iaqi: [0, 50, 100, 150, 200] },
    no2: { name: "NO₂", unit: "μg/m³", bp: [0, 100, 200, 700, 1200, 2340, 3090, 3840], iaqi: [0, 50, 100, 150, 200, 300, 400, 500] },
    co: { name: "CO", unit: "mg/m³", bp: [0, 5, 10, 35, 60, 90, 120, 150], iaqi: [0, 50, 100, 150, 200, 300, 400, 500] },
    o3: { name: "O₃", unit: "μg/m³", bp: [0, 160, 200, 300, 400, 800, 1000, 1200], iaqi: [0, 50, 100, 150, 200, 300, 400, 500] }
  };

  var POL_ORDER = ["pm25", "pm10", "o3", "no2", "so2", "co"];

  var LEVELS = [
    { max: 50, name: "优", color: "#00E400", ink: "#0B5C0B" },
    { max: 100, name: "良", color: "#FFFF00", ink: "#6B5D00" },
    { max: 150, name: "轻度污染", color: "#FF7E00", ink: "#7A3B00" },
    { max: 200, name: "中度污染", color: "#FF0000", ink: "#7A0000" },
    { max: 300, name: "重度污染", color: "#8F3F97", ink: "#4A1F4F" },
    { max: Infinity, name: "严重污染", color: "#7E0023", ink: "#4A0015" }
  ];

  /* 美国 EPA 的 AQI 分段与中国国标完全一致（0/50/100/150/200/300），
     所以共用 LEVELS；但**欧洲 EAQI 不是**：它是 0–100 分六段、每段 20，
     超过 100 为最高档。直接套中国色段会把 EAQI 61 显示成「优」，
     必须单独一套。
     中文名沿用同一套等级措辞以便扫读，数值边界用 EAQI 自己的。 */
  var EU_LEVELS = [
    { max: 20, name: "优", color: "#00E400", ink: "#0B5C0B" },
    { max: 40, name: "良", color: "#FFFF00", ink: "#6B5D00" },
    { max: 60, name: "轻度污染", color: "#FF7E00", ink: "#7A3B00" },
    { max: 80, name: "中度污染", color: "#FF0000", ink: "#7A0000" },
    { max: 100, name: "重度污染", color: "#8F3F97", ink: "#4A1F4F" },
    { max: Infinity, name: "严重污染", color: "#7E0023", ink: "#4A0015" }
  ];

  var HEALTH_TEXT = {
    "优": "空气质量令人满意，基本无空气污染，各类人群可正常活动。",
    "良": "空气质量可接受，但某些污染物可能对极少数异常敏感人群健康有较弱影响。",
    "轻度污染": "敏感人群症状有轻度加剧，健康人群出现刺激症状。儿童、老年人及心肺疾病患者应减少长时间高强度户外锻炼。",
    "中度污染": "进一步加剧敏感人群症状，可能对健康人群的心血管、呼吸系统产生影响。敏感人群应避免长时间高强度户外锻炼，一般人群适量减少户外运动。",
    "重度污染": "心血管和呼吸系统患者症状显著加剧，运动耐受力降低，健康人群普遍出现症状。敏感人群应停留在室内，一般人群减少户外运动。",
    "严重污染": "健康人群运动耐受力降低，有明显强烈症状。儿童、老年人和病人应留在室内，一般人群应避免户外活动。"
  };

  function levelOf(v) {
    if (v == null || isNaN(v)) return LEVELS[0];
    for (var i = 0; i < LEVELS.length; i++) if (v <= LEVELS[i].max) return LEVELS[i];
    return LEVELS[LEVELS.length - 1];
  }

  function euLevelOf(v) {
    if (v == null || isNaN(v)) return EU_LEVELS[0];
    for (var i = 0; i < EU_LEVELS.length; i++) if (v <= EU_LEVELS[i].max) return EU_LEVELS[i];
    return EU_LEVELS[EU_LEVELS.length - 1];
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  /* 式(1)。4.2.6：结果向上进位取整数。
     返回 null 表示无数据；超出表顶按最高档封顶（SO₂ 由 def.top 指定 200）。

     为什么要先 Math.round(v*1e6) 再 ceil：
     浮点乘法会在「数学上是整数」的地方生出极小尾巴。PM₂.₅ = 4.9 时精确值应为
     (50-0)/(35-0)×4.9 = 7，实际算出 7.000000000000001，直接 ceil 得 8 ——
     多进一档，违反 4.2.6「向上进位到整数」的本意（进位针对小数部分，不是针对浮点噪声）。
     断点最多 3 位小数（35.4 / 150.4 / 500.4），6 位小数足以消掉噪声而不影响真实小数。
     实测该现象只出现在 8 / 5007 个采样点上，不修的话用户几乎不可能发现。 */
  function ceilIAQI(v) {
    return Math.ceil(Math.round(v * 1e6) / 1e6);
  }

  function iaqi(c, def) {
    if (c == null || isNaN(c)) return null;
    if (c < 0) return 0;
    var bp = def.bp, ia = def.iaqi, last = bp.length - 1;
    if (c <= bp[0]) return ia[0];
    if (c > bp[last]) return def.top != null ? def.top : ia[last];
    for (var i = 0; i < last; i++) {
      if (c >= bp[i] && c <= bp[i + 1]) {
        var v = (ia[i + 1] - ia[i]) / (bp[i + 1] - bp[i]) * (c - bp[i]) + ia[i];
        return ceilIAQI(v);
      }
    }
    return ia[last];
  }

  /* 式(2) + 4.3.1。AQI ≤ 50 时无首要污染物。
     valid 表示「至少有污染物的分指数算得出来」。全为 null 时 aqi=0 会让调用方
     把它渲染成「0 · 优 · 绿色」—— 这正是这个项目最不该犯的错，所以必须显式告知。 */
  function calcCN(raw) {
    var out = {}, aqi = 0, primary = [], valid = 0, k, v;
    for (k in HJ) {
      if (!Object.prototype.hasOwnProperty.call(HJ, k)) continue;
      v = iaqi(raw[k], HJ[k]);
      out[k] = v;
      if (v == null) continue;
      valid++;
      if (v > aqi) { aqi = v; primary = [k]; }
      else if (v === aqi && aqi > 50) primary.push(k);
    }
    if (aqi <= 50) primary = [];
    return { aqi: aqi, iaqi: out, primary: primary, valid: valid };
  }

  /* Open-Meteo 的 current 字段 → 引擎输入。
     CO 上游单位是 μg/m³，HJ 表用 mg/m³，这里换算一次，别在渲染层再换。 */
  function toRaw(current) {
    if (!current) return null;
    var co = current.carbon_monoxide;
    return {
      pm25: num(current.pm2_5),
      pm10: num(current.pm10),
      o3: num(current.ozone),
      no2: num(current.nitrogen_dioxide),
      so2: num(current.sulphur_dioxide),
      co: co == null ? null : num(co / 1000)
    };
  }

  function num(v) {
    if (v == null) return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  /* ---------------------------------------------------------- 色带指针位置
     每个等级在色带上占等宽（与 CSS .scalebar div{flex:1} 对齐），
     段内再按数值线性插值。bounds 是各段上界，最后一段上界即表顶。 */
  function segPos(v, bounds) {
    if (v == null || isNaN(v)) return 0;
    var n = bounds.length, seg = 100 / n, top = bounds[n - 1];
    if (v >= top) return 100;
    var x = clamp(v, 0, top);
    for (var i = 0; i < n; i++) {
      if (x <= bounds[i]) {
        var lo = i === 0 ? 0 : bounds[i - 1], hi = bounds[i];
        /* 最后一段的右端必须落在 100，否则浮点误差会给出 100.00000000000001 */
        return Math.min(100, seg * i + (hi === lo ? 0 : (x - lo) / (hi - lo)) * seg);
      }
    }
    return 100;
  }

  function scalePos(v) { return segPos(v, [50, 100, 150, 200, 300, 500]); }

  /* 欧洲 EAQI 的色带：六段各 20，刻度到 120（>100 已是最高档，留 20 给指针余量）。 */
  function euScalePos(v) { return segPos(v, [20, 40, 60, 80, 100, 120]); }

  var ACTION_LEVELS = {
    cn: { levels: LEVELS, ticks: [0, 50, 100, 150, 200, 300, 500], pos: scalePos, of: levelOf },
    us: { levels: LEVELS, ticks: [0, 50, 100, 150, 200, 300, 500], pos: scalePos, of: levelOf },
    eu: { levels: EU_LEVELS, ticks: [0, 20, 40, 60, 80, 100, 120], pos: euScalePos, of: euLevelOf },
    raw: { levels: LEVELS, ticks: [0, 50, 100, 150, 200, 300, 500], pos: scalePos, of: levelOf }
  };

  /* ------------------------------------------------------- 地面站浓度反推
     WAQI 给的是 US EPA 分指数（AQI），不是浓度。要跟 CAMS 模型浓度比，
     必须按 EPA 分段表逆推。这是**近似**：AQI 已被取整，逆推有 ±0.5 档误差；
     而且 EPA 的 PM₂.₅ 断点本身就与 HJ 不同。界面上必须标注这一点。 */
  var EPA_PM25 = [[0, 0], [12, 50], [35.4, 100], [55.4, 150], [150.4, 200], [250.4, 300], [500.4, 500]];

  function epaInv(aqiVal, table) {
    if (aqiVal == null || isNaN(aqiVal)) return null;
    for (var i = 0; i < table.length - 1; i++) {
      var lo = table[i], hi = table[i + 1];
      if (aqiVal >= lo[1] && aqiVal <= hi[1]) {
        return lo[0] + (aqiVal - lo[1]) / (hi[1] - lo[1]) * (hi[0] - lo[0]);
      }
    }
    return null;
  }

  /* 返回 { pm25, idx, station, time } 或 null。
     WAQI 在无数据时给 -1（不是省略字段），必须挡掉，否则逆推会得到负浓度。 */
  function stationRaw(waqi) {
    if (!waqi || !waqi.iaqi || !waqi.iaqi.pm25) return null;
    var v = waqi.iaqi.pm25.v;
    if (v == null || isNaN(v) || v < 0) return null;
    var pm25 = epaInv(v, EPA_PM25);
    if (pm25 == null) return null;
    return {
      pm25: pm25,
      idx: waqi.idx,
      station: (waqi.city && waqi.city.name) || "",
      time: (waqi.time && waqi.time.s) || ""
    };
  }

  var api = {
    HJ: HJ, LEVELS: LEVELS, EU_LEVELS: EU_LEVELS, POL_ORDER: POL_ORDER, HEALTH_TEXT: HEALTH_TEXT,
    ACTION_LEVELS: ACTION_LEVELS,
    levelOf: levelOf, euLevelOf: euLevelOf, clamp: clamp, iaqi: iaqi, ceilIAQI: ceilIAQI,
    calcCN: calcCN, toRaw: toRaw,
    segPos: segPos, scalePos: scalePos, euScalePos: euScalePos,
    epaInv: epaInv, stationRaw: stationRaw
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AirLensEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
