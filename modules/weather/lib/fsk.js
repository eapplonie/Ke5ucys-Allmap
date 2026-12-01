// FSK text modes on USB audio: RTTY (ITA2 / Baudot, start-stop) and SITOR-B /
// NAVTEX (CCIR 476 7-bit code, forward error correction by sending every
// character twice).
//
// Tone demodulation: the two tones are found automatically (AFC) - every 2 s
// the strongest pair of spectrum peaks the right shift apart, inside
// 300-3000 Hz - so the radio doesn't have to be tuned exactly. Each tone is
// mixed to 0 Hz and low-passed; mark power minus space power, over their sum,
// is the soft bit (+1 mark, -1 space).
'use strict';
const { lowpassTaps, ComplexDecimator } = require('./dsp');
const { fft } = require('./fft');

const DECIM = 4; // 12 kHz audio -> 3 kHz decision stream

class FskDemod {
  // opts: { rate, shift, baud, center (start guess), afc (true) }
  constructor(opts) {
    this.rate = opts.rate || 12000;
    this.shift = opts.shift; this.baud = opts.baud;
    this.center = opts.center || 1700;
    this.afc = opts.afc !== false;
    this.outRate = this.rate / DECIM;
    const cut = Math.min(0.45 / DECIM, (this.baud * 0.75) / this.rate);
    const taps = lowpassTaps(Math.round(this.rate / this.baud * 2) | 1, cut);
    this.fm = new ComplexDecimator(DECIM, taps); this.fs = new ComplexDecimator(DECIM, taps);
    this.pm = 0; this.ps = 0;
    this.specN = 4096; this.spec = new Float64Array(this.specN / 2); this.specBuf = []; this.specFrames = 0;
    this.level = 0;
  }
  setCenter(c) { this.center = c; }
  // Float32 audio in, Float32 soft decisions out (at outRate).
  process(audio) {
    if (this.afc) this.collectSpectrum(audio);
    const n = audio.length;
    const a = new Float32Array(2 * n), b = new Float32Array(2 * n);
    const wm = 2 * Math.PI * (this.center + this.shift / 2) / this.rate, ws = 2 * Math.PI * (this.center - this.shift / 2) / this.rate;
    let pm = this.pm, ps = this.ps;
    for (let i = 0; i < n; i++) {
      a[2 * i] = audio[i] * Math.cos(pm); a[2 * i + 1] = -audio[i] * Math.sin(pm);
      b[2 * i] = audio[i] * Math.cos(ps); b[2 * i + 1] = -audio[i] * Math.sin(ps);
      pm += wm; ps += ws;
      if (pm > Math.PI) pm -= 2 * Math.PI;
      if (ps > Math.PI) ps -= 2 * Math.PI;
    }
    this.pm = pm; this.ps = ps;
    const m = this.fm.process(a), s = this.fs.process(b);
    const out = new Float32Array(m.length >> 1);
    let lvl = 0;
    for (let i = 0; i < out.length; i++) {
      const em = m[2 * i] * m[2 * i] + m[2 * i + 1] * m[2 * i + 1];
      const es = s[2 * i] * s[2 * i] + s[2 * i + 1] * s[2 * i + 1];
      out[i] = (em - es) / (em + es + 1e-12);   // high tone = +1 (mark), low tone = -1 (space)
      lvl += Math.abs(out[i]);
    }
    if (out.length) this.level = this.level * 0.9 + 0.1 * (lvl / out.length);
    return out;
  }
  collectSpectrum(audio) {
    for (let i = 0; i < audio.length; i++) this.specBuf.push(audio[i]);
    while (this.specBuf.length >= this.specN) {
      const N = this.specN, buf = new Float64Array(2 * N);
      for (let i = 0; i < N; i++) buf[2 * i] = this.specBuf[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
      this.specBuf.splice(0, N);
      const X = fft(buf, new Float64Array(2 * N), N);
      for (let k = 0; k < N / 2; k++) this.spec[k] = this.spec[k] * 0.7 + (X[2 * k] * X[2 * k] + X[2 * k + 1] * X[2 * k + 1]) * 0.3;
      if (++this.specFrames % 6 === 0) this.retune();
    }
  }
  retune() {
    const N = this.specN, bin = this.rate / N;
    const d = Math.round(this.shift / bin);
    let best = -1, bestK = 0;
    const smooth = (k) => this.spec[k - 1] + this.spec[k] + this.spec[k + 1];
    for (let k = Math.round(300 / bin); k + d < Math.round(3000 / bin); k++) {
      const v = Math.min(smooth(k), smooth(k + d));   // both tones present
      if (v > best) { best = v; bestK = k; }
    }
    // only move to a pair clearly above the average level
    let avg = 0;
    for (let k = Math.round(300 / bin); k < Math.round(3000 / bin); k++) avg += this.spec[k];
    avg /= Math.round(3000 / bin) - Math.round(300 / bin);
    if (best > avg * 3 * 4) this.center = (bestK + d / 2) * bin;
  }
}

// ---------------------------------------------------------------- RTTY (ITA2)
const ITA2_LTRS = ['\0', 'E', '\n', 'A', ' ', 'S', 'I', 'U', '\r', 'D', 'R', 'J', 'N', 'F', 'C', 'K', 'T', 'Z', 'L', 'W', 'H', 'Y', 'P', 'Q', 'O', 'B', 'G', null, 'M', 'X', 'V', null];
const ITA2_FIGS = ['\0', '3', '\n', '-', ' ', '\'', '8', '7', '\r', '$', '4', '\x07', ',', '!', ':', '(', '5', '+', ')', '2', '#', '6', '0', '1', '9', '?', '&', null, '.', '/', '=', null];
const ITA2_FIGS_CODE = 27, ITA2_LTRS_CODE = 31;

class RttyDecoder {
  // opts: { rate (decision rate), baud, reverse }
  constructor(opts, onChar) {
    this.rate = opts.rate; this.baud = opts.baud; this.reverse = !!opts.reverse;
    this.spb = this.rate / this.baud;
    this.onChar = onChar;
    this.state = 'wait'; this.prev = 1; this.t = 0; this.bits = 0; this.nbit = 0; this.figs = false;
    this.good = 0; this.bad = 0;
  }
  process(d) {
    for (let i = 0; i < d.length; i++) {
      const v = this.reverse ? -d[i] : d[i];
      if (this.state === 'wait') {
        if (this.prev > 0 && v <= 0) { this.state = 'start'; this.t = 0; }
        this.prev = v;
        continue;
      }
      this.t++;
      if (this.state === 'start') {
        if (this.t >= this.spb / 2) {
          if (v > 0) { this.state = 'wait'; this.prev = v; continue; } // glitch, not a start bit
          this.state = 'data'; this.t = 0; this.bits = 0; this.nbit = 0;
        }
        continue;
      }
      if (this.t >= this.spb) {
        this.t -= this.spb;
        if (this.state === 'data') {
          if (v > 0) this.bits |= 1 << this.nbit;
          if (++this.nbit === 5) this.state = 'stop';
        } else { // stop bit: must be mark
          if (v > 0) { this.good++; this.char(this.bits); } else this.bad++;
          this.state = 'wait'; this.prev = v;
        }
      }
    }
  }
  char(code) {
    if (code === ITA2_FIGS_CODE) { this.figs = true; return; }
    if (code === ITA2_LTRS_CODE) { this.figs = false; return; }
    const c = (this.figs ? ITA2_FIGS : ITA2_LTRS)[code];
    if (c === ' ') this.figs = false; // unshift on space
    if (c && c !== '\0') this.onChar(c);
  }
}

// ------------------------------------------------- SITOR-B / NAVTEX (CCIR 476)
// Code words: 7 bits, sent least significant bit first, mark (B) = 1; every
// valid word has exactly four 1s. Table: ITU-R M.476/M.625 (as in fldigi's
// navtex.cxx).
const SITOR_LTRS = {}, SITOR_FIGS = {};
[[0x17, 'J', '\''], [0x1b, 'F', '!'], [0x1d, 'C', ':'], [0x1e, 'K', '('], [0x27, 'W', '2'], [0x2b, 'Y', '6'], [0x2d, 'P', '0'],
 [0x2e, 'Q', '1'], [0x35, 'G', '&'], [0x39, 'M', '.'], [0x3a, 'X', '/'], [0x3c, 'V', ';'], [0x47, 'A', '-'], [0x4b, 'S', '\x07'],
 [0x4d, 'I', '8'], [0x4e, 'U', '7'], [0x53, 'D', '$'], [0x55, 'R', '4'], [0x56, 'E', '3'], [0x59, 'N', ','], [0x5c, ' ', ' '],
 [0x63, 'Z', '"'], [0x65, 'L', ')'], [0x69, 'H', '#'], [0x6c, '\n', '\n'], [0x71, 'O', '9'], [0x72, 'B', '?'], [0x74, 'T', '5'],
 [0x78, '\r', '\r']].forEach(([c, l, f]) => { SITOR_LTRS[c] = l; SITOR_FIGS[c] = f; });
const S_LTRS = 0x5a, S_FIGS = 0x36, S_ALPHA = 0x0f, S_BETA = 0x33, S_REP = 0x66, S_CHAR32 = 0x6a;
const VALID = new Uint8Array(128);
for (let c = 0; c < 128; c++) { let n = 0; for (let b = 0; b < 7; b++) if (c & (1 << b)) n++; VALID[c] = n === 4 ? 1 : 0; }

class SitorDecoder {
  // Synchronous 100 baud. opts: { rate (decision rate) }
  constructor(opts, onChar, onSync) {
    this.rate = opts.rate; this.spb = this.rate / 100;
    this.onChar = onChar; this.onSync = onSync || (() => {});
    // bit clock: early/late on transitions
    this.phase = 0; this.prev = 0;
    this.bits = [];          // hard bits (1 = high tone)
    this.locked = false; this.offset = 0; this.invert = false;
    this.next = 0;           // index (in bits) of the next character to read, while locked
    this.chars = []; this.out = 0; this.figs = false;
    this.errWindow = [];
    this.sinceSearch = 0;
  }
  process(d) {
    for (let i = 0; i < d.length; i++) {
      const v = d[i];
      // transition: nudge the bit clock so transitions land at phase 0
      if ((v > 0) !== (this.prev > 0)) {
        const err = this.phase < this.spb / 2 ? this.phase : this.phase - this.spb;
        this.phase -= err * 0.1;
      }
      this.prev = v;
      this.phase += 1;
      if (this.phase >= this.spb / 2 && !this.sampled) { this.sampled = true; this.bit(v > 0 ? 1 : 0); }
      if (this.phase >= this.spb) { this.phase -= this.spb; this.sampled = false; }
    }
  }
  bit(b) {
    this.bits.push(b);
    if (this.bits.length > 4000) { const cut = this.bits.length - 2000; this.bits.splice(0, cut); this.next -= cut; }
    if (!this.locked) {
      if (++this.sinceSearch >= 70 && this.bits.length >= 280) { this.sinceSearch = 0; this.search(); }
      return;
    }
    while (this.next + 7 <= this.bits.length) {
      this.chars.push(this.word(this.next));
      this.next += 7;
      this.emit();
    }
  }
  word(at) {
    let c = 0;
    for (let k = 0; k < 7; k++) if (this.bits[at + k] ^ (this.invert ? 1 : 0)) c |= 1 << k;
    return c;
  }
  // Try every bit offset (0..13: 7 for the character, x2 for DX/RX) and both
  // tone polarities over the last 280 bits; pick the one where characters are
  // valid and each DX character matches its repeat 5 characters later.
  search() {
    const end = this.bits.length;
    let best = null;
    for (const inv of [false, true]) {
      this.invert = inv;
      for (let off = 0; off < 14; off++) {
        const start = end - 280 + off;
        const cs = [];
        for (let at = start; at + 7 <= end; at += 7) cs.push(this.word(at));
        let score = 0;
        for (let j = 0; j < cs.length; j++) if (VALID[cs[j]]) score++;
        for (let j = 0; j + 5 < cs.length; j += 2) if (VALID[cs[j]] && cs[j] === cs[j + 5]) score += 2;
        if (!best || score > best.score) best = { score, inv, start };
      }
    }
    // 40 characters, 20 pairs: need most of them right
    if (best.score >= 70) {
      this.invert = best.inv; this.locked = true;
      // read from the earliest position still buffered with the same
      // alignment (14 bits = one DX/RX pair), so nothing before the lock is lost
      let at = best.start;
      while (at - 14 >= 0) at -= 14;
      this.chars = []; this.out = 0; this.next = at; this.errWindow = []; this.pendingErr = 0;
      this.onSync(true);
    } else this.invert = false;
  }
  emit() {
    // DX at even index j, its repeat (RX) at j + 5
    while (this.out + 5 < this.chars.length) {
      const dx = this.chars[this.out], rx = this.chars[this.out + 5];
      this.out += 2;
      let c = VALID[dx] ? dx : VALID[rx] ? rx : -1;
      const ok = VALID[dx] || VALID[rx];
      this.errWindow.push(ok ? 0 : 1);
      if (this.errWindow.length > 30) this.errWindow.shift();
      if (this.errWindow.length === 30 && this.errWindow.reduce((a, b) => a + b, 0) > 12) {
        this.locked = false; this.started = false; this.goodRun = 0; this.held = []; this.pendingErr = 0; this.onSync(false); return;      // lost it: search again
      }
      if (!this.started) {
        this.goodRun = c < 0 ? 0 : (this.goodRun || 0) + 1;
        if (this.goodRun < 3) { if (c >= 0) (this.held = this.held || []).push(c); else this.held = []; continue; }
        this.started = true; this.pendingErr = 0;
        const held = this.held || []; this.held = [];
        held.forEach((h) => this.sym(h));
      }
      if (c < 0) { this.pendingErr++; continue; }
      for (; this.pendingErr > 0; this.pendingErr--) this.onChar('_');
      this.sym(c);
    }
    if (this.out > 2000) { this.chars.splice(0, this.out); this.out = 0; }
  }
  sym(c) {
    {
      if (c === S_ALPHA || c === S_BETA || c === S_REP || c === S_CHAR32) return; // phasing / idle
      if (c === S_LTRS) { this.figs = false; return; }
      if (c === S_FIGS) { this.figs = true; return; }
      const ch = (this.figs ? SITOR_FIGS : SITOR_LTRS)[c];
      if (ch) this.onChar(ch);
    }
  }
}

module.exports = { FskDemod, RttyDecoder, SitorDecoder, ITA2_LTRS, ITA2_FIGS, SITOR_LTRS, SITOR_FIGS, S_LTRS, S_FIGS, S_ALPHA, S_REP, VALID };
