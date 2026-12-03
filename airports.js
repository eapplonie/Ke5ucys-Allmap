// Airport frequencies - local copy of OurAirports' global open dataset
// (airports.csv + airport-frequencies.csv, see data/) plus FAA's own FRQ.csv
// for US fields (more complete per-sector frequencies). No live API calls,
// loaded into memory once at startup. Ported from DreadMapPi's airports.js -
// Ke5ucy's Allmap carries this as base map functionality, not a module.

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

let airports = [];

function loadFaaFrequencies() {
  const byFacility = new Map();
  const faaPath = path.join(DATA_DIR, 'faa', 'FRQ.csv');
  if (!fs.existsSync(faaPath)) return byFacility;
  loadCsv(faaPath).forEach((r) => {
    const mhz = parseFloat(r.FREQ);
    if (!r.SERVICED_FACILITY || isNaN(mhz)) return;
    const key = r.SERVICED_FACILITY;
    if (!byFacility.has(key)) byFacility.set(key, []);
    const label = [r.FREQ_USE, r.SECTORIZATION].filter(Boolean).join(' ');
    byFacility.get(key).push({ type: r.FREQ_USE || '', description: label || r.FAC_NAME || '', mhz });
  });
  return byFacility;
}

function loadRunways() {
  const byAirportId = new Map();
  loadCsv(path.join(DATA_DIR, 'runways.csv')).forEach((r) => {
    if (r.closed === '1' || !r.airport_ref) return;
    const leLat = parseFloat(r.le_latitude_deg), leLon = parseFloat(r.le_longitude_deg);
    const heLat = parseFloat(r.he_latitude_deg), heLon = parseFloat(r.he_longitude_deg);
    if (isNaN(leLat) || isNaN(leLon) || isNaN(heLat) || isNaN(heLon)) return;
    if (!byAirportId.has(r.airport_ref)) byAirportId.set(r.airport_ref, []);
    byAirportId.get(r.airport_ref).push({
      leIdent: r.le_ident, heIdent: r.he_ident,
      lePos: [leLon, leLat], hePos: [heLon, heLat],
      lengthFt: parseInt(r.length_ft, 10) || null, surface: r.surface || ''
    });
  });
  return byAirportId;
}

function loadAirportData() {
  const freqByAirportId = new Map();
  loadCsv(path.join(DATA_DIR, 'airport-frequencies.csv')).forEach((r) => {
    const mhz = parseFloat(r.frequency_mhz);
    if (!r.airport_ref || isNaN(mhz)) return;
    if (!freqByAirportId.has(r.airport_ref)) freqByAirportId.set(r.airport_ref, []);
    freqByAirportId.get(r.airport_ref).push({ type: r.type || '', description: r.description || '', mhz });
  });
  const faaByFacility = loadFaaFrequencies();
  const runwaysByAirportId = loadRunways();

  airports = loadCsv(path.join(DATA_DIR, 'airports.csv'))
    .filter((r) => r.type !== 'closed' && (freqByAirportId.has(r.id) || (r.iso_country === 'US' && faaByFacility.has((r.icao_code || '').replace(/^K/, '')))))
    .map((r) => {
      const ident = r.icao_code || r.ident;
      const faaKey = r.iso_country === 'US' ? ident.replace(/^K/, '') : null;
      const frequencies = (faaKey && faaByFacility.has(faaKey)) ? faaByFacility.get(faaKey) : freqByAirportId.get(r.id);
      return {
        id: r.id,
        ident: ident,
        name: r.name,
        type: r.type,
        lat: parseFloat(r.latitude_deg),
        lon: parseFloat(r.longitude_deg),
        frequencies: frequencies,
        runways: runwaysByAirportId.get(r.id) || []
      };
    })
    .filter((a) => !isNaN(a.lat) && !isNaN(a.lon));

  console.log(`[airports] loaded ${airports.length} airports with listed frequencies (FAA-sourced for US fields where available)`);
}
loadAirportData();

router.get('/nearby', (req, res) => {
  const { lamin, lomin, lamax, lomax } = req.query;
  if (!lamin || !lomin || !lamax || !lomax) return res.json([]);
  const a1 = parseFloat(lamin), a2 = parseFloat(lamax), o1 = parseFloat(lomin), o2 = parseFloat(lomax);
  const matches = airports.filter((a) => a.lat >= a1 && a.lat <= a2 && a.lon >= o1 && a.lon <= o2);
  res.json(matches);
});

module.exports = router;
