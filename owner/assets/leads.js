// Leads board (owner Live Ops, owner 2026-12-19). Every request someone sent us
// that is waiting on an answer: quote bookings, contact-form and phone requests,
// and quotes people started but did not send.
//
// api/_lead-queue.js decides membership, lane, next step, reply deadline, risk
// and the household link; api/owner/live-ops.js ships them as `leads`. This
// file only draws them. It never filters, sorts or counts for itself: a lane is
// the list the server sent, and every number on the board is the length of one
// of those lists (scripts/test-lead-queue-truth.mjs reads this file to hold that).
//
// Actions:
//   Already booked, close     the one-tap close of a request a booking already
//                             covers. In Likely booked (the same customer, the
//                             same job) it is the default; on a card that only
//                             shows a hint ("Already booked? AAE-..."), it is
//                             the owner's call. Posts the lead's own `close`
//                             object to /api/owner/case-action; the server
//                             checks the link again before closing.
//   Real customer             the owner's "legit" verdict on a held or flagged
//                             request: POST /api/owner/quote-agent
//                             { action: 'release' }. Nothing is sent to the customer.
//   Spam / Scam               the owner's spam or scam verdict on a held or
//                             flagged contact-form or phone request: POST
//                             /api/owner/quote-agent { action: 'spam' | 'scam' }.
//                             The server marks it and closes the case; nothing
//                             is sent. After Scam the board offers the sender
//                             block, which lives in Cases.
//   Review draft              opens the quote agent's draft for the request
//                             (owner/assets/quote-agent.js), with the server's
//                             price, its sources, Dismiss and Re-run.
//   The card itself           opens the record behind the request (its title
//                             is a <button> whose hit area covers the card):
//                             the booking for a booking quote, the case for a
//                             contact-form or phone request. A started quote
//                             or unfinished booking has no record; its card
//                             offers Email instead.
// A card is never removed or relabelled from hope: after an action the board
// reloads Live Ops and draws what the server says (Article 16).
(function () {
  'use strict';

  var CASE_ACTION_PATH = '/api/owner/case-action';
  var LEAD_ACTION_PATH = '/api/owner/quote-agent';
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  // Words for a level the server decided (api/_intake-risk.js RISK_LEVELS).
  var RISK_LABELS = { review: ['warn', 'Check before sending'], hold: ['bad', 'Held'], block: ['bad', 'Blocked'] };

  var state = { leads: null, relativeAge: null, busy: {}, errors: {}, notice: null };
  var VERDICT_BUSY = { release: 'Releasing...', spam: 'Marking spam...', scam: 'Marking scam...' };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pill(kind, text) {
    return '<span class="c-pill c-pill--' + kind + '">' + esc(text) + '</span>';
  }
  function toast(message, type) {
    if (typeof window._ownerToast === 'function') window._ownerToast(message, type);
  }
  function ownerHeaders() {
    return Object.assign({ 'Content-Type': 'application/json' },
      typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {});
  }
  function zone() {
    var hours = state.leads && state.leads.supportHours;
    return (hours && hours.timeZone) || 'America/Chicago';
  }
  // "Tue, Dec 22, 9:10 AM CST": a deadline read in the business's own time zone.
  function zonedDateTime(iso) {
    var date = new Date(iso);
    if (!iso || !Number.isFinite(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: zone(), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
      }).format(date).replace(/[  ]/g, ' ');
    } catch (e) {
      return date.toISOString();
    }
  }
  function zoneName(iso) {
    try {
      var part = new Intl.DateTimeFormat('en-US', { timeZone: zone(), timeZoneName: 'short' })
        .formatToParts(new Date(iso)).filter(function (p) { return p.type === 'timeZoneName'; })[0];
      return part ? part.value : '';
    } catch (e) {
      return '';
    }
  }
  // The server's due label ("tomorrow 9:00 AM") with the zone after the clock
  // time: "tomorrow 9:00 AM CST", "6:00 PM CST today".
  function withZone(label, iso) {
    if (!label) return zonedDateTime(iso);
    var tz = zoneName(iso);
    if (!tz) return label;
    return /\d{1,2}:\d{2}\s?[AP]M/.test(label) ? label.replace(/(\d{1,2}:\d{2}\s?[AP]M)/, '$1 ' + tz) : label + ' ' + tz;
  }
  function age(iso) {
    return typeof state.relativeAge === 'function' ? state.relativeAge(iso) : '';
  }
  function money(cents) {
    var n = Number(cents);
    return Number.isFinite(n) ? '$' + (n / 100).toFixed(2) : '';
  }
  function laneList(lane) {
    var lanes = (state.leads && state.leads.lanes) || {};
    return Array.isArray(lanes[lane]) ? lanes[lane] : [];
  }
  function findLead(key) {
    var order = (state.leads && state.leads.laneOrder) || [];
    for (var i = 0; i < order.length; i += 1) {
      var list = laneList(order[i]);
      for (var j = 0; j < list.length; j += 1) if (list[j].key === key) return list[j];
    }
    return null;
  }

  // ── One card ──────────────────────────────────────────────────────────────

  function riskBlock(risk) {
    if (!risk) return '';
    if (risk.level === 'normal') {
      return risk.ownerVerdict === 'legit' ? '<div class="lead-risk"><span class="c-tag">You marked this a real customer</span></div>' : '';
    }
    var shown = RISK_LABELS[risk.level] || ['info', risk.level];
    var details = (risk.signalDetails && risk.signalDetails.length)
      ? risk.signalDetails
      : (risk.signals || []).map(function (code) { return { code: code }; });
    var expires = risk.level === 'hold' && risk.holdExpiresAt
      ? '<span class="lead-risk-note">Turns to Check before sending ' + esc(zonedDateTime(risk.holdExpiresAt)) + '</span>'
      : '';
    return '<div class="lead-risk">'
      + '<div class="lead-risk-head">' + pill(shown[0], shown[1]) + '<span class="lead-risk-score">Score ' + esc(risk.score) + '</span>' + expires + '</div>'
      + (details.length
        ? '<ul class="lead-signals">' + details.map(function (s) {
          return '<li>' + esc(s.label || s.code) + (s.evidence ? '<span class="lead-evidence">' + esc(s.evidence) + '</span>' : '') + '</li>';
        }).join('') + '</ul>'
        : '')
      + '</div>';
  }

  // household: the same customer booked the same job (the card sits in Likely
  // booked). hint: any other link ("Already booked? AAE-..., H. family, same
  // city Fischer"); the card stays in its lane and keeps its deadline.
  function matchBlock(match, kind) {
    if (!match || !match.booking) return '';
    var b = match.booking;
    var status = b.status ? String(b.status).replace(/_/g, ' ') : '';
    var openRef = UUID_RE.test(String(b.id || ''))
      ? '<button type="button" class="lead-link" data-lead-open-booking="' + esc(b.id) + '">' + esc(b.ref) + '</button>'
      : '<span class="c-mono">' + esc(b.ref) + '</span>';
    var hint = kind === 'hint';
    return '<div class="lead-match' + (hint ? ' is-hint' : '') + '" data-lead-match="' + (hint ? 'hint' : 'exact') + '">'
      + '<div class="lead-match-head">' + (hint ? 'Already booked? ' : 'Booked as ') + openRef
      + (hint && match.summary ? '<span class="lead-match-summary">, ' + esc(match.summary) + '</span>' : '')
      + (status ? ' <span class="lead-match-status">' + esc(status) + '</span>' : '') + '</div>'
      + (match.evidence ? '<div class="lead-evidence">' + esc(match.evidence) + '</div>' : '')
      + '</div>';
  }

  // The agent's draft for the request, in the server's words (api/_lead-queue.js
  // proposalView). The total is the one stored with the draft, labelled as the
  // drafting-time price; the draft window shows today's server price.
  function hasDraft(p) {
    return Boolean(p && (p.status === 'drafted' || p.status === 'failed' || p.stalled));
  }
  function proposalBlock(p) {
    if (!hasDraft(p)) return '';
    if (p.status === 'drafted') {
      var label = p.totalCents != null ? 'Drafted at ' + money(p.totalCents) : 'Draft: ' + (p.outcomeLabel || 'ready');
      return '<div class="lead-proposal" data-lead-proposal="drafted">' + pill('brand', label) + (p.confidence ? '<span class="lead-risk-note">Confidence ' + esc(p.confidence) + '</span>' : '') + '</div>';
    }
    if (p.status === 'failed') {
      return '<div class="lead-proposal" data-lead-proposal="failed">' + pill('warn', 'No draft') + '<span class="lead-risk-note">' + esc(p.error || 'The agent could not prepare this.') + '</span></div>';
    }
    return '<div class="lead-proposal" data-lead-proposal="stalled">' + pill('warn', 'No draft yet') + '<span class="lead-risk-note">The agent has not finished this one.</span></div>';
  }

  function actionButtons(lead) {
    var key = lead.key;
    var busy = state.busy[key] || '';
    var out = [];
    var notes = [];
    if (lead.close && lead.close.caseId && lead.close.bookingRef) {
      out.push(busy === 'close'
        ? '<button type="button" class="btn btn-teal c-sm" disabled aria-busy="true">Closing...</button>'
        : '<button type="button" class="btn btn-teal c-sm" data-lead-action="close" data-lead-key="' + esc(key) + '"' + (busy ? ' disabled' : '') + '>Already booked, close</button>');
    }
    // A blocked request gets no release button: its next step (the server's)
    // says what to do instead.
    var risk = lead.risk;
    if (risk && risk.id && (risk.level === 'hold' || risk.level === 'review') && !risk.ownerVerdict) {
      var verdicts = [['release', 'Real customer']];
      // Spam and Scam close a case; a booking quote is declined from Bookings.
      if (UUID_RE.test(String(lead.caseId || ''))) verdicts.push(['spam', 'Spam'], ['scam', 'Scam']);
      verdicts.forEach(function (v) {
        out.push(busy === v[0]
          ? '<button type="button" class="btn c-sm" disabled aria-busy="true">' + VERDICT_BUSY[v[0]] + '</button>'
          : '<button type="button" class="btn c-sm' + (v[0] === 'release' && risk.level === 'hold' ? ' btn-teal' : '') + '" data-lead-action="' + v[0] + '" data-lead-key="' + esc(key) + '"' + (busy ? ' disabled' : '') + '>' + v[1] + '</button>');
      });
    }
    if (hasDraft(lead.proposal)) {
      out.push('<button type="button" class="btn c-sm' + (lead.proposal.status === 'drafted' ? ' btn-teal' : '') + '" data-lead-action="draft" data-lead-key="' + esc(key) + '">Review draft</button>');
    }
    if (!openTarget(lead) && (lead.source === 'started_quote' || lead.source === 'booking_wait')) {
      var email = lead.contact && lead.contact.email;
      var subject = lead.source === 'booking_wait' ? 'Your AssembleAtEase booking' : 'Your AssembleAtEase quote request';
      if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        out.push('<a class="btn c-sm lead-mail" href="mailto:' + esc(email) + '?subject=' + encodeURIComponent(subject) + '">Email</a>');
      } else {
        notes.push('No email on file for this request.');
      }
    }
    if (busy) notes.push('Waiting for the server. The board refreshes when it answers.');
    return (out.length ? '<div class="lead-actions">' + out.join('') + '</div>' : '')
      + notes.map(function (n) { return '<div class="lead-risk-note">' + esc(n) + '</div>'; }).join('');
  }

  // The record a card opens: the booking for a booking quote, the case for a
  // contact-form or phone request, nothing for a started quote.
  function openTarget(lead) {
    if (UUID_RE.test(String(lead.bookingId || ''))) return { attr: 'data-lead-open-booking', id: lead.bookingId, label: 'Open booking' };
    if (UUID_RE.test(String(lead.caseId || ''))) return { attr: 'data-lead-open-case', id: lead.caseId, label: 'Open case' };
    return null;
  }

  // One card, each fact once: who and when, what they asked for (the title
  // is the button that opens the record; a click elsewhere on the card opens
  // it too, see openCard), their words in two lines, then where it came from
  // and its ref on one quiet line.
  function card(lead) {
    var name = (lead.customer && lead.customer.displayName) || 'Name not given';
    var where = [lead.city, lead.zip].filter(Boolean).join(' ');
    var received = lead.receivedAt
      ? '<span class="lead-age" title="' + esc(zonedDateTime(lead.receivedAt)) + '">' + esc(age(lead.receivedAt)) + '</span>'
      : '';
    var target = openTarget(lead);
    var item = esc(lead.item || 'Request');
    var title = target
      ? '<button type="button" class="lead-open" ' + target.attr + '="' + esc(target.id) + '"><span class="sr-only">' + target.label + ': </span>' + item + '</button>'
      : '<div class="lead-item">' + item + '</div>';
    // What they asked for, in their words (contact details already removed by the server).
    var detail = lead.detail ? '<div class="lead-detail" title="' + esc(lead.detail) + '">' + esc(lead.detail) + '</div>' : '';
    // The ref is never broken across two lines (it is copied and searched).
    var meta = [
      lead.sourceLabel ? '<span class="lead-source">' + esc(lead.sourceLabel) + '</span>' : '',
      where ? '<span class="lead-place">' + esc(where) + '</span>' : '',
      lead.ref ? '<span class="lead-ref c-mono" title="' + esc(lead.ref) + '">' + esc(lead.ref) + '</span>' : '',
    ].filter(Boolean).join('');
    var due = '';
    if (lead.deadline && lead.deadline.dueAt) {
      var label = esc(withZone(lead.dueLabel, lead.deadline.dueAt));
      due = '<div class="lead-due' + (lead.overdue ? ' is-overdue' : '') + '" title="Due ' + esc(zonedDateTime(lead.deadline.dueAt)) + '">'
        + (lead.overdue ? pill('bad', 'Overdue') + '<span>Was due ' + label + '</span>' : '<span>Reply due ' + label + '</span>')
        + '</div>';
    }
    // The server's step, unless it only says what the lane's name says
    // (lead.nextStepIsLane, decided in api/_lead-queue.js).
    var next = lead.nextStep && lead.nextStepIsLane !== true ? '<div class="lead-next">' + esc(lead.nextStep) + '</div>' : '';
    var error = state.errors[lead.key]
      ? '<div class="lead-error" role="alert">' + esc(state.errors[lead.key]) + '</div>'
      : '';
    return '<article class="lead-card' + (target ? ' is-openable' : '') + (lead.overdue ? ' is-overdue' : '') + '" data-lead-key="' + esc(lead.key) + '" data-lead-state="' + esc(lead.state) + '">'
      + '<div class="lead-card-head"><span class="lead-name">' + esc(name) + '</span>' + received + '</div>'
      + title
      + detail
      + (meta ? '<div class="lead-meta">' + meta + '</div>' : '')
      + due
      + riskBlock(lead.risk)
      + proposalBlock(lead.proposal)
      + matchBlock(lead.household, 'exact')
      + matchBlock(lead.hint, 'hint')
      + next
      + error
      + actionButtons(lead)
      + '</article>';
  }

  // ── The board ─────────────────────────────────────────────────────────────

  function notesFor(leads) {
    var notes = [];
    if (!leads || !leads.generatedAt) {
      notes.push(['bad', 'Requests waiting for a reply could not be loaded. This is not a count of zero. Refresh to try again.']);
      return notes;
    }
    if (leads.complete === false) {
      var missing = (leads.unavailable || []).map(function (u) { return u.source + (u.reason ? ' (' + u.reason + ')' : ''); });
      notes.push(['warn', 'Not read: ' + (missing.length ? missing.join('; ') : 'one or more sources') + '. These lists may be missing requests.']);
    }
    if (leads.migration145 && leads.migration145.applied === false && leads.migration145.note) {
      notes.push(['warn', leads.migration145.note]);
    }
    if (leads.supportHours && leads.supportHours.valid === false) {
      notes.push(['warn', 'SUPPORT_HOURS could not be read' + (leads.supportHours.reason ? ' (' + leads.supportHours.reason + ')' : '') + '. Deadlines use ' + (leads.supportHours.label || 'the default hours') + '.']);
    }
    return notes;
  }

  function render(leads, options) {
    state.leads = leads || null;
    if (options && typeof options.relativeAge === 'function') state.relativeAge = options.relativeAge;
    var body = document.getElementById('ops-leads');
    var chips = document.getElementById('ops-leads-chips');
    if (!body) return;

    // Forget busy flags and errors for requests the server no longer lists.
    Object.keys(state.busy).forEach(function (key) { if (!findLead(key)) delete state.busy[key]; });
    Object.keys(state.errors).forEach(function (key) { if (!findLead(key)) delete state.errors[key]; });

    var known = Boolean(leads && leads.generatedAt);
    // A board with a source that was not read is a floor, never a count: zero
    // is "unknown" and any other number is "at least" (Article 16).
    var partial = known && leads.complete === false;
    var needsYou = laneList('needs_you');
    var overdue = known && Array.isArray(leads.overdueKeys) ? leads.overdueKeys : [];
    if (chips) {
      if (!known || (partial && !needsYou.length)) {
        chips.innerHTML = '<span class="c-pill c-pill--bad" data-lead-chip="needs_you" title="' + (known ? 'Some requests could not be read' : 'The request list could not be loaded') + '">Needs you: unknown</span>';
      } else {
        chips.innerHTML = '<span class="c-pill c-pill--' + (needsYou.length ? 'bad' : 'ok') + '" data-lead-chip="needs_you"' + (partial ? ' title="Some requests could not be read"' : '') + '>Needs you: ' + (partial ? 'at least ' : '') + needsYou.length + '</span>'
          + (overdue.length ? '<span class="c-pill c-pill--bad" data-lead-chip="overdue">Overdue: ' + (partial ? 'at least ' : '') + overdue.length + '</span>' : '');
      }
    }

    var notes = notesFor(leads);
    // After Scam: the sender block, which lives in Cases, offered once.
    var notice = state.notice
      ? '<div class="c-note c-note--warn lead-notice" role="status" data-lead-notice>' + esc(state.notice.text)
        + (state.notice.caseId ? ' <button type="button" class="btn c-sm" data-lead-open-case="' + esc(state.notice.caseId) + '">Open case to block the sender</button>' : '')
        + ' <button type="button" class="btn c-sm" data-lead-notice-close>Dismiss</button></div>'
      : '';
    var notesHtml = notes.length || notice
      ? '<div class="lead-notes">' + notice + notes.map(function (n) { return '<div class="c-note c-note--' + n[0] + '" role="status">' + esc(n[1]) + '</div>'; }).join('') + '</div>'
      : '';
    if (!known) { body.innerHTML = notesHtml; return; }

    var order = Array.isArray(leads.laneOrder) ? leads.laneOrder : [];
    var labels = leads.laneLabels || {};
    var total = order.reduce(function (sum, lane) { return sum + laneList(lane).length; }, 0);
    // One row a lane, in the server's order: its name and count, then its
    // cards. A lane with no requests is its name and a zero, one thin line.
    var lanes = order.map(function (lane) {
      var list = laneList(lane);
      // A partial read is a floor here too, as on the chip: zero is
      // "unknown", any other number is "at least".
      var count = partial ? (list.length ? 'at least ' + list.length : 'unknown') : String(list.length);
      return '<section class="lead-lane lead-lane--' + esc(lane) + (list.length ? '' : ' is-empty') + '" data-lane="' + esc(lane) + '" aria-label="' + esc(labels[lane] || lane) + '">'
        + '<header class="lead-lane-head"><span class="lead-lane-name">' + esc(labels[lane] || lane) + '</span><span class="lead-lane-count" data-lane-count="' + esc(lane) + '" data-count="' + list.length + '"' + (partial ? ' title="Some requests could not be read"' : '') + '>' + count + '</span></header>'
        + (list.length ? '<div class="lead-lane-body">' + list.map(card).join('') + '</div>' : '')
        + '</section>';
    }).join('');
    var hours = leads.supportHours && leads.supportHours.label
      ? '<div class="lead-foot">Reply deadline: one business day, ' + esc(leads.supportHours.label) + ' (' + esc(zone()) + ').</div>'
      : '';
    var empty = partial
      ? '<div class="c-empty">No requests found in the lists that loaded. This is not a confirmed zero.</div>'
      : '<div class="c-empty">No requests are waiting. Quote, contact-form and phone requests appear here as they arrive.</div>';
    // Nothing open: the lanes sit side by side as one row of zeros.
    body.innerHTML = notesHtml
      + '<div class="lead-board' + (total ? '' : ' is-quiet') + '">' + lanes + '</div>'
      + (total ? '' : empty)
      + hours;
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  async function post(path, payload) {
    var response;
    try {
      response = await fetch(path, { method: 'POST', headers: ownerHeaders(), body: JSON.stringify(payload) });
    } catch (networkError) {
      throw new Error('Could not reach the server. Refresh to see where this request stands.');
    }
    var data = await response.json().catch(function () { return {}; });
    // The server's own reason when it gave one; otherwise say the outcome is unknown.
    if (!response.ok || data.error) {
      throw new Error(data.error || 'The server did not confirm this. Refresh to see where this request stands.');
    }
    return data;
  }

  async function refresh() {
    if (typeof window.loadLiveOps === 'function') await window.loadLiveOps();
  }

  async function run(key, kind, request, success) {
    if (state.busy[key]) return;
    state.busy[key] = kind;
    delete state.errors[key];
    render(state.leads);
    try {
      var data = await request();
      toast(success(data), data && data.warning ? 'error' : 'success');
      if (data && data.warning) state.errors[key] = data.warning;
    } catch (error) {
      state.errors[key] = (error && error.message) || 'The server did not confirm this. Refresh to see where this request stands.';
      toast(state.errors[key], 'error');
    }
    delete state.busy[key];
    await refresh();
    render(state.leads);
  }

  function closeLead(lead) {
    var close = lead.close;
    return run(lead.key, 'close', function () {
      return post(CASE_ACTION_PATH, {
        caseId: close.caseId,
        expectedStatus: close.expectedStatus,
        action: close.action,
        reason: close.reason,
        bookingRef: close.bookingRef,
        confirmed: close.confirmed === true,
      });
    }, function (data) {
      return data && data.warning ? data.warning : 'Closed ' + (lead.ref || 'the request') + ': booked as ' + close.bookingRef + '.';
    });
  }

  function markLead(lead, verdict) {
    var ref = lead.ref || 'the request';
    return run(lead.key, verdict, function () {
      return post(LEAD_ACTION_PATH, { action: verdict, riskId: lead.risk.id, leadKey: lead.key });
    }, function (data) {
      var closed = data && data.caseClosed ? ' and closed' : '';
      if (verdict === 'scam' && data && data.offerBlock) {
        state.notice = { text: 'Marked ' + ref + ' scam' + closed + '. Nothing was sent. Block the sender in Cases so they cannot write again.', caseId: data.caseId || lead.caseId };
      }
      return data && data.warning ? data.warning : 'Marked ' + ref + ' ' + verdict + closed + '. Nothing was sent.';
    });
  }

  function releaseLead(lead) {
    return run(lead.key, 'release', function () {
      return post(LEAD_ACTION_PATH, { action: 'release', riskId: lead.risk.id, leadKey: lead.key });
    }, function (data) {
      return data && data.warning ? data.warning : 'Released ' + (lead.ref || 'the request') + '. It now waits for your reply.';
    });
  }

  // A click anywhere else on an openable card opens its record, through the
  // title's own button. A click inside the card's controls, on the ref, or at
  // the end of a text selection stays where it is, so hover titles, copying
  // and near misses between buttons never open the case.
  function openCard(event) {
    var cardEl = event.target.closest('.lead-card.is-openable');
    if (!cardEl || event.button > 0) return;
    if (event.target.closest('.lead-actions, .lead-match, .lead-ref, a, button, input, textarea, select, label')) return;
    var selection = window.getSelection && window.getSelection();
    if (selection && !selection.isCollapsed && cardEl.contains(selection.anchorNode)) return;
    var open = cardEl.querySelector('.lead-open');
    if (open) open.click();
  }

  document.addEventListener('click', function (event) {
    var root = document.getElementById('ops-leads');
    if (!root || !root.contains(event.target)) return;
    var openBooking = event.target.closest('[data-lead-open-booking]');
    if (openBooking) {
      if (typeof window.opsAction === 'function') window.opsAction('review_timeline', openBooking.getAttribute('data-lead-open-booking'));
      return;
    }
    if (event.target.closest('[data-lead-notice-close]')) { state.notice = null; render(state.leads); return; }
    var openCase = event.target.closest('[data-lead-open-case]');
    if (openCase) {
      if (typeof window.opsAction === 'function') window.opsAction('open_case', openCase.getAttribute('data-lead-open-case'));
      return;
    }
    var button = event.target.closest('[data-lead-action]');
    if (!button) { openCard(event); return; }
    if (button.disabled) return;
    var lead = findLead(button.getAttribute('data-lead-key'));
    if (!lead) { toast('This request is no longer on the board. Refresh Live Ops.', 'error'); return; }
    var action = button.getAttribute('data-lead-action');
    if (action === 'draft') {
      if (window.OwnerQuoteAgent) window.OwnerQuoteAgent.open(lead.key, lead);
      else toast('The draft window did not load. Refresh the page.', 'error');
      return;
    }
    if (action === 'close' && lead.close) closeLead(lead);
    else if (action === 'release' && lead.risk && lead.risk.id) releaseLead(lead);
    else if ((action === 'spam' || action === 'scam') && lead.risk && lead.risk.id) markLead(lead, action);
  });

  window.OwnerLeads = { render: render };
})();
