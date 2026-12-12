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
  /* 定位用的两家：ipwho.is 给「IP 大致在哪」，BigDataCloud 把坐标翻成地名。
     都免 key、CORS 开放，且不依赖浏览器权限弹窗。 */
  var IP_HOST = "https://ipwho.is";
  var RGEOC_HOST = "https://api.bigdatacloud.net";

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
      return rankPlaces((d && d.results) || [], q);
    });
  }

  /* 排序 + 折叠同名小地名。

     Open-Meteo 的 Geocoding 会把所有同名地点都返回：搜「上海」出来 6 条，
     其中 5 条是云南/浙江/四川几十户人的自然村（population 全为 null）。
     只排序不够 —— 用户还是要在 6 条里翻，且默认高亮的第一个旁边全是干扰项。

     策略：
       - 排序（同名精确 → 有 → 人口降序 → 直辖市优先）
       - 若首条有明显人口优势（≥10 倍或首条 >50 万而其余无人口数据），
         把「无人口数据」的其余条目折叠成一个「另有 N 个同名地点」入口，
         但仍然可取用 —— 不隐藏信息，只是不抢占注意力。
     返回 { primary: [...], extra: [...] }，调用方决定怎么展示。 */
  function rankPlaces(list, query) {
    var q = String(query || "").trim().toLowerCase();
    var sorted = list.slice().sort(function (a, b) {
      var an = String(a.name || "").toLowerCase(), bn = String(b.name || "").toLowerCase();
      var aExact = an === q ? 1 : 0, bExact = bn === q ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;

      var ap = a.population || 0, bp = b.population || 0;
      if (ap !== bp) return bp - ap;

      var aProv = String(a.admin1 || "").toLowerCase() === an ? 1 : 0;
      var bProv = String(b.admin1 || "").toLowerCase() === bn ? 1 : 0;
      return bProv - aProv;
    });

    var top = sorted[0];
    var topPop = (top && top.population) || 0;
    if (!topPop || topPop < 500000) return { primary: sorted, extra: [] };

    var primary = [top], extra = [];
    for (var i = 1; i < sorted.length; i++) {
      /* 人口相差 10 倍以内视为「可能同级」，仍放主列表 */
      var p = sorted[i].population || 0;
      if (p && p * 10 >= topPop) primary.push(sorted[i]);
      else extra.push(sorted[i]);
    }
    return { primary: primary, extra: extra };
  }

  /* --------------------------------------------------------------- 定位
     目标：打开页面时不再是硬编码的北京，而是访问者所在位置。
     两段式，按可靠性从高到低尝试，任何一步失败都静默降级：

       1. 浏览器定位（navigator.geolocation）—— 最准，但会弹权限框，
          且必须由用户手势或已授权过才会立即返回。首次访问时大概率被拒。
       2. IP 定位（ipwho.is）—— 无需权限，精度到城市级，足够用来选默认城市。
       3. 都不行 → 保持页面已有的「上次访问」或内置默认值。

     为什么不只用浏览器定位：Chrome 对无手势的自动请求会直接拒绝/超时，
     用户看到的是一个需要点「允许」的弹窗 —— 为了选个默认城市不值得。
     所以先试 IP（静默、快），只有 IP 失败或明显不准时才升级到浏览器定位。 */

  function geoByIp() {
    return getJSON(IP_HOST + "/", 6000).then(function (d) {
      if (!d || d.success === false) return null;
      var lat = Number(d.latitude), lon = Number(d.longitude);
      if (!isFinite(lat) || !isFinite(lon)) return null;
      return {
        lat: lat, lon: lon,
        city: d.city || d.region || "",
        region: d.region || "",
        country: d.country || "",
        countryCode: d.country_code || "",
        source: "ip"
      };
    }).catch(function () { return null; });
  }

  /* 浏览器定位。只在用户主动点击时调用（避免首屏弹权限框）。 */
  function geoByBrowser(timeoutMs) {
    if (!navigator.geolocation) return Promise.reject(new Error("浏览器不支持定位"));
    return new Promise(function (resolve, reject) {
      navigator.geolocation.getCurrentPosition(function (pos) {
        resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy, source: "browser" });
      }, function (err) {
        reject(new Error(err && err.message ? err.message : "定位被拒绝"));
      }, { timeout: timeoutMs || 10000, maximumAge: 600000, enableHighAccuracy: false });
    });
  }

  /* 坐标 → 地名。用于 IP/浏览器定位后知道该显示什么城市名。
     失败时返回 null，调用方就用「我的位置」这种中性措辞。

     特别注意：BigDataCloud 的 localityLanguage=zh 对港澳台/海外返回的仍是
     当地语言名（"Los Angeles"），只有中国大陆返回中文（"上海市"）。
     这是它的正常行为，不是 bug —— 强行翻译地名反而容易出错。 */
  function reverseGeocode(lat, lon) {
    var url = RGEOC_HOST + "/data/reverse-geocode-client?latitude=" + lat +
      "&longitude=" + lon + "&localityLanguage=zh";
    return getJSON(url, 6000).then(function (d) {
      if (!d) return null;
      /* city 是地级市，locality 是区县。用 city 做默认城市名（更符合「我在哪个城市」），
         直辖市时 city 与 principalSubdivision 相同，正好。 */
      var city = (d.city || "").trim() ||
                 (d.locality || "").trim() ||
                 (d.principalSubdivision || "").trim();
      var region = (d.principalSubdivision || "").trim();
      /* 直辖市的 region 与 city 相同，拼起来是「上海市 · 上海市」，去重 */
      var admin = [region === city ? "" : region, d.countryName || ""]
        .filter(Boolean).join(" · ");
      return {
        city: city,
        region: region,
        admin: admin,
        country: d.countryName || "",
        countryCode: d.countryCode || ""
      };
    }).catch(function () { return null; });
  }

  var api = {
    getJSON: getJSON, aqUrl: aqUrl, wxUrl: wxUrl, geoUrl: geoUrl, waqiUrl: waqiUrl,
    fetchAir: fetchAir, fetchWeather: fetchWeather, fetchWaqi: fetchWaqi, searchPlaces: searchPlaces,
    fetchAirMany: fetchAirMany, rankPlaces: rankPlaces,
    geoByIp: geoByIp, geoByBrowser: geoByBrowser, reverseGeocode: reverseGeocode,
    HOSTS: { AQ: AQ_HOST, WX: WX_HOST, GEO: GEO_HOST, WAQI: WAQI_HOST, IP: IP_HOST, RGEOC: RGEOC_HOST }
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AirLensApi = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
