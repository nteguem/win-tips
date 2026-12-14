"""Bounded SportyTrader daily coupon, using its explicit editorial picks.

This is a composition policy, not a calibrated forecast. We never turn the
automatic probability table into an author's recommendation. Every selected
price comes from the exact full-match market and the same named bookmaker.
French publisher clocks are interpreted in Europe/Paris (including DST), then
stored in UTC. No prose, hidden guesses, live betting or invented prices.
"""
from __future__ import annotations

from copy import deepcopy
from datetime import date, datetime, time as dt_time, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from itertools import combinations, product as cartesian
import json
import re
import time
from urllib.parse import urljoin, urlsplit, urlunsplit

from .calendar import paris_timezone
from .http import FetchError
from .vendor import rdj_collector as html
from .daily_vip_identity import (recommendation_fixture_matches, same_participants, same_fixture, similar_participant,
                                 participant_named)
from .daily_vip_markets import parse_recommendation, extract_exact_market_prices, DailyVipMarketError, bookmaker_table, table_rows
from . import daily_vip_rdj

SOURCE = 'wintips_daily_vip'
HOST = 'https://www.sportytrader.com'
SOURCE_URL = HOST + '/pronostics/'
INDEX_URL = SOURCE_URL + 'aujourdhui/'
# Sport indexes list more of the day's fixtures than the daily index. They only
# supply links; every event still proves its own edition, pick and prices.
SPORT_INDEX_PATH = re.compile(r'/pronostics/(football|basket|tennis|rugby|hockey|volley|handball|baseball)/')
SPORT_INDEX_URLS = tuple(SOURCE_URL + s + '/' for s in ('football', 'basket', 'tennis', 'rugby'))
PREDICTION_PATH = re.compile(r'/pronostics/[a-z0-9-]+-(\d{1,12})/')
ODDS_PATH = re.compile(r'/cotes/[a-z0-9-]+-(\d{1,12})/')
RDJ_PREDICTION_PATH = re.compile(r'/pronostic/(?!statistiques/)[^/?#]+-(\d{1,12})\.html')
MAX_CANDIDATES = 40
MAX_AGE_SECONDS = 900
# Business policy of the WinTips daily VIP coupon (owner decision, 2026-12-14):
# two or three independent selections, each priced 1.30 to 2.00, total 3 to 4,
# every kickoff at or after 12:00 GMT on the edition day. Three legs stay the
# published product and always win; a pair is used only on days when no third
# verified pick completes a coupon inside the total.
MIN_LEG_COUNT, MAX_LEG_COUNT = 2, 3
LEG_MIN_ODDS, LEG_MAX_ODDS = Decimal('1.30'), Decimal('2.00')
MIN_TOTAL_ODDS, MAX_TOTAL_ODDS, TARGET_TOTAL_ODDS = Decimal('3'), Decimal('4'), Decimal('3.50')
EARLIEST_KICKOFF_UTC = dt_time(12, 0)
POLICY = {'minTotalOdds': 3, 'targetMaxTotalOdds': 4, 'maxTotalOdds': 4, 'minLegOdds': 1.3,
          'maxLegOdds': 2, 'minLegs': 2, 'maxLegs': 3, 'earliestKickoffUtc': '12:00'}
MIXED_BOOKMAKERS = 'Multi-bookmakers'
PUBLISHERS = {frozenset({'sportytrader'}): 'SportyTrader', frozenset({'rdj'}): 'RueDesJoueurs',
              frozenset({'sportytrader', 'rdj'}): 'SportyTrader + RueDesJoueurs'}
FRENCH_MONTHS = {'janv': 1, 'janvier': 1, 'fevr': 2, 'fevrier': 2, 'mars': 3, 'avr': 4, 'avril': 4, 'mai': 5,
                 'juin': 6, 'juil': 7, 'juillet': 7, 'aout': 8, 'sept': 9, 'septembre': 9, 'oct': 10,
                 'octobre': 10, 'nov': 11, 'novembre': 11, 'dec': 12, 'decembre': 12}
CARD_CLOCK = re.compile(r'(\d{1,2})\s+([a-z]+)\.?\s+(\d{4}),\s*(\d{1,2}):(\d{2})')
SPORTS = {'football': ('football', 'Football'), 'tennis': ('tennis', 'Tennis'),
          'basket': ('basketball', 'Basketball'), 'rugby': ('rugby', 'Rugby'),
          'hockey': ('ice_hockey', 'Hockey'), 'baseball': ('baseball', 'Baseball'),
          'volley': ('volleyball', 'Volleyball'), 'handball': ('handball', 'Handball')}
BOOKMAKERS = {'unibet': 'Unibet', 'betclic': 'Betclic', 'winamax': 'Winamax',
              'bet365': 'Bet365', 'bwin': 'Bwin', 'pmu': 'PMU Play',
              'parionssport': 'Parions Sport', 'netbet': 'Netbet',
              'vbet': 'Vbet', 'zebet': 'Zebet', 'betsson': 'Betsson'}
# Geography belongs to the competition, never to either participant. These
# exact country/region segments are used only when present in its own source
# breadcrumb URL; an unknown segment leaves the optional metadata absent.
COMPETITION_COUNTRIES = {
    'france': ('France', 'FR'), 'angleterre': ('Angleterre', 'GB'),
    'ecosse': ('Écosse', 'GB'), 'pays-de-galles': ('Pays de Galles', 'GB'),
    'irlande-du-nord': ('Irlande du Nord', 'GB'), 'irlande': ('Irlande', 'IE'),
    'allemagne': ('Allemagne', 'DE'), 'espagne': ('Espagne', 'ES'),
    'italie': ('Italie', 'IT'), 'portugal': ('Portugal', 'PT'),
    'pays-bas': ('Pays-Bas', 'NL'), 'belgique': ('Belgique', 'BE'),
    'suisse': ('Suisse', 'CH'), 'autriche': ('Autriche', 'AT'),
    'danemark': ('Danemark', 'DK'), 'norvege': ('Norvège', 'NO'),
    'suede': ('Suède', 'SE'), 'finlande': ('Finlande', 'FI'),
    'islande': ('Islande', 'IS'), 'grece': ('Grèce', 'GR'),
    'turquie': ('Turquie', 'TR'), 'pologne': ('Pologne', 'PL'),
    'roumanie': ('Roumanie', 'RO'), 'croatie': ('Croatie', 'HR'),
    'serbie': ('Serbie', 'RS'), 'ukraine': ('Ukraine', 'UA'),
    'republique-tcheque': ('Tchéquie', 'CZ'), 'tchequie': ('Tchéquie', 'CZ'),
    'slovaquie': ('Slovaquie', 'SK'), 'slovenie': ('Slovénie', 'SI'),
    'hongrie': ('Hongrie', 'HU'), 'bulgarie': ('Bulgarie', 'BG'),
    'chypre': ('Chypre', 'CY'), 'israel': ('Israël', 'IL'),
    'usa': ('États-Unis', 'US'), 'etats-unis': ('États-Unis', 'US'),
    'canada': ('Canada', 'CA'), 'mexique': ('Mexique', 'MX'),
    'bresil': ('Brésil', 'BR'), 'argentine': ('Argentine', 'AR'),
    'chili': ('Chili', 'CL'), 'colombie': ('Colombie', 'CO'),
    'uruguay': ('Uruguay', 'UY'), 'equateur': ('Équateur', 'EC'),
    'perou': ('Pérou', 'PE'), 'japon': ('Japon', 'JP'),
    'chine': ('Chine', 'CN'), 'coree-du-sud': ('Corée du Sud', 'KR'),
    'australie': ('Australie', 'AU'), 'nouvelle-zelande': ('Nouvelle-Zélande', 'NZ'),
    'maroc': ('Maroc', 'MA'), 'algerie': ('Algérie', 'DZ'),
    'tunisie': ('Tunisie', 'TN'), 'egypte': ('Égypte', 'EG'),
    'cameroun': ('Cameroun', 'CM'), 'cote-d-ivoire': ("Côte d’Ivoire", 'CI'),
    'senegal': ('Sénégal', 'SN'), 'nigeria': ('Nigeria', 'NG'),
    'ghana': ('Ghana', 'GH'), 'afrique-du-sud': ('Afrique du Sud', 'ZA'),
    'arabie-saoudite': ('Arabie saoudite', 'SA'), 'qatar': ('Qatar', 'QA'),
    'emirats-arabes-unis': ('Émirats arabes unis', 'AE'), 'inde': ('Inde', 'IN'),
}
COMPETITION_REGIONS = {'international', 'monde', 'europe', 'afrique', 'asie',
                       'amerique', 'amerique-du-nord', 'amerique-du-sud',
                       'amerique-centrale', 'oceanie'}


class DailyVipError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(value, code):
    if not value:
        raise DailyVipError(code)


def canonical_url(value, *, kind=None):
    try:
        p = urlsplit(urljoin(HOST, value))
        require(p.scheme == 'https' and p.hostname == 'www.sportytrader.com'
                and p.port in (None, 443) and not p.username and not p.password
                and not p.query and not p.fragment, 'daily_vip_untrusted_source_url')
        if kind:
            pattern = PREDICTION_PATH if kind == 'prediction' else ODDS_PATH
            require(pattern.fullmatch(p.path), 'daily_vip_source_path_invalid')
        return urlunsplit(('https', 'www.sportytrader.com', p.path, '', ''))
    except (ValueError, TypeError) as exc:
        if isinstance(exc, DailyVipError):
            raise
        raise DailyVipError('daily_vip_untrusted_source_url') from None


def utc_text(value):
    return value.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def parse_utc(value):
    require(isinstance(value, str) and re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ', value),
            'daily_vip_explicit_utc_required')
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def one(nodes, code):
    require(len(nodes) == 1, code)
    return nodes[0]


def children(node, tag=None):
    return [n for n in node.children if not isinstance(n, str) and (tag is None or n.tag == tag)]


def key(value):
    # Typographic dashes/spaces may differ between the hero and the author's
    # conclusion (Bosnie-Herzégovine / Bosnie Herzégovine), without aliases or
    # fuzzy matching changing which participant is meant.
    return html.text(re.sub(r'[-–—]', ' ', html.folded(html.text(value)))).strip(' .!')


def document(entry, expected_url, now):
    require(entry.get('status') == 200, 'daily_vip_source_http_' + str(entry.get('status')))
    require(canonical_url(entry.get('final_url')) == expected_url, 'daily_vip_source_redirected')
    require(isinstance(entry.get('saved'), (float, int)), 'daily_vip_observation_time_missing')
    observed = datetime.fromtimestamp(entry['saved'], timezone.utc)
    require(-60 <= (now - observed).total_seconds() <= MAX_AGE_SECONDS, 'daily_vip_source_stale')
    require(isinstance(entry.get('body'), str) and len(entry['body'].encode()) <= 8_000_000,
            'daily_vip_source_too_large')
    return html.Document(entry['body']).root, observed


def earliest_kickoff(edition):
    """12:00 GMT on the edition day: earlier fixtures never enter the coupon."""
    return datetime.combine(date.fromisoformat(edition), EARLIEST_KICKOFF_UTC, tzinfo=timezone.utc)


def card_schedule(root):
    """Index cards: prediction URL -> displayed Paris wall clock, when explicit."""
    result = {}
    for card in html.find(root, lambda n: n.attrs.get('data-navigation-url-value')):
        try:
            url = canonical_url(card.attrs['data-navigation-url-value'], kind='prediction')
        except DailyVipError:
            continue
        clocks = [m for n in html.find(card, lambda n: n.tag == 'p' and n.has_class('font-bold'))
                  for m in [CARD_CLOCK.fullmatch(html.folded(html.text(n.plain())))] if m]
        if len(clocks) != 1 or url in result:
            continue
        day, month, year, hour, minute = clocks[0].groups()
        if month not in FRENCH_MONTHS:
            continue
        try:
            result[url] = datetime(int(year), FRENCH_MONTHS[month], int(day), int(hour), int(minute))
        except ValueError:
            continue
    return result


def card_plausible(local, edition, now, lead):
    """Cheap pre-filter only; an unknown or DST-ambiguous clock stays eligible."""
    if local is None:
        return True
    tz = paris_timezone()
    start = local.replace(tzinfo=tz).astimezone(timezone.utc)
    return (local.date().isoformat() == edition and start >= earliest_kickoff(edition)
            and start > now + timedelta(minutes=lead))


def discover_pool(fetcher, now, edition, lead, *, consulted, issues, room=lambda requests: True):
    """Daily, general and sport indexes, interleaved and pre-filtered by card clock."""
    groups, schedule, indexes = [], {}, [INDEX_URL]
    for index_url in [INDEX_URL, SOURCE_URL, *SPORT_INDEX_URLS]:
        if index_url not in indexes:
            indexes.append(index_url)
    checked = 0
    position = 0
    while position < len(indexes):
        index_url = indexes[position]
        position += 1
        if not room(1):
            issues.append({'url': index_url, 'code': 'daily_vip_discovery_budget_reached'})
            break
        consulted.append(index_url)
        try:
            root, _ = document(fetcher.get(index_url), index_url, now())
            checked += 1
        except (DailyVipError, FetchError, OSError, KeyError, TypeError) as exc:
            issues.append({'url': index_url, 'code': getattr(exc, 'code', 'daily_vip_index_unavailable')})
            continue
        schedule.update({k: v for k, v in card_schedule(root).items() if k not in schedule})
        groups.extend(group for group in ([discovery_links(section) for section in html.find(
            root, lambda n: n.tag == 'div' and n.has_class('pronostics-wrapper'))] or [discovery_links(root)]) if group)
        # Sport indexes advertised by the publisher itself are followed too.
        for node in html.find(root, lambda n: n.tag == 'a' and n.attrs.get('href')):
            try:
                path = urlsplit(urljoin(HOST, node.attrs['href'])).path
            except ValueError:
                continue
            if SPORT_INDEX_PATH.fullmatch(path) and HOST + path not in indexes and len(indexes) < 10:
                indexes.append(HOST + path)
    require(checked, 'daily_vip_discovery_unavailable')
    pool, seen = [], set()
    for index in range(max((len(g) for g in groups), default=0)):
        for group in groups:
            if index < len(group) and group[index] not in seen:
                seen.add(group[index])
                if card_plausible(schedule.get(group[index]), edition, now(), lead):
                    pool.append(group[index])
                else:
                    issues.append({'url': group[index], 'code': 'daily_vip_card_outside_window'})
    return pool, seen


def discovery_links(section):
    links = []
    for n in html.find(section, lambda n: n.tag == 'a' and n.attrs.get('href')):
        try:
            url = canonical_url(n.attrs['href'], kind='prediction')
        except DailyVipError:
            continue
        if url not in links:
            links.append(url)
    return links


def breadcrumb(root, source_url):
    paths = []
    for n in html.find(root, lambda n: n.tag == 'script' and n.attrs.get('type') == 'application/ld+json'):
        try:
            data = json.loads(''.join(c for c in n.children if isinstance(c, str)))
        except (ValueError, TypeError):
            continue
        for value in data if isinstance(data, list) else [data]:
            if isinstance(value, dict) and value.get('@type') == 'BreadcrumbList':
                paths.append(value.get('itemListElement'))
    trail = one(paths, 'daily_vip_breadcrumb_missing_or_ambiguous')
    require(isinstance(trail, list) and len(trail) >= 4, 'daily_vip_breadcrumb_invalid')
    require(canonical_url(trail[-1]['item']) == source_url, 'daily_vip_breadcrumb_identity_conflict')
    sports_path = urlsplit(canonical_url(trail[2]['item'])).path
    match = re.fullmatch(r'/(?:pronostics|cotes)/([a-z-]+)/', sports_path)
    require(match and match[1] in SPORTS, 'daily_vip_sport_unsupported')
    sport, name = SPORTS[match[1]]
    # Some international fixtures have no competition level. The event hero,
    # sport and canonical fixture URL establish identity; a missing display
    # label must not remove an otherwise verified selection.
    if len(trail) == 4:
        return {'key': sport, 'name': name}, {}
    competition = html.text(trail[3].get('name', ''))
    if urlsplit(source_url).path.startswith('/cotes/'):
        competition = re.sub(r'^Pari\s+', '', competition)
    metadata = {'name': competition} if competition and len(competition) < 180 else {}
    try:
        competition_path = urlsplit(canonical_url(trail[3].get('item'))).path
        location = re.fullmatch(r'/(?:pronostics|cotes)/' + re.escape(match[1])
                                + r'/([a-z-]+)/[a-z0-9-]+-\d+/', competition_path)
        if location and location[1] in COMPETITION_COUNTRIES:
            country, code = COMPETITION_COUNTRIES[location[1]]
            metadata.update(country=country, countryCode=code, scope='national')
        elif location and location[1] in COMPETITION_REGIONS:
            metadata.update(country='International', scope='international')
    except (DailyVipError, TypeError):
        # Optional presentation metadata must not discard an otherwise proven
        # event or manufacture a country from its teams / venue / player flag.
        pass
    return {'key': sport, 'name': name}, metadata


def safe_logo(value):
    try:
        p = urlsplit(value or '')
        if (p.scheme == 'https' and p.hostname == 'static.sportytrader.com' and not p.username
                and not p.password and p.port in (None, 443) and not p.query and not p.fragment
                and re.fullmatch(r'/icons/[a-z_/-]+/(?:teams|countries)/\d+x\d+/[a-z0-9_.-]+\.(?:webp|png|jpe?g)', p.path)):
            return value
    except ValueError:
        pass
    return None


def participant(node):
    names = [n.plain() for n in children(node, 'span') if n.has_class('font-semibold')]
    name = one(names, 'daily_vip_participant_name_ambiguous')
    require(1 <= len(name) <= 150, 'daily_vip_participant_name_invalid')
    logos, flags = [], []
    for n in node.walk():
        if n.tag == 'img':
            url = n.attrs.get('src') or n.attrs.get('data-src')
            if url and '/icons/countries/' in url:
                # Countries live directly below /icons/countries, unlike teams.
                p = urlsplit(url)
                if (p.scheme == 'https' and p.hostname == 'static.sportytrader.com'
                        and not p.username and not p.password and p.port in (None, 443)
                        and re.fullmatch(r'/icons/countries/\d+x\d+/[a-z0-9_.-]+\.webp', p.path) and not p.query and not p.fragment):
                    flags.append(url)
            elif safe_logo(url):
                logos.append(url)
        style = n.attrs.get('style') or ''
        for value in re.findall(r"background-image:\s*url\(['\"]?([^'\")]+)", style):
            if safe_logo(value):
                logos.append(value)
    value = {'name': name}
    unique = sorted(set(logos))
    if len(unique) == 1:
        value['logo'] = unique[0]
    elif not unique and len(set(flags)) == 1:
        value['logo'] = flags[0]
    return value


def hero(root):
    # Match the bounded central clock cell, never publication dates, H1 dates,
    # the opponent's recent results or a related-match widget.
    clocks = html.find(root, lambda n: n.tag == 'div' and n.has_class('col-span-4')
                       and n.has_class('text-xs') and re.fullmatch(r'\d\d/\d\d/\d{4} \d\d:\d\d', n.plain()))
    clock = one(clocks, 'daily_vip_event_clock_missing_or_ambiguous')
    parts = children(clock.parent)
    require(len(parts) == 3 and parts[1] is clock, 'daily_vip_event_hero_ambiguous')
    local = datetime.strptime(clock.plain(), '%d/%m/%Y %H:%M')
    # During an autumn DST fold or spring gap a naive clock is not sufficient.
    tz = paris_timezone()
    instants = {local.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc) for fold in (0, 1)
                if local.replace(tzinfo=tz, fold=fold).astimezone(timezone.utc).astimezone(tz).replace(tzinfo=None) == local}
    require(len(instants) == 1, 'daily_vip_event_clock_dst_ambiguous')
    teams = {'home': participant(parts[0]), 'away': participant(parts[2])}
    require(key(teams['home']['name']) != key(teams['away']['name']), 'daily_vip_duplicate_participant')
    return teams, instants.pop()


def author_conclusion(root, teams, sport):
    """Prefer the publisher's labelled conclusion over unrelated page widgets.

    The heading must itself identify the two established participants in order.
    Its following content remains subject to the independent fixture check;
    an editorial typo naming another opponent is never silently repaired.
    Older/minimal documents without this landmark retain the exact-name path.
    """
    headings = html.find(root, lambda n: n.tag == 'h2'
        and n.attrs.get('data-trans') == 'tips.conclusion %homeTeam% %awayTeam%')
    if not headings:
        return [root]
    heading = one(headings, 'daily_vip_editorial_conclusion_ambiguous')
    match = re.fullmatch(r'Notre prono\s+(.+)', heading.plain(), re.I)
    require(match and recommendation_fixture_matches(match[1], teams, sport),
            'daily_vip_recommendation_identity_conflict')
    siblings = children(heading.parent)
    blocks = []
    for sibling in siblings[siblings.index(heading) + 1:]:
        if re.fullmatch(r'h[1-6]', sibling.tag):
            break
        if sibling.tag == 'div' and sibling.has_class('prose'):
            blocks.append(sibling)
    require(blocks, 'daily_vip_editorial_recommendation_missing_or_ambiguous')
    return blocks


def recommendation_fields(text):
    # Since 2026-12-02 the publisher names the competition for every sport
    # ("... pour le match Al Hilal-Diriyah Club en Saudi Pro League est : ...").
    # The competition is not part of the fixture label; the fixture itself is
    # still checked against the proven hero participants.
    for pattern in (
        r'Notre pronostic\s+(.+?)\s*:\s*(.+?)\s*[!.]?\s*$',
        r'Le pronostic de la r[ée]daction pour le match\s+(.+?)(?:\s+en\s+[^:]+?)?\s+est\s*:\s*(.+?)\s*[!.]?\s*$',
    ):
        match = re.search(pattern, text, re.I)
        if match:
            # The pick ends with its sentence ("moins de 2.5 buts ! C'est arrivé
            # 3 fois..."); the author's supporting statistic is not the market.
            pick = re.split(r'\s*!\s*|\.\s+(?=[A-ZÀ-ÖØ-Þ][a-zà-ÿ])', html.text(match[2]))[0]
            return match[1], pick.rstrip(' !.')
    return None


def recommendation(root, teams, sport):
    # Explicit author conclusion only. Ignore the algorithm's different rows.
    picks, foreign_fixture = [], False
    nodes = [node for block in author_conclusion(root, teams, sport)
             for node in html.find(block, lambda n: n.tag == 'p'
                or n.tag == 'div' and n.has_class('prose') and n.has_class('dark:text-white'))]
    for n in nodes:
        # A prose wrapper can also contain the same conclusion in a paragraph,
        # followed by related fixtures. Read its paragraph, not their merged
        # text as one larger (and different) betting recommendation.
        if n.tag == 'div' and html.find(n, lambda child: child.tag == 'p'
                and recommendation_fields(child.plain())):
            continue
        fields = recommendation_fields(n.plain())
        if not fields:
            continue
        fixture, raw = fields
        if not recommendation_fixture_matches(fixture, teams, sport):
            foreign_fixture = True
            continue
        picks.append(raw)
    # A related-match conclusion cannot invalidate the current fixture's own
    # unambiguous recommendation. A page with only foreign conclusions still
    # fails the same identity check instead of borrowing one of their picks.
    require(picks or not foreign_fixture, 'daily_vip_recommendation_identity_conflict')
    raw = one(list(dict.fromkeys(picks)), 'daily_vip_editorial_recommendation_missing_or_ambiguous')
    parsed = parse_recommendation(raw, teams, sport)
    if parsed is not None:
        return parsed
    raise DailyVipError('daily_vip_recommended_market_unsupported')


def event_identity(entry, url, edition, now, lead=30):
    """The proven event of one prediction page (sport, teams, UTC kickoff), not its pick."""
    root, observed = document(entry, url, now)
    sport, competition = breadcrumb(root, url)
    teams, start = hero(root)
    require(start.astimezone(paris_timezone()).date().isoformat() == edition, 'daily_vip_wrong_edition')
    require(start >= earliest_kickoff(edition), 'daily_vip_event_before_window')
    require(start > now + timedelta(minutes=lead), 'daily_vip_event_started_or_too_close')
    return root, observed, sport, competition, teams, start


def odds_link(root):
    """The single odds page that a prediction page links to for its own event."""
    links = set()
    for n in html.find(root, lambda n: n.tag == 'a' and n.attrs.get('data-trans') in {
            'global.match.odds.tab %sport%', 'tips.all.odds.link %homeTeam% %awayTeam%'}):
        try:
            links.add(canonical_url(n.attrs.get('href'), kind='odds'))
        except DailyVipError:
            continue
    return one(list(links), 'daily_vip_event_odds_link_missing_or_ambiguous')


def prediction(entry, url, edition, now, lead=30):
    root, observed, sport, competition, teams, start = event_identity(entry, url, edition, now, lead)
    pick = recommendation(root, teams, sport['key'])
    odds_url = odds_link(root)
    return {'origin': 'sportytrader', 'sourceId': 'sp' + PREDICTION_PATH.fullmatch(urlsplit(url).path)[1], 'sourceUrl': url,
            'editionDate': edition, 'teams': teams, 'sport': sport, 'competition': competition,
            'startsAtUtc': utc_text(start), 'pick': pick, 'oddsUrl': odds_url,
            'predictionObservedAtUtc': utc_text(observed)}


def decimal_price(value):
    require(re.fullmatch(r'\d{1,2}(?:[.,]\d{1,3})?', value), 'daily_vip_price_invalid')
    try:
        result = Decimal(value.replace(',', '.'))
    except InvalidOperation:
        raise DailyVipError('daily_vip_price_invalid') from None
    require(result.is_finite() and Decimal('1') < result <= Decimal('20'), 'daily_vip_price_invalid')
    return result


def prices(entry, detail, now):
    root, observed = document(entry, detail['oddsUrl'], now)
    teams, start = hero(root)
    sport, competition = breadcrumb(root, detail['oddsUrl'])
    require(same_participants(teams, detail['teams'], sport['key'])
            and utc_text(start) == detail['startsAtUtc'] and sport['key'] == detail['sport']['key'],
            'daily_vip_odds_event_identity_conflict')
    if not detail.get('competition', {}).get('name') and competition.get('name'):
        detail['competition'] = deepcopy(competition)
    # Competition labels and geography are optional source display metadata.
    # They are not a second identity gate after the linked odds page proves
    # the two ordered participants, sport and exact event clock.
    pick = detail['pick']
    extra_prices = extract_exact_market_prices(root, pick, detail['teams'], sport['key'])
    if extra_prices is not None:
        require(extra_prices, 'daily_vip_supported_bookmaker_missing')
        return extra_prices, utc_text(observed)
    if pick['betType'] == 'over_under_goals':
        section = one(html.find(root, lambda n: n.attrs.get('id') == 'UNDER_OVER'), 'daily_vip_odds_market_missing')
        panel = one(html.find(section, lambda n: n.tag == 'div' and n.attrs.get('data-panel-select-target') == 'panel'
                             and n.attrs.get('data-panel-key') == 'UNDER_OVER_' + pick['line'].replace('.', '_')),
                    'daily_vip_odds_line_missing')
    elif pick['betType'] == 'match_winner':
        section = one(html.find(root, lambda n: n.attrs.get('id') == 'RESULT'), 'daily_vip_odds_market_missing')
        # Rugby/handball title the full-time market simply "1N2". Half-time and
        # other period blocks keep different titles and are never matched.
        expected = {'Vainqueur', '1N2 - Vainqueur', '1N2'}
        headings = html.find(section, lambda n: n.tag == 'span' and n.plain() in expected)
        if len(headings) > 1:
            preferred = '1N2 - Vainqueur' if sport['key'] == 'football' else 'Vainqueur'
            headings = [n for n in headings if n.plain() == preferred] or headings
        heading = one(headings, 'daily_vip_odds_market_ambiguous')
        panel = heading.parent
    elif pick['betType'] == 'btts':
        section = one(html.find(root, lambda n: n.attrs.get('id') in {'GOAL', 'GOALS'}), 'daily_vip_odds_market_missing')
        heading = one(html.find(section, lambda n: n.tag == 'span' and n.plain() in {'Les 2 équipes marquent', 'Les deux équipes marquent'}),
                      'daily_vip_odds_market_ambiguous')
        panel = heading.parent
    else:
        raise DailyVipError('daily_vip_exact_market_price_unavailable')
    # Every row shares this exact heading. Hidden alternative goal lines cannot
    # supply another column, nor can a generic best-odds summary supply a book.
    anchors = html.find(panel, lambda n: n.tag == 'a' and re.fullmatch(r'/book/[a-z0-9-]+/odds', n.attrs.get('href') or ''))
    require(anchors, 'daily_vip_bookmaker_rows_missing')
    tables = {id(t): t for t in (bookmaker_table(a) for a in anchors)}
    require(len(tables) == 1 and None not in tables.values(), 'daily_vip_bookmaker_rows_ambiguous')
    table = next(iter(tables.values()))
    headings = one([n for n in children(table, 'div') if n.has_class('grid') and n.has_class('font-semibold')],
                   'daily_vip_odds_columns_missing')
    labels = [n.plain() for n in children(headings, 'span')]
    expected = None
    if pick['betType'] == 'match_winner':
        labels = ['N' if label == 'X' else label for label in labels]
        # Football is always three-way. Other sports show either their two-way
        # winner or a three-way full-time 1N2; the chosen side's column is exact.
        expected = (['Bookmaker', '1', 'N', '2', 'Bonus'] if sport['key'] == 'football' or labels == ['Bookmaker', '1', 'N', '2', 'Bonus']
                    else ['Bookmaker', '1', '2', 'Bonus'])
    if pick['betType'] == 'over_under_goals':
        expected = ['Bookmaker', '-' + pick['line'], '+' + pick['line'], 'Bonus']
    elif pick['betType'] == 'btts':
        expected = ['Bookmaker', 'Oui', 'Non', 'Bonus']
    require(labels == expected and labels.count(pick['side']) == 1, 'daily_vip_market_column_conflict')
    position = labels.index(pick['side']) - 1
    result, conflicting_books = {}, set()
    for slug, cells in table_rows(table):
        if slug not in BOOKMAKERS:
            continue
        if len(cells) != len(labels) - 1:
            continue
        prices_in_row = [cell.plain() for cell in cells[:-1]]
        if len(prices_in_row) != len(labels) - 2:
            continue
        try:
            amount = decimal_price(prices_in_row[position])
        except DailyVipError:
            # A suspended price at one bookmaker does not invalidate another
            # explicitly observed price for the exact same market.
            continue
        book = BOOKMAKERS[slug]
        if book in conflicting_books:
            continue
        if book in result and result[book] != amount:
            result.pop(book)
            conflicting_books.add(book)
        else:
            result[book] = amount
    require(result, 'daily_vip_supported_bookmaker_missing')
    return result, utc_text(observed)


def leg_prices(candidate):
    """In-policy prices of this exact pick, by named bookmaker."""
    return {book: price for book, price in candidate['prices'].items() if LEG_MIN_ODDS <= price <= LEG_MAX_ODDS}


def shares_participant(left, right):
    """Same participant in two legs, even under two publishers' spellings.

    Deliberately tolerant: a doubtful match only removes a combination, while
    a missed one could publish the same fixture twice.
    """
    if left['sport']['key'] != right['sport']['key']:
        return False
    sport = left['sport']['key']
    return any(similar_participant(left['teams'][a]['name'], right['teams'][b]['name'], sport)
               for a in ('home', 'away') for b in ('home', 'away'))


def independent(group):
    # Two pages for the same fixture or participants playing twice are
    # not independent legs. Never create correlated same-match bets.
    ids = [n['sourceId'] for n in group]
    return len(set(ids)) == len(group) and not any(shares_participant(a, b) for a, b in combinations(group, 2))


def choose(candidates):
    """Two or three independent legs, each 1.30-2.00, total 3-4, nearest 3.50.

    Three legs always beat a pair, even a pair whose total sits closer to the
    target, because the longer accumulator is the published product. One
    bookmaker for every leg is preferred next, because that coupon can be
    placed as published. Only when no single bookmaker fits are the legs' own
    named prices combined, labelled as multi-bookmaker odds.
    """
    usable = [(c, leg_prices(c)) for c in candidates]
    usable = [(c, p) for c, p in usable if p]
    choices = []
    for size in range(MAX_LEG_COUNT, MIN_LEG_COUNT - 1, -1):
        for group in combinations(usable, size):
            legs = [c for c, _ in group]
            if not independent(legs):
                continue
            # Fewer legs rank worse, so a trio is taken before any pair.
            rank = MAX_LEG_COUNT - size
            ids = tuple(sorted(c['sourceId'] for c in legs))
            common = set.intersection(*(set(prices) for _, prices in group))
            for book in sorted(common):
                total = Decimal('1')
                for _, prices in group:
                    total *= prices[book]
                # Check the unrounded product too, so 2.999 never rounds into 3.
                if MIN_TOTAL_ODDS <= total <= MAX_TOTAL_ODDS:
                    choices.append(((rank, 0, abs(total - TARGET_TOTAL_ODDS), 0 if book == 'Unibet' else 1, book, ids),
                                    legs, (book,) * size, book, total))
            options = []
            for _, prices in group:
                by_price = {}
                for book in sorted(prices, key=lambda b: (b != 'Unibet', b)):
                    by_price.setdefault(prices[book], book)
                options.append(sorted((book, price) for price, book in by_price.items()))
            for picks in cartesian(*options):
                books = tuple(book for book, _ in picks)
                if len(set(books)) == 1:
                    continue
                total = Decimal('1')
                for _, price in picks:
                    total *= price
                if MIN_TOTAL_ODDS <= total <= MAX_TOTAL_ODDS:
                    choices.append(((rank, 1, abs(total - TARGET_TOTAL_ODDS), 0, '', ids, books),
                                    legs, books, MIXED_BOOKMAKERS, total))
    if not choices:
        return None
    _, legs, books, label, total = min(choices, key=lambda n: n[0])
    return legs, books, label, total.quantize(Decimal('.01'), rounding=ROUND_HALF_UP)


def origins(candidate):
    return candidate.get('origins') or [candidate.get('origin', 'sportytrader')]


def compose(chosen, edition):
    group, books, bookmaker, total = chosen
    legs = []
    for candidate, book in sorted(zip(group, books), key=lambda n: (n[0]['startsAtUtc'], n[0]['sourceId'])):
        value = {key: deepcopy(candidate[key]) for key in ('sourceId', 'sourceUrl', 'editionDate', 'teams', 'sport', 'competition', 'startsAtUtc')}
        label = f"{candidate['teams']['home']['name']} — {candidate['teams']['away']['name']}"
        value.update(source=SOURCE, kind='match', title={'fr': label, 'en': label}, summary=deepcopy(candidate['pick']['label']),
                     analysis={'fr': [], 'en': []}, status='upcoming',
                     selection={'betType': candidate['pick']['betType'], 'label': candidate['pick']['label'],
                                'odds': float(candidate['prices'][book])},
                     provenance={'predictionUrl': candidate['sourceUrl'],
                                 'oddsUrl': candidate.get('priceSources', {}).get(book, candidate['oddsUrl']),
                                 'observedAtUtc': candidate.get('priceObservedAtUtc', {}).get(book, candidate['observedAtUtc']),
                                 'market': candidate['pick']['raw'], 'eventClockSourceUrl': candidate['sourceUrl'],
                                 'bookmaker': book})
        legs.append(value)
    sports = {leg['sport']['key'] for leg in legs}
    publisher = PUBLISHERS[frozenset(o for c in group for o in origins(c))]
    return {'source': SOURCE, 'sourceId': 'daily-vip-' + edition, 'sourceUrl': SOURCE_URL,
            'editionDate': edition, 'kind': 'combine', 'title': {'fr': 'Combiné du jour', 'en': 'Daily accumulator'},
            'summary': {'fr': f'{len(legs)} rencontres · un seul coupon', 'en': f'{len(legs)} events · one accumulator'},
            'startsAtUtc': min(leg['startsAtUtc'] for leg in legs),
            'sport': legs[0]['sport'] if len(sports) == 1 else {'key': 'multisport', 'name': 'Multisport'},
            'competition': {'name': 'Combiné du jour'}, 'analysis': {'fr': [], 'en': []},
            'selection': {'label': {'fr': f'{len(legs)} sélections', 'en': f'{len(legs)} selections'},
                          'betType': 'accumulator', 'totalOdds': float(total)},
            'legs': legs, 'status': 'upcoming',
            'dailyVip': {'version': 1, 'publisher': publisher, 'bookmaker': bookmaker,
                         'observedAtUtc': max(leg['provenance']['observedAtUtc'] for leg in legs),
                         'policy': dict(POLICY), 'result': {'status': 'pending'}}}


BOOKMAKER_NAMES = frozenset(BOOKMAKERS.values()) | frozenset(daily_vip_rdj.BOOKMAKERS.values())


def leg_url(value, *, odds=False):
    """A SportyTrader prediction/odds page or an RDJ prediction page."""
    try:
        p = urlsplit(value)
    except (ValueError, TypeError):
        raise DailyVipError('daily_vip_untrusted_source_url') from None
    if p.hostname == 'www.ruedesjoueurs.com':
        require(p.scheme == 'https' and not p.port and not p.username and not p.password and not p.query
                and not p.fragment and RDJ_PREDICTION_PATH.fullmatch(p.path), 'daily_vip_source_path_invalid')
        return value
    return canonical_url(value, kind='odds' if odds else 'prediction')


def validate(item, edition, now, lead=30):
    require(item.get('source') == SOURCE and item.get('sourceId') == 'daily-vip-' + edition
            and item.get('sourceUrl') == SOURCE_URL and item.get('editionDate') == edition
            and item.get('kind') == 'combine', 'daily_vip_item_identity_conflict')
    proof = item.get('dailyVip', {})
    require(proof.get('version') == 1 and proof.get('publisher') in PUBLISHERS.values()
            and (proof.get('bookmaker') in BOOKMAKER_NAMES or proof.get('bookmaker') == MIXED_BOOKMAKERS)
            and proof.get('policy') == POLICY
            and proof.get('result') == {'status': 'pending'}, 'daily_vip_provenance_invalid')
    legs = item.get('legs', [])
    require(MIN_LEG_COUNT <= len(legs) <= MAX_LEG_COUNT
            and len({leg.get('sourceId') for leg in legs}) == len(legs), 'daily_vip_legs_invalid')
    product, books = Decimal('1'), []
    for leg in legs:
        require(leg.get('source') == SOURCE and leg.get('kind') == 'match' and leg.get('status') == 'upcoming'
                and leg.get('editionDate') == edition, 'daily_vip_leg_identity_invalid')
        leg_url(leg.get('sourceUrl'))
        start = parse_utc(leg.get('startsAtUtc'))
        require(start > now + timedelta(minutes=lead) and start.astimezone(paris_timezone()).date().isoformat() == edition,
                'daily_vip_event_started_or_too_close')
        require(start >= earliest_kickoff(edition), 'daily_vip_event_before_window')
        provenance = leg.get('provenance', {})
        require(provenance.get('predictionUrl') == leg['sourceUrl'] and provenance.get('eventClockSourceUrl') == leg['sourceUrl']
                and provenance.get('market'), 'daily_vip_leg_provenance_invalid')
        leg_url(provenance.get('oddsUrl'), odds=urlsplit(provenance.get('oddsUrl') or '').hostname == 'www.sportytrader.com')
        require(provenance.get('bookmaker') in BOOKMAKER_NAMES, 'daily_vip_leg_bookmaker_invalid')
        books.append(provenance['bookmaker'])
        observed = parse_utc(provenance.get('observedAtUtc'))
        require(-60 <= (now - observed).total_seconds() <= MAX_AGE_SECONDS, 'daily_vip_source_stale')
        require(leg.get('selection', {}).get('betType') in {
            'match_winner', 'over_under_goals', 'btts', 'double_chance', 'draw_no_bet',
            'handicap', 'over_under_points', 'over_under_games', 'player_points', 'combined_market', 'correct_score'},
            'daily_vip_market_unsupported')
        require(leg['selection']['betType'] != 'correct_score' or leg['sport']['key'] == 'tennis',
                'daily_vip_market_sport_conflict')
        price = decimal_price(str(leg['selection']['odds']))
        require(LEG_MIN_ODDS <= price <= LEG_MAX_ODDS, 'daily_vip_leg_odds_outside_policy')
        product *= price
    require(MIN_TOTAL_ODDS <= product <= MAX_TOTAL_ODDS and float(product.quantize(Decimal('.01'), rounding=ROUND_HALF_UP)) == item.get('selection', {}).get('totalOdds'), 'daily_vip_total_odds_invalid')
    require(proof['bookmaker'] == (books[0] if len(set(books)) == 1 else MIXED_BOOKMAKERS), 'daily_vip_bookmaker_inconsistent')
    require(item.get('startsAtUtc') == min(leg['startsAtUtc'] for leg in legs)
            and proof.get('observedAtUtc') == max(leg['provenance']['observedAtUtc'] for leg in legs), 'daily_vip_aggregate_clock_invalid')


def same_pick(left, right):
    a, b = left['pick'], right['pick']
    return (a['betType'], a.get('side'), a.get('line')) == (b['betType'], b.get('side'), b.get('line'))


def same_event(left, right):
    if left['sport']['key'] != right['sport']['key']:
        return False
    if abs(parse_utc(left['startsAtUtc']) - parse_utc(right['startsAtUtc'])) > timedelta(hours=2):
        return False
    return same_fixture(left['teams'], right['teams'], left['sport']['key'])


# Full-time result outcomes covered by each result-market side.
RESULT_OUTCOMES = {'match_winner': {'1': {'1'}, '2': {'2'}},
                   'double_chance': {'1N': {'1', 'N'}, 'N2': {'N', '2'}, '12': {'1', '2'}},
                   'draw_no_bet': {'1': {'1'}, '2': {'2'}}}


def contradictory(left, right):
    """Experts who cannot both be right: one winner vs the other (also through
    double chance or draw no bet), over vs under the same line, BTTS yes vs no."""
    a, b = left['pick'], right['pick']
    x = RESULT_OUTCOMES.get(a['betType'], {}).get(a.get('side'))
    y = RESULT_OUTCOMES.get(b['betType'], {}).get(b.get('side'))
    if x and y:
        return not x & y
    return a['betType'] == b['betType'] and a.get('line') == b.get('line') and a.get('side') != b.get('side')


def merge(primary, secondary, issues):
    """Cross-publisher reconciliation; a fixture never yields two legs.

    Same fixture, same pick: one candidate (SportyTrader's verified page), with
    RDJ's named price added only for a bookmaker SportyTrader did not show.
    Contradictory experts: the fixture is dropped. Compatible different picks
    stay as alternatives; independence later allows at most one per fixture.
    """
    result = [dict(c, origins=[c.get('origin', 'sportytrader')]) for c in primary]
    dropped = set()
    for extra in secondary:
        twins = [index for index, c in enumerate(result) if same_event(c, extra)]
        same = [index for index in twins if same_pick(result[index], extra)]
        if any(contradictory(result[index], extra) for index in twins):
            dropped.update(twins)
            issues.append({'url': extra['sourceUrl'], 'code': 'daily_vip_publishers_disagree'})
            continue
        if not same:
            result.append(dict(extra, origins=[extra.get('origin', 'rdj')]))
            continue
        for index in same:
            base = result[index]
            prices, sources, seen = dict(base['prices']), dict(base.get('priceSources', {})), dict(base.get('priceObservedAtUtc', {}))
            for book, price in extra['prices'].items():
                if book not in prices:
                    prices[book], sources[book], seen[book] = price, extra['priceSources'][book], extra['priceObservedAtUtc'][book]
            result[index] = dict(base, prices=prices, priceSources=sources, priceObservedAtUtc=seen,
                                 origins=sorted(set(base['origins']) | {extra.get('origin', 'rdj')}))
    return [c for index, c in enumerate(result) if index not in dropped]


def free_sport(value):
    """The VIP key of a free-journal sport; None when it names no VIP sport.

    The shared journal collector writes 'hockey' where the VIP writes
    'ice_hockey', and the literal 'sport' when no breadcrumb proved one.
    """
    if not isinstance(value, str):
        return None
    key = SPORTS[value][0] if value in SPORTS else value
    return key if key in {vip for vip, _ in SPORTS.values()} else None


# A card title names its fixture only as exactly two sides around a spaced
# separator ("Lens — Nice", "Lens - Nice", "Lens vs Nice"); a hyphen inside a
# name ("Saint-Étienne") never splits it.
TITLE_SEPARATOR = re.compile(r'\s+(?:[-\u2010-\u2015]|vs?\.?|contre)\s+', re.I)


def title_sides(title):
    sides = [side.strip() for side in TITLE_SEPARATOR.split(title)] if isinstance(title, str) else []
    return sides if len(sides) == 2 and all(sides) else None


def free_fixture(candidate, free):
    """A fixture already given in the free journal never enters the VIP.

    One edition day: a participant of a free-journal fixture (either order,
    tolerant spelling) means the same match. Only another known VIP sport sets
    a free fixture apart; an unknown one compares participants alone (a false
    match only removes a candidate).

    A card without proven teams (production id '<edition>-card-N') is read in
    its own words: a title of exactly two sides is a fixture as above; one
    participant named in its pick, or both named in its prose, is the same
    match too, even when the title split in two (a heading such as "Top 14 -
    12e journée" names no team). participant_named reads whole words only,
    never a generic word or a shared city alone.
    """
    sport = candidate['sport']['key']
    names = [candidate['teams'][side]['name'] for side in ('home', 'away')]
    for fixture in free:
        if not isinstance(fixture, dict) or free_sport(fixture.get('sport')) not in (None, sport):
            continue
        teams = fixture.get('teams')
        proven = isinstance(teams, dict)
        sides = ([teams[side].get('name') if isinstance(teams.get(side), dict) else None for side in ('home', 'away')]
                 if proven else title_sides(fixture.get('title')))
        if sides and any(isinstance(side, str) and similar_participant(side, name, sport)
                         for side in sides for name in names):
            return True
        if not proven and (any(participant_named(fixture.get('pick'), name, sport) for name in names)
                           or all(participant_named(fixture.get('prose'), name, sport) for name in names)):
            return True
    return False


def collect(edition, fetcher, *, now, lead=30, exclude_fixtures=None):
    issues, sporty, rdj_candidates = [], [], []
    started = time.monotonic()
    current = lambda: now + timedelta(seconds=time.monotonic() - started)
    require(date.fromisoformat(edition).isoformat() == edition, 'daily_vip_edition_invalid')
    free = [f for f in (exclude_fixtures or []) if isinstance(f, dict)]
    # Only a bare RDJ page id skips a page unread. Production free-journal ids
    # are '<edition>-card-N' (plain_journal.collect_text): those cards are
    # excluded after reading, by teams or by their own words (free_fixture).
    free_ids = {str(f['sourceId']) for f in free if f.get('sourceId')}
    first_request = getattr(fetcher, 'requests', 0)

    def room(requests):
        maximum = getattr(fetcher, 'max_requests', None)
        if isinstance(maximum, int) and maximum - getattr(fetcher, 'requests', 0) < requests:
            return False
        seconds = getattr(fetcher, 'max_seconds', None)
        beginning = getattr(fetcher, 'started', started)
        if isinstance(seconds, (int, float)) and isinstance(beginning, (int, float)):
            timeout = getattr(fetcher, 'timeout', 20)
            margin = requests * min(timeout, 20) if isinstance(timeout, (int, float)) else 0
            if seconds - (time.monotonic() - beginning) <= margin:
                return False
        return True

    # RueDesJoueurs expert pages first, within a bounded share of the budget.
    rdj_share = lambda n: room(n) and getattr(fetcher, 'requests', 0) - first_request + n <= 24
    rdj_candidates, rdj_issues, rdj_links = daily_vip_rdj.collect_candidates(
        edition, fetcher, now=current, lead=lead, earliest=earliest_kickoff(edition), exclude_ids=free_ids, room=rdj_share)
    issues.extend(rdj_issues)
    rdj_candidates = [c for c in rdj_candidates
                      if -60 <= (current() - parse_utc(c['observedAtUtc'])).total_seconds() <= MAX_AGE_SECONDS]

    discovery_urls, discovered, attempted = [], set(), set()
    try:
        pool, discovered = discover_pool(fetcher, current, edition, lead, consulted=discovery_urls,
                                         issues=issues, room=room)
    except DailyVipError as exc:
        # No SportyTrader index could be read. RDJ's verified candidates may
        # still form a coupon; without them this is an outage, never "absent".
        if not rdj_candidates:
            raise
        pool = []
        issues.append({'code': exc.code})
    for url in pool:
        if len(attempted) >= MAX_CANDIDATES or not room(2):
            issues.append({'code': 'daily_vip_discovery_budget_reached'})
            break
        attempted.add(url)
        try:
            source = fetcher.get(url)
            detail = prediction(source, url, edition, current(), lead)
            odds = fetcher.get(detail['oddsUrl'])
            table, observed = prices(odds, detail, current())
            detail.update(prices=table, observedAtUtc=observed,
                          priceSources={book: detail['oddsUrl'] for book in table},
                          priceObservedAtUtc={book: observed for book in table})
            sporty.append(detail)
        except (DailyVipError, DailyVipMarketError, FetchError, OSError, KeyError, TypeError) as exc:
            issues.append({'url': url, 'code': getattr(exc, 'code', 'daily_vip_candidate_unavailable')})

    candidates = []
    for c in merge(sporty, rdj_candidates, issues):
        if free_fixture(c, free):
            issues.append({'url': c['sourceUrl'], 'code': 'daily_vip_free_journal_fixture'})
        else:
            candidates.append(c)
    chosen = choose(candidates)
    item = compose(chosen, edition) if chosen else None
    if item:
        validate(item, edition, current(), lead)
    found = bool(sporty or rdj_candidates)
    status = 'ready' if item else ('no_eligible_combination' if found else
                                   'candidates_unusable' if (discovered or rdj_links) else 'source_absent')
    return {'status': status, 'items': [item] if item else [],
            'issues': issues,
            'dailyVipAudit': {'version': 2, 'discoveredCount': len(discovered) + len(set(rdj_links)),
                'attemptedCandidateCount': len(attempted) + min(len(set(rdj_links)), daily_vip_rdj.MAX_PAGES),
                'verifiedCandidateCount': len(candidates),
                'sportyTraderCandidateCount': len(sporty), 'rueDesJoueursCandidateCount': len(rdj_candidates),
                'inPolicyCandidateCount': sum(1 for c in candidates if leg_prices(c)),
                'discoveryUrl': INDEX_URL, 'discoveryUrls': discovery_urls + list(daily_vip_rdj.INDEXES),
                'policy': 'explicit-publisher-picks-2-to-3-legs-1.30-2.00-total-3-to-4-from-12h-gmt-v4',
                'selectionMethod': 'most-legs-then-single-bookmaker-first-closest-total-to-3.50-not-a-predicted-win-rate',
                'resultTracking': 'pending-needs-verified-settlement',
                'candidateSources': [{'predictionUrl': n['sourceUrl'], 'oddsUrl': n['oddsUrl'],
                     'sourceId': n['sourceId'], 'origins': origins(n), 'market': n['pick']['raw'],
                     'observedAtUtc': n['observedAtUtc'], 'startsAtUtc': n['startsAtUtc'],
                     'prices': {book: str(price) for book, price in sorted(n['prices'].items())}} for n in candidates],
                'noCouponReason': None if item else 'no_two_or_three_independent_picks_priced_1.30_to_2.00_within_total_3_to_4'}}
