(function() {
  'use strict';

  var state = {
    cases: [],
    selectedId: null,
    loading: false,
    pendingCaseId: null,
    includeTest: false,
    hiddenTestCases: 0,
    findingTestCases: false,
    view: 'active',
    blockTarget: null,
    blockNotice: null,
    blocks: { open: false, loading: false, error: null, rows: null, attemptsKnown: true, unblockId: null, busyId: null, notice: null, adding: null },
  };

  var SEVERITY_LABEL = { critical: 'Critical', high: 'High', normal: 'Normal', low: 'Low' };
  function severityLabel(value) { return SEVERITY_LABEL[value] || (value ? String(value).charAt(0).toUpperCase() + String(value).slice(1) : ''); }
  // The same hours, read as days and hours once they pass a day: 450.9 reads
  // "18 days 19 hrs". Inputs are numbers from the server; nothing is escaped away.
  function formatDuration(hours) {
    var n = Number(hours);
    if (!Number.isFinite(n)) return esc(hours);
    if (n < 24) return esc(n + ' hrs');
    var d = Math.floor(n / 24);
    var h = Math.round(n - d * 24);
    if (h === 24) { d += 1; h = 0; }
    return d + ' <span class="kpi-unit">' + (d === 1 ? 'day' : 'days') + '</span>'
      + (h ? ' ' + h + ' <span class="kpi-unit">' + (h === 1 ? 'hr' : 'hrs') + '</span>' : '');
  }

  var TYPE_LABELS = {
    support: 'Support Request',
    damage: 'Damage Report',
    quality: 'Quality Issue',
    payment: 'Payment Issue',
    dispute: 'Payment Dispute',
    safety: 'Safety Report',
    late_arrival: 'Late Arrival',
    no_show: 'No-Show',
    missing_hardware: 'Missing Hardware',
    account: 'Account Support',
  };

  function headers() {
    return typeof window._ownerHeaders === 'function'
      ? window._ownerHeaders()
      : { 'Content-Type': 'application/json' };
  }

  async function request(url, options) {
    var response = await fetch(url, Object.assign({ headers: headers() }, options || {}));
    var data = await response.json().catch(function() { return {}; });
    if (!response.ok || data.error) {
      var error = new Error(data.error || 'Request failed');
      error.setupNeeded = data.setupNeeded === true;
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function loadBadge() {
    var badge = document.getElementById('nav-cases');
    if (!badge) return;
    try {
      var data = await request('/api/owner/cases?status=active');
      var count = Number(data.summary && data.summary.ownerActionRequired || 0);
      badge.textContent = String(count);
      badge.title = 'Cases requiring owner action';
      badge.style.display = count > 0 ? '' : 'none';
    } catch (error) {
      // Hiding the badge on failure reads as "no cases need you" — a claim this
      // function just failed to verify. Live Ops prints "!" for the same reason
      // (Article 16).
      badge.textContent = '!';
      badge.title = 'Cases could not be loaded — this is not a count of zero.';
      badge.style.display = '';
    }
  }

  async function load(preferredCaseId) {
    if (typeof preferredCaseId === 'string' && /^[a-f0-9-]{36}$/i.test(preferredCaseId)) state.pendingCaseId = preferredCaseId;
    if (state.loading) return;
    state.loading = true;
    var list = document.getElementById('cases-list');
    var detail = document.getElementById('cases-detail');
    if (list) list.innerHTML = '<div class="cases-loading">Loading cases...</div>';
    if (detail && !state.selectedId) detail.innerHTML = '<div class="cases-loading">Loading case details...</div>';

    try {
      var params = new URLSearchParams();
      params.set('view', state.view || 'all');
      params.set('status', valueOf('cases-status-filter') || 'all');
      params.set('caseType', valueOf('cases-type-filter') || 'all');
      params.set('severity', valueOf('cases-severity-filter') || 'all');
      if (state.includeTest) params.set('includeTest', '1');
      var data = await request('/api/owner/cases?' + params.toString());
      state.cases = data.cases || [];
      state.hiddenTestCases = Number(data.hiddenTestCases || 0);
      renderSummary(data.summary || {}, data.views || null, data.resolution || null);
      renderList();
      updateBadge(data.summary || {});

      var selectedStillVisible = state.cases.some(function(item) { return item.id === state.selectedId; });
      if (state.pendingCaseId) { state.selectedId = state.pendingCaseId; state.pendingCaseId = null; }
      else if (!selectedStillVisible) state.selectedId = state.cases.length ? state.cases[0].id : null;
      if (state.selectedId) await select(state.selectedId, true);
      else renderEmptyDetail();
    } catch (error) {
      state.pendingCaseId = null;
      renderLoadError(error);
    } finally {
      state.loading = false;
      if (state.pendingCaseId) load();
    }
  }

  async function select(caseId, listAlreadyRendered) {
    state.selectedId = caseId;
    if (!listAlreadyRendered) renderList();
    var detail = document.getElementById('cases-detail');
    if (!detail) return;
    detail.innerHTML = '<div class="cases-loading">Loading case details...</div>';
    try {
      var data = await request('/api/owner/cases?caseId=' + encodeURIComponent(caseId));
      if (state.selectedId !== caseId) return;
      renderDetail(data.case, data.events || [], data.eventsTruncated === true);
    } catch (error) {
      if (state.selectedId !== caseId) return;
      detail.innerHTML = '<div class="cases-error">' + esc(error.message || 'Could not load this case.') + '</div>';
    }
  }

  // Cards count every visible case; each opens its view with no other filter,
  // so the list it opens is exactly its number. Tab counts follow the type and
  // priority filters, as their lists do (api/owner/cases.js CASE_VIEWS).
  function renderSummary(summary, views, resolution) {
    setText('cases-stat-active', summary.active || 0);
    setText('cases-stat-new', summary.new || 0);
    setText('cases-stat-priority', summary.highPriority || 0);
    setText('cases-stat-waiting', (summary.waitingCustomer || 0) + (summary.waitingEaser || 0));
    setText('cases-stat-resolved', summary.resolved || 0);
    if (resolution) {
      setText('cases-stat-resolved-sub', resolution.resolvedLast30Days + ' in the last 30 days');
      var avg = document.getElementById('cases-stat-avg');
      if (avg) {
        if (resolution.avgHoursToResolve == null) { avg.textContent = 'None yet'; avg.removeAttribute('title'); }
        else { avg.innerHTML = formatDuration(resolution.avgHoursToResolve); avg.title = resolution.avgHoursToResolve + ' hours'; }
      }
    }
    if (views) Object.keys(views).forEach(function(key) { setText('cases-view-' + key, views[key]); });
    Array.prototype.forEach.call(document.querySelectorAll('#cases-tabs [data-case-view]'), function(tab) {
      tab.classList.toggle('active', tab.getAttribute('data-case-view') === state.view);
    });
  }
  function openCaseView(view, resetFilters) {
    state.view = view;
    var status = document.getElementById('cases-status-filter');
    if (status) status.value = 'all';
    if (resetFilters) ['cases-type-filter', 'cases-severity-filter'].forEach(function(id) { var el = document.getElementById(id); if (el) el.value = 'all'; });
    load();
  }

  function updateBadge(summary) {
    var badge = document.getElementById('nav-cases');
    if (!badge) return;
    var count = Number(summary.ownerActionRequired || 0);
    badge.textContent = String(count);
    badge.title = 'Cases requiring owner action';
    badge.style.display = count > 0 ? '' : 'none';
  }

  // ── Clearing out cases left behind by testing ──────────────────────────────
  // Cases attached to a booking inherit is_test_booking and disappear with it.
  // Cases with NO booking — a support request, a voice callback, a contact form
  // fired while testing — have nothing to inherit from, so they sit in the queue
  // for good. This finds the likely ones, shows WHY each is suspected, and lets
  // the owner untick anything real before closing. Closing runs through
  // case-action, the same audited transition as closing one by hand.
  async function findTestCases() {
    var host = document.getElementById('cases-test-sweep');
    if (!host || state.findingTestCases) return;
    state.findingTestCases = true;
    host.innerHTML = '<div class="cases-sweep-feedback" role="status">Looking for cases left over from testing...</div>';
    try {
      var data = await request('/api/owner/test-cases');
      var suspects = data.suspects || [];
      if (!suspects.length) {
        host.innerHTML = '<div class="cases-sweep-feedback" role="status">No suspected test cases found among '
          + Number(data.activeCount || 0) + ' active cases.</div>';
        return;
      }
      host.innerHTML = '<div class="cases-sweep-box">'
        + '<div class="cases-sweep-head">' + suspects.length + ' case'
        + (suspects.length === 1 ? '' : 's') + ' look like testing</div>'
        + '<p class="cases-sweep-caveat">' + esc(data.caveat || '') + '</p>'
        + suspects.map(function(s) {
          return '<label class="cases-sweep-row">'
            + '<input type="checkbox" checked data-sweep-id="' + attr(s.id) + '" data-sweep-status="' + attr(s.status) + '">'
            + '<span><strong>' + esc(s.ref || '') + '</strong> &middot; ' + esc(s.subject || '(no subject)')
            + (s.bookingRef ? ' <span class="cases-sweep-dim">on ' + esc(s.bookingRef) + '</span>' : '')
            + '<br><span class="cases-sweep-why">' + esc(s.signals.join('; ')) + '</span></span>'
            + '</label>';
        }).join('')
        + '<button type="button" class="cases-test-toggle" id="cases-sweep-close">Close the ticked cases</button>'
        + '</div>';
      document.getElementById('cases-sweep-close').addEventListener('click', closeSweptCases);
    } catch (error) {
      host.innerHTML = '<div class="cases-sweep-feedback cases-sweep-error" role="alert">'
        + '<span><strong>Test-case search failed.</strong> ' + esc(error.message || 'Could not check for test cases.') + '</span>'
        + '<button type="button" class="cases-test-toggle" id="cases-sweep-retry">Retry search</button></div>';
      document.getElementById('cases-sweep-retry').addEventListener('click', findTestCases);
    } finally {
      state.findingTestCases = false;
    }
  }

  async function closeSweptCases() {
    var boxes = Array.prototype.slice.call(document.querySelectorAll('[data-sweep-id]:checked'));
    if (!boxes.length) return;
    if (!confirm('Close ' + boxes.length + ' case' + (boxes.length === 1 ? '' : 's') + '?\n\nThey stay on the record and can be reopened.')) return;
    var btn = document.getElementById('cases-sweep-close');
    if (btn) { btn.disabled = true; btn.textContent = 'Closing...'; }
    var closed = 0;
    var failed = [];
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i];
      try {
        // Through case-action so every close keeps its confirmation, its
        // expected-status check and its audit entry.
        await request('/api/owner/case-action', {
          method: 'POST',
          body: JSON.stringify({
            caseId: box.getAttribute('data-sweep-id'),
            expectedStatus: box.getAttribute('data-sweep-status'),
            action: 'close',
            confirmed: true,
            note: 'Closed as a test case during an owner sweep.',
          }),
        });
        closed += 1;
      } catch (error) {
        failed.push(error.message || 'one case could not be closed');
      }
    }
    var host = document.getElementById('cases-test-sweep');
    if (host) {
      host.innerHTML = '<div class="cases-test-note">Closed ' + closed + ' case' + (closed === 1 ? '' : 's') + '.'
        + (failed.length ? ' ' + failed.length + ' could not be closed: ' + esc(failed[0]) : '')
        + '</div>';
    }
    load();
    loadBadge();
  }

  function renderList() {
    var list = document.getElementById('cases-list');
    var count = document.getElementById('cases-list-count');
    if (!list) return;
    if (count) count.textContent = String(state.cases.length);
    // Never hide something without saying so (Article 16).
    var hidden = state.hiddenTestCases;
    var testNote = state.includeTest
      ? '<div class="cases-test-note">Showing cases from test bookings. '
        + '<button type="button" class="cases-test-toggle" data-cases-test-toggle="hide">Hide them</button></div>'
      : (hidden
        ? '<div class="cases-test-note">' + hidden + ' case' + (hidden === 1 ? '' : 's') + ' from test bookings hidden. '
          + '<button type="button" class="cases-test-toggle" data-cases-test-toggle="show">Show</button></div>'
        : '');
    if (!state.cases.length) {
      list.innerHTML = '<div class="cases-empty">No cases match these filters.</div>' + testNote;
      return;
    }
    list.innerHTML = state.cases.map(function(item) {
      var contact = item.customer && (item.customer.name || item.customer.email) || 'No customer linked';
      return '<button type="button" class="cases-list-item cases-row severity-bar-' + attr(item.severity) + (item.id === state.selectedId ? ' active' : '') + '" data-case-id="' + attr(item.id) + '">' +
        '<div class="cases-row-main">' +
          '<div class="cases-list-ref">' + esc(item.ref) + (item.booking && item.booking.isTest ? '<span class="cases-badge cases-badge-test">Test</span>' : '') + '</div>' +
          '<div class="cases-list-subject">' + esc(item.subject) + '</div>' +
          '<div class="cases-list-meta">' + esc(item.typeLabel) + ' &middot; ' + esc(contact) + '</div>' +
        '</div>' +
        '<div class="cases-row-side">' +
          '<span class="cases-badge status-' + attr(item.status) + '">' + esc(item.statusLabel) + '</span>' +
          (item.closedByAi ? '<span class="cases-badge cases-badge-ai">Closed by AI</span>' : '') +
          '<span class="cases-badge severity-' + attr(item.severity) + '">' + esc(severityLabel(item.severity)) + '</span>' +
          '<span class="cases-row-age">' + esc(relativeTime(item.updatedAt)) + '</span>' +
        '</div>' +
      '</button>';
    }).join('') + testNote;
  }

  function renderDetail(item, events, eventsTruncated) {
    var detail = document.getElementById('cases-detail');
    if (!detail) return;
    var customer = item.customer || {};
    var easer = item.easer || {};
    var notification = item.notifications || { attempts: 0, failed: 0, latest: null };
    var actions = item.availableActions || [];
    var actionOptions = actions.map(function(action) {
      return '<option value="' + attr(action.action) + '" data-confirm="' + (action.requiresConfirmation ? 'true' : 'false') + '">' + esc(action.label) + '</option>';
    }).join('');
    var bookingHtml = item.booking
      ? metaItem('Booking', item.booking.ref + ' - ' + (item.booking.service || 'Service'))
      : metaItem('Booking', 'Not linked');
    var contactHtml = customer.email
      ? '<a class="c-email" href="mailto:' + attr(customer.email) + '">' + esc(customer.email).replace('@', '@<wbr>') + '</a>'
      : 'Not provided';
    // Text plus a business-line Call button, never a tel: link: tel: dials from
    // the owner's own phone. The server reads the number from this case.
    var phoneHtml = customer.phone
      ? '<span class="c-phone"><span class="c-phone-num">' + esc(displayPhone(customer.phone)) + '</span><button type="button" class="btn c-sm c-phone-call" data-call-case="' + attr(item.id) + '">Call</button></span>'
      : 'Not provided';
    var easerHtml = easer.email
      ? esc(easer.name || 'Easer') + '<br><a class="c-email" href="mailto:' + attr(easer.email) + '">' + esc(easer.email).replace('@', '@<wbr>') + '</a>'
      : 'Not linked';
    var recipientOptions = '';
    if (customer.email) recipientOptions += '<option value="customer">Customer - ' + esc(customer.email) + '</option>';
    if (easer.email) recipientOptions += '<option value="easer">Easer - ' + esc(easer.email) + '</option>';
    // The AI's summary and suggested update (owner/assets/ai-assist.js), filled in
    // after render. "Use this update" only fills the form below.
    var aiHtml = '<div id="cases-ai" class="cases-detail-section" hidden></div>';
    // The quote agent's draft for this request (owner/assets/quote-agent.js),
    // shown only when there is one. "Use this reply" only fills the form below.
    var quoteAgentHtml = '<div id="cases-quote-agent" class="cases-detail-section" hidden></div>';
    var communicationHtml = recipientOptions
      ? '<div class="cases-detail-section">' +
          '<form id="cases-contact-form" class="cases-update-form cases-contact-form" data-case-id="' + attr(item.id) + '" data-status="' + attr(item.status) + '">' +
            '<label for="cases-contact-recipient">Recipient</label>' +
            '<select id="cases-contact-recipient" name="recipientType">' + recipientOptions + '</select>' +
            '<label for="cases-contact-message">Message they will receive</label>' +
            '<textarea id="cases-contact-message" maxlength="2000" placeholder="Write only what this person needs to know and what happens next."></textarea>' +
            '<div class="cases-form-actions">' +
              '<div class="cases-form-status" id="cases-contact-status">This sends an email with a greeting and our sign-off added, and records your message in the case timeline.</div>' +
              '<button type="submit" class="btn btn-teal" id="cases-contact-btn">Send Update</button>' +
            '</div>' +
          '</form>' +
        '</div>'
      : '<div class="cases-detail-section"><div class="cases-resolution">Add or link a verified customer or Easer email before sending an update.</div></div>';
    var latestNotification = notification.latest
      ? notification.latest.status.charAt(0).toUpperCase() + notification.latest.status.slice(1)
      : 'No attempt logged';
    // The linked booking opens from the record head (same attributes as before).
    var bookingAction = item.booking
      ? '<div class="v2-actions"><button type="button" class="btn c-sm" data-open-case-booking="' + attr(item.booking.id) + '" data-booking-tab="' + (item.type === 'damage' ? 'evidence' : '') + '">' +
          (item.requiresBookingDamageResolution ? 'Review evidence and close alert' : 'Open booking') +
        '</button></div>'
      : '';
    var testPill = item.booking && item.booking.isTest ? '<span class="cases-badge cases-badge-test">Test</span>' : '';

    detail.innerHTML =
      '<div class="cases-rec-head v2-card-head v2-rec-head">' +
        '<div class="v2-rec-title">' +
          '<div class="v2-rec-line cases-head-line"><span class="c-ref">' + esc(item.ref) + '</span>' +
            '<span class="cases-badge status-' + attr(item.status) + '">' + esc(item.statusLabel) + '</span>' +
            '<span class="cases-badge severity-' + attr(item.severity) + '">' + esc(severityLabel(item.severity)) + '</span>' + testPill + '</div>' +
          '<h3>' + esc(item.subject) + '</h3>' +
          '<div class="v2-rec-sub">' + esc(item.typeLabel || TYPE_LABELS[item.type] || 'Operational Case') + ' &middot; Updated ' + esc(formatDate(item.updatedAt)) + '</div>' +
        '</div>' +
        bookingAction +
      '</div>' +
      '<div class="cases-tabs c-subtabs" role="tablist">' +
        '<button type="button" class="cases-tab c-subtab active" data-case-tab="overview">Overview</button>' +
        '<button type="button" class="cases-tab c-subtab" data-case-tab="communication">Communication</button>' +
        '<button type="button" class="cases-tab c-subtab" data-case-tab="timeline">Timeline</button>' +
      '</div>' +
      '<div data-case-pane="overview" class="cases-pane cases-overview v2-scroll v2-pad">' +
      aiHtml +
      quoteAgentHtml +
      '<div class="cases-detail-section">' +
        '<div class="cases-section-label">Request</div>' +
        '<div class="cases-description">' + renderRequestDescription(item.description) + '</div>' +
      '</div>' +
      '<div class="cases-detail-section">' +
        '<div class="cases-section-label">Case information</div>' +
        '<dl class="cases-meta-grid v2-facts">' +
          metaItem('Type', item.typeLabel || TYPE_LABELS[item.type] || 'Operational Case') +
          metaItem('Customer-visible status', item.customerStatus && item.customerStatus.label || 'In Progress') +
          metaItemHtml('Customer', esc(customer.name || 'Not provided') + '<br>' + contactHtml) +
          metaItemHtml('Phone', phoneHtml) +
          metaItemHtml('Easer', easerHtml) +
          bookingHtml +
          metaItem('Updated', formatDate(item.updatedAt)) +
          metaItemHtml('Notifications', '<span class="cases-badge' + ((notification.needsAttention || notification.failed) ? ' notification-failed' : '') + '">' + esc(latestNotification) + '</span><br>' + notification.attempts + ' attempt' + (notification.attempts === 1 ? '' : 's') + (notification.latest && notification.latest.ownerAction ? '<br>' + esc(notification.latest.ownerAction) : '')) +
          metaItem('Source', sourceLabel(item.source)) +
        '</dl>' +
      '</div>' +
      blockSectionHtml(item, customer) +
      (item.resolutionSummary ? '<div class="cases-detail-section"><div class="cases-section-label">Resolution</div><div class="cases-resolution">' + esc(item.resolutionSummary) + '</div></div>' : '') +
      '</div>' +
      '<div data-case-pane="communication" class="cases-pane v2-scroll v2-pad" hidden>' + communicationHtml + '</div>' +
      '<div data-case-pane="timeline" class="cases-pane v2-scroll v2-pad" hidden>' +
      '<div class="cases-detail-section">' +
        (eventsTruncated ? '<div class="cases-form-status cases-timeline-truncated">Only the newest ' + events.length + ' events are shown. Older events are not shown.</div>' : '') +
        '<div class="cases-timeline">' + renderEvents(events) + '</div>' +
      '</div>' +
      '</div>' +
      // Update case: pinned under the Overview body.
      '<div class="v2-compose cases-foot" data-case-foot="overview">' +
        '<form id="cases-update-form" class="cases-update-form cases-foot-form" data-case-id="' + attr(item.id) + '" data-status="' + attr(item.status) + '">' +
          '<div class="cases-foot-row">' +
            '<label for="cases-action-select" class="sr-only">Action</label>' +
            '<select id="cases-action-select" name="action">' + actionOptions + '</select>' +
            '<label for="cases-action-note" class="sr-only">Internal note</label>' +
            '<textarea id="cases-action-note" name="note" rows="1" maxlength="4000" placeholder="Internal note: what happened, what is needed, or how it was resolved."></textarea>' +
            '<button type="submit" class="btn btn-teal" id="cases-save-btn">Save Update</button>' +
          '</div>' +
          '<div id="cases-wait-message-wrap" style="display:none">' +
            '<label for="cases-wait-message" id="cases-wait-message-label">Message to recipient</label>' +
            '<textarea id="cases-wait-message" maxlength="2000" placeholder="Explain what is needed and what the recipient should do next."></textarea>' +
            '<div class="cases-form-status">The status changes only after this email is accepted for delivery.</div>' +
          '</div>' +
          '<label class="cases-confirm" id="cases-confirm-wrap"><input type="checkbox" id="cases-confirm-check"/> <span>I confirm this case status should be changed. This does not send money, issue a refund, change a booking, or release an Easer payout.</span></label>' +
          '<div class="cases-form-status" id="cases-form-status" role="status"></div>' +
        '</form>' +
      '</div>';

    updateConfirmationVisibility();
    if (window.OwnerQuoteAgent) {
      var quoteCaseId = item.id;
      window.OwnerQuoteAgent.mount(document.getElementById('cases-quote-agent'), {
        leadKey: 'case:' + quoteCaseId,
        context: 'case',
        onUseReply: function(text) {
          if (state.selectedId !== quoteCaseId) return;
          var tab = detail.querySelector('[data-case-tab="communication"]');
          if (tab) tab.click();
          var recipient = document.getElementById('cases-contact-recipient');
          var message = document.getElementById('cases-contact-message');
          if (recipient && recipient.querySelector('option[value="customer"]')) recipient.value = 'customer';
          if (message) { message.value = text; message.focus(); return; }
          if (typeof window._ownerToast === 'function') window._ownerToast('This case has no customer email to send an update to. Add one, or reply by phone.', 'error');
        },
      });
    }
    if (window.OwnerAiAssist) {
      var caseId = item.id;
      window.OwnerAiAssist.mount(document.getElementById('cases-ai'), {
        scope: 'case',
        id: caseId,
        onUse: function(suggestion) {
          if (state.selectedId !== caseId) return;
          var tab = detail.querySelector('[data-case-tab="communication"]');
          if (tab) tab.click();
          var recipient = document.getElementById('cases-contact-recipient');
          var message = document.getElementById('cases-contact-message');
          if (recipient && suggestion.audience && recipient.querySelector('option[value="' + suggestion.audience + '"]')) recipient.value = suggestion.audience;
          if (message) { message.value = suggestion.draft; message.focus(); }
        },
      });
    }
  }

  // Presentation only: never rewrite the stored description or infer verified
  // identity, booking status, prices or permissions from a caller's text.
  function renderRequestDescription(description) {
    var original = String(description == null ? '' : description);
    var lines = original.split(/\r?\n/);
    var isIntake = /^Sora (Customer|Easer \/ Service Pro) request\. Caller identity and any job reference are NOT verified\.$/.test(lines[0]);
    if (!isIntake) {
      return '<div class="cases-request-prose">' + lines.map(function(line) {
        return line.trim() ? '<p>' + esc(line) + '</p>' : '';
      }).join('') + '</div>';
    }

    var groups = [
      { title: 'Request summary', labels: ['Topic', 'Active job reported', 'Job reference (unverified)', 'Summary', 'Requested outcome'], fields: [] },
      { title: 'Caller & callback', labels: ['Caller', 'Callback', 'Email', 'City', 'Preferred callback time (not promised)'], fields: [] },
      { title: 'Service & location', labels: ['Services', 'Service address', 'ZIP code'], fields: [] },
      { title: 'Requested schedule', labels: ['Preferred service date (not confirmed)', 'Preferred service window (not confirmed)'], fields: [] },
      { title: 'Product & site details', labels: ['Readiness (caller report)', 'Product / project notes', 'Site notes (no access codes)'], fields: [] },
    ];
    var wideLabels = ['Summary', 'Requested outcome', 'Job reference (unverified)', 'Preferred callback time (not promised)',
      'Services', 'Service address', 'Product / project notes', 'Site notes (no access codes)'];
    var itemsLabel = 'Items are caller descriptions, NOT priced or verified catalog selections:';
    var items = [];
    var notes = [];
    var readingItems = false;
    var hasItemsLabel = false;
    lines.slice(1).forEach(function(line) {
      if (!line.trim()) return;
      if (line === itemsLabel) { readingItems = true; hasItemsLabel = true; return; }
      if (readingItems && /^- /.test(line)) { items.push(line.slice(2)); return; }
      readingItems = false;
      var separator = line.indexOf(':');
      var label = separator > 0 ? line.slice(0, separator) : '';
      var group = groups.find(function(candidate) { return candidate.labels.includes(label); });
      if (group) group.fields.push({ label: label, value: line.slice(separator + 1).trim() });
      else notes.push(line); // Preserve unknown/new fields and every safety note.
    });

    var html = '<p class="cases-request-context">' + esc(lines[0]) + '</p>';
    html += groups.filter(function(group) { return group.fields.length; }).map(function(group) {
      return '<section class="cases-request-group"><h4>' + esc(group.title) + '</h4><dl class="cases-request-fields">' +
        group.fields.map(function(field) {
          return '<div class="cases-request-field' + (wideLabels.includes(field.label) ? ' is-wide' : '') + '">' +
            '<dt>' + esc(field.label) + '</dt><dd>' + esc(field.value) + '</dd></div>';
        }).join('') + '</dl></section>';
    }).join('');
    if (hasItemsLabel) {
      html += '<section class="cases-request-group"><h4>Items requested</h4>' +
        '<p class="cases-request-hint">' + esc(itemsLabel) + '</p>' +
        (items.length ? '<ul class="cases-request-items">' + items.map(function(item) {
          return '<li>' + esc(item) + '</li>';
        }).join('') + '</ul>' : '') + '</section>';
    }
    if (notes.length) {
      html += '<section class="cases-request-group"><h4>Follow-up &amp; verification</h4><div class="cases-request-prose">' +
        notes.map(function(note) { return '<p>' + esc(note) + '</p>'; }).join('') + '</div></section>';
    }
    return html + '<details class="cases-original-request"><summary>View original saved request</summary>' +
      '<div class="cases-original-text">' + esc(original) + '</div></details>';
  }

  // The server marks the AI's checks (aiCheck): the latest is shown in full,
  // and each run of earlier ones folds behind one line where it happened, so
  // the timeline stays in date order when it is opened.
  function renderEvents(events) {
    if (!events.length) return '<div class="cases-empty" style="min-height:100px">No timeline events recorded.</div>';
    var html = '';
    var earlier = [];
    function fold() {
      if (!earlier.length) return;
      html += '<details class="cases-ai-earlier">' +
        '<summary>' + earlier.length + ' earlier AI check' + (earlier.length === 1 ? '' : 's') + '</summary>' +
        '<div class="cases-ai-earlier-list">' + earlier.map(renderEvent).join('') + '</div>' +
      '</details>';
      earlier = [];
    }
    events.forEach(function(event) {
      if (event.aiCheck === 'earlier') { earlier.push(event); return; }
      fold();
      html += renderEvent(event);
    });
    fold();
    return html;
  }

  function renderEvent(event) {
    var title = eventTitle(event);
    var note = event.note ? '<div class="cases-event-note">' + esc(event.note) + '</div>' : '';
    // A check that found nothing new is one line; the latest one also shows
    // the review it repeated, in full.
    var full = event.aiCheck === 'latest' && event.metadata && event.metadata.unchanged && event.metadata.fullNote
      ? '<div class="cases-event-note cases-ai-full">' + esc(event.metadata.fullNote) + '</div>'
      : '';
    var publicMessage = event.publicMessage ? '<div class="cases-event-public"><strong>Customer-visible update:</strong> ' + esc(event.publicMessage) + '</div>' : '';
    return '<div class="cases-event' + (event.aiCheck ? ' cases-ai-check' : '') + '">' +
      '<div class="cases-event-title">' + esc(title) + '</div>' +
      '<div class="cases-event-meta">' + esc(event.actor && event.actor.name || event.actor && event.actor.type || 'System') + ' &middot; ' + esc(formatDate(event.createdAt)) + '</div>' +
      note +
      full +
      publicMessage +
    '</div>';
  }

  function eventTitle(event) {
    if (event.aiCheck) return event.aiMode === 'advise' ? 'AI recommendation' : 'AI check';
    if (event.type === 'created') return 'Case received';
    if (event.type === 'status_changed') return (event.fromStatusLabel || 'Status') + ' to ' + (event.toStatusLabel || 'Updated');
    if (event.type === 'internal_note') return 'Internal note added';
    if (event.type === 'notification_attempted') return 'Notifications attempted';
    if (event.type === 'public_update') return 'Customer or Easer update recorded';
    return 'Case updated';
  }

  function renderEmptyDetail() {
    var detail = document.getElementById('cases-detail');
    if (detail) detail.innerHTML = '<div class="v2-placeholder">Choose a case to see its record.</div>';
  }

  function renderLoadError(error) {
    var list = document.getElementById('cases-list');
    var detail = document.getElementById('cases-detail');
    var message = error.setupNeeded
      ? 'Operations Cases is ready in code but migration 053 must be applied before this queue can be used.'
      : (error.message || 'Could not load operations cases.');
    if (list) list.innerHTML = '<div class="cases-error">' + esc(message) + '</div>';
    if (detail) detail.innerHTML = '<div class="cases-error">No case data was changed.</div>';
  }

  function updateConfirmationVisibility() {
    var select = document.getElementById('cases-action-select');
    var wrap = document.getElementById('cases-confirm-wrap');
    var checkbox = document.getElementById('cases-confirm-check');
    var waitMessageWrap = document.getElementById('cases-wait-message-wrap');
    var waitMessageLabel = document.getElementById('cases-wait-message-label');
    var waitMessage = document.getElementById('cases-wait-message');
    if (!select || !wrap || !checkbox) return;
    var selected = select.options[select.selectedIndex];
    var required = selected && selected.dataset.confirm === 'true';
    wrap.classList.toggle('visible', required);
    if (!required) checkbox.checked = false;
    var waitAction = selected && ['wait_customer', 'wait_easer'].includes(selected.value);
    if (waitMessageWrap) waitMessageWrap.style.display = waitAction ? '' : 'none';
    if (waitMessage) waitMessage.required = Boolean(waitAction);
    if (waitMessageLabel && waitAction) {
      waitMessageLabel.textContent = selected.value === 'wait_customer' ? 'Message to customer' : 'Message to Easer';
    }
  }

  async function submitUpdate(form) {
    var button = document.getElementById('cases-save-btn');
    var status = document.getElementById('cases-form-status');
    var select = document.getElementById('cases-action-select');
    var note = document.getElementById('cases-action-note');
    var confirmBox = document.getElementById('cases-confirm-check');
    var publicMessage = document.getElementById('cases-wait-message');
    if (!button || !status || !select || !note) return;
    var selected = select.options[select.selectedIndex];
    var confirmationRequired = selected && selected.dataset.confirm === 'true';
    if (confirmationRequired && !confirmBox.checked) {
      status.textContent = 'Check the confirmation before saving this status change.';
      status.style.color = '#991b1b';
      return;
    }

    button.disabled = true;
    button.textContent = 'Saving...';
    status.textContent = 'Saving the case update...';
    status.style.color = '';
    try {
      await request('/api/owner/case-action', {
        method: 'POST',
        body: JSON.stringify({
          caseId: form.dataset.caseId,
          expectedStatus: form.dataset.status,
          action: select.value,
          note: note.value.trim(),
          publicMessage: publicMessage ? publicMessage.value.trim() : '',
          confirmed: confirmationRequired && confirmBox.checked,
        }),
      });
      status.textContent = 'Case update saved.';
      status.style.color = '#047857';
      await load();
    } catch (error) {
      status.textContent = error.message || 'The case could not be updated.';
      status.style.color = '#991b1b';
    } finally {
      button.disabled = false;
      button.textContent = 'Save Update';
    }
  }

  async function submitContactUpdate(form) {
    var button = document.getElementById('cases-contact-btn');
    var status = document.getElementById('cases-contact-status');
    var recipient = document.getElementById('cases-contact-recipient');
    var message = document.getElementById('cases-contact-message');
    if (!button || !status || !recipient || !message) return;
    if (message.value.trim().length < 5) {
      status.textContent = 'Enter the update this person needs.';
      status.style.color = '#991b1b';
      return;
    }
    button.disabled = true;
    button.textContent = 'Sending...';
    status.textContent = 'Sending and recording the update...';
    status.style.color = '';
    try {
      var result = await request('/api/owner/case-action', {
        method: 'POST',
        body: JSON.stringify({
          caseId: form.dataset.caseId,
          expectedStatus: form.dataset.status,
          action: 'send_update',
          recipientType: recipient.value,
          publicMessage: message.value.trim(),
        }),
      });
      status.textContent = result.notification && result.notification.providerAccepted
        ? 'Update accepted for delivery and recorded.'
        : 'Update recorded.';
      status.style.color = '#047857';
      await load();
    } catch (error) {
      status.textContent = error.message || 'The update could not be sent. The case was not changed.';
      status.style.color = '#991b1b';
    } finally {
      button.disabled = false;
      button.textContent = 'Send Update';
    }
  }

  function metaItem(label, value) {
    return metaItemHtml(label, esc(value == null ? '-' : String(value)));
  }

  function metaItemHtml(label, html) {
    return '<div class="cases-meta-item"><dt class="cases-meta-label">' + esc(label) + '</dt><dd class="cases-meta-value">' + html + '</dd></div>';
  }

  function sourceLabel(source) {
    var labels = {
      contact_form: 'Website contact form',
      booking: 'Booking workflow',
      customer_report: 'Customer report',
      customer_review: 'Customer review',
      easer_report: 'Easer report',
      stripe: 'Stripe event',
      owner: 'Owner entry',
      system: 'System event',
    };
    return labels[source] || 'Operational record';
  }


  function displayPhone(value) {
    var digits = String(value || '').replace(/\D/g, '');
    if (digits.length === 11 && digits.charAt(0) === '1') digits = digits.slice(1);
    if (digits.length === 10) return '(' + digits.slice(0, 3) + ') ' + digits.slice(3, 6) + '-' + digits.slice(6);
    return String(value || '').trim();
  }

  function formatDate(value) {
    if (!value) return '-';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toLocaleString('en-US', {
      timeZone: 'America/Chicago',
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit',
    });
  }

  function relativeTime(value) {
    var date = new Date(value);
    var seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
    if (!Number.isFinite(seconds)) return 'Unknown update time';
    if (seconds < 60) return 'Updated just now';
    var minutes = Math.round(seconds / 60);
    if (minutes < 60) return 'Updated ' + minutes + ' min ago';
    var hours = Math.round(minutes / 60);
    if (hours < 24) return 'Updated ' + hours + ' hr ago';
    var days = Math.round(hours / 24);
    return 'Updated ' + days + ' day' + (days === 1 ? '' : 's') + ' ago';
  }

  function valueOf(id) {
    var element = document.getElementById(id);
    return element ? element.value : '';
  }

  function setText(id, value) {
    var element = document.getElementById(id);
    if (element) element.textContent = String(value);
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function attr(value) {
    return esc(value);
  }

  // ── Blocked senders (owner, 2026-12-17) ─────────────────────────────────────
  // "i need to block this email from sending any case or recieving any
  // information". The rule and every choice offered here come from the server
  // (api/_contact-blocks.js via /api/owner/contact-blocks): this file keeps no
  // list of providers and decides nothing about who can be blocked. Inline
  // confirms only; a list that failed to load says so and is never shown empty.
  var BLOCKS_URL = '/api/owner/contact-blocks';

  // The server's reason as one sentence: never a doubled full stop.
  function reasonText(message) {
    var text = String(message || 'unknown reason').trim().replace(/[.\s]+$/, '');
    return text + '.';
  }

  function ownerToast(message, type) {
    if (typeof window._ownerToast === 'function') window._ownerToast(message, type);
  }

  function blockIdleHtml() {
    return '<div class="cases-block-row">'
      + '<button type="button" class="btn c-sm" data-block-sender-open>Block sender</button>'
      + '<span class="cases-block-hint">Stops new cases from this address and every email to it.</span>'
      + '</div>';
  }

  function blockSectionHtml(item, customer) {
    if (!customer.email) return '';
    var notice = state.blockNotice && state.blockNotice.caseId === item.id ? state.blockNotice.text : '';
    return '<div class="cases-detail-section cases-block" id="cases-block-sender" data-case-id="' + attr(item.id) + '" data-email="' + attr(customer.email) + '">'
      + '<div class="cases-section-label">Block sender</div>'
      + '<div id="cases-block-body">' + blockIdleHtml() + '</div>'
      + '<div class="cases-block-status" id="cases-block-status" role="status">' + esc(notice) + '</div>'
      + '</div>';
  }

  function blockSentence(kind, value) {
    return kind === 'domain'
      ? 'No new cases or email from anyone at ' + value + '. Their open contact-form cases close.'
      : 'No new cases or email from ' + value + '. Their open contact-form cases close.';
  }

  // What else the block stops (bookings, Easer accounts), measured by the
  // server before the owner confirms. Empty when the server found nothing.
  function blockImpactText(kind) {
    var impact = state.blockTarget && state.blockTarget.impact;
    if (!impact) return 'Bookings and Easer accounts for this address were not checked.';
    return (impact[kind] || []).join(' ');
  }

  function setBlockStatus(text, isError) {
    var status = document.getElementById('cases-block-status');
    if (!status) return;
    status.textContent = text || '';
    status.setAttribute('role', isError ? 'alert' : 'status');
    status.classList.toggle('is-bad', Boolean(isError));
  }

  async function openBlockSender() {
    var section = document.getElementById('cases-block-sender');
    var body = document.getElementById('cases-block-body');
    if (!section || !body) return;
    var email = section.getAttribute('data-email');
    var caseId = section.getAttribute('data-case-id');
    setBlockStatus('');
    body.innerHTML = '<div class="cases-block-hint">Checking this address...</div>';
    var data;
    try {
      data = await request(BLOCKS_URL + '?target=' + encodeURIComponent(email));
    } catch (error) {
      body.innerHTML = blockIdleHtml();
      setBlockStatus('Could not check this address: ' + reasonText(error.message), true);
      return;
    }
    if (!document.getElementById('cases-block-body') || state.selectedId !== caseId) return;
    var target = data.target || {};
    var options = target.options || {};
    state.blockTarget = { caseId: caseId, email: target.email || email, options: options, impact: target.impact || null };
    if (target.blockedBy) {
      body.innerHTML = '<p class="cases-block-text">Already blocked by the ' + esc(target.blockedBy.kind) + ' block <strong>'
        + esc(target.blockedBy.value) + '</strong>. Unblock it under Blocked senders.</p>'
        + '<div class="cases-form-actions"><button type="button" class="btn c-sm" data-block-cancel>Close</button></div>';
      return;
    }
    if (!options.email) {
      body.innerHTML = '<p class="cases-block-text">' + esc(options.refusal || 'This address cannot be blocked.') + '</p>'
        + '<div class="cases-form-actions"><button type="button" class="btn c-sm" data-block-cancel>Close</button></div>';
      return;
    }
    body.innerHTML = '<p class="cases-block-text" id="cases-block-sentence">' + esc(blockSentence('email', options.email.value)) + '</p>'
      + '<p class="cases-block-text" id="cases-block-impact">' + esc(blockImpactText('email')) + '</p>'
      + '<div class="cases-block-choice" role="radiogroup" aria-label="What to block">'
      + '<label><input type="radio" name="cases-block-kind" value="email" checked> Just this address</label>'
      + (options.domain
        ? '<label><input type="radio" name="cases-block-kind" value="domain"> The whole domain ' + esc(options.domain.value) + '</label>'
        : '')
      + '</div>'
      + (!options.domain && options.domainRefusal ? '<div class="cases-block-hint">Whole-domain block not offered: ' + esc(options.domainRefusal) + '</div>' : '')
      + '<label for="cases-block-reason">Reason (optional)</label>'
      + '<input type="text" id="cases-block-reason" maxlength="500" placeholder="For example: repeated sales pitches">'
      + '<div class="cases-form-actions">'
      + '<button type="button" class="btn btn-red c-sm" data-block-confirm>Block</button>'
      + '<button type="button" class="btn c-sm" data-block-cancel>Cancel</button>'
      + '</div>';
  }

  function chosenBlockTarget() {
    var target = state.blockTarget;
    if (!target || !target.options || !target.options.email) return null;
    var picked = document.querySelector('input[name="cases-block-kind"]:checked');
    var kind = picked && picked.value === 'domain' && target.options.domain ? 'domain' : 'email';
    return { kind: kind, value: target.options[kind].value };
  }

  function blockResultText(value, data) {
    var closed = data.closedCases || [];
    var warnings = data.warnings || [];
    return 'Blocked ' + value + '.'
      + (closed.length ? ' Closed ' + closed.join(', ') + '.' : ' No open contact-form cases to close.')
      + (warnings.length ? ' ' + warnings.join(' ') : '');
  }

  async function confirmBlockSender(button) {
    var chosen = chosenBlockTarget();
    var target = state.blockTarget;
    if (!chosen || !target) return;
    var reasonInput = document.getElementById('cases-block-reason');
    var buttons = document.querySelectorAll('#cases-block-body button');
    Array.prototype.forEach.call(buttons, function(b) { b.disabled = true; });
    if (button) button.textContent = 'Blocking...';
    setBlockStatus('');
    try {
      var data = await request(BLOCKS_URL, {
        method: 'POST',
        body: JSON.stringify({ target: chosen.value, reason: reasonInput ? reasonInput.value : '', caseId: target.caseId }),
      });
      var text = blockResultText((data.block && data.block.value) || chosen.value, data);
      state.blockNotice = { caseId: target.caseId, text: text };
      state.blockTarget = null;
      ownerToast(text, (data.warnings || []).length ? 'info' : 'success');
      if (state.blocks.open) loadBlockedSenders();
      load(target.caseId);
    } catch (error) {
      Array.prototype.forEach.call(buttons, function(b) { b.disabled = false; });
      if (button) button.textContent = 'Block';
      setBlockStatus(error.status
        ? 'Not blocked: ' + reasonText(error.message)
        : 'The block may not have saved (no answer from the server). Open Blocked senders to check.', true);
    }
  }

  function cancelBlockSender() {
    state.blockTarget = null;
    var body = document.getElementById('cases-block-body');
    if (body) body.innerHTML = blockIdleHtml();
    setBlockStatus('');
  }

  // The list of every block, opened from the Cases toolbar.
  function toggleBlockedSenders() {
    if (state.blocks.open) {
      state.blocks.open = false;
      renderBlockedSenders();
      return;
    }
    state.blocks.open = true;
    loadBlockedSenders();
  }

  async function loadBlockedSenders() {
    state.blocks.loading = true;
    state.blocks.error = null;
    renderBlockedSenders();
    try {
      var data = await request(BLOCKS_URL);
      if (!Array.isArray(data.blocks)) throw new Error('The block list answer was not readable');
      state.blocks.rows = data.blocks;
      state.blocks.attemptsKnown = data.attemptsKnown !== false;
    } catch (error) {
      state.blocks.rows = null;
      state.blocks.error = error.message || 'unknown reason';
    } finally {
      state.blocks.loading = false;
      renderBlockedSenders();
    }
  }

  function blockedRowHtml(row) {
    var asking = state.blocks.unblockId === row.id;
    var busy = state.blocks.busyId === row.id;
    var attempts = row.attempts == null ? 'unknown' : String(row.attempts);
    var action = asking
      ? '<div class="cases-blocks-confirm">Unblock ' + esc(row.value) + '? Their forms open cases and email reaches them again.'
        + ' <button type="button" class="btn btn-teal c-sm" data-unblock-confirm="' + attr(row.id) + '"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Unblocking...' : 'Unblock') + '</button>'
        + ' <button type="button" class="btn c-sm" data-unblock-cancel' + (busy ? ' disabled' : '') + '>Cancel</button></div>'
      : '<button type="button" class="btn c-sm" data-unblock-ask="' + attr(row.id) + '">Unblock</button>';
    return '<tr>'
      + '<td><span class="c-pill ' + (row.kind === 'domain' ? 'c-pill--warn' : 'c-pill--bad') + '">' + (row.kind === 'domain' ? 'Domain' : 'Address') + '</span> '
      + '<strong>' + esc(row.value) + '</strong>' + (row.sourceCaseRef ? '<div class="cases-blocks-dim">From ' + esc(row.sourceCaseRef) + '</div>' : '') + '</td>'
      + '<td>' + (row.reason ? esc(row.reason) : '<span class="cases-blocks-dim">No reason given</span>') + '</td>'
      + '<td>' + esc(row.createdAt ? formatDate(row.createdAt) : 'Unknown') + '</td>'
      + '<td>' + esc(attempts) + '</td>'
      + '<td>' + esc(row.lastAttemptAt ? formatDate(row.lastAttemptAt) : (row.attempts == null ? 'unknown' : 'None')) + '</td>'
      + '<td class="cases-blocks-action">' + action + '</td>'
      + '</tr>';
  }

  function addBlockHtml() {
    var adding = state.blocks.adding;
    if (adding && adding.confirm) {
      return '<div class="cases-blocks-add">'
        + '<span class="cases-blocks-confirm">Block ' + esc(adding.target) + '? No new cases or email from it. Its open contact-form cases close.</span>'
        + ' <button type="button" class="btn btn-red c-sm" data-blocks-add-confirm' + (adding.busy ? ' disabled' : '') + '>' + (adding.busy ? 'Blocking...' : 'Block') + '</button>'
        + ' <button type="button" class="btn c-sm" data-blocks-add-cancel' + (adding.busy ? ' disabled' : '') + '>Cancel</button>'
        + '</div>';
    }
    return '<form class="cases-blocks-add" id="cases-blocks-add-form">'
      + '<label for="cases-blocks-target" class="sr-only">Email address or domain</label>'
      + '<input type="text" id="cases-blocks-target" maxlength="254" placeholder="Email address or domain" value="' + attr(adding ? adding.target : '') + '">'
      + '<label for="cases-blocks-reason" class="sr-only">Reason (optional)</label>'
      + '<input type="text" id="cases-blocks-reason" maxlength="500" placeholder="Reason (optional)" value="' + attr(adding ? adding.reason : '') + '">'
      + '<button type="submit" class="btn c-sm">Block an address or domain</button>'
      + '</form>';
  }

  function renderBlockedSenders() {
    var host = document.getElementById('cases-blocked-senders');
    if (!host) return;
    var blocks = state.blocks;
    if (!blocks.open) { host.innerHTML = ''; return; }
    var rows = blocks.rows;
    var head = '<div class="cases-blocks-head"><span>Blocked senders' + (rows ? ' (' + rows.length + ')' : '') + '</span>'
      + '<button type="button" class="btn c-sm" data-blocks-close>Close</button></div>';
    var notice = blocks.notice
      ? '<div class="cases-blocks-notice' + (blocks.notice.error ? ' is-bad' : '') + '" role="' + (blocks.notice.error ? 'alert' : 'status') + '">' + esc(blocks.notice.text) + '</div>'
      : '';
    var body;
    if (blocks.loading && !rows) {
      body = '<div class="cases-blocks-dim" role="status">Loading the block list...</div>';
    } else if (blocks.error) {
      body = '<div class="cases-blocks-notice is-bad" role="alert">The block list could not be read: ' + esc(reasonText(blocks.error)) + ' '
        + '<button type="button" class="btn c-sm" data-blocks-retry>Retry</button></div>';
    } else if (!rows || !rows.length) {
      body = '<div class="cases-blocks-dim">No blocked senders.</div>';
    } else {
      body = '<table class="cases-blocks-table"><thead><tr><th>Blocked</th><th>Reason</th><th>Blocked on</th><th>Attempts</th><th>Last attempt</th><th></th></tr></thead><tbody>'
        + rows.map(blockedRowHtml).join('') + '</tbody></table>'
        + (blocks.attemptsKnown ? '' : '<div class="cases-blocks-dim">Attempt counts could not be read just now.</div>');
    }
    host.innerHTML = '<div class="cases-blocks-box">' + head + notice + (blocks.error ? '' : addBlockHtml()) + body + '</div>';
  }

  async function unblockSender(id) {
    state.blocks.busyId = id;
    renderBlockedSenders();
    try {
      var data = await request(BLOCKS_URL, { method: 'DELETE', body: JSON.stringify({ id: id }) });
      var value = data.removed && data.removed.value || 'the sender';
      state.blocks.notice = { text: 'Unblocked ' + value + '.' };
      ownerToast('Unblocked ' + value + '.', 'success');
      state.blocks.unblockId = null;
      state.blocks.busyId = null;
      loadBlockedSenders();
    } catch (error) {
      state.blocks.busyId = null;
      state.blocks.notice = { error: true, text: error.status
        ? 'Not unblocked: ' + reasonText(error.message)
        : 'The unblock may not have saved (no answer from the server). Refresh the list to check.' };
      renderBlockedSenders();
    }
  }

  async function addBlockFromList() {
    var adding = state.blocks.adding;
    if (!adding) return;
    adding.busy = true;
    renderBlockedSenders();
    try {
      var data = await request(BLOCKS_URL, { method: 'POST', body: JSON.stringify({ target: adding.target, reason: adding.reason }) });
      var text = blockResultText((data.block && data.block.value) || adding.target, data);
      state.blocks.adding = null;
      state.blocks.notice = { text: text };
      ownerToast(text, (data.warnings || []).length ? 'info' : 'success');
      loadBlockedSenders();
      load();
    } catch (error) {
      adding.busy = false;
      adding.confirm = false;
      state.blocks.notice = { error: true, text: error.status
        ? 'Not blocked: ' + reasonText(error.message)
        : 'The block may not have saved (no answer from the server). Refresh the list to check.' };
      renderBlockedSenders();
    }
  }

  function handleBlockClick(event) {
    var el;
    if (event.target.closest('[data-block-sender-open]')) { openBlockSender(); return true; }
    if (event.target.closest('[data-block-cancel]')) { cancelBlockSender(); return true; }
    if ((el = event.target.closest('[data-block-confirm]'))) { confirmBlockSender(el); return true; }
    if (event.target.closest('[data-blocks-close]')) { state.blocks.open = false; renderBlockedSenders(); return true; }
    if (event.target.closest('[data-blocks-retry]')) { loadBlockedSenders(); return true; }
    if ((el = event.target.closest('[data-unblock-ask]'))) { state.blocks.unblockId = el.getAttribute('data-unblock-ask'); state.blocks.notice = null; renderBlockedSenders(); return true; }
    if (event.target.closest('[data-unblock-cancel]')) { state.blocks.unblockId = null; renderBlockedSenders(); return true; }
    if ((el = event.target.closest('[data-unblock-confirm]'))) { unblockSender(el.getAttribute('data-unblock-confirm')); return true; }
    if (event.target.closest('[data-blocks-add-confirm]')) { addBlockFromList(); return true; }
    if (event.target.closest('[data-blocks-add-cancel]')) { if (state.blocks.adding) state.blocks.adding.confirm = false; renderBlockedSenders(); return true; }
    return false;
  }

  function handleBlockSubmit(form) {
    if (form.id !== 'cases-blocks-add-form') return false;
    var target = valueOf('cases-blocks-target').trim();
    var reason = valueOf('cases-blocks-reason').trim();
    if (!target) {
      state.blocks.notice = { error: true, text: 'Enter an email address or a domain.' };
      renderBlockedSenders();
      return true;
    }
    state.blocks.adding = { target: target, reason: reason, confirm: true, busy: false };
    state.blocks.notice = null;
    renderBlockedSenders();
    return true;
  }

  document.addEventListener('click', function(event) {
    if (handleBlockClick(event)) return;
    var callButton = event.target.closest('[data-call-case]');
    if (callButton) {
      if (typeof window.callViaBusinessLine === 'function') window.callViaBusinessLine('case', callButton.dataset.callCase, callButton);
      return;
    }
    var bookingButton = event.target.closest('[data-open-case-booking]');
    if (bookingButton) {
      if (typeof window.openOwnerBookingRecord === 'function') {
        window.openOwnerBookingRecord(bookingButton.dataset.openCaseBooking, bookingButton.dataset.bookingTab || null);
      }
      return;
    }
    var caseTab = event.target.closest('[data-case-tab]');
    if (caseTab) {
      var pane = caseTab.getAttribute('data-case-tab');
      Array.prototype.forEach.call(document.querySelectorAll('[data-case-tab]'), function(t) { t.classList.toggle('active', t === caseTab); });
      Array.prototype.forEach.call(document.querySelectorAll('[data-case-pane]'), function(p) { p.hidden = p.getAttribute('data-case-pane') !== pane; });
      Array.prototype.forEach.call(document.querySelectorAll('[data-case-foot]'), function(p) { p.hidden = p.getAttribute('data-case-foot') !== pane; });
      return;
    }
    var viewButton = event.target.closest('[data-case-view]');
    if (viewButton) {
      // A card opens its view unfiltered; a tab keeps the type and priority filters.
      openCaseView(viewButton.getAttribute('data-case-view'), viewButton.classList.contains('kpi'));
      return;
    }
    var testToggle = event.target.closest('[data-cases-test-toggle]');
    if (testToggle) {
      state.includeTest = testToggle.dataset.casesTestToggle === 'show';
      load();
      return;
    }
    var row = event.target.closest('[data-case-id]');
    if (row && row.classList.contains('cases-list-item')) select(row.dataset.caseId);
  });

  document.addEventListener('change', function(event) {
    if (event.target.name === 'cases-block-kind') {
      var chosen = chosenBlockTarget();
      var sentence = document.getElementById('cases-block-sentence');
      if (chosen && sentence) sentence.textContent = blockSentence(chosen.kind, chosen.value);
      var impactLine = document.getElementById('cases-block-impact');
      if (chosen && impactLine) impactLine.textContent = blockImpactText(chosen.kind);
      return;
    }
    if (event.target.id === 'cases-action-select') updateConfirmationVisibility();
    if (event.target.id === 'cases-status-filter' && event.target.value !== 'all') state.view = 'all';
    if (['cases-status-filter', 'cases-type-filter', 'cases-severity-filter'].includes(event.target.id)) load();
  });

  document.addEventListener('submit', function(event) {
    if (event.target.id === 'cases-blocks-add-form') {
      event.preventDefault();
      handleBlockSubmit(event.target);
      return;
    }
    if (event.target.id === 'cases-update-form') {
      event.preventDefault();
      submitUpdate(event.target);
    } else if (event.target.id === 'cases-contact-form') {
      event.preventDefault();
      submitContactUpdate(event.target);
    }
  });

  window.OwnerCases = {
    load: load,
    loadBadge: loadBadge,
    refresh: load,
    select: select,
    open: load,
    findTestCases: findTestCases,
    toggleBlockedSenders: toggleBlockedSenders,
  };
})();
