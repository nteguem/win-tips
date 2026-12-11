'use strict';

const { sourceByKey } = require('./editorialSources');
const { sourcePresentation } = require('./editorialProductNames');

function rewardConfigured(category) {
  return category?.isVip === false && category?.accessGate?.type === 'ad_reward' &&
    Array.isArray(category.accessGate.options) && category.accessGate.options.length > 0;
}

function rewardLocked(category, state) {
  return category?.isVip === false && state?.locked === true && state?.gate?.type === 'ad_reward';
}

function publicEventTitle(payload, lang = 'fr') {
  if (payload?.teams?.home?.name && payload?.teams?.away?.name) {
    return `${payload.teams.home.name} — ${payload.teams.away.name}`;
  }
  if (payload?.race) return [payload.race.name, payload.race.racecourse].filter(Boolean).join(' · ');
  if (Array.isArray(payload?.legs)) {
    return payload.legs.map(leg => publicEventTitle(leg, lang)).filter(Boolean).join(' / ');
  }
  return sourcePresentation(sourceByKey(payload?.source), lang)?.label || (lang === 'en' ? 'Today’s coupon' : 'Coupon du jour');
}

function protectedDescriptionFields(items, lang) {
  // Text in source titles, summaries, generated copy and artwork can carry a
  // pick. While this gate is locked use event facts only, never infer safety
  // from a keyword filter. Team and competition badges stay public.
  const description = items.slice(0, 3).map(row => publicEventTitle(row.payload, lang)).filter(Boolean).join(' · ') ||
    (lang === 'en' ? 'Discover all this coupon’s picks.' : 'Découvre tous les pronostics de ce coupon.');
  return { description, editorialDescription: description, shortDescription: description, longDescription: description };
}

module.exports = { rewardConfigured, rewardLocked, publicEventTitle, protectedDescriptionFields };
