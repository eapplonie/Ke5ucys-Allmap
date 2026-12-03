// Winlink module - radio email through the Winlink system, written here (no
// outside Winlink client): the B2F session, its LZHUF compression, AX.25
// packet with a built-in sound-card modem. Ways to reach a gateway:
//   packet (built-in modem, any radio + sound card, PTT through Radio Control),
//   packet through a KISS TNC (Dire Wolf, a hardware TNC), ARDOP and VARA (their
//   programs, PTT through Radio Control), telnet to the CMS (internet).
// Weather: Saildocs requests (point forecasts, NWS pages) - the answer comes in
// the inbox on the next connection.
// Transmits only when Connect is pressed. Only active while the module runs.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');
const audio = require('./lib/audio');
const b2f = require('./lib/b2f');
const T = require('./lib/transports');
const ardoprun = require('./lib/ardoprun');

const ID = 'winlink';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const MAIL_DIR = path.join(DATA_DIR, 'mail');
const GPS_LAST_FIX = path.join(__dirname, '..', 'gps', 'data', 'last-fix.json');   // the GPS module's saved last fix
for (const b of ['inbox', 'outbox', 'sent']) fs.mkdirSync(path.join(MAIL_DIR, b), { recursive: true });
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const log = (type, msg) => moduleslog.log(ID, type, msg);

const DEFAULTS = {
  mycall: '', password: '', useGps: true, grid: '',
  // the one radio every mode uses: tuned by CAT, keyed (PTT) through Radio Control (empty = VOX),
  // its sound cards for the built-in packet modem and the built-in ARDOP
  radio: { radioId: '', audioIn: '', audioOut: '' },
  packet: { txLevel: 50, txLevel4800: 50, txLevel9600: 50, txDelayMs: 300 },
  kiss: { host: '127.0.0.1', port: 8001 },
  // ARDOP: always Ke5ucy's Allmap's own (lib/ardoprun.js), started for each connection; port = its command port
  ardop: { port: 8515, bandwidth: '500MAX', txLevel: 100 },
  vara: { host: '127.0.0.1', port: 8300, bandwidth: '' },
  gateways: [],                 // { id, call, transport, freqKHz, via, note }
  nearMiles: { vhf: 50, hf: 500 },   // "Find gateways near me": how far, set in its window
  // panel choices: closed sections, the finder's band and mode (per band), Add by hand's mode
  ui: { collapsed: {}, findBand: 'vhf', findWay: { vhf: 'packet', hf: 'varahf' }, findMeters: { vhf: 'all', hf: 'all' }, newWay: 'packet' }
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
function merge(base, add) { const out = Object.assign({}, base); for (const [k, v] of Object.entries(add || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v; return out; }
let settings = merge(DEFAULTS, loadJson(SETTINGS_PATH, {}));
// settings from before the one Radio setup: radio and sound cards were kept per mode - take the
// first mode that had them
if (!settings.radio.radioId && !settings.radio.audioIn && !settings.radio.audioOut) {
  const old = ['packet', 'ardop', 'vara'].map((k) => settings[k] || {}).find((c) => c.radioId || c.audioIn || c.audioOut);
  if (old) settings.radio = { radioId: old.radioId || '', audioIn: old.audioIn || '', audioOut: old.audioOut || '' };
}
for (const k of ['packet', 'ardop', 'vara']) for (const f of ['radioId', 'audioIn', 'audioOut', 'host', 'catTune']) if (k !== 'vara' || f !== 'host') delete settings[k][f];
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }
function publicSettings() { const s = JSON.parse(JSON.stringify(settings)); s.hasPassword = !!settings.password; delete s.password; return s; }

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
async function rcPrefix() { const p = await moduleRunning('radioControl'); if (!p) throw new Error('Radio Control is not running'); return p; }
async function ptt(radioId, on) {
  if (!radioId) return;                                   // VOX
  const prefix = await rcPrefix();
  await getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radioId)}/ptt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !!on }) });
}
function hasSet(cc, cmd) { return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']); }
// frequency (and FM or USB) through Radio Control's CAT; false = the radio has no CAT (tune by hand)
async function catTune(radioId, hz, modes) {
  if (!radioId || !hz) return false;
  const prefix = await rcPrefix();
  const radios = await getJson(`${OWN}${prefix}/radios`);
  const radio = radios.find((r) => r.id === radioId);
  if (!radio) throw new Error('that radio is no longer in Radio Control');
  const profiles = await getJson(`${OWN}${prefix}/catProfiles`);
  const prof = profiles.find((p) => p.id === radio.catProfile);
  const cc = prof && prof.catCommands;
  if (!cc || !hasSet(cc, 'setFrequency')) return false;
  const cat = (command, value) => getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radioId)}/cat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value }) });
  await cat('setFrequency', Math.round(hz));
  if (hasSet(cc, 'setMode') && cc.modeValues) { const m = modes.find((x) => cc.modeValues[x] !== undefined); if (m) await cat('setMode', m); }
  return true;
}
// the modes to try for a gateway, first one the radio's profile knows wins: the
// radio's data mode first (PKT on the FT-817/857, DATA-FM / DATA-U on the newer
// Yaesus - the mode that takes its audio from the data port), plain FM / USB
// only for a radio without one
const FM_DATA = ['PKT', 'DATA-FM', 'FM', 'NFM', 'FM-N'];
const USB_DATA = ['DIG', 'DATA-U', 'DATA-USB', 'PKTUSB', 'USB'];
function tuneModes(gw) { return gw.transport === 'packet' || +gw.freqKHz > 30000 ? FM_DATA : USB_DATA; }

// ---------------------------------------------------------------- location -> grid square
function grid(lat, lon) {
  lon += 180; lat += 90;
  const A = 'ABCDEFGHIJKLMNOPQR', a = 'abcdefghijklmnopqrstuvwx';
  return A[Math.floor(lon / 20)] + A[Math.floor(lat / 10)] + Math.floor((lon % 20) / 2) + Math.floor(lat % 10) + a[Math.floor((lon % 2) * 12)] + a[Math.floor((lat % 1) * 24)];
}
// gps: '' (grid from GPS is off), 'off' (GPS module not running), 'nofix' (running, no position yet), 'ok'
const where = { lat: null, lon: null, from: '', gps: '' };
// worked out into a fresh object and swapped in at the end, so /status never
// reads a half-done check (it would show "GPS module is off" for a moment)
async function updateWhere() {
  const w = { lat: null, lon: null, from: '', gps: '' };
  if (settings.useGps) {
    w.gps = 'off';
    try {
      const prefix = await moduleRunning('gps');
      if (!prefix) {
        // GPS module stopped: its last fix is still on disk (it keeps it across restarts)
        const lk = loadJson(GPS_LAST_FIX, null);
        if (lk && typeof lk.lat === 'number' && typeof lk.lon === 'number') Object.assign(w, { lat: lk.lat, lon: lk.lon, from: 'GPS (last known)', gps: 'ok' });
      } else {
        w.gps = 'nofix';
        const st = await getJson(`${OWN}${prefix}/status`);
        if (st.hasFix && typeof st.lat === 'number') Object.assign(w, { lat: st.lat, lon: st.lon, from: 'GPS', gps: 'ok' });
        else {
          const lk = await getJson(`${OWN}${prefix}/last-known`);
          if (typeof lk.lat === 'number') Object.assign(w, { lat: lk.lat, lon: lk.lon, from: 'GPS (last known)', gps: 'ok' });
        }
      }
    } catch (_) {}
  }
  Object.assign(where, w);
}
function myGrid() { return where.lat !== null ? grid(where.lat, where.lon) : (settings.grid || ''); }
setInterval(() => { if (running) updateWhere().catch(() => {}); }, 30000);

// ---------------------------------------------------------------- mail
const boxPath = (box, mid) => path.join(MAIL_DIR, box, mid.replace(/[^A-Za-z0-9_-]/g, '') + '.json');
function listBox(box) {
  return fs.readdirSync(path.join(MAIL_DIR, box)).filter((f) => f.endsWith('.json')).map((f) => {
    const m = loadJson(path.join(MAIL_DIR, box, f), null);
    return m && { mid: m.mid, from: m.from, to: m.to, subject: m.subject, date: m.date, at: m.at, size: (m.body || '').length, files: (m.files || []).map((x) => ({ name: x.name, size: x.size })), preview: (m.body || '').slice(0, 160), status: m.status || '' };
  }).filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0));
}
function saveMail(box, m) { fs.writeFileSync(boxPath(box, m.mid), JSON.stringify(m)); }
function newOutbox(to, cc, subject, body) {
  const me = settings.mycall.toUpperCase();
  if (!me) throw new Error('set your callsign first');
  const m = { mid: b2f.makeMid(me), from: me, to, cc: cc || [], subject, body, date: b2f.winlinkDate(new Date()), at: Date.now(), files: [] };
  saveMail('outbox', m);
  log('config', `Outbox: "${subject}" to ${to.join(', ')}`);
  return m;
}

// ---------------------------------------------------------------- a connection
const sess = { state: 'idle', gateway: null, started: 0, lines: [], conn: null, abort: false, result: null, airtime: 0 };
function slog(kind, text) {
  const l = { at: Date.now(), kind, text: String(text).slice(0, 300) };
  sess.lines.push(l);
  if (sess.lines.length > 400) sess.lines.splice(0, sess.lines.length - 400);
}
async function connect(gw) {
  const s = settings, me = s.mycall.toUpperCase().trim();
  if (!me) throw new Error('set your callsign first');
  if (sess.state !== 'idle') throw new Error('already connected / connecting');
  sess.state = 'connecting'; sess.gateway = gw; sess.started = Date.now(); sess.lines = []; sess.abort = false; sess.result = null; sess.airtime = 0;
  const ac = new AbortController(); sess.ac = ac;
  const signal = ac.signal;
  const stopped = () => { if (signal.aborted) throw new Error('stopped'); };
  const L = (k, t) => slog(k, t);
  (async () => {
    let conn = null, ardopProc = null;
    try {
      await updateWhere(); stopped();
      const via = String(gw.via || '').split(/[\s,]+/).filter(Boolean);
      const target = gw.call.toUpperCase().trim();
      L('info', `Connecting to ${target} by ${gw.transport}${gw.freqKHz ? ' on ' + gw.freqKHz + ' kHz' : ''}`);
      log('config', `Connecting to ${target} (${gw.transport})`);
      if (gw.transport === 'telnet') conn = await T.dialTelnet({ mycall: me, signal });
      else if (gw.transport === 'kiss') conn = await T.dialKiss({ mycall: me, target, via, host: s.kiss.host, port: +s.kiss.port, log: L, signal });
      else {
        const c = s[gw.transport], R = s.radio;
        if (!c) throw new Error('unknown connection type ' + gw.transport);
        // Connect always tunes first when the radio has CAT and the gateway has a frequency
        if (gw.freqKHz && R.radioId) {
          const tuned = await catTune(R.radioId, gw.freqKHz * 1000, tuneModes(gw));
          L('info', tuned ? `Radio tuned to ${gw.freqKHz} kHz` : 'The radio has no CAT - tune it to ' + gw.freqKHz + ' kHz yourself');
        }
        stopped();
        const pttFn = (on) => ptt(R.radioId, on);
        if (gw.transport === 'packet') {
          if (!R.audioIn || !R.audioOut) throw new Error("pick the radio's sound cards in Radio setup first");
          const baud = +gw.baud === 9600 ? 9600 : +gw.baud === 4800 ? 4800 : 1200;
          const lvl = (k) => (c[k] == null ? 50 : c[k]);
          L('info', 'Packet ' + baud + ' baud');
          conn = await T.dialPacket({ mycall: me, target, via, baud, audio, inDevice: R.audioIn, outDevice: R.audioOut, ptt: pttFn, txLevel: baud === 9600 ? lvl('txLevel9600') : baud === 4800 ? lvl('txLevel4800') : c.txLevel, txDelayMs: c.txDelayMs, log: L, onAirtime: (x) => { sess.airtime += x; }, signal });
        } else if (gw.transport === 'ardop') {
          // our own ARDOP, started for this connection on this computer, on the radio's sound cards
          ardopProc = await ardoprun.start({ port: +c.port || 8515, audioIn: R.audioIn, audioOut: R.audioOut, log: L }); stopped();
          conn = await T.dialArdop({ mycall: me, target, host: '127.0.0.1', port: +c.port || 8515, bandwidth: c.bandwidth, driveLevel: c.txLevel, ptt: pttFn, log: L, signal });
        } else if (gw.transport === 'vara') conn = await T.dialVara({ mycall: me, target, host: c.host, port: +c.port, bandwidth: c.bandwidth, ptt: pttFn, log: L, signal });
      }
      if (signal.aborted) { try { await conn.close(); } catch (_) {} conn = null; throw new Error('stopped'); }
      sess.conn = conn; sess.state = 'connected';
      L('info', 'Connected - exchanging mail');
      const outbox = fs.readdirSync(path.join(MAIL_DIR, 'outbox')).map((f) => loadJson(path.join(MAIL_DIR, 'outbox', f), null)).filter(Boolean).map((m) => Object.assign({}, m, { files: (m.files || []).map((f) => ({ name: f.name, data: Buffer.from(f.data || '', 'base64') })) }));
      const session = new b2f.Session({
        link: conn, mycall: me, password: s.password, locator: myGrid(), targetcall: target, outbox,
        log: (dir, t) => L(dir === '>' ? 'tx' : 'rx', t),
        onSent: (mid, how) => {
          const p = boxPath('outbox', mid);
          const m = loadJson(p, null);
          if (!m) return;
          m.status = how === 'rejected' ? 'already delivered (rejected as duplicate)' : 'sent ' + new Date().toISOString().slice(0, 16).replace('T', ' ') + 'Z via ' + target;
          m.sentAt = Date.now();
          saveMail('sent', m); fs.unlink(p, () => {});
          log('config', `Sent: "${m.subject}"`);
        },
        onMessage: (msg) => {
          const m = Object.assign({}, msg, { at: Date.now(), via: target, files: msg.files.map((f) => ({ name: f.name, size: f.data.length, data: Buffer.from(f.data).toString('base64') })) });
          saveMail('inbox', m);
          log('config', `Received: "${m.subject}" from ${m.from}`);
        }
      });
      const res = await session.run();
      sess.result = { received: res.received.length, sent: res.sent.length };
      L('info', `Done: ${res.sent.length} sent, ${res.received.length} received`);
    } catch (e) {
      if (signal.aborted) { L('info', 'Stopped'); sess.result = { stopped: true }; }
      else {
        L('error', e.message);
        log('error', `Winlink session: ${e.message}`);
        sess.result = { error: e.message };
      }
    } finally {
      sess.ac = null;
      try { if (conn) await conn.close(); } catch (_) {}
      if (ardopProc) ardopProc.stop();
      sess.conn = null; sess.state = 'idle';
      L('info', 'Disconnected');
    }
  })();
}

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { updateWhere().catch(() => {}); log('config', 'Started'); }
    else { if (sess.conn) sess.conn.close().catch(() => {}); log('config', 'Stopped'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(publicSettings()));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  if (b.mycall !== undefined) settings.mycall = String(b.mycall).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 10);
  if (b.password !== undefined && b.password !== '') settings.password = String(b.password);
  if (b.clearPassword) settings.password = '';
  if (b.useGps !== undefined) settings.useGps = !!b.useGps;
  if (b.grid !== undefined) settings.grid = String(b.grid).replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
  if (b.radio && typeof b.radio === 'object') for (const f of ['radioId', 'audioIn', 'audioOut']) if (b.radio[f] !== undefined) settings.radio[f] = String(b.radio[f]);
  for (const k of ['packet', 'kiss', 'ardop', 'vara']) if (b[k] && typeof b[k] === 'object') {
    const c = settings[k], v = b[k];
    for (const f of ['host', 'bandwidth']) if (v[f] !== undefined && f in c) c[f] = String(v[f]);
    for (const f of ['port', 'txLevel', 'txLevel4800', 'txLevel9600', 'txDelayMs']) if (v[f] !== undefined && f in c) c[f] = Math.max(0, Math.min(65535, Math.round(+v[f]) || 0));
    if (k === 'ardop' && v.txLevel !== undefined) c.txLevel = Math.max(1, Math.min(100, c.txLevel));
  }
  if (b.nearMiles && typeof b.nearMiles === 'object') for (const k of ['vhf', 'hf']) if (b.nearMiles[k] !== undefined) settings.nearMiles[k] = Math.max(1, Math.min(13000, Math.round(+b.nearMiles[k]) || 1));
  if (b.ui && typeof b.ui === 'object') {
    const u = settings.ui;
    if (b.ui.collapsed) u.collapsed = Object.assign({}, u.collapsed, b.ui.collapsed);
    if (b.ui.findBand === 'vhf' || b.ui.findBand === 'hf') u.findBand = b.ui.findBand;
    if (b.ui.findWay && typeof b.ui.findWay === 'object') for (const k of ['vhf', 'hf']) if (b.ui.findWay[k] !== undefined) u.findWay[k] = String(b.ui.findWay[k]).slice(0, 20);
    if (b.ui.findMeters && typeof b.ui.findMeters === 'object') for (const k of ['vhf', 'hf']) if (b.ui.findMeters[k] !== undefined) u.findMeters[k] = String(b.ui.findMeters[k]).slice(0, 10);
    if (b.ui.newWay !== undefined) u.newWay = String(b.ui.newWay).slice(0, 20);
  }
  saveSettings();
  updateWhere().catch(() => {});
  res.json(publicSettings());
});
// ---- Winlink's gateway list (ships with the module): the nearest ones, by way
const GW_LIST = require('./lib/gateways.json');
// a listed mode -> the finder's kind (VARA FM and VARA HF kept apart), or null (Pactor etc.: no way here)
function kindOf(mode) {
  const m = String(mode).toLowerCase();
  if (/^packet 1200/.test(m)) return 'packet';
  if (/^packet 9600/.test(m)) return 'packet9600';              // G3RUH, Ke5ucy's Allmap's modem does it too
  if (/^packet 4800/.test(m)) return 'packet4800';              // 8PSK or G3RUH 4800, Ke5ucy's Allmap's modem does both
  if (/^packet/.test(m)) return null;                           // 2400 / 38400: other modulations, not built in
  if (/^vara fm/.test(m)) return 'varafm';
  if (/^vara/.test(m)) return 'varahf';
  if (/^ardop/.test(m)) return 'ardop';
  return null;
}
// the kind -> how Ke5ucy's Allmap connects (VARA FM and VARA HF both through the VARA program)
// the shipped gateway list's date; over a year old = outdated
function gwListAge() {
  const t = Date.parse(GW_LIST.date + 'T00:00:00Z');
  const ageDays = isNaN(t) ? null : Math.floor((Date.now() - t) / 86400000);
  return { date: GW_LIST.date, ageDays, outdated: ageDays !== null && ageDays > 365 };
}
function wayOf(kind) { return kind === 'varafm' || kind === 'varahf' ? 'vara' : kind === 'packet9600' || kind === 'packet4800' ? 'packet' : kind; }
// the list gives center frequencies; ARDOP / VARA HF / Pactor are received 1.5 kHz above the USB dial
// amateur bands by name (MHz edges) for the finder's frequency filter; 'other' = outside them all
const HAM_BANDS = { '160m': [1.8, 2], '80m': [3.5, 4], '60m': [5.3, 5.41], '40m': [7, 7.3], '30m': [10.1, 10.15], '20m': [14, 14.35], '17m': [18.068, 18.168], '15m': [21, 21.45], '12m': [24.89, 24.99], '10m': [28, 29.7],
  '6m': [50, 54], '2m': [144, 148], '1.25m': [222, 225], '70cm': [420, 450], '33cm': [902, 928], '23cm': [1240, 1300] };
function hamBand(hz) { const m = hz / 1e6; for (const [k, [a, b]] of Object.entries(HAM_BANDS)) if (m >= a && m <= b) return k; return 'other'; }
function dialHz(freq, mode) { return /fm/i.test(mode) || /^packet/i.test(mode) ? freq : freq - 1500; }
// gateways added before their hours were kept: look them up in the list (same call and dial frequency)
{
  let filled = 0;
  for (const gw of settings.gateways) if (gw.hours === undefined && gw.freqKHz) {
    const g = GW_LIST.gateways.find((x) => x.c === gw.call);
    const h = g && g.h.find(([freq, mode]) => Math.abs(dialHz(freq, mode) / 1000 - gw.freqKHz) < 0.05);
    if (h) { gw.hours = h[3]; filled++; }
  }
  if (filled) saveSettings();
}
function gridToLatLon(g) {
  g = String(g || '').toUpperCase();
  if (!/^[A-R]{2}\d{2}/.test(g)) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + (+g[2]) * 2, lat = (g.charCodeAt(1) - 65) * 10 - 90 + (+g[3]);
  if (/^[A-R]{2}\d{2}[A-X]{2}/.test(g)) { lon += (g.charCodeAt(4) - 65) / 12 + 1 / 24; lat += (g.charCodeAt(5) - 65) / 24 + 1 / 48; } else { lon += 1; lat += 0.5; }
  return { lat, lon };
}
router.get('/gateway-list', async (req, res) => {
  await updateWhere().catch(() => {});
  const me = where.lat !== null ? { lat: where.lat, lon: where.lon, from: where.from } : (() => { const p = gridToLatLon(settings.grid); return p ? Object.assign(p, { from: 'grid ' + settings.grid }) : null; })();
  // ?all=1: every gateway (nearest first when there is a location); else only those within
  // ?maxMi= - and near me needs a location
  const all = req.query.all === '1', maxMi = +req.query.maxMi > 0 ? +req.query.maxMi : null;
  if (!me && !all) return res.json({ listDate: GW_LIST.date, outdated: gwListAge().outdated, from: null, gps: where.gps, needLocation: true, gateways: [] });
  const want = String(req.query.way || 'all');
  const band = String(req.query.band || 'vhf');          // vhf (VHF / UHF) or hf - never both mixed
  const meters = String(req.query.meters || 'all');      // one amateur band (40m, 2m...), 'other', or all
  const D = Math.PI / 180;
  const out = [];
  for (const g of GW_LIST.gateways) {
    let dist = null, az = null;
    if (me) {
      const dLat = (g.a - me.lat) * D, dLon = (g.o - me.lon) * D;
      const x = Math.sin(dLat / 2) ** 2 + Math.cos(me.lat * D) * Math.cos(g.a * D) * Math.sin(dLon / 2) ** 2;
      dist = 3958.8 * 2 * Math.asin(Math.sqrt(x));
      az = (Math.atan2(Math.sin(dLon) * Math.cos(g.a * D), Math.cos(me.lat * D) * Math.sin(g.a * D) - Math.sin(me.lat * D) * Math.cos(g.a * D) * Math.cos(dLon)) / D + 360) % 360;
    }
    for (const [freq, mode, grid, hours] of g.h) {
      const kind = kindOf(mode);
      if (!kind || (want !== 'all' && kind !== want)) continue;
      const vhf = freq >= 30e6;
      if ((band === 'hf') === vhf) continue;
      if (!all && maxMi !== null && dist > maxMi) continue;
      if (meters !== 'all' && hamBand(freq) !== meters) continue;
      out.push({ call: g.c, lat: g.a, lon: g.o, mode, kind, way: wayOf(kind), baud: kind === 'packet9600' ? 9600 : kind === 'packet4800' ? 4800 : kind === 'packet' ? 1200 : null, centerKHz: freq / 1000, dialKHz: dialHz(freq, mode) / 1000, grid, hours, distMi: dist === null ? null : Math.round(dist), az: az === null ? null : Math.round(az) });
    }
  }
  out.sort((a, b) => me ? a.distMi - b.distMi : a.call.localeCompare(b.call));
  res.json({ listDate: GW_LIST.date, outdated: gwListAge().outdated, from: me ? me.from : null, gps: where.gps, gateways: +req.query.limit > 0 ? out.slice(0, +req.query.limit) : out });   // all of them unless ?limit= asks for fewer
});
router.post('/gateways', (req, res) => {
  const b = req.body || {};
  const call = String(b.call || '').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  let transport = String(b.transport || 'packet'), baud = +b.baud === 9600 ? 9600 : +b.baud === 4800 ? 4800 : 1200;
  if (transport === 'packet9600') { transport = 'packet'; baud = 9600; }
  if (transport === 'packet4800') { transport = 'packet'; baud = 4800; }
  if (!['packet', 'kiss', 'ardop', 'vara', 'telnet'].includes(transport)) transport = 'packet';
  if (!call && transport !== 'telnet') return res.status(400).json({ error: 'gateway callsign?' });
  const gw = { id: Date.now().toString(36), call: transport === 'telnet' ? 'CMS' : call, transport, freqKHz: +b.freqKHz > 0 ? +(+b.freqKHz).toFixed(3) : null, via: String(b.via || '').toUpperCase().replace(/[^A-Z0-9-, ]/g, ''), note: String(b.note || '').slice(0, 60) };
  if (b.hours) gw.hours = String(b.hours).slice(0, 20);
  if (transport === 'packet') { gw.baud = baud; if (!gw.note) gw.note = 'Packet ' + baud; }
  settings.gateways.push(gw); saveSettings();
  res.json(gw);
});
router.delete('/gateways/:id', (req, res) => { settings.gateways = settings.gateways.filter((g) => g.id !== req.params.id); saveSettings(); res.json({ ok: true }); });
router.post('/connect', async (req, res) => {
  const gw = settings.gateways.find((g) => g.id === String((req.body || {}).id));
  if (!gw) return res.status(400).json({ error: 'pick a gateway' });
  if (!running) return res.status(409).json({ error: 'the Winlink module is stopped' });
  try { await connect(gw); res.json({ ok: true }); } catch (e) { res.status(409).json({ error: e.message }); }
});
router.post('/abort', async (req, res) => {
  if (sess.state === 'idle') return res.json({ ok: true });
  slog('info', sess.state === 'connecting' ? 'Stopping...' : 'Disconnecting...');
  if (sess.ac) sess.ac.abort();
  res.json({ ok: true });
  if (sess.conn) { try { await sess.conn.close(); } catch (_) {} }
});
let whereAsked = 0;
router.get('/status', (req, res) => {
  if (settings.useGps && Date.now() - whereAsked > 5000) { whereAsked = Date.now(); updateWhere().catch(() => {}); }
  const since = +req.query.since || 0;
  res.json({
    running, state: sess.state, gateway: sess.gateway, started: sess.started, result: sess.result, airtime: Math.round(sess.airtime),
    lines: sess.lines.filter((l) => l.at > since), grid: myGrid(), gridFrom: where.lat !== null ? where.from : (settings.grid ? 'set in the panel' : ''), gps: where.gps,
    counts: { inbox: listBox('inbox').length, outbox: listBox('outbox').length, sent: listBox('sent').length },
    gwList: gwListAge()
  });
});
router.get('/radios', async (req, res) => {
  try {
    const prefix = await rcPrefix();
    const radios = await getJson(`${OWN}${prefix}/radios`);
    res.json(radios.filter((r) => r.connected !== false && r.type !== 'rtl-sdr').map((r) => ({ id: r.id, name: r.name, type: r.type })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
router.get('/audio-devices', async (req, res) => { try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); } });
// mail: boxes inbox / outbox / sent
router.get('/mail/:box', (req, res) => { if (!['inbox', 'outbox', 'sent'].includes(req.params.box)) return res.status(404).end(); res.json(listBox(req.params.box)); });
router.get('/mail/:box/:mid', (req, res) => {
  const m = loadJson(boxPath(req.params.box, req.params.mid), null);
  if (!m) return res.status(404).json({ error: 'not found' });
  res.json(Object.assign({}, m, { files: (m.files || []).map((f) => ({ name: f.name, size: f.size || Buffer.from(f.data || '', 'base64').length })) }));
});
router.get('/mail/:box/:mid/file/:i', (req, res) => {
  const m = loadJson(boxPath(req.params.box, req.params.mid), null);
  const f = m && (m.files || [])[+req.params.i];
  if (!f) return res.status(404).end();
  res.attachment(f.name).send(Buffer.from(f.data || '', 'base64'));
});
router.delete('/mail/:box/:mid', (req, res) => { fs.unlink(boxPath(req.params.box, req.params.mid), () => res.json({ ok: true })); });
router.post('/outbox', (req, res) => {
  const b = req.body || {};
  const split = (x) => String(x || '').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const to = split(b.to);
  if (!to.length) return res.status(400).json({ error: 'who to?' });
  try { res.json(newOutbox(to, split(b.cc), String(b.subject || '').slice(0, 128), String(b.body || ''))); } catch (e) { res.status(400).json({ error: e.message }); }
});
// Winlink catalog requests: to INQUIRY, subject REQUEST, one item per line (catalog IDs
// or web addresses); "LIST" asks for the whole catalog. Each item comes back as its own message.
router.post('/catalog-request', (req, res) => {
  const items = String((req.body || {}).items || '').split(/[\r\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, 32);
  if (!items.length) return res.status(400).json({ error: 'which items?' });
  try { res.json(newOutbox(['INQUIRY'], [], 'REQUEST', items.join('\n'))); } catch (e) { res.status(400).json({ error: e.message }); }
});
// the catalog, from the newest received message that looks like one: lines that start with an item ID
router.get('/catalog', (req, res) => {
  const inbox = listBox('inbox');
  for (const m of inbox) {
    const full = loadJson(boxPath('inbox', m.mid), null);
    if (!full) continue;
    const text = (full.body || '') + '\n' + (full.files || []).filter((f) => /\.(txt|csv)$/i.test(f.name)).map((f) => Buffer.from(f.data || '', 'base64').toString('latin1')).join('\n');
    const items = [];
    let cat = '';
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const mm = /^([A-Z0-9][A-Z0-9_.\-\/]{2,40})[\s,;:|]+(.{3,})$/.exec(t);
      if (mm && /[_.]/.test(mm[1])) items.push({ id: mm[1], description: mm[2].replace(/^[-:|,\s]+/, '').trim(), category: cat });
      else if (/^[A-Z][A-Z0-9 _\/&-]{2,40}$/.test(t)) cat = t;
    }
    if (items.length >= 20) return res.json({ from: m.mid, subject: m.subject, at: m.at, items });
  }
  res.json({ from: null, items: [] });
});
// weather by Saildocs (query@saildocs.com): a point forecast, or a web page as text
router.post('/weather-request', async (req, res) => {
  const b = req.body || {};
  await updateWhere().catch(() => {});
  const lat = b.lat !== undefined && b.lat !== '' ? +b.lat : where.lat, lon = b.lon !== undefined && b.lon !== '' ? +b.lon : where.lon;
  let body, subject;
  if (b.kind === 'spot') {
    if (lat === null || isNaN(lat)) return res.status(400).json({ error: 'needs a location (GPS, or type latitude / longitude)' });
    const p = (v, pos, neg) => Math.abs(v).toFixed(1) + (v >= 0 ? pos : neg);
    const days = Math.max(1, Math.min(10, +b.days || 5));
    body = `send spot:${p(lat, 'N', 'S')},${p(lon, 'E', 'W')}|${days},6`;
    subject = 'Point forecast';
  } else if (b.kind === 'nws') {
    if (lat === null || isNaN(lat)) return res.status(400).json({ error: 'needs a location (GPS, or type latitude / longitude)' });
    body = `send https://forecast.weather.gov/MapClick.php?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&unit=0&lg=english&FcstType=text&TextType=1`;
    subject = 'NWS forecast';
  } else if (b.kind === 'url') {
    if (!/^https?:\/\/\S+$/i.test(String(b.url || ''))) return res.status(400).json({ error: 'a web address, http(s)://...' });
    body = 'send ' + b.url; subject = 'Web page';
  } else return res.status(400).json({ error: 'kind: spot, nws or url' });
  try { res.json(newOutbox(['query@saildocs.com'], [], subject, body)); } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
module.exports._test = { grid };
