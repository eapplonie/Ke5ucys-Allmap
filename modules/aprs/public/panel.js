// APRS panel + map layer. All settings live server-side (modules/aprs/data/
// settings.json); every control saves as soon as it changes.
(function () {
  var API = '/api/modules/aprs';
  var ICONS = '/modules/aprs/icons/';
  var $ = function (id) { return document.getElementById(id); };
  var panel = $('aprsPanel');
  if (!panel) return;

  var settings = null;
  var symbolNames = {};
  var status = null;

  function api(method, url, body) {
    return fetch(API + url, {
      method: method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (!r.ok) throw new Error(b.error || ('HTTP ' + r.status));
        return b;
      });
    });
  }
  function save(patch) {
    return api('PUT', '/settings', patch).then(function (s) { settings = s; renderSummaries(); return s; });
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ago(t) {
    if (!t) return 'never';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }
  function hhmm(t) { var d = new Date(t); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2); }

  // ---------- sections (min/max, remembered) ----------
  Array.prototype.forEach.call(panel.querySelectorAll('.aSec'), function (sec) {
    var head = sec.querySelector('.aSecHead');
    var arrow = head.querySelector('.collapseArrow');
    head.addEventListener('click', function () {
      var closed = !sec.classList.contains('closed');
      sec.classList.toggle('closed', closed);
      arrow.innerHTML = closed ? '&#9654;' : '&#9660;';
      var ui = {}; ui[sec.dataset.sec] = closed;
      save({ ui: ui });
    });
  });
  function applySections() {
    Array.prototype.forEach.call(panel.querySelectorAll('.aSec'), function (sec) {
      var closed = !!(settings.ui || {})[sec.dataset.sec];
      sec.classList.toggle('closed', closed);
      sec.querySelector('.collapseArrow').innerHTML = closed ? '&#9654;' : '&#9660;';
    });
  }

  // ---------- static choices ----------
  var SSIDS = ['none (home station)', '1 (generic)', '2 (generic)', '3 (generic)', '4 (generic)', '5 (phone / other network)', '6 (special activity)', '7 (handheld)', '8 (boat / RV)', '9 (mobile)', '10 (internet / IGate)', '11 (balloon / aircraft)', '12 (one-way tracker)', '13 (weather)', '14 (truck)', '15 (generic)'];
  SSIDS.forEach(function (label, i) { var o = document.createElement('option'); o.value = i; o.textContent = i ? '-' + label : label; $('aprsSsid').appendChild(o); });

  var COMMON = ['/-', '/>', '/j', '/k', '/v', '/<', '/b', '/[', '/;', '/y', '/#', '/r', '/_', '/s', '/R', "/'"];
  function fillSymbols() {
    var sel = $('aprsSymbol');
    sel.innerHTML = '';
    var groups = [['Common', COMMON], ['Primary table', Object.keys(symbolNames).filter(function (k) { return k[0] === '/'; })], ['Alternate table', Object.keys(symbolNames).filter(function (k) { return k[0] === '\\'; })]];
    groups.forEach(function (g) {
      var og = document.createElement('optgroup'); og.label = g[0];
      g[1].forEach(function (k) {
        if (!symbolNames[k]) return;
        var o = document.createElement('option'); o.value = k; o.textContent = symbolNames[k] + '  (' + k + ')';
        og.appendChild(o);
      });
      sel.appendChild(og);
    });
  }

  function fillDevices() {
    return api('GET', '/devices').then(function (d) {
      [['aprsIn', d.in, settings.audioIn], ['aprsOut', d.out, settings.audioOut]].forEach(function (x) {
        var sel = $(x[0]); sel.innerHTML = '<option value="">- none -</option>';
        var names = x[1].map(function (dev) { return dev.name; });
        if (x[2] && names.indexOf(x[2]) === -1) names.push(x[2]);
        names.forEach(function (n) { var o = document.createElement('option'); o.value = n; o.textContent = n + (x[1].some(function (dv) { return dv.name === n; }) ? '' : ' (not plugged in)'); sel.appendChild(o); });
        sel.value = x[2] || '';
      });
    }).catch(function (e) { $('aprsRadioErr').textContent = 'Sound cards: ' + e.message; });
  }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('aprsPtt'); sel.innerHTML = '<option value="">None - radio uses VOX</option>';
      list.forEach(function (r) {
        var o = document.createElement('option'); o.value = r.id;
        o.textContent = r.name + ' (PTT: ' + (r.pttMethod || 'vox').toUpperCase() + (r.connected ? '' : ', disconnected') + ')';
        sel.appendChild(o);
      });
      if (settings.pttRadioId && !list.some(function (r) { return r.id === settings.pttRadioId; })) {
        var o = document.createElement('option'); o.value = settings.pttRadioId; o.textContent = '(radio no longer in Radio Control)'; sel.appendChild(o);
      }
      sel.value = settings.pttRadioId || '';
    });
  }

  // ---------- bind controls ----------
  function bind(id, getPatch, ev) {
    $(id).addEventListener(ev || 'change', function () { save(getPatch($(id))).catch(function (e) { alertIn(id, e.message); }); });
  }
  function alertIn(id, msg) {
    var sec = $(id).closest('.aSec');
    var err = sec && sec.querySelector('.aErr');
    if (err) { err.textContent = msg; setTimeout(function () { err.textContent = ''; }, 6000); }
  }
  bind('aprsCall', function (el) { el.value = el.value.toUpperCase().trim(); return { callsign: el.value }; });
  bind('aprsSsid', function (el) { return { ssid: parseInt(el.value, 10) }; });
  bind('aprsSymbol', function (el) { return { symbol: el.value }; });
  // Position: manual (typed / map center) or the GPS module's live fix.
  function gpsMode() { return settings && settings.positionSource === 'gps'; }
  function curPos() {
    if (!settings) return { lat: null, lon: null };
    if (gpsMode()) return status && status.position && status.position.source === 'gps' ? status.position : { lat: null, lon: null };
    return settings.position || { lat: null, lon: null };
  }
  function renderPosition() {
    if (!settings) return;
    var g = gpsMode(), p = curPos();
    $('aprsPosSrc').value = g ? 'gps' : 'manual';
    ['aprsLat', 'aprsLon'].forEach(function (id) { $(id).readOnly = g; $(id).style.opacity = g ? '0.75' : ''; });
    $('aprsUseCenter').disabled = g;
    $('aprsUseCenter').style.opacity = g ? '0.5' : '';
    var sp = g && status && status.position ? status.position : null;
    var gpsState = sp ? (sp.held && sp.gps === 'fix' ? 'held ' + sp.heldAgeSec + ' s' : sp.gps) : '';
    $('aprsLatLbl').textContent = g ? 'Latitude (GPS' + (gpsState && gpsState !== 'fix' ? ': ' + gpsState : '') + ')' : 'Latitude';
    $('aprsLatLbl').style.color = sp && sp.held ? '#ffcc33' : '';
    $('aprsLonLbl').textContent = g ? 'Longitude (GPS)' : 'Longitude';
    if (g) {
      $('aprsLat').value = p.lat != null ? Number(p.lat).toFixed(5) : '';
      $('aprsLon').value = p.lon != null ? Number(p.lon).toFixed(5) : '';
      $('aprsLat').placeholder = $('aprsLon').placeholder = 'no GPS fix';
    } else {
      $('aprsLat').placeholder = 'e.g. 30.2672'; $('aprsLon').placeholder = 'e.g. -97.7431';
    }
  }
  $('aprsPosSrc').addEventListener('change', function () {
    var g = $('aprsPosSrc').value === 'gps';
    save({ positionSource: g ? 'gps' : 'manual' }).then(function () {
      if (!g) {
        $('aprsLat').value = settings.position && settings.position.lat != null ? settings.position.lat : '';
        $('aprsLon').value = settings.position && settings.position.lon != null ? settings.position.lon : '';
      }
      renderPosition(); pollStatus(); drawMe();
    }).catch(function (e) { alertIn('aprsPosSrc', e.message); });
  });
  bind('aprsLat', function (el) { return { position: { lat: el.value === '' ? null : Number(el.value) } }; });
  bind('aprsLon', function (el) { return { position: { lon: el.value === '' ? null : Number(el.value) } }; });
  bind('aprsPath', function (el) { return { path: el.value }; });
  bind('aprsIn', function (el) { return { audioIn: el.value }; });
  bind('aprsOut', function (el) { return { audioOut: el.value }; });
  bind('aprsPtt', function (el) { return { pttRadioId: el.value }; });
  function showFreq() {
    var mhz = Number(settings.frequencyMhz), sel = $('aprsFreq');
    var match = Array.prototype.filter.call(sel.options, function (o) { return o.value !== 'custom' && Math.abs(Number(o.value) - mhz) < 1e-6; })[0];
    sel.value = match ? match.value : 'custom';
    $('aprsFreqCustomWrap').style.visibility = sel.value === 'custom' ? 'visible' : 'hidden';
    if (sel.value === 'custom' && document.activeElement !== $('aprsFreqCustom')) $('aprsFreqCustom').value = mhz ? mhz.toFixed(3) : '';
  }
  $('aprsFreq').addEventListener('change', function () {
    var v = $('aprsFreq').value;
    if (v === 'custom') { $('aprsFreqCustomWrap').style.visibility = 'visible'; $('aprsFreqCustom').value = Number(settings.frequencyMhz).toFixed(3); $('aprsFreqCustom').focus(); return; }
    save({ frequencyMhz: Number(v) }).then(showFreq).catch(function (e) { alertIn('aprsFreq', e.message); });
  });
  $('aprsFreqCustom').addEventListener('change', function () {
    save({ frequencyMhz: Number($('aprsFreqCustom').value) }).then(showFreq).catch(function (e) { alertIn('aprsFreqCustom', e.message); });
  });
  $('aprsTune').addEventListener('click', function () {
    var b = $('aprsTune'); b.disabled = true; b.textContent = 'Tuning...';
    var note = $('aprsTuneNote');
    note.textContent = ''; note.style.color = '';
    api('POST', '/tune').then(function (r) { note.textContent = r.summary; })
      .catch(function (e) { note.textContent = 'Tune: ' + e.message; note.style.color = '#ff9a9a'; })
      .then(function () { b.disabled = false; b.textContent = 'Tune radio'; });
  });
  // Input volume = the Windows recording level of the input sound card. The
  // slider shows the real Windows level (read every 3 s) and sets + saves it.
  var inVolDragging = false;
  // On the Pi (Linux) it's the sound card's own ALSA level instead of Windows'.
  var onLinux = false;
  fetch('/api/platform').then(function (r) { return r.json(); }).then(function (p) {
    onLinux = !!p.linux;
    if (onLinux) {
      var lbl = $('aprsInVol').closest('label');
      if (lbl) { lbl.title = "The sound card's own recording level (ALSA). Saved, and put back every time receive starts."; lbl.firstChild.firstChild.textContent = 'Input volume (sound card) '; }
    }
  }).catch(function () {});
  function showInVol(r) {
    var v = r && Number.isFinite(r.volume) ? r.volume : null;
    if (!inVolDragging && v !== null) $('aprsInVol').value = v;
    $('aprsInVolVal').textContent = r && r.noControl ? '(this sound card has no level control - set it on the radio)'
      : v === null ? '(no input selected)' : v + '%' + (r.muted ? (onLinux ? ' - muted' : ' - muted in Windows') : '');
    $('aprsInVol').disabled = v === null;
  }
  function readInVol() {
    if (!settings || !settings.audioIn) { showInVol(null); return; }
    var sec = $('aprsInVol').closest('.aSec');
    if (sec && sec.classList.contains('closed')) return; // only while Radio & audio is open
    api('GET', '/input-volume').then(showInVol).catch(function (e) { $('aprsInVolVal').textContent = '(' + e.message + ')'; });
  }
  $('aprsInVol').addEventListener('input', function () { inVolDragging = true; $('aprsInVolVal').textContent = $('aprsInVol').value + '%'; });
  $('aprsInVol').addEventListener('change', function () {
    api('PUT', '/input-volume', { volume: parseInt($('aprsInVol').value, 10) })
      .then(function (r) { inVolDragging = false; showInVol(r); })
      .catch(function (e) { inVolDragging = false; alertIn('aprsInVol', e.message); });
  });
  $('aprsIn').addEventListener('change', function () { setTimeout(readInVol, 300); });
  setInterval(readInVol, 3000);
  bind('aprsRx', function (el) { return { rxEnabled: el.checked }; });
  bind('aprsTx', function (el) { return { txEnabled: el.checked }; });
  bind('aprsTxDelay', function (el) { return { txDelayMs: parseInt(el.value, 10) }; });
  $('aprsTxLevel').addEventListener('input', function () { $('aprsTxLevelVal').textContent = $('aprsTxLevel').value + '%'; });
  bind('aprsTxLevel', function (el) { return { txLevel: parseInt(el.value, 10) }; });
  bind('aprsIsOn', function (el) { return { aprsIs: { enabled: el.checked } }; });
  bind('aprsIsServer', function (el) { return { aprsIs: { server: el.value } }; });
  bind('aprsIsRange', function (el) { return { aprsIs: { rangeKm: parseInt(el.value, 10) } }; });
  bind('aprsBcOn', function (el) { return { beacon: { enabled: el.checked } }; });
  bind('aprsBcInt', function (el) { return { beacon: { intervalMin: parseInt(el.value, 10) } }; });
  bind('aprsBcVia', function (el) { return { beacon: { via: el.value } }; });
  bind('aprsBcComment', function (el) { return { beacon: { comment: el.value } }; });
  bind('aprsMsgVia', function (el) { return { messaging: { via: el.value } }; });
  bind('aprsAutoAck', function (el) { return { messaging: { autoAck: el.checked } }; });
  bind('aprsShow', function (el) { return { display: { show: el.checked } }; });
  bind('aprsLabels', function (el) { return { display: { labels: el.checked } }; });
  bind('aprsTracks', function (el) { return { display: { tracks: el.checked } }; });
  bind('aprsShowRf', function (el) { return { display: { showRf: el.checked } }; });
  bind('aprsShowIs', function (el) { return { display: { showIs: el.checked } }; });
  bind('aprsWind', function (el) { return { display: { windArrows: el.checked } }; });
  bind('aprsWxOnly', function (el) { return { display: { weatherOnly: el.checked } }; });
  bind('aprsTemp', function (el) { return { display: { tempLabels: el.checked } }; });
  $('aprsTemp').addEventListener('change', function () { if (settings) { settings.display.tempLabels = $('aprsTemp').checked; redrawAll(); } });
  // Applied locally right away so the redraw doesn't wait for the save.
  $('aprsWind').addEventListener('change', function () { if (settings) { settings.display.windArrows = $('aprsWind').checked; drawWind(); } });
  $('aprsWxOnly').addEventListener('change', function () { if (settings) { settings.display.weatherOnly = $('aprsWxOnly').checked; redrawAll(); } });  bind('aprsRoutes', function (el) { return { display: { routes: el.checked } }; });
  $('aprsRoutes').addEventListener('change', function () { setTimeout(function () { drawRoute(); refreshRoutePopup(); }, 50); });
  bind('aprsRfRing', function (el) { return { display: { rfRing: el.checked } }; });
  bind('aprsRfRingColor', function (el) { return { display: { rfRingColor: el.value } }; }, 'input');
  bind('aprsHeardMeRing', function (el) { return { display: { heardMeRing: el.checked } }; });
  bind('aprsHeardMeRingColor', function (el) { return { display: { heardMeRingColor: el.value } }; }, 'input');
  function applyRingColor() {
    var d = (settings && settings.display) || {};
    document.documentElement.style.setProperty('--aprs-ring-color', d.rfRingColor || '#6effb0');
    document.documentElement.style.setProperty('--aprs-ring2-color', d.heardMeRingColor || '#ff9a3c');
  }
  $('aprsRfRingColor').addEventListener('input', function () { document.documentElement.style.setProperty('--aprs-ring-color', $('aprsRfRingColor').value); });
  $('aprsHeardMeRingColor').addEventListener('input', function () { document.documentElement.style.setProperty('--aprs-ring2-color', $('aprsHeardMeRingColor').value); });
  $('aprsHeardMeRing').addEventListener('change', function () { if (settings) { settings.display.heardMeRing = $('aprsHeardMeRing').checked; redrawAll(); } });
  // Heard me = some station handled something I sent within the last hour.
  var HEARD_ME_MS = 3600000;
  function heardMeRecent(s) {
    if (!s.heardMe) return false;
    var last = 0;
    Object.keys(s.heardMe).forEach(function (k) { if (s.heardMe[k] > last) last = s.heardMe[k]; });
    return Date.now() - last < HEARD_ME_MS;
  }
  bind('aprsIconStyle', function (el) { return { display: { iconStyle: el.value } }; });
  bind('aprsMonoColor', function (el) { return { display: { monoColor: el.value } }; }, 'input');
  bind('aprsStale', function (el) { return { display: { staleMin: parseInt(el.value, 10) } }; });
  bind('aprsLog', function (el) { return { logging: el.checked }; });
  $('aprsRfRing').addEventListener('change', function () { if (settings) { settings.display.rfRing = $('aprsRfRing').checked; redrawAll(); } });
  ['aprsShow', 'aprsLabels', 'aprsTracks', 'aprsShowRf', 'aprsShowIs', 'aprsIconStyle', 'aprsMonoColor', 'aprsStale'].forEach(function (id) {
    $(id).addEventListener(id === 'aprsMonoColor' ? 'input' : 'change', function () { setTimeout(redrawAll, 50); });
  });

  $('aprsUseCenter').addEventListener('click', function () {
    if (!window.map) return;
    var c = window.map.getCenter();
    $('aprsLat').value = c.lat.toFixed(4); $('aprsLon').value = c.lng.toFixed(4);
    save({ position: { lat: +c.lat.toFixed(4), lon: +c.lng.toFixed(4) } });
  });
  $('aprsBcNow').addEventListener('click', function () {
    var b = $('aprsBcNow'); b.disabled = true; b.textContent = 'Sending...';
    api('POST', '/beacon').then(function () { b.textContent = 'Sent'; })
      .catch(function (e) { $('aprsBcErr').textContent = e.message; b.textContent = 'Beacon now'; })
      .then(function () { setTimeout(function () { b.disabled = false; b.textContent = 'Beacon now'; $('aprsBcErr').textContent = ''; }, 3000); });
  });
  $('aprsMsgText').addEventListener('input', function () { $('aprsMsgLeft').textContent = (67 - $('aprsMsgText').value.length) + ' left'; });
  function sendMsg() {
    var to = $('aprsMsgTo').value.trim().toUpperCase(), text = $('aprsMsgText').value.trim();
    $('aprsMsgErr').textContent = '';
    api('POST', '/messages', { to: to, text: text, via: $('aprsMsgVia').value }).then(function () {
      $('aprsMsgText').value = ''; $('aprsMsgLeft').textContent = ''; loadMessages();
    }).catch(function (e) { $('aprsMsgErr').textContent = e.message; });
  }
  $('aprsMsgSend').addEventListener('click', sendMsg);
  $('aprsMsgText').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendMsg(); });
  $('aprsMsgClear').addEventListener('click', function () {
    api('DELETE', '/messages').then(loadMessages).catch(function (e) { $('aprsMsgErr').textContent = e.message; });
  });
  $('aprsClear').addEventListener('click', function () {
    api('DELETE', '/stations').then(function () {
      Object.keys(markers).forEach(function (id) { markers[id].marker.remove(); });
      markers = {}; stations = {}; drawTracks();
    });
  });

  function applySettingsToControls() {
    var s = settings;
    $('aprsCall').value = s.callsign || '';
    $('aprsSsid').value = s.ssid || 0;
    $('aprsSymbol').value = s.symbol || '/-';
    $('aprsLat').value = s.position && s.position.lat != null ? s.position.lat : '';
    $('aprsLon').value = s.position && s.position.lon != null ? s.position.lon : '';
    $('aprsPath').value = s.path || '';
    renderPosition();
    $('aprsRx').checked = !!s.rxEnabled;
    $('aprsTx').checked = !!s.txEnabled;
    showFreq();
    readInVol();
    $('aprsTxDelay').value = String(s.txDelayMs);
    $('aprsTxLevel').value = s.txLevel; $('aprsTxLevelVal').textContent = s.txLevel + '%';
    $('aprsIsOn').checked = !!s.aprsIs.enabled;
    $('aprsIsServer').value = s.aprsIs.server;
    $('aprsIsRange').value = String(s.aprsIs.rangeKm);
    $('aprsBcOn').checked = !!s.beacon.enabled;
    $('aprsBcInt').value = String(s.beacon.intervalMin);
    $('aprsBcVia').value = s.beacon.via;
    $('aprsBcComment').value = s.beacon.comment || '';
    $('aprsMsgVia').value = s.messaging.via;
    $('aprsAutoAck').checked = !!s.messaging.autoAck;
    $('aprsShow').checked = !!s.display.show;
    $('aprsLabels').checked = !!s.display.labels;
    $('aprsTracks').checked = !!s.display.tracks;
    $('aprsShowRf').checked = !!s.display.showRf;
    $('aprsShowIs').checked = !!s.display.showIs;
    $('aprsRoutes').checked = s.display.routes !== false;
    $('aprsWind').checked = !!s.display.windArrows;
    $('aprsWxOnly').checked = !!s.display.weatherOnly;
    $('aprsTemp').checked = !!s.display.tempLabels;
    $('aprsRfRing').checked = !!s.display.rfRing;
    $('aprsRfRingColor').value = s.display.rfRingColor || '#6effb0';
    $('aprsHeardMeRing').checked = !!s.display.heardMeRing;
    $('aprsHeardMeRingColor').value = s.display.heardMeRingColor || '#ff9a3c';
    applyRingColor();
    $('aprsIconStyle').value = s.display.iconStyle;
    $('aprsMonoColor').value = s.display.monoColor;
    $('aprsStale').value = String(s.display.staleMin);
    $('aprsLog').checked = !!s.logging;
    $('aprsPkView').value = s.display.packetView === 'raw' ? 'raw' : 'decoded';
    renderPackets();
    applySections();
    renderSummaries();
  }

  // Collapsed sections still show a one-line summary in their header.
  function renderSummaries() {
    if (!settings) return;
    var s = settings, st = status;
    var me = st && st.myCall ? st.myCall : (s.callsign ? s.callsign + (s.ssid ? '-' + s.ssid : '') : 'no callsign');
    var gp = st && st.position;
    var posTxt = s.positionSource === 'gps' ? (gp && gp.lat != null ? (gp.held ? 'GPS (held)' : 'GPS') : 'GPS: ' + ((gp && gp.gps) || 'no fix')) : (s.position && s.position.lat != null ? 'manual position' : 'no position');
    $('aprsSumStation').textContent = me + ' · ' + (symbolNames[s.symbol] || s.symbol) + ' · ' + posTxt;
    $('aprsSumRadio').textContent = Number(s.frequencyMhz).toFixed(3) + ' MHz · ' + (s.rxEnabled ? 'RX on' : 'RX off') + ' · ' + (s.txEnabled ? 'TX enabled' : 'TX off');
    $('aprsSumIs').textContent = s.aprsIs.enabled ? s.aprsIs.server + ' · ' + s.aprsIs.rangeKm + ' km' : 'off';
    $('aprsSumBeacon').textContent = s.beacon.enabled ? 'every ' + s.beacon.intervalMin + ' min via ' + { rf: 'radio', is: 'APRS-IS', both: 'radio + APRS-IS' }[s.beacon.via] : 'off';
    $('aprsSumMap').textContent = s.display.show ? (s.display.iconStyle === 'aprs' ? 'APRS symbols' : 'single color') + ' · remove after ' + $('aprsStale').selectedOptions[0].textContent : 'hidden';
    var pass = st && st.passcode != null ? String(st.passcode) : '';
    $('aprsPasscode').value = pass;
  }

  // ---------- status ----------
  function renderStatus() {
    var st = status;
    if (!st) return;
    var rx = st.rx;
    $('aprsStRx').textContent = !st.running ? 'module stopped' : rx.on ? (rx.noAudio ? 'NO AUDIO from the sound card' : (rx.busy ? 'receiving packet' : 'listening') + ' · ' + rx.frames + ' decoded') : (rx.error ? 'error' : 'off');
    $('aprsStRx').title = rx.error || rx.device || '';
    var tx = st.tx;
    $('aprsStTx').textContent = tx.busy ? 'TRANSMITTING' : !tx.enabled ? 'disabled' : tx.error ? 'error' : tx.last ? 'last ' + ago(tx.last) : 'ready';
    $('aprsStTx').style.color = tx.busy ? '#ff6060' : '';
    $('aprsStTx').title = tx.error || '';
    var is = st.is;
    $('aprsStIs').textContent = is.connected ? (is.verified ? 'connected' : 'connected (receive only)') : (settings && settings.aprsIs.enabled ? (st.offline ? 'offline mode' : is.error ? 'retrying' : 'connecting') : 'off');
    $('aprsStIs').title = is.server || is.error || '';
    $('aprsIsNote').textContent = is.connected ? ('Server ' + (is.server || '?') + (is.verified ? ' · login verified (can send)' : ' · not verified - set a valid callsign to send')) : (is.error ? 'Last error: ' + is.error : (st.offline ? "Ke5ucy's Allmap is in offline mode - APRS-IS stays off until you switch to online." : ''));
    $('aprsStCount').textContent = Object.keys(stations).length + ' on map · ' + (st.unread ? st.unread + ' unread' : 'no unread');
    $('aprsStCount').style.color = st.unread ? '#ffcc33' : '';
    $('aprsRadioErr').textContent = rx.error && settings.rxEnabled ? 'Input: ' + rx.error : (tx.error ? 'Transmit: ' + tx.error : '');
    if (gpsMode()) { renderPosition(); drawMe(); }
    renderSummaries();
  }
  // Receive bar, live (last 0.1 s), polled 10 times a second while the panel is showing:
  // green = loudness (RMS), blue behind it = peak (red when the peak is clipping).
  function renderLevel(r) {
    $('aprsStLevel').style.width = (r.noAudio ? 100 : Math.min(100, r.level)) + '%';   // no audio: full grey bar, not a level
    $('aprsStLevel').style.background = r.noAudio ? '#55606b' : '#6effb0';
    $('aprsStPeak').style.width = (r.noAudio ? 0 : Math.min(100, r.peak || 0)) + '%';
    $('aprsStPeak').style.background = (r.peak || 0) > 90 ? '#ff6060' : '#66ccff';
  }
  var levelBusy = false;
  function pollLevel() {
    if (levelBusy || !$('aprsStLevel').offsetParent) return;
    if (!status || !status.running || !status.rx.on) { renderLevel({ level: 0, peak: 0, noAudio: false }); return; }
    levelBusy = true;
    api('GET', '/level').then(function (r) { levelBusy = false; renderLevel(r); }).catch(function () { levelBusy = false; });
  }
  function pollStatus() {
    api('GET', '/status').then(function (s) {
      var hadUnread = status && status.unread;
      status = s; renderStatus();
      if (s.unread !== hadUnread) loadMessages();
    }).catch(function () {});
  }

  // ---------- packet monitor (fixed number of rows, no scrolling) ----------
  var PK_ROWS = 10, pkSeq = 0, pkList = [], pkGen = 0;
  function pollPackets() {
    var gen = pkGen;
    api('GET', '/packets?since=' + pkSeq).then(function (r) {
      if (gen !== pkGen || !r.packets.length) return; // a Clear happened while this was in flight
      pkSeq = r.seq;
      pkList = pkList.concat(r.packets).slice(-PK_ROWS);
      renderPackets();
    }).catch(function () {});
  }
  // Decoded = plain-language summary (from the server); Raw = the packet as sent.
  // The hover text shows the other one.
  $('aprsPkClear').addEventListener('click', function () {
    pkGen++;
    api('DELETE', '/packets').then(function (r) {
      pkGen++; pkSeq = r.seq; pkList = [];
      var html = '';
      for (var k = 0; k < PK_ROWS; k++) html += '<div class="aRow"></div>';
      $('aprsPkRows').innerHTML = html;
      $('aprsSumPk').textContent = '';
    }).catch(function () {});
  });
  function renderPackets() {
    if (!pkList.length) return;
    var decoded = !settings || (settings.display.packetView || 'decoded') === 'decoded';
    var html = '';
    for (var i = pkList.length - 1; i >= 0; i--) {
      var p = pkList[i];
      var shown = decoded && p.summary ? p.summary : p.text;
      var other = decoded && p.summary ? p.text : (p.summary || p.text);
      html += '<div class="aRow" title="' + esc(other) + '"><span class="t">' + hhmm(p.t) + '</span><span class="s src-' + p.source + '">' + p.source.toUpperCase() + '</span><span class="x">' + esc(shown) + '</span></div>';
    }
    for (var k = pkList.length; k < PK_ROWS; k++) html += '<div class="aRow"></div>';
    $('aprsPkRows').innerHTML = html;
    $('aprsSumPk').textContent = 'last: ' + pkList[pkList.length - 1].from + ' ' + hhmm(pkList[pkList.length - 1].t);
  }
  $('aprsPkView').addEventListener('change', function () {
    var v = $('aprsPkView').value;
    if (settings) settings.display.packetView = v;
    renderPackets(); // instant; then saved
    save({ display: { packetView: v } }).catch(function (e) { alertIn('aprsPkView', e.message); });
  });

  // ---------- messages (last 8, no scrolling) ----------
  var MSG_ROWS = 8;
  function loadMessages() {
    api('GET', '/messages').then(function (list) {
      var rows = list.slice(-MSG_ROWS), html = '';
      for (var i = rows.length - 1; i >= 0; i--) {
        var m = rows[i];
        var who = m.dir === 'in' ? m.from + ' → me' : 'me → ' + m.to;
        var st = m.dir === 'out' ? ' <span style="color:' + (m.status === 'acked' ? '#6effb0' : m.status === 'pending' ? '#ffcc33' : '#ff9a9a') + '">[' + m.status + ']</span>' : '';
        html += '<div class="aRow" title="' + esc(m.text) + '"><span class="t">' + hhmm(m.t) + '</span><span class="s src-' + (m.dir === 'in' ? 'rf' : 'tx') + '" style="flex:0 0 auto;">' + esc(who) + '</span><span class="x">' + esc(m.text) + st + '</span></div>';
      }
      for (var k = rows.length; k < MSG_ROWS; k++) html += '<div class="aRow"></div>';
      $('aprsMsgRows').innerHTML = html;
      var unread = list.filter(function (m) { return m.dir === 'in' && !m.read; }).length;
      $('aprsSumMsg').textContent = unread ? unread + ' unread' : list.length + ' total';
      if (unread && !panel.querySelector('[data-sec=messages]').classList.contains('closed')) api('POST', '/messages/read');
    }).catch(function () {});
  }

  // ---------- map layer ----------
  var stations = {}, markers = {}, lastSince = 0;
  // Single-color shapes (same set DreadMap uses), chosen from the APRS symbol.
  var SHAPES = {
    home: '<path d="M12 2 L22 12 L19 12 L19 21 L14 21 L14 14 L10 14 L10 21 L5 21 L5 12 L2 12 Z"/>',
    tower: '<path d="M12 1 L15 9 L13 9 L14 21 L10 21 L11 9 L9 9 Z M6 9 L4 6 M18 9 L20 6 M7 13 L4 12 M17 13 L20 12"/>',
    dot: '<circle cx="12" cy="12" r="7"/>',
    person: '<circle cx="12" cy="4.5" r="2.3"/><path d="M8 20 L10.5 12 L8.5 9 L12 8 L15.5 9 L13.5 12 L16 20 L14 20 L12 14 L10 20 Z"/>',
    radio: '<rect x="7" y="9" width="10" height="13" rx="1.5"/><rect x="9.5" y="3" width="1.6" height="7" rx="0.8"/>',
    car: '<path d="M4 16 L5 11 L8 9 L16 9 L19 11 L20 16 Z"/><circle cx="8" cy="17" r="2"/><circle cx="16" cy="17" r="2"/>',
    truck: '<rect x="2" y="10" width="11" height="7"/><path d="M13 12 L18 12 L21 15 L21 17 L13 17 Z"/><circle cx="6" cy="18" r="2"/><circle cx="17" cy="18" r="2"/>',
    tent: '<path d="M12 4 L22 20 L17 20 L12 10 L7 20 L2 20 Z"/>',
    bike: '<circle cx="6" cy="17" r="4" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="18" cy="17" r="4" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6 17 L10 9 L16 9 M10 9 L14 17 M14 17 L18 17" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    boat: '<path d="M3 16 L21 16 L18 21 L6 21 Z"/><path d="M11 16 L11 3 L17 9 L11 11" fill="none" stroke="currentColor" stroke-width="1.2"/>',
    plane: '<path d="M12 1 L13 8.5 L21 12 L13 12.8 L12 17 L15 21 L12 19.5 L9 21 L12 17 L11 12.8 L3 12 L11 8.5 Z"/>',
    star: '<path d="M12 1 L15 8.5 L23 9 L17 14 L19 22 L12 17.5 L5 22 L7 14 L1 9 L9 8.5 Z"/>'
  };
  var SHAPE_OF = {
    '/>': 'car', '/j': 'car', '/!': 'car', '/=': 'car', '/k': 'truck', '/u': 'truck', '/v': 'truck', '/R': 'truck', '/U': 'truck', '/a': 'truck', '/f': 'truck', '/4': 'truck',
    '/<': 'bike', '/b': 'bike', '/s': 'boat', '/Y': 'boat', '/C': 'boat', "/'": 'plane', '/^': 'plane', '/X': 'plane', '/g': 'plane', '/O': 'plane',
    '/-': 'home', '/h': 'home', '/H': 'home', '/K': 'home', '/#': 'tower', '\\#': 'tower', '/r': 'tower', '/&': 'tower', '\\&': 'tower', '/n': 'tower', '/8': 'tower',
    '/[': 'person', '/e': 'person', '/;': 'tent', '/y': 'radio', '/`': 'radio', '/_': 'star', '\\!': 'star'
  };
  function iconHtml(s) {
    var d = settings.display;
    var table = s.symTable || '/', code = s.symCode || '/';
    if (d.iconStyle === 'mono') {
      var key = (table === '/' ? '/' : '\\') + code;
      var shape = SHAPES[SHAPE_OF[key] || 'dot'];
      return '<svg width="20" height="20" viewBox="0 0 24 24" fill="' + d.monoColor + '" stroke="#0b1622" stroke-width="0.75" style="color:' + d.monoColor + '">' + shape + '</svg>';
    }
    var alt = table !== '/';
    var file = ICONS + (alt ? 'A' : 'P') + code.charCodeAt(0) + '.png';
    var ovl = alt && table !== '\\' ? '<span class="aprs-ovl">' + esc(table) + '</span>' : '';
    return '<img src="' + file + '" alt="" onerror="this.style.display=\'none\'">' + ovl;
  }

  function distanceKm(lat1, lon1, lat2, lon2) {
    var R = 6371, toR = Math.PI / 180;
    var dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  function popupHtml(s) {
    var key = (s.symTable === '/' ? '/' : '\\') + (s.symCode || '');
    var h = '<b>' + esc(s.label) + '</b>' + (s.isObject ? ' <span style="color:#8fa8bd">(object from ' + esc(s.owner) + ')</span>' : '') + '<br>';
    if (symbolNames[key]) h += '<span style="color:#8fa8bd">' + esc(symbolNames[key]) + '</span><br>';
    if (s.micE && s.micE.message) h += 'Mic-E: ' + esc(s.micE.message) + '<br>';
    if (s.speedKnots != null || s.course != null) h += 'Course ' + (s.course != null ? s.course + '&deg;' : '-') + ' · ' + (s.speedKnots != null ? Math.round(s.speedKnots * 1.15078) + ' mph' : '-') + '<br>';
    if (s.altitudeFt != null) h += 'Altitude ' + s.altitudeFt + ' ft<br>';
    if (s.weather) {
      var w = s.weather, parts = [];
      if (w.tempF != null) parts.push(w.tempF + '&deg;F');
      if (w.humidity != null) parts.push(w.humidity + '% RH');
      if (w.windMph != null) parts.push('wind ' + (w.windDir != null ? w.windDir + '&deg; ' : '') + w.windMph + ' mph' + (w.gustMph != null ? ' (gust ' + w.gustMph + ')' : ''));
      if (w.pressureMb != null) parts.push(w.pressureMb + ' mb');
      if (w.rain24hIn != null) parts.push('rain 24h ' + w.rain24hIn + '"');
      h += 'Weather: ' + parts.join(', ') + '<br>';
    }
    if (s.phg) h += 'PHG: ' + s.phg.powerW + ' W, ' + s.phg.heightFt + ' ft, ' + s.phg.gainDb + ' dBi<br>';
    if (s.comment) h += esc(s.comment) + '<br>';
    if (s.device) h += '<span style="color:#8fa8bd">Radio:</span> ' + esc(s.device) + '<br>';
    if (s.status) h += '<span style="color:#8fa8bd">Status:</span> ' + esc(s.status) + '<br>';
    var p = curPos();
    if (p && p.lat != null && s.lat != null) { var km = distanceKm(p.lat, p.lon, s.lat, s.lon); h += 'Distance ' + (km * 0.621371).toFixed(1) + ' mi (' + km.toFixed(1) + ' km)<br>'; }
    if (s.path && s.path.length) h += '<span style="color:#8fa8bd">Path:</span> ' + esc(s.path.join(',')) + '<br>';
    if (s.heardMe) {
      var hm = [], names = { digi: 'digipeated you', igate: 'put you on the internet (IGate)', ack: 'acked your message' };
      ['digi', 'igate', 'ack'].forEach(function (k) { if (s.heardMe[k]) hm.push(names[k] + ' ' + ago(s.heardMe[k])); });
      h += '<span style="color:#ff9a3c">Heard you:</span> ' + esc(hm.join(', ')) + '<br>';
    }
    if (routesOn()) { var rt = routeText(s); if (rt) h += '<span style="color:#8fa8bd">Got to you:</span> ' + rt + '<br>'; }
    h += (s.source === 'rf' ? '<span style="color:#6effb0">Heard on radio</span>' : '<span style="color:#66ccff">From APRS-IS</span>') + ' ' + ago(s.lastHeard) + ' · ' + s.packets + ' packet' + (s.packets === 1 ? '' : 's');
    return '<div class="aprs-popup">' + h + '</div>';
  }

  function visible(s) {
    var d = settings.display;
    if (!d.show || s.killed || s.lat == null) return false;
    if (Date.now() - s.lastHeard > d.staleMin * 60000) return false;
    if (s.source === 'rf' && !d.showRf) return false;
    if (s.source === 'is' && !d.showIs) return false;
    if (d.weatherOnly && !isWeather(s)) return false;
    return true;
  }
  function isWeather(s) { return !!s.weather || s.symCode === '_'; }

  function upsert(s) {
    var m = markers[s.id];
    if (!visible(s)) { if (m) { m.marker.remove(); delete markers[s.id]; } return; }
    var iconKey = settings.display.iconStyle + (s.symTable || '') + (s.symCode || '') + settings.display.monoColor;
    if (!m) {
      var wrap = document.createElement('div');
      wrap.className = 'aprs-wrap';
      var icon = document.createElement('div'); icon.className = 'aprs-icon';
      var label = document.createElement('div'); label.className = 'aprs-label'; label.textContent = s.label;
      var temp = document.createElement('div'); temp.className = 'aprs-temp'; temp.style.display = 'none';
      wrap.appendChild(icon); wrap.appendChild(label); wrap.appendChild(temp);
      var popup = new maplibregl.Popup({ offset: 12, className: 'aprs-popup', maxWidth: '320px' });
      (function (id) {
        popup.on('open', function () { routeId = id; drawRoute(); });
        popup.on('close', function () { if (routeId === id) { routeId = null; drawRoute(); } });
      })(s.id);
      var marker = new maplibregl.Marker({ element: wrap }).setLngLat([s.lon, s.lat]).setPopup(popup).addTo(window.map);
      wrap.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); showMenu(e.clientX, e.clientY, s.id); });
      m = markers[s.id] = { marker: marker, wrap: wrap, icon: icon, label: label, temp: temp, popup: popup, iconKey: '' };
    }
    m.marker.setLngLat([s.lon, s.lat]);
    if (m.iconKey !== iconKey) { m.icon.innerHTML = iconHtml(s); m.iconKey = iconKey; }
    // Weather only: no station icon or callsign, just the readings that are switched on
    // (Temperature / Wind arrows).
    var wxOnly = !!settings.display.weatherOnly;
    m.icon.style.display = wxOnly ? 'none' : '';
    m.label.style.display = settings.display.labels && !wxOnly ? '' : 'none';
    var tf = s.weather && s.weather.tempF;
    var showT = !!settings.display.tempLabels && typeof tf === 'number';
    m.temp.style.display = showT ? '' : 'none';
    if (showT) m.temp.textContent = Math.round(tf) + '°F';
    m.wrap.classList.toggle('aprs-is', s.source === 'is');
    m.wrap.classList.toggle('aprs-ring', !!settings.display.rfRing && s.source === 'rf');
    m.wrap.classList.toggle('aprs-ring2', !!settings.display.heardMeRing && heardMeRecent(s));
    if (m.popup.isOpen()) m.popup.setHTML(popupHtml(s)); else m.popup.setHTML(popupHtml(s));
  }

  // Own station at the current position (manual, or the GPS fix).
  var meMarker = null;
  function drawMe() {
    if (!window.map || !settings) return;
    var p = curPos(), call = status && status.myCall;
    if (!p || p.lat == null || p.lon == null || !settings.display.show) { if (meMarker) { meMarker.remove(); meMarker = null; } return; }
    var sym = settings.symbol || '/-';
    var s = { symTable: sym[0], symCode: sym[1] };
    if (!meMarker) {
      var wrap = document.createElement('div'); wrap.className = 'aprs-wrap';
      wrap.innerHTML = '<div class="aprs-icon"></div><div class="aprs-label" style="color:#ffcc33"></div>';
      meMarker = new maplibregl.Marker({ element: wrap }).setLngLat([p.lon, p.lat]).addTo(window.map);
    }
    meMarker.setLngLat([p.lon, p.lat]);
    var el = meMarker.getElement();
    el.querySelector('.aprs-icon').innerHTML = iconHtml(s);
    el.querySelector('.aprs-label').textContent = (call || 'My station');
    el.querySelector('.aprs-label').style.display = settings.display.labels ? '' : 'none';
  }

  // ---------- packet path of the clicked station ----------
  // The server works out the hops from the packet's path (rfRoute / isRoute);
  // here each hop is placed at that station's last known position.
  var routeId = null;
  function routesOn() { return !!(settings && settings.display.routes !== false); }
  function routeOf(s) { return s.source === 'rf' ? (s.rfRoute || s.isRoute) : (s.isRoute || s.rfRoute); }
  function hopPos(h) {
    if (h.me) { var p = curPos(); return p && p.lat != null && p.lon != null ? [p.lon, p.lat] : null; }
    var st = h.call && stations[h.call];
    return st && st.lat != null ? [st.lon, st.lat] : null;
  }
  function routeText(s) {
    var r = routeOf(s);
    if (!r || !r.length) return '';
    var out = esc(s.label);
    r.forEach(function (h) {
      out += h.leg === 'is' ? ' &rarr; <span style="color:#66ccff">internet</span> &rarr; ' : ' &rarr; ';
      var name = h.me ? 'you' : h.call ? esc(h.call) : 'a digipeater (no callsign)';
      if (h.igate) name += ' (IGate)';
      if (!h.me && h.call && !hopPos(h)) name += ' <span style="color:#8fa8bd">(no position)</span>';
      out += name;
    });
    if (r.length === 1 && r[0].leg === 'rf') out += ' <span style="color:#8fa8bd">(direct)</span>';
    return out;
  }
  function refreshRoutePopup() {
    var m = routeId && markers[routeId];
    if (m && stations[routeId]) m.popup.setHTML(popupHtml(stations[routeId]));
  }
  // The style itself is loaded (layers/sources can be added). Not map.isStyleLoaded():
  // that is also false whenever ANY source is loading or just got new data, which
  // with live layers (ADS-B, APRS) refreshing every second is nearly always.
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  function drawRoute() {
    var map = window.map;
    if (!styleReady(map)) return;
    var feats = [];
    var s = routeId && stations[routeId];
    if (routesOn() && s && s.lat != null) {
      var r = routeOf(s) || [];
      var from = [s.lon, s.lat], leg = null;
      r.forEach(function (h) {
        if (h.leg === 'is') leg = 'is'; else if (!leg) leg = 'rf';
        var to = hopPos(h);
        if (!to) return; // no position for this hop - join the next one we can place
        feats.push({ type: 'Feature', properties: { leg: leg }, geometry: { type: 'LineString', coordinates: [from, to] } });
        if (!h.me) feats.push({ type: 'Feature', properties: { leg: leg }, geometry: { type: 'Point', coordinates: to } });
        from = to; leg = null;
      });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('aprs-route')) { map.getSource('aprs-route').setData(data); return; }
    map.addSource('aprs-route', { type: 'geojson', data: data });
    map.addLayer({ id: 'aprs-route-rf', type: 'line', source: 'aprs-route', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'leg'], 'rf']],
      layout: { 'line-cap': 'round' }, paint: { 'line-color': '#ffcc33', 'line-width': 3, 'line-opacity': 0.95 } });
    map.addLayer({ id: 'aprs-route-is', type: 'line', source: 'aprs-route', filter: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'leg'], 'is']],
      paint: { 'line-color': '#66ccff', 'line-width': 3, 'line-opacity': 0.95, 'line-dasharray': [2, 2] } });
    map.addLayer({ id: 'aprs-route-pts', type: 'circle', source: 'aprs-route', filter: ['==', ['geometry-type'], 'Point'],
      paint: { 'circle-radius': 4, 'circle-color': '#ffcc33', 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 1 } });
  }

  function drawTracks() {
    var map = window.map;
    if (!styleReady(map)) return;
    var feats = [];
    if (settings && settings.display.tracks) {
      Object.keys(stations).forEach(function (id) {
        var s = stations[id];
        if (!visible(s) || !s.track || s.track.length < 2) return;
        feats.push({ type: 'Feature', properties: { src: s.source }, geometry: { type: 'LineString', coordinates: s.track.map(function (t) { return [t[0], t[1]]; }) } });
      });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('aprs-tracks')) map.getSource('aprs-tracks').setData(data);
    else {
      map.addSource('aprs-tracks', { type: 'geojson', data: data });
      map.addLayer({ id: 'aprs-tracks', type: 'line', source: 'aprs-tracks', paint: { 'line-color': ['match', ['get', 'src'], 'rf', '#6effb0', '#66ccff'], 'line-width': 2, 'line-opacity': 0.7 } });
    }
  }

  // ---------- wind arrows ----------
  // APRS wind direction is where the wind comes FROM, so the arrow is turned
  // 180° to point the way it blows. Arrow starts just past the station icon;
  // size grows with speed (mph). Calm or no direction = no arrow.
  var WIND_IMG = 'aprs-wind-arrow';
  function windImage() {
    // 22 px arrow with 16 px of empty space under its tail: the image's bottom
    // edge sits on the station, so the arrow starts clear of the station icon.
    var pr = 2, w = 14 * pr, h = 22 * pr, gap = 16 * pr, c = document.createElement('canvas');
    c.width = w; c.height = h + gap;
    var g = c.getContext('2d');
    g.lineJoin = 'round';
    g.beginPath();
    g.moveTo(w / 2, 1 * pr);            // tip
    g.lineTo(w - 1 * pr, 9 * pr);
    g.lineTo(w / 2 + 2 * pr, 9 * pr);
    g.lineTo(w / 2 + 2 * pr, h - 1 * pr);
    g.lineTo(w / 2 - 2 * pr, h - 1 * pr);
    g.lineTo(w / 2 - 2 * pr, 9 * pr);
    g.lineTo(1 * pr, 9 * pr);
    g.closePath();
    g.fillStyle = '#e8f4ff'; g.fill();
    g.lineWidth = 1.5 * pr; g.strokeStyle = '#0b1622'; g.stroke();
    return { img: g.getImageData(0, 0, w, h + gap), pr: pr };
  }
  function drawWind() {
    var map = window.map;
    if (!styleReady(map)) return;
    var feats = [];
    if (settings && settings.display.windArrows) {
      Object.keys(stations).forEach(function (id) {
        var s = stations[id], w = s.weather;
        if (!w || !visible(s) || w.windDir == null || !(w.windMph > 0)) return;
        feats.push({ type: 'Feature', properties: { rot: (w.windDir + 180) % 360, mph: w.windMph }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } });
      });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (!map.hasImage(WIND_IMG)) { var im = windImage(); map.addImage(WIND_IMG, im.img, { pixelRatio: im.pr }); }
    if (map.getSource('aprs-wind')) { map.getSource('aprs-wind').setData(data); return; }
    map.addSource('aprs-wind', { type: 'geojson', data: data });
    map.addLayer({ id: 'aprs-wind', type: 'symbol', source: 'aprs-wind', layout: {
      'icon-image': WIND_IMG, 'icon-anchor': 'bottom',
      'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true, 'icon-ignore-placement': true,
      'icon-size': ['interpolate', ['linear'], ['get', 'mph'], 1, 0.7, 10, 1, 25, 1.5, 50, 2.2]
    } });
  }

  function redrawAll() {
    if (!settings || !window.map) return;
    Object.keys(stations).forEach(function (id) { upsert(stations[id]); });
    drawTracks(); drawMe(); drawRoute(); drawWind();
  }

  function pollStations() {
    if (!window.map || !settings) return;
    api('GET', '/stations?since=' + lastSince).then(function (r) {
      lastSince = r.now - 1000;
      r.stations.forEach(function (s) { stations[s.id] = s; upsert(s); });
      // age out
      Object.keys(stations).forEach(function (id) { if (!visible(stations[id]) && markers[id]) { markers[id].marker.remove(); delete markers[id]; } });
      if (r.stations.length) { drawTracks(); drawRoute(); drawWind(); }
    }).catch(function () {});
  }

  // Right-click a station: message it / zoom to it.
  var menu = document.createElement('div');
  menu.style.cssText = 'position:fixed; display:none; z-index:1004; background:#16222f; border:1px solid #3a5a78; border-radius:4px; padding:4px 0; font-size:12px; min-width:170px; color:#cde;';
  document.body.appendChild(menu);
  window.addEventListener('click', function () { menu.style.display = 'none'; });
  function showMenu(x, y, id) {
    var s = stations[id];
    if (!s) return;
    var items = [];
    if (!s.isObject) items.push(['Send message to ' + s.label, function () {
      var sec = panel.querySelector('[data-sec=messages]');
      if (sec.classList.contains('closed')) sec.querySelector('.aSecHead').click();
      panel.classList.remove('collapsed');
      $('aprsMsgTo').value = s.label; $('aprsMsgText').focus();
    }]);
    items.push(['Center map here', function () { window.map.flyTo({ center: [s.lon, s.lat] }); }]);
    menu.innerHTML = '';
    items.forEach(function (it) {
      var row = document.createElement('div');
      row.textContent = it[0];
      row.style.cssText = 'padding:6px 14px; cursor:pointer; white-space:nowrap;';
      row.addEventListener('mouseenter', function () { row.style.background = '#1f2f3f'; });
      row.addEventListener('mouseleave', function () { row.style.background = ''; });
      row.addEventListener('click', function () { menu.style.display = 'none'; it[1](); });
      menu.appendChild(row);
    });
    menu.style.left = x + 'px'; menu.style.top = y + 'px'; menu.style.display = 'block';
  }

  // ---------- start ----------
  function start() {
    Promise.all([
      api('GET', '/settings'),
      fetch('/modules/aprs/symbols.json').then(function (r) { return r.json(); }).catch(function () { return {}; })
    ]).then(function (res) {
      settings = res[0]; symbolNames = res[1];
      fillSymbols();
      applySettingsToControls();
      fillDevices(); fillRadios();
      pollStatus(); pollPackets(); loadMessages();
      setInterval(pollStatus, 1000);
      setInterval(pollLevel, 100);
      setInterval(pollPackets, 1000);
      setInterval(loadMessages, 5000);
      setInterval(pollStations, 2000);
      setInterval(function () { redrawAll(); }, 30000); // ages, popups
      setInterval(fillRadios, 15000);
      // sound cards plugged in / unplugged / renamed by Windows while the page is open: the lists
      // follow (not while one of them is open)
      setInterval(function () {
        if (document.activeElement === $('aprsIn') || document.activeElement === $('aprsOut')) return;
        api('GET', '/settings').then(function (s) { settings.audioIn = s.audioIn; settings.audioOut = s.audioOut; fillDevices(); }).catch(function () {});
      }, 5000);
      var onMap = function () {
        pollStations(); drawMe();
        window.map.on('styledata', function () {
          if (!window.map.getSource('aprs-tracks')) drawTracks();
          if (!window.map.getSource('aprs-route')) drawRoute();
          if (!window.map.getSource('aprs-wind')) drawWind();
        });
        setInterval(function () { drawMe(); drawRoute(); }, 3000);
      };
      if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
    });
  }
  start();
})();
