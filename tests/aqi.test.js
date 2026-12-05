// The Indian AQI maths, sensor correction, outlier checks and the model + sensor blend.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { A } = require('./helpers');

test('sub-index hits the CPCB breakpoints exactly', () => {
  const cases = [
    ['pm25', 30, 50], ['pm25', 60, 100], ['pm25', 90, 200], ['pm25', 120, 300], ['pm25', 250, 400],
    ['pm10', 50, 50], ['pm10', 100, 100], ['pm10', 250, 200], ['pm10', 350, 300], ['pm10', 430, 400],
    ['no2', 80, 100], ['so2', 80, 100], ['o3', 100, 100], ['co', 2, 100], ['nh3', 400, 100]
  ];
  for (const [p, c, want] of cases) assert.equal(A.subIndex(p, c), want, `${p} ${c}`);
});

test('sub-index interpolates linearly and caps at 500', () => {
  assert.equal(A.subIndex('pm25', 45), 75);
  assert.equal(A.subIndex('pm25', 0), 0);
  assert.equal(A.subIndex('pm25', 5000), 500);
  assert.equal(A.subIndex('pm25', -1), null);
  assert.equal(A.subIndex('pm25', NaN), null);
  assert.equal(A.subIndex('lead', 10), null);
});

test('overall AQI is the highest sub-index and needs PM', () => {
  assert.equal(A.overall({ no2: 300, so2: 50 }), null, 'no PM, no AQI');
  assert.deepEqual(A.overall({ pm25: 120, no2: 300 }), { aqi: 300, dominant: 'no2' });
  assert.deepEqual(A.overall({ pm10: 80 }), { aqi: 80, dominant: 'pm10' });
});

test('categories follow the CPCB bands', () => {
  const name = (v) => A.category(v).name;
  assert.equal(name(0), 'Good'); assert.equal(name(50), 'Good'); assert.equal(name(51), 'Satisfactory');
  assert.equal(name(100), 'Satisfactory'); assert.equal(name(101), 'Moderate'); assert.equal(name(201), 'Poor');
  assert.equal(name(301), 'Very Poor'); assert.equal(name(401), 'Severe'); assert.equal(name(500), 'Severe');
  assert.equal(A.category(null), null);
});

test('US AQI back-conversion matches the US breakpoints', () => {
  assert.equal(A.usAqiToConc('pm25', 50), 12);
  assert.equal(A.usAqiToConc('pm25', 100), 35.4);
  assert.equal(A.usAqiToConc('pm10', 100), 154);
});

test('PurpleAir correction: known value, no negatives, missing RH treated as 50%', () => {
  assert.ok(Math.abs(A.correctPurpleAir(10, 60) - (0.524 * 10 - 0.0862 * 60 + 5.75)) < 1e-9);
  assert.equal(A.correctPurpleAir(0, 100), 0, 'clamped at zero');
  assert.equal(A.correctPurpleAir(-5, 50), null);
  assert.equal(A.correctPurpleAir(100, undefined), A.correctPurpleAir(100, 50));
  assert.equal(A.correctPurpleAir(100, 150), A.correctPurpleAir(100, 50), 'impossible RH treated as missing');
});

test('PurpleAir correction is continuous at every segment boundary and rises with PM', () => {
  for (const rh of [20, 50, 90]) {
    for (const b of [30, 50, 210, 260]) {
      const gap = Math.abs(A.correctPurpleAir(b - 1e-6, rh) - A.correctPurpleAir(b, rh));
      assert.ok(gap < 0.01, `jump of ${gap} at ${b} (RH ${rh})`);
    }
    let prev = -1;
    for (let x = 0; x <= 1500; x += 5) {
      const y = A.correctPurpleAir(x, rh);
      assert.ok(y >= prev, `not increasing at ${x} (RH ${rh})`);
      prev = y;
    }
  }
  // Holds at Delhi-winter levels, where the 2021 linear form went negative.
  assert.ok(A.correctPurpleAir(800, 80) > 500);
});

test('channel A/B check drops disagreeing sensors', () => {
  assert.equal(A.abMean(100, 110), 105);
  assert.equal(A.abMean(900, 20), null, 'one laser broken');
  assert.equal(A.abMean(3, 7), 5, 'small absolute difference is fine');
  assert.equal(A.abMean(null, 40), 40, 'single channel used as is');
  assert.equal(A.abMean(null, null), null);
});

test('outlier check catches readings too high AND too low, but keeps real hotspots', () => {
  assert.deepEqual(A.robustKeep([80, 90, 100, 110, 2]), [true, true, true, true, false]);
  assert.deepEqual(A.robustKeep([80, 90, 100, 110, 2000]), [true, true, true, true, false]);
  assert.deepEqual(A.robustKeep([80, 90, 100, 110, 250]), [true, true, true, true, true], 'a 2.5x hotspot is real');
  assert.deepEqual(A.robustKeep([5, 500, 50]), [true, true, true], 'too few to judge');
  assert.deepEqual(A.robustKeep([0, 50, 60, 70]), [false, true, true, true], 'zero is never valid');
});

test('fuse: nothing in, nothing out; the model alone is low confidence', () => {
  assert.equal(A.fuse(null, []), null);
  const m = A.fuse({ pm25: 100, pm10: 150, no2: 40, so2: 10 }, []);
  assert.equal(m.mode, 'model');
  assert.equal(m.confidence, 'Low');
  assert.equal(m.aqi, A.subIndex('pm25', 100));
  assert.ok(m.range[0] < m.aqi && m.aqi < m.range[1]);
});

test('fuse: agreeing nearby sensors pull a low model up, with higher confidence', () => {
  const model = { pm25: 90, pm10: 150, no2: 40, so2: 10 };
  const obs = [250, 260, 240, 255].map((v, i) => ({ pm25: v, dist: 2 + i, cls: 'sensor' }));
  const f = A.fuse(model, obs);
  assert.equal(f.mode, 'fused');
  assert.ok(f.conc.pm25 > 180 && f.conc.pm25 < 260, `got ${f.conc.pm25}`);
  assert.notEqual(f.confidence, 'Low');
  assert.ok(f.range[0] <= f.aqi && f.aqi <= f.range[1]);
});

test('fuse: a reference monitor counts more than an uncorrected sensor', () => {
  const model = { pm25: 100 };
  const ref = A.fuse(model, [{ pm25: 200, dist: 5, cls: 'ref' }]);
  const raw = A.fuse(model, [{ pm25: 200, dist: 5, cls: 'raw' }]);
  assert.ok(ref.conc.pm25 > raw.conc.pm25);
});

test('fuse: closer sensors count more', () => {
  const model = { pm25: 100 };
  const near = A.fuse(model, [{ pm25: 200, dist: 1, cls: 'sensor' }, { pm25: 100, dist: 20, cls: 'sensor' }]);
  const far = A.fuse(model, [{ pm25: 200, dist: 20, cls: 'sensor' }, { pm25: 100, dist: 1, cls: 'sensor' }]);
  assert.ok(near.conc.pm25 > far.conc.pm25);
});

test('fuse: one sensor far from the model gives low confidence, not false certainty', () => {
  const f = A.fuse({ pm25: 21 }, [{ pm25: 100, dist: 5, cls: 'sensor' }]);
  assert.equal(f.confidence, 'Low');
});

test('fuse: sensors alone give PM2.5 only, flagged partial', () => {
  const f = A.fuse(null, [{ pm25: 60, dist: 3, cls: 'sensor' }]);
  assert.equal(f.mode, 'sensors');
  assert.equal(f.partial, true);
  assert.deepEqual(Object.keys(f.subs), ['pm25']);
});

test('fuse: off-the-scale pollution is flagged, not hidden at 500', () => {
  const f = A.fuse({ pm25: 600, pm10: 700, no2: 40, so2: 10 }, []);
  assert.equal(f.aqi, 500);
  assert.equal(f.offScale, true);
});

test('fuse never uses ozone or CO from the model', () => {
  const f = A.fuse({ pm25: 20, pm10: 30, no2: 10, so2: 5, o3: 900, co: 40 }, []);
  assert.equal(f.subs.o3, undefined);
  assert.equal(f.subs.co, undefined);
  assert.equal(f.dominant, 'pm25');
});
