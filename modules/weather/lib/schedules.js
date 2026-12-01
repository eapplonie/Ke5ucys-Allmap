// Radiofax station schedules - the U.S. Coast Guard / NWS schedule text files
// (tgftp.nws.noaa.gov/fax/hf*.txt). A copy ships in lib/schedules/; when
// online, newer copies are downloaded into the module's data folder and used
// instead.
//
// parse(text) -> { name, call, freqs: [{ khz, dialHz, times }], items: [{ times: ['0140','1400'],
//   title, rpm, ioc, valid, area }], areas: { '1': { south, north, west, east } } }
// Frequencies in the files are ASSIGNED frequencies; the USB dial frequency
// is 1.9 kHz lower (the files' own note).
'use strict';
const fs = require('fs');
const path = require('path');

const FILES = { NMC: 'hfreyes.txt', NMF: 'hfmarsh.txt', NMG: 'hfgulf.txt', KVM70: 'hfhi.txt', NOJ: 'hfak.txt' };
const SOURCE_URL = 'https://tgftp.nws.noaa.gov/fax/';

function latOf(t) { t = t.trim(); if (t === 'EQ') return 0; const m = /^(\d+)([NS])$/.exec(t); return m ? (m[2] === 'S' ? -1 : 1) * +m[1] : null; }
function lonOf(t) { t = t.trim(); const m = /^(\d+)([EW])$/.exec(t); return m ? (m[2] === 'W' ? -1 : 1) * +m[1] : null; }

// "115W - 135E": the shorter way round (Pacific charts cross 180).
function lonSpan(a, b) {
  let west = Math.min(a, b), east = Math.max(a, b);
  if (east - west > 180) { const t = west; west = east; east = t + 360; } // crosses the date line: west > 0, east beyond 180
  return { west, east };
}

function parse(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const out = { name: (lines.find((l) => l.trim()) || '').trim().replace(/\s+$/, ''), call: null, freqs: [], items: [], areas: {} };
  let inFreqs = false;
  for (const line of lines) {
    let m;
    if ((m = /^([A-Z0-9]{3,6})\s+([\d.]+)\s*kHz\s+(.*?)\s{2,}F3C/i.exec(line))) {
      out.call = m[1]; inFreqs = true;
      out.freqs.push({ khz: +m[2], times: m[3].trim() });
      continue;
    }
    if (inFreqs && (m = /^\s+([\d.]+)\s*kHz\s+(.*?)\s{2,}F3C/i.exec(line))) { out.freqs.push({ khz: +m[1], times: m[2].trim() }); continue; }
    if (inFreqs && line.trim() && !/kHz/i.test(line)) inFreqs = false;
    if ((m = /^(\d{4}|-{4})\/(\d{4}|-{4})\s+(.*)$/.exec(line))) {
      const rest = m[3];
      const r = /^(.*?)\s+(\d{2,3})\/(\d{3})(?:\s+(\S+))?(?:\s+(\S+))?\s*$/.exec(rest);   // RPM/IOC is 3-digit/3-digit; valid times (00/12) aren't
      const item = { times: [m[1], m[2]].filter((t) => /^\d{4}$/.test(t)), title: (r ? r[1] : rest).trim() };
      if (r) { item.rpm = +r[2]; item.ioc = +r[3]; if (r[4]) item.valid = r[4]; if (r[5]) item.area = r[5]; }
      out.items.push(item);
    }
  }
  // map areas: "1.  20N - 70N,   115W - 135E" / "A. 30S - 50N, 110W - 130E" / "1. 28N-52N, 45W-85W"
  const areaText = text.slice(text.search(/MAP AREAS/i) >= 0 ? text.search(/MAP AREAS/i) : text.length);
  const re = /(?:^|\s)(\d{1,2}|[A-H])\.\s+(\d+[NS]|EQ)\s*-\s*(\d+[NS]|EQ),\s*(\d+[EW])\s*-\s*(\d+[EW])/g;
  let m;
  while ((m = re.exec(areaText))) {
    const a = latOf(m[2]), b = latOf(m[3]), w = lonOf(m[4]), e = lonOf(m[5]);
    if ([a, b, w, e].some((v) => v === null)) continue;
    out.areas[m[1]] = Object.assign({ south: Math.min(a, b), north: Math.max(a, b) }, lonSpan(w, e));
  }
  out.freqs.forEach((f) => { f.dialHz = Math.round((f.khz - 1.9) * 1000); });
  return out;
}

// The schedule entry a chart that started at `when` (Date) most likely is.
function matchItem(sched, when) {
  const mins = when.getUTCHours() * 60 + when.getUTCMinutes();
  let best = null;
  for (const it of sched.items) for (const t of it.times) {
    const tm = +t.slice(0, 2) * 60 + +t.slice(2);
    let d = Math.abs(mins - tm); d = Math.min(d, 1440 - d);
    if (d <= 4 && (!best || d < best.d)) best = { d, it };
  }
  return best && best.it;
}

function loadAll(dataDir) {
  const all = {};
  for (const [call, file] of Object.entries(FILES)) {
    const fresh = path.join(dataDir, 'schedules', file), bundled = path.join(__dirname, 'schedules', file);
    let text = null;
    for (const p of [fresh, bundled]) { try { text = fs.readFileSync(p, 'utf8'); break; } catch (_) {} }
    if (!text) continue;
    try { const s = parse(text); s.call = s.call || call; s.file = file; all[call] = s; } catch (_) {}
  }
  return all;
}

// Downloads newer copies (online only); resolves the number updated.
async function refresh(dataDir) {
  const dir = path.join(dataDir, 'schedules');
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  for (const file of Object.values(FILES)) {
    try {
      const r = await fetch(SOURCE_URL + file, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) continue;
      const text = await r.text();
      if (!/kHz/i.test(text) || parse(text).items.length < 5) continue; // not a schedule
      fs.writeFileSync(path.join(dir, file), text);
      n++;
    } catch (_) {}
  }
  return n;
}

module.exports = { parse, matchItem, loadAll, refresh, FILES };
