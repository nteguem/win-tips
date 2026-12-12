'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createEditorialService } = require('../src/api/services/common/editorialService');
const { publicArtworkUrl } = require('../src/api/services/common/editorialProtectedPreview');
const { editorialDescriptionFields } = require('../src/api/services/common/editorialDescriptions');

const date = '2026-12-12', categoryId = 'a'.repeat(24), itemId = 'b'.repeat(24);
// Actual publisher matchup template inspected on 12 December: two club crests
// and participant names only, with no pick or odds drawn on the image.
const poster = 'https://img.ruedesjoueurs.com/images/pronostic-match/5868170-visuel-2a754dfa.jpg';
const clone = value => JSON.parse(JSON.stringify(value));
function fixture() {
  const category = { _id: categoryId, isActive: true, isVip: false,
    editorialSource: 'rdj_petit_journal', name: { fr: 'Analyse du jour', en: 'Daily Analysis' } };
  const payload = { source: 'rdj_petit_journal', sourceId: 'match-1', editionDate: date,
    sourceUrl: 'https://publisher.invalid/PRIVATE_SOURCE', kind: 'article',
    title: { fr: 'SECRET_PICK', en: 'SECRET_PICK' }, startsAtUtc: null, status: 'unknown',
    summary: { fr: 'Villarreal reste sur 4 victoires.', en: 'Villarreal are back after 4 victories.' },
    sport: { key: 'football', name: 'Football' },
    teams: { home: { name: 'Villarreal', logo: 'https://img.ruedesjoueurs.com/img/home.png' },
      away: { name: 'Rayo Vallecano', logo: 'https://img.ruedesjoueurs.com/img/away.png' } },
    artworkUrl: poster, selection: { label: { fr: 'SECRET_PICK', en: 'SECRET_PICK' }, odds: 1.8 },
    analysis: { fr: [{ heading: 'PRIVATE_ANALYSIS', paragraphs: ['Villarreal retrouve son public PRIVATE_ANALYSIS.', 'SECRET_PICK'] }],
      en: [{ heading: 'PRIVATE_ANALYSIS', paragraphs: ['Villarreal are back with their fans PRIVATE_ANALYSIS.', 'SECRET_PICK'] }] } };
  const row = { _id: itemId, categoryId, source: payload.source, sourceId: payload.sourceId,
    editionDate: date, isPublished: true, payload };
  const rows = [row];
  const offers = [{ durationMinutes: 60, adsRequired: 2 }];
  const repo = { categories: async () => [category], category: async () => category,
    items: async () => rows, item: async () => row, copies: async () => [],
    availableDates: async () => [date], reviewSummaries: async () => [], openingCounts: async () => [],
    hasAnySubscription: async () => false, hasCategoryAccess: async () => false,
    gate: async () => ({ gated: true, locked: true, offers,
      state: { status: 'in_progress', verifiedCount: 0, adsRequired: 2 }, unlockCount: 0 }) };
  return { row, rows, service: createEditorialService({ repository: repo, clock: () => new Date(date + 'T12:00:00Z') }) };
}
function noProtectedContent(value) {
  assert.doesNotMatch(JSON.stringify(value), /SECRET_PICK|PRIVATE_ANALYSIS|PRIVATE_SOURCE|"selection"|"selectionPreview"|"analysis"|"payload"|"sourceUrl"|"odds"/);
}

for (const lang of ['fr', 'en']) test(`${lang}: locked library/feed/detail retain public poster and screened presentation`, async () => {
  const f = fixture(), before = clone(f.row);
  const cards = [(await f.service.library({ lang })).categories[0],
    (await f.service.feed({ lang })).categories[0], await f.service.edition(categoryId, date, { lang })];
  for (const card of cards) {
    assert.equal(card.locked, true); assert.equal(card.requiresAuth, true); assert.equal(card.gate.type, 'ad_reward');
    const item = (card.previewItems || card.items)[0];
    assert.equal(item.artworkUrl, poster); assert.equal(item.teams.home.name, 'Villarreal');
    assert.match(card.description, lang === 'fr' ? /reste sur 4 victoires/ : /are back after 4 victories/);
    assert.equal(card.shortDescription, card.description); assert.equal(card.editorialDescription, card.description);
    assert(card.longDescription.includes('Villarreal')); noProtectedContent(card);
  }
  assert.equal(cards[2].selectionPreviewsAvailable, false); assert.equal(cards[2].inlineSelectionsComplete, false);
  await assert.rejects(f.service.content(categoryId, date, { lang }), { statusCode: 401, errorCode: 'AUTH_TOKEN_MISSING' });
  await assert.rejects(f.service.analysis(itemId, { lang }), { statusCode: 401, errorCode: 'AUTH_TOKEN_MISSING' });
  assert.deepEqual(f.row, before);
});

test('A member still receives no picks or private analysis, and content remains forbidden until the grant', async () => {
  const f = fixture(), user = { _id: 'c'.repeat(24) };
  const detail = await f.service.edition(categoryId, date, { user });
  assert.equal(detail.requiresAuth, false); assert.equal(detail.locked, true); noProtectedContent(detail);
  await assert.rejects(f.service.content(categoryId, date, { user }), { statusCode: 403, errorCode: 'RESOURCE_LOCKED' });
});

test('Private contextual analysis is never used when the public summary is absent or contains a pick', async () => {
  for (const summary of [{ fr: '', en: '' }, { fr: 'Notre prono : SECRET_PICK.', en: 'Our pick: SECRET_PICK.' }]) {
    const f = fixture(); f.row.payload.summary = summary;
    for (const lang of ['fr', 'en']) {
      const detail = await f.service.edition(categoryId, date, { lang });
      noProtectedContent(detail);
      assert.equal(detail.description, 'Villarreal — Rayo Vallecano');
      assert.equal(detail.longDescription, detail.description);
    }
  }
});

test('Only the reviewed publisher matchup artwork family is public while locked', () => {
  const payload = fixture().row.payload;
  assert.equal(publicArtworkUrl(payload), poster);
  for (const artworkUrl of [
    'https://images.invalid/SECRET_PICK.png',
    'https://img.ruedesjoueurs.com/images/pronostic-match/5868170-tip.png',
    'https://img.ruedesjoueurs.com/images/pronostic-match/5868170-visuel-2a754dfa.jpg?pick=SECRET_PICK',
    'https://img.ruedesjoueurs.com.evil.invalid/images/pronostic-match/5868170-visuel-2a754dfa.jpg',
    'https://user@img.ruedesjoueurs.com/images/pronostic-match/5868170-visuel-2a754dfa.jpg',
    'http://img.ruedesjoueurs.com/images/pronostic-match/5868170-visuel-2a754dfa.jpg',
  ]) assert.equal(publicArtworkUrl({ ...payload, artworkUrl }), null);
  assert.equal(publicArtworkUrl({ ...payload, source: 'wintips_daily_vip' }), null);
  assert.equal(publicArtworkUrl({ ...payload, teams: undefined }), null);
});

test('Locked racing marketing rejects picked runners and ordered numbers even in a public teaser', () => {
  const row = { payload: { kind: 'horse_racing', race: { name: 'Prix Public', racecourse: 'Vincennes',
    meetingNumber: 1, raceNumber: 4, runners: [{ number: 4, name: 'PRIVATE_RUNNER' }] },
    selection: { label: { fr: 'Selection source', en: 'Source selection' }, orderedNumbers: [4, 2, 9] },
    analysis: { fr: [{ paragraphs: ['PRIVATE_ANALYSIS'] }] } } };
  for (const text of ['PRIVATE_RUNNER retrouve la forme.', 'Les numeros 4 – 2 – 9 du jour.']) {
    const result = editorialDescriptionFields([row], 'fr', null, { body: { fr: text } }, { publicPreview: true });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_RUNNER|PRIVATE_ANALYSIS|4 – 2 – 9/);
    assert.match(result.description, /Prix Public/);
  }
});

for (const lang of ['fr', 'en']) test(`${lang}: a later public context replaces a first article without teams or a usable summary`, async () => {
  const f = fixture(), first = clone(f.row);
  first._id = 'd'.repeat(24); first.sourceId = first.payload.sourceId = 'first-without-context';
  delete first.payload.teams; delete first.payload.artworkUrl;
  first.payload.summary = { fr: '', en: '' };
  first.payload.title = { fr: '1X', en: '1X' };
  first.payload.selection.label = { fr: '1X', en: '1X' };
  f.rows.unshift(first);
  for (const card of [(await f.service.library({ lang })).categories[0],
    (await f.service.feed({ lang })).categories[0], await f.service.edition(categoryId, date, { lang })]) {
    assert.match(card.description, lang === 'fr' ? /reste sur 4 victoires/ : /are back after 4 victories/);
    assert.doesNotMatch(card.description, /Les rencontres et analyses|The matches and analysis|1X/);
    assert(card.longDescription.includes('Villarreal')); noProtectedContent(card);
  }
});

for (const lang of ['fr', 'en']) test(`${lang}: an article and combine leg without teams cannot expose a short pick through its raw title`, async () => {
  for (const combine of [false, true]) {
    const f = fixture(), item = clone(f.row.payload);
    delete item.teams; delete item.artworkUrl;
    item.title = { fr: '1X', en: '1X' }; item.caption = '1X';
    item.selection.label = { fr: '1X', en: '1X' };
    f.row.payload = combine ? { ...item, kind: 'combine', legs: [item] } : item;
    for (const card of [(await f.service.library({ lang })).categories[0],
      (await f.service.feed({ lang })).categories[0], await f.service.edition(categoryId, date, { lang })]) {
      assert.doesNotMatch(JSON.stringify(card), /1X/); noProtectedContent(card);
      assert.match(card.longDescription, /Villarreal/);
    }
    for (const generated of [
      { copy: { body: { [lang]: '1X' } } },
      { teaser: { body: { [lang]: '1X' } } },
    ]) {
      const fields = editorialDescriptionFields([f.row], lang, generated.copy, generated.teaser, { publicPreview: true });
      assert.doesNotMatch(JSON.stringify(fields), /1X/);
    }
  }
});

test('A long public context remains whole in the long field and uses real teams as the short fallback in FR and EN', () => {
  const f = fixture();
  f.row.payload.summary = {
    fr: 'Villarreal reste sur 4 victoires consécutives après une série très régulière à domicile, avec un groupe au complet et une dynamique collective positive.',
    en: 'Villarreal are back after 4 victories in a very consistent home run, with their full squad and a positive collective momentum across the entire group.',
  };
  for (const lang of ['fr', 'en']) {
    assert([...f.row.payload.summary[lang]].length > 140); assert([...f.row.payload.summary[lang]].length <= 160);
    const fields = editorialDescriptionFields([f.row], lang, null, null, { publicPreview: true });
    assert.equal(fields.shortDescription, 'Villarreal — Rayo Vallecano');
    assert(fields.longDescription.endsWith(f.row.payload.summary[lang]));
    assert.doesNotMatch(fields.shortDescription, /\.\.\.|\u2026/);
  }
});

for (const lang of ['fr', 'en']) test(`${lang}: a source summary cut inside a word never becomes public presentation`, async () => {
  const f = fixture();
  f.row.payload.summary = {
    fr: "Villarreal a remporté ses deux précédents matchs en Liga, à l'extérieur co",
    en: 'Villarreal have won their previous two matches in La Liga, away fr',
  };
  const before = clone(f.row);
  for (const card of [(await f.service.library({ lang })).categories[0],
    (await f.service.feed({ lang })).categories[0], await f.service.edition(categoryId, date, { lang })]) {
    assert.equal(card.description, 'Villarreal — Rayo Vallecano');
    assert.equal(card.longDescription, card.description); noProtectedContent(card);
  }
  assert.deepEqual(f.row, before);
});

test('A complete public source sentence is retained while its following truncated sentence is removed', () => {
  const f = fixture();
  const whole = { fr: 'Villarreal reste sur 4 victoires.', en: 'Villarreal are back after 4 victories.' };
  f.row.payload.summary = {
    fr: whole.fr + ' Villarreal a remporté ses deux précédents matchs en Liga, à l\'extérieur co',
    en: whole.en + ' Villarreal have won their previous two matches in La Liga, away fr',
  };
  for (const lang of ['fr', 'en']) {
    const fields = editorialDescriptionFields([f.row], lang, null, null, { publicPreview: true });
    assert(fields.description.endsWith(whole[lang])); assert(fields.longDescription.endsWith(whole[lang]));
    assert.doesNotMatch(JSON.stringify(fields), /away fr|extérieur co/);
  }
});

for (const lang of ['fr', 'en']) test(`${lang}: native Quinté presentation uses the real dated course facts and no horse commentary`, async () => {
  const f = fixture();
  Object.assign(f.row, { source: 'rdj_turf_quinte', sourceId: date + '-R1C4' });
  Object.assign(f.row.payload, { source: f.row.source, sourceId: f.row.sourceId,
    sourceUrl: 'https://www.ruedesjoueurs.com/turf/pronostic-turf/course/12-12-2026/R1/C4/prix-octave-douesnel.html',
    sport: { key: 'horse_racing', name: 'Courses hippiques' }, competition: { name: 'Vincennes' },
    summary: { fr: 'PRIVATE_RUNNER reste sur 4 victoires.', en: 'PRIVATE_RUNNER are back after 4 victories.' } });
  delete f.row.payload.teams; delete f.row.payload.artworkUrl;
  // This fixture's category must follow its actual source, as in production.
  const rows = [f.row], category = { _id: categoryId, isActive: true, isVip: false,
    editorialSource: 'rdj_turf_quinte', name: { fr: 'Quinté gratuit', en: 'Free Quinté' } };
  const repo = { categories: async () => [category], category: async () => category,
    items: async () => rows, item: async () => rows[0], copies: async () => [],
    availableDates: async () => [date], reviewSummaries: async () => [], openingCounts: async () => [],
    hasAnySubscription: async () => false, hasCategoryAccess: async () => false,
    gate: async () => ({ gated: true, locked: true, offers: [{ durationMinutes: 60, adsRequired: 2 }] }) };
  const service = createEditorialService({ repository: repo, clock: () => new Date(date + 'T12:00:00Z') });
  const before = clone(rows);
  for (const card of [(await service.library({ lang })).categories[0],
    (await service.feed({ lang })).categories[0], await service.edition(categoryId, date, { lang })]) {
    assert.equal(card.description, 'Prix Octave Douesnel · Vincennes · R1C4');
    assert.equal(card.longDescription, card.description); assert.equal(card.locked, true);
    assert.doesNotMatch(JSON.stringify(card), /PRIVATE_RUNNER/); noProtectedContent(card);
  }
  await assert.rejects(service.content(categoryId, date, { lang }), { statusCode: 401 });
  assert.deepEqual(rows, before);
});

test('Native Quinté metadata cannot come from another date, course identity, host or a title containing a pick', () => {
  const payload = { source: 'rdj_turf_quinte', sourceId: date + '-R1C4', editionDate: date,
    sourceUrl: 'https://www.ruedesjoueurs.com/turf/pronostic-turf/course/12-12-2026/R1/C4/prix-octave-douesnel.html',
    kind: 'article', sport: { key: 'horse_racing' }, competition: { name: 'Vincennes' },
    title: { fr: '1X', en: '1X' }, selection: { label: { fr: '1X', en: '1X' } } };
  for (const changed of [
    { sourceId: date + '-R1C5' }, { editionDate: '2026-12-11' }, { source: 'rdj_petit_journal' },
    { sourceUrl: payload.sourceUrl.replace('www.ruedesjoueurs.com', 'evil.invalid') },
    { sourceUrl: payload.sourceUrl + '?pick=1X' }, { sourceUrl: payload.sourceUrl.replace('prix-octave-douesnel', '1x') },
  ]) {
    const fields = editorialDescriptionFields([{ payload: { ...payload, ...changed } }], 'fr', null, null, { publicPreview: true });
    assert.doesNotMatch(JSON.stringify(fields), /Prix Octave Douesnel|R1C4|1X/);
  }
});

test('Locked native Quinté ignores optional horse commentary in generated copy and teaser', () => {
  const payload = { source: 'rdj_turf_quinte', sourceId: date + '-R1C4', editionDate: date,
    sourceUrl: 'https://www.ruedesjoueurs.com/turf/pronostic-turf/course/12-12-2026/R1/C4/prix-octave-douesnel.html',
    kind: 'article', sport: { key: 'horse_racing' }, competition: { name: 'Vincennes' },
    selection: { label: { fr: 'Sélection Quinté+', en: 'Quinté+ selection' } } };
  const body = { fr: 'PRIVATE_RUNNER reste sur 4 victoires.', en: 'PRIVATE_RUNNER are back after 4 victories.' };
  for (const lang of ['fr', 'en']) {
    const fields = editorialDescriptionFields([{ payload }], lang, { body }, { body }, { publicPreview: true });
    assert.equal(fields.description, 'Prix Octave Douesnel · Vincennes · R1C4');
    assert.equal(fields.longDescription, fields.description);
    assert.doesNotMatch(JSON.stringify(fields), /PRIVATE_RUNNER/);
  }
});
