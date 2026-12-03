// 1200 baud Bell 202 AFSK modulator: AX.25 frame (with FCS) -> 16-bit PCM.
// HDLC framing: flags (0x7E, never bit-stuffed) for the TX delay preamble,
// the frame LSB-first with a 0 stuffed after five 1s, closing flags. NRZI:
// a 0 bit switches tone, a 1 bit keeps it. Tones come from one phase-
// continuous oscillator (no clicks at tone changes), mark 1200 / space 2200.
'use strict';

const BAUD = 1200, MARK = 1200, SPACE = 2200;

function frameBits(frame, preFlags, postFlags) {
  const bits = [];
  const flag = () => { for (let i = 0; i < 8; i++) bits.push((0x7E >> i) & 1); };
  for (let i = 0; i < preFlags; i++) flag();
  let ones = 0;
  for (const byte of frame) {
    for (let i = 0; i < 8; i++) {
      const b = (byte >> i) & 1;
      bits.push(b);
      if (b) {
        if (++ones === 5) { bits.push(0); ones = 0; }
      } else ones = 0;
    }
  }
  for (let i = 0; i < postFlags; i++) flag();
  return bits;
}

// opts: rate (Hz), txDelayMs (preamble length), tailMs, amplitude (0..1)
function modulate(frame, opts = {}) {
  const rate = opts.rate || 48000;
  const amp = Math.max(0, Math.min(1, opts.amplitude == null ? 0.5 : opts.amplitude));
  const preFlags = Math.max(1, Math.ceil(((opts.txDelayMs == null ? 300 : opts.txDelayMs) / 1000) * BAUD / 8));
  const postFlags = Math.max(2, Math.ceil(((opts.tailMs == null ? 30 : opts.tailMs) / 1000) * BAUD / 8));
  const bits = frameBits(frame, preFlags, postFlags);

  const total = Math.ceil(bits.length * rate / BAUD);
  const pcm = Buffer.alloc(total * 2);
  let tone = MARK, phase = 0, n = 0;
  const peak = 32767 * amp;
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === 0) tone = tone === MARK ? SPACE : MARK;
    const end = Math.round((i + 1) * rate / BAUD);
    const inc = 2 * Math.PI * tone / rate;
    for (; n < end && n < total; n++) {
      pcm.writeInt16LE(Math.round(Math.sin(phase) * peak), n * 2);
      phase += inc;
      if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    }
  }
  return pcm;
}

// Seconds of audio modulate() will produce for this frame (used to bound PTT).
function airtime(frame, opts = {}) {
  const preFlags = Math.max(1, Math.ceil(((opts.txDelayMs == null ? 300 : opts.txDelayMs) / 1000) * BAUD / 8));
  const postFlags = Math.max(2, Math.ceil(((opts.tailMs == null ? 30 : opts.tailMs) / 1000) * BAUD / 8));
  return frameBits(frame, preFlags, postFlags).length / BAUD;
}

module.exports = { modulate, airtime };
