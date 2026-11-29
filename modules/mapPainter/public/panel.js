(function () {
  // Map Painter - freehand/shape drawing on the map, organized into named
  // sessions. Runs in the base page's document (injected by the generic
  // module loader) so it can reach the global `map` instance directly, but
  // all its own logic lives here, in its own module folder.

  function start() {
    var API = '/api/modules/mapPainter';
    var map = window.map;
    var ZOOM_TOLERANCE_LOW_DEFAULT = 5; // fallback for an older saved session with no zoomToleranceLow of its own

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.cssText = 'position:absolute; top:0; left:0; width:100%; height:100%; pointer-events:none; z-index:6;';
    map.getCanvasContainer().appendChild(svg);

    var sessions = [];
    var sessionActive = false;
    var draftStrokes = [];
    var tool = 'pen';
    var drawing = null;
    var canvasEl = map.getCanvasContainer();

    function colorEl() { return document.getElementById('mapPainterColor'); }
    function widthEl() { return document.getElementById('mapPainterWidth'); }
    function textInputEl() { return document.getElementById('mapPainterTextInput'); }

    var textSizeSlider = document.getElementById('mapPainterTextSizeSlider');
    var textSizeNumber = document.getElementById('mapPainterTextSizeNumber');
    textSizeSlider.addEventListener('input', function () { textSizeNumber.value = textSizeSlider.value; });
    textSizeNumber.addEventListener('input', function () {
      var v = Math.max(8, Math.min(72, parseInt(textSizeNumber.value, 10) || 16));
      textSizeSlider.value = v;
    });

    // ----- rendering -----

    function projectAll(points) {
      return points.map(function (ll) { return map.project(ll); });
    }

    function drawStroke(s) {
      var pts = projectAll(s.points);
      if (s.type === 'pen' || s.type === 'line') {
        var poly = document.createElementNS('http://www.w3.org/2000/svg', s.type === 'pen' ? 'polyline' : 'line');
        if (s.type === 'pen') {
          poly.setAttribute('points', pts.map(function (p) { return p.x + ',' + p.y; }).join(' '));
          poly.setAttribute('fill', 'none');
        } else {
          poly.setAttribute('x1', pts[0].x); poly.setAttribute('y1', pts[0].y);
          poly.setAttribute('x2', pts[1].x); poly.setAttribute('y2', pts[1].y);
        }
        poly.setAttribute('stroke', s.color);
        poly.setAttribute('stroke-width', s.width);
        poly.setAttribute('stroke-linecap', 'round');
        poly.setAttribute('stroke-linejoin', 'round');
        svg.appendChild(poly);
      } else if (s.type === 'rect') {
        var rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        var x = Math.min(pts[0].x, pts[1].x), y = Math.min(pts[0].y, pts[1].y);
        rect.setAttribute('x', x); rect.setAttribute('y', y);
        rect.setAttribute('width', Math.abs(pts[1].x - pts[0].x));
        rect.setAttribute('height', Math.abs(pts[1].y - pts[0].y));
        rect.setAttribute('fill', 'none');
        rect.setAttribute('stroke', s.color);
        rect.setAttribute('stroke-width', s.width);
        svg.appendChild(rect);
      } else if (s.type === 'circle') {
        var circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        var r = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        circle.setAttribute('cx', pts[0].x); circle.setAttribute('cy', pts[0].y); circle.setAttribute('r', r);
        circle.setAttribute('fill', 'none');
        circle.setAttribute('stroke', s.color);
        circle.setAttribute('stroke-width', s.width);
        svg.appendChild(circle);
      } else if (s.type === 'triangle') {
        var x0 = pts[0].x, y0 = pts[0].y, x1 = pts[1].x, y1 = pts[1].y;
        var tri = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        tri.setAttribute('points', [(x0 + x1) / 2 + ',' + y0, x0 + ',' + y1, x1 + ',' + y1].join(' '));
        tri.setAttribute('fill', 'none');
        tri.setAttribute('stroke', s.color);
        tri.setAttribute('stroke-width', s.width);
        svg.appendChild(tri);
      } else if (s.type === 'text') {
        var text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
        text.setAttribute('x', pts[0].x); text.setAttribute('y', pts[0].y);
        text.setAttribute('fill', s.color);
        text.setAttribute('font-size', s.fontSize || (8 + parseInt(s.width, 10) * 2));
        text.setAttribute('font-family', 'Segoe UI, sans-serif');
        text.textContent = s.text || '';
        svg.appendChild(text);
      }
    }

    function redraw() {
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      var zoom = map.getZoom();
      sessions.forEach(function (sess) {
        if (!sess.visible) return;
        // Each session has its own low (zoomed OUT) and high (zoomed IN)
        // tolerance, set when it's saved and adjustable later via right-click
        // - not a single shared tolerance, since what counts as "too far out
        // to be useful" or "fine to keep showing even zoomed way in" varies
        // per drawing. A missing field (an older saved session) falls back
        // to the same defaults the server uses for a new one. High is "no
        // upper limit" when null/undefined - more detail is never on its own
        // a reason to hide something.
        var low = typeof sess.zoomToleranceLow === 'number' ? sess.zoomToleranceLow : ZOOM_TOLERANCE_LOW_DEFAULT;
        var high = (sess.zoomToleranceHigh === null || sess.zoomToleranceHigh === undefined) ? null : sess.zoomToleranceHigh;
        if (sess.zoomLevel - zoom > low) return;
        if (high !== null && zoom - sess.zoomLevel > high) return;
        sess.strokes.forEach(drawStroke);
      });
      draftStrokes.forEach(drawStroke);
      if (drawing) drawStroke(drawing);
    }

    // ----- drawing input -----

    function screenToLngLat(e) {
      var rect = canvasEl.getBoundingClientRect();
      return map.unproject([e.clientX - rect.left, e.clientY - rect.top]);
    }

    function distToSegment(p, a, b) {
      var A = map.project(a), B = map.project(b);
      var dx = B.x - A.x, dy = B.y - A.y;
      var lenSq = dx * dx + dy * dy;
      var t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - A.x) * dx + (p.y - A.y) * dy) / lenSq));
      var cx = A.x + t * dx, cy = A.y + t * dy;
      return Math.hypot(p.x - cx, p.y - cy);
    }

    function eraseNear(e) {
      var rect = canvasEl.getBoundingClientRect();
      var p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      var hitIndex = -1, hitDist = 14;
      draftStrokes.forEach(function (s, i) {
        var pts = s.points;
        for (var j = 0; j < pts.length - 1; j++) {
          var d = distToSegment(p, pts[j], pts[j + 1]);
          if (d < hitDist) { hitIndex = i; hitDist = d; }
        }
      });
      if (hitIndex !== -1) {
        draftStrokes.splice(hitIndex, 1);
        redraw();
      }
    }

    // Middle-mouse pan - map.dragPan is disabled for the whole session (so left-
    // drag draws instead of panning the map), and MapLibre's own dragPan only
    // ever responds to the left button anyway, so there's otherwise no way to
    // move the map at all without ending the session. Implemented by hand:
    // panBy() the same pixel delta the cursor moved, each frame, like a normal
    // drag-to-pan would.
    var middlePanning = false, middlePanLastX = 0, middlePanLastY = 0;
    canvasEl.addEventListener('mousedown', function (e) {
      if (!sessionActive) return;
      if (e.button === 1) {
        e.preventDefault();
        middlePanning = true;
        middlePanLastX = e.clientX;
        middlePanLastY = e.clientY;
        return;
      }
      if (e.button !== 0) return; // left only draws; right is left unused/neutral
      if (tool === 'eraser') { eraseNear(e); return; }

      var ll = screenToLngLat(e);
      var color = colorEl().value, width = parseInt(widthEl().value, 10);

      if (tool === 'text') {
        var txt = textInputEl().value;
        if (!txt) return;
        var fontSize = parseInt(textSizeNumber.value, 10) || 16;
        draftStrokes.push({ type: 'text', color: color, width: width, points: [[ll.lng, ll.lat]], text: txt, fontSize: fontSize });
        redraw();
        return;
      }

      drawing = { type: tool, color: color, width: width, points: [[ll.lng, ll.lat]] };
      if (tool !== 'pen') drawing.points.push([ll.lng, ll.lat]);
    });

    canvasEl.addEventListener('mousemove', function (e) {
      if (middlePanning) {
        var dx = e.clientX - middlePanLastX;
        var dy = e.clientY - middlePanLastY;
        middlePanLastX = e.clientX;
        middlePanLastY = e.clientY;
        map.panBy([-dx, -dy], { animate: false });
        return;
      }
      if (!drawing) return;
      var ll = screenToLngLat(e);
      if (drawing.type === 'pen') drawing.points.push([ll.lng, ll.lat]);
      else drawing.points[1] = [ll.lng, ll.lat];
      redraw();
    });

    window.addEventListener('mouseup', function (e) {
      if (e.button === 1) { middlePanning = false; return; }
      if (!drawing) return;
      if (drawing.points.length >= 2) draftStrokes.push(drawing);
      drawing = null;
      redraw();
    });

    map.on('move', redraw);
    map.on('zoom', redraw);

    // ----- tool/color/width UI -----

    document.querySelectorAll('#mapPainterTools button').forEach(function (btn) {
      btn.addEventListener('click', function () {
        tool = btn.getAttribute('data-tool');
        document.querySelectorAll('#mapPainterTools button').forEach(function (b) {
          b.style.color = (b === btn) ? 'var(--accent)' : 'var(--dim)';
        });
        document.getElementById('mapPainterTextRow').style.display = (tool === 'text') ? 'flex' : 'none';
        canvasEl.style.cursor = (tool === 'eraser') ? 'not-allowed' : (sessionActive ? 'crosshair' : '');
      });
    });

    // ----- session start/end -----

    var sessionBtn = document.getElementById('mapPainterSessionBtn');
    sessionBtn.addEventListener('click', function () {
      if (!sessionActive) {
        sessionActive = true;
        draftStrokes = [];
        map.dragPan.disable();
        sessionBtn.textContent = 'End session';
        sessionBtn.style.background = '#9c3a3a';
        canvasEl.style.cursor = (tool === 'eraser') ? 'not-allowed' : 'crosshair';
      } else {
        map.dragPan.enable();
        canvasEl.style.cursor = '';
        if (draftStrokes.length === 0) {
          sessionActive = false;
          sessionBtn.textContent = 'Start session';
          sessionBtn.style.background = '#2e7d46';
          return;
        }
        var name = prompt('Name this session:', 'Session ' + (sessions.length + 1));
        if (!name) { name = 'Session ' + (sessions.length + 1); }
        var lowStr = prompt('Stay visible zooming OUT this many levels (0 or more):', String(ZOOM_TOLERANCE_LOW_DEFAULT));
        var low = parseFloat(lowStr);
        if (isNaN(low) || low < 0) low = ZOOM_TOLERANCE_LOW_DEFAULT;
        var highStr = prompt('Stay visible zooming IN this many levels (leave blank for no limit):', '');
        var high = highStr === null || highStr.trim() === '' ? null : parseFloat(highStr);
        if (high !== null && (isNaN(high) || high < 0)) high = null;
        fetch(API + '/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name, zoomLevel: map.getZoom(), strokes: draftStrokes, zoomToleranceLow: low, zoomToleranceHigh: high })
        }).then(function (r) { return r.json(); }).then(function (session) {
          sessions.push(session);
          draftStrokes = [];
          sessionActive = false;
          sessionBtn.textContent = 'Start session';
          sessionBtn.style.background = '#2e7d46';
          renderSessionList();
          redraw();
        });
      }
    });

    // ----- session list + context menu -----

    var menu = document.getElementById('mapPainterContextMenu');
    var menuTargetId = null;

    function renderSessionList() {
      var list = document.getElementById('mapPainterSessionList');
      if (sessions.length === 0) {
        list.innerHTML = '<div style="color:var(--dim);">No sessions saved yet.</div>';
        return;
      }
      list.innerHTML = sessions.map(function (s) {
        var low = typeof s.zoomToleranceLow === 'number' ? s.zoomToleranceLow : ZOOM_TOLERANCE_LOW_DEFAULT;
        var high = (s.zoomToleranceHigh === null || s.zoomToleranceHigh === undefined) ? '∞' : s.zoomToleranceHigh;
        return '<div class="mapPainterSessionRow" data-id="' + s.id + '" style="padding:3px 2px; cursor:pointer; ' +
          (s.visible ? '' : 'opacity:0.45;') + '">' + s.name + ' <span style="color:var(--dim); font-size:10px;">(zoom ' + s.zoomLevel.toFixed(1) + ', -' + low + '/+' + high + ')</span></div>';
      }).join('');
      list.querySelectorAll('.mapPainterSessionRow').forEach(function (row) {
        row.addEventListener('contextmenu', function (e) {
          e.preventDefault();
          menuTargetId = row.getAttribute('data-id');
          menu.style.left = e.pageX + 'px';
          menu.style.top = e.pageY + 'px';
          menu.style.display = 'block';
        });
      });
    }

    function findSession(id) { return sessions.find(function (s) { return s.id === id; }); }

    function updateSession(id, patch) {
      return fetch(API + '/sessions/' + id, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      }).then(function (r) { return r.json(); });
    }

    menu.querySelectorAll('[data-action]').forEach(function (item) {
      item.addEventListener('click', function () {
        var action = item.getAttribute('data-action');
        var session = findSession(menuTargetId);
        menu.style.display = 'none';
        if (!session) return;

        if (action === 'toggleVisible') {
          session.visible = !session.visible;
          updateSession(session.id, { visible: session.visible }).then(function () { renderSessionList(); redraw(); });
        } else if (action === 'center') {
          var lons = [], lats = [];
          session.strokes.forEach(function (s) { s.points.forEach(function (p) { lons.push(p[0]); lats.push(p[1]); }); });
          if (lons.length) {
            map.fitBounds([[Math.min.apply(null, lons), Math.min.apply(null, lats)], [Math.max.apply(null, lons), Math.max.apply(null, lats)]], { padding: 60 });
          }
        } else if (action === 'setZoom') {
          session.zoomLevel = map.getZoom();
          updateSession(session.id, { zoomLevel: session.zoomLevel }).then(function () { renderSessionList(); redraw(); });
        } else if (action === 'setZoomTolerance') {
          var curLow = typeof session.zoomToleranceLow === 'number' ? session.zoomToleranceLow : ZOOM_TOLERANCE_LOW_DEFAULT;
          var curHigh = (session.zoomToleranceHigh === null || session.zoomToleranceHigh === undefined) ? '' : String(session.zoomToleranceHigh);
          var newLowStr = prompt('Stay visible zooming OUT this many levels (0 or more):', String(curLow));
          if (newLowStr === null) return;
          var newLow = parseFloat(newLowStr);
          if (isNaN(newLow) || newLow < 0) newLow = curLow;
          var newHighStr = prompt('Stay visible zooming IN this many levels (leave blank for no limit):', curHigh);
          if (newHighStr === null) return;
          var newHigh = newHighStr.trim() === '' ? null : parseFloat(newHighStr);
          if (newHigh !== null && (isNaN(newHigh) || newHigh < 0)) newHigh = null;
          session.zoomToleranceLow = newLow;
          session.zoomToleranceHigh = newHigh;
          updateSession(session.id, { zoomToleranceLow: newLow, zoomToleranceHigh: newHigh }).then(function () { renderSessionList(); redraw(); });
        } else if (action === 'rename') {
          var newName = prompt('Rename session:', session.name);
          if (newName) {
            session.name = newName;
            updateSession(session.id, { name: newName }).then(function () { renderSessionList(); });
          }
        } else if (action === 'delete') {
          if (confirm('Delete session "' + session.name + '"? This cannot be undone.')) {
            fetch(API + '/sessions/' + session.id, { method: 'DELETE' }).then(function () {
              sessions = sessions.filter(function (s) { return s.id !== session.id; });
              renderSessionList();
              redraw();
            });
          }
        }
      });
    });

    window.addEventListener('click', function (e) {
      if (!menu.contains(e.target)) menu.style.display = 'none';
    });

    fetch(API + '/sessions').then(function (r) { return r.json(); }).then(function (data) {
      sessions = data;
      renderSessionList();
      redraw();
    });
  }

  if (window.map) start();
  else window.addEventListener('allmap:mapReady', start);
})();
