// Meteor Satellites panel + map: pass recording settings, next passes (ground
// track on hover), newest pictures (pass track on hover). Settings live
// server-side (modules/meteor/data/).
(function () {
  var API = '/api/modules/meteor';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('meteorPanel')) return;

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
  })($('meteorPanel'));

  var settings = null, editing = null, gpsPos = null, gpsOn = false;
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { $('metStatus').textContent = e.message; }); }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('metRadio');
      sel.innerHTML = '<option value="">- pick an SDR -</option>' + list.filter(function (r) { return r.connected; }).map(function (r) {
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>';
      }).join('');
      sel.value = settings ? settings.radioId : '';
    }).catch(function (e) { $('metRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }

  function render() {
    if (!settings) return;
    var t = settings;
    $('metOn').checked = !!t.enabled;
    $('metRadio').value = t.radioId;
    $('metMinEl').value = String(t.minEl);
    $('metRate').value = String(t.symRate);
    $('metGps').checked = !!t.useGps;
    showLocation();
    var sb = $('metSats');
    if (!sb.childElementCount || sb.getAttribute('data-k') !== Object.keys(t.sats).join(',')) {
      sb.setAttribute('data-k', Object.keys(t.sats).join(','));
      sb.innerHTML = Object.keys(t.sats).map(function (n) {
        return '<div class="metSatRow" title="Record this satellite\'s passes, on this frequency (pick the one it is transmitting on)"><input type="checkbox" data-sat="' + esc(n) + '"><span>' + esc(n) + '</span>' +
          '<select data-satf="' + esc(n) + '"><option value="137.9">137.9 MHz</option><option value="137.1">137.1 MHz</option></select></div>';
      }).join('');
      Array.prototype.forEach.call(sb.querySelectorAll('input[data-sat]'), function (el) {
        el.addEventListener('change', function () { var o = {}; o[el.getAttribute('data-sat')] = { on: el.checked }; put({ sats: o }).then(pollPasses); });
      });
      Array.prototype.forEach.call(sb.querySelectorAll('select[data-satf]'), function (el) {
        el.addEventListener('change', function () { var o = {}; o[el.getAttribute('data-satf')] = { mhz: +el.value }; put({ sats: o }); });
      });
    }
    Object.keys(t.sats).forEach(function (n) {
      var cb = sb.querySelector('input[data-sat="' + n + '"]'), fs = sb.querySelector('select[data-satf="' + n + '"]');
      if (cb) cb.checked = !!t.sats[n].on;
      if (fs) fs.value = String(t.sats[n].mhz);
    });
  }
  ['metLat', 'metLon'].forEach(function (id) {
    $(id).addEventListener('focus', function () { editing = id; });
    $(id).addEventListener('blur', function () { if (editing === id) editing = null; });
  });
  $('metOn').addEventListener('change', function (e) { put({ enabled: e.target.checked }).then(pollPasses); });
  $('metRadio').addEventListener('change', function (e) { put({ radioId: e.target.value }); });
  $('metMinEl').addEventListener('change', function (e) { put({ minEl: +e.target.value }).then(pollPasses); });
  $('metRate').addEventListener('change', function (e) { put({ symRate: +e.target.value }); });
  $('metGps').addEventListener('change', function (e) { put({ useGps: e.target.checked }).then(pollPasses); });
  $('metLat').addEventListener('change', function (e) { editing = null; put({ lat: e.target.value === '' ? null : parseFloat(e.target.value) }).then(pollPasses); });
  $('metLon').addEventListener('change', function (e) { editing = null; put({ lon: e.target.value === '' ? null : parseFloat(e.target.value) }).then(pollPasses); });
  $('metRecNow').addEventListener('click', function () {
    var name = Object.keys(settings.sats).find(function (n) { return settings.sats[n].on; });
    if (!name) { $('metStatus').textContent = 'Tick a satellite first'; return; }
    api('POST', '/record', { name: name, minutes: 12 }).catch(function (e) { $('metStatus').textContent = e.message; });
  });
  $('metStop').addEventListener('click', function () { api('POST', '/stop').catch(function () {}); });
  $('metViewer').addEventListener('click', function () { window.open('/modules/meteor/viewer.html', '_blank'); });

  // the location boxes show the GPS position while it's used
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
    var t = settings, la = $('metLat'), lo = $('metLon');
    var fromGps = t.useGps && gpsPos;
    la.disabled = lo.disabled = !!fromGps;
    if (fromGps) {
      la.value = gpsPos.lat.toFixed(5); lo.value = gpsPos.lon.toFixed(5);
      la.title = lo.title = 'From the ' + gpsPos.from + ' - untick Location from GPS to type your own';
    } else {
      if (editing !== 'metLat') la.value = t.lat === null ? '' : t.lat;
      if (editing !== 'metLon') lo.value = t.lon === null ? '' : t.lon;
      la.placeholder = lo.placeholder = t.useGps ? (gpsOn ? 'no GPS position yet' : 'GPS module not running') : '';
      la.title = lo.title = t.useGps ? 'No GPS position - these are used until there is one' : '';
    }
  }

  function pollStatus() {
    api('GET', '/status').then(function (st) {
      var se = $('metStatus');
      if (!st.enabled && !st.recording) { se.textContent = 'Off'; se.className = 'metStatus'; }
      else if (st.recording) {
        var r = st.recording;
        se.textContent = 'Recording ' + r.name + ' - ' + (r.locked ? 'locked, ' + r.frames + ' frames, ' + r.lines + ' lines' : 'looking for the signal' + (r.carrierHz !== null ? ' (' + r.carrierHz + ' Hz)' : '')) +
          ', until ' + new Date(r.until).toISOString().slice(11, 16) + 'Z';
        se.className = 'metStatus ' + (r.locked ? 'ok' : 'wait');
      } else { se.textContent = (st.msg || st.state) + (st.location ? ' - location ' + st.location.from : ''); se.className = 'metStatus ' + (st.state === 'setup' ? 'bad' : st.state === 'busy' || st.state === 'waiting' ? 'wait' : ''); }
    }).catch(function () { $('metStatus').textContent = 'server unreachable'; });
  }

  var lastKey = null;
  function pollProducts() {
    api('GET', '/products').then(function (p) {
      var items = p.images.slice(0, 4);
      var key = items.map(function (x) { return x.id; }).join(',');
      if (key === lastKey) return;
      lastKey = key;
      var box = $('metRecent');
      if (!items.length) { box.innerHTML = '<div class="metNone">No pictures yet</div>'; return; }
      box.innerHTML = '';
      items.forEach(function (im) {
        var row = document.createElement('div');
        row.className = 'metItem';
        row.innerHTML = '<img src="' + API + '/images/' + im.id + '/thumb.png" alt=""><div><div>' + esc(im.title) + '</div><div class="metSub">' + esc((im.maxEl ? 'max ' + im.maxEl + '° - ' : '') + ago(im.ended)) + '</div></div>';
        row.addEventListener('click', function () { window.open('/modules/meteor/viewer.html#img=' + im.id, '_blank'); });
        row.addEventListener('mouseenter', function () { showTrack(im.track); });
        row.addEventListener('mouseleave', function () { showTrack(null); });
        box.appendChild(row);
      });
    }).catch(function () {});
  }

  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  var shownTrack = null;
  function showTrack(track) {
    shownTrack = track || null;
    var map = window.map;
    if (!styleReady(map)) return;
    var data = { type: 'FeatureCollection', features: track && track.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: track } }] : [] };
    if (map.getSource('met-track')) { map.getSource('met-track').setData(data); return; }
    map.addSource('met-track', { type: 'geojson', data: data });
    map.addLayer({ id: 'met-track', type: 'line', source: 'met-track', paint: { 'line-color': '#c080ff', 'line-width': 3, 'line-opacity': 0.9 } });
  }
  function pollPasses() {
    if (!settings || !settings.enabled) { $('metPasses').innerHTML = '<div class="metNone">Off</div>'; return; }
    api('GET', '/passes').then(function (list) {
      var box = $('metPasses');
      if (!list.length) { box.innerHTML = '<div class="metNone">None yet (needs orbits, a location and a satellite ticked)</div>'; return; }
      box.innerHTML = '';
      list.slice(0, 6).forEach(function (p) {
        var d = document.createElement('div');
        d.className = 'metPass';
        var a = new Date(p.aos), now = Date.now();
        d.textContent = (p.aos <= now && p.los > now ? 'NOW ' : '') + a.toISOString().slice(5, 10) + ' ' + a.toISOString().slice(11, 16) + 'Z  ' + p.name + '  max ' + Math.round(p.maxEl) + '°  ' + Math.round((p.los - p.aos) / 60000) + ' min';
        d.addEventListener('mouseenter', function () { showTrack(p.track); });
        d.addEventListener('mouseleave', function () { showTrack(null); });
        box.appendChild(d);
      });
    }).catch(function () {});
  }

  api('GET', '/settings').then(function (s) { settings = s; }).then(fillRadios).then(function () {
    render();
    pollStatus(); pollProducts(); pollGps(); pollPasses();
    setInterval(pollStatus, 2000);
    setInterval(pollProducts, 10000);
    setInterval(pollGps, 5000);
    setInterval(pollPasses, 60000);
    setInterval(fillRadios, 15000);
    var onMap = function () {
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () { pending = false; if (!window.map.getSource('met-track') && shownTrack) showTrack(shownTrack); });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
