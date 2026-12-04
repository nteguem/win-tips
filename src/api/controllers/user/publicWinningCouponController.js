'use strict';
const { getPublicWinningCoupon } = require('../../services/common/publicWinningCouponService');
const objectId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const deployment = require('../../services/push/appContext');
module.exports = async function publicWinningCoupon(req, res) {
  res.set('Cache-Control', 'no-store');
  if (!objectId(req.params.ticketId) ||
      (req.query.lang !== undefined && !['fr', 'en'].includes(req.query.lang))) {
    return res.status(400).json({ success: false, message: 'Invalid application, ticket or language' });
  }
  try {
    const data = await getPublicWinningCoupon({ appId: deployment.appId(), ticketId: req.params.ticketId,
      lang: req.query.lang || (req.headers?.['accept-language']?.slice(0, 2) === 'en' ? 'en' : 'fr') });
    if (!data) return res.status(404).json({ success: false, message: 'Winning coupon unavailable' });
    return res.json({ success: true, data });
  } catch (error) {
    console.error('[public-winning-coupon] unavailable', error.name);
    return res.status(503).json({ success: false, message: 'Results temporarily unavailable' });
  }
};
