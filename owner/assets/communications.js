// Owner Communications screen: the customer engagement emails (care check-in,
// AssembleCash reminder, seasonal notes, win-back). Programs with their mode,
// pause, next send and last run; the calendar of customer notes; a preview of
// the exact email one real past customer would get (or why they would not);
// a test copy to the owner; the text editor with its copy checks and
// versions; and the history with its results.
//
// Everything shown comes from /api/owner/engagement (rules in
// api/_engagement.js, text in api/_engagement-content.js, sends in
// api/_engagement-run.js). Each number is the length of the list the server
// sent beside it and opens those rows; every refusal shows the server's
// sentence. Nothing here decides who gets an email, what it says, or when.
(function () {
  'use strict';
  var API = '/api/owner/engagement';
  var MIGRATION_CODE = 'MIGRATION_147_REQUIRED';
  var TABS = [
    { key: 'programs', label: 'Programs' },
    { key: 'calendar', label: 'Calendar' },
    { key: 'preview', label: 'Preview' },
    { key: 'text', label: 'Edit text' },
    { key: 'history', label: 'History' },
  ];
  var HISTORY_DAYS = [30, 90, 365];

  var S = {
    loaded: false, loading: false, error: null, overview: null,
    tab: 'programs', kpiOpen: null,
    open: {}, confirm: null, busy: null, msg: {},
    cal: { editing: null, msg: {} },
    pv: { program: null, data: null, error: null, loading: false, email: '', choice: '', result: null, resultError: null, previewing: false, width: '640', test: null, seq: 0 },
    tx: { program: null, data: null, error: null, loading: false, blockKey: null, scope: '', draft: null, dirty: false, check: null, checking: false, msg: null, seq: 0, timer: null, width: '640' },
    hs: { program: null, days: 90, data: null, error: null, migration: null, loading: false, open: null, run: null, runError: null, runOpen: null, runKey: null },
  };

  /* ---------- small helpers ---------- */

  function el(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function headers(json) { var h = typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {}; return json ? Object.assign({}, h, { 'Content-Type': 'application/json' }) : h; }
  function when(iso) {
    if (!iso) return '';
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    return new Date(t).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT';
  }
  // A calendar day ('YYYY-MM-DD') as "Tue, Mar 2, 2027". Days carry no time zone.
  function dayParts(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    if (!m) return null;
    var d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    var f = function (o) { return d.toLocaleDateString('en-US', Object.assign({ timeZone: 'UTC' }, o)); };
    return { weekday: f({ weekday: 'short' }), month: f({ month: 'short' }), day: String(Number(m[3])), full: f({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) };
  }
  function day(iso) { var p = dayParts(iso); return p ? p.full : ''; }
  // An instant's calendar day in Central, "Dec 19, 2026".
  function dateCT(iso) {
    var t = Date.parse(iso || '');
    return isFinite(t) ? new Date(t).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function chars(v) { return Array.from(String(v == null ? '' : v)).length; }
  function pill(tone, text, attr) { return '<span class="c-pill c-pill--' + tone + '"' + (attr ? ' ' + attr : '') + '>' + esc(text) + '</span>'; }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function rowsOf(x) { return (x && x.rows) || []; }

  async function call(query, body) {
    var url = API + (query || '');
    var response;
    try {
      response = await fetch(url, body
        ? { method: 'POST', cache: 'no-store', headers: headers(true), body: JSON.stringify(body) }
        : { cache: 'no-store', headers: headers(false) });
    } catch (e) {
      throw new Error('The dashboard could not reach the server. Refresh to try again.');
    }
    var data = {};
    try { data = await response.json(); } catch (e) { data = {}; }
    if (!response.ok) {
      var expired = response.status === 401 || response.status === 403;
      var err = new Error(expired ? 'Your owner session has expired. Sign in again.'
        : (data.error || ('The server did not answer (status ' + response.status + '). Refresh to try again.')));
      err.code = data.code || null;
      err.status = response.status;
      err.problems = data.problems || null;
      throw err;
    }
    return data;
  }
  function get(params) {
    var q = Object.keys(params || {}).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
    return call(q ? '?' + q : '');
  }
  function post(body) { return call('', body); }

  function ov() { return S.overview; }
  function programs() { return (ov() && ov().programs) || []; }
  function programByKey(key) {
    var list = programs();
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return null;
  }
  function modeChoice(value) {
    var list = (ov() && ov().modes) || [];
    for (var i = 0; i < list.length; i++) if (list[i].value === value) return list[i];
    return null;
  }
  // Writes need migration 147; until it is applied the server refuses them.
  function writable() { return !!ov() && ov().ready === true; }
  function writeRefusal() {
    var o = ov();
    if (!o) return 'The settings have not loaded yet.';
    if (o.setupRequired) return o.setupRequired.message;
    if (o.schemaError) return o.schemaError;
    return null;
  }
  function say(key, text, isError) { S.msg[key] = { text: text, error: !!isError }; }
  function message(key, attr) {
    var m = S.msg[key];
    if (!m) return '';
    return '<p class="comms-message' + (m.error ? ' is-error' : '') + '" role="' + (m.error ? 'alert' : 'status') + '" ' + (attr || 'data-message') + '>' + esc(m.text) + '</p>';
  }

  /* ---------- figures that open their rows ---------- */

  // A figure is the length of the server's list and opens it. owner: where the
  // list opens (one open list per owner); key: which list.
  function figure(owner, key, label, rows, tone) {
    var open = S.open[owner] === key;
    return '<button type="button" class="comms-figure' + (open ? ' is-open' : '') + (tone ? ' is-' + tone : '') + '" data-comms-open="' + esc(owner) + '" data-list="' + esc(key) + '" aria-expanded="' + open + '">' +
      '<span class="comms-figure-value" data-count="' + esc(key) + '">' + rows.length + '</span><span class="comms-figure-label">' + esc(label) + '</span></button>';
  }
  function placeholderFigure(label) {
    return '<span class="comms-figure is-placeholder" aria-hidden="true"><span class="comms-figure-value">&ndash;</span><span class="comms-figure-label">' + esc(label) + '</span></span>';
  }

  var PERSON_COLS = [{ t: 'Customer' }, { t: 'Booking or send key', w: '200px' }, { t: 'Detail' }];
  function personTable(rows) {
    if (!rows.length) return '<div class="c-empty" data-empty-list>Nobody.</div>';
    return window.cTable(PERSON_COLS, rows.map(function (r) {
      return [
        '<span class="comms-person"><strong>' + esc(r.name || r.email) + '</strong>' + (r.name ? '<span class="comms-muted">' + esc(r.email) + '</span>' : '') + '</span>',
        '<span class="comms-break">' + esc(r.bookingRef || r.periodKey || '') + '</span>',
        esc([r.label, r.detail].join(' ').trim() || ''),
      ];
    }), rows.map(function () { return 'data-row'; }));
  }

  // One run (a program's last run, or one opened from the history).
  function runView(owner, run) {
    if (!run) return '';
    var info = run.info || {};
    var about = info.label ? 'Note: ' + info.label + (info.date ? ', ' + day(info.date) : '')
      : info.ideaLabel ? 'Seasonal idea: ' + info.ideaLabel
        : info.idle ? info.idle : '';
    var choice = modeChoice(run.mode);
    var figs = [figure(owner, 'eligible', 'Eligible', rowsOf(run.eligible))];
    if (run.mode === 'shadow') figs.push(figure(owner, 'wouldSend', 'Would send', rowsOf(run.wouldSend), 'brand'));
    else {
      figs.push(figure(owner, 'sent', 'Sent', rowsOf(run.sent), 'ok'));
      figs.push(figure(owner, 'queued', 'Queued', rowsOf(run.queued)));
      figs.push(figure(owner, 'failed', 'Failed', rowsOf(run.failed), rowsOf(run.failed).length ? 'bad' : null));
    }
    var skipped = (run.skipped || []).map(function (g) {
      var key = 'skip:' + g.reason;
      var open = S.open[owner] === key;
      return '<button type="button" class="comms-link' + (open ? ' is-open' : '') + '" data-comms-open="' + esc(owner) + '" data-list="' + esc(key) + '" aria-expanded="' + open + '">' +
        '<span data-count="' + esc(key) + '">' + g.rows.length + '</span> ' + esc(g.label) + '</button>';
    });
    var openKey = S.open[owner];
    var openRows = null;
    if (openKey) {
      if (openKey.indexOf('skip:') === 0) {
        (run.skipped || []).forEach(function (g) { if ('skip:' + g.reason === openKey) openRows = g.rows; });
      } else if (run[openKey]) openRows = rowsOf(run[openKey]);
    }
    return '<div class="comms-run" data-run="' + esc(owner) + '">' +
      '<p class="comms-run-head"><span>' + esc(day(run.runDay)) + '</span>' + (choice ? pill(run.mode === 'live' ? 'ok' : 'brand', choice.label) : '') +
        (run.finishedAt ? '<span class="comms-muted">Finished ' + esc(when(run.finishedAt)) + '</span>' : '<span class="comms-muted">Not finished</span>') + '</p>' +
      (about ? '<p class="comms-muted" data-run-info>' + esc(about) + '</p>' : '') +
      (run.error ? '<p class="comms-error" role="alert" data-run-error>' + esc(run.error) + '</p>' : '') +
      '<div class="comms-figures">' + figs.join('') + '</div>' +
      (skipped.length ? '<p class="comms-muted comms-skipped" data-skipped>Skipped: ' + skipped.join(', ') + '.</p>' : '') +
      (openRows ? '<div class="comms-list" data-open-list="' + esc(openKey) + '">' + personTable(openRows) + '</div>' : '') +
      '</div>';
  }

  /* ---------- the frame ---------- */

  function renderNotes() {
    var box = el('comms-notes');
    if (!box) return;
    var o = ov();
    var parts = [];
    if (S.loading && !o) parts.push('<p class="comms-muted" role="status" data-loading>Loading communications</p>');
    if (S.error) {
      parts.push('<p class="comms-error" role="alert" data-load-error>' + esc(S.error) +
        (o ? ' The figures below are from the last successful load and may be out of date.' : '') + '</p>');
    }
    if (o) {
      if (o.setupRequired) parts.push('<p class="v2-note is-warn" role="status" data-comms-migration>' + esc(o.setupRequired.message) + '</p>');
      if (o.schemaError) parts.push('<p class="v2-note is-bad" role="alert" data-schema-error>' + esc(o.schemaError) + '</p>');
      if (o.masterSwitch) parts.push('<p class="v2-note' + (o.masterSwitch.enabled ? ' is-ok' : '') + '" data-master-switch>' + esc(o.masterSwitch.message) + '</p>');
      (o.problems || []).forEach(function (text) { parts.push('<p class="v2-note is-warn" data-problem>' + esc(text) + '</p>'); });
    }
    box.innerHTML = parts.join('');
  }

  function renderKpis() {
    var box = el('comms-kpis');
    if (!box || !window.OwnerFrame) return;
    var o = ov();
    if (!o) {
      box.innerHTML = window.OwnerFrame.kpiRow([
        { key: 'notes', icon: 'calendar', value: '–', label: 'Customer notes', sub: 'On the calendar', open: false },
        { key: 'optouts', icon: 'mail', value: '–', label: 'Turned off', sub: 'Customer opt-outs', open: false },
        { key: 'notbuilt', icon: 'clock', value: '–', label: 'Not built yet', sub: 'Programs in the design', open: false },
        { key: 'allowance', icon: 'send', value: '–', label: 'Engagement allowance today', sub: 'Engagement share of the daily limit', open: false },
      ]);
      box.setAttribute('aria-busy', 'true');
      return;
    }
    box.removeAttribute('aria-busy');
    var notes = (o.calendar && o.calendar.notes) || [];
    var optOuts = o.optOuts ? rowsOf(o.optOuts) : null;
    var notBuilt = o.notBuilt || [];
    var b = o.budget;
    box.innerHTML = window.OwnerFrame.kpiRow([
      { key: 'notes', icon: 'calendar', value: notes.length, label: 'Customer notes', sub: o.calendar && o.calendar.to ? 'On the calendar through ' + day(o.calendar.to) : 'On the calendar', active: S.tab === 'calendar' },
      optOuts ? { key: 'optouts', icon: 'mail', value: optOuts.length, label: 'Turned off', sub: o.optOuts.truncated ? 'Newest ' + optOuts.length + ' shown' : 'Customer opt-outs', active: S.kpiOpen === 'optouts' }
        : { key: 'optouts', icon: 'mail', value: '–', label: 'Turned off', sub: o.ready === true ? 'Could not be read' : 'Recorded after migration 147', open: false },
      { key: 'notbuilt', icon: 'clock', value: notBuilt.length, label: 'Not built yet', sub: 'Programs in the design', active: S.kpiOpen === 'notbuilt' },
      b ? (b.switchedOff
        ? { key: 'allowance', icon: 'send', value: b.engagementAllowance, label: 'Engagement allowance today', sub: 'Nothing is sent while the master switch is off', open: false }
        : { key: 'allowance', icon: 'send', value: b.engagementAllowance, label: 'Engagement allowance today', sub: 'Of ' + b.remaining + ' left of the daily ' + b.ceiling, open: false })
        : { key: 'allowance', icon: 'send', value: '–', label: 'Engagement allowance today', sub: 'The daily email count could not be read', open: false },
    ]);
    var list = el('comms-kpi-list');
    if (!list) return;
    if (S.kpiOpen === 'optouts' && optOuts) {
      list.hidden = false;
      list.innerHTML = '<div class="v2-card-head"><div><h3>Turned off</h3><p>Newest first. Times are Central.</p></div></div>' +
        (optOuts.length ? window.cTable([{ t: 'Email' }, { t: 'Turned off', w: '240px' }, { t: 'How', w: '150px' }, { t: 'When', w: '190px' }],
          optOuts.map(function (r) { return [esc(r.email), esc(r.label), esc(r.source || ''), esc(when(r.at))]; }), optOuts.map(function () { return 'data-row'; }))
          : '<div class="c-empty" data-empty-list>Nobody has turned an email off.</div>');
    } else if (S.kpiOpen === 'notbuilt') {
      list.hidden = false;
      list.innerHTML = '<div class="v2-card-head"><div><h3>Not built yet</h3><p>Programs in the design that have no email yet.</p></div></div>' +
        window.cTable([{ t: 'Code', w: '72px' }, { t: 'Program' }, { t: 'For', w: '110px' }, { t: 'Why' }],
          notBuilt.map(function (p) { return [esc(p.code), esc(p.name), esc(p.audience === 'easer' ? 'Easers' : 'Customers'), esc(p.reason)]; }), notBuilt.map(function () { return 'data-row'; }));
    } else {
      list.hidden = true;
      list.innerHTML = '';
    }
  }

  function renderTabs() {
    var box = el('comms-tabs');
    if (!box) return;
    box.innerHTML = TABS.map(function (t) {
      var on = t.key === S.tab;
      return '<button type="button" role="tab" class="c-subtab' + (on ? ' active' : '') + '" aria-selected="' + on + '" data-comms-tab="' + t.key + '">' + esc(t.label) + '</button>';
    }).join('');
  }

  function render() {
    renderNotes();
    renderKpis();
    renderTabs();
    renderBody();
  }

  function renderBody() {
    var body = el('comms-body');
    if (!body) return;
    if (!ov()) {
      body.innerHTML = S.error ? '' : '<div class="comms-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
      return;
    }
    if (S.tab === 'programs') body.innerHTML = renderPrograms();
    else if (S.tab === 'calendar') body.innerHTML = renderCalendar();
    else if (S.tab === 'preview') { body.innerHTML = renderPreview(); fillFrame('comms-preview-frame', S.pv.result && S.pv.result.html); }
    else if (S.tab === 'text') { body.innerHTML = renderText(); fillFrame('comms-text-frame', S.tx.check && S.tx.check.html); }
    else if (S.tab === 'history') body.innerHTML = renderHistory();
  }

  function fillFrame(id, html) {
    var frame = el(id);
    if (frame && html) frame.srcdoc = html;
  }

  /* ---------- Programs ---------- */

  function modeTone(mode) { return mode === 'live' ? 'ok' : mode === 'shadow' ? 'brand' : 'info'; }

  function programCard(p) {
    var choice = modeChoice(p.mode);
    var busy = S.busy === 'mode:' + p.key || S.busy === 'pause:' + p.key;
    var canWrite = writable() && p.mode != null;
    var dis = canWrite && !busy ? '' : ' disabled aria-disabled="true"';
    var modes = ((ov() && ov().modes) || []).map(function (m) {
      var on = m.value === p.mode;
      return '<button type="button" class="tab' + (on ? ' active' : '') + '" aria-pressed="' + on + '" title="' + esc(m.description) + '" data-comms-mode="' + esc(m.value) + '" data-program="' + esc(p.key) + '"' + dis + '>' + esc(m.label) + '</button>';
    }).join('');
    var pauseBtn = p.mode == null ? '' :
      '<button type="button" class="btn c-sm" data-comms-pause="' + esc(p.key) + '" data-paused="' + (p.paused ? 'false' : 'true') + '"' + dis + '>' + (p.paused ? 'Resume' : 'Pause') + '</button>';
    var refusal = !writable() ? writeRefusal() : p.mode == null ? 'This program\'s settings could not be read.' : null;
    var confirming = S.confirm && S.confirm.program === p.key ? modeChoice(S.confirm.mode) : null;
    var o = ov();
    var confirm = confirming
      ? '<div class="comms-confirm" role="alertdialog" aria-label="Confirm ' + esc(confirming.label) + '" data-confirm>' +
          '<p class="comms-confirm-text">Switch "' + esc(p.name) + '" to ' + esc(confirming.label) + '? ' + esc(confirming.description) +
          (o.masterSwitch && !o.masterSwitch.enabled ? ' ' + esc(o.masterSwitch.message) : '') + '</p>' +
          '<div class="v2-actions"><button type="button" class="btn btn-teal c-sm" data-comms-mode-confirm="' + esc(p.key) + '" data-mode="' + esc(S.confirm.mode) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Saving…' : 'Switch to ' + esc(confirming.label)) + '</button>' +
          '<button type="button" class="btn c-sm" data-comms-cancel="1"' + (busy ? ' disabled' : '') + '>Cancel</button></div></div>'
      : '';
    var next = p.nextSend;
    var nextHtml = !next ? '<p class="comms-muted">Not known until the settings load.</p>'
      : next.active ? '<p class="comms-next is-active" data-next-send>' + esc(next.label) + '</p>'
        : '<p class="comms-next" data-next-send>' + esc(next.reason || 'Not sending.') + '</p>' + (next.noteKey ? '<p class="comms-muted">Next on the calendar: ' + esc(next.label) + '.</p>' : '');
    var lastRun = p.lastRunError ? '<p class="comms-error" role="alert">' + esc(p.lastRunError) + '</p>'
      : p.lastRun ? runView('program:' + p.key, p.lastRun)
        : '<p class="comms-muted" data-no-run>' + (ov().ready === true ? 'No run yet.' : 'Runs are recorded after migration 147.') + '</p>';
    return '<article class="comms-program" data-program="' + esc(p.key) + '">' +
      '<div class="comms-program-grid">' +
        '<div class="comms-program-about">' +
          '<h4 class="comms-program-title"><span class="comms-code">' + esc(p.code) + '</span>' + esc(p.name) + '</h4>' +
          '<div class="comms-pills">' + (p.mode == null ? pill('bad', 'Mode unknown') : pill(modeTone(p.mode), choice ? choice.label : p.mode, 'data-mode-pill')) +
            (p.paused ? pill('warn', 'Paused', 'data-paused-pill') : '') + '</div>' +
          '<p class="comms-muted">' + esc(p.schedule) + '</p>' +
          '<p class="comms-muted">' + esc(p.categoryLabel) + (p.preferenceLabel ? '. Customers can turn off: ' + esc(p.preferenceLabel) + '.' : '.') + '</p>' +
        '</div>' +
        '<div class="comms-program-controls">' +
          '<span class="comms-label">Mode</span>' +
          '<div class="tabs comms-seg" role="group" aria-label="Mode for ' + esc(p.name) + '">' + modes + '</div>' +
          pauseBtn +
          (refusal ? '<p class="comms-refusal" data-refusal>' + esc(refusal) + '</p>' : '') +
        '</div>' +
        '<div class="comms-program-next"><span class="comms-label">Next send</span>' + nextHtml + '</div>' +
      '</div>' +
      confirm +
      message('program:' + p.key) +
      '<div class="comms-program-run"><span class="comms-label">Last run</span>' + lastRun + '</div>' +
      '</article>';
  }

  function renderPrograms() {
    var list = programs();
    if (!list.length) return '<div class="v2-empty">No programs are set up.</div>';
    var capsLine = ov().capsSummary ? '<p class="comms-muted comms-caps" data-caps>' + esc(ov().capsSummary) + '</p>' : '';
    return '<div class="comms-programs">' + list.map(programCard).join('') + '</div>' + capsLine;
  }

  async function setMode(key, mode) {
    S.busy = 'mode:' + key;
    delete S.msg['program:' + key];
    render();
    try {
      var data = await post({ action: 'set_mode', program: key, mode: mode });
      say('program:' + key, data.message);
      S.confirm = null;
      await loadOverview();
    } catch (e) {
      say('program:' + key, e.message, true);
      if (e.code === MIGRATION_CODE) await loadOverview();
    }
    S.busy = null; S.confirm = null;
    render();
  }

  async function setPaused(key, paused) {
    S.busy = 'pause:' + key;
    delete S.msg['program:' + key];
    render();
    try {
      var data = await post({ action: 'pause', program: key, paused: paused });
      say('program:' + key, data.message);
      await loadOverview();
    } catch (e) { say('program:' + key, e.message, true); }
    S.busy = null;
    render();
  }

  /* ---------- Calendar ---------- */

  function calKey(entry) { return entry.eventKey + '|' + entry.year; }

  function calItem(entry) {
    var key = calKey(entry);
    var p = dayParts(entry.date) || { month: '', day: '', weekday: '' };
    var editing = S.cal.editing === key;
    var busy = S.busy === 'cal:' + key;
    var canWrite = writable() && entry.canMove;
    var dis = canWrite && !busy ? '' : ' disabled aria-disabled="true"';
    var title = entry.label || entry.name;
    var states = [];
    if (entry.skipped) states.push(pill('warn', 'Skipped in ' + entry.year, 'data-skipped-pill'));
    if (entry.overridden) states.push(pill('brand', 'Moved', 'data-moved-pill'));
    var lines = [];
    if (entry.rule) lines.push(esc(entry.rule) + '.');
    if (entry.overridden) lines.push('Moved from ' + esc(day(entry.computedDate)) + '.');
    if (entry.skipped) lines.push('Not sent this year.');
    var actions;
    if (editing) {
      var w = entry.moveWindow || {};
      actions = '<form class="comms-cal-form" data-cal-form="' + esc(key) + '">' +
        '<label class="v2-field">New date<input type="date" name="date" value="' + esc(entry.date) + '"' + (w.from ? ' min="' + esc(w.from) + '"' : '') + (w.to ? ' max="' + esc(w.to) + '"' : '') + ' required></label>' +
        '<label class="v2-field comms-cal-note">Note for yourself (optional)<input type="text" name="note" value="' + esc(entry.note || '') + '" autocomplete="off"></label>' +
        '<div class="v2-actions"><button type="submit" class="btn btn-teal c-sm"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Saving…' : 'Save date') + '</button>' +
        '<button type="button" class="btn c-sm" data-cal-cancel="1">Cancel</button></div>' +
        (w.from ? '<p class="comms-muted">Any day from ' + esc(day(w.from)) + ' to ' + esc(day(w.to)) + '.</p>' : '') +
        '</form>';
    } else {
      var buttons = [];
      if (entry.skipped || entry.overridden) {
        buttons.push('<button type="button" class="btn c-sm" data-cal-clear="' + esc(key) + '"' + dis + '>' + (entry.skipped ? 'Send as planned' : 'Back to ' + esc(day(entry.computedDate))) + '</button>');
      }
      if (!entry.skipped) buttons.push('<button type="button" class="btn c-sm" data-cal-move="' + esc(key) + '"' + dis + '>Move date</button>');
      if (entry.canSkip && !entry.skipped) buttons.push('<button type="button" class="btn c-sm" data-cal-skip="' + esc(key) + '"' + dis + '>Skip in ' + esc(entry.year) + '</button>');
      actions = '<div class="v2-actions">' + buttons.join('') + '</div>' +
        (!writable() ? '<p class="comms-refusal" data-refusal>' + esc(writeRefusal()) + '</p>'
          : !entry.canMove && entry.moveRefusal ? '<p class="comms-refusal" data-refusal>' + esc(entry.moveRefusal) + '</p>' : '');
    }
    return '<li class="comms-tl-item' + (entry.skipped ? ' is-skipped' : '') + '" data-cal="' + esc(key) + '">' +
      '<div class="comms-tl-date" aria-hidden="true"><span class="comms-tl-month">' + esc(p.month) + '</span><span class="comms-tl-day">' + esc(p.day) + '</span><span class="comms-tl-weekday">' + esc(p.weekday) + '</span></div>' +
      '<div class="comms-tl-main">' +
        '<p class="comms-tl-title"><span class="sr-only">' + esc(day(entry.date)) + ': </span>' + esc(title) + ' ' + states.join(' ') + '</p>' +
        (lines.length ? '<p class="comms-muted">' + lines.join(' ') + '</p>' : '') +
        (entry.note ? '<p class="comms-muted" data-cal-note>Note: ' + esc(entry.note) + '</p>' : '') +
        message('cal:' + key, 'data-cal-message') +
      '</div>' +
      '<div class="comms-tl-actions">' + actions + '</div>' +
      '</li>';
  }

  function renderCalendar() {
    var cal = ov().calendar || { notes: [], events: [] };
    var notes = cal.notes || [];
    var events = cal.events || [];
    return '<div class="comms-cal">' +
      '<div class="comms-section-head"><h4>Customer notes</h4><p class="comms-muted">' + esc(day(cal.from)) + ' to ' + esc(day(cal.to)) + '. A move or a skip applies to that year only.</p></div>' +
      (notes.length ? '<ol class="comms-timeline" data-cal-notes>' + notes.map(calItem).join('') + '</ol>' : '<div class="c-empty" data-cal-empty>No customer note falls in this window.</div>') +
      '<div class="comms-section-head"><h4>Other dates</h4><p class="comms-muted">Game day and tax dates. These can be moved, not skipped; a note set from one of them moves with it.</p></div>' +
      (events.length ? '<ol class="comms-timeline" data-cal-events>' + events.map(calItem).join('') + '</ol>' : '<div class="c-empty">None in this window.</div>') +
      '</div>';
  }

  function calEntry(key) {
    var cal = (ov() && ov().calendar) || {};
    var all = (cal.notes || []).concat(cal.events || []);
    for (var i = 0; i < all.length; i++) if (calKey(all[i]) === key) return all[i];
    return null;
  }

  async function calendarWrite(key, body) {
    var entry = calEntry(key);
    if (!entry) return;
    S.busy = 'cal:' + key;
    delete S.msg['cal:' + key];
    render();
    try {
      var data = await post(Object.assign({ eventKey: entry.eventKey, year: entry.year }, body));
      S.cal.editing = null;
      if (data.calendar && S.overview) S.overview.calendar = data.calendar;
      await loadOverview();
      // The entry may have moved out of the window; the message goes with it when it stays.
      say('cal:' + key, data.refreshNote ? data.message + ' ' + data.refreshNote : data.message);
    } catch (e) { say('cal:' + key, e.message, true); }
    S.busy = null;
    render();
  }

  /* ---------- Preview and the test copy ---------- */

  function pvProgram() { return S.pv.program || (programs()[0] && programs()[0].key) || null; }

  function programOptions(selected) {
    return programs().map(function (p) {
      return '<option value="' + esc(p.key) + '"' + (p.key === selected ? ' selected' : '') + '>' + esc(p.code + ' ' + p.name) + '</option>';
    }).join('');
  }

  function renderPreview() {
    var pv = S.pv;
    var data = pv.data;
    var customers = data ? rowsOf(data.customers) : [];
    var customerOptions = '<option value="">First person it goes to today</option>' + customers.map(function (c) {
      var last = c.lastJobAt ? ', last job ' + dateCT(c.lastJobAt) : '';
      return '<option value="' + esc(c.email) + '"' + (c.email === pv.email ? ' selected' : '') + '>' + esc((c.name ? c.name + ' (' + c.email + ')' : c.email) + last) + '</option>';
    }).join('');
    var choices = data && data.choices;
    var choiceField = choices
      ? '<label class="v2-field" for="comms-pv-choice">' + esc(choices.label) + '<select id="comms-pv-choice"><option value="">The one due next</option>' +
          choices.options.map(function (o) { return '<option value="' + esc(o.value) + '"' + (o.value === pv.choice ? ' selected' : '') + '>' + esc(o.label) + '</option>'; }).join('') +
        '</select></label>'
      : '';
    var listLine = pv.error ? '<p class="comms-error" role="alert" data-pv-list-error>' + esc(pv.error) + '</p>'
      : !data ? '<p class="comms-muted" role="status" data-pv-list-loading>Loading customers</p>'
        : '<p class="comms-muted" data-pv-count>' + esc(plural(customers.length, 'customer', 'customers')) + ' to choose from. ' + esc(data.note || '') + (data.truncated ? ' Only the newest are listed.' : '') + '</p>';
    var busyTest = S.busy === 'test';
    var test = '<div class="v2-actions comms-pv-actions">' +
      '<button type="button" class="btn c-sm" data-pv-test="1"' + (busyTest || !pv.result || !pv.result.html ? ' disabled aria-disabled="true"' : '') + '>' + (busyTest ? 'Sending…' : 'Send test to me') + '</button>' +
      (!pv.result || !pv.result.html ? '<span class="comms-muted">A test copy needs an email to show.</span>' : '<span class="comms-muted">Goes only to your address, with [TEST] in the subject. It is not counted.</span>') +
      '</div>' + message('pv:test', 'data-pv-test-message');
    return '<div class="comms-pv">' +
      '<div class="comms-pv-pick">' +
        '<label class="v2-field" for="comms-pv-program">Program<select id="comms-pv-program">' + programOptions(pvProgram()) + '</select></label>' +
        '<label class="v2-field" for="comms-pv-email">Customer<select id="comms-pv-email"' + (data ? '' : ' disabled') + '>' + customerOptions + '</select></label>' +
        choiceField +
      '</div>' + listLine +
      '<div class="comms-pv-result" id="comms-pv-result">' + previewResult() + '</div>' +
      test +
      '</div>';
  }

  function decision(r) {
    var s = r.skip || {};
    if (r.recipient && r.recipient.sample) return '<p class="v2-note" data-decision="sample">' + esc(s.label || 'Invented sample') + '.</p>';
    var who = (r.recipient && (r.recipient.name || r.recipient.email)) || 'This customer';
    var p = programByKey(r.program);
    if (r.wouldSend) {
      return '<p class="v2-note is-ok" data-decision="send">' + esc(who) + ' would get this email today.</p>' +
        (p && p.nextSend && !p.nextSend.active && p.nextSend.reason ? '<p class="comms-muted" data-pv-mode>Right now: ' + esc(p.nextSend.reason) + '</p>' : '');
    }
    return '<p class="v2-note is-warn" data-decision="skip" data-skip-reason="' + esc(s.reason || '') + '">' + esc(who) + ' would not get it: ' + esc(s.label || 'no reason was given') + (/[.!?]$/.test(s.label || '') ? '' : '.') + (s.detail ? ' ' + esc(s.detail) : '') + '</p>';
  }

  function frameBlock(id, width, owner) {
    return '<div class="comms-frame-tools" role="group" aria-label="Preview width">' +
        '<button type="button" class="btn c-sm" data-frame-width="640" data-frame-owner="' + owner + '" aria-pressed="' + (width === '640') + '">Desktop</button>' +
        '<button type="button" class="btn c-sm" data-frame-width="390" data-frame-owner="' + owner + '" aria-pressed="' + (width === '390') + '">Phone</button>' +
      '</div>' +
      '<div class="comms-frame"><iframe id="' + id + '" title="Email preview" sandbox="" style="width:' + width + 'px"></iframe></div>';
  }

  function previewResult() {
    var pv = S.pv;
    if (pv.resultError) return '<p class="comms-error" role="alert" data-pv-error>' + esc(pv.resultError) + '</p>';
    if (!pv.result) return '<p class="comms-muted" role="status" data-pv-loading>' + (pv.previewing ? 'Building the preview' : 'Choose a program and a customer.') + '</p>';
    var r = pv.result;
    var meta = r.html
      ? '<dl class="comms-meta"><div><dt>Subject</dt><dd data-pv-subject>' + esc(r.subject) + '</dd></div><div><dt>Preview line</dt><dd data-pv-preheader>' + esc(r.preheader) + '</dd></div></dl>'
      : '';
    var notes = [r.note, r.linksDisabled ? 'Links in this preview are switched off.' : null];
    var noteText = notes.join(' ').trim();
    return (pv.previewing ? '<p class="comms-muted" role="status">Updating the preview</p>' : '') +
      decision(r) + meta +
      (noteText ? '<p class="comms-muted" data-pv-note>' + esc(noteText) + '</p>' : '') +
      (r.html ? frameBlock('comms-preview-frame', pv.width, 'pv') : '<div class="c-empty" data-pv-no-email>There is no email to show for this customer.</div>');
  }

  function previewArgs() {
    var args = { program: pvProgram() };
    if (S.pv.email) args.email = S.pv.email;
    var choices = S.pv.data && S.pv.data.choices;
    if (choices && S.pv.choice) args[choices.kind] = S.pv.choice;
    return args;
  }

  async function loadPreviewCustomers() {
    var key = pvProgram();
    if (!key) return;
    S.pv.loading = true;
    S.pv.error = null;
    try {
      var data = await get({ view: 'customers', program: key });
      if (pvProgram() === key) S.pv.data = data;
    } catch (e) { if (pvProgram() === key) { S.pv.data = null; S.pv.error = e.message; } }
    S.pv.loading = false;
  }

  async function runPreview() {
    var seq = ++S.pv.seq;
    S.pv.previewing = true;
    S.pv.resultError = null;
    if (S.tab === 'preview') renderPreviewResult();
    try {
      var data = await post(Object.assign({ action: 'preview' }, previewArgs()));
      if (seq !== S.pv.seq) return;
      S.pv.result = data;
    } catch (e) {
      if (seq !== S.pv.seq) return;
      S.pv.result = null;
      S.pv.resultError = e.message;
    }
    S.pv.previewing = false;
    if (S.tab === 'preview') renderBody();
  }
  function renderPreviewResult() {
    var box = el('comms-pv-result');
    if (!box) return;
    box.innerHTML = previewResult();
    fillFrame('comms-preview-frame', S.pv.result && S.pv.result.html);
  }

  async function openPreviewTab() {
    if (!S.pv.data && !S.pv.loading) { await loadPreviewCustomers(); if (S.tab === 'preview') renderBody(); }
    if (!S.pv.result && !S.pv.previewing) await runPreview();
  }

  async function sendTest() {
    S.busy = 'test';
    delete S.msg['pv:test'];
    renderBody();
    try {
      var data = await post(Object.assign({ action: 'test' }, previewArgs()));
      say('pv:test', data.message);
    } catch (e) { say('pv:test', e.message, true); }
    S.busy = null;
    renderBody();
  }

  /* ---------- Edit text ---------- */

  function txProgram() { return S.tx.program || (programs()[0] && programs()[0].key) || null; }
  function txBlocks() { return (S.tx.data && S.tx.data.blocks) || []; }
  function txBlock() {
    var list = txBlocks();
    for (var i = 0; i < list.length; i++) if (list[i].key === S.tx.blockKey) return list[i];
    return list[0] || null;
  }
  function txScope() {
    var b = txBlock();
    if (!b) return null;
    var scopes = b.scopes || [];
    for (var i = 0; i < scopes.length; i++) if (String(scopes[i].year == null ? '' : scopes[i].year) === S.tx.scope) return scopes[i];
    return scopes[0] || null;
  }
  function scopeValue(s) { return s && s.year != null ? String(s.year) : ''; }

  function resetDraft() {
    var s = txScope();
    var b = txBlock();
    S.tx.draft = {};
    if (b && s) b.fields.forEach(function (f) { var v = s.block.fields[f.name]; S.tx.draft[f.name] = v == null ? '' : String(v); });
    S.tx.dirty = false;
  }

  function counter(name, value, max) {
    var n = chars(value);
    return '<span class="comms-counter' + (n > max ? ' is-over' : '') + '" data-counter="' + esc(name) + '">' + n + '/' + max + '</span>';
  }

  function photoField(f, value) {
    var photos = (S.tx.data && S.tx.data.photos) || [];
    var chosen = null;
    var options = photos.map(function (ph) {
      if (ph.path === value) chosen = ph;
      var used = ph.usedBy && ph.usedBy.length ? ' (used by ' + ph.usedBy.join(', ') + ')' : '';
      return '<option value="' + esc(ph.path) + '"' + (ph.path === value ? ' selected' : '') + '>' + esc(ph.path.replace(/^images\//, '') + used) + '</option>';
    }).join('');
    return '<label class="v2-field" for="comms-tx-photo">' + esc(f.label) + '<select id="comms-tx-photo" data-tx-field="photo">' + options + '</select></label>' +
      (chosen ? '<figure class="comms-photo"><img src="/' + esc(chosen.path) + '" alt="' + esc(chosen.alt) + '" loading="lazy"><figcaption class="comms-muted">' + esc(chosen.alt) + '</figcaption></figure>' : '');
  }

  function txField(f) {
    var value = S.tx.draft ? S.tx.draft[f.name] : '';
    if (f.name === 'photo') return photoField(f, value);
    var id = 'comms-tx-' + f.name;
    var head = '<span class="comms-field-head"><span>' + esc(f.label) + (f.required ? '' : ' (optional)') + '</span>' + counter(f.name, value, f.max) + '</span>';
    var multi = f.name === 'body' || f.name === 'footnote';
    return '<label class="v2-field" for="' + id + '">' + head +
      (multi ? '<textarea id="' + id + '" rows="' + (f.name === 'body' ? 7 : 3) + '" spellcheck="true" data-tx-field="' + esc(f.name) + '">' + esc(value) + '</textarea>'
        : '<input id="' + id + '" type="text" autocomplete="off" spellcheck="true" value="' + esc(value) + '" data-tx-field="' + esc(f.name) + '">') +
      '</label>';
  }

  function txCheckPane() {
    var c = S.tx.check;
    if (S.tx.checking && !c) return '<p class="comms-muted" role="status" data-tx-checking>Checking the text</p>';
    if (!c) return '<p class="comms-muted">The email appears here as you type.</p>';
    if (c.requestError) return '<p class="comms-error" role="alert" data-tx-check-error>' + esc(c.requestError) + '</p>';
    var status = S.tx.checking ? '<p class="comms-muted" role="status">Checking the text</p>' : '';
    if (c.problems && c.problems.length) {
      return status + '<div class="v2-note is-bad" role="alert" data-tx-problems><p class="comms-problem-head">This text cannot be sent as written.</p><ul>' +
        c.problems.map(function (pr) { return '<li data-problem-rule="' + esc(pr.rule || '') + '">' + esc(pr.message) + '</li>'; }).join('') + '</ul></div>';
    }
    return status + '<p class="v2-note is-ok" data-tx-ok>The copy checks pass.</p>' +
      '<dl class="comms-meta"><div><dt>Subject</dt><dd data-tx-subject>' + esc(c.subject) + '</dd></div><div><dt>Preview line</dt><dd>' + esc(c.preheader) + '</dd></div></dl>' +
      (c.note ? '<p class="comms-muted" data-tx-note>' + esc(c.note) + ' Links are switched off.</p>' : '') +
      frameBlock('comms-text-frame', S.tx.width, 'tx');
  }

  function versionsTable(scope) {
    var versions = scope.versions || [];
    if (!versions.length) return '<div class="c-empty" data-tx-no-versions>No saved versions. The email uses the default text.</div>';
    var canWrite = !!(S.tx.data && S.tx.data.available);
    return window.cTable([{ t: 'Version', w: '84px' }, { t: 'Status', w: '110px' }, { t: 'Saved', w: '210px' }, { t: 'Subject or first line' }, { t: 'Actions', w: '96px', sr: true }],
      versions.map(function (v) {
        var inUse = scope.block && scope.block.source === 'saved' && v.version === scope.block.version && v.year === scope.block.year;
        var first = v.fields && (v.fields.subject || String(v.fields.body || '').split('\n')[0]) || '';
        return [
          'v' + esc(v.version),
          inUse ? pill('ok', 'In use') : v.status === 'retired' ? pill('info', 'Retired') : pill('brand', 'Saved'),
          esc(when(v.savedAt)),
          '<span class="comms-break">' + esc(first) + '</span>',
          inUse || !canWrite ? '' : '<button type="button" class="btn c-sm" data-tx-restore="' + esc(v.version) + '">Restore</button>',
        ];
      }), versions.map(function (v) { return 'data-version="' + esc(v.version) + '"'; }));
  }

  function renderText() {
    var tx = S.tx;
    var pick = '<label class="v2-field" for="comms-tx-program">Program<select id="comms-tx-program">' + programOptions(txProgram()) + '</select></label>';
    if (tx.error) return '<div class="comms-tx"><div class="comms-pv-pick">' + pick + '</div><p class="comms-error" role="alert" data-tx-error>' + esc(tx.error) + '</p></div>';
    if (!tx.data) return '<div class="comms-tx"><div class="comms-pv-pick">' + pick + '</div><p class="comms-muted" role="status" data-tx-loading>Loading the text</p></div>';
    var blocks = txBlocks();
    if (!blocks.length) return '<div class="comms-tx"><div class="comms-pv-pick">' + pick + '</div><div class="c-empty" data-tx-none>This email has no text to edit.</div></div>';
    var b = txBlock();
    var s = txScope();
    var blockPick = '<label class="v2-field" for="comms-tx-block">Text<select id="comms-tx-block">' + blocks.map(function (x) {
      return '<option value="' + esc(x.key) + '"' + (x.key === b.key ? ' selected' : '') + '>' + esc(x.label) + '</option>';
    }).join('') + '</select></label>';
    var scopePick = (b.scopes || []).length > 1
      ? '<label class="v2-field" for="comms-tx-scope">Applies to<select id="comms-tx-scope">' + b.scopes.map(function (x) {
          return '<option value="' + esc(scopeValue(x)) + '"' + (x === s ? ' selected' : '') + '>' + esc(x.label) + '</option>';
        }).join('') + '</select></label>'
      : '';
    var busy = tx.busy;
    var canSave = !!tx.data.available;
    var saveRefusal = !canSave && tx.data.setupRequired ? tx.data.setupRequired.message : null;
    var tokens = b.tokens && b.tokens.length ? '<p class="comms-muted" data-tx-tokens>Placeholders this text can use: ' + b.tokens.map(function (t) { return '{' + esc(t) + '}'; }).join(', ') + '.</p>' : '';
    var actions = '<div class="v2-actions">' +
      '<button type="button" class="btn btn-teal c-sm" data-tx-save="1"' + (canSave && !busy ? '' : ' disabled aria-disabled="true"') + '>' + (busy === 'save' ? 'Saving…' : 'Save') + '</button>' +
      (tx.dirty ? '<button type="button" class="btn c-sm" data-tx-discard="1"' + (busy ? ' disabled' : '') + '>Discard changes</button>' : '') +
      (s.canUndo && canSave ? '<button type="button" class="btn c-sm" data-tx-undo="1"' + (busy ? ' disabled' : '') + '>Undo last save</button>' : '') +
      '</div>' + (saveRefusal ? '<p class="comms-refusal" data-refusal>' + esc(saveRefusal) + '</p>' : '');
    var msg = tx.msg ? '<div class="comms-message' + (tx.msg.error ? ' is-error' : '') + '" role="' + (tx.msg.error ? 'alert' : 'status') + '" data-tx-message><p>' + esc(tx.msg.text) + '</p>' +
      (tx.msg.problems && tx.msg.problems.length > 1 ? '<ul>' + tx.msg.problems.map(function (pr) { return '<li>' + esc(pr.message) + '</li>'; }).join('') + '</ul>' : '') + '</div>' : '';
    return '<div class="comms-tx">' +
      '<div class="comms-pv-pick">' + pick + blockPick + scopePick + '</div>' +
      '<p class="comms-muted" data-tx-source>' + esc(s.source) + (tx.data.note ? ' ' + esc(tx.data.note) : '') + '</p>' +
      '<div class="comms-tx-grid">' +
        '<div class="comms-tx-form" id="comms-tx-form">' + b.fields.map(txField).join('') + tokens + actions + msg + '</div>' +
        '<div class="comms-tx-preview" id="comms-tx-preview">' + txCheckPane() + '</div>' +
      '</div>' +
      '<div class="comms-section-head"><h4>Versions</h4><p class="comms-muted">' + esc(s.label) + '. Restoring a version saves it again as the newest.</p></div>' +
      '<div id="comms-tx-versions">' + versionsTable(s) + '</div>' +
      '</div>';
  }

  async function loadBlocks(keepSelection) {
    var key = txProgram();
    if (!key) return;
    S.tx.loading = true;
    S.tx.error = null;
    try {
      var data = await get({ view: 'blocks', program: key });
      if (txProgram() !== key) return;
      S.tx.data = data;
      if (!keepSelection || !txBlock() || txBlock().key !== S.tx.blockKey) { S.tx.blockKey = data.blocks && data.blocks[0] ? data.blocks[0].key : null; S.tx.scope = ''; }
      resetDraft();
    } catch (e) { if (txProgram() === key) { S.tx.data = null; S.tx.error = e.message; } }
    S.tx.loading = false;
  }

  function readTxFields() {
    var form = el('comms-tx-form');
    if (!form || !S.tx.draft) return;
    form.querySelectorAll('[data-tx-field]').forEach(function (node) { S.tx.draft[node.getAttribute('data-tx-field')] = node.value; });
  }

  function scheduleCheck(delay) {
    clearTimeout(S.tx.timer);
    S.tx.timer = setTimeout(runCheck, delay == null ? 500 : delay);
  }

  async function runCheck() {
    var b = txBlock();
    var s = txScope();
    if (!b || !s || !S.tx.draft) return;
    var seq = ++S.tx.seq;
    S.tx.checking = true;
    renderCheckPane();
    var body = { action: 'preview_block', program: txProgram(), blockKey: b.key, fields: Object.assign({}, S.tx.draft) };
    if (s.year != null) body.year = s.year;
    var result;
    try { result = await post(body); } catch (e) { result = { requestError: e.message }; }
    if (seq !== S.tx.seq) return;
    S.tx.check = result;
    S.tx.checking = false;
    renderCheckPane();
  }
  function renderCheckPane() {
    var box = el('comms-tx-preview');
    if (!box || S.tab !== 'text') return;
    box.innerHTML = txCheckPane();
    fillFrame('comms-text-frame', S.tx.check && S.tx.check.html);
  }

  async function saveText() {
    readTxFields();
    var b = txBlock();
    var s = txScope();
    if (!b || !s) return;
    S.tx.busy = 'save';
    S.tx.msg = null;
    renderBody();
    var body = { action: 'save_block', program: txProgram(), blockKey: b.key, fields: Object.assign({}, S.tx.draft), baseVersion: s.baseVersion };
    if (s.year != null) body.year = s.year;
    try {
      var data = await post(body);
      S.tx.msg = { text: data.refreshNote ? data.message + ' ' + data.refreshNote : data.message, error: false };
      await loadBlocks(true);
      scheduleCheck(0);
    } catch (e) {
      S.tx.msg = { text: e.message, error: true, problems: e.problems };
    }
    S.tx.busy = null;
    renderBody();
  }

  async function revertText(version) {
    var b = txBlock();
    var s = txScope();
    if (!b || !s) return;
    S.tx.busy = 'revert';
    S.tx.msg = null;
    renderBody();
    var body = { action: 'revert_block', program: txProgram(), blockKey: b.key };
    if (s.year != null) body.year = s.year;
    if (version != null) body.version = Number(version);
    try {
      var data = await post(body);
      S.tx.msg = { text: data.refreshNote ? data.message + ' ' + data.refreshNote : data.message, error: false };
      await loadBlocks(true);
      scheduleCheck(0);
    } catch (e) { S.tx.msg = { text: e.message, error: true, problems: e.problems }; }
    S.tx.busy = null;
    renderBody();
  }

  async function openTextTab() {
    if (!S.tx.data && !S.tx.loading) { await loadBlocks(false); if (S.tab === 'text') renderBody(); }
    if (!S.tx.check && txBlock()) scheduleCheck(0);
  }

  /* ---------- History ---------- */

  function hsProgram() { return S.hs.program || (programs()[0] && programs()[0].key) || null; }

  var STAT_LISTS = [
    { key: 'sent', label: 'Sent' },
    { key: 'delivered', label: 'Delivered' },
    { key: 'bounced', label: 'Bounced' },
    { key: 'complained', label: 'Spam reports' },
    { key: 'clicked', label: 'Clicked' },
    { key: 'unsubscribed', label: 'Turned off' },
    { key: 'bookingsWithin14Days', label: 'Booked after' },
  ];

  function statTable(key, rows) {
    if (!rows.length) return '<div class="c-empty" data-empty-list>Nobody.</div>';
    var attrs = rows.map(function () { return 'data-row'; });
    if (key === 'bookingsWithin14Days') {
      return window.cTable([{ t: 'Email' }, { t: 'Booking', w: '150px' }, { t: 'Booked', w: '200px' }, { t: 'Email sent', w: '200px' }, { t: 'Status', w: '110px' }],
        rows.map(function (r) { return [esc(r.email), esc(r.bookingRef), esc(when(r.bookedAt)), esc(when(r.emailSentAt)), esc(r.status)]; }), attrs);
    }
    if (key === 'unsubscribed') {
      return window.cTable([{ t: 'Email' }, { t: 'How', w: '160px' }, { t: 'When', w: '200px' }],
        rows.map(function (r) { return [esc(r.email), esc(r.source || ''), esc(when(r.at))]; }), attrs);
    }
    return window.cTable([{ t: 'Email' }, { t: 'Delivery', w: '130px' }, { t: 'Sent', w: '200px' }, { t: 'Clicked', w: '200px' }],
      rows.map(function (r) { return [esc(r.email), esc(r.status), esc(when(r.sentAt)), esc(when(r.clickedAt))]; }), attrs);
  }

  function renderHistory() {
    var hs = S.hs;
    var pick = '<div class="comms-pv-pick"><label class="v2-field" for="comms-hs-program">Program<select id="comms-hs-program">' + programOptions(hsProgram()) + '</select></label>' +
      '<div class="v2-field"><span>Period</span><div class="tabs comms-seg" role="group" aria-label="Period">' + HISTORY_DAYS.map(function (d) {
        var on = d === hs.days;
        return '<button type="button" class="tab' + (on ? ' active' : '') + '" aria-pressed="' + on + '" data-hs-days="' + d + '">' + d + ' days</button>';
      }).join('') + '</div></div></div>';
    if (hs.migration) return '<div class="comms-hs">' + pick + '<p class="v2-note is-warn" role="status" data-comms-migration>' + esc(hs.migration) + '</p></div>';
    if (hs.error) return '<div class="comms-hs">' + pick + '<p class="comms-error" role="alert" data-hs-error>' + esc(hs.error) + '</p></div>';
    var d = hs.data;
    if (!d) {
      return '<div class="comms-hs">' + pick + '<p class="comms-muted" role="status" data-hs-loading>Loading the history</p>' +
        '<div class="comms-figures">' + STAT_LISTS.map(function (s) { return placeholderFigure(s.label); }).join('') + '</div></div>';
    }
    var stats = d.stats || {};
    var figs = STAT_LISTS.map(function (s) {
      var value = stats[s.key];
      if (value == null) return '<span class="comms-figure is-static" data-count-na="' + s.key + '"><span class="comms-figure-value">n/a</span><span class="comms-figure-label">' + esc(s.label) + '</span></span>';
      return figure('history', s.key, s.label, rowsOf(value), s.key === 'bounced' || s.key === 'complained' ? (rowsOf(value).length ? 'bad' : null) : s.key === 'bookingsWithin14Days' ? (rowsOf(value).length ? 'ok' : null) : null);
    }).join('');
    var openKey = S.open.history;
    var openRows = openKey && stats[openKey] ? rowsOf(stats[openKey]) : null;
    var basis = d.basis || {};
    var runs = rowsOf(d.runs);
    var sends = rowsOf(d.sends);
    var runTable = runs.length
      ? window.cTable([{ t: 'Day', w: '150px' }, { t: 'Mode', w: '96px' }, { t: 'Eligible', w: '84px', c: 'c-num' }, { t: 'Sent', w: '72px', c: 'c-num' }, { t: 'Problem' }, { t: 'Actions', w: '84px', sr: true }],
        runs.map(function (r) {
          var choice = modeChoice(r.mode);
          var key = r.runDay + '|' + r.mode;
          return [esc(day(r.runDay)), choice ? pill(r.mode === 'live' ? 'ok' : 'brand', choice.label) : esc(r.mode), String(r.eligibleCount), String(r.sentCount),
            r.error ? '<span class="comms-error-text">' + esc(r.error) + '</span>' : '',
            '<button type="button" class="btn c-sm" data-hs-run="' + esc(key) + '">' + (hs.runKey === key && hs.run ? 'Close' : 'Open') + '</button>'];
        }), runs.map(function (r) { var key = r.runDay + '|' + r.mode; return 'data-run-row="' + esc(key) + '"' + (hs.runKey === key ? ' class="is-selected"' : ''); }))
      : '<div class="c-empty" data-hs-no-runs>No runs in this period.</div>';
    var runDetail = hs.runError ? '<p class="comms-error" role="alert">' + esc(hs.runError) + '</p>'
      : hs.run ? '<div class="comms-run-open" data-run-open>' + runView('history-run', hs.run) + '</div>' : '';
    var sendTable = sends.length
      ? window.cTable([{ t: 'Customer' }, { t: 'For', w: '200px' }, { t: 'Status', w: '96px' }, { t: 'Reason' }, { t: 'When', w: '200px' }],
        sends.map(function (r) { return [esc(r.email), '<span class="comms-break">' + esc(r.periodKey) + '</span>', esc(r.status), esc(r.skipReason || ''), esc(when(r.sentAt))]; }),
        sends.map(function () { return 'data-row'; }))
      : '<div class="c-empty" data-hs-no-sends>No emails recorded in this period.</div>';
    return '<div class="comms-hs">' + pick +
      (hs.loading ? '<p class="comms-muted" role="status">Updating the history</p>' : '') +
      '<div class="comms-figures" data-hs-figures>' + figs + '</div>' +
      '<dl class="comms-basis" data-hs-basis>' +
        (basis.label ? '<dt>Booked after</dt><dd>' + esc(basis.label) + '</dd>' : '') +
        (basis.clicked ? '<dt>Clicked</dt><dd>' + esc(basis.clicked) + '</dd>' : '') +
        (basis.unsubscribed ? '<dt>Turned off</dt><dd>' + esc(basis.unsubscribed) + '</dd>' : '') +
      '</dl>' +
      (openRows ? '<div class="comms-list" data-open-list="' + esc(openKey) + '">' + statTable(openKey, openRows) + '</div>' : '') +
      '<div class="comms-section-head"><h4>Runs</h4><p class="comms-muted">Each daily run, newest first. Open one to see who it counted.</p></div>' + runTable + runDetail +
      '<div class="comms-section-head"><h4>Emails recorded</h4><p class="comms-muted">Live sends only; Shadow runs record nothing here.</p></div>' + sendTable +
      '</div>';
  }

  async function loadHistory() {
    var key = hsProgram();
    if (!key) return;
    S.hs.loading = true;
    S.hs.error = null;
    S.hs.migration = null;
    if (S.tab === 'history') renderBody();
    try {
      var data = await get({ view: 'history', program: key, days: S.hs.days });
      if (hsProgram() !== key) return;
      S.hs.data = data;
    } catch (e) {
      if (hsProgram() !== key) return;
      S.hs.data = null;
      if (e.code === MIGRATION_CODE) S.hs.migration = e.message;
      else S.hs.error = e.message;
    }
    S.hs.loading = false;
    if (S.tab === 'history') renderBody();
  }

  async function toggleRun(key) {
    if (S.hs.runKey === key && S.hs.run) { S.hs.runKey = null; S.hs.run = null; S.hs.runError = null; renderBody(); return; }
    var parts = key.split('|');
    S.hs.runKey = key;
    S.hs.run = null;
    S.hs.runError = null;
    delete S.open['history-run'];
    renderBody();
    try {
      var data = await get({ view: 'run', program: hsProgram(), runDay: parts[0], mode: parts[1] });
      if (S.hs.runKey === key) S.hs.run = data.run;
    } catch (e) { if (S.hs.runKey === key) S.hs.runError = e.message; }
    renderBody();
  }

  /* ---------- loading ---------- */

  async function loadOverview() {
    S.loading = true;
    if (!S.overview) renderNotes();
    try {
      S.overview = await get();
      S.error = null;
    } catch (e) { S.error = e.message; }
    S.loading = false;
  }

  async function openTab(tab) {
    S.tab = tab;
    S.confirm = null;
    render();
    if (!ov()) return;
    if (tab === 'preview') await openPreviewTab();
    else if (tab === 'text') await openTextTab();
    else if (tab === 'history' && !S.hs.data && !S.hs.loading && !S.hs.migration) await loadHistory();
  }

  async function load() {
    // The frame is drawn at once in its final shape, so nothing moves when the data arrives.
    if (!S.loaded) { S.loaded = true; S.loading = true; render(); }
    await loadOverview();
    render();
    await openTab(S.tab);
  }

  async function refresh() {
    await loadOverview();
    if (S.tab === 'preview') { S.pv.data = null; await loadPreviewCustomers(); S.pv.result = null; render(); await runPreview(); }
    else if (S.tab === 'text') { await loadBlocks(true); render(); scheduleCheck(0); }
    else if (S.tab === 'history') { render(); await loadHistory(); }
    render();
  }

  /* ---------- events ---------- */

  document.addEventListener('click', function (event) {
    var t = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!t || !t.closest('#communications-view')) return;
    var d = t.dataset;
    if (d.commsTab) { openTab(d.commsTab); return; }
    if (d.kpi) {
      if (d.kpi === 'notes') { openTab('calendar'); return; }
      S.kpiOpen = S.kpiOpen === d.kpi ? null : d.kpi;
      renderKpis();
      return;
    }
    if (d.commsOpen) {
      S.open[d.commsOpen] = S.open[d.commsOpen] === d.list ? null : d.list;
      renderBody();
      return;
    }
    if (d.commsMode) {
      var p = programByKey(d.program);
      var m = modeChoice(d.commsMode);
      if (!p || !m || p.mode === m.value) return;
      if (m.confirm) { S.confirm = { program: p.key, mode: m.value }; delete S.msg['program:' + p.key]; renderBody(); return; }
      setMode(p.key, m.value);
      return;
    }
    if (d.commsModeConfirm) { setMode(d.commsModeConfirm, d.mode); return; }
    if (d.commsCancel) { S.confirm = null; renderBody(); return; }
    if (d.commsPause) { setPaused(d.commsPause, d.paused === 'true'); return; }
    if (d.calMove) { S.cal.editing = d.calMove; delete S.msg['cal:' + d.calMove]; renderBody(); return; }
    if (d.calCancel) { S.cal.editing = null; renderBody(); return; }
    if (d.calSkip) { calendarWrite(d.calSkip, { action: 'calendar_override', skip: true }); return; }
    if (d.calClear) { calendarWrite(d.calClear, { action: 'calendar_clear' }); return; }
    if (d.frameWidth) {
      if (d.frameOwner === 'tx') { S.tx.width = d.frameWidth; renderCheckPane(); } else { S.pv.width = d.frameWidth; renderPreviewResult(); }
      return;
    }
    if (d.pvTest) { sendTest(); return; }
    if (d.txSave) { saveText(); return; }
    if (d.txDiscard) { resetDraft(); S.tx.msg = null; renderBody(); scheduleCheck(0); return; }
    if (d.txUndo) { revertText(null); return; }
    if (d.txRestore) { revertText(d.txRestore); return; }
    if (d.hsDays) { S.hs.days = Number(d.hsDays); S.open.history = null; S.hs.run = null; S.hs.runKey = null; loadHistory(); return; }
    if (d.hsRun) { toggleRun(d.hsRun); }
  });

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || !form.closest || !form.closest('#communications-view') || !form.dataset.calForm) return;
    event.preventDefault();
    var date = form.elements.date ? form.elements.date.value : '';
    var note = form.elements.note ? form.elements.note.value : '';
    calendarWrite(form.dataset.calForm, { action: 'calendar_override', date: date, note: note });
  });

  document.addEventListener('change', function (event) {
    var t = event.target;
    if (!t || !t.closest || !t.closest('#communications-view')) return;
    if (t.id === 'comms-pv-program') {
      S.pv.program = t.value; S.pv.email = ''; S.pv.choice = ''; S.pv.data = null; S.pv.result = null; delete S.msg['pv:test'];
      renderBody();
      loadPreviewCustomers().then(function () { renderBody(); return runPreview(); });
      return;
    }
    if (t.id === 'comms-pv-email') { S.pv.email = t.value; delete S.msg['pv:test']; runPreview(); return; }
    if (t.id === 'comms-pv-choice') { S.pv.choice = t.value; delete S.msg['pv:test']; runPreview(); return; }
    if (t.id === 'comms-tx-program') {
      S.tx.program = t.value; S.tx.data = null; S.tx.check = null; S.tx.msg = null;
      renderBody();
      loadBlocks(false).then(function () { renderBody(); if (txBlock()) scheduleCheck(0); });
      return;
    }
    if (t.id === 'comms-tx-block' || t.id === 'comms-tx-scope') {
      if (t.id === 'comms-tx-block') { S.tx.blockKey = t.value; S.tx.scope = ''; } else S.tx.scope = t.value;
      resetDraft(); S.tx.check = null; S.tx.msg = null;
      renderBody(); scheduleCheck(0);
      return;
    }
    if (t.id === 'comms-tx-photo') { readTxFields(); S.tx.dirty = true; renderBody(); scheduleCheck(0); return; }
    if (t.id === 'comms-hs-program') { S.hs.program = t.value; S.hs.data = null; S.open.history = null; S.hs.run = null; S.hs.runKey = null; loadHistory(); }
  });

  // Typing updates the counter and the live check without redrawing the
  // fields, so the cursor stays where it is.
  document.addEventListener('input', function (event) {
    var t = event.target;
    if (!t || !t.dataset || !t.dataset.txField || !t.closest('#communications-view')) return;
    readTxFields();
    var name = t.dataset.txField;
    var b = txBlock();
    var max = 0;
    (b ? b.fields : []).forEach(function (f) { if (f.name === name) max = f.max; });
    var box = document.querySelector('#communications-view [data-counter="' + name + '"]');
    if (box) {
      var n = chars(t.value);
      box.textContent = n + '/' + max;
      box.classList.toggle('is-over', n > max);
    }
    if (!S.tx.dirty) {
      S.tx.dirty = true;
      var actions = document.querySelector('#comms-tx-form .v2-actions');
      if (actions && !actions.querySelector('[data-tx-discard]')) actions.insertAdjacentHTML('beforeend', '<button type="button" class="btn c-sm" data-tx-discard="1">Discard changes</button>');
    }
    if (S.tx.msg) { S.tx.msg = null; var m = document.querySelector('#comms-tx-form [data-tx-message]'); if (m) m.remove(); }
    scheduleCheck();
  });

  window.OwnerCommunications = { load: load, refresh: refresh };
})();
