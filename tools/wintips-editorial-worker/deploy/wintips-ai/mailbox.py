#!/usr/bin/python3 -I
"""WinTips AI mailbox: the only program the wintips-ai SSH key can run.

Installed root-owned (0755) as /usr/local/lib/wintips-ai/mailbox and forced by
authorized_keys: restrict,command="/usr/local/lib/wintips-ai/mailbox" ssh-ed25519 ...

It runs as the unprivileged user wintips-ai. It never imports the worker, never
opens the network and never publishes anything: it only stores one delivery for
the root worker, which validates it against the owner's rules and SportyTrader
and records a verdict that `status` reads back.

  menu YYYY-MM-DD      print the day's menu written by the root worker
                       (fixtures and odds proven on SportyTrader), or {"state": "none"}
  status YYYY-MM-DD    print the verdict of that edition, or {"state": "none"}
  submit YYYY-MM-DD    read one JSON delivery (at most 64 KiB) from stdin
"""
import json
import os
import re
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

ROOT = '/var/lib/wintips-ai'
INBOX = ROOT + '/inbox'        # wintips-ai:wintips-ai 0700, read by the root worker
VERDICTS = ROOT + '/verdicts'  # root:wintips-ai 2750, files 0640, written by the root worker
MAX_BYTES = 64 * 1024
MAX_MENU_BYTES = 512 * 1024
MAX_SUBMISSIONS = 30           # per edition
CUTOFF_UTC_HOUR = 12           # the 13:00 Cameroon fallback: nothing is accepted after it
COMMAND = re.compile(r'(menu|status|submit) (\d{4}-\d{2}-\d{2})')


def reply(payload, code=0):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')
    sys.stdout.flush()
    sys.exit(code)


def edition_today(now):
    """The WinTips edition is the Paris calendar day."""
    return now.astimezone(ZoneInfo('Europe/Paris')).date().isoformat()


def read_json(name, limit, kind):
    try:
        fd = os.open(os.path.join(VERDICTS, name), os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return {'state': 'none'}
    with os.fdopen(fd, 'rb') as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        return {'state': 'unknown', 'reason': kind + '_too_large'}
    try:
        value = json.loads(data.decode('utf-8'))
    except ValueError:
        return {'state': 'unknown', 'reason': kind + '_unreadable'}
    return value if isinstance(value, dict) else {'state': 'unknown', 'reason': kind + '_unreadable'}


def read_verdict(edition):
    return read_json(edition + '.json', MAX_BYTES, 'verdict')


def submit(edition, now):
    if now.hour >= CUTOFF_UTC_HOUR:
        reply({'state': 'refused', 'reason': 'past_cutoff'}, 3)
    if read_verdict(edition).get('state') in ('published', 'fallback', 'closed'):
        reply({'state': 'refused', 'reason': 'edition_closed'}, 3)
    data = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        reply({'state': 'refused', 'reason': 'too_large'}, 3)
    try:
        delivery = json.loads(data.decode('utf-8'))
    except ValueError:
        reply({'state': 'refused', 'reason': 'invalid_json'}, 3)
    if not isinstance(delivery, dict) or delivery.get('edition') != edition:
        reply({'state': 'refused', 'reason': 'edition_mismatch'}, 3)
    if sum(1 for name in os.listdir(INBOX) if name.startswith(edition + '-')) >= MAX_SUBMISSIONS:
        reply({'state': 'refused', 'reason': 'too_many_submissions'}, 3)
    name = '%s-%s-%d.json' % (edition, now.strftime('%H%M%S'), os.getpid())
    temporary = os.path.join(INBOX, '.' + name)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(json.dumps(delivery, ensure_ascii=False).encode('utf-8'))
        handle.flush()
        os.fsync(handle.fileno())
    os.rename(temporary, os.path.join(INBOX, name))
    reply({'state': 'received', 'submission': name})


def main():
    match = COMMAND.fullmatch(os.environ.get('SSH_ORIGINAL_COMMAND', '').strip())
    if not match:
        reply({'state': 'refused', 'reason': 'unknown_command'}, 2)
    verb, edition = match.groups()
    now = datetime.now(timezone.utc)
    if edition != edition_today(now):
        reply({'state': 'refused', 'reason': 'edition_not_today', 'today': edition_today(now)}, 3)
    if verb == 'status':
        reply(dict(read_verdict(edition), serverTimeUtc=now.strftime('%Y-%m-%dT%H:%M:%SZ')))
    if verb == 'menu':
        reply(read_json('menu-' + edition + '.json', MAX_MENU_BYTES, 'menu'))
    submit(edition, now)


if __name__ == '__main__':
    os.umask(0o077)
    main()
