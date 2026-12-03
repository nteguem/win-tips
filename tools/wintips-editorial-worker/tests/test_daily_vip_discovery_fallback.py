"""SportyTrader discovery: daily, general and sport indexes in one bounded pool.

Indexes only supply links. Each linked event still proves its own edition,
author recommendation and exact market independently.
"""
from datetime import datetime, timezone
from decimal import Decimal
import time
import unittest
from unittest.mock import patch

from editorial_worker import daily_vip as d
from editorial_worker import daily_vip_rdj as rdj

DAY = '2026-11-19'
NOW = datetime(2026, 11, 19, 9, tzinfo=timezone.utc)
LINK = 'https://www.sportytrader.com/pronostics/first-fixture-388053/'


def link(number):
    return LINK.replace('388053', str(number))


def anchors(links):
    return ''.join(f'<a href="{url}">Fixture</a>' for url in links)


def wrapper(links):
    return '<div class="pronostics-wrapper">' + anchors(links) + '</div>'


class Publisher:
    """Serves SportyTrader indexes by URL; RDJ and unknown pages are empty."""

    def __init__(self, pages=None, *, status=None, maximum=80, seconds=420):
        self.pages, self.status = pages or {}, status or {}
        self.max_requests, self.max_seconds, self.timeout = maximum, seconds, 20
        self.requests, self.calls, self.started = 0, [], time.monotonic()

    def get(self, url):
        if self.requests >= self.max_requests:
            raise AssertionError('The request budget must never be exceeded')
        self.requests += 1
        self.calls.append(url)
        return {'status': self.status.get(url, 200), 'body': self.pages.get(url, ''),
                'saved': NOW.timestamp(), 'final_url': url}


def verified(entry, url, *args):
    identity = d.PREDICTION_PATH.fullmatch(d.urlsplit(url).path)[1]
    return {'sourceId': 'sp' + identity, 'sourceUrl': url, 'editionDate': DAY,
            'teams': {'home': {'name': 'Home ' + identity}, 'away': {'name': 'Away ' + identity}},
            'sport': {'key': 'football', 'name': 'Football'}, 'competition': {},
            'startsAtUtc': '2026-11-19T17:00:00Z',
            'pick': {'betType': 'match_winner', 'side': '1',
                     'label': {'fr': 'Victoire domicile', 'en': 'Home to win'}, 'raw': 'Victoire domicile'},
            'oddsUrl': url.replace('/pronostics/', '/cotes/')}


class DiscoveryPoolTests(unittest.TestCase):
    def pool(self, fetcher, issues=None, consulted=None):
        return d.discover_pool(fetcher, lambda: NOW, DAY, 30,
                               consulted=[] if consulted is None else consulted,
                               issues=[] if issues is None else issues)

    def test_each_index_is_read_once_and_sports_and_indexes_are_interleaved(self):
        football, tennis = [link(100 + n) for n in range(5)], [link(200 + n) for n in range(2)]
        fetcher = Publisher({d.INDEX_URL: wrapper(football) + wrapper(tennis),
                             d.SOURCE_URL: anchors([link(300), football[0]]),
                             d.SOURCE_URL + 'basket/': anchors([link(400)])})
        consulted, issues = [], []
        pool, seen = self.pool(fetcher, issues, consulted)
        # A busy football day cannot hide tennis, the general index or basketball.
        self.assertEqual(pool, [football[0], tennis[0], link(300), link(400),
                                football[1], tennis[1], *football[2:]])
        self.assertEqual(consulted, [d.INDEX_URL, d.SOURCE_URL, *d.SPORT_INDEX_URLS])
        self.assertEqual(fetcher.calls, consulted)
        self.assertEqual(seen, set(pool))
        self.assertEqual(issues, [])

    def test_publisher_advertised_sport_indexes_are_followed_once(self):
        sports = ''.join(f'<a href="/pronostics/{s}/">{s}</a>'
                         for s in ('handball', 'hockey', 'volley', 'baseball', 'handball'))
        fetcher = Publisher({d.INDEX_URL: sports + anchors([LINK]),
                             d.SOURCE_URL + 'handball/': anchors([link(500)])})
        pool, _ = self.pool(fetcher)
        self.assertEqual(pool, [LINK, link(500)])
        self.assertEqual(fetcher.calls.count(d.SOURCE_URL + 'handball/'), 1)
        self.assertEqual(len(fetcher.calls), 10)

    def test_card_clock_prefilter_applies_the_12_00_gmt_window(self):
        def card(number, clock):
            url = link(number)
            return (f'<div data-navigation-url-value="{url}"><a href="{url}">x</a>'
                    f'<p class="font-bold">{clock}</p></div>')
        # 12:45 Paris is 11:45 GMT; 13:00 Paris is exactly 12:00 GMT.
        page = (card(601, '19 nov. 2026, 12:45') + card(602, '19 nov. 2026, 13:00')
                + card(603, '20 nov. 2026, 20:30') + anchors([link(604)]))
        issues = []
        pool, seen = self.pool(Publisher({d.INDEX_URL: page}), issues)
        self.assertEqual(pool, [link(602), link(604)])
        self.assertEqual(seen, {link(601), link(602), link(603), link(604)})
        self.assertEqual(issues, [{'url': link(601), 'code': 'daily_vip_card_outside_window'},
                                  {'url': link(603), 'code': 'daily_vip_card_outside_window'}])

    def test_a_failed_index_never_hides_the_others(self):
        issues = []
        pool, _ = self.pool(Publisher({d.INDEX_URL: anchors([LINK])}, status={d.SOURCE_URL: 503}), issues)
        self.assertEqual(pool, [LINK])
        self.assertEqual(issues, [{'url': d.SOURCE_URL, 'code': 'daily_vip_source_http_503'}])

    def test_unreadable_indexes_are_an_outage_and_empty_indexes_are_absence(self):
        down = {url: 503 for url in (d.INDEX_URL, d.SOURCE_URL, *d.SPORT_INDEX_URLS)}
        with self.assertRaisesRegex(d.DailyVipError, 'discovery_unavailable'):
            self.pool(Publisher(status=down))
        self.assertEqual(self.pool(Publisher()), ([], set()))


class CollectBudgetTests(unittest.TestCase):
    def run_collect(self, fetcher, quotes=None, *, reject_all=False):
        quotes = quotes or {}

        def prices(entry, detail, *args):
            return {'Unibet': Decimal(quotes.get(detail['sourceUrl'], '1.50'))}, d.utc_text(NOW)
        rejected = d.DailyVipError('daily_vip_recommendation_identity_conflict')
        with patch.object(d, 'prediction', side_effect=rejected if reject_all else verified), \
                patch.object(d, 'prices', side_effect=prices):
            return d.collect(DAY, fetcher, now=NOW)

    def test_three_verified_events_form_the_coupon_and_each_page_is_read_once(self):
        links = [LINK, link(388054), link(388055)]
        fetcher = Publisher({d.INDEX_URL: anchors(links), d.SOURCE_URL: anchors([LINK])})
        result = self.run_collect(fetcher, dict(zip(links, ('1.40', '1.50', '1.55'))))
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(result['items'][0]['selection']['totalOdds'], 3.26)
        self.assertTrue(all(fetcher.calls.count(url) == 1 for url in links))
        audit = result['dailyVipAudit']
        self.assertEqual((audit['discoveredCount'], audit['attemptedCandidateCount'],
                          audit['verifiedCandidateCount'], audit['inPolicyCandidateCount']), (3, 3, 3, 3))
        self.assertEqual(audit['discoveryUrls'], [d.INDEX_URL, d.SOURCE_URL, *d.SPORT_INDEX_URLS, *rdj.INDEXES])
        # RDJ is read before SportyTrader, inside its own bounded share.
        self.assertEqual(fetcher.calls[:len(rdj.INDEXES)], list(rdj.INDEXES))

    def test_attempts_are_capped_and_the_request_budget_is_never_exceeded(self):
        links = [link(390000 + n) for n in range(50)]
        for maximum, attempts in [(80, d.MAX_CANDIDATES), (30, 17)]:
            with self.subTest(maximum=maximum):
                fetcher = Publisher({d.INDEX_URL: anchors(links)}, maximum=maximum)
                result = self.run_collect(fetcher, reject_all=True)
                audit = result['dailyVipAudit']
                self.assertEqual(audit['discoveredCount'], 50)
                self.assertEqual(audit['attemptedCandidateCount'], attempts)
                self.assertLessEqual(fetcher.requests, maximum)
                self.assertIn({'code': 'daily_vip_discovery_budget_reached'}, result['issues'])
                self.assertEqual(result['status'], 'candidates_unusable')

    def test_time_budget_stops_before_a_page_pair_cannot_finish(self):
        fetcher = Publisher({d.INDEX_URL: anchors([LINK])})
        fetcher.started -= 390
        result = self.run_collect(fetcher)
        self.assertNotIn(LINK, fetcher.calls)
        self.assertIn({'code': 'daily_vip_discovery_budget_reached'}, result['issues'])

    def test_budget_end_keeps_the_verified_candidates(self):
        links = [LINK, link(388054), link(388055), link(388056)]
        fetcher = Publisher({d.INDEX_URL: anchors(links)}, maximum=len(rdj.INDEXES) + 6 + 6)
        result = self.run_collect(fetcher, dict(zip(links, ('1.40', '1.50', '1.55', '1.45'))))
        self.assertEqual(result['status'], 'ready')
        self.assertEqual(result['dailyVipAudit']['verifiedCandidateCount'], 3)
        self.assertIn({'code': 'daily_vip_discovery_budget_reached'}, result['issues'])
        self.assertNotIn(link(388056), fetcher.calls)

    def test_tennis_score_market_is_never_accepted_for_another_sport(self):
        links = [LINK, link(388054), link(388055)]

        def prediction(entry, url, *args):
            value = verified(entry, url)
            if url == LINK:
                value.update(sport={'key': 'tennis', 'name': 'Tennis'},
                             pick={'betType': 'correct_score', 'side': '2-0', 'raw': 'Victoire en 2 sets',
                                   'label': {'fr': 'Victoire en 2 sets', 'en': 'Home to win in straight sets'}})
            return value
        quotes = dict(zip(links, ('1.40', '1.50', '1.55')))
        with patch.object(d, 'prediction', side_effect=prediction), \
                patch.object(d, 'prices', side_effect=lambda e, detail, *a: (
                    {'Unibet': Decimal(quotes[detail['sourceUrl']])}, d.utc_text(NOW))):
            result = d.collect(DAY, Publisher({d.INDEX_URL: anchors(links)}), now=NOW)
        coupon = result['items'][0]
        self.assertIn('correct_score', [leg['selection']['betType'] for leg in coupon['legs']])
        next(leg for leg in coupon['legs'] if leg['selection']['betType'] == 'correct_score')['sport']['key'] = 'football'
        with self.assertRaisesRegex(d.DailyVipError, 'market_sport_conflict'):
            d.validate(coupon, DAY, NOW)


if __name__ == '__main__':
    unittest.main()
