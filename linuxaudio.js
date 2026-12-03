// Linux sound-card I/O through ALSA's own tools (arecord / aplay / amixer,
// from the alsa-utils package) - the Linux side of each module's lib/audio.js.
// Same functions and results as the Windows aprsaudio.exe helper:
//   listDevices()                      -> { in: [{ id, name }], out: [{ id, name }] }
//   capture(device, rate, onData, onExit) -> { stop() }   16-bit mono PCM
//   play(device, rate, pcm, timeoutMs, control) -> Promise (control.stop() ends it)
//   deviceVolume(dir, device, volume)  -> { name, volume, muted }
//
// Device names look like "USB Audio CODEC: USB Audio (CODEC,0)" - the part in
// brackets is ALSA's card id and device number, which stays the same across
// reboots and replugs (card numbers don't). "default" is ALSA's default device.
'use strict';

const { spawn, execFile } = require('child_process');

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      resolve(stdout);
    });
  });
}

// "card 2: CODEC [USB Audio CODEC], device 0: USB Audio [USB Audio]"
function parseCards(text) {
  const out = [];
  const re = /^card (\d+): (\S+) \[([^\]]*)\], device (\d+): ([^\[]*)\[([^\]]*)\]/gm;
  let m;
  while ((m = re.exec(text))) {
    const cardId = m[2], cardName = m[3].trim(), dev = parseInt(m[4], 10), devName = m[6].trim() || m[5].trim();
    if (/^vc4hdmi|^vc4-hdmi/i.test(cardId)) continue; // the Pi's HDMI outputs - no screen on a headless Pi
    out.push({ id: out.length, name: `${cardName}: ${devName} (${cardId},${dev})`, card: cardId, dev });
  }
  return out;
}

async function listDevices() {
  const [cap, pb] = await Promise.all([run('arecord', ['-l']).catch(() => ''), run('aplay', ['-l']).catch(() => '')]);
  const strip = (l) => l.map(({ id, name }) => ({ id, name }));
  return { in: strip(parseCards(cap)), out: strip(parseCards(pb)) };
}

// Our device name -> ALSA device string. Accepts "default" and raw ALSA names too.
// On Windows several programs can use one sound card at once; plain ALSA
// "hw" devices allow only one. So cards are opened through ALSA's sharing
// plugins - dsnoop for recording, dmix for playback - wrapped in "plug" to
// convert to the rate we ask for. JS8, APRS, FT8 and Audio Routing can then
// all listen to the same radio together, like on Windows.
function alsaDevice(device, dir) {
  if (!device || device === 'default') return 'default';
  const m = /\(([^,()]+),(\d+)\)\s*$/.exec(device);
  if (m) return `plug:'${dir === 'out' ? 'dmix' : 'dsnoop'}:CARD=${m[1]},DEV=${m[2]}'`;
  return device; // already an ALSA name (hw:1,0, plughw:..., pulse, ...)
}
function cardOf(device) {
  const m = /\(([^,()]+),(\d+)\)\s*$/.exec(device || '');
  if (m) return m[1];
  const h = /CARD=([^,]+)/.exec(device || '') || /^(?:plug)?hw:([^,]+)/.exec(device || '');
  return h ? h[1] : null;
}

function capture(device, rate, onData, onExit) {
  const proc = spawn('arecord', ['-q', '-D', alsaDevice(device, 'in'), '-t', 'raw', '-f', 'S16_LE', '-c', '1', '-r', String(rate)]);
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

function play(device, rate, pcm, timeoutMs, control) {
  return new Promise((resolve, reject) => {
    const proc = spawn('aplay', ['-q', '-D', alsaDevice(device, 'out'), '-t', 'raw', '-f', 'S16_LE', '-c', '1', '-r', String(rate)]);
    let errText = '', done = false;
    const finish = (err) => { if (done) return; done = true; clearTimeout(timer); err ? reject(err) : resolve(); };
    const timer = setTimeout(() => { try { proc.kill(); } catch (_) {} finish(new Error('audio playback timed out')); }, timeoutMs || 15000);
    if (control) control.stop = () => { try { proc.kill(); } catch (_) {} finish(new Error('halted')); };
    proc.stderr.on('data', (d) => { errText += d.toString(); });
    proc.on('error', (e) => finish(e));
    proc.on('close', (code) => finish(code === 0 ? null : new Error(errText.trim() || `audio playback failed (${code})`)));
    proc.stdin.on('error', () => {});
    proc.stdin.end(pcm);
  });
}

// The sound card's own mixer level (what alsamixer shows), 0-100.
// dir 'in' = its capture control (Mic / Capture), 'out' = playback (PCM / Speaker / Headphone).
async function deviceVolume(dir, device, volume) {
  const card = cardOf(device);
  if (!card) throw new Error('pick a specific sound card to read or set its level');
  const ctlList = await run('amixer', ['-c', card, 'scontrols']);
  const names = [];
  const re = /Simple mixer control '([^']+)',(\d+)/g;
  let m;
  while ((m = re.exec(ctlList))) names.push(`${m[1]},${m[2]}`);
  const want = dir === 'out' ? /pvolume/ : /cvolume/;
  const prefer = dir === 'out' ? ['PCM', 'Speaker', 'Headphone', 'Master'] : ['Mic', 'Capture', 'Line'];
  let pick = null, info = null;
  const ordered = names.slice().sort((a, b) => {
    const ia = prefer.findIndex((p) => a.startsWith(p + ',')), ib = prefer.findIndex((p) => b.startsWith(p + ','));
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const n of ordered) {
    const txt = await run('amixer', ['-c', card, 'sget', n]).catch(() => '');
    if (want.test((/Capabilities:(.*)/.exec(txt) || [])[1] || '')) { pick = n; info = txt; break; }
  }
  // Some radios' sound cards (the QDX, for one) have no level control at all -
  // their levels are set on the radio. That's an answer, not an error.
  if (!pick) return { name: device, volume: null, muted: false, noControl: true };
  const direction = dir === 'out' ? 'playback' : 'capture';
  // USB sound chips (CM108 and the like - DigiRig, SignaLink...) have an "Auto
  // Gain Control" switch that drives the input to full scale whatever level is
  // set: setting an input level switches it off, so the level set is the level used.
  let agcOff = false;
  if (Number.isFinite(volume) && dir !== 'out' && names.some((n) => /^Auto Gain Control,/.test(n))) {
    await run('amixer', ['-c', card, 'sset', 'Auto Gain Control', 'off']).then(() => { agcOff = true; }).catch(() => {});
  }
  if (Number.isFinite(volume)) {
    const v = Math.round(Math.max(0, Math.min(100, volume)));
    info = await run('amixer', ['-c', card, 'sset', pick, direction, v + '%']);
  }
  // A control can have both a playback and a capture level on one line (a
  // USB card's "Mic": "Playback 49 [39%] [9dB] [off] Capture 2 [12%] [3dB] [on]")
  // - read the part for this direction.
  const part = new RegExp((dir === 'out' ? 'Playback' : 'Capture') + ' -?\\d+ \\[(\\d+)%\\][^\\n]*?(?:\\[(on|off)\\]|$)', 'm').exec(info);
  const pct = part ? part : /\[(\d+)%\]/.exec(info);
  const sw = part ? (part[2] ? [null, part[2]] : null) : /\[(on|off)\]/.exec(info);
  return { name: device, volume: pct ? parseInt(pct[1], 10) : null, muted: sw ? sw[1] === 'off' : false, control: pick.replace(/,0$/, ''), agcOff };
}

module.exports = { listDevices, capture, play, deviceVolume, alsaDevice };
