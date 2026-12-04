 'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildFcmMessage } = require('../src/api/services/push/payloadBuilder');
for (const language of ['fr', 'en']) for (const version of [0, 1, 2]) {
  test('localized image reaches Android capability ' + version + ' / ' + language, () => {
    const images = { fr: 'https://example.com/offre-fr.png', en: 'https://example.com/offer-en.png' };
    const notification = { id: 'synthetic-only', title: {fr: 'Offre', en: 'Offer'}, body: 'Test', publicImage: images, extra: {action:'view_subscription'} };
    const payload = buildFcmMessage(notification, { platform: 'android', language, nativeNotificationActionsVersion: version, fcmToken:'no-send', msgId:'no-send' });
    if (version === 0) assert.equal(payload.android.notification.imageUrl, images[language]);
    else assert.equal(payload.data.native_image, images[language]);
  });
}
test('unsafe image stays absent from a legacy Android notification', () => {
  const payload = buildFcmMessage({id:'test',title:'Test',body:'Test',publicImage:'http://localhost/private.png'}, {platform:'android',language:'fr',nativeNotificationActionsVersion:0,fcmToken:'no-send'});
  assert.equal(payload.android.notification.imageUrl, undefined);
});
