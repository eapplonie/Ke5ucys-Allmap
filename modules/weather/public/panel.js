// Weather panel + map: HF broadcast receiver controls (radiofax, SITOR-B,
// NAVTEX, RTTY), APRS weather stations on the map, the newest received
// charts / text. Settings live server-side (modules/weather/data/).
(function () {
  var API = '/api/modules/weather';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('weatherPanel')) return;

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
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ago(ms) { var s = Math.round((Date.now() - ms) / 1000); return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago'; }
  function khz(hz) { return String(Math.round(hz / 100) / 10); }

  var settings = null, radios = [], schedules = {}, stationData = null, editing = null;

  // ------------------------------------------------------------ hover descriptions
  // Shown at once in a box under the mouse, instead of the browser's own
  // tooltip. Every element in the panel with a title gets one; the title is
  // moved to data-wxtip so the browser's tooltip doesn't show as well.
  var tipBox = document.createElement('div');
  tipBox.id = 'wxTip';
  document.body.appendChild(tipBox);
  var tipFor = null;
  function tipText(el) {
    if (el.hasAttribute('title')) { var t = el.getAttribute('title'); el.removeAttribute('title'); if (t) el.setAttribute('data-wxtip', t); else el.removeAttribute('data-wxtip'); }
    return el.getAttribute('data-wxtip') || '';
  }
  function placeTip(x, y) {
    var w = tipBox.offsetWidth, h = tipBox.offsetHeight;
    var left = Math.min(x + 12, window.innerWidth - w - 4), top = y + 16;
    if (top + h > window.innerHeight - 4) top = y - h - 8;
    tipBox.style.left = Math.max(4, left) + 'px';
    tipBox.style.top = Math.max(4, top) + 'px';
  }
  function hideTip() { tipFor = null; tipBox.style.display = 'none'; }
  $('weatherPanel').addEventListener('mousemove', function (e) {
    var el = e.target.closest && e.target.closest('[title], [data-wxtip]');
    if (!el || !$('weatherPanel').contains(el)) return hideTip();
    var t = tipText(el);
    if (!t) return hideTip();
    if (el !== tipFor || tipBox.textContent !== t) { tipFor = el; tipBox.textContent = t; tipBox.style.display = 'block'; }
    placeTip(e.clientX, e.clientY);
  });
  $('weatherPanel').addEventListener('mouseleave', hideTip);
  document.addEventListener('mousedown', hideTip, true);

  // ------------------------------------------------------------ settings
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { setStatus(e.message, 'bad'); }); }
  function putHf(patch) { return put({ hf: patch }); }

  function radioType() { var r = radios.find(function (x) { return x.id === settings.hf.radioId; }); return r ? r.type : ''; }

  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      radios = list.filter(function (r) { return r.connected; });   // only radios that can be used right now
      var sel = $('wxHfRadio'), cur = settings ? settings.hf.radioId : '';
      sel.innerHTML = '<option value="">- pick a radio -</option>' + radios.map(function (r) {
        var kind = r.type === 'rtl-sdr' ? 'SDR' : r.type === 'soundcard' ? 'sound card' : 'rig (CAT)';
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + ' (' + kind + ')</option>';
      }).join('');
      sel.value = cur;
      fillFisbRadios();
      var ss = $('wxSatRadio');
      ss.innerHTML = '<option value="">- pick an RTL-SDR -</option>' + radios.filter(function (r) { return r.type === 'rtl-sdr'; }).map(function (r) {
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>';
      }).join('');
      ss.value = settings ? settings.sat.radioId : '';
    }).catch(function (e) { $('wxHfRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }
  function fillFisbRadios() {
    var sel = $('wxFisbRadio');
    sel.innerHTML = '<option value="">- pick an RTL-SDR -</option>' + radios.filter(function (r) { return r.type === 'rtl-sdr'; }).map(function (r) {
      return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>';
    }).join('');
    sel.value = settings ? settings.fisb.radioId : '';
  }
  function fillAudio() {
    return api('GET', '/audio-devices').then(function (d) {
      var sel = $('wxHfAudio');
      sel.innerHTML = '<option value="">- pick the sound card -</option>' + (d.in || []).map(function (x) {
        return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>';   // the name is what the sound card is opened by
      }).join('');
      sel.value = settings ? settings.hf.audioIn : '';
    }).catch(function () {});
  }

  // station / frequency presets for the current mode
  function fillPresets() {
    var sel = $('wxHfPreset'), mode = settings.hf.mode, opts = [];
    if (mode === 'wefax') {
      Object.keys(schedules).forEach(function (call) {
        var s = schedules[call], name = s.name.split(',')[0];
        s.freqs.forEach(function (f) {
          opts.push({ v: call + '|' + f.dialHz, t: call + ' ' + name + ' - ' + f.khz + ' kHz (' + f.times.toLowerCase() + ')' });
        });
      });
    } else if (mode === 'sitor' && stationData) {
      var seen = {};
      stationData.sitor.forEach(function (s) {
        s.khz.forEach(function (k) {
          var key = s.call + k;
          if (seen[key]) { seen[key].t += ' ' + s.times.join('Z ') + 'Z'; return; }
          seen[key] = { v: s.call + '|' + Math.round((k - 1.7) * 1000), t: s.call + ' ' + s.name + ' - ' + k + ' kHz: ' + s.times.join('Z ') + 'Z' };
          opts.push(seen[key]);
        });
      });
    } else if (mode === 'navtex' && stationData) {
      stationData.navtexKhz.forEach(function (k) { opts.push({ v: '|' + Math.round((k - 1.7) * 1000), t: 'NAVTEX ' + k + ' kHz' + (k === 518 ? ' (international, English)' : ' (local language)') }); });
    }
    sel.innerHTML = '<option value="">Custom frequency</option>' + opts.map(function (o) { return '<option value="' + esc(o.v) + '">' + esc(o.t) + '</option>'; }).join('');
    // select the preset matching the current dial
    var match = opts.find(function (o) { return +o.v.split('|')[1] === settings.hf.dialHz; });
    sel.value = match ? match.v : '';
  }

  function render() {
    if (!settings) return;
    var h = settings.hf, t = radioType();
    $('wxHfOn').checked = !!h.enabled;
    if (editing !== 'wxHfRadio') $('wxHfRadio').value = h.radioId;
    if (editing !== 'wxHfMode') $('wxHfMode').value = h.mode;
    if (editing !== 'wxHfDial') $('wxHfDial').value = khz(h.dialHz);
    $('wxHfAudio').value = h.audioIn;
    $('wxHfCat').checked = !!h.catTune;
    $('wxHfDirect').value = String(h.directSampling || 0);
    if (editing !== 'wxHfConv') $('wxHfConv').value = (h.converterHz || 0) / 1e6;
    if (editing !== 'wxHfSlant') $('wxHfSlant').value = h.slantPpm || 0;
    $('wxHfFmt').value = h.lpm + '/' + h.ioc;
    $('wxRttyBaud').value = String(h.rttyBaud);
    $('wxRttyShift').value = String(h.rttyShift);
    $('wxRttyRev').checked = !!h.rttyReverse;
    $('wxAudioRow').style.display = t && t !== 'rtl-sdr' ? '' : 'none';
    $('wxCatRow').style.display = t === 'serial' || t === 'digirig' ? '' : 'none';
    $('wxSdrRow').style.display = t === 'rtl-sdr' ? '' : 'none';
    $('wxFaxRow').style.display = h.mode === 'wefax' ? '' : 'none';
    $('wxRttyRow').style.display = h.mode === 'rtty' ? '' : 'none';
    $('wxHfText').style.display = h.mode === 'wefax' ? 'none' : '';
    var f = settings.fisb;
    $('wxFisbOn').checked = !!f.enabled;
    $('wxFisbRadio').value = f.radioId;
    $('wxFisbRadar').checked = !!f.radar; $('wxFisbConus').checked = !!f.conus; $('wxFisbMetars').checked = !!f.metars;
    $('wxFisbLabels').checked = !!f.labels; $('wxFisbTowers').checked = !!f.towers;
    var t = settings.sat;
    $('wxSatOn').checked = !!t.enabled;
    $('wxSatRadio').value = t.radioId;
    $('wxSatMinEl').value = String(t.minEl);
    $('wxSatRate').value = String(t.symRate);
    $('wxSatGps').checked = !!t.useGps;
    showLocation();
    var sb = $('wxSatSats');
    if (!sb.childElementCount || sb.getAttribute('data-k') !== Object.keys(t.sats).join(',')) {
      sb.setAttribute('data-k', Object.keys(t.sats).join(','));
      sb.innerHTML = Object.keys(t.sats).map(function (n) {
        return '<div class="wxSatRow" title="Record this satellite\'s passes, on this frequency"><input type="checkbox" data-sat="' + esc(n) + '"><span>' + esc(n) + '</span>' +
          '<select data-satf="' + esc(n) + '"><option value="137.9">137.9 MHz</option><option value="137.1">137.1 MHz</option></select></div>';
      }).join('');
      Array.prototype.forEach.call(sb.querySelectorAll('input[data-sat]'), function (el) {
        el.addEventListener('change', function () { var o = {}; o[el.getAttribute('data-sat')] = { on: el.checked }; put({ sat: { sats: o } }).then(pollPasses); });
      });
      Array.prototype.forEach.call(sb.querySelectorAll('select[data-satf]'), function (el) {
        el.addEventListener('change', function () { var o = {}; o[el.getAttribute('data-satf')] = { mhz: +el.value }; put({ sat: { sats: o } }); });
      });
    }
    Object.keys(t.sats).forEach(function (n) {
      var cb = sb.querySelector('input[data-sat="' + n + '"]'), fs = sb.querySelector('select[data-satf="' + n + '"]');
      if (cb) cb.checked = !!t.sats[n].on;
      if (fs) fs.value = String(t.sats[n].mhz);
    });
    var col = (settings.ui && settings.ui.collapsed) || {};
    Array.prototype.forEach.call(document.querySelectorAll('#weatherPanel [data-sec]'), function (h) {
      var k = h.getAttribute('data-sec'), shut = !!col[k];
      h.classList.toggle('shut', shut);
      document.querySelector('#weatherPanel [data-body="' + k + '"]').classList.toggle('shut', shut);
    });
    $('wxAprsShow').checked = !!settings.aprs.show;
    $('wxAprsLabels').checked = !!settings.aprs.labels;
    $('wxAprsAge').value = String(settings.aprs.maxAgeMin);
    if (editing !== 'wxHfPreset') fillPresets();
  }

  function track(id) {
    var el = $(id);
    el.addEventListener('focus', function () { editing = id; });
    el.addEventListener('blur', function () { if (editing === id) editing = null; });
  }
  ['wxHfRadio', 'wxHfMode', 'wxHfDial', 'wxHfConv', 'wxHfSlant', 'wxHfPreset', 'wxSatLat', 'wxSatLon'].forEach(track);
  function putSat(patch) { return put({ sat: patch }); }
  $('wxSatOn').addEventListener('change', function (e) { putSat({ enabled: e.target.checked }).then(pollPasses); });
  $('wxSatRadio').addEventListener('change', function (e) { putSat({ radioId: e.target.value }); });
  $('wxSatMinEl').addEventListener('change', function (e) { putSat({ minEl: +e.target.value }).then(pollPasses); });
  $('wxSatRate').addEventListener('change', function (e) { putSat({ symRate: +e.target.value }); });
  $('wxSatGps').addEventListener('change', function (e) { putSat({ useGps: e.target.checked }).then(pollPasses); });
  $('wxSatLat').addEventListener('change', function (e) { editing = null; putSat({ lat: e.target.value === '' ? null : parseFloat(e.target.value) }).then(pollPasses); });
  $('wxSatLon').addEventListener('change', function (e) { editing = null; putSat({ lon: e.target.value === '' ? null : parseFloat(e.target.value) }).then(pollPasses); });
  $('wxSatRecNow').addEventListener('click', function () {
    var name = Object.keys(settings.sat.sats).find(function (n) { return settings.sat.sats[n].on; });
    if (!name) { $('wxSatStatus').textContent = 'Tick a satellite first'; return; }
    api('POST', '/sat/record', { name: name, minutes: 12 }).catch(function (e) { $('wxSatStatus').textContent = e.message; });
  });
  $('wxSatStop').addEventListener('click', function () { api('POST', '/sat/stop').catch(function () {}); });

  // section titles fold their section (remembered server-side)
  Array.prototype.forEach.call(document.querySelectorAll('#weatherPanel [data-sec]'), function (h) {
    h.addEventListener('click', function () {
      var k = h.getAttribute('data-sec'), o = {};
      o[k] = !h.classList.contains('shut');
      put({ ui: { collapsed: o } });
    });
  });
  $('wxHfOn').addEventListener('change', function (e) { putHf({ enabled: e.target.checked }); });
  $('wxHfRadio').addEventListener('change', function (e) { editing = null; putHf({ radioId: e.target.value }); });
  $('wxHfAudio').addEventListener('change', function (e) { putHf({ audioIn: e.target.value }); });
  $('wxHfCat').addEventListener('change', function (e) { putHf({ catTune: e.target.checked }); });
  $('wxHfMode').addEventListener('change', function (e) {
    editing = null;
    var mode = e.target.value, patch = { mode: mode };
    // a sensible frequency for the new mode
    if (mode === 'navtex') patch.dialHz = 516300;
    if (mode === 'sitor') patch.dialHz = 8414800;
    if (mode === 'wefax' && schedules.NMC) { patch.dialHz = schedules.NMC.freqs[1].dialHz; patch.station = 'NMC'; }
    putHf(patch);
  });
  $('wxHfPreset').addEventListener('change', function (e) {
    editing = null;
    if (!e.target.value) return;
    var p = e.target.value.split('|');
    var patch = { dialHz: +p[1] };
    if (p[0] && settings.hf.mode === 'wefax') patch.station = p[0];
    putHf(patch);
  });
  $('wxHfDial').addEventListener('change', function (e) {
    editing = null;
    var k = parseFloat(String(e.target.value).replace(',', '.'));
    if (k > 0) putHf({ dialHz: Math.round(k * 1000) }); else render();
  });
  $('wxHfDirect').addEventListener('change', function (e) { putHf({ directSampling: +e.target.value }); });
  $('wxHfConv').addEventListener('change', function (e) { editing = null; putHf({ converterHz: Math.round((parseFloat(e.target.value) || 0) * 1e6) }); });
  $('wxHfSlant').addEventListener('change', function (e) { editing = null; putHf({ slantPpm: parseFloat(e.target.value) || 0 }); });
  $('wxHfFmt').addEventListener('change', function (e) { var p = e.target.value.split('/'); putHf({ lpm: +p[0], ioc: +p[1] }); });
  $('wxRttyBaud').addEventListener('change', function (e) { putHf({ rttyBaud: +e.target.value }); });
  $('wxRttyShift').addEventListener('change', function (e) { putHf({ rttyShift: +e.target.value }); });
  $('wxRttyRev').addEventListener('change', function (e) { putHf({ rttyReverse: e.target.checked }); });
  $('wxFaxStart').addEventListener('click', function () { api('POST', '/fax/start').catch(function (e) { setStatus(e.message, 'bad'); }); });
  $('wxFaxSched').addEventListener('click', function () {
    var st = settings && settings.hf.station && schedules[settings.hf.station] ? settings.hf.station : 'NMC';
    window.open('/modules/weather/schedule.html?station=' + encodeURIComponent(st), 'wxSchedule', 'width=900,height=800');
  });
  function watchFax() { window.open('/modules/weather/live.html', 'wxFaxLiveWin', 'width=1300,height=900'); }
  $('wxFaxWatch').addEventListener('click', watchFax);
  $('wxFaxLive').addEventListener('click', watchFax);
  $('wxFaxStop').addEventListener('click', function () { api('POST', '/fax/stop').catch(function (e) { setStatus(e.message, 'bad'); }); });
  function putFisb(patch) { return put({ fisb: patch }); }
  $('wxFisbOn').addEventListener('change', function (e) { putFisb({ enabled: e.target.checked }); });
  $('wxFisbRadio').addEventListener('change', function (e) { putFisb({ radioId: e.target.value }); });
  $('wxFisbRadar').addEventListener('change', function (e) { putFisb({ radar: e.target.checked }).then(function () { radarVer = {}; pollRadar(); }); });
  $('wxFisbConus').addEventListener('change', function (e) { putFisb({ conus: e.target.checked }).then(function () { radarVer = {}; pollRadar(); }); });
  $('wxFisbMetars').addEventListener('change', function (e) { putFisb({ metars: e.target.checked }).then(drawMetars); });
  $('wxFisbLabels').addEventListener('change', function (e) { putFisb({ labels: e.target.checked }).then(drawMetars); });
  $('wxFisbTowers').addEventListener('change', function (e) { putFisb({ towers: e.target.checked }).then(pollTowers); });
  $('wxAprsShow').addEventListener('change', function (e) { put({ aprs: { show: e.target.checked } }).then(drawAprs); });
  $('wxAprsLabels').addEventListener('change', function (e) { put({ aprs: { labels: e.target.checked } }).then(drawAprs); });
  $('wxAprsAge').addEventListener('change', function (e) { put({ aprs: { maxAgeMin: +e.target.value } }).then(pollAprs); });
  $('wxHfViewer').addEventListener('click', function () { window.open('/modules/weather/viewer.html', '_blank'); });
  $('wxSatViewer').addEventListener('click', function () { window.open('/modules/weather/viewer.html', '_blank'); });

  // ------------------------------------------------------------ status
  function setStatus(text, cls) { var el = $('wxHfStatus'); el.textContent = text; el.className = 'wxStatus' + (cls ? ' ' + cls : ''); }
  var liveTick = 0;
  function pollStatus() {
    api('GET', '/status').then(function (s) {
      var h = s.hf;
      if (!h.enabled) setStatus('Off', '');
      else if (h.state === 'running') {
        var bits = ['Receiving ' + khz(h.dialHz) + ' kHz' + (h.radio ? ' on ' + h.radio : '')];
        if (h.fax) bits.push(h.fax.msg || 'waiting for a chart (start tone)');
        else if (h.mode === 'rtty') bits.push('tones at ' + h.tones + ' Hz');
        else bits.push(h.sync ? 'in sync' : 'looking for a signal (tones ' + h.tones + ' Hz)');
        setStatus(bits.join(' - '), 'ok');
      } else setStatus(h.msg || h.state, h.state === 'busy' || h.state === 'waiting' || h.state === 'starting' ? 'wait' : 'bad');
      $('wxHfMeter').style.width = Math.min(100, h.level) + '%';
      var tx = $('wxHfText');
      if (!h.fax) {
        var atBottom = tx.scrollTop + tx.clientHeight >= tx.scrollHeight - 4;
        if (tx.textContent !== h.text) { tx.textContent = h.text; if (atBottom) tx.scrollTop = tx.scrollHeight; }
      }
      // one button at a time: Start while no chart is coming in, Stop while one is
      var receiving = !!(h.fax && h.fax.state !== 'idle');
      $('wxFaxStart').style.display = receiving ? 'none' : '';
      $('wxFaxStop').style.display = receiving ? '' : 'none';
      $('wxFaxWatch').style.display = receiving ? '' : 'none';
      var live = $('wxFaxLive');
      if (h.fax && h.fax.lines > 2) {
        if (++liveTick % 3 === 0 || live.style.display === 'none') { live.src = API + '/fax/live.png?t=' + Date.now(); live.style.display = 'block'; }
      } else live.style.display = 'none';
      var fb = s.fisb, fe = $('wxFisbStatus');
      if (!fb.enabled) { fe.textContent = 'Off'; fe.className = 'wxStatus'; }
      else if (fb.state === 'running') {
        fe.textContent = (fb.framesPerMin ? fb.framesPerMin + ' frames/min from ' + fb.towers + ' ground station' + (fb.towers === 1 ? '' : 's') : 'Listening - no ground station heard yet') +
          ' - ' + fb.reports + ' reports, radar ' + fb.radarBlocks.regional + ' / ' + fb.radarBlocks.conus + ' blocks';
        fe.className = 'wxStatus ' + (fb.framesPerMin ? 'ok' : 'wait');
      } else { fe.textContent = fb.msg || fb.state; fe.className = 'wxStatus ' + (fb.state === 'setup' || fb.state === 'error' ? 'bad' : 'wait'); }
      var st = s.sat, se = $('wxSatStatus');
      if (!st.enabled && !st.recording) { se.textContent = 'Off'; se.className = 'wxStatus'; }
      else if (st.recording) {
        var r = st.recording;
        se.textContent = 'Recording ' + r.name + ' - ' + (r.locked ? 'locked, ' + r.frames + ' frames, ' + r.lines + ' lines' : 'looking for the signal' + (r.carrierHz !== null ? ' (' + r.carrierHz + ' Hz)' : '')) +
          ', until ' + new Date(r.until).toISOString().slice(11, 16) + 'Z';
        se.className = 'wxStatus ' + (r.locked ? 'ok' : 'wait');
      } else { se.textContent = (st.msg || st.state) + (st.location ? ' - location ' + st.location.from : ''); se.className = 'wxStatus ' + (st.state === 'setup' ? 'bad' : st.state === 'busy' || st.state === 'waiting' ? 'wait' : ''); }
      var a = s.aprs;
      $('wxAprsStatus').textContent = a.error ? a.error : a.count + ' weather station' + (a.count === 1 ? '' : 's') + ' heard';
    }).catch(function () { setStatus('server unreachable', 'bad'); });
  }

  // ------------------------------------------------------------ received lists
  // each in the section it came from: charts + HF text under HF, satellite
  // pictures under Satellites
  var lastProducts = {};
  function pollProducts() {
    api('GET', '/products').then(function (p) {
      var sat = p.images.filter(function (im) { return im.kind === 'meteor'; }).map(function (im) { return { t: im.ended, im: im }; });
      var hfItems = p.images.filter(function (im) { return im.kind !== 'meteor'; }).map(function (im) { return { t: im.ended, im: im }; })
        .concat(p.bulletins.map(function (b) { return { t: b.ended, b: b }; }));
      var byTime = function (a, b) { return b.t - a.t; };
      fillRecent('wxHfRecent', hfItems.sort(byTime).slice(0, 5), 'No charts or text yet');
      fillRecent('wxSatRecent', sat.sort(byTime).slice(0, 4), 'No pictures yet');
    }).catch(function () {});
  }
  function fillRecent(boxId, items, none) {
    {
      var key = items.map(function (x) { return (x.im || x.b).id; }).join(',');
      if (key === lastProducts[boxId]) { return; }
      lastProducts[boxId] = key;
      var box = $(boxId);
      if (!items.length) { box.innerHTML = '<div class="wxNone">' + none + '</div>'; return; }
      box.innerHTML = '';
      items.forEach(function (x) {
        var row = document.createElement('div');
        row.className = 'wxItem';
        if (x.im) {
          row.innerHTML = '<img src="' + API + '/images/' + x.im.id + '/thumb.png" alt=""><div><div>' + esc(x.im.title) + '</div><div class="wxSub">' +
            esc((x.im.station ? x.im.station + ' - ' : '') + ago(x.im.ended)) + '</div></div>';
          row.addEventListener('click', function () { window.open('/modules/weather/viewer.html#img=' + x.im.id, '_blank'); });
          row.addEventListener('mouseenter', function () { showArea(x.im.area); if (x.im.track) showTrack(x.im.track); });
          row.addEventListener('mouseleave', function () { showArea(null); showTrack(null); });
        } else {
          row.innerHTML = '<div><div>' + esc(x.b.title || x.b.kind) + '</div><div class="wxSub">' + esc(x.b.preview.slice(0, 70)) + ' - ' + ago(x.b.ended) + '</div></div>';
          row.addEventListener('click', function () { window.open('/modules/weather/viewer.html#txt=' + x.b.id, '_blank'); });
        }
        box.appendChild(row);
      });
    }
  }

  // ------------------------------------------------------------ map
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  // a chart's area (from its schedule) as an outline
  var shownArea = null;
  function showArea(a) {
    shownArea = a || null;
    var map = window.map;
    if (!styleReady(map)) return;
    var feats = [];
    if (a) {
      feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[a.west, a.south], [a.east, a.south], [a.east, a.north], [a.west, a.north], [a.west, a.south]] } });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('wx-area')) { map.getSource('wx-area').setData(data); return; }
    map.addSource('wx-area', { type: 'geojson', data: data });
    map.addLayer({ id: 'wx-area', type: 'line', source: 'wx-area', paint: { 'line-color': '#ffcc33', 'line-width': 2, 'line-dasharray': [3, 2] } });
  }

  // FIS-B radar: an image overlay per product, redrawn when it changes
  var radarVer = {};
  function pollRadar() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    [[63, 'radar'], [64, 'conus']].forEach(function (pr) {
      var id = 'wx-radar-' + pr[0], on = settings.fisb[pr[1]];
      if (!on) { if (map.getLayer(id)) map.removeLayer(id); if (map.getSource(id)) map.removeSource(id); radarVer[pr[0]] = null; return; }
      api('GET', '/fisb/radar/' + pr[0] + '.json').then(function (d) {
        if (!d.bounds) { if (map.getLayer(id)) map.removeLayer(id); if (map.getSource(id)) map.removeSource(id); radarVer[pr[0]] = null; return; }
        if (radarVer[pr[0]] === d.version && map.getSource(id)) return;
        radarVer[pr[0]] = d.version;
        var b = d.bounds, coords = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south]];
        var url = API + '/fisb/radar/' + pr[0] + '.png?v=' + d.version;
        if (map.getSource(id)) { map.getSource(id).updateImage({ url: url, coordinates: coords }); return; }
        map.addSource(id, { type: 'image', url: url, coordinates: coords });
        // CONUS under regional, both under every point layer
        var before = pr[0] === 64 && map.getLayer('wx-radar-63') ? 'wx-radar-63' : (map.getLayer('wx-metar-pt') ? 'wx-metar-pt' : undefined);
        map.addLayer({ id: id, type: 'raster', source: id, paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 0 } }, before);
      }).catch(function () {});
    });
  }
  var CAT_COLOR = { VFR: '#33cc33', MVFR: '#3399ff', IFR: '#ff3333', LIFR: '#ff33ff' };
  var metars = [], metarHandlers = false;
  function pollMetars() { api('GET', '/fisb/metars').then(function (d) { metars = d; drawMetars(); }).catch(function () {}); }
  function drawMetars() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var feats = settings.fisb.metars ? metars.map(function (m) {
      return { type: 'Feature', properties: { id: m.location, color: CAT_COLOR[m.category] || '#8fa8bd', label: settings.fisb.labels ? m.location : '' }, geometry: { type: 'Point', coordinates: [m.lon, m.lat] } };
    }) : [];
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('wx-metar')) { map.getSource('wx-metar').setData(data); return; }
    map.addSource('wx-metar', { type: 'geojson', data: data });
    map.addLayer({ id: 'wx-metar-pt', type: 'circle', source: 'wx-metar', paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: 'wx-metar-lbl', type: 'symbol', source: 'wx-metar', layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Regular'], 'text-size': 10, 'text-offset': [0, 1.2], 'text-anchor': 'top' },
      paint: { 'text-color': '#e8f4ff', 'text-halo-color': '#0b1622', 'text-halo-width': 1.5 } });
    if (metarHandlers) return;
    metarHandlers = true;
    map.on('click', 'wx-metar-pt', function (e) {
      var f = e.features && e.features[0];
      var m = f && metars.find(function (x) { return x.location === f.properties.id; });
      if (!m) return;
      var cat = m.category ? '<span style="color:' + CAT_COLOR[m.category] + ';font-weight:bold;">' + m.category + '</span> ' : '';
      new maplibregl.Popup({ offset: 10, maxWidth: '380px' }).setLngLat([m.lon, m.lat]).setHTML(
        '<div style="color:#cde;background:#0f1923;padding:2px;font-size:11px;"><b>' + esc(m.location) + '</b> ' + esc(m.name || '') + '<br>' + cat +
        '<span style="color:#8fa8bd;">' + ago(m.received) + ' (FIS-B)</span>' +
        '<div style="font-family:Consolas,monospace;margin-top:4px;white-space:pre-wrap;">' + esc(m.type + ' ' + m.text) + '</div>' +
        (m.taf ? '<div style="font-family:Consolas,monospace;margin-top:4px;white-space:pre-wrap;color:#b8cfe3;">TAF ' + esc(m.taf) + '</div>' : '') + '</div>').addTo(map);
    });
    map.on('mouseenter', 'wx-metar-pt', function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'wx-metar-pt', function () { map.getCanvas().style.cursor = ''; });
  }
  var towers = [];
  function pollTowers() {
    if (!settings || !settings.fisb.towers) { towers = []; drawTowers(); return; }
    api('GET', '/fisb/towers').then(function (d) { towers = d; drawTowers(); }).catch(function () {});
  }
  function drawTowers() {
    var map = window.map;
    if (!styleReady(map)) return;
    var data = { type: 'FeatureCollection', features: towers.map(function (t) { return { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [t.lon, t.lat] } }; }) };
    if (map.getSource('wx-towers')) { map.getSource('wx-towers').setData(data); return; }
    map.addSource('wx-towers', { type: 'geojson', data: data });
    map.addLayer({ id: 'wx-towers', type: 'circle', source: 'wx-towers', paint: { 'circle-radius': 5, 'circle-color': '#ffffff', 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 2 } });
  }

  var shownTrack = null;
  function showTrack(track) {
    shownTrack = track || null;
    var map = window.map;
    if (!styleReady(map)) return;
    var data = { type: 'FeatureCollection', features: track && track.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: track } }] : [] };
    if (map.getSource('wx-track')) { map.getSource('wx-track').setData(data); return; }
    map.addSource('wx-track', { type: 'geojson', data: data });
    map.addLayer({ id: 'wx-track', type: 'line', source: 'wx-track', paint: { 'line-color': '#c080ff', 'line-width': 3, 'line-opacity': 0.9 } });
  }
  function pollPasses() {
    if (!settings || !settings.sat.enabled) { $('wxSatPasses').innerHTML = '<div class="wxNone">Off</div>'; return; }
    api('GET', '/sat/passes').then(function (list) {
      var box = $('wxSatPasses');
      if (!list.length) { box.innerHTML = '<div class="wxNone">None yet (needs orbits, a location and a satellite ticked)</div>'; return; }
      box.innerHTML = '';
      list.slice(0, 6).forEach(function (p) {
        var d = document.createElement('div');
        d.className = 'wxPass';
        var a = new Date(p.aos), now = Date.now();
        d.textContent = (p.aos <= now && p.los > now ? 'NOW ' : '') + a.toISOString().slice(5, 10) + ' ' + a.toISOString().slice(11, 16) + 'Z  ' + p.name + '  max ' + Math.round(p.maxEl) + '\u00b0  ' + Math.round((p.los - p.aos) / 60000) + ' min';
        d.addEventListener('mouseenter', function () { showTrack(p.track); });
        d.addEventListener('mouseleave', function () { showTrack(null); });
        box.appendChild(d);
      });
    }).catch(function () {});
  }

  var aprs = [], aprsHandlers = false;
  // Other modules this panel leans on: APRS (its weather stations) and GPS
  // (location for satellite passes). A section for a module that isn't
  // running is hidden; the location boxes show the GPS position when it's used.
  var mods = { aprs: false, gps: false }, gpsPos = null;
  function pollModules() {
    fetch('/api/modules').then(function (r) { return r.json(); }).then(function (list) {
      var on = function (id) { var m = list.find(function (x) { return x.id === id; }); return !!(m && m.running); };
      var was = mods.aprs;
      mods.aprs = on('aprs'); mods.gps = on('gps');
      var show = mods.aprs ? '' : 'none';
      $('weatherPanel').querySelector('[data-sec="aprs"]').style.display = show;
      $('weatherPanel').querySelector('[data-body="aprs"]').style.display = show;
      if (was !== mods.aprs) { if (mods.aprs) pollAprs(); else { aprs = []; drawAprs(); } }
      if (!mods.gps) { gpsPos = null; showLocation(); return; }
      // same as the server: the live fix, else the GPS module's last known position
      return fetch('/api/modules/gps/status').then(function (r) { return r.json(); }).then(function (st) {
        if (st.hasFix && typeof st.lat === 'number') return { lat: st.lat, lon: st.lon, from: 'GPS fix' };
        return fetch('/api/modules/gps/last-known').then(function (r) { return r.json(); }).then(function (lk) {
          return typeof lk.lat === 'number' ? { lat: lk.lat, lon: lk.lon, from: 'GPS last known' } : null;
        });
      }).then(function (p) { gpsPos = p; showLocation(); });
    }).catch(function () {});
  }
  function showLocation() {
    if (!settings) return;
    var t = settings.sat, la = $('wxSatLat'), lo = $('wxSatLon');
    var fromGps = t.useGps && gpsPos;
    la.disabled = lo.disabled = !!fromGps;
    if (fromGps) {
      la.value = gpsPos.lat.toFixed(5); lo.value = gpsPos.lon.toFixed(5);
      la.title = lo.title = 'From the ' + gpsPos.from + ' - untick Location from GPS to type your own';
    } else {
      if (editing !== 'wxSatLat') la.value = t.lat === null ? '' : t.lat;
      if (editing !== 'wxSatLon') lo.value = t.lon === null ? '' : t.lon;
      la.placeholder = lo.placeholder = t.useGps ? (mods.gps ? 'no GPS position yet' : 'GPS module not running') : '';
      la.title = lo.title = t.useGps ? 'No GPS position - these are used until there is one' : '';
    }
  }

  function pollAprs() {
    if (!mods.aprs) { aprs = []; drawAprs(); return; }
    api('GET', '/aprs').then(function (d) { aprs = d.stations || []; drawAprs(); }).catch(function () {}); }
  function wxLabel(w) {
    var parts = [];
    if (typeof w.tempF === 'number') parts.push(Math.round(w.tempF) + '°F');
    if (typeof w.windMph === 'number') parts.push((w.windDir != null ? compass(w.windDir) + ' ' : '') + w.windMph + (w.gustMph ? 'G' + w.gustMph : '') + ' mph');
    return parts.join(' ');
  }
  function compass(d) { return ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(d / 22.5) % 16]; }
  function drawAprs() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var feats = settings.aprs.show ? aprs.map(function (s) {
      return { type: 'Feature', properties: { id: s.id, label: settings.aprs.labels ? wxLabel(s.weather) : '' }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } };
    }) : [];
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('wx-aprs')) { map.getSource('wx-aprs').setData(data); return; }
    map.addSource('wx-aprs', { type: 'geojson', data: data });
    map.addLayer({ id: 'wx-aprs-pt', type: 'circle', source: 'wx-aprs', paint: { 'circle-radius': 6, 'circle-color': '#4ab3ff', 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: 'wx-aprs-lbl', type: 'symbol', source: 'wx-aprs', layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-offset': [0, 1.3], 'text-anchor': 'top', 'text-allow-overlap': false },
      paint: { 'text-color': '#e8f4ff', 'text-halo-color': '#0b1622', 'text-halo-width': 1.5 } });
    if (aprsHandlers) return;   // layer listeners stay on the map across style changes
    aprsHandlers = true;
    map.on('click', 'wx-aprs-pt', function (e) {
      var f = e.features && e.features[0];
      var s = f && aprs.find(function (x) { return x.id === f.properties.id; });
      if (!s) return;
      new maplibregl.Popup({ offset: 10, maxWidth: '300px' }).setLngLat([s.lon, s.lat]).setHTML(popupHtml(s)).addTo(map);
    });
    map.on('mouseenter', 'wx-aprs-pt', function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'wx-aprs-pt', function () { map.getCanvas().style.cursor = ''; });
  }
  function popupHtml(s) {
    var w = s.weather, rows = [];
    var add = function (k, v) { rows.push('<tr><td style="color:#8fa8bd;padding-right:8px;">' + k + '</td><td>' + v + '</td></tr>'); };
    if (typeof w.tempF === 'number') add('Temperature', w.tempF + ' °F (' + ((w.tempF - 32) * 5 / 9).toFixed(1) + ' °C)');
    if (typeof w.windMph === 'number') add('Wind', (w.windDir != null ? w.windDir + '° ' + compass(w.windDir) + ' ' : '') + w.windMph + ' mph' + (w.gustMph != null ? ', gusts ' + w.gustMph : ''));
    if (typeof w.humidity === 'number') add('Humidity', w.humidity + ' %');
    if (typeof w.pressureMb === 'number') add('Pressure', w.pressureMb + ' mb');
    if (typeof w.rain1hIn === 'number') add('Rain last hour', w.rain1hIn + ' in');
    if (typeof w.rain24hIn === 'number') add('Rain 24 h', w.rain24hIn + ' in');
    if (typeof w.rainMidnightIn === 'number') add('Rain since midnight', w.rainMidnightIn + ' in');
    if (typeof w.snow24hIn === 'number') add('Snow 24 h', w.snow24hIn + ' in');
    if (typeof w.luminosity === 'number') add('Sunlight', w.luminosity + ' W/m²');
    return '<div style="color:#cde;background:#0f1923;padding:2px;"><b>' + esc(s.label) + '</b> <span style="color:#8fa8bd;">' + ago(s.lastHeard) + ' (' + (s.source === 'rf' ? 'radio' : 'internet') + ')</span>' +
      '<table style="font-size:11px;margin-top:4px;">' + rows.join('') + '</table>' + (s.comment ? '<div style="color:#8fa8bd;font-size:10px;margin-top:3px;">' + esc(s.comment) + '</div>' : '') + '</div>';
  }

  // ------------------------------------------------------------ start
  Promise.all([
    api('GET', '/settings').then(function (s) { settings = s; }),
    api('GET', '/fax/schedules').then(function (s) { schedules = s; }).catch(function () {}),
    api('GET', '/stations').then(function (s) { stationData = s; }).catch(function () {})
  ]).then(function () { return Promise.all([fillRadios(), fillAudio()]); }).then(function () {
    render();
    pollStatus(); pollProducts(); pollAprs();
    setInterval(pollStatus, 1000);
    pollModules();
    setInterval(pollModules, 5000);
    setInterval(pollProducts, 5000);
    setInterval(pollAprs, 15000);
    setInterval(pollRadar, 15000);
    setInterval(pollMetars, 20000);
    setInterval(pollTowers, 30000);
    pollPasses();
    setInterval(pollPasses, 60000);
    setInterval(fillRadios, 15000);
    var onMap = function () {
      drawAprs(); pollRadar(); pollMetars(); pollTowers();
      // After the map's style is replaced (theme, offline tiles...), put our
      // layers back once it has finished - adding them in the middle of the
      // change trips maplibre's label placement.
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () {
          pending = false;
          if (!window.map.getSource('wx-aprs')) drawAprs();
          if (!window.map.getSource('wx-radar-63') && !window.map.getSource('wx-radar-64')) { radarVer = {}; pollRadar(); }
          if (!window.map.getSource('wx-metar')) drawMetars();
          if (!window.map.getSource('wx-towers') && towers.length) drawTowers();
          if (!window.map.getSource('wx-area') && shownArea) showArea(shownArea);
          if (!window.map.getSource('wx-track') && shownTrack) showTrack(shownTrack);
        });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
