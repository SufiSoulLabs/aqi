#!/usr/bin/env node
/*
 * Hourly collector for Clear Air Check (run by .github/workflows/collect-aqi.yml).
 * Fetches every source for every city server-side, then writes:
 *   aqi/data/latest.json             full snapshot the page loads instantly
 *   aqi/data/history/YYYY-MM.csv     one row per city per hour (for the history chart)
 *   aqi/data/purpleair-hourly.json   each PurpleAir sensor's corrected hourly PM2.5, last 24h
 * Keys come from env: DATA_GOV_IN_KEY, WAQI_TOKEN, OPENAQ_KEY, PURPLEAIR_KEY (all optional).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const AQI_DIR = path.join(__dirname, '..', 'aqi');
require(path.join(AQI_DIR, 'aqi.js'));
require(path.join(AQI_DIR, 'sources.js'));
const S = globalThis.AQSources;

const KEYS = {
  cpcb: process.env.DATA_GOV_IN_KEY || '',
  waqi: process.env.WAQI_TOKEN || '',
  openaq: process.env.OPENAQ_KEY || '',
  purpleair: process.env.PURPLEAIR_KEY || ''
};
const OUT = path.join(AQI_DIR, 'data');
const COLS = ['independent', ...S.SOURCES.map((s) => s.id)];
const PA_HIST = path.join(OUT, 'purpleair-hourly.json');
let nasaHourly = null; // written by scripts/geoscf.py just before this runs
try { nasaHourly = JSON.parse(fs.readFileSync(path.join(OUT, 'geoscf-hourly.json'), 'utf8')); } catch (e) { /* not available */ }

// Calibration log: each model's raw 24h PM2.5 next to the independent ground consensus, per city
// and hour. The models' biases are learned from the last 30 days of it (see learnBias in sources.js).
const CALIB_DIR = path.join(OUT, 'calib');
const CALIB_COLS = ['time', 'city', 'cams', 'nasa', 'ground', 'ground_n', 'ground_ref'];

function monthsBack(n) {
  const out = [], d = new Date();
  for (let i = 0; i < n; i++) { out.push(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7)); }
  return out;
}

function readCalib() {
  const rows = [];
  for (const ym of monthsBack(2)) {
    const file = path.join(CALIB_DIR, ym + '.csv');
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const cols = lines.shift().split(',');
    for (const l of lines) {
      const v = l.split(','), r = {};
      cols.forEach((c, i) => { r[c] = c === 'time' || c === 'city' ? v[i] : (v[i] === '' ? null : +v[i]); });
      r.time = Date.parse(r.time.replace('Z', ':00Z'));
      rows.push(r);
    }
  }
  return rows;
}

function writeCalib(hourIso, cities) {
  fs.mkdirSync(CALIB_DIR, { recursive: true });
  const file = path.join(CALIB_DIR, hourIso.slice(0, 7) + '.csv');
  let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').slice(1) : [];
  lines = lines.filter((l) => l && !l.startsWith(hourIso + ','));
  for (const [name, c] of Object.entries(cities)) {
    const m = (id) => (c.sources[id] && c.sources[id].status === 'ok' && c.sources[id].conc ? c.sources[id].conc.pm25 : null);
    const g = c.ground;
    const row = [hourIso, name, m('cams'), m('nasa'), g ? g.pm25 : null, g ? g.n : null, g ? g.ref : null];
    if (row[2] != null || row[3] != null) lines.push(row.map((v) => (v == null ? '' : v)).join(','));
  }
  fs.writeFileSync(file, CALIB_COLS.join(',') + '\n' + lines.join('\n') + '\n');
}

const modelBias = S.learnBias(readCalib());

// Each PurpleAir sensor's corrected hourly values for the last 24h (to build CPCB-style 24h averages).
let paHistory = {};
try { paHistory = JSON.parse(fs.readFileSync(PA_HIST, 'utf8')); } catch (e) { /* first run */ }

async function collectCity(city) {
  const sources = {};
  for (const src of S.SOURCES) {
    const key = src.keyName ? KEYS[src.keyName] : null;
    if (src.keyName && !key) { sources[src.id] = { status: 'nokey' }; continue; }
    try {
      const r = await S.fetchers[src.id](city, key, { pause: 1100, paHistory, maxFeeds: 15, nasaHourly });
      sources[src.id] = {
        status: r.status, aqi: r.aqi ?? null, dominant: r.dominant ?? null, subs: r.subs || {},
        summary: r.summary || null, detail: r.detail || [], note: r.note || null,
        conc: r.conc || undefined, obs: r.obs || undefined, notCounted: r.notCounted || undefined,
        time: r.time ? new Date(r.time).toISOString() : null
      };
    } catch (e) {
      sources[src.id] = { status: 'error', error: String(e.message || e) };
    }
  }
  // data.gov.in blocks requests from outside India: get the same stations from OpenAQ instead.
  if (sources.cpcb.status !== 'ok' && KEYS.openaq) {
    try {
      const r = await S.cpcbViaOpenAq(city, KEYS.openaq, { pause: 1100 });
      if (r.status === 'ok' || sources.cpcb.status === 'nokey') {
        sources.cpcb = {
          status: r.status, aqi: r.aqi ?? null, dominant: r.dominant ?? null, subs: r.subs || {},
          summary: r.summary || null, detail: r.detail || [], note: r.note || null,
          time: r.time ? new Date(r.time).toISOString() : null
        };
      }
    } catch (e) { /* keep the original CPCB error */ }
  }
  const list = Object.entries(sources).map(([id, r]) => Object.assign({ id }, r));
  const est = S.independent(list, modelBias[city.name]);
  return { sources, independent: est, ground: S.groundConsensus(list) };
}

function writeHistory(hourIso, cities) {
  const dir = path.join(OUT, 'history');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, hourIso.slice(0, 7) + '.csv');
  const header = ['time', 'city', ...COLS].join(',');
  let lines = [];
  if (fs.existsSync(file)) {
    // Re-map old rows to the current columns, so adding a source never breaks history.
    const old = fs.readFileSync(file, 'utf8').trim().split('\n');
    const oldCols = old.shift().split(',');
    lines = old.filter(Boolean).map((l) => {
      const v = l.split(','), row = {};
      oldCols.forEach((c, i) => { row[c] = v[i] ?? ''; });
      return [row.time, row.city, ...COLS.map((c) => row[c] ?? '')].join(',');
    });
  }
  lines = lines.filter((l) => !l.startsWith(hourIso + ',')); // re-run in the same hour replaces it
  for (const [name, c] of Object.entries(cities)) {
    const vals = COLS.map((id) => id === 'independent' ? (c.independent && c.independent.aqi != null ? c.independent.aqi : '')
      : (c.sources[id].status === 'ok' ? c.sources[id].aqi : ''));
    if (vals.some((v) => v !== '')) lines.push([hourIso, name, ...vals].join(','));
  }
  fs.writeFileSync(file, header + '\n' + lines.join('\n') + '\n');
}

(async () => {
  const started = new Date();
  const cities = {};
  for (const city of S.CITIES) {
    cities[city.name] = Object.assign({ lat: city.lat, lon: city.lon }, await collectCity(city));
    const summary = S.SOURCES.map((x) => x.id).map((id) => {
      const s = cities[city.name].sources[id];
      return id + '=' + (s.status === 'ok' ? s.aqi : s.status);
    }).join(' ');
    const est = cities[city.name].independent;
    console.log(city.name.padEnd(10), 'independent=' + (est ? est.aqi + '(' + est.mode + ',' + est.confidence + ')' : '-'), summary);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const snapshot = { generated: started.toISOString(), cities, modelBias };
  fs.writeFileSync(path.join(OUT, 'latest.json'), JSON.stringify(snapshot));
  const cutoff = Date.now() - 25 * 3600 * 1000; // forget sensors that stopped reporting
  for (const id of Object.keys(paHistory)) {
    paHistory[id] = paHistory[id].filter((p) => p[0] > cutoff);
    if (!paHistory[id].length) delete paHistory[id];
  }
  fs.writeFileSync(PA_HIST, JSON.stringify(paHistory));

  const hour = new Date(started);
  hour.setUTCMinutes(0, 0, 0);
  writeHistory(hour.toISOString().slice(0, 13) + ':00Z', cities);
  writeCalib(hour.toISOString().slice(0, 13) + ':00Z', cities);
  const learned = Object.entries(modelBias).filter(([, b]) => b.cams.from !== 'none')
    .map(([n, b]) => n + ' cams×' + Math.exp(b.cams.b).toFixed(2) + ' nasa×' + Math.exp(b.nasa.b).toFixed(2) + ' (' + b.cams.from + ')');
  console.log('Model corrections:', learned.length ? learned.join('; ') : 'none yet (needs ground data)');

  const anyOk = Object.values(cities).some((c) => Object.values(c.sources).some((s) => s.status === 'ok'));
  if (!anyOk) { console.error('No source returned data.'); process.exit(1); }
})();
