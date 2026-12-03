// FIS-B Weather panel + map: receiver on/off and radio, radar overlays,
// METAR dots (flight category), ground stations heard. Settings live
// server-side (modules/fisb/data/).
(function () {
  var API = '/api/modules/fisb';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('fisbPanel')) return;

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
  })($('fisbPanel'));

  var settings = null;
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { $('fisbStatus').textContent = e.message; }); }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('fisbRadio');
      sel.innerHTML = '<option value="">- pick an SDR -</option>' + list.filter(function (r) { return r.connected; }).map(function (r) {
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + '</option>';
      }).join('');
      sel.value = settings ? settings.radioId : '';
    }).catch(function (e) { $('fisbRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }
  function render() {
    if (!settings) return;
    var f = settings;
    $('fisbOn').checked = !!f.enabled;
    $('fisbRadio').value = f.radioId;
    $('fisbRadar').checked = !!f.radar; $('fisbConus').checked = !!f.conus; $('fisbMetars').checked = !!f.metars;
    $('fisbLabels').checked = !!f.labels; $('fisbTowers').checked = !!f.towers;
  }
  $('fisbOn').addEventListener('change', function (e) { put({ enabled: e.target.checked }); });
  $('fisbRadio').addEventListener('change', function (e) { put({ radioId: e.target.value }); });
  $('fisbRadar').addEventListener('change', function (e) { put({ radar: e.target.checked }).then(function () { radarVer = {}; pollRadar(); }); });
  $('fisbConus').addEventListener('change', function (e) { put({ conus: e.target.checked }).then(function () { radarVer = {}; pollRadar(); }); });
  $('fisbMetars').addEventListener('change', function (e) { put({ metars: e.target.checked }).then(drawMetars); });
  $('fisbLabels').addEventListener('change', function (e) { put({ labels: e.target.checked }).then(drawMetars); });
  $('fisbTowers').addEventListener('change', function (e) { put({ towers: e.target.checked }).then(pollTowers); });
  $('fisbViewer').addEventListener('click', function () { window.open('/modules/fisb/viewer.html', '_blank'); });

  function pollStatus() {
    api('GET', '/status').then(function (fb) {
      var fe = $('fisbStatus');
      if (!fb.enabled) { fe.textContent = 'Off'; fe.className = 'fisbStatus'; }
      else if (fb.state === 'running') {
        fe.textContent = (fb.framesPerMin ? fb.framesPerMin + ' frames/min from ' + fb.towers + ' ground station' + (fb.towers === 1 ? '' : 's') : 'Listening - no ground station heard yet') +
          ' - ' + fb.reports + ' reports, radar ' + fb.radarBlocks.regional + ' / ' + fb.radarBlocks.conus + ' blocks';
        fe.className = 'fisbStatus ' + (fb.framesPerMin ? 'ok' : 'wait');
      } else { fe.textContent = fb.msg || fb.state; fe.className = 'fisbStatus ' + (fb.state === 'setup' || fb.state === 'error' ? 'bad' : 'wait'); }
    }).catch(function () { $('fisbStatus').textContent = 'server unreachable'; });
  }

  // ------------------------------------------------------------ map
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  var radarVer = {};
  function pollRadar() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    [[63, 'radar'], [64, 'conus']].forEach(function (pr) {
      var id = 'fisb-radar-' + pr[0], on = settings[pr[1]];
      var drop = function () { if (map.getLayer(id)) map.removeLayer(id); if (map.getSource(id)) map.removeSource(id); radarVer[pr[0]] = null; };
      if (!on) return drop();
      api('GET', '/radar/' + pr[0] + '.json').then(function (d) {
        if (!d.bounds) return drop();
        if (radarVer[pr[0]] === d.version && map.getSource(id)) return;
        radarVer[pr[0]] = d.version;
        var b = d.bounds, coords = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south]];
        var url = API + '/radar/' + pr[0] + '.png?v=' + d.version;
        if (map.getSource(id)) { map.getSource(id).updateImage({ url: url, coordinates: coords }); return; }
        map.addSource(id, { type: 'image', url: url, coordinates: coords });
        // whole-U.S. under regional, both under the METAR dots
        var before = pr[0] === 64 && map.getLayer('fisb-radar-63') ? 'fisb-radar-63' : (map.getLayer('fisb-metar-pt') ? 'fisb-metar-pt' : undefined);
        map.addLayer({ id: id, type: 'raster', source: id, paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 0 } }, before);
      }).catch(function () {});
    });
  }
  var CAT_COLOR = { VFR: '#33cc33', MVFR: '#3399ff', IFR: '#ff3333', LIFR: '#ff33ff' };
  var metars = [], metarHandlers = false;
  function pollMetars() { api('GET', '/metars').then(function (d) { metars = d; drawMetars(); }).catch(function () {}); }
  function drawMetars() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var feats = settings.metars ? metars.map(function (m) {
      return { type: 'Feature', properties: { id: m.location, color: CAT_COLOR[m.category] || '#8fa8bd', label: settings.labels ? m.location : '' }, geometry: { type: 'Point', coordinates: [m.lon, m.lat] } };
    }) : [];
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('fisb-metar')) { map.getSource('fisb-metar').setData(data); return; }
    map.addSource('fisb-metar', { type: 'geojson', data: data });
    map.addLayer({ id: 'fisb-metar-pt', type: 'circle', source: 'fisb-metar', paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 1.5 } });
    map.addLayer({ id: 'fisb-metar-lbl', type: 'symbol', source: 'fisb-metar', layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Regular'], 'text-size': 10, 'text-offset': [0, 1.2], 'text-anchor': 'top' },
      paint: { 'text-color': '#e8f4ff', 'text-halo-color': '#0b1622', 'text-halo-width': 1.5 } });
    if (metarHandlers) return;
    metarHandlers = true;
    map.on('click', 'fisb-metar-pt', function (e) {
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
    map.on('mouseenter', 'fisb-metar-pt', function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'fisb-metar-pt', function () { map.getCanvas().style.cursor = ''; });
  }
  var towers = [];
  function pollTowers() {
    if (!settings || !settings.towers) { towers = []; drawTowers(); return; }
    api('GET', '/towers').then(function (d) { towers = d; drawTowers(); }).catch(function () {});
  }
  function drawTowers() {
    var map = window.map;
    if (!styleReady(map)) return;
    var data = { type: 'FeatureCollection', features: towers.map(function (t) { return { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [t.lon, t.lat] } }; }) };
    if (map.getSource('fisb-towers')) { map.getSource('fisb-towers').setData(data); return; }
    map.addSource('fisb-towers', { type: 'geojson', data: data });
    map.addLayer({ id: 'fisb-towers', type: 'circle', source: 'fisb-towers', paint: { 'circle-radius': 5, 'circle-color': '#ffffff', 'circle-stroke-color': '#0b1622', 'circle-stroke-width': 2 } });
  }

  // ------------------------------------------------------------ start
  api('GET', '/settings').then(function (s) { settings = s; }).then(fillRadios).then(function () {
    render();
    pollStatus();
    setInterval(pollStatus, 2000);
    setInterval(fillRadios, 15000);
    setInterval(pollRadar, 15000);
    setInterval(pollMetars, 20000);
    setInterval(pollTowers, 30000);
    var onMap = function () {
      pollRadar(); pollMetars(); pollTowers();
      // after the map's style is replaced, put the layers back once it has finished
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () {
          pending = false;
          if (!window.map.getSource('fisb-radar-63') && !window.map.getSource('fisb-radar-64')) { radarVer = {}; pollRadar(); }
          if (!window.map.getSource('fisb-metar')) drawMetars();
          if (!window.map.getSource('fisb-towers') && towers.length) drawTowers();
        });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
