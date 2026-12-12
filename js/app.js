/* ==========================================================================
   AirLens · 空气对照镜 — 交互与渲染

   三条不自欺的规则（这也是这个项目存在的理由）：
     1. 模型值不是实测值。CAMS 在中国区约 40 km 网格，重污染时会明显偏平滑。
     2. 不给一个「综合分」把两种性质的数据混在一起。要对照，就把两列并排放。
     3. 任何推断都写明方法：（WAQI 的分指数按 EPA 表逆推成浓度）这种近似，
        必须在界面上标注，不能悄悄当成实测浓度用。
   ========================================================================== */
(function () {
  "use strict";

  var E = window.AirLensEngine;
  var A = window.AirLensApi;

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var LS = {
    token: "airlens.waqi_token",
    favs: "airlens.favs",
    last: "airlens.last",
    std: "airlens.std"
  };

  function lsGet(k) {
    try { return window.localStorage.getItem(k); } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { window.localStorage.setItem(k, v); return true; } catch (e) { return false; }
  }
  function lsJSON(k, fallback) {
    try {
      var v = JSON.parse(lsGet(k) || "");
      return Array.isArray(v) || (v && typeof v === "object") ? v : fallback;
    } catch (e) { return fallback; }
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(v, d) {
    if (v == null || isNaN(v)) return "–";
    return Number(v).toFixed(d || 0);
  }

  /* 上游统一给 UTC 秒 + 目标城市的 UTC 偏移秒。
     用 UTC getter 读「城市当地时间」，这样看伦敦/新德里不会串到浏览器时区。 */
  function cityDate(ts, offSec) {
    return new Date((ts + (offSec || 0)) * 1000);
  }
  function fmtCityTime(ts, offSec, withHour) {
    if (ts == null) return "–";
    var d = cityDate(ts, offSec);
    var p = function (n) { return String(n).padStart(2, "0"); };
    var s = (d.getUTCMonth() + 1) + "/" + d.getUTCDate();
    if (withHour !== false) s += " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
    return s;
  }
  function tzLabel(offSec) {
    var h = (offSec || 0) / 3600;
    var sign = h < 0 ? "−" : "+";
    var abs = Math.abs(h);
    var hh = Math.floor(abs), mm = Math.round((abs - hh) * 60);
    return "UTC" + sign + hh + (mm ? ":" + String(mm).padStart(2, "0") : "");
  }

  /* ---------------------------------------------------------------- 状态 */
  var state = {
    lat: 39.906214, lon: 116.3977, city: "北京", admin: "中国",
    tzOff: 8 * 3600,
    std: "cn",
    data: null, wx: null, waqi: null,
    err: null, wxErr: null,
    loading: false,
    token: lsGet(LS.token) || "",
    favs: [],
    seq: 0
  };

  /* 收藏：{city, admin, lat, lon, tzOff, aqi, level} */
  (function loadFavs() {
    var raw = lsJSON(LS.favs, []);
    if (!Array.isArray(raw)) raw = [];
    state.favs = raw.filter(function (f) {
      return f && typeof f.lat === "number" && typeof f.lon === "number" && f.city;
    }).slice(0, 8);
  })();

  /* 启动位置：URL 参数 > 上次访问 > 北京 */
  var boot = { lat: null, lon: null, city: "", admin: "" };
  try {
    var u = new URLSearchParams(window.location.search);
    if (u.get("lat") && u.get("lon")) {
      boot.lat = parseFloat(u.get("lat"));
      boot.lon = parseFloat(u.get("lon"));
      boot.city = (u.get("city") || "自定义地点").slice(0, 40);
      boot.admin = (u.get("admin") || "").slice(0, 60);
      state.std = ["cn", "us", "eu", "raw"].indexOf(u.get("std")) >= 0 ? u.get("std") : state.std;
    }
  } catch (e) { /* 老浏览器没有 URLSearchParams，忽略 */ }

  if (boot.lat == null || !isFinite(boot.lat)) {
    var last = lsJSON(LS.last, null);
    if (last && typeof last.lat === "number") {
      boot.lat = last.lat; boot.lon = last.lon;
      boot.city = last.city || state.city; boot.admin = last.admin || "";
      boot.tzOff = typeof last.tzOff === "number" ? last.tzOff : state.tzOff;
    }
  }
  if (boot.lat != null && isFinite(boot.lat) && isFinite(boot.lon)) {
    state.lat = boot.lat; state.lon = boot.lon;
    state.city = boot.city || state.city;
    state.admin = boot.admin || "";
    if (typeof boot.tzOff === "number") state.tzOff = boot.tzOff;
  }
  var savedStd = lsGet(LS.std);
  if (["cn", "us", "eu", "raw"].indexOf(savedStd) >= 0 && !(new URLSearchParams(location.search).get("std"))) {
    state.std = savedStd;
  }

  /* 离线快照：只有北京这一份，来自研究阶段的单次抓取。
     刻意硬编码 —— 它不发起任何请求，也不含任何凭据。 */
  var AM_SNAPSHOT = {
    city: "北京",
    captured: "2026-12-06 00:51",
    pm25: 24, pm10: 34, no2: 20, o3: 30, co: 0.6, so2: 4,
    sources: ["北京市生态环境监测中心", "首都之窗", "美国驻华使馆 stateair"]
  };
  function isSnapshotCity() {
    return state.city === "北京" || state.city === "Beijing";
  }

  /* ------------------------------------------------------------ 归一化层 */
  function norm() {
    var d = state.data;
    if (!d || !d.current) return null;
    var raw = E.toRaw(d.current);
    var cn = E.calcCN(raw);
    var off = d.utc_offset_seconds || 0;
    return {
      raw: raw,
      cn: cn,
      us: num(d.current.us_aqi),
      eu: num(d.current.european_aqi),
      ts: d.current.time,
      tzOff: off,
      hourly: d.hourly,
      model: raw.pm25
    };
  }
  function num(v) { var n = Number(v); return v == null || !isFinite(n) ? null : n; }

  /* 过去 24h 用的「现在」索引：以上游给的 current.time 为准，
     而不是浏览器时钟。两者若因缓存差 1 小时，曲线也仍然对齐。 */
  function nowIndex(hourly, ts) {
    if (!hourly || !hourly.time || !hourly.time.length) return 0;
    var best = 0, bd = Infinity;
    for (var i = 0; i < hourly.time.length; i++) {
      var d = Math.abs(hourly.time[i] - ts);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  /* --------------------------------------------------------------- 渲染 */
  function render() {
    var main = $("#main");
    if (!main) return;
    renderSources();
    renderStdButtons();

    if (state.loading && !state.data) {
      main.innerHTML = '<div class="loading skel"><div class="big">正在获取多源数据…</div>' +
        "<div>空气质量 · 气象" + (state.token ? " · 地面站" : "") + "</div></div>";
      return;
    }
    if (!state.data) {
      main.innerHTML = '<div class="loading" style="color:var(--bad)">' +
        '<div class="big">数据加载失败</div>' +
        "<div>" + esc(state.err || "未知错误") + "</div>" +
        '<button type="button" id="retry">重试</button>' +
        '<div style="margin-top:18px;font-size:11.5px;max-width:520px;margin-left:auto;margin-right:auto;line-height:1.8">' +
        "如果持续失败，可能是浏览器拦截了跨域请求或上游限速。可换一个网络环境再试；" +
        "本站不经过任何中转服务器，请求直接发往 Open-Meteo。</div></div>";
      var r = $("#retry");
      if (r) r.onclick = load;
      return;
    }

    var n = norm();
    var v = pick(n);
    main.innerHTML =
      heroHTML(n, v) +
      polsHTML(n) +
      chartHTML(n) +
      discHTML(n) +
      advHTML(n, v) +
      aboutHTML();

    bindChart(n);
    placePin();
  }

  function pick(n) {
    var std = state.std;
    var A = E.ACTION_LEVELS[std] || E.ACTION_LEVELS.cn;
    if (std === "us") return { kind: "us", value: n.us, label: "美国 AQI", note: "源直接给出（US EPA）", level: A.of(n.us), axis: A };
    if (std === "eu") return { kind: "eu", value: n.eu, label: "欧洲 EAQI", note: "源直接给出（EAQI，0–100）", level: A.of(n.eu), axis: A };
    if (std === "raw") {
      /* 原始浓度模式下没有「AQI 等级」，用 PM₂.₅ 的 IAQI 决定配色只是视觉锚点，
         必须在标签上说明，否则用户会把色块当成浓度等级。 */
      var pm = E.iaqi(n.raw.pm25, E.HJ.pm25);
      return { kind: "raw", value: n.raw.pm25, label: "PM₂.₅ 浓度", unit: "μg/m³", level: A.of(pm), anchor: pm, axis: A };
    }
    return { kind: "cn", value: n.cn.aqi, label: "中国 AQI", note: "HJ 633—2026 · 本站计算", level: A.of(n.cn.aqi), axis: A };
  }

  /* 一致度标签：只有拿到地面站才有「双源」，否则如实说单源。
     这是整个页面的核心判断，也是原版最容易被误读成「AQI 35 空气优」的地方。 */
  function trustInfo(n) {
    var st = E.stationRaw(state.waqi);
    if (!st || !n.raw.pm25) {
      return {
        k: "na",
        label: "单源 · 无法交叉验证",
        title: "只有 CAMS 模型值。它是模式估算，不是地面监测站实测。"
      };
    }
    var dev = Math.abs(n.raw.pm25 - st.pm25) / st.pm25 * 100;
    if (dev <= 20) return { k: "hi", label: "双源一致 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差在 ±20% 内。" };
    if (dev <= 40) return { k: "mid", label: "中度偏离 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差 20–40%，处可接受范围边缘。" };
    return { k: "lo", label: "显著偏离 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差超过 40%，应优先参考地面站。" };
  }

  function heroHTML(n, v) {
    var L = v.level;
    var other = [];
    if (v.kind !== "cn") other.push('<span>中国 <b>' + n.cn.aqi + "</b></span>");
    if (v.kind !== "us" && n.us != null) other.push('<span>美国 <b>' + n.us + "</b></span>");
    if (v.kind !== "eu" && n.eu != null) other.push('<span>欧洲 <b>' + n.eu + "</b></span>");
    other.push('<span>PM₂.₅ <b>' + fmt(n.raw.pm25) + "</b> μg/m³</span>");

    var trust = trustInfo(n);
    var bigNum = v.kind === "raw" ? fmt(v.value, 1) : (v.value == null ? "–" : String(v.value));
    var sub = v.kind === "raw"
      ? "PM₂.₅ 浓度 μg/m³ · 色块锚定 IAQI " + v.anchor
      : v.label + (v.note ? " · " + v.note : "");

    var wx = state.wx && state.wx.current;
    var metrics = [];
    var pTxt = n.cn.primary.length
      ? n.cn.primary.map(function (k) { return E.HJ[k].name; }).join(" · ") + " · IAQI " + n.cn.iaqi[n.cn.primary[0]]
      : "—";
    metrics.push('<div class="metric"><span>首要污染物</span><b>' + esc(pTxt) + "</b></div>");
    metrics.push('<div class="metric"><span>数据时刻</span><b>' + fmtCityTime(n.ts, n.tzOff) + "</b></div>");
    if (wx) {
      metrics.push('<div class="metric"><span>气温 / 湿度</span><b>' + fmt(wx.temperature_2m, 1) + " °C · " + fmt(wx.relative_humidity_2m) + " %</b></div>");
      metrics.push('<div class="metric"><span>风速 / 风向</span><b>' + fmt(wx.wind_speed_10m, 1) + " m/s · " + fmt(wx.wind_direction_10m) + "°</b></div>");
    }
    metrics.push('<div class="metric"><span>时区</span><b>' + tzLabel(n.tzOff) + "</b></div>");

    return '' +
      '<div class="hero" style="--tint:' + L.color + '">' +
        '<div class="cityline">' +
          "<h1>" + esc(state.city) + "</h1>" +
          '<span class="meta">' + esc(state.admin || "—") + " · " + fmtCityTime(n.ts, n.tzOff) + "</span>" +
          '<span class="trust ' + trust.k + '" title="' + esc(trust.title) + '"><span class="dot"></span>' + esc(trust.label) + "</span>" +
        "</div>" +
        '<div class="bignum">' +
          '<div class="numwrap">' +
            '<div class="num' + (v.kind === "raw" ? " small" : "") + '" style="color:' + L.ink + '">' + bigNum + "</div>" +
            '<div class="numlab">' +
              "<b style='color:" + L.ink + "'>" + L.name + "</b>" +
              '<span class="stdtag">' + esc(sub) + "</span>" +
              '<span class="cross">' + other.join("") + "</span>" +
            "</div>" +
          "</div>" +
          '<div class="side-metrics">' + metrics.join("") + "</div>" +
        "</div>" +
        '<div class="scale">' +
          '<div class="scalebar">' +
            v.axis.levels.map(function (l) { return '<div style="--c:' + l.color + '"></div>'; }).join("") +
            '<div class="scalepin" id="pin" data-pos="' +
              v.axis.pos(v.kind === "raw" ? v.anchor : v.value).toFixed(2) + '"><span id="pinval">' +
              (v.value == null ? "—" : (v.kind === "raw" ? fmt(v.value, 1) : v.value)) + "</span></div>" +
          "</div>" +
          '<div class="scalelab">' +
            v.axis.ticks.map(function (t) { return "<span>" + t + "</span>"; }).join("") +
          "</div>" +
        "</div>" +
      "</div>";
  }

  /* 指针位置在插入 DOM 后设置，才能拿到 transition 效果并避免首帧跳到 0。 */
  function placePin() {
    var pin = $("#pin");
    if (!pin) return;
    var p = parseFloat(pin.getAttribute("data-pos"));
    pin.style.left = E.clamp(isFinite(p) ? p : 0, 0, 100) + "%";
  }

  function polsHTML(n) {
    return '' +
      "<section>" +
        '<div class="shead"><h2>六项污染物</h2>' +
          "<p>浓度取当前小时；分指数按 HJ 633—2026 实时报口径计算，向上取整</p></div>" +
        '<div class="grid6">' +
        E.POL_ORDER.map(function (k) {
          var d = E.HJ[k], c = n.raw[k], ia = n.cn.iaqi[k];
          var isP = n.cn.primary.indexOf(k) >= 0;
          var L = ia == null ? null : E.levelOf(ia);
          var w = ia == null ? 0 : E.clamp(ia / 300 * 100, 2, 100);
          var dec = k === "co" ? 2 : (c != null && c < 10 ? 1 : 0);
          return '<div class="pol' + (isP ? " primary" : "") + '" style="--pc:' + (L ? L.color : "#ddd") + '">' +
            '<div class="pn">' + d.name + (isP ? "<i>首要</i>" : "") + "</div>" +
            '<div class="pv">' + fmt(c, dec) + "</div>" +
            '<div class="pu">' + d.unit + "</div>" +
            '<div class="pbar"><i style="width:' + w + "%;background:" + (L ? L.color : "#ddd") + '"></i></div>' +
            '<div class="plv" style="color:' + (L ? L.ink : "var(--ink3)") + '">' +
              (ia == null ? "无数据" : "IAQI " + ia) + "</div>" +
          "</div>";
        }).join("") +
        "</div>" +
      "</section>";
  }

  function chartHTML(n) {
    /* 阈值线取 HJ 表里 IAQI=100 对应的浓度：PM₂.₅ 60、PM₁₀ 120、O₃ 160。
       这是 2026 版的关键变化（旧版 75/150），画出来比写说明更直观。 */
    return '' +
      "<section>" +
        '<div class="shead"><h2>浓度趋势</h2>' +
          "<p>过去 24 小时 + 未来 5 天 · CAMS 模型值 · 时间为当地时区</p>" +
          '<div class="right">' +
            '<button type="button" class="chipsel" data-p="pm25" aria-pressed="true">PM₂.₅</button>' +
            '<button type="button" class="chipsel" data-p="pm10" aria-pressed="false">PM₁₀</button>' +
            '<button type="button" class="chipsel" data-p="o3" aria-pressed="false">O₃</button>' +
          "</div>" +
        "</div>" +
        '<div class="chartbox">' +
          '<svg id="chart" role="img" aria-label="污染物浓度趋势图"></svg>' +
          '<div class="charttip" id="tip"></div>' +
          '<div class="legend">' +
            '<span><i style="border-color:#16161A"></i>过去 24h · CAMS 回溯</span>' +
            '<span><i style="border-color:#6E6E78;border-top-style:dashed"></i>未来 5 天预报</span>' +
            '<span><i style="border-color:#FF7E00;border-top-style:dotted"></i>IAQI 100 对应浓度</span>' +
          "</div>" +
        "</div>" +
      "</section>";
  }

  function discHTML(n) {
    var st = E.stationRaw(state.waqi);
    var dev = (st && st.pm25 && n.raw.pm25) ? Math.abs(n.raw.pm25 - st.pm25) / st.pm25 * 100 : null;

    var rows = [];
    rows.push('<div class="discrow">' +
      '<div class="name"><span class="dot" style="background:#16161A"></span>Open-Meteo / CAMS</div>' +
      '<div><div class="v">' + fmt(n.raw.pm25) + '</div><div class="s">μg/m³</div></div>' +
      '<div><div class="v t">卫星 + 模式</div><div class="s">全球约 40 km 网格</div></div>' +
      '<div><div class="v t" style="color:var(--ok)">已获取</div><div class="s">' + fmtCityTime(n.ts, n.tzOff) + "</div></div>" +
    "</div>");

    rows.push('<div class="discrow">' +
      '<div class="name"><span class="dot" style="background:#0B7A3B"></span>WAQI 地面站</div>' +
      (st
        ? '<div><div class="v">' + fmt(st.pm25) + '</div><div class="s">μg/m³ · 由分指数逆推</div></div>' +
          '<div><div class="v t">地面实测</div><div class="s">' + esc(st.station || "最近站") + "</div></div>" +
          '<div><div class="v t" style="color:var(--ok)">已获取</div><div class="s">' + esc(st.time || "") + "</div></div>"
        : '<div><div class="na">未接入</div></div>' +
          '<div><div class="v t">地面实测</div><div class="s">需 token</div></div>' +
          '<div><div class="na">' + (state.token ? "附近无覆盖站" : "左侧填 token 可解锁") + "</div></div>") +
    "</div>");

    if (isSnapshotCity()) {
      rows.push('<div class="discrow">' +
        '<div class="name"><span class="dot" style="background:#8F3F97"></span>在意空气（聚合层）</div>' +
        '<div><div class="v">' + AM_SNAPSHOT.pm25 + '</div><div class="s">μg/m³</div></div>' +
        '<div><div class="v t">离线快照</div><div class="s">该 App 聚合多家监测中心</div></div>' +
        '<div><div class="v t">' + AM_SNAPSHOT.captured + '</div><div class="s">非实时</div></div>' +
      "</div>");
    }

    return '' +
      "<section>" +
        '<div class="shead"><h2>数据透明度</h2>' +
          "<p>同一时刻，不同来源给出的 PM₂.₅ 差多少</p></div>" +
        '<div class="disc">' +
          '<div class="discrow head"><div>来源</div><div>PM₂.₅</div><div>类型</div><div>状态</div></div>' +
          rows.join("") +
        "</div>" +
        '<div class="warnwrap">' + warnHTML(n, st, dev) + "</div>" +
      "</section>";
  }

  function warnHTML(n, st, dev) {
    var out = [];

    /* 僵死检测：只看**已经发生**的小时（index <= nowIdx）。
       原实现取 hourly 末尾 4 个点，那是预报段，永远在变，检测必然失效。 */
    var h = n.hourly && n.hourly.pm2_5;
    if (h && h.length) {
      var ni = nowIndex(n.hourly, n.ts);
      var hist = h.slice(Math.max(0, ni - 3), ni + 1).filter(function (v) { return v != null; });
      if (hist.length === 4) {
        var frozen = hist.every(function (v) { return Math.abs(v - hist[0]) < 0.01 && v > 0; });
        if (frozen) {
          out.push('<div class="warn alert"><div><b>疑似数据僵死</b>最近 4 小时 PM₂.₅ 完全不变（' +
            fmt(hist[0]) + ' μg/m³）。可能是模式插值冻结或上游停更，建议与地面站交叉核对。</div></div>');
        }
      }
    }

    /* 数据新鲜度：上游缓存或断流时 current 会停在旧值。 */
    var lagH = n.ts ? (Date.now() / 1000 - n.ts) / 3600 : 0;
    if (lagH > 6) {
      out.push('<div class="warn alert"><div><b>数据偏旧</b>当前显示的时刻距现在约 ' +
        Math.round(lagH) + " 小时。上游可能延迟或浏览器缓存了旧响应。</div></div>");
    }

    if (dev != null) {
      if (dev > 40) {
        out.push('<div class="warn alert"><div><b>多源显著偏离</b>模型 ' + fmt(n.raw.pm25) +
          " 与地面站 " + fmt(st.pm25) + " μg/m³ 相差 " + dev.toFixed(0) +
          "%，远超 ±40% 阈值。重污染、静稳天气或局地排放时模型常明显低估，<b>此时应以地面站为参考</b>。" +
          "注意地面站数值是由 US EPA 分指数逆推的近似值，本身带取整误差。</div></div>");
      } else if (dev > 20) {
        out.push('<div class="warn"><div><b>模型与实测中度偏离</b>相差 ' + dev.toFixed(0) +
          "%，处可接受范围边缘。城市尺度上的空间差异属正常。</div></div>");
      } else {
        out.push('<div class="warn ok"><div><b>多源一致</b>模型与地面站相差 ' + dev.toFixed(0) +
          "%，两种独立方法互证。</div></div>");
      }
    } else {
      out.push('<div class="warn"><div><b>单源模式</b>当前只有 CAMS 模型值，无法做地面交叉校验。' +
        "模型在中国区约 40 km 网格，重污染天会明显偏平滑，<b>不能当作监测站实测值</b>。" +
        "在左侧填入免费 WAQI token 可解锁地面站对照。</div></div>");
    }

    return out.join("");
  }

  function advHTML(n, v) {
    /* 健康建议永远按中国 AQI 出，因为它对应 HJ 633 表 1/表 2 的官方措辞。
       切到美国/欧洲标准时，建议仍按中国等级给，并在末尾注明 —— 不混用。 */
    var cnLevel = E.levelOf(n.cn.aqi);
    var p = n.cn.primary[0] || null;
    var bad = n.cn.aqi > 100;
    var isO3 = p === "o3";
    var isParticle = p === "pm25" || p === "pm10" || p == null;
    var cards = [];

    if (isO3) {
      cards.push({ t: "户外运动", d: bad ? "避开 12–17 时臭氧峰值时段，改室内低强度活动。" : "午后强日照时段臭氧上升，剧烈运动建议缩短。", c: "#FF7E00" });
      cards.push({ t: "口罩", d: "普通口罩对臭氧无效，它挡的是颗粒物。臭氧只能靠避开峰值与通风。", c: "#8E8E96" });
      cards.push({ t: "开窗", d: "室外 O₃ 高时关窗；室内可用带活性炭滤层的净化器。", c: "#8E8E96" });
      cards.push({ t: "敏感人群", d: "哮喘患者、儿童、户外工作者最敏感，症状加重应立即进入室内。", c: "#8F3F97" });
    } else if (isParticle) {
      cards.push({ t: "口罩", d: bad ? "建议 KN95/N95；布口罩与医用外科口罩对 PM₂.₅ 的过滤效率很低。" : "短时外出可不戴，敏感人群建议佩戴。", c: "#16161A" });
      cards.push({ t: "户外运动", d: bad ? "改室内；通气量增大会让颗粒物沉积量成倍上升。" : "正常活动可，敏感人群关注体感。", c: "#FF7E00" });
      cards.push({ t: "开窗", d: bad ? "污染时段关窗，净化器开启；待 PM₂.₅ 回落再通风。" : "可正常通风，优先午后扩散较好的时段。", c: "#8E8E96" });
      cards.push({ t: "敏感人群", d: "心血管/呼吸系统疾病患者、老人、儿童风险更高，症状加重应就医。", c: "#8F3F97" });
    } else {
      cards.push({ t: "户外运动", d: "按等级适量调整，重度以上停止户外锻炼。", c: "#FF7E00" });
      cards.push({ t: "口罩", d: "视首要污染物而定：颗粒物有效，气态污染物无效。", c: "#8E8E96" });
      cards.push({ t: "开窗", d: "避开交通高峰时段通风。", c: "#8E8E96" });
      cards.push({ t: "敏感人群", d: "关注自身症状，必要时减少外出。", c: "#8F3F97" });
    }

    var note = v.kind === "cn" ? "" :
      '<div style="margin-top:10px;font-size:11.5px;color:var(--ink3)">' +
      "当前视图为" + esc(v.label) + "，但健康建议依据 HJ 633—2026 的中国 AQI " + n.cn.aqi +
      "（" + cnLevel.name + "）。不同标准的数值不可直接比较。</div>";

    return '' +
      "<section>" +
        '<div class="shead"><h2>健康指引</h2>' +
          "<p>依据 HJ 633—2026 表 1、表 2，按首要污染物分型</p></div>" +
        '<div class="adv">' +
          cards.map(function (k) {
            return '<div class="advcard"><div class="at"><span class="dot" style="background:' + k.c + '"></span>' +
              k.t + "</div><p>" + k.d + "</p></div>";
          }).join("") +
        "</div>" +
        '<div class="levelnote">' +
          "<b>等级说明（" + cnLevel.name + "）</b>" +
          '<div class="swatches">' +
            E.LEVELS.map(function (l) {
              return '<span class="sw"><i style="background:' + l.color + '"></i>' + l.name + "</span>";
            }).join("") +
          "</div>" +
          "<span style='color:var(--ink3)'>" + E.HEALTH_TEXT[cnLevel.name] + "</span>" +
          note +
        "</div>" +
      "</section>";
  }

  function aboutHTML() {
    return '' +
      '<section id="about">' +
        '<div class="shead"><h2>方法与局限</h2><p>读数字之前请先读这一节</p></div>' +
        '<div class="colophon" style="padding:0">' +
          "<p><b>数据来源。</b>空气质量与气象来自 Open-Meteo（免 key、CORS 开放）。" +
          "空气质量底层是 CAMS 全球预报模式，中国区水平分辨率约 40 km，属<b>模式估算</b>，不是地面监测站实测。" +
          "地面站数据需自行申请 WAQI token，按坐标取最近站，来源为各地环保监测中心与国家城市空气质量实时发布平台。</p>" +
          "<p style='margin-top:10px'><b>中国 AQI 是本站自算的。</b>按 HJ 633—2026 式(1)(2) 逐项计算 IAQI 再取最大值，" +
          "结果向上取整；SO₂/NO₂/CO/O₃ 用 1 小时平均列，颗粒物按 4.2.4 用日平均限值查 1 小时浓度。" +
          "与 2012 版的唯一差别是 IAQI=100 行：PM₁₀ 150→120、PM₂.₅ 75→60，因此同一浓度在新标准下 AQI 更高。" +
          "表值转录与四源交叉验证见仓库 <code>docs/AQI-STANDARD.md</code>。</p>" +
          "<p style='margin-top:10px'><b>地面站浓度是逆推的。</b>WAQI 返回的是 US EPA 分指数而非浓度，" +
          "本站按 EPA 分段表反推 μg/m³。这一步引入取整误差（±0.5 档），且 EPA 与 HJ 的断点不同 —— " +
          "所以「模型 92 vs 实测 24」这类对比只能看量级，不能当精确比值。</p>" +
          "<p style='margin-top:10px'><b>没做的事。</b>不采集任何个人信息、不做埋点、不设后端。" +
          "唯一写入 localStorage 的是你自己的收藏、token 与上次查看的城市。" +
          "WAQI token 只发往 api.waqi.info，不经过本站任何代码路径之外的地方；" +
          "但它存在浏览器里，公共电脑上请不要填写。</p>" +
          "<p style='margin-top:10px'><b>不会做的事。</b>不调用任何需要绕过签名/鉴权的私有接口。" +
          "本项目早期调研过某商业 App 的私有 API，结论是<b>不使用</b>：它是聚合层，上游本就是公开数据源，" +
          "绕签既不合规也无增益。审计记录见 <code>docs/UPSTREAM-AUDIT.md</code>。</p>" +
          "<p style='margin-top:14px;color:var(--ink3)'>" +
          "离线快照" + (isSnapshotCity() ? "（表中第三行）" : "") + "为 2026-12-06 研究阶段的一次性抓取，仅北京，" +
          "已明确标注「非实时」，不含任何凭据。</p>" +
        "</div>" +
      "</section>";
  }

  /* ----------------------------------------------------------- 侧栏渲染 */
  function renderSources() {
    var el = $("#srcpan");
    if (!el) return;
    var st = state.data ? E.stationRaw(state.waqi) : null;
    el.innerHTML = [
      srcRow(state.data ? "on" : "", "Open-Meteo CAMS", state.data ? "在线" : "…"),
      srcRow(st ? "on" : "", "WAQI 地面站", st ? "在线" : (state.token ? "无覆盖" : "未配置")),
      srcRow(state.wx ? "on" : "", "气象 / 风场", state.wx ? "在线" : (state.wxErr ? "失败" : "…"))
    ].join("");
  }
  function srcRow(cls, name, val) {
    return '<div class="srcrow"><span class="dot ' + cls + '"></span><b>' + name +
      "</b><span>" + esc(val) + "</span></div>";
  }

  function renderStdButtons() {
    $$("#stdseg button").forEach(function (b) {
      b.setAttribute("aria-pressed", b.dataset.std === state.std ? "true" : "false");
    });
  }

  function renderFavs() {
    var el = $("#favs");
    if (!el) return;
    if (!state.favs.length) {
      el.innerHTML = '<div class="hint">按 S 键或点下方按钮收藏当前城市</div>';
      return;
    }
    el.innerHTML = state.favs.map(function (f, i) {
      var on = Math.abs(f.lat - state.lat) < 0.01 && Math.abs(f.lon - state.lon) < 0.01;
      var dot = f.color || "#ddd";
      return '<div class="fav' + (on ? " on" : "") + '">' +
        '<button type="button" class="favgo" data-i="' + i + '" style="display:flex;align-items:center;gap:8px;flex:1;text-align:left;min-width:0">' +
          '<span class="dot" style="background:' + dot + ';width:7px;height:7px;border-radius:50%;flex:none"></span>' +
          '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(f.city) + "</span>" +
          "<em>" + (f.aqi == null ? "" : f.aqi) + "</em>" +
        "</button>" +
        '<button type="button" class="x" data-del="' + i + '" aria-label="移除 ' + esc(f.city) + '">×</button>' +
      "</div>";
    }).join("");
  }

  /* ---------------------------------------------------------- 趋势图绘制 */
  var CHART_FIELDS = { pm25: "pm2_5", pm10: "pm10", o3: "ozone" };
  var THRESHOLD = { pm25: 60, pm10: 120, o3: 160 };
  var chartState = { field: "pm25", n: null, boundEl: null, resizeBound: false };

  /* 把轴分成 parts 等份，每份取整到「好看」的步长，避免 13 / 38 / 169 这种刻度。
     直接从 maxVal 算步长（而不是先 niceMax 再除），否则 26 会被顶到 80，
     数据挤在底部三分之一，白浪费纵向空间。 */
  function niceTicks(maxVal, parts) {
    parts = parts || 4;
    var raw = maxVal / parts;
    var mag = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-6))));
    var cands = [1, 2, 2.5, 5, 10];
    var step = mag * 10;
    for (var i = 0; i < cands.length; i++) {
      if (cands[i] * mag >= raw) { step = cands[i] * mag; break; }
    }
    var ticks = [];
    for (var k = 0; k <= parts; k++) ticks.push(step * k);
    return { top: step * parts, ticks: ticks };
  }

  function drawChart() {
    var svg = $("#chart");
    var n = chartState.n;
    if (!svg || !n || !n.hourly) return;
    var field = chartState.field;
    var series = n.hourly[CHART_FIELDS[field]];
    var times = n.hourly.time;
    if (!series || !times || !times.length) {
      svg.innerHTML = '<text x="50%" y="50%" text-anchor="middle" font-size="12" fill="#8E8E96">该污染物无时序数据</text>';
      return;
    }

    var rect = svg.getBoundingClientRect();
    var W = Math.max(320, Math.round(rect.width || 900));
    var H = Math.max(170, Math.round(rect.height || 250));
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("preserveAspectRatio", "none");

    var PL = 52, PR = 18, PT = 22, PB = 30;
    var ni = nowIndex(n.hourly, n.ts);
    var maxRaw = 10;
    series.forEach(function (v) { if (v != null && v > maxRaw) maxRaw = v; });
    var axis = niceTicks(maxRaw * 1.12, 4);
    var top = axis.top;

    var x = function (i) { return PL + i / Math.max(1, times.length - 1) * (W - PL - PR); };
    var y = function (v) { return PT + (1 - v / top) * (H - PT - PB); };

    var hist = "", fc = "", areaPts = [];
    series.forEach(function (v, i) {
      if (v == null) return;
      var px = x(i).toFixed(1), py = y(v).toFixed(1);
      if (i <= ni) { hist += (hist ? " L" : "M") + px + " " + py; areaPts.push([px, py]); }
      if (i >= ni) fc += (fc ? " L" : "M") + px + " " + py;
    });
    var area = "";
    if (areaPts.length > 1) {
      area = "M" + areaPts[0][0] + " " + (H - PB) +
        areaPts.map(function (p) { return " L" + p[0] + " " + p[1]; }).join("") +
        " L" + areaPts[areaPts.length - 1][0] + " " + (H - PB) + " Z";
    }

    var ticks = axis.ticks;
    var step = Math.max(1, Math.ceil(times.length / (W < 520 ? 4 : 7)));
    var labels = [];
    for (var i = 0; i < times.length; i += step) {
      labels.push({ x: x(i), t: fmtCityTime(times[i], n.tzOff, false) });
    }

    var th = THRESHOLD[field];
    var thY = th != null && th <= top ? y(th) : null;

    svg.innerHTML = "" +
      '<defs><linearGradient id="ag" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="#16161A" stop-opacity=".13"/>' +
        '<stop offset="100%" stop-color="#16161A" stop-opacity="0"/>' +
      "</linearGradient></defs>" +
      '<rect x="' + x(ni).toFixed(1) + '" y="' + PT + '" width="' + Math.max(0, W - PR - x(ni)).toFixed(1) +
        '" height="' + (H - PT - PB) + '" fill="#8E8E96" opacity=".06"/>' +
      ticks.map(function (t) {
        var yy = y(t).toFixed(1);
        return '<line x1="' + PL + '" y1="' + yy + '" x2="' + (W - PR) + '" y2="' + yy + '" stroke="#F0EEE8" stroke-width="1"/>' +
          '<text class="ytick" x="' + (PL - 9) + '" y="' + (Number(yy) + 3.5).toFixed(1) +
          '" text-anchor="end" font-size="10" fill="#8E8E96" font-family="ui-monospace,monospace">' + Math.round(t) + "</text>";
      }).join("") +
      '<line x1="' + x(ni).toFixed(1) + '" y1="' + PT + '" x2="' + x(ni).toFixed(1) + '" y2="' + (H - PB) +
        '" stroke="#C9C6BC" stroke-width="1" stroke-dasharray="3 3"/>' +
      '<text x="' + (x(ni) + 5).toFixed(1) + '" y="' + (PT + 11) +
        '" font-size="9.5" fill="#8E8E96" font-family="ui-monospace,monospace">现在</text>' +
      '<text x="' + (W - PR - 2) + '" y="' + (PT + 11) +
        '" text-anchor="end" font-size="9.5" fill="#8E8E96" font-family="ui-monospace,monospace">预报</text>' +
      (thY != null
        ? '<line x1="' + PL + '" y1="' + thY.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + thY.toFixed(1) +
            '" stroke="#FF7E00" stroke-width="1" stroke-dasharray="2 4"/>' +
          '<text x="' + (PL + 4) + '" y="' + (thY - 5).toFixed(1) +
            '" font-size="9.5" fill="#B25A00" font-family="ui-monospace,monospace">IAQI 100 · ' + th + " μg/m³</text>"
        : "") +
      '<path d="' + area + '" fill="url(#ag)"/>' +
      '<path d="' + hist + '" fill="none" stroke="#16161A" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<path d="' + fc + '" fill="none" stroke="#6E6E78" stroke-width="2" stroke-dasharray="6 4" stroke-linejoin="round" stroke-linecap="round"/>' +
      labels.map(function (l) {
        return '<text x="' + l.x.toFixed(1) + '" y="' + (H - 9) +
          '" text-anchor="middle" font-size="10" fill="#8E8E96" font-family="ui-monospace,monospace">' + l.t + "</text>";
      }).join("") +
      '<line id="hoverline" x1="0" y1="' + PT + '" x2="0" y2="' + (H - PB) + '" stroke="#16161A" stroke-width="1" opacity="0"/>';

    svg._geom = { W: W, H: H, PL: PL, PR: PR, ni: ni, times: times, series: series, x: x, y: y };
  }

  function bindChart(n) {
    chartState.n = n;
    chartState.field = "pm25";
    $$(".chipsel").forEach(function (b) {
      b.setAttribute("aria-pressed", b.dataset.p === "pm25" ? "true" : "false");
      b.onclick = function () {
        chartState.field = b.dataset.p;
        $$(".chipsel").forEach(function (o) {
          o.setAttribute("aria-pressed", o === b ? "true" : "false");
        });
        drawChart();
      };
    });

    var svg = $("#chart");
    /* render() 会整体替换 main.innerHTML，所以 #chart 是每次新建的元素。
       监听器必须绑定在「当前这个 svg」上，否则第二次渲染后 hover 就失效。 */
    if (svg && chartState.boundEl !== svg) {
      chartState.boundEl = svg;
      var move = function (ev) {
        var g = svg._geom;
        var tip = $("#tip");
        if (!g || !tip) return;
        var r = svg.getBoundingClientRect();
        var cx = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
        var ratio = g.W / Math.max(1, r.width);
        var mx = cx * ratio;
        var idx = Math.round((mx - g.PL) / ((g.W - g.PL - g.PR) / Math.max(1, g.times.length - 1)));
        if (idx < 0 || idx >= g.times.length || g.series[idx] == null) { tip.style.opacity = 0; return; }
        var d = cityDate(g.times[idx], n.tzOff);
        var p2 = function (x2) { return String(x2).padStart(2, "0"); };
        tip.innerHTML = (d.getUTCMonth() + 1) + "/" + d.getUTCDate() + " " +
          p2(d.getUTCHours()) + ":00" + (idx <= g.ni ? " · 回溯" : " · 预报") +
          "<br><b>" + g.series[idx].toFixed(1) + "</b> μg/m³";
        var hx = g.x(idx) / ratio;
        tip.style.left = Math.min(Math.max(hx + 10, 4), r.width - 130) + "px";
        tip.style.top = Math.max(4, g.y(g.series[idx]) / (g.H / r.height) - 46) + "px";
        tip.style.opacity = 1;
        var hl = $("#hoverline");
        if (hl) {
          hl.setAttribute("x1", g.x(idx).toFixed(1));
          hl.setAttribute("x2", g.x(idx).toFixed(1));
          hl.setAttribute("opacity", ".25");
        }
      };
      svg.addEventListener("pointermove", move);
      svg.addEventListener("pointerdown", move);
      svg.addEventListener("pointerleave", function () {
        var tip = $("#tip"); if (tip) tip.style.opacity = 0;
        var hl = $("#hoverline"); if (hl) hl.setAttribute("opacity", "0");
      });
    }
    drawChart();

    /* resize 只注册一次；原实现每次 render 都覆盖 window.onresize，
       并且递归调用 bindChart，切城市几次后同一事件会触发多次重绘。 */
    if (!chartState.resizeBound) {
      chartState.resizeBound = true;
      var t = null;
      window.addEventListener("resize", function () {
        clearTimeout(t);
        t = setTimeout(function () { if (chartState.n) drawChart(); }, 120);
      });
    }
  }

  /* ------------------------------------------------------------- 取数流程 */
  function load() {
    var mySeq = ++state.seq;          /* 竞态哨兵：只有最后一次请求能写回状态 */
    state.loading = true;
    state.err = null;
    state.wxErr = null;
    render();

    var jobs = [
      A.fetchAir(state.lat, state.lon).then(function (d) {
        if (mySeq !== state.seq) return;
        if (!d || !d.current) throw new Error("响应缺少 current 字段");
        state.data = d;
        if (typeof d.utc_offset_seconds === "number") state.tzOff = d.utc_offset_seconds;
      }).catch(function (e) {
        if (mySeq !== state.seq) return;
        state.data = null;
        state.err = "空气质量： " + (e.message || e);
      }),
      A.fetchWeather(state.lat, state.lon).then(function (d) {
        if (mySeq !== state.seq) return;
        state.wx = d;
      }).catch(function (e) {
        if (mySeq !== state.seq) return;
        state.wx = null;
        state.wxErr = e.message || String(e);
      }),
      A.fetchWaqi(state.lat, state.lon, state.token).then(function (d) {
        if (mySeq !== state.seq) return;
        state.waqi = d;
      })
    ];

    return Promise.all(jobs).then(function () {
      if (mySeq !== state.seq) return;   /* 已经被更新的请求取代，直接丢弃本次结果 */
      state.loading = false;
      render();
      renderFavs();
      persistLast();
      if (state.data) updateFavoriteValue();
    });
  }

  function persistLast() {
    lsSet(LS.last, JSON.stringify({
      lat: state.lat, lon: state.lon, city: state.city,
      admin: state.admin, tzOff: state.tzOff
    }));
  }

  function updateFavoriteValue() {
    var n = norm();
    if (!n) return;
    var changed = false;
    state.favs.forEach(function (f) {
      if (Math.abs(f.lat - state.lat) < 0.01 && Math.abs(f.lon - state.lon) < 0.01) {
        f.aqi = n.cn.aqi; f.color = E.levelOf(n.cn.aqi).color; changed = true;
      }
    });
    if (changed) {
      lsSet(LS.favs, JSON.stringify(state.favs));
      renderFavs();
    }
  }

  function goTo(lat, lon, city, admin) {
    state.lat = lat; state.lon = lon;
    state.city = city || "未知地点";
    state.admin = admin || "";
    state.data = null; state.wx = null; state.waqi = null;
    try { history.replaceState(null, "", "?lat=" + lat.toFixed(4) + "&lon=" + lon.toFixed(4) +
      "&city=" + encodeURIComponent(state.city) + (state.std !== "cn" ? "&std=" + state.std : "")); } catch (e) {}
    load();
  }

  /* ---------------------------------------------------------------- 事件 */
  $$("#stdseg button").forEach(function (b) {
    b.onclick = function () {
      state.std = b.dataset.std;
      lsSet(LS.std, state.std);
      renderStdButtons();
      render();
      renderFavs();
    };
  });

  var searchTimer = null;
  var searchSeq = 0;

  $("#q").addEventListener("input", function (e) {
    clearTimeout(searchTimer);
    var v = e.target.value.trim();
    var box = $("#sugg");
    if (!v) { box.classList.remove("on"); box.innerHTML = ""; return; }
    searchTimer = setTimeout(function () {
      var my = ++searchSeq;
      A.searchPlaces(v).then(function (list) {
        if (my !== searchSeq) return;
        if (!list.length) {
          box.innerHTML = '<div class="empty">没有找到匹配的城市</div>';
          box.classList.add("on");
          return;
        }
        box.innerHTML = list.map(function (c, i) {
          var where = [c.admin1, c.country].filter(Boolean).join(" · ");
          return '<div data-i="' + i + '" role="option" tabindex="0">' +
            "<span style='color:var(--ink)'>" + esc(c.name) + "</span>" +
            "<span>" + esc(where) + "</span></div>";
        }).join("");
        box.classList.add("on");
        $$("div[data-i]", box).forEach(function (d) {
          var pickOne = function () {
            var c = list[+d.dataset.i];
            box.classList.remove("on");
            $("#q").value = "";
            goTo(c.latitude, c.longitude, c.name, [c.admin1, c.country].filter(Boolean).join(" · "));
          };
          d.onclick = pickOne;
          d.onkeydown = function (ev) { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pickOne(); } };
        });
      }).catch(function () {
        if (my !== searchSeq) return;
        box.innerHTML = '<div class="empty">搜索服务不可用，请稍后重试</div>';
        box.classList.add("on");
      });
    }, 260);
  });

  document.addEventListener("click", function (e) {
    if (!e.target.closest(".search")) $("#sugg").classList.remove("on");
  });

  $("#tokbtn").onclick = function () {
    var v = $("#tok").value.trim();
    state.token = v;
    if (v) lsSet(LS.token, v); else { try { localStorage.removeItem(LS.token); } catch (e) {} }
    load();
  };

  /* 移动端才显示这个折叠开关；桌面端 CSS 直接不渲染按钮 */
  var advBtn = $("#advtoggle");
  if (advBtn) {
    advBtn.onclick = function () {
      var opened = document.querySelector("aside").classList.toggle("adv-open");
      advBtn.setAttribute("aria-expanded", opened ? "true" : "false");
      advBtn.textContent = opened ? "收起数据源设置" : "数据源状态与 token";
    };
  }

  $("#favs").addEventListener("click", function (e) {
    var del = e.target.closest("[data-del]");
    if (del) {
      state.favs.splice(+del.dataset.del, 1);
      lsSet(LS.favs, JSON.stringify(state.favs));
      renderFavs();
      return;
    }
    var go = e.target.closest("[data-i]");
    if (go) {
      var f = state.favs[+go.dataset.i];
      if (f) goTo(f.lat, f.lon, f.city, f.admin);
    }
  });

  function toggleFav() {
    var n = norm();
    if (!n) return;
    var same = function (f) { return Math.abs(f.lat - state.lat) < 0.01 && Math.abs(f.lon - state.lon) < 0.01; };
    var idx = state.favs.findIndex(same);
    if (idx >= 0) state.favs.splice(idx, 1);
    else {
      state.favs.unshift({
        city: state.city, admin: state.admin, lat: state.lat, lon: state.lon,
        tzOff: n.tzOff, aqi: n.cn.aqi, color: E.levelOf(n.cn.aqi).color
      });
      state.favs = state.favs.slice(0, 8);
    }
    lsSet(LS.favs, JSON.stringify(state.favs));
    renderFavs();
  }

  document.addEventListener("keydown", function (e) {
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) ||
      document.activeElement.isContentEditable;
    if (typing) return;
    if ((e.key === "s" || e.key === "S") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      toggleFav();
    }
  });

  /* 首屏 */
  if (state.token) $("#tok").value = state.token;
  renderFavs();
  state.loading = true;
  load();
})();
