#!/usr/bin/env python3
"""
NASA GEOS-CF (v2) surface air quality for Clear Air Check's cities.

NASA publishes the model as hourly global netCDF files (~6.5 MB each), which a
browser can't read. This step (run by .github/workflows/collect-aqi.yml before
the Node collector) keeps aqi/data/geoscf-hourly.json: for each of the last ~30
hours, each city's concentrations at the nearest 0.25-degree grid cell. Each run
downloads only the hours it doesn't have yet, from the most recent forecast that
covers them. scripts/collect-aqi.js then averages them the CPCB way.

Values: pm25/pm10 (ug/m3, at 35% RH like a conditioned reference monitor),
no2/so2/o3 (ug/m3 at 25 C), co (mg/m3).
"""
import json, os, re, sys, tempfile, time, urllib.request
from datetime import datetime, timedelta, timezone

import netCDF4
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
OUT = os.path.join(ROOT, 'aqi', 'data', 'geoscf-hourly.json')
BASE = 'https://portal.nccs.nasa.gov/datashare/gmao/geos-cf/v2/fcst/'
KEEP_HOURS = 30
MW = {'NO2': 46.01, 'SO2': 64.04, 'O3': 48.0, 'CO': 28.01}
NAME = re.compile(r'GEOS\.cf\.fcst\.aqc_tavg_1hr_glo_L1440x721_slv\.(\d{8})_(\d{2})z\+(\d{8})_(\d{2})30z\.R0\.nc4')


def cities():
    # Single source of truth: the city list in aqi/sources.js.
    src = open(os.path.join(ROOT, 'aqi', 'sources.js'), encoding='utf8').read()
    return [(n, float(a), float(o)) for n, a, o in
            re.findall(r"\{ name: '([^']+)', lat: ([\d.]+), lon: ([\d.]+) \}", src)]


def get(url, tries=3):
    for i in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=90) as r:
                return r.read()
        except Exception as e:  # network hiccup: wait and retry
            if i == tries - 1:
                raise
            time.sleep(5 * (i + 1))


def listing(day):
    """{valid hour 'YYYY-MM-DDTHH': (init datetime, file url)} for forecasts started on `day`."""
    url = BASE + day.strftime('Y%Y/M%m/D%d/')
    try:
        html = get(url).decode('utf8', 'ignore')
    except Exception:
        return {}
    out = {}
    for m in NAME.finditer(html):
        init = datetime.strptime(m.group(1) + m.group(2), '%Y%m%d%H').replace(tzinfo=timezone.utc)
        valid = datetime.strptime(m.group(3) + m.group(4), '%Y%m%d%H').replace(tzinfo=timezone.utc)
        out[valid.strftime('%Y-%m-%dT%H')] = (init, url + m.group(0))
    return out


def extract(path, places):
    d = netCDF4.Dataset(path)
    lat = d['lat'][:]
    lon = d['lon'][:]
    res = {}
    for name, la, lo in places:
        i = int(np.abs(lat - la).argmin())
        j = int(np.abs(lon - lo).argmin())
        v = {k: float(d[k][0, 0, i, j]) for k in ('PM25_RH35', 'PM10_RH35', 'NO2', 'SO2', 'O3', 'CO')}
        ugm3 = lambda k: v[k] * 1e9 * MW[k] / 24.45  # mol/mol -> ppb -> ug/m3 at 25 C
        res[name] = {
            'pm25': round(v['PM25_RH35'], 1), 'pm10': round(v['PM10_RH35'], 1),
            'no2': round(ugm3('NO2'), 1), 'so2': round(ugm3('SO2'), 1), 'o3': round(ugm3('O3'), 1),
            'co': round(v['CO'] * 1e6 * MW['CO'] / 24.45, 3),
            'grid': [round(float(lat[i]), 2), round(float(lon[j]), 2)]
        }
    d.close()
    return res


def main():
    now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
    try:
        data = json.load(open(OUT))
    except Exception:
        data = {}
    cutoff = (now - timedelta(hours=KEEP_HOURS)).strftime('%Y-%m-%dT%H')
    data = {h: v for h, v in data.items() if h >= cutoff}

    want = [(now - timedelta(hours=k)).strftime('%Y-%m-%dT%H') for k in range(1, 25)]
    missing = [h for h in want if h not in data]
    if not missing:
        print('GEOS-CF: up to date')
        return

    # The newest forecast that covers each hour (shortest lead time = most accurate).
    files = {}
    for back in (2, 1, 0):
        for h, (init, url) in listing(now - timedelta(days=back)).items():
            if h not in files or init > files[h][0]:
                files[h] = (init, url)

    places = cities()
    got = 0
    with tempfile.TemporaryDirectory() as tmp:
        for h in missing:
            if h not in files:
                continue
            path = os.path.join(tmp, 'f.nc4')
            try:
                with open(path, 'wb') as f:
                    f.write(get(files[h][1]))
                data[h] = extract(path, places)
                got += 1
            except Exception as e:
                print('GEOS-CF: skipped', h, e)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    json.dump(dict(sorted(data.items())), open(OUT, 'w'), separators=(',', ':'))
    print(f'GEOS-CF: fetched {got} of {len(missing)} missing hours; {len(data)} hours stored')


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # never block the rest of the collector
        print('GEOS-CF failed:', e)
        sys.exit(0)
