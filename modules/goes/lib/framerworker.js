// Worker thread 2 of 2: soft symbols (from the demodulator worker) -> sync,
// Viterbi, derandomize, Reed-Solomon -> good VCDUs to the main thread, in
// batches (n x 892 bytes), with status once a second.
'use strict';
const { parentPort, workerData } = require('worker_threads');
const { Framer } = require('./hrit');

let batch = [];
const fr = new Framer((v) => batch.push(v));
workerData.in.on('message', (soft) => fr.push(soft));
setInterval(() => {
  if (!batch.length) return;
  const buf = new Uint8Array(batch.length * 892);
  batch.forEach((v, i) => buf.set(v, i * 892));
  batch = [];
  parentPort.postMessage({ t: 'vcdus', buf }, [buf.buffer]);
}, 200);
setInterval(() => {
  parentPort.postMessage({ t: 'stat', frames: fr.frames, bad: fr.bad, ber: fr.ber, rsFixed: fr.rsFixed, dual: fr.dual, synced: fr.variant >= 0, lastGood: fr.lastGood });
}, 1000);
parentPort.on('message', (m) => { if (m && m.cmd === 'stop') process.exit(0); });
