// Sound-card I/O: winaudio.js on Windows, linuxaudio.js on Linux (Raspberry Pi).
// Both are part of Ke5ucy's Allmap itself and give the same functions:
// listDevices, capture, play, deviceVolume.
'use strict';
module.exports = require(process.platform === 'linux' ? '../../../linuxaudio' : '../../../winaudio');
