'use strict';
// JS8 message coding - a port of JS8Call's varicode.cpp, jsc.cpp and
// decodedtext.cpp (JS8Call is GPL-3.0, (C) 2018 Jordan Sherer KN4CRD and
// contributors). Turns text into 12-character frames (and back) exactly the
// way JS8Call does, so we interoperate on the air.
//
// Notes on the port:
//  - Qt QMap iterates/looks up keys in sorted (UTF-16 code unit) order, and
//    QMap::key(value) returns the FIRST key in that order with the value; the
//    helpers below reproduce that.
//  - 64-bit values use BigInt.
//  - Bit vectors are plain arrays of 0/1.

const path = require('path');

// ---------------------------------------------------------------- constants
const NALPHABET = 41;
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ+-./?';
const alphabet72 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-+/?.';
const grid_pattern = '(?<grid>[A-X]{2}[0-9]{2}(?:[A-X]{2}(?:[0-9]{2})?)*)+';
const base_callsign_pattern = '(?<callsign>\\b(?<base>([0-9A-Z])?([0-9A-Z])([0-9])([A-Z])?([A-Z])?([A-Z])?)(?<portable>[/][P])?\\b)';
const compound_callsign_pattern = '(?<callsign>(?:[@]?|\\b)(?<extended>[A-Z0-9\\/@][A-Z0-9\\/]{0,2}[\\/]?[A-Z0-9\\/]{0,3}[\\/]?[A-Z0-9\\/]{0,3})\\b)';
const pack_callsign_pattern = '([0-9A-Z ])([0-9A-Z])([0-9])([A-Z ])([A-Z ])([A-Z ])';
const alphanumeric = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ /@';

// Submodes and frame flags (varicode.h)
const Submode = { Normal: 0, Fast: 1, Turbo: 2, Slow: 4, Ultra: 8 };
const TX = { JS8Call: 0, First: 1, Last: 2, Data: 4 };
const Frame = { Unknown: 255, Heartbeat: 0, Compound: 1, CompoundDirected: 2, Directed: 3, Data: 4, DataCompressed: 6 };

const directed_cmds = new Map([
  [' HEARTBEAT', -1], [' HB', -1], [' CQ', -1],
  [' SNR?', 0], ['?', 0],
  [' DIT DIT', 1],
  [' HEARING?', 3],
  [' GRID?', 4],
  ['>', 5],
  [' STATUS?', 6],
  [' STATUS', 7],
  [' HEARING', 8],
  [' MSG', 9],
  [' MSG TO:', 10],
  [' QUERY', 11],
  [' QUERY MSGS', 12], [' QUERY MSGS?', 12],
  [' QUERY CALL', 13],
  [' GRID', 15],
  [' INFO?', 16], [' INFO', 17],
  [' FB', 18], [' HW CPY?', 19], [' SK', 20], [' RR', 21],
  [' QSL?', 22], [' QSL', 23],
  [' CMD', 24],
  [' SNR', 25], [' NO', 26], [' YES', 27], [' 73', 28],
  [' NACK', 2], [' ACK', 14],
  [' HEARTBEAT SNR', 29],
  [' AGN?', 30], ['  ', 31], [' ', 31]
]);
const sortedCmdKeys = [...directed_cmds.keys()].sort();
function cmdKey(value) { // QMap::key(value): first key in sorted order
  for (const k of sortedCmdKeys) if (directed_cmds.get(k) === value) return k;
  return '';
}
const allowed_cmds = new Set([-1, ...Array.from({ length: 32 }, (_, i) => i)]);
const autoreply_cmds = new Set([0, 2, 3, 4, 6, 9, 10, 11, 12, 13, 14, 16, 30]);
const buffered_cmds = new Set([5, 9, 10, 11, 12, 13, 15, 24]);
const snr_cmds = new Set([25, 29]);
const checksum_cmds = new Map([[5, 16], [9, 16], [10, 16], [11, 16], [12, 16], [13, 16], [15, 0], [24, 16]]);

const callsign_pattern = '(?<callsign>[@]?[A-Z0-9/]+)';
const optional_cmd_pattern = '(?<cmd>\\s?(?:AGN[?]|QSL[?]|HW CPY[?]|MSG TO[:]|SNR[?]|INFO[?]|GRID[?]|STATUS[?]|QUERY MSGS[?]|HEARING[?]|(?:(?:STATUS|HEARING|QUERY CALL|QUERY MSGS|QUERY|CMD|MSG|NACK|ACK|73|YES|NO|HEARTBEAT SNR|SNR|QSL|RR|SK|FB|INFO|GRID|DIT DIT)(?=[ ]|$))|[?> ]))?';
const optional_grid_pattern = '(?<grid>\\s?[A-R]{2}[0-9]{2})?';
const optional_num_pattern = '(?<num>(?<=SNR)\\s?[-+]?(?:3[01]|[0-2]?[0-9]))?';

const directed_re = new RegExp('^' + callsign_pattern + optional_cmd_pattern + optional_num_pattern);
const heartbeat_re = /^\s*(?<callsign>[@](?:ALLCALL|HB)\s+)?(?<type>CQ CQ CQ|CQ DX|CQ QRP|CQ CONTEST|CQ FIELD|CQ FD|CQ CQ|CQ|HB|HEARTBEAT(?!\s+SNR))(?:\s(?<grid>[A-R]{2}[0-9]{2}))?\b/;
const compound_re = new RegExp('^\\s*[`]' + callsign_pattern + '(?<extra>' + optional_grid_pattern + optional_cmd_pattern + optional_num_pattern + ')');

const hufftable = new Map([
  [' ', '01'], ['E', '100'], ['T', '1101'], ['A', '0011'], ['O', '11111'], ['I', '11100'], ['N', '10111'],
  ['S', '10100'], ['H', '00011'], ['R', '00000'], ['D', '111011'], ['L', '110011'], ['C', '110001'],
  ['U', '101101'], ['M', '101011'], ['W', '001011'], ['F', '001001'], ['G', '000101'], ['Y', '000011'],
  ['P', '1111011'], ['B', '1111001'], ['.', '1110100'], ['V', '1100101'], ['K', '1100100'], ['-', '1100001'],
  ['+', '1100000'], ['?', '1011001'], ['!', '1011000'], ['"', '1010101'], ['X', '1010100'], ['0', '0010101'],
  ['J', '0010100'], ['1', '0010001'], ['Q', '0010000'], ['2', '0001001'], ['Z', '0001000'], ['3', '0000101'],
  ['5', '0000100'], ['4', '11110101'], ['9', '11110100'], ['8', '11110001'], ['6', '11110000'], ['7', '11101011'],
  ['/', '11101010']
]);
const huffKeysSorted = [...hufftable.keys()].sort();

const nbasecall = 37 * 36 * 10 * 27 * 27 * 27;
const nbasegrid = 180 * 180;
const nusergrid = nbasegrid + 10;
const nmaxgrid = (1 << 15) - 1;

const basecalls = new Map([
  ['<....>', 1], ['@ALLCALL', 2], ['@JS8NET', 3],
  ['@DX/NA', 4], ['@DX/SA', 5], ['@DX/EU', 6], ['@DX/AS', 7], ['@DX/AF', 8], ['@DX/OC', 9], ['@DX/AN', 10],
  ['@REGION/1', 11], ['@REGION/2', 12], ['@REGION/3', 13],
  ['@GROUP/0', 14], ['@GROUP/1', 15], ['@GROUP/2', 16], ['@GROUP/3', 17], ['@GROUP/4', 18],
  ['@GROUP/5', 19], ['@GROUP/6', 20], ['@GROUP/7', 21], ['@GROUP/8', 22], ['@GROUP/9', 23],
  ['@COMMAND', 24], ['@CONTROL', 25], ['@NET', 26], ['@NTS', 27],
  ['@RESERVE/0', 28], ['@RESERVE/1', 29], ['@RESERVE/2', 30], ['@RESERVE/3', 31], ['@RESERVE/4', 32],
  ['@APRSIS', 33], ['@RAGCHEW', 34], ['@JS8', 35], ['@EMCOMM', 36], ['@ARES', 37], ['@MARS', 38],
  ['@AMRRON', 39], ['@RACES', 40], ['@RAYNET', 41], ['@RADAR', 42], ['@SKYWARN', 43], ['@CQ', 44],
  ['@HB', 45], ['@QSO', 46], ['@QSOPARTY', 47], ['@CONTEST', 48], ['@FIELDDAY', 49], ['@SOTA', 50],
  ['@IOTA', 51], ['@POTA', 52], ['@QRP', 53], ['@QRO', 54]
].map(([k, v]) => [k, nbasecall + v]));
const basecallKeysSorted = [...basecalls.keys()].sort();

const cqs = new Map([[0, 'CQ CQ CQ'], [1, 'CQ DX'], [2, 'CQ QRP'], [3, 'CQ CONTEST'], [4, 'CQ FIELD'], [5, 'CQ FD'], [6, 'CQ CQ'], [7, 'CQ']]);
const hbs = new Map([[0, 'HB'], [1, 'HB'], [2, 'HB'], [3, 'HB'], [4, 'HB'], [5, 'HB'], [6, 'HB'], [7, 'HB']]);
function mapKeyOf(map, value, dflt) { for (const [k, v] of [...map.entries()].sort((a, b) => a[0] - b[0])) if (v === value) return k; return dflt; }

const dbm2mw = new Map([[0, 1], [3, 2], [7, 5], [10, 10], [13, 20], [17, 50], [20, 100], [23, 200], [27, 500], [30, 1000],
  [33, 2000], [37, 5000], [40, 10000], [43, 20000], [47, 50000], [50, 100000], [53, 200000], [57, 500000], [60, 1000000]]);
function mwattsToDbm(mw) {
  const vals = [...dbm2mw.values()].sort((a, b) => a - b);
  for (const v of vals) { if (v < mw) continue; for (const [k, x] of dbm2mw) if (x === v) return k; }
  return 0;
}
function dbmTomwatts(dbm) {
  if (dbm2mw.has(dbm)) return dbm2mw.get(dbm);
  const keys = [...dbm2mw.keys()].sort((a, b) => a - b);
  for (const k of keys) if (k >= dbm) return dbm2mw.get(k);
  return dbm2mw.get(keys[keys.length - 1]);
}

// ---------------------------------------------------------------- small helpers
const lstrip = (s) => s.replace(/^\s+/, '');
const rstrip = (s) => s.replace(/\s+$/, '');
const at = (s, i) => (i < s.length ? s[i] : '\0');
const mid = (s, pos, n) => (n === undefined ? s.slice(pos) : s.slice(pos, pos + n));

function escape(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    out += code < 0x80 ? ch : '\\U' + code.toString(16).padStart(4, '0');
  }
  return out;
}
function unescape(text) {
  return text.replace(/(?:[uU][+]|\\[uU])([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function cqString(n) { return cqs.has(n) ? cqs.get(n) : ''; }
function hbString(n) { return hbs.has(n) ? hbs.get(n) : ''; }
function startsWithCQ(t) { for (const v of cqs.values()) if (t.startsWith(v)) return true; return false; }
function startsWithHB(t) { for (const v of hbs.values()) if (t.startsWith(v)) return true; return false; }
function formatSNR(snr) {
  if (snr < -60 || snr > 60) return '';
  const a = Math.abs(snr);
  return (snr >= 0 ? '+' : '-') + String(a).padStart(2, '0');
}

// CRCs (CRCpp definitions)
function crc16kermit(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc & 0xffff;
}
function crc32bzip2(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let i = 0; i < 8; i++) crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
    crc >>>= 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const local8 = (s) => Buffer.from(s, 'latin1');
function checksum16(input) {
  let c = pack16bits(crc16kermit(local8(input)));
  if (c.length < 3) c += ' '.repeat(3 - c.length);
  return c;
}
function checksum16Valid(checksum, input) { return pack16bits(crc16kermit(local8(input))) === checksum; }
function checksum32(input) {
  let c = pack32bits(crc32bzip2(local8(input)));
  if (c.length < 6) c += ' '.repeat(6 - c.length);
  return c;
}
function checksum32Valid(checksum, input) { return pack32bits(crc32bzip2(local8(input))) === checksum; }

function parseCallsigns(input) {
  const out = [];
  const re = new RegExp(compound_callsign_pattern, 'g');
  const gre = new RegExp(grid_pattern);
  let m;
  while ((m = re.exec(input))) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    const callsign = (m.groups.callsign || '').trim();
    if (!isValidCallsign(callsign)) continue;
    if (gre.test(callsign)) continue;
    out.push(callsign);
  }
  return out;
}
function parseGrids(input) {
  const out = [];
  const re = new RegExp(grid_pattern, 'g');
  let m;
  while ((m = re.exec(input))) {
    const g = m.groups.grid;
    if (g === 'RR73') continue;
    out.push(g);
  }
  return out;
}

// ---------------------------------------------------------------- bits
const strToBits = (s) => [...s].map((c) => (c === '1' ? 1 : 0));
const bitsToStr = (b) => b.map((x) => (x ? '1' : '0')).join('');
function intToBits(value, expected = 0) {
  let v = BigInt(value);
  const bits = [];
  while (v > 0n) { bits.unshift(Number(v & 1n)); v >>= 1n; }
  while (expected && bits.length < expected) bits.unshift(0);
  return bits;
}
function bitsToInt(bits, start = 0, n = bits.length - start) {
  let v = 0n;
  for (let i = 0; i < n; i++) v = (v << 1n) + BigInt(bits[start + i] ? 1 : 0);
  return v;
}

function huffEncode(text) {
  const keys = [...hufftable.keys()].sort((a, b) => (b.length - a.length) || (a < b ? 1 : a > b ? -1 : 0));
  const out = [];
  let i = 0;
  while (i < text.length) {
    let found = false;
    for (const ch of keys) {
      if (text.startsWith(ch, i)) { out.push([ch.length, strToBits(hufftable.get(ch))]); i += ch.length; found = true; break; }
    }
    if (!found) i++;
  }
  return out;
}
function huffDecode(bitvec) {
  let text = '';
  let bits = bitsToStr(bitvec);
  while (bits.length > 0) {
    let found = false;
    for (const key of huffKeysSorted) {
      const code = hufftable.get(key);
      if (bits.startsWith(code)) { text += key; bits = bits.slice(code.length); found = true; }
    }
    if (!found) break;
  }
  return text;
}
const huffValidChars = new Set(hufftable.keys());

// ---------------------------------------------------------------- base-41 / 72 packing
function unpack16bits(v) {
  const a = alphabet.indexOf(at(v, 0)), b = alphabet.indexOf(at(v, 1)), c = alphabet.indexOf(at(v, 2));
  const u = NALPHABET * NALPHABET * a + NALPHABET * b + c;
  if (u > 65535) return 0;
  return u & 0xffff;
}
function pack16bits(packed) {
  packed &= 0xffff;
  let tmp = Math.floor(packed / (NALPHABET * NALPHABET));
  let out = alphabet[tmp];
  tmp = Math.floor((packed - tmp * NALPHABET * NALPHABET) / NALPHABET);
  out += alphabet[tmp];
  out += alphabet[packed % NALPHABET];
  return out;
}
function unpack32bits(v) { return ((unpack16bits(v.slice(0, 3)) << 16) | unpack16bits(v.slice(-3))) >>> 0; }
function pack32bits(p) { return pack16bits((p >>> 16) & 0xffff) + pack16bits(p & 0xffff); }

function unpack72bits(text) {
  let value = 0n;
  for (let i = 0; i < 10; i++) value |= BigInt(alphabet72.indexOf(text[i])) << BigInt(58 - 6 * i);
  const remHigh = alphabet72.indexOf(text[10]);
  value |= BigInt(remHigh >> 2);
  const remLow = alphabet72.indexOf(text[11]);
  const rem = (((remHigh & 3) << 6) | remLow) & 0xff;
  return { value: BigInt.asUintN(64, value), rem };
}
function pack72bits(value, rem) {
  let v = BigInt.asUintN(64, BigInt(value));
  const out = new Array(12);
  const remHigh = (Number(v & 0xfn) << 2) | (rem >> 6);
  const remLow = rem & 0x3f;
  v >>= 4n;
  out[11] = alphabet72[remLow];
  out[10] = alphabet72[remHigh];
  for (let i = 0; i < 10; i++) { out[9 - i] = alphabet72[Number(v & 0x3fn)]; v >>= 6n; }
  return out.join('');
}

function packAlphaNumeric50(value) {
  let word = value.replace(/[^A-Z0-9 /@]/g, '');
  if (word.length > 3 && word[3] !== '/') word = word.slice(0, 3) + ' ' + word.slice(3);
  if (word.length > 7 && word[7] !== '/') word = word.slice(0, 7) + ' ' + word.slice(7);
  if (word.length < 11) word += ' '.repeat(11 - word.length);
  const ix = (i) => BigInt(alphanumeric.indexOf(word[i]));
  const B = (n) => BigInt(n);
  return B(38 * 38 * 38 * 2) * B(38 * 38 * 38 * 2) * B(38 * 38) * ix(0)
    + B(38 * 38 * 38 * 2) * B(38 * 38 * 38 * 2) * B(38) * ix(1)
    + B(38 * 38 * 38 * 2) * B(38 * 38 * 38 * 2) * ix(2)
    + B(38 * 38 * 38 * 2) * B(38 * 38 * 38) * B(word[3] === '/' ? 1 : 0)
    + B(38 * 38 * 38 * 2) * B(38 * 38) * ix(4)
    + B(38 * 38 * 38 * 2) * B(38) * ix(5)
    + B(38 * 38 * 38 * 2) * ix(6)
    + B(38 * 38 * 38) * B(word[7] === '/' ? 1 : 0)
    + B(38 * 38) * ix(8)
    + B(38) * ix(9)
    + ix(10);
}
function unpackAlphaNumeric50(packed) {
  let p = BigInt(packed);
  const w = new Array(11);
  const take = (n) => { const t = Number(p % BigInt(n)); p /= BigInt(n); return t; };
  w[10] = alphanumeric[take(38)];
  w[9] = alphanumeric[take(38)];
  w[8] = alphanumeric[take(38)];
  w[7] = take(2) ? '/' : ' ';
  w[6] = alphanumeric[take(38)];
  w[5] = alphanumeric[take(38)];
  w[4] = alphanumeric[take(38)];
  w[3] = take(2) ? '/' : ' ';
  w[2] = alphanumeric[take(38)];
  w[1] = alphanumeric[take(38)];
  w[0] = alphanumeric[take(39)];
  return w.join('').replace(/ /g, '');
}

function packCallsign(value) { // -> { packed, portable }
  let callsign = value.toUpperCase().trim();
  let portable = false;
  if (basecalls.has(callsign)) return { packed: basecalls.get(callsign), portable };
  if (callsign.endsWith('/P')) { callsign = callsign.slice(0, -2); portable = true; }
  if (callsign.startsWith('3DA0')) callsign = '3D0' + callsign.slice(4);
  if (callsign.startsWith('3X') && callsign[2] >= 'A' && callsign[2] <= 'Z') callsign = 'Q' + callsign.slice(2);
  const slen = callsign.length;
  if (slen < 2 || slen > 6) return { packed: 0, portable };
  const perms = [callsign];
  if (slen === 2) perms.push(' ' + callsign + '   ');
  if (slen === 3) { perms.push(' ' + callsign + '  '); perms.push(callsign + '   '); }
  if (slen === 4) { perms.push(' ' + callsign + ' '); perms.push(callsign + '  '); }
  if (slen === 5) { perms.push(' ' + callsign); perms.push(callsign + ' '); }
  let matched = '';
  const re = new RegExp(pack_callsign_pattern);
  for (const p of perms) { const m = re.exec(p); if (m) matched = m[0]; }
  if (!matched || matched.length < 6) return { packed: 0, portable };
  const ix = (i) => alphanumeric.indexOf(matched[i]);
  let packed = ix(0);
  packed = 36 * packed + ix(1);
  packed = 10 * packed + ix(2);
  packed = 27 * packed + ix(3) - 10;
  packed = 27 * packed + ix(4) - 10;
  packed = 27 * packed + ix(5) - 10;
  return { packed: packed >>> 0, portable };
}
function unpackCallsign(value, portable) {
  for (const k of basecallKeysSorted) if (basecalls.get(k) === value) return k;
  const w = new Array(6);
  let v = value;
  w[5] = alphanumeric[v % 27 + 10]; v = Math.floor(v / 27);
  w[4] = alphanumeric[v % 27 + 10]; v = Math.floor(v / 27);
  w[3] = alphanumeric[v % 27 + 10]; v = Math.floor(v / 27);
  w[2] = alphanumeric[v % 10]; v = Math.floor(v / 10);
  w[1] = alphanumeric[v % 36]; v = Math.floor(v / 36);
  w[0] = alphanumeric[v] || '';
  let callsign = w.join('');
  if (callsign.startsWith('3D0')) callsign = '3DA0' + callsign.slice(3);
  if (callsign.startsWith('Q') && callsign[1] >= 'A' && callsign[1] <= 'Z') callsign = '3X' + callsign.slice(1);
  if (portable) callsign = callsign.trim() + '/P';
  return callsign.trim();
}

function deg2grid(dlong, dlat) {
  if (dlong < -180) dlong += 360;
  if (dlong > 180) dlong -= 360;
  const nlong = Math.trunc(60.0 * (180.0 - dlong) / 5);
  let n1 = Math.trunc(nlong / 240), n2 = Math.trunc((nlong - 240 * n1) / 24), n3 = nlong - 240 * n1 - 24 * n2;
  const g = [];
  g[0] = String.fromCharCode(65 + n1); g[2] = String.fromCharCode(48 + n2); g[4] = String.fromCharCode(97 + n3);
  const nlat = Math.trunc(60.0 * (dlat + 90) / 2.5);
  n1 = Math.trunc(nlat / 240); n2 = Math.trunc((nlat - 240 * n1) / 24); n3 = nlat - 240 * n1 - 24 * n2;
  g[1] = String.fromCharCode(65 + n1); g[3] = String.fromCharCode(48 + n2); g[5] = String.fromCharCode(97 + n3);
  return g.join('');
}
function grid2deg(grid) {
  let g = grid;
  if (g.length < 6) g = grid.slice(0, 4) + 'mm';
  g = g.slice(0, 4).toUpperCase() + g.slice(-2).toLowerCase();
  const c = (i) => g.charCodeAt(i);
  const nlong = 180 - 20 * (c(0) - 65);
  const n20d = 2 * (c(2) - 48);
  const xminlong = 5 * (c(4) - 97 + 0.5);
  const dlong = nlong - n20d - xminlong / 60.0;
  const nlat = -90 + 10 * (c(1) - 65) + c(3) - 48;
  const xminlat = 2.5 * (c(5) - 97 + 0.5);
  const dlat = nlat + xminlat / 60.0;
  return { lon: dlong, lat: dlat };
}
function packGrid(value) {
  const grid = String(value).trim();
  if (grid.length < 4) return (1 << 15) - 1;
  const p = grid2deg(grid.slice(0, 4));
  const ilong = Math.trunc(p.lon);
  const ilat = Math.trunc(p.lat + 90);
  return (Math.trunc((ilong + 180) / 2) * 180 + ilat) & 0xffff;
}
function unpackGrid(value) {
  if (value > nbasegrid) return '';
  const dlat = value % 180 - 90;
  const dlong = Math.floor(value / 180) * 2 - 180 + 2;
  return deg2grid(dlong, dlat).slice(0, 4);
}

function packNum(num) { // -> { value, ok }
  if (!num) return { value: 0, ok: false };
  const t = String(num).trim();
  const ok = /^[+-]?\d+$/.test(t);
  const n = ok ? parseInt(t, 10) : 0;
  return { value: Math.max(-30, Math.min(n, 31)) + 30 + 1, ok };
}
function isSNRCommand(cmd) { return directed_cmds.has(cmd) && snr_cmds.has(directed_cmds.get(cmd)); }
function isCommandAllowed(cmd) { return directed_cmds.has(cmd) && allowed_cmds.has(directed_cmds.get(cmd)); }
function isCommandBuffered(cmd) { return directed_cmds.has(cmd) && (cmd.includes(' ') || buffered_cmds.has(directed_cmds.get(cmd))); }
function isCommandChecksumed(cmd) {
  if (!directed_cmds.has(cmd) || !checksum_cmds.has(directed_cmds.get(cmd))) return 0;
  return checksum_cmds.get(directed_cmds.get(cmd));
}
function isCommandAutoreply(cmd) { return directed_cmds.has(cmd) && autoreply_cmds.has(directed_cmds.get(cmd)); }
function packCmd(cmd, num) {
  const cmdStr = cmdKey(cmd);
  if (isSNRCommand(cmdStr)) {
    let value = ((1 << 1) | (cmdStr === ' HEARTBEAT SNR' ? 1 : 0)) << 6;
    value = (value + (num & 0x3f)) & 0xff;
    return { value, packedNum: true };
  }
  return { value: cmd & 0x7f, packedNum: false };
}
function unpackCmd(value) { // -> { cmd, num }
  if (value & 0x80) {
    let cmd = directed_cmds.get(' SNR');
    if (value & 0x40) cmd = directed_cmds.get(' HEARTBEAT SNR');
    return { cmd, num: value & 0x3f };
  }
  return { cmd: value & 0x7f, num: 0 };
}

function isValidCompoundCallsign(callsign) {
  if (callsign.length - (callsign.split('/').length - 1) > 9) return false;
  const idx = callsign.indexOf('/');
  if (idx !== -1) return !basecalls.has(callsign.slice(0, idx));
  if (callsign.startsWith('@')) return true;
  if (callsign.length > 2 && /[0-9][A-Z]|[A-Z][0-9]/.test(callsign)) return true;
  return false;
}
function isValidCallsign(callsign, out) {
  if (basecalls.has(callsign)) { if (out) out.compound = false; return true; }
  let m = new RegExp(base_callsign_pattern).exec(callsign);
  if (m && m[0].length === callsign.length) {
    if (out) out.compound = false;
    return callsign.length > 2 && /[0-9][A-Z]|[A-Z][0-9]/.test(callsign);
  }
  m = new RegExp('^' + compound_callsign_pattern).exec(callsign);
  if (m && m[0].length === callsign.length) {
    const ok = isValidCompoundCallsign(m[0]);
    if (out) out.compound = ok;
    return ok;
  }
  if (out) out.compound = false;
  return false;
}
function isCompoundCallsign(callsign) {
  if (basecalls.has(callsign) && !callsign.startsWith('@')) return false;
  let m = new RegExp(base_callsign_pattern).exec(callsign);
  if (m && m[0].length === callsign.length) return false;
  m = new RegExp('^' + compound_callsign_pattern).exec(callsign);
  if (!m || m[0].length !== callsign.length) return false;
  return isValidCompoundCallsign(m[0]);
}
function isGroupAllowed(group) { return !['@APRSIS', '@JS8NET'].includes(group); }

// ---------------------------------------------------------------- frame packing
function packCompoundFrame(callsign, type, num, bits3) {
  if (type === Frame.Data || type === Frame.Directed) return '';
  const packedCall = packAlphaNumeric50(callsign);
  if (packedCall === 0n) return '';
  const packed11 = (num & (((1 << 11) - 1) << 5)) >> 5;
  const packed5 = num & 0x1f;
  const packed8 = ((packed5 << 3) | bits3) & 0xff;
  const bits = [...intToBits(type, 3), ...intToBits(packedCall, 50), ...intToBits(packed11, 11)];
  return pack72bits(bitsToInt(bits), packed8);
}
function unpackCompoundFrame(text) { // -> { parts, type, num, bits3 } or null
  if (text.length < 12 || text.includes(' ')) return null;
  const { value, rem } = unpack72bits(text);
  const bits = intToBits(value, 64);
  const packed5 = rem >> 3, packed3 = rem & 7;
  const flag = Number(bitsToInt(bits, 0, 3));
  if (flag === Frame.Data || flag === Frame.Directed) return null;
  const callsign = unpackAlphaNumeric50(bitsToInt(bits, 3, 50));
  const packed11 = Number(bitsToInt(bits, 53, 11));
  const num = ((packed11 << 5) | packed5) & 0xffff;
  return { parts: [callsign, ''], type: flag, num, bits3: packed3 };
}

function packHeartbeatMessage(text, callsign) { // -> { frame, n }
  const m = heartbeat_re.exec(text);
  if (!m) return { frame: '', n: 0 };
  const extra = m.groups.grid || '';
  const type = m.groups.type || '';
  const isAlt = type.startsWith('CQ');
  if (!callsign) return { frame: '', n: 0 };
  let packedExtra = nmaxgrid;
  if (extra.length === 4 && new RegExp(grid_pattern).test(extra)) packedExtra = packGrid(extra);
  let cqNumber = mapKeyOf(hbs, type, 0);
  if (isAlt) { packedExtra |= (1 << 15); cqNumber = mapKeyOf(cqs, type, 0); }
  const frame = packCompoundFrame(callsign, Frame.Heartbeat, packedExtra, cqNumber);
  if (!frame) return { frame: '', n: 0 };
  return { frame, n: m[0].length };
}
function unpackHeartbeatMessage(text) {
  const u = unpackCompoundFrame(text);
  if (!u || u.type !== Frame.Heartbeat) return null;
  u.parts.push(unpackGrid(u.num & ((1 << 15) - 1)));
  return { parts: u.parts, type: u.type, isAlt: !!(u.num & (1 << 15)), bits3: u.bits3 };
}

function packCompoundMessage(text) {
  const m = compound_re.exec(text);
  if (!m) return { frame: '', n: 0 };
  const callsign = m.groups.callsign || '';
  const grid = m.groups.grid || '';
  const cmd = m.groups.cmd || '';
  const num = (m.groups.num || '').trim();
  if (!callsign) return { frame: '', n: 0 };
  let type = Frame.Compound;
  let extra = nmaxgrid;
  if (cmd && directed_cmds.has(cmd) && isCommandAllowed(cmd)) {
    const inum = packNum(num).value;
    extra = nusergrid + packCmd(directed_cmds.get(cmd), inum).value;
    type = Frame.CompoundDirected;
  } else if (grid) {
    extra = packGrid(grid);
  }
  const frame = packCompoundFrame(callsign, type, extra, 0);
  return { frame, n: m[0].length };
}
function unpackCompoundMessage(text) {
  const u = unpackCompoundFrame(text);
  if (!u || (u.type !== Frame.Compound && u.type !== Frame.CompoundDirected)) return null;
  const extra = u.num;
  if (extra <= nbasegrid) {
    u.parts.push(' ' + unpackGrid(extra));
  } else if (nusergrid <= extra && extra < nmaxgrid) {
    const { cmd, num } = unpackCmd(extra - nusergrid);
    const cmdStr = cmdKey(cmd);
    u.parts.push(cmdStr);
    if (isSNRCommand(cmdStr)) u.parts.push(formatSNR(num - 31));
  }
  return { parts: u.parts, type: u.type, bits3: u.bits3 };
}

function packDirectedMessage(text, mycall) { // -> { frame, n, to, toCompound, cmd, num }
  const fail = { frame: '', n: 0, to: '', toCompound: false, cmd: '', num: '' };
  const m = directed_re.exec(text);
  if (!m) return fail;
  let from = mycall;
  if (isCompoundCallsign(from)) from = '<....>';
  let to = m.groups.callsign || '';
  const cmd = m.groups.cmd || '';
  const num = m.groups.num || '';
  if (!cmd) return fail;
  const info = {};
  const valid = to !== mycall && isValidCallsign(to, info);
  if (!valid) return fail;
  const res = { frame: '', n: 0, to, toCompound: !!info.compound, cmd: '', num: '' };
  if (info.compound) to = '<....>';
  if (!isCommandAllowed(cmd) && !isCommandAllowed(cmd.trim())) return fail;
  const pn = packNum(num.trim());
  if (pn.ok) res.num = num;
  const pf = packCallsign(from), pt = packCallsign(to);
  if (pf.packed === 0 || pt.packed === 0) return fail;
  let cmdOut = '', packedCmd = 0;
  if (directed_cmds.has(cmd)) { cmdOut = cmd; packedCmd = directed_cmds.get(cmd); }
  if (directed_cmds.has(cmd.trim())) { cmdOut = cmd.trim(); packedCmd = directed_cmds.get(cmdOut); }
  const extra = (((pf.portable ? 1 : 0) << 7) + ((pt.portable ? 1 : 0) << 6) + pn.value) & 0xff;
  const bits = [...intToBits(Frame.Directed, 3), ...intToBits(pf.packed, 28), ...intToBits(pt.packed, 28), ...intToBits(((packedCmd % 32) + 32) % 32, 5)];
  res.cmd = cmdOut;
  res.n = m[0].length;
  res.frame = pack72bits(bitsToInt(bits), extra);
  return res;
}
function unpackDirectedMessage(text) {
  if (text.length < 12 || text.includes(' ')) return null;
  const { value, rem } = unpack72bits(text);
  let extra = rem;
  const bits = intToBits(value, 64);
  const flag = Number(bitsToInt(bits, 0, 3));
  if (flag !== Frame.Directed) return null;
  const packedFrom = Number(bitsToInt(bits, 3, 28));
  const packedTo = Number(bitsToInt(bits, 31, 28));
  const packedCmd = Number(bitsToInt(bits, 59, 5));
  const portFrom = ((extra >> 7) & 1) === 1;
  const portTo = ((extra >> 6) & 1) === 1;
  extra %= 64;
  const parts = [unpackCallsign(packedFrom, portFrom), unpackCallsign(packedTo, portTo), cmdKey(packedCmd % 32)];
  if (extra !== 0) parts.push(isSNRCommand(parts[2]) ? formatSNR(extra - 31) : String(extra - 31));
  return { parts, type: flag };
}

// ---------------------------------------------------------------- JSC (dense word coding)
let JSC = null;
function jsc() {
  if (JSC) return JSC;
  const d = require(path.join(__dirname, 'jsc-data.json'));
  const size = (i) => (d.mapSize[i] !== undefined ? d.mapSize[i] : d.map[i].length);
  const listRow = (i) => (d.listOver[i] ? { str: d.listOver[i][0], size: d.listOver[i][1], index: d.listOver[i][2] } : { str: d.map[d.list[i]], size: size(d.list[i]), index: d.list[i] });
  JSC = { d, size, listRow, total: d.map.length, cache: new Map() };
  return JSC;
}
function jscLookup(w) { // -> { index, ok }
  const J = jsc();
  if (J.cache.has(w)) return { index: J.cache.get(w), ok: true };
  const b = w;
  let index = 0, count = 0, found = false;
  for (const [pstr, psize, pidx] of J.d.prefix) {
    if (b[0] !== pstr[0]) continue;
    if (psize === 1) { const r = J.listRow(pidx).index; J.cache.set(w, r); return { index: r, ok: true }; }
    index = pidx; count = psize; found = true; break;
  }
  if (!found) return { index: 0, ok: false };
  for (let i = index; i < index + count; i++) {
    const row = J.listRow(i);
    if (strncmpEq(b, row.str, row.size)) {
      J.cache.set(w, row.index);
      return { index: row.index, ok: true };
    }
  }
  return { index: 0, ok: false };
}
function strncmpEq(a, b, n) { // strncmp(a, b, n) == 0 on NUL-terminated strings
  for (let i = 0; i < n; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    if (ca !== cb) return false;
    if (ca === 0) return true;
  }
  return true;
}
function jscCodeword(index, separate, bytesize, s, c) {
  const out = [];
  const v = ((index % s) << 1) + (separate ? 1 : 0);
  out.unshift(intToBits(v, bytesize + 1));
  let x = Math.floor(index / s);
  while (x > 0) { x -= 1; out.unshift(intToBits((x % c) + s, bytesize)); x = Math.floor(x / c); }
  return out.flat();
}
function jscCompress(text) {
  const J = jsc();
  const out = [];
  const b = 4, s = 7, c = 16 - s;
  const words = text.split(' ');
  for (let i = 0, len = words.length; i < len; i++) {
    let w = words[i];
    const isLastWord = i === len - 1;
    let isSpace = false;
    if (w === '' && !isLastWord) { w = ' '; isSpace = true; }
    while (w.length) {
      const { index, ok } = jscLookup(w);
      if (!ok) break;
      w = w.slice(J.size(index));
      const isLast = w.length === 0;
      const appendSpace = isLast && !isSpace && !isLastWord;
      out.push([jscCodeword(index, appendSpace, b, s, c), J.size(index) + (appendSpace ? 1 : 0)]);
    }
  }
  return out;
}
function jscDecompress(bitvec) {
  const J = jsc();
  const s = 7, c = 9;
  const base = [0, s];
  for (let k = 2; k < 8; k++) base[k] = base[k - 1] + s * Math.pow(c, k - 1);
  const out = [];
  const bytes = [], seps = [];
  let i = 0;
  const count = bitvec.length;
  while (i < count) {
    if (i + 4 > count) break;
    const byte = Number(bitsToInt(bitvec, i, 4));
    bytes.push(byte);
    i += 4;
    if (byte < s) {
      if (count - i > 0 && bitvec[i]) seps.push(bytes.length - 1);
      i += 1;
    }
  }
  let start = 0;
  while (start < bytes.length) {
    let k = 0, j = 0;
    while (start + k < bytes.length && bytes[start + k] >= s) { j = j * c + (bytes[start + k] - s); k++; }
    if (j >= J.total) break;
    if (start + k >= bytes.length) break;
    j = j * s + bytes[start + k] + base[k];
    if (j >= J.total) break;
    out.push(J.d.map[j]);
    if (seps.length && seps[0] === start + k) { out.push(' '); seps.shift(); }
    start += k + 1;
  }
  return out.join('');
}

function packHuffMessage(input, prefix) {
  const frameSize = 72;
  const bits = [...prefix];
  let i = 0;
  for (const ch of input) if (!huffValidChars.has(ch.toUpperCase())) return { frame: '', n: 0 };
  for (const [n, cb] of huffEncode(input)) {
    if (bits.length + cb.length < frameSize) { bits.push(...cb); i += n; continue; }
    break;
  }
  const pad = frameSize - bits.length;
  for (let k = 0; k < pad; k++) bits.push(k === 0 ? 0 : 1);
  return { frame: pack72bits(bitsToInt(bits, 0, 64), Number(bitsToInt(bits, 64, 8))), n: i };
}
function packCompressedMessage(input, prefix) {
  const frameSize = 72;
  const bits = [...prefix];
  let i = 0;
  for (const [cb, chars] of jscCompress(input)) {
    if (bits.length + cb.length < frameSize) { bits.push(...cb); i += chars; continue; }
    break;
  }
  const pad = frameSize - bits.length;
  for (let k = 0; k < pad; k++) bits.push(k === 0 ? 0 : 1);
  return { frame: pack72bits(bitsToInt(bits, 0, 64), Number(bitsToInt(bits, 64, 8))), n: i };
}
function packDataMessage(input) {
  const h = packHuffMessage(input, [1, 0]);
  const c = packCompressedMessage(input, [1, 1]);
  return h.n > c.n ? h : c;
}
function unpackDataMessage(text) {
  if (text.length < 12 || text.includes(' ')) return '';
  const { value, rem } = unpack72bits(text);
  let bits = [...intToBits(value, 64), ...intToBits(rem, 8)];
  if (!bits[0]) return '';
  bits = bits.slice(1);
  const compressed = bits[0];
  const n = bits.lastIndexOf(0);
  bits = n < 0 ? bits.slice(1) : bits.slice(1, 1 + Math.max(0, n - 1)); // QVector::mid(1, n-1)
  return compressed ? jscDecompress(bits) : huffDecode(bits);
}
function packFastDataMessage(input) { return packCompressedMessage(input, []); }
function unpackFastDataMessage(text) {
  if (text.length < 12 || text.includes(' ')) return '';
  const { value, rem } = unpack72bits(text);
  let bits = [...intToBits(value, 64), ...intToBits(rem, 8)];
  const n = bits.lastIndexOf(0);
  if (n >= 0) bits = bits.slice(0, n); // QVector::mid(0, n)
  return jscDecompress(bits);
}

// ---------------------------------------------------------------- message -> frames (TX)
// Returns [[frame, bits], ...] for one message, like Varicode::buildMessageFrames.
function buildMessageFrames(mycall, mygrid, selectedCall, text, forceIdentify, forceData, submode, info) {
  const mycallCompound = isCompoundCallsign(mycall);
  const all = [];
  for (let line of [text]) {
    const frames = [];
    let hasDirected = false, hasData = false;
    if (forceData) { forceIdentify = false; hasData = true; }
    if (line.startsWith(mycall + ':') || line.startsWith(mycall + ' ')) line = lstrip(line.slice(mycall.length + 1));
    if (selectedCall && !line.startsWith(selectedCall) && !line.startsWith('`') && !forceData) {
      const startsBase = line.startsWith('@ALLCALL') || startsWithCQ(line) || startsWithHB(line);
      const calls = parseCallsigns(line);
      const startsStd = calls.length > 0 && line.startsWith(calls[0]) && calls[0].length > 3;
      if (!(startsBase || startsStd)) line = selectedCall + (line.startsWith(' ') ? '' : ' ') + line;
    }
    let guard = 0;
    while (line.length > 0 && guard++ < 1000) {
      let frame = '';
      let useBcn = false, useCmp = false, useDir = false, useDat = false;
      const bcn = packHeartbeatMessage(line, mycall);
      const cmp = packCompoundMessage(line);
      const dir = packDirectedMessage(line, mycall);
      const isLikelyData = frames.length === 0 && !selectedCall && !dir.to && bcn.n === 0 && cmp.n === 0;
      if (forceIdentify && isLikelyData && !line.includes(mycall)) line = `${mycall}: ${line}`;
      let dat, fastData;
      if (submode === Submode.Normal) { dat = packDataMessage(line); fastData = false; } else { dat = packFastDataMessage(line); fastData = true; }
      if (!hasDirected && !hasData && bcn.n > 0) { useBcn = true; hasDirected = false; frame = bcn.frame; }
      else if (!hasDirected && !hasData && cmp.n > 0) { useCmp = true; hasDirected = false; frame = cmp.frame; }
      else if (!hasDirected && !hasData && dir.n > 0) { useDir = true; hasDirected = true; frame = dir.frame; }
      else if (dat.n > 0) { useDat = true; hasData = true; frame = dat.frame; }
      if (useBcn) { frames.push([frame, TX.JS8Call]); line = line.slice(bcn.n); }
      if (useCmp) { frames.push([frame, TX.JS8Call]); line = line.slice(cmp.n); }
      if (useDir) {
        let standard = true;
        if (mycallCompound || dir.toCompound) {
          const de = packCompoundMessage('`' + mycall + ' ' + mygrid);
          if (de.frame) frames.push([de.frame, TX.JS8Call]);
          const dc = packCompoundMessage('`' + dir.to + dir.cmd + dir.num);
          if (dc.frame) frames.push([dc.frame, TX.JS8Call]);
          standard = false;
        }
        if (standard) frames.push([frame, TX.JS8Call]);
        line = line.slice(dir.n);
        if (isCommandBuffered(dir.cmd) && line.length) {
          line = lstrip(line);
          const cs = isCommandChecksumed(dir.cmd);
          if (cs === 32) line = line + ' ' + checksum32(line);
          else if (cs === 16) line = line + ' ' + checksum16(line);
        }
        if (info) { info.dirCmd = dir.cmd; info.dirTo = dir.to; info.dirNum = dir.num; }
      }
      if (useDat) { frames.push([frame, fastData ? TX.Data : TX.JS8Call]); line = line.slice(dat.n); }
      if (!useBcn && !useCmp && !useDir && !useDat) break; // nothing could be packed
    }
    if (frames.length) { frames[0][1] |= TX.First; frames[frames.length - 1][1] |= TX.Last; }
    all.push(...frames);
  }
  return all;
}

// ---------------------------------------------------------------- frame -> text (RX), DecodedText
function buildCompound(parts) { return parts.slice(0, 2).filter((x) => x !== '').join('/'); }
// frame: 12 chars; bits: the 3-bit frame type from the decoder; submode 0/1/2/4/8
function decodeFrame(frame, bits, submode) {
  const r = { frame, bits, submode, frameType: Frame.Unknown, message: frame, isAlt: false, isHeartbeat: false,
    extra: '', compound: '', directed: [], isFirst: (bits & TX.First) === TX.First, isLast: (bits & TX.Last) === TX.Last };
  const m = frame.trim();
  if (m.length < 12 || m.includes(' ')) return r;
  const isData = (bits & TX.Data) === TX.Data;
  // tryUnpackFastData
  if (isData) {
    const data = unpackFastDataMessage(m);
    if (data) { r.message = data; r.frameType = Frame.Data; return r; }
  } else {
    const data = unpackDataMessage(m);
    if (data) { r.message = data; r.frameType = Frame.Data; return r; }
  }
  if (!isData) {
    const hb = unpackHeartbeatMessage(m);
    if (hb && hb.parts.length >= 2) {
      r.frameType = hb.type; r.isHeartbeat = true; r.isAlt = hb.isAlt;
      r.extra = hb.parts[2] || '';
      r.compound = buildCompound(hb.parts);
      r.message = r.compound + ': ';
      if (hb.isAlt) r.message += '@ALLCALL ' + cqString(hb.bits3);
      else { const s = hbString(hb.bits3); r.message += '@HB ' + (s === 'HB' ? 'HEARTBEAT' : s); }
      r.message += ' ' + r.extra + ' ';
      return r;
    }
  }
  const cm = unpackCompoundMessage(m);
  if (cm && cm.parts.length >= 2 && !isData) {
    r.frameType = cm.type;
    r.extra = cm.parts.slice(2).join(' ');
    r.compound = buildCompound(cm.parts);
    if (cm.type === Frame.Compound) r.message = r.compound + ': ';
    else if (cm.type === Frame.CompoundDirected) {
      r.message = r.compound + r.extra + ' ';
      r.directed = ['<....>', r.compound, ...cm.parts.slice(2)];
    }
    return r;
  }
  if (!isData) {
    const d = unpackDirectedMessage(m);
    if (d && d.parts.length) {
      if (d.parts.length === 3 || d.parts.length === 4) r.message = d.parts[0] + ': ' + d.parts[1] + d.parts.slice(2).join(' ') + ' ';
      else r.message = d.parts.join('');
      r.directed = d.parts;
      r.frameType = d.type;
      return r;
    }
  }
  return r;
}

module.exports = {
  Submode, TX, Frame, directed_cmds, cmdKey, basecalls, cqs, hbs,
  escape, unescape, lstrip, rstrip, cqString, hbString, startsWithCQ, startsWithHB, formatSNR,
  checksum16, checksum16Valid, checksum32, checksum32Valid, parseCallsigns, parseGrids,
  huffEncode, huffDecode, intToBits, bitsToInt, pack16bits, unpack16bits, pack32bits, unpack32bits,
  pack72bits, unpack72bits, packAlphaNumeric50, unpackAlphaNumeric50, packCallsign, unpackCallsign,
  deg2grid, grid2deg, packGrid, unpackGrid, packNum, packCmd, unpackCmd,
  isSNRCommand, isCommandAllowed, isCommandBuffered, isCommandChecksumed, isCommandAutoreply,
  isValidCallsign, isCompoundCallsign, isGroupAllowed,
  packHeartbeatMessage, unpackHeartbeatMessage, packCompoundMessage, unpackCompoundMessage,
  packCompoundFrame, unpackCompoundFrame, packDirectedMessage, unpackDirectedMessage,
  packDataMessage, unpackDataMessage, packFastDataMessage, unpackFastDataMessage,
  jscCompress, jscDecompress, buildMessageFrames, decodeFrame, mwattsToDbm, dbmTomwatts,
  grid_pattern, compound_callsign_pattern, base_callsign_pattern
};
