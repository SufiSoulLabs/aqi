/*
 * Data sources for Clear Air Check. Shared by the web page (live checks)
 * and scripts/collect-aqi.js (the hourly GitHub Actions collector).
 * Needs AQI (aqi.js) and fetch on the global object.
 */
(function (root) {
  'use strict';
  var A = root.AQI;

  var CITIES = [
    { name: 'Delhi', lat: 28.6139, lon: 77.2090 },
    { name: 'Mumbai', lat: 19.0760, lon: 72.8777 },
    { name: 'Bengaluru', lat: 12.9716, lon: 77.5946 },
    { name: 'Kolkata', lat: 22.5726, lon: 88.3639 },
    { name: 'Chennai', lat: 13.0827, lon: 80.2707 },
    { name: 'Hyderabad', lat: 17.3850, lon: 78.4867 },
    { name: 'Pune', lat: 18.5204, lon: 73.8567 },
    { name: 'Ahmedabad', lat: 23.0225, lon: 72.5714 },
    { name: 'Jaipur', lat: 26.9124, lon: 75.7873 },
    { name: 'Lucknow', lat: 26.8467, lon: 80.9462 },
    { name: 'Kanpur', lat: 26.4499, lon: 80.3319 },
    { name: 'Patna', lat: 25.5941, lon: 85.1376 }
  ];

  // Broad regions for sharing a learned model correction with cities that have no sensors.
  var REGION = {
    Delhi: 'north', Jaipur: 'north', Lucknow: 'north', Kanpur: 'north', Patna: 'north', Kolkata: 'north',
    Mumbai: 'peninsula', Pune: 'peninsula', Ahmedabad: 'peninsula', Bengaluru: 'peninsula', Chennai: 'peninsula', Hyderabad: 'peninsula'
  };

  var NEAR_KM = 25;      // "nearby" radius for stations and sensors
  var FALLBACK_KM = 75;  // widen if nothing is nearby

  var SOURCES = [
    { id: 'cpcb', name: 'CPCB (government)', short: 'Govt', kind: 'What the government reports', official: true, keyName: 'cpcb' },
    { id: 'cams', name: 'Open-Meteo · CAMS', short: 'Satellite', kind: 'Independent · satellite model (EU Copernicus)', official: false, independent: true },
    { id: 'nasa', name: 'NASA · GEOS-CF', short: 'NASA', kind: 'Independent · satellite model (NASA)', official: false, independent: true, serverOnly: true },
    { id: 'waqi', name: 'WAQI (aqicn.org)', short: 'WAQI', kind: 'Mostly relays government stations · only its independent ones count', official: false, relay: true, keyName: 'waqi' },
    { id: 'openaq', name: 'Citizen sensors · OpenAQ', short: 'OpenAQ', kind: 'Independent · citizen sensors', official: false, independent: true, keyName: 'openaq', serverOnly: true },
    { id: 'purpleair', name: 'Citizen sensors · PurpleAir', short: 'PurpleAir', kind: 'Independent · citizen sensors', official: false, independent: true, keyName: 'purpleair' }
  ];

  // ---------- helpers ----------

  function num(v) {
    var n = typeof v === 'number' ? v : parseFloat(v);
    return isFinite(n) ? n : null;
  }

  function round(v, d) {
    if (v == null) return null;
    var f = Math.pow(10, d || 0);
    return Math.round(v * f) / f;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function getJSONOnce(url, headers) {
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, 25000);
    return fetch(url, { headers: headers || {}, signal: ctl.signal })
      .then(function (r) {
        if (!r.ok) { var e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
        return r.json();
      })
      .catch(function (e) {
        if (e.name === 'AbortError') throw new Error('request timed out');
        if (e instanceof TypeError) { var n = new Error('blocked or unreachable (network or CORS)'); n.network = true; throw n; }
        throw e;
      })
      .finally(function () { clearTimeout(t); });
  }

  // Retries brief network failures, rate limits (429) and server errors, waiting a little longer each time.
  function getJSON(url, headers, tries) {
    tries = tries == null ? 3 : tries;
    return getJSONOnce(url, headers).catch(function (e) {
      var retry = e.network || e.status === 429 || e.status >= 500 || e.message === 'request timed out';
      if (!retry || tries <= 1) throw e;
      return sleep(e.status === 429 ? 8000 : 2500).then(function () { return getJSON(url, headers, tries - 1); });
    });
  }

  function subsFromConc(conc) {
    var s = {};
    Object.keys(conc).forEach(function (k) {
      var v = A.subIndex(k, conc[k]);
      if (v != null) s[k] = v;
    });
    return s;
  }

  function medianSubs(list) {
    var out = {};
    A.POLLUTANTS.forEach(function (p) {
      var m = A.median(list.map(function (s) { return s[p.id]; }));
      if (m != null) out[p.id] = Math.round(m);
    });
    return out;
  }

  function finish(base, subs) {
    var ov = A.overall(subs);
    base.subs = subs;
    base.aqi = ov ? ov.aqi : null;
    base.dominant = ov ? ov.dominant : null;
    base.status = ov ? 'ok' : 'empty';
    return base;
  }

  function latestOf(items) {
    return items.reduce(function (t, s) { return s.time && (!t || s.time > t) ? s.time : t; }, null);
  }

  // ---------- CPCB (official, via data.gov.in) ----------
  // The feed's min/max/avg values are CPCB pollutant sub-indices, not concentrations.

  var CPCB_RESOURCE = '3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69';
  var CPCB_POLL = { 'PM2.5': 'pm25', 'PM10': 'pm10', 'NO2': 'no2', 'SO2': 'so2', 'CO': 'co', 'OZONE': 'o3', 'NH3': 'nh3' };
  var cpcbCache = null;

  function parseCpcbTime(s) {
    var m = /^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})/.exec(s || '');
    if (!m) return null;
    return new Date(m[3] + '-' + m[2] + '-' + m[1] + 'T' + m[4] + ':' + m[5] + ':00+05:30');
  }

  function cpcbRecords(key) {
    if (cpcbCache && Date.now() - cpcbCache.t < 10 * 60000) {
      return cpcbCache.error ? Promise.reject(cpcbCache.error) : Promise.resolve(cpcbCache.records);
    }
    return getJSON('https://api.data.gov.in/resource/' + CPCB_RESOURCE +
      '?api-key=' + encodeURIComponent(key) + '&format=json&limit=5000')
      .then(function (j) {
        if (!j || !Array.isArray(j.records)) throw new Error((j && j.message) || 'unexpected response');
        cpcbCache = { t: Date.now(), records: j.records };
        return j.records;
      }, function (e) {
        if (e.network) cpcbCache = { t: Date.now(), error: e }; // blocked: don't retry for every city
        throw e;
      });
  }

  function fetchCpcb(loc, key) {
    return cpcbRecords(key).then(function (records) {
      var byStation = {};
      records.forEach(function (r) {
        var lat = num(r.latitude), lon = num(r.longitude);
        var pid = CPCB_POLL[String(r.pollutant_id || '').toUpperCase()];
        var val = num(r.avg_value != null ? r.avg_value : r.pollutant_avg);
        if (lat == null || lon == null || !pid) return;
        var st = byStation[r.station] || (byStation[r.station] = {
          name: r.station, subs: {}, time: parseCpcbTime(r.last_update),
          dist: A.distanceKm(loc.lat, loc.lon, lat, lon)
        });
        if (val != null) st.subs[pid] = Math.round(val);
      });

      var stations = Object.keys(byStation).map(function (k) { return byStation[k]; })
        .map(function (s) { var o = A.overall(s.subs); s.aqi = o ? o.aqi : null; return s; })
        .filter(function (s) { return s.aqi != null; })
        .sort(function (a, b) { return a.dist - b.dist; });

      var near = stations.filter(function (s) { return s.dist <= NEAR_KM; });
      if (!near.length) near = stations.filter(function (s) { return s.dist <= FALLBACK_KM; }).slice(0, 3);
      if (!near.length) return { status: 'empty', detail: [], note: 'No official station within ' + FALLBACK_KM + ' km.' };

      var base = {
        time: latestOf(near),
        summary: near.length === 1 ? '1 station' : 'Median of ' + near.length + ' stations',
        detail: near.slice(0, 8).map(function (s) {
          return { text: s.name, meta: round(s.dist, 1) + ' km · AQI ' + s.aqi };
        })
      };
      if (near.length > 8) base.detail.push({ text: '+ ' + (near.length - 8) + ' more stations', meta: '' });
      var res = finish(base, medianSubs(near.map(function (s) { return s.subs; })));
      res.aqi = Math.round(A.median(near.map(function (s) { return s.aqi; })));
      return res;
    });
  }

  // ---------- Open-Meteo (Copernicus CAMS model) ----------
  // Averaged the way CPCB does: 24h for PM, NO2, SO2; 8h for O3 and CO; at least 16 valid hours.
  // O3 and CO are shown but not counted: CAMS strongly overestimates both over India,
  // and since the AQI is the highest sub-index they would wrongly set the number.

  var CAMS_NOT_COUNTED = ['o3', 'co'];

  function fetchCams(loc) {
    var url = 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=' + loc.lat + '&longitude=' + loc.lon +
      '&hourly=pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone' +
      '&past_days=2&forecast_days=1&timeformat=unixtime';
    return getJSON(url).then(function (j) {
      var h = j && j.hourly;
      if (!h || !h.time) throw new Error('unexpected response');
      var now = Date.now() / 1000;
      var idx = [];
      h.time.forEach(function (t, i) { if (t <= now) idx.push(i); });
      function avg(field, hours, skip, minHours) {
        var arr = h[field] || [];
        var end = idx.length - (skip || 0);
        var vals = idx.slice(Math.max(0, end - hours), end).map(function (i) { return arr[i]; })
          .filter(function (v) { return typeof v === 'number' && isFinite(v); });
        return vals.length >= (minHours || 1) ? A.mean(vals) : null;
      }
      var co = avg('carbon_monoxide', 8, 0, 6);
      var conc = {
        pm25: avg('pm2_5', 24, 0, 16), pm10: avg('pm10', 24, 0, 16),
        no2: avg('nitrogen_dioxide', 24, 0, 16), so2: avg('sulphur_dioxide', 24, 0, 16),
        o3: avg('ozone', 8, 0, 6), co: co == null ? null : co / 1000 // µg/m³ → mg/m³
      };
      // Latest hour vs. the 3 before it: is the air improving or worsening right now?
      var pmNow = avg('pm2_5', 1), pmPrev = avg('pm2_5', 3, 1);
      var nowAqi = A.subIndex('pm25', pmNow);
      var trend = pmNow == null || pmPrev == null ? '' :
        pmNow < pmPrev * 0.9 ? ' · improving ↓' : pmNow > pmPrev * 1.1 ? ' · worsening ↑' : ' · steady';
      var subs = subsFromConc(conc);
      var counted = {};
      Object.keys(subs).forEach(function (k) { if (CAMS_NOT_COUNTED.indexOf(k) < 0) counted[k] = subs[k]; });
      var ov = A.overall(counted);
      return {
        status: ov ? 'ok' : 'empty', aqi: ov ? ov.aqi : null, dominant: ov ? ov.dominant : null,
        subs: subs, notCounted: CAMS_NOT_COUNTED.filter(function (k) { return subs[k] != null; }),
        conc: { pm25: round(conc.pm25, 1), pm10: round(conc.pm10, 1), no2: round(conc.no2, 1), so2: round(conc.so2, 1) },
        time: idx.length ? new Date(h.time[idx[idx.length - 1]] * 1000) : null,
        summary: '24h model average (raw)',
        detail: [
          { text: 'Right now (PM2.5, latest hour)', meta: (nowAqi == null ? '-' : 'AQI ' + nowAqi + ' · ' + A.category(nowAqi).name) + trend },
          { text: 'PM2.5 (24h avg)', meta: round(conc.pm25, 1) + ' µg/m³' },
          { text: 'PM10 (24h avg)', meta: round(conc.pm10, 1) + ' µg/m³' },
          { text: 'Model grid point', meta: round(j.latitude, 2) + ', ' + round(j.longitude, 2) }
        ],
        note: 'Uncorrected model (~40 km grid). Over India it can be 2-3x off either way, so the headline corrects it with nearby ground sensors. ' +
          'O₃ and CO not counted: the model overestimates them over India.'
      };
    });
  }

  // ---------- NASA GEOS-CF (second, independent model) ----------
  // NASA's model comes as big netCDF files a browser can't read, so scripts/geoscf.py (run by
  // the hourly job) stores each city's hourly values; this averages them the CPCB way.
  // Collector only.

  function fetchNasa(loc, key, opts) {
    var hourly = opts && opts.nasaHourly;
    if (!hourly) return Promise.resolve({ status: 'empty', detail: [], note: 'NASA model data wasn’t available for this run.' });
    var hours = Object.keys(hourly).sort();
    var nowH = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString().slice(0, 13);
    hours = hours.filter(function (h) { return h < nowH; });
    var series = function (k, n) {
      return hours.slice(-n).filter(function (h) { return Date.parse(h + ':00:00Z') > Date.now() - (n + 1) * 3600000; })
        .map(function (h) { return hourly[h][loc.name] && hourly[h][loc.name][k]; })
        .filter(function (v) { return typeof v === 'number' && isFinite(v); });
    };
    var avg = function (k, n, min) { var v = series(k, n); return v.length >= min ? A.mean(v) : null; };
    var conc = { pm25: avg('pm25', 24, 16), pm10: avg('pm10', 24, 16), no2: avg('no2', 24, 16), so2: avg('so2', 24, 16),
      o3: avg('o3', 8, 6), co: avg('co', 8, 6) };
    var subs = subsFromConc(conc), counted = {};
    Object.keys(subs).forEach(function (k) { if (CAMS_NOT_COUNTED.indexOf(k) < 0) counted[k] = subs[k]; });
    var ov = A.overall(counted);
    if (!ov) return Promise.resolve({ status: 'empty', detail: [], note: 'Not enough NASA model hours yet (needs 16 of the last 24).' });
    var last = hours[hours.length - 1], g = hourly[last][loc.name] && hourly[last][loc.name].grid;
    return Promise.resolve({
      status: 'ok', aqi: ov.aqi, dominant: ov.dominant, subs: subs,
      notCounted: CAMS_NOT_COUNTED.filter(function (k) { return subs[k] != null; }),
      conc: { pm25: round(conc.pm25, 1), pm10: round(conc.pm10, 1), no2: round(conc.no2, 1), so2: round(conc.so2, 1) },
      time: new Date(last + ':30:00Z'),
      summary: '24h model average (raw)',
      detail: [
        { text: 'PM2.5 (24h avg)', meta: round(conc.pm25, 1) + ' µg/m³' },
        { text: 'PM10 (24h avg)', meta: round(conc.pm10, 1) + ' µg/m³' },
        { text: 'Model grid point', meta: g ? g[0] + ', ' + g[1] : '-' }
      ],
      note: 'NASA’s GEOS-CF model (~25 km grid), independent of the EU model. Combined with it as the background ' +
        'that ground sensors then correct. O₃ and CO not counted, as for the EU model.'
    });
  }

  // ---------- learning each model's bias from independent ground data ----------
  // Every collector run logs each model's raw 24h PM2.5 next to a consensus of nearby
  // independent ground readings (citizen sensors, US Embassy monitors - never government data).
  // From the last 30 days we learn, per model and city, the typical log ratio ground/model.
  // Cities without sensors borrow their region's correction, shrunk towards none and with
  // a wider error. Little data = little correction. See learnBias().

  var DEFAULT_MODEL_SD = 0.8;  // one uncorrected model over India: often off by 2x
  var MODEL_ERR_CORR = 0.75;   // CAMS and GEOS-CF errors move together (seen in early data)
  var BIAS_HALF_LIFE_DAYS = 7;
  var HOURS_PER_SAMPLE = 24;   // consecutive 24h averages overlap fully: ~1 independent sample a day
  var DAILY_SD_FLOOR = 0.35;   // day-to-day scatter of ground/model is at least this (weather, plumes)
  var PRIOR_SD = 0.4;          // before any data, a model's bias could be anywhere around x0.67-x1.5
  var CITY_IN_REGION_SD = 0.25;// how much a city's bias can differ from its region's
  var TRANSFER_SD = 0.3;       // extra error when borrowing a correction from other cities

  function wstats(pairs) {   // pairs: [{l, w}] -> weighted mean, scatter, effective independent samples
    var sw = 0, sl = 0;
    pairs.forEach(function (p) { sw += p.w; sl += p.w * p.l; });
    if (!sw) return null;
    var m = sl / sw;
    var v = pairs.reduce(function (a, p) { return a + p.w * (p.l - m) * (p.l - m); }, 0) / sw;
    var n = sw / HOURS_PER_SAMPLE, sd = Math.max(Math.sqrt(v), DAILY_SD_FLOOR);
    return { b: m, sd: sd, n: n, se2: sd * sd / n };
  }

  // Combine a prior (mean, variance) with data (mean, squared standard error): the usual
  // precision-weighted (Bayesian) update. Consistent data quickly outweighs the prior;
  // brief or noisy data barely moves it.
  function update(priorMean, priorVar, st) {
    var w = priorVar / (priorVar + st.se2);
    return { b: priorMean + w * (st.b - priorMean), postVar: 1 / (1 / priorVar + 1 / st.se2), w: w };
  }

  /** rows: [{ time: ms, city, cams, nasa, ground }] (raw model PM2.5, ground consensus PM2.5). */
  function learnBias(rows, now) {
    now = now || Date.now();
    var out = {};
    ['cams', 'nasa'].forEach(function (m) {
      var byCity = {}, byRegion = {};
      rows.forEach(function (r) {
        if (!(r[m] > 0 && r.ground > 0) || r.time > now || now - r.time > 30 * 86400000) return;
        var p = { l: Math.max(-1.6, Math.min(1.6, Math.log(r.ground / r[m]))),
          w: Math.pow(0.5, (now - r.time) / (BIAS_HALF_LIFE_DAYS * 86400000)) };
        (byCity[r.city] = byCity[r.city] || []).push(p);
        var g = REGION[r.city];
        if (g) (byRegion[g] = byRegion[g] || []).push(p);
      });
      // A city's regional fallback comes from the OTHER cities in its region, so its own data
      // isn't counted twice (once as its own evidence, once inside the regional average).
      function regionFor(city) {
        var own = byCity[city] || [];
        var pairs = (byRegion[REGION[city]] || []).filter(function (p) { return own.indexOf(p) < 0; });
        var st = pairs.length && wstats(pairs);
        if (!st) return null;
        var u = update(0, PRIOR_SD * PRIOR_SD, st);
        // Error when a city uses this: how sure we are of the regional bias, its scatter, plus transfer.
        var sdUsed = Math.sqrt(u.w * (st.sd * st.sd + TRANSFER_SD * TRANSFER_SD + u.postVar) +
          (1 - u.w) * DEFAULT_MODEL_SD * DEFAULT_MODEL_SD);
        return { b: u.b, postVar: u.postVar, sd: sdUsed, n: st.n };
      }
      CITIES.forEach(function (c) {
        var g = regionFor(c.name);
        var st = byCity[c.name] && wstats(byCity[c.name]);
        var b = 0, sd = DEFAULT_MODEL_SD, n = 0, from = 'none';
        if (g) { b = g.b; sd = g.sd; from = 'region'; }
        if (st) {
          var priorMean = g ? g.b : 0;
          var priorVar = g ? g.postVar + CITY_IN_REGION_SD * CITY_IN_REGION_SD : PRIOR_SD * PRIOR_SD;
          var u = update(priorMean, priorVar, st);
          var priorSd = g ? g.sd : DEFAULT_MODEL_SD;
          b = u.b; n = st.n; from = 'city';
          sd = Math.sqrt(u.w * (st.sd * st.sd + u.postVar) + (1 - u.w) * priorSd * priorSd);
        }
        out[c.name] = out[c.name] || {};
        out[c.name][m] = { b: round(Math.max(-1.1, Math.min(1.1, b)), 3), sd: round(sd, 3), n: round(n, 1), from: from };
      });
    });
    return out;
  }

  // Combine the two models: correct each for its learned bias, then weight by how reliable
  // each has been (inverse variance). Their errors are correlated, so two models are only
  // somewhat better than one; if they still disagree, the background is less certain.
  function combineModels(list, bias) {
    list = list.filter(function (m) { return m.conc && m.conc.pm25 > 0; });
    if (!list.length) return null;
    var parts = list.map(function (m) {
      var bb = bias && bias[m.id];
      var f = bb ? Math.exp(bb.b) : 1;
      var c = {};
      ['pm25', 'pm10', 'no2', 'so2'].forEach(function (k) {
        if (m.conc[k] > 0) c[k] = (k === 'pm25' || k === 'pm10') ? m.conc[k] * f : m.conc[k];
      });
      return { id: m.id, c: c, f: f, sd: bb ? bb.sd : DEFAULT_MODEL_SD, learned: !!(bb && bb.from !== 'none' && Math.abs(bb.b) >= 0.03) };
    });
    var iv = parts.map(function (p) { return 1 / (p.sd * p.sd); });
    var siv = iv.reduce(function (a, b) { return a + b; }, 0);
    var w = iv.map(function (v) { return v / siv; });
    var out = {};
    ['pm25', 'pm10', 'no2', 'so2'].forEach(function (k) {
      var sw = 0, sl = 0;
      parts.forEach(function (p, i) { if (p.c[k] > 0) { sw += w[i]; sl += w[i] * Math.log(p.c[k]); } });
      if (sw) out[k] = Math.exp(sl / sw);
    });
    var v = 0;
    parts.forEach(function (p, i) {
      parts.forEach(function (q, j) { v += w[i] * w[j] * p.sd * q.sd * (i === j ? 1 : MODEL_ERR_CORR); });
    });
    var half = parts.length > 1 ? Math.abs(Math.log(parts[0].c.pm25 / parts[1].c.pm25)) / 2 : 0;
    out.logSd = Math.sqrt(v + half * half);
    out.n = parts.length;
    out.corrections = parts.filter(function (p) { return p.learned; })
      .map(function (p) { return { id: p.id, factor: round(p.f, 2), from: bias[p.id].from }; });
    return out;
  }

  // ---------- WAQI (aqicn.org) ----------
  // Sub-indices are on the US scale; PM values are back-converted to concentrations.
  // WAQI mostly relays government stations, which are NOT counted. But it also carries
  // non-government monitors: US Embassy/Consulate stations and citizen networks (e.g.
  // AirGradient). Each station is classified by its data credits; only those count.
  // They're current readings (not 24h averages), so they get lower weight than
  // OpenAQ/PurpleAir 24h data.

  var WAQI_REF = /U\.?\s?S\.?\s*(Embassy|Consulate|Department of State|Mission)|AirNow|StateAir|Embassy|Consulate/i;
  var WAQI_GOV = /CPCB|Central Pollution|Pollution Control|PCB\b|\bIMD\b|Meteorolog|SAFAR|IITM|Ministry|Municipal|Corporation|Government|Govt|Smart City|DPCC|Board/i;
  var WAQI_CITIZEN = /AirGradient|PurpleAir|Sensor\.?\s?Community|luftdaten|Smart\s?Citizen|Kaatru|AirNet|aqi\.in|Purelogic|Citizen|Clarity|Airveda|Atmos|Respirer|Kaiterra|Open\s?Seneca/i;
  var WAQI_HINT = /Embassy|Consulate|AirGradient|IIT|Universit|College|Institute|School/i; // always look at these

  function waqiKind(name, attrib) {
    var a = attrib.join(' | ');
    if (WAQI_REF.test(a) || WAQI_REF.test(name)) return 'ref';
    if (WAQI_GOV.test(a)) return 'gov';
    if (WAQI_CITIZEN.test(a)) return 'citizen';
    return 'unknown';
  }

  function parseWaqiFeed(d, loc) {
    var iaqi = d.iaqi || {};
    var geo = (d.city && d.city.geo) || [];
    var conc = {
      pm25: iaqi.pm25 ? A.usAqiToConc('pm25', num(iaqi.pm25.v)) : null,
      pm10: iaqi.pm10 ? A.usAqiToConc('pm10', num(iaqi.pm10.v)) : null
    };
    var subs = subsFromConc(conc), ov = A.overall(subs);
    var name = (d.city && d.city.name) || 'Station';
    var attrib = (d.attributions || []).map(function (a) { return a.name; }).filter(Boolean)
      .filter(function (n) { return !/World Air Quality Index/i.test(n); });
    return {
      name: name, conc: conc,
      lat: geo.length === 2 ? num(geo[0]) : null, lon: geo.length === 2 ? num(geo[1]) : null,
      dist: geo.length === 2 ? A.distanceKm(loc.lat, loc.lon, num(geo[0]), num(geo[1])) : null,
      subs: subs, aqi: ov ? ov.aqi : null,
      time: d.time && d.time.iso ? new Date(d.time.iso) : null,
      attrib: attrib, kind: waqiKind(name, attrib)
    };
  }

  function fetchWaqi(loc, key, opts) {
    var maxFeeds = (opts && opts.maxFeeds) || 6;
    var tok = '?token=' + encodeURIComponent(key);
    var d = 0.25; // ~25 km box
    var box = (loc.lat - d) + ',' + (loc.lon - d) + ',' + (loc.lat + d) + ',' + (loc.lon + d);
    return getJSON('https://api.waqi.info/v2/map/bounds' + tok + '&latlng=' + box + '&networks=all')
      .then(function (j) {
        if (!j || j.status !== 'ok') throw new Error((j && j.data) || 'WAQI error');
        var near = (j.data || [])
          .filter(function (s) { return num(s.aqi) != null; })
          .map(function (s) {
            return { uid: s.uid, name: (s.station && s.station.name) || '', dist: A.distanceKm(loc.lat, loc.lon, s.lat, s.lon) };
          })
          .filter(function (s) { return s.dist <= NEAR_KM; })
          .sort(function (a, b) { return a.dist - b.dist; });
        // The nearest stations, plus any whose name suggests a non-government monitor.
        var pick = near.slice(0, maxFeeds).concat(near.slice(maxFeeds).filter(function (s) { return WAQI_HINT.test(s.name); }).slice(0, 6));
        var uids = pick.map(function (s) { return '@' + s.uid; });
        if (!uids.length) uids = ['geo:' + loc.lat + ';' + loc.lon]; // nearest station anywhere
        return Promise.allSettled(uids.map(function (u) {
          return getJSON('https://api.waqi.info/feed/' + u + '/' + tok).then(function (f) {
            if (!f || f.status !== 'ok') throw new Error('feed error');
            return parseWaqiFeed(f.data, loc);
          });
        }));
      })
      .then(function (settled) {
        var st = settled.filter(function (s) { return s.status === 'fulfilled'; }).map(function (s) { return s.value; });
        var fresh = Date.now() - 3 * 3600 * 1000;
        var ok = st.filter(function (s) { return s.aqi != null && s.dist != null && s.dist <= FALLBACK_KM; });
        if (!ok.length) {
          var far = st.filter(function (s) { return s.dist != null; })[0];
          return { status: 'empty', detail: [], note: far ? 'Nearest WAQI station is ' + round(far.dist) + ' km away, too far to compare.' : 'No WAQI station data nearby.' };
        }
        ok.sort(function (a, b) { return a.dist - b.dist; });
        var indep = ok.filter(function (s) {
          return (s.kind === 'ref' || s.kind === 'citizen') && s.conc.pm25 != null && s.dist <= NEAR_KM && s.time && s.time.getTime() > fresh;
        });
        var relay = ok.filter(function (s) { return indep.indexOf(s) < 0; });
        var label = { ref: 'US Embassy/Consulate · counted', citizen: 'citizen sensor · counted', gov: 'government', unknown: 'source unclear' };
        var base = {
          time: latestOf(ok),
          summary: (relay.length ? 'Median of ' + relay.length + ' relayed station' + (relay.length > 1 ? 's' : '') : 'Independent stations only') +
            (indep.length ? ' · ' + indep.length + ' independent counted' : ''),
          detail: ok.map(function (s) {
            return { text: s.name, meta: round(s.dist, 1) + ' km · AQI ' + s.aqi + ' · ' + label[s.kind] };
          }),
          obs: indep.map(function (s) {
            return { pm25: round(s.conc.pm25, 1), dist: round(s.dist, 1), cls: s.kind === 'ref' ? 'sensor' : 'raw',
              lat: s.lat, lon: s.lon, src: 'waqi' };
          }),
          note: 'The headline WAQI number is mostly government stations relayed, so it isn’t counted. ' +
            (indep.length ? indep.length + ' non-government station(s) here are counted in the independent estimate (current readings, lower weight). ' : '') +
            'Values back-converted from the US scale (approximate).'
        };
        var use = relay.length ? relay : ok;
        var res = finish(base, medianSubs(use.map(function (s) { return s.subs; })));
        res.aqi = Math.round(A.median(use.map(function (s) { return s.aqi; })));
        return res;
      });
  }

  // ---------- OpenAQ (citizen sensors + non-government reference monitors) ----------
  // OpenAQ does not allow browser (CORS) requests, so this runs in the collector only.
  // Uses hourly averages over the last 24h (CPCB-style, at least 16 hours), not "latest" readings.
  // Government (CPCB/state board) stations are skipped: we already show those separately.
  // US Embassy/Consulate monitors are reference-grade and non-government (for India) → trusted most.
  // AirGradient sensors (PMS5003) are corrected with the EPA formula; other low-cost sensors are
  // used as-is with low weight, since we can't tell how their provider processed them.

  var REF_INDEPENDENT = /AirNow|Embassy|Consulate|StateAir|US Diplomatic/i;
  var CORRECTABLE = /AirGradient|PurpleAir/i;
  // Government stations. OpenAQ doesn't always flag them as monitors, but their names end in the
  // agency: "ITO, Delhi - CPCB", "Talkatora Garden, Delhi - DPCC", "Bandra, Mumbai - MPCB", "... - IITM".
  var GOV_NAME = /\s[-–]\s*(CPCB|DPCC|IMD|IITM|SAFAR|NEERI|[A-Z]{0,6}PCB|[A-Z]{0,6}PCC)\s*$|Pollution Control|CAAQM/i;
  var GOV_PROVIDER = /CPCB|caaqm|Central Pollution|Pollution Control|India Meteorolog|IITM|SAFAR/i;

  function isGovLocation(l) {
    var prov = ((l.provider && l.provider.name) || '') + ' ' + ((l.owner && l.owner.name) || '');
    return GOV_NAME.test(l.name || '') || GOV_PROVIDER.test(prov);
  }

  // Government data often reaches OpenAQ a few hours late. Use the 24 hours ending at the
  // sensor's latest hour, as long as that is recent (within 6 hours).
  function last24(byHour) {
    var hours = Object.keys(byHour).sort();
    if (!hours.length) return [];
    var end = Date.parse(hours[hours.length - 1] + ':00:00Z');
    if (Date.now() - end > 7 * 3600 * 1000) return [];
    return hours.filter(function (h) { return Date.parse(h + ':00:00Z') > end - 24 * 3600 * 1000; });
  }

  function openAqHours(api, H, sensorId, pause) {
    var from = new Date(Date.now() - 32 * 3600 * 1000).toISOString();
    return sleep(pause).then(function () {
      return getJSON(api + '/sensors/' + sensorId + '/hours?datetime_from=' + encodeURIComponent(from) + '&limit=60', H);
    }).then(function (j) {
      var byHour = {};
      (j.results || []).forEach(function (r) {
        var t = r.period && r.period.datetimeFrom && r.period.datetimeFrom.utc;
        var v = num(r.value);
        if (t && v != null && v >= 0) byHour[t.slice(0, 13)] = v;
      });
      return byHour;
    });
  }

  var OPENAQ_API = 'https://api.openaq.org/v3';
  var oaqLocCache = {};

  function openAqLocations(loc, key) {
    var url = OPENAQ_API + '/locations?coordinates=' + loc.lat + ',' + loc.lon + '&radius=' + (NEAR_KM * 1000) + '&limit=100';
    var c = oaqLocCache[url];
    if (c && Date.now() - c.t < 10 * 60000) return c.p;
    var p = getJSON(url, { 'X-API-Key': key });
    oaqLocCache[url] = { t: Date.now(), p: p };
    p.catch(function () { delete oaqLocCache[url]; });
    return p;
  }

  function fetchOpenAq(loc, key, opts) {
    var pause = (opts && opts.pause) || 0;
    var H = { 'X-API-Key': key };
    var api = OPENAQ_API;
    return openAqLocations(loc, key).then(function (j) {
      var cutoff = Date.now() - 6 * 3600 * 1000;
      var locs = (j.results || []).map(function (l) {
        var who = ((l.provider && l.provider.name) || '') + ' ' + ((l.owner && l.owner.name) || '') + ' ' + (l.name || '');
        var pm = (l.sensors || []).filter(function (s) { return s.parameter && s.parameter.name === 'pm25'; })[0];
        var rh = (l.sensors || []).filter(function (s) { return s.parameter && s.parameter.name === 'relativehumidity'; })[0];
        var last = l.datetimeLast && l.datetimeLast.utc ? Date.parse(l.datetimeLast.utc) : 0;
        var cls = REF_INDEPENDENT.test(who) ? 'ref' : (l.isMonitor || isGovLocation(l)) ? null : CORRECTABLE.test(who) ? 'sensor' : 'raw';
        if (!pm || !cls || last < cutoff || !l.coordinates) return null;
        return {
          l: l, pmId: pm.id, rhId: rh && cls === 'sensor' ? rh.id : null, cls: cls,
          who: (l.provider && l.provider.name) || '',
          dist: A.distanceKm(loc.lat, loc.lon, l.coordinates.latitude, l.coordinates.longitude)
        };
      }).filter(function (x) { return x && x.dist <= NEAR_KM; }).sort(function (a, b) {
        return (a.cls === 'ref' ? 0 : 1) - (b.cls === 'ref' ? 0 : 1) || a.dist - b.dist;
      }).slice(0, 6);

      if (!locs.length) return { status: 'empty', detail: [], note: 'No active non-government monitors or citizen sensors within ' + NEAR_KM + ' km on OpenAQ.' };

      // Sequential with a pause, to stay inside OpenAQ's rate limit.
      var out = [];
      return locs.reduce(function (p, x) {
        return p.then(function () { return openAqHours(api, H, x.pmId, pause); })
          .then(function (pmH) {
            return (x.rhId ? openAqHours(api, H, x.rhId, pause) : Promise.resolve({})).then(function (rhH) {
              var hours = last24(pmH);
              if (hours.length < 16) return; // CPCB rule: a 24h average needs 16+ valid hours
              var vals = hours.map(function (h) {
                return x.cls === 'sensor' ? A.correctPurpleAir(pmH[h], rhH[h]) : pmH[h];
              });
              // Flatline check: a sensor stuck on one value for 6+ hours is broken.
              var sorted = hours.slice().sort(), run = 1, stuck = false;
              for (var i = 1; i < sorted.length; i++) {
                run = pmH[sorted[i]] === pmH[sorted[i - 1]] ? run + 1 : 1;
                if (run >= 6) stuck = true;
              }
              if (stuck) return;
              var c = A.mean(vals);
              out.push({ x: x, pm25: c, aqi: A.subIndex('pm25', c), hours: hours.length,
                time: new Date(sorted[sorted.length - 1] + ':00:00Z') });
            });
          }, function () { /* skip one failing location */ });
      }, Promise.resolve()).then(function () {
        if (!out.length) return { status: 'empty', detail: [], note: 'Nearby sensors don’t have 16+ hours of data in the last day.' };
        var keep = A.robustKeep(out.map(function (s) { return s.pm25; }));
        var ok = out.filter(function (s, i) { return keep[i]; });
        var label = { ref: 'reference monitor', sensor: 'corrected', raw: 'uncorrected' };
        var pm = Math.exp(A.median(ok.map(function (s) { return Math.log(Math.max(s.pm25, 0.1)); })));
        var res = finish({
          time: latestOf(ok),
          summary: (ok.length === 1 ? '1 site' : 'Median of ' + ok.length + ' sites') + ' · 24h average',
          detail: ok.map(function (s) {
            return { text: s.x.l.name || ('Location ' + s.x.l.id),
              meta: round(s.x.dist, 1) + ' km · AQI ' + s.aqi + ' · ' + label[s.x.cls] + (s.x.who ? ' · ' + s.x.who : '') };
          }),
          obs: ok.map(function (s) { return { pm25: round(s.pm25, 1), dist: round(s.x.dist, 1), cls: s.x.cls,
            lat: s.x.l.coordinates.latitude, lon: s.x.l.coordinates.longitude, src: 'openaq' }; }),
          note: '24-hour averages from hourly data (16+ hours required). Sensors stuck on one value are dropped.' +
            (out.length > ok.length ? ' ' + (out.length - ok.length) + ' outlier(s) ignored.' : '')
        }, { pm25: A.subIndex('pm25', pm) });
        return res;
      });
    });
  }

  // ---------- CPCB stations via OpenAQ (fallback for the government figure) ----------
  // data.gov.in refuses requests from outside India (e.g. GitHub's servers). OpenAQ carries the
  // same government stations, so the collector can rebuild CPCB's PM-based AQI from their
  // hourly data: 24h averages with 16+ hours, per station, then the median station.

  function fetchCpcbViaOpenAq(loc, key, opts) {
    var pause = (opts && opts.pause) || 0;
    var H = { 'X-API-Key': key };
    return openAqLocations(loc, key).then(function (j) {
      var cutoff = Date.now() - 6 * 3600 * 1000;
      var gov = (j.results || []).map(function (l) {
        var who = ((l.provider && l.provider.name) || '') + ' ' + ((l.owner && l.owner.name) || '') + ' ' + (l.name || '');
        var last = l.datetimeLast && l.datetimeLast.utc ? Date.parse(l.datetimeLast.utc) : 0;
        if (REF_INDEPENDENT.test(who) || !(l.isMonitor || isGovLocation(l)) || last < cutoff || !l.coordinates) return null;
        var find = function (n) { return (l.sensors || []).filter(function (s) { return s.parameter && s.parameter.name === n; })[0]; };
        var pm25 = find('pm25'), pm10 = find('pm10');
        if (!pm25 && !pm10) return null;
        return { l: l, pm25: pm25, pm10: pm10,
          dist: A.distanceKm(loc.lat, loc.lon, l.coordinates.latitude, l.coordinates.longitude) };
      }).filter(function (x) { return x && x.dist <= NEAR_KM; })
        .sort(function (a, b) { return a.dist - b.dist; }).slice(0, 8);
      if (!gov.length) return { status: 'empty', detail: [], note: 'No government station within ' + NEAR_KM + ' km on OpenAQ.' };

      var out = [];
      return gov.reduce(function (p, x) {
        return p.then(function () {
          var subs = {};
          var one = function (sensor, id) {
            if (!sensor) return Promise.resolve();
            return openAqHours(OPENAQ_API, H, sensor.id, pause).then(function (byHour) {
              var v = last24(byHour).map(function (h) { return byHour[h]; });
              if (v.length >= 16) subs[id] = A.subIndex(id, A.mean(v));
            });
          };
          return one(x.pm25, 'pm25').then(function () { return one(x.pm10, 'pm10'); }).then(function () {
            var ov = A.overall(subs);
            if (ov) out.push({ name: x.l.name || ('Station ' + x.l.id), dist: x.dist, subs: subs, aqi: ov.aqi,
              time: x.l.datetimeLast && x.l.datetimeLast.utc ? new Date(x.l.datetimeLast.utc) : null });
          }, function () { /* skip one failing station */ });
        });
      }, Promise.resolve()).then(function () {
        if (!out.length) return { status: 'empty', detail: [], note: 'Government stations nearby don’t have 16+ hours of PM data.' };
        var base = {
          time: latestOf(out),
          summary: (out.length === 1 ? '1 station' : 'Median of ' + out.length + ' stations') + ' · via OpenAQ',
          detail: out.map(function (s) { return { text: s.name, meta: round(s.dist, 1) + ' km · AQI ' + s.aqi }; }),
          note: 'Government stations’ own readings, relayed by OpenAQ (data.gov.in blocks requests from outside India). ' +
            'Recalculated from PM2.5 and PM10 with CPCB’s 24h method; CPCB’s published figure can differ slightly.'
        };
        var res = finish(base, medianSubs(out.map(function (s) { return s.subs; })));
        res.aqi = Math.round(A.median(out.map(function (s) { return s.aqi; })));
        return res;
      });
    });
  }

  // ---------- PurpleAir (citizen sensors) ----------
  // PurpleAir's API only gives raw readings, which read high in humid Indian air.
  // For each outdoor sensor: check channels A and B agree, average them, apply the US EPA
  // correction (the version that holds at very high levels) with the sensor's own humidity.
  // The hourly collector keeps each sensor's corrected hourly values and averages the last
  // 24 (needs 16+), which is how CPCB averages. Until then, and for live checks in the
  // browser, it corrects each channel's 24h average instead (close, but approximate).

  function fetchPurpleAir(loc, key, opts) {
    var hist = opts && opts.paHistory; // { sensorIndex: [[hourMs, corrected], ...] }, collector only
    var hourMs = Math.floor(Date.now() / 3600000) * 3600000;
    var d = 0.23; // ~25 km box
    var url = 'https://api.purpleair.com/v1/sensors?fields=name,latitude,longitude,humidity,' +
      'pm2.5_60minute_a,pm2.5_60minute_b,pm2.5_24hour_a,pm2.5_24hour_b,last_seen' +
      '&location_type=0&max_age=7200' +
      '&nwlng=' + (loc.lon - d) + '&nwlat=' + (loc.lat + d) + '&selng=' + (loc.lon + d) + '&selat=' + (loc.lat - d);
    return getJSON(url, { 'X-API-Key': key }).then(function (j) {
      var f = (j && j.fields) || [];
      var col = function (n) { return f.indexOf(n); };
      var get = function (r, n) { return col(n) < 0 ? null : num(r[col(n)]); };
      var abFail = 0, stuck = 0;
      var all = ((j && j.data) || []).map(function (r) {
        var lat = get(r, 'latitude'), lon = get(r, 'longitude');
        var id = String(r[col('sensor_index')]);
        var rh = get(r, 'humidity');
        var h1 = A.abMean(get(r, 'pm2.5_60minute_a'), get(r, 'pm2.5_60minute_b'));
        var h24 = A.abMean(get(r, 'pm2.5_24hour_a'), get(r, 'pm2.5_24hour_b'));
        if (h1 == null && h24 == null) { abFail++; return null; }
        var c1 = h1 == null ? null : A.correctPurpleAir(h1, rh);
        var pm = null, method = 'approx';
        if (hist) {
          var series = (hist[id] || []).filter(function (p) { return p[0] > hourMs - 24 * 3600000 && p[0] !== hourMs; });
          if (c1 != null) series.push([hourMs, round(c1, 1)]);
          hist[id] = series;
          var last6 = series.slice(-6).map(function (p) { return p[1]; });
          if (last6.length === 6 && last6.every(function (v) { return v === last6[0]; })) { stuck++; return null; }
          if (series.length >= 16) { pm = A.mean(series.map(function (p) { return p[1]; })); method = 'hourly'; }
        }
        if (pm == null && h24 != null) pm = A.correctPurpleAir(h24, rh);
        if (pm == null) return null;
        return {
          name: r[col('name')] || ('Sensor ' + id), pm: pm, method: method, lat: lat, lon: lon,
          dist: lat == null || lon == null ? Infinity : A.distanceKm(loc.lat, loc.lon, lat, lon),
          time: get(r, 'last_seen') ? new Date(get(r, 'last_seen') * 1000) : null
        };
      }).filter(function (s) { return s && s.dist <= NEAR_KM; });

      var keep = A.robustKeep(all.map(function (s) { return s.pm; }));
      var ok = all.filter(function (s, i) { return keep[i]; }).sort(function (a, b) { return a.dist - b.dist; });
      if (!ok.length) return { status: 'empty', detail: [], note: 'No outdoor PurpleAir sensors with good data within ' + NEAR_KM + ' km.' };
      ok.forEach(function (s) { s.aqi = A.subIndex('pm25', s.pm); });
      var hourly = ok.filter(function (s) { return s.method === 'hourly'; }).length;
      var pm = Math.exp(A.median(ok.map(function (s) { return Math.log(Math.max(s.pm, 0.1)); })));

      var base = {
        time: latestOf(ok),
        summary: (ok.length === 1 ? '1 sensor' : 'Median of ' + ok.length + ' sensors') + ' · corrected',
        detail: ok.slice(0, 8).map(function (s) {
          return { text: s.name, meta: round(s.dist, 1) + ' km · AQI ' + s.aqi };
        }),
        obs: ok.map(function (s) { return { pm25: round(s.pm, 1), dist: round(s.dist, 1), cls: 'sensor', lat: s.lat, lon: s.lon, src: 'purpleair' }; }),
        note: 'Corrected for humidity with the US EPA formula; channels A and B must agree. ' +
          (hourly === ok.length ? '24h average of corrected hourly readings.' :
            hourly ? hourly + ' of ' + ok.length + ' from corrected hourly readings, the rest approximate.' :
            'Approximate 24h value (hourly history still building).') +
          (all.length > ok.length ? ' ' + (all.length - ok.length) + ' outlier sensor(s) ignored.' : '') +
          (abFail ? ' ' + abFail + ' sensor(s) dropped: channels disagree.' : '') +
          (stuck ? ' ' + stuck + ' stuck sensor(s) dropped.' : '')
      };
      if (ok.length > 8) base.detail.push({ text: '+ ' + (ok.length - 8) + ' more sensors', meta: '' });
      return finish(base, { pm25: A.subIndex('pm25', pm) });
    });
  }

  /** The independent estimate from a set of source results (shared by page and collector). */
  var OBS_WEIGHT = { ref: 1, sensor: 0.4, raw: 0.25 };

  function sourcesById(results) {
    var by = {};
    results.forEach(function (r) { if (r && r.status === 'ok') by[r.id || (r.src && r.src.id)] = r; });
    return by;
  }

  // Independent ground observations from all sources, best data first (24h corrected),
  // so a monitor seen in two sources keeps its better copy.
  function collectObs(by) {
    var obs = [];
    ['purpleair', 'openaq', 'waqi'].forEach(function (id) {
      ((by[id] && by[id].obs) || []).forEach(function (o) {
        var dup = o.lat != null && obs.some(function (p) {
          return p.lat != null && A.distanceKm(o.lat, o.lon, p.lat, p.lon) < 0.3;
        });
        if (!dup) obs.push(o);
      });
    });
    return obs;
  }

  /**
   * What independent ground readings near the city centre say, ignoring the models. Used to
   * learn the models' bias. Needs one reference monitor or two corrected sensors within 15 km.
   */
  function groundConsensus(results) {
    var obs = collectObs(sourcesById(results)).filter(function (o) { return o.pm25 > 0 && o.dist <= 15; });
    var keep = A.robustKeep(obs.map(function (o) { return o.pm25; }));
    obs = obs.filter(function (o, i) { return keep[i]; });
    var ev = 0, sw = 0, sl = 0, ref = null;
    obs.forEach(function (o) {
      var cw = OBS_WEIGHT[o.cls] || OBS_WEIGHT.raw, w = cw / (o.dist * o.dist + 9);
      ev += cw; sw += w; sl += w * Math.log(o.pm25);
      if (o.cls === 'ref' && (!ref || o.dist < ref.dist)) ref = o;
    });
    if (ev < 0.8) return null;
    return { pm25: round(Math.exp(sl / sw), 1), n: obs.length, ref: ref ? ref.pm25 : null };
  }

  /** The independent estimate from a set of source results (shared by page and collector). */
  function independent(results, bias) {
    var by = sourcesById(results);
    var model = combineModels([{ id: 'cams', conc: by.cams && by.cams.conc }, { id: 'nasa', conc: by.nasa && by.nasa.conc }], bias);
    var est = A.fuse(model, collectObs(by));
    if (est && model) est.corrections = model.corrections;
    return est;
  }

  root.AQSources = {
    CITIES: CITIES, SOURCES: SOURCES, NEAR_KM: NEAR_KM,
    fetchers: { cpcb: fetchCpcb, cams: fetchCams, nasa: fetchNasa, waqi: fetchWaqi, openaq: fetchOpenAq, purpleair: fetchPurpleAir },
    independent: independent, cpcbViaOpenAq: fetchCpcbViaOpenAq,
    groundConsensus: groundConsensus, learnBias: learnBias, REGION: REGION,
    clearCache: function () { cpcbCache = null; oaqLocCache = {}; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
