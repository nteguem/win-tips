"""AI deliveries are untrusted: every leg is proven on real SportyTrader pages."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import importlib.util
from decimal import Decimal
import json
import os
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from editorial_worker import ai_delivery as a
from editorial_worker import daily_vip as d

from test_daily_vip import entry, NOW, DAY, ZVEREV, DENMARK

DENMARK_ODDS = 'https://www.sportytrader.com/cotes/danemark-norvege-8318353/'
ZVEREV_ODDS = 'https://www.sportytrader.com/cotes/alexander-zverev-ben-shelton-8988745/'
PAGES = {DENMARK: 'denmark-prediction', DENMARK_ODDS: 'denmark-odds', ZVEREV: 'zverev-prediction', ZVEREV_ODDS: 'zverev-odds'}
WHY_FR = "Le Danemark marque beaucoup à domicile et la Norvège concède souvent plusieurs buts à l'extérieur."
WHY_EN = 'Denmark score freely at home and Norway often concede several goals away from home.'


class Pages:
    def __init__(self, pages=PAGES, failing=(), saved=NOW):
        self.pages, self.failing, self.requests, self.saved = pages, set(failing), 0, saved

    def get(self, url):
        self.requests += 1
        if url in self.failing:
            raise OSError('network down')
        if url not in self.pages:
            return {'url': url, 'final_url': url, 'status': 404, 'body': '', 'saved': self.saved.timestamp()}
        return dict(entry(self.pages[url], url), saved=self.saved.timestamp())


def leg(url=DENMARK, home='Danemark', away='Norvège', selection='Plus de 2,5 buts', odds=1.38,
        sport='football', kickoff='2026-11-17T19:45Z', **extra):
    value = {'sport': sport, 'competition': 'Ligue des Nations', 'home': home, 'away': away, 'kickoffUtc': kickoff,
             'selection': selection, 'odds': odds, 'bookmaker': 'Unibet', 'sportyTraderUrl': url,
             'rationale': WHY_FR, 'rationaleEn': WHY_EN}
    value.update(extra)
    return value


ZVEREV_LEG = dict(url=ZVEREV, home='Zverev', away='Shelton', selection='Victoire de Zverev', odds=1.40,
                  sport='tennis', kickoff='2026-11-17T19:30Z')


def raw(free=(), vip=(), edition=DAY, **extra):
    value = {'edition': edition, 'free': {'legs': list(free), 'totalOdds': 1.6},
             'vip': {'legs': list(vip), 'totalOdds': 3.2}, 'notes': ''}
    value.update(extra)
    return json.dumps(value, ensure_ascii=False).encode('utf-8')


def priced(table):
    """Real identity checks on the real odds pages, with chosen prices."""
    real = d.prices

    def prices(entry_, detail, now):
        found, seen = real(entry_, detail, now)
        return {book: Decimal(price) for book, price in table[detail['sourceUrl']].items()}, seen
    return patch.object(a.d, 'prices', prices)


def candidate(source_id, home, away, prices, start='2026-11-17T19:00:00Z', sport='football'):
    url = f'https://www.sportytrader.com/pronostics/{source_id}-{source_id[2:]}/'
    return {'origin': 'sportytrader', 'sourceId': source_id, 'sourceUrl': url, 'editionDate': DAY,
            'teams': {'home': {'name': home}, 'away': {'name': away}}, 'sport': {'key': sport, 'name': sport.title()},
            'competition': {'name': 'Test'}, 'startsAtUtc': start,
            'pick': {'betType': 'match_winner', 'label': {'fr': f'Victoire de {home}', 'en': f'{home} to win'},
                     'side': '1', 'raw': f'Victoire de {home}'},
            'oddsUrl': f'https://www.sportytrader.com/cotes/{source_id}-{source_id[2:]}/',
            'observedAtUtc': d.utc_text(NOW), 'prices': {b: Decimal(p) for b, p in prices.items()},
            'ai': {'rationale': {'fr': WHY_FR, 'en': WHY_EN}}}


class VerifyLegTests(unittest.TestCase):
    def verify(self, value):
        return a.verify_leg(Pages(), a.normalize_leg(value, 'free', 1, []), DAY, NOW)

    def test_a_real_leg_is_priced_and_labelled_from_sportytrader_only(self):
        c = self.verify(leg(selection='plus de 2,5 buts'))
        self.assertEqual(c['pick']['betType'], 'over_under_goals')
        self.assertEqual(c['pick']['label'], {'fr': 'Plus de 2,5 buts', 'en': 'Over 2.5 goals'})
        self.assertEqual(c['pick']['raw'], 'Plus de 2,5 buts')
        self.assertEqual(c['prices']['Unibet'], Decimal('1.38'))
        self.assertEqual(c['startsAtUtc'], '2026-11-17T19:45:00Z')
        self.assertEqual(c['oddsUrl'], DENMARK_ODDS)
        self.assertTrue(c['ai']['kickoffMatches'])

    def test_the_ai_spelling_of_a_player_is_replaced_by_sportytraders_name(self):
        c = self.verify(leg(**ZVEREV_LEG))
        self.assertEqual(c['pick']['label'], {'fr': 'Victoire de Alexander Zverev', 'en': 'Alexander Zverev to win'})
        self.assertEqual(c['pick']['side'], '1')
        self.assertEqual(c['teams']['home']['name'], 'Alexander Zverev')

    def test_a_wrong_kickoff_is_recorded_but_sportytraders_clock_is_kept(self):
        c = self.verify(leg(kickoff='2026-11-17T20:45Z'))
        self.assertFalse(c['ai']['kickoffMatches'])
        self.assertEqual(c['startsAtUtc'], '2026-11-17T19:45:00Z')

    def test_wrong_or_reversed_teams_name_sportytraders_fixture(self):
        with self.assertRaises(a.Rejection) as caught:
            self.verify(leg(home='Norvège', away='Danemark'))
        self.assertEqual(caught.exception.code, 'ai_leg_home_away_reversed')
        self.assertIn('Danemark (domicile) – Norvège (extérieur)', caught.exception.detail)
        with self.assertRaises(a.Rejection) as caught:
            self.verify(leg(home='Lyon', away='Nantes'))
        self.assertEqual(caught.exception.code, 'ai_leg_teams_mismatch')
        with self.assertRaises(a.Rejection) as caught:
            self.verify(leg(home='Denmark', away='Norway'))
        self.assertEqual(caught.exception.code, 'ai_leg_teams_mismatch')

    def test_unsupported_bets_and_sports_are_refused(self):
        for selection in ('Match nul', 'Victoire de Danemark et plus de 2,5 buts', 'Plus de 2,5 buts à la mi-temps',
                          'Victoire de Lyon', 'Plus de 210,5 points'):
            with self.subTest(selection=selection), self.assertRaises(a.Rejection) as caught:
                self.verify(leg(selection=selection))
            self.assertEqual(caught.exception.code, 'ai_leg_selection_unsupported')
        with self.assertRaises(a.Rejection) as caught:
            self.verify(leg(sport='basketball'))
        self.assertEqual(caught.exception.code, 'ai_leg_sport_mismatch')

    def test_labels_never_carry_the_ai_wording(self):
        teams = {'home': {'name': 'Danemark'}, 'away': {'name': 'Norvège'}}
        cases = {'Danemark remboursé si nul': {'fr': 'Danemark remboursé si nul', 'en': 'Danemark: draw no bet'},
                 'danemark gagne par au moins 2 buts': {'fr': 'Danemark gagne par au moins 2 buts',
                                                        'en': 'Danemark to win by at least 2 goals'},
                 'MOINS DE 3,5 BUTS': {'fr': 'Moins de 3,5 buts', 'en': 'Under 3.5 goals'},
                 'les deux équipes marquent': {'fr': 'Les deux équipes marquent', 'en': 'Both teams to score: Yes'}}
        for phrase, label in cases.items():
            with self.subTest(phrase=phrase):
                pick = a.selection({'selection': phrase, 'home': 'Danemark', 'away': 'Norvège'}, teams, 'football')
                self.assertEqual(pick['label'], label)
                self.assertEqual(pick['raw'], label['fr'])

    def test_a_missing_page_or_a_redirect_is_permanent_and_a_network_failure_is_transient(self):
        result = a.evaluate(raw(free=[leg(url='https://www.sportytrader.com/pronostics/inconnu-1/'), leg(**ZVEREV_LEG)]),
                            DAY, NOW, Pages())
        self.assertEqual(result['state'], 'rejected')
        self.assertEqual(result['reasons'][0]['code'], 'daily_vip_source_http_404')
        self.assertEqual(result['reasons'][0]['detail'], 'page SportyTrader introuvable')
        result = a.evaluate(raw(free=[leg(), leg(**ZVEREV_LEG)]), DAY, NOW, Pages(failing={DENMARK_ODDS}))
        self.assertEqual(result['state'], 'retry')
        self.assertEqual(result['reasons'][0]['code'], 'ai_network_error')


class DeliveryShapeTests(unittest.TestCase):
    def reasons(self, data, edition=DAY):
        result = a.evaluate(data, edition, NOW, Pages())
        self.assertEqual(result['state'], 'rejected')
        return [r['code'] for r in result['reasons']]

    def test_the_delivery_is_a_closed_shape(self):
        self.assertEqual(self.reasons(b'{"edition": "2026-11-17", "free": {}, "free": {}}'), ['ai_delivery_invalid_json'])
        self.assertEqual(self.reasons(b'{"edition": NaN}'), ['ai_delivery_invalid_json'])
        self.assertEqual(self.reasons(b'\xff'), ['ai_delivery_invalid_json'])
        self.assertEqual(self.reasons(b' ' * (a.MAX_BYTES + 1)), ['ai_delivery_too_large'])
        self.assertEqual(self.reasons(raw(extra=1)), ['ai_delivery_shape_invalid'])
        self.assertEqual(self.reasons(raw(edition='2026-11-18')), ['ai_delivery_edition_mismatch'])

    def test_each_leg_is_a_closed_shape_with_plain_text(self):
        bad = {'odds': True, 'sportyTraderUrl': 'http://www.sportytrader.com/pronostics/danemark-norvege-387882/'}
        for name, value in bad.items():
            with self.subTest(name=name):
                codes = self.reasons(raw(free=[leg(**{name: value}), leg(**ZVEREV_LEG)]))
                self.assertIn(codes[0], {'ai_leg_odds_invalid', 'ai_leg_url_invalid'})
        for url in (DENMARK + '?x=1', 'https://www.sportytrader.com/cotes/danemark-norvege-8318353/',
                    'https://wwwXsportytrader.com/pronostics/danemark-norvege-387882/'):
            with self.subTest(url=url):
                self.assertEqual(self.reasons(raw(free=[leg(sportyTraderUrl=url), leg(**ZVEREV_LEG)]))[0], 'ai_leg_url_invalid')
        missing = leg()
        del missing['rationaleEn']
        self.assertEqual(self.reasons(raw(free=[missing, leg(**ZVEREV_LEG)])), ['ai_leg_shape_invalid'])
        self.assertEqual(self.reasons(raw(free=[leg(extra='x'), leg(**ZVEREV_LEG)])), ['ai_leg_shape_invalid'])
        self.assertEqual(self.reasons(raw(free=[leg(home='<b>Danemark</b>'), leg(**ZVEREV_LEG)])), ['ai_leg_text_invalid'])
        self.assertEqual(self.reasons(raw(free=[leg(sport='cricket'), leg(**ZVEREV_LEG)])), ['ai_leg_sport_invalid'])
        self.assertEqual(self.reasons(raw(free=[leg(kickoffUtc='19h45'), leg(**ZVEREV_LEG)])), ['ai_leg_kickoff_invalid'])

    def test_published_rationales_have_no_link_no_markup_and_real_content(self):
        for text in ('Voir www.example.com pour le détail de ce match très attendu ce soir.',
                     'Plus de détails sur https://exemple.fr concernant ce match très attendu.',
                     'Écrivez à contact@exemple.cm pour recevoir nos pronostics de ce match.',
                     'Pronostic : le Danemark gagne ce match très attendu par les supporters.',
                     'Trop court.'):
            with self.subTest(text=text):
                self.assertEqual(self.reasons(raw(free=[leg(rationale=text), leg(**ZVEREV_LEG)])), ['ai_leg_text_invalid'])
        # Not published: the VIP ticket has no room for a rationale.
        value = a.normalize_leg(leg(rationale='Voir www.example.com, court.'), 'vip', 1, [])
        self.assertEqual(value['rationale'], 'Voir www.example.com, court.')
        # Line breaks and spacing are folded into one plain line.
        value = a.normalize_leg(leg(rationale=WHY_FR.replace(' et ', '\n et\t')), 'free', 1, [])
        self.assertEqual(value['rationale'], WHY_FR)

    def test_combo_sizes_and_disjointness_are_checked_before_any_request(self):
        pages = Pages()
        result = a.evaluate(raw(free=[leg()], vip=[leg(**ZVEREV_LEG)] * 2), DAY, NOW, pages)
        self.assertEqual([r['code'] for r in result['reasons']], ['ai_part_leg_count', 'ai_part_leg_count'])
        result = a.evaluate(raw(free=[leg(), leg(**ZVEREV_LEG)], vip=[leg(), leg(**ZVEREV_LEG), leg()]), DAY, NOW, pages)
        self.assertEqual([r['code'] for r in result['reasons']], ['ai_fixture_repeated'])
        self.assertEqual(pages.requests, 0)

    def test_empty_combos_are_declined(self):
        result = a.evaluate(raw(), DAY, NOW, Pages())
        self.assertEqual((result['state'], result['reasons']), ('declined', []))


class PolicyTests(unittest.TestCase):
    def test_the_free_combo_is_accepted_on_observed_prices_with_the_ai_rationale(self):
        table = {DENMARK: {'Unibet': '1.25', 'Betclic': '1.24'}, ZVEREV: {'Unibet': '1.28', 'Betclic': '1.30'}}
        with priced(table):
            result = a.evaluate(raw(free=[leg(odds=1.20), leg(**ZVEREV_LEG)]), DAY, NOW, Pages())
        self.assertEqual(result['products']['free']['status'], 'verified')
        self.assertEqual(result['products']['free']['totalOdds'], 1.6)
        self.assertEqual(result['products']['free']['bookmaker'], 'Unibet')
        item = result['items']['free']
        a.validate_free(item, DAY, NOW)
        self.assertEqual(item['summary'], {'fr': '2 sélections · cote totale 1,60', 'en': '2 selections · total odds 1.60'})
        self.assertEqual([leg_['analysis']['fr'][0]['paragraphs'] for leg_ in item['legs']], [[WHY_FR], [WHY_FR]])
        self.assertEqual(item['legs'][0]['analysis']['en'][0]['paragraphs'], [WHY_EN])
        self.assertEqual([leg_['title']['fr'] for leg_ in item['legs']],
                         ['Alexander Zverev — Ben Shelton', 'Danemark — Norvège'])
        # The VIP was declined: the day is not settled for the PC.
        self.assertEqual(result['state'], 'rejected')
        self.assertEqual(result['reasons'], [{'product': 'vip', 'code': 'ai_part_declined',
                                              'detail': 'aucun combiné proposé pour cette partie'}])

    def test_the_observed_prices_decide_and_are_sent_back_to_the_ai(self):
        result = a.evaluate(raw(free=[leg(odds=1.25), leg(**ZVEREV_LEG)]), DAY, NOW, Pages())
        self.assertEqual(result['products']['free'], {'status': 'rejected'})
        problem = result['reasons'][0]
        self.assertEqual(problem['code'], 'ai_free_policy_unmet')
        self.assertIn('Danemark – Norvège, Plus de 2,5 buts : Unibet 1,38', problem['detail'])
        self.assertIn('Alexander Zverev – Ben Shelton, Victoire de Alexander Zverev : Unibet 1,40', problem['detail'])

    def test_choose_free_boundaries_and_bookmaker_preference(self):
        one = candidate('sp1', 'A', 'B', {'Unibet': '1.24', 'Betclic': '1.25'})
        two = candidate('sp2', 'C', 'D', {'Unibet': '1.25', 'Betclic': '1.32'})
        legs, books, label, total = a.choose_free([one, two])
        self.assertEqual((books, label, total), (('Unibet', 'Unibet'), 'Unibet', Decimal('1.55')))
        two['prices'] = {'Unibet': Decimal('1.34'), 'Betclic': Decimal('1.32')}
        self.assertEqual(a.choose_free([one, two])[2], 'Betclic')     # Unibet 1.6616; Betclic 1.65 exactly
        for low, high in (('1.24', '1.249'), ('1.25', '1.3201')):       # 1.54876 and 1.650125
            one['prices'], two['prices'] = {'Unibet': Decimal(low)}, {'Unibet': Decimal(high)}
            self.assertIsNone(a.choose_free([one, two]))
        one['prices'], two['prices'] = {'Unibet': Decimal('1.25')}, {'Betclic': Decimal('1.28')}
        legs, books, label, total = a.choose_free([one, two])
        self.assertEqual((books, label, total), (('Unibet', 'Betclic'), d.MIXED_BOOKMAKERS, Decimal('1.60')))
        three = candidate('sp3', 'A', 'E', {'Unibet': '1.01'})
        self.assertIsNone(a.choose_free([one, three]))                  # same participant twice
        self.assertIsNone(a.choose_free([one]))

    def test_the_vip_keeps_the_owner_rules_and_no_ai_text(self):
        legs = [candidate('sp1', 'A', 'B', {'Unibet': '1.45'}), candidate('sp2', 'C', 'D', {'Unibet': '1.50'}),
                candidate('sp3', 'E', 'F', {'Unibet': '1.52'})]
        item = a.vip_combo(legs, DAY, NOW)
        self.assertEqual((item['selection']['totalOdds'], item['dailyVip']['publisher']), (3.31, 'SportyTrader'))
        self.assertNotIn(WHY_FR, json.dumps(item, ensure_ascii=False))
        legs[2]['prices'] = {'Unibet': Decimal('1.62')}
        with self.assertRaises(a.Rejection) as caught:
            a.vip_combo(legs, DAY, NOW)
        self.assertEqual(caught.exception.code, 'ai_vip_policy_unmet')

    def test_free_and_vip_never_share_a_participant(self):
        free = [candidate('sp1', 'A', 'B', {'Unibet': '1.25'}), candidate('sp2', 'C', 'D', {'Unibet': '1.28'})]
        vip = [candidate('sp3', 'A', 'X', {'Unibet': '1.45'}), candidate('sp4', 'E', 'F', {'Unibet': '1.50'}),
               candidate('sp5', 'G', 'H', {'Unibet': '1.52'})]
        verified = {c['sourceUrl']: c for c in free + vip}
        with patch.object(a, 'verify_leg', lambda fetcher, value, *args, **kwargs: deepcopy(verified[value['url']])):
            result = a.evaluate(raw(free=[leg(sportyTraderUrl=c['sourceUrl']) for c in free],
                                    vip=[leg(sportyTraderUrl=c['sourceUrl']) for c in vip]), DAY, NOW, Pages())
        self.assertEqual(result['products']['free']['status'], 'verified')
        self.assertEqual(result['products']['vip'], {'status': 'rejected'})
        self.assertEqual(result['reasons'][0]['code'], 'ai_free_vip_share_fixture')
        self.assertIsNone(result['items']['vip'])

    def test_without_an_ai_free_combo_the_vip_avoids_the_rdj_journal(self):
        vip = [candidate('sp3', 'A', 'X', {'Unibet': '1.45'}), candidate('sp4', 'E', 'F', {'Unibet': '1.50'}),
               candidate('sp5', 'G', 'H', {'Unibet': '1.52'})]
        verified = {c['sourceUrl']: c for c in vip}
        journal = [{'sourceId': '2026-11-17-card-1', 'sport': 'football', 'teams': {'home': {'name': 'X'}, 'away': {'name': 'A'}}}]
        with patch.object(a, 'verify_leg', lambda fetcher, value, *args, **kwargs: deepcopy(verified[value['url']])):
            data = raw(vip=[leg(sportyTraderUrl=c['sourceUrl']) for c in vip])
            self.assertEqual(a.evaluate(data, DAY, NOW, Pages())['products']['vip']['status'], 'verified')
            result = a.evaluate(data, DAY, NOW, Pages(), free_journal=journal)
        self.assertEqual(result['products']['vip'], {'status': 'rejected'})
        self.assertEqual(result['reasons'][0]['code'], 'ai_vip_fixture_in_free_journal')


class RunTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        root = Path(self.temp.name)
        self.inbox, self.verdicts, self.output = root / 'inbox', root / 'verdicts', root / 'state'
        for folder in (self.inbox, self.verdicts, self.output):
            folder.mkdir()
        self.args = SimpleNamespace(output=str(self.output), inbox=str(self.inbox), verdicts=str(self.verdicts),
                                    edition=None, file=None, max_requests=24, max_seconds=150, cache_ttl_seconds=300)

    def tearDown(self):
        self.temp.cleanup()

    def run_once(self, mode='shadow', now=NOW, pages=None):
        return a.run(self.args, now=now, fetcher=pages or Pages(), environ={'WINTIPS_EDITORIAL_AI_MODE': mode})

    def test_shadow_mode_writes_one_verdict_per_new_submission(self):
        (self.inbox / f'{DAY}-100000-7.json').write_bytes(raw(free=[leg(), leg(**ZVEREV_LEG)]))
        (self.inbox / f'.{DAY}-100500-8.json').write_bytes(b'partial')      # mailbox temporary file
        (self.inbox / '2026-11-16-100000-9.json').write_bytes(b'{}')       # another edition
        self.assertEqual(self.run_once(), 3)
        verdict = json.loads((self.verdicts / f'{DAY}.json').read_text('utf-8'))
        self.assertEqual((verdict['state'], verdict['mode'], verdict['submission']),
                         ('rejected', 'shadow', f'{DAY}-100000-7.json'))
        self.assertEqual(verdict['reasons'][0]['code'], 'ai_free_policy_unmet')
        audit = json.loads((self.output / 'ai' / DAY / f'{DAY}-100000-7.audit.json').read_text('utf-8'))
        self.assertEqual(audit['audit']['candidates']['free'][0]['prices']['Unibet'], '1.38')
        pages = Pages()
        self.assertEqual(self.run_once(pages=pages), 0)                    # already judged
        self.assertEqual(pages.requests, 0)
        table = {DENMARK: {'Unibet': '1.25'}, ZVEREV: {'Unibet': '1.28'}}
        (self.inbox / f'{DAY}-102000-11.json').write_bytes(raw(free=[leg(), leg(**ZVEREV_LEG)], vip=[]))
        with priced(table):
            self.run_once()
        verdict = json.loads((self.verdicts / f'{DAY}.json').read_text('utf-8'))
        self.assertEqual((verdict['submission'], verdict['products']['free']['totalOdds']), (f'{DAY}-102000-11.json', 1.6))

    def test_transient_failures_are_retried_then_rejected(self):
        (self.inbox / f'{DAY}-100000-7.json').write_bytes(raw(free=[leg(), leg(**ZVEREV_LEG)]))
        down = Pages(failing={DENMARK})
        self.assertEqual([self.run_once(pages=down) for _ in range(4)], [4, 4, 3, 0])
        verdict = json.loads((self.verdicts / f'{DAY}.json').read_text('utf-8'))
        self.assertEqual(verdict['state'], 'rejected')

    def test_off_mode_after_cutoff_or_without_submission_reads_nothing(self):
        (self.inbox / f'{DAY}-100000-7.json').write_bytes(raw(free=[leg(), leg(**ZVEREV_LEG)]))
        pages = Pages()
        self.assertEqual(self.run_once(mode='off', pages=pages), 0)
        self.assertEqual(self.run_once(mode='bogus', pages=pages), 0)
        self.assertEqual(self.run_once(now=NOW.replace(hour=12), pages=pages), 0)
        self.assertEqual(pages.requests, 0)
        self.assertFalse((self.verdicts / f'{DAY}.json').exists())

    def test_a_manual_file_check_prints_and_writes_nothing(self):
        path = self.output / 'delivery.json'
        path.write_bytes(raw(free=[leg(), leg(**ZVEREV_LEG)]))
        self.args.file = str(path)
        with patch('sys.stdout') as stdout:
            self.assertEqual(self.run_once(mode='off'), 3)
        printed = json.loads(''.join(call.args[0] for call in stdout.write.call_args_list))
        self.assertEqual(printed['verdict']['mode'], 'manual')
        self.assertFalse((self.verdicts / f'{DAY}.json').exists())
        self.assertFalse((self.output / 'ai').exists())


ABSENT = 'https://www.sportytrader.com/pronostics/absent-1/'


def pool(urls=(ZVEREV, DENMARK, ABSENT)):
    return patch.object(a.d, 'discover_pool', lambda fetcher, now, edition, lead, **kwargs: (list(urls), set(urls)))


def menu_leg(match, bet):
    value = {name: match[name] for name in ('sport', 'competition', 'home', 'away', 'kickoffUtc', 'sportyTraderUrl')}
    book, odds = sorted(bet['odds'].items())[0]
    value.update(selection=bet['selection'], odds=odds, bookmaker=book, rationale=WHY_FR, rationaleEn=WHY_EN)
    return value


class MenuTests(unittest.TestCase):
    """Claude never reads SportyTrader: it chooses from fixtures this worker proved."""

    def test_the_menu_lists_proven_fixtures_by_kickoff_with_their_observed_odds(self):
        with pool():
            menu, issues = a.build_menu(Pages(), DAY, NOW)
        self.assertEqual((menu['state'], menu['version'], menu['edition'], menu['earliestKickoffUtc']),
                         ('ready', 1, DAY, '2026-11-17T12:00:00Z'))
        self.assertEqual([m['sportyTraderUrl'] for m in menu['matches']], [ZVEREV, DENMARK])
        zverev, denmark = menu['matches']
        self.assertEqual({k: denmark[k] for k in ('sport', 'competition', 'home', 'away', 'kickoffUtc', 'sportyTraderPick')},
                         {'sport': 'football', 'competition': 'Ligue des Nations', 'home': 'Danemark', 'away': 'Norvège',
                          'kickoffUtc': '2026-11-17T19:45:00Z', 'sportyTraderPick': 'Plus de 2,5 buts'})
        # The publisher's pick first, then the plain bets its odds page prices.
        self.assertEqual(denmark['markets'][0], {'selection': 'Plus de 2,5 buts',
                                                 'odds': {'Bwin': 1.37, 'PMU Play': 1.33, 'Unibet': 1.38, 'Winamax': 1.35}})
        self.assertEqual([m['selection'] for m in denmark['markets'][1:]],
                         ['Victoire de Danemark', 'Victoire de Norvège', 'Moins de 2,5 buts', 'Moins de 3,5 buts'])
        self.assertEqual([m['selection'] for m in zverev['markets']], ['Victoire de Alexander Zverev', 'Victoire de Ben Shelton'])
        self.assertEqual(zverev['markets'][0]['odds']['Unibet'], 1.4)
        self.assertEqual(issues, [{'url': ABSENT, 'code': 'daily_vip_source_http_404'}])
        json.dumps(menu)  # plain JSON, no Decimal

    def test_every_bet_of_the_menu_is_proven_again_at_the_same_prices(self):
        with pool():
            menu, _ = a.build_menu(Pages(), DAY, NOW)
        for match in menu['matches']:
            for bet in match['markets']:
                with self.subTest(match=match['home'], bet=bet['selection']):
                    c = a.verify_leg(Pages(), a.normalize_leg(menu_leg(match, bet), 'vip', 1, []), DAY, NOW)
                    self.assertEqual({book: float(price) for book, price in c['prices'].items()}, bet['odds'])
                    self.assertEqual(c['pick']['label']['fr'], bet['selection'])
                    self.assertTrue(c['ai']['kickoffMatches'])

    def test_free_journal_unpriced_and_unreachable_fixtures_are_left_out(self):
        journal = [{'sourceId': '2026-11-17-card-1', 'sport': 'football',
                    'teams': {'home': {'name': 'Norvège'}, 'away': {'name': 'Danemark'}}}]
        with pool():
            menu, issues = a.build_menu(Pages(), DAY, NOW, free_journal=journal)
        self.assertEqual([m['sportyTraderUrl'] for m in menu['matches']], [ZVEREV])
        self.assertIn({'url': DENMARK, 'code': 'daily_vip_free_journal_fixture'}, issues)
        pages = dict(PAGES)
        del pages[DENMARK_ODDS]
        with pool():
            menu, issues = a.build_menu(Pages(pages, failing={ZVEREV_ODDS}), DAY, NOW)
        self.assertEqual(menu['matches'], [])
        self.assertIn({'url': ZVEREV, 'code': 'ai_menu_candidate_unavailable'}, issues)
        self.assertIn({'url': DENMARK, 'code': 'ai_menu_no_priced_bet'}, issues)

    def test_fixtures_outside_the_window_are_left_out(self):
        with pool():
            late = NOW.replace(hour=19, minute=20)
            menu, issues = a.build_menu(Pages(saved=late), DAY, late)
        self.assertEqual(menu['matches'], [])
        for url in (ZVEREV, DENMARK):
            self.assertIn({'url': url, 'code': 'daily_vip_event_started_or_too_close'}, issues)

    def test_the_request_budget_stops_the_menu(self):
        pages = Pages()
        pages.max_requests = 3
        with pool():
            menu, issues = a.build_menu(pages, DAY, NOW)
        self.assertEqual([m['sportyTraderUrl'] for m in menu['matches']], [ZVEREV])
        self.assertEqual(issues[-1], {'code': 'daily_vip_discovery_budget_reached'})
        self.assertEqual(pages.requests, 2)


class RunMenuTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        root = Path(self.temp.name)
        self.verdicts, self.output = root / 'verdicts', root / 'state'
        for folder in (self.verdicts, self.output):
            folder.mkdir()
        self.args = SimpleNamespace(output=str(self.output), verdicts=str(self.verdicts), edition=None, stdout=False,
                                    max_requests=100, max_seconds=420, cache_ttl_seconds=300)
        self.path = self.verdicts / f'menu-{DAY}.json'

    def tearDown(self):
        self.temp.cleanup()

    def run_once(self, now, mode='shadow'):
        pages = Pages(saved=now)
        with pool():
            self.assertEqual(a.run_menu(self.args, now=now, fetcher=pages, environ={'WINTIPS_EDITORIAL_AI_MODE': mode}), 0)
        return pages.requests

    def test_the_menu_is_written_for_the_mailbox_and_rebuilt_once_stale(self):
        first = NOW.replace(hour=7, minute=35)
        (self.verdicts / 'menu-2026-11-09.json').write_text('{}', 'utf-8')    # older than a week
        (self.verdicts / 'menu-2026-11-12.json').write_text('{}', 'utf-8')
        self.assertEqual(self.run_once(first), 5)
        menu = json.loads(self.path.read_text('utf-8'))
        self.assertEqual((menu['generatedAtUtc'], len(menu['matches'])), ('2026-11-17T07:35:00Z', 2))
        if os.name != 'nt':
            self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o640)
        self.assertFalse((self.verdicts / 'menu-2026-11-09.json').exists())
        self.assertTrue((self.verdicts / 'menu-2026-11-12.json').exists())
        audit = json.loads((self.output / 'ai' / DAY / 'menu.audit.json').read_text('utf-8'))
        self.assertEqual(audit['matches'], 2)
        self.assertEqual(self.run_once(first + timedelta(minutes=60)), 0)        # still fresh
        self.assertEqual(self.run_once(first + timedelta(minutes=120)), 5)       # stale: rebuilt
        self.assertEqual(json.loads(self.path.read_text('utf-8'))['generatedAtUtc'], '2026-11-17T09:35:00Z')

    def test_an_empty_menu_is_rebuilt_at_the_next_run(self):
        first = NOW.replace(hour=7, minute=35)
        with pool(()):
            a.run_menu(self.args, now=first, fetcher=Pages(saved=first), environ={'WINTIPS_EDITORIAL_AI_MODE': 'shadow'})
        self.assertEqual(json.loads(self.path.read_text('utf-8'))['matches'], [])
        self.assertEqual(self.run_once(first + timedelta(minutes=60)), 5)

    def test_off_mode_and_the_cutoff_write_no_menu(self):
        self.assertEqual(self.run_once(NOW.replace(hour=8), mode='off'), 0)
        self.assertEqual(self.run_once(NOW.replace(hour=12)), 0)
        self.assertFalse(self.path.exists())

    def test_stdout_prints_the_menu_and_writes_nothing(self):
        self.args.stdout = True
        with patch('sys.stdout') as stdout:
            self.run_once(NOW, mode='off')
        printed = json.loads(''.join(call.args[0] for call in stdout.write.call_args_list))
        self.assertEqual(len(printed['matches']), 2)
        self.assertEqual(printed['issues'], [{'url': ABSENT, 'code': 'daily_vip_source_http_404'}])
        self.assertFalse(self.path.exists())
        self.assertFalse((self.output / 'ai').exists())


MAILBOX = Path(__file__).resolve().parents[1] / 'deploy' / 'wintips-ai' / 'mailbox.py'


class MailboxMenuTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location('wintips_ai_mailbox', MAILBOX)
        self.mailbox = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.mailbox)
        self.temp = TemporaryDirectory()
        self.mailbox.VERDICTS = self.temp.name
        self.today = self.mailbox.edition_today(datetime.now(timezone.utc))

    def tearDown(self):
        self.temp.cleanup()

    def call(self, command):
        with patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': command}), patch('sys.stdout') as stdout, \
                patch.object(self.mailbox.os, 'O_NOFOLLOW', getattr(os, 'O_NOFOLLOW', 0), create=True), \
                self.assertRaises(SystemExit) as exited:
            self.mailbox.main()
        return exited.exception.code, json.loads(''.join(call.args[0] for call in stdout.write.call_args_list))

    def test_menu_prints_the_workers_menu_of_the_day_or_none(self):
        self.assertEqual(self.call(f'menu {self.today}'), (0, {'state': 'none'}))
        menu = {'state': 'ready', 'edition': self.today, 'matches': [{'home': 'Norvège'}]}
        Path(self.temp.name, f'menu-{self.today}.json').write_text(json.dumps(menu, ensure_ascii=False), 'utf-8')
        self.assertEqual(self.call(f'menu {self.today}'), (0, menu))
        Path(self.temp.name, f'menu-{self.today}.json').write_bytes(b'{' + b' ' * (512 * 1024) + b'}')
        self.assertEqual(self.call(f'menu {self.today}'), (0, {'state': 'unknown', 'reason': 'menu_too_large'}))
        self.assertEqual(self.call('menu 2000-01-01')[1]['reason'], 'edition_not_today')
        self.assertEqual(self.call(f'cat {self.today}')[1]['reason'], 'unknown_command')


if __name__ == '__main__':
    unittest.main()
