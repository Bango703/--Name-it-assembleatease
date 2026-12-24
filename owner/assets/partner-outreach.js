// Partner outreach: what the marketing agents are doing (api/owner/partner-outreach.js).
// Draws the server's numbers and lists; decides nothing.
(function () {
  'use strict';
  var state = { data: null, open: null, timer: null, latestOpen: false };
  function el(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function headers(json) { var h = typeof window._ownerHeaders === 'function' ? window._ownerHeaders() : {}; return json ? Object.assign({}, h, { 'Content-Type': 'application/json' }) : h; }
  function when(iso) { if (!iso) return ''; var d = new Date(iso); return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }
  function pill(tone, text) { return '<span class="c-pill c-pill--' + esc(tone) + '">' + esc(text) + '</span>'; }

  var STEP = { intro: 'First email', follow_up_1: 'Follow-up', follow_up_2: 'Last follow-up', reply: 'Our answer', inbound: 'Their reply' };
  var REPLY = { interested: ['ok', 'Interested'], question: ['info', 'Question'], not_now: ['info', 'Not now'], opt_out: ['warn', 'Opted out'],
    wrong_person: ['info', 'Wrong person'], auto_reply: ['info', 'Auto-reply'], bounce: ['bad', 'Bounced'], other: ['warn', 'Needs a look'] };
  var COUNTS = [['new', 'To research'], ['ready', 'Written, not sent'], ['active', 'Emailed'], ['replied', 'Replied'], ['finished', 'No answer'],
    ['no_email', 'No email found'], ['not_a_fit', 'Not a fit'], ['opted_out', 'Opted out'], ['bounced', 'Bounced']];

  function status(d) {
    if (!d.mailbox.connected) return pill('warn', 'Writing emails, mailbox not connected');
    if (!d.mailbox.signedIn) return pill('warn', 'Mailbox set up, not signed in yet');
    if (d.paused) return pill('warn', 'Paused');
    return pill('ok', d.sendingWindow ? 'Sending' : 'Running, sends weekdays 9 to 4');
  }

  function render() {
    var box = el('partners-outreach');
    var d = state.data;
    if (!box || !d) return;
    if (!d.ready) { box.innerHTML = '<p class="partners-muted">' + esc(d.setup || 'Outreach is not set up yet.') + '</p>'; return; }
    // Head: one strip. Title and state, one meta line, the actions right.
    var html = '<div class="po-head c-strip"><div class="c-strip-main"><div class="c-strip-line"><h3>Outreach</h3>' + status(d) + '</div>'
      + '<div class="c-strip-meta">' + (d.mailbox.connected
        ? esc('Sent today: ' + d.today.sent + ' of ' + d.today.cap + ' from ' + d.mailbox.address + '. First emails written and waiting: ' + d.introsWaiting + '.')
        : esc(d.introsWaiting + ' first emails are written and waiting. They send once the outreach mailbox is connected.')) + '</div></div>'
      + (d.mailbox.connected ? '<div class="c-strip-actions"><button type="button" class="btn c-sm" data-po-action="test">Send me a test</button>'
        + '<button type="button" class="btn c-sm" data-po-action="' + (d.paused ? 'resume' : 'pause') + '">' + (d.paused ? 'Resume' : 'Pause') + '</button></div>' : '')
      + '</div><p id="po-result" class="partners-muted" role="status" hidden></p>';
    // The nine counts: one inset strip, one line when it fits, 5 + 4 below.
    html += '<div class="kpi-row is-inset po-counts">' + COUNTS.map(function (c) {
      return '<div class="kpi is-static po-count"><span class="po-count-n">' + esc(d.counts[c[0]] || 0) + '</span><span class="po-count-l">' + esc(c[1]) + '</span></div>';
    }).join('') + '</div>';
    if (d.needsYou.length) {
      html += '<section class="po-section"><h4>Interested (' + d.needsYou.length + ')</h4><ul class="po-list">' + d.needsYou.map(function (p) {
        return '<li>' + pill('ok', 'Interested') + ' <strong>' + esc(p.name) + '</strong> <span class="partners-muted">' + esc(p.city || '') + ' · ' + esc(when(p.lastReplyAt)) + '</span></li>';
      }).join('') + '</ul></section>';
    }
    // Latest emails fold away; open, the list flows with the page.
    html += '<details class="po-section po-latest"' + (state.latestOpen ? ' open' : '') + '><summary><h4>Latest emails (' + d.recent.length + ')</h4></summary>' + (d.recent.length ? '<ul class="po-list">' + d.recent.map(function (m) {
      var tag = m.direction === 'in' ? (REPLY[m.classification] || REPLY.other) : m.status === 'failed' ? ['bad', 'Not sent'] : ['brand', STEP[m.step] || 'Sent'];
      return '<li><details><summary>' + pill(tag[0], tag[1]) + ' <strong>' + esc(m.partnerName) + '</strong> <span class="partners-muted">'
        + esc(m.direction === 'in' ? 'wrote ' + when(m.received_at || m.created_at) : when(m.sent_at || m.created_at)) + '</span></summary>'
        + '<p class="po-subject">' + esc(m.subject || '') + '</p><pre class="po-body">' + esc(m.body || '') + '</pre>'
        + (m.error ? '<p class="partners-muted">' + esc(m.error) + '</p>' : '') + '</details></li>';
    }).join('') + '</ul>' : '<p class="partners-muted">No emails sent or received yet.</p>') + '</details>';
    box.innerHTML = html;
  }

  async function load() {
    try {
      var res = await fetch('/api/owner/partner-outreach', { headers: headers(false), cache: 'no-store' });
      var body = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(body.error || 'Outreach could not be loaded.');
      state.data = body;
      render();
    } catch (error) {
      var box = el('partners-outreach');
      if (box) box.innerHTML = '<p class="partners-muted">' + esc(error.message) + '</p>';
    }
  }

  document.addEventListener('toggle', function (event) {
    var t = event.target;
    if (t && t.classList && t.classList.contains('po-latest')) state.latestOpen = t.open;
  }, true);

  document.addEventListener('click', async function (event) {
    var btn = event.target.closest('[data-po-action]');
    if (!btn) return;
    var action = btn.getAttribute('data-po-action');
    btn.disabled = true;
    if (action === 'test') btn.textContent = 'Sending...';
    try {
      var res = await fetch('/api/owner/partner-outreach', { method: 'POST', headers: headers(true), body: JSON.stringify({ action: action }) });
      var body = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(body.error || 'Outreach could not be updated.');
      if (action === 'test') {
        // The server's answer: who it went to and from, and whether it was a real draft.
        await load();
        var note = el('po-result');
        if (note) { note.hidden = false; note.textContent = 'Test sent to ' + body.to + ' from ' + body.from + (body.usedDraft ? ', using the first written partner email.' : '.') + ' Check your inbox.'; }
        return;
      }
      await load();
    } catch (error) {
      btn.disabled = false;
      if (action === 'test') btn.textContent = 'Send me a test';
      var result = el('po-result');
      if (result) { result.hidden = false; result.textContent = error.message; }
    }
  });

  function visible() { var v = el('partners-view'); return v && v.style.display !== 'none'; }
  function watch() {
    var view = el('partners-view');
    if (!view) return;
    new MutationObserver(function () { if (visible()) load(); }).observe(view, { attributes: true, attributeFilter: ['style'] });
    if (visible()) load();
    state.timer = window.setInterval(function () { if (visible() && document.visibilityState === 'visible') load(); }, 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
  window.OwnerPartnerOutreach = { _render: function (data) { state.data = data; render(); } };
})();
