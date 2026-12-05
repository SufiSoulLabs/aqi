// Shared test setup: loads the browser modules into Node and lets tests fake the APIs.
'use strict';
const path = require('path');

require(path.join(__dirname, '..', 'aqi.js'));
require(path.join(__dirname, '..', 'sources.js'));

const A = globalThis.AQI;
const S = globalThis.AQSources;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/**
 * Replace fetch with a fake. routes: [[regexOrFn, handler(url) -> body | Response]].
 * Anything unmatched gets a 404 (not a network error, so the code doesn't retry and wait).
 * Returns the list of requested URLs.
 */
function fakeFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url) => {
    url = String(url);
    calls.push(url);
    for (const [match, handler] of routes) {
      if (typeof match === 'function' ? match(url) : match.test(url)) {
        const out = await handler(url);
        return out instanceof Response ? out : json(out);
      }
    }
    return json({ message: 'no fake for ' + url }, 404);
  };
  S.clearCache();
  return calls;
}

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const HOUR = 3600 * 1000;

/** OpenAQ /sensors/{id}/hours result: `n` hourly values ending `lagHours` ago. */
function openAqHours(values, lagHours = 0) {
  const h = Math.floor(Date.now() / HOUR);
  return {
    results: values.map((v, i) => ({
      value: v,
      period: { datetimeFrom: { utc: new Date((h - values.length - lagHours + i) * HOUR).toISOString() } }
    }))
  };
}

module.exports = { A, S, json, fakeFetch, iso, HOUR, openAqHours };
