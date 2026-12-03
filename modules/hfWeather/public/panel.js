// HF Weather panel + map: receiver controls (radiofax, SITOR-B, NAVTEX, RTTY),
// the chart / text coming in, the newest received, a chart's area on the map.
// Settings live server-side (modules/hfWeather/data/).
(function () {
  var API = '/api/modules/hfWeather';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('hfWeatherPanel')) return;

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

  // hover descriptions: shown at once in a box by the mouse (one box, shared by
  // the panels that use it); titles move to data-tip so the browser's own
  // tooltip doesn't show as well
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
  })($('hfWeatherPanel'));

  var settings = null, radios = [], schedules = {}, stationData = null, editing = null;

  // ------------------------------------------------------------ settings
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { setStatus(e.message, 'bad'); }); }
  function curRadio() { return radios.find(function (x) { return x.id === settings.radioId; }) || null; }

  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      radios = list.filter(function (r) { return r.connected; });   // only radios that can be used right now
      var sel = $('hfwRadio');
      sel.innerHTML = '<option value="">- pick a radio -</option>' + radios.map(function (r) {
        var kind = r.sdr ? 'SDR' : r.type === 'soundcard' ? 'sound card' : 'CAT';
        return '<option value="' + esc(r.id) + '">' + esc(r.name) + ' (' + kind + ')</option>';
      }).join('');
      sel.value = settings ? settings.radioId : '';
    }).catch(function (e) { $('hfwRadio').innerHTML = '<option value="">' + esc(e.message) + '</option>'; });
  }
  function fillAudio() {
    return api('GET', '/audio-devices').then(function (d) {
      var sel = $('hfwAudio');
      sel.innerHTML = '<option value="">- pick the sound card -</option>' + (d.in || []).map(function (x) {
        return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>';   // the name is what the sound card is opened by
      }).join('');
      sel.value = settings ? settings.audioIn : '';
    }).catch(function () {});
  }

  // station / frequency presets for the current mode
  function fillPresets() {
    var sel = $('hfwPreset'), mode = settings.mode, opts = [];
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
    var match = opts.find(function (o) { return +o.v.split('|')[1] === settings.dialHz; });
    sel.value = match ? match.v : '';
  }

  function render() {
    if (!settings) return;
    var h = settings, r = curRadio(), t = r ? r.type : '', sdr = !!(r && r.sdr);
    $('hfwOn').checked = !!h.enabled;
    if (editing !== 'hfwRadio') $('hfwRadio').value = h.radioId;
    if (editing !== 'hfwMode') $('hfwMode').value = h.mode;
    if (editing !== 'hfwDial') $('hfwDial').value = khz(h.dialHz);
    $('hfwAudio').value = h.audioIn;
    $('hfwCat').checked = !!h.catTune;
    $('hfwDirect').value = String(h.directSampling || 0);
    if (editing !== 'hfwConv') $('hfwConv').value = (h.converterHz || 0) / 1e6;
    if (editing !== 'hfwSlant') $('hfwSlant').value = h.slantPpm || 0;
    $('hfwFmt').value = h.lpm + '/' + h.ioc;
    $('hfwRttyBaud').value = String(h.rttyBaud);
    $('hfwRttyShift').value = String(h.rttyShift);
    $('hfwRttyRev').checked = !!h.rttyReverse;
    $('hfwAudioRow').style.display = t && !sdr ? '' : 'none';
    $('hfwCatRow').style.display = t === 'serial' || t === 'digirig' ? '' : 'none';
    $('hfwSdrRow').style.display = sdr ? '' : 'none';
    $('hfwFaxRow').style.display = h.mode === 'wefax' ? '' : 'none';
    $('hfwRttyRow').style.display = h.mode === 'rtty' ? '' : 'none';
    $('hfwText').style.display = h.mode === 'wefax' ? 'none' : '';
    if (editing !== 'hfwPreset') fillPresets();
  }

  function track(id) {
    var el = $(id);
    el.addEventListener('focus', function () { editing = id; });
    el.addEventListener('blur', function () { if (editing === id) editing = null; });
  }
  ['hfwRadio', 'hfwMode', 'hfwDial', 'hfwConv', 'hfwSlant', 'hfwPreset'].forEach(track);
  $('hfwOn').addEventListener('change', function (e) { put({ enabled: e.target.checked }); });
  $('hfwRadio').addEventListener('change', function (e) { editing = null; put({ radioId: e.target.value }); });
  $('hfwAudio').addEventListener('change', function (e) { put({ audioIn: e.target.value }); });
  $('hfwCat').addEventListener('change', function (e) { put({ catTune: e.target.checked }); });
  $('hfwMode').addEventListener('change', function (e) {
    editing = null;
    var mode = e.target.value, patch = { mode: mode };
    // a sensible frequency for the new mode
    if (mode === 'navtex') patch.dialHz = 516300;
    if (mode === 'sitor') patch.dialHz = 8414800;
    if (mode === 'wefax' && schedules.NMC) { patch.dialHz = schedules.NMC.freqs[1].dialHz; patch.station = 'NMC'; }
    put(patch);
  });
  $('hfwPreset').addEventListener('change', function (e) {
    editing = null;
    if (!e.target.value) return;
    var p = e.target.value.split('|');
    var patch = { dialHz: +p[1] };
    if (p[0] && settings.mode === 'wefax') patch.station = p[0];
    put(patch);
  });
  $('hfwDial').addEventListener('change', function (e) {
    editing = null;
    var k = parseFloat(String(e.target.value).replace(',', '.'));
    if (k > 0) put({ dialHz: Math.round(k * 1000) }); else render();
  });
  $('hfwDirect').addEventListener('change', function (e) { put({ directSampling: +e.target.value }); });
  $('hfwConv').addEventListener('change', function (e) { editing = null; put({ converterHz: Math.round((parseFloat(e.target.value) || 0) * 1e6) }); });
  $('hfwSlant').addEventListener('change', function (e) { editing = null; put({ slantPpm: parseFloat(e.target.value) || 0 }); });
  $('hfwFmt').addEventListener('change', function (e) { var p = e.target.value.split('/'); put({ lpm: +p[0], ioc: +p[1] }); });
  $('hfwRttyBaud').addEventListener('change', function (e) { put({ rttyBaud: +e.target.value }); });
  $('hfwRttyShift').addEventListener('change', function (e) { put({ rttyShift: +e.target.value }); });
  $('hfwRttyRev').addEventListener('change', function (e) { put({ rttyReverse: e.target.checked }); });
  $('hfwFaxStart').addEventListener('click', function () { api('POST', '/fax/start').catch(function (e) { setStatus(e.message, 'bad'); }); });
  $('hfwFaxStop').addEventListener('click', function () { api('POST', '/fax/stop').catch(function (e) { setStatus(e.message, 'bad'); }); });
  $('hfwFaxSched').addEventListener('click', function () {
    var st = settings && settings.station && schedules[settings.station] ? settings.station : 'NMC';
    window.open('/modules/hfWeather/schedule.html?station=' + encodeURIComponent(st), 'hfwSchedule', 'width=900,height=800');
  });
  function watchFax() { window.open('/modules/hfWeather/live.html', 'hfwFaxLiveWin', 'width=1300,height=900'); }
  $('hfwFaxWatch').addEventListener('click', watchFax);
  $('hfwFaxLive').addEventListener('click', watchFax);
  $('hfwViewer').addEventListener('click', function () { window.open('/modules/hfWeather/viewer.html', '_blank'); });

  // ------------------------------------------------------------ status
  function setStatus(text, cls) { var el = $('hfwStatus'); el.textContent = text; el.className = 'hfwStatus' + (cls ? ' ' + cls : ''); }
  var liveTick = 0;
  function pollStatus() {
    api('GET', '/status').then(function (h) {
      if (!h.enabled) setStatus('Off', '');
      else if (h.state === 'running') {
        var bits = ['Receiving ' + khz(h.dialHz) + ' kHz' + (h.radio ? ' on ' + h.radio : '')];
        if (h.fax) bits.push(h.fax.msg || 'waiting for a chart (start tone)');
        else if (h.mode === 'rtty') bits.push('tones at ' + h.tones + ' Hz');
        else bits.push(h.sync ? 'in sync' : 'looking for a signal (tones ' + h.tones + ' Hz)');
        setStatus(bits.join(' - '), 'ok');
      } else setStatus(h.msg || h.state, h.state === 'busy' || h.state === 'waiting' || h.state === 'starting' ? 'wait' : 'bad');
      $('hfwMeter').style.width = Math.min(100, h.level) + '%';
      var tx = $('hfwText');
      if (!h.fax) {
        var atBottom = tx.scrollTop + tx.clientHeight >= tx.scrollHeight - 4;
        if (tx.textContent !== h.text) { tx.textContent = h.text; if (atBottom) tx.scrollTop = tx.scrollHeight; }
      }
      // one button at a time: Start while no chart is coming in, Stop while one is
      var receiving = !!(h.fax && h.fax.state !== 'idle');
      $('hfwFaxStart').style.display = receiving ? 'none' : '';
      $('hfwFaxStop').style.display = receiving ? '' : 'none';
      $('hfwFaxWatch').style.display = receiving ? '' : 'none';
      var live = $('hfwFaxLive');
      if (h.fax && h.fax.lines > 2) {
        if (++liveTick % 3 === 0 || live.style.display === 'none') { live.src = API + '/fax/live.png?t=' + Date.now(); live.style.display = 'block'; }
      } else live.style.display = 'none';
    }).catch(function () { setStatus('server unreachable', 'bad'); });
  }

  // ------------------------------------------------------------ received
  var lastKey = null;
  function pollProducts() {
    api('GET', '/products').then(function (p) {
      var items = p.images.map(function (im) { return { t: im.ended, im: im }; })
        .concat(p.bulletins.map(function (b) { return { t: b.ended, b: b }; }))
        .sort(function (a, b) { return b.t - a.t; }).slice(0, 5);
      var key = items.map(function (x) { return (x.im || x.b).id; }).join(',');
      if (key === lastKey) return;
      lastKey = key;
      var box = $('hfwRecent');
      if (!items.length) { box.innerHTML = '<div class="hfwNone">No charts or text yet</div>'; return; }
      box.innerHTML = '';
      items.forEach(function (x) {
        var row = document.createElement('div');
        row.className = 'hfwItem';
        if (x.im) {
          row.innerHTML = '<img src="' + API + '/images/' + x.im.id + '/thumb.png" alt=""><div><div>' + esc(x.im.title) + '</div><div class="hfwSub">' +
            esc((x.im.station ? x.im.station + ' - ' : '') + ago(x.im.ended)) + '</div></div>';
          row.addEventListener('click', function () { window.open('/modules/hfWeather/viewer.html#img=' + x.im.id, '_blank'); });
          row.addEventListener('mouseenter', function () { showArea(x.im.area); });
          row.addEventListener('mouseleave', function () { showArea(null); });
        } else {
          row.innerHTML = '<div><div>' + esc(x.b.title || x.b.kind) + '</div><div class="hfwSub">' + esc(x.b.preview.slice(0, 70)) + ' - ' + ago(x.b.ended) + '</div></div>';
          row.addEventListener('click', function () { window.open('/modules/hfWeather/viewer.html#txt=' + x.b.id, '_blank'); });
        }
        box.appendChild(row);
      });
    }).catch(function () {});
  }

  // ------------------------------------------------------------ map: a chart's area (from its schedule)
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  var shownArea = null;
  function showArea(a) {
    shownArea = a || null;
    var map = window.map;
    if (!styleReady(map)) return;
    var feats = a ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[a.west, a.south], [a.east, a.south], [a.east, a.north], [a.west, a.north], [a.west, a.south]] } }] : [];
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('hfw-area')) { map.getSource('hfw-area').setData(data); return; }
    map.addSource('hfw-area', { type: 'geojson', data: data });
    map.addLayer({ id: 'hfw-area', type: 'line', source: 'hfw-area', paint: { 'line-color': '#ffcc33', 'line-width': 2, 'line-dasharray': [3, 2] } });
  }

  // ------------------------------------------------------------ start
  Promise.all([
    api('GET', '/settings').then(function (s) { settings = s; }),
    api('GET', '/fax/schedules').then(function (s) { schedules = s; }).catch(function () {}),
    api('GET', '/stations').then(function (s) { stationData = s; }).catch(function () {})
  ]).then(function () { return Promise.all([fillRadios(), fillAudio()]); }).then(function () {
    render();
    pollStatus(); pollProducts();
    setInterval(pollStatus, 1000);
    setInterval(pollProducts, 5000);
    setInterval(fillRadios, 15000);
    var onMap = function () {
      var pending = false;
      window.map.on('styledata', function () {
        if (pending) return;
        pending = true;
        window.map.once('idle', function () { pending = false; if (!window.map.getSource('hfw-area') && shownArea) showArea(shownArea); });
      });
    };
    if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
  });
})();
