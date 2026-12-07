"""Exact participant identity for the daily VIP source adapter.

Typographic normalization and the explicit, sport-scoped catalogue below are
allowed. Inside a proven football fixture, exact club decorators may also be
omitted. Cross-page identities retain those decorators and all women's, youth
and reserve markers.
An author's conclusion may omit a women's marker only inside a fixture whose
participants have already been established by the source's event hero.

``resolve_participant`` takes a participant name, not a whole recommendation:
the recommendation parser owns phrases/articles such as ``victoire du``.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import re
import unicodedata


def _key(value):
    if not isinstance(value, str):
        return ''
    folded = ''.join(char for char in unicodedata.normalize('NFKD', value.casefold())
                     if not unicodedata.combining(char))
    return ' '.join(re.sub(r'[^\w]+', ' ', folded, flags=re.UNICODE).replace('_', ' ').split())


# Stable current franchises, checked against https://www.nba.com/teams on
# 2026-11-25. Names and conventional nicknames are complete aliases, never a
# substring or a city-only match. French city names used by the source are
# explicit; historical franchises are not inferred from their successor.
_NBA_ALIASES = (
    ('Atlanta Hawks', 'Hawks'),
    ('Boston Celtics', 'Celtics'),
    ('Brooklyn Nets', 'Nets'),
    ('Charlotte Hornets', 'Hornets'),
    ('Chicago Bulls', 'Bulls'),
    ('Cleveland Cavaliers', 'Cavaliers', 'Cavs'),
    ('Dallas Mavericks', 'Mavericks', 'Mavs'),
    ('Denver Nuggets', 'Nuggets'),
    ('Detroit Pistons', 'Pistons'),
    ('Golden State Warriors', 'Warriors'),
    ('Houston Rockets', 'Rockets'),
    ('Indiana Pacers', 'Pacers'),
    ('LA Clippers', 'Los Angeles Clippers', 'Clippers'),
    ('LA Lakers', 'Los Angeles Lakers', 'Lakers'),
    ('Memphis Grizzlies', 'Grizzlies'),
    ('Miami Heat', 'Heat'),
    ('Milwaukee Bucks', 'Bucks'),
    ('Minnesota Timberwolves', 'Timberwolves', 'Wolves'),
    ('New Orleans Pelicans', 'Nouvelle-Orléans Pelicans',
     'La Nouvelle-Orléans Pelicans', 'Pelicans'),
    ('New York Knicks', 'Knicks'),
    ('Oklahoma City Thunder', 'Thunder'),
    ('Orlando Magic', 'Magic'),
    ('Philadelphia 76ers', 'Philadelphie 76ers', 'Philadelphia Sixers',
     'Philadelphie Sixers', '76ers', 'Sixers'),
    ('Phoenix Suns', 'Suns'),
    ('Portland Trail Blazers', 'Trail Blazers', 'Blazers'),
    ('Sacramento Kings', 'Kings'),
    ('San Antonio Spurs', 'Spurs'),
    ('Toronto Raptors', 'Raptors'),
    ('Utah Jazz', 'Jazz'),
    ('Washington Wizards', 'Wizards'),
)

# Deliberately bounded aliases. An unknown historical club name, a city alone,
# and a different sport never acquire an inferred identity.
_ALIASES = {
    'basketball': _NBA_ALIASES + (
        ('Besiktas', 'Beşiktaş JK', 'BesiktasJK'),
        ('Anadolu Efes', 'Efes', 'Anadolu Efes Istanbul'),
        ('Barcelone', 'FC Barcelone', 'FC Barcelona', 'Barcelona'),
    ),
    'football': (
        ('Besiktas', 'Beşiktaş JK', 'BesiktasJK'),
        ('Real Madrid', 'Real Madrid CF'),
        ('Paris SG', 'Paris Saint-Germain', 'PSG'),
        ('Chelsea', 'Chelsea FC'),
        ('Botafogo', 'Botafogo RJ'),
        ('Barcelone', 'FC Barcelone'),
    ),
    'rugby': (('Grenoble Rugby', 'Grenoble'),),
}
_CATALOGUE = {
    sport: tuple(frozenset(_key(name) for name in names) for names in groups)
    for sport, groups in _ALIASES.items()
}
# These shorter editorial labels were observed on the proven women's fixtures.
# They do not create aliases for unmarked men's clubs or historical identities.
_WOMEN_CATALOGUE = {
    'football': tuple(frozenset(_key(name) for name in names) for names in (
        ('HB Koege', 'Koge'),
        ('Servette FC Chênois', 'Servette FC'),
    )),
}
_WOMEN_SUFFIX = re.compile(r'\s+(?:f|feminin(?:e)?s?|women(?: s)?|dames)$')
_FIXTURE_SEPARATOR = re.compile(r'[-\u2010-\u2015]|(?<!\w)(?:vs?\.?|contre)(?!\w)', re.I)
_CLUB_DECORATORS = frozenset({'fc', 'cf', 'fk', 'afc', 'sc', 'ac', 'vfb', 'club',
                              # Legal-form words authors drop or add (observed 2026-12-07:
                              # "Cagliari" / "Cagliari Calcio", "Rodez AF" / "Rodez Aveyron").
                              'calcio', 'af', 'as', 'aj', 'rc', 'us', 'ogc', 'ssc', 'ss', 'cd', 'ud', 'sd', 'sv'})
# Whole leading phrases of a French club's legal name ("Stade de Reims" /
# "Reims"). Omitted only as a complete phrase, never word by word.
_CLUB_PREFIXES = (('stade', 'de'), ('olympique', 'de'), ('racing', 'club', 'de'))


def _sport(value):
    if isinstance(value, Mapping):
        value = value.get('key')
    normalized = _key(value)
    return 'basketball' if normalized in {'basket', 'basketball', 'nba'} else normalized


def _base_aliases(name, sport, *, women=False):
    normalized = _key(name)
    if not normalized:
        return set()
    groups = _CATALOGUE.get(sport, ()) + (_WOMEN_CATALOGUE.get(sport, ()) if women else ())
    for group in groups:
        if normalized in group:
            return set(group)
    return {normalized}


def _women_base(name, sport):
    normalized = _key(name)
    if sport != 'football' or not normalized:
        return None
    match = _WOMEN_SUFFIX.search(normalized)
    return normalized[:match.start()] if match else None


def participant_aliases(name, sport):
    """Return normalized exact aliases, preserving participant class.

    An F/feminine/women suffix remains mandatory here. This function is suitable
    for comparing a prediction's hero with the separate odds page's hero.
    """
    sport = _sport(sport)
    base = _women_base(name, sport)
    if base:
        aliases = _base_aliases(base, sport, women=True)
        # Canonicalize equivalent explicit women's markers without equating the
        # resulting identity to the unmarked men's club.
        return {alias + ' f' for alias in aliases}
    return _base_aliases(name, sport)


def _names(teams):
    if isinstance(teams, Mapping):
        values = [teams.get('home'), teams.get('away')]
    elif isinstance(teams, Sequence) and not isinstance(teams, (str, bytes)) and len(teams) == 2:
        values = list(teams)
    else:
        return None
    names = [value.get('name') if isinstance(value, Mapping) else value for value in values]
    return names if all(isinstance(name, str) and _key(name) for name in names) else None


def same_participants(observed_teams, expected_teams, sport):
    """Compare both teams in source order, with no omitted class qualifiers."""
    observed, expected = _names(observed_teams), _names(expected_teams)
    if not observed or not expected:
        return False
    observed_aliases = [participant_aliases(name, sport) for name in observed]
    expected_aliases = [participant_aliases(name, sport) for name in expected]
    if observed_aliases[0] & observed_aliases[1] or expected_aliases[0] & expected_aliases[1]:
        return False
    return all(left & right for left, right in zip(observed_aliases, expected_aliases))


def _context_aliases(name, sport):
    aliases = participant_aliases(name, sport)
    base = _women_base(name, _sport(sport))
    if base:
        aliases |= _base_aliases(base, _sport(sport), women=True)
    return aliases


def _fixture_name_variants(aliases, sport):
    """Omit only complete edge decorators within an established football pair.

    Class qualifiers and every substantive word remain present. These variants
    are deliberately not returned by participant_aliases: a separate odds page
    must still prove its complete ordered participants.
    """
    if _sport(sport) != 'football':
        return aliases
    variants = set(aliases)
    for alias in aliases:
        words = alias.split()
        for prefix in _CLUB_PREFIXES:
            if len(words) > len(prefix) and tuple(words[:len(prefix)]) == prefix:
                words = words[len(prefix):]
                break
        while len(words) > 1 and words[0] in _CLUB_DECORATORS:
            words.pop(0)
        while len(words) > 1 and words[-1] in _CLUB_DECORATORS:
            words.pop()
        variants.add(' '.join(words))
    return variants


# Words that change who plays (youth, reserve, women). Never an extension.
_CLASS_WORDS = re.compile(r'^(?:u\d{2}|f|b|ii|iii|reserves?|espoirs?|women|feminin(?:e)?s?|dames|jeunes|youth)$')
# French editorial habit: a club followed by its city ("Juventus Turin",
# "Bayern Munich"). Bounded list; a generic first name never gains a city.
_CITY_SUFFIXES = tuple(tuple(_key(city).split()) for city in (
    'Turin', 'Munich', 'Amsterdam', 'Lisbonne', 'Milan', 'Rome', 'Bergame', 'Le Pirée', 'Eindhoven',
    'Rotterdam', 'Istanbul', 'Donetsk', 'Kiev', 'Moscou', 'Glasgow', 'Dortmund', 'Francfort', 'Leverkusen',
    'Brême', 'Berlin', 'Belgrade', 'Zagreb', 'Prague', 'Budapest', 'Athènes', 'Salonique', 'Bruxelles',
    'Liège', 'Berne', 'Bâle', 'Vienne', 'Tel-Aviv', 'Kaunas', 'Vitoria', 'Bologne', 'Villeurbanne',
    'Saint-Pétersbourg', 'Naples', 'Florence', 'Gênes', 'Séville', 'Londres',
    # Region carried by a club's legal name ("Rodez" / "Rodez Aveyron").
    'Aveyron'))
_GENERIC_BASES = frozenset({'real', 'inter', 'sporting', 'athletic', 'atletico', 'racing', 'olympique', 'union',
                            'dynamo', 'dinamo', 'red star', 'etoile rouge', 'stade', 'as', 'ac', 'fc', 'sc', 'club'})


def _editorial_variant(left, right):
    """A city appended to the whole name, or the final word completed
    ("Paris Basket" / "Paris Basketball"). Never a missing word, a descriptive
    word, an article or a class qualifier: those cases stay unresolved."""
    a, b = left.split(), right.split()
    if not a or not b or a == b:
        return False
    if len(a) == len(b):
        if a[:-1] != b[:-1]:
            return False
        short, long_ = sorted((a[-1], b[-1]), key=len)
        return len(short) >= 6 and long_.startswith(short) and not _CLASS_WORDS.match(long_)
    short, long_ = (a, b) if len(a) < len(b) else (b, a)
    base = ' '.join(short)
    return (long_[:len(short)] == short and tuple(long_[len(short):]) in _CITY_SUFFIXES
            and len(base) >= 4 and base not in _GENERIC_BASES)


# De-duplication only: leading articles and club decorators of any sport.
_LEADING_WORDS = frozenset({'la', 'le', 'les', 'l', 'al', 'el', 'the'})


def _loose_forms(name, sport):
    forms = set()
    for alias in _context_aliases(name, sport):
        words = alias.split()
        while len(words) > 1 and (words[0] in _CLUB_DECORATORS or words[0] in _LEADING_WORDS):
            words = words[1:]
        while len(words) > 1 and words[-1] in _CLUB_DECORATORS:
            words = words[:-1]
        forms.update({alias, ' '.join(words)})
    return forms


def _close_word(left, right):
    if left == right:
        return True
    short, long_ = sorted((left, right), key=len)
    common = next((i for i, (x, y) in enumerate(zip(left, right)) if x != y), len(short))
    return (len(short) >= 4 and long_.startswith(short)) or common >= 6


def _loosely_extends(left, right):
    a, b = left.split(), right.split()
    if not a or not b:
        return False
    short, long_ = (a, b) if len(a) <= len(b) else (b, a)
    if len(short[0]) < 3:
        return False
    extra = long_[len(short):]
    prefix = (all(x == y for x, y in zip(short[:-1], long_)) and _close_word(short[-1], long_[len(short) - 1])
              and not any(_CLASS_WORDS.match(word) for word in extra))
    suffix = (len(short) < len(long_) and long_[-len(short):] == short and len(short[-1]) >= 4
              and not any(_CLASS_WORDS.match(word) for word in long_[:-len(short)]))
    return prefix or suffix


def similar_participant(left, right, sport):
    """Deliberately tolerant: may two spellings name the same participant?

    Used only to keep one fixture or one participant out of two legs, and a
    free-journal fixture out of the VIP (Juventus / Juventus Turin, Efes /
    Anadolu Efes, Valence / Valencia). A false match only removes a candidate;
    it never decides which side a recommendation backs.
    """
    a, b = _loose_forms(left, sport), _loose_forms(right, sport)
    return bool(a & b) or any(_loosely_extends(x, y) for x in a for y in b)


def resolve_participant(text, teams, sport):
    """Resolve a whole name inside an already proven fixture, or return None.

    An author's omitted F is tolerated only for the source hero's women's team;
    if the resulting name could identify either participant, neither is chosen.
    Explicit U21, reserve, or other class differences are never removed.
    """
    names = _names(teams)
    value = _key(text)
    if not names or not value:
        return None
    # Canonicalize explicit women's suffixes on the proposed name as well.
    candidates = _fixture_name_variants(participant_aliases(text, sport), sport)
    sides = [_fixture_name_variants(_context_aliases(name, sport), sport) for name in names]
    matches = [side for side, variants in zip(('home', 'away'), sides) if candidates & variants]
    if len(matches) == 1:
        return matches[0]
    if matches:
        return None
    # Bounded editorial variants (an appended city, a completed final word),
    # still accepted only when exactly one participant matches.
    matches = [side for side, variants in zip(('home', 'away'), sides)
               if any(_editorial_variant(candidate, variant) for candidate in candidates for variant in variants)]
    return matches[0] if len(matches) == 1 else None


def same_fixture(left, right, sport):
    """Two publishers' descriptions of one fixture, both sides in order.

    Tolerant spelling (see similar_participant), but both participants must
    correspond in home/away order before prices or picks are reconciled.
    """
    left_names, right_names = _names(left), _names(right)
    if not left_names or not right_names:
        return False
    return all(similar_participant(x, y, sport) for x, y in zip(left_names, right_names))


def recommendation_fixture_matches(raw_fixture, teams, sport):
    """Verify the author's complete fixture label in source home/away order.

    Consider each explicit separator so hyphens inside names (Saint-Germain or
    Bosnie-Herzégovine) remain valid. Every complete side must resolve exactly;
    additional text, a different team, or reversed participants do not match.
    """
    if not isinstance(raw_fixture, str) or not _names(teams):
        return False
    matches = 0
    for separator in _FIXTURE_SEPARATOR.finditer(raw_fixture):
        home, away = raw_fixture[:separator.start()], raw_fixture[separator.end():]
        if (resolve_participant(home, teams, sport) == 'home'
                and resolve_participant(away, teams, sport) == 'away'):
            matches += 1
    return matches == 1


# Free text (a free-journal card without proven teams) names a participant
# only through these bounded rules; see participant_named.
# Words that never name a participant on their own ("FC", "United", "Real",
# "Club", "Saint"): decorators, articles, generic club words and sports.
_GENERIC_WORDS = (_CLUB_DECORATORS | _LEADING_WORDS | {word for base in _GENERIC_BASES for word in base.split()}
                  | {'united', 'city', 'town', 'county', 'saint', 'st', 'sankt', 'sport', 'sports', 'rugby', 'foot',
                     'football', 'basket', 'basketball', 'hockey', 'handball', 'volley', 'volleyball'})
# City names several clubs carry ("Real Madrid", "Atlético Madrid"): alone,
# they never name one participant. Bounded list, like _CITY_SUFFIXES.
_SHARED_CITIES = frozenset(_key(city) for city in (
    'Paris', 'Madrid', 'Milan', 'Rome', 'Turin', 'Gênes', 'Séville', 'Manchester', 'Londres', 'Sheffield',
    'Bristol', 'Nottingham', 'Glasgow', 'Édimbourg', 'Dundee', 'Lisbonne', 'Istanbul', 'Athènes', 'Salonique',
    'Belgrade', 'Prague', 'Vienne', 'Berlin', 'Munich', 'Moscou', 'Kiev', 'Bucarest', 'Sofia', 'Zagreb',
    'Budapest', 'Tel-Aviv', 'Bruxelles', 'Rotterdam', 'Buenos Aires', 'São Paulo', 'Rio de Janeiro',
    'Los Angeles', 'New York'))
# Free text only, basketball only: the city a current NBA franchise goes by in
# French and English picks and prose ("Victoire Toronto", "Denver mène à la
# mi-temps"). A city keeps the guards of a shorter form, so "Toronto Maple
# Leafs" or "Philadelphia Union" still name another club. Los Angeles and LA
# name two franchises and are never one of them.
_NBA_CITIES = {
    'Atlanta Hawks': ('Atlanta',), 'Boston Celtics': ('Boston',), 'Brooklyn Nets': ('Brooklyn',),
    'Charlotte Hornets': ('Charlotte',), 'Chicago Bulls': ('Chicago',), 'Cleveland Cavaliers': ('Cleveland',),
    'Dallas Mavericks': ('Dallas',), 'Denver Nuggets': ('Denver',), 'Detroit Pistons': ('Detroit',),
    'Golden State Warriors': ('Golden State',), 'Houston Rockets': ('Houston',), 'Indiana Pacers': ('Indiana',),
    'Memphis Grizzlies': ('Memphis',), 'Miami Heat': ('Miami',), 'Milwaukee Bucks': ('Milwaukee',),
    'Minnesota Timberwolves': ('Minnesota',),
    'New Orleans Pelicans': ('New Orleans', 'Nouvelle-Orléans', 'La Nouvelle-Orléans'),
    'New York Knicks': ('New York',), 'Oklahoma City Thunder': ('Oklahoma City', 'OKC'),
    'Orlando Magic': ('Orlando',), 'Philadelphia 76ers': ('Philadelphia', 'Philadelphie', 'Philly'),
    'Phoenix Suns': ('Phoenix',), 'Portland Trail Blazers': ('Portland',), 'Sacramento Kings': ('Sacramento',),
    'San Antonio Spurs': ('San Antonio',), 'Toronto Raptors': ('Toronto',), 'Utah Jazz': ('Utah',),
    'Washington Wizards': ('Washington',)}
# Names RDJ still prints for two current franchises.
_NBA_TEXT_NAMES = {'Charlotte Hornets': ('Charlotte Bobcats',),
                   'Portland Trail Blazers': ('Portland Trailblazers', 'Trailblazers')}
_TEXT_WORD = re.compile(r'[^\W_]+')
# What binds two written words into one name ("Real Madrid", "l'Inter",
# "Saint-Étienne"): one run of spaces, an apostrophe or a hyphen, never
# " - ", a comma or a full stop.
_NAME_BINDING = re.compile(r"[ \u00a0\u202f]+|['\u2019]|[-\u2010\u2011]")


def _generic(form):
    return all(word in _GENERIC_WORDS or _CLASS_WORDS.match(word) for word in form.split())


def _text_forms(name, sport):
    """The participant's complete names, and the shorter forms the tolerant
    rules above already accept for it.

    Complete: its aliases, a leading or trailing decorator written on the
    other side ("AC Milan" / "Milan AC"). Shorter: decorators or articles
    dropped ("Juventus FC" -> "Juventus"), leading words before a final word
    of four letters or more ("AS Roma" -> "Roma"), an appended city ("Lazio
    Rome" -> "Lazio") or trailing generic words ("Newcastle United" ->
    "Newcastle"); never generic words only, never a shared city alone.
    """
    complete = set(_context_aliases(name, sport))
    for alias in list(complete):
        words = alias.split()
        if len(words) > 1 and words[0] in _CLUB_DECORATORS:
            complete.add(' '.join(words[1:] + words[:1]))
        if len(words) > 1 and words[-1] in _CLUB_DECORATORS:
            complete.add(' '.join(words[-1:] + words[:-1]))
    shorter = set(_loose_forms(name, sport))
    for alias in _context_aliases(name, sport):
        words = alias.split()
        for cut in range(1, len(words)):
            head, tail = ' '.join(words[:cut]), ' '.join(words[cut:])
            if _loosely_extends(tail, alias):
                shorter.add(tail)
            if _editorial_variant(head, alias) or (_generic(tail) and _loosely_extends(head, alias)):
                shorter.add(head)
    shorter = {form for form in shorter - complete if not _generic(form) and form not in _SHARED_CITIES}
    if _sport(sport) == 'basketball':
        aliases = _context_aliases(name, sport)
        for names in _NBA_ALIASES:
            keys = {_key(value) for value in names + _NBA_TEXT_NAMES.get(names[0], ())}
            if aliases & keys:
                # New York is unique in the NBA, unlike in football.
                cities = {_key(city) for city in _NBA_CITIES.get(names[0], ())}
                complete |= keys - cities
                shorter |= cities - complete
    return complete, shorter


def _text_words(text):
    """(folded word, capitalised, bound to the previous word) for each word."""
    text = unicodedata.normalize('NFC', text)
    words, end = [], None
    for match in _TEXT_WORD.finditer(text):
        bound = end is not None and _NAME_BINDING.fullmatch(text[end:match.start()]) is not None
        for index, word in enumerate(_key(match.group()).split()):
            words.append((word, not match.group()[0].islower(), bound or index > 0))
        end = match.end()
    return words


def participant_named(text, name, sport):
    """Does free text (a free-journal card without proven teams) name this
    participant? Deliberately bounded: never looser than similar_participant.

    A mention is a form of _text_forms written as whole words, accents and
    case folded, its first word capitalised; a class qualifier written after
    it ("France U21" for France) is another participant. A shorter form, or
    a complete name made of generic words ("Inter"), must also stand as a
    name of its own: not after another club's generic word ("Real Madrid" for
    Atlético Madrid) and not before another capitalised word ("Paris SG" for
    Paris FC, "Inter Miami" for Inter), except a decorator or an appended
    city ("Juventus Turin" for Juventus FC).
    """
    if not isinstance(text, str) or not isinstance(name, str):
        return False
    words = _text_words(text)
    folded = [word for word, _, _ in words]
    complete, shorter = _text_forms(name, sport)
    own = {word for form in complete | shorter for word in form.split()}
    for form in complete | shorter:
        parts = form.split()
        bounded = form in shorter or _generic(form)
        for start in range(len(words) - len(parts) + 1):
            end = start + len(parts)
            if folded[start:end] != parts or not words[start][1]:
                continue
            after = folded[end] if end < len(words) and words[end][2] else None
            if after and after not in own and _CLASS_WORDS.match(after):
                continue
            if bounded and start and words[start][2] and folded[start - 1] in _GENERIC_WORDS - _LEADING_WORDS - own:
                continue
            if (bounded and after and words[end][1] and after not in own | _CLUB_DECORATORS
                    and not any(tuple(folded[end:end + len(city)]) == city for city in _CITY_SUFFIXES)):
                continue
            return True
    return False
