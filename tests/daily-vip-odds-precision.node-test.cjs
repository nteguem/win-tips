const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeDailyVip, POLICY, SOURCE } = require('../src/api/services/common/dailyVipValidation');
const { validateBatch } = require('../src/api/services/common/editorialValidation');

// Owner policy (2026-12-14): exactly three legs, each 1.30-1.90, total 3-4.
const edition = '2026-11-19';
function fixture(odds = [1.425, 1.5, 1.52], totalOdds = 3.25) {
  const legs = odds.map((odd, index) => {
    const id = 10001 + index, predictionUrl = `https://www.sportytrader.com/pronostics/test-${id}/`;
    return { source: SOURCE, sourceId: `sp${id}`, sourceUrl: predictionUrl,
      editionDate: edition, kind: 'match', status: 'upcoming',
      title: { fr: `Equipe ${index} A - Equipe ${index} B`, en: `Team ${index} A - Team ${index} B` },
      summary: { fr: '', en: '' }, analysis: { fr: [], en: [] },
      startsAtUtc: `${edition}T${19 + index}:00:00.000Z`, sport: { key: 'football', name: 'Football' },
      competition: { name: 'Competition' },
      teams: { home: { name: `Team ${index} A` }, away: { name: `Team ${index} B` } },
      selection: { betType: 'match_winner', label: { fr: 'Victoire domicile', en: 'Home win' }, odds: odd },
      provenance: { predictionUrl, oddsUrl: `https://www.sportytrader.com/cotes/test-${id}/`,
        observedAtUtc: `${edition}T10:50:00.000Z`, market: 'Home win', eventClockSourceUrl: predictionUrl,
        bookmaker: 'Unibet' } };
  });
  return { source: SOURCE, sourceId: `daily-vip-${edition}`, sourceUrl: 'https://www.sportytrader.com/pronostics/',
    editionDate: edition, kind: 'combine', status: 'upcoming',
    title: { fr: 'Combine du jour', en: 'Daily Accumulator' }, summary: { fr: '', en: '' }, analysis: { fr: [], en: [] },
    startsAtUtc: legs[0].startsAtUtc, sport: { key: 'multisport', name: 'Multisport' }, competition: {},
    selection: { betType: 'accumulator', label: { fr: 'Combine', en: 'Accumulator' }, totalOdds }, legs,
    dailyVip: { version: 1, publisher: 'SportyTrader', bookmaker: 'Unibet',
      observedAtUtc: `${edition}T10:50:00.000Z`, policy: { ...POLICY }, result: { status: 'pending' } } };
}
function normalize(input) { return normalizeDailyVip(input, edition); }

test('quoted three-decimal odds are preserved and multiplied before final display rounding', () => {
  // 1.425 x 1.5 x 1.52 = 3.249
  const item = normalize(fixture());
  assert.deepEqual(item.legs.map(leg => leg.selection.odds), [1.425, 1.5, 1.52]);
  assert.equal(item.selection.totalOdds, 3.25);
  assert.deepEqual(item.legs[0].provenance, fixture().legs[0].provenance);
  const batch = validateBatch({ source: SOURCE, editionDate: edition, items: [fixture()] },
    new Date(`${edition}T11:00:00.000Z`));
  assert.equal(batch.items[0].legs[0].selection.odds, 1.425);
  assert.equal(batch.items[0].selection.totalOdds, 3.25);
});

test('verified tennis correct-score picks retain their exact nonempty bilingual label and provenance', () => {
  const input = fixture([1.6, 1.5, 1.4], 3.36), leg = input.legs[0];
  leg.sport = { key: 'tennis', name: 'Tennis' };
  leg.selection.betType = 'correct_score';
  leg.selection.label = { fr: 'Ben Shelton gagne 2-0', en: 'Ben Shelton wins 2-0' };
  leg.provenance.market = leg.selection.label.fr;
  const normalized = normalize(input).legs[0];
  assert.deepEqual(normalized.selection, leg.selection);
  assert.deepEqual(normalized.provenance, leg.provenance);
  for (const lang of ['fr', 'en']) {
    const empty = structuredClone(input); empty.legs[0].selection.label[lang] = '';
    assert.throws(() => normalize(empty), { statusCode: 400 });
  }
  leg.sport = { key: 'football', name: 'Football' };
  assert.throws(() => normalize(input), { statusCode: 400 });
});

test('two-decimal odds inside the policy keep their exact total', () => {
  for (const [odds, total] of [[[1.6, 1.5, 1.4], 3.36], [[1.4, 1.45, 1.48], 3], [[1.6, 1.5, 1.45], 3.48]]) {
    const input = fixture(odds, total), item = normalize(input);
    assert.deepEqual(item.legs.map(leg => leg.selection.odds), odds);
    assert.deepEqual(item.selection, input.selection);
  }
});

test('half-cent final products use exact decimal half-up rounding', () => {
  // 1.4 x 1.5 x 1.55 = 3.255
  assert.equal(normalize(fixture([1.4, 1.5, 1.55], 3.26)).selection.totalOdds, 3.26);
  assert.throws(() => normalize(fixture([1.4, 1.5, 1.55], 3.25)), { statusCode: 400 });
  assert.equal(normalize(fixture([1.401, 1.5, 1.6], 3.36)).selection.totalOdds, 3.36);
});

test('two or three legs are required, and a pair must reach the total alone', () => {
  // 1.75 x 1.97 = 3.4475: a verified pair is a complete coupon.
  assert.equal(normalize(fixture([1.75, 1.97], 3.45)).selection.totalOdds, 3.45);
  assert.throws(() => normalize(fixture([1.9], 1.9)), { statusCode: 400 });
  assert.throws(() => normalize(fixture([1.6, 1.5], 2.4)), { statusCode: 400 });
  assert.throws(() => normalize(fixture([1.4, 1.4, 1.4, 1.4], 3.84)), { statusCode: 400 });
});

test('every leg must be priced from 1.30 to 2.00 even when the total is consistent', () => {
  for (const [odds, total] of [[[1.299, 1.6, 1.6], 3.33], [[2.001, 1.4, 1.4], 3.92], [[2.1, 1.4, 1.35], 3.97]]) {
    assert.throws(() => normalize(fixture(odds, total)), { statusCode: 400 }, odds.join(' x '));
  }
  assert.equal(normalize(fixture([1.4, 1.6, 1.5], 3.36)).selection.totalOdds, 3.36);
});

test('real products below three stay outside policy even when display would round to three', () => {
  // 1.4 x 1.4 x 1.53 = 2.9988; 1.401 x 1.401 x 1.528 = 2.99916...
  for (const odds of [[1.4, 1.4, 1.53], [1.401, 1.401, 1.528]]) {
    assert.throws(() => normalize(fixture(odds, 3)), { statusCode: 400 });
  }
});

test('real products above four stay outside policy despite display rounding', () => {
  // 1.46 x 1.45 x 1.89 = 4.00113
  assert.throws(() => normalize(fixture([1.46, 1.45, 1.89], 4)), { statusCode: 400 });
  assert.throws(() => normalize(fixture([1.7, 1.7, 1.7], 4.91)), { statusCode: 400 });
});

test('invented extra precision, malformed values and non-source numeric types remain invalid', () => {
  for (const odd of [1.4251, 1.4250000000000002, 1.0001, 0, 1, -1, NaN, Infinity, -Infinity, 100.001,
    '1.425', null, undefined, {}, [], new Number(1.425)]) {
    const input = fixture(); input.legs[0].selection.odds = odd;
    assert.throws(() => normalize(input), { statusCode: 400 }, String(odd));
  }
});

test('the coupon total still requires at most two decimals and the exact rounded product', () => {
  for (const total of [3.251, 3.2500000000000004, 3.24, 3.26, '3.25', NaN, Infinity, 0]) {
    assert.throws(() => normalize(fixture(undefined, total)), { statusCode: 400 }, String(total));
  }
});

test('unknown coupon, leg, selection and provenance fields remain rejected', () => {
  for (const mutate of [input => { input.extra = true; }, input => { input.legs[0].extra = true; },
    input => { input.selection.odds = 3.25; }, input => { input.legs[0].selection.totalOdds = 1.425; },
    input => { input.legs[0].provenance.extra = true; }, input => { input.dailyVip.extra = true; },
    input => { delete input.legs[0].provenance.bookmaker; }]) {
    const input = fixture(); mutate(input);
    assert.throws(() => normalize(input), { statusCode: 400 });
  }
});

test('integer milli-odds validation agrees with an independent BigInt decimal oracle', () => {
  const values = [1299, 1300, 1301, 1399, 1400, 1500, 1600, 1700, 1750, 1899, 1900, 1970, 1999, 2000, 2001, 2100];
  const check = units => {
    const numerator = units.reduce((product, unit) => product * BigInt(unit), 1n);
    const denominator = 1000n ** BigInt(units.length);
    const hundredths = (numerator * 100n + denominator / 2n) / denominator;
    const input = fixture(units.map(unit => unit / 1000), Number(hundredths) / 100);
    const legsInPolicy = units.length >= 2 && units.length <= 3 && units.every(unit => unit >= 1300 && unit <= 2000);
    if (legsInPolicy && numerator >= 3n * denominator && numerator <= 4n * denominator) {
      assert.equal(normalize(input).selection.totalOdds, Number(hundredths) / 100, units.join(' x '));
    } else {
      assert.throws(() => normalize(input), { statusCode: 400 }, units.join(' x '));
    }
  };
  for (const left of values) for (const right of values) check([left, right]);
  for (const left of values) for (const middle of values) for (const right of values) check([left, middle, right]);
});
