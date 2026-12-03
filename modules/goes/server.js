// GOES Satellite module - GOES-East / GOES-West HRIT and EMWIN on 1694.1 MHz,
// received with an SDR (through a dish and an L-band LNA) and decoded here
// (no outside decoder programs):
//   satellite pictures   full disk and mesoscale ABI bands, pictures relayed
//                        from other satellites, NWS charts / radar
//   EMWIN                National Weather Service text - forecasts, warnings,
//                        discussions, observations - for the whole U.S., plus
//                        its pictures
// The satellites never move in the sky: point the dish once (the panel gives
// azimuth / elevation from your location) and it receives around the clock.
//
// Signal: lib/rxworker.js (radio + demodulator) and lib/framerworker.js
// (Viterbi, Reed-Solomon) in their own threads; packets and files here.
// The radio comes from Radio Control. Only active while the module is running.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { Worker, MessageChannel } = require('worker_threads');
const moduleslog = require('../../moduleslog');
const png = require('./lib/png');
const lrit = require('./lib/lrit');
const { unzip } = require('./lib/zip');
const emwin = require('./lib/emwin');
const geos = require('./lib/geos');

const ID = 'goes';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const TXT_DIR = path.join(DATA_DIR, 'text');
const WARN_DIR = path.join(DATA_DIR, 'warnings');
for (const d of [IMG_DIR, TXT_DIR, WARN_DIR]) fs.mkdirSync(d, { recursive: true });
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const INDEX_PATH = path.join(DATA_DIR, 'index.json');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const SDR_TYPES = new Set(['rtl-sdr']);   // Radio Control radio types that stream IQ
const isSdr = (r) => SDR_TYPES.has(r.type);
const log = (type, msg) => moduleslog.log(ID, type, msg);

const SATS = {
  east: { name: 'GOES-East (GOES-19)', lon: -75.2 },
  west: { name: 'GOES-West (GOES-18)', lon: -137.2 }
};
const SYM_RATE = 927000;
const GAINS = [0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4, 28.0, 29.7, 32.8, 33.8, 36.4, 37.2, 38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48.0, 49.6];

const DEFAULTS = {
  enabled: false, radioId: '', sat: 'east', freqMHz: 1694.1, rate: 2400000, gain: 0, biasTee: false,
  useGps: true, lat: null, lon: null,
  saveSat: true, saveNws: true, saveText: true,
  keepPerProduct: 12, maxMB: 2000, keepDays: 14, warnDays: 3,
  mapProduct: '',
  ui: { collapsed: {} }      // panel sections folded shut
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

async function getJson(url, opts) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(8000) }, opts));
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
async function moduleRunning(id) {
  const mods = await getJson(`${OWN}/api/modules`);
  const m = mods.find((x) => x.id === id);
  return m && m.running ? (m.routePrefix || `/api/modules/${id}`) : null;
}
async function rcRadios() {
  const prefix = await moduleRunning('radioControl');
  if (!prefix) throw new Error('Radio Control is not running');
  return { prefix, radios: await getJson(`${OWN}${prefix}/radios`) };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);

// ---------------------------------------------------------------- stored products
// index: images (pictures), text (latest of each EMWIN product, by AWIPS ID), warnings (every one)
let index = Object.assign({ images: [], text: {}, warnings: [] }, loadJson(INDEX_PATH, {}));
let indexDirty = false;
const touch = () => { indexDirty = true; };
setInterval(() => { if (indexDirty) { indexDirty = false; fs.writeFile(INDEX_PATH, JSON.stringify(index), () => {}); } }, 5000);
function imgFiles(im) { return [im.file, im.thumb].filter(Boolean); }
function prune() {
  const now = Date.now();
  // pictures: newest N of each product, then everything under the size cap, then age
  const byKey = {};
  for (const im of index.images) (byKey[im.key] = byKey[im.key] || []).push(im);
  const drop = new Set();
  for (const list of Object.values(byKey)) { list.sort((a, b) => b.time - a.time); list.slice(settings.keepPerProduct).forEach((im) => drop.add(im.id)); }
  const live = index.images.filter((im) => !drop.has(im.id) && im.time >= now - settings.keepDays * 86400000).sort((a, b) => b.time - a.time);
  let total = 0;
  for (const im of live) { total += im.bytes || 0; if (total > settings.maxMB * 1e6) drop.add(im.id); }
  index.images = index.images.filter((im) => {
    if (!drop.has(im.id) && im.time >= now - settings.keepDays * 86400000) return true;
    imgFiles(im).forEach((f) => fs.unlink(path.join(IMG_DIR, f), () => {}));
    return false;
  });
  for (const [k, t] of Object.entries(index.text)) if (t.time < now - settings.keepDays * 86400000) { delete index.text[k]; fs.unlink(path.join(TXT_DIR, safe(k) + '.txt'), () => {}); }
  index.warnings = index.warnings.filter((w) => { if (w.time >= now - settings.warnDays * 86400000) return true; fs.unlink(path.join(WARN_DIR, w.id + '.txt'), () => {}); return false; });
  touch();
}
setInterval(prune, 600000);

// ---------------------------------------------------------------- what a file is
const BANDS = {
  1: 'blue (0.47 um)', 2: 'red / visible (0.64 um)', 3: 'veggie (0.86 um)', 4: 'cirrus (1.37 um)', 5: 'snow / ice (1.6 um)', 6: 'cloud particle size (2.2 um)',
  7: 'shortwave infrared (3.9 um)', 8: 'upper-level water vapor (6.2 um)', 9: 'mid-level water vapor (6.9 um)', 10: 'lower-level water vapor (7.3 um)',
  11: 'cloud-top phase (8.4 um)', 12: 'ozone (9.6 um)', 13: 'clean infrared (10.3 um)', 14: 'infrared (11.2 um)', 15: 'dirty infrared (12.3 um)', 16: 'CO2 infrared (13.3 um)'
};
const REGIONS = { F: 'full disk', C: 'CONUS', M1: 'mesoscale 1', M2: 'mesoscale 2' };
function describeImage(name, h) {
  const m = /ABI-L\w*?-([A-Z]+?)(F|C|M1|M2)-M\d+(?:C(\d\d))?_G(\d\d)/i.exec(name);
  if (m) {
    const band = m[3] ? +m[3] : null, region = m[2].toUpperCase(), sat = 'GOES-' + m[4];
    return { key: sat + ' ' + region + (band ? ' C' + band : ' ' + m[1]), title: sat + ' ' + (REGIONS[region] || region) + (band ? ', band ' + band + ' - ' + (BANDS[band] || '') : ', ' + m[1]), sat, region, band, group: 'sat' };
  }
  const base = String(name || '').replace(/\.[A-Za-z0-9]+$/, '');
  const key = base.replace(/_?[sec]?\d{8,}.*$/, '').replace(/\d{6,}/g, '').replace(/[_-]+$/, '') || ('apid ' + (h && h.noaa ? h.noaa.product + '/' + h.noaa.subProduct : '?'));
  return { key, title: base || key, group: 'other' };
}

// ---------------------------------------------------------------- receiving: workers -> packets -> files
const rx = {
  state: 'off', msg: '', radioName: '', retry: null, rxW: null, frW: null,
  demod: {}, framer: {}, frameTimes: [], lastFile: '', lastFileAt: 0, filesByKind: {}
};
const files = new lrit.Files(onFile);
const demux = new lrit.Demux((pk) => files.packet(pk));
function rxStatus(state, msg) { rx.state = state; rx.msg = msg; }
function rxStop() {
  if (rx.retry) { clearTimeout(rx.retry); rx.retry = null; }
  const a = rx.rxW, b = rx.frW;
  rx.rxW = rx.frW = null;
  if (a) { try { a.postMessage({ cmd: 'stop' }); } catch (_) {} setTimeout(() => a.terminate().catch(() => {}), 1500); }
  if (b) b.terminate().catch(() => {});
  rx.demod = {}; rx.framer = {};
  rxStatus('off', '');
}
function rxRetry(ms) { if (rx.retry) clearTimeout(rx.retry); rx.retry = setTimeout(() => { rx.retry = null; rxStart(); }, ms); }
async function rxStart() {
  rxStop();
  const s = settings;
  if (!running || !s.enabled) return;
  if (!s.radioId) return rxStatus('setup', 'Pick an SDR');
  let rc;
  try { rc = await rcRadios(); } catch (e) { rxStatus('waiting', e.message); return rxRetry(10000); }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) return rxStatus('setup', 'That radio is no longer in Radio Control - pick another');
  if (!isSdr(radio)) return rxStatus('setup', 'GOES needs an SDR');
  rx.radioName = radio.name;
  if (!radio.connected || !radio.port) { rxStatus('waiting', radio.name + ' is not connected in Radio Control'); return rxRetry(10000); }
  rxStatus('starting', 'Opening ' + radio.name);
  const ch = new MessageChannel();
  const frW = new Worker(path.join(__dirname, 'lib', 'framerworker.js'), { workerData: { in: ch.port2 }, transferList: [ch.port2] });
  const rxW = new Worker(path.join(__dirname, 'lib', 'rxworker.js'), {
    workerData: { out: ch.port1, port: radio.port, freqHz: Math.round(s.freqMHz * 1e6), rateHz: s.rate, symRate: SYM_RATE, gainTenthsDb: Math.round((s.gain || 0) * 10), biasTee: !!s.biasTee },
    transferList: [ch.port1]
  });
  rx.rxW = rxW; rx.frW = frW;
  rxW.on('message', (m) => {
    if (rx.rxW !== rxW) return;
    if (m.t === 'flowing') rxStatus('running', '');
    else if (m.t === 'stat') rx.demod = m;
    else if (m.t === 'busy') { rxStop(); rxStatus('busy', radio.name + ' is in use by another module or program - free it there or pick another radio'); rxRetry(15000); }
    else if (m.t === 'dead') { rxStop(); rxStatus('waiting', radio.name + ': ' + m.why); rxRetry(10000); }
  });
  frW.on('message', (m) => {
    if (rx.frW !== frW) return;
    if (m.t === 'stat') rx.framer = m;
    else if (m.t === 'vcdus') {
      const now = Date.now();
      for (let i = 0; i + 892 <= m.buf.length; i += 892) {
        rx.frameTimes.push(now);
        try { demux.vcdu(m.buf.subarray(i, i + 892)); } catch (e) { log('error', 'Packet: ' + e.message); }
      }
    }
  });
  const onErr = (e) => { if (rx.rxW === rxW || rx.frW === frW) { log('error', 'Receiver thread: ' + e.message); rxStop(); rxStatus('error', 'Receiver stopped: ' + e.message); rxRetry(20000); } };
  rxW.on('error', onErr); frW.on('error', onErr);
  log('config', `Receiving ${SATS[s.sat].name} on ${s.freqMHz} MHz with ${radio.name}`);
}
setInterval(() => { const cut = Date.now() - 60000; while (rx.frameTimes.length && rx.frameTimes[0] < cut) rx.frameTimes.shift(); }, 5000);

function count(kind) { rx.filesByKind[kind] = (rx.filesByKind[kind] || 0) + 1; }
function onFile(f) {
  const h = f.h, name = h.annotation || ('apid-' + f.apid);
  rx.lastFile = name; rx.lastFileAt = Date.now();
  try {
    const comp = h.noaa ? h.noaa.compression : 0;
    if (h.fileType === 130 || /^dcs|[_-]dcs/i.test(name)) { count('dcs'); return; }   // data collection platforms (river gauges etc.), raw
    if (f.pixels) { count('picture'); return image(f, f.pixels); }
    const data = f.data;
    if (!data || !data.length) return;
    if (comp === 10 || /\.zip$/i.test(name) || (data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4)) {
      count('zip');
      for (const e of unzip(data)) member(e.name, e.data, h);
      return;
    }
    const ext = blobType(data, name, comp);
    if (ext) { count('picture'); return blob(name, data, ext, h, 'nws'); }
    if (h.fileType === 0 && h.image && h.image.bpp === 8 && data.length >= h.image.cols * h.image.lines) { count('picture'); return image(f, data.subarray(0, h.image.cols * h.image.lines)); }
    if (h.fileType === 2 || /\.txt$/i.test(name) || looksText(data)) { count('text'); return text(name, data.toString('latin1')); }
    count('other');
  } catch (e) { log('error', 'File ' + name + ': ' + e.message); }
}
function blobType(d, name, comp) {
  if (d[0] === 0x47 && d[1] === 0x49 && d[2] === 0x46) return 'gif';
  if (d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47) return 'png';
  if (d[0] === 0xff && d[1] === 0xd8) return 'jpg';
  if (comp === 5 || /\.gif$/i.test(name)) return 'gif';
  if (comp === 2 || /\.jpe?g$/i.test(name)) return 'jpg';
  return null;
}
function looksText(d) { let ok = 0; const n = Math.min(d.length, 400); for (let i = 0; i < n; i++) { const c = d[i]; if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) ok++; } return n > 20 && ok / n > 0.95; }
function member(name, data, h) {
  const ext = blobType(data, name, 0);
  if (ext) return blob(name, data, ext, h, 'nws');
  if (/\.txt$/i.test(name) || looksText(data)) return text(name, data.toString('latin1'));
}

// ---- text (EMWIN): latest of each product, warnings kept as a list
const textHashes = new Map();
function text(name, body) {
  if (!settings.saveText) return;
  body = body.replace(/\r\n?/g, '\n').replace(/\x03|\x01/g, '').trim();
  if (body.length < 10) return;
  const d = emwin.describe(name, body);
  const key = d.awips || safe(name);
  const hash = png.crc32(Buffer.from(body));
  if (textHashes.get(key) === hash) { if (index.text[key]) { index.text[key].seen = Date.now(); } return; }   // the same product again (EMWIN repeats)
  textHashes.set(key, hash);
  const now = Date.now();
  fs.writeFile(path.join(TXT_DIR, safe(key) + '.txt'), body, () => {});
  index.text[key] = { key, file: name, wmo: d.wmo, type: d.type, typeName: d.typeName, office: d.office, states: d.states, title: d.title, time: now, size: body.length, preview: body.slice(0, 200) };
  if (d.warning) {
    const id = newId();
    fs.writeFile(path.join(WARN_DIR, id + '.txt'), body, () => {});
    index.warnings.push({ id, key, type: d.type, typeName: d.typeName, office: d.office, states: d.states, title: d.title, time: now, preview: body.slice(0, 300) });
    if (index.warnings.length > 5000) index.warnings.splice(0, index.warnings.length - 5000);
  }
  touch();
}

// ---- pictures
function saveImage(meta, buf, ext) {
  meta.id = meta.id || newId();
  meta.file = meta.id + '.' + ext;
  fs.writeFileSync(path.join(IMG_DIR, meta.file), buf);
  meta.bytes = buf.length;
  // one per product key in the index is replaced in place when it's the very same picture
  index.images.push(meta);
  touch();
  prune();
}
function blob(name, data, ext, h, group) {
  if (!settings.saveNws) return;
  const d = describeImage(name, h);
  saveImage({ key: d.key, title: d.title, group, name, time: Date.now(), width: 0, height: 0 }, Buffer.from(data), ext);
}
// segmented pictures: kept until every segment has come (or 6 minutes after the last)
const pending = new Map();
function image(f, pixels) {
  const h = f.h, name = h.annotation || '';
  if (!settings.saveSat) return;
  const cols = h.image.cols, rows = h.image.lines;
  const seg = h.segment;
  if (!seg || seg.maxSeg <= 1) return finishImage({ name, h, width: cols, height: rows, pixels, missing: f.missingLines });
  const key = seg.imageId + ':' + name.replace(/_s\d+.*$/, '');
  let p = pending.get(key);
  if (!p) { p = { name, h, segs: new Map(), maxSeg: seg.maxSeg, width: seg.maxCol || cols, height: seg.maxRow || 0, missing: 0 }; pending.set(key, p); }
  p.segs.set(seg.seq, { startLine: seg.startLine, rows, cols, pixels });
  p.missing += f.missingLines;
  p.last = Date.now();
  if (p.segs.size >= p.maxSeg) { pending.delete(key); assemble(p); }
}
function assemble(p) {
  const segs = Array.from(p.segs.values()).sort((a, b) => a.startLine - b.startLine);
  const width = p.width || segs[0].cols;
  const height = p.height || Math.max(...segs.map((s) => s.startLine + s.rows));
  const px = new Uint8Array(width * height);
  for (const s of segs) for (let y = 0; y < s.rows && s.startLine + y < height; y++) px.set(s.pixels.subarray(y * s.cols, y * s.cols + Math.min(s.cols, width)), (s.startLine + y) * width);
  finishImage({ name: p.name, h: p.h, width, height, pixels: px, missing: p.missing, segments: p.segs.size + ' of ' + p.maxSeg });
}
setInterval(() => { const cut = Date.now() - 360000; for (const [k, p] of pending) if (p.last < cut) { pending.delete(k); assemble(p); } }, 30000);
function finishImage(o) {
  const d = describeImage(o.name, o.h);
  const nav = geos.navFrom(o.h, o.width, o.height);
  const id = newId();
  const th = png.shrink(o.width, o.height, o.pixels, Math.max(1, Math.ceil(o.width / 200)));
  fs.writeFileSync(path.join(IMG_DIR, id + '.thumb.png'), png.encode(th.width, th.height, th.pixels));
  saveImage({ id, key: d.key, title: d.title, group: d.group, name: o.name, sat: d.sat || '', band: d.band || null, region: d.region || '', time: o.h.time || Date.now(), received: Date.now(),
    width: o.width, height: o.height, nav, missingLines: o.missing || 0, segments: o.segments || '', thumb: id + '.thumb.png' }, png.encode(o.width, o.height, o.pixels), 'png');
  log('config', 'Picture: ' + d.title);
}

// ---------------------------------------------------------------- location (dish pointing)
const obsState = { obs: null, from: '' };
async function updateObserver() {
  const s = settings;
  if (s.useGps) {
    try {
      const prefix = await moduleRunning('gps');
      if (prefix) {
        const st = await getJson(`${OWN}${prefix}/status`);
        if (st.hasFix && typeof st.lat === 'number') { obsState.obs = { lat: st.lat, lon: st.lon, altKm: (st.altitude || 0) / 1000 }; obsState.from = 'GPS'; return; }
        const lk = await getJson(`${OWN}${prefix}/last-known`);
        if (typeof lk.lat === 'number') { obsState.obs = { lat: lk.lat, lon: lk.lon, altKm: (lk.altitude || 0) / 1000 }; obsState.from = 'GPS (last known)'; return; }
      }
    } catch (_) {}
  }
  if (typeof s.lat === 'number' && typeof s.lon === 'number') { obsState.obs = { lat: s.lat, lon: s.lon, altKm: 0 }; obsState.from = 'set in the panel'; return; }
  obsState.obs = null; obsState.from = '';
}
setInterval(() => { if (running) updateObserver().catch(() => {}); }, 15000);

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { prune(); updateObserver().catch(() => {}); rxStart(); log('config', 'Started'); }
    else { rxStop(); log('config', 'Stopped - radio released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
process.on('exit', () => { if (rx.rxW) rx.rxW.terminate(); if (rx.frW) rx.frW.terminate(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(Object.assign({}, settings, { sats: SATS, gains: GAINS })));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const radioBefore = JSON.stringify([settings.enabled, settings.radioId, settings.sat, settings.freqMHz, settings.rate, settings.gain, settings.biasTee]);
  if (b.enabled !== undefined) settings.enabled = !!b.enabled;
  if (b.radioId !== undefined) settings.radioId = String(b.radioId);
  if (b.sat !== undefined && SATS[b.sat]) settings.sat = b.sat;
  if (b.freqMHz !== undefined && +b.freqMHz > 1600 && +b.freqMHz < 1800) settings.freqMHz = +b.freqMHz;
  if (b.rate !== undefined && [2048000, 2400000].includes(+b.rate)) settings.rate = +b.rate;
  if (b.gain !== undefined && GAINS.includes(+b.gain)) settings.gain = +b.gain;
  if (b.biasTee !== undefined) settings.biasTee = !!b.biasTee;
  if (b.useGps !== undefined) settings.useGps = !!b.useGps;
  if (b.lat !== undefined) settings.lat = b.lat === null || b.lat === '' ? null : Math.max(-90, Math.min(90, +b.lat));
  if (b.lon !== undefined) settings.lon = b.lon === null || b.lon === '' ? null : Math.max(-180, Math.min(180, +b.lon));
  for (const k of ['saveSat', 'saveNws', 'saveText']) if (b[k] !== undefined) settings[k] = !!b[k];
  if (b.keepPerProduct !== undefined) settings.keepPerProduct = Math.max(1, Math.min(500, Math.round(+b.keepPerProduct) || 12));
  if (b.maxMB !== undefined) settings.maxMB = Math.max(100, Math.min(200000, Math.round(+b.maxMB) || 2000));
  if (b.keepDays !== undefined) settings.keepDays = Math.max(1, Math.min(365, Math.round(+b.keepDays) || 14));
  if (b.mapProduct !== undefined) settings.mapProduct = String(b.mapProduct);
  if (b.ui && b.ui.collapsed && typeof b.ui.collapsed === 'object') {
    settings.ui = { collapsed: Object.assign({}, (settings.ui || {}).collapsed) };
    for (const k of ['map', 'recv', 'store']) if (b.ui.collapsed[k] !== undefined) settings.ui.collapsed[k] = !!b.ui.collapsed[k];
  }
  saveSettings();
  if (JSON.stringify([settings.enabled, settings.radioId, settings.sat, settings.freqMHz, settings.rate, settings.gain, settings.biasTee]) !== radioBefore) rxStart();
  if (b.useGps !== undefined || b.lat !== undefined || b.lon !== undefined) updateObserver().catch(() => {});
  prune();
  res.json(Object.assign({}, settings, { sats: SATS, gains: GAINS }));
});
router.get('/status', (req, res) => {
  const d = rx.demod, f = rx.framer;
  res.json({
    running, enabled: settings.enabled, state: rx.state, msg: rx.msg, radio: rx.radioName, sat: SATS[settings.sat].name,
    signal: rx.state === 'running' ? {
      carrierHz: d.carrierHz, carrierFound: (d.coarseLocked || 0) >= 2, lock: d.lock, rms: d.rms, clipPct: d.clipPct,
      synced: !!f.synced, framesPerMin: rx.frameTimes.length, errorRate: f.ber, rsFixed: f.rsFixed, badFrames: f.bad
    } : null,
    packetsLost: demux.lost, files: files.files, badCrc: files.badCrc, kinds: rx.filesByKind, vcids: demux.vcids,
    lastFile: rx.lastFile, lastFileAt: rx.lastFileAt,
    coming: Array.from(pending.values()).map((p) => ({ name: p.name, have: p.segs.size, of: p.maxSeg })),
    stored: { images: index.images.length, text: Object.keys(index.text).length, warnings: index.warnings.length, mb: Math.round(index.images.reduce((a, im) => a + (im.bytes || 0), 0) / 1e6) },
    location: obsState.obs ? { lat: obsState.obs.lat, lon: obsState.obs.lon, from: obsState.from } : null
  });
});
router.get('/radios', async (req, res) => {
  try {
    const { radios } = await rcRadios();
    res.json(radios.filter(isSdr).map((r) => ({ id: r.id, name: r.name, type: r.type, sdr: true, connected: r.connected !== false })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
// where to point the dish, for both satellites
router.get('/pointing', (req, res) => {
  const o = obsState.obs;
  if (!o) return res.json({ location: null });
  const out = {};
  for (const [k, s] of Object.entries(SATS)) out[k] = Object.assign({ name: s.name, lon: s.lon }, geos.pointing(o.lat, o.lon, o.altKm, s.lon));
  res.json({ location: { lat: o.lat, lon: o.lon, from: obsState.from }, sats: out });
});

// pictures: ?key= one product, ?group=sat|nws|other; newest first
router.get('/images', (req, res) => {
  let list = index.images.slice().sort((a, b) => b.time - a.time);
  if (req.query.key) list = list.filter((im) => im.key === req.query.key);
  if (req.query.group) list = list.filter((im) => im.group === req.query.group);
  res.json(list.slice(0, Math.min(2000, +req.query.limit || 500)).map((im) => Object.assign({}, im, { nav: im.nav ? true : false })));
});
// one entry per product with its newest picture
router.get('/image-products', (req, res) => {
  const by = {};
  for (const im of index.images) if (!by[im.key] || by[im.key].time < im.time) by[im.key] = im;
  res.json(Object.values(by).sort((a, b) => a.key.localeCompare(b.key)).map((im) => ({ key: im.key, title: im.title, group: im.group, latest: im.id, time: im.time, map: !!im.nav, count: index.images.filter((x) => x.key === im.key).length })));
});
router.get('/images/:id/file', (req, res) => {
  const im = index.images.find((x) => x.id === req.params.id);
  if (!im) return res.status(404).end();
  res.sendFile(path.join(IMG_DIR, im.file));
});
router.get('/images/:id/thumb', (req, res) => {
  const im = index.images.find((x) => x.id === req.params.id);
  if (!im) return res.status(404).end();
  res.sendFile(path.join(IMG_DIR, im.thumb || im.file));
});
router.delete('/images/:id', (req, res) => {
  const i = index.images.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  imgFiles(index.images[i]).forEach((f) => fs.unlink(path.join(IMG_DIR, f), () => {}));
  index.images.splice(i, 1); touch();
  res.json({ ok: true });
});
// the newest picture of a product on the map (Web Mercator), made on demand and kept
const mapCache = new Map();
function mapFor(key) {
  const im = index.images.filter((x) => x.key === key && x.nav).sort((a, b) => b.time - a.time)[0];
  if (!im) return null;
  const c = mapCache.get(key);
  if (c && c.id === im.id) return c;
  const src = readPng(path.join(IMG_DIR, im.file));
  if (!src) return null;
  const m = geos.toMercator(src.pixels, src.width, src.height, im.nav, 1400);
  const out = { id: im.id, bounds: m.bounds, png: png.encode(m.width, m.height, m.rgba, 4), time: im.time, title: im.title };
  mapCache.clear(); mapCache.set(key, out);
  return out;
}
// gray PNGs written by png.js: inflate the IDAT and undo the (none) filter
function readPng(p) {
  try {
    const b = fs.readFileSync(p);
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), ct = b[25];
    if (ct !== 0) return null;
    const idat = [];
    for (let o = 8; o < b.length;) { const len = b.readUInt32BE(o), type = b.toString('latin1', o + 4, o + 8); if (type === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len)); o += 12 + len; }
    const raw = require('zlib').inflateSync(Buffer.concat(idat));
    const px = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (w + 1)];
      const line = raw.subarray(y * (w + 1) + 1, (y + 1) * (w + 1));
      if (f === 0) px.set(line, y * w);
      else if (f === 1) { let a = 0; for (let x = 0; x < w; x++) { a = (line[x] + a) & 255; px[y * w + x] = a; } }
      else if (f === 2) { for (let x = 0; x < w; x++) px[y * w + x] = (line[x] + (y ? px[(y - 1) * w + x] : 0)) & 255; }
      else return null;
    }
    return { width: w, height: h, pixels: px };
  } catch (_) { return null; }
}
router.get('/map.json', (req, res) => {
  const key = String(req.query.key || settings.mapProduct || '');
  const m = key ? mapFor(key) : null;
  res.json(m ? { key, id: m.id, bounds: m.bounds, time: m.time, title: m.title } : { key, id: null });
});
router.get('/map.png', (req, res) => {
  const m = mapFor(String(req.query.key || settings.mapProduct || ''));
  if (!m) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('png').send(m.png);
});

// EMWIN text: ?q= (search titles / ids / text preview), ?type=, ?state=, ?office=
router.get('/text', (req, res) => {
  const q = String(req.query.q || '').toUpperCase(), type = String(req.query.type || '').toUpperCase(), state = String(req.query.state || '').toUpperCase(), office = String(req.query.office || '').toUpperCase();
  let list = Object.values(index.text);
  if (type) list = list.filter((t) => t.type === type);
  if (state) list = list.filter((t) => (t.states || []).includes(state));
  if (office) list = list.filter((t) => t.office === office);
  if (q) list = list.filter((t) => (t.key + ' ' + t.title + ' ' + t.wmo + ' ' + t.preview).toUpperCase().includes(q));
  list.sort((a, b) => b.time - a.time);
  res.json(list.slice(0, Math.min(3000, +req.query.limit || 1000)));
});
router.get('/text-types', (req, res) => {
  const types = {}, states = {}, offices = {};
  for (const t of Object.values(index.text)) {
    types[t.type] = types[t.type] || { type: t.type, name: t.typeName, count: 0 }; types[t.type].count++;
    for (const s of t.states || []) states[s] = (states[s] || 0) + 1;
    if (t.office) offices[t.office] = (offices[t.office] || 0) + 1;
  }
  res.json({ types: Object.values(types).sort((a, b) => b.count - a.count), states, offices });
});
router.get('/text/:key', (req, res) => {
  const t = index.text[req.params.key];
  if (!t) return res.status(404).json({ error: 'not found' });
  fs.readFile(path.join(TXT_DIR, safe(t.key) + '.txt'), 'latin1', (err, body) => res.json(Object.assign({}, t, { text: err ? '' : body })));
});
router.get('/warnings', (req, res) => {
  const state = String(req.query.state || '').toUpperCase();
  let list = index.warnings.slice().reverse();
  if (state) list = list.filter((w) => (w.states || []).includes(state));
  res.json(list.slice(0, 1000));
});
router.get('/warnings/:id', (req, res) => {
  const w = index.warnings.find((x) => x.id === req.params.id);
  if (!w) return res.status(404).json({ error: 'not found' });
  fs.readFile(path.join(WARN_DIR, w.id + '.txt'), 'latin1', (err, body) => res.json(Object.assign({}, w, { text: err ? '' : body })));
});

module.exports = router;
// for tests
module.exports._test = { onFile, demux, files, index };
