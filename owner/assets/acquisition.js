(function() {
  'use strict';
  var generation = 0;
  // The period of the report on screen (null: none).
  var shownPeriod = null;
  // The shape of the last report of each period (channel rows, whether it had
  // a warning line, its height at the width it was drawn), kept in this browser
  // so the loading frame is drawn at the size the report will take, also on
  // the next visit. It holds no figure and no booking data.
  var SHAPE_KEY = 'aae-owner-acquisition-shape';
  var shapes = {};
  function el(id) { return document.getElementById(id); }
  function esc(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(value) { return value == null || !Number.isFinite(Number(value)) ? 'Unknown' : '$' + (Number(value) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function headers() { return typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {}; }
  function readShape(period) {
    try {
      var all = JSON.parse(localStorage.getItem(SHAPE_KEY) || '{}');
      if (all && typeof all === 'object' && all[period] && typeof all[period] === 'object') return all[period];
    } catch (e) { /* storage unavailable: the in-memory shape is used */ }
    return shapes[period] || null;
  }
  function saveShape(period, shape) {
    shapes[period] = shape;
    try {
      var all = JSON.parse(localStorage.getItem(SHAPE_KEY) || '{}');
      if (!all || typeof all !== 'object') all = {};
      all[period] = shape;
      localStorage.setItem(SHAPE_KEY, JSON.stringify(all));
    } catch (e) { /* storage unavailable: the in-memory shape is used */ }
  }
  function clear() { generation++; shownPeriod = null; el('acquisition-report').innerHTML = ''; el('acquisition-status').textContent = 'Report has not loaded.'; el('acquisition-refresh').disabled = false; }
  function records(group) {
    return '<details><summary>View ' + Number(group.bookings || 0) + ' booking records</summary><ul style="padding-left:1rem;max-height:220px;overflow:auto">'
      + (group.rows || []).map(function(row) { return '<li style="margin:0.6rem 0;overflow-wrap:anywhere"><button type="button" class="btn" data-demand-booking="' + esc(row.bookingId) + '">' + esc(row.ref) + '</button> ' + esc(row.city) + ' · ' + esc(row.createdDate || 'Date unknown') + ' · ' + esc(row.status) + '<br>' + esc(row.channel) + ' · Recorded retained payments: ' + money(row.recordedPaymentsCents) + '<br><span style="color:var(--muted)">' + esc(row.financeBasis) + '</span></li>'; }).join('') + '</ul></details>';
  }
  function table(title, groups, city) {
    return '<h3 style="font-size:0.92rem;margin:1rem 0 0.5rem">' + esc(title) + '</h3><div tabindex="0" role="region" aria-label="' + esc(title) + '" style="overflow:auto;max-width:100%"><table style="min-width:700px;width:100%;border-collapse:collapse;font-size:0.78rem"><thead><tr>'
      + [city ? 'Service city' : 'Recorded channel', 'Bookings', 'Completed', 'Cancelled / lost', 'Open', city ? 'Organic search bookings / completed' : 'Known contacts', city ? 'Organic search retained payments' : 'Retained payments'].map(function(label) { return '<th scope="col" style="text-align:left;padding:0.5rem;border-bottom:1px solid var(--border)">' + esc(label) + '</th>'; }).join('')
      + '</tr></thead><tbody>' + groups.map(function(group) {
        return '<tr><th scope="row" style="text-align:left;padding:0.5rem;min-width:170px">' + esc(group.label) + records(group) + '</th>'
          + [group.bookings, group.completed, group.cancelled, group.open, city ? Number(group.organicBookings || 0) + ' / ' + Number(group.organicCompleted || 0) : Number(group.uniqueContacts || 0) + (group.missingContact ? ' (+' + group.missingContact + ' without contact)' : ''), city ? money(group.organicRecordedPaymentsCents) : money(group.recordedPaymentsCents)].map(function(value) { return '<td style="padding:0.5rem;border-bottom:1px solid var(--border);vertical-align:top">' + esc(value) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
  }
  function stat(label, value) { return '<div style="flex:1 1 150px;min-width:0;padding:0.7rem 0.9rem;border:1px solid var(--border);border-radius:8px;background:var(--elevated)"><div style="font-size:1.25rem;font-weight:800;color:var(--text)">' + esc(value) + '</div><div style="font-size:0.74rem;color:var(--muted);margin-top:0.15rem">' + esc(label) + '</div></div>'; }
  var FOOTNOTE = '<p style="font-size:0.76rem;color:var(--muted);line-height:1.5;margin:0.6rem 0 0">Booking records are not qualified leads. Unknown sources are not counted as organic. Cancelled / lost includes cancelled, declined and refunded.</p>';
  var CHANNEL_HEADS = ['Recorded channel', 'Bookings', 'Completed', 'Cancelled / lost', 'Open', 'Known contacts', 'Retained payments'];
  // The report's frame while its figures load: the same tiles, line, table
  // head and rows as the report, with dashes for every number, so the cards
  // below never move when the figures arrive. It states no figure.
  // With no shape yet (a first visit), five rows: the report then only ever
  // gets shorter, so the cards below may move up but are never pushed down.
  function skeleton(period, width) {
    var shape = readShape(period) || {};
    var count = Number.isFinite(shape.rows) ? Math.max(0, Math.min(12, shape.rows)) : 5;
    var dash = '\u2013';
    var row = '<tr><th scope="row" style="text-align:left;padding:0.5rem;min-width:170px">' + dash + '<div class="md-acq-skeleton-line">&nbsp;</div></th>'
      + CHANNEL_HEADS.slice(1).map(function() { return '<td style="padding:0.5rem;border-bottom:1px solid var(--border);vertical-align:top">' + dash + '</td>'; }).join('') + '</tr>';
    var rows = '';
    for (var i = 0; i < count; i++) rows += row;
    // The same width as last time: the exact height it took. overflow:clip,
    // not hidden, so the first tile's top margin still collapses through the
    // frame exactly as it does through the report.
    var exact = Number.isFinite(shape.height) && shape.height > 0 && Number.isFinite(width) && Math.abs(shape.width - width) <= 1;
    return '<div class="md-acq-skeleton" aria-hidden="true" data-acq-skeleton' + (exact ? ' style="height:' + Math.round(shape.height) + 'px;overflow:clip"' : '') + '><div style="display:flex;flex-wrap:wrap;gap:0.6rem;margin:0.4rem 0 0.8rem">'
      + stat('Bookings', dash) + stat('Completed', dash) + stat('Payments retained', dash) + stat('Platform gross', dash) + '</div>'
      + '<p style="font-size:0.78rem;color:var(--muted);line-height:1.5;margin:0 0 0.5rem">' + dash + ' of ' + dash + ' bookings have no recorded original source, so they are not counted as organic. Owner test bookings (' + dash + ') are excluded.</p>'
      + (shape.warn ? '<p style="color:var(--muted);font-size:0.78rem;line-height:1.5">&nbsp;</p>' : '')
      + (count ? '<h3 style="font-size:0.92rem;margin:1rem 0 0.5rem">Outcomes by original channel</h3><div style="overflow:auto;max-width:100%"><table style="min-width:700px;width:100%;border-collapse:collapse;font-size:0.78rem"><thead><tr>'
        + CHANNEL_HEADS.map(function(label) { return '<th scope="col" style="text-align:left;padding:0.5rem;border-bottom:1px solid var(--border)">' + esc(label) + '</th>'; }).join('')
        + '</tr></thead><tbody>' + rows + '</tbody></table></div>' : '<p>&nbsp;</p>')
      + FOOTNOTE + '</div>';
  }
  function render(data, period) {
    var summary = data.summary;
    var range = data.range;
    var stamp = new Date(data.generatedAt).toLocaleString('en-US', { timeZone: 'America/Chicago', timeZoneName: 'short' });
    el('acquisition-status').textContent = (data.partial ? 'Partial report. ' : '') + (range.from ? range.from + ' through ' + range.to : 'All available creation dates') + ' · America/Chicago · Snapshot ' + stamp;
    var html = '<div style="display:flex;flex-wrap:wrap;gap:0.6rem;margin:0.4rem 0 0.8rem">'
      + stat('Bookings', Number(summary.bookings)) + stat('Completed', Number(summary.completed))
      + stat('Payments retained', money(summary.recordedPaymentsCents)) + stat('Platform gross', money(summary.platformGrossCents)) + '</div>'
      + '<p style="font-size:0.78rem;color:var(--muted);line-height:1.5;margin:0 0 0.5rem">' + Number(summary.incompleteAttribution) + ' of ' + Number(summary.bookings) + ' bookings have no recorded original source, so they are not counted as organic. Owner test bookings (' + Number(data.excludedTests) + ') are excluded.</p>';
    var warn = data.warnings.length > 0;
    if (warn) html += '<p style="color:var(--muted);font-size:0.78rem;line-height:1.5">' + data.warnings.filter(function(w) { return !/original channel evidence/.test(w); }).map(esc).join(' ') + '</p>';
    html += data.channels.length ? table('Outcomes by original channel', data.channels, false) : '<p>No booking records in this creation-date period.</p>';
    html += FOOTNOTE;
    var box = el('acquisition-report');
    box.innerHTML = html;
    shownPeriod = period;
    saveShape(period, { rows: data.channels.length, warn: warn, height: Number(box.offsetHeight), width: Number(box.clientWidth) });
  }
  async function load() {
    var auth = headers();
    if (!auth.Authorization || auth.Authorization === 'Bearer ') { clear(); return; }
    var request = ++generation;
    var period = el('acquisition-period').value;
    el('acquisition-refresh').disabled = true;
    // A refresh or a return to this screen keeps the report on screen until
    // the new one lands, so nothing below it moves. A new date selection never
    // shows the old cohort: the loading frame replaces it.
    var keep = shownPeriod === period;
    el('acquisition-status').textContent = keep ? 'Updating...' : 'Loading acquisition outcomes...';
    if (!keep) { shownPeriod = null; el('acquisition-report').innerHTML = skeleton(period, Number(el('acquisition-report').clientWidth)); }
    var failureMessage = 'The acquisition report could not be loaded. Try again.';
    try {
      var response = await fetch('/api/owner/acquisition?period=' + encodeURIComponent(period), { headers: auth, cache: 'no-store' });
      if (response.status === 401 || response.status === 403) failureMessage = 'Your owner session has expired. Sign in again to load the report.';
      else if (response.status === 400) failureMessage = 'Choose a 28-day, 90-day or all-time report.';
      else if (response.status === 503) failureMessage = 'Booking records are temporarily unavailable. Try again.';
      var data = await response.json();
      if (request !== generation) return;
      if (headers().Authorization !== auth.Authorization) { clear(); return; }
      if (!response.ok || data.error) throw new Error('Report unavailable');
      render(data, period);
    } catch (error) {
      if (request === generation) {
        if (headers().Authorization !== auth.Authorization) clear();
        else if (shownPeriod === period) el('acquisition-status').textContent = failureMessage + ' The figures below are from the last successful load and may be out of date.';
        else { el('acquisition-report').innerHTML = ''; el('acquisition-status').textContent = failureMessage + ' Missing counts are not zero.'; }
      }
    } finally {
      if (request === generation) el('acquisition-refresh').disabled = false;
    }
  }
  function internalStatus() {
    var field = el('acquisition-internal'), status = el('acquisition-internal-status');
    try {
      field.checked = localStorage.getItem('aae-analytics-internal') === '1';
      field.disabled = false;
      status.textContent = (field.checked ? 'This browser is excluded from website analytics.' : 'This browser follows the normal website analytics consent setting.') + ' Applies on the next public-page load. Booking/payment records and test flags remain unchanged.';
    } catch { field.disabled = true; status.textContent = 'Browser storage is unavailable. No analytics exclusion was changed.'; }
  }
  el('acquisition-refresh').addEventListener('click', load);
  el('acquisition-period').addEventListener('change', load);
  el('logout-btn').addEventListener('click', clear);
  el('acquisition-internal').addEventListener('change', function() {
    try {
      if (this.checked) localStorage.setItem('aae-analytics-internal', '1');
      else localStorage.removeItem('aae-analytics-internal');
    } catch { internalStatus(); el('acquisition-internal-status').textContent = 'Could not save the browser setting. No analytics exclusion was changed.'; return; }
    internalStatus();
  });
  window.addEventListener('storage', internalStatus);
  internalStatus();
  window.OwnerAcquisition = { load: load, clear: clear };
})();
