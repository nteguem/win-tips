'use strict';
const { rewardConfigured } = require('../common/editorialProtectedPreview');
const validId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
module.exports = async function loadPublicNotificationPreview(target) {
  // Mono-tenant database. Never query another app or trust ownership from push data.
  if (validId(target.ticketId)) {
    const ticket = await require('../../models/common/Ticket').findOne({ _id: target.ticketId,
      isVisible: true, status: { $ne: 'draft' } }).select('_id category').maxTimeMS(250).lean();
    if (!ticket) return [];
    if (!await require('../../models/common/Category').findOne({ _id: ticket.category, isActive: true })
      .select('_id').maxTimeMS(250).lean()) return [];
    return require('../../models/common/Prediction').find({ ticket: ticket._id })
      .select('matchData.teams matchData.homeTeam matchData.awayTeam matchData.league matchData.competition matchData.date matchData.fixture.date')
      .sort({ 'matchData.date': 1, _id: 1 }).limit(2).maxTimeMS(250).lean();
  }
  if (!['journal', 'ticket', 'subscribe'].includes(target.action) || !validId(target.categoryId)) return [];
  const category = await require('../../models/common/Category').findOne({ _id: target.categoryId,
    isActive: true, catalogueArchived: { $ne: true } }).select('_id editorialSource isVip accessGate').maxTimeMS(250).lean();
  if (!category?.editorialSource) return [];
  const filter = { categoryId: category._id, source: category.editorialSource, isPublished: true,
    ...(target.editionDate ? { editionDate: target.editionDate } : {}),
    ...(validId(target.itemId) ? { _id: target.itemId } : {}) };
  // A category alone is not an edition: do not silently preview a different day.
  if (!filter.editionDate && !filter._id) return [];
  const rows = await require('../../models/common/EditorialItem').find(filter)
    .select('payload.kind payload.teams payload.programme payload.legs.teams payload.legs.startsAtUtc payload.legs.competition payload.competition payload.startsAtUtc payload.artworkUrl')
    .sort({ startsAtUtc: 1, _id: 1 }).limit(2).maxTimeMS(250).lean();
  const protectedCoupon = rewardConfigured(category);
  const payloads = rows.map(row => {
    const payload = row.payload || {};
    if (!protectedCoupon) return payload;
    const { artworkUrl, ...metadata } = payload;
    return metadata;
  });
  return { images: payloads.find(row => typeof row.artworkUrl === 'string')?.artworkUrl,
    preview: payloads.flatMap(row => row.kind === 'combine' ? row.legs || [] : row.kind === 'article'
      && Array.isArray(row.programme) && row.programme.length ? row.programme : [row]) };
};
