// Sanity checks on the data the collector has saved (what the live site serves).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { S } = require('./helpers');

const DATA = path.join(__dirname, '..', 'data');
const read = (f) => fs.readFileSync(path.join(DATA, f), 'utf8');
const has = (f) => fs.existsSync(path.join(DATA, f));

test('latest.json is valid and covers every city', { skip: !has('latest.json') }, () => {
  const j = JSON.parse(read('latest.json'));
  assert.ok(!isNaN(Date.parse(j.generated)));
  assert.deepEqual(Object.keys(j.cities).sort(), S.CITIES.map((c) => c.name).sort());
  for (const [name, c] of Object.entries(j.cities)) {
    for (const src of S.SOURCES) assert.ok(c.sources[src.id], `${name} is missing ${src.id}`);
    if (c.independent) {
      assert.ok(c.independent.aqi >= 0 && c.independent.aqi <= 500, `${name} AQI out of range`);
      assert.ok(['High', 'Medium', 'Low'].includes(c.independent.confidence));
    }
  }
  if (j.modelBias) for (const c of S.CITIES) assert.ok(j.modelBias[c.name], `no model bias for ${c.name}`);
});

test('history and calibration CSVs have consistent columns', () => {
  for (const dir of ['history', 'calib']) {
    if (!has(dir)) continue;
    for (const f of fs.readdirSync(path.join(DATA, dir)).filter((x) => x.endsWith('.csv'))) {
      const lines = read(path.join(dir, f)).trim().split('\n');
      const n = lines[0].split(',').length;
      assert.deepEqual(lines[0].split(',').slice(0, 2), ['time', 'city'], `${dir}/${f} header`);
      lines.slice(1).forEach((l, i) => assert.equal(l.split(',').length, n, `${dir}/${f} line ${i + 2}`));
    }
  }
});

test('the page loads every script it needs', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['aqi.js', 'sources.js', 'app.js'], 'order matters: maths, then sources, then the page');
  for (const s of scripts) assert.ok(fs.existsSync(path.join(__dirname, '..', s)), s + ' missing');
});
