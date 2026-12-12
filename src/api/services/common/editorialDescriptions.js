'use strict';

const { compactEditorialDescription } = require('./compactEditorialDescription');
const { contextualDescription, contextualSnippet, factualLabel } = require('./editorialTeaser');

const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const market = /\b(?:our (?:pick|bet|selection)|notre (?:choix|pari|prono)|nos (?:choix|paris)|odds|handicaps?|btts|double chance|draw no bet|bookmakers?|bet on|place (?:a|your) bet|pariez|miser|misez|misons|will (?:win|beat|score|draw)|should (?:win|beat|score)|to win|gagnera|gagneront|battront|battra|marquera|marqueront|s imposera|s imposeront|guaranteed (?:win|profit)|gain garanti|score exact|correct score|surebet|banker)\b|\b(?:over|under)\s+\d/u;
const events = rows => rows.flatMap(row => {
  const item = row.payload || row;
  return [item, ...events(Array.isArray(item.legs) ? item.legs : [])];
});

function publicLong(value, rows, strictSelections = false) {
  if (typeof value !== 'string' || !value.trim() || [...value].length > 2400 || /[<>\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
      || /\bcotes?\b/iu.test(value) || market.test(normalize(value))) return null;
  const normalized = ' ' + normalize(value) + ' ';
  const labels = events(rows).flatMap(item => Object.values(item.selection?.label || {}))
    .filter(label => typeof label === 'string').map(normalize)
    .filter(label => label && (strictSelections || label.split(' ').length >= 2));
  if (labels.some(label => normalized.includes(' ' + label + ' '))) return null;
  const orderedSelections = events(rows).map(item => item.selection?.orderedNumbers)
    .filter(numbers => Array.isArray(numbers) && numbers.length >= 2 && numbers.every(Number.isSafeInteger));
  if (orderedSelections.some(numbers => normalized.includes(' ' + numbers.join(' ') + ' '))) return null;
  // Horse names remain inside the protected race reader, even if a generated
  // contextual hook inadvertently names a selected runner without saying pick.
  const horses = events(rows).flatMap(item => item.kind === 'horse_racing' ? item.race?.runners || [] : [])
    .map(runner => typeof runner.name === 'string' ? normalize(runner.name) : '').filter(name => name.length >= 3);
  if (horses.some(name => normalized.includes(' ' + name + ' '))) return null;
  return value;
}

function sourceLong(rows, language, publicPreview = false) {
  // Public articles can lack participant metadata. Never turn their private
  // source title into a contextual label; keep the complete summary sentence.
  const parts = publicPreview ? events(rows).slice(0, 3).map(item => {
    const label = item.race || item.teams ? factualLabel(item, language) : '';
    return [label, contextualSnippet(item, language)].filter(Boolean).join(' \u00b7 ');
  }).filter(Boolean) : null;
  const contextual = publicLong(publicPreview ? parts.join(' \u2022 ') : contextualDescription(rows, language), rows, publicPreview);
  if (contextual) return contextual;
  const chosen = [];
  for (const row of rows.slice(0, 3)) {
    const item = row.payload || row;
    const label = item.race || item.teams || item.kind === 'combine' ? factualLabel(item, language) : '';
    if (label && [...[...chosen, label].join(' • ')].length <= 2400) chosen.push(label);
  }
  return publicLong(chosen.join(' • '), rows, publicPreview);
}

function completePublicSummary(value, language) {
  if (typeof value !== 'string') return '';
  // Source summaries are byte/character prefixes of the full reader. Intl's
  // last segment can therefore be an unfinished word, not a whole sentence.
  return [...new Intl.Segmenter(language, { granularity: 'sentence' }).segment(value)]
    .map(part => part.segment.trim())
    .filter(sentence => /[.!?]["'\u2019\u201d\u00bb)\]]*$/u.test(sentence) && !/\.\.\.|\u2026/u.test(sentence))
    .join(' ');
}

function publicNativeRace(item) {
  // The native text transport retains no structured race. Recover only its
  // public course identity, bound to the exact dated publisher URL and ID.
  // Never read its headline, summary, analysis or horse selection for this.
  if (item.source !== 'rdj_turf_quinte' || item.kind !== 'article' || item.sport?.key !== 'horse_racing') return null;
  const course = item.competition?.name;
  if (typeof course !== 'string' || !course.trim() || course.length > 180 || /[<>\p{Cc}\p{Cf}\p{Cs}]/u.test(course)) return null;
  let url;
  try { url = new URL(item.sourceUrl); } catch (_) { return null; }
  if (url.protocol !== 'https:' || !['www.ruedesjoueurs.com', 'ruedesjoueurs.com'].includes(url.hostname) ||
      url.username || url.password || url.port || url.search || url.hash) return null;
  const match = /^\/turf\/pronostic-turf\/course\/(\d{2})-(\d{2})-(\d{4})\/R([1-9]\d?)\/C([1-9]\d?)\/(prix-[a-z]+(?:-[a-z]+)*)\.html$/i.exec(url.pathname);
  if (!match) return null;
  const [, day, month, year, meeting, race, slug] = match;
  const date = `${year}-${month}-${day}`;
  if (item.editionDate !== date || item.sourceId !== `${date}-R${meeting}C${race}`) return null;
  return { name: slug.split('-').map(word => word[0].toUpperCase() + word.slice(1).toLowerCase()).join(' '),
    racecourse: course.trim(), meetingNumber: Number(meeting), raceNumber: Number(race) };
}

function withoutPrivateAnalysis(item) {
  // Deliberately project only the inputs used by the public copy renderers.
  // A raw title (including a short pick such as "1X") and unknown fields are
  // not public participant metadata and must never become a fallback label.
  const { kind, sourceId, teams, race, summary, selection } = item;
  const nativeRace = publicNativeRace(item);
  // A native Quinté summary is itself horse commentary. Use course facts only,
  // even when that commentary happens to fit the football context grammar.
  const publicSummary = item.source === 'rdj_turf_quinte' ? {} : {
    fr: completePublicSummary(summary?.fr, 'fr'), en: completePublicSummary(summary?.en, 'en') };
  return { kind: nativeRace ? 'horse_racing' : kind, sourceId, teams, race: nativeRace || race, summary: publicSummary, selection,
    ...(Array.isArray(item.legs) ? { legs: item.legs.map(withoutPrivateAnalysis) } : {}) };
}

function publicShort(rows, language, copy, teaser, fallback) {
  const whole = value => {
    const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
    return text && [...text].length <= 140 && !/\.\.\.|\u2026/u.test(text) ? publicLong(text, rows, true) : null;
  };
  const generic = language === 'en' ? 'The matches and analysis in this edition.' : 'Les rencontres et analyses de cette édition.';
  const authored = whole(teaser?.body?.[language]) || (copy && whole(compactEditorialDescription(rows, language, copy)));
  if (authored && authored !== generic) return authored;
  // A first article without a usable hook must not hide a later public one.
  // Select a complete, screened sentence; never truncate it to fit a card.
  for (const item of events(rows)) {
    if (!whole(contextualSnippet(item, language))) continue;
    const contextual = whole(compactEditorialDescription([{ payload: item }], language));
    if (contextual && contextual !== generic) return contextual;
  }
  // Names of actual participants are useful when no whole short context fits.
  // No raw source title is considered, including in nested combine legs.
  for (const item of events(rows)) {
    if (!item.race && !item.teams) continue;
    const label = factualLabel(item, language);
    if (typeof label === 'string' && [...label].length <= 140 && publicLong(label, rows)) return label;
  }
  return whole(fallback) || generic;
}

// copy and teaser have already passed their existing immutable item bindings.
// Both descriptions are public copy, never an alternative to reader access.
// Locked storefronts can use screened public summaries/copy, but never extract
// a contextual sentence from the private analysis as a fallback.
function editorialDescriptionFields(rows, lang = 'fr', copy = null, teaser = null, { fallback = null, publicPreview = false } = {}) {
  if (publicPreview) {
    // Native horse text has no structured runners against which to screen
    // optional generated copy. Its locked preview is course facts only.
    if (rows.some(row => (row.payload || row).source === 'rdj_turf_quinte' && (row.payload || row).kind === 'article')) {
      copy = null; teaser = null;
    }
    rows = rows.map(row => row.payload
      ? { ...row, payload: withoutPrivateAnalysis(row.payload) } : withoutPrivateAnalysis(row));
  }
  const language = lang === 'en' ? 'en' : 'fr';
  const empty = language === 'en' ? 'This edition is not available yet.' : 'Cette edition n’est pas encore disponible.';
  const candidate = (teaser ? teaser.body[language] : compactEditorialDescription(rows, language, copy)) || fallback || empty;
  // A public teaser can be independently authored. Apply the same racing
  // number/runner and sourced-pick screening as the longer storefront text.
  const description = publicPreview ? publicShort(rows, language, copy, teaser, fallback) : candidate;
  const longDescription = publicLong(copy?.body?.[language], rows, publicPreview) || sourceLong(rows, language, publicPreview) || description;
  return { description, editorialDescription: description, shortDescription: description, longDescription };
}

module.exports = { editorialDescriptionFields };
