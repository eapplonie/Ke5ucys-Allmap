// FIS-B product store: text reports (METAR, TAF, PIREP, winds aloft, NOTAM,
// SIGMET, AIRMET ...) and NEXRAD radar blocks, from decoded UAT uplinks.
// Radar is drawn into PNG images in Web Mercator rows, so a map image overlay
// lines up exactly with the map.
'use strict';
const fs = require('fs');
const path = require('path');
const U = require('./uat');
const png = require('./png');

const REPORT_TTL = { METAR: 3 * 3600e3, SPECI: 3 * 3600e3, PIREP: 3 * 3600e3, TAF: 14 * 3600e3, WINDS: 14 * 3600e3 };
const DEFAULT_TTL = 12 * 3600e3;
const RADAR_TTL = { 63: 20 * 60e3, 64: 45 * 60e3 };   // regional / CONUS radar

// ---- airports (ident -> position), from the shared data/airports.csv
let airports = null;
function csvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}
function loadAirports() {
  if (airports) return airports;
  airports = new Map();
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'data', 'airports.csv'), 'utf8');
    const lines = text.split('\n');
    const h = csvLine(lines[0]);
    const ix = (k) => h.indexOf(k);
    const iIdent = ix('ident'), iLat = ix('latitude_deg'), iLon = ix('longitude_deg'), iName = ix('name'), iIcao = ix('icao_code'), iGps = ix('gps_code'), iType = ix('type');
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const f = csvLine(lines[i]);
      const a = { lat: +f[iLat], lon: +f[iLon], name: f[iName], type: f[iType] };
      if (!isFinite(a.lat) || !isFinite(a.lon)) continue;
      for (const k of [f[iIcao], f[iGps], f[iIdent]]) if (k && !airports.has(k)) airports.set(k, a);
    }
  } catch (_) { /* no airport data: reports just aren't placed on the map */ }
  return airports;
}
function placeOf(id) {
  const ap = loadAirports();
  return ap.get(id) || (id.length === 3 ? ap.get('K' + id) : null) || null;
}

// ---- METAR: flight category from ceiling and visibility
function parseVis(text) {
  const m = /(?:^|\s)(M|P)?(?:(\d+)\s+)?(\d+)(?:\/(\d+))?SM(?=\s|$)/.exec(text);
  if (!m) return null;
  let v = m[4] ? (+m[2] || 0) + +m[3] / +m[4] : +m[3] + (+m[2] || 0);
  if (m[1] === 'M') v -= 0.01;
  return v;
}
function parseCeiling(text) {
  let ceil = null;
  const re = /(?:^|\s)(BKN|OVC|VV)(\d{3})/g;
  let m;
  while ((m = re.exec(text))) { const ft = +m[2] * 100; if (ceil === null || ft < ceil) ceil = ft; }
  return ceil;
}
function flightCategory(text) {
  const vis = parseVis(text), ceil = parseCeiling(text);
  if (vis === null && ceil === null) return '';
  const v = vis === null ? 99 : vis, c = ceil === null ? 99999 : ceil;
  if (c < 500 || v < 1) return 'LIFR';
  if (c < 1000 || v < 3) return 'IFR';
  if (c <= 3000 || v <= 5) return 'MVFR';
  return 'VFR';
}
function metarSummary(text) {
  const out = {};
  const w = /(?:^|\s)(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?KT(?=\s|$)/.exec(text);
  if (w) { out.windDir = w[1] === 'VRB' ? null : +w[1]; out.windKt = +w[2]; if (w[3]) out.gustKt = +w[3]; }
  const t = /(?:^|\s)(M?\d{2})\/(M?\d{2})?(?=\s|$)/.exec(text);
  if (t) { const c = (s) => (s[0] === 'M' ? -1 : 1) * +s.replace('M', ''); out.tempC = c(t[1]); if (t[2]) out.dewC = c(t[2]); }
  const a = /(?:^|\s)A(\d{4})(?=\s|$)/.exec(text);
  if (a) out.altimeter = +a[1] / 100;
  out.vis = parseVis(text); out.ceiling = parseCeiling(text); out.category = flightCategory(text);
  return out;
}

class FisbStore {
  constructor(file) {
    this.file = file;
    this.reports = new Map();     // "TYPE LOCATION" -> report
    this.blocks = new Map();      // "product:scale:n" -> block
    this.towers = new Map();      // ground stations heard: "lat,lon" -> { lat, lon, last, frames }
    this.frames = 0; this.lastFrame = 0;
    this.radarVersion = { 63: 0, 64: 0 };
    this.cache = {};
    this.load();
  }
  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const r of d.reports || []) this.reports.set(r.type + ' ' + r.location, r);
    } catch (_) {}
  }
  save() { try { fs.writeFileSync(this.file, JSON.stringify({ reports: Array.from(this.reports.values()) })); } catch (_) {} }

  // one corrected uplink frame (432 bytes)
  frame(data) {
    const up = U.parseUplink(data);
    const now = Date.now();
    this.frames++; this.lastFrame = now;
    if (up.positionValid) {
      const k = up.lat.toFixed(3) + ',' + up.lon.toFixed(3);
      const t = this.towers.get(k) || { lat: up.lat, lon: up.lon, frames: 0 };
      t.last = now; t.frames++; this.towers.set(k, t);
    }
    for (const a of up.apdus) {
      if (a.product === 413) {
        for (const r of U.textReports(a)) this.report(r, now);
      } else if (a.product === 63 || a.product === 64) {
        for (const b of U.nexrad(a)) {
          const key = b.product + ':' + b.scale + ':' + b.n;
          if (b.bins && b.bins.some((v) => v > 0)) this.blocks.set(key, { product: b.product, north: b.north, west: b.west, h: b.h, w: b.w, scale: b.scale, bins: b.bins, at: now });
          else this.blocks.delete(key);                 // empty block: no precipitation there now
          this.radarVersion[b.product]++;
        }
      }
    }
  }
  report(r, now) {
    if (!r.location) return;
    const type = r.type.toUpperCase();
    const rep = { type, location: r.location, time: r.time, text: r.text, received: now };
    const place = placeOf(r.location);
    if (place) { rep.lat = place.lat; rep.lon = place.lon; rep.name = place.name; }
    if (type === 'METAR' || type === 'SPECI') Object.assign(rep, metarSummary(r.text));
    this.reports.set(type + ' ' + r.location, rep);
  }
  expire() {
    const now = Date.now();
    for (const [k, r] of this.reports) if (now - r.received > (REPORT_TTL[r.type] || DEFAULT_TTL)) this.reports.delete(k);
    for (const [k, b] of this.blocks) if (now - b.at > RADAR_TTL[b.product]) { this.blocks.delete(k); this.radarVersion[b.product]++; }
    for (const [k, t] of this.towers) if (now - t.last > 3600e3) this.towers.delete(k);
  }
  list(type) {
    const out = [];
    for (const r of this.reports.values()) if (!type || r.type === type) out.push(r);
    return out.sort((a, b) => b.received - a.received);
  }
  // Radar picture for one product, Mercator rows. -> { png, bounds } or null
  radar(product) {
    const v = this.radarVersion[product];
    const c = this.cache[product];
    if (c && c.v === v) return c.out;
    const blocks = [];
    for (const b of this.blocks.values()) if (b.product === product) blocks.push(b);
    let out = null;
    if (blocks.length) {
      let n = -90, s = 90, w = 540, e = -540, binLat = Infinity, binLon = Infinity;
      for (const b of blocks) {
        n = Math.max(n, b.north); s = Math.min(s, b.north - b.h); w = Math.min(w, b.west); e = Math.max(e, b.west + b.w);
        binLat = Math.min(binLat, b.h / 4); binLon = Math.min(binLon, b.w / 32);
      }
      // grid in lat/lon at the finest bin size (capped), then rows re-spaced for Mercator
      const W = Math.min(3000, Math.round((e - w) / binLon)), Hg = Math.min(3000, Math.round((n - s) / binLat));
      const grid = new Uint8Array(W * Hg);
      for (const b of blocks) {
        for (let k = 0; k < 128; k++) {
          const v = b.bins[k];
          if (!v) continue;
          const row = Math.floor(k / 32), col = k % 32;
          const bn = b.north - row * b.h / 4, bw = b.west + col * b.w / 32;
          const y0 = Math.floor((n - bn) / (n - s) * Hg), y1 = Math.ceil((n - (bn - b.h / 4)) / (n - s) * Hg);
          const x0 = Math.floor((bw - w) / (e - w) * W), x1 = Math.ceil((bw + b.w / 32 - w) / (e - w) * W);
          for (let y = Math.max(0, y0); y < Math.min(Hg, y1); y++) for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) if (v > grid[y * W + x]) grid[y * W + x] = v;
        }
      }
      const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
      const mN = merc(n), mS = merc(s);
      const H = Hg;
      const rgba = new Uint8Array(W * H * 4);
      const COL = [null, [63, 191, 63, 110], [0, 160, 0, 170], [255, 255, 0, 190], [255, 165, 0, 200], [255, 0, 0, 210], [200, 0, 0, 220], [255, 0, 255, 230]];
      for (let y = 0; y < H; y++) {
        const m = mN - (y + 0.5) / H * (mN - mS);
        const lat = (2 * Math.atan(Math.exp(m)) - Math.PI / 2) * 180 / Math.PI;
        const gy = Math.min(Hg - 1, Math.max(0, Math.floor((n - lat) / (n - s) * Hg)));
        for (let x = 0; x < W; x++) {
          const c = COL[grid[gy * W + x]];
          if (c) rgba.set(c, (y * W + x) * 4);
        }
      }
      out = { png: png.encode(W, H, rgba, 4), bounds: { north: n, south: s, west: w, east: e }, blocks: blocks.length };
    }
    this.cache[product] = { v, out };
    return out;
  }
}

module.exports = { FisbStore, flightCategory, metarSummary };
