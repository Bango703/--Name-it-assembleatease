/*
 * Market Demand map (owner, 2026-11-30: "an actual real map with information").
 *
 * One screen: a map of Texas on the left, the area list and the selected
 * area's records on the right. Every number comes from /api/owner/market-demand
 * and every count opens the rows it counted (CLAUDE.md: a count and the list it
 * summarizes are one thing). This file decides nothing about coverage,
 * readiness or travel distance; it draws the server's verdicts:
 *   market.activationStatus   area status (getActivationStatus on the server)
 *   market.point              area position (centre of its requests, server)
 *   row.lat / row.lng         ZIP point (zipLocation, the table dispatch uses)
 *   row.radiusMiles           the Easer's travel distance (easerTravelRadiusMiles)
 *   row.eligible              readiness (getEaserReadiness)
 *
 * Map: Leaflet 1.9.4, self-hosted in owner/assets/vendor/leaflet (BSD-2-Clause),
 * OpenStreetMap tiles with attribution. When Leaflet or the tiles cannot load,
 * the list still carries every figure.
 */
(function () {
  'use strict';

  var METRES_PER_MILE = 1609.344;
  var TEXAS_BOUNDS = [[25.84, -106.65], [36.5, -93.51]];
  var HOUSTON_KEY = 'houston';

  // Server status -> [chip tone, label, one-line meaning]. Labels only; the
  // status itself is decided by getActivationStatus in api/owner/market-demand.js.
  var STATUS = {
    'READY': ['ok', 'Ready', 'Three or more ready Easers.'],
    'LIMITED COVERAGE': ['warn', 'Limited coverage', 'One or two ready Easers.'],
    'OWNER ASSIGNMENT': ['warn', 'You assign', 'Jobs here are waiting for you to assign an Easer.'],
    'COVERAGE NEEDED': ['bad', 'Needs Easers', 'No ready Easers in this area.'],
    'READY TO REVIEW': ['warn', 'Ready to review', 'Enough requests or Easers to review this area.'],
    'WATCH': ['brand', 'Watch', 'Requests here and Easers interested, none ready yet.'],
    'COLLECTING DEMAND': ['info', 'Collecting demand', 'Requests are being recorded.'],
    'LOCATION REVIEW': ['info', 'Check location', 'A recorded city, state or ZIP needs checking.'],
    'COVERAGE UNVERIFIED': ['info', 'Unverified', 'The recorded location cannot prove coverage.'],
    'SUPPLY UNAVAILABLE': ['bad', 'Easers unknown', 'Easer records could not be read. Counts are unknown, not zero.'],
  };

  var state = {
    data: null,
    view: { kind: 'overview' },
    reach: true,
    map: null,
    layers: null,
    dispatchCache: null,
    switchAsk: null,      // area whose switch is waiting for Confirm
    switchBusy: null,     // area whose switch is being saved
    switchMessage: null,  // { key, text, bad } after a save
  };

  function el(id) { return document.getElementById(id); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(cents) {
    var n = Number(cents);
    if (!Number.isFinite(n)) return '';
    return '$' + (n / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function sentence(value) {
    var text = String(value || '').replace(/_/g, ' ').trim().toLowerCase();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
  }
  function dateText(value) {
    if (!value) return 'Date not set';
    var parsed = new Date(/^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? value + 'T12:00:00Z' : value);
    if (Number.isNaN(parsed.getTime())) return String(value);
    return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function placed(row) { return row && Number.isFinite(Number(row.lat)) && Number.isFinite(Number(row.lng)) && row.lat !== null && row.lng !== null; }
  function statusOf(market) { return STATUS[String(market.activationStatus || '').toUpperCase()] || ['info', sentence(market.activationStatus) || 'Collecting demand', '']; }
  function chip(tone, label) { return '<span class="c-pill c-pill--' + esc(tone) + '">' + esc(label) + '</span>'; }

  function sources(data) {
    var status = data.sourceStatus || {};
    return {
      requests: status.requests !== 'unavailable',
      supply: data.supplyAvailable !== false,
      waitlist: data.waitlistAvailable !== false,
    };
  }
  function rows(data, key) { return ((data.summaryRows || {})[key]) || []; }
  function markets(data) { return Array.isArray(data.markets) ? data.markets : []; }
  function findMarket(key) {
    var list = state.data ? markets(state.data) : [];
    for (var i = 0; i < list.length; i++) if (list[i].marketKey === key) return list[i];
    return null;
  }
  // Market Demand is demand and the supply that can take it: an area counts
  // when it has requests or ready Easers (owner, 2026-12-03: rejected and
  // not-ready records live on the Easers page, not here).
  function hasActivity(market) {
    return (market.requestCount || 0) > 0 || (market.readyEasers || 0) > 0 || Boolean(market.locationIssue);
  }

  // ── Lists ────────────────────────────────────────────────────────────────
  // Total lists open from the overview figures and the records line. Each is
  // the server's summaryRows list; the figure shown is its length.
  var LISTS = {
    demand: { title: 'All requests', kind: 'demand', source: 'requests' },
    bookings: { title: 'Bookings', kind: 'demand', source: null },
    manualAssignment: { title: 'Waiting for you to assign', kind: 'demand', source: null },
    ready: { title: 'Ready Easers', kind: 'people', source: 'supply' },
    reviewRecords: { title: 'Locations to check', kind: 'people', source: 'supplyAndWaitlist' },
  };
  function listKnown(data, name) {
    var src = sources(data);
    var need = LISTS[name].source;
    if (need === 'requests') return src.requests;
    if (need === 'supply') return src.supply;
    if (need === 'supplyAndWaitlist') return src.supply && src.waitlist;
    return true;
  }

  function demandRowHtml(row, inGroup) {
    var ref = row.bookingId
      ? '<button type="button" class="md-link" data-demand-booking="' + esc(row.bookingId) + '">' + esc(row.requestRef || row.bookingId) + '</button>'
      : '<span class="md-ref">' + esc(row.requestRef || 'Request') + '</span>';
    // The tag says what became of it, decided on the server (row.tag, from
    // demandRowTag); the area's outcome lines count the same verdict.
    // Inside an outcome line the line already names it; the row does not repeat it.
    var tag = row.tag && !inGroup ? chip(row.tag.kind, row.tag.label) : '';
    var showStatus = row.recordType === 'booking' && row.status && row.outcome === 'open';
    var place = [row.city, row.zip].filter(Boolean).join(' ');
    var sub = [row.requestedService, dateText(row.requestedDate), place || 'Location not recorded'].filter(Boolean).join(' · ');
    var value = row.estimatedRevenue == null ? '<span class="md-row-muted">Not priced</span>' : '<span class="md-row-value">' + esc(money(row.estimatedRevenue)) + '</span>';
    return '<li class="md-row"><div class="md-row-top">' + ref
      + (row.customerName ? '<span class="md-row-name">' + esc(row.customerName) + '</span>' : '')
      + '<span class="md-row-end">' + value + tag + '</span></div>'
      + '<div class="md-row-sub">' + esc(sub) + (showStatus ? ' · ' + esc(sentence(row.status)) : '') + '</div>'
      + (row.outcome === 'closed' && row.loss && row.loss.detail ? '<div class="md-row-sub' + (row.loss.easerCaused ? ' md-bad-text' : '') + '">' + esc(row.loss.detail) + '</div>' : '')
      + '</li>';
  }

  function personRowHtml(row) {
    var easer = row.recordType !== 'waitlist';
    var name = easer
      ? '<button type="button" class="md-link" data-demand-easer="' + esc(row.id) + '">' + esc(row.name || 'Unnamed Easer') + '</button>'
      : '<span class="md-row-name md-row-strong">' + esc(row.name || 'Waitlist entry') + '</span>';
    var closed = easer && /^(rejected|suspended|deactivated|closed)$/.test(String(row.status || '').toLowerCase());
    var tag = !easer ? chip('info', 'Waitlist') : closed ? chip('info', sentence(row.status)) : row.eligible === true ? chip('ok', 'Ready') : chip('warn', 'Not ready');
    var location = [row.city, row.state, row.zip].filter(Boolean).join(', ');
    var facts = ['Recorded location: ' + (location || 'Not provided')];
    if (easer && row.radiusMiles) facts.push('Travels up to ' + row.radiusMiles + ' mi');
    if (easer && typeof row.isAvailable === 'boolean') facts.push('Availability ' + (row.isAvailable ? 'on' : 'off'));
    if (easer && row.applicationStatus && row.applicationStatus !== 'approved') facts.push('Application: ' + sentence(row.applicationStatus));
    if (!easer && row.status) facts.push(sentence(row.status));
    var needs = easer && Array.isArray(row.missingItems) && row.missingItems.length
      ? '<div class="md-row-sub">Needs: ' + esc(row.missingItems.join('; ')) + '</div>' : '';
    var issue = row.locationIssue ? '<div class="md-row-sub md-bad-text">' + esc(row.locationIssue) + '</div>' : '';
    var off = !placed(row) && location ? ' · Not on map' : '';
    return '<li class="md-row"><div class="md-row-top">' + name + '<span class="md-row-end">' + tag + '</span></div>'
      + '<div class="md-row-sub">' + esc(facts.join(' · ') + off) + '</div>' + needs + issue + '</li>';
  }

  function listHtml(list, kind, empty) {
    if (!list.length) return '<p class="md-empty">' + esc(empty || 'None in this snapshot.') + '</p>';
    var draw = kind === 'people' ? personRowHtml : kind === 'grouped' ? function (row) { return demandRowHtml(row, true); } : function (row) { return demandRowHtml(row, false); };
    return '<ul class="md-rows">' + list.map(draw).join('') + '</ul>';
  }

  // ── Panel: overview ──────────────────────────────────────────────────────
  function figure(label, value, list, known) {
    var shown = known === false ? 'Unknown' : String(value);
    var open = known !== false && list ? ' data-md-list="' + esc(list) + '"' : '';
    var tag = open ? 'button type="button"' : 'div';
    return '<' + tag + ' class="kpi md-figure' + (tag === 'div' ? ' is-static' : '') + '"' + open + '><span class="md-figure-value">' + esc(shown) + '</span><span class="md-figure-label">' + esc(label) + '</span></' + tag.split(' ')[0] + '>';
  }

  function areaRowHtml(market) {
    var st = statusOf(market);
    var src = state.data ? sources(state.data) : { supply: true };
    var bits = [plural(market.requestCount || 0, 'request', 'requests')];
    if (market.bookedCount) bits.push(plural(market.bookedCount, 'booking', 'bookings'));
    bits.push(src.supply && market.readyEasers != null ? plural(market.readyEasers, 'ready Easer', 'ready Easers') : 'Easers unknown');
    if (market.automaticDispatch) bits.push(market.automaticDispatch.automatic ? 'Automatic dispatch' : 'You assign');
    var offMap = market.point ? '' : '<span class="md-area-off">Not on map</span>';
    return '<li><button type="button" class="md-area" data-md-city="' + esc(market.marketKey) + '">'
      + '<span class="md-area-dot md-tone-' + esc(st[0]) + '" aria-hidden="true"></span>'
      + '<span class="md-area-main"><span class="md-area-name">' + esc(market.marketLabel || market.market || market.city || 'Area') + '</span>'
      + '<span class="md-area-sub">' + esc(bits.join(' · ')) + offMap + '</span></span>'
      + chip(st[0], st[1]) + '</button></li>';
  }

  function overviewHtml(data) {
    var s = data.summary || {};
    var src = sources(data);
    var html = '';
    if (data.setupNeeded) html += '<div class="v2-note is-warn">' + esc(data.setupMessage || 'Market demand tracking is not enabled yet.') + '</div>';
    if (Array.isArray(data.warnings) && data.warnings.length) {
      html += '<div class="v2-note is-warn">' + esc(data.warnings.join(' ')) + ' Missing counts are not zero.</div>';
    }
    html += '<div class="kpi-row is-inset md-figures">'
      + figure('Requests', rows(data, 'demand').length, 'demand', src.requests)
      + figure('Bookings', rows(data, 'bookings').length, 'bookings', true)
      + figure('You assign', rows(data, 'manualAssignment').length, 'manualAssignment', true)
      + figure('Ready Easers', rows(data, 'ready').length, 'ready', src.supply)
      + '</div>';
    var active = markets(data).filter(hasActivity).sort(function (a, b) {
      return (b.requestCount || 0) - (a.requestCount || 0)
        || (b.readyEasers || 0) - (a.readyEasers || 0)
        || String(a.marketLabel || '').localeCompare(String(b.marketLabel || ''));
    });
    var quiet = markets(data).filter(function (m) { return !hasActivity(m); });
    html += '<h4 class="md-h">Areas</h4>';
    html += active.length ? '<ul class="md-areas-list">' + active.map(areaRowHtml).join('') + '</ul>'
      : '<p class="md-empty">No requests or ready Easers yet.</p>';
    if (quiet.length) {
      html += '<details class="md-quiet"><summary>' + esc(plural(quiet.length, 'area', 'areas')) + ' with no requests or ready Easers yet</summary><p>'
        + quiet.map(function (m) {
          return '<button type="button" class="md-link" data-md-city="' + esc(m.marketKey) + '">' + esc(m.marketLabel || m.city) + '</button>';
        }).join(', ') + '</p></details>';
    }
    var records = [['reviewRecords', 'Locations to check']];
    html += '<div class="md-records-line">' + records.map(function (r) {
      var known = listKnown(data, r[0]);
      return known
        ? '<button type="button" class="md-link" data-md-list="' + r[0] + '">' + esc(r[1]) + ': ' + rows(data, r[0]).length + '</button>'
        : '<span>' + esc(r[1]) + ': Unknown</span>';
    }).join('') + '</div>';
    return html;
  }

  // ── Panel: one area ──────────────────────────────────────────────────────
  function fact(label, value) { return '<div><dt>' + esc(label) + '</dt><dd>' + esc(value) + '</dd></div>'; }

  function cityHtml(market, data) {
    var st = statusOf(market);
    var src = sources(data);
    var supply = market.supplyRows || {};
    var readyRows = supply.ready || [];
    var unknown = 'Unknown';
    // An area with nothing in it has no map position either; only records that
    // exist can be unplaceable.
    var hasRecords = (market.requestCount || 0) > 0 || (supply.all || []).length > 0 || (supply.waitlist || []).length > 0;
    var html = '<button type="button" class="md-back" data-md-back>All areas</button>'
      + '<div class="md-city-head"><h3>' + esc(market.marketLabel || market.city) + '</h3>' + chip(st[0], st[1]) + '</div>'
      + (st[2] ? '<p class="md-muted">' + esc(st[2]) + '</p>' : '')
      + (market.locationIssue ? '<p class="md-muted md-bad-text">' + esc(market.locationIssue) + '</p>' : '')
      + (market.point || !hasRecords ? '' : '<p class="md-muted">These records have no Texas ZIP the map can place.</p>')
      + '<dl class="v2-facts md-facts">'
      + fact('Requests', market.requestCount || 0)
      + fact('Ready Easers', src.supply ? readyRows.length : unknown)
      + (market.potentialRevenue != null ? fact('Priced demand', money(market.potentialRevenue) + ' (' + plural(market.pricedRequestCount || 0, 'priced request', 'priced requests') + ')') : '')
      + ((market.topServices || []).length ? fact('Top services', market.topServices.map(function (t) { return t.service + ' (' + t.count + ')'; }).join(', ')) : '')
      + ((market.requestedZips || []).length ? fact('ZIPs', market.requestedZips.join(', ')) : '')
      + '</dl>';
    html += switchHtml(market, data);
    if (market.marketKey === HOUSTON_KEY) {
      html += '<section class="v2-section"><h4>Dispatch</h4><p id="dh-status" class="md-status" role="status">Loading dispatch health...</p><div id="dh-body"></div></section>';
    }
    // How the area's requests ended, one line each; a line opens into its
    // requests (owner, 2026-12-03: the full list belongs on Bookings).
    var groups = market.outcomeGroups || [];
    html += '<section class="v2-section"><h4>Requests (' + (market.demandRows || []).length + ')</h4>'
      + (groups.length ? '<div class="md-outcomes">' + groups.map(function (g) {
        return '<details class="md-outcome" data-md-outcome="' + esc(g.key) + '"><summary>' + chip(g.kind, g.label)
          + '<span class="md-outcome-count">' + esc(g.count) + '</span></summary>' + listHtml(g.rows || [], 'grouped') + '</details>';
      }).join('') + '</div>' : '<p class="md-empty">No requests recorded in this area.</p>') + '</section>';
    // Only the Easers who can take a job here (owner, 2026-12-03).
    html += '<section class="v2-section"><h4>Ready Easers (' + (src.supply ? readyRows.length : unknown) + ')</h4>'
      + (src.supply ? listHtml(readyRows, 'people', 'No ready Easers in this area.') : '<p class="md-empty">Easer records could not be read. This is not a count of zero.</p>') + '</section>';
    return html;
  }

  // ── Automatic dispatch switch (owner, 2026-12-14) ────────────────────────
  // Drawn from the server's market.automaticDispatch (api/_dispatch-areas.js)
  // and saved by window.ownerSaveDispatchSwitch in owner/index.html, which
  // reloads this snapshot. The panel never shows a setting the server has not
  // returned: after a save it waits for the reloaded snapshot.
  function switchConsequence(market, on) {
    var ready = market.supplyRows && market.supplyRows.ready ? market.supplyRows.ready.length : null;
    if (on) {
      return 'New jobs here will wait for you to assign an Easer. A job already offered to Easers keeps going until one accepts it or it comes back to you.';
    }
    var text = 'New jobs here will be offered to Easers within their travel distance.';
    if (ready === 0) text += ' No Easer here is ready yet, so jobs keep coming to you until one is.';
    else if (ready != null) text += ' ' + plural(ready, 'Easer is', 'Easers are') + ' ready here.';
    return text + ' Jobs already waiting for you stay with you.';
  }

  function switchHtml(market, data) {
    var sw = market.automaticDispatch;
    if (!sw) return '';
    var on = sw.automatic === true;
    var key = market.marketKey;
    var busy = state.switchBusy === key;
    var asking = state.switchAsk === key || busy;
    var setUp = !(data.dispatchSwitches && data.dispatchSwitches.setUp === false);
    var who = sw.setBy === 'owner' && sw.changedAt ? 'Set by you ' + dateText(sw.changedAt) : 'Default setting';
    var html = '<section class="v2-section md-switch" data-md-switch="' + esc(key) + '"><h4>Automatic dispatch</h4>'
      + '<div class="md-switch-row">' + chip(on ? 'ok' : 'info', on ? 'On' : 'Off')
      + '<span class="md-switch-detail">' + esc((on ? sw.coverage : 'You assign every job here') + '. ' + who + '.') + '</span>';
    if (!setUp) {
      html += '</div><p class="md-muted">The switch can be changed once the dispatch switch database update (migration 137) is applied.</p>';
    } else if (!asking) {
      html += '<button type="button" class="btn c-sm" data-md-switch-ask>' + (on ? 'Turn off' : 'Turn on') + '</button></div>';
    } else {
      html += '</div><div class="md-switch-confirm"><p>' + esc(switchConsequence(market, on)) + '</p>'
        + '<button type="button" class="btn btn-teal c-sm" data-md-switch-confirm data-md-switch-to="' + (on ? 'off' : 'on') + '"' + (busy ? ' disabled' : '') + '>'
        + (busy ? 'Saving...' : (on ? 'Turn off' : 'Turn on')) + '</button> '
        + '<button type="button" class="btn c-sm" data-md-switch-cancel' + (busy ? ' disabled' : '') + '>Cancel</button></div>';
    }
    var msg = state.switchMessage;
    if (msg && msg.key === key) html += '<p class="md-muted' + (msg.bad ? ' md-bad-text' : '') + '" role="status">' + esc(msg.text) + '</p>';
    return html + '</section>';
  }

  function saveSwitch(key, automatic) {
    if (typeof window.ownerSaveDispatchSwitch !== 'function') {
      state.switchMessage = { key: key, text: 'The switch could not be saved from this page. Reload the dashboard and try again.', bad: true };
      renderPanel();
      return;
    }
    state.switchBusy = key;
    state.switchMessage = null;
    renderPanel();
    Promise.resolve(window.ownerSaveDispatchSwitch(key, automatic)).then(function (result) {
      state.switchBusy = null;
      state.switchAsk = null;
      if (result && result.ok) {
        var area = result.area || {};
        state.switchMessage = { key: key, text: 'Saved. Automatic dispatch is ' + (area.automatic ? 'on' : 'off') + ' here.', bad: false };
      } else {
        state.switchMessage = { key: key, text: (result && result.error) || 'The switch may not have saved. Refresh to check.', bad: true };
      }
      renderPanel();
    });
  }

  function totalListHtml(name, data) {
    var def = LISTS[name];
    var list = rows(data, name);
    return '<button type="button" class="md-back" data-md-back>All areas</button>'
      + '<div class="md-city-head"><h3>' + esc(def.title) + ' (' + list.length + ')</h3></div>'
      + listHtml(list, def.kind);
  }

  function renderPanel() {
    var body = el('md-panel-body');
    if (!body || !state.data) return;
    var data = state.data;
    // Keep the Houston dispatch block while the area re-renders on a poll, so
    // the 30-second refresh does not blank it before loadDispatchHealth returns.
    var dhStatus = el('dh-status');
    var dhBody = el('dh-body');
    if (dhStatus && dhBody) state.dispatchCache = { status: dhStatus.textContent, body: dhBody.innerHTML };
    var scroll = body.scrollTop;
    var sameView = body.getAttribute('data-md-view') === viewKey();
    if (state.view.kind === 'city') {
      var market = findMarket(state.view.key);
      if (!market) state.view = { kind: 'overview' };
      else body.innerHTML = cityHtml(market, data);
    }
    if (state.view.kind === 'list') {
      if (!LISTS[state.view.name] || !listKnown(data, state.view.name)) state.view = { kind: 'overview' };
      else body.innerHTML = totalListHtml(state.view.name, data);
    }
    if (state.view.kind === 'overview') body.innerHTML = overviewHtml(data);
    body.setAttribute('data-md-view', viewKey());
    body.scrollTop = sameView ? scroll : 0;
    var newStatus = el('dh-status');
    var newBody = el('dh-body');
    if (newStatus && newBody && state.dispatchCache) {
      newStatus.textContent = state.dispatchCache.status;
      newBody.innerHTML = state.dispatchCache.body;
    }
  }
  function viewKey() { return state.view.kind + ':' + (state.view.key || state.view.name || ''); }

  // ── Map ──────────────────────────────────────────────────────────────────
  function ensureMap() {
    if (state.map) return state.map;
    var host = el('md-map');
    var L = window.L;
    if (!host) return null;
    if (!L || typeof L.map !== 'function') {
      var fallback = el('md-map-fallback');
      if (fallback) fallback.hidden = false;
      return null;
    }
    var map = L.map(host, { zoomControl: false, attributionControl: true, minZoom: 5, maxZoom: 13, worldCopyJump: false });
    map.attributionControl.setPrefix('<a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a>');
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    }).addTo(map);
    map.fitBounds(TEXAS_BOUNDS, { padding: [12, 12] });
    state.layers = {
      reach: L.layerGroup().addTo(map),
      easers: L.layerGroup().addTo(map),
      requests: L.layerGroup().addTo(map),
      areas: L.layerGroup().addTo(map),
    };
    state.map = map;
    return map;
  }

  function bubbleSize(count) { return Math.round(Math.min(64, 26 + Math.sqrt(Math.max(0, count)) * 9)); }

  function drawMap() {
    var map = ensureMap();
    if (!map || !state.data) return;
    var L = window.L;
    var data = state.data;
    var layers = state.layers;
    map.invalidateSize();
    layers.reach.clearLayers();
    layers.easers.clearLayers();
    layers.requests.clearLayers();
    layers.areas.clearLayers();
    var src = sources(data);

    if (src.supply) {
      // Ready Easers only (the server's list), each with its travel distance.
      rows(data, 'ready').filter(placed).forEach(function (row) {
        if (state.reach && row.radiusMiles) {
          L.circle([row.lat, row.lng], { radius: row.radiusMiles * METRES_PER_MILE, className: 'md-reach', interactive: false }).addTo(layers.reach);
        }
        L.circleMarker([row.lat, row.lng], { radius: 5, className: 'md-easer md-easer-ready' })
          .bindTooltip(esc(row.name || 'Easer') + ' · Ready, travels up to ' + row.radiusMiles + ' mi', { direction: 'top' })
          .addTo(layers.easers);
      });
    }

    var selected = state.view.kind === 'city' ? findMarket(state.view.key) : null;
    if (selected) {
      (selected.demandRows || []).filter(placed).forEach(function (row) {
        var booking = row.recordType === 'booking';
        var closed = booking && row.outcome === 'closed';
        var unpaid = booking && row.outcome === 'unpaid';
        // The dot says what the row says: the server's tag (demandRowTag).
        var label = row.tag ? row.tag.label : '';
        L.circleMarker([row.lat, row.lng], { radius: 6, className: closed ? 'md-request md-request-closed' : booking && !unpaid ? 'md-request md-request-booked' : 'md-request' })
          .bindTooltip(esc(row.requestRef || 'Request') + ' · ' + esc(row.requestedService || '') + ' · ' + esc(label), { direction: 'top' })
          .addTo(layers.requests);
      });
    }

    markets(data).forEach(function (market) {
      if (!market.point || !(market.requestCount > 0)) return;
      // The open area shows its requests one by one instead of its bubble.
      if (selected && selected.marketKey === market.marketKey) return;
      var st = statusOf(market);
      var size = bubbleSize(market.requestCount);
      var icon = L.divIcon({
        className: 'md-bubble-icon',
        iconSize: [size, size],
        html: '<span class="md-bubble md-tone-' + st[0] + '" style="width:' + size + 'px;height:' + size + 'px">' + Number(market.requestCount) + '</span>',
      });
      L.marker([market.point.lat, market.point.lng], { icon: icon, keyboard: true, title: market.marketLabel, riseOnHover: true })
        .bindTooltip(esc(market.marketLabel) + ' · ' + plural(market.requestCount, 'request', 'requests') + ' · ' + (src.supply ? plural(market.readyEasers || 0, 'ready Easer', 'ready Easers') : 'Easers unknown'), { direction: 'top', offset: [0, -size / 2] })
        .on('click', function () { select(market.marketKey); })
        .addTo(layers.areas);
    });
    var legend = el('md-map-legend');
    if (legend) legend.innerHTML = legendHtml(Boolean(selected));
  }

  function focusSelected() {
    var map = state.map;
    var market = state.view.kind === 'city' ? findMarket(state.view.key) : null;
    if (!map || !market) return;
    var points = (market.demandRows || []).filter(placed).map(function (r) { return [r.lat, r.lng]; })
      .concat(((market.supplyRows || {}).ready || []).filter(placed).map(function (r) { return [r.lat, r.lng]; }));
    if (points.length > 1) map.flyToBounds(points, { padding: [50, 50], maxZoom: 9, duration: 0.6 });
    else if (points.length === 1) map.flyTo(points[0], 9, { duration: 0.6 });
    else if (market.point) map.flyTo([market.point.lat, market.point.lng], 9, { duration: 0.6 });
  }

  function legendHtml(areaOpen) {
    return (areaOpen
      ? '<span><i class="md-key md-key-booked"></i>Booked or completed</span><span><i class="md-key md-key-open"></i>Not booked</span><span><i class="md-key md-key-closed"></i>Lost</span>'
      : '<span><i class="md-key md-key-bubble"></i>Requests per area, coloured by coverage</span>')
      + '<span><i class="md-key md-key-ready"></i>Ready Easer</span>'
      + '<span><i class="md-key md-key-reach"></i>Travel distance</span>';
  }

  // ── Actions ──────────────────────────────────────────────────────────────
  function select(key) {
    state.view = { kind: 'city', key: key };
    renderPanel();
    drawMap();
    focusSelected();
    if (key === HOUSTON_KEY && typeof window.loadDispatchHealth === 'function') window.loadDispatchHealth();
  }
  function openList(name) {
    state.view = { kind: 'list', name: name };
    renderPanel();
    drawMap();
  }
  function back() {
    var wasCity = state.view.kind === 'city';
    state.view = { kind: 'overview' };
    state.dispatchCache = null;
    renderPanel();
    drawMap();
    if (wasCity && state.map) state.map.flyToBounds(TEXAS_BOUNDS, { padding: [12, 12], duration: 0.6 });
  }

  function bind() {
    var body = el('md-panel-body');
    if (body && !body.__mdBound) {
      body.__mdBound = true;
      body.addEventListener('click', function (event) {
        var target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        var city = target.closest('[data-md-city]');
        if (city) { select(city.getAttribute('data-md-city')); return; }
        var list = target.closest('[data-md-list]');
        if (list) { openList(list.getAttribute('data-md-list')); return; }
        if (target.closest('[data-md-back]')) { back(); return; }
        var sw = target.closest('[data-md-switch]');
        if (sw) {
          var key = sw.getAttribute('data-md-switch');
          if (target.closest('[data-md-switch-ask]')) { state.switchAsk = key; state.switchMessage = null; renderPanel(); return; }
          if (target.closest('[data-md-switch-cancel]')) { state.switchAsk = null; renderPanel(); return; }
          var confirm = target.closest('[data-md-switch-confirm]');
          if (confirm && state.switchBusy !== key) saveSwitch(key, confirm.getAttribute('data-md-switch-to') === 'on');
        }
      });
    }
    var toggle = el('md-reach-toggle');
    if (toggle && !toggle.__mdBound) {
      toggle.__mdBound = true;
      toggle.checked = state.reach;
      toggle.addEventListener('change', function () { state.reach = toggle.checked; drawMap(); });
    }
  }

  function render(data) {
    state.data = data || {};
    bind();
    renderPanel();
    drawMap();
  }

  function showLoading() {
    bind();
    var body = el('md-panel-body');
    if (body && !state.data) body.innerHTML = '<p class="md-empty">Loading market data...</p>';
  }

  function showFailure() {
    var body = el('md-panel-body');
    if (body && !state.data) body.innerHTML = '<p class="md-empty md-bad-text">Market data could not be loaded. This is not a count of zero.</p>';
  }

  window.OwnerMarketDemand = {
    render: render,
    showLoading: showLoading,
    showFailure: showFailure,
    select: select,
    openList: openList,
    back: back,
    // For tests: the pure HTML builders and the current panel state.
    _overviewHtml: overviewHtml,
    _cityHtml: cityHtml,
    _switchHtml: switchHtml,
    _state: state,
  };
})();
