'use strict';

// Presentation metadata is never an access grant. The app resolves the resource
// against the API on tap; neither this payload nor its VIP flag authorizes it.
const ACTIONS = new Set(['subscribe', 'ticket', 'vip', 'journal', 'update', 'rate', 'open', 'live', 'results', 'predictions', 'info']);
const LEGACY_ACTIONS = Object.fromEntries([
  ['subscribe', ['view_subscription', 'retry_payment', 'subscribe', 'subscription', 'renew_subscription', 'view_packages', 'claim_offer', 'upgrade_vip', 'open_vip_subscription']],
  ['journal', ['view_editorial', 'view_editorial_feed', 'view_journal', 'view_gift', 'view_gifts', 'read_journal', 'open_journal']],
  ['ticket', ['view_ticket', 'view_daily_coupon']], ['live', ['view_live']],
  ['results', ['view_results', 'view_ticket_results']], ['predictions', ['view_predictions', 'view_prediction_details']],
  ['rate', ['rate_app', 'show_rating_dialog']], ['update', ['open_update', 'check_update', 'update_app']],
  ['open', ['open_url']], ['vip', ['view_vip', 'open_vip']],
].flatMap(([intent, names]) => names.map(name => [name, intent])));
const ROUTE_ACTIONS = { '/subscription': 'subscribe', '/vip': 'vip', '/live': 'live',
  '/results': 'results', '/predictions': 'predictions', '/gifts': 'journal', '/journal': 'journal' };
const FALLBACK_ACTIONS = { subscribe: 'view_subscription', ticket: 'view_ticket', journal: 'view_gifts',
  vip: 'view_live', update: 'open_update', rate: 'rate_app', open: 'open_url', live: 'view_live',
  results: 'view_results', predictions: 'view_predictions', info: 'home' };
const IDENTIFIER = /^[A-Za-z0-9:_-]{1,160}$/;
const clean = (value, max = 120) => typeof value === 'string'
  ? [...value.replace(/[\u0000-\u001f\u007f<>]/gu, ' ').replace(/\s+/gu, ' ').trim()].slice(0, max).join('') : '';
const identifier = value => typeof value === 'string' && IDENTIFIER.test(value) ? value : '';
const truth = value => value === true || value === 'true';
function capability(value) {
  if (value === undefined) return undefined;
  if (value !== 0 && value !== 1 && value !== 2) throw new TypeError('nativeNotificationActionsVersion must be 0, 1 or 2');
  return value;
}
function supported(target = {}) {
  return target.platform === 'android' && [1, 2].includes(target.nativeNotificationActionsVersion);
}
// Presentation text only: strip invisible controls/bidi and limit code points,
// never split a supplementary Unicode character. Invalid values keep defaults.
function buttonLabel(value, language) {
  const candidates = typeof value === 'string' ? [value] : value && typeof value === 'object' && !Array.isArray(value)
    ? [value[language], value.fr, value.en] : [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const label = [...candidate.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>]/gu, ' ').replace(/\s+/gu, ' ').trim()].slice(0, 60).join('');
    if (label) return label;
  }
  return '';
}
function publicImage(value) {
  if (typeof value !== 'string' || value.length > 350) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443'
      || url.hash || url.search || !url.pathname || url.pathname === '/') return '';
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || !host.includes('.') || /[:\[\]]/.test(host)
      || /^\d+\.\d+\.\d+\.\d+$/.test(host) || /\.(?:local|internal|localhost)$/.test(host)) return '';
    return url.href;
  } catch (_) { return ''; }
}
function publicImages(value) {
  if (typeof value === 'string') return publicImage(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const images = Object.fromEntries(['fr', 'en'].map(lang => [lang, publicImage(value[lang])]).filter(([, url]) => url));
  return Object.keys(images).length ? images : '';
}
function imageForLanguage(value, language) {
  const safe = publicImages(value);
  return typeof safe === 'string' ? safe : safe[language] || safe.fr || safe.en || '';
}
function publicLink(value) {
  if (typeof value !== 'string' || value.length > 800) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password || !publicImage(url.origin + '/notification-link')) return '';
    for (const key of url.searchParams.keys()) if (/token|password|secret|signature|authorization/iu.test(key)) return '';
    return url.href;
  } catch (_) { return ''; }
}
function intent(notification = {}) {
  const data = notification.extra || {};
  const action = clean(data.action, 60).toLowerCase();
  const ticketId = identifier(data.ticket_id || data.ticketId);
  const editionId = identifier(data.edition_id || data.editionId || data.giftId || data.gift_id);
  const itemId = identifier(data.itemId || data.item_id);
  const categoryId = identifier(data.category_id || data.categoryId);
  const date = data.editionDate || data.edition_date || data.edition;
  const editionDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
  const explicit = ACTIONS.has(data.native_action) ? data.native_action : null;
  // Existing business actions are authoritative for both native presentation
  // and Flutter routing. Native hints only fill a missing/unknown action.
  const businessAction = Object.hasOwn(LEGACY_ACTIONS, action) ? LEGACY_ACTIONS[action] : null;
  const routeAction = Object.hasOwn(ROUTE_ACTIONS, notification.route) ? ROUTE_ACTIONS[notification.route] : null;
  let nativeAction = businessAction || (!action && routeAction) || explicit || 'info';
  if (ticketId && ['view_predictions', 'view_prediction_details', 'view_live', 'view_ticket_results'].includes(action)) nativeAction = 'ticket';
  // An empty or malformed identifier must never turn into an arbitrary detail.
  if (nativeAction === 'ticket' && !ticketId && !itemId && !(categoryId && editionDate)) nativeAction = 'info';
  if (nativeAction === 'open' && !publicLink(data.url || data.externalUrl || data.link)) nativeAction = 'info';
  let editorialAction;
  if (nativeAction === 'journal') {
    // WinTips has editorial item/category readers, not the common apps' gift
    // page. Its Flutter parser requires a real calendar date and ObjectId.
    const validDate = editionDate && Number.isFinite(new Date(editionDate + 'T00:00:00Z').getTime())
      && new Date(editionDate + 'T00:00:00Z').toISOString().slice(0, 10) === editionDate;
    const validItem = /^[a-f\d]{24}$/iu.test(itemId), validCategory = /^[a-f\d]{24}$/iu.test(categoryId);
    if (validDate) {
      if (action === 'view_editorial') editorialAction = validItem ? 'view_editorial' : null;
      else if (action === 'view_editorial_feed') editorialAction = validCategory ? 'view_editorial_feed' : null;
      else editorialAction = validItem ? 'view_editorial' : validCategory ? 'view_editorial_feed' : null;
    }
    if (!editorialAction) nativeAction = 'info';
  }
  return { version: 1, action: nativeAction, editorialAction, ticketId, editionId, itemId, categoryId, editionDate,
    url: publicLink(data.url || data.externalUrl || data.link || data.storeUrl),
    access: action === 'view_ticket_results' && ticketId ? 'public' : truth(data.vip) || truth(data.isVip) || truth(data.category_is_vip) || notification.requiresVip === true ? 'vip' : 'public' };
}
function publicPreview(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 2).map(source => {
    if (!source || typeof source !== 'object') return null;
    const row = source.matchData || source;
    const home = row.teams?.home || row.home || row.homeTeam || {};
    const away = row.teams?.away || row.away || row.awayTeam || {};
    const homeName = clean(row.homeName || home.name), awayName = clean(row.awayName || away.name);
    if (!homeName || !awayName) return null;
    const result = { homeName, awayName };
    const homeLogo = publicImage(row.homeLogo || home.logo || home.countryFlag || home.flag);
    const awayLogo = publicImage(row.awayLogo || away.logo || away.countryFlag || away.flag);
    if (homeLogo) result.homeLogo = homeLogo;
    if (awayLogo) result.awayLogo = awayLogo;
    const competition = clean(row.competition?.name || row.competition?.fr || row.competition || row.league?.name);
    if (competition) result.competition = competition;
    const start = row.startsAt || row.startsAtUtc || row.date || row.fixture?.date;
    if (start && (typeof start === 'string' || start instanceof Date)) {
      const parsed = new Date(start);
      if (Number.isFinite(parsed.getTime())) result.startsAt = parsed.toISOString();
    }
    const sourceTimeLabel = clean(row.sourceTimeLabel, 35);
    if (sourceTimeLabel) result.sourceTimeLabel = sourceTimeLabel;
    return result;
  }).filter(Boolean);
}
function previewText(preview) {
  return preview.map(row => {
    const time = row.startsAt ? row.startsAt.slice(11, 16) + ' UTC' : row.sourceTimeLabel || '';
    return [row.homeName + ' \u2014 ' + row.awayName, time, row.competition].filter(Boolean).join(' \u00b7 ');
  }).join('\n');
}
function nativeMessage(message, notification, target, text, { language = 'fr', channel, color, tag } = {}) {
  if (!supported(target)) return message;
  const route = intent(notification);
  const preview = publicPreview(notification.publicPreview);
  const originalData = Object.fromEntries(Object.entries(message.data).filter(([key]) => !key.startsWith('native_')));
  const data = { ...originalData, native_actions_v: '1', native_action: route.action,
    native_language: language === 'en' ? 'en' : 'fr', native_title: clean(text.title, 180),
    native_body: clean(text.body, 900), native_channel: channel, native_access: route.access,
    ...(tag ? { native_tag: tag } : {}), ...(color ? { native_color: color } : {}),
    ...(route.ticketId ? { ticket_id: route.ticketId } : {}),
    ...(route.url ? { native_url: route.url } : {}),
    ...(route.categoryId ? { category_id: route.categoryId } : {}),
    ...(route.editionId ? { edition_id: route.editionId } : {}),
    ...(route.itemId ? { itemId: route.itemId } : {}),
    ...(route.editionDate ? { editionDate: route.editionDate } : {}),
  };
  const legacyAction = clean(notification.extra?.action, 60).toLowerCase();
  // Unknown nonempty action strings otherwise override the native fallback in
  // Flutter and send a correctly labelled button to the home screen.
  data.action = Object.hasOwn(LEGACY_ACTIONS, legacyAction) ? legacyAction : FALLBACK_ACTIONS[route.action];
  if (route.editorialAction) {
    data.action = route.editorialAction;
    // Drop ambiguous aliases before publishing the exact shape Flutter reads.
    delete data.categoryId; delete data.category_id; delete data.itemId; delete data.item_id;
    if (/^[a-f\d]{24}$/iu.test(route.categoryId)) {
      data.categoryId = route.categoryId; data.category_id = route.categoryId;
    }
    if (route.editorialAction === 'view_editorial') data.itemId = route.itemId;
    data.editionDate = route.editionDate;
  }
  if (target.nativeNotificationActionsVersion === 2 && route.action !== 'info') {
    const label = buttonLabel(notification.extra?.button_text, language);
    if (label) data.native_button_label = label;
  }
  // Only allowlisted public metadata, never match.event/odds/pick/analysis.
  if (preview.length) {
    data.native_preview = JSON.stringify(preview);
    data.native_body += '\n' + previewText(preview);
  }
  const image = imageForLanguage(notification.publicImage, language);
  if (image) data.native_image = image;
  // Optional media must never make a previously deliverable notification fail.
  const bytes = () => Buffer.byteLength(JSON.stringify(data), 'utf8');
  if (bytes() > 3400) { delete data.native_preview; delete data.native_image; data.native_body = clean(text.body, 900); }
  if (bytes() > 3800) return message;
  // No Dart background isolate is required. The capability is published only by
  // an APK containing the native FirebaseMessagingService for this exact format.
  const { notification: oldNotification, ...base } = message;
  const { notification: oldAndroidNotification, ...android } = message.android;
  return { ...base, data, android: { ...android, priority: 'high' } };
}

// Each optional lookup is narrow, bounded and read-only. Publication, delivery
// identity and receipts are unaffected by missing media, outages or bad metadata.
async function enrichPublicPreview(notification, { appId, load } = {}) {
  if (typeof load !== 'function' || (publicPreview(notification.publicPreview).length && publicImages(notification.publicImage))) return notification;
  const target = intent(notification);
  if (!target.ticketId && !target.editionId && !target.itemId && !(target.categoryId && target.editionDate)) return notification;
  let timer;
  try {
    const media = await Promise.race([Promise.resolve().then(() => load(target, appId)),
      new Promise(resolve => { timer = setTimeout(() => resolve([]), 450); })]);
    const preview = publicPreview(notification.publicPreview).length ? publicPreview(notification.publicPreview)
      : publicPreview(Array.isArray(media) ? media : media?.preview);
    const image = publicImages(notification.publicImage) || publicImages(media?.images);
    return preview.length || image ? { ...notification, ...(preview.length ? { publicPreview: preview } : {}),
      ...(image ? { publicImage: image } : {}) } : notification;
  } catch (_) { return notification; }
  finally { clearTimeout(timer); }
}
module.exports = { capability, supported, buttonLabel, publicImage, publicImages, imageForLanguage, publicLink, intent, publicPreview, previewText, nativeMessage, enrichPublicPreview };
