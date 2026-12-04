'use strict';
const { publicPreview } = require('../push/nativeNotificationActions');
const objectId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const deployment = require('../push/appContext');
const localized = (value, lang) => typeof value === 'string' ? value : value?.[lang] || value?.fr || value?.en || '';
// Navigation identity only. Access is deliberately decided by the existing
// protected coupon reader; the marketing-winner exception has its own reader.
function createCouponNotificationTargetService({ Ticket, Category, Prediction } = {}) {
  return { async get({ appId, ticketId, lang = 'fr' }) {
    if (appId !== deployment.appId() || !objectId(ticketId) || !['fr', 'en'].includes(lang)) return null;
    Ticket ||= require('../../models/common/Ticket');
    Category ||= require('../../models/common/Category');
    Prediction ||= require('../../models/common/Prediction');
    const ticket = await Ticket.findOne({ _id: ticketId, isVisible: true, status: { $ne: 'draft' } })
      .select('_id category date closingAt status').maxTimeMS(1000).lean();
    if (!ticket) return null;
    const category = await Category.findOne({ _id: ticket.category, isActive: true })
      .select('_id name description icon isVip isActive accessGate editorialSource catalogueArchived').maxTimeMS(1000).lean();
    // This preview feeds the current legacy catalogue reader. Migrated or
    // archived categories are absent there: never turn their old push into
    // an unrelated subscription request. Verified winners use another route.
    if (!category || category.editorialSource || category.catalogueArchived === true) return null;
    const filter = { ticket: ticket._id };
    const totalPredictions = await Prediction.countDocuments(filter).maxTimeMS(1000);
    const rows = await Prediction.find(filter)
      .select('matchData.teams matchData.homeTeam matchData.awayTeam matchData.league matchData.competition matchData.date matchData.fixture.date')
      .sort({ 'matchData.date': 1, _id: 1 }).limit(2).maxTimeMS(1000).lean();
    const gated = category.accessGate?.type === 'ad_reward' && Array.isArray(category.accessGate.options) && category.accessGate.options.length > 0;
    return { category: { id: String(category._id), name: localized(category.name, lang),
      description: localized(category.description, lang), icon: category.icon || '', isVip: category.isVip === true, isActive: true },
      coupon: { id: String(ticket._id), date: ticket.date, closingAt: ticket.closingAt, status: ticket.status,
        totalPredictions, accessMode: category.isVip ? 'vip' : gated ? 'ad_reward' : 'free' }, preview: publicPreview(rows) };
  } };
}
module.exports = { createCouponNotificationTargetService };
