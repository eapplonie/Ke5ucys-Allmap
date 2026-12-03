// Worker thread 1 of 2: the radio (rtl_tcp) and the BPSK demodulator.
// Soft symbols go straight to the framer worker through `out` (a MessagePort);
// status to the main thread once a second.
'use strict';
const { parentPort, workerData } = require('worker_threads');
const rtltcp = require('./rtltcp');
const { BpskDemod } = require('./hrit');

const wd = workerData;
const out = wd.out;
let clip = 0, samples = 0, sumSq = 0;
const demod = new BpskDemod(wd.rateHz, wd.symRate, (soft) => out.postMessage(soft, [soft.buffer]));
const conn = rtltcp.open({ port: wd.port, freqHz: wd.freqHz, rateHz: wd.rateHz, gainTenthsDb: wd.gainTenthsDb, biasTee: wd.biasTee }, {
  onFlowing: () => parentPort.postMessage({ t: 'flowing' }),
  onData: (u8) => {
    // input level, every 16th sample: how loud, and how often at the ends (overload)
    for (let i = 0; i < u8.length; i += 32) {
      const a = u8[i], b = u8[i + 1];
      if (a === 0 || a === 255 || b === 0 || b === 255) clip++;
      const x = a - 127.5, y = b - 127.5;
      sumSq += x * x + y * y; samples++;
    }
    demod.process(u8);
  },
  onBusy: () => parentPort.postMessage({ t: 'busy' }),
  onDead: (why) => parentPort.postMessage({ t: 'dead', why })
});
setInterval(() => {
  parentPort.postMessage({
    t: 'stat', carrierHz: Math.round(demod.frequencyHz()), lock: demod.lockAvg, carrierSnr: demod.carrierSnr, coarseLocked: demod.coarseLocked,
    symbols: demod.symbols, rms: samples ? Math.sqrt(sumSq / samples) : 0, clipPct: samples ? 100 * clip / samples : 0
  });
  clip = 0; samples = 0; sumSq = 0;
}, 1000);
parentPort.on('message', (m) => {
  if (m && m.cmd === 'stop') { conn.close(); setTimeout(() => process.exit(0), 400); }
});
