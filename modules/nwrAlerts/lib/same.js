// SAME (Specific Area Message Encoding) decoder - the digital header NOAA
// Weather Radio (and the Emergency Alert System) sends ahead of every alert:
//
//   AFSK, 520.83 baud: mark (1) 2083.3 Hz, space (0) 1562.5 Hz; bytes sent
//   least significant bit first, no start / stop bits; 16 bytes of 0xAB
//   preamble, then the header text, sent 3 times about a second apart:
//     ZCZC-ORG-EEE-PSSCCC-PSSCCC+TTTT-JJJHHMM-LLLLLLLL-
//   then the 1050 Hz attention tone (8 - 25 s), the spoken message, and
//   "NNNN" (end of message) 3 times.
//
//   new SameDecoder(rate, { onHeader(text, copies, agreeing), onEom(), onTone(on) })
//   dec.process(Float32Array audio)
// The three copies are compared character by character (majority), so a
// header gets through when no single copy did. Written here from the
// NWS / FCC (47 CFR 11.31) description.
'use strict';

const BAUD = 3125 / 6;               // 520.833...
const MARK = 4 * BAUD, SPACE = 3 * BAUD;
const HEADER_RE = /ZCZC-([A-Z]{3})-([A-Z0-9?]{3})-(\d{6}(?:-\d{6})*)\+(\d{4})-(\d{7})-([^-]{1,8})-/;

class SameDecoder {
  constructor(rate, hooks) {
    this.rate = rate; this.hooks = hooks || {};
    this.L = Math.round(rate / BAUD);                       // samples a bit
    // ring of the mixed products (mark re/im, space re/im) over the last bit
    this.ring = [new Float64Array(this.L), new Float64Array(this.L), new Float64Array(this.L), new Float64Array(this.L)];
    this.sums = [0, 0, 0, 0]; this.ri = 0;
    this.mph = 0; this.sph = 0;
    this.mstep = 2 * Math.PI * MARK / rate; this.sstep = 2 * Math.PI * SPACE / rate;
    this.prevD = 0; this.clock = 0; this.clockStep = BAUD / rate;
    this.shift = 0; this.synced = false; this.bitCount = 0; this.preamble = 0;
    this.text = ''; this.bad = 0;
    this.group = []; this.groupTimer = 0; this.samples = 0;
    // 1050 Hz attention tone: Goertzel on 50 ms blocks
    this.tBlock = Math.round(rate * 0.05); this.tBuf = new Float64Array(this.tBlock); this.tPos = 0;
    this.toneRun = 0; this.toneOn = false;
    this.level = 0;
  }
  process(a) {
    const L = this.L, r = this.ring, s = this.sums;
    for (let n = 0; n < a.length; n++) {
      const x = a[n];
      this.samples++;
      const ax = x < 0 ? -x : x;
      this.level = ax > this.level ? ax : this.level * 0.9997;   // peak, falls back over about 0.15 s
      // sliding one-bit correlators against the two tones
      const mc = x * Math.cos(this.mph), ms = x * Math.sin(this.mph), sc = x * Math.cos(this.sph), ss = x * Math.sin(this.sph);
      this.mph += this.mstep; if (this.mph > 6.283185307179586) this.mph -= 6.283185307179586;
      this.sph += this.sstep; if (this.sph > 6.283185307179586) this.sph -= 6.283185307179586;
      const i = this.ri;
      s[0] += mc - r[0][i]; r[0][i] = mc;
      s[1] += ms - r[1][i]; r[1][i] = ms;
      s[2] += sc - r[2][i]; r[2][i] = sc;
      s[3] += ss - r[3][i]; r[3][i] = ss;
      this.ri = i + 1 === L ? 0 : i + 1;
      const d = (s[0] * s[0] + s[1] * s[1]) - (s[2] * s[2] + s[3] * s[3]);
      // bit clock: a tone change crosses zero half a bit into the window;
      // the bit is read half a bit after that (window then all in one bit)
      if ((d > 0) !== (this.prevD > 0)) this.clock += (0.5 - this.clock) * 0.3;
      this.prevD = d;
      this.clock += this.clockStep;
      if (this.clock >= 1) { this.clock -= 1; this.bit(d > 0 ? 1 : 0); }
      // attention tone
      this.tBuf[this.tPos++] = x;
      if (this.tPos === this.tBlock) { this.tPos = 0; this.toneCheck(); }
    }
    // a group of copies closes 3 s after the last one
    if (this.group.length && this.samples - this.groupTimer > this.rate * 3) this.closeGroup();
  }
  bit(b) {
    this.shift = ((this.shift >> 1) | (b << 7)) & 0xff;
    if (!this.synced) {
      // byte sync on the preamble: 0xAB, and 0xAB again 8 bits later
      if (this.shift === 0xab) {
        if (this.preamble > 0 && this.bitCount === 7) { this.synced = true; this.bitCount = 0; this.text = ''; this.bad = 0; return; }
        this.preamble = 1; this.bitCount = 0; return;
      }
      if (this.preamble) { this.bitCount++; if (this.bitCount > 8) { this.preamble = 0; this.bitCount = 0; } }
      return;
    }
    if (++this.bitCount < 8) return;
    this.bitCount = 0;
    const c = this.shift;
    if (c === 0xab && !this.text) return;                       // still preamble
    if (c >= 0x20 && c < 0x7f) { this.text += String.fromCharCode(c); this.bad = 0; }
    else if (this.text) { this.text += '?'; this.bad++; }
    else { this.bad++; }
    const t = this.text;
    if (this.bad > 3 || t.length > 268 || HEADER_RE.test(t) || /NNNN$/.test(t)) this.endBurst();
  }
  endBurst() {
    const t = this.text.replace(/\?+$/, '');
    this.synced = false; this.preamble = 0; this.bitCount = 0; this.text = '';
    if (t.length < 4) return;
    if (t.startsWith('NNNN') || /^N?NNN/.test(t)) { if (this.hooks.onEom) this.hooks.onEom(); return; }
    if (!/^Z?C?ZC/.test(t) && t.indexOf('ZCZC') < 0 && t.length < 20) return;
    this.group.push(t);
    this.groupTimer = this.samples;
    if (this.group.length >= 3) this.closeGroup();
  }
  closeGroup() {
    const copies = this.group; this.group = [];
    // two identical good copies, or the character-by-character majority, or any good copy
    const good = copies.map((c) => (HEADER_RE.exec(c) || [])[0]).filter(Boolean);
    let header = null;
    for (const g of good) if (good.filter((x) => x === g).length >= 2) { header = g; break; }
    if (!header && copies.length >= 2) {
      const n = Math.max(...copies.map((c) => c.length));
      let m = '';
      for (let i = 0; i < n; i++) {
        const votes = {};
        for (const c of copies) if (c[i] && c[i] !== '?') votes[c[i]] = (votes[c[i]] || 0) + 1;
        const best = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0];
        m += best || '?';
      }
      const mm = HEADER_RE.exec(m);
      if (mm) header = mm[0];
    }
    if (!header && good.length) header = good[0];
    // how many copies say exactly this (1 = only one copy got through - less sure)
    const agree = good.filter((x) => x === header).length;
    if (header && this.hooks.onHeader) this.hooks.onHeader(header, copies.length, Math.max(1, agree));
  }
  toneCheck() {
    // 1050 Hz power against the block's total power
    const N = this.tBlock, k = 2 * Math.cos(2 * Math.PI * 1050 / this.rate);
    let s1 = 0, s2 = 0, tot = 0;
    for (let i = 0; i < N; i++) { const x = this.tBuf[i]; const s0 = x + k * s1 - s2; s2 = s1; s1 = s0; tot += x * x; }
    const p = (s1 * s1 + s2 * s2 - k * s1 * s2) / (N * N / 4);
    const frac = tot > 0 ? p / (tot / N * 2) : 0;
    if (frac > 0.25 && tot / N > 1e-5) this.toneRun++; else this.toneRun = Math.max(0, this.toneRun - 2);
    if (!this.toneOn && this.toneRun >= 20) { this.toneOn = true; if (this.hooks.onTone) this.hooks.onTone(true); }        // 1 s of it
    if (this.toneOn && this.toneRun === 0) { this.toneOn = false; if (this.hooks.onTone) this.hooks.onTone(false); }
  }
}

// For tests: header text -> AFSK audio (3 copies, 1 s apart).
function encode(text, rate, copies) {
  const bytes = [];
  const one = () => { for (let i = 0; i < 16; i++) bytes.push(0xab); for (const ch of text) bytes.push(ch.charCodeAt(0)); };
  const out = [];
  let ph = 0, t = 0, bitIndex = 0;
  for (let c = 0; c < (copies || 3); c++) {
    bytes.length = 0; one();
    for (const by of bytes) for (let b = 0; b < 8; b++) {
      const f = (by >> b) & 1 ? MARK : SPACE;
      const end = (bitIndex + 1) * rate / BAUD;
      while (t < end) { out.push(0.5 * Math.sin(ph)); ph += 2 * Math.PI * f / rate; t++; }
      bitIndex++;
    }
    const gap = Math.round(rate * 1.0);
    for (let i = 0; i < gap; i++) { out.push(0); t++; }
    bitIndex = Math.ceil(t * BAUD / rate);
  }
  return Float32Array.from(out);
}

module.exports = { SameDecoder, encode, HEADER_RE, BAUD, MARK, SPACE };
