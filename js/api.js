/* ==========================================================================
   AirLens · 空气对照镜 — 上游数据访问层

   设计约束（都是实测结论，见 docs/DATASOURCES.md）：
     - 只用三家 Open-Meteo 域 + WAQI 一个域，全部浏览器直连，无自建后端。
     - 因此 CORS 必须由上游提供；断网/被墙时要能降级到「明确说明失败」，
       不能显示一个看起来像真数据的 0。
     - timeformat=unixtime：上游返回 UTC 秒，前端按各城市自己的 utc_offset_seconds
       渲染当地时间。这是原实现最大的坑 —— 用 ISO 无偏移字符串 + new Date()
       会把「现在」定位到浏览器的本地时区，看国外城市时整条曲线错位。
   ========================================================================== */
(function (root) {
  "use strict";

  var AQ_HOST = "https://air-quality-api.open-meteo.com";
  var WX_HOST = "https://api.open-meteo.com";
  var GEO_HOST = "https://geocoding-api.open-meteo.com";
  var WAQI_HOST = "https://api.waqi.info";

  var AQ_FIELDS = "pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,us_aqi,european_aqi";
  var WX_FIELDS = "temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,precipitation,uv_index";

  /* 统一超时 + 错误语义。fetch 的 AbortError 要转成人话。 */
  function getJSON(url, ms) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, ms || 12000);
    return fetch(url, { signal: ctl.signal, cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).catch(function (e) {
      if (e && e.name === "AbortError") throw new Error("请求超时（" + Math.round((ms || 12000) / 1000) + "s）");
      if (e instanceof TypeError) throw new Error("网络不可达或被浏览器拦截");
      throw e;
    }).finally(function () { clearTimeout(timer); });
  }

  function aqUrl(lat, lon) {
    return AQ_HOST + "/v1/air-quality?latitude=" + lat + "&longitude=" + lon +
      "&current=" + AQ_FIELDS + "&hourly=" + AQ_FIELDS +
      "&past_days=1&forecast_days=5&timezone=auto&timeformat=unixtime";
  }

  function wxUrl(lat, lon) {
    return WX_HOST + "/v1/forecast?latitude=" + lat + "&longitude=" + lon +
      "&current=" + WX_FIELDS +
      "&wind_speed_unit=ms&timezone=auto&timeformat=unixtime";
  }

  function geoUrl(q) {
    return GEO_HOST + "/v1/search?name=" + encodeURIComponent(q) + "&count=6&language=zh&format=json";
  }

  /* WAQI 用 geo: 前缀按坐标取最近站，避免城市名歧义。
     token 只随这一个请求发给 api.waqi.info，不落到别处。 */
  function waqiUrl(lat, lon, token) {
    return WAQI_HOST + "/feed/geo:" + lat + ";" + lon + "/?token=" + encodeURIComponent(token);
  }

  /* 上游可能因为参数问题返回单个对象或数组（多坐标时是数组）。统一取第一个。 */
  function firstOf(d) {
    if (Array.isArray(d)) return d[0] || null;
    return d || null;
  }

  function fetchAir(lat, lon) {
    return getJSON(aqUrl(lat, lon), 15000).then(firstOf);
  }

  /* 多城对照：坐标用逗号拼成一批，上游会按顺序返回数组。
     一次请求最多 8 个点，比逐个请求省 7 次往返，也避免触发上游限速。 */
  function fetchAirMany(points) {
    var lats = [], lons = [];
    points.forEach(function (p) { lats.push(p.lat); lons.push(p.lon); });
    var url = AQ_HOST + "/v1/air-quality?latitude=" + lats.join(",") +
      "&longitude=" + lons.join(",") +
      "&current=pm2_5,pm10,us_aqi,european_aqi&timezone=auto&timeformat=unixtime";
    return getJSON(url, 20000).then(function (d) {
      var arr = Array.isArray(d) ? d : [d];
      return arr.map(function (x) { return x || null; });
    });
  }

  function fetchWeather(lat, lon) {
    return getJSON(wxUrl(lat, lon), 12000).then(firstOf);
  }

  /* WAQI 的失败有三种完全不同的原因，不能都静默成 null：
       - 没 token            → 用户没配置
       - token 无效 / 限流   → HTTP 4xx 或 status:"error"
       - 该坐标附近无站      → status:"ok" 但 data 为空
     返回 { data, reason }，让界面能说清到底哪一步出了问题。
     reason: "no-token" | "http" | "no-station" | "bad-token" | null（成功） */
  function fetchWaqi(lat, lon, token) {
    if (!token) return Promise.resolve({ data: null, reason: "no-token" });
    return getJSON(waqiUrl(lat, lon, token), 10000).then(function (d) {
      if (!d) return { data: null, reason: "no-station" };
      if (d.status === "ok" && d.data && typeof d.data === "object") {
        return { data: d.data, reason: null };
      }
      /* WAQI 对无效 token 返回 "error" + 说明文字 */
      var msg = String((d && d.data) || "").toLowerCase();
      return { data: null, reason: /token|invalid|expired/.test(msg) ? "bad-token" : "no-station" };
    }).catch(function (e) {
      var m = String((e && e.message) || "");
      if (/HTTP 40[13]/.test(m)) return { data: null, reason: "bad-token" };
      return { data: null, reason: "http" };
    });
  }

  function searchPlaces(q) {
    if (!q) return Promise.resolve([]);
    return getJSON(geoUrl(q), 8000).then(function (d) {
      return (d && d.results) || [];
    });
  }

  var api = {
    getJSON: getJSON, aqUrl: aqUrl, wxUrl: wxUrl, geoUrl: geoUrl, waqiUrl: waqiUrl,
    fetchAir: fetchAir, fetchWeather: fetchWeather, fetchWaqi: fetchWaqi, searchPlaces: searchPlaces,
    fetchAirMany: fetchAirMany,
    HOSTS: { AQ: AQ_HOST, WX: WX_HOST, GEO: GEO_HOST, WAQI: WAQI_HOST }
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AirLensApi = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
