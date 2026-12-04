'use strict';
const { createCouponNotificationTargetService } = require('../../services/common/couponNotificationTargetService');
const deployment = require('../../services/push/appContext');
function createController({ service = createCouponNotificationTargetService() } = {}) {
  return async function couponNotificationTarget(req, res) {
    res.set('Cache-Control', 'no-store');
    try {
      const lang = req.query.lang || 'fr';
      const data = await service.get({ appId: deployment.appId(), ticketId: req.params.id, lang });
      if (!data) return res.status(404).json({ success: false, code: 'COUPON_UNAVAILABLE' });
      return res.json({ success: true, data });
    } catch (_) {
      return res.status(503).json({ success: false, code: 'COUPON_PREVIEW_UNAVAILABLE' });
    }
  };
}
module.exports = createController();
module.exports.createController = createController;
