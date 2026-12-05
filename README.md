# Clear Air Check

**Live site: https://sufisoullabs.github.io/aqi/**

Shows air quality for 12 Indian cities from non-government sources (two satellite models, the EU's Copernicus CAMS and NASA's GEOS-CF; citizen sensors on OpenAQ and PurpleAir; US Embassy/Consulate monitors) and checks it against the official CPCB figure. Every source is recalculated on the Indian AQI scale.

Static site (plain HTML/JS, no build step) served by GitHub Pages from the repo root, with data collected by a scheduled GitHub Actions workflow.

## How the independent estimate is calculated

- **Sensors are corrected first.** PurpleAir and AirGradient readings get the US EPA humidity correction (the 5-piece version valid at high levels), after a channel A/B agreement check. Stuck sensors and outliers (too high or too low) are dropped.
- **CPCB-style averaging.** 24h averages (8h for O₃/CO) with at least 16 hours of data.
- **Two independent models.** Copernicus CAMS (via Open-Meteo) and NASA GEOS-CF (`scripts/geoscf.py` downloads only the hours it needs and stores each city's values in `data/geoscf-hourly.json`). Their geometric mean is the background; when they disagree, it's treated as less certain.
- **WAQI's non-government stations count.** WAQI mostly relays government stations (not counted), but US Embassy/Consulate monitors and citizen networks it carries are counted, classified by each station's data credits. A monitor seen in both OpenAQ and WAQI is only counted once.
- **Model nudged by the ground.** The model PM value is scaled by the distance-weighted ratio of nearby ground measurements to the model. US Embassy reference monitors count most, corrected sensors less, uncorrected ones least. With little ground data the estimate stays near the model and confidence drops. CAMS O₃ and CO are not counted (known overestimate over India).
- **Models learn from the sensors.** Each run logs both models' raw 24h PM2.5 next to a consensus of nearby independent ground readings (`data/calib/YYYY-MM.csv`; never government stations). `learnBias()` in `sources.js` learns each model's typical offset per city from the last 30 days (7-day half-life), shrunk towards none when data is thin; sensor-less cities borrow a smaller regional correction with a wider error. Corrected models are combined by inverse variance, allowing for their correlated errors.
- Every estimate has a confidence level and a likely range. Code: `fuse()` in `aqi.js`.

## How data flows

- `.github/workflows/collect-aqi.yml` runs `scripts/collect-aqi.js`. GitHub only starts scheduled runs every 6–15 hours in practice, so each run collects 5 times an hour apart and publishes after each.
- It writes `data/latest.json` (what the page shows) and `data/history/YYYY-MM.csv` (the 7-day chart), plus `data/purpleair-hourly.json` (each sensor's last 24 corrected hours).
- GitHub's scheduler often runs it only every 6–9 hours. The page keeps showing saved data (labelled with its age) for up to 8 hours.
- If that data is more than 8 hours old, or for "Use my location", the page checks live from the browser instead (Open-Meteo, plus CPCB and WAQI if the visitor added their own keys).

## Setup (one time)

1. Get free keys:
   - **data.gov.in**: sign up at https://data.gov.in, then My Account → API key
   - **WAQI**: https://aqicn.org/data-platform/token/
   - **OpenAQ**: https://explore.openaq.org/register
   - **PurpleAir**: https://develop.purpleair.com/ (a "read" key; new accounts get free credits)
2. In the GitHub repo: **Settings → Secrets and variables → Actions → New repository secret**, add
   `DATA_GOV_IN_KEY`, `WAQI_TOKEN`, `OPENAQ_KEY`, `PURPLEAIR_KEY`.
3. **Settings → Pages**: deploy from branch `main`, folder `/ (root)`. Scheduled workflows only run on the default branch.
4. **Actions → Collect AQI data → Run workflow** for a first run instead of waiting up to an hour.

Any missing key just leaves that source out. Open-Meteo needs no key.

## Run locally

```sh
DATA_GOV_IN_KEY=... WAQI_TOKEN=... OPENAQ_KEY=... PURPLEAIR_KEY=... node scripts/collect-aqi.js
python3 -m http.server   # then open http://localhost:8000/
```

## Tests

```sh
node --test tests/*.test.js
```

No installs needed (Node 18+). The tests use fake versions of every API, so they need no keys or network. They cover the AQI maths, the PurpleAir correction, outlier checks, the model + sensor blend, bias learning, and how each source sorts government from independent stations. They run automatically on every pull request (`.github/workflows/test.yml`).
