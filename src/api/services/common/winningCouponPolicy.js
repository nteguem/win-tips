'use strict';

// Ticket.date is a calendar label stored in UTC, not the match/settlement time.
// Refresh that label at midnight in the product's Cameroon business calendar.
const BUSINESS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * BUSINESS_OFFSET_MS;

function calendarDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

function businessWindow(now = new Date()) {
  const current = new Date(now);
  if (!Number.isFinite(current.getTime())) throw new TypeError('Invalid clock');
  const businessDate = new Date(current.getTime() + BUSINESS_OFFSET_MS).toISOString().slice(0, 10);
  const today = calendarDay(businessDate);
  const start = new Date(today.getTime() - DAY_MS);
  return {
    businessDate, yesterdayDate: start.toISOString().slice(0, 10),
    generatedAt: current.toISOString(),
    validUntil: new Date(today.getTime() + DAY_MS - BUSINESS_OFFSET_MS).toISOString(),
    start, end: today,
  };
}

function safeWinner(ticket, category, predictions, window, isVip, lang) {
  if (!ticket || !category || ticket.isVisible !== true || ticket.result !== 'won' ||
      ticket.status === 'draft' || category.isActive !== true || category.isVip !== isVip ||
      !Array.isArray(predictions) || !predictions.length) return null;
  if (ticket.date == null) return null;
  const date = new Date(ticket.date);
  if (!Number.isFinite(date.getTime()) || date < window.start || date >= window.end) return null;
  let totalOdds = 1;
  for (const prediction of predictions) {
    // A stale ticket result, an unfinished leg or a void leg must not overstate a win.
    if (prediction.status !== 'won' || typeof prediction.odds !== 'number' ||
        !Number.isFinite(prediction.odds) || prediction.odds < 1) return null;
    // The public result must describe an actual, already-started event. A won
    // manual correction may retain an old match status, but never a future date.
    if (prediction.matchData?.date == null) return null;
    const kickoff = new Date(prediction.matchData.date);
    if (!Number.isFinite(kickoff.getTime()) || kickoff > new Date(window.generatedAt)) return null;
    totalOdds *= prediction.odds;
  }
  totalOdds = Number(totalOdds.toFixed(2)); // Same published odds as the coupon API.
  if (!Number.isFinite(totalOdds) || totalOdds <= 1) return null;
  const categoryName = typeof category.name === 'string' ? category.name :
    (category.name?.[lang] || category.name?.fr || category.name?.en);
  if (typeof categoryName !== 'string' || !categoryName.trim()) return null;
  return {
    id: String(ticket._id), categoryId: String(category._id), categoryName,
    totalOdds, date: window.yesterdayDate, isVip, status: 'won', isVisible: true,
    totalPredictions: predictions.length,
  };
}


module.exports = { businessWindow, calendarDay, safeWinner };
