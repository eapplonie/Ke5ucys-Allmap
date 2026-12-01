// UAT (978 MHz) uplink receiver: rtl_tcp IQ -> FIS-B frames.
//
// UAT is continuous-phase FSK at 1.041667 Mbit/s; sampled at 2.083334 MS/s
// (two samples a bit) a 1 is a positive phase step between the two samples
// of a bit, a 0 a negative one. Ground stations send uplink frames: a 36-bit
// sync word (0x153225B1D), then 552 bytes = 6 Reed-Solomon blocks of 92
// bytes, interleaved byte by byte. After correction, 432 bytes: an 8-byte
// header (ground station position, slot) and 424 bytes of information
// frames - FIS-B products. (Layout and constants as in dump978.)
'use strict';
const { makeRs } = require('./rs');

const SAMPLE_RATE = 2083334;
const FREQ = 978000000;
const SYNC_BITS = 36;
const UPLINK_SYNC = 0x153225B1Dn;
const UPLINK_FRAME_BYTES = 552, UPLINK_BLOCK_BYTES = 92, UPLINK_BLOCK_DATA = 72, BLOCKS = 6;
const FRAME_SAMPLES = (SYNC_BITS + UPLINK_FRAME_BYTES * 8) * 2;
const rs = makeRs(0x187, 120, 1, 20, 163);

// phase of every possible I/Q byte pair, 0..65535 = 0..2pi
const PHASE = new Uint16Array(65536);
for (let i = 0; i < 256; i++) for (let q = 0; q < 256; q++) {
  const a = Math.atan2(q - 127.5, i - 127.5) + Math.PI;
  PHASE[i | (q << 8)] = Math.max(0, Math.min(65535, Math.round(32768 * a / Math.PI)));
}
const dphi = (a, b) => { let d = b - a; if (d >= 32768) d -= 65536; else if (d < -32768) d += 65536; return d; };
const SYNC_HI = Number(UPLINK_SYNC >> 18n), SYNC_LO = Number(UPLINK_SYNC & 0x3ffffn); // 18 + 18 bits

function popcount(x) { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; }

class UatReceiver {
  // onFrame(Uint8Array(432) corrected uplink data, rsErrors)
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.phi = new Uint16Array(0);
    this.frames = 0; this.bad = 0;
  }
  process(u8) {
    // phases: carry over the tail of the last buffer so a frame across buffers is found
    const n = u8.length >> 1;
    const old = this.phi;
    const phi = new Uint16Array(old.length + n);
    phi.set(old);
    for (let i = 0; i < n; i++) phi[old.length + i] = PHASE[u8[2 * i] | (u8[2 * i + 1] << 8)];
    const used = this.scan(phi);
    this.phi = phi.slice(used);
  }
  // Sync search on both sample phases (bit boundary on even or odd samples).
  scan(phi) {
    const lenBits = Math.floor(phi.length / 2) - (SYNC_BITS + UPLINK_FRAME_BYTES * 8) - 1;
    let h0 = 0, l0 = 0, h1 = 0, l1 = 0;  // 36-bit shift registers as 18+18 bits
    let bit = 0;
    for (; bit < lenBits; bit++) {
      const b0 = dphi(phi[bit * 2], phi[bit * 2 + 1]) > 0 ? 1 : 0;
      const b1 = dphi(phi[bit * 2 + 1], phi[bit * 2 + 2]) > 0 ? 1 : 0;
      h0 = ((h0 << 1) | (l0 >>> 17)) & 0x3ffff; l0 = ((l0 << 1) | b0) & 0x3ffff;
      h1 = ((h1 << 1) | (l1 >>> 17)) & 0x3ffff; l1 = ((l1 << 1) | b1) & 0x3ffff;
      if (bit < SYNC_BITS) continue;
      const e0 = popcount(h0 ^ SYNC_HI) + popcount(l0 ^ SYNC_LO);
      const e1 = popcount(h1 ^ SYNC_HI) + popcount(l1 ^ SYNC_LO);
      if (e0 > 4 && e1 > 4) continue;
      const start = (bit - SYNC_BITS + 1) * 2 + (e0 <= e1 ? 0 : 1);
      // try both sample alignments, keep the better
      const a = this.demod(phi, start), b = this.demod(phi, start + 1);
      const best = a && (!b || a.errors <= b.errors) ? a : b;
      if (best) {
        this.frames++;
        this.onFrame(best.data, best.errors);
        bit += SYNC_BITS + UPLINK_FRAME_BYTES * 8 - SYNC_BITS;  // skip past the frame
        h0 = l0 = h1 = l1 = 0;
      } else this.bad++;
    }
    // keep the last 36 bits too: a sync word can straddle the two buffers
    return Math.min(phi.length, Math.max(0, (bit - SYNC_BITS) * 2));
  }
  demod(phi, at) {
    if (at + FRAME_SAMPLES + 1 > phi.length) return null;
    // threshold: mid-point of the 1 and 0 phase steps in the sync word
    let one = 0, zero = 0, n1 = 0, n0 = 0;
    for (let i = 0; i < SYNC_BITS; i++) {
      const d = dphi(phi[at + i * 2], phi[at + i * 2 + 1]);
      if ((UPLINK_SYNC >> BigInt(35 - i)) & 1n) { one += d; n1++; } else { zero += d; n0++; }
    }
    const centre = (one / n1 + zero / n0) / 2;
    let errs = 0;
    for (let i = 0; i < SYNC_BITS; i++) {
      const d = dphi(phi[at + i * 2], phi[at + i * 2 + 1]);
      const want = Number((UPLINK_SYNC >> BigInt(35 - i)) & 1n);
      if ((d > centre ? 1 : 0) !== want) errs++;
    }
    if (errs > 4) return null;
    const raw = new Uint8Array(UPLINK_FRAME_BYTES);
    let p = at + SYNC_BITS * 2;
    for (let k = 0; k < UPLINK_FRAME_BYTES; k++) {
      let b = 0;
      for (let j = 0; j < 8; j++, p += 2) if (dphi(phi[p], phi[p + 1]) > centre) b |= 0x80 >> j;
      raw[k] = b;
    }
    // de-interleave: byte i of block j was sent at i * 6 + j
    const out = new Uint8Array(BLOCKS * UPLINK_BLOCK_DATA);
    const blk = new Uint8Array(UPLINK_BLOCK_BYTES);
    let total = 0;
    for (let j = 0; j < BLOCKS; j++) {
      for (let i = 0; i < UPLINK_BLOCK_BYTES; i++) blk[i] = raw[i * BLOCKS + j];
      const n = rs.decode(blk);
      if (n < 0 || n > 10) return null;
      total += n;
      out.set(blk.subarray(0, UPLINK_BLOCK_DATA), j * UPLINK_BLOCK_DATA);
    }
    return { data: out, errors: total };
  }
}

// ------------------------------------------------------------ FIS-B parsing
// Uplink header + information frames (dump978 uat_decode.c layout).
function parseUplink(frame) {
  const rawLat = (frame[0] << 15) | (frame[1] << 7) | (frame[2] >> 1);
  const rawLon = ((frame[2] & 0x01) << 23) | (frame[3] << 15) | (frame[4] << 7) | (frame[5] >> 1);
  let lat = rawLat * 360 / 16777216; if (lat > 90) lat -= 180;
  let lon = rawLon * 360 / 16777216; if (lon > 180) lon -= 360;
  const out = { lat, lon, positionValid: !!(frame[5] & 1), utcCoupled: !!(frame[6] & 0x80), appDataValid: !!(frame[6] & 0x20), slot: frame[6] & 0x1f, tisbSite: frame[7] >> 4, apdus: [] };
  if (!out.appDataValid) return out;
  let p = 8;
  const end = 432;
  while (p + 2 <= end) {
    const length = (frame[p] << 1) | (frame[p + 1] >> 7);
    const type = frame[p + 1] & 0x0f;
    if (length === 0 && type === 0) break;
    if (p + 2 + length > end) break;
    if (type === 0 && length >= 4) {
      const a = parseApdu(frame.subarray(p + 2, p + 2 + length));
      if (a) out.apdus.push(a);
    }
    p += 2 + length;
  }
  return out;
}
function parseApdu(d) {
  const len = d.length;
  const tOpt = ((d[1] & 0x01) << 1) | (d[2] >> 7);
  const a = { aFlag: !!(d[0] & 0x80), gFlag: !!(d[0] & 0x40), pFlag: !!(d[0] & 0x20), product: ((d[0] & 0x1f) << 6) | (d[1] >> 2), sFlag: !!(d[1] & 0x02) };
  let start;
  if (tOpt === 0) { a.hours = (d[2] & 0x7c) >> 2; a.minutes = ((d[2] & 0x03) << 4) | (d[3] >> 4); start = 4; }
  else if (tOpt === 1) { if (len < 5) return null; a.hours = (d[2] & 0x7c) >> 2; a.minutes = ((d[2] & 0x03) << 4) | (d[3] >> 4); a.seconds = ((d[3] & 0x0f) << 2) | (d[4] >> 6); start = 5; }
  else if (tOpt === 2) { if (len < 5) return null; a.month = (d[2] & 0x78) >> 3; a.day = ((d[2] & 0x07) << 2) | (d[3] >> 6); a.hours = (d[3] & 0x3e) >> 1; a.minutes = ((d[3] & 0x01) << 5) | (d[4] >> 3); start = 5; }
  else { if (len < 6) return null; a.month = (d[2] & 0x78) >> 3; a.day = ((d[2] & 0x07) << 2) | (d[3] >> 6); a.hours = (d[3] & 0x3e) >> 1; a.minutes = ((d[3] & 0x01) << 5) | (d[4] >> 3); a.seconds = ((d[4] & 0x03) << 3) | (d[5] >> 5); start = 6; }
  a.data = d.subarray(start);
  return a;
}

// DLAC: 6-bit characters packed into bytes.
const DLAC = '\x03ABCDEFGHIJKLMNOPQRSTUVWXYZ\x1A\t\x1E\n| !"#$%&\'()*+,-./0123456789:;<=>?';
function dlac(data) {
  let out = '', step = 0, tab = false;
  for (let i = 0; i < data.length; i++) {
    let ch;
    switch (step) {
      case 0: ch = data[i] >> 2; break;
      case 1: ch = ((data[i - 1] & 0x03) << 4) | (data[i] >> 4); break;
      case 2: ch = ((data[i - 1] & 0x0f) << 2) | (data[i] >> 6); i--; break;
      default: ch = data[i] & 0x3f;
    }
    if (tab) { out += ' '.repeat(ch); tab = false; } else if (ch === 28) tab = true; else out += DLAC[ch];
    step = (step + 1) % 4;
  }
  return out;
}
// Generic text (product 413): reports separated by RS (0x1E) or ETX (0x03),
// each "TYPE LOCATION TIME text..."
function textReports(apdu) {
  const text = dlac(apdu.data);
  const out = [];
  for (const raw of text.split(/[\x1e\x03]/)) {
    const r = raw.replace(/\x1a/g, '').trim();
    if (!r) continue;
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]*)$/.exec(r);
    if (m) out.push({ type: m[1], location: m[2], time: m[3], text: m[4].trim() });
    else out.push({ type: 'TEXT', location: '', time: '', text: r });
  }
  return out;
}

// NEXRAD (products 63 regional, 64 CONUS): blocks of 32 x 4 bins. Block
// numbers count 450 blocks of 48' per 4' latitude ring (225 wide blocks above
// 60 deg); scale 1 / 2 = blocks 5 / 9 times bigger. (Geometry as in Stratux.)
const BLOCK_W = 48 / 60, WIDE_BLOCK_W = 96 / 60, BLOCK_H = 4 / 60, WIDE_FROM = 405000, PER_RING = 450;
function blockLocation(n, south, scale) {
  const k = scale === 1 ? 5 : scale === 2 ? 9 : 1;
  if (n >= WIDE_FROM) n &= ~1;
  let lat = BLOCK_H * Math.floor(n / PER_RING);
  let lon = (n % PER_RING) * BLOCK_W;
  const w = (n >= WIDE_FROM ? WIDE_BLOCK_W : BLOCK_W) * k, h = BLOCK_H * k;
  if (south) lat = -lat; else lat += BLOCK_H;
  if (lon > 180) lon -= 360;
  return { north: lat, west: lon, h, w };
}
// -> { blocks: [{ product, scale, north, west, h, w, bins: Uint8Array(128) | null (empty) }] }
function nexrad(apdu) {
  const d = apdu.data;
  if (d.length < 4) return [];
  const rle = !!(d[0] & 0x80), south = !!(d[0] & 0x40);
  const n = ((d[0] & 0x0f) << 16) | (d[1] << 8) | d[2];
  const scale = (d[0] & 0x30) >> 4;
  if (rle) {
    const bins = new Uint8Array(128);
    let k = 0;
    for (let i = 3; i < d.length && k < 128; i++) {
      const v = d[i] & 7, run = (d[i] >> 3) + 1;
      for (let r = 0; r < run && k < 128; r++) bins[k++] = v;
    }
    return [Object.assign({ product: apdu.product, scale, n, bins }, blockLocation(n, south, scale))];
  }
  // empty-block bitmap: these blocks have no precipitation
  const out = [];
  const rowSize = n >= WIDE_FROM ? 225 : 450;
  const rowStart = n >= WIDE_FROM ? n - ((n - WIDE_FROM) % 225) : n - (n % 450);
  const off = n - rowStart;
  const L = d[3] & 15;
  if (d.length < L + 3) return [];
  for (let i = 0; i < L; i++) {
    const bb = i === 0 ? (d[3] & 0xf0) | 0x08 : d[i + 3];
    for (let j = 0; j < 8; j++) {
      if (!(bb & (1 << j))) continue;
      const bn = rowStart + ((off + 8 * i + j - 3) % rowSize);
      out.push(Object.assign({ product: apdu.product, scale, n: bn, bins: null }, blockLocation(bn, south, scale)));
    }
  }
  return out;
}

module.exports = { UatReceiver, parseUplink, parseApdu, dlac, textReports, nexrad, blockLocation, SAMPLE_RATE, FREQ, rs, UPLINK_SYNC };
