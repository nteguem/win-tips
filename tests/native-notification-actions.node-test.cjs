'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const modules = require('./support/notification-module-loader.cjs');
const target = { deviceId: 'fixture-device', fcmToken: 'fixture-token', msgId: 'fixture-msg', language: 'fr',
  platform: 'android', nativeNotificationActionsVersion: 1 };
const notification = { id: 'fixture-publication', title: { fr: 'Offre disponible', en: 'Offer available' },
  body: { fr: 'Programme disponible.', en: 'Programme available.' }, businessChannel: 'promo',
  extra: { action: 'claim_offer' } };
const build = (n = notification, t = target) => modules()('src/api/services/push/payloadBuilder.js').buildFcmMessage(n, t);
const actions = () => modules()('src/api/services/push/nativeNotificationActions.js');

test('numeric capabilities zero/one/two are valid; omission stays absent and malformed inputs fail', () => {
  const api = actions();
  for (const value of [undefined, 0, 1, 2]) assert.equal(api.capability(value), value);
  for (const value of [null, '1', '2', true, -1, 3, {}, []]) assert.throws(() => api.capability(value));
});

for (const version of [1, 2]) test('Android capability ' + version + ' renders native wire v1 without automatic notification', () => {
  const m = build(notification, { ...target, nativeNotificationActionsVersion: version });
  assert.equal(m.notification, undefined); assert.equal(m.android.notification, undefined);
  assert.equal(m.data.native_actions_v, '1'); assert.equal(m.data.native_action, 'subscribe');
  assert.equal(m.data.msgId, target.msgId); assert.equal(m.data.notificationId, notification.id);
  assert.equal(m.data.ack, '1'); assert.equal(m.android.priority, 'high');
});

for (const device of [{ nativeNotificationActionsVersion: undefined }, { nativeNotificationActionsVersion: 0 },
  { nativeNotificationActionsVersion: 3 }, { nativeNotificationActionsVersion: '2' }, { platform: 'ios', nativeNotificationActionsVersion: 2 }]) {
  test('legacy/iOS/unknown capability keeps hybrid transport: ' + JSON.stringify(device), () => {
    const m = build(notification, { ...target, ...device });
    assert.deepEqual(m.notification, { title: notification.title.fr, body: notification.body.fr });
    assert.equal(m.android.notification.channelId, 'promo_v1'); assert.equal(m.data.native_actions_v, undefined);
  });
}

for (const [device, expected] of [[{ language: 'fr' }, 'Profiter de l’offre'], [{ language: 'en' }, 'Get the offer'],
  [{ language: undefined, deviceLanguage: 'en-GB' }, 'Get the offer']]) {
  test('custom offer label follows preferred device language: ' + JSON.stringify(device), () => {
    const m = build({ ...notification, extra: { ...notification.extra, button_text: { fr: 'Profiter de l’offre', en: 'Get the offer' } } },
      { ...target, ...device, nativeNotificationActionsVersion: 2 });
    assert.equal(m.data.native_button_label, expected);
  });
}

test('label trims controls, counts Unicode points and has deterministic language fallback', () => {
  for (const [button_text, expected] of [['  Profiter\n de\t l’offre  ', 'Profiter de l’offre'],
    [{ fr: 'Offre FR' }, 'Offre FR'], [{ fr: 42, en: 'Offer EN' }, 'Offer EN'],
    ['😀'.repeat(60), '😀'.repeat(60)], ['😀'.repeat(61), '😀'.repeat(60)],
    ['\u202eProfiter\u202c\u2028 de\u2029 l’offre', 'Profiter de l’offre']]) {
    assert.equal(build({ ...notification, extra: { action: 'claim_offer', button_text } },
      { ...target, language: 'en', nativeNotificationActionsVersion: 2 }).data.native_button_label, expected);
  }
  for (const button_text of ['', '   ', 42, [], {}, { de: 'Nicht' }, '\u0000\n']) {
    assert.equal(build({ ...notification, extra: { action: 'claim_offer', button_text } }, { ...target, nativeNotificationActionsVersion: 2 }).data.native_button_label, undefined);
  }
});

test('missing/invalid label uses existing client default and info never gets a custom button', () => {
  assert.equal(build().data.native_button_label, undefined);
  const m = build({ ...notification, extra: { action: 'service_restored', button_text: 'Subscribe', native_button_label: 'Injected' } });
  assert.equal(m.data.native_action, 'info'); assert.equal(m.data.native_button_label, undefined);
  assert.equal(build({ ...notification, extra: { action: 'claim_offer', button_text: 'Offer' } }).data.native_button_label, undefined);
});

test('labels replace controls, bidi, unmatched surrogates and angle brackets with spaces consistently', () => {
  const m = build({ ...notification, extra: { action: 'claim_offer', button_text: 'Profiter\u202ede\uD800<l’offre>' } },
    { ...target, nativeNotificationActionsVersion: 2 });
  assert.equal(m.data.native_button_label, 'Profiter de l’offre');
});

test('preserve exact coupon/journal/public result/claim-offer identities and established actions', () => {
  for (const [extra, expected] of [[{ action: 'claim_offer' }, 'subscribe'], [{ action: 'view_subscription' }, 'subscribe'],
    [{ action: 'view_ticket', ticket_id: 'coupon-exact' }, 'ticket'],
    [{ action: 'view_ticket_results', ticket_id: 'coupon-exact' }, 'ticket'],
    [{ action: 'view_editorial_feed', categoryId: '222222222222222222222222', editionDate: '2026-12-04' }, 'journal'],
    [{ action: 'view_gifts', editionId: 'edition-exact' }, 'info'],
    [{ action: 'rate_app' }, 'rate'], [{ action: 'update_app' }, 'update'],
    [{ action: 'open_url', url: 'https://play.google.com/store/apps/details?id=example' }, 'open'],
    [{ action: 'view_live' }, 'live'], [{ action: 'view_results' }, 'results'], [{ action: 'view_prediction_details' }, 'predictions'],
    [{ action: 'view_ticket' }, 'info'], [{ action: 'view_gifts' }, 'info'], [{ action: 'open_url', url: 'javascript:bad()' }, 'info']]) {
    const m = build({ ...notification, extra });
    assert.equal(m.data.native_action, expected); assert.equal(m.data.action, extra.action);
    if (extra.ticket_id) assert.equal(m.data.ticket_id, extra.ticket_id);
    if (extra.editionDate) assert.equal(m.data.editionDate, extra.editionDate);
  }
  assert.equal(build({ ...notification, requiresVip: true, extra: { action: 'view_ticket_results', ticket_id: 'coupon-exact', vip: true } }).data.native_access, 'public');
});

test('WinTips journal hints produce the exact editorial action and camel-case fields accepted by Flutter', () => {
  const categoryId = '222222222222222222222222', itemId = '333333333333333333333333';
  for (const action of ['typo', 'read_journal', 'open_journal', 'view_gifts', 'view_editorial_feed']) {
    const m = build({ ...notification, extra: { action, native_action: 'journal', category_id: categoryId, edition_date: '2026-12-04' } });
    assert.equal(m.data.native_action, 'journal'); assert.equal(m.data.action, 'view_editorial_feed');
    assert.equal(m.data.categoryId, categoryId); assert.equal(m.data.editionDate, '2026-12-04');
  }
  const detail = build({ ...notification, extra: { action: 'typo', native_action: 'journal', item_id: itemId, edition_date: '2026-12-04' } });
  assert.equal(detail.data.action, 'view_editorial'); assert.equal(detail.data.itemId, itemId); assert.equal(detail.data.editionDate, '2026-12-04');
});

test('WinTips journals without a valid exact item/category and calendar date have no CTA', () => {
  for (const extra of [{ editionId: '333333333333333333333333' },
    { categoryId: 'bad', editionDate: '2026-12-04' }, { categoryId: '222222222222222222222222', editionDate: '2026-02-31' },
    { itemId: 'bad', editionDate: '2026-12-04' }, { itemId: '333333333333333333333333' }]) {
    const m = build({ ...notification, extra: { action: 'typo', native_action: 'journal', button_text: 'Read', ...extra } },
      { ...target, nativeNotificationActionsVersion: 2 });
    assert.equal(m.data.native_action, 'info'); assert.equal(m.data.native_button_label, undefined);
  }
});

test('business action wins over a conflicting native hint; fallback native hint also supplies the Flutter action', () => {
  const conflicting = build({ ...notification, extra: { action: 'view_ticket', ticket_id: 'coupon-exact', native_action: 'subscribe' } });
  assert.equal(conflicting.data.native_action, 'ticket'); assert.equal(conflicting.data.action, 'view_ticket');
  const unknown = build({ ...notification, extra: { action: 'typo', native_action: 'subscribe' } });
  assert.equal(unknown.data.native_action, 'subscribe'); assert.equal(unknown.data.action, 'view_subscription');
  for (const action of ['constructor', '__proto__', 'toString']) {
    const m = build({ ...notification, extra: { action, native_action: 'subscribe' } });
    assert.equal(m.data.native_action, 'subscribe'); assert.equal(m.data.action, 'view_subscription');
  }
  const result = build({ ...notification, extra: { action: 'view_ticket_results', ticket_id: 'coupon-exact', native_action: 'subscribe', vip: true } });
  assert.equal(result.data.native_action, 'ticket'); assert.equal(result.data.action, 'view_ticket_results'); assert.equal(result.data.native_access, 'public');
});

const preview = [{ home: { name: 'France', logo: 'https://media.example.com/fr.png' },
  away: { name: 'Italie', logo: 'https://media.example.com/it.png' }, startsAt: '2026-12-04T19:45:00Z', competition: 'League',
  pick: 'PRIVATE PICK', odds: 99, event: { name: 'PRIVATE EVENT' }, analysis: 'PRIVATE ANALYSIS' }];

test('public preview retains only fixture names/badges/time; untrusted native keys cannot inject protected content', () => {
  const m = build({ ...notification, publicPreview: preview, extra: { ...notification.extra, native_preview: 'PRIVATE INJECTION', native_image: 'https://localhost/private.png' } });
  const rows = JSON.parse(m.data.native_preview);
  assert.equal(rows.length, 1); assert.equal(rows[0].homeName, 'France'); assert.equal(rows[0].awayLogo, preview[0].away.logo);
  assert.equal(rows[0].startsAt, '2026-12-04T19:45:00.000Z');
  assert.doesNotMatch(JSON.stringify(m), /PRIVATE|"odds"|"pick"|"analysis"/u);
  assert.equal(m.data.native_image, undefined);
});

test('media is optional, HTTPS-only and never blocks delivery or transport budget', async () => {
  const api = actions();
  for (const url of ['http://example.com/a.png', 'https://127.0.0.1/a.png', 'https://localhost/a.png', 'https://u:p@example.com/a.png', 'https://example.com/a.png?token=secret']) assert.equal(api.publicImage(url), '');
  assert.equal(await api.enrichPublicPreview(notification, { load: async () => { throw new Error('outage'); } }), notification);
  const m = build({ ...notification, publicPreview: Array.from({ length: 20 }, () => ({ homeName: 'A'.repeat(1000), awayName: 'B'.repeat(1000) })) });
  assert.ok(Buffer.byteLength(JSON.stringify(m.data)) <= 3800);
});

test('localized button_text reaches Flutter as a selected string for legacy, v1 and v2 targets', () => {
  for (const version of [undefined, 0, 1, 2]) for (const language of ['fr', 'en']) {
    const m = build({ ...notification, extra: { action: 'rate_app', button_text: { fr: 'Donner mon avis', en: 'Leave a review' } } },
      { ...target, language, nativeNotificationActionsVersion: version });
    assert.equal(m.data.button_text, language === 'en' ? 'Leave a review' : 'Donner mon avis');
  }
});
