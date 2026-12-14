"""Owner policy of the daily VIP (2026-12-14) and its two-publisher pipeline.

Two or three independent legs (a trio always wins), each 1.30-2.00, total 3-4,
every kickoff at or after 12:00 GMT; SportyTrader and RueDesJoueurs expert
pages only; a fixture never appears twice, and a fixture of the free journal
never enters the VIP.
"""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from editorial_worker import daily_vip as d
from editorial_worker import daily_vip_rdj as rdj
from editorial_worker import plain_journal, runner
from editorial_worker.daily_vip_identity import participant_named
from editorial_worker.health import vip_collection_degradation
from editorial_worker.vendor.rdj_collector import Document
from test_daily_vip import candidate, DAY, NOW

FIXTURES = Path(__file__).parent / 'fixtures' / 'daily-vip'
CLUBS = [('Lyon', 'Nantes'), ('Rennes', 'Brest'), ('Lens', 'Nice'), ('Metz', 'Reims'),
         ('Lorient', 'Auxerre'), ('Angers', 'Toulouse')]
TOTTENHAM = 'https://www.ruedesjoueurs.com/pronostic/tottenham-fulham-5795544.html'
TOTTENHAM_SAVED = 1796309830.565927  # 2026-12-03T14:57:10Z, real observation


def synthetic(index, prices, *, home=None, away=None, pick=None, origin=None):
    """An in-memory verified candidate for selection arithmetic only."""
    value = candidate()
    identity = 900000 + index
    value.update(sourceId=f'sp{identity}',
                 sourceUrl=f'https://www.sportytrader.com/pronostics/test-{index}-{identity}/',
                 oddsUrl=f'https://www.sportytrader.com/cotes/test-{index}-{identity}/',
                 teams={'home': {'name': home or CLUBS[index][0]}, 'away': {'name': away or CLUBS[index][1]}},
                 prices={book: Decimal(price) for book, price in prices.items()})
    if pick:
        value['pick'] = pick
    if origin == 'rdj':
        url = f'https://www.ruedesjoueurs.com/pronostic/test-{index}-{identity}.html'
        value.update(origin='rdj', sourceId=f'rdj{identity}', sourceUrl=url, oddsUrl=url,
                     priceSources={book: url for book in prices},
                     priceObservedAtUtc={book: value['observedAtUtc'] for book in prices})
    return value


def winner(side):
    return {'betType': 'match_winner', 'side': side, 'raw': 'Victoire',
            'label': {'fr': 'Victoire', 'en': 'To win'}}


class SelectionPolicyTests(unittest.TestCase):
    def test_every_leg_must_be_priced_from_1_30_to_2_00(self):
        # A leg outside 1.30-2.00 is dropped, and the legs left behind only
        # publish a shorter coupon when they reach the total on their own.
        below = [synthetic(0, {'Unibet': '1.80'}), synthetic(1, {'Unibet': '1.40'})]
        self.assertIsNone(d.choose(below + [synthetic(2, {'Unibet': '1.29'})]))
        above = [synthetic(0, {'Unibet': '1.30'}), synthetic(1, {'Unibet': '1.30'})]
        self.assertIsNone(d.choose(above + [synthetic(2, {'Unibet': '2.01'})]))
        pair = [synthetic(0, {'Unibet': '1.50'}), synthetic(1, {'Unibet': '1.50'})]
        legs, books, label, total = d.choose(pair + [synthetic(2, {'Unibet': '1.45'})])
        self.assertEqual((label, books, total), ('Unibet', ('Unibet',) * 3, Decimal('3.26')))

    def test_unrounded_total_must_stay_within_3_and_4(self):
        def total(*prices):
            return d.choose([synthetic(n, {'Unibet': p}) for n, p in enumerate(prices)])
        # 2.9988 would display as 3.00 and 4.00113 as 4.00: both are refused.
        self.assertIsNone(total('1.40', '1.40', '1.53'))
        self.assertIsNone(total('1.46', '1.45', '1.89'))
        self.assertIsNone(total('1.40', '1.40', '1.40'))
        self.assertIsNone(total('1.60', '1.60', '1.60'))
        self.assertEqual(total('1.40', '1.44', '1.49')[3], Decimal('3.00'))
        self.assertEqual(total('1.43', '1.53', '1.59')[3], Decimal('3.48'))
        self.assertEqual(total('1.45', '1.45', '1.90')[3], Decimal('3.99'))

    def test_closest_total_to_3_50_wins_among_single_bookmaker_coupons(self):
        legs = [synthetic(0, {'Unibet': '1.40'}), synthetic(1, {'Unibet': '1.45'}),
                synthetic(2, {'Unibet': '1.60'}), synthetic(3, {'Unibet': '1.55'})]
        # 1.40 x 1.60 x 1.55 = 3.472 is closest to 3.50; the others give 3.1465, 3.248 and 3.596.
        chosen = d.choose(legs)
        self.assertEqual(sorted(c['sourceId'] for c in chosen[0]), ['sp900000', 'sp900002', 'sp900003'])
        self.assertEqual(chosen[3], Decimal('3.47'))

    def test_one_bookmaker_coupon_is_preferred_to_a_closer_mixed_total(self):
        legs = [synthetic(0, {'Unibet': '1.40', 'Winamax': '1.45'}), synthetic(1, {'Unibet': '1.50'}),
                synthetic(2, {'Unibet': '1.50', 'Betclic': '1.50'})]
        _, books, label, total = d.choose(legs)
        self.assertEqual((label, books, total), ('Unibet', ('Unibet',) * 3, Decimal('3.15')))

    def test_named_mixed_bookmakers_only_when_no_single_bookmaker_fits(self):
        legs = [synthetic(0, {'Unibet': '1.50'}), synthetic(1, {'Winamax': '1.50'}),
                synthetic(2, {'Betclic': '1.45', 'Unibet': '1.20'})]
        coupon = d.compose(d.choose(legs), DAY)
        self.assertEqual(coupon['dailyVip']['bookmaker'], 'Multi-bookmakers')
        self.assertEqual(sorted(leg['provenance']['bookmaker'] for leg in coupon['legs']),
                         ['Betclic', 'Unibet', 'Winamax'])
        self.assertEqual(sorted(leg['selection']['odds'] for leg in coupon['legs']), [1.45, 1.5, 1.5])
        self.assertEqual(coupon['selection']['totalOdds'], 3.26)
        d.validate(coupon, DAY, NOW)

    def test_a_fixture_or_a_participant_never_fills_two_legs(self):
        pair = [synthetic(0, {'Unibet': '1.50'}), synthetic(1, {'Unibet': '1.50'})]
        # Same fixture on another page, and the same club under a longer name.
        for home, away in [('Lyon', 'Nantes'), ('Olympique Lyon', 'Toulouse')]:
            with self.subTest(home=home):
                self.assertIsNone(d.choose(pair + [synthetic(2, {'Unibet': '1.45'}, home=home, away=away)]))
        chosen = d.choose(pair + [synthetic(2, {'Unibet': '1.45'}, home='Olympique Lyon', away='Toulouse'),
                                  synthetic(3, {'Unibet': '1.45'})])
        self.assertEqual(len({c['teams']['home']['name'] for c in chosen[0]}), 3)
        self.assertFalse({'Lyon', 'Olympique Lyon'} <= {c['teams']['home']['name'] for c in chosen[0]})


class ValidationPolicyTests(unittest.TestCase):
    def coupon(self):
        return d.compose(d.choose([synthetic(n, {'Unibet': p}) for n, p in enumerate(('1.40', '1.50', '1.55'))]), DAY)

    def test_composed_coupon_keeps_the_published_structure(self):
        coupon = self.coupon()
        d.validate(coupon, DAY, NOW)
        self.assertEqual(set(coupon), {'source', 'sourceId', 'sourceUrl', 'editionDate', 'kind', 'title', 'summary',
                                       'startsAtUtc', 'sport', 'competition', 'analysis', 'selection', 'legs',
                                       'status', 'dailyVip'})
        self.assertEqual(coupon['dailyVip']['policy'], d.POLICY)
        self.assertEqual(coupon['summary']['fr'], '3 rencontres · un seul coupon')

    def test_kickoff_before_12_00_gmt_is_refused(self):
        coupon = self.coupon()
        coupon['legs'][0]['startsAtUtc'] = '2026-11-17T11:59:00Z'
        coupon['startsAtUtc'] = '2026-11-17T11:59:00Z'
        with self.assertRaisesRegex(d.DailyVipError, 'event_before_window'):
            d.validate(coupon, DAY, NOW - timedelta(hours=1))
        self.assertEqual(d.earliest_kickoff(DAY), datetime(2026, 11, 17, 12, tzinfo=timezone.utc))

    def test_leg_price_leg_count_and_bookmaker_label_are_enforced(self):
        coupon = self.coupon()
        coupon['legs'][2]['selection']['odds'] = 2.01
        with self.assertRaisesRegex(d.DailyVipError, 'leg_odds_outside_policy'):
            d.validate(coupon, DAY, NOW)
        coupon = self.coupon()
        coupon['legs'] = coupon['legs'][:1]
        with self.assertRaisesRegex(d.DailyVipError, 'legs_invalid'):
            d.validate(coupon, DAY, NOW)
        # Two legs are a complete coupon when their own product reaches 3.
        pair = d.compose(d.choose([synthetic(0, {'Unibet': '1.75'}), synthetic(1, {'Unibet': '1.97'})]), DAY)
        d.validate(pair, DAY, NOW)
        self.assertEqual((pair['selection']['totalOdds'], pair['summary']['fr']),
                         (3.45, '2 rencontres · un seul coupon'))
        coupon = self.coupon()
        coupon['dailyVip']['bookmaker'] = 'Multi-bookmakers'
        with self.assertRaisesRegex(d.DailyVipError, 'bookmaker_inconsistent'):
            d.validate(coupon, DAY, NOW)
        coupon = self.coupon()
        coupon['dailyVip']['publisher'] = 'Journal du parieur'
        with self.assertRaisesRegex(d.DailyVipError, 'provenance_invalid'):
            d.validate(coupon, DAY, NOW)


class PublisherMergeTests(unittest.TestCase):
    def test_same_pick_from_both_publishers_is_one_candidate(self):
        sporty = synthetic(0, {'Unibet': '1.50'})
        expert = synthetic(1, {'Unibet': '1.58', 'Winamax': '1.55'}, home='Olympique Lyon', away='FC Nantes',
                           origin='rdj')
        expert['pick'] = deepcopy(sporty['pick'])
        issues = []
        merged = d.merge([sporty], [expert], issues)
        self.assertEqual(len(merged), 1)
        self.assertEqual(issues, [])
        # SportyTrader's verified Unibet price is kept; only a new book is added.
        self.assertEqual(merged[0]['prices'], {'Unibet': Decimal('1.50'), 'Winamax': Decimal('1.55')})
        self.assertEqual(merged[0]['priceSources'], {'Winamax': expert['sourceUrl']})
        self.assertEqual(merged[0]['origins'], ['rdj', 'sportytrader'])

    def test_experts_who_disagree_drop_the_fixture(self):
        for left, right in [(winner('1'), winner('2')),
                            (winner('2'), {'betType': 'double_chance', 'side': '1N', 'raw': '1N', 'label': {}}),
                            ({'betType': 'over_under_goals', 'side': '+2.5', 'line': '2.5', 'raw': '+', 'label': {}},
                             {'betType': 'over_under_goals', 'side': '-2.5', 'line': '2.5', 'raw': '-', 'label': {}})]:
            with self.subTest(left=left['side'], right=right['side']):
                issues = []
                merged = d.merge([synthetic(0, {'Unibet': '1.50'}, pick=left)],
                                 [synthetic(1, {'Unibet': '1.50'}, home='Lyon', away='Nantes', pick=right, origin='rdj')],
                                 issues)
                self.assertEqual(merged, [])
                self.assertEqual(issues[0]['code'], 'daily_vip_publishers_disagree')

    def test_compatible_picks_stay_alternatives_but_never_two_legs(self):
        issues = []
        merged = d.merge([synthetic(0, {'Unibet': '1.45'}, pick=winner('1'))],
                         [synthetic(1, {'Unibet': '1.50'}, home='Lyon', away='Nantes', origin='rdj',
                                    pick={'betType': 'double_chance', 'side': '1N', 'raw': '1N', 'label': {}})],
                         issues)
        self.assertEqual(len(merged), 2)
        self.assertEqual(issues, [])
        self.assertIsNone(d.choose(merged + [synthetic(2, {'Unibet': '1.50'})]))

    def test_rdj_only_and_mixed_publishers_are_named(self):
        legs = [synthetic(n, {'Unibet': p}, origin='rdj') for n, p in enumerate(('1.40', '1.50', '1.55'))]
        coupon = d.compose(d.choose(legs), DAY)
        self.assertEqual(coupon['dailyVip']['publisher'], 'RueDesJoueurs')
        self.assertTrue(all(leg['sourceUrl'].startswith(rdj.HOST + '/pronostic/') for leg in coupon['legs']))
        d.validate(coupon, DAY, NOW)
        legs[0] = synthetic(0, {'Unibet': '1.40'})
        coupon = d.compose(d.choose(legs), DAY)
        self.assertEqual(coupon['dailyVip']['publisher'], 'SportyTrader + RueDesJoueurs')
        d.validate(coupon, DAY, NOW)


def article(n, title, pick='Analyse', prose='', *, odds=None, sport='sport', teams=None, edition=DAY):
    """A free-journal card as production writes it (plain_journal.collect_text):
    id '<edition>-card-N'; the card heading as title (the fixture itself only
    when its teams were proven); the printed pick; the card prose as summary
    and analysis, with its pick line; the shared collector's sport key
    ('sport' when unproven); teams only when proven."""
    paragraphs = [prose] + (['Pronostic : ' + pick + (' · ' + odds if odds else '')] if pick != 'Analyse' else [])
    item = {'source': 'rdj_petit_journal', 'editionDate': edition, 'sourceId': f'{edition}-card-{n}',
            'sourceUrl': rdj.HOST + '/paris-sportifs/le-petit-journal.html', 'kind': 'article',
            'title': {'fr': title, 'en': title}, 'summary': {'fr': prose[:650], 'en': prose[:650]},
            'analysis': {lang: [{'heading': title, 'paragraphs': paragraphs}] for lang in ('fr', 'en')},
            'startsAtUtc': None, 'status': 'unknown', 'sport': {'key': sport, 'name': sport},
            'selection': {'label': {'fr': pick, 'en': pick}, 'odds': None}}
    if teams:
        item['teams'] = {'home': {'name': teams[0]}, 'away': {'name': teams[1]}}
    return item


# Real production cards without proven teams: their title is the competition.
FRANCE_TURQUIE = (  # 2026-11-15, card 1
    "La France a déçu vendredi. Bien rentrés dans leur match, les Bleus ont ensuite été renversés par l'Italie "
    "(3-1) La cote des Tricolores semble vraiment trop basse. Si les Turcs ont perdu leurs 5 premiers matchs ils "
    "n'avaient perdu que d'un but à l'aller face à la France (0-1), et idem vendredi face à la Belgique (1-2). On "
    "voit les Bleus l'emporter mais pas de beaucoup.")
ROMA_MONZA = (  # 2026-11-29, card 2
    "Capable de tenir tête au PSG mercredi (2-2), la Roma est en forme. Mais elle prend quand même beaucoup de buts "
    "cette saison. Sur ses 7 derniers matchs, le club romain a vu 6 fois les filets trembler des deux côtés. "
    "Vainqueur de la Fiorentina lundi (3-0), Monza a marqué au moins un but sur 15 de ses 16 matchs depuis le début "
    "de saison, toutes compétitions confondues (coupes et amicaux inclus). Evidemment que la Roma, qui joue le titre "
    "cette saison est favorite, mais la cote est beaucoup plus base que ce pari choisi.")
# 2026-12-03, card 1: the match of the RDJ expert page rdj-tottenham-fulham.html.
TOTTENHAM_FULHAM = (
    "Proche de la relégation l'an passé, Tottenham est reparti sur des bases préoccupantes cette saison. Toutefois, "
    "les Spurs ont largement élevé le curseur depuis quelques semaines, en attestent les 5 victoires acquises lors "
    "des 6 dernières journées, pour 1 défaite. En face, se présente Fulham qui végète juste au dessus de la zone "
    "rouge et reste sur un revers subi, à domicile, contre Bournemouth le week-end dernier (1-2).")


class FreeJournalExclusionTests(unittest.TestCase):
    def test_free_fixture_matches_spelling_variants_but_not_another_match(self):
        value = synthetic(0, {'Unibet': '1.50'})
        for home, away in [('Olympique Lyon', 'FC Nantes'), ('Nantes', 'Lyon')]:
            with self.subTest(home=home):
                self.assertTrue(d.free_fixture(value, [{'sport': 'football', 'teams': {
                    'home': {'name': home}, 'away': {'name': away}}}]))
        self.assertFalse(d.free_fixture(value, [{'sport': 'football', 'teams': {
            'home': {'name': 'Rennes'}, 'away': {'name': 'Brest'}}}]))
        self.assertFalse(d.free_fixture(value, [{'sport': 'basketball', 'teams': {
            'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}}]))

    def test_runner_reads_both_free_journal_payloads_and_never_blocks(self):
        with TemporaryDirectory() as folder:
            self.assertEqual(runner.free_journal_fixtures(folder, DAY), [])
            path = Path(folder) / 'editions' / DAY
            path.mkdir(parents=True)
            (path / 'rdj_petit_journal.json').write_text(json.dumps({'items': [
                {'sourceId': '5795544', 'sport': {'key': 'football'},
                 'teams': {'home': {'name': 'Tottenham'}, 'away': {'name': 'Fulham'}}},
                {'sourceId': 'article', 'kind': 'article'}]}), 'utf-8')
            (path / 'rdj_petit_journal.fr.json').write_text('{not json', 'utf-8')
            self.assertEqual(runner.free_journal_fixtures(folder, DAY), [
                {'sourceId': '5795544', 'sport': 'football',
                 'teams': {'home': {'name': 'Tottenham'}, 'away': {'name': 'Fulham'}}}])
            # A malformed payload never blocks the day's VIP.
            for payload in ('{"items": null}', '{"items": 5}', '[]', 'null'):
                (path / 'rdj_petit_journal.fr.json').write_text(payload, 'utf-8')
                with self.subTest(payload=payload):
                    self.assertEqual(len(runner.free_journal_fixtures(folder, DAY)), 1)

    def test_collect_excludes_free_fixtures_and_rdj_pages_of_the_free_journal(self):
        found = [synthetic(n, {'Unibet': p}) for n, p in enumerate(('1.40', '1.50', '1.55'))]
        free = [{'sourceId': '1', 'sport': 'football', 'teams': deepcopy(found[0]['teams'])}]
        with patch.object(d.daily_vip_rdj, 'collect_candidates', return_value=([], [], [])) as rdj_scan, \
                patch.object(d, 'discover_pool', return_value=([c['sourceUrl'] for c in found], {c['sourceUrl'] for c in found})), \
                patch.object(d, 'prediction', side_effect=lambda entry, url, *a: deepcopy(next(c for c in found if c['sourceUrl'] == url))), \
                patch.object(d, 'prices', side_effect=lambda entry, detail, *a: (detail['prices'], detail['observedAtUtc'])):
            result = d.collect(DAY, Fetch(), now=NOW, exclude_fixtures=free)
        self.assertEqual(rdj_scan.call_args.kwargs['exclude_ids'], {'1'})
        self.assertEqual(result['status'], 'no_eligible_combination')
        self.assertIn({'url': found[0]['sourceUrl'], 'code': 'daily_vip_free_journal_fixture'}, result['issues'])

    def test_free_journal_sports_use_the_vip_vocabulary(self):
        for value, expected in (('hockey', 'ice_hockey'), ('basket', 'basketball'), ('football', 'football'),
                                ('basketball', 'basketball'), ('ice_hockey', 'ice_hockey'), ('sport', None),
                                ('', None), (None, None), ('badminton', None), ('american_football', None),
                                (['football'], None)):
            with self.subTest(value=value):
                self.assertEqual(d.free_sport(value), expected)
        # A known sport still sets a fixture apart: hockey is not football.
        lyon = synthetic(0, {'Unibet': '1.50'})
        self.assertFalse(d.free_fixture(lyon, [{'sport': 'hockey', 'teams': deepcopy(lyon['teams'])}]))
        self.assertTrue(d.free_fixture(lyon, [{'sport': 'sport', 'teams': deepcopy(lyon['teams'])}]))


class TeamlessFreeCardTests(unittest.TestCase):
    """A card without proven teams still keeps its match out of the VIP."""

    def free(self, cards, edition=DAY):
        with TemporaryDirectory() as folder:
            write_free_journal(folder, {'rdj_petit_journal.fr.json': {
                'source': 'rdj_petit_journal', 'editionDate': edition, 'items': cards}}, edition)
            return runner.free_journal_fixtures(folder, edition)

    def excluded(self, free, *matches, origin=None):
        return [d.free_fixture(synthetic(n, {'Unibet': '1.50'}, home=home, away=away, origin=origin), free)
                for n, (home, away) in enumerate(matches)]

    def test_runner_passes_the_words_of_a_card_without_teams_only(self):
        self.assertEqual(self.free([
            article(1, 'Tottenham — Fulham', 'Victoire Tottenham', TOTTENHAM_FULHAM, teams=('Tottenham', 'Fulham')),
            article(2, 'Canadiens de Montréal — Bruins de Boston', sport='hockey',
                    teams=('Canadiens de Montréal', 'Bruins de Boston')),
            article(3, 'Ligue des Nations A', 'Turquie +2,5', FRANCE_TURQUIE, odds='1,42')]), [
            {'sourceId': DAY + '-card-1', 'sport': 'sport',
             'teams': {'home': {'name': 'Tottenham'}, 'away': {'name': 'Fulham'}}},
            {'sourceId': DAY + '-card-2', 'sport': 'hockey',
             'teams': {'home': {'name': 'Canadiens de Montréal'}, 'away': {'name': 'Bruins de Boston'}}},
            {'sourceId': DAY + '-card-3', 'sport': 'sport', 'title': 'Ligue des Nations A', 'pick': 'Turquie +2,5',
             'prose': FRANCE_TURQUIE + '\nPronostic : Turquie +2,5 · 1,42'}])

    def test_proven_teams_keep_deciding_alone(self):
        lyon, lens = synthetic(0, {'Unibet': '1.50'}), synthetic(2, {'Unibet': '1.50'})
        free = [{'sourceId': DAY + '-card-1', 'sport': 'sport', 'teams': deepcopy(lyon['teams']),
                 'title': 'Lens — Nice', 'pick': 'Victoire Lens', 'prose': 'Lens reçoit Nice.'}]
        self.assertEqual((d.free_fixture(lyon, free), d.free_fixture(lens, free)), (True, False))

    def test_a_title_of_two_sides_is_the_cards_fixture_for_both_publishers(self):
        for title in ('Lens - Nice', 'Lens – Nice', 'Lens — Nice', 'Lens vs Nice', 'Lens contre Nice'):
            self.assertEqual(d.title_sides(title), ['Lens', 'Nice'])
        self.assertEqual(d.title_sides('Saint-Étienne — Nantes'), ['Saint-Étienne', 'Nantes'])
        for title in ('Ligue des Nations A', 'Saint-Étienne', 'Lens - Nice - Ligue 1', ' — Nice', '', None):
            self.assertIsNone(d.title_sides(title))
        free = self.free([article(1, 'Saint-Étienne — Nantes', 'Les 2 équipes marquent', 'Un match ouvert.')])
        self.assertEqual(self.excluded(free, ('AS Saint-Étienne', 'FC Nantes'), ('Lens', 'Nice')), [True, False])
        self.assertEqual(self.excluded(free, ('Nantes', 'Saint-Etienne'), ('Lens', 'Nice'), origin='rdj'), [True, False])

    def test_a_pick_naming_one_participant_excludes_the_match_from_both_publishers(self):
        # 15 November: "Ligue des Nations A", pick "Turquie +2,5".
        free = self.free([article(1, 'Ligue des Nations A', 'Turquie +2,5', FRANCE_TURQUIE, odds='1,42')])
        self.assertEqual(self.excluded(free, ('France', 'Turquie'), ('Lens', 'Nice')), [True, False])
        self.assertEqual(self.excluded(free, ('Turquie', 'France'), ('Lens', 'Nice'), origin='rdj'), [True, False])
        # Italie is named in the prose only, once: its match stays a candidate.
        self.assertEqual(self.excluded(free, ('Italie', 'Norvège')), [False])

    def test_a_pick_counts_alone_and_even_under_a_title_of_two_sides_that_names_no_team(self):
        # 22 October (real card, teams unproven): "Ligue Europa", pick
        # "Victoire Sunderland"; its prose names Sunderland only.
        # A heading can also split in two sides naming no team.
        free = self.free([
            article(1, 'Ligue Europa', 'Victoire Sunderland', 'Sunderland a remporté ses trois derniers matchs.'),
            article(2, 'Top 14 - 12e journée', 'Victoire Toulouse', 'Toulouse reste sur cinq succès à domicile.')])
        self.assertEqual(d.title_sides('Top 14 - 12e journée'), ['Top 14', '12e journée'])
        self.assertEqual(self.excluded(free, ('Lech Poznan', 'Sunderland'), ('Toulouse', 'Clermont'), ('Lens', 'Nice')),
                         [True, True, False])
        self.assertEqual(self.excluded(free, ('Clermont', 'Toulouse'), origin='rdj'), [True])

    def test_prose_excludes_a_match_only_when_it_names_both_participants(self):
        # 29 November: "Serie A", pick "Les 2 équipes marquent"; SportyTrader writes "AS Roma".
        free = self.free([article(2, 'Serie A', 'Les 2 équipes marquent', ROMA_MONZA, odds='1,60')])
        self.assertEqual(self.excluded(free, ('AS Roma', 'Monza'), ('Roma', 'Monza')), [True, True])
        self.assertEqual(self.excluded(free, ('Roma', 'Monza'), origin='rdj'), [True])
        # PSG and Fiorentina are named once each, without their opponents.
        self.assertEqual(self.excluded(free, ('PSG', 'Lyon'), ('Fiorentina', 'Lecce'), ('Lens', 'Nice')),
                         [False, False, False])

    def test_generic_words_and_shared_cities_never_name_a_participant_alone(self):
        for text, name in (('Victoire Manchester United', 'Manchester City'), ('Victoire Real Madrid', 'Atlético Madrid'),
                           ('Victoire Real Madrid', 'Real Sociedad'), ('Victoire FC Nantes', 'FC Lorient'),
                           ('Victoire Saint-Étienne', 'Paris Saint-Germain'), ('Victoire Paris SG', 'Paris FC'),
                           ('Victoire Paris', 'Paris FC'), ('Victoire Madrid', 'Real Madrid'),
                           ('Victoire Milan', 'Inter Milan'), ('Victoire Inter Miami', 'Inter'),
                           ('Victoire Dundee United', 'Dundee FC'), ('Victoire United', 'Manchester United'),
                           ('Victoire City', 'Manchester City'), ('Victoire Club', 'Club Bruges'),
                           ('Victoire France U21', 'France'), ('Victoire Racing Mechelen', 'KV Mechelen')):
            with self.subTest(text=text, name=name):
                self.assertFalse(participant_named(text, name, 'football'))
        self.assertFalse(participant_named('Il le doit à son fils.', 'Arthur Fils', 'tennis'))
        # An NBA city names its own franchise in a basketball card only, never
        # another club of that city, and Los Angeles never names either one.
        for text, name, sport in (('Victoire Toronto Maple Leafs', 'Toronto Raptors', 'basketball'),
                                  ('Victoire Philadelphia Union', 'Philadelphia 76ers', 'basketball'),
                                  ('Victoire Los Angeles', 'LA Lakers', 'basketball'),
                                  ('Victoire LA', 'LA Clippers', 'basketball'),
                                  ('Victoire Toronto', 'Toronto Raptors', 'ice_hockey'),
                                  ('Victoire Dallas', 'Houston Rockets', 'basketball')):
            with self.subTest(text=text, name=name):
                self.assertFalse(participant_named(text, name, sport))
        # A participant's own shorter names still count (real picks and prose).
        for text, name, sport in (('Victoire Juventus de 2 buts ou plus', 'Juventus FC', 'football'),
                                  ('Match nul ou Victoire Atalanta', 'Atalanta Bergame', 'football'),
                                  ('La Lazio mène à la mi-temps et gagne le match', 'Lazio Rome', 'football'),
                                  ('Victoire AC Milan', 'Milan AC', 'football'),
                                  ('Victoire Inter de 2 buts ou plus', 'Inter', 'football'),
                                  ('Fils remporte au moins un set', 'Arthur Fils', 'tennis'),
                                  ('Victoire Sixers', 'Philadelphie 76ers', 'basketball'),
                                  ('Victoire Mechelen', 'KV Mechelen', 'football'),
                                  # Real NBA picks of the free journal (30/10, 23/11, 10/11, 02/11).
                                  ('Victoire Toronto', 'Toronto Raptors', 'basketball'),
                                  ('Victoire Philadelphie (prolongations incluses)', 'Philadelphie 76ers', 'basketball'),
                                  ('Victoire Philadelphie (prolongations incluses)', 'Philadelphia 76ers', 'basketball'),
                                  ('Victoire OKC', 'Oklahoma City Thunder', 'basketball'),
                                  ('Denver mène à la mi-temps et gagne le match', 'Denver Nuggets', 'basketball'),
                                  ('Victoire New York', 'New York Knicks', 'basketball'),
                                  ('Victoire Charlotte', 'Charlotte Bobcats', 'basketball'),
                                  ('Victoire Hornets', 'Charlotte Bobcats', 'basketball'),
                                  ('Victoire Portland', 'Portland Trailblazers', 'basketball')):
            with self.subTest(text=text, name=name):
                self.assertTrue(participant_named(text, name, sport))

    def test_card_without_teams_keeps_its_match_out_of_both_publishers_end_to_end(self):
        # The real 3 December RDJ expert page (Tottenham - Fulham, 20:00 GMT)
        # and that day's card, as production writes it without proven teams.
        edition, now = '2026-12-03', datetime.fromtimestamp(TOTTENHAM_SAVED, timezone.utc)
        free = self.free([article(1, 'Premier League', 'Victoire Tottenham', TOTTENHAM_FULHAM, odds='1,65',
                                  edition=edition)], edition)
        sporty = [dict(synthetic(0, {'Unibet': '1.50'}, home='Tottenham', away='Fulham'),
                       startsAtUtc='2026-12-03T20:00:00Z'), synthetic(1, {'Unibet': '1.50'})]
        expert = {'url': TOTTENHAM, 'final_url': TOTTENHAM, 'status': 200, 'saved': TOTTENHAM_SAVED,
                  'body': (FIXTURES / 'rdj-tottenham-fulham.html').read_text('utf-8')}
        calls = []

        class Pages(Fetch):
            def get(self, url):
                calls.append(url)
                if url == TOTTENHAM:
                    return dict(expert)
                return dict(super().get(url), body=f'<a href="{TOTTENHAM}">Lire l\'analyse</a>' if url in rdj.INDEXES else '')
        with patch.object(d.daily_vip_rdj, 'collect_candidates', wraps=rdj.collect_candidates) as rdj_scan, \
                patch.object(d, 'discover_pool', return_value=([c['sourceUrl'] for c in sporty], {c['sourceUrl'] for c in sporty})), \
                patch.object(d, 'prediction', side_effect=lambda entry, url, *a: deepcopy(next(c for c in sporty if c['sourceUrl'] == url))), \
                patch.object(d, 'prices', side_effect=lambda entry, detail, *a: (detail['prices'], detail['observedAtUtc'])):
            result = d.collect(edition, Pages(now), now=now, exclude_fixtures=free)
        # The card's id names no RDJ page: the expert page is read and verified...
        self.assertEqual(rdj_scan.call_args.kwargs['exclude_ids'], {edition + '-card-1'})
        self.assertIn(TOTTENHAM, calls)
        self.assertEqual(result['dailyVipAudit']['rueDesJoueursCandidateCount'], 1)
        # ...then both publishers' candidates for the card's match are excluded.
        for url in (TOTTENHAM, sporty[0]['sourceUrl']):
            self.assertIn({'url': url, 'code': 'daily_vip_free_journal_fixture'}, result['issues'])
        self.assertEqual([c['sourceId'] for c in result['dailyVipAudit']['candidateSources']], [sporty[1]['sourceId']])


LYON_NANTES = {'sourceId': '1', 'sport': {'key': 'football'},
               'teams': {'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}}
# Production shape (plain_journal.collect_text): every item is an article with
# an '<edition>-card-N' id; teams are present only when proven.
ARTICLE_LYON_NANTES = {'sourceId': DAY + '-card-1', 'kind': 'article', 'sport': {'key': 'football', 'name': 'football'},
                       'teams': {'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}}
# Production, edition 2026-12-04: the free worker wrote exactly this file at
# 23:02 UTC, hours before RDJ published the day's Petit Journal.
PLACEHOLDER = {'source': 'rdj_petit_journal', 'editionDate': DAY, 'items': []}


def write_free_journal(folder, files, edition=DAY):
    """Payloads of an edition by file name: a str is written as is, anything else as JSON."""
    path = Path(folder) / 'editions' / edition
    for name, value in files.items():
        path.mkdir(parents=True, exist_ok=True)
        (path / name).write_text(value if isinstance(value, str) else json.dumps(value), 'utf-8')


class FreeJournalWaitTests(unittest.TestCase):
    """The VIP is composed after the day's free journal, so it can exclude it."""

    def run_vip(self, now, *, journal, files=None):
        calls = []

        def collect(source, edition, fetcher, **kwargs):
            calls.append(kwargs.get('exclude_fixtures'))
            return {'status': 'no_eligible_combination', 'items': [], 'issues': []}
        with TemporaryDirectory() as folder:
            if journal:
                path = Path(folder) / 'editions' / DAY
                path.mkdir(parents=True)
                (path / 'rdj_petit_journal.json').write_text(json.dumps({'items': [
                    {'sourceId': '1', 'sport': {'key': 'football'},
                     'teams': {'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}}]}), 'utf-8')
            write_free_journal(folder, files or {})
            args = SimpleNamespace(edition=DAY, minimum_lead_minutes=30, publish=False, source=[d.SOURCE],
                                   output=folder, api_base=None, translate=False)
            with patch.object(runner, 'collect', side_effect=collect):
                report = runner.run(args, fetcher=SimpleNamespace(requests=0, records=[]), now=now)
        return report, calls

    def test_vip_waits_without_requests_for_the_free_journal(self):
        for night in (datetime(2026, 11, 16, 23, 5, tzinfo=timezone.utc), datetime(2026, 11, 17, 9, 55, tzinfo=timezone.utc)):
            with self.subTest(night=night):
                report, calls = self.run_vip(night, journal=False)
                self.assertEqual(calls, [])
                self.assertEqual(report['sources'][0]['status'], 'awaiting_free_journal')
                self.assertEqual(report['sources'][0]['awaitingUntilUtc'], '2026-11-17T10:00:00Z')
                self.assertFalse(report['blocked'])

    def test_vip_runs_once_the_free_journal_exists_and_excludes_its_fixtures(self):
        _, calls = self.run_vip(datetime(2026, 11, 17, 8, 30, tzinfo=timezone.utc), journal=True)
        self.assertEqual(calls, [[{'sourceId': '1', 'sport': 'football',
                                   'teams': {'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}}]])

    def test_after_the_deadline_the_vip_never_waits_longer(self):
        _, calls = self.run_vip(datetime(2026, 11, 17, 10, 0, tzinfo=timezone.utc), journal=False)
        self.assertEqual(calls, [[]])

    def test_only_a_published_journal_of_the_edition_ends_the_wait(self):
        real = {'source': 'rdj_petit_journal', 'editionDate': DAY, 'items': [LYON_NANTES]}
        cases = [
            ('missing', {}, False),
            ('overnight placeholder', {'rdj_petit_journal.fr.json': PLACEHOLDER}, False),
            ('placeholder in both files', {name: PLACEHOLDER for name in runner.FREE_JOURNAL_FILES}, False),
            ('malformed', {'rdj_petit_journal.fr.json': '{"items": [{"sourceId"'}, False),
            ('not an object', {'rdj_petit_journal.json': [LYON_NANTES]}, False),
            ('items not a list', {'rdj_petit_journal.json': dict(real, items={'1': LYON_NANTES})}, False),
            ('no items', {'rdj_petit_journal.json': {'source': 'rdj_petit_journal', 'editionDate': DAY}}, False),
            ('wrong edition', {'rdj_petit_journal.fr.json': dict(real, editionDate='2026-11-16')}, False),
            ('real journal', {'rdj_petit_journal.fr.json': real}, True),
            ('production article journal', {'rdj_petit_journal.fr.json': dict(real, items=[ARTICLE_LYON_NANTES])}, True),
            ('payload without editionDate', {'rdj_petit_journal.json': {'items': [LYON_NANTES]}}, True),
            ('one valid file is enough', {'rdj_petit_journal.json': '{not json', 'rdj_petit_journal.fr.json': real}, True),
        ]
        for label, files, expected in cases:
            with self.subTest(label), TemporaryDirectory() as folder:
                write_free_journal(folder, files)
                self.assertIs(runner.free_journal_collected(folder, DAY), expected)
        with TemporaryDirectory() as folder:
            # Unreadable: a directory where the payload should be.
            (Path(folder) / 'editions' / DAY / 'rdj_petit_journal.json').mkdir(parents=True)
            self.assertIs(runner.free_journal_collected(folder, DAY), False)

    def test_vip_waits_while_only_the_overnight_placeholder_exists(self):
        # The 23:05 UTC run is the production incident; 09:55 UTC is the last wait.
        for at in (datetime(2026, 11, 16, 23, 5, tzinfo=timezone.utc), datetime(2026, 11, 17, 9, 55, tzinfo=timezone.utc)):
            with self.subTest(at=at):
                report, calls = self.run_vip(at, journal=False, files={'rdj_petit_journal.fr.json': PLACEHOLDER})
                self.assertEqual(calls, [])
                self.assertEqual(report['sources'][0]['status'], 'awaiting_free_journal')
                self.assertEqual(report['sources'][0]['awaitingUntilUtc'], '2026-11-17T10:00:00Z')
                self.assertFalse(report['blocked'])

    def test_vip_waits_for_a_malformed_or_other_day_journal(self):
        other_day = {'source': 'rdj_petit_journal', 'editionDate': '2026-11-16', 'items': [LYON_NANTES]}
        for label, files in (('malformed', {'rdj_petit_journal.fr.json': '{"items": [{"sourceId"'}),
                             ('wrong edition', {'rdj_petit_journal.json': other_day})):
            with self.subTest(label):
                report, calls = self.run_vip(datetime(2026, 11, 16, 23, 5, tzinfo=timezone.utc), journal=False, files=files)
                self.assertEqual(calls, [])
                self.assertEqual(report['sources'][0]['status'], 'awaiting_free_journal')
                self.assertFalse(report['blocked'])

    def test_vip_runs_on_the_real_journal_and_excludes_its_fixture(self):
        teams = {'home': {'name': 'Lyon'}, 'away': {'name': 'Nantes'}}
        for item, source_id in ((LYON_NANTES, '1'), (ARTICLE_LYON_NANTES, DAY + '-card-1')):
            with self.subTest(source_id):
                real = {'source': 'rdj_petit_journal', 'editionDate': DAY, 'items': [item]}
                report, calls = self.run_vip(datetime(2026, 11, 17, 8, 30, tzinfo=timezone.utc), journal=False,
                                             files={'rdj_petit_journal.fr.json': real})
                self.assertEqual(report['sources'][0]['status'], 'no_eligible_combination')
                self.assertEqual(calls, [[{'sourceId': source_id, 'sport': 'football', 'teams': teams}]])

    def test_after_the_deadline_a_placeholder_never_holds_the_vip(self):
        report, calls = self.run_vip(datetime(2026, 11, 17, 10, 0, tzinfo=timezone.utc), journal=False,
                                     files={'rdj_petit_journal.fr.json': PLACEHOLDER})
        self.assertEqual(report['sources'][0]['status'], 'no_eligible_combination')
        self.assertEqual(calls, [[]])
        self.assertFalse(report['blocked'])


class HealthTests(unittest.TestCase):
    def test_publisher_index_failures_are_not_candidate_failures(self):
        row = {'source': d.SOURCE, 'status': 'no_eligible_combination', 'itemCount': 0,
               'dailyVipAudit': {'discoveredCount': 4, 'attemptedCandidateCount': 2},
               'issues': [{'url': d.SOURCE_URL + sport + '/', 'code': 'daily_vip_source_http_503'}
                          for sport in ('football', 'basket', 'tennis')]}
        self.assertIsNone(vip_collection_degradation(row))
        row['issues'] += [{'url': d.HOST + '/pronostics/a-1/', 'code': 'daily_vip_source_http_503'},
                          {'url': d.HOST + '/pronostics/b-2/', 'code': 'daily_vip_price_invalid'}]
        self.assertEqual(vip_collection_degradation(row)['reason'], 'source_collection_degraded')


class Fetch:
    requests = 0

    def __init__(self, at=NOW):
        self.at = at

    def get(self, url):
        return {'status': 200, 'final_url': url, 'saved': self.at.timestamp(), 'body': ''}


class CollectTests(unittest.TestCase):
    def test_rdj_candidates_still_form_a_coupon_when_sportytrader_is_down(self):
        legs = [synthetic(n, {'Unibet': p}, origin='rdj') for n, p in enumerate(('1.40', '1.50', '1.55'))]

        class Down:
            requests = 0

            def get(self, url):
                return {'status': 503, 'final_url': url, 'saved': NOW.timestamp(), 'body': ''}
        with patch.object(d.daily_vip_rdj, 'collect_candidates', return_value=(legs, [], [c['sourceUrl'] for c in legs])):
            result = d.collect(DAY, Down(), now=NOW)
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(result['items'][0]['dailyVip']['publisher'], 'RueDesJoueurs')
        self.assertIn({'code': 'daily_vip_discovery_unavailable'}, result['issues'])

    def test_both_publishers_down_is_an_outage_not_an_absent_source(self):
        class Down:
            requests = 0

            def get(self, url):
                return {'status': 503, 'final_url': url, 'saved': NOW.timestamp(), 'body': ''}
        with self.assertRaisesRegex(d.DailyVipError, 'discovery_unavailable'):
            d.collect(DAY, Down(), now=NOW)

    def test_stale_rdj_observation_is_not_used(self):
        legs = [synthetic(n, {'Unibet': p}, origin='rdj') for n, p in enumerate(('1.40', '1.50', '1.55'))]
        later = NOW + timedelta(minutes=16)
        with patch.object(d.daily_vip_rdj, 'collect_candidates', return_value=(legs, [], [])):
            result = d.collect(DAY, Fetch(later), now=later)
        self.assertEqual(result['dailyVipAudit']['rueDesJoueursCandidateCount'], 0)
        self.assertEqual((result['status'], result['items']), ('source_absent', []))


class RdjAdapterTests(unittest.TestCase):
    def entry(self, **changes):
        return {'url': TOTTENHAM, 'final_url': TOTTENHAM, 'status': 200, 'saved': TOTTENHAM_SAVED,
                'body': (FIXTURES / 'rdj-tottenham-fulham.html').read_text('utf-8'), **changes}

    def read(self, entry=None, edition='2026-12-03', earliest=None):
        now = datetime.fromtimestamp(TOTTENHAM_SAVED, timezone.utc)
        return rdj.candidate(TOTTENHAM, entry or self.entry(), edition, now, lead=30,
                             earliest=earliest or d.earliest_kickoff(edition))

    def test_real_expert_page_gives_the_authors_pick_price_and_bookmaker(self):
        value = self.read()
        self.assertEqual((value['origin'], value['sourceId'], value['sourceUrl']), ('rdj', 'rdj5795544', TOTTENHAM))
        self.assertEqual(value['teams'], {'home': {'name': 'Tottenham'}, 'away': {'name': 'Fulham'}})
        self.assertEqual(value['pick']['betType'], 'match_winner')
        self.assertEqual(value['pick']['side'], '1')
        self.assertEqual(value['prices'], {'Unibet': Decimal('1.65')})
        # 21:00 Paris wall clock on the page is 20:00 GMT.
        self.assertEqual(value['startsAtUtc'], '2026-12-03T20:00:00Z')
        self.assertEqual(value['observedAtUtc'], '2026-12-03T14:57:10Z')
        # 1.65 sits inside the 1.30-1.90 leg band: usable as a VIP leg.
        self.assertEqual(d.leg_prices(value), {'Unibet': Decimal('1.65')})

    def test_wrong_edition_window_and_redirect_are_refused(self):
        with self.assertRaisesRegex(rdj.RdjCandidateError, 'wrong_edition'):
            self.read(edition='2026-12-04')
        with self.assertRaisesRegex(rdj.RdjCandidateError, 'before_window'):
            self.read(earliest=datetime(2026, 12, 3, 20, 30, tzinfo=timezone.utc))
        with self.assertRaisesRegex(rdj.RdjCandidateError, 'redirected'):
            self.read(self.entry(final_url=TOTTENHAM.replace('5795544', '5795545')))

    def test_paris_wall_clock_conversion_and_dst_fold(self):
        self.assertEqual(rdj.kickoff_utc(datetime(2026, 12, 3, 21, 0)), datetime(2026, 12, 3, 20, tzinfo=timezone.utc))
        self.assertEqual(rdj.kickoff_utc(datetime(2026, 7, 3, 21, 0)), datetime(2026, 7, 3, 19, tzinfo=timezone.utc))
        with self.assertRaisesRegex(rdj.RdjCandidateError, 'dst_ambiguous'):
            rdj.kickoff_utc(datetime(2026, 10, 25, 2, 30))

    def test_price_needs_one_named_bookmaker_next_to_the_quote(self):
        row = {'pick_fr': 'Victoire de Lyon', 'odds': '1.55', 'excerpt_fr': 'victoire de Lyon (cote à 1,55'}
        named = Document('<p>Nous jouons la victoire de Lyon (cote à 1,55) pour tenter de gagner 155€ - '
                         'inscrivez-vous chez Unibet pour profiter de 15€.</p>').root
        self.assertEqual(rdj.priced({'detail_priced_markets': [row]}, named, 'Victoire de Lyon'),
                         ('Unibet', Decimal('1.55')))
        other = dict(row, excerpt_fr='succès lyonnais (cote à 1,55')
        cases = [
            # No bookmaker named for this quote: the next quote's one is not borrowed.
            ([row], '<p>Victoire de Lyon (cote à 1,55) pour tenter de gagner 155€.</p>'
                    '<p>Buteur (cote à 2,10) chez Winamax.</p>'),
            # The same pick and price attributed to two bookmakers.
            ([row, other], '<p>Victoire de Lyon (cote à 1,55) chez Unibet.</p>'
                           '<p>Un succès lyonnais (cote à 1,55) chez Winamax.</p>'),
        ]
        for rows, text in cases:
            with self.subTest(text=text), self.assertRaisesRegex(rdj.RdjCandidateError, 'bookmaker_missing_or_ambiguous'):
                rdj.priced({'detail_priced_markets': rows}, Document(text).root, 'Victoire de Lyon')

    def test_draw_pick_and_non_prediction_urls_are_excluded(self):
        with self.assertRaisesRegex(rdj.RdjCandidateError, 'draw_pick_excluded'):
            rdj.expert_pick({'expert_headline': {'outcome_1n2': 'N'}}, Document('<p></p>').root)
        self.assertEqual(rdj.canonical('/pronostic/tottenham-fulham-5795544.html'), TOTTENHAM)
        for href in ['/pronostic/statistiques/x-1.html', '/paris-sportifs/le-petit-journal.html',
                     'https://evil.test/pronostic/x-1.html', TOTTENHAM + '?x=1']:
            self.assertIsNone(rdj.canonical(href))

    def test_scan_skips_free_journal_ids_and_respects_its_budget(self):
        index = ''.join(f'<a href="/pronostic/match-{n}-{100 + n}.html">Lire l\'analyse</a>' for n in range(30))
        calls = []

        class Pages:
            def get(self, url):
                calls.append(url)
                return {'status': 200, 'final_url': url, 'saved': NOW.timestamp(),
                        'body': index if url in rdj.INDEXES else '<p>x</p>'}
        _, issues, links = rdj.collect_candidates(DAY, Pages(), now=lambda: NOW, lead=30,
                                                  earliest=d.earliest_kickoff(DAY), exclude_ids={'100'})
        self.assertEqual(len(links), 30)
        self.assertEqual(issues[0], {'url': rdj.HOST + '/pronostic/match-0-100.html', 'code': 'rdj_vip_free_journal_fixture'})
        self.assertEqual(len(calls), len(rdj.INDEXES) + rdj.MAX_PAGES - 1)
        calls.clear()
        _, issues, _ = rdj.collect_candidates(DAY, Pages(), now=lambda: NOW, lead=30, earliest=d.earliest_kickoff(DAY),
                                              room=lambda n: len(calls) + n <= 8)
        self.assertEqual(len(calls), 8)
        self.assertEqual(issues[-1]['code'], 'rdj_vip_budget_reached')


SHARED_JOURNAL = Path(os.environ.get('WINTIPS_JOURNAL_TEXT_CODE_ROOT') or Path(__file__).parent / 'absent')
PRESENTATION = Path(__file__).resolve().parents[3] / 'tests' / 'fixtures' / 'presentation'


@unittest.skipUnless((SHARED_JOURNAL / 'journal_worker' / 'editorial_source.py').is_file(),
                     'WINTIPS_JOURNAL_TEXT_CODE_ROOT must point at the shared BigWin journal worker')
class RealCardWithoutTeamsTests(unittest.TestCase):
    def test_15_november_france_turquie_stays_out_of_both_publishers(self):
        # Card 1 copied card 2's RDJ link (Belgique - Italie): with the football
        # index down, production had no proven teams for France - Turquie.
        edition = '2026-11-15'
        journal = rdj.HOST + '/paris-sportifs/le-petit-journal/75013-le-petit-journal-du-parieur-dimanche-15-novembre-2026.html'

        class Publisher:
            def html(self, url):
                if url == journal:
                    body = (PRESENTATION / 'journal-cards-real-20261115.html').read_text(encoding='utf-8')
                    return SimpleNamespace(url=url, html=body, status=200)
                if url == rdj.HOST + '/paris-sportifs/le-petit-journal.html':
                    return SimpleNamespace(url=url, html=f'<a href="{journal}">Petit Journal</a>', status=200)
                if url == rdj.HOST + '/pronostics/foot.html':
                    raise OSError('football index down')
                return SimpleNamespace(url=url, html='', status=503)
        shared = {'editorial_source': plain_journal.shared('editorial_source'),
                  'text_translation': SimpleNamespace(translate=lambda packet, **options: deepcopy(packet))}
        with patch.object(plain_journal, 'shared', side_effect=shared.__getitem__):
            items = plain_journal.collect_text(edition, Publisher(), datetime(2026, 11, 15, 8, tzinfo=timezone.utc))['items']
        card = items[0]
        self.assertEqual((card['sourceId'], card['title']['fr'], card['selection']['label']['fr']),
                         ('2026-11-15-card-1', 'Ligue des Nations A', 'Turquie +2,5'))
        self.assertNotIn('teams', card)
        with TemporaryDirectory() as folder:
            write_free_journal(folder, {'rdj_petit_journal.fr.json': {
                'source': 'rdj_petit_journal', 'editionDate': edition, 'items': items}}, edition)
            free = runner.free_journal_fixtures(folder, edition)
        for value in (synthetic(0, {'Unibet': '1.42'}, home='France', away='Turquie'),
                      synthetic(1, {'Unibet': '1.42'}, home='France', away='Turquie', origin='rdj')):
            with self.subTest(value['sourceId']):
                self.assertTrue(d.free_fixture(value, free))
        self.assertFalse(d.free_fixture(synthetic(2, {'Unibet': '1.50'}), free))


if __name__ == '__main__':
    unittest.main()
