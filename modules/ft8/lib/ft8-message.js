'use strict';
// FT8 77-bit message packing / unpacking - a port of ft8_lib's message.c and
// text.c (MIT License, Copyright (c) 2018 Karlis Goba; non-standard call code
// originally by KD8CEC), following the WSJT-X 77-bit protocol (K1JT et al.).
//
// Message types handled (i3.n3):
//   0.0 free text (13 chars)        0.5 telemetry (18 hex digits)
//   0.1 DXpedition (decode only)    1 / 2 standard (/R, /P)   4 non-standard calls
// Others (field day, RTTY roundup, EU VHF contest) are reported as
// "[unsupported i3.n3]" rather than guessed.
//
// Callsign hashes (<...>) are resolved through a Hashes table that remembers
// every callsign decoded or sent (22/12/10-bit FT8 hashes).

const MAX22 = 4194304, NTOKENS = 2063592, MAXGRID4 = 32400;

// ---------------------------------------------------------------- character tables (text.c)
const T = { FULL: 0, ALPHANUM_SPACE_SLASH: 1, ALPHANUM_SPACE: 2, LETTERS_SPACE: 3, ALPHANUM: 4, NUMERIC: 5 };
function charn(c, table) {
  if (table !== T.ALPHANUM && table !== T.NUMERIC) { if (c === 0) return ' '; c -= 1; }
  if (table !== T.LETTERS_SPACE) { if (c < 10) return String.fromCharCode(48 + c); c -= 10; }
  if (table !== T.NUMERIC) { if (c < 26) return String.fromCharCode(65 + c); c -= 26; }
  if (table === T.FULL) { if (c < 5) return '+-./?'[c]; }
  else if (table === T.ALPHANUM_SPACE_SLASH) { if (c === 0) return '/'; }
  return '_';
}
function nchar(ch, table) {
  let n = 0;
  if (table !== T.ALPHANUM && table !== T.NUMERIC) { if (ch === ' ') return n; n += 1; }
  if (table !== T.LETTERS_SPACE) { if (ch >= '0' && ch <= '9') return n + ch.charCodeAt(0) - 48; n += 10; }
  if (table !== T.NUMERIC) { if (ch >= 'A' && ch <= 'Z') return n + ch.charCodeAt(0) - 65; n += 26; }
  if (table === T.FULL) { const i = '+-./?'.indexOf(ch); if (i >= 0 && ch) return n + i; }
  else if (table === T.ALPHANUM_SPACE_SLASH) { if (ch === '/') return n; }
  return -1;
}
const isDigit = (c) => c >= '0' && c <= '9';
// a plain (unbracketed) word is only taken as a callsign if it looks like one
const looksLikeCall = (c) => /^[A-Z0-9/]{3,11}$/.test(c) && /[0-9]/.test(c) && /[A-Z]/.test(c);
const isLetter = (c) => c >= 'A' && c <= 'Z';

// ---------------------------------------------------------------- callsign hashes
class Hashes {
  constructor() { this.map = new Map(); } // n22 -> callsign
  static n22(callsign) {
    let n58 = 0n, i = 0;
    for (; i < callsign.length && i < 11; i++) {
      const j = nchar(callsign[i], T.ALPHANUM_SPACE_SLASH);
      if (j < 0) return -1;
      n58 = 38n * n58 + BigInt(j);
    }
    for (; i < 11; i++) n58 = 38n * n58;
    const prod = (47055833459n * n58) & 0xFFFFFFFFFFFFFFFFn;
    return Number((prod >> 42n) & 0x3FFFFFn);
  }
  save(callsign) {
    const n = Hashes.n22(callsign);
    if (n < 0) return null;
    this.map.set(n, callsign);
    if (this.map.size > 5000) this.map.delete(this.map.keys().next().value);
    return n;
  }
  lookup(bits, hash) { // bits: 22, 12 or 10
    const shift = 22 - bits;
    for (const [n22, call] of this.map) if ((n22 >> shift) === hash) return call;
    return null;
  }
  toJSON() { return [...this.map]; }
  load(list) { for (const [n, c] of list || []) this.map.set(n, c); }
}
const bracket = (hashes, bits, hash) => { const c = hashes && hashes.lookup(bits, hash); return c ? `<${c}>` : '<...>'; };

// ---------------------------------------------------------------- pack helpers
function packBasecall(call) {
  const length = call.length;
  if (length <= 2) return -1;
  let c6 = '      '.split('');
  if (call.startsWith('3DA0') && length > 4 && length <= 7) { c6 = ('3D0' + call.slice(4)).padEnd(6).split(''); }
  else if (call.startsWith('3X') && isLetter(call[2]) && length <= 7) { c6 = ('Q' + call.slice(2)).padEnd(6).split(''); }
  else if (isDigit(call[2]) && length <= 6) { c6 = call.padEnd(6).split(''); }
  else if (isDigit(call[1]) && length <= 5) { c6 = (' ' + call).padEnd(6).split(''); }
  const i0 = nchar(c6[0], T.ALPHANUM_SPACE), i1 = nchar(c6[1], T.ALPHANUM), i2 = nchar(c6[2], T.NUMERIC);
  const i3 = nchar(c6[3], T.LETTERS_SPACE), i4 = nchar(c6[4], T.LETTERS_SPACE), i5 = nchar(c6[5], T.LETTERS_SPACE);
  if (i0 < 0 || i1 < 0 || i2 < 0 || i3 < 0 || i4 < 0 || i5 < 0) return -1;
  return ((((i0 * 36 + i1) * 10 + i2) * 27 + i3) * 27 + i4) * 27 + i5;
}
function parseCqModifier(s) { // "CQ nnn" or "CQ a[bcd]" -> value, else -1
  let nnum = 0, nlet = 0, m = 0;
  for (let i = 3; i < 8 && i < s.length; i++) {
    const c = s[i];
    if (c === ' ') break;
    if (isDigit(c)) nnum++;
    else if (isLetter(c)) { nlet++; m = 27 * m + (c.charCodeAt(0) - 64); }
    else return -1;
  }
  if (nnum === 3 && nlet === 0) return parseInt(s.slice(3), 10);
  if (nnum === 0 && nlet > 0 && nlet <= 4) return 1000 + m;
  return -1;
}
// -> { n28, ip } or null
function pack28(call, hashes) {
  if (call === 'DE') return { n28: 0, ip: 0 };
  if (call === 'QRZ') return { n28: 1, ip: 0 };
  if (call === 'CQ') return { n28: 2, ip: 0 };
  if (call.startsWith('CQ ') && call.length < 8) {
    const v = parseCqModifier(call);
    return v < 0 ? null : { n28: 3 + v, ip: 0 };
  }
  if (call.startsWith('<') && call.endsWith('>')) { // hashed call
    const inner = call.slice(1, -1);
    const n22 = hashes ? hashes.save(inner) : Hashes.n22(inner);
    return n22 == null || n22 < 0 ? null : { n28: NTOKENS + n22, ip: 0 };
  }
  let ip = 0, base = call;
  if (call.endsWith('/P') || call.endsWith('/R')) { ip = 1; base = call.slice(0, -2); }
  const n = packBasecall(base);
  if (n >= 0) {
    if (Hashes.n22(call) < 0) return null;
    if (hashes) hashes.save(call);
    return { n28: NTOKENS + MAX22 + n, ip };
  }
  if (looksLikeCall(call)) {
    const n22 = hashes ? hashes.save(call) : Hashes.n22(call);
    if (n22 == null || n22 < 0) return null;
    return { n28: NTOKENS + n22, ip: 0 };
  }
  return null;
}
function unpack28(n28, ip, i3, hashes) {
  if (n28 < NTOKENS) {
    if (n28 === 0) return 'DE';
    if (n28 === 1) return 'QRZ';
    if (n28 === 2) return 'CQ';
    if (n28 <= 1002) return 'CQ ' + String(n28 - 3).padStart(3, '0');
    if (n28 <= 532443) {
      let n = n28 - 1003, a = '';
      for (let i = 0; i < 4; i++) { a = charn(n % 27, T.LETTERS_SPACE) + a; n = Math.floor(n / 27); }
      return 'CQ ' + a.trimStart();
    }
    return null;
  }
  n28 -= NTOKENS;
  if (n28 < MAX22) return bracket(hashes, 22, n28);
  let n = n28 - MAX22;
  const c = new Array(6);
  c[5] = charn(n % 27, T.LETTERS_SPACE); n = Math.floor(n / 27);
  c[4] = charn(n % 27, T.LETTERS_SPACE); n = Math.floor(n / 27);
  c[3] = charn(n % 27, T.LETTERS_SPACE); n = Math.floor(n / 27);
  c[2] = charn(n % 10, T.NUMERIC); n = Math.floor(n / 10);
  c[1] = charn(n % 36, T.ALPHANUM); n = Math.floor(n / 36);
  c[0] = charn(n % 37, T.ALPHANUM_SPACE);
  const s = c.join('');
  let result;
  if (s.startsWith('3D0') && s[3] !== ' ') result = '3DA0' + s.slice(3).trim();
  else if (s[0] === 'Q' && isLetter(s[1])) result = '3X' + s.slice(1).trim();
  else result = s.trim();
  if (result.length < 3) return null;
  if (ip) { if (i3 === 1) result += '/R'; else if (i3 === 2) result += '/P'; else return null; }
  if (hashes) hashes.save(result);
  return result;
}
function packGrid(extra, rFlag) { // -> 16-bit value incl. ir in bit 15, or -1
  if (!extra) return MAXGRID4 + 1;
  if (extra === 'RRR') return MAXGRID4 + 2;
  if (extra === 'RR73') return MAXGRID4 + 3;
  if (extra === '73') return MAXGRID4 + 4;
  if (/^[A-R]{2}[0-9]{2}$/.test(extra)) {
    const g = ((extra.charCodeAt(0) - 65) * 18 + (extra.charCodeAt(1) - 65)) * 100 + (extra.charCodeAt(2) - 48) * 10 + (extra.charCodeAt(3) - 48);
    return rFlag ? (g | 0x8000) : g;
  }
  const m = /^(R?)([+-]\d{2})$/.exec(extra);
  if (m && !rFlag) {
    const dd = parseInt(m[2], 10);
    if (dd < -50 || dd > 49) return -1;
    const v = MAXGRID4 + 35 + dd;
    return m[1] ? (v | 0x8000) : v;
  }
  return -1;
}
function unpackGrid(igrid4, ir) {
  if (igrid4 <= MAXGRID4) {
    let n = igrid4;
    const d3 = n % 10; n = Math.floor(n / 10);
    const d2 = n % 10; n = Math.floor(n / 10);
    const l1 = n % 18; n = Math.floor(n / 18);
    const l0 = n % 18;
    const g = String.fromCharCode(65 + l0, 65 + l1) + d2 + d3;
    return { text: (ir ? 'R ' : '') + g, grid: g, report: null, token: ir ? 'R' : null };
  }
  const irpt = igrid4 - MAXGRID4;
  if (irpt === 1) return { text: '', grid: null, report: null, token: null };
  if (irpt === 2) return { text: 'RRR', token: 'RRR' };
  if (irpt === 3) return { text: 'RR73', token: 'RR73' };
  if (irpt === 4) return { text: '73', token: '73' };
  const v = irpt - 35;
  const s = (v < 0 ? '-' : '+') + String(Math.abs(v)).padStart(2, '0');
  return { text: (ir ? 'R' : '') + s, report: v, token: ir ? 'R' : null };
}
function pack58(call) { // -> BigInt or null
  const src = call.replace(/^</, '').replace(/>$/, '');
  if (src.length > 11) return null;
  let r = 0n;
  for (const ch of src) { const j = nchar(ch, T.ALPHANUM_SPACE_SLASH); if (j < 0) return null; r = r * 38n + BigInt(j); }
  return r;
}
function unpack58(n58) {
  let s = '';
  for (let i = 0; i < 11; i++) { s = charn(Number(n58 % 38n), T.ALPHANUM_SPACE_SLASH) + s; n58 /= 38n; }
  return s.trim();
}

// ---------------------------------------------------------------- bit buffer (77 bits MSB-first in 10 bytes)
function setBits(p, start, nbits, value) { // value: Number (<= 32 bits) or BigInt
  let v = BigInt(value);
  for (let i = nbits - 1; i >= 0; i--) {
    const bit = Number(v & 1n); v >>= 1n;
    const pos = start + i;
    if (bit) p[pos >> 3] |= 0x80 >> (pos & 7); else p[pos >> 3] &= ~(0x80 >> (pos & 7));
  }
}
function getBits(p, start, nbits) { // -> BigInt
  let v = 0n;
  for (let i = 0; i < nbits; i++) { const pos = start + i; v = (v << 1n) | BigInt((p[pos >> 3] >> (7 - (pos & 7))) & 1); }
  return v;
}
const gb = (p, s, n) => Number(getBits(p, s, n));

// ---------------------------------------------------------------- encode
// text -> { payload: Uint8Array(10), type, text (normalized) } ; throws on failure
function normalize(text) { return String(text || '').toUpperCase().replace(/\s+/g, ' ').trim(); }
function encodeStd(callTo, callDe, extra, rFlag, hashes) {
  const a = pack28(callTo, hashes), b = pack28(callDe, hashes);
  if (!a || !b) return null;
  let i3 = 1;
  const isP = (c) => c.endsWith('/P'), isR = (c) => c.endsWith('/R');
  if (isP(callTo) || isP(callDe)) { i3 = 2; if (isR(callTo) || isR(callDe)) return null; }
  const icq = callTo === 'CQ' || callTo.startsWith('CQ ');
  const slash = callDe.indexOf('/');
  if (slash >= 2 && icq && !/\/[PR]$/.test(callDe)) return null; // compound call in CQ -> type 4
  if (slash >= 0 && !/\/[PR]$/.test(callDe)) return null;        // other compound calls -> type 4
  if (callTo.indexOf('/') >= 0 && !/\/[PR]$/.test(callTo) && !callTo.startsWith('<')) return null;
  const g = packGrid(extra, rFlag);
  if (g < 0) return null;
  const p = new Uint8Array(10);
  setBits(p, 0, 28, a.n28); setBits(p, 28, 1, a.ip);
  setBits(p, 29, 28, b.n28); setBits(p, 57, 1, b.ip);
  setBits(p, 58, 1, (g >> 15) & 1); setBits(p, 59, 15, g & 0x7fff);
  setBits(p, 74, 3, i3);
  return p;
}
function encodeNonstd(callTo, callDe, extra, hashes) {
  const icq = callTo === 'CQ' || callTo.startsWith('CQ ');
  if (!icq && callTo.length < 3) return null;
  if (callDe.length < 3) return null;
  let iflip = 0, n12 = 0, call58 = callDe;
  if (!icq) {
    // the hashed one is whichever is in <brackets> (default: callTo hashed, callDe in full)
    if (callDe.startsWith('<') && callDe.endsWith('>')) iflip = 1;
    const call12 = (iflip ? callDe : callTo).replace(/^</, '').replace(/>$/, '');
    call58 = iflip ? callTo : callDe;
    if (!looksLikeCall(call12)) return null;
    const n22 = hashes ? hashes.save(call12) : Hashes.n22(call12);
    if (n22 == null || n22 < 0) return null;
    n12 = n22 >> 10;
  }
  if (!looksLikeCall(call58.replace(/^</, '').replace(/>$/, ''))) return null;
  const n58 = pack58(call58);
  if (n58 === null) return null;
  if (hashes) hashes.save(call58.replace(/^</, '').replace(/>$/, ''));
  let nrpt = 0;
  if (!icq) nrpt = extra === 'RRR' ? 1 : extra === 'RR73' ? 2 : extra === '73' ? 3 : 0;
  if (!icq && extra && nrpt === 0) return null; // type 4 carries only RRR / RR73 / 73
  const p = new Uint8Array(10);
  setBits(p, 0, 12, n12); setBits(p, 12, 58, n58); setBits(p, 70, 1, iflip);
  setBits(p, 71, 2, nrpt); setBits(p, 73, 1, icq ? 1 : 0); setBits(p, 74, 3, 4);
  return p;
}
function encodeFree(text) {
  if (text.length > 13) return null;
  let v = 0n;
  for (let i = 0; i < 13; i++) {
    const c = i < text.length ? text[i] : ' ';
    const id = nchar(c, T.FULL);
    if (id < 0) return null;
    v = v * 42n + BigInt(id);
  }
  const p = new Uint8Array(10);
  setBits(p, 0, 71, v); setBits(p, 71, 3, 0); setBits(p, 74, 3, 0);
  return p;
}
function encode(text, hashes) {
  const msg = normalize(text);
  if (!msg) throw new Error('empty message');
  let rest = msg, callTo;
  if (msg.startsWith('CQ ')) {
    const after = msg.slice(3);
    const parts = after.split(' ');
    // "CQ DX K1ABC FN42" / "CQ 290 K1ABC": a modifier (3 digits, or 1-4
    // letters - a callsign always has a digit) followed by the call
    if (parts.length >= 2 && (/^\d{3}$/.test(parts[0]) || /^[A-Z]{1,4}$/.test(parts[0]))) {
      callTo = 'CQ ' + parts[0]; rest = parts.slice(1).join(' ');
    } else { callTo = 'CQ'; rest = after; }
  } else {
    callTo = msg.split(' ')[0]; rest = msg.slice(callTo.length).trim();
  }
  const toks = rest ? rest.split(' ') : [];
  if (toks.length >= 1 && toks.length <= 3) {
    const callDe = toks[0];
    let extra = toks[1] || '', rFlag = false;
    if (toks.length === 3) { if (toks[1] === 'R' && /^[A-R]{2}[0-9]{2}$/.test(toks[2])) { rFlag = true; extra = toks[2]; } else extra = null; }
    if (extra !== null) {
      const p = encodeStd(callTo, callDe, extra, rFlag, hashes);
      if (p) return { payload: p, type: 'standard', text: msg };
      if (!rFlag) {
        const p4 = encodeNonstd(callTo, callDe, extra, hashes);
        if (p4) return { payload: p4, type: 'nonstandard', text: msg };
      }
    }
  }
  const pf = encodeFree(msg);
  if (pf) return { payload: pf, type: 'free', text: msg };
  throw new Error(msg.length > 13 ? 'free text is limited to 13 characters' : 'characters not allowed in FT8 free text (A-Z 0-9 space + - . / ?)');
}

// ---------------------------------------------------------------- decode
// payload (10 bytes) -> { text, i3, n3, type, to, from, grid, report, token, cq }
function decode(p, hashes) {
  const i3 = gb(p, 74, 3), n3 = gb(p, 71, 3);
  const out = { i3, n3, type: 'unknown', text: '', to: null, from: null, grid: null, report: null, token: null, cq: false, cqMod: null };
  if (i3 === 1 || i3 === 2) {
    const n28a = gb(p, 0, 28), ipa = gb(p, 28, 1), n28b = gb(p, 29, 28), ipb = gb(p, 57, 1), ir = gb(p, 58, 1), ig = gb(p, 59, 15);
    const a = unpack28(n28a, ipa, i3, hashes), b = unpack28(n28b, ipb, i3, hashes);
    if (a == null || b == null) return null;
    const g = unpackGrid(ig, ir);
    out.type = 'standard';
    out.to = a; out.from = b; out.grid = g.grid || null; out.report = g.report != null ? g.report : null; out.token = g.token || null;
    if (a === 'CQ' || a.startsWith('CQ ')) { out.cq = true; out.cqMod = a.length > 2 ? a.slice(3) : null; out.to = null; }
    if (a === 'QRZ' || a === 'DE') out.to = null;
    out.text = [a, b, g.text].filter(Boolean).join(' ');
    return out;
  }
  if (i3 === 4) {
    const n12 = gb(p, 0, 12), n58 = getBits(p, 12, 58), iflip = gb(p, 70, 1), nrpt = gb(p, 71, 2), icq = gb(p, 73, 1);
    const full = unpack58(n58);
    if (full.length < 3) return null;
    if (hashes) hashes.save(full);
    const hashed = bracket(hashes, 12, n12);
    const c1 = iflip ? full : hashed, c2 = iflip ? hashed : full;
    out.type = 'nonstandard';
    if (icq) { out.cq = true; out.from = c2; out.text = `CQ ${c2}`; return out; }
    const ex = ['', 'RRR', 'RR73', '73'][nrpt];
    out.to = c1; out.from = c2; out.token = ex || null;
    out.text = [c1, c2, ex].filter(Boolean).join(' ');
    return out;
  }
  if (i3 === 0 && n3 === 0) {
    let v = getBits(p, 0, 71), s = '';
    for (let i = 0; i < 13; i++) { s = charn(Number(v % 42n), T.FULL) + s; v /= 42n; }
    out.type = 'free'; out.text = s.trim();
    return out;
  }
  if (i3 === 0 && n3 === 5) {
    const v = getBits(p, 0, 71);
    out.type = 'telemetry'; out.text = v.toString(16).toUpperCase().padStart(18, '0');
    return out;
  }
  if (i3 === 0 && n3 === 1) { // DXpedition: c28 RR73; c28 <h10> r5
    const a = unpack28(gb(p, 0, 28), 0, 1, hashes), b = unpack28(gb(p, 28, 28), 0, 1, hashes);
    const h = bracket(hashes, 10, gb(p, 56, 10));
    const r = 2 * gb(p, 66, 5) - 30;
    if (a == null || b == null) return null;
    out.type = 'dxpedition';
    out.text = `${a} RR73; ${b} ${h} ${r < 0 ? '-' : '+'}${String(Math.abs(r)).padStart(2, '0')}`;
    out.from = h.replace(/^<|>$/g, '') === '...' ? null : h.replace(/^<|>$/g, '');
    out.to = b; out.report = r; out.also = { to: a, token: 'RR73' };
    return out;
  }
  out.type = 'unsupported';
  out.text = `[unsupported message type ${i3}.${n3}]`;
  return out;
}

module.exports = { encode, decode, normalize, Hashes, packGrid, pack28, unpack28 };
