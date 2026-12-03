// Weather Radio Alerts panel + map: receiver settings, per-channel signal,
// "my area", alerts in effect (marked when they cover my area, with a sound),
// alerted counties on the map. Settings live server-side (modules/nwrAlerts/data/).
(function () {
  var API = '/api/modules/nwrAlerts';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('nwrAlertsPanel')) return;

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
  function hm(ms) { var d = new Date(ms); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
  var COLORS = { warning: '#ff5050', watch: '#ffa040', statement: '#4ab3ff', emergency: '#c080ff', test: '#8fa8bd', other: '#8fa8bd' };

  var settings = null, radios = [], editing = null;
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { $('nwrStatus').textContent = e.message; }); }
  function curRadio() { return radios.find(function (x) { return x.id === settings.radioId; }) || null; }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      radios = list.filter(function (r) { return r.connected; });
      $('nwrRadio').innerHTML = '<option value="">- pick a radio -</option>' + radios.map(function (r) {
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + ' (' + (r.sdr ? 'SDR' : r.type === 'soundcard' ? 'sound card' : 'CAT') + ')</option>';
      }).join('');
      $('nwrRadio').value = settings ? settings.radioId : '';
    }).catch(function (e) { $('nwrRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }
  function fillAudio() {
    return api('GET', '/audio-devices').then(function (d) {
      $('nwrAudio').innerHTML = '<option value="">- pick the sound card -</option>' + (d.in || []).map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('');
      $('nwrAudio').value = settings ? settings.audioIn : '';
    }).catch(function () {});
  }
  function render() {
    if (!settings) return;
    var s = settings, r = curRadio(), sdr = !!(r && r.sdr);
    $('nwrOn').checked = !!s.enabled;
    $('nwrRadio').value = s.radioId;
    var chOpts = s.channels.map(function (m) { return '<option value="' + m + '">' + m.toFixed(3) + ' MHz</option>'; }).join('');
    if (!$('nwrCh').childElementCount) $('nwrCh').innerHTML = chOpts;
    if (!$('nwrSdrCh').childElementCount) $('nwrSdrCh').innerHTML = '<option value="all">All seven (162.400 - 162.550)</option>' + chOpts;
    $('nwrCh').value = String(s.channelMHz);
    $('nwrSdrCh').value = String(s.sdrChannels);
    $('nwrAudio').value = s.audioIn;
    $('nwrCat').checked = !!s.catTune;
    $('nwrSdrRow').style.display = sdr ? '' : 'none';
    $('nwrAudioRow').style.display = r && !sdr ? '' : 'none';
    $('nwrCatRow').style.display = r && (r.type === 'serial' || r.type === 'digirig') ? '' : 'none';
    $('nwrGps').checked = !!s.useGps;
    showLocation();
    $('nwrBeep').checked = !s.ui || s.ui.beep !== false;
    $('nwrMap').checked = !s.ui || s.ui.map !== false;
  }
  ['nwrLat', 'nwrLon'].forEach(function (id) {
    $(id).addEventListener('focus', function () { editing = id; });
    $(id).addEventListener('blur', function () { if (editing === id) editing = null; });
  });
  $('nwrOn').addEventListener('change', function (e) { put({ enabled: e.target.checked }); });
  $('nwrRadio').addEventListener('change', function (e) { put({ radioId: e.target.value }); });
  $('nwrAudio').addEventListener('change', function (e) { put({ audioIn: e.target.value }); });
  $('nwrCh').addEventListener('change', function (e) { put({ channelMHz: +e.target.value }); });
  $('nwrSdrCh').addEventListener('change', function (e) { put({ sdrChannels: e.target.value === 'all' ? 'all' : +e.target.value }); });
  $('nwrCat').addEventListener('change', function (e) { put({ catTune: e.target.checked }); });
  $('nwrGps').addEventListener('change', function (e) { put({ useGps: e.target.checked }); });
  $('nwrLat').addEventListener('change', function (e) { editing = null; put({ lat: e.target.value === '' ? null : parseFloat(e.target.value) }); });
  $('nwrLon').addEventListener('change', function (e) { editing = null; put({ lon: e.target.value === '' ? null : parseFloat(e.target.value) }); });
  $('nwrBeep').addEventListener('change', function (e) { put({ ui: { beep: e.target.checked } }); });
  $('nwrMap').addEventListener('change', function (e) { put({ ui: { map: e.target.checked } }).then(drawMap); });
  $('nwrAll').addEventListener('click', function () { window.open('/modules/nwrAlerts/viewer.html', '_blank'); });

  // the latitude / longitude boxes show the GPS position while it's used
  var gpsPos = null, gpsOn = false;
  function pollGps() {
    fetch('/api/modules').then(function (r) { return r.json(); }).then(function (list) {
      var m = list.find(function (x) { return x.id === 'gps'; });
      gpsOn = !!(m && m.running);
      if (!gpsOn) { gpsPos = null; showLocation(); return; }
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
    var t = settings, la = $('nwrLat'), lo = $('nwrLon');
    var fromGps = t.useGps && gpsPos;
    la.disabled = lo.disabled = !!fromGps;
    if (fromGps) {
      la.value = gpsPos.lat.toFixed(5); lo.value = gpsPos.lon.toFixed(5);
      la.title = lo.title = 'From the ' + gpsPos.from + ' - untick Location from GPS to type your own';
    } else {
      if (editing !== 'nwrLat') la.value = t.lat === null ? '' : t.lat;
      if (editing !== 'nwrLon') lo.value = t.lon === null ? '' : t.lon;
      la.placeholder = lo.placeholder = t.useGps ? (gpsOn ? 'no GPS position yet' : 'GPS module not running') : '';
      la.title = lo.title = t.useGps ? 'No GPS position - these are used until there is one' : '';
    }
  }

  // "also my counties": search, pick, remove
  var qTimer = null;
  $('nwrCountyQ').addEventListener('input', function () {
    clearTimeout(qTimer);
    var q = $('nwrCountyQ').value.trim();
    if (q.length < 2) { $('nwrCountyHits').innerHTML = ''; return; }
    qTimer = setTimeout(function () {
      api('GET', '/counties?q=' + encodeURIComponent(q)).then(function (list) {
        $('nwrCountyHits').innerHTML = list.slice(0, 8).map(function (c) { return '<div class="nwrAlert" data-code="' + c.code + '" style="border-left-width:1px;">' + esc(c.name) + '</div>'; }).join('');
        Array.prototype.forEach.call($('nwrCountyHits').children, function (el) {
          el.addEventListener('click', function () {
            var codes = (settings.myCounties || []).slice();
            if (codes.indexOf(el.getAttribute('data-code')) < 0) codes.push(el.getAttribute('data-code'));
            $('nwrCountyQ').value = ''; $('nwrCountyHits').innerHTML = '';
            put({ myCounties: codes }).then(pollStatus);
          });
        });
      }).catch(function () {});
    }, 250);
  });

  // ------------------------------------------------------------ status
  var mineSeen = null;
  function pollStatus() {
    api('GET', '/status').then(function (st) {
      var se = $('nwrStatus');
      if (!st.enabled) { se.textContent = 'Off'; se.className = 'nwrStatus'; }
      else if (st.state === 'running') {
        se.textContent = 'Listening on ' + st.radio + (st.input === 'sdr' ? ' - ' + st.channels.length + ' channel' + (st.channels.length === 1 ? '' : 's') : ' - ' + st.channels[0].toFixed(3) + ' MHz') +
          (st.lastHeard ? ' - last alert ' + hm(st.lastHeard.at) + ' (' + st.lastHeard.event + ')' : ' - no alert heard yet');
        se.className = 'nwrStatus ok';
      } else { se.textContent = st.msg || st.state; se.className = 'nwrStatus ' + (st.state === 'setup' || st.state === 'error' ? 'bad' : 'wait'); }
      $('nwrChans').innerHTML = st.levels ? st.levels.map(function (l) { return l.mhz.toFixed(3) + ' <b style="color:' + (l.db > -30 ? '#6effb0' : 'inherit') + '">' + l.db + '</b>'; }).join(' &nbsp;') : '';
      $('nwrMeterWrap').style.display = st.audioLevel !== null && st.enabled ? '' : 'none';
      if (st.audioLevel !== null) $('nwrMeter').style.width = Math.min(100, st.audioLevel) + '%';
      $('nwrTone').style.display = st.tone ? 'block' : 'none';
      if (st.tone) $('nwrTone').textContent = 'ALERT TONE ON THE AIR - ' + st.tone.mhz.toFixed(3) + ' MHz';
      $('nwrMine').textContent = st.myCounty ? 'Your county: ' + st.myCounty.name + ' (from ' + st.myCounty.from + ')' : 'Your county: needs a location (GPS or latitude / longitude)';
      var ml = $('nwrMyList');
      var mlHtml = st.myCounties.map(function (c) { return esc(c.name) + ' <a href="#" data-rm="' + c.code + '" style="color:#ff9a9a;">x</a>'; }).join(' &nbsp; ');
      if (ml.getAttribute('data-h') === mlHtml) return;   // unchanged (status comes twice a second)
      ml.setAttribute('data-h', mlHtml); ml.innerHTML = mlHtml;
      Array.prototype.forEach.call(ml.querySelectorAll('a[data-rm]'), function (a) {
        a.addEventListener('click', function (e) { e.preventDefault(); put({ myCounties: (settings.myCounties || []).filter(function (c) { return c !== a.getAttribute('data-rm'); }) }).then(pollStatus); });
      });
    }).catch(function () { $('nwrStatus').textContent = 'server unreachable'; });
  }

  // ------------------------------------------------------------ alerts
  var active = [];
  function beep() {
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.5, 1.0].forEach(function (t) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 1050; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.2, ctx.currentTime + t); g.gain.setValueAtTime(0, ctx.currentTime + t + 0.35);
        o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.4);
      });
    } catch (_) {}
  }
  function pollAlerts() {
    api('GET', '/alerts?active=1').then(function (list) {
      active = list;
      var box = $('nwrActive');
      box.innerHTML = list.length ? '' : '<div class="nwrNone">None</div>';
      list.forEach(function (a) {
        var d = document.createElement('div');
        d.className = 'nwrAlert' + (a.mine ? ' mine' : '');
        d.style.borderLeftColor = COLORS[a.kind] || COLORS.other;
        d.innerHTML = '<div><b>' + esc(a.eventName) + '</b>' + (a.mine ? ' <span style="color:#ff9a9a;">- your area</span>' : '') + '</div><div class="nwrSub">' +
          esc(a.locations.map(function (l) { return l.name + (l.part ? ' (' + l.partName + ')' : ''); }).join('; ')) + '</div><div class="nwrSub">until ' + hm(a.expires) + ' - ' + esc(a.sender) + '</div>';
        d.addEventListener('click', function () { window.open('/modules/nwrAlerts/viewer.html#' + a.id, '_blank'); });
        box.appendChild(d);
      });
      // a new warning / emergency for my area: sound (not on the first load)
      var mineNow = list.filter(function (a) { return a.mine && (a.kind === 'warning' || a.kind === 'emergency'); }).map(function (a) { return a.id; });
      if (mineSeen && settings && (!settings.ui || settings.ui.beep !== false) && mineNow.some(function (id) { return mineSeen.indexOf(id) < 0; })) beep();
      mineSeen = mineNow;
      drawMap();
    }).catch(function () {});
  }

  // ------------------------------------------------------------ map: alerted counties
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  var handlers = false;
  function drawMap() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var on = !settings.ui || settings.ui.map !== false;
    var feats = [];
    if (on) active.forEach(function (a) {
      a.locations.forEach(function (l) {
        if (typeof l.lat !== 'number') return;
        feats.push({ type: 'Feature', properties: { id: a.id, color: COLORS[a.kind] || COLORS.other, label: a.eventName }, geometry: { type: 'Point', coordinates: [l.lon, l.lat] } });
      });
    });
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('nwr-alerts')) { map.getSource('nwr-alerts').setData(data); return; }
    map.addSource('nwr-alerts', { type: 'geojson', data: data });
    map.addLayer({ id: 'nwr-alerts', type: 'circle', source: 'nwr-alerts', paint: { 'circle-radius': 14, 'circle-color': ['get', 'color'], 'circle-opacity': 0.35, 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2 } });
    if (handlers) return;
    handlers = true;
    map.on('click', 'nwr-alerts', function (e) {
      var f = e.features && e.features[0];
      var a = f && active.find(function (x) { return x.id === f.properties.id; });
      if (!a) return;
      new maplibregl.Popup({ offset: 10, maxWidth: '320px' }).setLngLat(e.lngLat).setHTML(
        '<div style="color:#cde;background:#0f1923;padding:2px;font-size:11px;"><b style="color:' + (COLORS[a.kind] || '#cde') + ';">' + esc(a.eventName) + '</b><br>' +
        esc(a.locations.map(function (l) { return l.name; }).join('; ')) + '<br><span style="color:#8fa8bd;">from ' + hm(a.issued) + ' until ' + hm(a.expires) + ' - ' + esc(a.orgName) + ' (' + esc(a.sender) + ')</span></div>').addTo(map);
    });
    map.on('mouseenter', 'nwr-alerts', function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'nwr-alerts', function () { map.getCanvas().style.cursor = ''; });
  }

  api('GET', '/settings').then(function (s) { settings = s; }).then(function () { return Promise.all([fillRadios(), fillAudio()]); }).then(function () {
    render();
    pollStatus(); pollAlerts(); pollGps();
    setInterval(pollGps, 5000);
    setInterval(pollStatus, 500);
    setInterval(pollAlerts, 5000);
    setInterval(fillRadios, 15000);
    var onMap = function () {
      drawMap();
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () { pending = false; if (!window.map.getSource('nwr-alerts')) drawMap(); });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
