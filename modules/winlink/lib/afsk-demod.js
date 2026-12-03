// 1200 baud Bell 202 AFSK demodulator + HDLC/AX.25 frame recovery.
//
// Built from the published, measured practice for sound-card packet
// decoding (WB2OSZ "A Better APRS Packet Demodulator, Part 1" for Dire Wolf;
// 4X6IZ, QEX Jul/Aug 2012), written from scratch here and tuned against the
// WA8LMF TNC Test CD (the standard benchmark):
//   1. Band-pass pre-filter (900-2500 Hz) - keeps everything between the two
//      tones (transitions live there) and drops hum/hiss outside. Optionally
//      several pre-filter "paths" in parallel, e.g. flat + space-emphasized
//      (4X6IZ "strike twice to hit once").
//   2. Tone detection by quadrature correlation: mix with cos/sin of each
//      tone, integrate over a rectangular window of 1.2 bit times (= 1/1000 s,
//      which puts an exact null on the OTHER tone 1000 Hz away, so a strong
//      mark can't leak into the space detector), amplitude = sqrt(I^2 + Q^2).
//   3. Low-pass of the two amplitude signals.
//   4. Several "slicers" per path, each comparing mark against space times a
//      different gain (-6 .. +13.5 dB). Radios pre-/de-emphasize, so the space
//      tone arrives anywhere from ~2x stronger to ~5x weaker than mark. Each
//      slicer has its own clock recovery + HDLC; identical frames are
//      reported once.
//   5. Clock recovery: digital PLL (32-bit phase accumulator, one bit per
//      wrap) nudged toward each tone transition - harder while searching,
//      softer once frames are flowing.
//   6. HDLC: NRZI decode, flag/abort detection, bit un-stuffing, FCS check.
//   7. Repair of frames that fail the FCS:
//      a. cheap: one flipped data bit or two adjacent ones, found by CRC
//         syndrome table lookup (the CRC is linear);
//      b. thorough: flip each received (pre-NRZI) bit, and each adjacent
//         pair, and re-run NRZI + un-stuffing + FCS - this also fixes errors
//         that broke the bit-stuffing, which (a) can't.
//      Repaired frames must pass sanity checks (valid AX.25 addresses, UI
//      frame, printable info) so noise can't sneak through.
//
// Measured 2026-11-28 on the WA8LMF TNC Test CD (44.1 kHz rips), defaults:
//                         Track 1 (flat)   Track 2 (de-emphasized)
//   no repair                  999               989
//   with repair               1015              1007
//   Dire Wolf 1.x atest       992 / 1011        988 / 1003   (-F 0 / -F 1, same files)
// Every extra frame was checked to be a real, well-formed packet. About 17x
// realtime on one CPU core (three paths x 14 slicers).
'use strict';

const ax25 = require('./ax25');

const BAUD = 1200, MARK = 1200, SPACE = 2200;
const MIN_FRAME = 17;   // dest + src + control + FCS (connected mode control frames have no PID)
const MAX_FRAME = 340;  // AX.25 UI with 8 digis + 256 info + FCS, with margin
const MAX_RAW = MAX_FRAME * 8 * 6 / 5 + 16;
const GOOD_RESIDUE = 0xF0B8;

// ---------- FIR helpers ----------
function hamming(n, N) { return 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (N - 1)); }
function sinc(x) { return x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x); }
const odd = (x) => { const n = Math.max(3, Math.round(x)); return n % 2 ? n : n + 1; };

// Linear-phase FIR from a desired magnitude response (frequency sampling,
// Hamming window), normalized to unity gain at normHz.
function designFir(rate, N, mag, normHz) {
  const M = (N - 1) / 2, h = new Float64Array(N);
  const df = 2;
  for (let n = 0; n < N; n++) {
    let acc = 0;
    for (let f = 0; f <= rate / 2; f += df) acc += mag(f) * Math.cos(2 * Math.PI * f * (n - M) / rate);
    h[n] = acc * 2 * df / rate * hamming(n, N);
  }
  let re = 0, im = 0;
  for (let n = 0; n < N; n++) { re += h[n] * Math.cos(2 * Math.PI * normHz * n / rate); im += h[n] * Math.sin(2 * Math.PI * normHz * n / rate); }
  const g = Math.hypot(re, im) || 1;
  for (let n = 0; n < N; n++) h[n] /= g;
  return h;
}

function lowpassTaps(rate, fc, N) {
  const M = (N - 1) / 2, f = fc / rate;
  const h = new Float64Array(N);
  let sum = 0;
  for (let n = 0; n < N; n++) { h[n] = 2 * f * sinc(2 * f * (n - M)) * hamming(n, N); sum += h[n]; }
  for (let n = 0; n < N; n++) h[n] /= sum;
  return h;
}

// FIR with a doubled circular buffer so every output is one contiguous dot product.
class Fir {
  constructor(taps) { this.h = taps; this.N = taps.length; this.buf = new Float64Array(this.N * 2); this.pos = 0; }
  push(x) {
    const N = this.N;
    this.buf[this.pos] = x; this.buf[this.pos + N] = x;
    this.pos = (this.pos + 1) % N;
    const b = this.buf, h = this.h, p = this.pos;
    let acc = 0;
    for (let i = 0; i < N; i++) acc += h[i] * b[p + i]; // taps are symmetric
    return acc;
  }
}

// Rectangular moving sum (exact integer-length window) - O(1) per sample.
class BoxSum {
  constructor(N) { this.N = N; this.buf = new Float64Array(N); this.pos = 0; this.sum = 0; this.count = 0; }
  push(x) {
    this.sum += x - this.buf[this.pos];
    this.buf[this.pos] = x;
    if (++this.pos === this.N) {
      this.pos = 0;
      if (++this.count === 64) { // re-sum now and then so float drift can't build up
        this.count = 0; let s = 0; for (let i = 0; i < this.N; i++) s += this.buf[i]; this.sum = s;
      }
    }
    return this.sum;
  }
}

// ---------- CRC + repair ----------
const CRC_T = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1); t[i] = c; }
  return t;
})();
function residue(b, len) {
  let crc = 0xFFFF;
  for (let i = 0; i < len; i++) crc = (crc >>> 8) ^ CRC_T[(crc ^ b[i]) & 0xFF];
  return crc;
}

// S[k] = CRC register contribution of one flipped bit followed by k bits.
const SYNDROME = (() => {
  const maxBits = MAX_FRAME * 8 + 2;
  const s = new Uint16Array(maxBits);
  let c = 0x8408;
  for (let k = 0; k < maxBits; k++) { s[k] = c; c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1); }
  const single = new Map(), pair = new Map();
  for (let k = 0; k < maxBits - 1; k++) {
    if (!single.has(s[k])) single.set(s[k], k);
    const pv = s[k] ^ s[k + 1];
    if (!pair.has(pv)) pair.set(pv, k);
  }
  return { single, pair };
})();

// any AX.25 frame: two to ten 7-byte addresses of letters / digits / spaces, the last one marked
function saneAddr(frame, len) {
  for (let a = 0; a < 10; a++) {
    const o = a * 7;
    if (o + 7 > len - 3) return false;
    for (let i = 0; i < 6; i++) { const c = frame[o + i] >> 1; if (!((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 32)) return false; }
    if (frame[o + 6] & 1) return a >= 1;
  }
  return false;
}
function saneUi(frame, len) {
  const u = ax25.decodeUi(frame, len - 2);
  if (!u) return false;
  for (const ch of u.info) {
    if (ch === 0x0d || ch === 0x0a) continue;
    if (ch < 0x1c || ch > 0x7e) return false;
  }
  return true;
}

// Re-decode a received (pre-NRZI) bit run: NRZI, un-stuff, assemble bytes.
// Returns the byte count, or -1 if the bits aren't a well-formed frame.
const scratch = new Uint8Array(MAX_FRAME + 4);
function decodeRawBits(raw, n, prev) {
  let last = prev, ones = 0, acc = 0, nb = 0, len = 0;
  for (let i = 0; i < n; i++) {
    const b = raw[i] === last ? 1 : 0;
    last = raw[i];
    if (b) {
      if (++ones > 5) return -1;
    } else {
      if (ones === 5) { ones = 0; continue; } // stuffed zero
      ones = 0;
    }
    acc = (acc >> 1) | (b << 7);
    if (++nb === 8) { if (len >= MAX_FRAME + 2) return -1; scratch[len++] = acc; nb = 0; acc = 0; }
  }
  return nb === 0 ? len : -1;
}

// ---------- per-slicer clock recovery + HDLC ----------
class Slicer {
  constructor(owner, idx, step) {
    this.o = owner; this.idx = idx; this.step = step;
    this.pll = 0; this.prevPos = false;
    this.lastRaw = 0; this.pat = 0; this.acc = 0; this.nbits = 0;
    this.frame = new Uint8Array(MAX_FRAME + 2); this.len = 0;
    this.raw = new Uint8Array(MAX_RAW); this.rawLen = 0; this.rawPrev = 0;
    this.dcd = false; this.inFrame = false; this.sinceFlag = 0; this.flagRun = 0;
  }
  sample(d) {
    const pos = d > 0;
    const prev = this.pll;
    this.pll = (this.pll + this.step) | 0;
    if (prev > 0 && this.pll < 0) this.bit(pos ? 1 : 0);
    if (pos !== this.prevPos) {
      this.pll = (this.pll * (this.dcd ? this.o.lockedInertia : this.o.searchInertia)) | 0;
      this.prevPos = pos;
    }
  }
  bit(raw) {
    const b = raw === this.lastRaw ? 1 : 0;
    this.lastRaw = raw;
    this.sinceFlag++;
    if (this.rawLen < MAX_RAW) this.raw[this.rawLen++] = raw;
    this.pat = ((this.pat >> 1) | (b << 7)) & 0xFF;
    if (this.pat === 0x7E) {
      if (this.inFrame && this.len >= MIN_FRAME - 1) {
        // raw bits of the frame = everything since the opening flag minus this closing flag
        this.o.frameDone(this, this.nbits === 7 ? this.len : -1, this.rawLen - 8);
      }
      this.len = 0; this.nbits = 0; this.acc = 0; this.inFrame = true; this.dcd = true;
      this.rawLen = 0; this.rawPrev = raw;
      // three flags back to back = a real preamble (noise does that about once in 5 minutes across all slicers)
      this.flagRun = this.sinceFlag === 8 ? this.flagRun + 1 : 1;
      if (this.flagRun >= 3) this.o.lastFlagN = this.o.n;
      this.sinceFlag = 0;
      return;
    }
    if (this.pat === 0xFE) { this.inFrame = false; this.dcd = false; this.len = 0; this.nbits = 0; return; }
    if (!this.inFrame) return;
    if ((this.pat & 0xFC) === 0x7C) return; // stuffed zero
    this.acc = (this.acc >> 1) | (b << 7);
    if (++this.nbits === 8) {
      if (this.len < MAX_FRAME + 2) this.frame[this.len++] = this.acc;
      else { this.inFrame = false; this.dcd = false; this.len = 0; }
      this.nbits = 0;
    }
  }
}

// ---------- one pre-filter + detector path with its slicers ----------
class Path {
  constructor(owner, rate, cfg, gains, firstIdx) {
    const sps = rate / BAUD;
    const lo = cfg.preLo || 900, hi = cfg.preHi || 2500, emph = cfg.emphDb || 0;
    const mag = (f) => {
      if (f < lo || f > hi) return 0;
      if (!emph) return 1;
      // rises emph dB from MARK to SPACE (log-frequency slope), flat beyond
      const ff = Math.min(Math.max(f, MARK), SPACE);
      const db = -emph + emph * Math.log(ff / MARK) / Math.log(SPACE / MARK);
      return Math.pow(10, db / 20);
    };
    this.pre = cfg.prefilter === false ? null : new Fir(designFir(rate, odd((cfg.preSymbols || 2) * sps), mag, emph ? SPACE : (lo + hi) / 2));
    const cN = Math.max(2, Math.round((cfg.corrSymbols || 1.2) * sps));
    this.mI = new BoxSum(cN); this.mQ = new BoxSum(cN); this.sI = new BoxSum(cN); this.sQ = new BoxSum(cN);
    const lpN = odd((cfg.lpfSymbols || 1) * sps);
    this.lpM = cfg.lpf === false ? null : new Fir(lowpassTaps(rate, cfg.lpfHz || 1200, lpN));
    this.lpS = cfg.lpf === false ? null : new Fir(lowpassTaps(rate, cfg.lpfHz || 1200, lpN));
    this.gains = gains;
    const step = Math.round(Math.pow(2, 32) * BAUD / rate) | 0;
    this.slicers = gains.map((g, i) => new Slicer(owner, firstIdx + i, step));
  }
}

class Demodulator {
  // opts: rate, gainsDb, paths: [{ emphDb, preLo, preHi, preSymbols, corrSymbols,
  //       lpf, lpfHz, lpfSymbols, prefilter }], fixBits (0 none, 1 cheap, 2 + raw retry),
  //       onFrame(frameBytesWithoutFcs, { slicer, fixed })
  constructor(opts = {}) {
    const rate = this.rate = opts.rate || 48000;
    this.onFrame = opts.onFrame || (() => {});
    this.onRaw = opts.onRaw || null; // diagnostics: every candidate before the FCS check
    this.anyFrame = !!opts.anyFrame;  // every frame with good addresses (connected mode), not only APRS UI frames
    this.fixBits = opts.fixBits === undefined ? 2 : (opts.fixBits === false ? 0 : (opts.fixBits === true ? 2 : opts.fixBits));
    this.lockedInertia = opts.lockedInertia || 0.74;
    this.searchInertia = opts.searchInertia || 0.50;

    const gainsDb = opts.gainsDb || [-6, -4.5, -3, -1.5, 0, 1.5, 3, 4.5, 6, 7.5, 9, 10.5, 12, 13.5];
    const gains = gainsDb.map((db) => Math.pow(10, db / 20));
    const base = {};
    ['preLo', 'preHi', 'preSymbols', 'corrSymbols', 'lpf', 'lpfHz', 'lpfSymbols', 'prefilter'].forEach((k) => { if (opts[k] !== undefined) base[k] = opts[k]; });
    // Default: flat + 6 dB + 12 dB space-emphasized paths (measured best, see header).
    const cfgs = (opts.paths || [{}, { emphDb: 6 }, { emphDb: 12 }]).map((p) => Object.assign({}, base, p));
    this.paths = cfgs.map((c, i) => new Path(this, rate, c, gains, i * gains.length));

    const gcd = (a, b) => (b ? gcd(b, a % b) : a);
    const table = (f) => {
      const P = rate / gcd(f, rate);
      const c = new Float64Array(P), s = new Float64Array(P);
      for (let i = 0; i < P; i++) { c[i] = Math.cos(2 * Math.PI * f * i / rate); s[i] = Math.sin(2 * Math.PI * f * i / rate); }
      return { c, s, P, i: 0 };
    };
    this.oscM = table(MARK); this.oscS = table(SPACE);
    this.n = 0;

    this.recent = new Map(); // frame hex -> sample index, for cross-slicer de-dup
    const nsl = this.paths.length * gains.length;
    this.stats = { frames: 0, fixed: 0, rawFixed: 0, perSlicer: new Array(nsl).fill(0) };
    this.level = 0; // input peak 0..1, slowly decaying
    this.lastFlagN = -1e12;
  }

  // Channel busy = HDLC flags seen in the last 300 ms (someone is sending packet).
  busy() { return this.n - this.lastFlagN < this.rate * 0.3; }

  // samples: Int16Array (or Buffer of 16-bit LE PCM)
  process(samples) {
    if (Buffer.isBuffer(samples)) samples = new Int16Array(samples.buffer, samples.byteOffset, samples.length >> 1);
    const paths = this.paths, np = paths.length, om = this.oscM, os = this.oscS;
    for (let i = 0; i < samples.length; i++) {
      const x0 = samples[i] / 32768;
      const ax = x0 < 0 ? -x0 : x0;
      this.level = ax > this.level ? ax : this.level * 0.99995;
      this.n++;
      const cm = om.c[om.i], sm = om.s[om.i], cs = os.c[os.i], ss = os.s[os.i];
      if (++om.i === om.P) om.i = 0;
      if (++os.i === os.P) os.i = 0;
      for (let p = 0; p < np; p++) {
        const P = paths[p];
        const x = P.pre ? P.pre.push(x0) : x0;
        const mi = P.mI.push(x * cm), mq = P.mQ.push(x * sm);
        const si = P.sI.push(x * cs), sq = P.sQ.push(x * ss);
        let m = Math.sqrt(mi * mi + mq * mq);
        let s = Math.sqrt(si * si + sq * sq);
        if (P.lpM) { m = P.lpM.push(m); s = P.lpS.push(s); }
        const sl = P.slicers, g = P.gains;
        for (let k = 0; k < sl.length; k++) sl[k].sample(m - g[k] * s);
      }
    }
  }

  // len = byte count (or -1 if the bits didn't end byte-aligned); rawN = raw bit count
  frameDone(slicer, len, rawN) {
    let frame = slicer.frame, fixed = 0;
    if (this.onRaw && len > 0) this.onRaw(slicer.idx, frame.slice(0, len));
    if (len >= MIN_FRAME && residue(frame, len) === GOOD_RESIDUE) {
      // APRS takes UI frames only; Winlink's packet link (anyFrame) takes every frame with good addresses
      if (this.anyFrame ? !saneAddr(frame, len) : !ax25.decodeUi(frame, len - 2)) return;
    } else {
      if (!this.fixBits) return;
      let out = null;
      if (len >= MIN_FRAME) {
        const want = residue(frame, len) ^ GOOD_RESIDUE;
        const tryFlip = (k, width) => {
          const p = len * 8 - 1 - k;
          if (p - (width - 1) < 0) return null;
          const copy = frame.slice(0, len);
          for (let w = 0; w < width; w++) { const q = p - w; copy[q >> 3] ^= (1 << (q & 7)); }
          return residue(copy, len) === GOOD_RESIDUE && (this.anyFrame ? saneAddr(copy, len) : saneUi(copy, len)) ? copy : null;
        };
        const k1 = SYNDROME.single.get(want);
        if (k1 !== undefined) out = tryFlip(k1, 1);
        if (!out) { const k2 = SYNDROME.pair.get(want); if (k2 !== undefined) out = tryFlip(k2, 2); }
        if (out) fixed = 1;
      }
      if (!out && this.fixBits >= 2 && rawN >= MIN_FRAME * 8 - 8 && rawN <= MAX_RAW && this.plausible(slicer, len)) {
        out = this.rawRetry(slicer.raw, rawN, slicer.rawPrev);
        if (out) fixed = 2;
      }
      if (!out) return;
      frame = out; len = out.length;
    }
    const body = Buffer.from(frame.subarray(0, len - 2));
    const key = body.toString('hex');
    const now = this.n;
    const seen = this.recent.get(key);
    if (seen !== undefined && now - seen < this.rate) return;
    this.recent.set(key, now);
    if (this.recent.size > 64) {
      for (const [k2, v] of this.recent) if (now - v > this.rate * 2) this.recent.delete(k2);
    }
    this.lastFlagN = now;
    this.stats.frames++;
    if (fixed) this.stats.fixed++;
    if (fixed === 2) this.stats.rawFixed++;
    this.stats.perSlicer[slicer.idx]++;
    this.onFrame(body, { slicer: slicer.idx, fixed: !!fixed });
  }

  // Only spend the raw retry on candidates whose first address already looks
  // like a real AX.25 address - random noise between stray flags almost never does.
  plausible(slicer, len) {
    if (len < 7 && len !== -1) return false;
    const f = slicer.frame;
    const n = Math.min(slicer.len, 7);
    if (n < 6) return false;
    for (let i = 0; i < 6; i++) {
      const ch = f[i] >> 1;
      if (f[i] & 1) return false;
      if (!(ch === 0x20 || (ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5A))) return false;
    }
    return true;
  }

  rawRetry(raw, n, prev) {
    const bits = raw.slice(0, n);
    const check = (len) => {
      if (len < MIN_FRAME || residue(scratch, len) !== GOOD_RESIDUE || !(this.anyFrame ? saneAddr(scratch, len) : saneUi(scratch, len))) return null;
      return scratch.slice(0, len);
    };
    for (let p = 0; p < n; p++) {          // one bad bit
      bits[p] ^= 1;
      const r = check(decodeRawBits(bits, n, prev));
      bits[p] ^= 1;
      if (r) return r;
    }
    for (let p = 0; p + 1 < n; p++) {      // two adjacent bad bits
      bits[p] ^= 1; bits[p + 1] ^= 1;
      const r = check(decodeRawBits(bits, n, prev));
      bits[p] ^= 1; bits[p + 1] ^= 1;
      if (r) return r;
    }
    return null;
  }
}

module.exports = { Demodulator };
