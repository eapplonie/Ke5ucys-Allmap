// Windows sound-card I/O, inside Ke5ucy's Allmap itself - the Windows side of
// each module's lib/audio.js (linuxaudio.js is the Linux side). Calls Windows'
// own sound functions straight from JavaScript through koffi: winmm.dll
// waveIn/waveOut for the audio, Core Audio (IAudioEndpointVolume) for the
// level slider. No separate program.
//   listDevices()                         -> { in: [{ id, name }], out: [{ id, name }] }
//   capture(device, rate, onData, onExit) -> { stop() }   16-bit mono PCM
//   play(device, rate, pcm, timeoutMs, control) -> Promise (control.stop() ends it)
//   deviceVolume(dir, device, volume)     -> { name, volume, muted }
//
// Device names are winmm's (cut to 31 characters by Windows, e.g.
// "Microphone (3- USB PnP Sound De"). A name is matched against the device
// list exact, then starts-with, then contains (case-insensitive); "default"
// or "" is the Windows default device. Device numbers are not kept because
// Windows renumbers them whenever a USB sound card is plugged in or removed.
'use strict';

const koffi = require('koffi');

const winmm = koffi.load('winmm.dll');
const ole32 = koffi.load('ole32.dll');

const P = koffi.sizeof('void *');
const WAVE_MAPPER = 0xFFFFFFFF;
const WHDR_DONE = 1;
// WAVEHDR: lpData, dwBufferLength, dwBytesRecorded, dwUser, dwFlags, dwLoops, lpNext, reserved
const HDR = { data: 0, len: P, rec: P + 4, flags: 2 * P + 8, size: 4 * P + 16 };

const waveInGetNumDevs = winmm.func('uint __stdcall waveInGetNumDevs()');
const waveInGetDevCapsW = winmm.func('uint __stdcall waveInGetDevCapsW(uintptr_t id, void *caps, uint size)');
const waveInOpen = winmm.func('uint __stdcall waveInOpen(_Out_ void **h, uint id, void *fmt, uintptr_t cb, uintptr_t inst, uint flags)');
const waveInPrepareHeader = winmm.func('uint __stdcall waveInPrepareHeader(void *h, void *hdr, uint size)');
const waveInUnprepareHeader = winmm.func('uint __stdcall waveInUnprepareHeader(void *h, void *hdr, uint size)');
const waveInAddBuffer = winmm.func('uint __stdcall waveInAddBuffer(void *h, void *hdr, uint size)');
const waveInStart = winmm.func('uint __stdcall waveInStart(void *h)');
const waveInReset = winmm.func('uint __stdcall waveInReset(void *h)');
const waveInClose = winmm.func('uint __stdcall waveInClose(void *h)');
const waveOutGetNumDevs = winmm.func('uint __stdcall waveOutGetNumDevs()');
const waveOutGetDevCapsW = winmm.func('uint __stdcall waveOutGetDevCapsW(uintptr_t id, void *caps, uint size)');
const waveOutOpen = winmm.func('uint __stdcall waveOutOpen(_Out_ void **h, uint id, void *fmt, uintptr_t cb, uintptr_t inst, uint flags)');
const waveOutPrepareHeader = winmm.func('uint __stdcall waveOutPrepareHeader(void *h, void *hdr, uint size)');
const waveOutUnprepareHeader = winmm.func('uint __stdcall waveOutUnprepareHeader(void *h, void *hdr, uint size)');
const waveOutWrite = winmm.func('uint __stdcall waveOutWrite(void *h, void *hdr, uint size)');
const waveOutReset = winmm.func('uint __stdcall waveOutReset(void *h)');
const waveOutClose = winmm.func('uint __stdcall waveOutClose(void *h)');

// ---------------- device names ----------------
// WAVEINCAPSW / WAVEOUTCAPSW: the name is 32 UTF-16 characters at offset 8.
function names(count, getCaps, size) {
  const out = [];
  const n = count();
  for (let i = 0; i < n; i++) {
    const caps = Buffer.alloc(size);
    if (getCaps(i, caps, size) !== 0) { out.push(''); continue; }
    const s = caps.toString('utf16le', 8, 72);
    const z = s.indexOf('\0');
    out.push(z >= 0 ? s.slice(0, z) : s);
  }
  return out;
}
const inNames = () => names(waveInGetNumDevs, waveInGetDevCapsW, 80);
const outNames = () => names(waveOutGetNumDevs, waveOutGetDevCapsW, 84);

function pick(want, list) {
  const w = String(want).toLowerCase();
  let i = list.findIndex((n) => n.toLowerCase() === w);
  if (i < 0) i = list.findIndex((n) => { const l = n.toLowerCase(); return l.startsWith(w) || w.startsWith(l); });
  if (i < 0) i = list.findIndex((n) => n.toLowerCase().includes(w));
  return i;
}
function resolve(want, list, kind) {
  if (!want || String(want).toLowerCase() === 'default') return WAVE_MAPPER;
  const i = pick(want, list);
  if (i < 0) throw new Error(kind + ' device not found: ' + want);
  return i;
}

function listDevices() {
  try {
    return Promise.resolve({
      in: inNames().map((name, id) => ({ id, name })),
      out: outNames().map((name, id) => ({ id, name }))
    });
  } catch (e) { return Promise.reject(e); }
}

// 16-bit mono PCM WAVEFORMATEX (18 bytes)
function format(rate) {
  const f = Buffer.alloc(18);
  f.writeUInt16LE(1, 0); f.writeUInt16LE(1, 2); f.writeUInt32LE(rate, 4);
  f.writeUInt32LE(rate * 2, 8); f.writeUInt16LE(2, 12); f.writeUInt16LE(16, 14); f.writeUInt16LE(0, 16);
  return f;
}

// A WAVEHDR + its data buffer in memory that stays put while Windows uses it.
function makeHeader(bytes) {
  const data = koffi.alloc('uint8_t', bytes);
  const hdr = koffi.alloc('uint8_t', HDR.size);
  const h = Buffer.from(koffi.view(hdr, HDR.size));
  const d = Buffer.from(koffi.view(data, bytes));
  h.fill(0);
  const addr = koffi.address(data);
  if (P === 8) h.writeBigUInt64LE(BigInt(addr), HDR.data); else h.writeUInt32LE(Number(addr), HDR.data);
  h.writeUInt32LE(bytes, HDR.len);
  return { data, hdr, h, d, free() { koffi.free(hdr); koffi.free(data); } };
}

// ---------------- capture ----------------
// Starts capturing. onData(Buffer of whole 16-bit samples); onExit(errorText).
// Returns { stop() }.
function capture(device, rate, onData, onExit) {
  let id;
  try { id = resolve(device, inNames(), 'input'); } catch (e) { setImmediate(() => onExit(e.message)); return { stop() {} }; }
  const out = [null];
  const rc = waveInOpen(out, id, format(rate), 0, 0, 0);
  if (rc !== 0) { setImmediate(() => onExit('could not open ' + (device || 'the default input') + ' (waveInOpen ' + rc + ')')); return { stop() {} }; }
  const h = out[0];
  const NBUF = 8, bytes = Math.floor(rate / 25) * 2; // 40 ms per buffer
  const bufs = [];
  for (let i = 0; i < NBUF; i++) {
    const b = makeHeader(bytes);
    waveInPrepareHeader(h, b.hdr, HDR.size);
    waveInAddBuffer(h, b.hdr, HDR.size);
    bufs.push(b);
  }
  let next = 0, stopped = false;
  if (waveInStart(h) !== 0) { close(); setImmediate(() => onExit('could not start ' + (device || 'the default input'))); return { stop() {} }; }

  const timer = setInterval(() => {
    while (!stopped) {
      const b = bufs[next];
      if (!(b.h.readUInt32LE(HDR.flags) & WHDR_DONE)) break;
      const n = b.h.readUInt32LE(HDR.rec);
      const chunk = n > 1 ? Buffer.from(b.d.subarray(0, n & ~1)) : null;
      waveInUnprepareHeader(h, b.hdr, HDR.size);
      b.h.writeUInt32LE(0, HDR.flags); b.h.writeUInt32LE(0, HDR.rec);
      waveInPrepareHeader(h, b.hdr, HDR.size);
      waveInAddBuffer(h, b.hdr, HDR.size);
      next = (next + 1) % NBUF;
      if (chunk) onData(chunk);
    }
  }, 20);

  function close() {
    clearInterval(timer);
    waveInReset(h);
    for (const b of bufs) { waveInUnprepareHeader(h, b.hdr, HDR.size); }
    waveInClose(h);
    for (const b of bufs) b.free();
  }
  return { stop() { if (stopped) return; stopped = true; close(); } };
}

// ---------------- playback ----------------
// Plays a PCM buffer; resolves when the sound card has finished it. Rejects on
// error or after timeoutMs. `control` (optional) gets a stop() that ends
// playback right away (HALT).
function play(device, rate, pcm, timeoutMs, control) {
  return new Promise((resolveP, reject) => {
    if (!pcm || pcm.length < 2) return resolveP();
    let id;
    try { id = resolve(device, outNames(), 'output'); } catch (e) { return reject(e); }
    const out = [null];
    const rc = waveOutOpen(out, id, format(rate), 0, 0, 0);
    if (rc !== 0) return reject(new Error('could not open ' + (device || 'the default output') + ' (waveOutOpen ' + rc + ')'));
    const h = out[0];
    const len = pcm.length & ~1;
    const b = makeHeader(len);
    pcm.copy(b.d, 0, 0, len);
    waveOutPrepareHeader(h, b.hdr, HDR.size);
    if (waveOutWrite(h, b.hdr, HDR.size) !== 0) {
      waveOutUnprepareHeader(h, b.hdr, HDR.size); waveOutClose(h); b.free();
      return reject(new Error('audio playback failed (waveOutWrite)'));
    }
    let done = false;
    const finish = (err) => {
      if (done) return; done = true;
      clearInterval(poll); clearTimeout(timer);
      if (err) waveOutReset(h);
      waveOutUnprepareHeader(h, b.hdr, HDR.size);
      waveOutClose(h);
      b.free();
      err ? reject(err) : resolveP();
    };
    const poll = setInterval(() => { if (b.h.readUInt32LE(HDR.flags) & WHDR_DONE) finish(null); }, 20);
    const timer = setTimeout(() => finish(new Error('audio playback timed out')), timeoutMs || 15000);
    if (control) control.stop = () => finish(new Error('halted'));
  });
}

// ---------------- Windows level (Core Audio) ----------------
const CoInitializeEx = ole32.func('int __stdcall CoInitializeEx(void *reserved, uint coinit)');
const CoCreateInstance = ole32.func('int __stdcall CoCreateInstance(void *clsid, void *outer, uint ctx, void *iid, _Out_ void **obj)');
const PropVariantClear = ole32.func('int __stdcall PropVariantClear(void *pv)');

function guid(s) {
  const h = s.replace(/[{}-]/g, '');
  const g = Buffer.alloc(16);
  g.writeUInt32LE(parseInt(h.slice(0, 8), 16), 0);
  g.writeUInt16LE(parseInt(h.slice(8, 12), 16), 4);
  g.writeUInt16LE(parseInt(h.slice(12, 16), 16), 6);
  Buffer.from(h.slice(16), 'hex').copy(g, 8);
  return g;
}
const CLSID_MMDeviceEnumerator = guid('BCDE0395-E52F-467C-8E3D-C4579291692E');
const IID_IMMDeviceEnumerator = guid('A95664D2-9614-4F35-A746-DE8DB63617E6');
const IID_IAudioEndpointVolume = guid('5CDF2C82-841E-4546-9722-0CF74078229A');
const PKEY_FriendlyName = Buffer.concat([guid('a45c254e-df1c-4efd-8020-67d146a850e0'), Buffer.from([14, 0, 0, 0])]);

// COM method prototypes (first argument is the object itself)
const T = {
  release: koffi.proto('uint __stdcall ComRelease(void *self)'),
  enumEndpoints: koffi.proto('int __stdcall ComEnumEndpoints(void *self, int flow, uint mask, _Out_ void **out)'),
  getCount: koffi.proto('int __stdcall ComGetCount(void *self, _Out_ uint *n)'),
  item: koffi.proto('int __stdcall ComItem(void *self, uint i, _Out_ void **out)'),
  activate: koffi.proto('int __stdcall ComActivate(void *self, void *iid, uint ctx, void *params, _Out_ void **out)'),
  openProps: koffi.proto('int __stdcall ComOpenProps(void *self, uint access, _Out_ void **out)'),
  getValue: koffi.proto('int __stdcall ComGetValue(void *self, void *key, void *pv)'),
  setScalar: koffi.proto('int __stdcall ComSetScalar(void *self, float level, void *ctx)'),
  getScalar: koffi.proto('int __stdcall ComGetScalar(void *self, _Out_ float *level)'),
  getMute: koffi.proto('int __stdcall ComGetMute(void *self, _Out_ int *mute)')
};
function method(obj, index, type, ...args) {
  const vtbl = koffi.decode(obj, 'void *');
  const fn = koffi.decode(vtbl, index * P, 'void *');
  return koffi.call(fn, type, obj, ...args);
}
function check(hr, what) { if (hr < 0) throw new Error(what + ' failed (0x' + (hr >>> 0).toString(16).toUpperCase() + ')'); }
const release = (o) => { if (o) method(o, 2, T.release); };

let comReady = false;
function volumeNow(dir, want, volume) {
  if (!comReady) { CoInitializeEx(null, 0); comReady = true; } // already initialised is fine
  const held = [];
  try {
    const en = [null];
    check(CoCreateInstance(CLSID_MMDeviceEnumerator, null, 23, IID_IMMDeviceEnumerator, en), 'open sound devices');
    held.push(en[0]);
    const col = [null];
    check(method(en[0], 3, T.enumEndpoints, dir === 'out' ? 0 : 1, 1, col), 'list devices'); held.push(col[0]);
    const cnt = [0];
    check(method(col[0], 3, T.getCount, cnt), 'count devices');
    const devs = [], list = [];
    for (let i = 0; i < cnt[0]; i++) {
      const d = [null];
      check(method(col[0], 4, T.item, i, d), 'open device'); held.push(d[0]);
      const ps = [null];
      check(method(d[0], 4, T.openProps, 0, ps), 'read device name'); held.push(ps[0]);
      const pv = Buffer.alloc(24);
      check(method(ps[0], 5, T.getValue, PKEY_FriendlyName, pv), 'read device name');
      let name = '';
      if (pv.readUInt16LE(0) === 31) name = koffi.decode(pv, 8, 'const char16_t *') || ''; // VT_LPWSTR
      PropVariantClear(pv);
      devs.push(d[0]); list.push(name);
    }
    // the winmm name is the Windows name cut to 31 characters: exact, starts-with, contains
    const w = String(want).toLowerCase();
    let i = list.findIndex((n) => n.toLowerCase() === w);
    if (i < 0) i = list.findIndex((n) => n.toLowerCase().startsWith(w));
    if (i < 0) i = list.findIndex((n) => n.toLowerCase().includes(w));
    if (i < 0) throw new Error((dir === 'out' ? 'output' : 'input') + ' device not found: ' + want);
    const v = [null];
    check(method(devs[i], 3, T.activate, IID_IAudioEndpointVolume, 23, null, v), 'open volume control'); held.push(v[0]);
    if (Number.isFinite(volume)) check(method(v[0], 7, T.setScalar, Math.max(0, Math.min(100, Math.round(volume))) / 100, Buffer.alloc(16)), 'set volume');
    const lvl = [0], mute = [0];
    check(method(v[0], 9, T.getScalar, lvl), 'read volume');
    check(method(v[0], 15, T.getMute, mute), 'read mute');
    return { name: list[i], volume: Math.round(lvl[0] * 100), muted: !!mute[0] };
  } finally {
    for (const o of held.reverse()) { try { release(o); } catch (_) {} }
  }
}

// Windows level (the Sound settings slider) of an input ('in') or output
// ('out') sound card, 0-100; set first when volume is a number.
function deviceVolume(dir, device, volume) {
  try { return Promise.resolve(volumeNow(dir, device, volume)); } catch (e) { return Promise.reject(e); }
}

module.exports = { listDevices, capture, play, deviceVolume };
