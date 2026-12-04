'use strict';

// This API is single-tenant: DB and identity come from deployment, never a request header.
const { businessWindow, calendarDay, safeWinner } = require('./winningCouponPolicy');
const { formatCouponPrediction } = require('./couponPredictionFormatter');
const objectId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
const deployment = require('../push/appContext');
const localized = (value, lang) => typeof value === 'string' ? value :
  (value?.[lang] || value?.fr || value?.en || '');

// A notification is a navigation hint. Only this fresh, tenant-scoped result
// check can publish a settled win, including one from an earlier calendar day.
// The yesterday-only home banner and normal protected reader remain unchanged.
async function getPublicWinningCoupon({ appId, ticketId, lang = 'fr', now, models }) {
  if (appId !== deployment.appId() || !objectId(ticketId) || !['fr', 'en'].includes(lang)) return null;
  const { Category, Ticket, Prediction } = models || {
    Category: require('../../models/common/Category'),
    Ticket: require('../../models/common/Ticket'),
    Prediction: require('../../models/common/Prediction'),
  };
  const clock = businessWindow(now);
  const ticket = await Ticket.findOne({ _id: ticketId,
    isVisible: true, result: 'won', status: { $ne: 'draft' },
  }).select('_id category title date closingAt isVisible result status createdAt updatedAt').lean();
  if (!ticket || ticket.date == null || ticket.closingAt == null) return null;
  const ticketDate = new Date(ticket.date);
  if (!Number.isFinite(ticketDate.getTime())) return null;
  const day = ticketDate.toISOString().slice(0, 10);
  if (day > clock.businessDate) return null;
  const category = await Category.findOne({ _id: ticket.category,
    isActive: true,
  }).select('_id name description icon successRate isActive isVip').lean();
  if (!category || typeof category.isVip !== 'boolean') return null;
  const predictions = await Prediction.find({ ticket: ticket._id })
    .select('_id ticket odds status sport event matchData').sort({ _id: 1 }).limit(5001).lean();
  if (predictions.length > 5000) return null;
  const start = calendarDay(day);
  const window = { ...clock, yesterdayDate: day, start,
    end: new Date(start.getTime() + 86400000) };
  const winner = safeWinner(ticket, category, predictions, window, category.isVip, lang);
  const closingAt = new Date(ticket.closingAt);
  if (!winner || !Number.isFinite(closingAt.getTime())) return null;
  // Short in-memory validity allows corrections/removal to take effect without
  // storing any public selections on disk or granting access to another ticket.
  return {
    publicResultScope: 'settled-win', generatedAt: clock.generatedAt,
    validUntil: new Date(new Date(clock.generatedAt).getTime() + 600000).toISOString(),
    ...winner,
    category: { id: winner.categoryId, name: winner.categoryName,
      description: localized(category.description, lang), icon: category.icon || '',
      successRate: category.successRate, isVip: category.isVip, isActive: true },
    ticket: { id: winner.id, categoryId: winner.categoryId,
      title: ticket.title, date: ticketDate.toISOString(), closingAt: closingAt.toISOString(),
      status: 'won', result: 'won', isVisible: true, locked: false, publicResult: true,
      totalPredictions: winner.totalPredictions, totalOdds: winner.totalOdds.toFixed(2),
      predictions: predictions.map(prediction => formatCouponPrediction(prediction, lang, false)),
      createdAt: ticket.createdAt, updatedAt: ticket.updatedAt },
  };
}
module.exports = { getPublicWinningCoupon };
