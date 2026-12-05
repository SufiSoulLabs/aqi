// Data sources (with fake APIs), government-vs-independent classification, and bias learning.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { A, S, fakeFetch, iso, HOUR, openAqHours } = require('./helpers');

const DELHI = S.CITIES.find((c) => c.name === 'Delhi');

// ---------- city list ----------

test('12 cities, each with a region for sharing model corrections', () => {
  assert.equal(S.CITIES.length, 12);
  for (const c of S.CITIES) assert.ok(S.REGION[c.name], `${c.name} has no region`);
});

test('the NASA script can read the city list (same pattern as scripts/geoscf.py)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'sources.js'), 'utf8');
  const found = [...src.matchAll(/\{ name: '([^']+)', lat: ([\d.]+), lon: ([\d.]+) \}/g)].map((m) => m[1]);
  assert.deepEqual(found, S.CITIES.map((c) => c.name));
});

// ---------- OpenAQ: who counts as independent ----------

function openAqLocations() {
  const loc = (id, name, provider, isMonitor, lat, lon, sensors) => ({
    id, name, isMonitor, provider: { name: provider }, coordinates: { latitude: lat, longitude: lon },
    datetimeLast: { utc: iso(HOUR) }, sensors
  });
  const s = (id, p) => ({ id, parameter: { name: p } });
  return {
    results: [
      loc(1, 'Air Check', 'AirGradient', false, 28.62, 77.21, [s(10, 'pm25'), s(11, 'relativehumidity')]),
      loc(2, 'Anand Lok', 'AirGradient', false, 28.56, 77.21, [s(20, 'pm25'), s(21, 'relativehumidity')]),
      loc(3, 'New Delhi', 'AirNow', true, 28.598, 77.189, [s(30, 'pm25')]),
      loc(4, 'Talkatora Garden, Delhi - DPCC', 'N/A', false, 28.625, 77.2, [s(40, 'pm25')]), // mislabelled govt
      loc(5, 'ITO, Delhi - CPCB', 'CPCB', true, 28.63, 77.24, [s(50, 'pm25'), s(51, 'pm10')]),
      loc(6, 'Stuck unit', 'AirGradient', false, 28.61, 77.2, [s(60, 'pm25')]),
      loc(7, 'Far away', 'AirGradient', false, 29.5, 77.2, [s(70, 'pm25')])
    ]
  };
}

function openAqFakes() {
  const vary = (base) => Array.from({ length: 24 }, (_, i) => base + (i % 3) * 5);
  return fakeFetch([
    [/openaq\.org\/v3\/locations\?/, openAqLocations],
    [/sensors\/(10|20)\/hours/, () => openAqHours(vary(220))],
    [/sensors\/(11|21)\/hours/, () => openAqHours(Array(24).fill(60))],
    [/sensors\/30\/hours/, () => openAqHours(vary(200))],
    [/sensors\/40\/hours/, () => openAqHours(vary(150), 3)], // government data arrives 3 h late
    [/sensors\/50\/hours/, () => openAqHours(vary(140), 3)],
    [/sensors\/51\/hours/, () => openAqHours(vary(260), 3)],
    [/sensors\/60\/hours/, () => openAqHours(Array(24).fill(999))], // flatlined
    [/sensors\/70\/hours/, () => openAqHours(vary(500))]
  ]);
}

test('OpenAQ: government stations never count as independent, even when mislabelled', async () => {
  openAqFakes();
  const r = await S.fetchers.openaq(DELHI, 'key', { pause: 0 });
  const names = r.detail.map((d) => d.text);
  assert.ok(names.includes('New Delhi'), 'US Embassy monitor counted');
  assert.ok(names.includes('Air Check') && names.includes('Anand Lok'));
  assert.ok(!names.some((n) => /DPCC|CPCB/.test(n)), 'government station leaked in: ' + names);
  assert.ok(!names.includes('Stuck unit'), 'flatlined sensor should be dropped');
  assert.ok(!names.includes('Far away'), 'beyond 25 km');
  const ref = r.obs.find((o) => o.cls === 'ref');
  assert.ok(ref && Math.abs(ref.pm25 - 205) < 1, 'embassy kept as reference, uncorrected');
  for (const o of r.obs.filter((o) => o.cls === 'sensor')) {
    assert.ok(o.pm25 < 220, 'AirGradient readings get the humidity correction');
  }
});

test('OpenAQ: the government figure uses government stations, including mislabelled and late ones', async () => {
  openAqFakes();
  const g = await S.cpcbViaOpenAq(DELHI, 'key', { pause: 0 });
  assert.equal(g.status, 'ok');
  const names = g.detail.map((d) => d.text).sort();
  assert.deepEqual(names, ['ITO, Delhi - CPCB', 'Talkatora Garden, Delhi - DPCC']);
  assert.ok(!names.includes('New Delhi'), 'embassy is not government (for India)');
});

test('OpenAQ: data that stopped more than ~7 hours ago is not used', async () => {
  fakeFetch([
    [/openaq\.org\/v3\/locations\?/, () => ({ results: [{
      id: 1, name: 'Old sensor', isMonitor: false, provider: { name: 'AirGradient' },
      coordinates: { latitude: 28.62, longitude: 77.21 }, datetimeLast: { utc: iso(HOUR) },
      sensors: [{ id: 10, parameter: { name: 'pm25' } }] }] })],
    [/sensors\/10\/hours/, () => openAqHours(Array(24).fill(100).map((v, i) => v + i), 10)]
  ]);
  const r = await S.fetchers.openaq(DELHI, 'key', { pause: 0 });
  assert.equal(r.status, 'empty');
});

// ---------- WAQI ----------

function waqiFakes() {
  const station = (uid, name, lat, lon, aqi) => ({ uid, lat, lon, aqi: String(aqi), station: { name } });
  const feeds = {
    1: ['ITO, Delhi', [28.6286, 77.241], 268, 'CPCB - India Central Pollution Control Board'],
    2: ['US Embassy, New Delhi', [28.598, 77.189], 300, 'U.S. Department of State Air Quality Monitoring Program'],
    3: ['Hauz Khas, Delhi', [28.55, 77.2], 280, 'AirGradient'],
    4: ['Somewhere', [28.52, 77.15], 250, 'Unknown network']
  };
  return fakeFetch([
    [/map\/bounds/, () => ({ status: 'ok', data: Object.entries(feeds).map(([uid, f]) => station(+uid, f[0], f[1][0], f[1][1], f[2])) })],
    [/feed\/@(\d+)/, (u) => {
      const f = feeds[u.match(/@(\d+)/)[1]];
      return { status: 'ok', data: { aqi: f[2], city: { name: f[0], geo: f[1] }, iaqi: { pm25: { v: f[2] } },
        time: { iso: iso(HOUR / 2) }, attributions: [{ name: f[3] }, { name: 'World Air Quality Index Project' }] } };
    }]
  ]);
}

test('WAQI: only US Embassy and citizen stations count; government and unknown ones do not', async () => {
  waqiFakes();
  const w = await S.fetchers.waqi(DELHI, 'token', { maxFeeds: 15 });
  const counted = w.detail.filter((d) => /counted/.test(d.meta)).map((d) => d.text).sort();
  assert.deepEqual(counted, ['Hauz Khas, Delhi', 'US Embassy, New Delhi']);
  assert.equal(w.obs.length, 2);
  assert.equal(w.obs.find((o) => o.lat === 28.598).cls, 'sensor', 'current readings get sensor weight');
  assert.equal(w.obs.find((o) => o.lat === 28.55).cls, 'raw');
});

test('a monitor reported by both OpenAQ and WAQI is counted once', async () => {
  openAqFakes();
  const oa = await S.fetchers.openaq(DELHI, 'key', { pause: 0 });
  waqiFakes();
  const w = await S.fetchers.waqi(DELHI, 'token', { maxFeeds: 15 });
  const both = S.independent([Object.assign({ id: 'openaq' }, oa), Object.assign({ id: 'waqi' }, w)]);
  const oaOnly = S.independent([Object.assign({ id: 'openaq' }, oa)]);
  assert.equal(both.nObs, oaOnly.nObs + 1, 'embassy deduplicated; only the AirGradient station added');
});

// ---------- PurpleAir ----------

function purpleAirFake(rows) {
  const fields = ['sensor_index', 'name', 'latitude', 'longitude', 'humidity', 'pm2.5_60minute_a', 'pm2.5_60minute_b',
    'pm2.5_24hour_a', 'pm2.5_24hour_b', 'last_seen'];
  const now = Math.floor(Date.now() / 1000);
  return fakeFetch([[/purpleair\.com/, () => ({ fields, data: rows.map((r) => r.concat([now - 300])) })]]);
}

test('PurpleAir: corrected, disagreeing channels dropped', async () => {
  purpleAirFake([
    [11, 'Good unit', 28.62, 77.21, 55, 200, 205, 190, 195],
    [12, 'Broken laser', 28.6, 77.2, 55, 900, 20, 880, 15]
  ]);
  const r = await S.fetchers.purpleair(DELHI, 'key', {});
  assert.equal(r.obs.length, 1);
  assert.ok(r.obs[0].pm25 < 192, 'corrected value is lower than the raw reading');
  assert.match(r.note, /channels disagree/);
});

test('PurpleAir: uses 16+ hours of corrected history when available, drops stuck sensors', async () => {
  const hourMs = Math.floor(Date.now() / HOUR) * HOUR;
  // The stuck unit has reported the same corrected value for 5 hours, and does again now.
  const stuckValue = Math.round(A.correctPurpleAir(100, 55) * 10) / 10;
  const hist = {
    11: Array.from({ length: 20 }, (_, i) => [hourMs - (20 - i) * HOUR, 100 + i]),
    13: Array.from({ length: 5 }, (_, i) => [hourMs - (5 - i) * HOUR, stuckValue])
  };
  purpleAirFake([
    [11, 'History unit', 28.62, 77.21, 55, 200, 205, 190, 195],
    [13, 'Stuck unit', 28.61, 77.2, 55, 100, 100, 100, 100]
  ]);
  const r = await S.fetchers.purpleair(DELHI, 'key', { paHistory: hist });
  assert.match(r.note, /24h average of corrected hourly readings/);
  assert.equal(r.obs.length, 1, 'stuck sensor dropped');
  assert.ok(hist[11].length === 21 && hist[11].at(-1)[0] === hourMs, 'this hour added to the history');
});

// ---------- models ----------

test('CAMS: ozone and CO are shown but never set the AQI', async () => {
  const now = Math.floor(Date.now() / 1000 / 3600) * 3600;
  const time = Array.from({ length: 48 }, (_, i) => now - (47 - i) * 3600);
  const flat = (v) => time.map(() => v);
  fakeFetch([[/open-meteo/, () => ({ latitude: 28.6, longitude: 77.2, hourly: {
    time, pm2_5: flat(20), pm10: flat(30), nitrogen_dioxide: flat(10), sulphur_dioxide: flat(5),
    ozone: flat(900), carbon_monoxide: flat(40000) } })]]);
  const r = await S.fetchers.cams(DELHI);
  assert.ok(r.subs.o3 > 400 && r.subs.co > 400, 'still shown');
  assert.equal(r.aqi, A.subIndex('pm25', 20));
  assert.deepEqual(r.notCounted, ['o3', 'co']);
});

test('NASA model: needs 16 of the last 24 hours', async () => {
  const hourly = {};
  const nowH = Math.floor(Date.now() / HOUR);
  for (let k = 1; k <= 24; k++) {
    hourly[new Date((nowH - k) * HOUR).toISOString().slice(0, 13)] = { Delhi: { pm25: 100, pm10: 120, no2: 20, so2: 10, o3: 80, co: 0.5, grid: [28.5, 77.25] } };
  }
  const ok = await S.fetchers.nasa(DELHI, null, { nasaHourly: hourly });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.conc.pm25, 100);
  const few = {};
  Object.keys(hourly).slice(0, 10).forEach((h) => { few[h] = hourly[h]; });
  assert.equal((await S.fetchers.nasa(DELHI, null, { nasaHourly: few })).status, 'empty');
});

// ---------- learning model bias ----------

function syntheticRows(city, hours, camsFactor, nasaFactor) {
  const now = Date.now(), rows = [];
  for (let h = 1; h <= hours; h++) {
    const g = 150 + 30 * Math.sin(h / 5);
    rows.push({ time: now - h * HOUR, city, cams: g / camsFactor, nasa: g / nasaFactor, ground: g });
  }
  return rows;
}

test('learnBias: a week of consistent ground data gets most of the way to the true offset', () => {
  const b = S.learnBias(syntheticRows('Delhi', 24 * 7, 1.35, 0.9));
  const share = (got, truth) => got / Math.log(truth);
  assert.ok(share(b.Delhi.cams.b, 1.35) > 0.8 && share(b.Delhi.cams.b, 1.35) <= 1, 'cams x' + Math.exp(b.Delhi.cams.b));
  assert.ok(share(b.Delhi.nasa.b, 0.9) > 0.8 && share(b.Delhi.nasa.b, 0.9) <= 1, 'nasa x' + Math.exp(b.Delhi.nasa.b));
  assert.equal(b.Delhi.cams.from, 'city');
  const month = S.learnBias(syntheticRows('Delhi', 24 * 28, 1.35, 0.9));
  assert.ok(month.Delhi.cams.b > b.Delhi.cams.b, 'more data, closer to the truth');
  assert.ok(month.Delhi.cams.sd < b.Delhi.cams.sd, 'more data, more certain');
});

test('learnBias stays cautious with little data, and with none', () => {
  const few = S.learnBias(syntheticRows('Delhi', 4, 1.35, 0.9));
  assert.ok(Math.abs(few.Delhi.cams.b) < 0.06, 'a few hours should barely move it: ' + few.Delhi.cams.b);
  const none = S.learnBias([]);
  assert.equal(none.Delhi.cams.b, 0);
  assert.equal(none.Delhi.cams.from, 'none');
});

test('cities without sensors borrow a smaller, less certain correction from their region', () => {
  const b = S.learnBias(syntheticRows('Delhi', 24 * 7, 1.35, 0.9));
  assert.equal(b.Patna.cams.from, 'region');
  assert.ok(b.Patna.cams.b > 0 && b.Patna.cams.b <= b.Delhi.cams.b + 1e-9);
  assert.ok(b.Patna.cams.sd > b.Delhi.cams.sd + 0.05, 'borrowed corrections are clearly less certain');
  assert.equal(b.Chennai.cams.from, 'none', 'different region: nothing borrowed');
});

test("a city's own data is not counted twice through its region", () => {
  // With only Delhi's data, Delhi and a city borrowing from it should start from the same
  // evidence. If Delhi's data also fed its own regional prior, Delhi would come out higher.
  const b = S.learnBias(syntheticRows('Delhi', 4, 1.35, 0.9));
  assert.ok(Math.abs(b.Delhi.cams.b - b.Patna.cams.b) < 0.002, `${b.Delhi.cams.b} vs ${b.Patna.cams.b}`);
});

test('old data (over 30 days) is ignored', () => {
  const rows = syntheticRows('Delhi', 24 * 7, 1.35, 0.9).map((r) => Object.assign(r, { time: r.time - 40 * 24 * HOUR }));
  assert.equal(S.learnBias(rows).Delhi.cams.from, 'none');
});

test('independent(): learned corrections are applied, and tiny ones are not shown', () => {
  const res = [{ id: 'cams', status: 'ok', conc: { pm25: 111, pm10: 150, no2: 40, so2: 10 } },
    { id: 'nasa', status: 'ok', conc: { pm25: 167, pm10: 170, no2: 30, so2: 8 } }];
  const learned = S.learnBias(syntheticRows('Delhi', 24 * 7, 1.35, 0.9)).Delhi;
  const plain = S.independent(res);
  const fixed = S.independent(res, learned);
  assert.ok(fixed.range[1] - fixed.range[0] < plain.range[1] - plain.range[0], 'learned models are more certain');
  assert.deepEqual(fixed.corrections.map((c) => c.id), ['cams', 'nasa']);
  const tiny = S.independent(res, S.learnBias(syntheticRows('Delhi', 2, 1.35, 0.9)).Delhi);
  assert.deepEqual(tiny.corrections, [], 'corrections under 3% are not shown');
});

test('ground consensus needs a reference monitor or two sensors within 15 km', () => {
  const ok = (obs) => S.groundConsensus([{ id: 'openaq', status: 'ok', obs }]);
  assert.ok(ok([{ pm25: 190, dist: 3, cls: 'ref' }]));
  assert.equal(ok([{ pm25: 190, dist: 3, cls: 'sensor' }]), null);
  assert.ok(ok([{ pm25: 190, dist: 3, cls: 'sensor' }, { pm25: 170, dist: 5, cls: 'sensor' }]));
  assert.equal(ok([{ pm25: 190, dist: 20, cls: 'ref' }]), null, 'too far');
});
