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
  /* 定位用的两家：ipwho.is 给「IP 大致在哪」，Nominatim 只在浏览器精确定位后反查地名。
     都免 key、CORS 开放。
     为什么不用 BigDataCloud：它的 reverse-geocode-client 端点实测会 302 到
     api-bdc.io，而那个域也被 CSP 拦；且 api.bigdatacloud.net 直连返回 404。
     一个会重定向到未预期域名的接口不适合放进 CSP 白名单。 */
  var IP_HOST = "https://ipwho.is";
  var RGEOC_HOST = "https://nominatim.openstreetmap.org";

  var AQ_FIELDS = "pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone,us_aqi,european_aqi";
  /* 额外两个字段是**独立信号**，不是同源重复：
       dust                  沙尘浓度 → 区分「本地排放」与「沙尘传输」
       aerosol_optical_depth 气溶胶光学厚度 → 整层大气浑浊度，与地面浓度不必然同向
     ammonia 与花粉在中国区实测全为 null（只覆盖 CAMS Europe），故不请求。 */
  var AQ_EXTRA = "dust,aerosol_optical_depth";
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
      "&current=" + AQ_FIELDS + "," + AQ_EXTRA + "&hourly=" + AQ_FIELDS +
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
  /* WAQI 的 demo token 是官方公开的演示凭据，不是我们的密钥。
     实测（2026-12-12）：它对**所有坐标**都返回 idx=1437 的上海站 ——
     北京、成都、深圳请求都拿到上海的数据。所以它只能用于上海。

     策略：
       - 用户填了 token  → 用他的（覆盖全部城市，真正多源）
       - 没填但坐标在上海附近 → 用 demo，让上海用户能立刻看到实测对照
       - 其他城市没 token   → 不发请求，避免把上海数据当成当地数据（那是造假）
     demo 命中时返回 isDemo，界面必须标注「演示 token · 仅上海站」。 */
  var WAQI_DEMO = "demo";
  var WAQI_DEMO_BOX = { lat: 31.22, lon: 121.46, radiusDeg: 0.6 };  /* 约 ±65 km */

  function inDemoBox(lat, lon) {
    return Math.abs(lat - WAQI_DEMO_BOX.lat) <= WAQI_DEMO_BOX.radiusDeg &&
           Math.abs(lon - WAQI_DEMO_BOX.lon) <= WAQI_DEMO_BOX.radiusDeg;
  }

  function fetchWaqi(lat, lon, token) {
    var useDemo = false, tk = token;
    if (!tk) {
      if (!inDemoBox(lat, lon)) return Promise.resolve({ data: null, reason: "no-token" });
      tk = WAQI_DEMO;
      useDemo = true;
    }
    return getJSON(waqiUrl(lat, lon, tk), 10000).then(function (d) {
      if (!d) return { data: null, reason: "no-station" };
      if (d.status === "ok" && d.data && typeof d.data === "object") {
        return { data: d.data, reason: null, isDemo: useDemo };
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
      /* 人口是**第一判据**，不是补充判据。
         曾经把「名称精确匹配」放在人口前面，结果搜 "Chengdu" 时
         「Chengdu · 江西」（同名小村，精确匹配、人口 null）排在
         「成都 · 四川 · 2093 万人」（不精确匹配）前面 —— 用户会被带到江西。
         地理检索里「有多少人住在这里」比「字符串像不像」可靠得多：
         一个 2000 万人的城市不可能因为拼写差异就排在几十户的村子后面。 */
      var ap = a.population || 0, bp = b.population || 0;
      if (ap !== bp) return bp - ap;

      /* 人口相同（通常都是 null）时，才看名称匹配度 */
      var an = String(a.name || "").toLowerCase(), bn = String(b.name || "").toLowerCase();
      var aExact = an === q ? 1 : 0, bExact = bn === q ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;

      /* 最后看是不是「省名 === 地名」（直辖市） */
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
     目标：打开页面时不再是硬编码的北京，而是访客所在位置。

     两条路径，都不弹浏览器权限框：

     A. IP 定位（默认路径，静默）
        1. ipwho.is 给出 IP 大致位置（城市级）与城市名（可能是英文）
        2. 用这个名字去 **已有的** Open-Meteo Geocoding 正搜一次
           —— 拿到准确的中文名与规范坐标，同时复用人口排序/折叠逻辑
        全程只用已白名单内的两个域，不引入新依赖。

     B. 浏览器精确定位（用户主动点按钮）
        navigator.geolocation 拿坐标 → Nominatim 反查地名。
        只在用户点击时调用，符合 Nominatim「每秒 ≤1 次」的条款。

     为什么不把 Nominatim 也用在 A 路径：实测它对「城市」的判定不稳 ——
     北京返回「东城区」、成都返回「青羊区」、伦敦返回「City of Westminster」，
     都是区县不是城市。用 Geocoding 正搜反而更准（「成都」→「成都市」）。 */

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

  /* 把 IP 给的城市名换成规范的中文地名与坐标。
     Geocoding 现在会按人口排序并折叠同名小地名，所以取第一条基本就是用户要的城市。
     失败时返回 null，调用方退回用 IP 原始坐标。 */
  function resolveCityName(name, countryCode) {
    if (!name) return Promise.resolve(null);
    return searchPlaces(name).then(function (res) {
      var list = (res && res.primary) || [];
      if (!list.length) return null;
      /* 直接取第一条。不要按 country_code 过滤后再取第一个：
         实测搜 "Chengdu" 时第 1 条是「成都 · 四川 · 2093 万人」（正确），
         第 2 条是「Chengdu · 江西」的同名小村，按国家过滤会先撞上第 2 条。 */
      var pick = list[0];
      var cc = String(countryCode || "").toUpperCase();
      /* 第一候选国家都对不上、又没有人口数据 → 说明搜串了，宁可不用 */
      if (cc && String(pick.country_code || "").toUpperCase() !== cc && !pick.population) return null;
      return {
        city: pick.name,
        admin: [pick.admin1, pick.country].filter(Boolean).join(" · "),
        lat: pick.latitude,
        lon: pick.longitude,
        population: pick.population || 0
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

  /* 坐标 → 地名。**只用于浏览器精确定位**（用户主动触发，一次）。
     取 address 里层级最合适的城市字段；Nominatim 对中国的 city 常给「区」，
     所以用 state 兜底（直辖市的 state 就是城市名）。 */
  function reverseGeocode(lat, lon) {
    var url = RGEOC_HOST + "/reverse?lat=" + lat + "&lon=" + lon +
      "&format=jsonv2&accept-language=zh-CN&zoom=10";
    return getJSON(url, 8000).then(function (d) {
      if (!d || !d.address) return null;
      var a = d.address;
      /* Nominatim 的中文偶尔给「纽约;紐約」这种繁简并列，取分号前那半 */
      var clean = function (s) { return String(s || "").split(";")[0].trim(); };
      var city = clean(a.city) || clean(a.town) || clean(a.municipality) || clean(a.county) || clean(a.state);
      var region = clean(a.state);
      var country = clean(a.country);
      var admin = [region && region !== city ? region : "", country]
        .filter(Boolean).join(" · ");
      return {
        city: city,
        region: region,
        admin: admin,
        country: country,
        countryCode: String(a.country_code || "").toUpperCase()
      };
    }).catch(function () { return null; });
  }

  var api = {
    getJSON: getJSON, aqUrl: aqUrl, wxUrl: wxUrl, geoUrl: geoUrl, waqiUrl: waqiUrl,
    fetchAir: fetchAir, fetchWeather: fetchWeather, fetchWaqi: fetchWaqi, searchPlaces: searchPlaces,
    fetchAirMany: fetchAirMany, rankPlaces: rankPlaces,
    geoByIp: geoByIp, geoByBrowser: geoByBrowser, reverseGeocode: reverseGeocode,
    inDemoBox: inDemoBox,
    resolveCityName: resolveCityName,
    HOSTS: { AQ: AQ_HOST, WX: WX_HOST, GEO: GEO_HOST, WAQI: WAQI_HOST, IP: IP_HOST, RGEOC: RGEOC_HOST }
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.AirLensApi = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
