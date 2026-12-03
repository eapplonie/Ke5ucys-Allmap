// How old the bundled reference lists are (airports / runways / frequencies,
// FAA frequencies, the RepeaterBook export). Over a year old = outdated: the
// map panel says so, with a link to the update steps in the manual.
//   GET /api/data-age -> { maxDays, datasets: [{ id, name, asOf, ageDays, outdated, help }] }

const express = require('express');
const fs = require('fs');
const path = require('path');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const MAX_DAYS = 365;
const HELP = '/manual.html#update-data';

function mtime(p) { try { return fs.statSync(p).mtimeMs; } catch (_) { return null; } }
// FAA's FRQ.csv carries its own effective date (EFF_DATE, e.g. 2026/11/26) on every row
function faaDate(p) {
  try {
    const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0); fs.closeSync(fd);
    const m = buf.toString('utf8', 0, n).split(/\r?\n/)[1].match(/^"?(\d{4})\/(\d{2})\/(\d{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
  } catch (_) { return null; }
}

router.get('/', (req, res) => {
  const now = Date.now(), out = [];
  const add = (id, name, ms) => {
    if (ms == null) return;
    const ageDays = Math.floor((now - ms) / 86400000);
    out.push({ id, name, asOf: new Date(ms).toISOString().slice(0, 10), ageDays, outdated: ageDays > MAX_DAYS, help: HELP });
  };
  const oa = ['airports.csv', 'airport-frequencies.csv', 'runways.csv'].map((f) => mtime(path.join(DATA_DIR, f))).filter((x) => x != null);
  if (oa.length) add('airports', 'Airport, runway and frequency data (OurAirports)', Math.min(...oa));
  const frq = path.join(DATA_DIR, 'faa', 'FRQ.csv');
  if (fs.existsSync(frq)) add('faa', 'US airport frequencies (FAA)', faaDate(frq) || mtime(frq));
  let rep = [];
  try { rep = fs.readdirSync(DATA_DIR).filter((f) => /^repeaters-.*\.csv$/.test(f)).map((f) => mtime(path.join(DATA_DIR, f))).filter((x) => x != null); } catch (_) {}
  if (rep.length) add('repeaters', 'FM repeaters (your RepeaterBook export)', Math.min(...rep));
  res.json({ maxDays: MAX_DAYS, datasets: out });
});

module.exports = router;
