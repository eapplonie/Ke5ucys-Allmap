// Weather panel + map: APRS weather stations (from the APRS module) as dots
// with temperature / wind, click for every reading. Settings live
// server-side (modules/weather/data/).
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
  })($('weatherPanel'));

  var settings = null, aprs = [], aprsHandlers = false, aprsOn = false;
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function () {}); }
  function render() {
    if (!settings) return;
    $('wxAprsShow').checked = !!settings.show;
    $('wxAprsLabels').checked = !!settings.labels;
    $('wxAprsAge').value = String(settings.maxAgeMin);
  }
  $('wxAprsShow').addEventListener('change', function (e) { put({ show: e.target.checked }).then(drawAprs); });
  $('wxAprsLabels').addEventListener('change', function (e) { put({ labels: e.target.checked }).then(drawAprs); });
  $('wxAprsAge').addEventListener('change', function (e) { put({ maxAgeMin: +e.target.value }).then(pollAprs); });

  // the APRS settings only show while the APRS module is running
  function pollModules() {
    fetch('/api/modules').then(function (r) { return r.json(); }).then(function (list) {
      var m = list.find(function (x) { return x.id === 'aprs'; });
      var was = aprsOn;
      aprsOn = !!(m && m.running);
      $('wxAprsBody').style.display = aprsOn ? '' : 'none';
      if (!aprsOn) { $('wxAprsStatus').textContent = 'APRS weather stations show here while the APRS module is running.'; }
      if (was !== aprsOn) { if (aprsOn) pollAprs(); else { aprs = []; drawAprs(); } }
    }).catch(function () {});
  }
  function pollAprs() {
    if (!aprsOn) { aprs = []; drawAprs(); return; }
    api('GET', '/aprs').then(function (d) {
      aprs = d.stations || [];
      $('wxAprsStatus').textContent = d.error ? d.error : aprs.length + ' weather station' + (aprs.length === 1 ? '' : 's') + ' heard';
      drawAprs();
    }).catch(function () {});
  }
  function wxLabel(w) {
    var parts = [];
    if (typeof w.tempF === 'number') parts.push(Math.round(w.tempF) + '°F');
    if (typeof w.windMph === 'number') parts.push((w.windDir != null ? compass(w.windDir) + ' ' : '') + w.windMph + (w.gustMph ? 'G' + w.gustMph : '') + ' mph');
    return parts.join(' ');
  }
  function compass(d) { return ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'][Math.round(d / 22.5) % 16]; }
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  function drawAprs() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var feats = settings.show ? aprs.map(function (s) {
      return { type: 'Feature', properties: { id: s.id, label: settings.labels ? wxLabel(s.weather) : '' }, geometry: { type: 'Point', coordinates: [s.lon, s.lat] } };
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

  api('GET', '/settings').then(function (s) { settings = s; render(); }).then(function () {
    pollModules();
    setInterval(pollModules, 5000);
    setInterval(pollAprs, 15000);
    var onMap = function () {
      drawAprs();
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () { pending = false; if (!window.map.getSource('wx-aprs')) drawAprs(); });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
