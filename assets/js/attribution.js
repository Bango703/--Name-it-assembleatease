// Shared acquisition capture for customers, business inquiries and applicants.
(function () {
  var STORAGE_KEY = 'aaeAcquisitionAttribution';
  var PROMOTION_KEY = 'aaePromotion';
  // An internal campaign tap, "<slot>:<campaign slug>". api/_attribution.js
  // holds the same pattern and keeps only slugs the campaign registry defines.
  var PROMOTION = /^(season_band|book_row|gift_page|season):([a-z0-9-]{1,40})$/;
  var acquisitionMemory = null;
  function clearAcquisition() {
    acquisitionMemory = null;
    try { sessionStorage.removeItem(STORAGE_KEY); sessionStorage.removeItem('aaeBookingAttribution'); sessionStorage.removeItem(PROMOTION_KEY); } catch (e) {}
  }
  function acquisitionAllowed() {
    // This module can run before cookie-consent.js on application pages.
    var cap = window.Capacitor;
    if (cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) return false;
    // The native iPhone apps' in-app Safari sheet (see cookie-consent.js).
    var tagged = /[?&]aae_app=1(?:&|$)/.test(window.location.search || '');
    try {
      if (tagged || localStorage.getItem('aae-store-app') === '1') return false;
    } catch (e) {
      if (tagged) return false;
    }
    if (navigator.globalPrivacyControl === true) return false;
    if (window.AAEAnalytics && window.AAEAnalytics.hasConsent) return window.AAEAnalytics.hasConsent();
    try { return localStorage.getItem('cookie-consent') === 'accepted' && localStorage.getItem('aae-analytics-internal') !== '1'; } catch (e) { return false; }
  }
  function acquisitionHost(value) {
    var host = String(value || '').toLowerCase().replace(/^www\./, '');
    if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) return '';
    if (['assembleatease.com', 'stripe.com', 'klarna.com', 'resend.com'].some(function (domain) { return host === domain || host.endsWith('.' + domain); })) return '';
    return host;
  }
  function campaignIdentifier(value) {
    var label = String(value || '').trim().toLowerCase();
    return /^[a-z][a-z0-9_-]{0,79}$/.test(label) && label.replace(/\D/g, '').length < 7 && !/[a-f0-9]{24,}/.test(label) ? label : '';
  }
  function acquisitionPath() {
    try {
      // Canonical comes from the published page, never an arbitrary request path.
      var canonical = document.querySelector('link[rel="canonical"]');
      var url = new URL(canonical && canonical.href || '');
      if (url.hostname.replace(/^www\./, '') !== 'assembleatease.com') return '';
      return /^\/(?:[a-z0-9-]+\/)*[a-z0-9-]*\/?$/.test(url.pathname) ? url.pathname : '';
    } catch (e) { return ''; }
  }
  function sanitizeAcquisition(value) {
    var item = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    var result = {};
    var source = String(item.utmSource || '').trim().toLowerCase();
    var medium = String(item.utmMedium || '').trim().toLowerCase();
    result.utmSource = ['google', 'bing', 'duckduckgo', 'ecosia', 'ecosia.org', 'yahoo', 'google_jobs_apply', 'facebook', 'instagram', 'linkedin', 'nextdoor', 'buffer', 'partner', 'owner', 'sora', 'newsletter', 'claude', 'chatgpt', 'gemini', 'ai_assistant', 'chatgpt.com', 'easer_referral'].indexOf(source) !== -1 ? source : '';
    result.utmMedium = ['organic', 'social', 'organic_social', 'referral', 'email', 'voice', 'ai_assistant', 'cpc', 'ppc', 'paidsearch', 'paid_search', 'paid_social', 'paidsocial'].indexOf(medium) !== -1 ? medium : '';
    var campaign = campaignIdentifier(item.utmCampaign);
    // Mirrors api/_partners.js REF_CODE; the partner pipeline generates these.
    var rawCampaign = String(item.utmCampaign || '').trim().toLowerCase();
    var partnerCode = source === 'partner' && /^[a-z0-9]{6}$/.test(rawCampaign);
    result.utmCampaign = result.utmSource && (/^(?:gbp|rebook|partner|easer|organic|social|season|newsletter|sora|mcp|business|referral|austin|san_antonio|houston|dallas|tyler|texas|offer|service|assemblecash|page|meta)(?:[_-][a-z0-9]+)*$/.test(campaign) || partnerCode) ? (partnerCode ? rawCampaign : campaign) : '';
    var content = campaignIdentifier(item.utmContent);
    result.utmContent = result.utmSource && content.length <= 64 && (/^(website|book)$/.test(content) || (source === 'partner' && result.utmCampaign && content)) ? content : '';
    result.referrerHost = acquisitionHost(item.referrerHost);
    result.landingPath = /^\/(?:[a-z0-9-]+\/)*[a-z0-9-]*\/?$/.test(item.landingPath || '') ? item.landingPath : '';
    result.clickId = /^[a-z0-9_-]{1,255}$/i.test(item.clickId || '') ? item.clickId : '';
    result.clickIdType = ['gclid', 'msclkid', 'gbraid', 'wbraid', 'fbclid'].indexOf(item.clickIdType) !== -1 ? item.clickIdType : '';
    return result;
  }
  function captureBookingAttributionEntry() {
    if (!acquisitionAllowed()) { clearAcquisition(); return {}; }
    var storageKey = STORAGE_KEY;
    if (!acquisitionPath() && document.readyState === 'loading') return {};
    var existing = acquisitionMemory;
    try { existing = JSON.parse(sessionStorage.getItem(storageKey) || sessionStorage.getItem('aaeBookingAttribution') || 'null') || existing; } catch (e) {}
    existing = sanitizeAcquisition(existing);
    // Internal navigation and payment/email-service returns cannot erase the entry source.
    if (existing.utmSource || existing.referrerHost || existing.clickId) {
      try { sessionStorage.setItem(storageKey, JSON.stringify(existing)); sessionStorage.removeItem('aaeBookingAttribution'); } catch (e) {}
      return withAdConsent(existing);
    }
    var next = {};
    try {
      var params = new URLSearchParams(window.location.search || '');
      var referrerHost = '';
      try { referrerHost = document.referrer ? new URL(document.referrer).hostname : ''; } catch (e) {}
      var clickIdType = ['gclid', 'msclkid', 'gbraid', 'wbraid', 'fbclid'].filter(function (key) { return params.has(key); })[0] || '';
      next = sanitizeAcquisition({
        utmSource: params.get('utm_source') || '',
        utmMedium: params.get('utm_medium') || '',
        utmCampaign: params.get('utm_campaign') || '',
        utmContent: params.get('utm_content') || '',
        utmTerm: params.get('utm_term') || '',
        clickId: params.get(clickIdType) || '',
        clickIdType: clickIdType,
        landingPath: acquisitionPath(),
        referrerHost: referrerHost,
      });
    } catch (e) {}
    if (!next.utmSource && !next.referrerHost && !next.clickId && existing.landingPath) next.landingPath = existing.landingPath;
    acquisitionMemory = next;
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); sessionStorage.removeItem('aaeBookingAttribution'); } catch (e) {}
    return withAdConsent(next);
  }

  // Only reached after Accept. The server reports a booking to an ad platform
  // only when this is true on the booking's own record.
  function withAdConsent(value) {
    var out = {};
    for (var k in value) if (Object.prototype.hasOwnProperty.call(value, k)) out[k] = value[k];
    out.adConsent = true;
    return out;
  }

  // The last internal campaign tap (the homepage season band, the /book row,
  // the gift page), kept apart from the first-touch entry and under the same
  // consent. Returns true when it was kept.
  function notePromotion(id) {
    var value = String(id || '').trim().toLowerCase();
    if (!PROMOTION.test(value) || !acquisitionAllowed()) return false;
    try { sessionStorage.setItem(PROMOTION_KEY, value); return true; } catch (e) { return false; }
  }
  function storedPromotion() {
    try {
      var value = sessionStorage.getItem(PROMOTION_KEY) || '';
      return PROMOTION.test(value) ? value : '';
    } catch (e) { return ''; }
  }
  // The entry source, with the last campaign tap when there is one.
  function captureWithPromotion() {
    var entry = captureBookingAttributionEntry();
    if (!acquisitionAllowed()) return entry;
    var promotion = storedPromotion();
    if (!promotion) return entry;
    var out = {};
    for (var k in entry) if (Object.prototype.hasOwnProperty.call(entry, k)) out[k] = entry[k];
    out.promotion = promotion;
    return out;
  }

  window.AAE_ATTRIBUTION = window.AAEAcquisition = { capture: captureWithPromotion, clear: clearAcquisition, notePromotion: notePromotion, STORAGE_KEY: STORAGE_KEY };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', captureBookingAttributionEntry);
  else captureBookingAttributionEntry();

})();
