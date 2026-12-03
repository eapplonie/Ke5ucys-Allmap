// GOES Satellite panel + map: receiver settings, dish pointing, signal
// quality, a full-disk picture on the map, newest warnings / pictures.
// Settings live server-side (modules/goes/data/).
(function () {
  var API = '/api/modules/goes';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('goesPanel')) return;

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

  // hover descriptions: shown at once in a box by the mouse
  (function (panel) {
    var box = $('allmapTip');
    if (!box) { box = document.createElement('div'); box.id = 'allmapTip'; document.body.appendChild(box); }
    var shownFor = null;
    function text(el) {
      if (el.hasAttribute('title')) { var t = el.getAttribute('title'); el.removeAttribute('title'); if (t) el.setAttribute('data-tip', t); else el.removeAttribute('data-tip'); }
      return el.getAttribute('data-tip') || '';
    }
    function hide() { shownFor = null; box.style.display = 'none'; }
    panel.addEventListener('mousemove', function (e) {
      var el = e.target.closest && e.target.closest('[title], [data-tip]');
      if (!el || !panel.contains(el)) return hide();
      var t = text(el);
      if (!t) return hide();
      if (el !== shownFor || box.textContent !== t) { shownFor = el; box.textContent = t; box.style.display = 'block'; }
      var w = box.offsetWidth, h = box.offsetHeight, left = Math.min(e.clientX + 12, window.innerWidth - w - 4), top = e.clientY + 16;
      if (top + h > window.innerHeight - 4) top = e.clientY - h - 8;
      box.style.left = Math.max(4, left) + 'px'; box.style.top = Math.max(4, top) + 'px';
    });
    panel.addEventListener('mouseleave', hide);
    document.addEventListener('mousedown', hide, true);
  })($('goesPanel'));

  var settings = null, editing = null, gpsPos = null, gpsOn = false;
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { $('goesStatus').textContent = e.message; }); }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('goesRadio');
      sel.innerHTML = '<option value="">- pick an SDR -</option>' + list.filter(function (r) { return r.connected; }).map(function (r) {
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>';
      }).join('');
      sel.value = settings ? settings.radioId : '';
    }).catch(function (e) { $('goesRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }
  function render() {
    if (!settings) return;
    var s = settings;
    $('goesOn').checked = !!s.enabled;
    $('goesRadio').value = s.radioId;
    var ss = $('goesSat');
    if (!ss.childElementCount) ss.innerHTML = Object.keys(s.sats).map(function (k) { return '<option value="' + k + '">' + esc(s.sats[k].name) + ' - ' + Math.abs(s.sats[k].lon) + '°W</option>'; }).join('');
    ss.value = s.sat;
    var gs = $('goesGain');
    if (!gs.childElementCount) gs.innerHTML = s.gains.map(function (g) { return '<option value="' + g + '">' + (g ? g + ' dB' : 'Auto') + '</option>'; }).join('');
    gs.value = String(s.gain);
    $('goesRate').value = String(s.rate);
    if (editing !== 'goesFreq') $('goesFreq').value = s.freqMHz;
    $('goesBias').checked = !!s.biasTee;
    $('goesGps').checked = !!s.useGps;
    $('goesSaveSat').checked = !!s.saveSat; $('goesSaveNws').checked = !!s.saveNws; $('goesSaveText').checked = !!s.saveText;
    if (editing !== 'goesKeepN') $('goesKeepN').value = s.keepPerProduct;
    if (editing !== 'goesMaxMB') $('goesMaxMB').value = s.maxMB;
    var col = (s.ui && s.ui.collapsed) || {};
    Array.prototype.forEach.call(document.querySelectorAll('#goesPanel [data-sec]'), function (h) {
      var k = h.getAttribute('data-sec'), shut = !!col[k];
      h.classList.toggle('shut', shut);
      document.querySelector('#goesPanel [data-body="' + k + '"]').classList.toggle('shut', shut);
    });
    showLocation();
  }
  ['goesFreq', 'goesLat', 'goesLon', 'goesKeepN', 'goesMaxMB'].forEach(function (id) {
    $(id).addEventListener('focus', function () { editing = id; });
    $(id).addEventListener('blur', function () { if (editing === id) editing = null; });
  });
  Array.prototype.forEach.call(document.querySelectorAll('#goesPanel [data-sec]'), function (h) {
    h.addEventListener('click', function () { var o = {}; o[h.getAttribute('data-sec')] = !h.classList.contains('shut'); put({ ui: { collapsed: o } }); });
  });
  $('goesOn').addEventListener('change', function (e) { put({ enabled: e.target.checked }); });
  $('goesRadio').addEventListener('change', function (e) { put({ radioId: e.target.value }); });
  $('goesSat').addEventListener('change', function (e) { put({ sat: e.target.value }).then(pollPointing); });
  $('goesGain').addEventListener('change', function (e) { put({ gain: +e.target.value }); });
  $('goesRate').addEventListener('change', function (e) { put({ rate: +e.target.value }); });
  $('goesFreq').addEventListener('change', function (e) { editing = null; var v = parseFloat(String(e.target.value).replace(',', '.')); if (v > 1600 && v < 1800) put({ freqMHz: v }); else render(); });
  $('goesBias').addEventListener('change', function (e) { put({ biasTee: e.target.checked }); });
  $('goesGps').addEventListener('change', function (e) { put({ useGps: e.target.checked }).then(function () { setTimeout(pollPointing, 500); }); });
  $('goesLat').addEventListener('change', function (e) { editing = null; put({ lat: e.target.value === '' ? null : parseFloat(e.target.value) }).then(function () { setTimeout(pollPointing, 500); }); });
  $('goesLon').addEventListener('change', function (e) { editing = null; put({ lon: e.target.value === '' ? null : parseFloat(e.target.value) }).then(function () { setTimeout(pollPointing, 500); }); });
  $('goesSaveSat').addEventListener('change', function (e) { put({ saveSat: e.target.checked }); });
  $('goesSaveNws').addEventListener('change', function (e) { put({ saveNws: e.target.checked }); });
  $('goesSaveText').addEventListener('change', function (e) { put({ saveText: e.target.checked }); });
  $('goesKeepN').addEventListener('change', function (e) { editing = null; put({ keepPerProduct: +e.target.value }); });
  $('goesMaxMB').addEventListener('change', function (e) { editing = null; put({ maxMB: +e.target.value }); });
  $('goesMap').addEventListener('change', function (e) { put({ mapProduct: e.target.value }).then(function () { mapVer = null; pollMap(); }); });
  $('goesViewPics').addEventListener('click', function () { window.open('/modules/goes/viewer.html', '_blank'); });
  $('goesViewText').addEventListener('click', function () { window.open('/modules/goes/text.html', '_blank'); });

  // ------------------------------------------------------------ location + pointing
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
    var t = settings, la = $('goesLat'), lo = $('goesLon');
    var fromGps = t.useGps && gpsPos;
    la.disabled = lo.disabled = !!fromGps;
    if (fromGps) {
      la.value = gpsPos.lat.toFixed(5); lo.value = gpsPos.lon.toFixed(5);
      la.title = lo.title = 'From the ' + gpsPos.from + ' - untick Location from GPS to type your own';
    } else {
      if (editing !== 'goesLat') la.value = t.lat === null ? '' : t.lat;
      if (editing !== 'goesLon') lo.value = t.lon === null ? '' : t.lon;
      la.placeholder = lo.placeholder = t.useGps ? (gpsOn ? 'no GPS position yet' : 'GPS module not running') : '';
      la.title = lo.title = t.useGps ? 'No GPS position - these are used until there is one' : '';
    }
  }
  function pollPointing() {
    api('GET', '/pointing').then(function (p) {
      var el = $('goesPoint');
      if (!p.location || !settings) { el.textContent = 'Point the dish: needs your location (GPS, or type it below the GPS box)'; return; }
      var a = p.sats[settings.sat];
      if (a.el < 0) { el.innerHTML = '<b>' + esc(a.name) + '</b> is below the horizon from here - pick the other satellite.'; return; }
      el.innerHTML = 'Point the dish at <b>' + esc(a.name) + '</b>:<br>azimuth <b>' + a.az.toFixed(1) + '°</b> (true), elevation <b>' + a.el.toFixed(1) + '°</b>, feed skew ' + a.skew.toFixed(0) + '°' +
        (a.el < 10 ? '<br><span style="color:#ffcc33;">Low in the sky - keep trees and buildings out of the way.</span>' : '');
    }).catch(function () {});
  }

  // ------------------------------------------------------------ status
  function pollStatus() {
    api('GET', '/status').then(function (st) {
      var se = $('goesStatus'), meter = $('goesMeter'), det = $('goesDetail');
      var q = 0;
      if (!st.enabled) { se.textContent = 'Off'; se.className = 'goesStatus'; det.textContent = ''; }
      else if (st.state === 'running' && st.signal) {
        var g = st.signal;
        if (g.framesPerMin) { se.textContent = 'Receiving ' + st.sat + ' - ' + g.framesPerMin + ' frames/min'; se.className = 'goesStatus ok'; }
        else if (g.synced || g.carrierFound) { se.textContent = 'Signal found - not decoding yet (improve aim, feed, gain)'; se.className = 'goesStatus wait'; }
        else { se.textContent = 'Listening on ' + st.radio + ' - no signal yet (aim the dish)'; se.className = 'goesStatus wait'; }
        if (g.errorRate !== null && g.errorRate !== undefined && (g.synced || g.framesPerMin)) q = Math.max(0, Math.min(1, (0.16 - g.errorRate) / 0.15));
        var bits = [];
        if (g.carrierHz !== undefined) bits.push('carrier ' + (g.carrierHz >= 0 ? '+' : '') + (g.carrierHz / 1000).toFixed(1) + ' kHz');
        if (g.errorRate !== null && g.errorRate !== undefined && (g.synced || g.framesPerMin)) bits.push('bit errors ' + (100 * g.errorRate).toFixed(1) + '%');
        if (g.clipPct > 1) bits.push('<span style="color:#ff9a9a;">overloaded - lower the gain</span>');
        else if (g.rms < 8) bits.push('<span style="color:#ffcc33;">weak input - raise the gain</span>');
        bits.push(st.files + ' files');
        if (st.coming && st.coming.length) bits.push('coming: ' + st.coming.map(function (c) { return c.have + '/' + c.of; }).join(', '));
        det.innerHTML = bits.join(' - ');
      } else { se.textContent = st.msg || st.state; se.className = 'goesStatus ' + (st.state === 'setup' || st.state === 'error' ? 'bad' : 'wait'); det.textContent = ''; }
      meter.style.width = Math.round(q * 100) + '%';
      meter.style.background = q > 0.5 ? '#6effb0' : q > 0.25 ? '#ffcc33' : '#ff9a9a';
      $('goesStored').textContent = 'Stored: ' + st.stored.images + ' pictures (' + st.stored.mb + ' MB), ' + st.stored.text + ' text products, ' + st.stored.warnings + ' warnings';
    }).catch(function () { $('goesStatus').textContent = 'server unreachable'; });
  }

  // ------------------------------------------------------------ received
  var lastKey = '';
  function pollReceived() {
    Promise.all([api('GET', '/images?limit=4'), api('GET', '/warnings'), api('GET', '/image-products')]).then(function (r) {
      var imgs = r[0], warns = r[1].slice(0, 3), prods = r[2];
      var key = imgs.map(function (x) { return x.id; }).join(',') + '|' + warns.map(function (x) { return x.id; }).join(',') + '|' + prods.length;
      if (key === lastKey) return;
      lastKey = key;
      var box = $('goesRecent');
      box.innerHTML = imgs.length ? '' : '<div class="goesNone">No pictures yet</div>';
      imgs.forEach(function (im) {
        var row = document.createElement('div');
        row.className = 'goesItem';
        row.innerHTML = '<img src="' + API + '/images/' + im.id + '/thumb" alt=""><div><div>' + esc(im.title) + '</div><div class="goesSub">' + ago(im.received || im.time) + '</div></div>';
        row.addEventListener('click', function () { window.open('/modules/goes/viewer.html#img=' + im.id, '_blank'); });
        box.appendChild(row);
      });
      var wb = $('goesWarn');
      wb.innerHTML = warns.length ? '' : '<div class="goesNone">None</div>';
      warns.forEach(function (w) {
        var row = document.createElement('div');
        row.className = 'goesItem';
        row.innerHTML = '<div><div style="color:#ffb27a;">' + esc(w.title) + '</div><div class="goesSub">' + esc((w.states || []).join(' ') + ' - ' + ago(w.time)) + '</div></div>';
        row.addEventListener('click', function () { window.open('/modules/goes/text.html#warn=' + w.id, '_blank'); });
        wb.appendChild(row);
      });
      var ms = $('goesMap'), cur = settings ? settings.mapProduct : '';
      var opts = prods.filter(function (p) { return p.map; });
      ms.innerHTML = '<option value="">Off</option>' + opts.map(function (p) { return '<option value="' + esc(p.key) + '">' + esc(p.title) + '</option>'; }).join('') +
        (cur && !opts.some(function (p) { return p.key === cur; }) ? '<option value="' + esc(cur) + '">' + esc(cur) + ' (none yet)</option>' : '');
      ms.value = cur;
    }).catch(function () {});
  }

  // ------------------------------------------------------------ map overlay
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  var mapVer = null;
  function pollMap() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var drop = function () { if (map.getLayer('goes-img')) map.removeLayer('goes-img'); if (map.getSource('goes-img')) map.removeSource('goes-img'); mapVer = null; };
    if (!settings.mapProduct) return drop();
    api('GET', '/map.json?key=' + encodeURIComponent(settings.mapProduct)).then(function (d) {
      if (!d.id) return drop();
      if (mapVer === d.id && map.getSource('goes-img')) return;
      mapVer = d.id;
      var b = d.bounds, coords = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south]];
      var url = API + '/map.png?key=' + encodeURIComponent(settings.mapProduct) + '&v=' + d.id;
      if (map.getSource('goes-img')) { map.getSource('goes-img').updateImage({ url: url, coordinates: coords }); return; }
      map.addSource('goes-img', { type: 'image', url: url, coordinates: coords });
      // under everything else that's been added (it covers a third of the globe)
      var layers = map.getStyle().layers, before;
      for (var i = 0; i < layers.length; i++) if (layers[i].type === 'symbol') { before = layers[i].id; break; }
      map.addLayer({ id: 'goes-img', type: 'raster', source: 'goes-img', paint: { 'raster-opacity': 0.7, 'raster-fade-duration': 0 } }, before);
    }).catch(function () {});
  }

  api('GET', '/settings').then(function (s) { settings = s; }).then(fillRadios).then(function () {
    render();
    pollStatus(); pollGps(); pollReceived();
    setTimeout(pollPointing, 800);
    setInterval(pollStatus, 1000);
    setInterval(pollGps, 5000);
    setInterval(pollPointing, 15000);
    setInterval(pollReceived, 10000);
    setInterval(fillRadios, 15000);
    setInterval(pollMap, 30000);
    var onMap = function () {
      pollMap();
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () { pending = false; if (!window.map.getSource('goes-img')) { mapVer = null; pollMap(); } });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
