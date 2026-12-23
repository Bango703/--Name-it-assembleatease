/*
 * Live Ops "On the way" map (owner, 2026-12-22).
 *
 * Draws the server's enRouteMap (api/_en-route-location.js buildEnRouteMap)
 * exactly as sent. Every active job at the On the way stage is in one of its
 * two lists: `pins` (the Easer chose to share and their phone sent a position)
 * or `withoutLocation`. The count line is the length of those two lists, and
 * this file drops nothing from either (CLAUDE.md: a count and the list it
 * summarizes are one thing). Labels, freshness and the estimate are the
 * server's; nothing here measures time or distance.
 *
 * The pins are the only place an Easer's position reaches the owner. Only the
 * latest point exists, so there is no route to draw, and no line is drawn
 * between an Easer and the job address.
 *
 * Map: Leaflet 1.9.4, self-hosted in owner/assets/vendor/leaflet (as the
 * Market Demand map), OpenStreetMap tiles with attribution. When Leaflet cannot
 * load, the list below the map still names every job.
 */
(function () {
  'use strict';

  var UUID = /^[0-9a-f-]{36}$/i;
  var state = { map: null, layers: null, key: null, open: null, bound: false };

  function el(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Non-empty parts joined with a middle dot. A loop, not a filter: this file
  // never filters what the server sent.
  function joined(parts, sep) {
    var out = [];
    for (var i = 0; i < parts.length; i += 1) if (parts[i]) out.push(String(parts[i]));
    return out.join(sep);
  }
  function list(value) { return Array.isArray(value) ? value : []; }

  function ensureMap() {
    if (state.map) return state.map;
    var host = el('ops-enroute-map');
    var L = window.L;
    if (!host) return null;
    if (!L || typeof L.map !== 'function') {
      host.hidden = true;
      return null;
    }
    var map = L.map(host, { zoomControl: false, attributionControl: true, minZoom: 5, maxZoom: 17, worldCopyJump: false });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    }).addTo(map);
    state.layers = {
      destinations: L.layerGroup().addTo(map),
      easers: L.layerGroup().addTo(map),
    };
    state.map = map;
    return map;
  }

  function pinKey(pins) {
    var ids = [];
    for (var i = 0; i < pins.length; i += 1) ids.push(String(pins[i].bookingId || ''));
    return ids.sort().join('|');
  }

  function drawMap(pins) {
    var host = el('ops-enroute-map');
    if (!host) return;
    if (!pins.length) {
      host.hidden = true;
      return;
    }
    host.hidden = false;
    var map = ensureMap();
    if (!map) return;
    var L = window.L;
    map.invalidateSize();
    state.layers.easers.clearLayers();
    state.layers.destinations.clearLayers();
    var points = [];
    for (var i = 0; i < pins.length; i += 1) {
      var pin = pins[i];
      var lat = Number(pin.lat);
      var lng = Number(pin.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      var tip = joined([pin.assemblerName || 'Easer', pin.ref, pin.lastSeenLabel, pin.etaText], ' · ');
      L.circleMarker([lat, lng], { radius: 8, className: pin.stale ? 'er-easer er-easer-stale' : 'er-easer' })
        .bindTooltip(esc(tip), { direction: 'top' })
        .addTo(state.layers.easers);
      points.push([lat, lng]);
      var dest = pin.destination;
      if (dest && Number.isFinite(Number(dest.lat)) && Number.isFinite(Number(dest.lng))) {
        L.circleMarker([Number(dest.lat), Number(dest.lng)], { radius: 6, className: 'er-dest' })
          .bindTooltip(esc(joined([pin.ref, 'Job address'], ' · ')), { direction: 'top' })
          .addTo(state.layers.destinations);
        points.push([Number(dest.lat), Number(dest.lng)]);
      }
    }
    // Fit once, and again only when the set of jobs changes, so the owner's
    // own pan and zoom survive the 30-second refresh.
    var key = pinKey(pins);
    if (key !== state.key && points.length) {
      state.key = key;
      if (points.length === 1) map.setView(points[0], 13);
      else map.fitBounds(points, { padding: [28, 28], maxZoom: 14 });
    }
  }

  function rowHtml(row, sub) {
    var id = UUID.test(String(row.bookingId || '')) ? row.bookingId : '';
    return '<li><button type="button" class="er-row"' + (id ? ' data-er-open="' + esc(id) + '"' : ' disabled') + '>'
      + '<span class="er-row-name">' + esc(row.assemblerName || 'Easer') + '</span>'
      + ' &middot; ' + esc(row.service || '') + (row.isTest ? ' <span class="c-tag">Test</span>' : '')
      + ' <span class="c-mono">' + esc(row.ref || '') + '</span>'
      + '<span class="er-row-sub">' + esc(sub) + '</span>'
      + '</button></li>';
  }

  function bind() {
    if (state.bound) return;
    var host = el('ops-enroute-list');
    if (!host) return;
    state.bound = true;
    host.addEventListener('click', function (event) {
      var button = event.target && event.target.closest ? event.target.closest('[data-er-open]') : null;
      if (!button) return;
      var id = button.getAttribute('data-er-open');
      if (id && UUID.test(id) && typeof state.open === 'function') state.open(id);
    });
  }

  /**
   * data: the Live Ops payload's enRouteMap. options.open(bookingId) opens a
   * booking. Hidden while the feature is off; shown with the server's note
   * when migration 148 is missing.
   */
  function render(data, options) {
    var panel = el('ops-enroute-panel');
    if (!panel) return;
    state.open = options && typeof options.open === 'function' ? options.open : state.open;
    var pins = list(data && data.pins);
    var without = list(data && data.withoutLocation);
    var total = pins.length + without.length;
    if (!data || data.enabled !== true || (!total && !data.note)) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    bind();

    // Unread or before migration 148, nobody is known to be without a
    // location: the count is the jobs on the way, and the note says why.
    var count = el('ops-enroute-count');
    if (count && data.available === true) count.textContent = pins.length + ' on the map · ' + without.length + ' without a location';
    else if (count) count.textContent = total + ' on the way';

    var note = el('ops-enroute-note');
    var mapFailed = pins.length > 0 && !(window.L && typeof window.L.map === 'function');
    var noteText = joined([data.note, mapFailed ? 'The map could not load. Every job on the way is listed below.' : ''], ' ');
    if (note) {
      note.textContent = noteText;
      note.hidden = !noteText;
    }

    drawMap(pins);

    var rows = [];
    for (var i = 0; i < pins.length; i += 1) {
      var pin = pins[i];
      rows.push(rowHtml(pin, joined([pin.lastSeenLabel, pin.etaText, pin.etaSourceLabel, pin.accuracyLabel], ' · ')));
    }
    for (var j = 0; j < without.length; j += 1) rows.push(rowHtml(without[j], without[j].label || ''));
    var host = el('ops-enroute-list');
    if (host) host.innerHTML = rows.length ? '<ul class="er-rows">' + rows.join('') + '</ul>' : '';

    var foot = el('ops-enroute-footnote');
    if (foot) foot.textContent = data.footnote || '';
  }

  window.OwnerEnRouteMap = {
    render: render,
    _state: state,
  };
})();
