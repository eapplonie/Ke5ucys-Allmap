// Ham radio FM repeaters/simplex - loads data/repeaters-*.csv, the user's own
// RepeaterBook export (downloaded by them directly, not fetched/scraped by this
// app). Ported from DreadMapPi's repeaters.js - Ke5ucy's Allmap carries this as base map
// functionality, not a module.

const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');

function parseCsvLine(line) {
  const fields = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQuotes = false; }
      else cur += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { fields.push(cur); cur = ''; }
    else cur += c;
  }
  fields.push(cur);
  return fields;
}

function loadCsv(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const header = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const f = parseCsvLine(lines[i]);
    const row = {};
    header.forEach((h, idx) => { row[h] = f[idx]; });
    rows.push(row);
  }
  return rows;
}

let repeaters = [];

function loadRepeaterData() {
  const files = fs.readdirSync(DATA_DIR).filter((f) => /^repeaters-.*\.csv$/.test(f));
  const all = [];
  files.forEach((file) => {
    loadCsv(path.join(DATA_DIR, file)).forEach((r) => {
      if (r['FM (analog)'] !== 'Yes') return;
      const lat = parseFloat(r.Latitude), lon = parseFloat(r.Longitude);
      const outFreq = parseFloat(r['Frequency (MHz)']), inFreq = parseFloat(r['Input Frequency (MHz)']);
      if (isNaN(lat) || isNaN(lon) || isNaN(outFreq) || isNaN(inFreq)) return;
      all.push({
        call: r.Callsign, city: r.City, county: r.County, state: r.State,
        outFreq, inFreq, offset: r['Offset (MHz)'] || '',
        simplex: !r['Offset (MHz)'] && Math.abs(outFreq - inFreq) < 0.0001,
        tone: r.Tone || r['PL Tone'] || '', tsq: r['TSQ Tone'] || '', lat, lon
      });
    });
  });
  repeaters = all;
  console.log(`[repeaters] loaded ${repeaters.length} FM repeaters/simplex frequencies`);
}
loadRepeaterData();

router.get('/nearby', (req, res) => {
  const { lamin, lomin, lamax, lomax } = req.query;
  if (!lamin || !lomin || !lamax || !lomax) return res.json([]);
  const a1 = parseFloat(lamin), a2 = parseFloat(lamax), o1 = parseFloat(lomin), o2 = parseFloat(lomax);
  res.json(repeaters.filter((r) => r.lat >= a1 && r.lat <= a2 && r.lon >= o1 && r.lon <= o2));
});

module.exports = router;
