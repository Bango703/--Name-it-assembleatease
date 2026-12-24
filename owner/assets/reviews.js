// Owner Reviews panel (2026-12-24). Three lists, all from /api/owner/reviews:
//   - the reviews customers left, each with its booking and the Easers it
//     credits (api/_reviews-truth.js reviewCreditedEasers);
//   - reviews that did not save (api/_review-attempts.js loadReviewRefusals),
//     with the reason in the owner's words and the next step;
//   - review status by job (api/_review-asks.js reviewStatusByJob): every
//     completed job in the last 60 days and where its review stands.
// The server decides every row and every filter. Each count on a card or a tab
// is the length of the list it opens.
(function () {
  'use strict';
  var state = { data: null, tab: 'all', easer: '', loading: false, busy: {} };
  var TABS = [
    { key: 'all', label: 'All' },
    { key: 'visible', label: 'Visible' },
    { key: 'hidden', label: 'Hidden' },
    { key: 'five', label: '5-star' },
    { key: 'test', label: 'Test bookings' },
    { key: 'notsaved', label: 'Did not save' },
    { key: 'byjob', label: 'Status by job' },
  ];
  var REVIEW_TABS = { all: 1, visible: 1, hidden: 1, five: 1, test: 1 };

  function el(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pill(kind, text) { return '<span class="c-pill c-pill--' + kind + '">' + esc(text) + '</span>'; }
  function toast(message, type) { if (typeof window._ownerToast === 'function') window._ownerToast(message, type); }
  function headers() {
    return Object.assign({ 'Content-Type': 'application/json' }, typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {});
  }
  function day(iso) {
    return iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', year: 'numeric' }) : '';
  }
  function when(iso) {
    return iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  }
  function times(n) { return n + ' time' + (n === 1 ? '' : 's'); }
  function easerLine(easers) {
    if (!easers) return '';
    if (!easers.length) return 'No Easer on record';
    return easers.map(function (e) { return (e.name || 'Easer') + (e.role === 'helper' ? ' (crew)' : ''); }).join(', ');
  }

  function reviewInTab(r, key) {
    if (key === 'test') return r.is_test === true;
    if (r.is_test) return false;
    if (key === 'visible') return r.approved === true;
    if (key === 'hidden') return r.approved !== true;
    if (key === 'five') return Number(r.rating) === 5;
    return true;
  }

  async function load() {
    if (!el('reviews-list')) return;
    state.loading = true;
    el('reviews-list').innerHTML = '<div class="v2-empty">Loading reviews...</div>';
    try {
      var url = '/api/owner/reviews' + (state.easer ? '?easer=' + encodeURIComponent(state.easer) : '');
      var response = await fetch(url, { cache: 'no-store', headers: headers() });
      var data = {};
      try { data = await response.json(); } catch (e) { data = {}; }
      if (!response.ok) throw new Error(data.error || 'Reviews could not be loaded. Refresh to try again.');
      state.data = data;
      render();
    } catch (error) {
      state.data = null;
      el('reviews-stats-row').innerHTML = '';
      el('reviews-tabs').innerHTML = '';
      el('reviews-list').innerHTML = '<div class="v2-empty"><strong>Reviews could not be loaded.</strong><br>' + esc(error.message) + '</div>';
    } finally {
      state.loading = false;
    }
  }

  function lists() {
    var d = state.data || {};
    return {
      reviews: d.reviews || [],
      summary: d.summary || { total: 0, average: null, fiveStar: 0, hidden: 0, testExcluded: 0 },
      notSaved: d.notSaved || { rows: null, error: 'Reviews that did not save could not be loaded.' },
      byJob: d.byJob || { rows: null, error: 'Review status by job could not be loaded.' },
    };
  }

  function render() {
    var L = lists();
    var counts = {};
    Object.keys(REVIEW_TABS).forEach(function (k) { counts[k] = L.reviews.filter(function (r) { return reviewInTab(r, k); }).length; });
    counts.notsaved = L.notSaved.rows ? L.notSaved.rows.length : null;
    counts.byjob = L.byJob.rows ? L.byJob.rows.length : null;
    var F = window.OwnerFrame;
    el('reviews-stats-row').innerHTML = F.kpiRow([
      { key: 'all', id: 'rev-total', tone: 'brand', icon: 'star', value: counts.all, label: 'Reviews', sub: 'From finished jobs', active: state.tab === 'all' },
      { key: 'avg', id: 'rev-avg', tone: 'ok', icon: 'chart', value: L.summary.average != null ? Number(L.summary.average).toFixed(1) + ' / 5' : '—', label: 'Average rating', sub: 'Across counted reviews', open: false },
      { key: 'five', id: 'rev-five', tone: 'ok', icon: 'check', value: counts.five, label: '5-star', sub: 'Top rating', active: state.tab === 'five' },
      { key: 'hidden', id: 'rev-pending', tone: counts.hidden ? 'warn' : 'info', icon: 'eyeOff', value: counts.hidden, label: 'Hidden', sub: 'Left out of the Easer\'s rating', active: state.tab === 'hidden' },
      { key: 'notsaved', id: 'rev-notsaved', tone: counts.notsaved ? 'warn' : 'info', icon: 'alert', value: counts.notsaved == null ? '—' : counts.notsaved, label: 'Did not save', sub: 'Last ' + (L.notSaved.windowDays || 30) + ' days', active: state.tab === 'notsaved' },
    ]);
    el('reviews-tabs').innerHTML = F.tabs(TABS.filter(function (t) {
      return t.key !== 'test' || counts.test > 0 || state.tab === 'test';
    }).map(function (t) { return { key: t.key, label: t.label, count: counts[t.key] == null ? '—' : counts[t.key] }; }), state.tab, 'data-review-tab');
    renderTools(L);
    var note = el('reviews-note');
    var problem = state.data && state.data.easersError;
    if (note) { note.textContent = problem || ''; note.hidden = !problem; }
    if (state.tab === 'notsaved') return renderNotSaved(L.notSaved);
    if (state.tab === 'byjob') return renderByJob(L.byJob);
    renderReviews(L.reviews);
  }

  function renderTools(L) {
    var tools = el('reviews-tools');
    if (!tools) return;
    var show = state.tab === 'byjob' && L.byJob.rows;
    tools.hidden = !show;
    if (!show) { tools.innerHTML = ''; return; }
    var easers = L.byJob.easers || [];
    tools.innerHTML = '<label class="v2-tool-group"><span class="c-sub">Easer</span><select id="reviews-easer" aria-label="Filter by Easer">'
      + '<option value="">All Easers</option>'
      + easers.map(function (e) {
        return '<option value="' + esc(e.id) + '"' + (e.id === state.easer ? ' selected' : '') + '>' + esc((e.name || 'Easer') + ' (' + e.jobs + ')') + '</option>';
      }).join('')
      + '</select></label>';
  }

  function renderReviews(reviews) {
    var list = el('reviews-list');
    var rows = reviews.filter(function (r) { return reviewInTab(r, state.tab); });
    if (!reviews.length) { list.innerHTML = '<div class="v2-empty"><strong>No reviews yet.</strong><br>Status by job shows where each completed job\'s review request stands.</div>'; return; }
    if (!rows.length) { list.innerHTML = '<div class="v2-empty">No reviews in this tab.</div>'; return; }
    list.innerHTML = rows.map(function (r) {
      var bodyText = String(r.body || '').trim();
      var job = [r.booking_ref, r.easers ? 'Easer: ' + easerLine(r.easers) : ''].filter(Boolean).join(' · ');
      return '<div class="v2-item" data-review-id="' + esc(r.id) + '">'
        + '<div><span class="v2-item-title">' + Number(r.rating || 0).toFixed(1) + ' / 5</span>'
        + '<span class="v2-item-sub">' + esc([r.customer_name || 'Customer', r.service || '', day(r.created_at)].filter(Boolean).join(' · ')) + '</span>'
        + (job ? '<span class="v2-item-sub review-job">' + esc(job) + '</span>' : '')
        + (bodyText ? '<p class="v2-item-text">&ldquo;' + esc(bodyText) + '&rdquo;</p>' : '<p class="v2-item-text" style="color:var(--c-muted)">No comment left.</p>')
        + '</div>'
        + '<div class="v2-item-side">'
        + (r.is_test ? '<span class="c-tag" style="margin:0">Test booking, not counted</span>' : '')
        + pill(r.approved ? 'ok' : 'warn', r.approved ? 'Visible' : 'Hidden')
        + '<button type="button" data-review-toggle="' + esc(r.id) + '" data-approved="' + (r.approved ? 'false' : 'true') + '" class="btn c-sm" title="' + (r.approved ? 'Takes it out of the Easer\'s reviews and rating' : 'Puts it back in the Easer\'s reviews and rating') + '">' + (r.approved ? 'Hide' : 'Show') + '</button>'
        + '</div></div>';
    }).join('');
  }

  function sendButton(row) {
    var busy = state.busy[row.bookingId];
    return '<button type="button" class="btn c-sm btn-teal" data-review-send="' + esc(row.bookingId) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Sending...' : 'Send new review link') + '</button>';
  }

  function renderNotSaved(block) {
    var list = el('reviews-list');
    if (!block.rows) { list.innerHTML = '<div class="v2-empty"><strong>' + esc(block.error || 'Reviews that did not save could not be loaded.') + '</strong></div>'; return; }
    if (!block.rows.length) {
      list.innerHTML = '<div class="v2-empty"><strong>No refused or failed review submissions on record in the last ' + esc(block.windowDays || 30) + ' days.</strong>'
        + (block.resolvedLater ? '<br>' + esc(block.resolvedLater + ' refused ' + (block.resolvedLater === 1 ? 'try was' : 'tries were') + ' followed by a saved review.') : '') + '</div>';
      return;
    }
    list.innerHTML = block.rows.map(function (row) {
      var who = [row.easers && row.easers.length ? 'Easer: ' + easerLine(row.easers) : '', row.customer ? 'Customer: ' + row.customer : '', row.service].filter(Boolean).join(' · ');
      var tried = 'Last tried ' + when(row.lastAt) + (row.firstAt && row.firstAt !== row.lastAt ? ', first ' + when(row.firstAt) : '') + ' · ' + (row.channels || []).map(function (c) { return c === 'app' ? 'app' : 'website'; }).join(', ');
      var action = row.canSend
        ? sendButton(row)
        : '<span class="c-sub">' + esc(row.blockedReason || row.nextText || '') + '</span>';
      return '<div class="v2-item" data-not-saved="' + esc(row.bookingId || 'unresolved') + '">'
        + '<div><span class="v2-item-title">' + esc(row.ref || 'No matching booking') + '</span>'
        + (who ? '<span class="v2-item-sub">' + esc(who) + '</span>' : '')
        + '<p class="v2-item-text">' + esc(row.reasonText) + '</p>'
        + '<span class="v2-item-sub">' + esc(tried) + '</span>'
        + '</div>'
        + '<div class="v2-item-side">' + action + '</div></div>';
    }).join('');
  }

  // The words for a job's review state, from the row the server decided.
  function statusText(row) {
    var asked = row.asks ? 'Asked ' + times(row.asks) + (row.lastAskedAt ? ', last ' + day(row.lastAskedAt) : '') + '.' : 'Not asked yet.';
    switch (row.state) {
      case 'reviewed':
        return 'Reviewed: ' + (row.review && row.review.rating ? row.review.rating + ' star' + (row.review.rating === 1 ? '' : 's') : 'rating given') + ' on ' + day(row.review && row.review.at) + '.'
          + (row.review && row.review.approved === false ? ' Hidden from the Easer\'s rating.' : '');
      case 'held': return asked + ' Held by open case' + (row.caseRef ? ' ' + row.caseRef : '') + '. The request goes out after it closes.';
      case 'due': return asked + ' The ' + (row.asks ? 'next' : 'first') + ' request goes out ' + when(row.nextAskAt) + '.';
      case 'waiting': return asked + ' The ' + (row.asks ? 'next' : 'first') + ' request goes out ' + when(row.nextAskAt) + '.';
      case 'not_sent': return asked + ' Not sent: ' + String(row.reason || 'reason unknown').replace(/\.+$/, '') + '.';
      case 'asks_used': return asked + ' No automatic request left.';
      case 'window_closed': return asked + ' The request window closed.';
      default: return asked;
    }
  }
  var STATE_PILL = { reviewed: 'ok', held: 'warn', due: 'brand', waiting: 'info', not_sent: 'bad', asks_used: 'info', window_closed: 'info' };
  var MANUAL_STATES = { held: 1, not_sent: 1, asks_used: 1, window_closed: 1 };

  function renderByJob(block) {
    var list = el('reviews-list');
    if (!block.rows) { list.innerHTML = '<div class="v2-empty"><strong>' + esc(block.error || 'Review status by job could not be loaded.') + '</strong></div>'; return; }
    if (!block.rows.length) {
      list.innerHTML = '<div class="v2-empty"><strong>' + (state.easer ? 'This Easer has no completed jobs' : 'No completed jobs') + ' in the last ' + esc(block.windowDays || 60) + ' days.</strong></div>';
      return;
    }
    list.innerHTML = block.rows.map(function (row) {
      var action = row.state !== 'reviewed' && MANUAL_STATES[row.state]
        ? (row.canSend ? sendButton(row) : (row.blockedReason ? '<span class="c-sub">' + esc(row.blockedReason) + '</span>' : ''))
        : '';
      return '<div class="v2-item" data-job-status="' + esc(row.state) + '" data-booking="' + esc(row.bookingId) + '">'
        + '<div><span class="v2-item-title">' + esc([row.ref, row.service].filter(Boolean).join(' · ')) + '</span>'
        + '<span class="v2-item-sub">' + esc(['Easer: ' + easerLine(row.easers), row.customer ? 'Customer: ' + row.customer : '', 'Completed ' + day(row.completedAt)].filter(Boolean).join(' · ')) + '</span>'
        + '<p class="v2-item-text">' + esc(statusText(row)) + '</p>'
        + '</div>'
        + '<div class="v2-item-side">' + pill(STATE_PILL[row.state] || 'info', row.label || row.state) + action + '</div></div>';
    }).join('') + (block.truncated ? '<div class="v2-empty">Only the newest 1,000 jobs are listed.</div>' : '');
  }

  function findRow(bookingId) {
    var L = lists();
    return (L.byJob.rows || []).concat(L.notSaved.rows || []).find(function (r) { return r.bookingId === bookingId; }) || null;
  }

  // A fresh review link through the owner's Request Review path
  // (api/review-request.js): the one-ask rule and the 3-ask total apply there.
  async function sendLink(bookingId) {
    var row = findRow(bookingId);
    if (!row || state.busy[bookingId]) return;
    if (!window.confirm((row.caseWarning ? row.caseWarning + '\n\n' : '') + 'Send a new review link for ' + (row.ref || 'this booking') + ' to the customer\'s email on the booking?')) return;
    state.busy[bookingId] = true;
    render();
    try {
      var post = function (caseAcknowledged) {
        return fetch('/api/review-request', {
          method: 'POST', headers: headers(),
          body: JSON.stringify({ bookingId: bookingId, resend: row.resend === true, ownerAcknowledged: true, caseAcknowledged: caseAcknowledged }),
        }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, ok: r.ok, data: d }; }); });
      };
      var result = await post(Boolean(row.caseWarning));
      if (result.status === 409 && result.data.code === 'REVIEW_CASE_OPEN') {
        if (!window.confirm(result.data.error)) return;
        result = await post(true);
      }
      if (!result.ok || result.data.error) throw new Error(result.data.error || 'The review link was not sent, and the server did not say why.');
      if (result.data.deferred) toast('The review link is scheduled for the next permitted sending time. It has not been sent yet.', 'success');
      else if (result.data.alreadySent) toast('This review link was already sent. No new email was sent.', 'success');
      else toast('Review link sent to the customer.' + (result.data.warning ? ' ' + result.data.warning : ''), result.data.warning ? 'error' : 'success');
    } catch (error) {
      toast(error.message || 'The review link was not sent.', 'error');
    } finally {
      delete state.busy[bookingId];
      await load();
    }
  }

  async function toggle(id, approved) {
    try {
      var response = await fetch('/api/owner/reviews', { method: 'PATCH', headers: headers(), body: JSON.stringify({ id: id, approved: approved }) });
      var d = await response.json().catch(function () { return {}; });
      if (!response.ok || d.error) { toast(d.error || 'The review was not updated, and the server did not say why.', 'error'); return; }
      // Only the server's confirmed answer changes the row; its message says
      // what Hide or Show did to the Easer's rating (api/owner/reviews.js).
      var rev = lists().reviews.find(function (x) { return x.id === id; });
      if (rev) rev.approved = d.approved === true;
      render();
      toast(d.message || (d.approved ? 'Review shown.' : 'Review hidden.'), /could not be recalculated/.test(d.message || '') ? 'error' : 'success');
    } catch (e) { toast('Network error. Reload to see whether the review changed.', 'error'); }
  }

  function bind() {
    var view = el('reviews-view');
    if (!view || view.dataset.reviewsBound) return;
    view.dataset.reviewsBound = '1';
    view.addEventListener('click', function (e) {
      var send = e.target.closest('[data-review-send]');
      if (send) { sendLink(send.getAttribute('data-review-send')); return; }
      var toggleBtn = e.target.closest('[data-review-toggle]');
      if (toggleBtn) { toggle(toggleBtn.getAttribute('data-review-toggle'), toggleBtn.getAttribute('data-approved') === 'true'); return; }
      var pick = e.target.closest('[data-review-tab]') || e.target.closest('#reviews-stats-row button[data-kpi]');
      if (!pick || !state.data) return;
      state.tab = pick.getAttribute('data-review-tab') || pick.getAttribute('data-kpi');
      render();
    });
    view.addEventListener('change', function (e) {
      if (!e.target || e.target.id !== 'reviews-easer') return;
      state.easer = e.target.value || '';
      load();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
  window.OwnerReviews = { load: function () { bind(); return load(); }, refresh: load, _state: state };
})();
