// APRS information-field parser (APRS Protocol Reference 1.0.1 + 1.1/1.2
// addenda): positions (uncompressed, compressed, Mic-E, raw NMEA), objects,
// items, messages/acks/bulletins, status, weather, telemetry, third-party.
//
// parse({ src, dest, path, info }) -> packet object; also parseTnc2(line).
// Unknown or malformed data never throws - it comes back as type 'other'
// with whatever could be read.
'use strict';

function tnc2Split(line) {
  const m = /^([^>\s]+)>([^,:\s]+)((?:,[^,:\s]+)*):([\s\S]*)$/.exec(line);
  if (!m) return null;
  return { src: m[1], dest: m[2], path: m[3] ? m[3].slice(1).split(',') : [], info: m[4] };
}

const num = (s) => { const v = Number(s); return Number.isFinite(v) ? v : undefined; };

// "DDMM.mmN" with possible ambiguity spaces
function parseLat(s) {
  if (!/^[0-9 ]{4}[.][0-9 ]{2}[NnSs]$/.test(s)) return undefined;
  const t = s.replace(/ /g, '0');
  const deg = parseInt(t.slice(0, 2), 10), min = parseFloat(t.slice(2, 7));
  if (deg > 90 || min >= 60) return undefined;
  const v = deg + min / 60;
  return /[Ss]/.test(s[7]) ? -v : v;
}
function parseLon(s) {
  if (!/^[0-9 ]{5}[.][0-9 ]{2}[EeWw]$/.test(s)) return undefined;
  const t = s.replace(/ /g, '0');
  const deg = parseInt(t.slice(0, 3), 10), min = parseFloat(t.slice(3, 8));
  if (deg > 180 || min >= 60) return undefined;
  const v = deg + min / 60;
  return /[Ww]/.test(s[8]) ? -v : v;
}

const b91 = (s) => { let v = 0; for (const c of s) v = v * 91 + (c.charCodeAt(0) - 33); return v; };

// Comment extensions shared by most position formats.
function parseComment(p, c) {
  if (c == null) return;
  let m;
  // course/speed "ccc/sss" right after the symbol
  if ((m = /^(\d{3})\/(\d{3})/.exec(c)) && p.symCode !== '_') {
    const crs = parseInt(m[1], 10), spd = parseInt(m[2], 10);
    if (crs >= 1 && crs <= 360) p.course = crs % 360;
    p.speedKnots = spd;
    c = c.slice(7);
  } else if ((m = /^PHG(\d)(\d)(\d)(\d)/.exec(c))) {
    p.phg = { powerW: Math.pow(parseInt(m[1], 10), 2), heightFt: 10 * Math.pow(2, parseInt(m[2], 10)), gainDb: parseInt(m[3], 10), dir: parseInt(m[4], 10) * 45 };
    c = c.slice(7);
  } else if ((m = /^RNG(\d{4})/.exec(c))) {
    p.rangeMi = parseInt(m[1], 10);
    c = c.slice(7);
  }
  if ((m = /\/A=(-?\d{5,6})/.exec(c))) {
    p.altitudeFt = parseInt(m[1], 10);
    c = c.replace(m[0], '');
  }
  p.comment = c.replace(/[\r\n]+$/, '').trim() || undefined;
}

// Weather data that follows a '_' symbol (or a positionless '_' report).
function parseWeather(p, s) {
  const w = {};
  let m;
  if ((m = /^(\d{3}|\.{3}|\s{3})\/(\d{3}|\.{3}|\s{3})/.exec(s))) {
    w.windDir = num(m[1]); w.windMph = num(m[2]);
    s = s.slice(7);
  } else if ((m = /^c(\d{3}|\.{3}|\s{3})s(\d{3}|\.{3}|\s{3})/.exec(s))) {
    w.windDir = num(m[1]); w.windMph = num(m[2]);
    s = s.slice(8);
  }
  const fields = { g: 'gustMph', t: 'tempF', r: 'rain1hIn', p: 'rain24hIn', P: 'rainMidnightIn', h: 'humidity', b: 'pressureMb', L: 'luminosity', l: 'luminosity', s: 'snow24hIn' };
  const re = /([gtrpPhbLls])(-?\d{1,5}|\.{2,5}|\s{2,5})/y;
  let used = 0;
  for (;;) {
    re.lastIndex = used;
    const f = re.exec(s);
    if (!f) break;
    const k = fields[f[1]];
    let v = num(f[2]);
    if (v !== undefined) {
      if (f[1] === 'r' || f[1] === 'p' || f[1] === 'P') v = v / 100;
      if (f[1] === 'b') v = v / 10;
      if (f[1] === 'h') v = v === 0 ? 100 : v;
      if (f[1] === 'l') v = v + 1000;
      w[k] = v;
    }
    used = re.lastIndex;
  }
  if (Object.keys(w).length) p.weather = w;
  const rest = s.slice(used).trim();
  p.comment = rest || undefined;
}

// Uncompressed or compressed position at the start of s.
// Returns the remaining string (comment) or null if s isn't a position.
function parsePosition(p, s) {
  if (/^[0-9 ]/.test(s)) {
    if (s.length < 19) return null;
    const lat = parseLat(s.slice(0, 8)), lon = parseLon(s.slice(9, 18));
    if (lat === undefined || lon === undefined) return null;
    p.lat = lat; p.lon = lon; p.symTable = s[8]; p.symCode = s[18];
    p.ambiguity = (s.slice(0, 7).match(/ /g) || []).length || undefined;
    return s.slice(19);
  }
  // compressed: T YYYY XXXX $ cs T
  if (s.length >= 13 && /^[\/\\A-Za-j]$/.test(s[0])) {
    const y = s.slice(1, 5), x = s.slice(5, 9);
    if (!/^[!-{]{4}$/.test(y) || !/^[!-{]{4}$/.test(x)) return null;
    let table = s[0];
    if (/[a-j]/.test(table)) table = String.fromCharCode(table.charCodeAt(0) - 49); // overlay digit 0-9
    p.lat = 90 - b91(y) / 380926;
    p.lon = -180 + b91(x) / 190463;
    p.symTable = table; p.symCode = s[9];
    p.compressed = true;
    const c = s[10], sp = s[11], t = s[12];
    if (c !== ' ') {
      const tb = t.charCodeAt(0) - 33;
      if ((tb & 0x18) === 0x10) p.altitudeFt = Math.round(Math.pow(1.002, (c.charCodeAt(0) - 33) * 91 + (sp.charCodeAt(0) - 33)));
      else if (c >= '!' && c <= 'z') { p.course = ((c.charCodeAt(0) - 33) * 4) % 360; p.speedKnots = Math.round(Math.pow(1.08, sp.charCodeAt(0) - 33) - 1); }
      else if (c === '{') p.rangeMi = Math.round(2 * Math.pow(1.08, sp.charCodeAt(0) - 33));
    }
    return s.slice(13);
  }
  return null;
}

const MICE_MSG = ['Emergency', 'Priority', 'Special', 'Committed', 'Returning', 'In Service', 'En Route', 'Off Duty'];

function parseMicE(p, dest, info) {
  const d = dest.split('-')[0];
  if (d.length < 6 || info.length < 9) return false;
  const digits = [];
  let msgBits = 0, custom = false;
  for (let i = 0; i < 6; i++) {
    const ch = d[i];
    let v;
    if (ch >= '0' && ch <= '9') v = ch.charCodeAt(0) - 48;
    else if (ch >= 'A' && ch <= 'J') { v = ch.charCodeAt(0) - 65; if (i < 3) { msgBits |= 4 >> i; custom = true; } }
    else if (ch >= 'P' && ch <= 'Y') { v = ch.charCodeAt(0) - 80; if (i < 3) msgBits |= 4 >> i; }
    else if (ch === 'K' || ch === 'L' || ch === 'Z') { v = 0; if (i < 3 && ch !== 'L') { msgBits |= 4 >> i; if (ch === 'K') custom = true; } }
    else return false;
    digits.push(v);
  }
  const north = d[3] >= 'P' && d[3] <= 'Z';
  const lonOffset = d[4] >= 'P' && d[4] <= 'Z' ? 100 : 0;
  const west = d[5] >= 'P' && d[5] <= 'Z';
  let lat = digits[0] * 10 + digits[1] + (digits[2] * 10 + digits[3] + (digits[4] * 10 + digits[5]) / 100) / 60;
  if (!north) lat = -lat;

  const c = (i) => info.charCodeAt(i) - 28;
  let lonDeg = c(1) + lonOffset;
  if (lonDeg >= 180 && lonDeg <= 189) lonDeg -= 80;
  else if (lonDeg >= 190 && lonDeg <= 199) lonDeg -= 190;
  let lonMin = c(2);
  if (lonMin >= 60) lonMin -= 60;
  let lon = lonDeg + (lonMin + c(3) / 100) / 60;
  if (west) lon = -lon;
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return false;

  let speed = c(4) * 10 + Math.floor(c(5) / 10);
  if (speed >= 800) speed -= 800;
  let course = (c(5) % 10) * 100 + c(6);
  if (course >= 400) course -= 400;

  p.lat = lat; p.lon = lon;
  p.symCode = info[7]; p.symTable = info[8];
  if (speed > 0) p.speedKnots = speed;
  if (course > 0 && course <= 360) p.course = course % 360;
  p.micE = { message: custom ? `Custom ${7 - msgBits}` : MICE_MSG[msgBits] };

  let rest = info.slice(9).replace(/[\r\n]+$/, '');
  // optional radio-type prefix byte, then base-91 altitude "xxx}"
  const pre = rest[0];
  if (pre === '>' || pre === ']' || pre === '`' || pre === "'") rest = rest.slice(1);
  const am = /^(.{3})\}/.exec(rest);
  if (am && /^[!-{]{3}$/.test(am[1])) { p.altitudeFt = Math.round((b91(am[1]) - 10000) * 3.28084); rest = rest.slice(4); }
  // The sending radio's model code at the end of the comment (e.g. "_0" =
  // Yaesu FT3D) - taken out of the comment and kept as p.device.
  const vx8 = /_ $/.test(rest);
  let body = rest.replace(/\s+$/, '');
  let device;
  if (MICE_DEVICES[body.slice(-2)]) { device = MICE_DEVICES[body.slice(-2)]; body = body.slice(0, -2); }
  else if (vx8 && body.endsWith('_')) { device = 'Yaesu VX-8'; body = body.slice(0, -1); }
  else if (pre === '>' || pre === ']') {
    const kw = MICE_LEGACY[pre], last = body.slice(-1);
    if (kw[last]) { device = kw[last]; body = body.slice(0, -1); } else device = kw[''];
  }
  if (device) p.device = device;
  p.comment = body.trim() || undefined;
  return true;
}

// Mic-E radio/software identification from the comment, per the APRS device
// ID registry (github.com/aprsorg/aprs-deviceid tocalls.yaml, "mice" and
// "micelegacy" sections).
const MICE_DEVICES = {
  '_"': 'Yaesu FTM-350', '_#': 'Yaesu VX-8G', '_$': 'Yaesu FT1D', '_(': 'Yaesu FT2D', '_0': 'Yaesu FT3D',
  '_3': 'Yaesu FT5D', '_1': 'Yaesu FTM-300D', '_2': 'Yaesu FTM-200D', '_4': 'Yaesu FTM-500D', '_5': 'Yaesu FTM-510D',
  '_6': 'Yaesu FTX-1', '_7': 'Yaesu FTM-310D', '_)': 'Yaesu FTM-100D', '_%': 'Yaesu FTM-400DR',
  '(5': 'Anytone D578UV', '(8': 'Anytone D878UV', '|3': 'Byonics TinyTrak3', '|4': 'Byonics TinyTrak4',
  '^A': 'APRS Connect', '^L': 'ESP32 LoRa Tracker LVGL-UI', '^v': 'HinzTec anyfrog', '*v': 'KissOZ Tracker',
  '*9': 'NOR AVRT9', ':2': 'SQ8L VP-Tracker', ' X': 'SainSonic AP510', '[1': 'APRSdroid'
};
const MICE_LEGACY = {
  '>': { '': 'Kenwood TH-D7', '=': 'Kenwood TH-D72', '^': 'Kenwood TH-D74', '&': 'Kenwood TH-D75' },
  ']': { '': 'Kenwood TM-D700', '=': 'Kenwood TM-D710', '&': 'Kenwood TM-D750' }
};

function parseNmea(p, info) {
  const f = info.split(',');
  const ll = (v, h, degLen) => {
    if (!v || !h) return undefined;
    const deg = parseInt(v.slice(0, degLen), 10), min = parseFloat(v.slice(degLen));
    if (!Number.isFinite(deg) || !Number.isFinite(min)) return undefined;
    const x = deg + min / 60;
    return /[SW]/.test(h) ? -x : x;
  };
  if (/^\$GPRMC|^\$GNRMC/.test(info) && f.length >= 9) {
    if (f[2] !== 'A') return false;
    p.lat = ll(f[3], f[4], 2); p.lon = ll(f[5], f[6], 3);
    p.speedKnots = num(f[7]); const crs = num(f[8]); if (crs !== undefined) p.course = crs;
  } else if (/^\$GPGGA|^\$GNGGA/.test(info) && f.length >= 10) {
    p.lat = ll(f[2], f[3], 2); p.lon = ll(f[4], f[5], 3);
    const altM = num(f[9]); if (altM !== undefined) p.altitudeFt = Math.round(altM * 3.28084);
  } else if (/^\$GPGLL/.test(info) && f.length >= 5) {
    p.lat = ll(f[1], f[2], 2); p.lon = ll(f[3], f[4], 3);
  } else return false;
  if (p.lat === undefined || p.lon === undefined) return false;
  p.symTable = '/'; p.symCode = '/'; // raw NMEA carries no symbol; "/" (red dot) is the spec's no-symbol choice
  return true;
}

function parse(pk) {
  const p = { src: pk.src, dest: pk.dest, path: pk.path || [], raw: pk.info, type: 'other' };
  const info = String(pk.info || '').replace(/[\r\n]+$/, '');
  const t = info[0];
  let rest;
  try {
    switch (t) {
      case '!': case '=': case '/': case '@': {
        let s = info.slice(1);
        p.messaging = t === '=' || t === '@';
        if (t === '/' || t === '@') { p.timestamp = s.slice(0, 7); s = s.slice(7); }
        if (t === '!' && s[0] === '!') { p.type = 'weather'; parseWeather(p, s.slice(1)); break; } // Ultimeter "!!"
        rest = parsePosition(p, s);
        if (rest === null) break;
        p.type = 'position';
        if (p.symCode === '_') { p.type = 'weather'; parseWeather(p, rest); } else parseComment(p, rest);
        break;
      }
      case '`': case "'": case '\x1c': case '\x1d':
        if (parseMicE(p, pk.dest, info)) p.type = 'position';
        break;
      case ';': {
        if (info.length < 18) break;
        p.objectName = info.slice(1, 10).trim();
        p.alive = info[10] === '*';
        p.timestamp = info.slice(11, 18);
        rest = parsePosition(p, info.slice(18));
        if (rest === null) break;
        p.type = 'object';
        if (p.symCode === '_') parseWeather(p, rest); else parseComment(p, rest);
        break;
      }
      case ')': {
        const m = /^\)([^!_]{3,9})([!_])/.exec(info);
        if (!m) break;
        p.objectName = m[1].trim();
        p.alive = m[2] === '!';
        rest = parsePosition(p, info.slice(m[0].length));
        if (rest === null) break;
        p.type = 'item';
        parseComment(p, rest);
        break;
      }
      case ':': {
        if (info.length < 11 || info[10] !== ':') break;
        const to = info.slice(1, 10).trim();
        let text = info.slice(11);
        p.type = 'message';
        const msg = { to, text };
        let m;
        if ((m = /^ack([A-Za-z0-9}]{1,5})\s*$/.exec(text))) { msg.ack = m[1].replace(/}.*$/, ''); msg.text = ''; }
        else if ((m = /^rej([A-Za-z0-9}]{1,5})\s*$/.exec(text))) { msg.rej = m[1].replace(/}.*$/, ''); msg.text = ''; }
        else if ((m = /\{([A-Za-z0-9]{1,5})(?:\}([A-Za-z0-9]{0,5}))?\s*$/.exec(text))) {
          msg.id = m[1];
          if (m[2]) msg.replyAck = m[2];
          msg.text = text.slice(0, m.index);
        }
        if (/^BLN/.test(to)) msg.bulletin = true;
        if (/^(PARM|UNIT|EQNS|BITS)\./.test(text)) { p.type = 'telemetry-def'; }
        p.message = msg;
        break;
      }
      case '>':
        p.type = 'status';
        p.status = info.slice(1).replace(/^\d{6}z/, '').trim();
        break;
      case '_':
        p.type = 'weather';
        p.timestamp = info.slice(1, 9);
        parseWeather(p, info.slice(9));
        break;
      case '$':
        if (parseNmea(p, info)) p.type = 'position';
        break;
      case 'T':
        if (info.startsWith('T#')) { p.type = 'telemetry'; p.telemetry = info.slice(2); }
        break;
      case '}': {
        const inner = tnc2Split(info.slice(1));
        if (inner) {
          const q = parse(inner);
          q.thirdParty = { via: p.src, path: p.path };
          return q;
        }
        break;
      }
      case '<': p.type = 'capabilities'; break;
      case '?': p.type = 'query'; break;
      default: {
        // The spec lets a '!' position sit up to 40 characters into the info field.
        const k = info.indexOf('!');
        if (k > 0 && k <= 40) {
          rest = parsePosition(p, info.slice(k + 1));
          if (rest !== null) { p.type = 'position'; parseComment(p, rest); p.comment = (info.slice(0, k) + ' ' + (p.comment || '')).trim(); }
        }
      }
    }
  } catch (_) { /* malformed - keep whatever was read */ }
  if (p.lat !== undefined && !(Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180)) { delete p.lat; delete p.lon; }
  return p;
}

function parseTnc2(line) {
  const s = tnc2Split(line);
  return s ? parse(s) : null;
}

// APRS-IS login passcode: a public hash of the callsign (no SSID). Not a
// secret - every APRS-IS client computes it the same way.
function passcode(call) {
  const c = String(call || '').split('-')[0].toUpperCase();
  let h = 0x73e2;
  for (let i = 0; i < c.length; i += 2) {
    h ^= c.charCodeAt(i) << 8;
    if (i + 1 < c.length) h ^= c.charCodeAt(i + 1);
  }
  return h & 0x7fff;
}

module.exports = { parse, parseTnc2, tnc2Split, passcode };
