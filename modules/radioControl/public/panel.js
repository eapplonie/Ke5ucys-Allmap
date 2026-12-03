(function () {
  if (window.map) start();
  else window.addEventListener('allmap:mapReady', start);

  function start() {
    var API = '/api/modules/radioControl';
    // Which decoder settings apply depends on the OS (Windows dump1090 / Pi readsb).
    var platformLinux = false;
    fetch('/api/platform').then(function (r) { return r.json(); }).then(function (p) { platformLinux = !!p.linux; }).catch(function () {});
    // Windows dump1090 defaults (what ADS-B uses when a setting is left on Default).
    var ADSB_DEFAULTS = { phaseEnhance: true, dcFilter: true };
    var INPUT_CSS = 'background:var(--bg); color:var(--text); border:1px solid var(--border); font-size:11px; padding:3px; box-sizing:border-box;';
    // GPS is its own optional module - only offered as a location source when it's loaded.
    var gpsLoaded = false;
    fetch('/api/modules').then(function (r) { return r.json(); }).then(function (l) { gpsLoaded = l.some(function (m) { return m.id === 'gps'; }); }).catch(function () {});

    var listEl = document.getElementById('radioControlList');
    var addBtn = document.getElementById('radioControlAddBtn');
    var form = document.getElementById('radioControlAddForm');
    var typeSelect = document.getElementById('radioControlTypeSelect');
    var rtlSdrFields = document.getElementById('radioControlRtlSdrFields');
    var serialFields = document.getElementById('radioControlSerialFields');
    var deviceSelect = document.getElementById('radioControlDeviceSelect');
    // RTL-SDR gain: a slider over the tuner's real gain steps (R820T/R860, what
    // rtl_tcp offers), with the exact number beside it. 0 = Auto (rtl_tcp -g 0).
    var RTL_GAINS = [0, 0.9, 1.4, 2.7, 3.7, 7.7, 8.7, 12.5, 14.4, 15.7, 16.6, 19.7, 20.7, 22.9, 25.4, 28.0, 29.7, 32.8, 33.8, 36.4, 37.2, 38.6, 40.2, 42.1, 43.4, 43.9, 44.5, 48.0, 49.6];
    function makeGainSlider(initial) {
      var wrap = document.createElement('span');
      wrap.style.cssText = 'display:flex; align-items:center; gap:6px; width:100%;';
      var range = document.createElement('input');
      range.type = 'range'; range.min = 0; range.max = RTL_GAINS.length - 1; range.step = 1;
      range.style.cssText = 'flex:1; min-width:0;';
      var num = document.createElement('span');
      num.style.cssText = 'width:52px; text-align:right; color:#cde; font-size:11px;';
      var best = 0;
      RTL_GAINS.forEach(function (g, i) { if (Math.abs(g - (initial || 0)) < Math.abs(RTL_GAINS[best] - (initial || 0))) best = i; });
      range.value = best;
      function show() { var g = RTL_GAINS[range.value]; num.textContent = g === 0 ? 'Auto' : g.toFixed(1) + ' dB'; }
      range.addEventListener('input', show); show();
      wrap.appendChild(range); wrap.appendChild(num);
      return { el: wrap, value: function () { return RTL_GAINS[range.value]; } };
    }
    var gainSlider = makeGainSlider(0);
    document.getElementById('radioControlGainWrap').appendChild(gainSlider.el);
    var comSelect = document.getElementById('radioControlComSelect');
    var baudSelect = document.getElementById('radioControlBaudSelect');
    var pttSelect = document.getElementById('radioControlPttSelect');
    var profileSelect = document.getElementById('radioControlProfileSelect');
    var catProfiles = [];
    var digirigFields = document.getElementById('radioControlDigirigFields');
    var digirigComSelect = document.getElementById('radioControlDigirigComSelect');
    var digirigBaudSelect = document.getElementById('radioControlDigirigBaudSelect');
    var digirigPttSelect = document.getElementById('radioControlDigirigPttSelect');
    var digirigProfileSelect = document.getElementById('radioControlDigirigProfileSelect');
    var soundcardFields = document.getElementById('radioControlSoundcardFields');
    var nameInput = document.getElementById('radioControlNameInput');
    var errorEl = document.getElementById('radioControlAddError');
    var connectBtn = document.getElementById('radioControlConnectBtn');
    var cancelBtn = document.getElementById('radioControlCancelBtn');
    var editingOpenForId = null; // pauses the 5s auto-refresh while an edit form is open, so it doesn't get wiped out from under you

    // Inline edit form for an already-saved radio - name/PTT/CAT profile
    // apply live; port/baud/device/gain changes reconnect with the new
    // settings if the radio is currently connected. Toggled per-row rather
    // than reusing the Add form, since editing needs different fields
    // (no "pick a port from a dropdown" - you're changing an existing one).
    function toggleEditForm(radio, row) {
      var existing = row.nextSibling;
      if (existing && existing.__isEditForm) {
        existing.remove();
        editingOpenForId = null;
        return;
      }
      // close any other open edit form first
      Array.prototype.forEach.call(listEl.querySelectorAll('[data-edit-form]'), function (el) { el.remove(); });

      var form = document.createElement('div');
      form.__isEditForm = true;
      form.setAttribute('data-edit-form', '1');
      form.style.cssText = 'padding:6px; margin:2px 0 6px; background:#101c28; border:1px solid var(--border); border-radius:3px; display:flex; flex-direction:column; gap:5px;';
      editingOpenForId = radio.id;

      function field(labelText, el, tip) {
        var row2 = document.createElement('label');
        row2.style.cssText = 'display:flex; justify-content:space-between; align-items:center; font-size:11px;';
        if (tip) { row2.title = tip; row2.className = 'tip'; }
        var span = document.createElement('span');
        span.textContent = labelText;
        if (el.type === 'checkbox') el.style.cssText = 'margin:0;';
        else if (el.tagName === 'INPUT' || el.tagName === 'SELECT') el.style.cssText = 'width:60%; ' + INPUT_CSS;
        row2.appendChild(span);
        row2.appendChild(el);
        form.appendChild(row2);
        return el;
      }

      var nameInputEdit = document.createElement('input');
      nameInputEdit.type = 'text';
      nameInputEdit.value = radio.name;
      field('Name', nameInputEdit, "The name this radio goes by everywhere in Ke5ucy's Allmap - the radio lists in other modules (ADS-B, APRS, JS8, FT8) pick it by this name.");

      var body = { name: null }; // filled from inputs on Save
      var pttSelectEdit, profileSelectEdit, baudSelectEdit, gainSelectEdit, ppmEdit, biasTEdit, adsbEdit = {};

      if (radio.type === 'serial' || radio.type === 'digirig') {
        pttSelectEdit = document.createElement('select');
        ['vox', 'rts', 'dtr', 'cat'].forEach(function (v) {
          var opt = document.createElement('option');
          opt.value = v;
          opt.textContent = v.toUpperCase();
          if (v === (radio.pttMethod || 'vox')) opt.selected = true;
          pttSelectEdit.appendChild(opt);
        });
        field('PTT method', pttSelectEdit, "How Ke5ucy's Allmap keys this radio to transmit. VOX: the radio keys itself when it hears audio. RTS / DTR: a serial control line keys it (the DigiRig uses RTS). CAT: a transmit command sent over the CAT connection.");

        profileSelectEdit = document.createElement('select');
        var noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'Custom / unlisted';
        profileSelectEdit.appendChild(noneOpt);
        catProfiles.forEach(function (p) {
          var opt = document.createElement('option');
          opt.value = p.id;
          opt.textContent = p.name || p.id;
          if (p.id === radio.catProfile) opt.selected = true;
          profileSelectEdit.appendChild(opt);
        });
        field('Radio model', profileSelectEdit, "The radio's CAT profile (from the catProfiles folder): which commands Ke5ucy's Allmap uses to read and set frequency, mode and the radio's settings. Custom / unlisted = no profile.");

        baudSelectEdit = document.createElement('select');
        [4800, 9600, 19200, 38400, 57600, 115200].forEach(function (b) {
          var opt = document.createElement('option');
          opt.value = b;
          opt.textContent = b;
          if (b === radio.baudRate) opt.selected = true;
          baudSelectEdit.appendChild(opt);
        });
        field('Baud rate', baudSelectEdit, "Serial speed of the CAT connection. Must match the CAT baud rate set in the radio's own menu.");
      } else if (radio.type === 'rtl-sdr') {
        gainSelectEdit = makeGainSlider(radio.gain);
        field('Gain', gainSelectEdit.el, "Tuner gain in dB. All the way left = Auto (the tuner picks). For ADS-B a fixed high gain usually hears more planes than Auto; too much lets nearby strong planes drown out far ones. Saving reconnects the radio.");
        gainSelectEdit.el.style.cssText = 'display:flex; align-items:center; gap:6px; width:60%;';

        ppmEdit = document.createElement('input');
        ppmEdit.type = 'number'; ppmEdit.step = '1'; ppmEdit.min = '-200'; ppmEdit.max = '200';
        ppmEdit.value = radio.ppm || 0;
        field('PPM correction', ppmEdit, "Corrects this dongle's crystal frequency error, in parts per million (0 = none). Matters for narrow signals; ADS-B is wide enough that a few ppm of drift costs nothing. Saving reconnects the radio.");

        biasTEdit = document.createElement('input');
        biasTEdit.type = 'checkbox';
        biasTEdit.checked = radio.biasT === true;
        biasTEdit.addEventListener('change', function () {
          if (!biasTEdit.checked) return;
          var ok = window.confirm('Turn on Bias-T power for "' + radio.name + '"?\n\n' +
            'WARNING: this puts about 4.5 V DC on the antenna connector to power an LNA or filter.\n' +
            '- Only RTL-SDR dongles with a bias-T (e.g. RTL-SDR Blog V3/V4) support it.\n' +
            '- Anything on the cable that shorts DC (many antennas, splitters, some filters) can be damaged, or can damage the dongle.\n' +
            '- Only turn it on if what is connected is made to be powered this way.\n\nTurn it on?');
          if (!ok) biasTEdit.checked = false;
        });
        field('Bias-T power', biasTEdit, "Sends about 4.5 V DC up the antenna cable to power an LNA or filter. Only dongles with a bias-T have it (e.g. RTL-SDR Blog V3/V4). Anything on the cable that shorts DC can be damaged or damage the dongle - you are asked to confirm. Saving reconnects the radio.");

        // ADS-B decoder settings - used when ADS-B decodes 1090 MHz from this radio.
        var a = radio.adsb || {};
        var hdr = document.createElement('div');
        hdr.textContent = 'ADS-B decoder (when ADS-B uses this radio for 1090)';
        hdr.style.cssText = 'color:var(--dim); font-size:10px; margin-top:4px; border-top:1px solid var(--border); padding-top:4px;';
        form.appendChild(hdr);
        function triSelect(cur, defLabel) {
          var sel = document.createElement('select');
          [['', 'Default (' + defLabel + ')'], ['on', 'On'], ['off', 'Off']].forEach(function (o) {
            var opt = document.createElement('option'); opt.value = o[0]; opt.textContent = o[1];
            if ((cur === true && o[0] === 'on') || (cur === false && o[0] === 'off') || ((cur !== true && cur !== false) && o[0] === '')) opt.selected = true;
            sel.appendChild(opt);
          });
          return sel;
        }
        // Receiver location: none, set by hand / picked on the map, or the GPS module's position.
        var curSrc = a.locSource || (typeof a.lat === 'number' ? 'manual' : 'none');
        adsbEdit.locSource = document.createElement('select');
        [['none', 'None'], ['manual', 'Set it (type or pick on map)'], ['gps', 'GPS module']].forEach(function (o) {
          var opt = document.createElement('option'); opt.value = o[0]; opt.textContent = o[1];
          if (o[0] === 'gps' && !gpsLoaded) { opt.disabled = true; opt.textContent = 'GPS module (not loaded)'; }
          if (o[0] === curSrc) opt.selected = true;
          adsbEdit.locSource.appendChild(opt);
        });
        field('Receiver location', adsbEdit.locSource, "Where the antenna is. Lets the ADS-B decoder place a plane from one position message instead of waiting for a pair, so planes show up sooner. None: the decoder works without it. Set it: type it or pick it on the map. GPS module: the GPS module's fix (only when that module is loaded).");

        var locRow = document.createElement('div');
        locRow.style.cssText = 'display:flex; gap:4px; justify-content:flex-end;';
        adsbEdit.lat = document.createElement('input'); adsbEdit.lat.type = 'number'; adsbEdit.lat.step = 'any'; adsbEdit.lat.placeholder = 'latitude';
        adsbEdit.lon = document.createElement('input'); adsbEdit.lon.type = 'number'; adsbEdit.lon.step = 'any'; adsbEdit.lon.placeholder = 'longitude';
        adsbEdit.lat.style.cssText = adsbEdit.lon.style.cssText = 'width:30%; min-width:0; ' + INPUT_CSS;
        if (typeof a.lat === 'number') adsbEdit.lat.value = a.lat;
        if (typeof a.lon === 'number') adsbEdit.lon.value = a.lon;
        var pickBtn = document.createElement('button');
        pickBtn.textContent = 'Pick on map';
        pickBtn.style.cssText = 'background:var(--bg); color:#66ccff; border:1px solid var(--border); padding:2px 6px; cursor:pointer; border-radius:3px; font-size:10px; white-space:nowrap;';
        var picking = false;
        function onPick(e) {
          adsbEdit.lat.value = e.lngLat.lat.toFixed(5);
          adsbEdit.lon.value = e.lngLat.lng.toFixed(5);
          stopPick();
        }
        function stopPick() { picking = false; pickBtn.textContent = 'Pick on map'; window.map.getCanvas().style.cursor = ''; window.map.off('click', onPick); }
        pickBtn.addEventListener('click', function (ev) {
          ev.preventDefault();
          if (picking) { stopPick(); return; }
          picking = true; pickBtn.textContent = 'Click the map... (cancel)';
          window.map.getCanvas().style.cursor = 'crosshair';
          window.map.on('click', onPick);
        });
        locRow.appendChild(adsbEdit.lat); locRow.appendChild(adsbEdit.lon); locRow.appendChild(pickBtn);
        form.appendChild(locRow);

        var gpsNote = document.createElement('div');
        gpsNote.style.cssText = 'color:var(--dim); font-size:10px; text-align:right;';
        form.appendChild(gpsNote);
        function showLocFields() {
          var src = adsbEdit.locSource.value;
          locRow.style.display = src === 'manual' ? 'flex' : 'none';
          if (src !== 'manual' && picking) stopPick();
          gpsNote.style.display = src === 'gps' ? '' : 'none';
          if (src === 'gps') {
            gpsNote.textContent = 'GPS: checking...';
            fetch('/api/modules/gps/status').then(function (r) { return r.json(); }).then(function (g) {
              if (g.error) gpsNote.textContent = 'GPS module is stopped - the decoder runs without a location until it is started and has a fix.';
              else if (g.hasFix && typeof g.lat === 'number') gpsNote.textContent = 'GPS fix: ' + g.lat.toFixed(4) + ', ' + g.lon.toFixed(4) + ' (used when the decoder starts; a move of more than about 1 km restarts it)';
              else gpsNote.textContent = 'GPS has no fix yet - the decoder runs without a location until it does.';
            }).catch(function () { gpsNote.textContent = 'GPS module not reachable.'; });
          }
        }
        adsbEdit.locSource.addEventListener('change', showLocFields);
        showLocFields();
        form.__cleanup = function () { if (picking) stopPick(); };
        if (platformLinux) {
          adsbEdit.digitalAgc = triSelect(a.digitalAgc, 'off');
          field('Digital AGC', adsbEdit.digitalAgc, "The RTL2832 chip's own digital gain control - separate from the tuner gain above. Default off. In the Pi test, on gave a few more planes but less range (141 vs 177 km).");
          adsbEdit.preamble = document.createElement('input');
          adsbEdit.preamble.type = 'number'; adsbEdit.preamble.min = '40'; adsbEdit.preamble.max = '400'; adsbEdit.preamble.step = '1';
          adsbEdit.preamble.placeholder = 'default';
          if (a.preamble) adsbEdit.preamble.value = a.preamble;
          field('Preamble threshold', adsbEdit.preamble, "Every ADS-B message starts with the same pulse pattern (the preamble). readsb only tries to decode a spot that matches it at least this well. Lower = tries weaker signals: more far-away planes, more CPU. Higher = less CPU, drops weak ones. 40-400; empty = 42 on a Pi 4/5, 58 on smaller Pis.");
        } else {
          adsbEdit.phaseEnhance = triSelect(a.phaseEnhance, ADSB_DEFAULTS.phaseEnhance ? 'on' : 'off');
          field('Phase enhance', adsbEdit.phaseEnhance, "dump1090 corrects messages whose pulses land between two samples, so more of them decode. Default on - it about doubled the planes in testing.");
          adsbEdit.dcFilter = triSelect(a.dcFilter, ADSB_DEFAULTS.dcFilter ? 'on' : 'off');
          field('DC filter', adsbEdit.dcFilter, "Removes the dongle's DC offset from the samples before decoding. Keep it on - with it off the bundled dump1090 decodes nothing over rtl_tcp.");
        }
      }

      var errEl = document.createElement('div');
      errEl.style.cssText = 'color:#ff9a9a; font-size:10px; display:none;';
      form.appendChild(errEl);

      var btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex; gap:6px;';
      var saveBtn = document.createElement('button');
      saveBtn.textContent = 'Save';
      saveBtn.style.cssText = 'flex:1; background:var(--bg); color:#6effb0; border:1px solid var(--border); padding:4px; cursor:pointer; border-radius:3px; font-size:11px;';
      var cancelEditBtn = document.createElement('button');
      cancelEditBtn.textContent = 'Cancel';
      cancelEditBtn.style.cssText = 'flex:1; background:var(--bg); color:var(--dim); border:1px solid var(--border); padding:4px; cursor:pointer; border-radius:3px; font-size:11px;';
      cancelEditBtn.addEventListener('click', function () { if (form.__cleanup) form.__cleanup(); form.remove(); editingOpenForId = null; });

      saveBtn.addEventListener('click', function () {
        var payload = { name: nameInputEdit.value.trim() };
        if (pttSelectEdit) payload.pttMethod = pttSelectEdit.value;
        if (profileSelectEdit) payload.catProfile = profileSelectEdit.value || null;
        if (baudSelectEdit) payload.baudRate = parseInt(baudSelectEdit.value, 10);
        if (gainSelectEdit) payload.gain = gainSelectEdit.value();
        if (ppmEdit) payload.ppm = parseInt(ppmEdit.value, 10) || 0;
        if (biasTEdit) payload.biasT = biasTEdit.checked;
        if (adsbEdit.locSource) {
          var tri = function (sel) { return !sel ? null : sel.value === 'on' ? true : sel.value === 'off' ? false : null; };
          var src = adsbEdit.locSource.value;
          var la = adsbEdit.lat.value.trim(), lo = adsbEdit.lon.value.trim();
          if (src === 'manual' && (la === '' || lo === '' || isNaN(parseFloat(la)) || isNaN(parseFloat(lo)))) {
            errEl.textContent = 'Enter the receiver latitude and longitude, or pick it on the map.'; errEl.style.display = 'block'; return;
          }
          if (form.__cleanup) form.__cleanup();
          payload.adsb = {
            locSource: src,
            lat: src === 'manual' ? parseFloat(la) : null, lon: src === 'manual' ? parseFloat(lo) : null,
            digitalAgc: tri(adsbEdit.digitalAgc), phaseEnhance: tri(adsbEdit.phaseEnhance), dcFilter: tri(adsbEdit.dcFilter),
            preamble: adsbEdit.preamble && adsbEdit.preamble.value.trim() !== '' ? parseInt(adsbEdit.preamble.value, 10) : null
          };
        }

        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
        errEl.style.display = 'none';
        fetch(API + '/radios/' + radio.id, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
          .then(function (result) {
            if (!result.ok) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save';
              errEl.textContent = result.body.error || 'Failed to save.';
              errEl.style.display = 'block';
              return;
            }
            form.remove();
            editingOpenForId = null;
            refreshList();
          }).catch(function () {
            saveBtn.disabled = false;
            saveBtn.textContent = 'Save';
            errEl.textContent = 'Request error.';
            errEl.style.display = 'block';
          });
      });

      btnRow.appendChild(saveBtn);
      btnRow.appendChild(cancelEditBtn);
      form.appendChild(btnRow);

      row.parentNode.insertBefore(form, row.nextSibling);
    }

    function refreshList() {
      fetch(API + '/radios').then(function (r) { return r.json(); }).then(function (radios) {
        if (radios.length === 0) {
          listEl.innerHTML = '<div style="color:var(--dim);">No radios connected yet.</div>';
          return;
        }
        listEl.innerHTML = '';
        radios.forEach(function (radio) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:4px 0; border-bottom:1px solid #1a2a38;';
          var label = document.createElement('span');
          var detail;
          if (radio.type === 'serial' || radio.type === 'digirig') {
            detail = radio.comPath + ' @ ' + radio.baudRate + ', PTT: ' + (radio.pttMethod || 'vox').toUpperCase();
            if (radio.catProfile) detail += ' (' + radio.catProfile + ')';
          } else if (radio.type === 'soundcard') {
            detail = 'VOX only, no port';
          } else {
            detail = 'device ' + radio.deviceIndex;
          }
          label.textContent = radio.name + ' (' + detail + (radio.port ? ', port ' + radio.port : '') + ')' + (radio.notResponding ? ' - not responding (unplugged?), retrying every 10 s' : radio.connected === false ? ' - disconnected' : '');
          if (radio.connected === false) label.style.color = 'var(--dim)';

          if ((radio.type === 'serial' || radio.type === 'digirig') && radio.catProfile && radio.connected !== false) {
            row.style.cursor = 'context-menu';
            row.addEventListener('contextmenu', function (e) {
              e.preventDefault();
              showRadioContextMenu(e.pageX, e.pageY, radio);
            });
          }

          var btnGroup = document.createElement('span');
          btnGroup.style.cssText = 'display:flex; gap:4px;';

          // Disconnect/Connect just releases or re-establishes the live
          // connection - the radio stays in the list either way, as a saved
          // config, so it never has to be re-added from scratch. Delete is
          // the only button that actually forgets it.
          if (radio.type !== 'soundcard') {
            var toggleBtn = document.createElement('button');
            var isConnected = radio.connected !== false;
            toggleBtn.textContent = isConnected ? 'Disconnect' : 'Connect';
            toggleBtn.style.cssText = 'background:var(--bg); color:' + (isConnected ? '#ff9a9a' : '#6effb0') + '; border:1px solid var(--border); padding:3px 8px; cursor:pointer; border-radius:3px; font-size:11px;';
            toggleBtn.addEventListener('click', function () {
              var action = isConnected ? 'disconnect' : 'reconnect';
              toggleBtn.disabled = true;
              if (action === 'disconnect') {
                // Releasing a connection is near-instant server-side, so
                // flip the button right away instead of waiting on the
                // round-trip - matches the rest of this panel's instant
                // toggles. Reconnect genuinely takes a moment (opening a
                // real device/port), so that direction shows "Connecting..."
                // rather than lying about already being done.
                toggleBtn.textContent = 'Connect';
                toggleBtn.style.color = '#6effb0';
                label.style.color = 'var(--dim)';
              } else {
                toggleBtn.textContent = 'Connecting...';
              }
              fetch(API + '/radios/' + radio.id + '/' + action, { method: 'POST' })
                .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
                .then(function (result) {
                  toggleBtn.disabled = false;
                  if (!result.ok) { alert(result.body.error || ('Failed to ' + action + '.')); refreshList(); return; }
                  refreshList();
                }).catch(function () { toggleBtn.disabled = false; refreshList(); });
            });
            btnGroup.appendChild(toggleBtn);
          }

          var editBtn = document.createElement('button');
          editBtn.textContent = 'Edit';
          editBtn.style.cssText = 'background:var(--bg); color:#66ccff; border:1px solid var(--border); padding:3px 8px; cursor:pointer; border-radius:3px; font-size:11px;';
          editBtn.addEventListener('click', function () { toggleEditForm(radio, row); });
          btnGroup.appendChild(editBtn);

          var deleteBtn = document.createElement('button');
          deleteBtn.textContent = 'Delete';
          deleteBtn.style.cssText = 'background:var(--bg); color:#ff5050; border:1px solid var(--border); padding:3px 8px; cursor:pointer; border-radius:3px; font-size:11px;';
          deleteBtn.addEventListener('click', function () {
            if (!confirm('Delete "' + radio.name + '" entirely? This forgets its saved config too, not just disconnects it.')) return;
            row.style.opacity = '0.3'; // instant feedback, don't wait on the round-trip to show something happened
            row.style.pointerEvents = 'none';
            fetch(API + '/radios/' + radio.id, { method: 'DELETE' }).then(refreshList).catch(refreshList);
          });
          btnGroup.appendChild(deleteBtn);

          row.appendChild(label);
          row.appendChild(btnGroup);
          listEl.appendChild(row);
        });
      }).catch(function () {});
    }

    function populateComSelect(selectEl) {
      selectEl.innerHTML = '<option value="">loading...</option>';
      fetch(API + '/devices?type=serial').then(function (r) { return r.json(); }).then(function (devices) {
        if (devices.length === 0) {
          selectEl.innerHTML = '<option value="">No serial ports found</option>';
          return;
        }
        selectEl.innerHTML = '';
        devices.forEach(function (d) {
          var opt = document.createElement('option');
          opt.value = d.path;
          var label = d.path + ': ' + (d.friendlyName || d.manufacturer || 'unknown device');
          if (d.serial) label += ' (SN: ' + d.serial + ')';
          opt.textContent = label;
          selectEl.appendChild(opt);
        });
      }).catch(function () {});
    }

    // Both the Serial/CAT and DigiRig forms pick a radio model from the same
    // catProfiles/ folder - a radio reached through a DigiRig gets exactly the
    // same profile, and therefore the same virtual radio, as on its own cable.
    function loadCatProfiles() {
      profileSelect.innerHTML = '<option value="">Custom / unlisted</option>';
      digirigProfileSelect.innerHTML = '<option value="">None / unlisted</option>';
      fetch(API + '/catProfiles').then(function (r) { return r.json(); }).then(function (profiles) {
        catProfiles = profiles;
        profiles.forEach(function (p) {
          [profileSelect, digirigProfileSelect].forEach(function (sel) {
            var opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name || p.id;
            sel.appendChild(opt);
          });
        });
      }).catch(function () {});
    }

    // DigiRig: the profile sets the radio's CAT baud; PTT stays as picked
    // (the DigiRig's own RTS switch by default - CAT also works).
    digirigProfileSelect.addEventListener('change', function () {
      var p = catProfiles.find(function (x) { return x.id === digirigProfileSelect.value; });
      if (p && p.baudRate) digirigBaudSelect.value = String(p.baudRate);
    });

    profileSelect.addEventListener('change', function () {
      var p = catProfiles.find(function (x) { return x.id === profileSelect.value; });
      if (!p) return;
      if (p.baudRate) baudSelect.value = String(p.baudRate);
      if (p.pttMethod) pttSelect.value = p.pttMethod;
    });

    function loadDevicesForType() {
      var type = typeSelect.value;
      rtlSdrFields.style.display = type === 'rtl-sdr' ? 'block' : 'none';
      serialFields.style.display = type === 'serial' ? 'block' : 'none';
      digirigFields.style.display = type === 'digirig' ? 'block' : 'none';
      soundcardFields.style.display = type === 'soundcard' ? 'block' : 'none';

      if (type === 'serial') {
        populateComSelect(comSelect);
        loadCatProfiles();
      } else if (type === 'digirig') {
        populateComSelect(digirigComSelect);
        loadCatProfiles();
      } else if (type === 'rtl-sdr') {
        deviceSelect.innerHTML = '<option value="">loading...</option>';
        fetch(API + '/devices?type=rtl-sdr').then(function (r) { return r.json(); }).then(function (devices) {
          if (devices.length === 0) {
            deviceSelect.innerHTML = '<option value="">No RTL-SDR devices found</option>';
            return;
          }
          deviceSelect.innerHTML = '';
          devices.forEach(function (d) {
            var opt = document.createElement('option');
            opt.value = d.index;
            opt.textContent = 'Device ' + d.index + ': ' + d.manufacturer + ' ' + d.product + (d.serial ? ' (SN: ' + d.serial + ')' : '');
            deviceSelect.appendChild(opt);
          });
        }).catch(function () {});
      }
      // soundcard: nothing to load, no device picker
    }

    function openForm() {
      form.style.display = 'block';
      addBtn.style.display = 'none';
      errorEl.style.display = 'none';
      nameInput.value = '';
      typeSelect.value = 'rtl-sdr';
      loadDevicesForType();
    }

    function closeForm() {
      form.style.display = 'none';
      addBtn.style.display = '';
    }

    addBtn.addEventListener('click', openForm);
    cancelBtn.addEventListener('click', closeForm);
    typeSelect.addEventListener('change', loadDevicesForType);

    connectBtn.addEventListener('click', function () {
      var name = nameInput.value.trim();
      if (!name) {
        errorEl.textContent = 'Name it before connecting.';
        errorEl.style.display = 'block';
        return;
      }
      var type = typeSelect.value;
      var body = { name: name, type: type };

      if (type === 'serial') {
        if (!comSelect.value) {
          errorEl.textContent = 'Pick a port first.';
          errorEl.style.display = 'block';
          return;
        }
        body.comPath = comSelect.value;
        body.baudRate = parseInt(baudSelect.value, 10);
        body.pttMethod = pttSelect.value;
        body.catProfile = profileSelect.value || null;
      } else if (type === 'digirig') {
        if (!digirigComSelect.value) {
          errorEl.textContent = 'Pick a port first.';
          errorEl.style.display = 'block';
          return;
        }
        body.comPath = digirigComSelect.value;
        body.baudRate = parseInt(digirigBaudSelect.value, 10);
        body.pttMethod = digirigPttSelect.value;
        body.catProfile = digirigProfileSelect.value || null;
      } else if (type === 'soundcard') {
        // nothing else needed - name + type is the whole payload
      } else {
        var deviceIndex = parseInt(deviceSelect.value, 10);
        if (isNaN(deviceIndex)) {
          errorEl.textContent = 'Pick a device first.';
          errorEl.style.display = 'block';
          return;
        }
        body.deviceIndex = deviceIndex;
        body.gain = gainSlider.value();
      }

      connectBtn.disabled = true;
      connectBtn.textContent = 'Connecting...';
      errorEl.style.display = 'none';
      fetch(API + '/radios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (r) { return r.json().then(function (resBody) { return { ok: r.ok, body: resBody }; }); })
        .then(function (result) {
          connectBtn.disabled = false;
          connectBtn.textContent = 'Connect & Add';
          if (!result.ok) {
            errorEl.textContent = result.body.error || 'Failed to connect.';
            errorEl.style.display = 'block';
            return;
          }
          closeForm();
          refreshList();
        }).catch(function () {
          connectBtn.disabled = false;
          connectBtn.textContent = 'Connect & Add';
          errorEl.textContent = 'Failed to connect.';
          errorEl.style.display = 'block';
        });
    });

    // --- Right-click context menu + virtual radio panel ---
    // The virtual radio window is deliberately NOT a .floatPanel - it's a
    // standalone popup appended straight to <body>, so it's outside UI
    // Scale, show/hide-all, panel layout persistence, etc. It only ever
    // shows controls the radio's own profile JSON actually declares - this
    // file has zero knowledge of any specific radio model.

    var ctxMenu = document.createElement('div');
    ctxMenu.style.cssText = 'position:absolute; display:none; z-index:1002; background:#16222f; border:1px solid #3a5a78; border-radius:4px; padding:4px 0; font-size:12px; min-width:160px;';
    document.body.appendChild(ctxMenu);
    document.addEventListener('click', function () { ctxMenu.style.display = 'none'; });

    function showRadioContextMenu(x, y, radio) {
      ctxMenu.innerHTML = '';
      var item = document.createElement('div');
      item.textContent = 'Show virtual radio';
      item.style.cssText = 'padding:6px 14px; cursor:pointer; color:#cde;';
      item.addEventListener('mouseenter', function () { item.style.background = '#1f2f3f'; });
      item.addEventListener('mouseleave', function () { item.style.background = ''; });
      item.addEventListener('click', function () { openVirtualRadio(radio); });
      ctxMenu.appendChild(item);
      ctxMenu.style.left = x + 'px';
      ctxMenu.style.top = y + 'px';
      ctxMenu.style.display = 'block';
    }

    // Fully generic over whatever the profile's catCommands actually
    // declares - nothing about any specific radio/command is hardcoded
    // here. A plain string key (ascii) or "<name>Bytes" key (binary) is a
    // fixed command; a "<name>Template" key needs a value. An on/off pair
    // (e.g. pttOn/pttOff, splitOn/splitOff, lockOn/lockOff) is rendered as
    // one toggle button instead of two separate ones.
    function describeAvailableCommands(profile) {
      var cc = (profile && profile.catCommands) || {};
      var fixed = [], templated = [];
      var skipKeys = { format: 1, notes_format: 1, modeValues: 1, getTxStateOn: 1 };   // getTxStateOn: a pattern, not a command
      Object.keys(cc).forEach(function (key) {
        if (skipKeys[key]) return;
        // Binary profiles: "<name>BytesTemplate" takes a value, "<name>Bytes" is fixed.
        // Checked before plain "Template" since it also ends in "Template".
        if (key.slice(-13) === 'BytesTemplate') templated.push(key.slice(0, -13));
        else if (key.slice(-8) === 'Template') templated.push(key.slice(0, -8));
        else if (key.slice(-5) === 'Bytes') fixed.push(key.slice(0, -5));
        else if (typeof cc[key] === 'string') fixed.push(key);
      });

      var toggles = [], standalone = [], consumed = {};
      fixed.forEach(function (key) {
        if (consumed[key]) return;
        if (key.slice(-2) === 'On') {
          var base = key.slice(0, -2);
          if (fixed.indexOf(base + 'Off') !== -1) {
            toggles.push(base);
            consumed[key] = true;
            consumed[base + 'Off'] = true;
            return;
          }
        }
        standalone.push(key);
      });

      return { toggles: toggles, standalone: standalone, templated: templated, modeValues: cc.modeValues || null };
    }

    function sendVirtualCommand(radio, command, value, outputEl, onDone) {
      if (outputEl) outputEl.textContent = 'Sending ' + command + (value !== undefined ? ' (' + value + ')' : '') + '...';
      return fetch(API + '/radios/' + radio.id + '/cat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: command, value: value })
      }).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
        .then(function (result) {
          if (!result.ok) {
            if (outputEl) outputEl.textContent = 'Failed: ' + (result.body.error || 'unknown error');
            return null;
          }
          var resp = result.body.response;
          if (outputEl) outputEl.textContent = 'Sent ' + result.body.sent + (resp ? (' - reply: ' + resp.ascii.replace(/[^\x20-\x7e]/g, '.')) : ' - no reply');
          if (onDone) onDone(resp);
          return resp;
        }).catch(function () { if (outputEl) outputEl.textContent = 'Failed: request error'; return null; });
    }

    // Strips a leading get/set/read/refresh and turns the rest into Title
    // Case - "getSMeter" -> "S Meter", "setMicGainTemplate" -> "Mic Gain".
    // Used everywhere a command name becomes a label, so nothing ever shows
    // the plumbing verb, just the feature.
    function humanizeCommand(name) {
      var n = name.replace(/^(get|set|read|refresh)/i, '').replace(/Template$/, '');
      n = n.replace(/([A-Z])/g, ' $1').trim();
      return n.length ? n : name;
    }

    // Parses a Yaesu/Kenwood-style numeric answer like "FA014250000;" into
    // its digits, generic across any ascii-semicolon profile - it doesn't
    // know or care which 2-letter command produced it.
    function digitsFromReply(ascii) {
      var m = ascii && ascii.match(/[0-9]+/);
      return m ? m[0] : null;
    }

    function formatHzDisplay(hz) {
      var s = String(hz).padStart(9, '0');
      // 000030000 -> 00.030.000 style grouping, trimmed of leading zero groups for readability
      var grouped = s.replace(/(\d)(?=(\d{3})+$)/g, '$1.');
      return grouped.replace(/^0+(?=[0-9]\.)/, '') + ' Hz';
    }

    function openVirtualRadio(radio) {
      // Always re-fetch the profiles on open: catProfiles/*.json is data the
      // user can edit any time, and the server re-reads the folder per
      // request - so a reopen must pick up a changed table without a page
      // refresh. `profilesFresh` is set only by this re-fetch.
      if (!openVirtualRadio._fresh) {
        fetch(API + '/catProfiles').then(function (r) { return r.json(); }).then(function (p) {
          catProfiles = p; openVirtualRadio._fresh = true; openVirtualRadio(radio); openVirtualRadio._fresh = false;
        });
        return;
      }
      var profile = catProfiles.find(function (p) { return p.id === radio.catProfile; });
      if (!profile) { alert('No CAT profile "' + radio.catProfile + '" found in catProfiles/.'); return; }

      var win = document.createElement('div');
      win.style.cssText = 'position:fixed; top:60px; left:60px; width:560px; box-sizing:border-box; background:#0b1622; border:1px solid #3a5a78; border-radius:6px; box-shadow:0 4px 18px rgba(0,0,0,0.5); z-index:1003; font-family:inherit; color:#cde;';

      var header = document.createElement('div');
      header.style.cssText = 'display:flex; justify-content:space-between; align-items:center; padding:8px 10px; border-bottom:1px solid #3a5a78; cursor:move; background:#16222f; border-radius:6px 6px 0 0;';
      var title = document.createElement('span');
      title.textContent = radio.name + ' (' + profile.name + ')';
      title.style.cssText = 'font-size:12px; font-weight:600;';
      var closeBtn = document.createElement('span');
      closeBtn.textContent = '✕';
      closeBtn.style.cssText = 'cursor:pointer; color:#8fa8bd; padding:0 4px;';
      var pollTimers = [];
      // Every poller (each VFO, mode, each meter, the shared slider, any
      // live-updated set input) shares ONE serialized queue on the actual
      // serial port. Set true while you're actively dragging/typing into a
      // control so the other pollers back off and whichever control you're
      // touching gets the connection to itself instead of waiting its turn
      // behind 5+ other timers.
      var suppressPolls = false;

      // Advanced-section controls don't poll AT ALL until the section is
      // actually opened - deferPoll() just records what to run, nothing
      // starts until startAdvancedPolls() (on first expand). stopAdvancedPolls()
      // (on collapse) clears them so a closed Advanced section costs the
      // serial queue nothing, leaving the open/core controls (freqs, mode,
      // PTT, split, meters, power, AF gain, filter width) all the queue's
      // attention.
      var advancedPolls = [];
      var advancedTimers = [];
      var advancedStarted = false;
      function deferPoll(fn, ms) { advancedPolls.push({ fn: fn, ms: ms }); }
      function startAdvancedPolls() {
        if (advancedStarted) return;
        advancedStarted = true;
        advancedPolls.forEach(function (p) {
          p.fn();
          var t = setInterval(p.fn, p.ms);
          advancedTimers.push(t);
          pollTimers.push(t);
        });
      }
      function stopAdvancedPolls() {
        advancedStarted = false;
        advancedTimers.forEach(clearInterval);
        advancedTimers = [];
      }

      closeBtn.addEventListener('click', function () { pollTimers.forEach(clearInterval); win.remove(); });
      header.appendChild(title);
      header.appendChild(closeBtn);
      win.appendChild(header);

      var body = document.createElement('div');
      body.style.cssText = 'padding:10px; box-sizing:border-box; width:100%; display:flex; flex-direction:column; gap:6px;';

      var avail = describeAvailableCommands(profile);
      var cc = profile.catCommands || {};
      // Everything radio-specific comes from the profile file: button labels
      // ("labels"), hover text ("descriptions", keyed by the command's base
      // name - get/set/Template/On/Off stripped), and which controls sit in
      // the open instead of Advanced ("openControls"). Nothing per-radio is
      // written into this file.
      var commandLabels = profile.labels || {};
      var commandDescriptions = profile.descriptions || {};
      var openControls = profile.openControls || [];
      function describeCommand(name) {
        var key = name.replace(/^(get|set|read|refresh)/i, '').replace(/Template$/, '').replace(/^On$|^Off$/, '');
        key = key.charAt(0).toLowerCase() + key.slice(1);
        return commandDescriptions[key] || commandDescriptions[name] || '';
      }

      // NOT enabled for now: turning AI on makes the radio push unsolicited
      // IF; frames at arbitrary times, which collide with sendCatRaw's
      // "wait for a quiet gap after writing" heuristic for reading a reply -
      // that chatter kept resetting the quiet-window, so expectResponse
      // reads (VFO-B, meters, mode) ended up waiting out the full timeout
      // instead of resolving fast. Made things slower, not faster, until
      // the response reader is rewritten to actually tell unsolicited
      // pushes apart from real replies (it isn't yet). The server-side
      // status cache/parser and the /status route stay in place either
      // way, just unused while this is off.
      var usingAutoInfo = false;
      function fetchStatus() {
        return fetch(API + '/radios/' + radio.id + '/status').then(function (r) { return r.json(); }).catch(function () { return null; });
      }

      var pollErrorEl = document.createElement('div');
      pollErrorEl.style.cssText = 'font-size:10px; color:#ff9a9a; display:none; word-break:break-all;';
      function showPollError(msg) { pollErrorEl.textContent = msg; pollErrorEl.style.display = 'block'; }
      function clearPollError() { pollErrorEl.style.display = 'none'; }

      // One VFO display per frequency-get command the profile declares
      // (getFrequency -> VFO-A, getFrequencyB -> VFO-B, and so on for any
      // further "getFrequency<X>" a profile adds). Each digit is its own
      // clickable element, split top/bottom: click the top half to bump
      // that digit's place value up, the bottom half to bump it down - a
      // real VFO knob-per-digit, not a text box. Polls on its own and
      // reflects that live value unless you're actively clicking it, like a
      // real rig's screen. Polling failures (wrong COM port, no reply) show
      // up as an error instead of silently doing nothing.
      // VFOs go on the left, meters stacked on the right - like a real
      // rig's main display, not everything in one long vertical column.
      var vfoMeterRow = document.createElement('div');
      vfoMeterRow.style.cssText = 'display:flex; gap:10px; align-items:stretch;';
      var vfoColumn = document.createElement('div');
      vfoColumn.style.cssText = 'flex:1; display:flex; flex-direction:column; gap:6px; min-width:0;';
      var meterSide = document.createElement('div');
      meterSide.style.cssText = 'width:130px; display:flex; flex-direction:column;';
      var meterColumn = document.createElement('div');
      meterColumn.style.cssText = 'display:flex; flex-direction:column; gap:10px; padding-top:2px;';
      meterSide.appendChild(meterColumn);
      // Minimize: hides everything below the separator line (the controls
      // area), leaving just the VFO display, band buttons and meters.
      var minBtn = document.createElement('button');
      minBtn.textContent = '−';
      minBtn.title = 'Minimize: hide the controls below, keep the display';
      minBtn.style.cssText = 'margin-top:auto; align-self:flex-end; width:24px; height:20px; padding:0; line-height:18px; background:#16222f; color:#66ccff; border:1px solid #3a5a78; border-radius:3px; cursor:pointer; font-size:14px;';
      meterSide.appendChild(minBtn);
      vfoMeterRow.appendChild(vfoColumn);
      vfoMeterRow.appendChild(meterSide);
      body.appendChild(vfoMeterRow);

      var freqCommands = avail.standalone.filter(function (c) { return /^getFrequency/i.test(c); });
      var lastLiveHz = null;
      var bandRowUpdate = function () {};
      var liveVfoRow = null;

      // One VFO display row. o = { label, title, canTune, minHz, maxHz,
      // poll(cb(hz)), set(hz, done), pollMs, respectSuppress, onHz(hz) }.
      // Every row - the live CAT VFO or a VFO read some other way - is built
      // here, so they all look and tune the same.
      var vfoDisplay = document.createElement('div');
      vfoDisplay.style.cssText = 'background:#000; border:1px solid #3a5a78; border-radius:4px; padding:6px 10px; display:flex; flex-direction:column; gap:2px;';
      vfoColumn.appendChild(vfoDisplay);

      function buildVfoRow(o) {
        var big = o.big !== false;
        var row = document.createElement('div');
        row.style.cssText = 'display:flex; align-items:center; gap:10px; min-height:' + (big ? 30 : 20) + 'px;';
        var labelEl = document.createElement('span');
        labelEl.textContent = o.label;
        labelEl.style.cssText = 'font-size:10px; color:#8fa8bd; font-family:"Consolas",monospace; width:38px; flex:0 0 auto;';
        row.title = o.title || '';
        var digitsRow = document.createElement('span');
        digitsRow.style.cssText = 'font-family:"Consolas",monospace; font-size:' + (big ? 24 : 16) + 'px; letter-spacing:1px; display:flex;' + (big ? '' : ' opacity:0.75;');
        row.appendChild(labelEl);
        row.appendChild(digitsRow);
        vfoDisplay.appendChild(row);

        var currentHz = null;
        var pendingWrite = false;

        function render(hz) {
          var s = String(Math.max(0, hz)).padStart(9, '0');
          digitsRow.innerHTML = '';
          for (var i = 0; i < s.length; i++) {
            if (i > 0 && (s.length - i) % 3 === 0) {
              var dot = document.createElement('span');
              dot.textContent = '.';
              dot.style.color = '#ff6a00';
              digitsRow.appendChild(dot);
            }
            (function (i) {
              var place = Math.pow(10, s.length - 1 - i);
              var d = document.createElement('span');
              d.textContent = s[i];
              d.style.cssText = 'color:#ff6a00; position:relative;' + (o.canTune ? ' cursor:pointer;' : '');
              if (o.canTune) {
                d.addEventListener('mouseenter', function () { d.style.background = '#2a1a00'; });
                d.addEventListener('mouseleave', function () { d.style.background = ''; });
                d.addEventListener('click', function (e) {
                  if (currentHz === null) return;
                  var rect = d.getBoundingClientRect();
                  var clickedTop = (e.clientY - rect.top) < rect.height / 2;
                  var next = currentHz + (clickedTop ? place : -place);
                  next = Math.max(o.minHz, Math.min(o.maxHz, next));
                  currentHz = next;
                  render(next);
                  if (o.onHz) o.onHz(next);
                  pendingWrite = true;
                  o.set(next, function () { pendingWrite = false; });
                });
              }
              digitsRow.appendChild(d);
            })(i);
          }
        }
        render(0);

        function pollNow() {
          o.poll(function (hz) {
            if (hz === null || hz === undefined || pendingWrite) return;
            currentHz = hz;
            render(hz);
            if (o.onHz) o.onHz(hz);
          });
        }
        // Poll once immediately - otherwise currentHz stays null until the
        // first interval tick, and a click before then would tune from
        // nothing.
        pollNow();
        pollTimers.push(setInterval(function () {
          if (pendingWrite) return;
          if (o.respectSuppress && suppressPolls) return;
          pollNow();
        }, o.pollMs));
        return { row: row, labelEl: labelEl, pollNow: pollNow };
      }

      freqCommands.forEach(function (cmd, idx) {
        var vfoSuffix = cmd.replace(/^getFrequency/, '');
        var vfoLabel = cmd === 'getFrequency' ? 'VFO-A' : ('VFO-' + (vfoSuffix || (idx + 1)));
        var setCmd = 'set' + cmd.slice(3);
        var canTune = avail.templated.indexOf(setCmd) !== -1;
        var range = cc[setCmd + 'Range'];
        if (canTune) avail.templated = avail.templated.filter(function (t) { return t !== setCmd; });

        // VFO-A specifically can ride the free status cache once AI is on
        // (IF; only reports VFO-A, not VFO-B) - no serial round-trip.
        var useCacheForThis = usingAutoInfo && cmd === 'getFrequency';
        var built = buildVfoRow({
          label: vfoLabel,
          big: cmd === 'getFrequency',
          title: (describeCommand(cmd) ? describeCommand(cmd) + ' ' : '') + (canTune ? "Click a digit's top half to tune up, bottom half to tune down." : ''),
          canTune: canTune,
          minHz: Array.isArray(range) ? range[0] : 0,
          maxHz: Array.isArray(range) ? range[1] : 999999999,
          pollMs: useCacheForThis ? 400 : 2000 + idx * 150,
          respectSuppress: !useCacheForThis,
          poll: function (cb) {
            if (useCacheForThis) {
              fetchStatus().then(function (st) { if (st && st.freqHz) { clearPollError(); cb(st.freqHz); } });
              return;
            }
            sendVirtualCommand(radio, cmd, undefined, null, function (resp) {
              if (!resp) { showPollError('No reply to ' + cmd + ' - wrong COM port, or radio not answering CAT on this port.'); return; }
              clearPollError();
              if (typeof resp.value === 'number') return cb(resp.value);
              var digits = digitsFromReply(resp.ascii);
              if (digits) cb(parseInt(digits, 10));
            });
          },
          set: function (hz, done) { sendVirtualCommand(radio, setCmd, hz, null, done); },
          onHz: cmd === 'getFrequency' ? function (hz) { lastLiveHz = hz; bandRowUpdate(); } : null
        });
        if (cmd === 'getFrequency') liveVfoRow = built;
      });

      // Radios that can only report the ACTIVE VFO over CAT (FT-857) but keep
      // every band's VFO-A and VFO-B in EEPROM: show the other VFO from its
      // stored record, and tune it with swap/set/swap on the server. The
      // labels follow whichever VFO the radio actually has active.
      if (profile.eeprom && profile.eeprom.bandRecords && liveVfoRow) {
        var fr = cc.setFrequencyRange;
        var otherRow = buildVfoRow({
          label: 'VFO-B',
          big: false,
          title: 'The VFO that is not active right now, read from the radio\'s stored band record. Click digits to tune it.',
          canTune: !!cc.swapVfoBytes || !!cc.swapVfo,
          minHz: Array.isArray(fr) ? fr[0] : 0,
          maxHz: Array.isArray(fr) ? fr[1] : 999999999,
          pollMs: 3000,
          respectSuppress: true,
          poll: function (cb) {
            fetch(API + '/radios/' + radio.id + '/eeprom/vfo').then(function (r) { return r.json(); }).then(function (v) {
              if (!v || v.error) return;
              var other = v.active === 'A' ? 'B' : 'A';
              liveVfoRow.labelEl.textContent = 'VFO-' + v.active;
              liveVfoRow.labelEl.style.color = '#6effb0';
              otherRow.labelEl.textContent = 'VFO-' + other;
              otherRow.labelEl.style.color = '#8fa8bd';
              var rec = v[other === 'A' ? 'vfoa' : 'vfob'];
              cb(rec ? rec.freq : null);
            }).catch(function () {});
          },
          set: function (hz, done) {
            fetch(API + '/radios/' + radio.id + '/eeprom/otherVfo', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hz: hz })
            }).then(function () { done(); }, function () { done(); });
          }
        });
      }

      // Band buttons under the VFOs. The list is the profile's "bands" (radios
      // with a native band command) or its EEPROM band records (FT-857). The
      // server decides how to change band - native command or recalling the
      // band's last-used frequency + mode, like the radio's own band key.
      var bandList = profile.bands || (profile.eeprom && profile.eeprom.bandRecords && profile.eeprom.bandRecords.bands) || null;
      if (bandList && bandList.length) {
        var bandRow = document.createElement('div');
        bandRow.style.cssText = 'display:flex; flex-wrap:wrap; gap:3px;';
        var bandBtns = [];
        bandList.forEach(function (b) {
          var bb = document.createElement('button');
          bb.textContent = b.name;
          bb.title = 'Jump to ' + b.name;
          bb.style.cssText = 'flex:1 0 auto; min-width:38px; background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:3px 4px; cursor:pointer; border-radius:3px; font-size:10px;';
          bb.addEventListener('click', function () {
            bandBtns.forEach(function (x) { x.btn.style.background = '#16222f'; x.btn.style.color = '#66ccff'; });
            bb.style.background = '#2a1a00'; bb.style.color = '#ff6a00';
            fetch(API + '/radios/' + radio.id + '/band', {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ band: b.name })
            }).then(function (r) { return r.json(); }).then(function (res) {
              if (res && res.error) showPollError(b.name + ': ' + res.error); else clearPollError();
              if (liveVfoRow) liveVfoRow.pollNow();
            }).catch(function () {});
          });
          bandRow.appendChild(bb);
          bandBtns.push({ btn: bb, band: b });
        });
        vfoColumn.appendChild(bandRow);
        bandRowUpdate = function () {
          bandBtns.forEach(function (x) {
            var on = lastLiveHz !== null && x.band.lo !== undefined && lastLiveHz >= x.band.lo && lastLiveHz <= x.band.hi;
            x.btn.style.background = on ? '#2a1a00' : '#16222f';
            x.btn.style.color = on ? '#ff6a00' : '#66ccff';
          });
        };
        bandRowUpdate();
      }

      // One Mode control at the very top, not a display plus a separate
      // dropdown+button - the dropdown itself IS the display (polling just
      // selects the matching option) and changing it sends setMode directly.
      var txLabelEl;
      if (avail.standalone.indexOf('getMode') !== -1 && cc.modeValues && avail.templated.indexOf('setMode') !== -1) {
        avail.templated = avail.templated.filter(function (t) { return t !== 'setMode'; });

        var topModeRow = document.createElement('div');
        topModeRow.style.cssText = 'display:flex; gap:8px; align-items:center;';
        var modeSelectTop = document.createElement('select');
        modeSelectTop.style.cssText = 'width:auto; background:#16222f; color:#ff6a00; border:1px solid #3a5a78; font-size:12px; font-weight:600; padding:2px 4px; border-radius:3px;';
        modeSelectTop.title = describeCommand('mode');
        Object.keys(cc.modeValues).forEach(function (m) {
          var opt = document.createElement('option');
          opt.value = m;
          opt.textContent = m;
          modeSelectTop.appendChild(opt);
        });
        txLabelEl = document.createElement('span');
        txLabelEl.textContent = 'RX';
        txLabelEl.style.cssText = 'font-size:11px; font-weight:700; color:#6effb0; min-width:26px; text-align:center;';
        if (liveVfoRow) {
          var spacer = document.createElement('span');
          spacer.style.flex = '1';
          liveVfoRow.row.appendChild(spacer);
          liveVfoRow.row.appendChild(modeSelectTop);
          liveVfoRow.row.appendChild(txLabelEl);
        } else {
          topModeRow.appendChild(modeSelectTop);
          topModeRow.appendChild(txLabelEl);
          body.insertBefore(topModeRow, body.firstChild);
        }

        modeSelectTop.addEventListener('change', function () {
          sendVirtualCommand(radio, 'setMode', modeSelectTop.value, null);
        });

        var codeToMode = {};
        Object.keys(cc.modeValues).forEach(function (name) { codeToMode[cc.modeValues[name]] = name; });
        function pollModeNow() {
          if (document.activeElement === modeSelectTop) return; // don't fight an open dropdown
          if (usingAutoInfo) {
            fetchStatus().then(function (st) {
              if (!st || !st.modeCode) return;
              var modeName = codeToMode[st.modeCode.toUpperCase()];
              if (modeName) modeSelectTop.value = modeName;
            });
            return;
          }
          if (suppressPolls) return;
          sendVirtualCommand(radio, 'getMode', undefined, null, function (resp) {
            if (!resp) return;
            if (typeof resp.value === 'string') { if (cc.modeValues[resp.value] !== undefined) modeSelectTop.value = resp.value; return; }
            var code = resp.ascii.replace(/[^0-9A-Fa-f]/g, '').slice(-1).toUpperCase();
            var modeName = codeToMode[code];
            if (modeName) modeSelectTop.value = modeName;
          });
        }
        pollTimers.push(setInterval(pollModeNow, usingAutoInfo ? 400 : 3000));
      }

      // --- Live meters (S-meter, SWR, etc.) - any standalone "get*Meter"
      // command is a bar gauge that polls on its own, not a one-shot button.
      // Assumes the Yaesu/Kenwood RM-style answer shape (a selector digit
      // followed by a 0-255 reading) - true for every profile that uses RM
      // for its meters, generic across radios rather than hardcoded to one.
      var meterCommands = avail.standalone.filter(function (c) { return /meter/i.test(c); });
      // Transmitting or not, for the meters: binary radios say so in the meter
      // replies themselves (resp.tx); text radios (FT-891/950/991A/FTDX10) have a
      // "getTxState" command (TX; -> TX0; receive, TX1/2/3; transmitting) polled here.
      var radioTx = null;
      if (typeof cc.getTxState === 'string') {
        var txOn = new RegExp(cc.getTxStateOn || '^TX[1-9]');
        pollTimers.push(setInterval(function () {
          if (suppressPolls) return;
          sendVirtualCommand(radio, 'getTxState', undefined, null, function (resp) {
            if (resp && typeof resp.ascii === 'string' && /TX\d/.test(resp.ascii)) radioTx = txOn.test(resp.ascii.trim());
          });
        }, 1000));
      }
      meterCommands.forEach(function (cmd) {
        var label = commandLabels[cmd] || humanizeCommand(cmd);
        var wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex; flex-direction:column; gap:2px;';
        wrap.title = describeCommand(cmd);
        var topRow = document.createElement('div');
        topRow.style.cssText = 'display:flex; justify-content:space-between; font-size:10px; color:var(--dim);';
        var nameEl = document.createElement('span');
        nameEl.textContent = label;
        var valEl = document.createElement('span');
        valEl.textContent = '--';
        topRow.appendChild(nameEl);
        topRow.appendChild(valEl);
        var track = document.createElement('div');
        track.style.cssText = 'background:#16222f; border:1px solid #3a5a78; border-radius:3px; height:8px; overflow:hidden;';
        var fill = document.createElement('div');
        fill.style.cssText = 'background:#6effb0; height:100%; width:0%; transition:width 0.3s;';
        track.appendChild(fill);
        wrap.appendChild(topRow);
        wrap.appendChild(track);
        meterColumn.appendChild(wrap);

        // "<cmd>Cal" in the profile ({unit, points:[[raw,value],...]}) turns
        // the radio's raw 0-255 reading into real units by piecewise-linear
        // interpolation - S-units (value = dB relative to S9), watts, or an
        // SWR ratio. No table = the raw number is shown, labelled as raw,
        // rather than pretending it means something.
        var cal = cc[cmd + 'Cal'];
        var calPoints = (cal && Array.isArray(cal.points) && cal.points.length >= 2) ? cal.points : null;
        if (cal && cal.source) wrap.title = (describeCommand(cmd) ? describeCommand(cmd) + ' ' : '') + '(calibration: ' + cal.source + ')';

        function interpolate(points, raw) {
          if (raw <= points[0][0]) return points[0][1];
          for (var i = 1; i < points.length; i++) {
            if (raw <= points[i][0]) {
              var x0 = points[i - 1][0], y0 = points[i - 1][1], x1 = points[i][0], y1 = points[i][1];
              return x1 === x0 ? y1 : y0 + (y1 - y0) * (raw - x0) / (x1 - x0);
            }
          }
          return points[points.length - 1][1];
        }
        function formatMeter(unit, v) {
          if (unit === 'S') { // v = dB relative to S9; one S-unit = 6 dB below S9
            if (v >= 0) return 'S9' + (v >= 0.5 ? '+' + Math.round(v) : '');
            var s = 9 + v / 6;
            return 'S' + (Math.round(s * 2) / 2).toString();
          }
          if (unit === 'W') return (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + ' W';
          if (unit === 'SWR') return (Math.round(v * 10) / 10) + ':1';
          return (Math.round(v * 10) / 10) + ' ' + unit;
        }
        // Raw full scale: the decode spec's "max" for binary radios (e.g. 15
        // for an FT-857 nibble), otherwise the 0-255 of RM/SM text replies.
        var rawMax = (cc[cmd + 'Decode'] && cc[cmd + 'Decode'].max) || 255;
        // "scaleByHz": [[fromHz, factor], ...] in a cal - the table is for HF and the
        // reading scales by band (FT-857 power: half on 2 m, a fifth on 70 cm, as Hamlib)
        function bandScale() {
          var f = 1;
          if (cal && Array.isArray(cal.scaleByHz) && lastLiveHz) cal.scaleByHz.forEach(function (p) { if (lastLiveHz >= p[0]) f = p[1]; });
          return f;
        }
        function meterFraction(unit, v, raw) {
          if (!calPoints) return raw / rawMax;
          if (unit === 'S') return Math.max(0, Math.min(1, (v + 54) / 114));
          if (unit === 'SWR') return Math.max(0, Math.min(1, (v - 1) / 4)); // full scale at 5:1
          var top = (calPoints[calPoints.length - 1][1] || 1) * bandScale();
          return Math.max(0, Math.min(1, v / top));
        }
        function blank(text) { valEl.textContent = text; fill.style.width = '0%'; }

        pollTimers.push(setInterval(function () {
          if (suppressPolls) return;
          sendVirtualCommand(radio, cmd, undefined, null, function (resp) {
            if (!resp) return;
            // resp.tx (radios whose reply shows it): the S-meter means nothing while
            // transmitting, and SWR is only measured while transmitting
            var tx = typeof resp.tx === 'boolean' ? resp.tx : radioTx;
            if (tx === true && cal && cal.unit === 'S') return blank('TX');
            if (tx === false && cal && cal.unit === 'SWR') return blank('--');
            var raw;
            if (typeof resp.value === 'number') raw = Math.min(rawMax, resp.value);
            else {
              var digits = digitsFromReply(resp.ascii);
              if (!digits || digits.length < 4) return;
              raw = Math.min(255, parseInt(digits.slice(1, 4), 10) || 0);
            }
            var frac, text;
            if (calPoints) {
              var v = interpolate(calPoints, raw) * (cal.unit === 'W' ? bandScale() : 1);
              text = formatMeter(cal.unit, v);
              frac = meterFraction(cal.unit, v, raw);
            } else {
              text = 'raw ' + raw + '/' + rawMax;
              frac = raw / rawMax;
            }
            var pct = Math.round(frac * 100);
            valEl.textContent = text;
            fill.style.width = pct + '%';
            fill.style.background = pct > 80 ? '#ff5050' : (pct > 50 ? '#ffcc33' : '#6effb0');
          });
        }, 1500));
      });

      avail.standalone = avail.standalone.filter(function (c) {
        return freqCommands.indexOf(c) === -1 && meterCommands.indexOf(c) === -1 && c !== 'getMode' && c !== 'getTxState';
      });

      // Everything above this point (VFO digit tuners, mode, meters) stays
      // pinned at the top, always visible, like a real rig's main display.
      // Everything else - this panel can have as many commands as a
      // profile declares - goes in a capped-height scrolling area below,
      // since this window is explicitly NOT bound by the base panel
      // system's sizing rules and shouldn't just grow to fit 100+ commands.
      win.appendChild(body);
      var scrollArea = document.createElement('div');
      scrollArea.style.cssText = 'padding:8px 10px 10px; display:flex; flex-direction:column; gap:6px; border-top:1px solid #3a5a78;';
      win.appendChild(scrollArea);
      body = scrollArea;
      minBtn.addEventListener('click', function () {
        var minimized = scrollArea.style.display !== 'none';
        scrollArea.style.display = minimized ? 'none' : 'flex';
        minBtn.textContent = minimized ? '+' : '−';
        minBtn.title = minimized ? 'Restore: show the controls below' : 'Minimize: hide the controls below, keep the display';
      });

      // --- Get/set pairs with a declared range (e.g. getPowerOutput +
      // setPowerOutputTemplate + setPowerOutputRange: [5,100]) all share ONE
      // slider - a dropdown picks which one it's currently controlling, like
      // a real rig's single multi-function knob with a menu to choose what
      // it adjusts, instead of a tall stack of separate sliders. Power,
      // AF Gain and Filter Width are core (open/polling); every other
      // ranged parameter gets the same kind of widget but in Advanced.
      var sliderPairs = [];
      avail.standalone.slice().forEach(function (cmd) {
        if (cmd.slice(0, 3) !== 'get') return;
        var setCmd = 'set' + cmd.slice(3);
        if (avail.templated.indexOf(setCmd) === -1) return;
        var range = cc[setCmd + 'Range'];
        if (!Array.isArray(range) || range.length !== 2) return;
        sliderPairs.push({ getCmd: cmd, setCmd: setCmd, min: range[0], max: range[1], label: commandLabels[cmd] || humanizeCommand(setCmd) });
      });
      // Set-only commands with a Range (no matching get - e.g. a radio that
      // accepts AG0nnn; but can't report AF gain back) still get the slider,
      // not a type-in box. getCmd is null, so the widget simply never polls
      // a readback for them; the number shown is the last value sent.
      avail.templated.slice().forEach(function (setCmd) {
        if (sliderPairs.some(function (p) { return p.setCmd === setCmd; })) return;
        var range = cc[setCmd + 'Range'];
        if (!Array.isArray(range) || range.length !== 2) return;
        sliderPairs.push({ getCmd: null, setCmd: setCmd, min: range[0], max: range[1], label: humanizeCommand(setCmd) });
      });
      sliderPairs.forEach(function (p) {
        if (p.getCmd) avail.standalone = avail.standalone.filter(function (c) { return c !== p.getCmd; });
        avail.templated = avail.templated.filter(function (t) { return t !== p.setCmd; });
      });
      var openSliderPairs = sliderPairs.filter(function (p) { return openControls.indexOf(p.setCmd) !== -1; });
      var advancedSliderPairs = sliderPairs.filter(function (p) { return openControls.indexOf(p.setCmd) === -1; });

      // Builds the shared slider+dropdown widget. `container` is whatever
      // DOM node to render into, `deferred` controls whether its poll is
      // immediate (core) or deferred (Advanced, started on first expand).
      function buildSliderWidget(pairs, container, deferred) {
        if (pairs.length === 0) return;
        var sliderPairs = pairs; // shadow the outer name for the body below, unchanged logic
        // One grid column wide (same as the 3-across settings), not the full
        // window width.
        var wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex; flex-direction:column; gap:2px; width:calc((100% - 20px) / 3);';
        var topRow = document.createElement('div');
        topRow.style.cssText = 'display:flex; gap:6px; align-items:center;';
        var picker = document.createElement('select');
        picker.style.cssText = 'flex:1; background:#16222f; color:#cde; border:1px solid #3a5a78; font-size:11px; padding:3px;';
        sliderPairs.forEach(function (p, i) {
          var opt = document.createElement('option');
          opt.value = i;
          opt.textContent = p.label;
          picker.appendChild(opt);
        });
        var valEl = document.createElement('span');
        valEl.textContent = '--';
        valEl.style.cssText = 'font-size:11px; color:var(--dim); min-width:36px; text-align:right;';
        if (sliderPairs.length === 1) {
          // Nothing to choose between - plain label instead of a one-item dropdown.
          var only = document.createElement('span');
          only.textContent = sliderPairs[0].label;
          only.style.cssText = 'flex:1; font-size:11px; color:var(--dim);';
          topRow.appendChild(only);
        } else {
          topRow.appendChild(picker);
        }
        topRow.appendChild(valEl);
        var slider = document.createElement('input');
        slider.type = 'range';
        slider.style.cssText = 'width:100%;';
        wrap.appendChild(topRow);
        wrap.appendChild(slider);
        container.appendChild(wrap);

        // Named distinctly from the window-drag "dragging" flag further
        // down in this same function - they were both `var dragging` at
        // one point, which makes them the SAME variable in JS (function
        // scope, not block scope), so touching the slider was also
        // triggering the header's mousemove-drag logic and flinging the
        // whole window around.
        var sliderDragging = false;
        var current = sliderPairs[0];
        function applyRange(p) {
          slider.min = p.min;
          slider.max = p.max;
          valEl.textContent = '--';
          slider.title = describeCommand(p.setCmd);
        }
        applyRange(current);

        // Sends live while dragging (throttled to ~60ms so a fast drag
        // doesn't flood the serial queue with every intermediate pixel),
        // not just once on release - moving it should move the radio right
        // then, like a real knob, not only after you let go.
        var sliderThrottle = null;
        slider.addEventListener('mousedown', function () { sliderDragging = true; suppressPolls = true; });
        slider.addEventListener('input', function () {
          valEl.textContent = slider.value;
          if (sliderThrottle) return;
          sliderThrottle = setTimeout(function () { sliderThrottle = null; }, 60);
          sendVirtualCommand(radio, current.setCmd, parseInt(slider.value, 10), null);
        });
        slider.addEventListener('change', function () {
          sendVirtualCommand(radio, current.setCmd, parseInt(slider.value, 10), null, function () { valEl.textContent = slider.value; });
          sliderDragging = false;
          suppressPolls = false;
        });
        function pollCurrentNow() {
          if (sliderDragging || !current.getCmd) return; // set-only parameter: nothing to read back
          sendVirtualCommand(radio, current.getCmd, undefined, null, function (resp) {
            if (!resp) return;
            var digits = digitsFromReply(resp.ascii);
            if (!digits) return;
            var value = parseInt(digits, 10);
            slider.value = value;
            valEl.textContent = value;
          });
        }

        picker.addEventListener('change', function () {
          current = sliderPairs[parseInt(picker.value, 10)];
          applyRange(current);
          pollCurrentNow(); // show the new parameter's real value immediately, not on the next 2s tick
        });

        if (deferred) {
          deferPoll(pollCurrentNow, 2000);
        } else {
          pollCurrentNow();
          pollTimers.push(setInterval(pollCurrentNow, 2000));
        }
      }

      buildSliderWidget(openSliderPairs, body, false);

      // Any remaining get/set pair (one without a declared Range, so it
      // didn't become a slider above) still shouldn't show as a separate
      // "Get X" button next to its own "Set X" input - it's one feature.
      // The get side is dropped and its value is polled straight into the
      // set input instead (only while you're not actively typing in it).
      var liveGetForSet = {};
      avail.standalone.slice().forEach(function (cmd) {
        if (cmd.slice(0, 3) !== 'get') return;
        var setCmd = 'set' + cmd.slice(3);
        if (avail.templated.indexOf(setCmd) === -1) return;
        liveGetForSet[setCmd] = cmd;
        avail.standalone = avail.standalone.filter(function (c) { return c !== cmd; });
      });

      body.appendChild(pollErrorEl);

      // --- PTT toggle, tracked live and colored like a rig's TX indicator ---
      if (avail.toggles.indexOf('ptt') !== -1) {
        var pttOn = false;
        var pttBtn = document.createElement('button');
        pttBtn.textContent = 'PTT';
        pttBtn.title = describeCommand('ptt');
        pttBtn.style.cssText = 'background:#16222f; color:#6effb0; border:1px solid #3a5a78; padding:10px; cursor:pointer; border-radius:3px; font-size:12px; font-weight:600;';
        pttBtn.addEventListener('click', function () {
          // Updates instantly on click rather than waiting on the queued
          // serial round-trip - PTT especially needs to feel immediate, not
          // laggy behind whatever polling happens to be in flight.
          var next = !pttOn;
          pttOn = next;
          pttBtn.textContent = 'PTT';
          pttBtn.style.background = pttOn ? '#9c3a3a' : '#16222f';
          pttBtn.style.color = pttOn ? '#fff' : '#6effb0';
          if (typeof txLabelEl !== 'undefined') {
            txLabelEl.textContent = pttOn ? 'TX' : 'RX';
            txLabelEl.style.color = pttOn ? '#ff5050' : '#6effb0';
          }
          sendVirtualCommand(radio, next ? 'pttOn' : 'pttOff', undefined, null);
        });
        body.appendChild(pttBtn);
        avail.toggles = avail.toggles.filter(function (t) { return t !== 'ptt'; });
      }

      // --- Any other on/off pair (split, lock, ...) as a plain toggle
      // button. If the profile also declares a matching "get<Name>" read
      // command, it's absorbed into this same button (polled periodically
      // to reflect the radio's actual state) instead of floating as its own
      // separate, redundant "Get X" button next to the toggle. Split is
      // core (open, polling immediately); everything else goes in Advanced
      // (deferred, built further below).
      function buildToggleButton(base, container, deferred) {
        var state = false;
        var btn = document.createElement('button');
        var label = commandLabels[base] || humanizeCommand(base);
        btn.textContent = label + ': OFF';
        btn.title = describeCommand(base);
        btn.style.cssText = 'background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:6px; cursor:pointer; border-radius:3px; font-size:11px;';
        btn.addEventListener('click', function () {
          var next = !state;
          state = next;
          btn.textContent = label + ': ' + (state ? 'ON' : 'OFF');
          btn.style.color = state ? '#ffcc33' : '#66ccff';
          sendVirtualCommand(radio, next ? base + 'On' : base + 'Off', undefined, null);
        });
        container.appendChild(btn);

        var getCmd = 'get' + base.charAt(0).toUpperCase() + base.slice(1);
        if (avail.standalone.indexOf(getCmd) !== -1) {
          avail.standalone = avail.standalone.filter(function (c) { return c !== getCmd; });
          function pollToggleNow() {
            if (!deferred && suppressPolls) return;
            sendVirtualCommand(radio, getCmd, undefined, null, function (resp) {
              if (!resp) return;
              // The radio's answer is compared with this profile's own on/off
              // commands first (FTDX10/FT-991A speech processor: PR02 = on,
              // PR01 = off - "last digit not 0" would always say ON); if it
              // matches neither (e.g. FT1 for split, AC002 while tuning), a
              // non-zero last digit means on.
              var ans = String(resp.ascii || '').replace(/[;\s]/g, '').toUpperCase();
              var onStr = typeof cc[base + 'On'] === 'string' ? cc[base + 'On'].replace(/[;\s]/g, '').toUpperCase() : '';
              var offStr = typeof cc[base + 'Off'] === 'string' ? cc[base + 'Off'].replace(/[;\s]/g, '').toUpperCase() : '';
              if (onStr && ans === onStr) state = true;
              else if (offStr && ans === offStr) state = false;
              else {
                var digits = digitsFromReply(resp.ascii);
                if (digits === null) return;
                state = digits.slice(-1) !== '0';
              }
              btn.textContent = label + ': ' + (state ? 'ON' : 'OFF');
              btn.style.color = state ? '#ffcc33' : '#66ccff';
            });
          }
          if (deferred) deferPoll(pollToggleNow, 3000);
          else { pollToggleNow(); pollTimers.push(setInterval(pollToggleNow, 3000)); }
        }
      }

      openControls.forEach(function (name) {
        if (avail.toggles.indexOf(name) === -1) return;
        buildToggleButton(name, body, false);
        avail.toggles = avail.toggles.filter(function (t) { return t !== name; });
      });
      // One-shot commands named in openControls (e.g. FTDX10 "tuneStart" =
      // Tune) get a button in the open too, instead of only in Advanced.
      openControls.forEach(function (name) {
        if (avail.standalone.indexOf(name) === -1) return;
        var ob = document.createElement('button');
        ob.textContent = commandLabels[name] || humanizeCommand(name);
        ob.title = describeCommand(name);
        ob.style.cssText = 'background:#16222f; color:#ffb070; border:1px solid #3a5a78; padding:6px; cursor:pointer; border-radius:3px; font-size:11px;';
        ob.addEventListener('click', function () { sendVirtualCommand(radio, name, undefined, null); });
        body.appendChild(ob);
        avail.standalone = avail.standalone.filter(function (c) { return c !== name; });
      });

      // --- Advanced Settings: everything not named as core stays out of
      // the way, collapsed, and polls NOTHING until you actually open it -
      // deferPoll() just records these; startAdvancedPolls()/
      // stopAdvancedPolls() (wired to the header click below) start/stop
      // them for real. A profile can opt out of the collapse entirely with
      // "showAllControls": true in its JSON (e.g. (tr)uSDX) - then every
      // command renders as a regular open control and polls immediately.
      // That's the profile's call, declared in its own file like everything
      // else about the radio - no count/threshold decided here.
      // Settings that live in the radio's EEPROM (FT-857: AGC, NB, DSP,
      // ATT/IPO, keyer, meter, per-band power...). Only what the profile
      // declares. Toggles/dropdowns write on click; sliders write once on
      // release (never while dragging - every write is a real EEPROM write).
      if (profile.eeprom && Array.isArray(profile.eeprom.settings) && profile.eeprom.settings.length) {
        var epHeader = document.createElement('div');
        epHeader.textContent = 'Radio settings';
        epHeader.style.cssText = 'font-size:11px; color:var(--dim); text-transform:uppercase; letter-spacing:0.05em; border-top:1px solid #3a5a78; padding-top:6px;';
        body.appendChild(epHeader);
        var epGrid = document.createElement('div');
        epGrid.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:6px;';
        var epRows = document.createElement('div');
        epRows.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:6px 10px;';
        body.appendChild(epGrid);
        body.appendChild(epRows);
        var epCtl = {};
        var epBusy = 0;

        var epWrite = function (st, value, onFail) {
          epBusy++;
          fetch(API + '/radios/' + radio.id + '/eeprom/settings/' + st.id, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: value })
          }).then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); }).then(function (res) {
            epBusy--;
            if (!res.ok) { showPollError(st.label + ': ' + (res.body.error || 'write failed')); if (onFail) onFail(); }
            else clearPollError();
          }).catch(function () { epBusy--; if (onFail) onFail(); });
        };

        profile.eeprom.settings.forEach(function (st) {
          var tip = st.description || st.label;
          if (st.type === 'toggle') {
            var state = false;
            var tb = document.createElement('button');
            tb.title = tip;
            tb.style.cssText = 'background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:6px; cursor:pointer; border-radius:3px; font-size:11px;';
            var paint = function () { tb.textContent = st.label + ': ' + (state ? 'ON' : 'OFF'); tb.style.color = state ? '#ffcc33' : '#66ccff'; };
            paint();
            tb.addEventListener('click', function () {
              var prev = state;
              state = !state; paint();
              epWrite(st, state, function () { state = prev; paint(); });
            });
            epGrid.appendChild(tb);
            epCtl[st.id] = function (v) {
              tb.disabled = !v.available;
              if (!v.available) { tb.textContent = st.label + ': n/a'; tb.style.color = 'var(--dim)'; return; }
              state = v.value === true; paint();
            };
          } else if (st.type === 'choice') {
            var wrap = document.createElement('label');
            wrap.style.cssText = 'display:flex; flex-direction:column; gap:2px; font-size:10px; color:var(--dim); margin:0;';
            wrap.title = tip;
            var sp = document.createElement('span'); sp.textContent = st.label;
            var sel = document.createElement('select');
            sel.style.cssText = 'width:100%; background:#16222f; color:#cde; border:1px solid #3a5a78; font-size:11px; padding:3px;';
            Object.keys(st.values).forEach(function (k) { var o = document.createElement('option'); o.value = k; o.textContent = k; sel.appendChild(o); });
            var last = null;
            sel.addEventListener('change', function () {
              var prev = last; last = sel.value;
              epWrite(st, sel.value, function () { if (prev !== null) { sel.value = prev; last = prev; } });
            });
            wrap.appendChild(sp); wrap.appendChild(sel);
            epRows.appendChild(wrap);
            epCtl[st.id] = function (v) {
              sel.disabled = !v.available;
              if (v.available && document.activeElement !== sel && st.values[v.value] !== undefined) { sel.value = v.value; last = v.value; }
            };
          } else if (st.type === 'range') {
            var rw = document.createElement('div');
            rw.style.cssText = 'display:flex; flex-direction:column; gap:1px; font-size:11px;';
            rw.title = tip;
            var top = document.createElement('div');
            top.style.cssText = 'display:flex; justify-content:space-between;';
            var nm = document.createElement('span'); nm.textContent = st.label;
            var val = document.createElement('span'); val.style.color = 'var(--dim)'; val.textContent = '--';
            top.appendChild(nm); top.appendChild(val);
            var sl = document.createElement('input');
            sl.type = 'range'; sl.min = st.min; sl.max = st.max; sl.style.width = '100%';
            var dragging = false, committed = null;
            var unit = st.unit ? ' ' + st.unit : '';
            sl.addEventListener('mousedown', function () { dragging = true; });
            sl.addEventListener('input', function () { val.textContent = sl.value + unit; });
            sl.addEventListener('change', function () {
              dragging = false;
              var prev = committed; committed = parseInt(sl.value, 10);
              epWrite(st, committed, function () { if (prev !== null) { sl.value = prev; committed = prev; val.textContent = prev + unit; } });
            });
            rw.appendChild(top); rw.appendChild(sl);
            epRows.appendChild(rw);
            epCtl[st.id] = function (v) {
              sl.disabled = !v.available;
              if (!v.available || dragging) return;
              sl.value = v.value; committed = v.value; val.textContent = v.value + unit;
            };
          }
        });

        var epPoll = function () {
          if (epBusy > 0 || suppressPolls) return;
          fetch(API + '/radios/' + radio.id + '/eeprom/settings').then(function (r) { return r.json(); }).then(function (res) {
            if (!res || !res.settings || epBusy > 0) return;
            Object.keys(res.settings).forEach(function (id) { if (epCtl[id]) epCtl[id](res.settings[id]); });
          }).catch(function () {});
        };
        epPoll();
        pollTimers.push(setInterval(epPoll, 5000));
      }

      var showAllRegular = profile.showAllControls === true;

      var advancedBody, advancedButtonGrid;
      if (showAllRegular) {
        advancedBody = body;
        advancedButtonGrid = document.createElement('div');
        advancedButtonGrid.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:6px;';
      } else {
        var advancedHeader = document.createElement('div');
        advancedHeader.style.cssText = 'display:flex; justify-content:space-between; align-items:center; cursor:pointer; padding:6px 0; border-top:1px solid #3a5a78; color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:0.05em;';
        advancedHeader.innerHTML = '<span>Advanced settings</span><span>&#9656;</span>';
        advancedBody = document.createElement('div');
        advancedBody.style.cssText = 'display:none; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto; padding-top:6px;';
        advancedHeader.addEventListener('click', function () {
          var opening = advancedBody.style.display === 'none';
          advancedBody.style.display = opening ? 'flex' : 'none';
          advancedHeader.querySelector('span:last-child').innerHTML = opening ? '&#9662;' : '&#9656;';
          if (opening) startAdvancedPolls(); else stopAdvancedPolls();
        });
        body.appendChild(advancedHeader);
        body.appendChild(advancedBody);
        advancedButtonGrid = document.createElement('div');
        advancedButtonGrid.style.cssText = 'display:grid; grid-template-columns:repeat(3, 1fr); gap:6px;';
      }

      buildSliderWidget(advancedSliderPairs, advancedBody, !showAllRegular);

      avail.toggles.forEach(function (base) { buildToggleButton(base, advancedButtonGrid, !showAllRegular); });

      // --- Remaining standalone fixed commands (refresh buttons, swap vfo, ...) ---
      var outputEl = document.createElement('div');
      outputEl.style.cssText = 'font-size:10px; color:var(--dim); word-break:break-all; min-height:14px; border-top:1px solid #3a5a78; padding-top:6px; margin-top:4px;';
      outputEl.textContent = 'Ready.';

      avail.standalone.forEach(function (cmd) {
        var btn = document.createElement('button');
        btn.textContent = commandLabels[cmd] || humanizeCommand(cmd);
        btn.title = describeCommand(cmd);
        btn.style.cssText = 'background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:6px; cursor:pointer; border-radius:3px; font-size:11px;';
        btn.addEventListener('click', function () { sendVirtualCommand(radio, cmd, undefined, outputEl); });
        advancedButtonGrid.appendChild(btn);
      });

      advancedBody.appendChild(advancedButtonGrid);

      // --- Parametrized commands (setFrequency, setMode, setFrequencyB, setPowerOutput, ...).
      // One label, one input, one button - if a matching get command exists
      // (liveGetForSet), its value is polled straight into the input
      // instead of showing as its own separate button.
      // Value/choice commands (repeater shift, tones, offsets...) sit in a
      // 3-column grid instead of one full-width row each.
      var tplGrid = document.createElement('div');
      tplGrid.style.cssText = 'display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:6px 10px;';
      advancedBody.appendChild(tplGrid);
      avail.templated.forEach(function (base) {
        var wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex; flex-direction:column; gap:2px;';
        var labelEl = document.createElement('div');
        labelEl.textContent = base === 'setMode' ? 'Mode' : humanizeCommand(base);
        labelEl.title = describeCommand(base);
        labelEl.style.cssText = 'font-size:10px; color:var(--dim);';
        wrap.appendChild(labelEl);

        var row = document.createElement('div');
        row.style.cssText = 'display:flex; gap:4px;';
        var valueGetter, inputEl;

        // "<setCmd>Presets": [10, 50, 100, ...] in the profile turns a
        // value command into a row of one-tap buttons (RIT step sizes,
        // etc.) instead of a type-a-number input. Values and labels come
        // straight from the JSON, nothing decided here.
        var presets = cc[base + 'Presets'];
        if (Array.isArray(presets) && presets.length) {
          var unit = typeof cc[base + 'PresetsUnit'] === 'string' ? cc[base + 'PresetsUnit'] : '';
          row.style.flexWrap = 'wrap';
          presets.forEach(function (v) {
            var pb = document.createElement('button');
            pb.textContent = String(v) + (unit ? ' ' + unit : '');
            pb.title = describeCommand(base);
            pb.style.cssText = 'flex:1; min-width:52px; background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:6px 4px; cursor:pointer; border-radius:3px; font-size:11px;';
            pb.addEventListener('click', function () { sendVirtualCommand(radio, base, v, outputEl); });
            row.appendChild(pb);
          });
          wrap.appendChild(row);
          tplGrid.appendChild(wrap);
          return;
        }

        // A command with a choice list ("<setCmd>Values" in the profile, or
        // modeValues for setMode) is a dropdown that sends the moment you pick
        // something - no Set button, nothing to type.
        var choiceMap = base === 'setMode' ? avail.modeValues : cc[base + 'Values'];
        if (choiceMap && typeof choiceMap === 'object') {
          var choiceSelect = document.createElement('select');
          choiceSelect.title = describeCommand(base);
          choiceSelect.style.cssText = 'flex:1; background:#16222f; color:#cde; border:1px solid #3a5a78; font-size:11px; padding:4px;';
          var ph = document.createElement('option');
          ph.value = ''; ph.textContent = '- pick -'; ph.disabled = true; ph.selected = true;
          choiceSelect.appendChild(ph);
          Object.keys(choiceMap).forEach(function (m) {
            var opt = document.createElement('option');
            opt.value = m;
            opt.textContent = m;
            choiceSelect.appendChild(opt);
          });
          choiceSelect.addEventListener('change', function () {
            if (choiceSelect.value) sendVirtualCommand(radio, base, choiceSelect.value, outputEl);
          });
          row.appendChild(choiceSelect);
          wrap.appendChild(row);
          tplGrid.appendChild(wrap);
          return;
        } else {
          var input = document.createElement('input');
          input.type = 'number';
          input.style.cssText = 'flex:1; background:#16222f; color:#cde; border:1px solid #3a5a78; font-size:11px; padding:4px; box-sizing:border-box;';
          row.appendChild(input);
          valueGetter = function () {
            var v = parseInt(input.value, 10);
            return isNaN(v) ? null : v;
          };
          inputEl = input;
        }

        if (liveGetForSet[base]) {
          var getCmd = liveGetForSet[base];
          var pollInputNow = function () {
            if (document.activeElement === inputEl) return;
            sendVirtualCommand(radio, getCmd, undefined, null, function (resp) {
              if (!resp) return;
              var digits = digitsFromReply(resp.ascii);
              if (digits !== null) inputEl.value = parseInt(digits, 10);
            });
          };
          if (showAllRegular) { pollInputNow(); pollTimers.push(setInterval(pollInputNow, 3000)); }
          else deferPoll(pollInputNow, 3000);
        }

        var btn = document.createElement('button');
        btn.textContent = 'Set';
        btn.style.cssText = 'background:#16222f; color:#66ccff; border:1px solid #3a5a78; padding:6px 10px; cursor:pointer; border-radius:3px; font-size:11px;';
        btn.addEventListener('click', function () {
          var v = valueGetter();
          if (v === null) { outputEl.textContent = 'Enter a value first.'; return; }
          sendVirtualCommand(radio, base, v, outputEl);
        });
        row.appendChild(btn);
        wrap.appendChild(row);
        tplGrid.appendChild(wrap);
      });

      if (avail.toggles.length === 0 && avail.standalone.length === 0 && avail.templated.length === 0 && !cc.getFrequency) {
        var none = document.createElement('div');
        none.style.cssText = 'color:var(--dim); font-size:11px;';
        none.textContent = 'This profile has no catCommands defined yet.';
        advancedBody.appendChild(none);
      }

      advancedBody.appendChild(outputEl);
      document.body.appendChild(win);

      // Simple drag-by-header, independent of the main panel system's own drag logic.
      var dragging = false, dragOffX = 0, dragOffY = 0;
      header.addEventListener('mousedown', function (e) {
        dragging = true;
        dragOffX = e.clientX - win.offsetLeft;
        dragOffY = e.clientY - win.offsetTop;
      });
      document.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        win.style.left = (e.clientX - dragOffX) + 'px';
        win.style.top = (e.clientY - dragOffY) + 'px';
      });
      document.addEventListener('mouseup', function () { dragging = false; });
    }

    refreshList();
    loadCatProfiles(); // so the Edit form's "Radio model" dropdown has options even before the Add form is ever opened
    setInterval(function () { if (!editingOpenForId) refreshList(); }, 5000);
  }
})();
