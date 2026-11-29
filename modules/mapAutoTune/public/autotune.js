// Map Auto Tune - right-click an airport frequency (in the airport popup) or
// a repeater popup on the map, pick a radio, and it gets set up: frequency
// and mode, and for repeaters also shift, offset and tone. It never keys the
// transmitter; you transmit yourself, the normal way.
//
// No panel. Everything goes through two generic hooks:
//   - the base map's window.allmapPopupActions (menu items on popups)
//   - Radio Control's HTTP API (radio list, CAT profiles, POST .../cat)
// Which radios can do a given job is decided from each radio's CAT profile
// file - nothing here names a radio model:
//   - frequency inside catCommands.setFrequencyRange
//   - "AM" (airband) / "FM" (repeaters) in catCommands.modeValues
//   - repeaters also need setRptShift + setRptShiftRoles (simplex/minus/plus),
//     setRptOffset, setToneMode + setToneModeRoles (off/ctcssEncode/
//     ctcssEncDec/dcsEncDec), and the matching tone in setCtcssToneValues or
//     code in setDcsCodeValues.
(function () {
  if (!window.allmapPopupActions) return;

  function getJson(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error(url + ' -> HTTP ' + r.status);
      return r.json();
    });
  }

  // Radio Control's route prefix comes from the module list, so it isn't
  // assumed; null when Radio Control isn't loaded or is stopped.
  function radioControlPrefix() {
    return getJson('/api/modules').then(function (mods) {
      var m = (mods || []).filter(function (x) { return x.id === 'radioControl'; })[0];
      return m && m.running ? (m.routePrefix || '/api/modules/radioControl') : null;
    });
  }

  function hasSet(cc, cmd) {
    return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']);
  }
  function inRange(cc, hz) {
    var r = cc.setFrequencyRange;
    return !Array.isArray(r) || (hz >= r[0] && hz <= r[1]);
  }
  function hasMode(cc, mode) {
    return hasSet(cc, 'setMode') && cc.modeValues && cc.modeValues[mode] !== undefined;
  }
  // A role ("minus", "ctcssEncode", ...) -> that profile's own choice key.
  function roleKey(cc, cmd, role) {
    var roles = cc[cmd + 'Roles'], vals = cc[cmd + 'Values'];
    var key = roles && roles[role];
    return key && vals && vals[key] !== undefined ? key : null;
  }
  function ctcssKey(cc, hz) {
    var vals = cc.setCtcssToneValues;
    if (!vals || !hasSet(cc, 'setCtcssTone')) return null;
    return Object.keys(vals).filter(function (k) { return Math.abs(parseFloat(k) - hz) < 0.05; })[0] || null;
  }
  function dcsKey(cc, code) {
    var vals = cc.setDcsCodeValues;
    if (!vals || !hasSet(cc, 'setDcsCode')) return null;
    return Object.keys(vals).filter(function (k) { return parseInt(k.replace(/\D/g, ''), 10) === code; })[0] || null;
  }

  function fmtMhz(hz) {
    var s = (hz / 1e6).toFixed(4);
    return s.replace(/0$/, '');
  }
  function fmtOffset(hz) {
    return hz >= 1e6 ? (hz / 1e6) + ' MHz' : (hz / 1e3) + ' kHz';
  }

  // Each plan: { steps: [[command, value], ...], summary } or null when this
  // radio can't do it.
  function airportPlan(cc, ctx) {
    var hz = Math.round(ctx.mhz * 1e6);
    if (!hasSet(cc, 'setFrequency') || !inRange(cc, hz) || !hasMode(cc, 'AM')) return null;
    return { steps: [['setFrequency', hz], ['setMode', 'AM']], summary: fmtMhz(hz) + ' AM' };
  }

  function repeaterPlan(cc, r) {
    var hz = Math.round(r.outFreq * 1e6);
    if (!hasSet(cc, 'setFrequency') || !inRange(cc, hz) || !hasMode(cc, 'FM')) return null;
    var steps = [['setFrequency', hz], ['setMode', 'FM']];
    var parts = [fmtMhz(hz) + ' FM'];

    var diff = Math.round((r.inFreq - r.outFreq) * 1e6);
    var shift = Math.abs(diff) < 100 ? 'simplex' : (diff < 0 ? 'minus' : 'plus');
    var shiftKey = roleKey(cc, 'setRptShift', shift);
    if (!shiftKey) return null;
    steps.push(['setRptShift', shiftKey]);
    if (shift === 'simplex') {
      parts.push('simplex');
    } else {
      if (!hasSet(cc, 'setRptOffset')) return null;
      steps.push(['setRptOffset', Math.abs(diff)]);
      parts.push((shift === 'minus' ? '-' : '+') + fmtOffset(Math.abs(diff)));
    }

    var tone = String(r.tone || '').trim();
    var tsq = String(r.tsq || '').trim();
    var modeKey;
    if (/^D\d+$/i.test(tone)) {
      var code = parseInt(tone.slice(1), 10);
      var dk = dcsKey(cc, code);
      modeKey = roleKey(cc, 'setToneMode', 'dcsEncDec');
      if (!dk || !modeKey) return null;
      steps.push(['setDcsCode', dk], ['setToneMode', modeKey]);
      parts.push('DCS ' + tone.toUpperCase());
    } else if (isFinite(parseFloat(tone))) {
      var hzTone = parseFloat(tone);
      var tk = ctcssKey(cc, hzTone);
      var squelch = isFinite(parseFloat(tsq)) && Math.abs(parseFloat(tsq) - hzTone) < 0.05;
      modeKey = roleKey(cc, 'setToneMode', squelch ? 'ctcssEncDec' : 'ctcssEncode');
      if (!tk || !modeKey) return null;
      steps.push(['setCtcssTone', tk], ['setToneMode', modeKey]);
      parts.push('tone ' + hzTone.toFixed(1) + (squelch ? ' (tone squelch)' : ''));
    } else {
      modeKey = roleKey(cc, 'setToneMode', 'off');
      if (!modeKey) return null;
      steps.push(['setToneMode', modeKey]);
      parts.push('no tone');
    }
    return { steps: steps, summary: parts.join(', ') };
  }

  // --- small status message at the bottom of the screen ---
  var toastEl = document.createElement('div');
  toastEl.style.cssText = 'position:fixed; left:50%; bottom:24px; transform:translateX(-50%); z-index:1005; display:none; background:#16222f; border:1px solid #3a5a78; border-radius:4px; padding:8px 14px; font-size:12px; color:#cde; max-width:80vw;';
  document.body.appendChild(toastEl);
  var toastTimer = null;
  function toast(msg, isError, sticky) {
    toastEl.textContent = msg;
    toastEl.style.borderColor = isError ? '#9c3a3a' : '#3a5a78';
    toastEl.style.color = isError ? '#ff9a9a' : '#cde';
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    if (!sticky) toastTimer = setTimeout(function () { toastEl.style.display = 'none'; }, isError ? 7000 : 4000);
  }

  function runPlan(prefix, radio, plan) {
    toast('Tuning ' + radio.name + ': ' + plan.summary + '...', false, true);
    var i = 0;
    function next() {
      if (i >= plan.steps.length) { toast(radio.name + ' tuned: ' + plan.summary); return; }
      var step = plan.steps[i++];
      fetch(prefix + '/radios/' + encodeURIComponent(radio.id) + '/cat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: step[0], value: step[1] })
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) {
          if (!r.ok) throw new Error(step[0] + ': ' + (b.error || ('HTTP ' + r.status)));
          next();
        });
      }).catch(function (e) { toast(radio.name + ' auto tune failed - ' + e.message, true); });
    }
    next();
  }

  window.allmapPopupActions.register(function (ctx) {
    if (ctx.kind !== 'airportFrequency' && ctx.kind !== 'repeater') return [];
    return radioControlPrefix().then(function (prefix) {
      if (!prefix) return [{ label: 'Auto tune: Radio Control is not running', disabled: true }];
      return Promise.all([getJson(prefix + '/radios'), getJson(prefix + '/catProfiles')]).then(function (res) {
        var radios = res[0] || [], profiles = res[1] || [];
        var items = [];
        radios.forEach(function (radio) {
          if (!radio.connected || !radio.catProfile) return;
          var profile = profiles.filter(function (p) { return p.id === radio.catProfile; })[0];
          var cc = profile && profile.catCommands;
          if (!cc) return;
          var plan = ctx.kind === 'airportFrequency' ? airportPlan(cc, ctx) : repeaterPlan(cc, ctx.repeater);
          if (!plan) return;
          items.push({
            label: 'Auto tune ' + radio.name,
            title: plan.summary,
            run: function () { runPlan(prefix, radio, plan); }
          });
        });
        if (!items.length) items.push({ label: 'Auto tune: no connected radio can tune this', disabled: true });
        return items;
      });
    }).catch(function (e) {
      return [{ label: 'Auto tune: ' + e.message, disabled: true }];
    });
  });
})();
