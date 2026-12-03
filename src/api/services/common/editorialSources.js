// Fixed publisher catalogue; category selection stays under back-office control.
const SOURCES = Object.freeze([
  { key: 'wintips_daily_vip', label: 'Combiné du jour', description: 'Un coupon multisport, objectif de cote 3 à 3,5', access: 'vip', selectable: true, notificationsEnabled: true, url: 'https://www.sportytrader.com/pronostics/', kinds: ['combine'], constraints: { minEvents: 3, maxEvents: 3, minTotalOdds: 3, maxTotalOdds: 3.5, minLegOdds: 1.4, maxLegOdds: 1.6, earliestKickoffUtc: '12:00' } },
  { key: 'rdj_petit_journal', label: 'Analyse du jour', description: 'Les matchs et analyses du jour', access: 'free', selectable: true, url: 'https://www.ruedesjoueurs.com/paris-sportifs/le-petit-journal.html', kinds: ['match', 'article'] },
  { key: 'rdj_nba', label: 'NBA du jour', description: 'Les rencontres NBA et leurs analyses', access: 'free', selectable: false, importEnabled: false, appEnabled: false, legacy: true, url: 'https://www.ruedesjoueurs.com/pronostics/nba-943387.html', kinds: ['match'], constraints: { sports: ['basketball'], competition: 'NBA' } },
  { key: 'rdj_tennis', label: 'Tennis du jour', description: 'Les rencontres de tennis et leurs analyses', access: 'free', selectable: false, importEnabled: false, appEnabled: false, legacy: true, url: 'https://www.ruedesjoueurs.com/pronostics/tennis.html', kinds: ['match'], constraints: { sports: ['tennis'] } },
  { key: 'rdj_turf_quinte', label: 'Le Quinté du Jour', description: 'Les courses, analyses et sélections du Quinté+', access: 'free', selectable: true, url: 'https://www.ruedesjoueurs.com/turf/pronostic-turf.html', kinds: ['horse_racing', 'article'] },
  { key: 'rdj_football_analysis', label: 'Sélection Expert', description: 'Des paris simples et leur analyse football', access: 'vip', selectable: true, url: 'https://www.ruedesjoueurs.com/pronostics/foot.html', kinds: ['match'] },
  { key: 'rdj_football_duo', label: 'Le Duo du Jour', description: 'Deux rencontres, une cote totale de 2 à 4', access: 'vip', selectable: true, url: 'https://www.ruedesjoueurs.com/actualites/paris-sportifs.html', kinds: ['combine'], constraints: { minEvents: 2, maxEvents: 2, minTotalOdds: 2, maxTotalOdds: 4 } },
  { key: 'rdj_football_goals', label: 'Combiné Buts', description: 'Deux ou trois rencontres sur les marchés de buts', access: 'vip', selectable: true, url: 'https://www.ruedesjoueurs.com/actualites/paris-sportifs.html', kinds: ['combine'], constraints: { minEvents: 2, maxEvents: 3, markets: ['btts', 'over_under_goals', 'team_goals'] } },
  { key: 'rdj_multisport_analysis', label: 'Expert Multisports', description: 'Des paris simples analysés en basket et volley', access: 'vip', selectable: true, url: 'https://www.ruedesjoueurs.com/pronostics.html', kinds: ['match'], constraints: { sports: ['basketball', 'volleyball'] } },
  // Keep historical identities in storage. Dedicated sports are disabled in
  // WinTips, including old Basket USA imports and saved activation mappings.
  { key: 'basketusa_nba', label: 'NBA du jour (archives)', access: 'free', selectable: false, importEnabled: false, appEnabled: false, legacy: true, url: 'https://www.basketusa.com/paris-sportifs/pronostics-nba/', kinds: ['match'], constraints: { sports: ['basketball'], competition: 'NBA' } },
  { key: 'rdj_football_combine', label: 'Combinés RDJ (ancien)', access: 'vip', selectable: false, legacy: true, url: 'https://www.ruedesjoueurs.com/actualites/paris-sportifs.html', kinds: ['combine'] },
].map(s => Object.freeze({ ...s, kinds: Object.freeze(s.kinds),
  ...(s.constraints ? { constraints: Object.freeze(Object.fromEntries(Object.entries(s.constraints).map(([key, value]) => [key, Array.isArray(value) ? Object.freeze(value) : value]))) } : {}),
})));

function failure(message, statusCode = 400, errorCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (errorCode) error.errorCode = errorCode;
  return error;
}

function sourceByKey(key) { return SOURCES.find(s => s.key === key) || null; }

function validateCategorySource(value, isVip) {
  if (value === null || value === undefined || value === '') return null;
  if (isVip !== undefined && typeof isVip !== 'boolean') throw failure('isVip doit etre un booleen');
  if (typeof value !== 'string' || !sourceByKey(value)) throw failure('Source editoriale inconnue');
  if (sourceByKey(value).access !== (isVip === true ? 'vip' : 'free')) {
    throw failure('La source doit correspondre au niveau gratuit ou VIP de la categorie');
  }
  return value;
}

function validateCategoryAssignment(value, isVip, previousSource = null) {
  const selected = validateCategorySource(value, isVip);
  if (selected && sourceByKey(selected).selectable === false && selected !== previousSource) {
    throw failure('Cette ancienne source ne peut plus etre affectee a une categorie');
  }
  return selected;
}

function containsEditorialField(value) {
  const protectedField = key => ['editorialSource', 'catalogueArchived', 'catalogueKey'].some(field => key === field || key.startsWith(field + '.'));
  if (typeof value === 'string') return protectedField(value);
  return !!(value && typeof value === 'object' && Object.entries(value).some(([key, child]) =>
    protectedField(key) || containsEditorialField(child)));
}

function validatePublisherUrl(value, source) {
  let url;
  try { url = new URL(value); } catch (_) { throw failure('URL RDJ invalide'); }
  if (source === 'basketusa_nba') {
    if (url.protocol !== 'https:' || url.hostname !== 'www.basketusa.com' || url.port || url.username || url.password ||
        url.search || url.pathname !== '/paris-sportifs/pronostics-nba/' || !/^#pari-[a-z0-9-]{1,150}$/.test(url.hash)) {
      throw failure('Une analyse NBA canonique Basket USA est requise');
    }
    return url.href;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'www.ruedesjoueurs.com' || url.port || url.username || url.password || url.search || url.hash) {
    throw failure('Une URL canonique HTTPS RueDesJoueurs est requise');
  }
  const patterns = {
    rdj_nba: /^\/pronostic\/[\w-]+-\d+\.html$/,
    rdj_tennis: /^\/pronostic\/[\w-]+-\d+\.html$/,
    rdj_petit_journal: /^\/paris-sportifs\/le-petit-journal(?:\/[\w-]+)?\.html$/,
    rdj_turf_quinte: /^\/turf\/pronostic-turf(?:\/course\/\d{2}-\d{2}-\d{4}\/R\d+\/C\d+\/[\w-]+|\/pronostics-quinte\/[\w-]+)?\.html$/,
    rdj_football_analysis: /^\/pronostic\/[\w-]+-\d+\.html$/,
    rdj_multisport_analysis: /^\/pronostic\/[\w-]+-\d+\.html$/,
    rdj_football_duo: /^\/(?:actualites\/paris-sportifs|paris-sportifs\/sport-news\/news-(?:betclic|pmu-sport|unibet|winamax-paris-sportifs))\/[\w-]+\.html$/,
    rdj_football_goals: /^\/(?:actualites\/paris-sportifs|paris-sportifs\/sport-news\/news-(?:betclic|pmu-sport|unibet|winamax-paris-sportifs))\/[\w-]+\.html$/,
    rdj_football_combine: /^\/(?:actualites\/paris-sportifs|paris-sportifs\/sport-news\/news-(?:betclic|pmu-sport|unibet|winamax-paris-sportifs))\/[\w-]+\.html$/,
  };
  if (!patterns[source] || !patterns[source].test(url.pathname)) throw failure('URL hors de la source editoriale selectionnee');
  return url.href;
}

// Only this explicit migration admits an older publisher under the same category.
// Import and notifications continue to require the category's current source.
const readableSources = category => category.editorialSource === 'rdj_nba' ? ['rdj_nba', 'basketusa_nba'] : [category.editorialSource];
const categoryAcceptsSource = (category, source) => readableSources(category).includes(source);
module.exports = { SOURCES, sourceByKey, validateCategorySource, validateCategoryAssignment, validatePublisherUrl, containsEditorialField, failure, readableSources, categoryAcceptsSource };
