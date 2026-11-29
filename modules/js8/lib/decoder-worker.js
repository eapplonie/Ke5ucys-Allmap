'use strict';
// Runs the JS8 decoders off the main thread. Message in:
//   { id, mode: 'normal'|'fast'|'turbo'|'slow', samples: Float32Array (12 kHz, from the
//     cycle start), nfa, nfb, nfqso }
// Message out: { id, mode, decodes: [...], ms }
const { parentPort } = require('worker_threads');
const { DecodeMode, MODES } = require('./js8-modem');

const decoders = {};
parentPort.on('message', (job) => {
  const t0 = Date.now();
  let decodes = [], error = null;
  try {
    const md = MODES[job.mode];
    if (!decoders[job.mode]) decoders[job.mode] = new DecodeMode(md);
    decodes = decoders[job.mode].decode(job.samples, { nfa: job.nfa, nfb: job.nfb, nfqso: job.nfqso });
  } catch (e) { error = e.message; }
  parentPort.postMessage({ id: job.id, mode: job.mode, decodes, ms: Date.now() - t0, error });
});
