(function () {
  if (window.map) start();
  else window.addEventListener('allmap:mapReady', start);

  function start() {
    var API = '/api/modules/audioRouting';

    var inputSel = document.getElementById('audioRoutingRxInput');
    var outputSel = document.getElementById('audioRoutingRxOutput');
    var volumeEl = document.getElementById('audioRoutingRxVolume');
    var autoEl = document.getElementById('audioRoutingRxAuto');
    var toggleBtn = document.getElementById('audioRoutingRxToggle');
    var statusEl = document.getElementById('audioRoutingRxStatus');
    var permNote = document.getElementById('audioRoutingPermNote');

    var settings = { rxInputLabel: '', rxOutputLabel: '', rxVolume: 100, rxAutoStart: false };
    var running = false;
    var audioCtx = null, stream = null, gainNode = null, sinkEl = null;

    function setStatus(msg, isError) {
      statusEl.textContent = msg;
      statusEl.style.color = isError ? '#ff9a9a' : 'var(--dim)';
    }

    function saveSettings() {
      settings.rxInputLabel = inputSel.selectedOptions[0] ? inputSel.selectedOptions[0].textContent : '';
      settings.rxOutputLabel = outputSel.value ? (outputSel.selectedOptions[0] ? outputSel.selectedOptions[0].textContent : '') : '';
      settings.rxVolume = parseInt(volumeEl.value, 10);
      settings.rxAutoStart = autoEl.checked;
      fetch(API + '/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) }).catch(function () {});
    }

    // Device labels are blank until the page has been granted audio-input
    // permission once (browser privacy rule) - after the first Start they
    // fill in. Saved choices are matched by label, since deviceIds change
    // between browser profiles/reboots but "Line (USB AUDIO CODEC)" doesn't.
    function refreshDevices() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        setStatus('This browser has no audio device access.', true);
        return Promise.resolve();
      }
      return navigator.mediaDevices.enumerateDevices().then(function (devs) {
        var inputs = devs.filter(function (d) { return d.kind === 'audioinput'; });
        var outputs = devs.filter(function (d) { return d.kind === 'audiooutput'; });
        var anyLabels = devs.some(function (d) { return d.label; });
        permNote.style.display = anyLabels ? 'none' : 'block';

        inputSel.innerHTML = '';
        inputs.forEach(function (d, i) {
          var o = document.createElement('option');
          o.value = d.deviceId;
          o.textContent = d.label || ('Input ' + (i + 1));
          if (settings.rxInputLabel && d.label === settings.rxInputLabel) o.selected = true;
          inputSel.appendChild(o);
        });
        // Prefer the radio's codec automatically the first time, if nothing is saved yet.
        if (!settings.rxInputLabel) {
          Array.prototype.forEach.call(inputSel.options, function (o) { if (/USB AUDIO\s+CODEC/i.test(o.textContent)) o.selected = true; });
        }

        outputSel.innerHTML = '<option value="">default speakers</option>';
        outputs.forEach(function (d, i) {
          var o = document.createElement('option');
          o.value = d.deviceId;
          o.textContent = d.label || ('Output ' + (i + 1));
          if (settings.rxOutputLabel && d.label === settings.rxOutputLabel) o.selected = true;
          outputSel.appendChild(o);
        });
      });
    }

    // Slider 100 = 2x (200%), plain gain only. A limiter was tried after the gain
    // stage and it pumped audibly on radio noise (sounded choppy), so there is
    // deliberately no dynamics processing in this path - too much gain just
    // clips, and the slider is the fix for that.
    var MAX_GAIN = 2;
    function applyVolume() {
      var v = parseInt(volumeEl.value, 10);
      if (gainNode) gainNode.gain.value = (v / 100) * MAX_GAIN;
    }

    function stopListening() {
      running = false;
      if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
      if (sinkEl) { sinkEl.pause(); sinkEl.srcObject = null; sinkEl.remove(); sinkEl = null; }
      if (audioCtx) { audioCtx.close().catch(function () {}); audioCtx = null; }
      gainNode = null;
      toggleBtn.textContent = 'Start listening';
      toggleBtn.style.color = '#6effb0';
      setStatus('Stopped.');
    }

    function startListening() {
      // Instant feedback first; the real state follows.
      running = true;
      toggleBtn.textContent = 'Stop listening';
      toggleBtn.style.color = '#ff9a9a';
      setStatus('Starting...');

      var inputId = inputSel.value;
      // Radio audio is not a voice call: echo cancellation / noise
      // suppression / auto gain would chew it up, so all three are forced
      // off. The input is passed through as-is, only the volume applies.
      var constraints = {
        audio: {
          deviceId: inputId ? { exact: inputId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1
        }
      };
      navigator.mediaDevices.getUserMedia(constraints).then(function (s) {
        if (!running) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s;
        audioCtx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
        var src = audioCtx.createMediaStreamSource(stream);
        gainNode = audioCtx.createGain();
        var dest = audioCtx.createMediaStreamDestination();
        src.connect(gainNode);
        gainNode.connect(dest);
        applyVolume();

        // Playback goes through an <audio> element rather than
        // audioCtx.destination so the output device can be chosen
        // (setSinkId) - the context itself always plays to the default.
        sinkEl = document.createElement('audio');
        sinkEl.autoplay = true;
        sinkEl.srcObject = dest.stream;
        sinkEl.style.display = 'none';
        document.body.appendChild(sinkEl);
        var sinkPromise = (outputSel.value && typeof sinkEl.setSinkId === 'function') ? sinkEl.setSinkId(outputSel.value) : Promise.resolve();
        return sinkPromise.then(function () { return sinkEl.play(); }).then(function () {
          var inLabel = inputSel.selectedOptions[0] ? inputSel.selectedOptions[0].textContent : 'input';
          var outLabel = outputSel.value && outputSel.selectedOptions[0] ? outputSel.selectedOptions[0].textContent : 'default speakers';
          setStatus('Listening: ' + inLabel + ' → ' + outLabel);
          // Labels become available after permission - refresh so the lists show names.
          refreshDevices().then(saveSettings);
        });
      }).catch(function (err) {
        stopListening();
        setStatus('Could not start: ' + (err && err.message ? err.message : err), true);
      });
    }

    toggleBtn.addEventListener('click', function () { if (running) stopListening(); else startListening(); });
    volumeEl.addEventListener('input', applyVolume);
    volumeEl.addEventListener('change', saveSettings);
    autoEl.addEventListener('change', saveSettings);
    inputSel.addEventListener('change', function () { saveSettings(); if (running) { stopListening(); startListening(); } });
    outputSel.addEventListener('change', function () {
      saveSettings();
      if (running && sinkEl && typeof sinkEl.setSinkId === 'function') {
        sinkEl.setSinkId(outputSel.value || '').catch(function (e) { setStatus('Output change failed: ' + e.message, true); });
      }
    });
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', function () { refreshDevices(); });
    }

    fetch(API + '/settings').then(function (r) { return r.json(); }).then(function (s) {
      settings = Object.assign(settings, s || {});
      volumeEl.value = settings.rxVolume;
      autoEl.checked = !!settings.rxAutoStart;
      applyVolume();
      return refreshDevices();
    }).then(function () {
      setStatus('Ready.');
      if (settings.rxAutoStart) startListening();
    }).catch(function () { refreshDevices(); setStatus('Ready.'); });
  }
})();
