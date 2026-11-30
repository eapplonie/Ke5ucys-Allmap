// ADS-B module frontend - ported from DreadMap's app.js aircraft-rendering logic:
// real tar1090-sourced category icons, altitude-band coloring, SDR+online merge
// (local always wins), dead-reckoning animation between polls, right-click
// follow, and a legend built from the same icon table so it can't drift out of
// sync with the actual markers.

(function () {
  if (window.map) start();
  else window.addEventListener('allmap:mapReady', start);

  function start() {
    var map = window.map;
    var API = '/api/modules/adsb';

    // --- Real silhouettes lifted from tar1090's markers.js (GPLv2) - https://github.com/wiedehopf/tar1090
    var AIRCRAFT_CATEGORY_SVG = {
      'A1': '<svg width="22" height="22" viewBox="0 -1 32 31"><path fill="currentColor" d="M16.36 20.96l2.57.27s.44.05.4.54l-.02.63s-.03.47-.45.54l-2.31.34-.44-.74-.22 1.63-.25-1.62-.38.73-2.35-.35s-.44-.1-.43-.6l-.02-.6s0-.5.48-.5l2.5-.27-.56-5.4-3.64-.1-5.83-1.02h-.45v-2.06s-.07-.37.46-.34l5.8-.17 3.55.12s-.1-2.52.52-2.82l-1.68-.04s-.1-.06 0-.14l1.94-.03s.35-1.18.7 0l1.91.04s.11.05 0 .14l-1.7.02s.62-.09.56 2.82l3.54-.1 5.81.17s.51-.04.48.35l-.01 2.06h-.47l-5.8 1-3.67.11z"/></svg>',
      'A2': '<svg width="22" height="22" viewBox="-1 -2 34 34"><path fill="currentColor" d="M16 1c-.17 0-.67.58-.9 1.03-.6 1.21-.6 1.15-.65 5.2-.04 2.97-.08 3.77-.18 3.9-.15.17-1.82 1.1-1.98 1.1-.08 0-.1-.25-.05-.83.03-.5.01-.92-.05-1.08-.1-.25-.13-.26-.71-.26-.82 0-.86.07-.78 1.5.03.6.08 1.17.11 1.25.05.12-.02.2-.25.33l-8 4.2c-.2.2-.18.1-.19 1.29 3.9-1.2 3.71-1.21 3.93-1.21.06 0 .1 0 .13.14.08.3.28.3.28-.04 0-.25.03-.27 1.16-.6.65-.2 1.22-.35 1.28-.35.05 0 .12.04.15.17.07.3.27.27.27-.08 0-.25.01-.27.7-.47.68-.1.98-.09 1.47-.1.18 0 .22 0 .26.18.06.34.22.35.27-.01.04-.2.1-.17 1.06-.14l1.07.02.05 4.2c.05 3.84.07 4.28.26 5.09.11.49.2.99.2 1.11 0 .19-.31.43-1.93 1.5l-1.93 1.26v1.02l4.13-.95.63 1.54c.05.07.12.09.19.09s.14-.02.19-.09l.63-1.54 4.13.95V29.3l-1.93-1.27c-1.62-1.06-1.93-1.3-1.93-1.49 0-.12.09-.62.2-1.11.19-.81.2-1.25.26-5.09l.05-4.2 1.07-.02c.96-.03 1.02-.05 1.06.14.05.36.21.35.27 0 .04-.17.08-.16.26-.16.49 0 .8-.02 1.48.1.68.2.69.21.69.46 0 .35.2.38.27.08.03-.13.1-.17.15-.17.06 0 .63.15 1.28.34 1.13.34 1.16.36 1.16.61 0 .35.2.34.28.04.03-.13.07-.14.13-.14.22 0 .03 0 3.93 1.2-.01-1.18.02-1.07-.19-1.27l-8-4.21c-.23-.12-.3-.21-.25-.33.03-.08.08-.65.11-1.25.08-1.43.04-1.5-.78-1.5-.58 0-.61.01-.71.26-.06.16-.08.58-.05 1.08.04.58.03.83-.05.83-.16 0-1.83-.93-1.98-1.1-.1-.13-.14-.93-.18-3.9-.05-4.05-.05-3.99-.65-5.2C16.67 1.58 16.17 1 16 1z"/></svg>',
      'A3': '<svg width="22" height="22" viewBox="-1 -2 34 34"><path fill="currentColor" d="M16 1c-.17 0-.67.58-.9 1.03-.6 1.21-.6 1.15-.65 5.2-.04 2.97-.08 3.77-.18 3.9-.15.17-1.82 1.1-1.98 1.1-.08 0-.1-.25-.05-.83.03-.5.01-.92-.05-1.08-.1-.25-.13-.26-.71-.26-.82 0-.86.07-.78 1.5.03.6.08 1.17.11 1.25.05.12-.02.2-.25.33l-8 4.2c-.2.2-.18.1-.19 1.29 3.9-1.2 3.71-1.21 3.93-1.21.06 0 .1 0 .13.14.08.3.28.3.28-.04 0-.25.03-.27 1.16-.6.65-.2 1.22-.35 1.28-.35.05 0 .12.04.15.17.07.3.27.27.27-.08 0-.25.01-.27.7-.47.68-.1.98-.09 1.47-.1.18 0 .22 0 .26.18.06.34.22.35.27-.01.04-.2.1-.17 1.06-.14l1.07.02.05 4.2c.05 3.84.07 4.28.26 5.09.11.49.2.99.2 1.11 0 .19-.31.43-1.93 1.5l-1.93 1.26v1.02l4.13-.95.63 1.54c.05.07.12.09.19.09s.14-.02.19-.09l.63-1.54 4.13.95V29.3l-1.93-1.27c-1.62-1.06-1.93-1.3-1.93-1.49 0-.12.09-.62.2-1.11.19-.81.2-1.25.26-5.09l.05-4.2 1.07-.02c.96-.03 1.02-.05 1.06.14.05.36.21.35.27 0 .04-.17.08-.16.26-.16.49 0 .8-.02 1.48.1.68.2.69.21.69.46 0 .35.2.38.27.08.03-.13.1-.17.15-.17.06 0 .63.15 1.28.34 1.13.34 1.16.36 1.16.61 0 .35.2.34.28.04.03-.13.07-.14.13-.14.22 0 .03 0 3.93 1.2-.01-1.18.02-1.07-.19-1.27l-8-4.21c-.23-.12-.3-.21-.25-.33.03-.08.08-.65.11-1.25.08-1.43.04-1.5-.78-1.5-.58 0-.61.01-.71.26-.06.16-.08.58-.05 1.08.04.58.03.83-.05.83-.16 0-1.83-.93-1.98-1.1-.1-.13-.14-.93-.18-3.9-.05-4.05-.05-3.99-.65-5.2C16.67 1.58 16.17 1 16 1z"/></svg>',
      'A4': '<svg width="22" height="22" viewBox="0 -3.2 64.2 64.2"><path fill="currentColor" d="m 31.414,2.728 c -0.314,0.712 -1.296,2.377 -1.534,6.133 l -0.086,13.379 c 0.006,0.400 -0.380,0.888 -0.945,1.252 l -2.631,1.729 c 0.157,-0.904 0.237,-3.403 -0.162,-3.850 l -2.686,0.006 c -0.336,1.065 -0.358,2.518 -0.109,4.088 h 0.434 L 24.057,26.689 8.611,36.852 7.418,38.432 7.381,39.027 8.875,38.166 l 8.295,-2.771 0.072,0.730 0.156,-0.004 0.150,-0.859 3.799,-1.234 0.074,0.727 0.119,0.004 0.117,-0.832 2.182,-0.730 h 1.670 l 0.061,0.822 h 0.176 l 0.062,-0.822 4.018,-0.002 v 13.602 c 0.051,1.559 0.465,3.272 0.826,4.963 l -6.836,5.426 c -0.097,0.802 -0.003,1.372 0.049,1.885 l 7.734,-2.795 0.477,1.973 h 0.232 l 0.477,-1.973 7.736,2.795 c 0.052,-0.513 0.146,-1.083 0.049,-1.885 l -6.836,-5.426 c 0.361,-1.691 0.775,-3.404 0.826,-4.963 V 33.193 l 4.016,0.002 0.062,0.822 h 0.178 L 38.875,33.195 h 1.672 l 2.182,0.730 0.117,0.832 0.119,-0.004 0.072,-0.727 3.799,1.234 0.152,0.859 0.154,0.004 0.072,-0.730 8.297,2.771 1.492,0.861 -0.037,-0.596 -1.191,-1.580 -15.447,-10.162 0.363,-1.225 H 41.125 c 0.248,-1.569 0.225,-3.023 -0.111,-4.088 l -2.686,-0.006 c -0.399,0.447 -0.317,2.945 -0.160,3.850 L 35.535,23.492 C 34.970,23.128 34.584,22.640 34.590,22.240 L 34.504,8.910 C 34.193,4.926 33.369,3.602 32.934,2.722 32.442,1.732 31.894,1.828 31.414,2.728 Z"/></svg>',
      'A5': '<svg width="22" height="22" viewBox="0 0 64 64"><path fill="currentColor" d="m 30.764,3.957 c -1.030,1.995 -1.438,5.650 -1.600,7.687 -0.248,3.120 -0.114,5.478 -0.156,7.568 -0.016,0.798 -0.737,1.483 -1.435,2.163 l -4.630,4.207 c 0.136,-0.609 0.313,-2.735 0.011,-3.413 l -2.147,-0.067 c -0.337,0.636 -0.227,2.516 -0.102,3.486 l 0.414,0.033 0.179,1.447 -5.794,5.342 c 0.077,-0.914 0.114,-2.161 -0.105,-2.633 l -2.172,-0.078 c -0.367,0.716 -0.185,2.323 -0.053,3.475 h 0.394 l 0.138,0.949 -7.991,6.563 C 5.411,40.937 5.586,41.437 5.564,41.830 l -0.694,2.353 0.005,0.991 0.715,-1.236 10.464,-6.218 c 0.012,0.663 0.110,1.051 0.231,1.010 0.135,-0.045 0.328,-0.852 0.361,-1.290 l 2.274,-1.389 c -0.003,0.493 0.054,1.174 0.196,1.088 0.126,-0.076 0.384,-0.807 0.362,-1.370 l 1.528,-0.943 2.988,-1.018 c 0.073,0.381 0.122,0.929 0.292,0.896 0.159,-0.031 0.257,-0.491 0.355,-1.065 l 1.704,-0.597 c 0.025,0.437 0.163,0.976 0.297,0.914 0.149,-0.070 0.339,-0.647 0.356,-1.118 l 1.935,-0.666 0.054,10.106 c 0.183,3.800 0.173,5.797 0.919,9.127 -0.072,0.573 -0.374,0.766 -0.640,1.020 l -6.724,6.317 -0.007,2.046 8.553,-2.312 c 0.019,0.586 0.061,1.045 0.432,1.368 l 0.146,1.817 0.146,-1.817 c 0.371,-0.323 0.413,-0.782 0.432,-1.368 l 8.553,2.312 -0.007,-2.046 -6.724,-6.317 c -0.266,-0.253 -0.569,-0.446 -0.640,-1.020 0.747,-3.331 0.736,-5.327 0.919,-9.127 l 0.054,-10.106 1.935,0.666 c 0.017,0.470 0.207,1.048 0.356,1.118 0.134,0.062 0.272,-0.477 0.297,-0.914 l 1.704,0.597 c 0.098,0.574 0.196,1.034 0.355,1.065 0.170,0.033 0.219,-0.515 0.292,-0.896 l 2.988,1.018 1.528,0.943 c -0.021,0.563 0.237,1.294 0.362,1.370 0.141,0.086 0.198,-0.595 0.196,-1.088 l 2.274,1.389 c 0.033,0.439 0.227,1.245 0.361,1.290 0.121,0.041 0.219,-0.347 0.231,-1.010 l 10.464,6.218 0.715,1.236 0.005,-0.991 -0.694,-2.353 c -0.021,-0.393 0.153,-0.893 -0.151,-1.143 l -7.991,-6.563 0.138,-0.949 h 0.394 c 0.132,-1.152 0.314,-2.760 -0.053,-3.475 l -2.172,0.078 c -0.218,0.472 -0.182,1.719 -0.105,2.633 l -5.794,-5.342 0.179,-1.447 0.414,-0.033 c 0.125,-0.970 0.236,-2.850 -0.102,-3.486 l -2.147,0.067 c -0.302,0.678 -0.125,2.804 0.011,3.413 l -4.630,-4.207 c -0.698,-0.680 -1.419,-1.365 -1.435,-2.163 -0.042,-2.090 0.092,-4.448 -0.156,-7.568 -0.162,-2.037 -0.600,-5.677 -1.600,-7.687 -0.592,-1.190 -1.211,-1.157 -1.809,0 z"/></svg>',
      'A6': '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M12 1 L12.8 7 L22 13.5 L12.8 11.5 L12.6 16 L16 20 L12 18.5 L8 20 L11.4 16 L11.2 11.5 L2 13.5 L11.2 7 Z" fill="currentColor"/></svg>',
      'A7': '<svg width="22" height="22" viewBox="-13 -13 90 90"><path fill="currentColor" d="m 24.698,60.712 c 0,0 -0.450,2.134 -0.861,2.142 -0.561,0.011 -0.480,-3.836 -0.593,-5.761 -0.064,-1.098 1.381,-1.192 1.481,-0.042 l 5.464,0.007 -0.068,-9.482 -0.104,-1.108 c -2.410,-2.131 -3.028,-3.449 -3.152,-7.083 l -12.460,13.179 c -0.773,0.813 -2.977,0.599 -3.483,-0.428 L 26.920,35.416 26.866,29.159 11.471,14.513 c -0.813,-0.773 -0.599,-2.977 0.428,-3.483 l 14.971,14.428 0.150,-5.614 c -0.042,-1.324 1.075,-4.784 3.391,-5.633 0.686,-0.251 2.131,-0.293 3.033,0.008 2.349,0.783 3.433,4.309 3.391,5.633 l 0.073,4.400 12.573,-12.763 c 0.779,-0.807 2.977,-0.599 3.483,0.428 L 37.054,28.325 37.027,35.027 52.411,49.365 c 0.813,0.773 0.599,2.977 -0.428,3.483 L 36.992,38.359 c -0.124,3.634 -0.742,5.987 -3.152,8.118 l -0.104,1.108 -0.068,9.482 5.321,-0.068 c 0.101,-1.150 1.546,-1.057 1.481,0.042 -0.113,1.925 -0.032,5.772 -0.593,5.761 -0.412,-0.008 -0.861,-2.142 -0.861,-2.142 l -5.387,-0.011 0.085,9.377 -1.094,2.059 -1.386,-0.018 -1.093,-2.049 0.085,-9.377 z"/></svg>',
      'B1': '<svg width="22" height="33" viewBox="-5.8 -10 76 76"><path fill="currentColor" d="m 32.000,45.932 -0.215,0.314 c -0.118,0.173 -0.196,0.239 -0.378,0.401 -0.226,0.145 -0.850,-0.045 -1.196,-0.137 -0.658,-0.204 -1.909,-0.478 -2.984,-0.718 -0.065,-0.021 -0.186,-0.136 -0.406,-0.344 -0.342,-0.323 -0.409,-0.463 -0.459,-0.961 -0.074,-0.730 0.183,-1.127 0.795,-1.228 0.218,-0.036 0.732,-0.130 1.143,-0.210 0.411,-0.080 1.132,-0.201 1.602,-0.271 1.252,-0.185 1.635,-0.299 1.701,-0.507 0.059,-0.186 -0.006,-2.549 -0.101,-3.654 -0.110,-2.092 -0.181,-3.601 -0.281,-5.738 0.039,-0.214 -0.274,-0.732 -0.553,-0.915 l -5.180,-0.560 c -0.611,-0.069 -3.989,-0.350 -5.732,-0.476 -1.476,-0.108 -2.940,-0.246 -4.432,-0.362 l -3.097,-0.439 C 7.935,29.593 4.497,29.014 2.499e-5,28.410 l 0.019,-2.401 5.562,-0.286 c 2.699,-0.023 6.207,-0.092 9.264,-0.183 0.646,-0.019 4.548,-0.040 8.671,-0.047 l 7.496,-0.012 -0.017,-2.376 c -0.007,-1.423 -0.104,-3.049 0.253,-4.827 0.028,-0.088 0.121,-0.396 0.344,-0.722 0.071,-0.090 0.213,-0.175 0.408,-0.255 0.195,0.080 0.337,0.165 0.408,0.255 0.223,0.325 0.316,0.633 0.343,0.722 0.357,1.778 0.261,3.405 0.253,4.827 l -0.016,2.376 7.496,0.012 c 4.123,0.007 8.025,0.028 8.671,0.047 3.057,0.091 6.564,0.160 9.264,0.183 l 5.562,0.286 0.019,2.401 c -4.497,0.605 -7.935,1.183 -12.228,1.717 l -3.097,0.439 c -1.492,0.116 -2.956,0.254 -4.432,0.362 -1.743,0.127 -5.121,0.408 -5.732,0.476 l -5.180,0.560 c -0.278,0.182 -0.592,0.701 -0.553,0.915 -0.100,2.136 -0.171,3.646 -0.281,5.738 -0.095,1.105 -0.160,3.468 -0.101,3.654 0.066,0.208 0.449,0.322 1.701,0.507 0.470,0.069 1.191,0.191 1.602,0.271 0.411,0.080 0.926,0.174 1.143,0.210 0.612,0.101 0.870,0.498 0.795,1.228 -0.051,0.499 -0.118,0.638 -0.460,0.961 -0.220,0.208 -0.341,0.323 -0.406,0.344 -1.075,0.240 -2.326,0.513 -2.984,0.718 -0.346,0.091 -0.970,0.282 -1.196,0.137 -0.182,-0.162 -0.260,-0.228 -0.378,-0.401 z"/></svg>',
      'B2': '<svg width="17" height="22" viewBox="-2 -2 13 17"><path fill="currentColor" d="M3.56,12.75a.49.49,0,0,1-.46-.34L2.63,11a.51.51,0,0,1,.07-.44l.1-.1-2-3.68a.48.48,0,0,1-.05-.17,4.39,4.39,0,0,1-.48-2A4.29,4.29,0,0,1,4.5.25,4.29,4.29,0,0,1,8.75,4.58a4.39,4.39,0,0,1-.48,2,.45.45,0,0,1-.05.17l-2,3.68a.44.44,0,0,1,.1.1.51.51,0,0,1,.07.45L5.9,12.41a.49.49,0,0,1-.46.34Zm1.6-2.43L6.1,8.59A4.22,4.22,0,0,1,5,8.88v1.44ZM4,10.32V8.88A4.22,4.22,0,0,1,2.9,8.59l.94,1.73Z"/></svg>',
      'B3': '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M12 2 A10 7 0 0 1 22 10 L2 10 A10 7 0 0 1 12 2 Z" fill="currentColor"/><line x1="4" y1="10" x2="12" y2="20" stroke="currentColor" stroke-width="1.5"/><line x1="20" y1="10" x2="12" y2="20" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="21" r="1.5" fill="currentColor"/></svg>',
      'B6': '<svg width="22" height="22" viewBox="0 1 32 32"><path fill="currentColor" d="M16.8 15.57v-1.08s1.8-5.07-.74-5.58c-2.44.59-.67 5.58-.67 5.58h0v1.08l-2.6.15-10.23.54v1.08l10.26.46 2.55.07v3.86h-3.05v1.38h3.25v.34l-1.81.25v.14h1.98c.15.49.35.47.35.47s.2.02.35-.47h1.99v-.14l-1.81-.25v-.34h3.24v-1.38h-3.05v-3.86l2.55-.07 10.26-.46v-1.08l-10.22-.54z"/></svg>',
      'C1': '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="22" viewBox="-0.6 -1.5 7.2 18"><path fill="#5a5a5a" d="M1.77,0a3.32,3.32,0,0,0-.63.07L1,.11.86.16h0L.7.23.59.3l0,0L.49.38l0,.06a.15.15,0,0,0,0,0h0v0h0V.9l0,0,0,0h0l0,.07V4c0,.13.06.16.1.23v.3H.09c0,1.32,0,3.38,0,4.8l0,.44C.07,9.82,0,9.88,0,10v2.82c0,.09-.05.14.07.18v1.9a50.76,50.76,0,0,0,5.78,0V13.06C6,13,6,12.93,6,12.84V10c0-.15-.05-.2-.11-.22V9.37c0-1.41,0-3.51,0-4.8H5.55v-.3c0-.08.11-.1.09-.23v-3L5.6,1h0l0,0,0,0V.51h0v0h0a.15.15,0,0,0,0,0,.16.16,0,0,0,0-.06L5.41.32l0,0L5.26.23,5.12.17h0L5,.11l-.16,0A3.45,3.45,0,0,0,4,0H1.77Z"/><path fill="#fff" d="M.77,2.77A4.31,4.31,0,0,1,3,2.33a4.31,4.31,0,0,1,2.26.44l-.38.92A7.51,7.51,0,0,0,3,3.41a7.9,7.9,0,0,0-1.91.27Z"/><path fill="#fff" d="M4.35,8.27a1.05,1.05,0,0,1-.59.93A3.5,3.5,0,0,0,2.62,6.63a1.71,1.71,0,0,1-.56,1.26l-.41.38a1.71,1.71,0,0,0-.56,1.26A1.79,1.79,0,0,0,2.4,11.21H3.6A1.79,1.79,0,0,0,4.92,9.52,1.71,1.71,0,0,0,4.35,8.27Z"/></svg>',
      'C2': '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="22" viewBox="-0.6 -1.5 7.2 18"><path fill="#5a5a5a" d="M1.77,0a3.32,3.32,0,0,0-.63.07L1,.11.86.16h0L.7.23.59.3l0,0L.49.38l0,.06a.15.15,0,0,0,0,0h0v0h0V.9l0,0,0,0h0l0,.07V4c0,.13.06.16.1.23v.3H.09c0,1.32,0,3.38,0,4.8l0,.44C.07,9.82,0,9.88,0,10v2.82c0,.09-.05.14.07.18v1.9a50.76,50.76,0,0,0,5.78,0V13.06C6,13,6,12.93,6,12.84V10c0-.15-.05-.2-.11-.22V9.37c0-1.41,0-3.51,0-4.8H5.55v-.3c0-.08.11-.1.09-.23v-3L5.6,1h0l0,0,0,0V.51h0v0h0a.15.15,0,0,0,0,0,.16.16,0,0,0,0-.06L5.41.32l0,0L5.26.23,5.12.17h0L5,.11l-.16,0A3.45,3.45,0,0,0,4,0H1.77Z"/><path fill="#fff" d="M.77,2.77A4.31,4.31,0,0,1,3,2.33a4.31,4.31,0,0,1,2.26.44l-.38.92A7.51,7.51,0,0,0,3,3.41a7.9,7.9,0,0,0-1.91.27Z"/><path fill="#fff" d="M4.85,8a1.67,1.67,0,0,0-.65-1.3A.12.12,0,0,0,4,6.74v.95a.12.12,0,0,1,0,.09l-.9.65a.12.12,0,0,1-.13,0L2,7.77a.12.12,0,0,1,0-.09V6.73a.11.11,0,0,0-.18-.08A1.72,1.72,0,0,0,1.15,8,1.66,1.66,0,0,0,2,9.4a.19.19,0,0,1,.1.17l0,1.54a.1.1,0,0,0,.11.1H3.78c.07,0,.12,0,.11-.1V9.57A.22.22,0,0,1,4,9.4,1.7,1.7,0,0,0,4.85,8Z"/></svg>'
    };
    var AIRCRAFT_CATEGORY_LABEL = {
      'A1': 'Light', 'A2': 'Small', 'A3': 'Large', 'A4': 'High-vortex large', 'A5': 'Heavy',
      'A6': 'High performance', 'A7': 'Rotorcraft', 'B1': 'Glider', 'B2': 'Lighter-than-air',
      'B6': 'UAV/drone', 'B3': 'Parachutist', 'C1': 'Surface vehicle (emergency)', 'C2': 'Surface vehicle (service)'
    };
    var PLANE_SVG = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M12 1 L13 8.5 L21 12 L13 12.8 L12 17 L15 21 L12 19.5 L9 21 L12 17 L11 12.8 L3 12 L11 8.5 Z" fill="currentColor"/></svg>';
    var DEFAULT_BAND_COLORS = { ground: '#888888', low: '#ff5050', mid: '#ffcc33', high: '#66ccff', veryhigh: '#9d6bff' };
    var bandColors = Object.assign({}, DEFAULT_BAND_COLORS);

    function bandForAltitude(alt) {
      if (alt === undefined || alt === null || alt === 'ground') return 'ground';
      if (alt < 5000) return 'low';
      if (alt < 20000) return 'mid';
      if (alt < 40000) return 'high';
      return 'veryhigh';
    }

    // --- style injection (marker css, since this module owns its own look) ---
    var style = document.createElement('style');
    style.textContent =
      '.adsb-plane-wrap { display:flex; flex-direction:column; align-items:center; cursor:pointer; }' +
      // MapLibre's Marker sets `position: absolute` as an INLINE style on
      // whatever element it's given (.adsb-plane-wrap) to position it on the
      // map - that inline style beats any CSS class rule, so .adsb-plane-wrap
      // can never actually be made position:relative from a stylesheet. The
      // freq-ring is anchored to .adsb-plane-icon instead, which MapLibre
      // never touches, so its own position:relative here actually sticks.
      '.adsb-plane-icon { width:22px; height:22px; display:flex; align-items:center; justify-content:center; filter: drop-shadow(0 0 1px rgba(0,0,0,0.8)); position:relative; }' +
      '.adsb-plane-label { font-size:9px; color:#fff; text-shadow:0 0 2px #000, 0 0 2px #000; white-space:nowrap; margin-top:1px; }' +
      // Ring color comes from a CSS custom property set directly on the icon
      // element (see applyFreqRing) rather than a fixed color per class, so
      // it's user-selectable/persisted instead of hardcoded.
      '.adsb-plane-wrap.adsb-freq-ring .adsb-plane-icon::before { content:""; position:absolute; top:-3px; left:-3px; right:-3px; bottom:-3px; border-radius:50%; border:2px solid var(--adsb-freq-ring-color, currentColor); pointer-events:none; }' +
      // alerts: map-edge glow + the Alerts section's own controls
      '.adsb-alert-glow { position:absolute; top:0; left:0; right:0; bottom:0; pointer-events:none; z-index:4; display:none; box-shadow: inset 0 0 34px 12px var(--adsb-glow, #ff5050); animation: adsbGlowPulse 1.6s ease-in-out infinite; }' +
      '@keyframes adsbGlowPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }' +
      '#adsbOptionsPanel .adsbAlRow { display:flex; align-items:center; gap:4px; margin:3px 0; font-size:11px; }' +
      '#adsbOptionsPanel .adsbAlLbl { flex:0 0 52px; color:var(--dim); font-size:10px; }' +
      '#adsbOptionsPanel .adsbAlIn { background:#16222f; color:#cde; border:1px solid var(--border); font-size:11px; padding:2px 3px; min-width:0; }' +
      '#adsbOptionsPanel .adsbAlBtn { background:#16222f; color:#cde; border:1px solid var(--border); border-radius:3px; font-size:11px; padding:2px 8px; cursor:pointer; }' +
      '#adsbOptionsPanel .adsbAlItem { border:1px solid var(--border); border-radius:3px; margin:3px 0; }' +
      '#adsbOptionsPanel .adsbAlHead { display:flex; align-items:center; gap:5px; padding:3px 5px; cursor:pointer; font-size:11px; }' +
      '#adsbOptionsPanel .adsbAlHead .nm { flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }' +
      '#adsbOptionsPanel .adsbAlHead .snd { color:var(--dim); font-size:10px; white-space:nowrap; max-width:70px; overflow:hidden; text-overflow:ellipsis; }' +
      '#adsbOptionsPanel .adsbAlSw { width:10px; height:10px; border-radius:2px; flex:0 0 auto; }' +
      '#adsbOptionsPanel .adsbAlBody { padding:4px 6px 6px; border-top:1px solid var(--border); }' +
      '#adsbOptionsPanel .adsbAlCats { display:grid; grid-template-columns:1fr 1fr; gap:0 6px; }' +
      '#adsbOptionsPanel label.adsbAlChk { display:inline-flex; justify-content:flex-start; align-items:center; gap:3px; margin:0 6px 0 0; font-size:10px; cursor:pointer; white-space:nowrap; overflow:hidden; }';
    document.head.appendChild(style);

    // --- legend ---
    (function buildLegend() {
      var container = document.getElementById('adsbLegend');
      if (!container) return;
      var order = ['default', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'B1', 'B2', 'B3', 'B6', 'C1', 'C2'];
      order.forEach(function (code) {
        var svg = code === 'default' ? PLANE_SVG : AIRCRAFT_CATEGORY_SVG[code];
        if (!svg) return;
        var label = code === 'default' ? 'No category info received' : AIRCRAFT_CATEGORY_LABEL[code];
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; gap:6px;';
        var iconBox = document.createElement('div');
        iconBox.style.cssText = 'width:16px; height:16px; flex-shrink:0; display:flex; align-items:center; justify-content:center; color:#ffcc33;';
        iconBox.innerHTML = svg;
        var innerSvg = iconBox.querySelector('svg');
        if (innerSvg) { innerSvg.removeAttribute('width'); innerSvg.removeAttribute('height'); innerSvg.style.width = '14px'; innerSvg.style.height = '14px'; }
        var labelEl = document.createElement('span');
        labelEl.textContent = label + (code !== 'default' ? ' (' + code + ')' : '');
        row.appendChild(iconBox);
        row.appendChild(labelEl);
        container.appendChild(row);
      });
    })();
    var legendHeader = document.getElementById('adsbLegendHeader');
    var legendBody = document.getElementById('adsbLegend');
    var legendIcon = document.getElementById('adsbLegendToggleIcon');
    if (legendHeader) {
      legendBody.style.display = 'none';
      legendHeader.addEventListener('click', function () {
        var collapsed = legendBody.style.display === 'none';
        legendBody.style.display = collapsed ? 'flex' : 'none';
        legendIcon.innerHTML = collapsed ? '&#9650;' : '&#9660;';
      });
    }

    // --- heard panel: a "large" (440px) panel, resizable by its corner like a log
    // panel - matches DreadMap's #dataTable being its own dedicated, resizable
    // panel rather than bundled into the options panel. The manifest's
    // "resizable" flag applies to every panel this module injects at once, and
    // only this one panel should resize, so this is wired by hand here rather
    // than via manifest.json - reuses the base page's own panelsState/
    // persistPanel (plain top-level vars in index.html's script, so visible
    // here too) for position/size persistence, same mechanism every other
    // resizable panel uses.
    (function wireHeardPanelResize() {
      var panel = document.getElementById('adsbHeardPanel');
      if (!panel || typeof panelsState === 'undefined' || typeof persistPanel === 'undefined') return;
      panel.classList.add('resizable');
      var header = panel.querySelector('h2');
      var arrow = header.querySelector('.collapseArrow');
      var resetBtn = document.createElement('span');
      resetBtn.className = 'resetSizeBtn';
      resetBtn.title = 'Reset size/position';
      resetBtn.textContent = '⬚';
      header.insertBefore(resetBtn, arrow);
      resetBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        panel.style.width = '';
        panel.style.height = '';
        panel.style.left = '';
        panel.style.top = '';
        panel.style.right = '';
        var wasCollapsed = panelsState.adsbHeardPanel && panelsState.adsbHeardPanel.collapsed;
        panelsState.adsbHeardPanel = wasCollapsed ? { collapsed: true } : null;
        persistPanel('adsbHeardPanel');
      });
      var RESIZE_CORNER_PX = 16;
      var resizing = false;
      panel.addEventListener('mousedown', function (e) {
        var rect = panel.getBoundingClientRect();
        if (e.clientX >= rect.right - RESIZE_CORNER_PX && e.clientY >= rect.bottom - RESIZE_CORNER_PX) resizing = true;
      });
      window.addEventListener('mouseup', function () {
        if (!resizing) return;
        resizing = false;
        if (panel.offsetWidth === 0 || panel.offsetHeight === 0) return;
        panelsState.adsbHeardPanel = panelsState.adsbHeardPanel || {};
        panelsState.adsbHeardPanel.width = panel.offsetWidth;
        panelsState.adsbHeardPanel.height = panel.offsetHeight;
        persistPanel('adsbHeardPanel');
      });
    })();

    // --- state ---
    var aircraftMarkers = {}; // hex -> {marker, wrap, icon, labelEl, source, band, category, baseLat, baseLon, speedKt, trackDeg, baseTime, moving, transitionStart, transitionFromLon, transitionFromLat}
    var aircraftVisible = true;
    var onlineVisible = false;
    // Planes can't sit still on the map. Your own SDR copy of a plane wins only
    // while it's still getting new positions (SDR_FRESH_MS); after that the
    // online copy takes over. An SDR copy with no speed/heading of its own
    // borrows them from the online copy so it's dead-reckoned like the rest.
    var SDR_FRESH_MS = 10000, ONLINE_FRESH_MS = 20000;
    var sdrFix = {};       // hex -> { lat, lon, t } last time the SDR position actually changed
    var onlineLatest = {}; // hex -> { p, t } last online copy
    // Speed/heading worked out from the SDR's own positions (oldest fix in the
    // last 30 s to the newest), for planes whose speed/heading messages haven't
    // been decoded - works offline. Needs two positions at least 2 s apart.
    function motionFromFixes(hist) {
      if (!hist || hist.length < 2) return null;
      var a = hist[0], b = hist[hist.length - 1], dt = (b.t - a.t) / 1000;
      if (dt < 2) return null;
      var toRad = Math.PI / 180, la1 = a.lat * toRad, la2 = b.lat * toRad, dLa = la2 - la1, dLo = (b.lon - a.lon) * toRad;
      var h = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
      var meters = 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
      var kt = meters / dt * 1.943844;
      if (kt < 2 || kt > 900) return null; // not moving, or a bad position
      var y = Math.sin(dLo) * Math.cos(la2), x = Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dLo);
      return { speed: Math.round(kt), track: Math.round((Math.atan2(y, x) / toRad + 360) % 360) };
    }
    // Typical ground speed for an altitude (kt), for a plane whose speed we
    // don't have at all - so it still moves at a normal pace.
    function typicalSpeedForAltitude(alt) {
      if (typeof alt !== 'number') return 200;
      if (alt < 1000) return 120;
      if (alt < 5000) return 160;
      if (alt < 10000) return 230;
      if (alt < 18000) return 300;
      if (alt < 28000) return 380;
      return 450;
    }
    function sdrFresh(hex) { var f = sdrFix[hex]; return !!f && Date.now() - f.t < SDR_FRESH_MS; }
    function onlineCopy(hex) { var o = onlineLatest[hex]; return o && Date.now() - o.t < ONLINE_FRESH_MS ? o.p : null; }
    var freqRingVisible = false;
    var DEFAULT_FREQ_RING_COLORS = { '1090': '#66ccff', '978': '#ff9a3c' };
    var freqRingColors = Object.assign({}, DEFAULT_FREQ_RING_COLORS);
    var bandVisible = { ground: true, low: true, mid: true, high: true, veryhigh: true };
    var followedHex = null;
    var EARTH_RADIUS_M = 6371000;
    var CORRECTION_EASE_MS = 500;

    function applyFreqRing(wrap, freq) {
      wrap.classList.remove('adsb-freq-ring', 'adsb-freq-1090', 'adsb-freq-978');
      if (!freqRingVisible || !freq) return;
      wrap.classList.add('adsb-freq-ring', 'adsb-freq-' + freq);
      var icon = wrap.querySelector('.adsb-plane-icon');
      if (icon) icon.style.setProperty('--adsb-freq-ring-color', freqRingColors[freq] || '');
    }

    function popupHtmlFor(p) {
      var label = (p.flight && p.flight.trim()) ? p.flight.trim() : p.hex;
      return label + '<br>' +
        'Alt: ' + (p.altitude !== undefined ? p.altitude + ' ft' : '-') + '<br>' +
        'Speed: ' + (p.speed !== undefined ? p.speed + ' kt' + (p.speedEst ? ' (est.)' : '') : '-') + '<br>' +
        'Track: ' + (p.track !== undefined ? p.track + '°' + (p.trackEst ? ' (est.)' : '') : '-') + '<br>' +
        'Squawk: ' + (p.squawk || '-') + '<br>' +
        (AIRCRAFT_CATEGORY_LABEL[p.category] ? 'Type: ' + AIRCRAFT_CATEGORY_LABEL[p.category] + '<br>' : '') +
        'ICAO: ' + p.hex;
    }

    function planeWrap(track, color, label, category) {
      var wrap = document.createElement('div');
      wrap.className = 'adsb-plane-wrap';
      var icon = document.createElement('div');
      icon.className = 'adsb-plane-icon';
      icon.style.transform = 'rotate(' + ((typeof track === 'number') ? track : 0) + 'deg)';
      icon.style.color = color;
      icon.innerHTML = AIRCRAFT_CATEGORY_SVG[category] || PLANE_SVG;
      var labelEl = document.createElement('div');
      labelEl.className = 'adsb-plane-label';
      labelEl.textContent = label;
      wrap.appendChild(icon);
      wrap.appendChild(labelEl);
      return { wrap: wrap, icon: icon, labelEl: labelEl };
    }

    function removeMarker(hex) {
      var m = aircraftMarkers[hex];
      if (!m) return;
      m.marker.remove();
      delete aircraftMarkers[hex];
    }

    function upsertMarker(p, source) {
      var label = (p.flight && p.flight.trim()) ? p.flight.trim() : p.hex;
      var band = bandForAltitude(p.altitude);
      var color = bandColors[band];
      var popupHtml = popupHtmlFor(p);

      var existing = aircraftMarkers[p.hex];
      if (existing && existing.source === 'sdr' && source === 'online' && sdrFresh(p.hex)) {
        return; // local detection wins while it's live (it borrows speed/heading from this copy in pollSdr)
      }
      // hand the marker over in place (it glides to the new position instead of jumping)
      if (existing && existing.source !== source) existing.source = source;

      var moving = typeof p.speed === 'number' && p.speed > 0 && typeof p.track === 'number' && !p.onGround;

      if (existing) {
        existing.icon.style.transform = 'rotate(' + (p.track || 0) + 'deg)';
        existing.icon.style.color = color;
        if (existing.category !== p.category) {
          existing.icon.innerHTML = AIRCRAFT_CATEGORY_SVG[p.category] || PLANE_SVG;
          existing.category = p.category;
        }
        existing.labelEl.textContent = label;
        existing.popup.setHTML(popupHtml);
        existing.band = band;
        existing.wrap.style.display = (aircraftVisible && bandVisible[band]) ? '' : 'none';
        applyFreqRing(existing.wrap, p.freq);
        var isNewFix = (p.lat !== existing.baseLat || p.lon !== existing.baseLon);
        if (isNewFix) {
          var current = existing.marker.getLngLat();
          existing.transitionFromLon = current.lng;
          existing.transitionFromLat = current.lat;
          existing.transitionStart = Date.now();
          existing.baseLat = p.lat;
          existing.baseLon = p.lon;
          existing.baseTime = Date.now();
        }
        existing.speedKt = p.speed;
        existing.trackDeg = p.track;
        existing.moving = moving;
        if (!moving) existing.marker.setLngLat([p.lon, p.lat]);
        existing.lastSeen = Date.now();
        existing.flight = p.flight; existing.freq = p.freq; existing.altitude = p.altitude;
        existing.speed = p.speed; existing.track = p.track; existing.squawk = p.squawk;
        existing.validposition = p.validposition !== undefined ? p.validposition : 1;
        existing.messages = p.messages || existing.messages || 0;
      } else {
        var parts = planeWrap(p.track, color, label, p.category);
        parts.wrap.style.display = (aircraftVisible && bandVisible[band]) ? '' : 'none';
        applyFreqRing(parts.wrap, p.freq);
        var popup = new maplibregl.Popup({ offset: 12 }).setHTML(popupHtml);
        var marker = new maplibregl.Marker({ element: parts.wrap }).setLngLat([p.lon, p.lat]).setPopup(popup).addTo(map);
        parts.wrap.addEventListener('contextmenu', function (e) { showContextMenu(e, p.hex); });
        aircraftMarkers[p.hex] = {
          marker: marker, wrap: parts.wrap, icon: parts.icon, labelEl: parts.labelEl, popup: popup,
          source: source, band: band, category: p.category,
          baseLat: p.lat, baseLon: p.lon, speedKt: p.speed, trackDeg: p.track, baseTime: Date.now(), moving: moving,
          lastSeen: Date.now(), hex: p.hex,
          flight: p.flight, freq: p.freq, altitude: p.altitude, speed: p.speed, track: p.track,
          squawk: p.squawk, validposition: p.validposition !== undefined ? p.validposition : 1,
          messages: p.messages || 0
        };
      }
    }

    // --- heard table: sortable, matches DreadMap's dataTableSorter exactly - click a
    // header to sort by it (shows a ▲/▼ arrow, click again to reverse), with no
    // column selected it defaults to most-active-first (by message count, same as
    // DreadMap's renderDataTable default). Clicking a row selects/highlights it
    // (not just centers the map) and right-click follows, same as DreadMap.
    var heardSortCol = null;
    var heardSortDir = 1;
    var heardColumns = ['flight', 'hex', 'freq', 'altitude', 'speed', 'track', 'squawk', 'validposition'];
    var selectedHex = null;
    document.querySelectorAll('#adsbHeardTable th[data-sort]').forEach(function (th, i) {
      th.addEventListener('click', function () {
        if (heardSortCol === i) { heardSortDir = -heardSortDir; } else { heardSortCol = i; heardSortDir = 1; }
        document.querySelectorAll('#adsbHeardTable th[data-sort]').forEach(function (h, hi) {
          h.textContent = h.textContent.replace(/ [▲▼]$/, '');
          if (hi === heardSortCol) h.textContent += (heardSortDir === 1 ? ' ▲' : ' ▼');
        });
        refreshHeardTable();
      });
    });

    function selectAircraft(hex, panToIt) {
      selectedHex = hex;
      var m = aircraftMarkers[hex];
      if (panToIt && m) map.setCenter(m.marker.getLngLat());
      refreshHeardTable();
    }

    function refreshHeardTable() {
      var rowsEl = document.getElementById('adsbHeardRows');
      var count = document.getElementById('adsbHeardCount');
      var entries = Object.keys(aircraftMarkers).map(function (hex) { return aircraftMarkers[hex]; });
      count.textContent = entries.length;

      var field = heardSortCol !== null ? heardColumns[heardSortCol] : null;
      entries.sort(function (a, b) {
        if (field) {
          var va = a[field], vb = b[field];
          if (field === 'flight') { va = (va && va.trim()) || null; vb = (vb && vb.trim()) || null; }
          if (va === undefined || va === null || va === '') va = null;
          if (vb === undefined || vb === null || vb === '') vb = null;
          if (va === null && vb === null) return 0;
          if (va === null) return 1;
          if (vb === null) return -1;
          if (va < vb) return -1 * heardSortDir;
          if (va > vb) return 1 * heardSortDir;
          return 0;
        }
        return (b.messages || 0) - (a.messages || 0); // default: most-active first, matches DreadMap
      });

      rowsEl.innerHTML = '';
      entries.forEach(function (m) {
        var hasPos = m.validposition === 1;
        var flight = (m.flight && m.flight.trim()) ? m.flight.trim() : '-';
        var row = document.createElement('tr');
        var cls = (hasPos ? '' : 'adsb-no-pos') + (m.hex === selectedHex ? ' adsb-selected-row' : '');
        row.className = cls.trim();
        row.style.cssText = 'cursor:pointer;' + (m.source === 'online' ? ' color:var(--dim);' : '');
        row.innerHTML =
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + flight + (m.source === 'online' ? ' (online)' : '') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + m.hex + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (m.freq || '-') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (m.altitude !== undefined ? m.altitude : '-') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (m.speed !== undefined ? m.speed : '-') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (m.track !== undefined ? m.track + '°' : '-') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (m.squawk || '-') + '</td>' +
          '<td style="padding:3px 5px; border-bottom:1px solid #1a2a38; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">' + (hasPos ? 'yes' : 'no') + '</td>';
        if (m.hex === selectedHex) row.style.background = 'rgba(110,255,176,0.18)';
        if (!hasPos) row.style.opacity = '0.5';
        row.addEventListener('click', function () { selectAircraft(m.hex, true); });
        row.addEventListener('contextmenu', function (e) { showContextMenu(e, m.hex); });
        rowsEl.appendChild(row);
      });
    }

    // --- context menu (right-click a plane: follow/unfollow) ---
    var ctxMenu = document.getElementById('adsbContextMenu');
    function showContextMenu(e, hex) {
      e.preventDefault();
      e.stopPropagation();
      var entry = aircraftMarkers[hex];
      var label = entry ? entry.labelEl.textContent : hex;
      var actionLabel = (followedHex === hex) ? ('Unfollow ' + label) : ('Follow ' + label);
      ctxMenu.innerHTML = '';
      var item = document.createElement('div');
      item.textContent = actionLabel;
      item.style.cssText = 'padding:6px 12px; cursor:pointer; color:var(--text);';
      item.addEventListener('mouseenter', function () { item.style.background = 'var(--bg)'; });
      item.addEventListener('mouseleave', function () { item.style.background = ''; });
      item.addEventListener('click', function () {
        followedHex = (followedHex === hex) ? null : hex;
        ctxMenu.style.display = 'none';
      });
      ctxMenu.appendChild(item);
      ctxMenu.style.left = e.clientX + 'px';
      ctxMenu.style.top = e.clientY + 'px';
      ctxMenu.style.display = 'block';
    }
    document.addEventListener('click', function () { ctxMenu.style.display = 'none'; });
    map.on('dragstart', function () { followedHex = null; });

    // --- dead-reckoning animation ---
    function animate() {
      var now = Date.now();
      Object.keys(aircraftMarkers).forEach(function (hex) {
        var entry = aircraftMarkers[hex];
        if (!entry.moving) return;
        var dtSeconds = (now - entry.baseTime) / 1000;
        var distanceM = entry.speedKt * 0.514444 * dtSeconds;
        var trackRad = entry.trackDeg * Math.PI / 180;
        var latRad = entry.baseLat * Math.PI / 180;
        var deltaLat = (distanceM * Math.cos(trackRad)) / EARTH_RADIUS_M * (180 / Math.PI);
        var deltaLon = (distanceM * Math.sin(trackRad)) / (EARTH_RADIUS_M * Math.cos(latRad)) * (180 / Math.PI);
        var targetLat = entry.baseLat + deltaLat;
        var targetLon = entry.baseLon + deltaLon;
        if (entry.transitionStart && now - entry.transitionStart < CORRECTION_EASE_MS) {
          var t = (now - entry.transitionStart) / CORRECTION_EASE_MS;
          t = 1 - Math.pow(1 - t, 2);
          entry.marker.setLngLat([
            entry.transitionFromLon + (targetLon - entry.transitionFromLon) * t,
            entry.transitionFromLat + (targetLat - entry.transitionFromLat) * t
          ]);
        } else {
          entry.marker.setLngLat([targetLon, targetLat]);
        }
      });
      if (followedHex && aircraftMarkers[followedHex]) {
        map.setCenter(aircraftMarkers[followedHex].marker.getLngLat());
      } else if (followedHex) {
        followedHex = null;
      }
      requestAnimationFrame(animate);
    }
    requestAnimationFrame(animate);

    // --- polling ---
    // Drop a marker if we haven't re-seen it in this long. Kept in sync with
    // the server's own configured "drop after" timeout (refreshStatus1090
    // updates this as soon as it knows it) plus a buffer for poll-interval
    // slop - a hardcoded value shorter than the real server setting would
    // prune a marker too early (flickering out something the server still
    // considers live); one longer than it would leave a "ghost" marker
    // showing on screen well after the server has already forgotten that
    // aircraft, which silently breaks anything (like the frequency-ring
    // toggle) that re-derives its state from a fresh server snapshot instead
    // of the marker's own already-known fields.
    var STALE_PRUNE_MS = 90000;
    function pollSdr() {
      fetch(API + '/data').then(function (r) { return r.json(); }).then(function (planes) {
        var seen = {};
        var now = Date.now(), inData = {};
        planes.forEach(function (p) {
          if (!p.validposition) return;
          seen[p.hex] = true; inData[p.hex] = true;
          var f = sdrFix[p.hex];
          if (!f || f.lat !== p.lat || f.lon !== p.lon) {
            var hist = (f && f.hist) || [];
            hist.push({ lat: p.lat, lon: p.lon, t: now });
            while (hist.length > 2 && now - hist[0].t > 30000) hist.shift();
            sdrFix[p.hex] = { lat: p.lat, lon: p.lon, t: now, hist: hist };
          }
          var o = onlineCopy(p.hex);
          // SDR stopped getting positions and the online copy is current: let online drive it
          var cur = aircraftMarkers[p.hex];
          if (!sdrFresh(p.hex) && o && cur && cur.source === 'online') return;
          var q = { hex: p.hex, flight: p.flight, lat: p.lat, lon: p.lon, altitude: p.altitude, speed: p.speed, track: p.track, squawk: p.squawk, category: p.category, freq: p.freq, messages: p.messages };
          if (o) {
            if (!(typeof q.speed === 'number' && q.speed > 0)) q.speed = o.speed;
            if (typeof q.track !== 'number') q.track = o.track;
            if (!q.flight) q.flight = o.flight;
            if (!q.category) q.category = o.category;
          }
          if (!(typeof q.speed === 'number' && q.speed > 0) || typeof q.track !== 'number') {
            var mv = motionFromFixes(sdrFix[p.hex].hist);
            if (mv) {
              if (!(typeof q.speed === 'number' && q.speed > 0)) { q.speed = mv.speed; q.speedEst = true; }
              if (typeof q.track !== 'number') { q.track = mv.track; q.trackEst = true; }
            }
          }
          if (!(typeof q.speed === 'number' && q.speed > 0)) { q.speed = typicalSpeedForAltitude(q.altitude); q.speedEst = true; }
          upsertMarker(q, 'sdr');
        });
        Object.keys(sdrFix).forEach(function (hex) { if (!inData[hex]) delete sdrFix[hex]; });
        Object.keys(aircraftMarkers).forEach(function (hex) {
          var m = aircraftMarkers[hex];
          if (m.source !== 'sdr') return;
          if (!seen[hex] && Date.now() - m.lastSeen > STALE_PRUNE_MS) removeMarker(hex);
        });
        refreshHeardTable();
        checkAlerts(planes);
      }).catch(function () { setGlow(null); });
    }

    var onlineBusy = false;
    function pollOnline() {
      if (!onlineVisible || onlineBusy) return;
      var b = map.getBounds();
      var url = API + '/online?lamin=' + b.getSouth() + '&lomin=' + b.getWest() + '&lamax=' + b.getNorth() + '&lomax=' + b.getEast();
      onlineBusy = true;
      fetch(url).then(function (r) { return r.json(); }).then(function (planes) {
        onlineBusy = false;
        if (!Array.isArray(planes)) return;
        var now = Date.now();
        planes.forEach(function (p) { onlineLatest[p.hex] = { p: p, t: now }; });
        Object.keys(onlineLatest).forEach(function (hex) { if (now - onlineLatest[hex].t > ONLINE_FRESH_MS) delete onlineLatest[hex]; });
        // Re-check here, not just before the fetch started - unchecking "online
        // data" mid-request already removes the markers (see the toggle's own
        // handler), but a fetch that was already in flight before that would
        // still resolve afterward and silently re-add them right back, making
        // it look like turning the toggle off did nothing for a moment.
        if (!onlineVisible) return;
        var seen = {};
        planes.forEach(function (p) {
          seen[p.hex] = true;
          upsertMarker(p, 'online');
        });
        Object.keys(aircraftMarkers).forEach(function (hex) {
          var m = aircraftMarkers[hex];
          if (m.source !== 'online' || seen[hex]) return;
          // still heard by the radio: hand it back instead of removing it
          if (sdrFix[hex]) m.source = 'sdr'; else removeMarker(hex);
        });
        refreshHeardTable();
      }).catch(function () { onlineBusy = false; });
    }

    // --- alerts ---
    // The rules are saved on the Allmap machine (GET/PUT /alerts); they're
    // checked here, in the browser, against what the radios hear (/data - your
    // own SDRs only, not online data), and the sound plays in this browser.
    // An alert fires once when a matching plane shows up; it's over when that
    // plane has been gone or stopped matching for ALERT_OVER_MS, and the next
    // time it matches it fires again.
    var alerts = [], alertSoundFiles = [], alertBuiltins = [], openAlertId = null;
    var alertState = {}; // alert id -> { hex: last time it matched }
    var ALERT_OVER_MS = 60000;
    var OUT_KEY = 'adsbAlertOutputLabel', VOL_KEY = 'adsbAlertVolume'; // per browser: each machine has its own outputs
    var CAT_ORDER = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'B1', 'B2', 'B3', 'B6', 'C1', 'C2'];
    var CAT_SHORT = { A4: 'High-vortex', A6: 'High perf.', B2: 'Balloon/blimp', C1: 'Emergency veh.', C2: 'Service veh.' }; // fit the 2-column list; full name on hover
    var BUILTIN_NAMES = { chime: 'Chime', beep: 'Beep', double: 'Double beep', ping: 'Ping', siren: 'Siren' };

    function escHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    function setAlertNote(msg) { document.getElementById('adsbAlertNote').textContent = msg || ''; }

    var glowEl = document.createElement('div');
    glowEl.className = 'adsb-alert-glow';
    map.getContainer().appendChild(glowEl);
    function setGlow(color) {
      if (!color) { glowEl.style.display = 'none'; return; }
      glowEl.style.setProperty('--adsb-glow', color);
      glowEl.style.display = 'block';
    }

    // Built-in sounds are made here as little WAV files, so they play through
    // the same <audio> path (and picked output) as uploaded ones.
    function makeWav(fn, seconds) {
      var rate = 22050, n = Math.floor(rate * seconds), buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
      function str(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
      str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt '); v.setUint32(16, 16, true);
      v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
      v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
      for (var i = 0; i < n; i++) { var s = Math.max(-1, Math.min(1, fn(i / rate))); v.setInt16(44 + i * 2, Math.round(s * 26000), true); }
      return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    }
    function burst(t, f, start, len) { // sine burst with short fades so it doesn't click
      if (t < start || t > start + len) return 0;
      var x = t - start, env = Math.min(1, x / 0.01, (len - x) / 0.04);
      return Math.sin(2 * Math.PI * f * x) * env;
    }
    var BUILTIN_MAKERS = {
      chime: function () { return makeWav(function (t) { return 0.6 * burst(t, 880, 0, 0.6) * Math.exp(-4 * t) + 0.6 * burst(t, 1318, 0.18, 0.6) * Math.exp(-4 * Math.max(0, t - 0.18)); }, 0.85); },
      beep: function () { return makeWav(function (t) { return 0.7 * burst(t, 1000, 0, 0.25); }, 0.3); },
      double: function () { return makeWav(function (t) { return 0.7 * (burst(t, 1000, 0, 0.14) + burst(t, 1000, 0.24, 0.14)); }, 0.42); },
      ping: function () { return makeWav(function (t) { return 0.8 * burst(t, 1760, 0, 0.7) * Math.exp(-7 * t); }, 0.7); },
      siren: function () { return makeWav(function (t) { var env = Math.min(1, t / 0.02, (1.5 - t) / 0.08); return 0.6 * env * Math.sin(2 * Math.PI * 750 * t - 150 * Math.cos(4 * Math.PI * t)); }, 1.5); }
    };
    var builtinUrls = {};
    function soundUrl(sound) {
      if (!sound) return '';
      if (sound.indexOf('builtin:') === 0) {
        var k = sound.slice(8);
        if (!builtinUrls[k] && BUILTIN_MAKERS[k]) builtinUrls[k] = BUILTIN_MAKERS[k]();
        return builtinUrls[k] || '';
      }
      if (sound.indexOf('file:') === 0) return API + '/sounds/' + encodeURIComponent(sound.slice(5));
      return '';
    }
    function soundLabel(sound) {
      if (!sound) return 'no sound';
      if (sound.indexOf('builtin:') === 0) return BUILTIN_NAMES[sound.slice(8)] || sound.slice(8);
      return sound.slice(5);
    }

    // Output picking needs a secure page (https, or the Allmap PC itself at
    // localhost) and a browser with setSinkId; otherwise the default output.
    function canPickOutput() {
      return window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.enumerateDevices && typeof HTMLMediaElement.prototype.setSinkId === 'function';
    }
    function applySink(el) {
      var label = localStorage.getItem(OUT_KEY) || '';
      if (!label || !canPickOutput()) return Promise.resolve();
      return navigator.mediaDevices.enumerateDevices().then(function (devs) {
        var d = devs.filter(function (x) { return x.kind === 'audiooutput' && x.label === label; })[0];
        return d ? el.setSinkId(d.deviceId) : null;
      }).catch(function () {});
    }
    function playSound(sound) {
      var url = soundUrl(sound);
      if (!url) return;
      var el = new Audio(url);
      el.volume = Number(localStorage.getItem(VOL_KEY) || 80) / 100;
      applySink(el).then(function () { return el.play(); }).then(function () {
        if (/browser rule/.test(document.getElementById('adsbAlertNote').textContent)) setAlertNote('');
      }).catch(function () {
        setAlertNote('Click anywhere on this page once so alerts can play sound (browser rule).');
      });
    }
    function fillOutputs() {
      var sel = document.getElementById('adsbAlertOut');
      if (!canPickOutput()) {
        sel.innerHTML = '<option value="">this device\'s default output</option>';
        sel.disabled = true;
        setAlertNote(window.isSecureContext ? 'This browser can\'t pick an output; alerts play on its default output.'
          : 'Opened over http from another device, the browser can\'t pick an output; alerts play on this device\'s default output.');
        return;
      }
      if (!sel.options.length) sel.innerHTML = '<option value="">default output</option>';
      navigator.mediaDevices.enumerateDevices().then(function (devs) {
        var outs = devs.filter(function (d) { return d.kind === 'audiooutput'; });
        var saved = localStorage.getItem(OUT_KEY) || '';
        var named = outs.some(function (d) { return d.label; });
        var h = '<option value="">default output</option>';
        outs.forEach(function (d, i) {
          if (!d.label) return;
          h += '<option value="' + escHtml(d.label) + '"' + (d.label === saved ? ' selected' : '') + '>' + escHtml(d.label) + '</option>';
        });
        if (!named && outs.length) h += '<option value="__names">Show output names...</option>';
        sel.innerHTML = h;
      }).catch(function () {});
    }
    document.getElementById('adsbAlertOut').addEventListener('change', function (e) {
      if (e.target.value === '__names') {
        // device names are hidden until the page has had audio permission once (browser privacy rule)
        navigator.mediaDevices.getUserMedia({ audio: true }).then(function (s) { s.getTracks().forEach(function (t) { t.stop(); }); fillOutputs(); })
          .catch(function () { setAlertNote('Permission refused - only the default output can be used.'); fillOutputs(); });
        return;
      }
      localStorage.setItem(OUT_KEY, e.target.value);
    });
    var volEl = document.getElementById('adsbAlertVol');
    volEl.value = localStorage.getItem(VOL_KEY) || 80;
    volEl.addEventListener('change', function () { localStorage.setItem(VOL_KEY, volEl.value); });
    document.getElementById('adsbAlertTest').addEventListener('click', function () {
      var a = alerts.filter(function (x) { return x.id === openAlertId && x.sound; })[0];
      playSound(a ? a.sound : 'builtin:chime');
    });
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', fillOutputs);

    function alertMatches(a, p) {
      if (a.calls.length) {
        var f = String(p.flight || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (a.calls.indexOf(f) === -1) return false;
      }
      if (a.freqs.length && a.freqs.indexOf(String(p.freq)) === -1) return false;
      if (a.cats.length && a.cats.indexOf(p.category) === -1) return false;
      if (a.altMode) {
        var alt = p.altitude;
        if (typeof alt !== 'number') return false;
        if (a.altMode === 'above' && a.altA != null && !(alt > a.altA)) return false;
        if (a.altMode === 'below' && a.altA != null && !(alt < a.altA)) return false;
        if (a.altMode === 'between' && a.altA != null && a.altB != null && !(alt >= Math.min(a.altA, a.altB) && alt <= Math.max(a.altA, a.altB))) return false;
      }
      return true;
    }
    function checkAlerts(planes) {
      var now = Date.now(), glow = null;
      alerts.forEach(function (a) {
        if (!a.on) { alertState[a.id] = {}; return; }
        var st = alertState[a.id] || (alertState[a.id] = {});
        var isNew = false, matchedNow = false;
        planes.forEach(function (p) {
          if (!alertMatches(a, p)) return;
          matchedNow = true;
          if (!st[p.hex]) isNew = true;
          st[p.hex] = now;
        });
        Object.keys(st).forEach(function (hex) { if (now - st[hex] > ALERT_OVER_MS) delete st[hex]; });
        if (isNew) playSound(a.sound); // once per alert per poll, even if several planes showed up at once
        if (matchedNow && a.glow && !glow) glow = a.color;
      });
      setGlow(glow);
    }

    function alertSummary(a) {
      if (a.name) return a.name;
      var parts = [];
      if (a.calls.length) parts.push(a.calls.join(' '));
      if (a.freqs.length) parts.push(a.freqs.join('/'));
      if (a.cats.length) parts.push(a.cats.map(function (c) { return AIRCRAFT_CATEGORY_LABEL[c] || c; }).join(', '));
      if (a.altMode && a.altA != null) parts.push(a.altMode === 'between' ? a.altA + '-' + (a.altB == null ? '?' : a.altB) + ' ft' : a.altMode + ' ' + a.altA + ' ft');
      return parts.join(', ') || 'Any plane';
    }
    function soundOptions(sel) {
      var h = '<option value="">No sound</option>';
      alertBuiltins.forEach(function (k) { h += '<option value="builtin:' + k + '"' + (sel === 'builtin:' + k ? ' selected' : '') + '>' + escHtml(BUILTIN_NAMES[k] || k) + '</option>'; });
      alertSoundFiles.forEach(function (f) { h += '<option value="file:' + escHtml(f) + '"' + (sel === 'file:' + f ? ' selected' : '') + '>' + escHtml(f) + '</option>'; });
      return h + '<option value="__upload">Upload wav/mp3...</option>';
    }
    function renderAlerts() {
      var box = document.getElementById('adsbAlertList');
      box.innerHTML = alerts.map(function (a) {
        var open = a.id === openAlertId;
        var h = '<div class="adsbAlItem" data-id="' + a.id + '">' +
          '<div class="adsbAlHead"><input type="checkbox" data-f="on"' + (a.on ? ' checked' : '') + ' title="Alert on/off">' +
          '<span class="nm">' + escHtml(alertSummary(a)) + '</span><span class="snd">' + escHtml(soundLabel(a.sound)) + '</span>' +
          (a.glow ? '<span class="adsbAlSw" style="background:' + a.color + '" title="Glow"></span>' : '<span class="snd">no glow</span>') +
          '<span class="collapseArrow">' + (open ? '&#9660;' : '&#9654;') + '</span></div>';
        if (open) {
          h += '<div class="adsbAlBody">' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Name</span><input class="adsbAlIn" data-f="name" style="flex:1 1 auto;" value="' + escHtml(a.name) + '" placeholder="(optional)"></div>' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Callsigns</span><input class="adsbAlIn" data-f="calls" style="flex:1 1 auto;" value="' + escHtml(a.calls.join(' ')) + '" placeholder="any - e.g. SWA1234 N123AB"></div>' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Frequency</span>' +
              '<label class="adsbAlChk"><input type="checkbox" data-f="freq" data-v="1090"' + (!a.freqs.length || a.freqs.indexOf('1090') !== -1 ? ' checked' : '') + '>1090</label>' +
              '<label class="adsbAlChk"><input type="checkbox" data-f="freq" data-v="978"' + (!a.freqs.length || a.freqs.indexOf('978') !== -1 ? ' checked' : '') + '>978</label></div>' +
            '<div class="adsbAlRow" style="align-items:flex-start;"><span class="adsbAlLbl">Type<br><span style="font-size:9px;">none = any</span></span><div class="adsbAlCats" style="flex:1 1 auto;">' +
              CAT_ORDER.map(function (c) { return '<label class="adsbAlChk" title="' + escHtml(AIRCRAFT_CATEGORY_LABEL[c]) + ' (' + c + ')"><input type="checkbox" data-f="cat" data-v="' + c + '"' + (a.cats.indexOf(c) !== -1 ? ' checked' : '') + '>' + escHtml(CAT_SHORT[c] || AIRCRAFT_CATEGORY_LABEL[c]) + '</label>'; }).join('') +
            '</div></div>' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Altitude</span><select class="adsbAlIn" data-f="altMode">' +
              [['', 'any'], ['above', 'above'], ['below', 'below'], ['between', 'between']].map(function (o) { return '<option value="' + o[0] + '"' + (a.altMode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
              (a.altMode ? '<input type="number" class="adsbAlIn" data-f="altA" style="width:58px;" value="' + (a.altA == null ? '' : a.altA) + '">' : '') +
              (a.altMode === 'between' ? '-<input type="number" class="adsbAlIn" data-f="altB" style="width:58px;" value="' + (a.altB == null ? '' : a.altB) + '">' : '') +
              (a.altMode ? ' ft' : '') + '</div>' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Sound</span><select class="adsbAlIn" data-f="sound" style="flex:1 1 auto;">' + soundOptions(a.sound) + '</select>' +
              '<button type="button" class="adsbAlBtn" data-f="play" title="Play it">&#9654;</button></div>' +
            '<div class="adsbAlRow"><span class="adsbAlLbl">Glow</span><label class="adsbAlChk"><input type="checkbox" data-f="glow"' + (a.glow ? ' checked' : '') + '>map edge</label>' +
              '<input type="color" data-f="color" value="' + a.color + '"></div>' +
            '<div class="adsbAlRow" style="justify-content:flex-end;"><button type="button" class="adsbAlBtn" data-f="delete">Delete</button></div>' +
            '</div>';
        }
        return h + '</div>';
      }).join('') || '<div style="font-size:10px; color:var(--dim);">No alerts yet.</div>';
    }
    function saveAlerts() {
      return fetch(API + '/alerts', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ alerts: alerts }) })
        .then(function (r) { return r.json(); })
        .then(function (r) {
          if (r.error) throw new Error(r.error);
          alerts = r.alerts; alertSoundFiles = r.sounds || alertSoundFiles; alertBuiltins = r.builtin || alertBuiltins;
          renderAlerts();
        }).catch(function (e) { setAlertNote('Saving alerts failed: ' + e.message); });
    }
    function loadAlerts() {
      fetch(API + '/alerts').then(function (r) { return r.json(); }).then(function (r) {
        if (!r || !Array.isArray(r.alerts)) return;
        alerts = r.alerts; alertSoundFiles = r.sounds || []; alertBuiltins = r.builtin || [];
        renderAlerts();
      }).catch(function () {});
    }
    var uploadInput = document.createElement('input');
    uploadInput.type = 'file'; uploadInput.accept = '.wav,.mp3,audio/wav,audio/mpeg'; uploadInput.style.display = 'none';
    document.body.appendChild(uploadInput);
    var uploadFor = null;
    uploadInput.addEventListener('cancel', function () { renderAlerts(); });
    uploadInput.addEventListener('change', function () {
      var file = uploadInput.files[0], a = uploadFor;
      uploadInput.value = '';
      if (!file || !a) { renderAlerts(); return; }
      setAlertNote('Uploading ' + file.name + '...');
      fetch(API + '/sounds?name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file })
        .then(function (r) { return r.json(); })
        .then(function (r) {
          if (r.error) throw new Error(r.error);
          alertSoundFiles = r.sounds; a.sound = 'file:' + r.name; setAlertNote('');
          return saveAlerts();
        }).catch(function (e) { setAlertNote('Upload failed: ' + e.message); renderAlerts(); });
    });
    var listEl = document.getElementById('adsbAlertList');
    function alertFor(el) {
      var item = el.closest('.adsbAlItem');
      return item ? alerts.filter(function (x) { return x.id === item.dataset.id; })[0] : null;
    }
    listEl.addEventListener('click', function (e) {
      var a = alertFor(e.target); if (!a) return;
      var f = e.target.dataset.f;
      if (f === 'play') { playSound(a.sound); return; }
      if (f === 'delete') { alerts = alerts.filter(function (x) { return x !== a; }); delete alertState[a.id]; saveAlerts(); return; }
      if (e.target.closest('.adsbAlHead') && e.target.tagName !== 'INPUT') {
        openAlertId = openAlertId === a.id ? null : a.id;
        renderAlerts();
      }
    });
    listEl.addEventListener('change', function (e) {
      var a = alertFor(e.target); if (!a) return;
      var t = e.target, f = t.dataset.f;
      if (f === 'on') a.on = t.checked;
      else if (f === 'name') a.name = t.value;
      else if (f === 'calls') a.calls = t.value.toUpperCase().split(/[\s,]+/).map(function (c) { return c.replace(/[^A-Z0-9]/g, ''); }).filter(Boolean);
      else if (f === 'freq') {
        var item = t.closest('.adsbAlItem');
        var on = Array.prototype.filter.call(item.querySelectorAll('input[data-f="freq"]'), function (x) { return x.checked; }).map(function (x) { return x.dataset.v; });
        a.freqs = on.length === 1 ? on : []; // both (or neither) = any
      } else if (f === 'cat') {
        a.cats = Array.prototype.filter.call(t.closest('.adsbAlItem').querySelectorAll('input[data-f="cat"]'), function (x) { return x.checked; }).map(function (x) { return x.dataset.v; });
      } else if (f === 'altMode') a.altMode = t.value;
      else if (f === 'altA') a.altA = t.value === '' ? null : Math.round(Number(t.value));
      else if (f === 'altB') a.altB = t.value === '' ? null : Math.round(Number(t.value));
      else if (f === 'sound') {
        if (t.value === '__upload') { uploadFor = a; uploadInput.click(); return; }
        a.sound = t.value;
      } else if (f === 'glow') a.glow = t.checked;
      else if (f === 'color') a.color = t.value;
      else return;
      saveAlerts();
    });
    document.getElementById('adsbAlertAdd').addEventListener('click', function () {
      var id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      alerts.push({ id: id, on: true, name: '', calls: [], freqs: [], cats: [], altMode: '', altA: null, altB: null, sound: 'builtin:chime', glow: false, color: '#ff5050' });
      openAlertId = id;
      saveAlerts();
    });
    fillOutputs();
    loadAlerts();

    pollSdr();
    setInterval(pollSdr, 2000);
    setInterval(pollOnline, 5000);

    // --- toggles ---
    document.getElementById('adsbShowToggle').addEventListener('change', function (e) {
      aircraftVisible = e.target.checked;
      Object.keys(aircraftMarkers).forEach(function (hex) {
        var m = aircraftMarkers[hex];
        m.wrap.style.display = (aircraftVisible && bandVisible[m.band]) ? '' : 'none';
      });
    });
    document.getElementById('adsbOnlineToggle').addEventListener('change', function (e) {
      onlineVisible = e.target.checked;
      saveSettings({ adsbOnline: onlineVisible });
      if (!onlineVisible) {
        onlineLatest = {};
        // Only planes that only online data has go away - one your radio
        // hears stays on the map (handed back to the radio's copy).
        Object.keys(aircraftMarkers).forEach(function (hex) {
          var m = aircraftMarkers[hex];
          if (m.source !== 'online') return;
          if (sdrFix[hex]) m.source = 'sdr'; else removeMarker(hex);
        });
        refreshHeardTable();
      } else {
        pollOnline();
      }
    });
    document.getElementById('adsbFreqRingToggle').addEventListener('change', function (e) {
      freqRingVisible = e.target.checked;
      // Use each marker's own already-known freq (stored on it by upsertMarker,
      // same field the heard table uses) instead of a separate fetch('/data')
      // snapshot - that fetch was a race: a marker still on screen but already
      // aged out of the server's current list (a "ghost" - see the stale-timing
      // fix below) would be missing from it and silently lose its ring, while
      // fresher ones kept theirs, which is exactly the "only some planes get a
      // ring" symptom.
      Object.keys(aircraftMarkers).forEach(function (hex) {
        var m = aircraftMarkers[hex];
        applyFreqRing(m.wrap, m.freq);
      });
    });
    document.querySelectorAll('.adsbBandToggle').forEach(function (cb) {
      cb.addEventListener('change', function () {
        bandVisible[cb.dataset.band] = cb.checked;
        Object.keys(aircraftMarkers).forEach(function (hex) {
          var m = aircraftMarkers[hex];
          m.wrap.style.display = (aircraftVisible && bandVisible[m.band]) ? '' : 'none';
        });
      });
    });

    // --- altitude-band colors: user-selectable, persisted via the shared
    // settings store (saveSettings/fetch('/api/settings') are the base page's
    // own global helpers, reusable here) under its own "adsbBandColors" key -
    // reuses the same color-picker + "Reset colors" pattern the base map's
    // airport/runway/repeater colors already use (see CHECKLIST.md).
    function repaintBandColor(band) {
      Object.keys(aircraftMarkers).forEach(function (hex) {
        var m = aircraftMarkers[hex];
        if (m.band === band) m.icon.style.color = bandColors[band];
      });
    }
    function applyBandColorsToInputs() {
      Object.keys(bandColors).forEach(function (band) {
        var input = document.getElementById('adsbColor-' + band);
        if (input) input.value = bandColors[band];
      });
    }
    // Frequency-ring colors (1090/978) - same reusable pattern, persisted
    // under their own "adsbFreqRingColors" settings key. Re-applies live to
    // every marker currently showing a ring, not just future ones.
    function repaintFreqRingColor(freq) {
      Object.keys(aircraftMarkers).forEach(function (hex) {
        var m = aircraftMarkers[hex];
        if (m.wrap.classList.contains('adsb-freq-' + freq)) {
          m.icon.style.setProperty('--adsb-freq-ring-color', freqRingColors[freq]);
        }
      });
    }
    function applyFreqRingColorsToInputs() {
      document.getElementById('adsbColor-freq1090').value = freqRingColors['1090'];
      document.getElementById('adsbColor-freq978').value = freqRingColors['978'];
    }
    fetch('/api/settings').then(function (r) { return r.json(); }).then(function (settings) {
      if (settings.adsbBandColors) bandColors = Object.assign({}, DEFAULT_BAND_COLORS, settings.adsbBandColors);
      applyBandColorsToInputs();
      if (settings.adsbFreqRingColors) freqRingColors = Object.assign({}, DEFAULT_FREQ_RING_COLORS, settings.adsbFreqRingColors);
      applyFreqRingColorsToInputs();
      if (settings.adsbOnline) { // Online data checkbox is remembered
        document.getElementById('adsbOnlineToggle').checked = true;
        onlineVisible = true;
        pollOnline();
      }
    }).catch(function () {});
    Object.keys(DEFAULT_BAND_COLORS).forEach(function (band) {
      var input = document.getElementById('adsbColor-' + band);
      if (!input) return;
      input.addEventListener('input', function () {
        bandColors[band] = input.value;
        repaintBandColor(band);
        saveSettings({ adsbBandColors: bandColors });
      });
    });
    document.getElementById('adsbColor-freq1090').addEventListener('input', function (e) {
      freqRingColors['1090'] = e.target.value;
      repaintFreqRingColor('1090');
      saveSettings({ adsbFreqRingColors: freqRingColors });
    });
    document.getElementById('adsbColor-freq978').addEventListener('input', function (e) {
      freqRingColors['978'] = e.target.value;
      repaintFreqRingColor('978');
      saveSettings({ adsbFreqRingColors: freqRingColors });
    });
    document.getElementById('adsbResetColorsLink').addEventListener('click', function (e) {
      e.preventDefault();
      bandColors = Object.assign({}, DEFAULT_BAND_COLORS);
      applyBandColorsToInputs();
      Object.keys(bandColors).forEach(repaintBandColor);
      freqRingColors = Object.assign({}, DEFAULT_FREQ_RING_COLORS);
      applyFreqRingColorsToInputs();
      repaintFreqRingColor('1090');
      repaintFreqRingColor('978');
      saveSettings({ adsbBandColors: bandColors, adsbFreqRingColors: freqRingColors });
    });

    // --- radio pickers (radios themselves are owned entirely by the Radio
    // Control module now - this just lists whichever ones it has connected
    // and lets you pick one for each band; no device/gain UI here at all). ---
    var radio1090Select = document.getElementById('adsbRadio1090Select');
    var radio978Select = document.getElementById('adsbRadio978Select');

    function populateRadioSelect(select, radios, selectedId) {
      select.innerHTML = '<option value="">None</option>';
      radios.forEach(function (r) {
        var opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = r.name;
        if (r.id === selectedId) opt.selected = true;
        select.appendChild(opt);
      });
    }

    // Each band's selection always comes from the server's own status (kept
    // here), never from what the other dropdown happens to show - the two
    // status polls used to rebuild both lists from each other's half-updated
    // DOM value, so one could flip to "None" while still running.
    var server1090 = null, server978 = null;
    function refreshRadioSelects() {
      fetch(API + '/radios').then(function (r) { return r.json(); }).then(function (radios) {
        if (document.activeElement !== radio1090Select) populateRadioSelect(radio1090Select, radios, server1090);
        if (document.activeElement !== radio978Select) populateRadioSelect(radio978Select, radios, server978);
      }).catch(function () {
        radio1090Select.innerHTML = '<option value="">Radio Control unavailable</option>';
        radio978Select.innerHTML = '<option value="">Radio Control unavailable</option>';
      });
    }

    function refreshStatus1090() {
      fetch(API + '/status1090').then(function (r) { return r.json(); }).then(function (s) {
        document.getElementById('adsb1090Status').textContent = s.radioId
          ? ('Running' + (s.lastError ? ' — last error: ' + s.lastError : ''))
          : (s.lastError ? 'Stopped — last error: ' + s.lastError : 'Stopped');
        document.getElementById('adsbStaleInput').value = s.staleSeconds;
        if (typeof s.staleSeconds === 'number') STALE_PRUNE_MS = s.staleSeconds * 1000 + 30000; // 30s buffer for poll-interval slop
        server1090 = s.radioId || null;
        refreshRadioSelects();
      }).catch(function () {});
    }
    function refreshStatus978() {
      fetch(API + '/status978').then(function (r) { return r.json(); }).then(function (s) {
        document.getElementById('adsb978Status').textContent = s.radioId
          ? ('Running' + (s.lastError ? ' — last error: ' + s.lastError : ''))
          : (s.lastError ? 'Stopped — last error: ' + s.lastError : 'Stopped');
        server978 = s.radioId || null;
        refreshRadioSelects();
      }).catch(function () {});
    }

    radio1090Select.addEventListener('change', function () {
      var radioId = radio1090Select.value;
      var url = radioId ? (API + '/select1090') : (API + '/release1090');
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ radioId: radioId }) })
        .then(refreshStatus1090);
    });
    radio978Select.addEventListener('change', function () {
      var radioId = radio978Select.value;
      var url = radioId ? (API + '/select978') : (API + '/release978');
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ radioId: radioId }) })
        .then(refreshStatus978);
    });
    document.getElementById('adsbStaleInput').addEventListener('change', function (e) {
      fetch(API + '/stale-timeout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seconds: parseFloat(e.target.value) }) });
    });

    refreshStatus1090();
    refreshStatus978();
    setInterval(refreshStatus1090, 5000);
    setInterval(refreshStatus978, 5000);
  }
})();
