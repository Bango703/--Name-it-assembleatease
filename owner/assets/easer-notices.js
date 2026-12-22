// Owner Easer Notices panel: one-time notices to Easers (holiday payout dates,
// tax information). Everything shown comes from /api/owner/easer-notices
// (api/_easer-notices.js owns the rules). Each number is the length of the list
// the server sent beside it, and every refusal shows the server's reason.
(function () {
  'use strict';
  var state = { notices: null, error: null, loading: false, confirming: null, busy: null, messages: {}, open: {} };

  function el(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function headers(json) { var h = typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {}; return json ? Object.assign({}, h, { 'Content-Type': 'application/json' }) : h; }
  function when(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT';
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  async function request(body) {
    var response;
    try {
      response = await fetch('/api/owner/easer-notices', body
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
      throw err;
    }
    return data;
  }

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

  function figure(key, n, label, rows) {
    var open = state.open[n.key] === key;
    return '<button type="button" class="notices-figure' + (open ? ' is-open' : '') + '" data-notice-list="' + esc(n.key) + '" data-list="' + key + '" aria-expanded="' + open + '">' +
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
  function excludedRows(n, kind) { return (n.excluded && n.excluded[kind]) || []; }
  function leftOut(n) {
    if (!n.excluded) return '';
    var parts = [];
    EXCLUDED.forEach(function (x) {
      var rows = excludedRows(n, x.kind);
      if (!rows.length) return;
      var key = 'excluded-' + x.kind;
      var open = state.open[n.key] === key;
      parts.push('<button type="button" class="notices-link' + (open ? ' is-open' : '') + '" data-notice-list="' + esc(n.key) + '" data-list="' + key + '" aria-expanded="' + open + '">' +
        '<span data-count="' + key + '">' + rows.length + '</span> ' + esc(rows.length === 1 ? x.one : x.many) + '</button>');
    });
    return '<p class="notices-muted" data-left-out>Left out: ' + (parts.length ? parts.join(', ') : 'none') + '.</p>';
  }

  function listRows(n, key) {
    if (key === 'sent') return n.sent || [];
    if (key === 'pending') return n.pending || [];
    if (key === 'notSendable') return n.notSendable || [];
    if (key && key.indexOf('excluded-') === 0) return excludedRows(n, key.slice(9));
    return n.audience || [];
  }

  function subjectLine(n) {
    var subjects = n.subjects && n.subjects.length ? n.subjects : [{ when: null, subject: n.subject }];
    if (subjects.length === 1) return '<p class="notices-muted">Subject: ' + esc(subjects[0].subject) + '</p>';
    return subjects.map(function (x) { return '<p class="notices-muted">Subject (' + esc(x.when) + '): ' + esc(x.subject) + '</p>'; }).join('');
  }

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
    var actions;
    if (state.confirming === n.key && !unknown) {
      var who = press < pending.length
        ? 'the first ' + press + ' of ' + plural(pending.length, 'Easer', 'Easers') + ' now? Press Send again for the rest.'
        : plural(pending.length, 'Easer', 'Easers') + ' now?';
      actions = '<div class="notices-confirm" role="alertdialog" aria-label="Confirm send">' +
        '<p class="notices-confirm-text">Send "' + esc(n.title) + '" to ' + esc(who) + ' Each Easer gets it once.</p>' +
        '<button type="button" class="btn btn-teal c-sm" data-notice-send-confirm="' + esc(n.key) + '" data-count="' + pending.length + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending…' : esc(sendLabel)) + '</button> ' +
        '<button type="button" class="btn c-sm" data-notice-cancel="1"' + (busy ? ' disabled' : '') + '>Cancel</button></div>';
    } else {
      actions = '<div class="notices-actions">' +
        '<button type="button" class="btn c-sm" data-notice-preview="' + esc(n.key) + '">Preview</button> ' +
        '<button type="button" class="btn c-sm" data-notice-test="' + esc(n.key) + '"' + (busy ? ' disabled' : '') + '>Send test to me</button> ' +
        '<button type="button" class="btn btn-teal c-sm" data-notice-send="' + esc(n.key) + '"' + (n.canSend && !busy ? '' : ' disabled aria-disabled="true"') + '>' + esc(sendLabel) + '</button>' +
        // An unavailable notice already shows its reason once, above the figures.
        (!n.canSend && n.sendRefusal && n.status !== 'unavailable' ? '<p class="notices-refusal" data-refusal>' + esc(n.sendRefusal) + '</p>' : '') +
        '</div>';
    }
    var figures = unknown ? '' :
      '<div class="notices-figures">' + figure('audience', n, 'In audience', audience) + figure('sent', n, 'Sent', sent) + figure('pending', n, 'Waiting', pending) +
      (notSendable.length ? figure('notSendable', n, 'Cannot be sent', notSendable) : '') + '</div>';
    var openRows = openList ? listRows(n, openList) : null;
    return '<article class="notices-card v2-card" data-notice="' + esc(n.key) + '">' +
      '<header class="notices-head"><div><h3 class="notices-title">' + esc(n.title) + '</h3>' +
      subjectLine(n) + '</div>' +
      '<span class="c-pill c-pill--' + s.tone + '" data-status>' + esc(s.label) + '</span></header>' +
      '<p class="notices-muted">' + esc(n.audienceLabel) + ' ' + esc(windowText(n)) + '.</p>' +
      (n.status === 'unavailable' ? '<p class="notices-error" role="alert" data-reason>' + esc(n.reason) + '</p>' : '') +
      figures +
      (openRows ? '<div class="notices-list" data-open-list="' + esc(openList) + '">' + nameList(openRows, openList === 'sent') + '</div>' : '') +
      leftOut(n) +
      actions +
      (msg ? '<p class="notices-message' + (msg.error ? ' notices-error' : '') + '" role="status" data-message>' + esc(msg.text) + '</p>' : '') +
      '</article>';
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

  async function load() {
    if (state.loading) return;
    state.loading = true;
    render();
    try { var data = await request(); state.notices = data.notices || []; state.error = null; }
    catch (e) { state.error = e.message; }
    state.loading = false;
    render();
  }

  function say(key, text, isError) { state.messages[key] = { text: text, error: !!isError }; }

  async function preview(key) {
    var modal = el('easer-notice-preview');
    var frame = el('easer-notice-preview-frame');
    var note = el('easer-notice-preview-note');
    if (!modal || !frame) return;
    try {
      var data = await request({ action: 'preview', key: key });
      el('easer-notice-preview-subject').textContent = data.subject;
      note.textContent = data.note || '';
      frame.srcdoc = data.html;
      modal.hidden = false;
    } catch (e) { say(key, e.message, true); render(); }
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
      if (!e.notice) await load();
      return;
    }
    if (data.cannotSend && data.cannotSend.length) {
      state.messages[key].text += ' Cannot be sent: ' + data.cannotSend.map(function (f) { return f.name + ' (' + f.error + ')'; }).join('; ') + '.';
    }
    state.busy = null; state.confirming = null; render();
  }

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
    if (t.dataset.noticeList) {
      state.open[t.dataset.noticeList] = state.open[t.dataset.noticeList] === t.dataset.list ? null : t.dataset.list;
      render(); return;
    }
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

  window.OwnerEaserNotices = { load: load, refresh: load };
})();
