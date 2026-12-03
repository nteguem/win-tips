"""RueDesJoueurs expert predictions as daily VIP candidates.

Only the publisher's own match prediction pages ("Lire l'analyse" from its
sport indexes) are used; Le Petit Journal / Journal du parieur is a free
product and never feeds the VIP coupon. The selection is the expert's explicit
1N2 box or authored bold conclusion; its price is the author's quoted
"(cote à X)" for that exact pick, attributed to the bookmaker the same block
names ("... chez Unibet"). An unnamed or ambiguous price excludes the event.

RDJ prints offset-free French clocks. They are Europe/Paris wall times and are
converted to UTC here (the free journal keeps its historical convention).
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import re
from urllib.parse import urlsplit

from .calendar import paris_timezone
from .http import FetchError
from .vendor import rdj_collector as rdj
from .daily_vip_markets import parse_recommendation, DailyVipMarketError

HOST = 'https://www.ruedesjoueurs.com'
INDEXES = tuple(HOST + '/pronostics/' + name + '.html'
                for name in ('foot', 'basket', 'tennis', 'rugby', 'handball', 'volleyball'))
MATCH_PATH = re.compile(r'/pronostic/(?!statistiques/)[^/?#]+-(\d+)\.html')
SPORT_NAMES = {'football': 'Football', 'basketball': 'Basketball', 'tennis': 'Tennis', 'rugby': 'Rugby',
               'handball': 'Handball', 'volleyball': 'Volleyball'}
# Folded bookmaker names as RDJ prints them -> the daily VIP's canonical names.
BOOKMAKERS = {'unibet': 'Unibet', 'winamax': 'Winamax', 'betclic': 'Betclic', 'pmu play sport': 'PMU Play',
              'pmu play': 'PMU Play', 'pmu sport': 'PMU Play', 'pmu': 'PMU Play', 'parions sport': 'Parions Sport',
              'parionssport': 'Parions Sport', 'zebet': 'Zebet', 'netbet': 'Netbet', 'bwin': 'Bwin',
              'vbet': 'Vbet', 'betsson': 'Betsson', 'bet365': 'Bet365'}
_BOOK_PATTERN = re.compile(r'\bchez\s+(' + '|'.join(sorted((re.escape(k) for k in BOOKMAKERS), key=len, reverse=True)) + r')\b')
MAX_PAGES = 16


class RdjCandidateError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(value, code):
    if not value:
        raise RdjCandidateError(code)


def canonical(href):
    p = urlsplit(href if href.startswith('http') else HOST + href)
    if p.scheme != 'https' or p.hostname != 'www.ruedesjoueurs.com' or p.query or p.fragment or p.port:
        return None
    return HOST + p.path if MATCH_PATH.fullmatch(p.path) else None


def kickoff_utc(value):
    """A naive RDJ clock is Paris wall time; an ambiguous DST fold is refused."""
    if value.tzinfo is not None:
        return value.astimezone(timezone.utc)
    tz = paris_timezone()
    instants = {value.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc) for fold in (0, 1)
                if value.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc).astimezone(tz).replace(tzinfo=None) == value}
    require(len(instants) == 1, 'rdj_vip_clock_dst_ambiguous')
    return instants.pop()


def expert_pick(detail, root):
    """The expert's highlighted 1N2 box, else one authored bold conclusion."""
    outcome = detail.get('expert_headline', {}).get('outcome_1n2')
    if outcome in {'1', '2'}:
        return 'Victoire ' + detail['home' if outcome == '1' else 'away']
    require(outcome != 'N', 'rdj_vip_draw_pick_excluded')
    labels = []
    for heading in rdj.find(root, lambda n: n.tag == 'h2' and re.match(r'pronostics?\s+(?:1n2|1-2)\s+du match\b', rdj.folded(n.plain()))):
        siblings = heading.parent.children
        start = next(i for i, n in enumerate(siblings) if n is heading)
        for node in siblings[start + 1:]:
            if isinstance(node, rdj.Node) and node.tag == 'h2':
                break
            if isinstance(node, rdj.Node):
                labels.extend(b.plain().rstrip('.') for b in rdj.find(node, lambda n: n.tag in {'b', 'strong'}))
    labels = list(dict.fromkeys(label for label in labels if label))
    require(len(labels) == 1, 'rdj_vip_expert_selection_missing_or_ambiguous')
    return labels[0]


def priced(detail, root, label):
    """The author's single quoted price for this pick and its named bookmaker."""
    rows = [row for row in detail.get('detail_priced_markets', []) if rdj.folded(row['pick_fr']) == rdj.folded(label)]
    prices = {row['odds'] for row in rows}
    require(len(prices) == 1, 'rdj_vip_price_missing_or_ambiguous')
    try:
        price = Decimal(prices.pop())
    except InvalidOperation:
        raise RdjCandidateError('rdj_vip_price_invalid') from None
    require(price.is_finite() and Decimal('1') < price <= Decimal('20'), 'rdj_vip_price_invalid')
    plain = rdj.folded(rdj.text(root.plain()))
    books = set()
    for row in rows:
        excerpt = rdj.folded(rdj.text(row['excerpt_fr']))
        anchor = plain.find(excerpt)
        if anchor < 0:
            continue
        # The promotion naming the bookmaker follows the quoted price
        # ("(cote à 1,65) pour tenter de gagner ... chez Unibet"). The window
        # stops at the next quoted price, whose bookmaker is never borrowed.
        start = anchor + len(excerpt)
        end = start + 260
        following = plain.find('(cote', start)
        if 0 <= following < end:
            end = following
        found = _BOOK_PATTERN.search(plain, start, end)
        if found:
            books.add(BOOKMAKERS[found[1]])
    require(len(books) == 1, 'rdj_vip_bookmaker_missing_or_ambiguous')
    return books.pop(), price


def candidate(url, entry, edition, now, *, lead, earliest):
    require(entry.get('status') == 200, 'rdj_vip_http_' + str(entry.get('status')))
    require(canonical(entry.get('final_url') or '') == url, 'rdj_vip_redirected')
    page = rdj.FetchedPage(entry['final_url'], entry['body'], entry['status'])
    detail = rdj._detail(page)
    root = rdj.Document(page.html).root
    sport = detail['sport']
    require(sport in SPORT_NAMES, 'rdj_vip_sport_unsupported')
    start = kickoff_utc(detail['kickoff'])
    require(start.astimezone(paris_timezone()).date().isoformat() == edition, 'rdj_vip_wrong_edition')
    require(start >= earliest, 'rdj_vip_event_before_window')
    require(start > now + timedelta(minutes=lead), 'rdj_vip_event_started_or_too_close')
    teams = {'home': {'name': detail['home']}, 'away': {'name': detail['away']}}
    label = expert_pick(detail, root)
    pick = parse_recommendation(label, teams, sport)
    require(pick is not None, 'rdj_vip_market_unsupported')
    book, price = priced(detail, root, label)
    observed = datetime.fromtimestamp(entry['saved'], timezone.utc).replace(microsecond=0)
    observed_text = observed.isoformat().replace('+00:00', 'Z')
    competition = {'name': detail['competition']} if detail.get('competition') and len(detail['competition']) < 180 else {}
    return {'origin': 'rdj', 'sourceId': 'rdj' + MATCH_PATH.fullmatch(urlsplit(url).path)[1], 'sourceUrl': url,
            'editionDate': edition, 'teams': teams, 'sport': {'key': sport, 'name': SPORT_NAMES[sport]},
            'competition': competition, 'startsAtUtc': start.replace(microsecond=0).isoformat().replace('+00:00', 'Z'),
            'pick': pick, 'oddsUrl': url, 'prices': {book: price}, 'priceSources': {book: url},
            'priceObservedAtUtc': {book: observed_text}, 'observedAtUtc': observed_text,
            'predictionObservedAtUtc': observed_text}


def collect_candidates(edition, fetcher, *, now, lead, earliest, exclude_ids=frozenset(), room=lambda n: True):
    """Bounded RDJ scan: sport indexes, then at most MAX_PAGES prediction pages."""
    links, issues, candidates = [], [], []
    for index in INDEXES:
        if not room(1):
            issues.append({'url': index, 'code': 'rdj_vip_budget_reached'})
            break
        try:
            entry = fetcher.get(index)
            if entry.get('status') != 200:
                issues.append({'url': index, 'code': 'rdj_vip_index_http_' + str(entry.get('status'))})
                continue
            root = rdj.Document(entry['body']).root
            for node in rdj.find(root, lambda n: n.tag == 'a' and "lire l'analyse" in rdj.folded(n.plain())):
                url = canonical(node.attrs.get('href') or '')
                if url and url not in links:
                    links.append(url)
        except (ValueError, OSError, KeyError, TypeError) as exc:
            issues.append({'url': index, 'code': getattr(exc, 'code', 'rdj_vip_index_unavailable')})
    for url in links[:MAX_PAGES]:
        if MATCH_PATH.fullmatch(urlsplit(url).path)[1] in exclude_ids:
            issues.append({'url': url, 'code': 'rdj_vip_free_journal_fixture'})
            continue
        if not room(1):
            issues.append({'url': url, 'code': 'rdj_vip_budget_reached'})
            break
        try:
            candidates.append(candidate(url, fetcher.get(url), edition, now(), lead=lead, earliest=earliest))
        except (RdjCandidateError, DailyVipMarketError, FetchError, ValueError, OSError, KeyError, TypeError, StopIteration) as exc:
            issues.append({'url': url, 'code': getattr(exc, 'code', 'rdj_vip_candidate_unavailable')})
    return candidates, issues, links
