// The ARDOP modem Ke5ucy's Allmap ships: ardopcf (MIT licence, Rick Muething,
// John Wiseman, Peter LaRue - https://github.com/pflarue/ardop), started for
// one Winlink connection on the sound cards picked in Radio setup and stopped
// after it. No PTT options are given to it: it asks the host to key
// ("PTT TRUE" / "PTT FALSE" on the command port) and the Winlink connection
// keys the radio through Radio Control, like any ARDOP program.
//   bin/ardopcf.exe        Windows (x64)
//   bin/linux/ardopcf      Linux (arm64, the Pi)
// Sound cards: Windows - ardopcf takes its own device numbers, so its list is
// read first (it prints it at start) and matched by name; Linux - the card
// itself (plughw), held only while the connection runs (see start()).
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const audio = require('./audio');

const BIN = process.platform === 'win32'
  ? path.join(__dirname, '..', 'bin', 'ardopcf.exe')
  : path.join(__dirname, '..', 'bin', 'linux', 'ardopcf');

function available() { return fs.existsSync(BIN); }

// Windows: start ardopcf on a spare port just long enough to print its device lists.
function windowsDeviceLists(port) {
  return new Promise((resolve) => {
    const p = spawn(BIN, ['-m', String(port)], { windowsHide: true, cwd: path.dirname(BIN) });
    let out = '';
    const done = () => {
      clearTimeout(timer); try { p.kill(); } catch (_) {}
      const lists = { in: [], out: [] }; let cur = null;
      for (const line of out.split(/\r?\n/)) {
        if (/^Capture Devices/i.test(line)) cur = 'in';
        else if (/^Playback Devices/i.test(line)) cur = 'out';
        else if (cur) { const m = /^(\d+) (.+?)\s*$/.exec(line); if (m) lists[cur].push({ n: +m[1], name: m[2] }); else if (line.trim()) cur = null; }
      }
      resolve(lists);
    };
    const timer = setTimeout(done, 5000);
    p.stdout.on('data', (d) => { out += d.toString(); if (/listening on port/i.test(out)) done(); });
    p.on('error', done);
  });
}
function pick(list, name, what) {
  const want = String(name || '').trim();
  const hit = list.find((d) => d.name === want) || list.find((d) => d.name.startsWith(want) || want.startsWith(d.name));
  if (!hit) throw new Error(`ARDOP doesn't see the ${what} sound card "${want}"`);
  return String(hit.n);
}
function waitForPort(port, ms) {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tryIt = () => {
      const s = net.createConnection(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(); });
      s.once('error', () => { s.destroy(); if (Date.now() > until) reject(new Error('ARDOP did not start')); else setTimeout(tryIt, 250); });
    };
    tryIt();
  });
}

// Starts ardopcf on `port` (command port; data port = port + 1). Returns { stop() }.
// log(kind, text): its warnings (clipping, errors) go to the connection log.
async function start({ port, audioIn, audioOut, log }) {
  if (!available()) throw new Error('the ARDOP program is missing from this install (' + BIN + ')');
  if (!audioIn || !audioOut) throw new Error('pick the sound cards for ARDOP in Radio setup first');
  let inDev, outDev;
  if (process.platform === 'win32') {
    const lists = await windowsDeviceLists(port + 100);
    inDev = pick(lists.in, audioIn, 'input'); outDev = pick(lists.out, audioOut, 'output');
  } else {
    // straight to the card (plughw), both ways: ardopcf sets its period size before its
    // sample rate, which ALSA's shared dsnoop / dmix devices refuse ("cannot set capture
    // sample rate" / "playback period size"). The card is only held while this connection
    // runs; a module still listening to it at that moment makes it busy (said below).
    const hw = (name, dir) => { const d = audio.alsaDevice(name, dir), m = /CARD=([^,]+),DEV=(\d+)/.exec(d); return m ? `plughw:CARD=${m[1]},DEV=${m[2]}` : d; };
    inDev = hw(audioIn, 'in'); outDev = hw(audioOut, 'out');
  }
  const proc = spawn(BIN, ['-m', String(port), inDev, outDev], { windowsHide: true, cwd: path.dirname(BIN) });
  let exited = null, tail = '';
  proc.on('exit', (code) => { exited = code; });
  proc.on('error', (e) => { exited = -1; tail += e.message; });
  const watch = (d) => {
    const t = d.toString(); tail = (tail + t).slice(-2000);
    // (-524: the Pi's HDMI outputs, which ardopcf probes at start - not ours)
    for (const line of t.split(/\r?\n/)) if (/clipping|error|fail|cannot|unable/i.test(line) && !/Error -524/.test(line)) log('ardop', line.trim());
  };
  proc.stdout.on('data', watch); proc.stderr.on('data', watch);
  try { await waitForPort(port, 10000); } catch (e) {
    try { proc.kill(); } catch (_) {}
    if (/busy/i.test(tail)) throw new Error('ARDOP: the sound card is busy - another module (FT8, JS8, HF weather, APRS...) is using it; stop that module, then connect');
    throw new Error('ARDOP did not start' + (tail ? ': ' + tail.trim().split(/\r?\n/).slice(-3).join(' / ') : ''));
  }
  if (exited !== null) throw new Error('ARDOP stopped at once' + (tail ? ': ' + tail.trim().split(/\r?\n/).slice(-3).join(' / ') : ''));
  log('info', 'ARDOP started (built in) on ' + audioIn + ' / ' + audioOut);
  return { stop() { try { proc.kill(); } catch (_) {} } };
}

module.exports = { available, start, BIN };
