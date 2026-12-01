// Radiofax (WEFAX) receiver: USB audio -> grayscale chart images.
//
// The transmitter's tone is 1500 Hz for black and 2300 Hz for white (the dial
// is set 1.9 kHz below the station's carrier). A broadcast is:
//   start tone  - the picture signal toggling black/white at 300 Hz (IOC 576)
//                 or 675 Hz (IOC 288), 3-5 s
//   phasing     - ~30 s of lines that are one level with a short pulse that
//                 marks where each line starts
//   picture     - 120 lines a minute (0.5 s each), IOC 576 = 1809 pixels wide
//   stop tone   - 450 Hz toggling, then black
// Lines are cut from the signal by time; the phasing pulse sets where a line
// starts, and how the pulse drifts across the phasing lines corrects slant
// (a sample-rate difference between the station and us).
'use strict';
const { lowpassTaps, ComplexDecimator, goertzel } = require('./dsp');

const START_TONE = { 576: 300, 288: 675 };
const STOP_TONE = 450;

class WefaxDecoder {
  // opts: { rate (audio, 12000), lpm (120), ioc (576), slantPpm (0), maxLines, autoStart (true) }
  // hooks: { onStatus(text), onStart(meta), onLine(Uint8Array), onDone(image) }
  constructor(opts, hooks) {
    this.rate = opts.rate || 12000;
    this.lpm = opts.lpm || 120;
    this.ioc = opts.ioc || 576;
    this.width = Math.round(Math.PI * this.ioc);
    this.slantPpm = opts.slantPpm || 0;
    this.maxLines = opts.maxLines || 2600;
    this.autoStart = opts.autoStart !== false;
    this.hooks = hooks || {};
    this.ph = 0; this.dph = -2 * Math.PI * 1900 / this.rate;
    this.lp = new ComplexDecimator(1, lowpassTaps(63, 1000 / this.rate));
    this.prevRe = 1; this.prevIm = 0;
    this.blockLen = Math.round(this.rate / 2);
    this.block = new Float32Array(this.blockLen); this.blockPos = 0;
    this.startHits = 0; this.stopHits = 0;
    this.state = 'idle';       // idle | phasing | picture
    this.resetLine();
  }

  resetLine() {
    this.samplesPerLine = this.rate * 60 / this.lpm * (1 + this.slantPpm * 1e-6);
    this.lineBuf = []; this.lineAcc = 0;
    this.phasing = []; this.phasingLines = []; this.nonPhasing = 0;
    this.lines = []; this.skip = 0;
  }

  status(t) { if (this.hooks.onStatus) this.hooks.onStatus(t); }

  // Called with Float32Array audio at `rate`.
  process(audio) {
    const n = audio.length;
    const iq = new Float32Array(2 * n);
    let p = this.ph;
    for (let i = 0; i < n; i++) {
      iq[2 * i] = audio[i] * Math.cos(p); iq[2 * i + 1] = audio[i] * Math.sin(p);
      p += this.dph; if (p < -Math.PI) p += 2 * Math.PI;
    }
    this.ph = p;
    const z = this.lp.process(iq);
    const k = this.rate / (2 * Math.PI);
    for (let i = 0; i < n; i++) {
      const re = z[2 * i], im = z[2 * i + 1];
      // instantaneous frequency from the phase step
      const dRe = re * this.prevRe + im * this.prevIm, dIm = im * this.prevRe - re * this.prevIm;
      this.prevRe = re; this.prevIm = im;
      const f = Math.atan2(dIm, dRe) * k + 1900;
      let v = (f - 1500) / 800;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      this.sample(v);
    }
  }

  sample(v) {
    this.n = (this.n || 0) + 1;
    this.block[this.blockPos++] = v;
    if (this.blockPos === this.blockLen) { this.blockPos = 0; this.checkTones(); }
    if (this.state === 'idle') return;
    if (this.skip > 0) { this.skip--; return; }
    this.lineBuf.push(v);
    if (this.lineBuf.length >= this.samplesPerLine - this.lineAcc) {
      // whole line collected; carry the fractional part into the next one
      const exact = this.samplesPerLine - this.lineAcc;
      const take = this.lineBuf.length;
      this.lineAcc = take - exact;
      this.line(this.lineBuf);
      this.lineBuf = [];
    }
  }

  // Power share of the start / stop tones in the last half second.
  checkTones() {
    const b = this.block;
    let mean = 0;
    for (let i = 0; i < b.length; i++) mean += b[i];
    mean /= b.length;
    const d = new Float32Array(b.length);
    let e = 0;
    for (let i = 0; i < b.length; i++) { d[i] = b[i] - mean; e += d[i] * d[i]; }
    if (e < 1e-6) { this.startHits = this.stopHits = 0; return; }
    const norm = e * b.length / 2;
    const start = goertzel(d, START_TONE[this.ioc], this.rate) / norm;
    const stop = goertzel(d, STOP_TONE, this.rate) / norm;
    this.startHits = start > 0.4 ? this.startHits + 1 : 0;
    this.stopHits = stop > 0.4 ? this.stopHits + 1 : 0;
    if (this.startHits === 2 && this.autoStart && this.state !== 'phasing') {
      if (this.state === 'picture') this.finish('a new chart started');
      this.begin('start tone');
    }
    if (this.stopHits === 2 && this.state === 'picture') this.finish('stop tone');
  }

  begin(why) {
    this.resetLine();
    this.state = 'phasing';
    this.started = Date.now();
    this.startSample = this.n || 0;
    this.status(`Fax: ${why} - phasing`);
  }

  // Start a picture right away, with no start tone / phasing (tuned in late).
  startNow() {
    if (this.state === 'picture') this.finish('restarted');
    this.resetLine();
    this.started = Date.now();
    this.enterPicture('started by hand');
  }

  stopNow() { if (this.state !== 'idle') this.finish('stopped by hand'); }

  enterPicture(why) {
    this.state = 'picture';
    if (this.hooks.onStart) this.hooks.onStart({ width: this.width, lpm: this.lpm, ioc: this.ioc, started: this.started });
    this.status(`Fax: receiving (${why})`);
  }

  // Resample one line of tone values to `width` pixels.
  toPixels(samples) {
    const w = this.width, out = new Uint8Array(w), n = samples.length;
    for (let x = 0; x < w; x++) {
      const a = Math.floor(x * n / w), b = Math.max(a + 1, Math.floor((x + 1) * n / w));
      let s = 0;
      for (let i = a; i < b; i++) s += samples[i];
      out[x] = Math.round(255 * s / (b - a));
    }
    return out;
  }

  line(samples) {
    const px = this.toPixels(samples);
    if (this.state === 'phasing') return this.phasingLine(px, samples.length);
    this.lines.push(px);
    if (this.hooks.onLine) this.hooks.onLine(px);
    if (this.lines.length >= this.maxLines) this.finish('maximum length');
  }

  // A phasing line: one level across, with one short pulse of the other.
  // The line is searched as a circle (a pulse can straddle the line edge);
  // what's recorded is where the pulse starts - the picture line starts there.
  phasingLine(px, nSamples) {
    const w = px.length;
    const sorted = Array.from(px).sort((a, b) => a - b);
    const median = sorted[w >> 1];
    const off = (x) => Math.abs(px[x % w] - median) > 100;
    let base = 0;
    while (base < w && off(base)) base++;          // begin the scan on a non-pulse pixel
    let best = null, runStart = -1;
    if (base < w) {
      for (let i = 0; i <= w; i++) {
        const x = base + i, o = i < w && off(x);
        if (o && runStart < 0) runStart = x;
        if (!o && runStart >= 0) {
          const len = x - runStart;
          if (!best || len > best.len) best = { start: runStart % w, len };
          runStart = -1;
        }
      }
    }
    const looks = best && best.len > w * 0.02 && best.len < w * 0.12;
    if (looks) { this.phasing.push(best.start); this.phasingLines.push(px); this.nonPhasing = 0; }
    else this.nonPhasing++;
    const elapsed = ((this.n || 0) - this.startSample) / this.rate;
    // phasing over: a few lines in a row that aren't phasing, after some that were
    if ((this.phasing.length >= 6 && this.nonPhasing >= 2) || elapsed > 45 || (this.phasing.length === 0 && this.nonPhasing > 90)) {
      this.align(nSamples);
    }
  }

  // How far line b is shifted from line a (pixels, sub-pixel), searched
  // within +-maxShift - whole-line circular correlation, so noise on any one
  // pixel hardly matters.
  shiftBetween(a, b, maxShift) {
    const w = a.length;
    let ma = 0, mb = 0;
    for (let x = 0; x < w; x++) { ma += a[x]; mb += b[x]; }
    ma /= w; mb /= w;
    const c = [];
    for (let s = -maxShift; s <= maxShift; s++) {
      let acc = 0;
      for (let x = 0; x < w; x++) acc += (a[x] - ma) * (b[((x + s) % w + w) % w] - mb);
      c.push(acc);
    }
    let k = 0;
    for (let i = 1; i < c.length; i++) if (c[i] > c[k]) k = i;
    let frac = 0;
    if (k > 0 && k < c.length - 1) { const d = c[k - 1] - 2 * c[k] + c[k + 1]; if (d < 0) frac = 0.5 * (c[k - 1] - c[k + 1]) / d; }
    return k - maxShift + frac;
  }

  // Line start from where the pulses began; slant from how the phasing lines
  // drift against each other.
  align(nSamples) {
    // the first and last phasing lines can be partly something else
    const lines = this.phasingLines.slice(2, -1), starts = this.phasing.slice(2, -1);
    const w = this.width;
    let note = 'no phasing seen';
    if (lines.length >= 4) {
      // drift of each phasing line against one reference (not line to line,
      // which would add up the noise): first against line 0, then against
      // the average of all lines lined up by that first pass
      const first = lines.map((l) => this.shiftBetween(lines[0], l, 40));
      const ref = new Float64Array(w);
      lines.forEach((l, i) => { const sh = Math.round(first[i]); for (let x = 0; x < w; x++) ref[x] += l[((x + sh) % w + w) % w]; });
      const pos = lines.map((l) => this.shiftBetween(ref, l, 40));
      // straight-line fit, then again without lines more than 1 px off it
      const fit = (idx) => {
        let sx = 0, sy = 0, sxx = 0, sxy = 0;
        idx.forEach((x) => { const y = pos[x]; sx += x; sy += y; sxx += x * x; sxy += x * y; });
        const m = idx.length, slope = (m * sxy - sx * sy) / (m * sxx - sx * sx || 1);
        return { slope, icpt: (sy - slope * sx) / m };
      };
      let idx = pos.map((_, i) => i);
      let f = fit(idx);
      const kept = idx.filter((i) => Math.abs(pos[i] - (f.icpt + f.slope * i)) <= 1);
      if (kept.length >= 4) { idx = kept; f = fit(idx); }
      const m = pos.length;
      const slope = f.slope;   // pixels per line
      // the pulse start, with the drift taken out, averaged over the lines
      // (circular mean, a start can sit either side of the line edge)
      let cx = 0, cy = 0;
      starts.forEach((st, i) => { const a = 2 * Math.PI * (st - slope * i) / w; cx += Math.cos(a); cy += Math.sin(a); });
      const start0 = (Math.atan2(cy, cx) / (2 * Math.PI)) * w;
      // drift of `slope` px per line = our line length is off by slope/w
      if (Math.abs(slope) < w * 0.01) this.samplesPerLine *= (1 + slope / w);
      // the next line is line number (m - 1) + nonPhasing + 1 after the first used one
      const nextIdx = m + this.nonPhasing;
      const startPx = (((start0 + slope * nextIdx) % w) + w) % w;
      this.skip = Math.round(startPx / w * nSamples);
      note = `aligned${Math.abs(slope) > 0.02 ? `, slant corrected ${(slope / w * 1e6).toFixed(0)} ppm` : ''}`;
    }
    this.lineBuf = []; this.lineAcc = 0;
    this.enterPicture(note);
  }

  finish(why) {
    const lines = this.lines;
    this.state = 'idle';
    this.lines = [];
    this.lineBuf = [];
    if (lines.length < 20) { this.status(`Fax: ${why} - too short, dropped`); return; }
    const pixels = new Uint8Array(this.width * lines.length);
    lines.forEach((l, y) => pixels.set(l, y * this.width));
    this.status(`Fax: chart done (${lines.length} lines, ${why})`);
    if (this.hooks.onDone) this.hooks.onDone({ width: this.width, height: lines.length, pixels, started: this.started, ended: Date.now(), why });
  }
}

module.exports = { WefaxDecoder };
