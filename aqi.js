/* Indian National AQI maths (CPCB). Pure functions, no DOM. */
(function (root) {
  'use strict';

  // Index values at each breakpoint: Good, Satisfactory, Moderate, Poor, Very Poor, Severe.
  var IDX = [0, 50, 100, 200, 300, 400, 500];

  // CPCB concentration breakpoints. µg/m³ except CO (mg/m³).
  // The last value is the top of "Severe" used to scale up to 500.
  var IN_BP = {
    pm25: [0, 30, 60, 90, 120, 250, 380],
    pm10: [0, 50, 100, 250, 350, 430, 510],
    no2:  [0, 40, 80, 180, 280, 400, 800],
    o3:   [0, 50, 100, 168, 208, 748, 1000],
    co:   [0, 1, 2, 10, 17, 34, 50],
    so2:  [0, 40, 80, 380, 800, 1600, 2400],
    nh3:  [0, 200, 400, 800, 1200, 1800, 2400]
  };

  var POLLUTANTS = [
    { id: 'pm25', label: 'PM2.5', avg: '24h' },
    { id: 'pm10', label: 'PM10', avg: '24h' },
    { id: 'no2', label: 'NO₂', avg: '24h' },
    { id: 'o3', label: 'O₃', avg: '8h' },
    { id: 'co', label: 'CO', avg: '8h' },
    { id: 'so2', label: 'SO₂', avg: '24h' },
    { id: 'nh3', label: 'NH₃', avg: '24h' }
  ];

  var CATEGORIES = [
    { max: 50, name: 'Good', key: 'good' },
    { max: 100, name: 'Satisfactory', key: 'sat' },
    { max: 200, name: 'Moderate', key: 'mod' },
    { max: 300, name: 'Poor', key: 'poor' },
    { max: 400, name: 'Very Poor', key: 'vpoor' },
    { max: 500, name: 'Severe', key: 'severe' }
  ];

  function interp(x, xs, ys) {
    for (var i = 1; i < xs.length; i++) {
      if (x <= xs[i]) {
        return ys[i - 1] + (x - xs[i - 1]) * (ys[i] - ys[i - 1]) / (xs[i] - xs[i - 1]);
      }
    }
    return ys[ys.length - 1];
  }

  function isNum(v) { return typeof v === 'number' && isFinite(v); }

  /** Indian AQI sub-index for one pollutant concentration. */
  function subIndex(pollutant, conc) {
    var bp = IN_BP[pollutant];
    if (!bp || !isNum(conc) || conc < 0) return null;
    return Math.round(interp(conc, bp, IDX));
  }

  /**
   * Overall AQI from sub-indices {pm25: 120, no2: 40, ...}.
   * CPCB requires a PM reading; overall = max sub-index.
   */
  function overall(subs) {
    if (!subs || (!isNum(subs.pm25) && !isNum(subs.pm10))) return null;
    var best = null;
    Object.keys(subs).forEach(function (k) {
      var v = subs[k];
      if (isNum(v) && (!best || v > best.aqi)) best = { aqi: v, dominant: k };
    });
    return best;
  }

  function category(aqi) {
    if (!isNum(aqi)) return null;
    for (var i = 0; i < CATEGORIES.length; i++) if (aqi <= CATEGORIES[i].max) return CATEGORIES[i];
    return CATEGORIES[CATEGORIES.length - 1];
  }

  // US EPA (pre-2024) breakpoints, used by WAQI. Used only to back-convert to concentration.
  var US_IDX = [0, 50, 100, 150, 200, 300, 400, 500];
  var US_BP = {
    pm25: [0, 12, 35.4, 55.4, 150.4, 250.4, 350.4, 500.4],
    pm10: [0, 54, 154, 254, 354, 424, 504, 604]
  };

  /** Concentration from a US AQI sub-index (approximate inverse). */
  function usAqiToConc(pollutant, aqi) {
    var bp = US_BP[pollutant];
    if (!bp || !isNum(aqi) || aqi < 0) return null;
    return interp(aqi, US_IDX, bp);
  }

  function mean(arr) {
    var v = arr.filter(isNum);
    if (!v.length) return null;
    return v.reduce(function (a, b) { return a + b; }, 0) / v.length;
  }

  function median(arr) {
    var v = arr.filter(isNum).slice().sort(function (a, b) { return a - b; });
    if (!v.length) return null;
    var m = Math.floor(v.length / 2);
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  /** Great-circle distance in km. */
  function distanceKm(lat1, lon1, lat2, lon2) {
    var R = 6371, toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad, dLon = (lon2 - lon1) * toRad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(a));
  }

  /**
   * How well do the sources agree?
   * values: [{aqi, official: bool}]
   */
  function agreement(values) {
    var all = values.filter(function (v) { return isNum(v.aqi); });
    if (all.length < 2) return null;
    var nums = all.map(function (v) { return v.aqi; });
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    var avg = mean(nums);
    var rel = avg > 0 ? (hi - lo) / avg : 0;
    var level = (rel <= 0.2 || hi - lo <= 15) ? 'High' : rel <= 0.4 ? 'Medium' : 'Low';

    var off = all.filter(function (v) { return v.official; }).map(function (v) { return v.aqi; });
    var ind = all.filter(function (v) { return !v.official; }).map(function (v) { return v.aqi; });
    var gap = null;
    if (off.length && ind.length) {
      var o = median(off), i = median(ind);
      gap = { official: o, independent: i, pct: o > 0 ? Math.round((i - o) / o * 100) : null };
    }
    return { level: level, spread: hi - lo, rel: rel, lo: lo, hi: hi, count: all.length, gap: gap };
  }


  // ---------- low-cost sensor correction ----------

  /**
   * US EPA / AirNow correction for PurpleAir (Plantower PMS5003) PM2.5.
   * Input: the "ATM" PM2.5 (µg/m³), averaged over channels A and B, and the sensor's
   * own relative humidity (%). This is the 5-piece version used on the AirNow Fire
   * and Smoke Map, which stays valid at the very high levels seen in Indian winters
   * (the 2021 linear form goes negative above ~300 µg/m³).
   * Coefficients as published by AirNow/AirGradient; RH 0.0862 / intercept 5.75
   * (one AirNow document gives 0.0852 / 5.72 - the difference is under 1 µg/m³).
   */
  function correctPurpleAir(x, rh) {
    if (!isNum(x) || x < 0) return null;
    if (!isNum(rh) || rh < 0 || rh > 100) rh = 50; // EPA fills missing/invalid RH with 50%
    var y;
    if (x < 30) y = 0.524 * x - 0.0862 * rh + 5.75;
    else if (x < 50) {
      var f = x / 20 - 1.5;
      y = (0.786 * f + 0.524 * (1 - f)) * x - 0.0862 * rh + 5.75;
    } else if (x < 210) y = 0.786 * x - 0.0862 * rh + 5.75;
    else if (x < 260) {
      var g = x / 50 - 4.2;
      y = (0.69 * g + 0.786 * (1 - g)) * x - 0.0862 * rh * (1 - g) + 2.966 * g + 5.75 * (1 - g) + 8.84e-4 * x * x * g;
    } else y = 2.966 + 0.69 * x + 8.84e-4 * x * x;
    return Math.max(0, y);
  }

  /**
   * Channel A/B agreement check (EPA): drop when the two lasers differ by more
   * than 5 µg/m³ AND by more than 70% of their mean. Returns the A/B mean or null.
   */
  function abMean(a, b) {
    var okA = isNum(a) && a >= 0, okB = isNum(b) && b >= 0;
    if (okA && okB) {
      var d = Math.abs(a - b), m = (a + b) / 2;
      if (d > 5 && m > 0 && d / m > 0.7) return null;
      return m;
    }
    return okA ? a : okB ? b : null;
  }

  /**
   * Symmetric robust outlier check in log space (catches sensors stuck near zero
   * as well as ones reading far too high). Needs 4+ values; keeps everything otherwise.
   * Rejects |z| > 3.5 where z uses the median absolute deviation (floored so a
   * tight cluster doesn't reject normal scatter; real
   * hotspots within a city can easily be 2-3x the median, so the floor keeps those).
   */
  function robustKeep(values) {
    var keep = values.map(function (v) { return isNum(v) && v > 0; });
    var logs = values.filter(function (v, i) { return keep[i]; }).map(Math.log);
    if (logs.length < 4) return keep;
    var med = median(logs);
    var mad = Math.max(median(logs.map(function (l) { return Math.abs(l - med); })), 0.3);
    return values.map(function (v, i) {
      return keep[i] && Math.abs(Math.log(v) - med) / (1.4826 * mad) <= 3.5;
    });
  }

  // ---------- combining the model with ground measurements ----------

  var CLASS_WEIGHT = { ref: 1, sensor: 0.4, raw: 0.25 }; // reference monitor > corrected sensor > uncorrected
  var MODEL_LOG_SD = 0.8;   // CAMS alone over India: often off by 2x, up to 3x in Delhi winter (either way)
  var OBS_LOG_FLOOR = 0.15; // shared calibration uncertainty of corrected sensors
  var OBS_LOG_SD = 0.35;    // one corrected sensor vs a reference monitor in India (~20-35% error)

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /**
   * Independent estimate: the CAMS model is the background, nudged towards nearby
   * ground measurements (EPA "AirFuse"-style ratio correction, inverse-distance
   * weighted, reference monitors trusted more than citizen sensors).
   *   model: { pm25, pm10, no2, so2 } CPCB-averaged concentrations, or null
   *   obs:   [{ pm25 (24h µg/m³), dist (km), cls: 'ref'|'sensor'|'raw' }]
   * O3 and CO from the model are deliberately not used (CAMS overestimates both over India).
   */
  function fuse(model, obs) {
    obs = (obs || []).filter(function (o) { return isNum(o.pm25) && o.pm25 > 0 && isNum(o.dist); });
    var keep = robustKeep(obs.map(function (o) { return o.pm25; }));
    var dropped = obs.filter(function (o, i) { return !keep[i]; }).length;
    obs = obs.filter(function (o, i) { return keep[i]; });
    var hasModel = model && isNum(model.pm25) && model.pm25 > 0;
    if (!hasModel && !obs.length) return null;

    var sw = 0, swl = 0, ev = 0, ws = [];
    var base = hasModel ? model.pm25 : null;
    if (!hasModel) { // no model: centre on the observations themselves
      base = Math.exp(median(obs.map(function (o) { return Math.log(o.pm25); })));
    }
    obs.forEach(function (o) {
      var cw = CLASS_WEIGHT[o.cls] || CLASS_WEIGHT.raw;
      var w = cw / (o.dist * o.dist + 9);           // 1/d², softened inside ~3 km
      var l = Math.log(clamp(o.pm25 / base, 0.25, 4)); // cap the correction at 4x either way
      sw += w; swl += w * l; ws.push({ w: w, l: l });
      ev += cw * Math.exp(-o.dist / 15) / (OBS_LOG_SD * OBS_LOG_SD); // precision of the ground evidence
    });
    var L = sw ? swl / sw : 0;
    var sd = sw ? Math.sqrt(ws.reduce(function (a, x) { return a + x.w * (x.l - L) * (x.l - L); }, 0) / sw) : 0;
    var nEff = sw ? sw * sw / ws.reduce(function (a, x) { return a + x.w * x.w; }, 0) : 0;
    var modelSd = hasModel && isNum(model.logSd) ? model.logSd : MODEL_LOG_SD; // two models that agree: smaller
    var pModel = 1 / (modelSd * modelSd);
    var s = hasModel ? ev / (ev + pModel) : 1;      // precision-weighted: thin evidence stays near the model
    var factor = Math.exp(s * L);

    var pm25 = base * factor;
    var conc = { pm25: pm25 };
    if (hasModel) {
      if (isNum(model.pm10)) conc.pm10 = Math.max(model.pm10 * factor, pm25);
      if (isNum(model.no2)) conc.no2 = model.no2;
      if (isNum(model.so2)) conc.so2 = model.so2;
    }
    var subs = {};
    Object.keys(conc).forEach(function (k) { var v = subIndex(k, conc[k]); if (v != null) subs[k] = v; });
    var ov = overall(subs);

    // Uncertainty (log scale): what's left of the model's error + scatter between observations.
    // The last term grows when the model and the sensors disagree with each other (e.g. one
    // sensor reading 4x the model): then we can't be sure which is right.
    var u = Math.sqrt(Math.pow((hasModel ? 1 - s : 0) * modelSd, 2) +
      (obs.length ? sd * sd / Math.max(nEff, 1) + OBS_LOG_FLOOR * OBS_LOG_FLOOR : 0) +
      (hasModel && obs.length ? s * (1 - s) * L * L : 0));
    var rangeAqi = function (mult) {
      var sub = Object.assign({}, subs, { pm25: subIndex('pm25', pm25 * mult) });
      if (subs.pm10 != null) sub.pm10 = subIndex('pm10', conc.pm10 * mult);
      var o = overall(sub); return o ? o.aqi : null;
    };
    return {
      aqi: ov ? ov.aqi : null, dominant: ov ? ov.dominant : null, subs: subs, conc: conc,
      range: [rangeAqi(Math.exp(-u)), rangeAqi(Math.exp(u))],
      confidence: u < 0.25 ? 'High' : u < 0.45 ? 'Medium' : 'Low',
      mode: !obs.length ? 'model' : hasModel ? 'fused' : 'sensors',
      models: hasModel ? (model.n || 1) : 0,
      nObs: obs.length, dropped: dropped, factor: hasModel ? factor : null,
      // CPCB needs 3+ pollutants incl. PM for a full AQI; sensors alone only give PM2.5.
      partial: Object.keys(subs).length < 3,
      offScale: pm25 > IN_BP.pm25[5] && ov && ov.aqi >= 500
    };
  }

  root.AQI = {
    IN_BP: IN_BP, POLLUTANTS: POLLUTANTS, CATEGORIES: CATEGORIES,
    subIndex: subIndex, overall: overall, category: category,
    usAqiToConc: usAqiToConc, mean: mean, median: median,
    distanceKm: distanceKm, agreement: agreement,
    correctPurpleAir: correctPurpleAir, abMean: abMean, robustKeep: robustKeep, fuse: fuse
  };
})(typeof window !== 'undefined' ? window : globalThis);
