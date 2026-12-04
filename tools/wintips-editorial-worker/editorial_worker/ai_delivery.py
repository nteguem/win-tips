"""WinTips AI deliveries: untrusted proposals, proven on SportyTrader.

Each morning the owner's PC asks Claude for two combos (the free one, total
1.55-1.65, and the VIP under the owner's VIP rules) and leaves one JSON
delivery in the wintips-ai mailbox (deploy/wintips-ai/mailbox.py).

SportyTrader refuses AI assistants, so Claude never reads it. `menu` lists the
day's fixtures this worker proves on SportyTrader, as it already does for the
VIP, with the odds observed for a few plain bets; the PC hands that menu to
Claude, which chooses and argues its legs.

Nothing in a delivery is trusted. Every leg is re-read on its own SportyTrader
prediction and odds pages: names, kickoffs, labels and prices are
SportyTrader's, and the owner's rules are evaluated on the observed prices
only. The only AI words that may ever be published are the free combo's short
rationales, accepted as single-line plain text without links.

WINTIPS_EDITORIAL_AI_MODE (only in /etc/wintips-editorial-worker.env):
  off     default: nothing is read
  shadow  verify and record a verdict for the PC, never publish
  on      verified combos may be published (publication is not wired yet)
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, time as dt_time, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
import hashlib
from itertools import product as cartesian
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time
import unicodedata
from urllib.parse import urlsplit

from . import daily_vip as d
from .calendar import edition_day, paris_timezone
from .daily_vip_identity import same_fixture
from .daily_vip_markets import parse_recommendation, DailyVipMarketError
from .http import FetchError, PublicFetcher

MODES = ('off', 'shadow', 'on')
FREE_SOURCE = 'wintips_daily_free'
INBOX_DIR = '/var/lib/wintips-ai/inbox'
VERDICT_DIR = '/var/lib/wintips-ai/verdicts'
MAILBOX_USER = 'wintips-ai'
MAX_BYTES = 64 * 1024
SUBMISSION_NAME = re.compile(r'(\d{4}-\d{2}-\d{2})-(\d{6})-(\d{1,10})\.json')
# 13:00 in Cameroon. The mailbox refuses later deliveries and the RDJ +
# SportyTrader fallback owns the rest of the day.
CUTOFF_UTC = dt_time(12, 0)
MAX_TRANSIENT_ATTEMPTS = 3
LEAD_MINUTES = 30

# The free combo (owner decision, 2026-12-04): two or three legs, total odds
# 1.55-1.65. Like the VIP, every kickoff is at or after 12:00 GMT.
FREE_MIN_LEGS, FREE_MAX_LEGS = 2, 3
FREE_MIN_TOTAL, FREE_MAX_TOTAL, FREE_TARGET_TOTAL = Decimal('1.55'), Decimal('1.65'), Decimal('1.60')
FREE_POLICY = {'minLegs': 2, 'maxLegs': 3, 'minTotalOdds': 1.55, 'maxTotalOdds': 1.65, 'earliestKickoffUtc': '12:00'}
FREE_PUBLISHER = 'SportyTrader'

SPORTS = ('football', 'basketball', 'tennis', 'rugby', 'ice_hockey', 'handball', 'volleyball')
MARKETS = ('match_winner', 'double_chance', 'draw_no_bet', 'over_under_goals', 'over_under_points',
           'over_under_games', 'btts', 'handicap', 'correct_score')
UNITS = {'over_under_goals': ('buts', 'goals'), 'over_under_points': ('points', 'points'),
         'over_under_games': ('jeux', 'games')}
DELIVERY_KEYS = frozenset({'edition', 'free', 'vip', 'notes'})
PART_KEYS = frozenset({'legs', 'totalOdds'})
LEG_TEXT = {'sport': 20, 'competition': 80, 'home': 80, 'away': 80, 'kickoffUtc': 20, 'selection': 120,
            'bookmaker': 40, 'sportyTraderUrl': 200, 'rationale': 500, 'rationaleEn': 500}
LEG_KEYS = frozenset(LEG_TEXT) | {'odds'}
PUBLISHED_TEXT = ('rationale', 'rationaleEn')
UNSAFE = re.compile(r'[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]')
LINK = re.compile(r'https?:|www\.|@|\b[a-z0-9-]+\.(?:com|fr|net|org|io|bet|info|be|ch|ca|cm|co|uk|eu|tv|me|app|ly)\b',
                  re.I)
KICKOFF = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?Z')
TRANSIENT = re.compile(r'public_(?:time|request)_budget_exceeded|daily_vip_source_http_(?:0|None|408|429|5\d\d)'
                       r'|daily_vip_source_stale|ai_network_error')
EXPLANATIONS = {
    'daily_vip_wrong_edition': "ce match n'a pas lieu aujourd'hui (jour de Paris)",
    'daily_vip_event_before_window': "coup d'envoi avant 12:00 GMT",
    'daily_vip_event_started_or_too_close': 'match commencé ou dans moins de 30 minutes',
    'daily_vip_source_http_404': 'page SportyTrader introuvable',
    'daily_vip_source_redirected': "cette adresse redirige ailleurs : donne l'adresse exacte de la page de pronostic",
    'daily_vip_untrusted_source_url': "adresse refusée : seules les pages https://www.sportytrader.com/pronostics/ sont acceptées",
    'daily_vip_source_path_invalid': "adresse refusée : il faut une page de pronostic d'un match (/pronostics/<match>-<numéro>/)",
    'daily_vip_event_odds_link_missing_or_ambiguous': "la page n'a pas de lien unique vers les cotes du match",
    'daily_vip_supported_bookmaker_missing': 'aucun bookmaker ne cote ce pari sur SportyTrader',
    'daily_vip_bookmaker_rows_missing': 'aucun bookmaker ne cote ce pari sur SportyTrader',
    'daily_vip_odds_market_missing': "SportyTrader n'affiche pas ce marché pour ce match",
    'daily_vip_odds_line_missing': "SportyTrader n'affiche pas cette ligne (choisis une ligne affichée)",
    'daily_vip_exact_market_price_unavailable': "ce pari n'a pas de cote vérifiable sur SportyTrader",
    'daily_vip_odds_event_identity_conflict': 'la page des cotes ne correspond pas au même match',
    'daily_vip_sport_unsupported': "sport non pris en charge",
}


class Rejection(ValueError):
    def __init__(self, code, detail=''):
        super().__init__(code)
        self.code, self.detail = code, detail


def reason(product, leg, code, detail=''):
    value = {'product': product, 'code': code}
    if leg is not None:
        value['leg'] = leg
    if detail:
        value['detail'] = detail[:400]
    return value


def explain(code):
    if code.startswith('daily_vip_source_http_') and code not in EXPLANATIONS:
        return 'SportyTrader ne répond pas correctement pour cette page (' + code.rsplit('_', 1)[-1] + ')'
    return EXPLANATIONS.get(code, 'vérification SportyTrader impossible (' + code + ')')


# ---------------------------------------------------------------- reading ---

def _unique_pairs(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError('duplicate key')
        result[name] = value
    return result


def _no_constant(_):
    raise ValueError('non-finite number')


def loads(raw):
    if not isinstance(raw, bytes) or len(raw) > MAX_BYTES:
        raise Rejection('ai_delivery_too_large', 'la proposition dépasse 64 Kio')
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=_unique_pairs,
                          parse_float=Decimal, parse_constant=_no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Rejection('ai_delivery_invalid_json', 'JSON illisible') from None


def plain(value, limit, *, published=False):
    """One trimmed line of plain text, or None. Published text has no link."""
    if not isinstance(value, str):
        return None
    value = re.sub(r'\s+', ' ', unicodedata.normalize('NFC', value)).strip()
    if not value or len(value) > limit or UNSAFE.search(value):
        return None
    if published and (LINK.search(value) or re.match(r'pronostic\s*:', value, re.I) or len(value) < 40):
        return None
    return value


def declared_odds(value):
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        return None
    value = Decimal(str(value)) if isinstance(value, float) else Decimal(value)
    return value if value.is_finite() and Decimal('1') < value <= Decimal('20') else None


def declared_kickoff(value):
    if not isinstance(value, str) or not KICKOFF.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value[:-1] + '+00:00')
    except ValueError:
        return None


def prediction_url(value):
    if re.fullmatch(r'https://www\.sportytrader\.com/pronostics/[a-z0-9-]+-\d{1,12}', value):
        value += '/'
    try:
        url = d.canonical_url(value, kind='prediction')
    except d.DailyVipError:
        return None
    return url if url == value else None


def normalize_leg(leg, product, number, reasons):
    if not isinstance(leg, dict) or set(leg) != LEG_KEYS:
        present = set(leg) if isinstance(leg, dict) else set()
        reasons.append(reason(product, number, 'ai_leg_shape_invalid', 'champs manquants : '
                              + ', '.join(sorted(LEG_KEYS - present)) + ' ; champs en trop : '
                              + ', '.join(sorted(map(str, present - LEG_KEYS)))))
        return None
    out = {}
    for name, limit in LEG_TEXT.items():
        value = plain(leg[name], limit, published=product == 'free' and name in PUBLISHED_TEXT)
        if value is None:
            detail = f'champ {name} vide, trop long ou avec des caractères interdits'
            if name in PUBLISHED_TEXT and product == 'free':
                detail = (f'{name} : texte publié de 40 à 500 caractères, une seule ligne, sans lien, '
                          'sans balise et sans « Pronostic : »')
            reasons.append(reason(product, number, 'ai_leg_text_invalid', detail))
            return None
        out[name] = value
    if out['sport'] not in SPORTS:
        reasons.append(reason(product, number, 'ai_leg_sport_invalid', 'sport inconnu : ' + out['sport']))
        return None
    out['kickoff'] = declared_kickoff(out['kickoffUtc'])
    out['odds'] = declared_odds(leg['odds'])
    out['url'] = prediction_url(out['sportyTraderUrl'])
    if out['kickoff'] is None:
        reasons.append(reason(product, number, 'ai_leg_kickoff_invalid', 'kickoffUtc attendu sous la forme 2026-12-05T19:45Z'))
    if out['odds'] is None:
        reasons.append(reason(product, number, 'ai_leg_odds_invalid', 'cote attendue entre 1,01 et 20'))
    if out['url'] is None:
        reasons.append(reason(product, number, 'ai_leg_url_invalid', explain('daily_vip_source_path_invalid')))
    return out if out['kickoff'] and out['odds'] and out['url'] else None


def normalize(document, edition, reasons):
    """Closed-shape checks, no network: {'free'|'vip': legs, [] (declined) or None}."""
    if not isinstance(document, dict) or not {'edition', 'free', 'vip'} <= set(document) or set(document) - DELIVERY_KEYS:
        raise Rejection('ai_delivery_shape_invalid', 'objet attendu : {edition, free, vip, notes}')
    if document['edition'] != edition:
        raise Rejection('ai_delivery_edition_mismatch', f"l'édition du jour est {edition}")
    parts = {}
    for product, sizes in (('free', (FREE_MIN_LEGS, FREE_MAX_LEGS)), ('vip', (d.LEG_COUNT,))):
        part = document[product]
        if not isinstance(part, dict) or not isinstance(part.get('legs'), list) or set(part) - PART_KEYS:
            reasons.append(reason(product, None, 'ai_part_shape_invalid', 'objet attendu : {legs, totalOdds}'))
            parts[product] = None
            continue
        if not part['legs']:
            parts[product] = []
            continue
        if len(part['legs']) not in sizes:
            wanted = '2 ou 3 sélections' if product == 'free' else 'exactement 3 sélections'
            reasons.append(reason(product, None, 'ai_part_leg_count', f"{wanted} attendues, {len(part['legs'])} reçues"))
            parts[product] = None
            continue
        legs = [normalize_leg(leg, product, number, reasons) for number, leg in enumerate(part['legs'], 1)]
        parts[product] = legs if all(legs) else None
    return parts


# ------------------------------------------------------------ verification ---

def canonical(pick, teams, sport):
    """Labels rebuilt from SportyTrader's names and parsed values only."""
    pick = deepcopy(pick)
    kind, side = pick['betType'], pick.get('side', '')
    team = teams['home' if side in ('1', '1N') else 'away']['name']
    if kind in UNITS:
        over, line = side.startswith('+'), pick['line']
        pick['label'] = {'fr': f"{'Plus' if over else 'Moins'} de {line.replace('.', ',')} {UNITS[kind][0]}",
                         'en': f"{'Over' if over else 'Under'} {line} {UNITS[kind][1]}"}
    elif kind == 'draw_no_bet':
        pick['label'] = {'fr': f'{team} remboursé si nul', 'en': f'{team}: draw no bet'}
    elif kind == 'handicap':
        margin = int(-Decimal(pick['line']) + Decimal('0.5'))
        pick['label'] = ({'fr': f'{team} gagne par au moins {margin} buts', 'en': f'{team} to win by at least {margin} goals'}
                         if sport == 'football' else
                         {'fr': f'{team} gagne de {margin} points ou plus', 'en': f'{team} to win by at least {margin} points'})
    pick['raw'] = pick['label']['fr']
    pick.pop('components', None)
    return pick


def selection(leg, teams, sport):
    phrase = leg['selection']
    pick = parse_recommendation(phrase, teams, sport)
    if pick is None:
        # The AI may spell a participant its own way. The fixture is already
        # proven in order, so its spelling may be replaced by SportyTrader's.
        replaced = phrase
        for side in ('home', 'away'):
            name = teams[side]['name']
            if leg[side] != name:
                replaced = re.sub(r'(?<!\w)' + re.escape(leg[side]) + r'(?!\w)', lambda _: name, replaced, flags=re.I)
        if replaced != phrase:
            pick = parse_recommendation(replaced, teams, sport)
    if pick is None or pick['betType'] not in MARKETS:
        raise Rejection('ai_leg_selection_unsupported',
                        "pari non reconnu : écris-le exactement sous l'une des formes autorisées, "
                        f"avec les noms de SportyTrader ({teams['home']['name']}, {teams['away']['name']})")
    return canonical(pick, teams, sport)


def verify_leg(fetcher, leg, edition, now, lead=LEAD_MINUTES):
    """One AI leg as a composer candidate, proven on its own SportyTrader pages."""
    url = leg['url']
    root, observed, sport, competition, teams, start = d.event_identity(fetcher.get(url), url, edition, now, lead)
    if sport['key'] != leg['sport']:
        raise Rejection('ai_leg_sport_mismatch', f"SportyTrader classe ce match en {sport['name']}")
    page = f"SportyTrader indique {teams['home']['name']} (domicile) – {teams['away']['name']} (extérieur)"
    proposed = {'home': {'name': leg['home']}, 'away': {'name': leg['away']}}
    if not same_fixture(proposed, teams, sport['key']):
        swapped = {'home': proposed['away'], 'away': proposed['home']}
        raise Rejection('ai_leg_home_away_reversed' if same_fixture(swapped, teams, sport['key'])
                        else 'ai_leg_teams_mismatch', page)
    pick = selection(leg, teams, sport['key'])
    odds_url = d.odds_link(root)
    detail = {'origin': 'sportytrader', 'sourceId': 'sp' + d.PREDICTION_PATH.fullmatch(urlsplit(url).path)[1],
              'sourceUrl': url, 'editionDate': edition, 'teams': teams, 'sport': sport, 'competition': competition,
              'startsAtUtc': d.utc_text(start), 'pick': pick, 'oddsUrl': odds_url,
              'predictionObservedAtUtc': d.utc_text(observed)}
    table, seen = d.prices(fetcher.get(odds_url), detail, now)
    detail.update(prices=table, observedAtUtc=seen, priceSources={book: odds_url for book in table},
                  priceObservedAtUtc={book: seen for book in table},
                  ai={'odds': str(leg['odds']), 'bookmaker': leg['bookmaker'], 'kickoffUtc': leg['kickoffUtc'],
                      'kickoffMatches': abs(leg['kickoff'] - start) <= timedelta(minutes=5),
                      'rationale': {'fr': leg['rationale'], 'en': leg['rationaleEn']}})
    return detail


def french_odds(value):
    return format(Decimal(value), '.2f').replace('.', ',')


def observed(candidates):
    """The observed prices, for the AI's next attempt."""
    rows = []
    for number, c in enumerate(candidates, 1):
        books = ', '.join(f'{book} {french_odds(price)}' for book, price in
                          sorted(c['prices'].items(), key=lambda n: (n[0] != 'Unibet', n[0])))
        rows.append(f"{number}) {c['teams']['home']['name']} – {c['teams']['away']['name']}, "
                    f"{c['pick']['label']['fr']} : {books}")
    return ' ; '.join(rows)


def product_of(prices):
    total = Decimal('1')
    for price in prices:
        total *= price
    return total


def choose_free(legs):
    """Every proposed leg; one bookmaker first, total closest to 1.60.

    Like the VIP, one bookmaker for every leg is preferred because that coupon
    can be placed as published; otherwise each leg keeps its own named price.
    """
    if not FREE_MIN_LEGS <= len(legs) <= FREE_MAX_LEGS or not d.independent(legs):
        return None
    choices = []
    for book in sorted(set.intersection(*(set(c['prices']) for c in legs))):
        total = product_of(c['prices'][book] for c in legs)
        # The unrounded product, so 1.6499 never rounds into the policy.
        if FREE_MIN_TOTAL <= total <= FREE_MAX_TOTAL:
            choices.append(((0, abs(total - FREE_TARGET_TOTAL), book != 'Unibet', book, ()),
                            (book,) * len(legs), book, total))
    if not choices:
        options = []
        for c in legs:
            by_price = {}
            for book in sorted(c['prices'], key=lambda b: (b != 'Unibet', b)):
                by_price.setdefault(c['prices'][book], book)
            options.append(sorted((book, price) for price, book in by_price.items()))
        for picks in cartesian(*options):
            books = tuple(book for book, _ in picks)
            total = product_of(price for _, price in picks)
            if len(set(books)) > 1 and FREE_MIN_TOTAL <= total <= FREE_MAX_TOTAL:
                choices.append(((1, abs(total - FREE_TARGET_TOTAL), False, '', books), books, d.MIXED_BOOKMAKERS, total))
    if not choices:
        return None
    _, books, label, total = min(choices, key=lambda n: n[0])
    return legs, books, label, total.quantize(Decimal('.01'), rounding=ROUND_HALF_UP)


def compose_free(chosen, edition):
    group, books, bookmaker, total = chosen
    legs = []
    for c, book in sorted(zip(group, books), key=lambda n: (n[0]['startsAtUtc'], n[0]['sourceId'])):
        value = {k: deepcopy(c[k]) for k in ('sourceId', 'sourceUrl', 'editionDate', 'teams', 'sport', 'competition', 'startsAtUtc')}
        label = f"{c['teams']['home']['name']} — {c['teams']['away']['name']}"
        value.update(source=FREE_SOURCE, kind='match', title={'fr': label, 'en': label}, summary=deepcopy(c['pick']['label']),
                     analysis={'fr': [{'heading': 'Notre analyse', 'paragraphs': [c['ai']['rationale']['fr']]}],
                               'en': [{'heading': 'Our analysis', 'paragraphs': [c['ai']['rationale']['en']]}]},
                     status='upcoming',
                     selection={'betType': c['pick']['betType'], 'label': deepcopy(c['pick']['label']),
                                'odds': float(c['prices'][book])},
                     provenance={'predictionUrl': c['sourceUrl'], 'oddsUrl': c['oddsUrl'],
                                 'observedAtUtc': c['observedAtUtc'], 'market': c['pick']['raw'],
                                 'eventClockSourceUrl': c['sourceUrl'], 'bookmaker': book})
        legs.append(value)
    count, shown, sports = len(legs), format(total, '.2f'), {leg['sport']['key'] for leg in legs}
    return {'source': FREE_SOURCE, 'sourceId': 'daily-free-' + edition, 'sourceUrl': d.SOURCE_URL,
            'editionDate': edition, 'kind': 'combine', 'title': {'fr': 'Le Combiné gratuit', 'en': 'Free accumulator'},
            'summary': {'fr': f"{count} sélections · cote totale {shown.replace('.', ',')}",
                        'en': f'{count} selections · total odds {shown}'},
            'startsAtUtc': min(leg['startsAtUtc'] for leg in legs),
            'sport': legs[0]['sport'] if len(sports) == 1 else {'key': 'multisport', 'name': 'Multisport'},
            'competition': {'name': 'Combiné gratuit'}, 'analysis': {'fr': [], 'en': []},
            'selection': {'label': {'fr': f'{count} sélections', 'en': f'{count} selections'},
                          'betType': 'accumulator', 'totalOdds': float(total)},
            'legs': legs, 'status': 'upcoming',
            'dailyCombo': {'version': 1, 'publisher': FREE_PUBLISHER, 'bookmaker': bookmaker,
                           'observedAtUtc': max(leg['provenance']['observedAtUtc'] for leg in legs),
                           'policy': dict(FREE_POLICY), 'result': {'status': 'pending'}}}


def validate_free(item, edition, now, lead=LEAD_MINUTES):
    """The free combo's own contract, mirroring daily_vip.validate."""
    require = d.require
    require(item.get('source') == FREE_SOURCE and item.get('sourceId') == 'daily-free-' + edition
            and item.get('sourceUrl') == d.SOURCE_URL and item.get('editionDate') == edition
            and item.get('kind') == 'combine', 'daily_free_item_identity_conflict')
    proof = item.get('dailyCombo', {})
    require(proof.get('version') == 1 and proof.get('publisher') == FREE_PUBLISHER
            and (proof.get('bookmaker') in d.BOOKMAKERS.values() or proof.get('bookmaker') == d.MIXED_BOOKMAKERS)
            and proof.get('policy') == FREE_POLICY and proof.get('result') == {'status': 'pending'},
            'daily_free_provenance_invalid')
    legs = item.get('legs', [])
    require(FREE_MIN_LEGS <= len(legs) <= FREE_MAX_LEGS and len({leg.get('sourceId') for leg in legs}) == len(legs),
            'daily_free_legs_invalid')
    total, books = Decimal('1'), []
    for leg in legs:
        require(leg.get('source') == FREE_SOURCE and leg.get('kind') == 'match' and leg.get('status') == 'upcoming'
                and leg.get('editionDate') == edition, 'daily_free_leg_identity_invalid')
        require(d.canonical_url(leg.get('sourceUrl'), kind='prediction') == leg['sourceUrl'], 'daily_vip_source_path_invalid')
        start = d.parse_utc(leg.get('startsAtUtc'))
        require(start > now + timedelta(minutes=lead) and start.astimezone(paris_timezone()).date().isoformat() == edition,
                'daily_vip_event_started_or_too_close')
        require(start >= d.earliest_kickoff(edition), 'daily_vip_event_before_window')
        provenance = leg.get('provenance', {})
        require(provenance.get('predictionUrl') == leg['sourceUrl'] and provenance.get('eventClockSourceUrl') == leg['sourceUrl']
                and provenance.get('market'), 'daily_vip_leg_provenance_invalid')
        require(d.canonical_url(provenance.get('oddsUrl'), kind='odds') == provenance['oddsUrl'], 'daily_vip_source_path_invalid')
        require(provenance.get('bookmaker') in d.BOOKMAKERS.values(), 'daily_vip_leg_bookmaker_invalid')
        books.append(provenance['bookmaker'])
        seen = d.parse_utc(provenance.get('observedAtUtc'))
        require(-60 <= (now - seen).total_seconds() <= d.MAX_AGE_SECONDS, 'daily_vip_source_stale')
        require(leg.get('selection', {}).get('betType') in MARKETS, 'daily_vip_market_unsupported')
        require(leg['selection']['betType'] != 'correct_score' or leg['sport']['key'] == 'tennis', 'daily_vip_market_sport_conflict')
        total *= d.decimal_price(str(leg['selection']['odds']))
        for lang in ('fr', 'en'):
            sections = leg.get('analysis', {}).get(lang)
            require(isinstance(sections, list) and len(sections) == 1 and isinstance(sections[0], dict)
                    and plain(sections[0].get('heading'), 180) and isinstance(sections[0].get('paragraphs'), list)
                    and len(sections[0]['paragraphs']) == 1
                    and plain(sections[0]['paragraphs'][0], 500, published=True) == sections[0]['paragraphs'][0],
                    'daily_free_rationale_invalid')
    require(FREE_MIN_TOTAL <= total <= FREE_MAX_TOTAL
            and float(total.quantize(Decimal('.01'), rounding=ROUND_HALF_UP)) == item.get('selection', {}).get('totalOdds'),
            'daily_free_total_odds_invalid')
    require(proof['bookmaker'] == (books[0] if len(set(books)) == 1 else d.MIXED_BOOKMAKERS), 'daily_vip_bookmaker_inconsistent')
    require(item.get('startsAtUtc') == min(leg['startsAtUtc'] for leg in legs)
            and proof.get('observedAtUtc') == max(leg['provenance']['observedAtUtc'] for leg in legs),
            'daily_vip_aggregate_clock_invalid')


def free_combo(candidates, edition, now, lead=LEAD_MINUTES):
    if not d.independent(candidates):
        raise Rejection('ai_fixture_repeated', 'deux sélections du gratuit concernent le même match ou la même équipe')
    chosen = choose_free(candidates)
    if not chosen:
        raise Rejection('ai_free_policy_unmet', 'cotes SportyTrader observées : ' + observed(candidates)
                        + ". Il faut une cote totale entre 1,55 et 1,65 (chez un même bookmaker de préférence).")
    item = compose_free(chosen, edition)
    validate_free(item, edition, now, lead)
    return item


def vip_combo(candidates, edition, now, lead=LEAD_MINUTES):
    if not d.independent(candidates):
        raise Rejection('ai_fixture_repeated', 'deux sélections du VIP concernent le même match ou la même équipe')
    chosen = d.choose(candidates)
    if not chosen:
        raise Rejection('ai_vip_policy_unmet', 'cotes SportyTrader observées : ' + observed(candidates)
                        + '. Il faut 3 cotes entre 1,40 et 1,60 et une cote totale entre 3,00 et 3,50 '
                          '(chez un même bookmaker de préférence).')
    item = d.compose(chosen, edition)
    d.validate(item, edition, now, lead)
    return item


def summary(item):
    proof = item.get('dailyVip') or item.get('dailyCombo')
    return {'status': 'verified', 'totalOdds': item['selection']['totalOdds'], 'bookmaker': proof['bookmaker'],
            'legs': [{'match': leg['title']['fr'], 'kickoffUtc': leg['startsAtUtc'],
                      'selection': leg['selection']['label']['fr'], 'odds': leg['selection']['odds'],
                      'bookmaker': leg['provenance']['bookmaker']} for leg in item['legs']]}


def evaluate(raw, edition, now, fetcher, *, lead=LEAD_MINUTES, free_journal=()):
    """Everything about one delivery. Never raises for anything in the delivery."""
    started = time.monotonic()
    current = lambda: now + timedelta(seconds=time.monotonic() - started)
    reasons, transient = [], False
    products = {'free': {'status': 'invalid'}, 'vip': {'status': 'invalid'}}
    items, verified, audit = {'free': None, 'vip': None}, {}, {'candidates': {}}
    try:
        parts = normalize(loads(raw), edition, reasons)
    except Rejection as exc:
        reasons.append(reason('delivery', None, exc.code, exc.detail))
        parts = {'free': None, 'vip': None}
    urls = [leg['url'] for part in parts.values() if part for leg in part]
    if len(urls) != len(set(urls)):
        reasons.append(reason('delivery', None, 'ai_fixture_repeated',
                              'un même match apparaît deux fois (le gratuit et le VIP doivent être disjoints)'))
        parts = {'free': None, 'vip': None}
    for product in ('free', 'vip'):
        part = parts[product]
        if part is None:
            continue
        if not part:
            products[product] = {'status': 'declined'}
            continue
        candidates, failed = [], False
        for number, leg in enumerate(part, 1):
            try:
                candidates.append(verify_leg(fetcher, leg, edition, current(), lead))
                continue
            except Rejection as exc:
                code, detail = exc.code, exc.detail
            except (d.DailyVipError, DailyVipMarketError, FetchError) as exc:
                code = exc.code
                detail = explain(code)
            except (OSError, TimeoutError):
                code, detail = 'ai_network_error', 'SportyTrader injoignable pour le moment'
            except (KeyError, TypeError, ValueError, AttributeError, IndexError):
                code, detail = 'ai_leg_unverifiable', 'page SportyTrader inattendue pour ce match'
            failed = True
            transient = transient or bool(TRANSIENT.fullmatch(code))
            reasons.append(reason(product, number, code, detail))
        audit['candidates'][product] = candidates
        if failed:
            products[product] = {'status': 'rejected'}
            continue
        try:
            items[product] = (free_combo if product == 'free' else vip_combo)(candidates, edition, current(), lead)
        except Rejection as exc:
            reasons.append(reason(product, None, exc.code, exc.detail))
        except (d.DailyVipError, DailyVipMarketError) as exc:
            transient = transient or bool(TRANSIENT.fullmatch(exc.code))
            reasons.append(reason(product, None, exc.code, explain(exc.code)))
        if items[product] is None:
            products[product] = {'status': 'rejected'}
            continue
        verified[product] = candidates
        products[product] = summary(items[product])
    if 'free' in verified and 'vip' in verified:
        shared = sorted({f"{b['teams']['home']['name']} – {b['teams']['away']['name']}"
                         for a in verified['free'] for b in verified['vip'] if d.shares_participant(a, b)})
        if shared:
            reasons.append(reason('vip', None, 'ai_free_vip_share_fixture',
                                  'le VIP reprend une équipe du gratuit : ' + ', '.join(shared)))
            products['vip'], items['vip'] = {'status': 'rejected'}, None
    if 'vip' in verified and items['vip'] and products['free']['status'] != 'verified' and free_journal:
        # Without an AI free combo, the RDJ Petit Journal is the day's free
        # content, and a free-journal fixture never enters the VIP.
        shared = [c for c in verified['vip'] if d.free_fixture(c, list(free_journal))]
        if shared:
            names = ', '.join(f"{c['teams']['home']['name']} – {c['teams']['away']['name']}" for c in shared)
            reasons.append(reason('vip', None, 'ai_vip_fixture_in_free_journal',
                                  'match déjà donné dans le journal gratuit du jour : ' + names))
            products['vip'], items['vip'] = {'status': 'rejected'}, None
    statuses = {products[p]['status'] for p in products}
    for product, other in (('free', 'vip'), ('vip', 'free')):
        if products[product]['status'] == 'declined' and products[other]['status'] == 'verified':
            reasons.append(reason(product, None, 'ai_part_declined', 'aucun combiné proposé pour cette partie'))
    if transient:
        state = 'retry'
    elif statuses == {'verified'}:
        state = 'accepted'
    elif statuses == {'declined'}:
        state = 'declined'
    else:
        state = 'rejected'
    audit['items'] = items
    return {'state': state, 'products': products, 'reasons': reasons, 'items': items, 'audit': audit}


# ------------------------------------------------------------------- menu ---

MENU_VERSION = 1
MENU_REFRESH = timedelta(minutes=100)
MENU_KEEP = timedelta(days=7)
MENU_NAME = re.compile(r'menu-(\d{4}-\d{2}-\d{2})\.json')
# Plain bets offered on every fixture besides the publisher's own pick, when
# its odds page prices them; spelled as parse_recommendation reads them back.
MENU_BETS = {'football': ('Victoire de {home}', 'Victoire de {away}', '{home} ou match nul', '{away} ou match nul',
                          'Plus de 1,5 buts', 'Plus de 2,5 buts', 'Moins de 2,5 buts', 'Moins de 3,5 buts',
                          'Les deux équipes marquent')}
MENU_DEFAULT_BETS = ('Victoire de {home}', 'Victoire de {away}')
BUDGET_CODES = frozenset({'public_request_budget_exceeded', 'public_time_budget_exceeded'})


def menu_bet(phrase, teams, sport):
    pick = parse_recommendation(phrase, teams, sport)
    return canonical(pick, teams, sport) if pick and pick['betType'] in MARKETS else None


def menu_match(detail, odds_entry, now):
    """One proven fixture and the observed odds of each bet its odds page prices."""
    teams, sport = detail['teams'], detail['sport']['key']
    home, away = teams['home']['name'], teams['away']['name']
    publisher = detail['pick'] and (menu_bet(detail['pick']['label']['fr'], teams, sport) or detail['pick'])
    phrases = [publisher['label']['fr']] if publisher else []
    phrases += [bet.replace('{home}', home).replace('{away}', away) for bet in MENU_BETS.get(sport, MENU_DEFAULT_BETS)]
    bets, seen = [], set()
    for phrase in phrases:
        pick = menu_bet(phrase, teams, sport)
        if pick is None or pick['label']['fr'] in seen:
            continue
        seen.add(pick['label']['fr'])
        try:
            table, _ = d.prices(odds_entry, dict(detail, pick=pick, competition=deepcopy(detail['competition'])), now)
        except (d.DailyVipError, DailyVipMarketError, KeyError, TypeError, ValueError, AttributeError, IndexError):
            continue
        bets.append({'selection': pick['label']['fr'],
                     'odds': {book: float(price) for book, price in sorted(table.items())}})
    return {'sportyTraderUrl': detail['sourceUrl'], 'sport': sport,
            'competition': (detail['competition'].get('name') or detail['sport']['name'])[:LEG_TEXT['competition']],
            'home': home, 'away': away, 'kickoffUtc': detail['startsAtUtc'],
            'sportyTraderPick': publisher['label']['fr'] if publisher else None, 'markets': bets}


def build_menu(fetcher, edition, now, *, lead=LEAD_MINUTES, free_journal=()):
    """The day's fixtures proven on SportyTrader, for Claude to choose from.

    Free-journal fixtures are left out: they never enter the VIP when the RDJ
    journal is the day's free content. Fixtures without a priced bet too.
    """
    started = time.monotonic()
    current = lambda: now + timedelta(seconds=time.monotonic() - started)
    maximum = getattr(fetcher, 'max_requests', None)
    room = lambda requests: not isinstance(maximum, int) or maximum - getattr(fetcher, 'requests', 0) >= requests
    issues, matches = [], []
    pool, _ = d.discover_pool(fetcher, current, edition, lead, consulted=[], issues=issues, room=room)
    for url in pool[:d.MAX_CANDIDATES]:
        if not room(2):
            issues.append({'code': 'daily_vip_discovery_budget_reached'})
            break
        try:
            root, _, sport, competition, teams, start = d.event_identity(fetcher.get(url), url, edition, current(), lead)
            try:
                pick = d.recommendation(root, teams, sport['key'])
            except (d.DailyVipError, DailyVipMarketError):
                pick = None
            detail = {'sourceUrl': url, 'teams': teams, 'sport': sport, 'competition': competition,
                      'startsAtUtc': d.utc_text(start), 'pick': pick, 'oddsUrl': d.odds_link(root)}
            if d.free_fixture(detail, list(free_journal)):
                issues.append({'url': url, 'code': 'daily_vip_free_journal_fixture'})
                continue
            match = menu_match(detail, fetcher.get(detail['oddsUrl']), current())
        except (d.DailyVipError, DailyVipMarketError, FetchError, OSError, KeyError, TypeError, ValueError,
                AttributeError, IndexError) as exc:
            code = getattr(exc, 'code', 'ai_menu_candidate_unavailable')
            issues.append({'url': url, 'code': code})
            if code in BUDGET_CODES:
                break
            continue
        if match['markets']:
            matches.append(match)
        else:
            issues.append({'url': url, 'code': 'ai_menu_no_priced_bet'})
    matches.sort(key=lambda m: (m['kickoffUtc'], m['sportyTraderUrl']))
    return {'state': 'ready', 'version': MENU_VERSION, 'edition': edition, 'generatedAtUtc': d.utc_text(current()),
            'earliestKickoffUtc': d.utc_text(d.earliest_kickoff(edition)), 'matches': matches}, issues


# ------------------------------------------------------------------ files ---

def mode_from(environ):
    value = str(environ.get('WINTIPS_EDITORIAL_AI_MODE', 'off')).strip().lower()
    return value if value in MODES else 'off'


def submissions(inbox, edition):
    names = []
    for entry in os.scandir(inbox):
        match = SUBMISSION_NAME.fullmatch(entry.name)
        if match and match[1] == edition and not entry.is_symlink() and entry.is_file(follow_symlinks=False):
            names.append((match[2], int(match[3]), entry.name))
    return [name for _, _, name in sorted(names)]


def mailbox_uid():
    try:
        import pwd
        return pwd.getpwnam(MAILBOX_USER).pw_uid
    except (ImportError, KeyError):
        return None


def read_submission(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    try:
        info = os.fstat(fd)
        owner = mailbox_uid()
        if (not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES
                or os.name != 'nt' and (info.st_nlink != 1 or info.st_mode & 0o002
                                        or owner is not None and info.st_uid not in (0, owner))):
            raise Rejection('ai_submission_file_refused')
        chunks, size = [], 0
        while size <= MAX_BYTES:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
        return b''.join(chunks)
    finally:
        os.close(fd)


def _json_bytes(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, indent=1, default=str).encode('utf-8')


def write_file(path, value, mode=0o600):
    """Atomic replace. The verdict directory is setgid wintips-ai, so 0640 lets the mailbox read it."""
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    try:
        if hasattr(os, 'fchmod'):
            os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb') as handle:
            handle.write(_json_bytes(value))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def locked(directory, name='.lock'):
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / name).open('a+b') as handle:
        if os.name != 'nt':
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        yield


def read_state(path):
    try:
        value = json.loads(path.read_text('utf-8'))
    except (OSError, ValueError):
        return {'submissions': {}}
    return value if isinstance(value, dict) and isinstance(value.get('submissions'), dict) else {'submissions': {}}


def verdict_of(result, *, edition, mode, submission, now):
    return {'version': 1, 'edition': edition, 'mode': mode, 'state': result['state'], 'submission': submission,
            'checkedAtUtc': d.utc_text(now), 'products': result['products'], 'reasons': result['reasons']}


# -------------------------------------------------------------------- CLI ---

def make_fetcher(args):
    return PublicFetcher(Path(args.output).resolve() / 'http-cache', max_requests=args.max_requests,
                         max_seconds=args.max_seconds, ttl=args.cache_ttl_seconds)


def free_journal(output, edition):
    from .runner import free_journal_fixtures
    return free_journal_fixtures(output, edition)


def run(args, *, now=None, fetcher=None, environ=os.environ):
    clock = (lambda: now) if now else (lambda: datetime.now(timezone.utc))
    now = clock()
    edition = args.edition or edition_day(now).isoformat()
    output = Path(args.output).resolve()
    if args.file:
        # Manual check (also on a workstation): print everything, write nothing.
        raw = Path(args.file).read_bytes()[:MAX_BYTES + 1]
        result = evaluate(raw, edition, now, fetcher or make_fetcher(args), free_journal=free_journal(output, edition))
        sys.stdout.write(_json_bytes({'verdict': verdict_of(result, edition=edition, mode='manual', submission=None, now=now),
                                      'items': result['items']}).decode('utf-8') + '\n')
        return {'accepted': 0, 'declined': 0, 'rejected': 3, 'retry': 4}[result['state']]
    mode = mode_from(environ)
    if mode == 'off' or now.time() >= CUTOFF_UTC or edition != edition_day(now).isoformat():
        return 0
    directory = output / 'ai' / edition
    with locked(directory):
        state = read_state(directory / 'state.json')
        names = submissions(args.inbox, edition)
        if not names:
            return 0
        name = names[-1]
        record = state['submissions'].get(name)
        if record and (record.get('state') != 'retry' or record.get('attempts', 0) >= MAX_TRANSIENT_ATTEMPTS):
            return 0
        try:
            raw = read_submission(os.path.join(args.inbox, name))
        except (Rejection, OSError):
            raw = b''
        result = evaluate(raw, edition, now, fetcher or make_fetcher(args), free_journal=free_journal(output, edition))
        attempts = (record or {}).get('attempts', 0) + 1
        if result['state'] == 'retry' and attempts >= MAX_TRANSIENT_ATTEMPTS:
            result['state'] = 'rejected'
        checked = clock()
        state['submissions'][name] = {'sha256': hashlib.sha256(raw).hexdigest(), 'attempts': attempts,
                                      'state': result['state'], 'checkedAtUtc': d.utc_text(checked)}
        write_file(directory / (name[:-5] + '.audit.json'),
                   {'submission': name, 'mode': mode, 'checkedAtUtc': d.utc_text(checked), 'state': result['state'],
                    'reasons': result['reasons'], 'products': result['products'], 'audit': result['audit']})
        write_file(directory / 'state.json', state)
        write_file(Path(args.verdicts) / (edition + '.json'),
                   verdict_of(result, edition=edition, mode=mode, submission=name, now=checked), mode=0o640)
    return {'accepted': 0, 'declined': 0, 'rejected': 3, 'retry': 4}[result['state']]


def read_menu(path):
    try:
        value = json.loads(Path(path).read_text('utf-8'))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def menu_is_fresh(menu, edition, now):
    try:
        generated = d.parse_utc(menu.get('generatedAtUtc'))
    except d.DailyVipError:
        return False
    return (menu.get('version') == MENU_VERSION and menu.get('edition') == edition and bool(menu.get('matches'))
            and timedelta(0) <= now - generated < MENU_REFRESH)


def prune_menus(directory, now):
    for entry in os.scandir(directory):
        match = MENU_NAME.fullmatch(entry.name)
        if match and not entry.is_symlink() and entry.is_file(follow_symlinks=False):
            try:
                if datetime.fromisoformat(match[1]).date() < (now - MENU_KEEP).date():
                    os.unlink(entry.path)
            except (ValueError, OSError):
                continue


def run_menu(args, *, now=None, fetcher=None, environ=os.environ):
    """Write the day's menu for the mailbox, unless a fresh one exists."""
    now = now or datetime.now(timezone.utc)
    edition = args.edition or edition_day(now).isoformat()
    output = Path(args.output).resolve()
    if args.stdout:
        # Manual check (also on a workstation): print the menu, write nothing.
        menu, issues = build_menu(fetcher or make_fetcher(args), edition, now, free_journal=free_journal(output, edition))
        sys.stdout.write(_json_bytes(dict(menu, issues=issues)).decode('utf-8') + '\n')
        return 0
    if mode_from(environ) == 'off' or now.time() >= CUTOFF_UTC or edition != edition_day(now).isoformat():
        return 0
    path = Path(args.verdicts) / f'menu-{edition}.json'
    with locked(output / 'ai' / edition, '.menu.lock'):
        current = read_menu(path)
        if current and menu_is_fresh(current, edition, now):
            return 0
        menu, issues = build_menu(fetcher or make_fetcher(args), edition, now, free_journal=free_journal(output, edition))
        write_file(output / 'ai' / edition / 'menu.audit.json', {'generatedAtUtc': menu['generatedAtUtc'],
                                                                 'matches': len(menu['matches']), 'issues': issues})
        write_file(path, menu, mode=0o640)
        prune_menus(args.verdicts, now)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog='python -m editorial_worker.ai_delivery')
    commands = parser.add_subparsers(dest='command', required=True)
    verify = commands.add_parser('verify', help='verify the newest AI delivery of the day and write its verdict')
    verify.add_argument('--output', required=True, help='worker state directory (HTTP cache, AI audits)')
    verify.add_argument('--inbox', default=os.environ.get('WINTIPS_AI_INBOX_DIR', INBOX_DIR))
    verify.add_argument('--verdicts', default=os.environ.get('WINTIPS_AI_VERDICT_DIR', VERDICT_DIR))
    verify.add_argument('--edition', help='Paris day (default: today)')
    verify.add_argument('--file', help='check this delivery file and print the result; writes nothing')
    verify.add_argument('--max-requests', type=int, default=24)
    verify.add_argument('--max-seconds', type=int, default=150)
    verify.add_argument('--cache-ttl-seconds', type=int, default=300)
    menu = commands.add_parser('menu', help="list the day's proven SportyTrader fixtures and odds for the PC")
    menu.add_argument('--output', required=True, help='worker state directory (HTTP cache, AI audits)')
    menu.add_argument('--verdicts', default=os.environ.get('WINTIPS_AI_VERDICT_DIR', VERDICT_DIR))
    menu.add_argument('--edition', help='Paris day (default: today)')
    menu.add_argument('--stdout', action='store_true', help='print the menu; writes nothing')
    menu.add_argument('--max-requests', type=int, default=100)
    menu.add_argument('--max-seconds', type=int, default=420)
    menu.add_argument('--cache-ttl-seconds', type=int, default=300)
    args = parser.parse_args(argv)
    try:
        return run_menu(args) if args.command == 'menu' else run(args)
    except Exception as exc:  # the unit's journal gets the type only, never content
        sys.stderr.write(json.dumps({'error': type(exc).__name__}) + '\n')
        return 1


if __name__ == '__main__':
    sys.exit(main())
