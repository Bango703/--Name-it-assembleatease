// Owner Easer Notices screen: "Write a notice" (the owner's own notice to
// Easers), the built-in one-time notices (holiday payout dates, tax
// information) and the list of notices the owner wrote.
// Everything shown comes from the server: /api/owner/easer-custom-notice
// (rules in api/_easer-custom-notices.js) and /api/owner/easer-notices (rules in
// api/_easer-notices.js). Each number is the length of the list the server sent
// beside it, and every refusal shows the server's reason.
(function () {
  'use strict';
  var state = { notices: null, error: null, loading: false, confirming: null, busy: null, messages: {}, open: {} };
  // The composer and the list of notices the owner wrote.
  var compose = {
    loaded: false, loading: false, migration: null, error: null, config: null, history: null, historyError: null,
    current: null, draft: { subject: '', body: '', audience: '' }, dirty: false, dirtyAudience: false,
    audienceInfo: null, audienceError: null, busy: null, confirming: false, message: null, open: null,
  };

  function el(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function headers(json) { var h = typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {}; return json ? Object.assign({}, h, { 'Content-Type': 'application/json' }) : h; }
  function when(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT';
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  // A hyphenated word ("1099-NEC") never breaks at its hyphen.
  function keepWords(text) { return esc(text).replace(/(\S+-\S+)/g, '<span class="notices-nowrap">$1</span>'); }
  // Characters as the server counts them (code points).
  function chars(v) { return Array.from(String(v || '')).length; }
  // Counted as the server counts what it stores (normalizeCustomNotice): the
  // subject on one line with single spaces, the message without trailing
  // spaces or blank lines at either end.
  var CONTROLS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;
  function storedLength(value, field) {
    var v = String(value || '');
    if (field === 'subject') v = v.replace(/\r\n?|\n|\t/g, ' ').replace(CONTROLS, '').replace(/\s+/g, ' ').trim();
    else v = v.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROLS, '').replace(/[ \u00a0]+$/gm, '').replace(/^\n+|\n+$/g, '');
    return chars(v);
  }

  async function call(url, body) {
    var response;
    try {
      response = await fetch(url, body
        ? { method: 'POST', cache: 'no-store', headers: headers(true), body: JSON.stringify(body) }
        : { cache: 'no-store', headers: headers(false) });
    } catch (e) {
      var offline = new Error('The dashboard could not reach the server. Refresh to try again.');
      offline.unreachable = true;
      throw offline;
    }
    var data = {};
    try { data = await response.json(); } catch (e) { data = {}; }
    if (!response.ok) {
      var err = new Error(data.error || ('The server did not answer (status ' + response.status + '). Refresh to try again.'));
      err.notice = data.notice || null;
      err.custom = data.custom || null;
      err.code = data.code || null;
      throw err;
    }
    return data;
  }
  function request(body) { return call('/api/owner/easer-notices', body); }
  function customRequest(body, query) { return call('/api/owner/easer-custom-notice' + (query || ''), body); }

  var STATUS = {
    ready: { label: 'Ready to send', tone: 'info' },
    partly_sent: { label: 'Partly sent', tone: 'warn' },
    complete: { label: 'Sent to everyone', tone: 'ok' },
    complete_except: { label: 'Sent; some cannot be sent', tone: 'warn' },
    empty: { label: 'No Easers in audience', tone: 'info' },
    not_yet: { label: 'Not open yet', tone: 'info' },
    closed: { label: 'Closed', tone: 'info' },
    unavailable: { label: 'Could not load', tone: 'bad' },
  };
  // A notice the owner wrote, by the server's verdict (customNoticeProgress).
  var CUSTOM_STATUS = {
    draft: { label: 'Draft', tone: 'info' },
    not_sent: { label: 'Not sent yet', tone: 'warn' },
    partly_sent: { label: 'Partly sent', tone: 'warn' },
    retrying: { label: 'Retrying', tone: 'info' },
    sent: { label: 'Sent', tone: 'ok' },
  };
  function customStatus(n) { var k = n.progress || n.status; return CUSTOM_STATUS[k] || { label: k, tone: 'info' }; }

  function day(ms) { return new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }); }
  function windowText(n) {
    if (n.window === 'not_yet') return 'Can be sent from ' + day(Date.parse(n.availableFrom)) + ' (Central)';
    if (n.window === 'closed') return 'Closed after ' + day(Date.parse(n.availableUntil) - 1) + ' (Central)';
    return 'Can be sent through ' + day(Date.parse(n.availableUntil) - 1) + ' (Central)';
  }

  function nameList(rows, withDate) {
    if (!rows.length) return '<p class="notices-muted">None.</p>';
    return '<ul class="notices-names">' + rows.map(function (r) {
      return '<li>' + esc(r.name) +
        (withDate && r.sentAt ? ' <span class="notices-muted">' + esc(when(r.sentAt)) + '</span>' : '') +
        (r.reason ? ' <span class="notices-muted">' + esc(r.reason) + '</span>' : '') + '</li>';
    }).join('') + '</ul>';
  }

  // owner: the notice key, or 'compose'. openKey: the list open there.
  function figure(owner, openKey, key, label, rows) {
    var open = openKey === key;
    return '<button type="button" class="notices-figure' + (open ? ' is-open' : '') + '" data-notice-list="' + esc(owner) + '" data-list="' + key + '" aria-expanded="' + open + '">' +
      '<span class="notices-figure-value" data-count="' + key + '">' + rows.length + '</span><span class="notices-figure-label">' + esc(label) + '</span></button>';
  }

  // Every "Left out" number opens into the accounts it counted.
  var EXCLUDED = [
    { kind: 'owner', one: 'owner account', many: 'owner accounts' },
    { kind: 'demo', one: 'demo account', many: 'demo accounts' },
    { kind: 'test', one: 'test account', many: 'test accounts' },
    { kind: 'noEmail', one: 'without an email', many: 'without an email' },
    { kind: 'closed', one: 'closed account', many: 'closed accounts' },
  ];
  function excludedRows(excluded, kind) { return (excluded && excluded[kind]) || []; }
  // Nothing left out: no line at all.
  function leftOut(owner, openKey, excluded) {
    if (!excluded) return '';
    var parts = [];
    EXCLUDED.forEach(function (x) {
      var rows = excludedRows(excluded, x.kind);
      if (!rows.length) return;
      var key = 'excluded-' + x.kind;
      var open = openKey === key;
      parts.push('<button type="button" class="notices-link' + (open ? ' is-open' : '') + '" data-notice-list="' + esc(owner) + '" data-list="' + key + '" aria-expanded="' + open + '">' +
        '<span data-count="' + key + '">' + rows.length + '</span> ' + esc(rows.length === 1 ? x.one : x.many) + '</button>');
    });
    if (!parts.length) return '';
    return '<p class="notices-muted" data-left-out>Left out: ' + parts.join(', ') + '.</p>';
  }

  function listRows(n, key, excluded) {
    if (key === 'sent') return n.sent || [];
    if (key === 'pending') return n.pending || [];
    if (key === 'notSendable') return n.notSendable || [];
    if (key && key.indexOf('excluded-') === 0) return excludedRows(excluded, key.slice(9));
    return n.audience || [];
  }

  function subjectLine(n) {
    var subjects = n.subjects && n.subjects.length ? n.subjects : [{ when: null, subject: n.subject }];
    if (subjects.length === 1) return '<p class="notices-muted">Subject: ' + esc(subjects[0].subject) + '</p>';
    return subjects.map(function (x) { return '<p class="notices-muted">Subject (' + esc(x.when) + '): ' + esc(x.subject) + '</p>'; }).join('');
  }

  function confirmWho(press, pending) {
    return press < pending.length
      ? 'the first ' + press + ' of ' + plural(pending.length, 'Easer', 'Easers') + ' now? Press Send again for the rest.'
      : plural(pending.length, 'Easer', 'Easers') + ' now?';
  }

  // A built-in notice. The card holds the rows that line up across cards
  // (title, subjects, audience, figures, left out, buttons); an open list,
  // the confirmation and the result sit below it and never stretch the card
  // beside it.
  function card(n) {
    var s = STATUS[n.status] || { label: n.status, tone: 'info' };
    var unknown = n.status === 'unavailable' || !n.pending;
    var audience = n.audience || [];
    var sent = n.sent || [];
    var pending = n.pending || [];
    var notSendable = n.notSendable || [];
    var openList = state.open[n.key];
    var msg = state.messages[n.key];
    var busy = state.busy === n.key;
    // One press sends at most thisPressCount (the per-press cap and the 24-hour limit).
    var press = typeof n.thisPressCount === 'number' ? Math.min(n.thisPressCount, pending.length) : pending.length;
    var sendLabel = unknown ? 'Send' : 'Send to ' + plural(press, 'Easer', 'Easers');
    var confirming = state.confirming === n.key && !unknown;
    var actions;
    if (confirming) {
      actions = '<div class="notices-actions" role="group" aria-label="Confirm send">' +
        '<button type="button" class="btn btn-teal c-sm" data-notice-send-confirm="' + esc(n.key) + '" data-count="' + pending.length + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : esc(sendLabel)) + '</button>' +
        '<button type="button" class="btn c-sm" data-notice-cancel="1"' + (busy ? ' disabled' : '') + '>Cancel</button></div>';
    } else {
      actions = '<div class="notices-actions">' +
        '<button type="button" class="btn c-sm" data-notice-preview="' + esc(n.key) + '">Preview</button>' +
        '<button type="button" class="btn c-sm" data-notice-test="' + esc(n.key) + '"' + (busy ? ' disabled' : '') + '>Send test to me</button>' +
        '<button type="button" class="btn btn-teal c-sm" data-notice-send="' + esc(n.key) + '"' + (n.canSend && !busy ? '' : ' disabled aria-disabled="true"') + '>' + esc(sendLabel) + '</button>' +
        // An unavailable notice already shows its reason once, above the figures.
        (!n.canSend && n.sendRefusal && n.status !== 'unavailable' ? '<p class="notices-refusal" data-refusal>' + esc(n.sendRefusal) + '</p>' : '') +
        '</div>';
    }
    var figures = unknown ? '' :
      '<div class="notices-figures">' + figure(n.key, openList, 'audience', 'In audience', audience) + figure(n.key, openList, 'sent', 'Sent', sent) + figure(n.key, openList, 'pending', 'Waiting', pending) +
      (notSendable.length ? figure(n.key, openList, 'notSendable', 'Cannot be sent', notSendable) : '') + '</div>';
    var openRows = openList ? listRows(n, openList, n.excluded) : null;
    var extra = (confirming ? '<div class="notices-confirm" role="alertdialog" aria-label="Confirm send"><p class="notices-confirm-text">Send "' + esc(n.title) + '" to ' + esc(confirmWho(press, pending)) + ' Each Easer gets it once.</p></div>' : '') +
      (openRows ? '<div class="notices-list" data-open-list="' + esc(openList) + '">' + nameList(openRows, openList === 'sent') + '</div>' : '') +
      (msg ? '<p class="notices-message' + (msg.error ? ' notices-error' : '') + '" role="status" data-message>' + esc(msg.text) + '</p>' : '');
    return '<div class="notices-item" data-notice="' + esc(n.key) + '">' +
      '<article class="notices-card v2-card">' +
      '<header class="notices-head notices-r1"><h3 class="notices-title">' + keepWords(n.title) + '</h3>' +
      '<span class="c-pill c-pill--' + s.tone + '" data-status>' + esc(s.label) + '</span></header>' +
      '<div class="notices-r2">' + subjectLine(n) + '</div>' +
      '<div class="notices-r3"><p class="notices-muted">' + esc(n.audienceLabel) + ' ' + esc(windowText(n)) + '.</p>' +
      (n.status === 'unavailable' ? '<p class="notices-error" role="alert" data-reason>' + esc(n.reason) + '</p>' : '') + '</div>' +
      '<div class="notices-r4">' + figures + '</div>' +
      '<div class="notices-r5">' + leftOut(n.key, openList, n.excluded) + '</div>' +
      '<div class="notices-r6">' + actions + '</div>' +
      '</article>' +
      '<div class="notices-extra">' + extra + '</div>' +
      '</div>';
  }

  function render() {
    var body = el('easer-notices-body');
    if (!body) return;
    var top = '';
    if (state.loading) top = '<p class="notices-muted notices-status" role="status" data-loading>Loading notices</p>';
    else if (state.error) {
      top = '<p class="notices-error notices-status" role="alert" data-load-error>' + esc(state.error) +
        (state.notices ? ' The figures below are from the last successful load and may be out of date.' : '') + '</p>';
    }
    if (!state.notices) { body.innerHTML = top; return; }
    body.innerHTML = top + (state.notices.length ? state.notices.map(card).join('') : '<div class="v2-empty">No notices are set up.</div>');
  }

  function replaceNotice(n) {
    if (!n || !state.notices) return;
    state.notices = state.notices.map(function (x) { return x.key === n.key ? n : x; });
  }

  async function loadBuiltIn() {
    if (state.loading) return;
    state.loading = true;
    render();
    try { var data = await request(); state.notices = data.notices || []; state.error = null; }
    catch (e) { state.error = e.message; }
    state.loading = false;
    render();
  }

  function say(key, text, isError) { state.messages[key] = { text: text, error: !!isError }; }

  function showPreview(data) {
    var modal = el('easer-notice-preview');
    var frame = el('easer-notice-preview-frame');
    if (!modal || !frame) return;
    el('easer-notice-preview-subject').textContent = data.subject;
    el('easer-notice-preview-note').textContent = data.note || '';
    frame.srcdoc = data.html;
    modal.hidden = false;
  }

  async function preview(key) {
    try { showPreview(await request({ action: 'preview', key: key })); }
    catch (e) { say(key, e.message, true); render(); }
  }

  async function sendTest(key) {
    state.busy = key; render();
    try { var data = await request({ action: 'test', key: key }); say(key, data.message); }
    catch (e) { say(key, e.message, true); }
    state.busy = null; render();
  }

  async function sendAll(key, count) {
    state.busy = key; render();
    try {
      var data = await request({ action: 'send', key: key, confirmCount: count });
      replaceNotice(data.notice);
      var text = data.message;
      if (data.failures && data.failures.length) text += ' Failed: ' + data.failures.map(function (f) { return f.name + ' (' + f.error + ')'; }).join('; ') + '.';
      say(key, text, !data.ok);
    } catch (e) {
      if (e.notice) replaceNotice(e.notice);
      say(key, e.message, true);
      state.busy = null; state.confirming = null; render();
      // No fresh state came back: the counts on screen may be stale, so read them again.
      if (!e.notice) await loadBuiltIn();
      return;
    }
    if (data.cannotSend && data.cannotSend.length) {
      state.messages[key].text += ' Cannot be sent: ' + data.cannotSend.map(function (f) { return f.name + ' (' + f.error + ')'; }).join('; ') + '.';
    }
    state.busy = null; state.confirming = null; render();
  }

  /* ---------- Write a notice ---------- */

  function cfg() { return compose.config || { subjectMax: 120, bodyMax: 5000, audiences: [], signature: '', defaultAudience: '' }; }
  function editable() { return !compose.current || compose.current.editable === true; }
  function chosenAudience() { return compose.draft.audience || cfg().defaultAudience; }
  function audienceOptions() {
    var chosen = chosenAudience();
    return (cfg().audiences || []).map(function (a) { return '<option value="' + esc(a.key) + '"' + (a.key === chosen ? ' selected' : '') + '>' + esc(a.label) + '</option>'; }).join('');
  }
  function audienceDescription() {
    var list = cfg().audiences || [];
    var chosen = chosenAudience();
    for (var i = 0; i < list.length; i++) if (list[i].key === chosen) return list[i].description || '';
    return '';
  }
  function counter(value, max, field) {
    var n = storedLength(value, field);
    return '<span class="notices-counter' + (n > max ? ' is-over' : '') + '" data-counter="' + field + '">' + n.toLocaleString('en-US') + '/' + max.toLocaleString('en-US') + '</span>';
  }
  // The saved notice's live state, unless the owner changed its audience since.
  function liveState() {
    var cur = compose.current;
    return cur && !compose.dirtyAudience && cur.state ? cur.state : null;
  }

  // The figures beside the composer: the saved notice's live state, or, for a
  // notice not saved yet (or a changed audience), who the audience holds.
  function composeFigures() {
    var cur = compose.current;
    var openKey = compose.open;
    var st = liveState();
    if (st) {
      if (st.status === 'unavailable') return '<p class="notices-error" role="alert" data-compose-reason>' + esc(st.reason) + '</p>';
      var notSendable = st.notSendable || [];
      var parts = cur.status === 'sent'
        ? figure('compose', openKey, 'sent', 'Sent', st.sent || []) + (notSendable.length ? figure('compose', openKey, 'notSendable', 'Cannot be sent', notSendable) : '')
        : figure('compose', openKey, 'audience', 'In audience', st.audience || []) + figure('compose', openKey, 'sent', 'Sent', st.sent || []) +
          figure('compose', openKey, 'pending', 'Waiting', st.pending || []) + (notSendable.length ? figure('compose', openKey, 'notSendable', 'Cannot be sent', notSendable) : '');
      return '<div class="notices-figures">' + parts + '</div>' + leftOut('compose', openKey, st.excluded);
    }
    if (compose.audienceError) return '<p class="notices-error" role="alert" data-compose-reason>' + esc(compose.audienceError) + '</p>';
    var info = compose.audienceInfo;
    if (!info) return '<div class="notices-figures"><span class="notices-figure is-placeholder" aria-hidden="true"><span class="notices-figure-value">&ndash;</span><span class="notices-figure-label">In audience</span></span></div>';
    return '<div class="notices-figures">' + figure('compose', openKey, 'audience', 'In audience', info.audience || []) + '</div>' + leftOut('compose', openKey, info.excluded);
  }
  function composeOpenRows() {
    var key = compose.open;
    if (!key) return null;
    var source = liveState() || compose.audienceInfo || {};
    return listRows(source, key, source.excluded);
  }

  // The count on Send is the server's; a changed text has none until it is saved.
  function composePress() {
    var st = liveState();
    if (!st || compose.dirty || typeof st.pendingCount !== 'number') return null;
    var pending = st.pending || [];
    return typeof st.thisPressCount === 'number' ? Math.min(st.thisPressCount, pending.length) : pending.length;
  }
  function composeSendLabel() {
    var press = composePress();
    return press === null ? 'Send' : 'Send to ' + plural(press, 'Easer', 'Easers');
  }

  function renderComposeTools() {
    var tools = el('easer-compose-tools');
    if (!tools) return;
    var cur = compose.current;
    var pill = '';
    if (cur) { var s = customStatus(cur); pill = '<span class="c-pill c-pill--' + s.tone + '" data-compose-status>' + esc(s.label) + '</span>'; }
    tools.innerHTML = pill + (cur ? '<button type="button" class="btn c-sm" data-compose-new="1">New notice</button>' : '');
  }

  function renderCompose() {
    var body = el('easer-compose-body');
    if (!body) return;
    renderComposeTools();
    if (compose.migration) {
      body.innerHTML = '<p class="v2-note is-warn" role="status" data-compose-migration>' + esc(compose.migration) + '</p>';
      return;
    }
    if (compose.error && !compose.config) {
      body.innerHTML = '<p class="notices-error" role="alert" data-compose-error>' + esc(compose.error) + '</p>';
      return;
    }
    var c = cfg();
    var cur = compose.current;
    var locked = !editable();
    var ready = !!compose.config;
    var dis = (locked || !ready) ? ' disabled' : '';
    var busy = !!compose.busy;
    var st = liveState();
    var canSend = ready && ((!cur || compose.dirty) ? true : !!(st && st.canSend));
    // A sent notice has no Send button, so it needs no reason beside one.
    var refusal = cur && cur.status !== 'sent' && !compose.dirty && st && !st.canSend && st.sendRefusal && st.status !== 'unavailable' ? st.sendRefusal : null;
    var pending = (st && st.pending) || [];
    var press = composePress();
    var actions;
    if (compose.confirming && cur && st) {
      actions = '<div class="notices-actions" role="group" aria-label="Confirm send">' +
        '<button type="button" class="btn btn-teal c-sm" data-compose-send-confirm="1" data-count="' + pending.length + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : esc(composeSendLabel())) + '</button>' +
        '<button type="button" class="btn c-sm" data-compose-cancel="1"' + (busy ? ' disabled' : '') + '>Cancel</button></div>';
    } else {
      var off = busy || !ready ? ' disabled' : '';
      actions = '<div class="notices-actions">' +
        (locked ? '' : '<button type="button" class="btn c-sm" data-compose-save="1"' + off + '>Save draft</button>') +
        '<button type="button" class="btn c-sm" data-compose-preview="1"' + off + '>Preview</button>' +
        '<button type="button" class="btn c-sm" data-compose-test="1"' + off + '>Send test to me</button>' +
        (cur && cur.status === 'sent' ? '' : '<button type="button" class="btn btn-teal c-sm" data-compose-send="1"' + (canSend && !busy ? '' : ' disabled aria-disabled="true"') + '>' + esc(composeSendLabel()) + '</button>') +
        '</div>';
    }
    var openRows = composeOpenRows();
    var voice = cur && !compose.dirty && cur.voiceWarning ? '<p class="notices-warning" role="status" data-compose-voice>' + esc(cur.voiceWarning) + '</p>' : '';
    var msg = compose.message;
    var confirmText = compose.confirming && cur && st
      ? '<div class="notices-confirm" role="alertdialog" aria-label="Confirm send"><p class="notices-confirm-text">Send "' + esc(cur.subject) + '" to ' + esc(confirmWho(press === null ? pending.length : press, pending)) + ' Each Easer gets it once.</p></div>'
      : '';
    body.innerHTML =
      '<div class="notices-compose-grid">' +
        '<div class="notices-compose-fields">' +
          '<label class="v2-field" for="easer-compose-subject"><span class="notices-field-head"><span>Subject</span>' + counter(compose.draft.subject, c.subjectMax, 'subject') + '</span>' +
            '<input id="easer-compose-subject" type="text" autocomplete="off" spellcheck="true" value="' + esc(compose.draft.subject) + '"' + dis + '></label>' +
          '<label class="v2-field" for="easer-compose-message"><span class="notices-field-head"><span>Message</span>' + counter(compose.draft.body, c.bodyMax, 'body') + '</span>' +
            '<textarea id="easer-compose-message" rows="9" spellcheck="true"' + dis + '>' + esc(compose.draft.body) + '</textarea></label>' +
          '<p class="notices-muted" data-compose-signature>' + esc(c.signature || '') + '</p>' +
          voice +
          (locked && cur && cur.lockedReason ? '<p class="notices-muted" data-compose-locked>' + esc(cur.lockedReason) + '</p>' : '') +
        '</div>' +
        '<div class="notices-compose-side">' +
          '<label class="v2-field" for="easer-compose-audience">Audience<select id="easer-compose-audience"' + dis + '>' + audienceOptions() + '</select></label>' +
          '<p class="notices-muted" data-compose-audience-text>' + esc(liveState() ? cur.audienceDescription : audienceDescription()) + '</p>' +
          composeFigures() +
          (openRows ? '<div class="notices-list" data-open-list="' + esc(compose.open) + '">' + nameList(openRows, compose.open === 'sent') + '</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="notices-compose-foot">' + actions +
        (refusal && !compose.confirming ? '<p class="notices-refusal" data-refusal>' + esc(refusal) + '</p>' : '') +
        confirmText +
        (msg ? '<p class="notices-message' + (msg.error ? ' notices-error' : '') + '" role="status" data-compose-message>' + esc(msg.text) + '</p>' : '') +
      '</div>';
  }

  function historyRows() {
    return (compose.history || []).map(function (n) {
      var s = customStatus(n);
      var num = function (v) { return typeof v === 'number' ? String(v) : '&ndash;'; };
      var sentOn = n.sentFinishedAt || n.sentStartedAt;
      var selected = compose.current && compose.current.id === n.id;
      return {
        cells: [
          '<span class="notices-history-subject" title="' + esc(n.subject) + '">' + esc(n.subject) + '</span>',
          esc(n.audienceLabel),
          '<span class="c-pill c-pill--' + s.tone + '">' + esc(s.label) + '</span>',
          sentOn ? esc(when(sentOn)) : '<span class="notices-muted">Not sent</span>',
          num(n.sentCount), num(n.retryingCount), num(n.cannotSendCount),
          '<button type="button" class="btn c-sm" data-compose-open="' + esc(n.id) + '">' + (n.status === 'draft' ? 'Edit' : 'Open') + '</button>',
        ],
        attrs: 'data-history-row="' + esc(n.id) + '"' + (selected ? ' class="is-selected"' : ''),
      };
    });
  }

  function renderHistory() {
    var section = el('easer-notices-history');
    var body = el('easer-history-body');
    if (!section || !body) return;
    // Before migration 154 there is nothing to list; the composer says so once.
    section.hidden = !!compose.migration;
    if (compose.migration) { body.innerHTML = ''; return; }
    if (compose.historyError) { body.innerHTML = '<p class="notices-error notices-pad" role="alert" data-history-error>' + esc(compose.historyError) + '</p>'; return; }
    if (!compose.history) { body.innerHTML = '<p class="notices-muted notices-pad" role="status" data-history-loading>Loading notices</p>'; return; }
    if (!compose.history.length) { body.innerHTML = '<div class="c-empty" data-history-empty>No notices yet.</div>'; return; }
    var rows = historyRows();
    var cols = [
      // Each width is its longest content plus the cell padding, so the table fits at 1280 wide.
      { t: 'Subject' }, { t: 'Audience', w: '212px', c: 'notices-nowrap' }, { t: 'Status', w: '92px' }, { t: 'Sent on', w: '152px', c: 'notices-nowrap' },
      { t: 'Sent', w: '64px', c: 'c-num' }, { t: 'Retrying', w: '80px', c: 'c-num' }, { t: 'Could not send', w: '120px', c: 'c-num notices-nowrap' },
      { t: 'Actions', w: '84px', c: 'c-actions-col', sr: true },
    ];
    body.innerHTML = window.cTable(cols, rows.map(function (r) { return r.cells; }), rows.map(function (r) { return r.attrs; }));
  }

  function renderAllCompose() { renderCompose(); renderHistory(); }

  function setDraftFrom(notice) {
    compose.draft = { subject: notice ? notice.subject : '', body: notice ? notice.body : '', audience: notice ? notice.audience : (cfg().defaultAudience || '') };
    compose.dirty = false;
    compose.dirtyAudience = false;
  }

  async function loadAudienceInfo() {
    var key = chosenAudience();
    if (!key) return;
    compose.audienceError = null;
    try {
      var data = await customRequest(null, '?audience=' + encodeURIComponent(key));
      if (chosenAudience() === key) compose.audienceInfo = data.audience || null;
    } catch (e) { compose.audienceInfo = null; compose.audienceError = e.message; }
  }

  async function loadHistory() {
    try {
      var data = await customRequest();
      if (data.subjectMax) compose.config = data;
      compose.history = data.notices || [];
      compose.historyError = null;
      compose.error = null;
    } catch (e) {
      if (e.code === 'MIGRATION_154_REQUIRED') { compose.migration = e.message; return; }
      compose.historyError = e.message;
      if (!compose.config) compose.error = e.message;
    }
  }

  async function loadCompose() {
    if (compose.loading) return;
    compose.loading = true;
    compose.migration = null;
    await loadHistory();
    compose.loaded = true;
    if (!compose.migration && compose.config) {
      if (!compose.draft.audience) compose.draft.audience = cfg().defaultAudience;
      if (compose.current && compose.current.id) {
        // Read the open notice again so its figures are current.
        try { var fresh = await customRequest(null, '?id=' + encodeURIComponent(compose.current.id)); if (fresh.notice) compose.current = fresh.notice; }
        catch (e) { compose.message = { text: e.message, error: true }; }
      }
      if (!liveState()) await loadAudienceInfo();
    }
    compose.loading = false;
    renderAllCompose();
  }

  function readFields() {
    var s = el('easer-compose-subject');
    var b = el('easer-compose-message');
    var a = el('easer-compose-audience');
    if (s && !s.disabled) compose.draft.subject = s.value;
    if (b && !b.disabled) compose.draft.body = b.value;
    if (a && !a.disabled && a.value) compose.draft.audience = a.value;
  }

  // Saves when the text changed. The saved notice, or null with the server's reason on screen.
  async function saveIfNeeded(force) {
    readFields();
    if (!editable()) return compose.current;
    if (compose.current && !compose.dirty && !force) return compose.current;
    try {
      var data = await customRequest({
        action: 'save', id: compose.current ? compose.current.id : null,
        subject: compose.draft.subject, body: compose.draft.body, audience: compose.draft.audience,
      });
      compose.current = data.notice;
      setDraftFrom(data.notice);
      compose.open = null;
      await loadHistory();
      return compose.current;
    } catch (e) {
      if (e.notice && e.notice.id) { compose.current = e.notice; setDraftFrom(e.notice); }
      compose.message = { text: e.message, error: true };
      return null;
    }
  }

  async function composeAction(kind) {
    compose.busy = kind;
    compose.message = null;
    compose.confirming = false;
    readFields();
    renderCompose();
    var notice = await saveIfNeeded(kind === 'save');
    if (notice) {
      try {
        if (kind === 'save') compose.message = { text: 'Draft saved.', error: false };
        else if (kind === 'preview') showPreview(await customRequest({ action: 'preview', id: notice.id }));
        else if (kind === 'test') { var t = await customRequest({ action: 'test', id: notice.id }); compose.message = { text: t.message, error: false }; }
        else if (kind === 'send') {
          if (notice.state && notice.state.canSend) compose.confirming = true;
          else compose.message = { text: (notice.state && (notice.state.sendRefusal || notice.state.reason)) || 'This notice cannot be sent right now.', error: true };
        }
      } catch (e) { compose.message = { text: e.message, error: true }; }
    }
    compose.busy = null;
    renderAllCompose();
  }

  async function composeSend(count) {
    var cur = compose.current;
    if (!cur) return;
    compose.busy = 'send';
    renderCompose();
    try {
      var data = await customRequest({ action: 'send', id: cur.id, confirmCount: count, confirmUpdatedAt: cur.updatedAt });
      if (data.custom) { compose.current = data.custom; setDraftFrom(data.custom); }
      var text = data.message;
      if (data.failures && data.failures.length) text += ' Failed: ' + data.failures.map(function (f) { return f.name + ' (' + f.error + ')'; }).join('; ') + '.';
      if (data.cannotSend && data.cannotSend.length) text += ' Cannot be sent: ' + data.cannotSend.map(function (f) { return f.name + ' (' + f.error + ')'; }).join('; ') + '.';
      compose.message = { text: text, error: !data.ok };
    } catch (e) {
      if (e.custom) { compose.current = e.custom; setDraftFrom(e.custom); }
      else {
        // No answer from the server: read the notice again so the figures and the Send count are current.
        try { var fresh = await customRequest(null, '?id=' + encodeURIComponent(cur.id)); if (fresh.notice) { compose.current = fresh.notice; setDraftFrom(fresh.notice); } }
        catch (ignore) { /* the message below says what happened */ }
      }
      compose.message = { text: e.message, error: true };
    }
    compose.busy = null;
    compose.confirming = false;
    compose.open = null;
    await loadHistory();
    renderAllCompose();
  }

  async function openNotice(id) {
    compose.message = null;
    compose.confirming = false;
    compose.open = null;
    try {
      var data = await customRequest(null, '?id=' + encodeURIComponent(id));
      compose.current = data.notice;
      setDraftFrom(data.notice);
    } catch (e) { compose.message = { text: e.message, error: true }; }
    renderAllCompose();
    var box = el('easer-custom-notice');
    if (box && box.scrollIntoView) box.scrollIntoView({ block: 'start' });
  }

  async function newNotice() {
    compose.current = null;
    compose.message = null;
    compose.confirming = false;
    compose.open = null;
    compose.audienceInfo = null;
    setDraftFrom(null);
    renderAllCompose();
    await loadAudienceInfo();
    renderAllCompose();
  }

  // Typing updates the counters and marks the text changed, without redrawing
  // the fields, so the cursor stays where it is.
  document.addEventListener('input', function (event) {
    var t = event.target;
    if (!t || (t.id !== 'easer-compose-subject' && t.id !== 'easer-compose-message')) return;
    readFields();
    var wasDirty = compose.dirty;
    compose.dirty = true;
    var field = t.id === 'easer-compose-subject' ? 'subject' : 'body';
    var max = field === 'subject' ? cfg().subjectMax : cfg().bodyMax;
    var box = document.querySelector('[data-counter="' + field + '"]');
    if (box) {
      var n = storedLength(t.value, field);
      box.textContent = n.toLocaleString('en-US') + '/' + max.toLocaleString('en-US');
      box.classList.toggle('is-over', n > max);
    }
    if (!wasDirty) {
      // The saved figures and warnings no longer describe this text.
      var send = document.querySelector('[data-compose-send]');
      if (send) { send.textContent = 'Send'; send.disabled = false; send.removeAttribute('aria-disabled'); }
      ['[data-compose-voice]', '#easer-compose-body [data-refusal]', '[data-compose-message]'].forEach(function (sel) {
        var node = document.querySelector(sel);
        if (node) node.remove();
      });
      compose.message = null;
    }
  });

  document.addEventListener('change', async function (event) {
    var t = event.target;
    if (!t || t.id !== 'easer-compose-audience') return;
    readFields();
    compose.dirty = true;
    compose.dirtyAudience = !compose.current || compose.current.audience !== compose.draft.audience;
    compose.open = null;
    compose.message = null;
    if (compose.dirtyAudience) compose.audienceInfo = null;
    renderCompose();
    if (compose.dirtyAudience) { await loadAudienceInfo(); renderCompose(); }
  });

  document.addEventListener('click', function (event) {
    var t = event.target && event.target.closest ? event.target.closest('button') : null;
    if (!t) return;
    if (t.id === 'easer-notice-preview-close') { el('easer-notice-preview').hidden = true; el('easer-notice-preview-frame').srcdoc = ''; return; }
    if (t.dataset.previewWidth) {
      el('easer-notice-preview-frame').style.width = t.dataset.previewWidth + 'px';
      document.querySelectorAll('[data-preview-width]').forEach(function (b) { b.setAttribute('aria-pressed', b === t ? 'true' : 'false'); });
      return;
    }
    if (!t.closest('#easer-notices-view')) return;
    if (t.dataset.noticeList === 'compose') {
      readFields();
      compose.open = compose.open === t.dataset.list ? null : t.dataset.list;
      renderCompose(); return;
    }
    if (t.dataset.noticeList) {
      state.open[t.dataset.noticeList] = state.open[t.dataset.noticeList] === t.dataset.list ? null : t.dataset.list;
      render(); return;
    }
    if (t.dataset.composeSave) { composeAction('save'); return; }
    if (t.dataset.composePreview) { composeAction('preview'); return; }
    if (t.dataset.composeTest) { composeAction('test'); return; }
    if (t.dataset.composeSend) { composeAction('send'); return; }
    if (t.dataset.composeCancel) { compose.confirming = false; renderCompose(); return; }
    if (t.dataset.composeSendConfirm) { composeSend(Number(t.dataset.count)); return; }
    if (t.dataset.composeOpen) { openNotice(t.dataset.composeOpen); return; }
    if (t.dataset.composeNew) { newNotice(); return; }
    if (t.dataset.noticePreview) { preview(t.dataset.noticePreview); return; }
    if (t.dataset.noticeTest) { sendTest(t.dataset.noticeTest); return; }
    if (t.dataset.noticeSend) { state.confirming = t.dataset.noticeSend; delete state.messages[t.dataset.noticeSend]; render(); return; }
    if (t.dataset.noticeCancel) { state.confirming = null; render(); return; }
    if (t.dataset.noticeSendConfirm) { sendAll(t.dataset.noticeSendConfirm, Number(t.dataset.count)); }
  });

  document.addEventListener('keydown', function (event) {
    var modal = el('easer-notice-preview');
    if (event.key === 'Escape' && modal && !modal.hidden) { modal.hidden = true; el('easer-notice-preview-frame').srcdoc = ''; }
  });

  async function load() {
    // The composer frame is drawn at once in its final shape, so nothing below it moves when the data arrives.
    if (!compose.loaded) renderAllCompose();
    await Promise.all([loadBuiltIn(), loadCompose()]);
  }

  window.OwnerEaserNotices = { load: load, refresh: load };
})();
