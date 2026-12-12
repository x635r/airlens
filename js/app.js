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
    std: "airlens.std",
    located: "airlens.located"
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

  /* 上游给两种时区信息：
       utc_offset_seconds —— 只有「当前时刻」一个值。跨夏令时（DST）的 5 天窗口里，
                            另一侧的 1 小时会算错。
       timezone           —— IANA 名称（如 "America/New_York"），配合 Intl 可以算出
                            每个时刻各自的真实偏移，DST 切换前后都对。
     优先用后者；老浏览器不支持 Intl 时区时退回前者。 */
  var TZ_FMT_CACHE = {};
  function tzFormatter(tz) {
    if (TZ_FMT_CACHE[tz] !== undefined) return TZ_FMT_CACHE[tz];
    var f = null;
    if (tz) {
      try {
        f = new Intl.DateTimeFormat("en-CA", {
          timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hour12: false
        });
        f.format(new Date());       // 立刻试一次，不支持会抛
      } catch (e) { f = null; }
    }
    TZ_FMT_CACHE[tz] = f;
    return f;
  }

  /* 把 UTC 秒 + 时区信息渲染成 {m, d, hh, mm}。tz 优先，offset 兜底。 */
  function cityParts(ts, tzOff, tz) {
    var f = tzFormatter(tz);
    if (f) {
      var parts = f.formatToParts(new Date(ts * 1000));
      var g = {};
      for (var i = 0; i < parts.length; i++) g[parts[i].type] = parts[i].value;
      /* hour12:false 在部分引擎里会把午夜给成 "24"，归一成 "00" */
      var hh = g.hour === "24" ? "00" : g.hour;
      return { m: String(+g.month), d: String(+g.day), hh: hh, mm: g.minute };
    }
    var d2 = new Date((ts + (tzOff || 0)) * 1000);
    return {
      m: String(d2.getUTCMonth() + 1),
      d: String(d2.getUTCDate()),
      hh: String(d2.getUTCHours()).padStart(2, "0"),
      mm: String(d2.getUTCMinutes()).padStart(2, "0")
    };
  }

  function fmtCityTime(ts, tzOff, withHour, tz) {
    if (ts == null) return "–";
    var p = cityParts(ts, tzOff, tz);
    var s = p.m + "/" + p.d;
    if (withHour !== false) s += " " + p.hh + ":" + p.mm;
    return s;
  }
  function tzLabel(offSec, tz) {
    if (tz) return tz;
    var h = (offSec || 0) / 3600;
    var sign = h < 0 ? "−" : "+";
    var abs = Math.abs(h);
    var hh = Math.floor(abs), mm = Math.round((abs - hh) * 60);
    return "UTC" + sign + hh + (mm ? ":" + String(mm).padStart(2, "0") : "");
  }

  /* ---------------------------------------------------------------- 状态 */
  var state = {
    /* 默认位置只是兜底，实际启动时会尝试 IP 定位覆盖掉它。
       刻意不写死在某个真实城市 —— 那会让「默认城市」变成一种无声的偏见。 */
    lat: 39.906214, lon: 116.3977, city: "北京", admin: "中国",
    tzOff: 8 * 3600, tz: "Asia/Shanghai",
    std: "cn",
    data: null, wx: null, waqi: null, waqiReason: null, waqiIsDemo: false,
    err: null, wxErr: null,
    loading: false,
    token: lsGet(LS.token) || "",
    favs: [],
    seq: 0,
    /* 位置来源：url / saved / ip / browser / default，用来决定要不要显示「定位」提示 */
    locSource: "default"
  };

  /* 收藏：{city, admin, lat, lon, tzOff, aqi, level} */
  (function loadFavs() {
    var raw = lsJSON(LS.favs, []);
    if (!Array.isArray(raw)) raw = [];
    state.favs = raw.filter(function (f) {
      return f && typeof f.lat === "number" && typeof f.lon === "number" && f.city;
    }).slice(0, 8);
  })();

  /* 启动位置优先级：URL 参数 > 上次访问 > 访客实际位置 > 内置兜底。
     前两者是「用户已经表达过的意图」，必须尊重；只有都没有时才去猜他在哪。 */
  var boot = { lat: null, lon: null, city: "", admin: "", tzOff: null, tz: "" };
  var hasUrlLoc = false;
  try {
    var u = new URLSearchParams(window.location.search);
    if (u.get("lat") && u.get("lon")) {
      boot.lat = parseFloat(u.get("lat"));
      boot.lon = parseFloat(u.get("lon"));
      boot.city = (u.get("city") || "自定义地点").slice(0, 40);
      boot.admin = (u.get("admin") || "").slice(0, 60);
      hasUrlLoc = true;
      state.std = ["cn", "us", "eu", "raw"].indexOf(u.get("std")) >= 0 ? u.get("std") : state.std;
    }
  } catch (e) { /* 老浏览器没有 URLSearchParams，忽略 */ }

  if (boot.lat == null || !isFinite(boot.lat)) {
    var last = lsJSON(LS.last, null);
    if (last && typeof last.lat === "number") {
      boot.lat = last.lat; boot.lon = last.lon;
      boot.city = last.city || state.city; boot.admin = last.admin || "";
      boot.tzOff = typeof last.tzOff === "number" ? last.tzOff : null;
      boot.tz = typeof last.tz === "string" ? last.tz : "";
    }
  }
  if (boot.lat != null && isFinite(boot.lat) && isFinite(boot.lon)) {
    state.lat = boot.lat; state.lon = boot.lon;
    state.city = boot.city || state.city;
    state.admin = boot.admin || "";
    if (typeof boot.tzOff === "number") state.tzOff = boot.tzOff;
    if (boot.tz) state.tz = boot.tz;
    state.locSource = hasUrlLoc ? "url" : "saved";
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
      /* hasData 为 false 表示六项污染物一个都没拿到。此时 cn.aqi 仍是 0，
         直接渲染会变成「0 · 优 · 绿色」—— 把「没有数据」说成「空气很好」，
         是这个项目最不能犯的错。所有渲染分支都必须先看这个标志。 */
      hasData: cn.valid > 0,
      us: num(d.current.us_aqi),
      eu: num(d.current.european_aqi),
      ts: d.current.time,
      tzOff: off,
      tz: d.timezone || "",
      hourly: d.hourly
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
    if (!n) {
      main.innerHTML = '<div class="loading" style="color:var(--bad)">' +
        '<div class="big">响应格式异常</div><div>上游返回了数据但缺少 current 字段。</div>' +
        '<button type="button" id="retry">重试</button></div>';
      var r2 = $("#retry");
      if (r2) r2.onclick = load;
      return;
    }

    /* 无有效污染物：不显示 AQI / 等级 / 色带，改为明确说明「这里没有数据」。
       典型场景是海洋、极地、或上游对该网格点返回全 null。 */
    if (!n.hasData) {
      main.innerHTML = noDataHTML(n) + aboutHTML();
      return;
    }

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

  function noDataHTML(n) {
    return '' +
      '<div class="hero" style="--tint:#C9C6BC">' +
        '<div class="cityline">' +
          "<h1>" + esc(state.city) + "</h1>" +
          '<span class="meta">' + metaLine(state.admin, n) + "</span>" +
          '<span class="trust na"><span class="dot"></span>无数据</span>' +
        "</div>" +
        '<div class="bignum"><div class="numwrap">' +
          '<div class="num" style="color:var(--ink3)">—</div>' +
          '<div class="numlab">' +
            "<b style='color:var(--ink3)'>无可用数据</b>" +
            '<span class="stdtag">上游对该坐标未返回污染物浓度</span>' +
          "</div>" +
        "</div></div>" +
      "</div>" +
      "<section>" +
        '<div class="shead"><h2>为什么没有数据</h2></div>' +
        '<div class="warnwrap">' +
          '<div class="warn"><div>Open-Meteo 的 CAMS 网格在<b>海洋、极地、部分高原与荒漠</b>区域不提供空气质量字段，' +
          "返回的六项浓度全是 null。这是覆盖范围的边界，不是本站出错。</div></div>" +
          '<div class="warn"><div>可以试试搜索附近的城市，或换一个坐标。' +
          "如果这里有地面监测站，填入 WAQI token 后也能看到实测值。</div></div>" +
        "</div>" +
      "</section>";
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
     这是整个页面的核心判断，也是原版最容易被误读成「AQI 35 空气优」的地方。
     注意 st.pm25 可能是 0（清洁站），不能用真值判断；只要 st 存在且 pm25 非 null 就算有地面数据。 */
  function trustInfo(n) {
    var st = E.stationRaw(state.waqi);
    var modelOk = n.raw.pm25 != null;
    if (!st || !modelOk) {
      return {
        k: "na",
        label: "单源 · 无法交叉验证",
        title: "只有 CAMS 模型值。它是模式估算，不是地面监测站实测。"
      };
    }
    if (st.pm25 === 0) {
      return { k: "hi", label: "双源 · 地面站读数为 0", title: "地面站报告 PM₂.₅ 为 0，无法计算百分比偏差。" };
    }
    var dev = Math.abs(n.raw.pm25 - st.pm25) / st.pm25 * 100;
    if (dev <= 20) return { k: "hi", label: "双源一致 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差在 ±20% 内。" };
    if (dev <= 40) return { k: "mid", label: "中度偏离 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差 20–40%，处可接受范围边缘。" };
    return { k: "lo", label: "显著偏离 · 偏差 " + dev.toFixed(0) + "%", title: "模型与地面站偏差超过 40%，应优先参考地面站。" };
  }

  /* 城市下面那行副标题：有行政区就「省 · 国家 · 时间」，没有就只显示时间。
     空 admin 时不要留一个孤零零的「—」，那是视觉噪音。 */
  function metaLine(admin, n) {
    var parts = [];
    if (admin) parts.push(esc(admin));
    if (n && n.ts) parts.push(fmtCityTime(n.ts, n.tzOff, true, n.tz));
    return parts.join(" · ") || "—";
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
    metrics.push('<div class="metric"><span>数据时刻</span><b>' + fmtCityTime(n.ts, n.tzOff, true, n.tz) + "</b></div>");
    if (wx) {
      metrics.push('<div class="metric"><span>气温 / 湿度</span><b>' + fmt(wx.temperature_2m, 1) + " °C · " + fmt(wx.relative_humidity_2m) + " %</b></div>");
      metrics.push('<div class="metric"><span>风速 / 风向</span><b>' + fmt(wx.wind_speed_10m, 1) + " m/s · " + fmt(wx.wind_direction_10m) + "°</b></div>");
    }
    metrics.push('<div class="metric"><span>时区</span><b>' + tzLabel(n.tzOff, n.tz) + "</b></div>");

    return '' +
      '<div class="hero" style="--tint:' + L.color + '">' +
        '<div class="cityline">' +
          "<h1>" + esc(state.city) + "</h1>" +
          '<span class="meta">' + metaLine(state.admin, n) + "</span>" +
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
          '<div class="scalewrap">' +
            '<div class="scalebar">' +
              v.axis.levels.map(function (l) { return '<i style="--c:' + l.color + '"></i>'; }).join("") +
            "</div>" +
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
    var dev = (st && st.pm25 > 0 && n.raw.pm25 != null)
      ? Math.abs(n.raw.pm25 - st.pm25) / st.pm25 * 100 : null;

    var rows = [];
    rows.push('<div class="discrow">' +
      '<div class="name"><span class="dot" style="background:#16161A"></span>Open-Meteo / CAMS</div>' +
      '<div><div class="v">' + fmt(n.raw.pm25) + '</div><div class="s">μg/m³</div></div>' +
      '<div><div class="v t">卫星 + 模式</div><div class="s">全球约 40 km 网格</div></div>' +
      '<div><div class="v t" style="color:var(--ok)">已获取</div><div class="s">' + fmtCityTime(n.ts, n.tzOff, true, n.tz) + "</div></div>" +
    "</div>");

    rows.push('<div class="discrow">' +
      '<div class="name"><span class="dot" style="background:#0B7A3B"></span>WAQI 地面站' +
        (state.waqiIsDemo ? '<i class="demo-tag">演示</i>' : "") + '</div>' +
      (st
        ? '<div><div class="v">' + fmt(st.pm25) + '</div><div class="s">μg/m³ · 由分指数逆推</div></div>' +
          '<div><div class="v t">地面实测</div><div class="s">' + esc(st.station || "最近站") + "</div></div>" +
          '<div><div class="v t" style="color:var(--ok)">已获取</div><div class="s">' + esc(st.time || "") + "</div></div>"
        : '<div><div class="na">未接入</div></div>' +
          '<div><div class="v t">地面实测</div><div class="s">' + waqiReasonShort() + "</div></div>" +
          '<div><div class="na">' + waqiReasonLong() + "</div></div>") +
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
        extraSignalsHTML(n) +
      "</section>";
  }

  /* 两个不属于「浓度」但能解释污染的独立信号。
     它们不参与 AQI 计算，只回答「这些颗粒物是从哪来的」。 */
  function extraSignalsHTML(n) {
    var c = state.data && state.data.current;
    if (!c) return "";
    var dust = c.dust, aod = c.aerosol_optical_depth;
    if (dust == null && aod == null) return "";

    var items = [];
    if (dust != null) items.push({
      k: "沙尘",
      v: fmt(dust, 1) + " μg/m³",
      d: dust >= 50 ? "沙尘占比高，污染可能来自远程传输而非本地排放"
        : dust >= 20 ? "有沙尘贡献，但不占主导"
        : "沙尘贡献很小，颗粒物主要来自本地与区域排放"
    });
    if (aod != null) items.push({
      k: "气溶胶光学厚度",
      v: fmt(aod, 2),
      d: aod >= 1 ? "整层大气浑浊（可能含高空烟尘/沙尘层）"
        : aod >= 0.4 ? "中等浑浊"
        : "大气较通透"
    });

    return '<div class="signals">' +
      '<div class="signals-h">独立信号 · 帮助判断污染来源（不参与 AQI 计算）</div>' +
      items.map(function (x) {
        return '<div class="sigitem"><span>' + x.k + "</span><b>" + x.v + "</b><em>" + x.d + "</em></div>";
      }).join("") +
      "</div>";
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

  /* WAQI 的失败原因要分开说：token 没填 / token 无效 / 附近无站 / 网络失败，
     对用户来说是四件完全不同的事。原实现一律显示「无此站」，会让人以为
     自己填对了 token 只是碰巧没覆盖。 */
  function waqiStatusText() {
    if (state.waqi) return state.waqiIsDemo ? "在线 · 演示" : "在线";
    switch (state.waqiReason) {
      case "no-token": return "未配置";
      case "bad-token": return "token 无效";
      case "http": return "请求失败";
      case "no-station": return "附近无站";
      default: return state.token ? "…" : "未配置";
    }
  }
  function waqiReasonShort() {
    switch (state.waqiReason) {
      case "no-token": return "需 token";
      case "bad-token": return "token 无效";
      case "http": return "请求失败";
      case "no-station": return "附近无站";
      default: return "—";
    }
  }
  function waqiReasonLong() {
    switch (state.waqiReason) {
      case "no-token": return "左侧填 token 可解锁";
      case "bad-token": return "检查左侧 token 是否正确";
      case "http": return "网络或上游限速，可稍后重试";
      case "no-station": return "该坐标附近无监测站";
      default: return "—";
    }
  }

  /* ----------------------------------------------------------- 侧栏渲染 */
  function renderSources() {
    var el = $("#srcpan");
    if (!el) return;
    var st = state.data ? E.stationRaw(state.waqi) : null;
    el.innerHTML = [
      srcRow(state.data ? "on" : "", "Open-Meteo CAMS", state.data ? "在线" : "…"),
      srcRow(st ? "on" : "", "WAQI 地面站", waqiStatusText()),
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

  /* 收藏里的 AQI 是「收藏那一刻」的值，不是实时值。
     原实现只显示数字，用户会以为它跟着变。所以非当前城市的数字旁加「时」上标，
     并用 title 说明；只有当前正在看的城市才跟着刷新。 */
  function renderFavs() {
    var el = $("#favs");
    if (!el) return;
    if (!state.favs.length) {
      el.innerHTML = '<div class="hint">按 S 键收藏当前城市</div>';
      return;
    }
    el.innerHTML = state.favs.map(function (f, i) {
      var on = Math.abs(f.lat - state.lat) < 0.01 && Math.abs(f.lon - state.lon) < 0.01;
      var dot = f.color || "#ddd";
      var aqiTxt = f.aqi == null ? "" : String(f.aqi);
      return '<div class="fav' + (on ? " on" : "") + '">' +
        '<button type="button" class="favgo" data-i="' + i + '" style="display:flex;align-items:center;gap:8px;flex:1;text-align:left;min-width:0">' +
          '<span class="dot" style="background:' + dot + ';width:7px;height:7px;border-radius:50%;flex:none"></span>' +
          '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(f.city) + "</span>" +
          '<em title="' + (on ? "当前查看城市的实时 AQI" : "收藏时记录的 AQI，不是实时值") + '">' +
            aqiTxt + (aqiTxt && !on ? '<i class="stale">时</i>' : "") + "</em>" +
        "</button>" +
        '<button type="button" class="x" data-del="' + i + '" aria-label="移除 ' + esc(f.city) + '">×</button>' +
      "</div>";
    }).join("");
  }

  /* ---------------------------------------------------------- 趋势图绘制 */
  var CHART_FIELDS = { pm25: "pm2_5", pm10: "pm10", o3: "ozone" };
  /* IAQI=100 对应的浓度，取自引擎 HJ 表（实时报口径）。
     不能写死：O₃ 的实时报用 1 小时平均列，IAQI 100 对应 200 μg/m³，
     而 8 小时平均列才是 160。写死 160 会让阈值线画在 IAQI 50 的位置上，
     与「IAQI 100」的标注自相矛盾。 */
  function thresholdOf(field) {
    var def = E.HJ[field];
    if (!def) return null;
    var i = def.iaqi.indexOf(100);
    return i >= 0 ? def.bp[i] : null;
  }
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
      labels.push({ x: x(i), t: fmtCityTime(times[i], n.tzOff, false, n.tz) });
    }

    /* 阈值线：超过轴顶时不画（否则 y(th) 为负，因为 SVG 设了 overflow:visible，
       线会画到图表外面去，看起来像别的区块的分隔线）。 */
    var th = thresholdOf(field);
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
          '<text x="' + (W - PR - 4) + '" y="' + (thY - 7).toFixed(1) +
            '" text-anchor="end" font-size="9.5" fill="#B25A00" font-family="ui-monospace,monospace"' +
            ' stroke="#fff" stroke-width="2.5" paint-order="stroke" stroke-linejoin="round"' +
            '>IAQI 100 · ' + th + " μg/m³</text>"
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
        var cp = cityParts(g.times[idx], n.tzOff, n.tz);
        tip.innerHTML = cp.m + "/" + cp.d + " " + cp.hh + ":" + cp.mm +
          (idx <= g.ni ? " · 回溯" : " · 预报") +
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
        if (d.timezone) state.tz = d.timezone;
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
      A.fetchWaqi(state.lat, state.lon, state.token).then(function (r) {
        if (mySeq !== state.seq) return;
        state.waqi = r ? r.data : null;
        state.waqiReason = r ? r.reason : null;
        state.waqiIsDemo = !!(r && r.isDemo);
      })
    ];

    return Promise.all(jobs).then(function () {
      if (mySeq !== state.seq) return;   /* 已经被更新的请求取代，直接丢弃本次结果 */
      state.loading = false;
      render();
      renderFavs();
      if (state.data) { persistLast(); updateFavoriteValue(); }
    });
  }

  function persistLast() {
    lsSet(LS.last, JSON.stringify({
      lat: state.lat, lon: state.lon, city: state.city,
      admin: state.admin, tzOff: state.tzOff, tz: state.tz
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
    /* 清掉上一城市的数据，否则在新请求返回前，页面会拿旧数据配新城市名
       （原站正是这样：切城市瞬间显示「成都 + 北京的数据」）。
       同时清掉 tzOff，避免新城市用旧城市的时区渲染。 */
    state.data = null; state.wx = null; state.waqi = null; state.waqiReason = null; state.waqiIsDemo = false;
    state.err = null; state.wxErr = null;
    state.tzOff = 0; state.tz = "";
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

  function setSuggOpen(open) {
    var box = $("#sugg");
    var combo = box && box.closest(".search");
    if (box) box.classList.toggle("on", !!open);
    /* combobox 的 aria-expanded 必须跟着下拉一起变，否则屏幕阅读器会一直认为它是收起的 */
    if (combo) combo.setAttribute("aria-expanded", open ? "true" : "false");
  }

  /* 一条搜索结果的 DOM。人口是区分「上海」与「上海村」的关键信号，必须显示；
     没有人口数据时明确写出来，而不是留空让人误以为是加载中。 */
  function suggRow(c, i, isExtra) {
    var where = [c.admin1, c.country].filter(Boolean).join(" · ");
    var pop = c.population
      ? (c.population >= 1e6
          ? Math.round(c.population / 1e4) + " 万人"
          : (c.population / 1e4).toFixed(1) + " 万人")
      : "无人口数据";
    return '<div data-i="' + i + '" role="option" tabindex="0"' +
      (isExtra ? ' class="sugg-extra"' : "") + '>' +
      "<span style='color:var(--ink)'>" + esc(c.name) + "</span>" +
      "<span class='sugg-meta'>" + esc(where) + " · " + esc(pop) + "</span></div>";
  }

  $("#q").addEventListener("input", function (e) {
    clearTimeout(searchTimer);
    var v = e.target.value.trim();
    var box = $("#sugg");
    if (!v) { setSuggOpen(false); box.innerHTML = ""; return; }
    searchTimer = setTimeout(function () {
      var my = ++searchSeq;
      A.searchPlaces(v).then(function (res) {
        if (my !== searchSeq) return;
        var list = (res && res.primary) || [];
        var extra = (res && res.extra) || [];
        if (!list.length) {
          box.innerHTML = '<div class="empty" role="option" aria-disabled="true">没有找到匹配的城市</div>';
          setSuggOpen(true);
          return;
        }
        var rows = list.map(function (c, i) { return suggRow(c, i); });

        /* 同名的小地名折叠起来：默认不占位置，但可展开 ——
           既不淹没主结果，也不隐藏信息。 */
        if (extra.length) {
          rows.push('<div class="sugg-more" data-more="1" role="option" tabindex="0">' +
            "另有 " + extra.length + " 个同名地点（人口数据缺失）<span>展开</span></div>");
          extra.forEach(function (c, i) { rows.push(suggRow(c, list.length + i, true)); });
        }
        box.innerHTML = rows.join("");
        setSuggOpen(true);
        /* 折叠项初始隐藏，点「展开」后才显示 */
        $$(".sugg-extra", box).forEach(function (n) { n.style.display = "none"; });

        $$("div[data-i]", box).forEach(function (d) {
          var pickOne = function () {
            var idx = +d.dataset.i;
            var c = idx < list.length ? list[idx] : extra[idx - list.length];
            setSuggOpen(false);
            $("#q").value = "";
            goTo(c.latitude, c.longitude, c.name, [c.admin1, c.country].filter(Boolean).join(" · "));
          };
          d.onclick = pickOne;
          d.onkeydown = function (ev) {
            if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); pickOne(); }
            else if (ev.key === "Escape") { setSuggOpen(false); $("#q").focus(); }
            else if (ev.key === "ArrowDown") {
              ev.preventDefault();
              var n = d.nextElementSibling;
              while (n && n.style.display === "none") n = n.nextElementSibling;
              if (n) n.focus();
            } else if (ev.key === "ArrowUp") {
              ev.preventDefault();
              var p = d.previousElementSibling;
              while (p && p.style.display === "none") p = p.previousElementSibling;
              if (p) p.focus(); else $("#q").focus();
            }
          };
        });
        var more = $(".sugg-more", box);
        if (more) {
          var toggleMore = function () {
            var open = more.dataset.open === "1";
            $$(".sugg-extra", box).forEach(function (n) { n.style.display = open ? "none" : "flex"; });
            more.dataset.open = open ? "0" : "1";
            more.lastChild.textContent = open ? "展开" : "收起";
          };
          more.onclick = toggleMore;
          more.onkeydown = function (e2) { if (e2.key === "Enter" || e2.key === " ") { e2.preventDefault(); toggleMore(); } };
        }
      }).catch(function () {
        if (my !== searchSeq) return;
        box.innerHTML = '<div class="empty" role="option" aria-disabled="true">搜索服务不可用，请稍后重试</div>';
        setSuggOpen(true);
      });
    }, 260);
  });

  document.addEventListener("click", function (e) {
    if (!e.target.closest(".search")) setSuggOpen(false);
  });

  $("#tokbtn").onclick = function () {
    var v = $("#tok").value.trim();
    state.token = v;
    if (v) lsSet(LS.token, v); else { try { localStorage.removeItem(LS.token); } catch (e) {} }
    load();
  };

  var locBtn = $("#locbtn");
  if (locBtn) locBtn.onclick = function () { locateExact(locBtn); };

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

  /* ------------------------------------------------------------ 首次定位
     只在「用户还没表达过位置偏好」时跑一次：URL 带了坐标、或上次访问记录存在，
     都说明用户已经选过地方，不该用 IP 把他拽回去。
     全程静默：失败不弹窗、不写错误状态，页面就用默认位置继续工作。

     三层兜底，前一层失败才试下一层：
       1. IP 定位（ipwho.is）—— 静默、快、城市级精度，作为主力
       2. 浏览器时区（Intl）—— IP 被墙/超时时，时区名里常带城市（Asia/Shanghai）
       3. 都不行 → 保持内置默认，但界面上不假装知道你在哪
     不做「首屏自动请求浏览器精确定位」：那会立刻弹权限框，为了选个默认城市
     打断用户不值得。精确定位留给侧栏那个按钮，由用户主动点。 */
  function locateOnce() {
    if (state.locSource !== "default") return;      /* 已有更可信的位置 */
    if (lsGet(LS.located)) return;                  /* 每台设备只自动定位一次 */

    A.geoByIp().then(function (ip) {
      if (ip) return applyIpLocation(ip);
      /* IP 不可用：先试时区兜底，仍不行就明说「没能定位」。 */
      if (!applyTzLocation()) {
        showLocNote("没能自动定位到你的城市，当前显示的是默认地点。请搜索或点「用精确定位」。");
      }
    }).catch(function () {
      if (!applyTzLocation()) {
        showLocNote("没能自动定位到你的城市，当前显示的是默认地点。请搜索或点「用精确定位」。");
      }
    });
  }

  /* IP 定位落地：用 IP 给的城市名去 Geocoding 正搜一次，拿规范中文名 + 更准的坐标。
     正搜失败才退回 IP 的原始坐标与名字 —— 宁可名字是英文，也不要瞎猜一个区名。 */
  function applyIpLocation(ip) {
    lsSet(LS.located, "1");
    var far = Math.abs(ip.lat - state.lat) > 0.5 || Math.abs(ip.lon - state.lon) > 0.5;
    if (!far) return null;
    return A.resolveCityName(ip.city, ip.countryCode).then(function (hit) {
      var lat = hit ? hit.lat : ip.lat;
      var lon = hit ? hit.lon : ip.lon;
      var city = (hit && hit.city) || ip.city || "我的位置";
      var admin = (hit && hit.admin) ||
                  [ip.region, ip.country].filter(Boolean).join(" · ");
      state.locSource = "ip";
      goTo(lat, lon, city, admin);
      showLocNote("已按网络位置定位到 " + city + "，可搜索或收藏切换");
    });
  }

  /* 时区兜底：从 IANA 时区名反推城市。
     只保留「一个时区基本等于一个都会区」的条目。

     刻意排除：
       Asia/Shanghai   —— 覆盖全中国，猜上海和猜北京一样武断
       Asia/Chongqing  —— 同上（Windows 遗留名，实际也是东八区全域）
       America/Chicago / America/Denver —— 覆盖美国中西部数十个城市
     这类「一区多城」的时区宁可不用：猜错比不猜更糟，用户会以为定位成功了。 */
  var TZ_CITY = {
    "Asia/Hong_Kong": { city: "香港", admin: "中国", lat: 22.3193, lon: 114.1694 },
    "Asia/Macau": { city: "澳门", admin: "中国", lat: 22.1987, lon: 113.5439 },
    "Asia/Taipei": { city: "台北", admin: "台湾", lat: 25.0330, lon: 121.5654 },
    "Asia/Tokyo": { city: "Tokyo", admin: "Japan", lat: 35.6762, lon: 139.6503 },
    "Asia/Seoul": { city: "Seoul", admin: "South Korea", lat: 37.5665, lon: 126.9780 },
    "Asia/Singapore": { city: "Singapore", admin: "Singapore", lat: 1.3521, lon: 103.8198 },
    "Asia/Bangkok": { city: "Bangkok", admin: "Thailand", lat: 13.7563, lon: 100.5018 },
    "Asia/Kolkata": { city: "Kolkata", admin: "India", lat: 22.5726, lon: 88.3639 },
    "Asia/Dubai": { city: "Dubai", admin: "UAE", lat: 25.2048, lon: 55.2708 },
    "Europe/London": { city: "London", admin: "UK", lat: 51.5072, lon: -0.1276 },
    "Europe/Paris": { city: "Paris", admin: "France", lat: 48.8566, lon: 2.3522 },
    "Europe/Berlin": { city: "Berlin", admin: "Germany", lat: 52.5200, lon: 13.4050 },
    "Europe/Moscow": { city: "Moscow", admin: "Russia", lat: 55.7558, lon: 37.6173 },
    "America/New_York": { city: "New York", admin: "USA", lat: 40.7128, lon: -74.0060 },
    "America/Los_Angeles": { city: "Los Angeles", admin: "USA", lat: 34.0522, lon: -118.2437 },
    "America/Sao_Paulo": { city: "São Paulo", admin: "Brazil", lat: -23.5505, lon: -46.6333 },
    "Australia/Sydney": { city: "Sydney", admin: "Australia", lat: -33.8688, lon: 151.2093 }
  };

  function applyTzLocation() {
    var tz = "";
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { return false; }
    var hit = TZ_CITY[tz];
    if (!hit) return false;
    var far = Math.abs(hit.lat - state.lat) > 0.5 || Math.abs(hit.lon - state.lon) > 0.5;
    if (!far) return false;
    lsSet(LS.located, "1");
    state.locSource = "tz";
    goTo(hit.lat, hit.lon, hit.city, hit.admin);
    showLocNote("网络定位不可用，已按系统时区（" + tz + "）推测为 " + hit.city + "。可搜索或点击精确定位修正。");
    return true;
  }

  /* 浏览器精确定位：只在用户主动点按钮时调用（首屏弹权限框体验很差）。 */
  function locateExact(btn) {
    if (btn) { btn.disabled = true; btn.textContent = "定位中…"; }
    var restore = function () {
      if (btn) { btn.disabled = false; btn.textContent = "用精确定位"; }
    };
    A.geoByBrowser(12000).then(function (pos) {
      return A.reverseGeocode(pos.lat, pos.lon).then(function (name) {
        var city = (name && name.city) || "我的位置";
        var admin = (name && name.admin) || "";
        state.locSource = "browser";
        lsSet(LS.located, "1");
        goTo(pos.lat, pos.lon, city, admin);
        showLocNote("已按精确定位到 " + city);
      });
    }).catch(function (e) {
      showLocNote("定位失败：" + (e && e.message ? e.message : "未知原因") + "。可直接搜索城市名。", true);
    }).then(restore, restore);
  }

  /* 顶部的一条轻提示，3 秒后淡出。不用 alert —— 那是打断，不是告知。 */
  function showLocNote(text, isErr) {
    var el = $("#locnote");
    if (!el) return;
    el.textContent = text;
    el.className = "locnote on" + (isErr ? " err" : "");
    clearTimeout(showLocNote._t);
    showLocNote._t = setTimeout(function () { el.className = "locnote"; }, 4200);
  }

  /* 首屏 */
  if (state.token) $("#tok").value = state.token;
  renderFavs();
  state.loading = true;
  load();
  /* 首屏先按已知位置渲染（不阻塞），定位成功后再切换 ——
     绝不让 IP 查询把首屏拖慢。 */
  locateOnce();
})();
