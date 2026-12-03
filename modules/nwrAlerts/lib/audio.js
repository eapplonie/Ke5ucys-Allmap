// Sound-card I/O through the bundled bin/aprsaudio.exe helper (see
// helper/Program.cs). Capture streams 16-bit mono PCM; playback takes a
// whole buffer and resolves when the sound card has finished playing it.
'use strict';

const { spawn, execFile } = require('child_process');
const path = require('path');

const EXE = path.join(__dirname, '..', 'bin', 'aprsaudio.exe');

function listDevices() {
  return new Promise((resolve, reject) => {
    execFile(EXE, ['list'], { windowsHide: true, timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      try { resolve(JSON.parse(stdout.trim())); } catch (e) { reject(new Error('bad device list: ' + stdout.slice(0, 200))); }
    });
  });
}

// Starts capturing. onData(Buffer of whole 16-bit samples); onExit(errorText|null).
// Returns { stop() }.
function capture(device, rate, onData, onExit) {
  const proc = spawn(EXE, ['capture', device || 'default', String(rate)], { windowsHide: true });
  let leftover = null, errText = '', stopped = false;
  proc.stdout.on('data', (chunk) => {
    if (leftover) { chunk = Buffer.concat([leftover, chunk]); leftover = null; }
    if (chunk.length & 1) { leftover = chunk.subarray(chunk.length - 1); chunk = chunk.subarray(0, chunk.length - 1); }
    if (chunk.length) onData(chunk);
  });
  proc.stderr.on('data', (d) => { errText += d.toString(); });
  proc.on('error', (e) => { errText += e.message; });
  proc.on('close', () => { if (!stopped) onExit(errText.trim() || 'audio capture stopped'); });
  return { stop() { stopped = true; try { proc.kill(); } catch (_) {} } };
}

// Plays a PCM buffer; resolves when done. Rejects on error or after timeoutMs.
// `control` (optional) gets a stop() that ends playback right away (HALT).
function play(device, rate, pcm, timeoutMs, control) {
  return new Promise((resolve, reject) => {
    const proc = spawn(EXE, ['play', device || 'default', String(rate)], { windowsHide: true });
    let errText = '', done = false;
    const finish = (err) => { if (done) return; done = true; clearTimeout(timer); err ? reject(err) : resolve(); };
    const timer = setTimeout(() => { try { proc.kill(); } catch (_) {} finish(new Error('audio playback timed out')); }, timeoutMs || 15000);
    proc.stderr.on('data', (d) => { errText += d.toString(); });
    proc.on('error', (e) => finish(e));
    proc.on('close', (code) => finish(code === 0 ? null : new Error(errText.trim() || `audio playback failed (${code})`)));
    proc.stdin.on('error', () => {});
    if (control) control.stop = () => { try { proc.kill(); } catch (_) {} finish(new Error('halted')); };
    proc.stdin.end(pcm);
  });
}

// Windows level (the Sound settings slider) of an input ('in') or output
// ('out') sound card, 0-100; set first when volume is a number.
// Resolves { name, volume, muted }.
function deviceVolume(dir, device, volume) {
  return new Promise((resolve, reject) => {
    const args = ['volume', dir === 'out' ? 'out' : 'in', device];
    if (Number.isFinite(volume)) args.push(String(Math.round(Math.max(0, Math.min(100, volume)))));
    execFile(EXE, args, { windowsHide: true, timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      try { resolve(JSON.parse(stdout.trim())); } catch (e) { reject(new Error('bad volume reply: ' + stdout.slice(0, 200))); }
    });
  });
}

// Linux (Raspberry Pi): the same functions through ALSA - see linuxaudio.js.
module.exports = process.platform === 'linux' ? require('../../../linuxaudio') : { listDevices, capture, play, deviceVolume };
