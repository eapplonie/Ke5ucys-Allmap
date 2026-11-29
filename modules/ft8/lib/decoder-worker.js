'use strict';
// Runs the FT8 decoder off the main thread. Message in:
//   { id, samples: Float32Array (12 kHz, from the slot start), nfa, nfb, nfqso }
// Message out: { id, decodes: [{ snr, dt, freq, payload (hex), quality }], ms, error }
const { parentPort } = require('worker_threads');
const { DecodeMode, FT8 } = require('./ft8-modem');

const decoder = new DecodeMode(FT8);
parentPort.on('message', (job) => {
  const t0 = Date.now();
  let decodes = [], error = null;
  try {
    decodes = decoder.decode(job.samples, { nfa: job.nfa, nfb: job.nfb, nfqso: job.nfqso });
  } catch (e) { error = e.message; }
  parentPort.postMessage({ id: job.id, decodes, ms: Date.now() - t0, error });
});
