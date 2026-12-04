"""Dry-run by default; authenticated import requires an explicit --publish."""
from __future__ import annotations

import argparse
from contextlib import contextmanager, ExitStack
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit
from urllib.error import HTTPError
from urllib.request import Request, HTTPRedirectHandler, ProxyHandler, build_opener

from .http import PublicFetcher
from .sources import SOURCES, MATCH_PATH, RACE_PATH, COMBI_PATH, PETIT_UPCOMING_POLICY, collect, eligible, iso, utc_text, source_url, ticket_fingerprint
from .calendar import edition_day, EDITION_TIMEZONE
from .health import vip_collection_degradation


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", "utf-8")
    temporary.replace(path)


# The VIP never repeats a free-journal fixture. The free journal of the day
# is published in the morning (08:00-09:30 UTC observed), so the VIP waits for
# it, at most until this deadline, still before the first allowed VIP kickoff
# (12:00 GMT). After the deadline the VIP proceeds with whatever exists.
FREE_JOURNAL_DEADLINE_UTC = '10:00'
FREE_JOURNAL_FILES = ('rdj_petit_journal.json', 'rdj_petit_journal.fr.json')


def free_journal_collected(output, edition):
    # A file is not proof: the runner writes its payload on every collection,
    # including an empty placeholder written just after Paris midnight, hours
    # before RDJ publishes the day's Petit Journal. Only a readable payload of
    # this edition with at least one item ends the wait.
    for name in FREE_JOURNAL_FILES:
        try:
            payload = json.loads((Path(output) / 'editions' / edition / name).read_text('utf-8'))
        except (OSError, ValueError):
            continue
        if (isinstance(payload, dict) and payload.get('editionDate', edition) == edition
                and isinstance(payload.get('items'), list) and payload['items']):
            return True
    return False


def free_journal_deadline(edition):
    return datetime.fromisoformat(edition + 'T' + FREE_JOURNAL_DEADLINE_UTC + ':00+00:00')


def free_card_words(item):
    """A free-journal card's own French words: title, pick and prose."""
    def french(value):
        value = value.get('fr') if isinstance(value, dict) else None
        return value if isinstance(value, str) else ''
    selection = item.get('selection') if isinstance(item.get('selection'), dict) else {}
    blocks = item['analysis'].get('fr') if isinstance(item.get('analysis'), dict) else None
    paragraphs = [text for block in blocks if isinstance(block, dict) and isinstance(block.get('paragraphs'), list)
                  for text in block['paragraphs'] if isinstance(text, str)] if isinstance(blocks, list) else []
    return {'title': french(item.get('title')), 'pick': french(selection.get('label')),
            'prose': '\n'.join(dict.fromkeys(text for text in [french(item.get('summary'))] + paragraphs if text))}


def free_journal_fixtures(output, edition):
    """Fixtures the free journal already gave today: never repeated in the VIP.

    Both workers share this state directory. A missing or unreadable payload
    simply excludes nothing; it never blocks the VIP collection.
    """
    fixtures = []
    for name in FREE_JOURNAL_FILES:
        try:
            payload = json.loads((Path(output) / 'editions' / edition / name).read_text('utf-8'))
        except (OSError, ValueError):
            continue
        items = payload.get('items') if isinstance(payload, dict) else None
        for item in items if isinstance(items, list) else []:
            if not isinstance(item, dict):
                continue
            teams = item.get('teams')
            sport = item.get('sport', {}).get('key') if isinstance(item.get('sport'), dict) else None
            if isinstance(teams, dict) and all(isinstance(teams.get(s), dict) and isinstance(teams[s].get('name'), str) for s in ('home', 'away')):
                fixtures.append({'sourceId': str(item.get('sourceId') or ''), 'sport': sport,
                                 'teams': {s: {'name': teams[s]['name']} for s in ('home', 'away')}})
            elif any((words := free_card_words(item)).values()):
                # A card without proven teams (production id '<edition>-card-N')
                # still names its match in its own words (daily_vip.free_fixture).
                fixtures.append({'sourceId': str(item.get('sourceId') or ''), 'sport': sport, **words})
    return fixtures


def run_summary(report):
    """Describe the whole run without redefining the legacy any-import flag.

    An imported race must not make a failed Petit Journal look complete. A
    verified closed inventory also counts as published without importing again.
    Ordinary publisher absence is a completed check, not a fabricated failure.
    """
    published, failed = [], []
    failed_states = {'source_empty', 'source_incomplete', 'source_blocked', 'translation_blocked',
                     'import_blocked', 'deferred_shared_window'}
    for row in report.get('sources', []):
        source = row.get('source')
        if not isinstance(source, str):
            continue
        already_published = (row.get('publishedSourceWindow', {}).get('inventoryMatched') is True
            or row.get('publishedSnapshot', {}).get('verified') is True)
        if row.get('imported') is True or already_published:
            if source not in published:
                published.append(source)
        if (vip_collection_degradation(row) or row.get('status') in failed_states or
                (report.get('mode') == 'publish' and row.get('status') == 'ready'
                 and row.get('itemCount', 0) > 0 and row.get('imported') is not True)):
            if source not in failed:
                failed.append(source)
    blocked = bool(report.get('blocked') or failed)
    return {'status': 'partial' if blocked and published else 'blocked' if blocked else 'complete',
            'blocked': blocked, 'publishedSources': published, 'failedSources': failed}


def build_editorial_copy(payload, translator):
    """Optional contextual description/notification; preserve all source fields."""
    try:
        from .content_hub import module
        package = module()
        if package is None:
            return None
        from rdj_hub.editorial_copy import facts_from_wintips, generate, fallback
    except (ImportError, ValueError, OSError):
        return None
    try:
        hub = package.open_hub(payload['editionDate'])
    except Exception:
        return None
    if hub is None:
        return None
    try:
        facts = facts_from_wintips(payload)
    except (ValueError, KeyError, TypeError):
        return None
    try:
        if os.environ.get('WINTIPS_EDITORIAL_TRANSLATOR', 'ollama') != 'gemini':
            return fallback(facts)
        from . import gemini_translation as gemini
        from dataclasses import replace
        # Optional authoring cannot extend the essential translator's deadline.
        settings = replace(translator.config, max_seconds=min(30, translator.remaining()))
        quota = Path(os.environ.get('WINTIPS_EDITORIAL_GEMINI_QUOTA_DIR', '/var/lib/wintips-editorial-worker/gemini-quota'))
        if not quota.is_absolute(): return fallback(facts)
        return generate(facts, provider=gemini, config=settings, quota_dir=quota,
            hub=hub)
    except Exception:
        try:
            return fallback(facts)
        except ValueError:
            return None


def editorial_copy_allowed(configured, source, edition):
    """Only an explicit current API proof of a NEW source/day permits authoring."""
    if not isinstance(configured, dict) or configured.get('date') != edition:
        return False
    rows = [row for row in configured.get('sources', []) if row.get('key') == source]
    if len(rows) != 1:
        return False
    state = rows[0].get('editorialCopyState')
    return isinstance(state, dict) and state.get('state') == 'new' and state.get('legacy') is False


def build_coupon_teaser(payload, translator):
    """One optional short card description for the whole source/day coupon."""
    try:
        from .content_hub import module
        package = module()
        if package is None:
            return None
        from rdj_hub.coupon_teaser import facts_from_wintips, generate, fallback, validate_teaser
        facts = facts_from_wintips(payload)
    except Exception:
        return None

    def safe_fallback():
        try:
            value = fallback(facts)
            validate_teaser(facts, value)
            return value
        except Exception:
            return None

    try:
        hub = package.open_hub(payload['editionDate'])
        if hub is None or os.environ.get('WINTIPS_EDITORIAL_TRANSLATOR', 'ollama') != 'gemini':
            return safe_fallback()
        from . import gemini_translation as gemini
        from dataclasses import replace
        import math
        remaining = float(translator.remaining())
        if not math.isfinite(remaining) or remaining <= 0:
            return safe_fallback()
        budget = min(15, remaining)
        settings = replace(translator.config, max_seconds=budget,
            request_timeout=min(translator.config.request_timeout, budget))
        quota = Path(os.environ.get('WINTIPS_EDITORIAL_GEMINI_QUOTA_DIR', '/var/lib/wintips-editorial-worker/gemini-quota'))
        if not quota.is_absolute():
            return safe_fallback()
        value = generate(facts, provider=gemini, config=settings, quota_dir=quota, hub=hub)
        validate_teaser(facts, value)
        return value
    except Exception:
        return safe_fallback()


def coupon_teaser_allowed(configured, source, edition):
    """Only explicit current missing state permits optional card authoring."""
    if not isinstance(configured, dict) or configured.get('date') != edition:
        return False
    sources = configured.get('sources')
    if not isinstance(sources, list):
        return False
    rows = [row for row in sources
        if isinstance(row, dict) and row.get('key') == source]
    return len(rows) == 1 and rows[0].get('couponTeaserState') == 'missing'


def ticket_reservations(configured, edition):
    """Protected server state, never a local last-run guess or an input payload."""
    state = configured.get('ticketState') if configured else None
    if not isinstance(state, dict) or state.get('ready') is not True or state.get('editionDate') != edition or state.get('version') != 'rdj-ticket-v1':
        raise ValueError('authoritative_ticket_reservations_unavailable')
    def entry(value):
        if not isinstance(value, dict) or not re.fullmatch(r'[a-f0-9]{64}', value.get('fingerprint', '')) or not re.fullmatch(r'\d+', value.get('sourceId', '')):
            raise ValueError('authoritative_ticket_reservations_invalid')
        url = source_url(value.get('sourceUrl', ''))
        match = COMBI_PATH.fullmatch(urlsplit(url).path)
        if match is None or match['id'] != value['sourceId']:
            raise ValueError('authoritative_ticket_reservations_invalid')
        return {key: value[key] for key in ('fingerprint', 'sourceId', 'sourceUrl')}
    duo = entry(state['duo']) if state.get('duo') is not None else None
    if not isinstance(state.get('goals'), list) or len(state['goals']) > 50:
        raise ValueError('authoritative_ticket_reservations_invalid')
    goals = [entry(row) for row in state['goals']]
    if duo and any(row['fingerprint'] == duo['fingerprint'] for row in goals):
        raise ValueError('authoritative_ticket_reservations_conflict')
    return duo, {row['fingerprint'] for row in goals}


def published_petit_snapshot(configured, edition, now, *, required=False):
    """Freeze the first published subset using CURRENT authenticated API state.

    The API checks stored payload hashes before returning a ready inventory.
    A frozen copy without that inventory never grants another import. Unlike
    the historical optimisation below, publication need not cover every card
    currently visible on the publisher's page.
    """
    if (not required and os.environ.get('RDJ_PETIT_PUBLICATION_POLICY') != PETIT_UPCOMING_POLICY) or configured is None:
        return None
    reason = 'petit_authoritative_publication_state_unavailable'
    if configured.get('date') != edition or edition_day(now).isoformat() != edition:
        raise ValueError(reason)
    mappings = [row for row in configured.get('sources', []) if row.get('key') == 'rdj_petit_journal']
    state = configured.get('publishedSourceWindows')
    if (len(mappings) != 1 or mappings[0].get('access') != 'free'
            or not isinstance(state, dict) or state.get('version') != 'published-source-windows-v1'
            or state.get('editionDate') != edition
            or abs((iso(state.get('checkedAtUtc')) - now).total_seconds()) > 300):
        raise ValueError(reason)
    copy = mappings[0].get('editorialCopyState')
    if not isinstance(copy, dict):
        raise ValueError(reason)
    windows = [row for row in state.get('sources', []) if row.get('source') == 'rdj_petit_journal']
    if copy.get('state') == 'new' and copy.get('legacy') is False:
        if any(row.get('ready') is True or row.get('items') or row.get('count') for row in windows):
            raise ValueError(reason)
        return None
    if copy.get('state') != 'frozen' or len(windows) != 1:
        raise ValueError(reason)
    window = windows[0]
    category = window.get('categoryId')
    items = window.get('items')
    if (window.get('ready') is not True or not isinstance(category, str)
            or re.fullmatch(r'[a-fA-F0-9]{24}', category) is None
            or mappings[0].get('categoryIds') != [category]
            or not isinstance(items, list) or not 1 <= len(items) <= 30
            or type(window.get('count')) is not int or window['count'] != len(items)
            or len({item['sourceId'] for item in items}) != len(items)):
        raise ValueError(reason)
    if all(item.get('kind') == 'article' for item in items):
        for item in items:
            if (not isinstance(item.get('sourceId'), str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}', item['sourceId'])
                    or not re.fullmatch(r'/paris-sportifs/le-petit-journal/\d+[^/?#]+\.html',
                        urlsplit(source_url(item.get('sourceUrl'))).path)):
                raise ValueError(reason)
        return {'version': state['version'], 'editionDate': edition, 'categoryId': category,
            'sourceIds': [item['sourceId'] for item in items], 'publishedCount': len(items),
            'verified': True, 'checkedAtUtc': state['checkedAtUtc'],
            'apiInventorySha256': hashlib.sha256(json.dumps(window, sort_keys=True,
                ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest(),
            'reason': 'published_editorial_text_preserved'}
    starts = [iso(item['startsAtUtc']) for item in items]
    if iso(window.get('latestStartsAtUtc')) != max(starts):
        raise ValueError(reason)
    for item in items:
        if (not isinstance(item.get('sourceId'), str) or not re.fullmatch(r'\d+', item['sourceId'])
                or item.get('kind') != 'match' or not item.get('teams', {}).get('home', {}).get('name')
                or not item.get('teams', {}).get('away', {}).get('name')
                or item['teams']['home']['name'] == item['teams']['away']['name']
                or not item.get('competition', {}).get('name')
                or not re.fullmatch(r'/paris-sportifs/le-petit-journal/\d+[^/?#]+\.html',
                    urlsplit(source_url(item.get('sourceUrl'))).path)):
            raise ValueError(reason)
    return {'version': state['version'], 'editionDate': edition, 'categoryId': category,
        'sourceIds': [item['sourceId'] for item in items], 'publishedCount': len(items),
        'verified': True, 'checkedAtUtc': state['checkedAtUtc'],
        'apiInventorySha256': hashlib.sha256(json.dumps(window, sort_keys=True,
            ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest(),
        'reason': 'first_published_petit_snapshot_preserved'}


def published_source_window(source, configured, edition, fetcher, now, lead=30):
    """Match the WHOLE current Free inventory to proven published identities.

    Published rows alone never prove publisher completeness. Failed/unknown
    optimisation evidence falls back to normal collection, never blocks VIP.
    """
    if source not in {'rdj_petit_journal', 'rdj_turf_quinte'} or configured is None:
        return None
    try:
        from .sources import rdj, page_root, event
        state = configured.get('publishedSourceWindows')
        if (not isinstance(state, dict) or state.get('version') != 'published-source-windows-v1'
                or state.get('editionDate') != edition or edition_day(now).isoformat() != edition
                or abs((iso(state.get('checkedAtUtc')) - now).total_seconds()) > 300):
            return None
        mappings = [row for row in configured.get('sources', []) if row.get('key') == source]
        windows = [row for row in state.get('sources', []) if row.get('source') == source]
        if len(mappings) != 1 or len(windows) != 1:
            return None
        window = windows[0]
        category_id = window.get('categoryId')
        if (window.get('ready') is not True or not isinstance(category_id, str)
                or re.fullmatch(r'[a-fA-F0-9]{24}', category_id) is None
                or mappings[0].get('access') != 'free' or mappings[0].get('categoryIds') != [category_id]):
            return None
        items = window.get('items')
        if (not isinstance(items, list) or not items or type(window.get('count')) is not int
                or window['count'] != len(items) or len(items) > (8 if source == 'rdj_petit_journal' else 1)
                or len({item['sourceId'] for item in items}) != len(items)):
            return None
        starts = [iso(item['startsAtUtc']) for item in items]
        latest = max(starts)
        # Petit collection is all-or-none: ANY ineligible fixture closes its
        # whole batch. Keep the API's latest/max integrity check independent.
        cutoff_start = min(starts) if source == 'rdj_petit_journal' else latest
        if iso(window.get('latestStartsAtUtc')) != latest or cutoff_start >= now + timedelta(minutes=lead):
            return None
        records = []
        if source == 'rdj_petit_journal':
            journal_url = rdj._discover(date.fromisoformat(edition), fetcher.html, records, 2)
            if journal_url is None or any(item.get('sourceUrl') != journal_url or item.get('kind') != 'match' for item in items):
                return None
            journal = rdj._fetch(fetcher.html, journal_url, records)
            cards = rdj._journal_cards(journal, date.fromisoformat(edition))
            if len(cards) != len(items):
                return None
            matched = set()
            def logo(team):
                parts = urlsplit(team.get('logo', ''))
                found = re.fullmatch(r'/img/(\d+)-[^/]+\.(?:png|jpe?g|webp)', parts.path, re.I)
                if parts.scheme != 'https' or parts.hostname != 'img.ruedesjoueurs.com' or not found:
                    raise ValueError('published_logo_not_proven')
                return found[1]
            for card in cards:
                block = rdj.one(rdj.find(card, lambda n: rdj.folded(n.attrs.get('aria-label') or '') == 'match'), 'card event time block')
                card_time, _ = rdj._event_datetime(block)
                # The historical parser does not bind free-text zone labels to
                # its datetime. Never reinterpret an explicit qualifier as Paris.
                if re.search(r'\b(?:UTC|GMT|CET|CEST)\b|Europe/Paris|(?<!\w)[+-]\d{2}:?\d{2}\b', block.plain(), re.I):
                    return None
                logos = rdj._logo_ids(block)
                competition = rdj.one(rdj.find(card, lambda n: n.tag == 'h2'), 'card competition').plain()
                candidates = [index for index, item in enumerate(items)
                    if logos == [logo(item['teams']['home']), logo(item['teams']['away'])]
                    and rdj.folded(competition) == rdj.folded(item['competition']['name'])]
                if len(candidates) != 1 or candidates[0] in matched:
                    return None
                index = candidates[0]
                # The published UTC is the existing proof. A naive card clock
                # must equal its UTC/Paris representation, never infer an offset.
                rdj._reconcile_clocks(card_time, card_time, starts[index], {})
                matched.add(index)
            if len(matched) != len(items):
                return None
        else:
            item = items[0]
            if item.get('kind') != 'horse_racing':
                return None
            root = page_root(fetcher.html(SOURCES[source]))
            links = set()
            for node in rdj.find(root, lambda n: n.tag == 'a' and n.attrs.get('href')):
                try:
                    url = source_url(node.attrs['href'])
                except ValueError:
                    continue
                identity = RACE_PATH.fullmatch(urlsplit(url).path)
                if (identity and datetime.strptime(identity[1], '%d-%m-%Y').date().isoformat() == edition
                        and 'quinte' in rdj.folded(node.plain())):
                    links.add(url)
            if links != {item['sourceUrl']}:
                return None
            identity = RACE_PATH.fullmatch(urlsplit(item['sourceUrl']).path)
            if (identity is None or item['sourceId'] != f'{edition}-R{identity[2]}C{identity[3]}'
                    or item.get('race') != {'meetingNumber': int(identity[2]), 'raceNumber': int(identity[3])}):
                return None
            page = fetcher.html(item['sourceUrl'])
            if page.url != item['sourceUrl']:
                return None
            # Read only the race event/identity, never its linked analysis.
            course = page_root(page)
            ev = event(course, page.url)
            title = rdj.one(rdj.find(course, lambda n: n.tag == 'h1'), 'race h1').plain()
            label = re.search(r'R(\d+)C(\d+)\s+(.+)$', title)
            if (not label or label[1] != identity[2] or label[2] != identity[3]
                    or iso(ev['startDate']) != starts[0] or edition_day(starts[0]).isoformat() != edition):
                return None
        return {'version': state['version'], 'editionDate': edition, 'categoryId': category_id,
            'publishedCount': len(items), 'sourceIds': [item['sourceId'] for item in items],
            'latestStartsAtUtc': latest.isoformat(), 'inventoryMatched': True,
            'reason': 'published_items_outside_publication_window'}
    except Exception:
        return None


def published_quinte_snapshot(configured, edition, now):
    """Preserve the first Quinté using the API's hash-validated inventory.

    BigWin freezes an existing packet; WinTips' authoritative equivalent is
    its authenticated published inventory. No race clock or public-page fetch
    is needed to preserve either an old structured race or a new text article.
    """
    if configured is None:
        return None
    reason = 'quinte_authoritative_publication_state_unavailable'
    if configured.get('date') != edition or edition_day(now).isoformat() != edition:
        raise ValueError(reason)
    mappings = [row for row in configured.get('sources', []) if row.get('key') == 'rdj_turf_quinte']
    state = configured.get('publishedSourceWindows')
    if not isinstance(state, dict):
        return None
    if (len(mappings) != 1 or mappings[0].get('access') != 'free'
            or state.get('version') != 'published-source-windows-v1'
            or state.get('editionDate') != edition
            or abs((iso(state.get('checkedAtUtc')) - now).total_seconds()) > 300):
        raise ValueError(reason)
    windows = [row for row in state.get('sources', []) if row.get('source') == 'rdj_turf_quinte']
    if len(windows) != 1 or windows[0].get('ready') is not True:
        if mappings[0].get('editorialCopyState', {}).get('state') == 'frozen':
            raise ValueError(reason)
        return None
    window = windows[0]
    category = window.get('categoryId')
    items = window.get('items')
    if (not isinstance(category, str) or not re.fullmatch(r'[a-fA-F0-9]{24}', category)
            or mappings[0].get('categoryIds') != [category]
            or type(window.get('count')) is not int or window['count'] != 1
            or not isinstance(items, list) or len(items) != 1):
        raise ValueError(reason)
    item = items[0]
    identity = RACE_PATH.fullmatch(urlsplit(source_url(item.get('sourceUrl'))).path)
    if (identity is None or datetime.strptime(identity[1], '%d-%m-%Y').date().isoformat() != edition
            or item.get('sourceId') != f'{edition}-R{int(identity[2])}C{int(identity[3])}'
            or item.get('kind') not in {'article', 'horse_racing'}):
        raise ValueError(reason)
    if item['kind'] == 'article':
        if item.get('startsAtUtc') is not None or window.get('latestStartsAtUtc') is not None:
            raise ValueError(reason)
    elif (item.get('race') != {'meetingNumber': int(identity[2]), 'raceNumber': int(identity[3])}
            or iso(item.get('startsAtUtc')) != iso(window.get('latestStartsAtUtc'))):
        raise ValueError(reason)
    return {'version': state['version'], 'editionDate': edition, 'categoryId': category,
        'sourceIds': [item['sourceId']], 'publishedCount': 1, 'verified': True,
        'checkedAtUtc': state['checkedAtUtc'],
        'apiInventorySha256': hashlib.sha256(json.dumps(window, sort_keys=True,
            ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest(),
        'reason': 'published_quinte_snapshot_preserved'}


@contextmanager
def single_run(directory):
    path = Path(directory)
    path.mkdir(parents=True, exist_ok=True)
    with (path / "worker.lock").open("a+b") as handle:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            if not handle.read(1):
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("api_redirect_forbidden")


class ApiHttpError(ValueError):
    """Only a status and a known short machine code may leave the HTTP layer."""
    def __init__(self, status, api_code=None):
        self.code = 'api_http_' + str(status)
        self.http_diagnostic = {'status': status}
        if api_code is not None:
            self.http_diagnostic['apiCode'] = api_code
        super().__init__(self.code)


def api_http_error(error):
    status = error.code if type(error.code) is int and 100 <= error.code <= 599 else 500
    code = None
    try:
        raw = error.read(16_385)
        if len(raw) <= 16_384:
            body = json.loads(raw)
            candidate = body.get('error', {}).get('code') if isinstance(body, dict) and isinstance(body.get('error'), dict) else None
            known = {'VALIDATION_ERROR', 'AUTH_TOKEN_MISSING', 'AUTH_INVALID_TOKEN', 'FORBIDDEN',
                'NOT_FOUND', 'SERVICE_UNAVAILABLE', 'INTERNAL_ERROR', 'SUBSCRIPTION_REQUIRED', 'RESOURCE_LOCKED'}
            if isinstance(candidate, str) and re.fullmatch(r'[A-Z][A-Z0-9_]{1,48}', candidate) and candidate in known:
                code = candidate
            elif type(candidate) is int and candidate in {400, 401, 403, 404, 409, 422, 429, 500, 503, 11000}:
                code = candidate
    except Exception:
        pass
    finally:
        error.close()
    return ApiHttpError(status, code)


class ApiClient:
    def __init__(self, base, token):
        u = urlsplit(base)
        allowed = u.scheme == "https" or (u.scheme == "http" and u.hostname in {"127.0.0.1", "localhost", "::1"})
        if not allowed or not u.hostname or u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
            raise ValueError("api_requires_https_or_loopback_origin")
        if not token or any(c.isspace() for c in token):
            raise ValueError("worker_token_required")
        self.base, self.token = base.rstrip("/"), token
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def request(self, route, payload=None):
        if route not in {"/api/internal/editorial/config", "/api/internal/editorial/import", "/api/internal/editorial/notifications/drain"}:
            raise ValueError("unsupported_worker_route")
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        request = Request(self.base + route, data=data, method="GET" if payload is None else "POST",
                          headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json",
                                   "Accept": "application/json", "User-Agent": "WinTipsEditorialWorker/0.1"})
        try:
            with self.opener.open(request, timeout=140 if route.endswith('/notifications/drain') else 140 if payload is not None else 40) as response:
                raw = response.read(4_000_001)
                if len(raw) > 4_000_000:
                    raise ValueError("api_response_too_large")
                result = json.loads(raw)
        except HTTPError as error:
            raise api_http_error(error) from None
        if result.get("success") is not True or not isinstance(result.get("data"), dict):
            raise ValueError("worker_api_rejected")
        return result["data"]


def validate_item(item, source, edition, now, lead):
    if source == 'wintips_daily_vip':
        from .daily_vip import validate
        return validate(item, edition, now, lead)
    if item.get("source") != source or item.get("editionDate") != edition:
        raise ValueError("item_source_or_date_conflict")
    if not isinstance(item.get("sourceId"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", item["sourceId"]):
        raise ValueError("item_stable_source_id_required")
    path = urlsplit(source_url(item.get("sourceUrl"))).path
    patterns = {"rdj_petit_journal": r"/paris-sportifs/le-petit-journal/\d+[^/?#]+\.html",
                "rdj_nba": MATCH_PATH, "rdj_tennis": MATCH_PATH,
                "rdj_football_analysis": MATCH_PATH,
                "rdj_multisport_analysis": MATCH_PATH,
                "rdj_turf_quinte": RACE_PATH, "rdj_football_combine": COMBI_PATH,
                "rdj_football_duo": COMBI_PATH, "rdj_football_goals": COMBI_PATH}
    if re.fullmatch(patterns[source], path) is None:
        raise ValueError("source_url_does_not_match_adapter")
    article = source in {'rdj_petit_journal', 'rdj_turf_quinte'} and item.get('kind') == 'article'
    if article and source == 'rdj_turf_quinte' and edition_day(now).isoformat() != edition:
        raise ValueError('item_outside_edition_day')
    if source == 'rdj_turf_quinte':
        identity = RACE_PATH.fullmatch(path)
        if (datetime.strptime(identity[1], '%d-%m-%Y').date().isoformat() != edition
                or item['sourceId'] != f'{edition}-R{int(identity[2])}C{int(identity[3])}'):
            raise ValueError('item_race_identity_conflict')
    if not article and (not eligible(item, edition, now, lead) or item.get("status") != "upcoming"):
        raise ValueError("item_outside_publication_window")
    if not item.get("title", {}).get("fr") or not item.get("analysis", {}).get("fr"):
        raise ValueError("item_french_content_required")
    if item.get("kind") == "combine":
        if not 2 <= len(item.get("legs", [])) <= 5 or not item.get("selection", {}).get("totalOdds"):
            raise ValueError("explicit_combine_content_required")
        for leg in item["legs"]:
            if not MATCH_PATH.fullmatch(urlsplit(source_url(leg.get("sourceUrl"))).path) or not eligible(leg, edition, now, lead):
                raise ValueError("combine_leg_unverified")
        if len({leg.get('sourceId') for leg in item['legs']}) != len(item['legs']):
            raise ValueError('duplicate_combine_fixture')
        if source in {'rdj_football_duo', 'rdj_football_goals'}:
            proof = item.get('curation', {})
            if proof.get('kind') != 'publisher_ticket' or proof.get('publisher') != 'RDJ' or proof.get('sourceUrl') != item['sourceUrl']:
                raise ValueError('publisher_ticket_provenance_required')
            if source == 'rdj_football_duo' and (len(item['legs']) != 2 or not 2 <= item['selection']['totalOdds'] <= 4):
                raise ValueError('duo_requires_two_legs_and_total_2_to_4')
            if source == 'rdj_football_goals':
                from .markets import GOAL_TYPES
                if not 2 <= len(item['legs']) <= 3 or any(leg.get('selection', {}).get('betType') not in GOAL_TYPES for leg in item['legs']):
                    raise ValueError('goals_requires_two_or_three_goal_markets')


def make_translator(args, output, resources):
    mode = os.environ.get('WINTIPS_EDITORIAL_TRANSLATOR', 'ollama')
    if mode == 'gemini':
        from .gemini_translation import create_translator_from_env
        return create_translator_from_env(cache_dir=output / 'translation-cache',
            max_seconds=min(getattr(args, 'translation_max_seconds', 1200), 600))
    if mode == 'azure':
        from .azure_translation import create_translator_from_env
        return create_translator_from_env(cache_dir=output / 'translation-cache',
            max_seconds=min(getattr(args, 'translation_max_seconds', 1200), 180))
    from .translation import LocalTranslator, TranslationConfig
    started = False
    def ensure_fallback_ready():
        nonlocal started
        if not started and os.environ.get('WINTIPS_EDITORIAL_MANAGE_MODEL') == 'true':
            from .model_runtime import managed_model
            resources.enter_context(managed_model(translation_seconds=getattr(args, 'translation_max_seconds', 1200)))
        started = True
    if mode == 'marian':
        from .mt_translation import create_translator_from_env
        return create_translator_from_env(cache_dir=output / 'translation-cache', max_seconds=getattr(args, 'translation_max_seconds', 1200), ensure_fallback_ready=ensure_fallback_ready)
    if mode != 'ollama':
        raise ValueError('unknown_local_translation_provider')
    ensure_fallback_ready()
    defaults = TranslationConfig()
    return LocalTranslator(TranslationConfig(
        endpoint=os.environ.get('WINTIPS_EDITORIAL_MODEL_ENDPOINT', defaults.endpoint),
        model=os.environ.get('WINTIPS_EDITORIAL_MODEL', defaults.model),
        fallback_model=os.environ.get('WINTIPS_EDITORIAL_FALLBACK_MODEL', defaults.fallback_model),
        max_seconds=getattr(args, 'translation_max_seconds', 1200),
    ), cache_dir=output / 'translation-cache')


def safe_reason(error):
    code = getattr(error, 'code', None)
    return code if isinstance(code, str) and re.fullmatch(r'[A-Za-z0-9_]{1,100}', code) else type(error).__name__


def translation_failure_audit(error, translator, payload, first_record=0, first_attempt=0):
    """Retain content/guard evidence; never serialize exception/provider messages.

    Audit artifacts belong to the private worker state, not the API payload.
    Bounds prevent a malformed external response from making reports unbounded.
    """
    def safe(value, depth=0):
        if depth > 12: return {'auditLimit': 'depth'}
        if isinstance(value, str): return value if len(value) <= 30_000 else value[:30_000] + '[audit truncated]'
        if value is None or type(value) in (bool, int): return value
        if type(value) is float: return value if value == value and abs(value) != float('inf') else None
        if isinstance(value, list): return [safe(row, depth + 1) for row in value[:500]]
        if isinstance(value, dict):
            return {str(key): safe(row, depth + 1) for key, row in list(value.items())[:500]
                if isinstance(key, str) and not re.search(r'api.?key|authorization|bearer|secret|password|credential|^token$', key, re.I)}
        return type(value).__name__
    details = safe(getattr(error, 'audit', {}))
    return {'status': 'rejected', 'reason': safe_reason(error),
        'source': payload.get('source'), 'editionDate': payload.get('editionDate'),
        'payloadSha256': hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True,
            separators=(',', ':'), allow_nan=False).encode('utf-8')).hexdigest(),
        'provider': getattr(translator, 'provider', 'local'),
        'details': details, 'records': safe(getattr(translator, 'records', [])[first_record:]),
        'cloudAttempts': safe(getattr(translator, 'attempts', [])[first_attempt:]),
        'publicationAllowed': False}


def run(args, *, fetcher=None, now=None, api_client=None, translator=None, clock=None, api_validator=None):
    collection_started = time.monotonic()
    instant = now or datetime.now(timezone.utc)
    edition = args.edition or edition_day(instant).isoformat()
    if date.fromisoformat(edition).isoformat() != edition or args.minimum_lead_minutes < 30:
        raise ValueError("canonical_edition_and_minimum_30_minutes_required")
    if args.publish and edition != edition_day(instant).isoformat():
        raise ValueError("publication_requires_current_source_edition")
    # The new native coupon has its own bounded timer. Existing RDJ jobs must
    # neither collect it twice nor spend their source/translation budget on it.
    selected = [key for key in SOURCES if key != 'wintips_daily_vip'] if not args.source else list(dict.fromkeys(args.source))
    report_scope = 'vip' if args.source and set(args.source) == {'wintips_daily_vip'} else 'free'
    if any(source not in SOURCES for source in selected):
        raise ValueError("unknown_source")
    # Free IDs must be known before VIP collection; the basic Duo owns its
    # composition before Goals, even when CLI/config sources arrive reversed.
    order = {key: index for index, key in enumerate(SOURCES)}
    selected.sort(key=lambda key: (0 if key == 'rdj_petit_journal' else 1 if key == 'rdj_football_duo' else 3 if key == 'rdj_football_goals' else 4 if key == 'wintips_daily_vip' else 2, order[key]))
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    fetched = fetcher or PublicFetcher(output / "http-cache", max_requests=args.max_requests,
                                      max_seconds=args.max_seconds, ttl=args.cache_ttl_seconds)
    client = api_client
    configured = None
    if args.api_base:
        client = client or ApiClient(args.api_base, os.environ.get("WINTIPS_EDITORIAL_WORKER_TOKEN", ""))
        configured = client.request("/api/internal/editorial/config")
        if configured.get("date") != edition:
            raise ValueError("worker_config_date_conflict")
        active = {row["key"] for row in configured.get("sources", [])
                  if row.get("key") in SOURCES and row.get("categoryIds")}
        selected = [key for key in selected if key in active]
    if args.publish and (client is None or configured is None or configured.get("importEnabled") is not True):
        raise ValueError("explicit_api_configuration_and_enabled_import_required")
    bilingual = args.publish or getattr(args, 'translate', False)
    report = {"editionDate": edition, "editionTimezone": EDITION_TIMEZONE, "mode": "publish" if args.publish else "dry_run", "notificationsSent": False,
              'bilingualRequired': bilingual, 'notificationsAccepted': 0,
              "startedAtUtc": instant.isoformat(), "sources": [], "published": False}
    report.update(reportScope=report_scope, selectedSources=list(selected))
    seen_free = set()
    prior = output / "editions" / edition / "rdj_petit_journal.json"
    if prior.is_file():
        try:
            saved = json.loads(prior.read_text("utf-8"))
            seen_free.update(row["sourceId"] for row in saved.get("items", [])
                             if row.get("editionDate") == edition and row.get("source") == "rdj_petit_journal")
        except (ValueError, KeyError, TypeError):
            pass
    with single_run(output), ExitStack() as resources:
        collected = []
        selection_audits = {}
        seen_duo_tickets = set()
        pinned_duo, seen_goal_tickets, ticket_state_error = None, set(), None
        if configured is not None and any(source in {'rdj_football_duo', 'rdj_football_goals'} for source in selected):
            try:
                pinned_duo, seen_goal_tickets = ticket_reservations(configured, edition)
                if pinned_duo:
                    seen_duo_tickets.add(pinned_duo['fingerprint'])
            except (ValueError, KeyError, TypeError) as exc:
                ticket_state_error = safe_reason(exc)
        # Finish the bounded public HTTP collection BEFORE model inference.
        # Translation time must not consume the fetcher's four-minute budget.
        for source in selected:
            try:
                if source == 'wintips_daily_vip' and configured is not None:
                    mappings = [n for n in configured.get('sources', []) if n.get('key') == source]
                    state = mappings[0].get('dailyVipState') if len(mappings) == 1 else None
                    if (not isinstance(state, dict) or state.get('state') not in {'new', 'frozen'}
                            or state.get('state') == 'frozen' and state.get('sourceId') != 'daily-vip-' + edition
                            or state.get('state') == 'new' and state.get('sourceId') not in {None, 'daily-vip-' + edition}):
                        raise ValueError('daily_vip_authoritative_state_unavailable')
                    if state['state'] == 'frozen':
                        report['sources'].append({'source': source, 'status': 'published_snapshot_preserved', 'itemCount': 0,
                            'issues': [], 'imported': False, 'publishedSnapshot': {'verified': True, 'sourceId': state['sourceId']}})
                        continue
                snapshot = (published_petit_snapshot(configured, edition, instant) if source == 'rdj_petit_journal'
                    else published_quinte_snapshot(configured, edition, instant) if source == 'rdj_turf_quinte' else None)
                if snapshot is not None:
                    if source == 'rdj_petit_journal':
                        seen_free.update(snapshot['sourceIds'])
                    report['sources'].append({'source': source, 'status': 'published_snapshot_preserved', 'itemCount': 0,
                        'issues': [], 'imported': False, 'publishedSnapshot': snapshot})
                    continue
                closed = (None if source == 'rdj_turf_quinte' else
                    published_source_window(source, configured, edition, fetched, instant, args.minimum_lead_minutes))
                if closed is not None:
                    if source == 'rdj_petit_journal':
                        seen_free.update(closed['sourceIds'])
                    report['sources'].append({'source': source, 'status': 'outside_publication_window', 'itemCount': 0,
                        'issues': [], 'imported': False, 'publishedSourceWindow': closed})
                    continue
                extra = {}
                if source == 'wintips_daily_vip':
                    if not free_journal_collected(output, edition) and instant < free_journal_deadline(edition):
                        # A normal wait, not a failure: no request is made.
                        report['sources'].append({'source': source, 'status': 'awaiting_free_journal', 'itemCount': 0,
                            'issues': [], 'imported': False, 'awaitingUntilUtc': utc_text(free_journal_deadline(edition))})
                        continue
                    extra = {'exclude_fixtures': free_journal_fixtures(output, edition)}
                if source in {'rdj_football_duo', 'rdj_football_goals'}:
                    if ticket_state_error:
                        raise ValueError(ticket_state_error)
                    extra = {'exclude_ticket_fingerprints': seen_duo_tickets if source == 'rdj_football_goals' else seen_goal_tickets}
                    if source == 'rdj_football_duo' and pinned_duo:
                        extra['pinned_ticket'] = pinned_duo
                source_clock = instant + timedelta(seconds=time.monotonic() - collection_started) if source == 'wintips_daily_vip' else instant
                result = collect(source, edition, fetched, now=source_clock, lead=args.minimum_lead_minutes, exclude_ids=seen_free, **extra)
                payload = {"source": source, "editionDate": edition, "items": result["items"]}
                for item in payload["items"]:
                    validation_clock = instant + timedelta(seconds=time.monotonic() - collection_started) if source == 'wintips_daily_vip' else instant
                    validate_item(item, source, edition, validation_clock, args.minimum_lead_minutes)
                if source == 'rdj_petit_journal':
                    seen_free.update(item['sourceId'] for item in result['items'])
                if source == 'rdj_football_duo':
                    seen_duo_tickets.update(ticket_fingerprint(item) for item in result['items'])
                file = output / 'editions' / edition / (source + ('.fr.json' if bilingual else '.json'))
                write_json(file, payload)
                row = {'source': source, 'status': result['status'], 'itemCount': len(result['items']),
                    'issues': list(result['issues']), 'payloadFile': str(file), 'imported': False}
                if result.get('dailyVipAudit') is not None:
                    row['dailyVipAudit'] = result['dailyVipAudit']
                degradation = vip_collection_degradation(row)
                if degradation:
                    row['collectionHealth'] = degradation
                if result.get('sourceSelectionAudit') is not None:
                    from .azure_translation import _write_private
                    selection_file = output / 'selection-audits' / edition / (source + '.json')
                    _write_private(selection_file, result['sourceSelectionAudit'])
                    row['sourceSelectionAuditFile'] = str(selection_file)
                    row['sourceSelectionAuditSha256'] = hashlib.sha256(selection_file.read_bytes()).hexdigest()
                    selection_audits[source] = result['sourceSelectionAudit']
                if result.get('sourceCanonicalizationAudits'):
                    from .azure_translation import _write_private
                    audit_file = output / 'normalization-audits' / edition / (source + '.json')
                    _write_private(audit_file, {'source': source, 'editionDate': edition,
                        'audits': result['sourceCanonicalizationAudits']})
                    row['sourceNormalizationAuditFile'] = str(audit_file)
                    row['sourceNormalizationAuditSha256'] = hashlib.sha256(audit_file.read_bytes()).hexdigest()
                if result['status'] == 'source_incomplete':
                    report['blocked'] = True
                collected.append((source, payload, row))
            except Exception as exc:
                row = {'source': source, 'status': 'source_blocked', 'itemCount': 0, 'issues': [safe_reason(exc)], 'imported': False}
                report['blocked'] = True
            report['sources'].append(row)
        prepared = []
        # Public HTTP surveillance remains light. If generation cannot finish
        # safely before BigWin, defer the complete delivery phase without waiting
        # for, acquiring, or keeping any shared model lock.
        # Preserve the existing RDJ delivery-window guard even for an empty
        # source run (including its notification drain). Native-only runs have
        # no shared model or translation dependency.
        legacy_delivery_window = not (args.source and set(args.source) == {'wintips_daily_vip'})
        # Native text already used BigWin's bounded translator during collection;
        # it must not wait for the retired shared-model admission window.
        needs_legacy_translation = not collected or any(source != 'wintips_daily_vip'
            and any(item.get('kind') != 'article' for item in payload['items'])
            for source, payload, _ in collected)
        if (bilingual and legacy_delivery_window and needs_legacy_translation and os.environ.get('WINTIPS_EDITORIAL_MANAGE_MODEL') == 'true' and
                os.environ.get('WINTIPS_EDITORIAL_TRANSLATOR', 'ollama') not in {'azure', 'gemini'}):
            from .model_runtime import RuntimeDeferred, require_admission
            try:
                require_admission(clock() if clock else datetime.now(timezone.utc), getattr(args, 'translation_max_seconds', 1200))
            except RuntimeDeferred as exc:
                report['deferred'] = {'reason': exc.code, **exc.window}
                report['blocked'] = True
        for source, payload, row in collected:
            if not payload['items']:
                continue
            if report.get('deferred') and source != 'wintips_daily_vip':
                row['status'] = 'deferred_shared_window'
                row['issues'].append(report['deferred']['reason'])
                continue
            first_record = len(getattr(translator, 'records', []))
            first_attempt = len(getattr(translator, 'attempts', []))
            try:
                if source == 'wintips_daily_vip':
                    # All labels are deterministic FR/EN. This coupon contains
                    # no prose and must never start or call a language model.
                    final_file = output / 'editions' / edition / (source + '.json')
                    write_json(final_file, payload)
                    row.update(payloadFile=str(final_file), bilingual=True, translationPolicy='native-labels-no-prose-v1')
                elif all(item.get('kind') == 'article' for item in payload['items']):
                    final_file = output / 'editions' / edition / (source + '.json')
                    write_json(final_file, payload)
                    row.update(payloadFile=str(final_file), bilingual=True,
                        translationPolicy='shared-bigwin-editorial-text-v1')
                elif bilingual:
                    from .translation import translate_batch, require_bilingual, SourceFallbackTranslator
                    if translator is None:
                        try:
                            translator = make_translator(args, output, resources)
                        except Exception as exc:
                            translator = SourceFallbackTranslator(exc)
                    payload, audit = translate_batch(payload, translator, best_effort=True)
                    require_bilingual(payload)
                    final_file = output / 'editions' / edition / (source + '.json')
                    write_json(final_file, payload)
                    write_json(output / 'translation-audits' / edition / (source + '.json'), audit)
                    row['payloadFile'] = str(final_file)
                    row['bilingual'] = True
                    row['translationPolicy'] = 'advisory-v1'
                    row['translationSourceFallbacks'] = audit['sourceFallbacks']
                prepared.append((source, payload, row))
            except Exception as exc:
                if os.environ.get('WINTIPS_EDITORIAL_TRANSLATOR', 'ollama') not in {'azure', 'gemini'}:
                    from .model_runtime import RuntimeDeferred
                    if isinstance(exc, RuntimeDeferred):
                        report['deferred'] = {'reason': exc.code, **exc.window}
                row['status'] = 'translation_blocked' if bilingual else 'source_blocked'
                row['issues'].append(safe_reason(exc))
                if bilingual:
                    failure_file = output / 'translation-audits' / edition / (source + '.failed.json')
                    try:
                        from .azure_translation import _write_private
                        _write_private(failure_file, translation_failure_audit(exc, translator, payload,
                            first_record, first_attempt))
                        row['translationFailureAuditFile'] = str(failure_file)
                    except Exception as audit_error:
                        row['translationFailureAuditError'] = safe_reason(audit_error)
                report['blocked'] = True
        # Essential FR/EN batches get first use of the shared request/character
        # quota. Optional hooks never compete with later-source translations.
        if bilingual:
            for source, payload, row in prepared:
                if source == 'wintips_daily_vip':
                    continue
                if not editorial_copy_allowed(configured, source, edition):
                    continue
                try:
                    copy = build_editorial_copy(payload, translator)
                    if copy is not None:
                        payload['editorialCopy'] = copy
                        write_json(Path(row['payloadFile']), payload)
                        row['editorialCopyMethod'] = copy['method']
                except Exception:
                    payload.pop('editorialCopy', None)
                    row['editorialCopyMethod'] = 'unavailable'
        # Card descriptions are separate cosmetics, including when the original
        # editorial copy/notification snapshot is already frozen. One call per
        # coupon, never a concatenation or generation loop over its matches.
        if bilingual:
            for source, payload, row in prepared:
                if source == 'wintips_daily_vip':
                    continue
                if not coupon_teaser_allowed(configured, source, edition):
                    continue
                try:
                    teaser = build_coupon_teaser(payload, translator)
                    if teaser is not None:
                        payload['couponTeaser'] = teaser
                        write_json(Path(row['payloadFile']), payload)
                        row['couponTeaserStatus'] = 'ready'
                    else:
                        row['couponTeaserStatus'] = 'unavailable'
                except Exception:
                    payload.pop('couponTeaser', None)
                    row['couponTeaserStatus'] = 'unavailable'
        # Do not keep model RAM/shared locks during database writes or FCM waits.
        try:
            resources.close()
        except Exception as exc:
            report['runtimeCleanupError'] = safe_reason(exc)
            report['blocked'] = True
        delivery_allowed = not report.get('deferred') and not report.get('runtimeCleanupError')
        if args.publish and not report.get('runtimeCleanupError'):
            for source, payload, row in prepared:
                if not delivery_allowed and source != 'wintips_daily_vip':
                    continue
                try:
                    check_clock = clock() if clock else datetime.now(timezone.utc)
                    if edition_day(check_clock).isoformat() != edition:
                        raise ValueError('edition_changed_during_collection')
                    if (source == 'rdj_petit_journal' and source in selection_audits
                            and os.environ.get('RDJ_PETIT_PUBLICATION_POLICY') == PETIT_UPCOMING_POLICY):
                        # A BO/manual publication may have appeared while the
                        # worker was translating. Never re-import its snapshot.
                        current = client.request('/api/internal/editorial/config')
                        snapshot = published_petit_snapshot(current, edition, check_clock)
                        if snapshot is not None:
                            row['status'] = 'published_snapshot_preserved'
                            row['publishedSnapshot'] = snapshot
                            continue
                    if source in selection_audits:
                        # Translation can outlive one card's publication window.
                        # Reconsider only the explicitly authorized subset; all
                        # identity/schema checks still run on the retained items.
                        cutoff = check_clock + timedelta(minutes=args.minimum_lead_minutes)
                        retained = [item for item in payload['items'] if iso(item['startsAtUtc']) > cutoff]
                        if len(retained) != len(payload['items']):
                            audit = selection_audits[source]
                            audit['deliverySelection'] = {'checkedAtUtc': utc_text(check_clock),
                                'includedSourceIds': [item['sourceId'] for item in retained],
                                'excluded': [{'sourceId': item['sourceId'], 'startsAtUtc': item['startsAtUtc'],
                                    'reason': 'minimum_publication_lead_not_met_after_translation'}
                                    for item in payload['items'] if item not in retained]}
                            from .azure_translation import _write_private
                            selection_file = Path(row['sourceSelectionAuditFile'])
                            _write_private(selection_file, audit)
                            row['sourceSelectionAuditSha256'] = hashlib.sha256(selection_file.read_bytes()).hexdigest()
                            payload['items'] = retained
                            # Optional copy generated for the former full set is
                            # no longer a truthful description of this subset.
                            payload.pop('editorialCopy', None)
                            payload.pop('couponTeaser', None)
                            row['itemCount'] = len(retained)
                            write_json(Path(row['payloadFile']), payload)
                        if not retained:
                            row['status'] = 'outside_publication_window'
                            continue
                    for item in payload['items']:
                        validate_item(item, source, edition, check_clock, args.minimum_lead_minutes)
                    from .api_preflight import validate_api_payload
                    row['apiPreflight'] = (api_validator or validate_api_payload)(payload, check_clock)
                    if row['apiPreflight'].get('passed') is not True:
                        raise ValueError('api_validator_rejected')
                    outcome = client.request('/api/internal/editorial/import', payload)
                    if (source == 'rdj_petit_journal' and outcome.get('ignored') is True
                            and outcome.get('reason') == 'published_petit_journal_edition_preserved'):
                        # The transactional API guard may win a final race after
                        # our last GET. Classify preservation only after a new
                        # authenticated, hash-validated inventory proves it.
                        current = client.request('/api/internal/editorial/config')
                        snapshot = published_petit_snapshot(current, edition, check_clock, required=True)
                        if snapshot is None:
                            raise ValueError('petit_preserved_publication_not_proven')
                        row['status'] = 'published_snapshot_preserved'
                        row['publishedSnapshot'] = snapshot
                        row['apiResult'] = outcome
                        continue
                    row['imported'] = not bool(outcome.get('ignored', False))
                    row['apiResult'] = outcome
                    report['published'] = report['published'] or not outcome.get('ignored', False)
                    report['notificationsAccepted'] += int(outcome.get('notificationsSent', 0))
                except Exception as exc:
                    row['status'] = 'import_blocked'
                    row['issues'].append(safe_reason(exc))
                    if hasattr(exc, 'audit'):
                        row['apiPreflight'] = exc.audit
                    if isinstance(exc, ApiHttpError):
                        row['apiHttpError'] = exc.http_diagnostic
                    report['blocked'] = True
        # Resume pending delivery even on a day/run with no new source item.
        # A preview never calls this POST route or any provider.
        if (args.publish and delivery_allowed
                and configured.get('notificationsEnabled') is True):
            try:
                # The native timer also retries a frozen coupon's delivery,
                # without processing RDJ groups outside their model window.
                drain = {'dryRun': False}
                if not legacy_delivery_window:
                    drain['source'] = 'wintips_daily_vip'
                outcome = client.request('/api/internal/editorial/notifications/drain', drain)
                report['notificationDrain'] = outcome
                report['notificationsAccepted'] += int(outcome.get('sent', 0))
            except Exception as exc:
                report['notificationDrain'] = {'pending': True, 'reason': safe_reason(exc)}
                if isinstance(exc, ApiHttpError):
                    report['notificationDrain']['apiHttpError'] = exc.http_diagnostic
                report['blocked'] = True
        report['notificationsSent'] = report['notificationsAccepted'] > 0
        report["publicRequests"] = getattr(fetched, "requests", None)
        report["sourceEvidence"] = getattr(fetched, "records", [])
        report["completedAtUtc"] = datetime.now(timezone.utc).isoformat()
        report.update(run_summary(report))
        write_json(output / ('last-run-' + report_scope + '.json'), report)
        if report_scope == 'free':
            # VIP's separate five-minute timer must never hide a Free failure.
            write_json(output / "last-run.json", report)
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--edition", help="YYYY-MM-DD; RDJ calendar day in Europe/Paris")
    parser.add_argument("--source", action="append", choices=list(SOURCES))
    parser.add_argument("--output", default="./var/editorial-worker")
    parser.add_argument("--api-base", default=os.environ.get("WINTIPS_EDITORIAL_API_BASE"))
    parser.add_argument('--translate', action='store_true', help='Generate and validate real English during a non-publishing preview')
    parser.add_argument('--translation-max-seconds', type=int, default=1200)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Default; no POST and no notifications")
    mode.add_argument("--publish", action="store_true", help="Explicit bilingual import; API notification policy applies")
    parser.add_argument("--minimum-lead-minutes", type=int, default=30)
    parser.add_argument("--max-requests", type=int, default=80)
    parser.add_argument("--max-seconds", type=int, default=240)
    parser.add_argument("--cache-ttl-seconds", type=int, default=600)
    args = parser.parse_args(argv)
    if not 1 <= args.max_requests <= 80 or not 10 <= args.max_seconds <= 600 or not 0 <= args.cache_ttl_seconds <= 3600 or not 30 <= args.translation_max_seconds <= 1800:
        parser.error("Request/time/cache budgets out of bounds")
    try:
        report = run(args)
        print(json.dumps({k: report[k] for k in ("editionDate", "mode", "status", "blocked", "published",
            "publishedSources", "failedSources", "notificationsSent", "publicRequests")}, ensure_ascii=True))
        for row in report["sources"]:
            print(json.dumps({k: row[k] for k in ("source", "status", "itemCount", "imported")}, ensure_ascii=True))
        if report.get('deferred'):
            print(json.dumps({'status': 'deferred', **report['deferred']}, ensure_ascii=True))
        return 2 if report.get('blocked') else 0
    except Exception as exc:
        # Credentials and server response bodies are deliberately omitted.
        diagnostic = {'apiHttpError': exc.http_diagnostic} if isinstance(exc, ApiHttpError) else {}
        print(json.dumps({"status": "blocked", "errorType": type(exc).__name__,
                          "reason": str(exc)[:150], "notificationsSent": False, **diagnostic}, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
