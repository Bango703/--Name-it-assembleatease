// The quote agent on the owner dashboard (design 2026-12-19 section 6; PR 2).
//
// Three places draw what api/owner/quote-agent.js returns, and nothing else:
//   Proposal card   GET ?leadKey=<source>:<id>. Every draft for one request,
//                   newest first. The price on it is the SERVER's price for the
//                   draft today (api/_quote-agent.js previewProposal through
//                   priceQuoteDraft); this file never adds, taxes or rounds a
//                   number. Shown in a window from the Leads board, inside a
//                   case, and inside the owner's quote window.
//   Risk panel      the request's current risk check, from the same GET.
//   Agent panel     GET ?view=agent. On, off or paused, web research, today's
//                   AI spend against the cap, the last run, the drafts by status.
//                   Every number sits beside the rows it counts, as the server
//                   sent them.
//
// Actions (POST /api/owner/quote-agent), none of which sends anything to a
// customer or an Easer:
//   Dismiss         with a reason, and the draft's updatedAt so a stale card
//                   changes nothing.
//   Re-run          a fresh draft on the agent's next run.
//   Pause / Resume  the instant switch.
// "Use this price" only fills the owner's existing quote window with the
// server's total and lines (window.openQuoteModal); the owner sends from there,
// through today's flow. "Use this reply" only fills the case's update box.
// Sending a draft in one tap is PR 3.
//
// After every action the card and Live Ops are read again; nothing is relabelled
// from hope (Article 16). A refusal shows the server's reason.
(function () {
  'use strict';

  var PATH = '/api/owner/quote-agent';
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var LEAD_KEY_RE = /^(booking|case|market_request):([0-9a-f-]{36})$/i;
  var PANEL_REFRESH_MS = 60 * 1000;
  var mounts = [];
  var panel = { el: null, data: null, error: null, busy: false, open: false, loadedAt: 0, loading: null, notice: null };

  // ── Small helpers ─────────────────────────────────────────────────────────

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // Display only: the server's cents, written as dollars. Never arithmetic.
  function money(cents) {
    var n = Number(cents);
    if (!Number.isFinite(n)) return '';
    return (n < 0 ? '-$' : '$') + (Math.abs(n) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function pill(kind, text, attrs) {
    return '<span class="c-pill c-pill--' + kind + '"' + (attrs || '') + '>' + esc(text) + '</span>';
  }
  function toast(message, type) {
    if (typeof window._ownerToast === 'function') window._ownerToast(message, type);
    else if (typeof window.toast === 'function') window.toast(message, type);
  }
  function headers() {
    return Object.assign({ 'Content-Type': 'application/json' },
      typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {});
  }
  function safeUrl(url) {
    var s = String(url || '');
    return /^https?:\/\/[^\s"'<>]+$/i.test(s) ? s : '';
  }
  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }
  function link(url, text) {
    var href = safeUrl(url);
    if (!href) return esc(text || url || '');
    return '<a class="qa-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(text || hostOf(href) || href) + '</a>';
  }
  function minutesLabel(m) {
    var n = Number(m);
    if (!Number.isFinite(n) || n <= 0) return '';
    var h = Math.floor(n / 60);
    var rest = n % 60;
    return (h ? h + ' h' : '') + (h && rest ? ' ' : '') + (rest ? rest + ' min' : '');
  }
  function leadParts(leadKey) {
    var m = LEAD_KEY_RE.exec(String(leadKey || ''));
    return m ? { kind: m[1].toLowerCase(), id: m[2] } : null;
  }

  async function getJson(query) {
    var response;
    try {
      response = await fetch(PATH + query, { headers: headers(), cache: 'no-store' });
    } catch (e) {
      throw Object.assign(new Error('Could not reach the server. Refresh to try again.'), { code: 'NETWORK' });
    }
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok || data.error) {
      throw Object.assign(new Error(data.error || 'The server did not answer. Refresh to try again.'), { code: data.code || null });
    }
    return data;
  }

  async function post(payload) {
    var response;
    try {
      response = await fetch(PATH, { method: 'POST', headers: headers(), body: JSON.stringify(payload) });
    } catch (e) {
      throw new Error('Could not reach the server. Refresh to see where this stands.');
    }
    var data = await response.json().catch(function () { return {}; });
    // The server's own reason when it gave one; otherwise the outcome is unknown.
    if (!response.ok || data.error) throw new Error(data.error || 'The server did not confirm this. Refresh to see where this stands.');
    return data;
  }

  async function refreshLiveOps() {
    if (typeof window.loadLiveOps === 'function') {
      try { await window.loadLiveOps(); } catch (e) { /* Live Ops shows its own failure */ }
    }
  }

  // ── The proposal card ─────────────────────────────────────────────────────

  var CONFIDENCE_KIND = { high: 'ok', medium: 'warn', low: 'bad' };
  var STATUS_KIND = { drafted: 'brand', pending: 'info', failed: 'warn', dismissed: 'info', superseded: 'info', sent: 'ok', edited_sent: 'ok', auto_sent: 'ok' };

  function section(title, body, attrs) {
    if (!body) return '';
    return '<section class="qa-section"' + (attrs || '') + '><h4 class="qa-section-title">' + esc(title) + '</h4>' + body + '</section>';
  }
  function list(items, attrs) {
    var rows = (items || []).filter(function (x) { return x != null && String(x).trim() !== ''; });
    if (!rows.length) return '';
    return '<ul class="qa-list"' + (attrs || '') + '>' + rows.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>';
  }
  function note(kind, text, attrs) {
    if (!text) return '';
    return '<div class="qa-note qa-note--' + kind + '" role="status"' + (attrs || '') + '>' + esc(text) + '</div>';
  }

  // The server's price for the draft today, line by line, as it sent them.
  function priceTable(now) {
    var rows = [];
    (now.lines || []).forEach(function (l) {
      rows.push(['<span class="qa-qty">' + esc(l.qty) + ' &times;</span> ' + esc(l.item) + (l.addOn ? ' <span class="qa-tag">Add-on</span>' : '')
        + '<span class="qa-sub">' + esc(l.service) + '</span>', money(l.lineTotalCents)]);
    });
    if (now.labor) {
      rows.push(['Labor: ' + esc(now.labor.hours) + ' h, crew of ' + esc(now.labor.crew) + ' at ' + esc(money(now.labor.rateCents)) + ' per person-hour'
        + '<span class="qa-sub">Customer price for the labor</span>', money(now.labor.subtotalCents)]);
    }
    if (now.serviceCallFeeCents) rows.push(['Service-call fee', money(now.serviceCallFeeCents)]);
    if (now.multiServiceDiscountCents) rows.push(['Multi-service discount', '-' + money(now.multiServiceDiscountCents)]);
    if (now.promoDiscountCents) rows.push(['First-booking discount' + (now.promoCode ? ' (' + esc(now.promoCode) + ')' : ''), '-' + money(now.promoDiscountCents)]);
    return '<table class="qa-price"><tbody>'
      + rows.map(function (r) { return '<tr><td>' + r[0] + '</td><td class="qa-num">' + r[1] + '</td></tr>'; }).join('')
      + '<tr class="qa-price-sub"><td>Subtotal</td><td class="qa-num" data-qa-subtotal>' + money(now.subtotalCents) + '</td></tr>'
      + '<tr class="qa-price-sub"><td>Sales tax</td><td class="qa-num" data-qa-tax>' + money(now.taxCents) + '</td></tr>'
      + '<tr class="qa-price-total"><td>Customer total</td><td class="qa-num" data-qa-total>' + esc(now.total || money(now.totalCents)) + '</td></tr>'
      + '</tbody></table>';
  }

  function moneyFacts(now) {
    var easer = 'Easer pay ' + money(now.easerDueCents) + (now.perPersonHourCents != null ? ' (' + money(now.perPersonHourCents) + ' per person-hour)' : '');
    var keep = 'We keep ' + money(now.contributionCents) + ' after the card fee (platform fee ' + money(now.platformFeeCents) + ', card fee about ' + money(now.estCardFeeCents) + ')';
    return '<ul class="qa-facts">'
      + '<li data-qa-easer-pay>' + esc(easer) + '</li>'
      + '<li>' + esc(keep) + '</li>'
      + (now.marketLabel ? '<li>Market: ' + esc(now.marketLabel) + '</li>' : '')
      + '</ul>';
  }

  function storedFacts(stored) {
    return '<table class="qa-price"><tbody>'
      + '<tr class="qa-price-sub"><td>Subtotal</td><td class="qa-num">' + money(stored.subtotalCents) + '</td></tr>'
      + '<tr class="qa-price-sub"><td>Sales tax</td><td class="qa-num">' + money(stored.taxCents) + '</td></tr>'
      + '<tr class="qa-price-total"><td>Total when drafted</td><td class="qa-num">' + esc(stored.total) + '</td></tr>'
      + '</tbody></table>';
  }

  function crewLine(p) {
    var bits = [];
    if (p.crewSize) bits.push(p.crewSize === 1 ? '1 person' : p.crewSize + ' people');
    var low = minutesLabel(p.onsiteMinutes && p.onsiteMinutes.low);
    var high = minutesLabel(p.onsiteMinutes && p.onsiteMinutes.high);
    if (low && high && low !== high) bits.push(low + ' to ' + high + ' on site');
    else if (high || low) bits.push((high || low) + ' on site');
    return bits.join(', ');
  }

  function factsList(facts) {
    if (!facts || !facts.length) return '';
    return '<ul class="qa-list">' + facts.map(function (f) {
      var value = [f.value, f.unit].filter(Boolean).join(' ');
      return '<li>' + esc(f.fact) + (value ? ': <strong>' + esc(value) + '</strong>' : '')
        + (f.estimate ? ' <span class="qa-tag">Estimate</span>' : '')
        + ((f.urls || []).length ? '<span class="qa-sub">' + f.urls.map(function (u) { return link(u); }).join(', ') + '</span>' : '')
        + '</li>';
    }).join('') + '</ul>';
  }

  function anchorsList(anchors) {
    if (!anchors || !anchors.length) return '';
    return '<ul class="qa-list" data-qa-anchors>' + anchors.map(function (a) {
      return '<li>' + esc(a.label || 'Market price') + (a.amount_text ? ': <strong>' + esc(a.amount_text) + '</strong>' : '')
        + (a.comparable ? '' : ' <span class="qa-tag">Not comparable</span>')
        + '<span class="qa-sub">' + [a.scope ? esc(a.scope) : '', a.checkLabel ? esc(a.checkLabel) : '', link(a.url)].filter(Boolean).join(' &middot; ') + '</span>'
        + '</li>';
    }).join('') + '</ul>';
  }

  function sourcesList(sources) {
    if (!sources || !sources.length) return '';
    return '<ul class="qa-list" data-qa-sources>' + sources.map(function (s) {
      return '<li>' + link(s.url, s.title || hostOf(s.url)) + '<span class="qa-sub">' + esc(hostOf(s.url)) + ' &middot; ' + (s.via === 'fetch' ? 'Page opened' : 'Search result') + '</span></li>';
    }).join('') + '</ul>';
  }

  function riskPanel(risk, riskNote) {
    if (riskNote) return section('Risk check', note('warn', riskNote), ' data-qa-risk');
    if (!risk) return section('Risk check', '<p class="qa-muted">No risk check on record for this request.</p>', ' data-qa-risk');
    var kind = { normal: 'ok', review: 'warn', hold: 'bad', block: 'bad' }[risk.level] || 'info';
    var body = '<div class="qa-row">' + pill(kind, risk.levelLabel) + '<span class="qa-muted">Score ' + esc(risk.score) + '</span>'
      + (risk.ownerVerdict === 'legit' ? '<span class="qa-tag">You marked this a real customer</span>' : '')
      + (risk.ownerVerdict === 'spam' || risk.ownerVerdict === 'scam' ? '<span class="qa-tag">You marked it ' + esc(risk.ownerVerdict) + '</span>' : '')
      + '</div>';
    if ((risk.signals || []).length) {
      body += '<ul class="qa-list">' + risk.signals.map(function (s) {
        return '<li>' + esc(s.label) + (s.evidence ? '<span class="qa-sub">' + esc(s.evidence) + '</span>' : '') + '</li>';
      }).join('') + '</ul>';
    } else {
      body += '<p class="qa-muted">The intake check found nothing to flag.</p>';
    }
    if (risk.aiView) {
      body += '<div class="qa-ai-view"><strong>AI check:</strong> ' + esc(risk.aiView.label || 'Reviewed')
        + (risk.aiView.summary ? '. ' + esc(risk.aiView.summary) : '')
        + list(risk.aiView.reasons) + '</div>';
    }
    return section('Risk check', body, ' data-qa-risk');
  }

  function useButton(p, m, busy) {
    var use = p.use || {};
    if (!use.kind) return '';
    var disabled = busy || !use.ok ? ' disabled' : '';
    if (use.kind === 'price') {
      var label = use.ok ? 'Use this price, ' + money(use.totalCents) : 'Use this price';
      return '<button type="button" class="btn btn-teal c-sm" data-qa-use-price="' + esc(p.id) + '"' + disabled + '>' + esc(label) + '</button>';
    }
    if (m.context === 'case') {
      return '<button type="button" class="btn btn-teal c-sm" data-qa-use-reply="' + esc(p.id) + '"' + disabled + '>Use this reply</button>';
    }
    // On the Leads board a reply is sent from its case.
    var parts = leadParts(m.leadKey);
    return parts && parts.kind === 'case'
      ? '<button type="button" class="btn btn-teal c-sm" data-qa-open-case="' + esc(parts.id) + '">Open case to reply</button>'
      : '';
  }

  function actionsHtml(p, m, isOpen) {
    var busy = m.busy;
    var out = [];
    if (isOpen) out.push(useButton(p, m, busy));
    // The server says when a re-run would race a run already working on it.
    if (busy === 'rerun') out.push('<button type="button" class="btn c-sm" disabled aria-busy="true">Re-running...</button>');
    else if (!p.rerun || p.rerun.ok !== false) out.push('<button type="button" class="btn c-sm" data-qa-rerun' + (busy ? ' disabled' : '') + '>Re-run</button>');
    if (isOpen && ['drafted', 'failed', 'pending'].indexOf(p.status) !== -1 && !m.dismissOpen) {
      out.push('<button type="button" class="btn c-sm" data-qa-dismiss-open="' + esc(p.id) + '"' + (busy ? ' disabled' : '') + '>Dismiss</button>');
    }
    var html = '<div class="qa-actions">' + out.filter(Boolean).join('') + '</div>';
    if (isOpen && p.use && p.use.kind && !p.use.ok && p.use.reason) html += '<div class="qa-muted" data-qa-use-reason>' + esc(p.use.reason) + '</div>';
    if (m.dismissOpen === p.id) {
      html += '<form class="qa-dismiss" data-qa-dismiss-form="' + esc(p.id) + '">'
        + '<label for="qa-dismiss-reason-' + esc(p.id) + '">Why are you dismissing it?</label>'
        + '<textarea id="qa-dismiss-reason-' + esc(p.id) + '" maxlength="300" rows="2" placeholder="For example: wrong item, or I priced it myself"></textarea>'
        + (m.dismissError ? '<div class="qa-error" role="alert">' + esc(m.dismissError) + '</div>' : '')
        + '<div class="qa-actions">'
        + (busy === 'dismiss'
          ? '<button type="submit" class="btn c-sm" disabled aria-busy="true">Dismissing...</button>'
          : '<button type="submit" class="btn c-sm qa-btn-bad"' + (busy ? ' disabled' : '') + '>Dismiss draft</button>')
        + '<button type="button" class="btn c-sm" data-qa-dismiss-cancel' + (busy ? ' disabled' : '') + '>Keep it</button>'
        + '</div></form>';
    }
    if (busy) html += '<div class="qa-muted">Waiting for the server. The card refreshes when it answers.</div>';
    return html;
  }

  function mainProposal(p, data, m) {
    var isOpen = ['drafted', 'pending', 'failed'].indexOf(p.status) !== -1;
    var head = '<div class="qa-head">'
      + pill(STATUS_KIND[p.status] || 'info', p.statusLabel, ' data-qa-status="' + esc(p.status) + '"')
      + (p.outcomeLabel ? '<span class="qa-outcome">' + esc(p.outcomeLabel) + '</span>' : '')
      + (p.confidence ? pill(CONFIDENCE_KIND[p.confidence] || 'info', 'Confidence ' + p.confidence, ' data-qa-confidence') : '')
      + (p.updatedLabel ? '<span class="qa-when">' + esc(p.status === 'drafted' ? 'Drafted ' : 'Updated ') + esc(p.updatedLabel) + '</span>' : '')
      + '</div>';

    var notes = '';
    if (p.status === 'failed') {
      notes += '<div class="qa-problem" role="status" data-qa-failure>' + esc(p.error) + '</div>' + (p.retryLine ? '<div class="qa-muted">' + esc(p.retryLine) + '</div>' : '');
    }
    if (p.status === 'pending') notes += '<div class="qa-muted">The agent is working on it.' + (p.attempts > 1 ? ' Try ' + esc(p.attempts) + ' of 3.' : '') + '</div>';
    if (p.status === 'dismissed') notes += '<div class="qa-muted">Dismissed' + (p.dismissReason ? ': ' + esc(p.dismissReason) : '.') + '</div>';
    if (p.status === 'superseded') notes += '<div class="qa-muted">A newer draft replaced this one.</div>';
    if (p.fallbackModel) notes += note('warn', 'Written by the fallback model (' + (p.model || 'unknown') + '). Read it closely before using it.', ' data-qa-fallback');
    if (p.priceChanged && p.stored && p.now) notes += note('warn', 'The draft said ' + p.stored.total + '. Today\'s price is ' + p.now.total + '.', ' data-qa-price-changed');
    if (p.catalogChanged) notes += note('warn', 'The catalog changed after this draft. The price below is today\'s.');
    if (p.previewProblem) notes += note('bad', p.previewProblem);
    if (data.previewNote && p.status !== 'dismissed') notes += note('warn', data.previewNote);
    if (p.promoUnknown) notes += note('warn', 'The first-booking discount could not be checked, so it is left out.');

    var price = '';
    var priceDetail = '';
    var checks = p.now && (p.now.checks || []).length
      ? '<div class="qa-checks" data-qa-checks><strong>Check before using it</strong>' + list(p.now.checks) + '</div>'
      : '';
    if (p.now && m.context === 'quote') {
      // The quote window already lists the lines it is filled with: one line
      // here, the breakdown under "Details".
      price = '<div class="qa-compact"><span>Today\'s price</span><strong data-qa-total>' + esc(p.now.total || money(p.now.totalCents)) + '</strong>'
        + '<span class="qa-muted">Easer pay ' + money(p.now.easerDueCents) + ', we keep ' + money(p.now.contributionCents) + ' after the card fee</span></div>' + checks;
      priceDetail = section('Price', priceTable(p.now) + moneyFacts(p.now));
    } else if (p.now) {
      price = '<div class="qa-money">' + priceTable(p.now) + moneyFacts(p.now) + '</div>' + checks;
    } else if (p.stored && isOpen) {
      price = '<div class="qa-money">' + storedFacts(p.stored) + '</div>';
    }

    var crew = crewLine(p);
    var message = '';
    if (p.message) message = '<div class="qa-message" data-qa-message>' + esc(p.message) + '</div>';
    else if ((p.messageProblems || []).length) message = '<p class="qa-muted">The message needs your words:</p>' + list(p.messageProblems);
    var details = priceDetail
      + section('What is included', list(p.scopeIncluded))
      + section('Crew and time', crew ? '<p class="qa-text">' + esc(crew) + '</p>' : '')
      + section('Questions for the customer', list(p.questions), ' data-qa-questions')
      + section('The price changes if', list(p.priceChangesIf))
      + section('Notes for the Easer', list(p.easerNotes))
      + section('Draft message', message)
      + section('Confidence', (p.confidence ? '<p class="qa-text">' + esc(p.confidence.charAt(0).toUpperCase() + p.confidence.slice(1)) + '.</p>' : '') + list(p.confidenceReasons), ' data-qa-confidence-reasons')
      + section('Product facts', factsList(p.productFacts))
      + section('Market prices', anchorsList(p.marketAnchors))
      + section('Sources', sourcesList(p.sources))
      + section('Why it would not send on its own', list(p.autosendBlockers))
      + (m.context !== 'quote' ? riskPanel(data.risk, data.riskNote) : '')
      + section('This run', '<p class="qa-text" data-qa-run-cost>' + esc('AI cost ' + (p.runCost || 'not recorded') + (p.model ? ', ' + p.model : '') + (p.attempts ? ', try ' + p.attempts : '') + '.') + '</p>');

    var body = m.context === 'quote'
      ? '<details class="qa-more"><summary>Details: price, scope, questions and sources</summary><div class="qa-grid">' + details + '</div></details>'
      : '<div class="qa-grid">' + details + '</div>';

    return '<article class="qa-proposal" data-qa-proposal="' + esc(p.id) + '" data-qa-proposal-status="' + esc(p.status) + '">'
      + head + notes + price
      + (m.error ? '<div class="qa-error" role="alert" data-qa-action-error>' + esc(m.error) + '</div>' : '')
      + actionsHtml(p, m, isOpen)
      + body
      + '</article>';
  }

  function historyHtml(rest) {
    if (!rest.length) return '';
    return '<details class="qa-history"><summary>Earlier drafts (' + rest.length + ')</summary><ul class="qa-list">'
      + rest.map(function (p) {
        return '<li><strong>' + esc(p.statusLabel) + '</strong>'
          + (p.outcomeLabel ? ', ' + esc(p.outcomeLabel) : '')
          + (p.stored ? ', ' + esc(p.stored.total) : '')
          + (p.updatedLabel ? '<span class="qa-sub">' + esc(p.updatedLabel) + (p.dismissReason ? ' &middot; ' + esc(p.dismissReason) : '') + (p.error ? ' &middot; ' + esc(p.error) : '') + '</span>' : '')
          + '</li>';
      }).join('') + '</ul></details>';
  }

  function agentLine(agent) {
    if (!agent) return '';
    if (!agent.enabled) return note('info', 'The quote agent is off, so it drafts nothing new. Turn on QUOTE_AGENT_ENABLED in Vercel to start it.');
    if (!agent.pauseKnown) return note('warn', 'The pause switch could not be read, so the agent does not run.');
    if (agent.paused) return note('warn', 'The quote agent is paused. Resume it on Live Ops to get new drafts.');
    return '';
  }

  function cardHtml(m) {
    if (m.loading && !m.data) return '<div class="qa-card"><p class="qa-muted">Loading the agent\'s draft...</p></div>';
    if (m.loadError) {
      return '<div class="qa-card"><div class="qa-error" role="alert" data-qa-load-error>' + esc(m.loadError) + '</div>'
        + '<div class="qa-actions"><button type="button" class="btn c-sm" data-qa-reload>Try again</button></div></div>';
    }
    var data = m.data || {};
    var proposals = data.proposals || [];
    var title = m.context === 'quote' ? 'Agent draft' : 'Quote agent';
    if (!proposals.length) {
      return '<div class="qa-card qa-card--empty"><div class="qa-card-title">' + esc(title) + '</div>'
        + '<p class="qa-muted" data-qa-empty>The agent has no draft for this request.</p>'
        + agentLine(data.agent)
        + (m.error ? '<div class="qa-error" role="alert" data-qa-action-error>' + esc(m.error) + '</div>' : '')
        + '<div class="qa-actions">' + (m.busy === 'rerun'
          ? '<button type="button" class="btn c-sm" disabled aria-busy="true">Re-running...</button>'
          : '<button type="button" class="btn c-sm" data-qa-rerun' + (m.busy ? ' disabled' : '') + '>Ask for a draft</button>') + '</div>'
        + (m.context !== 'quote' ? riskPanel(data.risk, data.riskNote) : '')
        + '</div>';
    }
    // The Leads board window has its own heading.
    return '<div class="qa-card">' + (m.context === 'board' ? '' : '<div class="qa-card-title">' + esc(title) + '</div>')
      + agentLine(data.agent)
      + mainProposal(proposals[0], data, m)
      + historyHtml(proposals.slice(1))
      + (m.context === 'quote' ? '' : '<p class="qa-foot">Prepared by the quote agent. Nothing is sent to the customer until you send it yourself.</p>')
      + '</div>';
  }

  function render(m) {
    if (!m.el || !m.el.isConnected) return;
    var empty = !m.loading && !m.loadError && m.data && !(m.data.proposals || []).length;
    // In a case or the quote window the card appears only when there is a draft
    // (or a failure reading it); on the Leads board it always explains itself.
    if (m.context !== 'board' && (empty || m.quiet)) { m.el.hidden = true; m.el.innerHTML = ''; return; }
    m.el.hidden = false;
    m.el.innerHTML = cardHtml(m);
  }

  async function load(m) {
    var token = ++m.token;
    m.loading = true;
    render(m);
    try {
      var data = await getJson('?leadKey=' + encodeURIComponent(m.leadKey));
      if (token !== m.token) return;
      m.data = data;
      m.loadError = null;
      m.quiet = false;
    } catch (error) {
      if (token !== m.token) return;
      m.data = null;
      // Before migration 145 a case or quote window shows nothing; the board says so.
      m.quiet = error.code === 'MIGRATION_145_MISSING' && m.context !== 'board';
      m.loadError = error.message;
    }
    m.loading = false;
    render(m);
  }

  function findMount(el) {
    for (var i = 0; i < mounts.length; i += 1) if (mounts[i].el === el) return mounts[i];
    return null;
  }

  function proposalOf(m, id) {
    var list = (m.data && m.data.proposals) || [];
    for (var i = 0; i < list.length; i += 1) if (list[i].id === id) return list[i];
    return null;
  }

  async function act(m, kind, payload, success) {
    if (m.busy) return;
    m.busy = kind;
    m.error = null;
    if (kind === 'dismiss') m.dismissError = null;
    render(m);
    var ok = false;
    try {
      var data = await post(payload);
      toast(success(data), data && data.warning ? 'error' : 'success');
      ok = true;
    } catch (error) {
      if (kind === 'dismiss') m.dismissError = error.message;
      else m.error = error.message;
      toast(error.message, 'error');
    }
    m.busy = '';
    if (ok) { m.dismissOpen = null; m.dismissError = null; }
    await Promise.all([load(m), ok ? refreshLiveOps() : null, ok ? refreshPanel(true) : null]);
  }

  // The prefill handed to the owner's quote window: the server's numbers as sent.
  function prefillFrom(p) {
    var now = p.now;
    return {
      proposalId: p.id,
      updatedAt: p.updatedAt,
      totalCents: now.totalCents,
      subtotalCents: now.subtotalCents,
      taxCents: now.taxCents,
      total: now.total,
      lines: now.lines || [],
      labor: now.labor,
      crewSize: now.crewSize == null ? null : now.crewSize,
      serviceCallFeeCents: now.serviceCallFeeCents,
      multiServiceDiscountCents: now.multiServiceDiscountCents,
      promoCode: now.promoCode,
      promoDiscountCents: now.promoDiscountCents,
    };
  }

  function onClick(event) {
    var m = findMount(event.currentTarget);
    if (!m) return;
    var t = event.target;
    if (t.closest('[data-qa-reload]')) { load(m); return; }
    var openCase = t.closest('[data-qa-open-case]');
    if (openCase) {
      closeDrawer();
      if (typeof window.opsAction === 'function') window.opsAction('open_case', openCase.getAttribute('data-qa-open-case'));
      return;
    }
    var usePrice = t.closest('[data-qa-use-price]');
    if (usePrice && !usePrice.disabled) {
      var p = proposalOf(m, usePrice.getAttribute('data-qa-use-price'));
      if (!p || !p.now || !p.use || !p.use.ok) return;
      var prefill = prefillFrom(p);
      if (typeof m.onUsePrice === 'function') { m.onUsePrice(prefill); return; }
      var parts = leadParts(m.leadKey);
      if (!parts || parts.kind !== 'booking' || typeof window.openQuoteModal !== 'function') {
        toast('The quote window is not available here. Open the booking to price it.', 'error');
        return;
      }
      closeDrawer();
      window.openQuoteModal(parts.id, { agentPrefill: prefill });
      return;
    }
    var useReply = t.closest('[data-qa-use-reply]');
    if (useReply && !useReply.disabled) {
      var rp = proposalOf(m, useReply.getAttribute('data-qa-use-reply'));
      if (rp && rp.message && typeof m.onUseReply === 'function') m.onUseReply(rp.message);
      return;
    }
    if (t.closest('[data-qa-rerun]')) {
      act(m, 'rerun', { action: 'rerun', leadKey: m.leadKey }, function () {
        return 'Asked the agent for a new draft. It starts on its next run, within 5 minutes.';
      });
      return;
    }
    var dismissOpen = t.closest('[data-qa-dismiss-open]');
    if (dismissOpen) {
      m.dismissOpen = dismissOpen.getAttribute('data-qa-dismiss-open');
      m.dismissError = null;
      render(m);
      var box = m.el.querySelector('[data-qa-dismiss-form] textarea');
      if (box) box.focus();
      return;
    }
    if (t.closest('[data-qa-dismiss-cancel]')) { m.dismissOpen = null; m.dismissError = null; render(m); }
  }

  function onSubmit(event) {
    var form = event.target.closest('[data-qa-dismiss-form]');
    if (!form) return;
    event.preventDefault();
    var m = findMount(event.currentTarget);
    if (!m || m.busy) return;
    var p = proposalOf(m, form.getAttribute('data-qa-dismiss-form'));
    var reason = String((form.querySelector('textarea') || {}).value || '').trim();
    if (!p) return;
    if (reason.length < 3) { m.dismissError = 'Say why you are dismissing it.'; render(m); return; }
    act(m, 'dismiss', { action: 'dismiss', leadKey: m.leadKey, proposalId: p.id, reason: reason, updatedAt: p.updatedAt }, function (data) {
      return data && data.warning ? data.warning : 'Draft dismissed. Nothing was sent.';
    });
  }

  /**
   * Draw the proposal card for one request into el.
   * opts: { leadKey, context: 'board' | 'case' | 'quote', onUsePrice(prefill), onUseReply(text) }
   */
  function mount(el, opts) {
    if (!el) return null;
    var options = opts || {};
    var existing = findMount(el);
    if (!LEAD_KEY_RE.test(String(options.leadKey || ''))) {
      el.hidden = true;
      el.innerHTML = '';
      if (existing) existing.token += 1;
      return null;
    }
    var m = existing || { el: el, token: 0 };
    m.leadKey = options.leadKey;
    m.context = options.context || 'board';
    m.onUsePrice = options.onUsePrice || null;
    m.onUseReply = options.onUseReply || null;
    m.data = null; m.loadError = null; m.error = null; m.busy = ''; m.dismissOpen = null; m.dismissError = null; m.quiet = false;
    if (!existing) {
      mounts.push(m);
      el.addEventListener('click', onClick);
      el.addEventListener('submit', onSubmit);
    }
    el.classList.add('qa-mount');
    load(m);
    return m;
  }

  // ── The window opened from the Leads board ────────────────────────────────

  var drawerEl = null;
  function ensureDrawer() {
    if (drawerEl && drawerEl.isConnected) return drawerEl;
    drawerEl = document.createElement('div');
    drawerEl.className = 'modal-overlay qa-overlay';
    drawerEl.id = 'qa-modal';
    drawerEl.innerHTML = '<div class="modal qa-modal" role="dialog" aria-modal="true" aria-labelledby="qa-modal-title">'
      + '<div class="qa-modal-head"><div><h3 id="qa-modal-title">Quote agent draft</h3><div class="qa-modal-sub" id="qa-modal-sub"></div></div>'
      + '<button type="button" class="btn c-sm" data-qa-close>Close</button></div>'
      + '<div id="qa-modal-body"></div></div>';
    document.body.appendChild(drawerEl);
    drawerEl.addEventListener('click', function (event) {
      if (event.target === drawerEl || event.target.closest('[data-qa-close]')) closeDrawer();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && drawerEl.classList.contains('open')) closeDrawer();
    });
    return drawerEl;
  }

  function closeDrawer() {
    if (drawerEl) drawerEl.classList.remove('open');
  }

  /** Open the card for one request from the Leads board. lead: the board's lead (for the heading only). */
  function open(leadKey, lead) {
    var el = ensureDrawer();
    var info = lead || {};
    var name = (info.customer && info.customer.displayName) || info.name || '';
    var sub = [name, info.item, info.ref].filter(Boolean).join(' · ');
    document.getElementById('qa-modal-sub').textContent = sub;
    el.classList.add('open');
    mount(document.getElementById('qa-modal-body'), { leadKey: leadKey, context: 'board' });
  }

  // ── The agent panel on Live Ops ───────────────────────────────────────────

  // The agent's one status: the pill and the sentence beside it both read it.
  function panelStatus(d) {
    if (d.missing145) return { tone: 'bad', text: 'Off' };
    if (!d.enabled) return { tone: 'info', text: 'Off' };
    if (!d.pauseKnown) return { tone: 'bad', text: 'Unknown' };
    if (d.paused) return { tone: 'warn', text: 'Paused' };
    return { tone: 'ok', text: 'On' };
  }
  // One status line: name, pill and sentence; a meta line under it; the
  // actions grouped on the right.
  function strip(line, meta, actions) {
    return '<div class="qa-agent-row c-strip"><div class="c-strip-main">'
      + '<div class="c-strip-line"><strong class="qa-agent-name">Quote agent</strong>' + line + '</div>'
      + (meta ? '<div class="c-strip-meta">' + meta + '</div>' : '')
      + '</div>' + (actions ? '<div class="c-strip-actions">' + actions + '</div>' : '') + '</div>';
  }

  function runsTable(runs) {
    if (!runs || !runs.length) return '<p class="qa-muted">No AI runs today.</p>';
    return '<table class="c-table qa-runs"><colgroup><col style="width:96px"><col><col style="width:112px"><col style="width:80px"></colgroup><thead><tr><th>Started</th><th>What</th><th>Result</th><th class="c-num qa-num">Cost</th></tr></thead><tbody>'
      + runs.map(function (r) {
        return '<tr><td>' + esc(r.startedLabel || '') + '</td><td>' + esc(r.label) + (r.capped ? ' <span class="qa-tag">Counts toward the cap</span>' : '')
          + (r.fallbackServed ? ' <span class="qa-tag">Fallback model</span>' : '') + '</td><td>' + esc(r.statusLabel || '') + '</td><td class="c-num qa-num">' + esc(r.cost) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function monthTable(month) {
    if (!month || !(month.byAgent || []).length) return '<p class="qa-muted">No AI runs this month.</p>';
    return '<table class="c-table qa-runs"><colgroup><col><col style="width:80px"><col style="width:96px"></colgroup><thead><tr><th>What</th><th class="c-num qa-num">Runs</th><th class="c-num qa-num">Cost</th></tr></thead><tbody>'
      + month.byAgent.map(function (g) { return '<tr><td>' + esc(g.label) + '</td><td class="c-num qa-num">' + esc(g.runs) + '</td><td class="c-num qa-num">' + esc(g.cost) + '</td></tr>'; }).join('')
      + '<tr class="qa-price-total"><td>Total</td><td class="c-num qa-num">' + esc(month.runs) + '</td><td class="c-num qa-num">' + esc(month.total) + '</td></tr>'
      + '</tbody></table>';
  }

  function draftGroups(drafts) {
    var groups = (drafts && drafts.groups) || [];
    if (!groups.length) return '<p class="qa-muted">No open drafts.</p>';
    return groups.map(function (g) {
      return '<div class="qa-group" data-qa-draft-group="' + esc(g.status) + '"><div class="qa-group-head">' + esc(g.label) + ': <strong>' + g.rows.length + '</strong></div>'
        + '<ul class="qa-list">' + g.rows.map(function (r) {
          return '<li><button type="button" class="qa-linkbtn" data-qa-open-lead="' + esc(r.leadKey) + '">' + esc(r.leadLabel || r.leadKey) + '</button>'
            + (r.updatedLabel ? '<span class="qa-sub">' + esc(r.updatedLabel) + '</span>' : '') + '</li>';
        }).join('') + '</ul></div>';
    }).join('');
  }

  function panelHtml() {
    if (panel.error && !panel.data) {
      return strip(pill('bad', 'Unknown') + '<span class="qa-agent-state" data-qa-agent-state>' + esc(panel.error) + '</span>', '',
        '<button type="button" class="btn c-sm" data-qa-agent-reload>Try again</button>');
    }
    var d = panel.data;
    if (!d) return strip('<span class="qa-muted">Loading...</span>', '', '');
    var today = d.today;
    var spend = today
      ? 'Today ' + today.quoteAgent + ' of the ' + (d.caps && d.caps.dailyCap) + ' daily cap'
      : (d.missing145 ? '' : 'Today\'s AI spend could not be read');
    var bits = [];
    if (d.enabled) bits.push('Web research ' + (d.webResearch ? 'on' : 'off'));
    if (spend) bits.push(spend);
    bits.push(d.lastRun ? 'Last run ' + d.lastRun.atLabel : 'No run yet');
    var toggle = '';
    if (d.pauseKnown && !d.missing145) {
      toggle = panel.busy
        ? '<button type="button" class="btn c-sm" disabled aria-busy="true">' + (d.paused ? 'Resuming...' : 'Pausing...') + '</button>'
        : '<button type="button" class="btn c-sm" data-qa-agent-toggle="' + (d.paused ? 'resume' : 'pause') + '">' + (d.paused ? 'Resume' : 'Pause') + '</button>';
    }
    var st = panelStatus(d);
    // The server's sentence may open with the pill's word ("On. Drafts are...");
    // the pill already says it, so the sentence starts after it.
    var state = String(d.state || '');
    if (state.indexOf(st.text + '. ') === 0) state = state.slice(st.text.length + 2);
    var html = strip(
      pill(st.tone, st.text) + '<span class="qa-agent-state" data-qa-agent-state>' + esc(state) + '</span>',
      '<span class="qa-agent-facts" data-qa-agent-facts>' + esc(bits.join(' · ')) + '</span>'
        + (today && today.budgetUsed ? pill('warn', 'Daily cap reached', ' data-qa-budget') : ''),
      toggle + '<button type="button" class="btn c-sm" data-qa-agent-details aria-expanded="' + (panel.open ? 'true' : 'false') + '">' + (panel.open ? 'Hide details' : 'Details') + '</button>');
    if (panel.notice) html += '<div class="qa-error" role="alert" data-qa-agent-error>' + esc(panel.notice) + '</div>';
    if ((d.notes || []).length) html += '<div class="qa-agent-notes">' + d.notes.map(function (n) { return note('warn', n); }).join('') + '</div>';
    if (panel.open) {
      html += '<div class="qa-agent-details" data-qa-agent-panel-details>'
        + '<div class="qa-agent-col">'
        + section('Last run', d.lastRun ? '<p class="qa-text" data-qa-last-run>' + esc(d.lastRun.atLabel + '. ' + d.lastRun.summary) + '</p>' : '<p class="qa-muted">The agent has not run yet.</p>')
        + section('Open drafts', draftGroups(d.drafts))
        + section('Limits', list([
          'Each draft stops once it has spent about ' + (d.caps && d.caps.runCap) + '.',
          'Drafting stops for the day once about ' + (d.caps && d.caps.dailyCap) + ' is spent (Central time).',
          'At most ' + (d.caps && d.caps.searchesPerLead) + ' web searches per request.',
          'Automatic sending is off. Every draft waits for you.',
        ]))
        + '</div><div class="qa-agent-col">'
        + section('AI runs today' + (today ? ': ' + today.total + ' in all' : ''), today ? runsTable(today.runs) : '<p class="qa-muted">Not available.</p>', ' data-qa-runs-today')
        + section('This month' + (d.month ? ': ' + d.month.total : ''), monthTable(d.month))
        + '</div></div>';
    }
    return html;
  }

  function renderPanel() {
    if (!panel.el || !panel.el.isConnected) return;
    panel.el.innerHTML = panelHtml();
  }

  async function refreshPanel(force) {
    if (!panel.el) return;
    if (panel.loading) return panel.loading;
    if (!force && panel.data && Date.now() - panel.loadedAt < PANEL_REFRESH_MS) { renderPanel(); return; }
    panel.loading = (async function () {
      try {
        var data = await getJson('?view=agent');
        // An answer without the switches is not a status: say it is unknown, never "Off" (Article 16).
        if (!data || data.success !== true || typeof data.enabled !== 'boolean') throw new Error('The quote agent\'s status could not be read. Try again.');
        panel.data = data;
        panel.error = null;
        panel.loadedAt = Date.now();
      } catch (error) {
        panel.error = error.message;
      }
      panel.loading = null;
      renderPanel();
    })();
    return panel.loading;
  }

  async function togglePause(action) {
    if (panel.busy) return;
    panel.busy = true;
    panel.notice = null;
    renderPanel();
    try {
      var data = await post({ action: action });
      toast(data.paused ? 'The quote agent is paused. It drafts nothing until you resume it.' : 'The quote agent is running again.', 'success');
    } catch (error) {
      panel.notice = error.message;
      toast(error.message, 'error');
    }
    panel.busy = false;
    await refreshPanel(true);
  }

  function bindPanel(el) {
    if (el.dataset.qaBound) return;
    el.dataset.qaBound = '1';
    el.addEventListener('click', function (event) {
      var t = event.target;
      if (t.closest('[data-qa-agent-reload]')) { refreshPanel(true); return; }
      var toggle = t.closest('[data-qa-agent-toggle]');
      if (toggle && !toggle.disabled) { togglePause(toggle.getAttribute('data-qa-agent-toggle')); return; }
      if (t.closest('[data-qa-agent-details]')) { panel.open = !panel.open; renderPanel(); return; }
      var lead = t.closest('[data-qa-open-lead]');
      if (lead) open(lead.getAttribute('data-qa-open-lead'), null);
    });
  }

  /** Draw the agent panel into el (Live Ops). Re-reads at most once a minute unless forced. */
  function renderAgentPanel(el, opts) {
    if (!el) return;
    panel.el = el;
    el.classList.add('qa-agent');
    bindPanel(el);
    refreshPanel(Boolean(opts && opts.force));
  }

  // ── The owner's quote window, filled from a draft ─────────────────────────

  /** The scope strip the quote window shows for a prefill: the server's lines, as sent. */
  function prefillScopeHtml(prefill) {
    if (!prefill) return '';
    var rows = (prefill.lines || []).map(function (l) {
      return '<div class="qa-pf-row"><span>' + esc(l.qty) + ' &times; ' + esc(l.item) + '</span><span>' + money(l.lineTotalCents) + '</span></div>';
    });
    if (prefill.labor) rows.push('<div class="qa-pf-row"><span>Labor: ' + esc(prefill.labor.hours) + ' h, crew of ' + esc(prefill.labor.crew) + '</span><span>' + money(prefill.labor.subtotalCents) + '</span></div>');
    if (Number(prefill.crewSize) > 1) rows.push('<div class="qa-pf-row" data-qa-prefill-crew><span>The job needs ' + esc(prefill.crewSize) + ' people on site. Staff the crew in Easer Assignment after the customer approves.</span><span></span></div>');
    if (prefill.serviceCallFeeCents) rows.push('<div class="qa-pf-row"><span>Service-call fee</span><span>' + money(prefill.serviceCallFeeCents) + '</span></div>');
    if (prefill.multiServiceDiscountCents) rows.push('<div class="qa-pf-row"><span>Multi-service discount</span><span>-' + money(prefill.multiServiceDiscountCents) + '</span></div>');
    if (prefill.promoDiscountCents) rows.push('<div class="qa-pf-row"><span>First-booking discount' + (prefill.promoCode ? ' (' + esc(prefill.promoCode) + ')' : '') + '</span><span>-' + money(prefill.promoDiscountCents) + '</span></div>');
    rows.push('<div class="qa-pf-row"><span>Sales tax</span><span>' + money(prefill.taxCents) + '</span></div>');
    rows.push('<div class="qa-pf-row qa-pf-total"><span>Filled in below</span><strong data-qa-prefill-total>' + esc(prefill.total || money(prefill.totalCents)) + '</strong></div>');
    return '<div class="qa-pf" data-qa-prefill="' + esc(prefill.proposalId) + '"><div class="qa-pf-title">The agent\'s draft, priced by the server today</div>'
      + rows.join('')
      + '</div>';
  }

  window.OwnerQuoteAgent = {
    mount: mount,
    open: open,
    close: closeDrawer,
    renderAgentPanel: renderAgentPanel,
    prefillScopeHtml: prefillScopeHtml,
  };
})();
