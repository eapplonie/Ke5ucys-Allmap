// Weather Radio Alerts module - the digital SAME alerts NOAA Weather Radio
// sends ahead of every warning, watch and test, decoded here (no outside
// programs): event, counties, start time and how long it lasts, sender.
//   SDR: all seven NWR channels (162.400 - 162.550 MHz) at once
//   any receiver / transceiver: its audio on a sound card, one channel,
//   tuned by CAT through Radio Control when it has CAT (else by hand)
// Radios come from Radio Control; one another module is using is busy.
// Only active while the module is running in the Module Manager.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');
const audio = require('./lib/audio');
const dsp = require('./lib/dsp');
const rtltcp = require('./lib/rtltcp');
const { SameDecoder, HEADER_RE } = require('./lib/same');
const { NwrSdr, CHANNELS } = require('./lib/nfm');
const { ORIGINATORS, EVENTS, PARTS } = require('./lib/events');
const COUNTY_DATA = require('./lib/counties.json');

const ID = 'nwrAlerts';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const ALERTS_PATH = path.join(DATA_DIR, 'alerts.json');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const SDR_TYPES = new Set(['rtl-sdr']);
const isSdr = (r) => SDR_TYPES.has(r.type);
const log = (type, msg) => moduleslog.log(ID, type, msg);

const DEFAULTS = {
  enabled: false, radioId: '', audioIn: '', catTune: true,
  channelMHz: 162.55,            // radio with sound card: the one channel it listens to
  sdrChannels: 'all',            // SDR: 'all' or one frequency in MHz
  useGps: true, lat: null, lon: null,
  myCounties: [],                // extra county codes (SSCCC) to treat as "my area"
  keepDays: 30,
  ui: { beep: true, map: true }   // panel: sound for my area, alerts on the map
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }
let alerts = loadJson(ALERTS_PATH, []);
let alertsDirty = false;
setInterval(() => { if (alertsDirty) { alertsDirty = false; fs.writeFile(ALERTS_PATH, JSON.stringify(alerts), () => {}); } }, 5000);
setInterval(() => { const cut = Date.now() - settings.keepDays * 86400000; const n = alerts.length; alerts = alerts.filter((a) => a.received >= cut); if (alerts.length !== n) alertsDirty = true; }, 3600000);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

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
function hasSet(cc, cmd) { return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']); }
// tunes a radio with CAT through Radio Control: frequency, then FM if it can
async function catTune(radio, prefix, hz) {
  const profiles = await getJson(`${OWN}${prefix}/catProfiles`);
  const prof = profiles.find((p) => p.id === radio.catProfile);
  const cc = prof && prof.catCommands;
  if (!cc || !hasSet(cc, 'setFrequency')) return false;   // no CAT (e.g. FTM-400): tuned by hand
  const cat = (command, value) => getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/cat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value })
  });
  await cat('setFrequency', hz);
  if (hasSet(cc, 'setMode') && cc.modeValues) {
    const fm = ['FM', 'NFM', 'FM-N'].find((m) => cc.modeValues[m] !== undefined);
    if (fm) await cat('setMode', fm);
  }
  return true;
}

// ---------------------------------------------------------------- where "my area" is
const obsState = { obs: null, from: '', county: null };
function nearestCounty(lat, lon) {
  let best = null, bd = Infinity;
  for (const [code, c] of Object.entries(COUNTY_DATA.counties)) {
    const dy = c[2] - lat, dx = (c[3] - lon) * Math.cos(lat * Math.PI / 180), d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = code; }
  }
  return best;
}
async function updateObserver() {
  const s = settings;
  obsState.obs = null; obsState.from = '';
  if (s.useGps) {
    try {
      const prefix = await moduleRunning('gps');
      if (prefix) {
        const st = await getJson(`${OWN}${prefix}/status`);
        if (st.hasFix && typeof st.lat === 'number') { obsState.obs = { lat: st.lat, lon: st.lon }; obsState.from = 'GPS'; }
        else {
          const lk = await getJson(`${OWN}${prefix}/last-known`);
          if (typeof lk.lat === 'number') { obsState.obs = { lat: lk.lat, lon: lk.lon }; obsState.from = 'GPS (last known)'; }
        }
      }
    } catch (_) {}
  }
  if (!obsState.obs && typeof s.lat === 'number' && typeof s.lon === 'number') { obsState.obs = { lat: s.lat, lon: s.lon }; obsState.from = 'set in the panel'; }
  obsState.county = obsState.obs ? nearestCounty(obsState.obs.lat, obsState.obs.lon) : null;
}
setInterval(() => { if (running) updateObserver().catch(() => {}); }, 30000);
function myCodes() { const s = new Set(settings.myCounties || []); if (obsState.county) s.add(obsState.county); return s; }
function isMine(a) {
  const mine = myCodes();
  if (!mine.size) return false;
  return a.locations.some((l) => l.code === '000000' || mine.has(l.ssccc) || (l.county === '000' && Array.from(mine).some((m) => m.slice(0, 2) === l.state)));
}

// ---------------------------------------------------------------- headers -> alerts
function parseHeader(h, now) {
  const m = HEADER_RE.exec(h);
  if (!m) return null;
  const [, org, ev, locs, tttt, jjjhhmm, sender] = m;
  const locations = locs.split('-').map((p) => {
    const part = +p[0], state = p.slice(1, 3), county = p.slice(3, 6), ssccc = p.slice(1);
    const c = COUNTY_DATA.counties[ssccc];
    const stateName = COUNTY_DATA.states[state] || (state === '00' ? 'all states' : 'state ' + state);
    return {
      code: p, part, partName: PARTS[part] || '', state, county, ssccc,
      name: county === '000' ? (state === '00' ? 'Everywhere' : 'All of ' + stateName) : c ? c[0] + ', ' + c[1] : 'county ' + ssccc,
      lat: c ? c[2] : null, lon: c ? c[3] : null
    };
  });
  // issue time: day of the year + UTC hh:mm (the year it's nearest to now)
  const day = +jjjhhmm.slice(0, 3), hh = +jjjhhmm.slice(3, 5), mm = +jjjhhmm.slice(5, 7);
  const d0 = new Date(now);
  let issued = null;
  for (const y of [d0.getUTCFullYear(), d0.getUTCFullYear() - 1, d0.getUTCFullYear() + 1]) {
    const t = Date.UTC(y, 0, 1) + (day - 1) * 86400000 + hh * 3600000 + mm * 60000;
    if (issued === null || Math.abs(t - now) < Math.abs(issued - now)) issued = t;
  }
  const purgeMin = +tttt.slice(0, 2) * 60 + +tttt.slice(2, 4);
  const e = EVENTS[ev];
  return {
    header: m[0], org, orgName: ORIGINATORS[org] || org, event: ev, eventName: e ? e[0] : 'Event ' + ev, kind: e ? e[1] : 'other',
    locations, issued, purgeMin, expires: issued + purgeMin * 60000, sender: sender.trim()
  };
}
const status = { tone: null, lastHeard: null, eomAt: 0 };
function gotHeader(h, copies, agree, mhz) {
  const now = Date.now();
  const p = parseHeader(h, now);
  if (!p) return;
  // the same alert again (repeated, or on another channel): one entry
  const same = alerts.find((a) => a.header === p.header && now - a.received < 30 * 60000);
  if (same) {
    if (!same.channels.includes(mhz)) same.channels.push(mhz);
    same.copies = Math.max(same.copies, agree); same.lastHeard = now; alertsDirty = true;
    return;
  }
  const a = Object.assign({ id: newId(), received: now, lastHeard: now, channels: [mhz], copies: agree, ofCopies: copies }, p);
  a.mine = isMine(a);
  alerts.push(a);
  alertsDirty = true;
  status.lastHeard = { at: now, mhz, event: a.eventName };
  log('config', `${a.eventName} - ${a.locations.map((l) => l.name).join('; ')} (${a.sender}, ${mhz} MHz)`);
}

// ---------------------------------------------------------------- receiver
const rx = { state: 'off', msg: '', radioName: '', input: '', conn: null, cap: null, sdr: null, decs: [], retry: null, level: 0, channels: [] };
function rxStatus(state, msg) { rx.state = state; rx.msg = msg; }
function stop() {
  if (rx.retry) { clearTimeout(rx.retry); rx.retry = null; }
  if (rx.conn) { rx.conn.close(); rx.conn = null; }
  if (rx.cap) { rx.cap.stop(); rx.cap = null; }
  rx.sdr = null; rx.decs = []; rx.channels = [];
  status.tone = null;
  rxStatus('off', '');
}
function retry(ms) { if (rx.retry) clearTimeout(rx.retry); rx.retry = setTimeout(() => { rx.retry = null; start(); }, ms); }
function decoderFor(mhz, rate) {
  return new SameDecoder(rate, {
    onHeader: (h, copies, agree) => gotHeader(h, copies, agree, mhz),
    onEom: () => { status.eomAt = Date.now(); },
    onTone: (on) => { status.tone = on ? { mhz, since: Date.now() } : null; }
  });
}
async function start() {
  stop();
  const s = settings;
  if (!running || !s.enabled) return;
  if (!s.radioId) return rxStatus('setup', 'Pick a radio');
  let rc;
  try { rc = await rcRadios(); } catch (e) { rxStatus('waiting', e.message); return retry(10000); }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) return rxStatus('setup', 'That radio is no longer in Radio Control - pick another');
  rx.radioName = radio.name;
  if (isSdr(radio)) {
    if (!radio.connected || !radio.port) { rxStatus('waiting', `${radio.name} is not connected in Radio Control`); return retry(10000); }
    rx.input = 'sdr';
    const chans = s.sdrChannels === 'all' ? CHANNELS : [Math.round(+s.sdrChannels * 1e6)].filter((f) => CHANNELS.includes(f));
    rx.channels = (chans.length ? chans : CHANNELS).map((f) => f / 1e6);
    rx.decs = rx.channels.map((mhz) => decoderFor(mhz, 25600));
    rx.sdr = new NwrSdr({ channels: rx.channels.map((m) => Math.round(m * 1e6)), onAudio: (i, a) => { if (rx.decs[i]) rx.decs[i].process(a); } });
    rxStatus('starting', `Opening ${radio.name}`);
    rx.conn = rtltcp.open({ port: radio.port, freqHz: rx.sdr.tuneHz, rateHz: rx.sdr.rate }, {
      onFlowing: () => rxStatus('running', ''),
      onData: (u8) => { if (rx.sdr) rx.sdr.process(u8); },
      onBusy: () => { rx.conn = null; rxStatus('busy', `${radio.name} is in use by another module or program - free it there or pick another radio`); retry(15000); },
      onDead: (why) => { rx.conn = null; rxStatus('waiting', `${radio.name}: ${why}`); retry(10000); }
    });
    return;
  }
  // a receiver / transceiver: its audio on a sound card, one channel
  rx.input = 'audio';
  if (!s.audioIn) return rxStatus('setup', 'Pick the sound card the radio\'s audio comes in on');
  rx.channels = [s.channelMHz];
  if ((radio.type === 'serial' || radio.type === 'digirig') && s.catTune) {
    if (!radio.connected) { rxStatus('waiting', `${radio.name} is not connected in Radio Control`); return retry(10000); }
    try { await catTune(radio, rc.prefix, Math.round(s.channelMHz * 1e6)); } catch (e) {
      if (/not connected/i.test(e.message)) { rxStatus('waiting', `Waiting for Radio Control to open ${radio.name}`); return retry(5000); }
      rxStatus('error', `Tuning ${radio.name}: ${e.message}`); return retry(30000);
    }
  }
  const dec = decoderFor(s.channelMHz, 24000);
  rx.decs = [dec];
  const dec2 = new dsp.Decimator(2);
  rx.cap = audio.capture(s.audioIn, 48000, (buf) => {
    const a = dec2.process(dsp.pcm16ToFloat(buf));
    dec.process(a);
  }, (err) => { rx.cap = null; rxStatus('error', `Sound card: ${err}`); retry(10000); });
  rxStatus('running', '');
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
    if (now) { await updateObserver().catch(() => {}); start(); log('config', 'Started'); }
    else { stop(); log('config', 'Stopped - radio released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
process.on('exit', () => { if (rx.conn) rx.conn.close(); if (rx.cap) rx.cap.stop(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(Object.assign({}, settings, { channels: CHANNELS.map((f) => f / 1e6) })));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const before = JSON.stringify([settings.enabled, settings.radioId, settings.audioIn, settings.catTune, settings.channelMHz, settings.sdrChannels]);
  if (b.enabled !== undefined) settings.enabled = !!b.enabled;
  if (b.radioId !== undefined) settings.radioId = String(b.radioId);
  if (b.audioIn !== undefined) settings.audioIn = String(b.audioIn);
  if (b.catTune !== undefined) settings.catTune = !!b.catTune;
  if (b.channelMHz !== undefined && CHANNELS.includes(Math.round(+b.channelMHz * 1e6))) settings.channelMHz = +b.channelMHz;
  if (b.sdrChannels !== undefined) settings.sdrChannels = b.sdrChannels === 'all' || !CHANNELS.includes(Math.round(+b.sdrChannels * 1e6)) ? 'all' : +b.sdrChannels;
  if (b.useGps !== undefined) settings.useGps = !!b.useGps;
  if (b.lat !== undefined) settings.lat = b.lat === null || b.lat === '' ? null : Math.max(-90, Math.min(90, +b.lat));
  if (b.lon !== undefined) settings.lon = b.lon === null || b.lon === '' ? null : Math.max(-180, Math.min(180, +b.lon));
  if (Array.isArray(b.myCounties)) settings.myCounties = b.myCounties.map(String).filter((c) => /^\d{5}$/.test(c)).slice(0, 50);
  if (b.keepDays !== undefined) settings.keepDays = Math.max(1, Math.min(365, +b.keepDays || 30));
  if (b.ui && typeof b.ui === 'object') settings.ui = { beep: b.ui.beep !== undefined ? !!b.ui.beep : (settings.ui || {}).beep !== false, map: b.ui.map !== undefined ? !!b.ui.map : (settings.ui || {}).map !== false };
  saveSettings();
  if (JSON.stringify([settings.enabled, settings.radioId, settings.audioIn, settings.catTune, settings.channelMHz, settings.sdrChannels]) !== before) start();
  updateObserver().then(() => { for (const a of alerts) a.mine = isMine(a); }).catch(() => {});
  res.json(Object.assign({}, settings, { channels: CHANNELS.map((f) => f / 1e6) }));
});
router.get('/status', (req, res) => {
  const now = Date.now();
  res.json({
    running, enabled: settings.enabled, state: rx.state, msg: rx.msg, radio: rx.radioName, input: rx.input, channels: rx.channels,
    levels: rx.sdr ? rx.sdr.levels() : null, audioLevel: rx.decs[0] && rx.input === 'audio' ? Math.round(rx.decs[0].level * 100) : null,
    tone: status.tone, lastHeard: status.lastHeard,
    myCounty: obsState.county ? { code: obsState.county, name: COUNTY_DATA.counties[obsState.county][0] + ', ' + COUNTY_DATA.counties[obsState.county][1], from: obsState.from } : null,
    myCounties: (settings.myCounties || []).map((c) => ({ code: c, name: COUNTY_DATA.counties[c] ? COUNTY_DATA.counties[c][0] + ', ' + COUNTY_DATA.counties[c][1] : c })),
    active: alerts.filter((a) => a.expires > now && a.kind !== 'test').length
  });
});
router.get('/radios', async (req, res) => {
  try {
    const { radios } = await rcRadios();
    res.json(radios.filter((r) => isSdr(r) || ['serial', 'digirig', 'soundcard'].includes(r.type))
      .map((r) => ({ id: r.id, name: r.name, type: r.type, sdr: isSdr(r), connected: r.connected !== false })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
router.get('/audio-devices', async (req, res) => {
  try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); }
});
// alerts, newest first: ?active=1 only those still in effect (tests left out)
router.get('/alerts', (req, res) => {
  const now = Date.now();
  let list = alerts.slice().reverse();
  if (req.query.active) list = list.filter((a) => a.expires > now && a.kind !== 'test');
  res.json(list.map((a) => Object.assign({}, a, { active: a.expires > now })));
});
router.delete('/alerts/:id', (req, res) => {
  const i = alerts.findIndex((a) => a.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  alerts.splice(i, 1); alertsDirty = true;
  res.json({ ok: true });
});
// county lookup for the "my counties" picker: ?q=name or code, ?state=CO
router.get('/counties', (req, res) => {
  const q = String(req.query.q || '').toLowerCase(), st = String(req.query.state || '').toUpperCase();
  const out = [];
  for (const [code, c] of Object.entries(COUNTY_DATA.counties)) {
    if (st && c[1] !== st) continue;
    if (q && !(c[0].toLowerCase().includes(q) || code.startsWith(q))) continue;
    out.push({ code, name: c[0] + ', ' + c[1] });
    if (out.length >= 50) break;
  }
  res.json(out);
});

module.exports = router;
module.exports._test = { gotHeader, parseHeader, alerts: () => alerts };
