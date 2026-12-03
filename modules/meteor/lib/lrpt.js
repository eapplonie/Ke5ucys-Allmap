// Meteor-M LRPT (137 MHz) receiver: rtl_tcp IQ -> pictures.
//
//   QPSK demodulator   mix to 0 Hz, decimate, AGC, root-raised-cosine filter,
//                      carrier from a 4th-power spectrum (coarse, follows the
//                      Doppler) + Costas loop (fine), Gardner symbol timing
//   frames             encoded sync word searched in all 8 QPSK phase / I-Q
//                      ambiguities, Viterbi (k=7, r=1/2, 0x4F/0x6D) per 1024-byte
//                      frame, derandomized (CCSDS), Reed-Solomon (255,223) x4
//   packets / picture  VCDU -> packets (APIDs 64/65/66/68 = image channels),
//                      MSU-MR compression (8x8 DCT, JPEG Huffman / quantization),
//                      14 blocks a packet, 196 blocks (1568 px) a line
// Frame / packet layout, tables and image decoding as in artlav's
// meteor_decoder (GPL); the code here is written from that description.
'use strict';
const { makeRs } = require('./rs');
const { lowpassTaps, ComplexDecimator } = require('./dsp');
const { fft } = require('./fft');

// ------------------------------------------------------------------ demodulator
function rrcTaps(sps, alpha, spanSym) {
  const n = Math.round(spanSym * sps) | 1, m = (n - 1) / 2, t = new Float64Array(n);
  let e = 0;
  for (let i = 0; i < n; i++) {
    const x = (i - m) / sps;
    let v;
    if (Math.abs(x) < 1e-9) v = 1 - alpha + 4 * alpha / Math.PI;
    else if (Math.abs(Math.abs(x) - 1 / (4 * alpha)) < 1e-9) v = alpha / Math.SQRT2 * ((1 + 2 / Math.PI) * Math.sin(Math.PI / (4 * alpha)) + (1 - 2 / Math.PI) * Math.cos(Math.PI / (4 * alpha)));
    else v = (Math.sin(Math.PI * x * (1 - alpha)) + 4 * alpha * x * Math.cos(Math.PI * x * (1 + alpha))) / (Math.PI * x * (1 - (4 * alpha * x) * (4 * alpha * x)));
    t[i] = v; e += v * v;
  }
  const g = 1 / Math.sqrt(e);
  for (let i = 0; i < n; i++) t[i] *= g;
  return t;
}

class QpskDemod {
  // inRate: SDR rate; offsetHz: where the signal sits in the IQ; symRate: 72000 / 80000
  // onSymbols(Int8Array of interleaved I,Q soft values)
  constructor(inRate, offsetHz, symRate, onSymbols) {
    this.inRate = inRate; this.symRate = symRate; this.onSymbols = onSymbols;
    this.decim = Math.max(1, Math.floor(inRate / (symRate * 2)));
    this.fs = inRate / this.decim;
    this.sps = this.fs / symRate;
    this.dec = new ComplexDecimator(this.decim, lowpassTaps(this.decim * 12 + 1, 0.9 * symRate / inRate));
    this.ph0 = 0; this.dph0 = -2 * Math.PI * offsetHz / inRate;
    this.rrc = rrcTaps(this.sps, 0.6, 8);
    this.hr = new Float64Array(this.rrc.length * 2); this.hi = new Float64Array(this.rrc.length * 2); this.hp = 0;
    this.agc = 1;
    // carrier: NCO with coarse (FFT) + fine (Costas) frequency
    this.ncoPh = 0; this.ncoF = 0;           // rad/sample at fs
    this.costasF = 0;
    this.fftN = 8192; this.fftBuf = []; this.lastCoarse = 0;
    // timing: Gardner with cubic interpolation
    this.mu = 0; this.hist = new Float64Array(8); this.prevSym = [0, 0]; this.mid = [0, 0]; this.half = false;
    this.scale = 30;
    this.out = []; this.locked = 0;
  }
  process(u8) {
    const n = u8.length >> 1;
    const iq = new Float32Array(2 * n);
    // rotating phasor instead of cos/sin per sample (renormalized every block)
    let pr = Math.cos(this.ph0), pi = Math.sin(this.ph0);
    const sr = Math.cos(this.dph0), si = Math.sin(this.dph0);
    for (let i = 0; i < n; i++) {
      const re = (u8[2 * i] - 127.5) / 127.5, im = (u8[2 * i + 1] - 127.5) / 127.5;
      iq[2 * i] = re * pr - im * pi; iq[2 * i + 1] = re * pi + im * pr;
      const t = pr * sr - pi * si; pi = pr * si + pi * sr; pr = t;
    }
    this.ph0 = Math.atan2(pi, pr);
    const z = this.dec.process(iq);
    for (let i = 0; i < z.length; i += 2) this.sample(z[i], z[i + 1]);
    if (this.out.length) { this.onSymbols(Int8Array.from(this.out)); this.out = []; }
  }
  coarse() {
    // 4th power removes the QPSK modulation: a tone at 4x the carrier offset
    const N = this.fftN, buf = new Float64Array(2 * N);
    for (let i = 0; i < N; i++) {
      const re = this.fftBuf[2 * i], im = this.fftBuf[2 * i + 1];
      const r2 = re * re - im * im, i2 = 2 * re * im;
      buf[2 * i] = r2 * r2 - i2 * i2; buf[2 * i + 1] = 2 * r2 * i2;
    }
    const X = fft(buf, new Float64Array(2 * N), N);
    let best = 0, bk = 0, tot = 0;
    for (let k = 0; k < N; k++) { const m = X[2 * k] * X[2 * k] + X[2 * k + 1] * X[2 * k + 1]; tot += m; if (m > best) { best = m; bk = k; } }
    const snr = best / (tot / N);
    if (snr > 30) {
      const f = (bk > N / 2 ? bk - N : bk) * this.fs / N / 4;   // Hz, residual after the NCO
      this.ncoF += 2 * Math.PI * f / this.fs * 0.8;
      this.locked = Math.min(this.locked + 1, 10);
    } else this.locked = Math.max(0, this.locked - 1);
  }
  sample(re, im) {
    // AGC
    const mag = Math.sqrt(re * re + im * im);
    this.agc = this.agc * 0.9995 + 0.0005 * (mag > 0 ? 1 / mag : 1);
    re *= this.agc; im *= this.agc;
    // NCO
    const c = Math.cos(this.ncoPh), s = Math.sin(this.ncoPh);
    const r2 = re * c + im * s, i2 = im * c - re * s;
    this.ncoPh += this.ncoF + this.costasF;
    if (this.ncoPh > Math.PI) this.ncoPh -= 2 * Math.PI; else if (this.ncoPh < -Math.PI) this.ncoPh += 2 * Math.PI;
    this.fftBuf.push(r2, i2);
    if (this.fftBuf.length >= 2 * this.fftN) { this.coarse(); this.fftBuf = []; }
    // matched filter
    const n = this.rrc.length;
    this.hr[this.hp] = this.hr[this.hp + n] = r2; this.hi[this.hp] = this.hi[this.hp + n] = i2;
    if (++this.hp >= n) this.hp = 0;
    let fr = 0, fi = 0;
    for (let k = 0; k < n; k++) { fr += this.rrc[k] * this.hr[this.hp + k]; fi += this.rrc[k] * this.hi[this.hp + k]; }
    // interpolator history (real, imag pairs)
    const h = this.hist;
    h[0] = h[2]; h[1] = h[3]; h[2] = h[4]; h[3] = h[5]; h[4] = h[6]; h[5] = h[7]; h[6] = fr; h[7] = fi;
    // Gardner: two interpolated points per symbol (mid, then on-time)
    this.mu += 1;
    const step = this.sps / 2;
    while (this.mu >= step) {
      this.mu -= step;
      const f = 1 - this.mu / 1;   // fractional position between h[4..5] and h[6..7]
      const pt = this.interp(Math.max(0, Math.min(1, f)));
      if (!this.half) { this.mid = pt; this.half = true; continue; }
      this.half = false;
      // on-time symbol
      const yr = pt[0], yi = pt[1];
      const ted = (this.prevSym[0] - yr) * this.mid[0] + (this.prevSym[1] - yi) * this.mid[1];
      this.mu -= Math.max(-0.5, Math.min(0.5, ted * 0.05));
      this.prevSym = pt;
      // Costas (decision directed QPSK)
      const err = (yr > 0 ? 1 : -1) * yi - (yi > 0 ? 1 : -1) * yr;
      this.costasF += 0.0008 * err;
      this.costasF = Math.max(-0.05, Math.min(0.05, this.costasF));
      this.ncoPh += 0.02 * err;
      // soft output
      const a = (Math.abs(yr) + Math.abs(yi)) / 2;
      this.scale = this.scale * 0.999 + 0.001 * (a > 0 ? 64 / a : 30);
      this.out.push(Math.max(-127, Math.min(127, Math.round(yr * this.scale))), Math.max(-127, Math.min(127, Math.round(yi * this.scale))));
    }
  }
  // cubic (Catmull-Rom) between h[2..3] (p1) and h[4..5] (p2) at t
  interp(t) {
    const h = this.hist;
    const cub = (p0, p1, p2, p3) => p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
    return [cub(h[0], h[2], h[4], h[6]), cub(h[1], h[3], h[5], h[7])];
  }
  frequencyHz() { return (this.ncoF + this.costasF) * this.fs / (2 * Math.PI); }
}

// ------------------------------------------------------------------ frames
const FRAME_BYTES = 1024, FRAME_BITS = FRAME_BYTES * 8, SOFT_FRAME = FRAME_BITS * 2;
const ENC_SYNC = 0xfca2b63db00d9794n;   // the sync word 0x1ACFFC1D after the convolutional code
const SYNC = 0x1acffc1d, SYNC_INV = 0xe20330e5;
const POLY_A = 0x4f, POLY_B = 0x6d;
const PARITY = new Uint8Array(128);
for (let i = 0; i < 128; i++) { let b = i, p = 0; while (b) { p ^= b & 1; b >>= 1; } PARITY[i] = p; }
const ENC_PATTERN = new Int8Array(64);
for (let i = 0; i < 64; i++) ENC_PATTERN[i] = ((ENC_SYNC >> BigInt(63 - i)) & 1n) ? 1 : -1;

// CCSDS pseudo-random sequence (255 bytes, repeating), XORed onto every byte
// after the sync word - the table as meteor_decoder has it.
const PN = Uint8Array.from([
  0xff, 0x48, 0x0e, 0xc0, 0x9a, 0x0d, 0x70, 0xbc, 0x8e, 0x2c, 0x93, 0xad, 0xa7, 0xb7, 0x46, 0xce,
  0x5a, 0x97, 0x7d, 0xcc, 0x32, 0xa2, 0xbf, 0x3e, 0x0a, 0x10, 0xf1, 0x88, 0x94, 0xcd, 0xea, 0xb1,
  0xfe, 0x90, 0x1d, 0x81, 0x34, 0x1a, 0xe1, 0x79, 0x1c, 0x59, 0x27, 0x5b, 0x4f, 0x6e, 0x8d, 0x9c,
  0xb5, 0x2e, 0xfb, 0x98, 0x65, 0x45, 0x7e, 0x7c, 0x14, 0x21, 0xe3, 0x11, 0x29, 0x9b, 0xd5, 0x63,
  0xfd, 0x20, 0x3b, 0x02, 0x68, 0x35, 0xc2, 0xf2, 0x38, 0xb2, 0x4e, 0xb6, 0x9e, 0xdd, 0x1b, 0x39,
  0x6a, 0x5d, 0xf7, 0x30, 0xca, 0x8a, 0xfc, 0xf8, 0x28, 0x43, 0xc6, 0x22, 0x53, 0x37, 0xaa, 0xc7,
  0xfa, 0x40, 0x76, 0x04, 0xd0, 0x6b, 0x85, 0xe4, 0x71, 0x64, 0x9d, 0x6d, 0x3d, 0xba, 0x36, 0x72,
  0xd4, 0xbb, 0xee, 0x61, 0x95, 0x15, 0xf9, 0xf0, 0x50, 0x87, 0x8c, 0x44, 0xa6, 0x6f, 0x55, 0x8f,
  0xf4, 0x80, 0xec, 0x09, 0xa0, 0xd7, 0x0b, 0xc8, 0xe2, 0xc9, 0x3a, 0xda, 0x7b, 0x74, 0x6c, 0xe5,
  0xa9, 0x77, 0xdc, 0xc3, 0x2a, 0x2b, 0xf3, 0xe0, 0xa1, 0x0f, 0x18, 0x89, 0x4c, 0xde, 0xab, 0x1f,
  0xe9, 0x01, 0xd8, 0x13, 0x41, 0xae, 0x17, 0x91, 0xc5, 0x92, 0x75, 0xb4, 0xf6, 0xe8, 0xd9, 0xcb,
  0x52, 0xef, 0xb9, 0x86, 0x54, 0x57, 0xe7, 0xc1, 0x42, 0x1e, 0x31, 0x12, 0x99, 0xbd, 0x56, 0x3f,
  0xd2, 0x03, 0xb0, 0x26, 0x83, 0x5c, 0x2f, 0x23, 0x8b, 0x24, 0xeb, 0x69, 0xed, 0xd1, 0xb3, 0x96,
  0xa5, 0xdf, 0x73, 0x0c, 0xa8, 0xaf, 0xcf, 0x82, 0x84, 0x3c, 0x62, 0x25, 0x33, 0x7a, 0xac, 0x7f,
  0xa4, 0x07, 0x60, 0x4d, 0x06, 0xb8, 0x5e, 0x47, 0x16, 0x49, 0xd6, 0xd3, 0xdb, 0xa3, 0x67, 0x2d,
  0x4b, 0xbe, 0xe6, 0x19, 0x51, 0x5f, 0x9f, 0x05, 0x08, 0x78, 0xc4, 0x4a, 0x66, 0xf5, 0x58
]);

const rsCcsds = makeRs(0x187, 112, 11, 32, 0);
// CCSDS defines its Reed-Solomon code in the dual basis (Berlekamp): bytes are
// turned into the ordinary representation for the decoder and back. Not every
// satellite / decoder does this, so both are tried and the one that works is kept.
const TAL = [0x8d, 0xef, 0xec, 0x86, 0xfa, 0x99, 0xaf, 0x7b];
const TO_DUAL = new Uint8Array(256), FROM_DUAL = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let v = 0;
  for (let j = 0; j < 8; j++) for (let k = 0; k < 8; k++) if (i & (1 << k)) v ^= TAL[7 - k] & (1 << j);
  TO_DUAL[i] = v; FROM_DUAL[v] = i;
}
// one interleaved block, in place; returns errors fixed or -1
function rsBlock(blk, dual) {
  if (!dual) return rsCcsds.decode(blk);
  for (let i = 0; i < blk.length; i++) blk[i] = FROM_DUAL[blk[i]];
  const n = rsCcsds.decode(blk);
  for (let i = 0; i < blk.length; i++) blk[i] = TO_DUAL[blk[i]];
  return n;
}

// the 8 phase / I-Q ambiguities of QPSK, applied to one (I, Q) pair
function fixPair(i, q, v) {
  let a = i, b = q;
  if (v >= 4) { const t = a; a = b; b = t; }          // I/Q swapped
  switch (v & 3) {                                     // then rotated by 0/90/180/270
    case 1: { const t = a; a = -b; b = t; break; }
    case 2: a = -a; b = -b; break;
    case 3: { const t = a; a = b; b = -t; break; }
  }
  return [a, b];
}

function viterbi(soft, start, nbits) {
  // soft: Int8Array, positive = 1. 64 states; extra soft past the frame (if
  // present) is used so the last bits are as good as the rest.
  const extra = Math.min(64, ((soft.length - start) >> 1) - nbits);
  const steps = nbits + Math.max(0, extra);
  const dec = new Uint8Array(steps * 64);
  let pm = new Int32Array(64), npm = new Int32Array(64);
  for (let t = 0; t < steps; t++) {
    const s0 = soft[start + 2 * t], s1 = soft[start + 2 * t + 1];
    npm.fill(-0x3fffffff);
    for (let st = 0; st < 64; st++) {
      const base = pm[st];
      for (let b = 0; b < 2; b++) {
        const sh = ((st << 1) | b) & 0x7f;
        const m = base + (PARITY[sh & POLY_A] ? s0 : -s0) + (PARITY[sh & POLY_B] ? s1 : -s1);
        const ns = sh & 0x3f;
        // two predecessors reach ns: st with top bit 0 or 1 -> remember which
        if (m > npm[ns]) { npm[ns] = m; dec[t * 64 + ns] = st >> 5; }
      }
    }
    const tmp = pm; pm = npm; npm = tmp;
    if ((t & 255) === 0) { let mx = -0x7fffffff; for (let k = 0; k < 64; k++) mx = Math.max(mx, pm[k]); for (let k = 0; k < 64; k++) pm[k] -= mx; }
  }
  let st = 0, best = -0x7fffffff;
  for (let k = 0; k < 64; k++) if (pm[k] > best) { best = pm[k]; st = k; }
  const bits = new Uint8Array(steps);
  for (let t = steps - 1; t >= 0; t--) {
    bits[t] = st & 1;
    st = ((st >> 1) | (dec[t * 64 + st] << 5)) & 0x3f;
  }
  const out = new Uint8Array(nbits >> 3);
  for (let i = 0; i < nbits; i++) if (bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
  return out;
}
function popcount32(x) { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; }

class LrptFramer {
  // onFrame(Uint8Array(892) VCDU)
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.buf = new Int8Array(0);
    this.variant = -1; this.pos = 0;
    this.frames = 0; this.bad = 0; this.rsFixed = 0; this.dual = null;
  }
  push(sym) {
    const b = new Int8Array(this.buf.length + sym.length);
    b.set(this.buf); b.set(sym, this.buf.length);
    this.buf = b;
    this.work();
  }
  correlate(at) {
    // best variant at soft index `at` (pairs from there): number of agreeing bits
    let best = -1, bv = 0;
    for (let v = 0; v < 8; v++) {
      let c = 0;
      for (let k = 0; k < 64; k += 2) {
        const [a, b] = fixPair(this.buf[at + k], this.buf[at + k + 1], v);
        if ((a > 0 ? 1 : -1) === ENC_PATTERN[k]) c++;
        if ((b > 0 ? 1 : -1) === ENC_PATTERN[k + 1]) c++;
      }
      if (c > best) { best = c; bv = v; }
    }
    return { c: best, v: bv };
  }
  work() {
    for (;;) {
      if (this.variant < 0) {
        // search a frame's worth for the sync
        if (this.buf.length < SOFT_FRAME + 128) return;
        let best = { c: 0 }, at = 0;
        for (let i = 0; i + 64 <= SOFT_FRAME; i += 2) {
          const r = this.correlate(i);
          if (r.c > best.c) { best = r; at = i; if (r.c >= 62) break; }
        }
        if (best.c < 50) { this.buf = this.buf.slice(SOFT_FRAME / 2); continue; }
        this.variant = best.v; this.pos = at;
      }
      if (this.buf.length < this.pos + SOFT_FRAME + 128) return;
      // this frame, in the found phase
      const n = SOFT_FRAME + 128;
      const s = new Int8Array(n);
      for (let k = 0; k < n; k += 2) { const [a, b] = fixPair(this.buf[this.pos + k], this.buf[this.pos + k + 1], this.variant); s[k] = a; s[k + 1] = b; }
      const data = viterbi(s, 0, FRAME_BITS);
      let sync = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      if (popcount32(sync ^ SYNC_INV) < popcount32(sync ^ SYNC)) { for (let i = 0; i < FRAME_BYTES; i++) data[i] ^= 0xff; sync = (~sync) >>> 0; }
      const ok = this.frame(data, popcount32(sync ^ SYNC));
      if (ok) {
        this.pos += SOFT_FRAME;
      } else {
        this.bad++;
        // check the sync is still where we think; if not, search again
        const r = this.correlate(this.pos);
        if (r.c < 50) { this.variant = -1; this.buf = this.buf.slice(this.pos); this.pos = 0; continue; }
        this.pos += SOFT_FRAME;
      }
      if (this.pos > SOFT_FRAME * 4) { this.buf = this.buf.slice(this.pos); this.pos = 0; }
    }
  }
  rsFrame(data, dual) {
    const out = new Uint8Array(892);
    const blk = new Uint8Array(255);
    let fixed = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 255; i++) blk[i] = data[4 + i * 4 + j];
      const n = rsBlock(blk, dual);
      if (n < 0) return null;
      fixed += n;
      for (let i = 0; i < 223; i++) out[i * 4 + j] = blk[i];
    }
    this.rsFixed += fixed;
    return out;
  }
  frame(data, syncErrors) {
    if (syncErrors > 8) return false;
    for (let j = 0; j < FRAME_BYTES - 4; j++) data[4 + j] ^= PN[j % 255];
    // the basis that worked last time first, then the other
    const order = this.dual === true ? [true, false] : [false, true];
    let out = null;
    for (const dual of order) { out = this.rsFrame(data, dual); if (out) { this.dual = dual; break; } }
    if (!out) return false;
    this.frames++;
    this.onFrame(out);
    return true;
  }
}

// ------------------------------------------------------------------ packets
const PACKET_FULL = 2047;
class PacketParser {
  constructor(onPacket) { this.onPacket = onPacket; this.last = -1; this.partial = false; this.pbuf = new Uint8Array(65536); this.poff = 0; }
  parsePartial(p, off, len) {
    if (len < 6) { this.partial = true; return 0; }
    const lenPck = (p[off + 4] << 8) | p[off + 5];
    if (lenPck >= len - 6) { this.partial = true; return 0; }
    this.packet(p.subarray(off, off + lenPck + 7), lenPck + 1);
    this.partial = false;
    return lenPck + 7;
  }
  vcdu(p) {
    const len = 892;
    const w = (p[0] << 8) | p[1];
    const ver = w >> 14, fid = w & 0x3f;
    const cnt = (p[2] << 16) | (p[3] << 8) | p[4];
    let hdrOff = ((p[8] << 8) | p[9]) & 0x7ff;
    if (ver === 0 || fid === 0) return;
    let dataLen = len - 10;
    if (cnt === this.last + 1) {
      if (this.partial) {
        if (hdrOff === PACKET_FULL) {
          hdrOff = len - 10;
          this.pbuf.set(p.subarray(10, 10 + hdrOff), this.poff); this.poff += hdrOff;
        } else {
          this.pbuf.set(p.subarray(10, 10 + hdrOff), this.poff);
          this.parsePartial(this.pbuf, 0, this.poff + hdrOff);
        }
      }
    } else {
      if (hdrOff === PACKET_FULL) { this.last = cnt; return; }
      this.partial = false; this.poff = 0;
    }
    this.last = cnt;
    if (hdrOff === len - 10) return;   // whole frame was the middle of one packet
    dataLen -= hdrOff;
    let off = hdrOff;
    while (dataLen > 0) {
      const n = this.parsePartial(p, 10 + off, dataLen);
      if (this.partial) { this.poff = dataLen; this.pbuf.set(p.subarray(10 + off, 10 + off + dataLen), 0); break; }
      off += n; dataLen -= n;
    }
  }
  packet(p, len) {
    const w = (p[0] << 8) | p[1];
    const apid = w & 0x7ff;
    const cnt = ((p[2] << 8) | p[3]) & 0x3fff;
    const ms = ((p[8] << 24) | (p[9] << 16) | (p[10] << 8) | p[11]) >>> 0;
    this.onPacket({ apid, cnt, ms, data: p.subarray(14, len + 6) });
  }
}

// ------------------------------------------------------------------ image (MSU-MR)
const MCU_PER_PACKET = 14, MCU_PER_LINE = 196, WIDTH = MCU_PER_LINE * 8;
const QTAB = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const ZIGZAG = [0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37, 47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63];
const AC_SPEC = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125,
  1, 2, 3, 0, 4, 17, 5, 18, 33, 49, 65, 6, 19, 81, 97, 7, 34, 113, 20, 50, 129, 145, 161, 8, 35, 66, 177, 193, 21, 82, 209, 240, 36, 51, 98, 114, 130, 9, 10, 22, 23, 24, 25, 26, 37, 38, 39, 40, 41, 42, 52, 53, 54, 55,
  56, 57, 58, 67, 68, 69, 70, 71, 72, 73, 74, 83, 84, 85, 86, 87, 88, 89, 90, 99, 100, 101, 102, 103, 104, 105, 106, 115, 116, 117, 118, 119, 120, 121, 122, 131, 132, 133, 134, 135, 136, 137, 138, 146, 147,
  148, 149, 150, 151, 152, 153, 154, 162, 163, 164, 165, 166, 167, 168, 169, 170, 178, 179, 180, 181, 182, 183, 184, 185, 186, 194, 195, 196, 197, 198, 199, 200, 201, 202, 210, 211, 212, 213, 214, 215,
  216, 217, 218, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250];
// canonical Huffman codes from the length counts: 16-bit lookup -> { run, size, len }
const AC_LOOKUP = new Array(65536).fill(null);
const AC_CODES = [];   // for tests / encoders: { run, size, len, code }
(function () {
  let code = 0, p = 16;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < AC_SPEC[len - 1]; i++) {
      const v = AC_SPEC[p++];
      const e = { run: v >> 4, size: v & 15, len, code };
      AC_CODES.push(e);
      const lo = code << (16 - len), hi = lo + (1 << (16 - len));
      for (let k = lo; k < hi; k++) AC_LOOKUP[k] = e;
      code++;
    }
    code <<= 1;
  }
})();
// DC categories: prefix -> category (as meteor_decoder's get_dc)
const DC_LEN = [2, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9];
function dcCat(w) {
  if ((w >> 14) === 0) return 0;
  const t = w >> 13;
  if (t >= 2 && t <= 6) return t - 1;
  if ((w >> 12) === 0x00e) return 6;
  if ((w >> 11) === 0x01e) return 7;
  if ((w >> 10) === 0x03e) return 8;
  if ((w >> 9) === 0x07e) return 9;
  if ((w >> 8) === 0x0fe) return 10;
  if ((w >> 7) === 0x1fe) return 11;
  return -1;
}
function mapRange(cat, v) { if (cat === 0) return 0; const max = (1 << cat) - 1; return (v >> (cat - 1)) ? v : v - max; }
const COS = []; const ALPHA = [];
for (let y = 0; y < 8; y++) { COS.push([]); for (let x = 0; x < 8; x++) COS[y].push(Math.cos(Math.PI / 16 * (2 * y + 1) * x)); }
for (let x = 0; x < 8; x++) ALPHA.push(x === 0 ? 1 / Math.SQRT2 : 1);
function idct(inp, out) {
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    let s = 0;
    for (let u = 0; u < 8; u++) {
      const cxu = ALPHA[u] * COS[x][u];
      let t = 0;
      for (let v = 0; v < 8; v++) t += inp[v * 8 + u] * ALPHA[v] * COS[y][v];
      s += cxu * t;
    }
    out[y * 8 + x] = s / 4;
  }
}
function qtable(q) {
  const f = (q > 20 && q < 50) ? 5000 / q : 200 - 2 * q;
  return QTAB.map((v) => Math.max(1, Math.round(f / 100 * v)));
}

class BitReader {
  constructor(p) { this.p = p; this.pos = 0; }
  peek16() {
    let v = 0;
    for (let i = 0; i < 16; i++) { const b = this.pos + i; v = (v << 1) | ((b >> 3) < this.p.length ? (this.p[b >> 3] >> (7 - (b & 7))) & 1 : 0); }
    return v;
  }
  skip(n) { this.pos += n; }
  get(n) { let v = 0; for (let i = 0; i < n; i++) { const b = this.pos++; v = (v << 1) | ((b >> 3) < this.p.length ? (this.p[b >> 3] >> (7 - (b & 7))) & 1 : 0); } return v; }
}

// One picture per pass: channels by APID, lines placed by packet counter.
class MsuMrImage {
  constructor() { this.ch = new Map(); this.firstPck = null; this.prevPck = 0; this.height = 0; this.packets = 0; this.started = null; }
  packet(pk) {
    const { apid, cnt, data } = pk;
    if (apid === 70 || apid === 0 || apid < 64 || apid > 69) return;
    if (data.length < 6) return;
    const mcuId = data[0], q = data[5];
    if (this.firstPck === null) {
      if (mcuId !== 0) return;
      this.firstPck = cnt - (apid - 64 > 2 ? 2 : apid - 64) * 14;   // 64 / 65 / 66 (68 = as 66)
      this.prevPck = cnt;
      this.started = Date.now();
    }
    if (cnt < this.prevPck) this.firstPck -= 16384;
    this.prevPck = cnt;
    const y0 = 8 * Math.floor((cnt - this.firstPck) / 43);
    if (y0 < 0 || y0 > 20000) return;
    let c = this.ch.get(apid);
    if (!c) { c = { rows: [] }; this.ch.set(apid, c); }
    for (let r = c.rows.length; r < y0 + 8; r++) c.rows.push(null);
    this.height = Math.max(this.height, y0 + 8);
    this.packets++;
    this.decodeMcus(data.subarray(6), mcuId, q, c, y0);
  }
  decodeMcus(p, mcuId, q, c, y0) {
    const br = new BitReader(p), dqt = qtable(q);
    const z = new Float64Array(64), d = new Float64Array(64), px = new Float64Array(64);
    let prevDc = 0;
    for (let m = 0; m < MCU_PER_PACKET; m++) {
      const cat = dcCat(br.peek16());
      if (cat < 0) return;
      br.skip(DC_LEN[cat]);
      z[0] = mapRange(cat, br.get(cat)) + prevDc;
      prevDc = z[0];
      let k = 1;
      while (k < 64) {
        const e = AC_LOOKUP[br.peek16()];
        if (!e) return;
        br.skip(e.len);
        if (e.run === 0 && e.size === 0) { for (let i = k; i < 64; i++) z[i] = 0; break; }
        for (let i = 0; i < e.run && k < 64; i++) z[k++] = 0;
        if (e.size !== 0) { if (k < 64) z[k++] = mapRange(e.size, br.get(e.size)); }
        else if (e.run === 15 && k < 64) z[k++] = 0;
      }
      for (let i = 0; i < 64; i++) d[i] = z[ZIGZAG[i]] * dqt[i];
      idct(d, px);
      const x0 = (mcuId + m) * 8;
      if (x0 + 8 > WIDTH) return;
      for (let i = 0; i < 64; i++) {
        const y = y0 + (i >> 3);
        let row = c.rows[y];
        if (!row) { row = c.rows[y] = new Uint8Array(WIDTH); }
        const t = Math.round(px[i] + 128);
        row[x0 + (i & 7)] = t < 0 ? 0 : t > 255 ? 255 : t;
      }
    }
  }
  // -> { width, height, channels: { apid: Uint8Array(gray) }, rgb: Uint8Array | null }
  result() {
    if (!this.height || !this.ch.size) return null;
    const W = WIDTH, H = this.height, channels = {};
    for (const [apid, c] of this.ch) {
      const img = new Uint8Array(W * H);
      for (let y = 0; y < H; y++) if (c.rows[y]) img.set(c.rows[y], y * W);
      channels[apid] = img;
    }
    let rgb = null;
    const r = channels[66] || channels[68], g = channels[65], b = channels[64];
    if ((r ? 1 : 0) + (g ? 1 : 0) + (b ? 1 : 0) >= 2) {
      rgb = new Uint8Array(W * H * 3);
      for (let i = 0; i < W * H; i++) { rgb[3 * i] = r ? r[i] : 0; rgb[3 * i + 1] = g ? g[i] : 0; rgb[3 * i + 2] = b ? b[i] : 0; }
    }
    return { width: W, height: H, channels, rgb };
  }
}

module.exports = {
  TO_DUAL, FROM_DUAL, rsBlock,
  QpskDemod, LrptFramer, PacketParser, MsuMrImage, viterbi, rrcTaps, fixPair, PN, rsCcsds, PARITY, POLY_A, POLY_B, SYNC,
  AC_CODES, DC_LEN, QTAB, ZIGZAG, qtable, idct, FRAME_BYTES, WIDTH, MCU_PER_PACKET
};
