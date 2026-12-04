#!/bin/sh
# Install or refresh the WinTips AI mailbox and its delivery check. Idempotent.
# Run as root from a deployed checkout (after verify-deployment.cjs):
#   sh tools/wintips-editorial-worker/deploy/wintips-ai/install.sh "ssh-ed25519 AAAA... wintips-ai-pc" shadow
#
# - Locked system user wintips-ai: its only SSH key is forced to run the mailbox
#   (mailbox.py). No shell, no forwarding, no pty, no cron, no password.
# - /var/lib/wintips-ai/{inbox,verdicts}: deliveries in, verdicts out.
# - wintips-ai-menu.{service,timer}: the day's SportyTrader fixtures and odds
#   for the PC (Claude itself never reads SportyTrader, which refuses AI assistants).
# - wintips-ai-verify.{service,path,timer}: root check against SportyTrader.
# - WINTIPS_EDITORIAL_AI_MODE=off|shadow|on in /etc/wintips-editorial-worker.env
#   (shadow: verdicts only, nothing is published).
# Touches nothing else: no existing unit, timer or worker setting changes.
set -eu
KEY=${1:-}
MODE=${2:-shadow}
case "$KEY" in
  'ssh-ed25519 '*) ;;
  *) echo 'usage: install.sh "ssh-ed25519 AAAA... comment" [off|shadow|on]' >&2; exit 2 ;;
esac
case "$MODE" in
  off|shadow|on) ;;
  *) echo 'mode must be off, shadow or on' >&2; exit 2 ;;
esac
HERE=$(cd "$(dirname "$0")" && pwd)
ENV_FILE=/etc/wintips-editorial-worker.env
test -f "$ENV_FILE" || { echo "$ENV_FILE is missing" >&2; exit 1; }

id wintips-ai >/dev/null 2>&1 || \
  useradd --system --user-group --home-dir /var/lib/wintips-ai/home --no-create-home --shell /bin/sh wintips-ai
passwd -l wintips-ai >/dev/null

install -d -m 0755 -o root -g root /var/lib/wintips-ai /var/lib/wintips-ai/home /var/lib/wintips-ai/home/.ssh /usr/local/lib/wintips-ai
install -d -m 0700 -o wintips-ai -g wintips-ai /var/lib/wintips-ai/inbox
# setgid: every verdict file gets the wintips-ai group, so the mailbox can read it (0640).
install -d -m 2750 -o root -g wintips-ai /var/lib/wintips-ai/verdicts
chmod 2750 /var/lib/wintips-ai/verdicts
install -m 0755 -o root -g root "$HERE/mailbox.py" /usr/local/lib/wintips-ai/mailbox

umask 022
printf 'restrict,command="/usr/local/lib/wintips-ai/mailbox" %s\n' "$KEY" > /var/lib/wintips-ai/home/.ssh/authorized_keys.new
chown root:root /var/lib/wintips-ai/home/.ssh/authorized_keys.new
chmod 0644 /var/lib/wintips-ai/home/.ssh/authorized_keys.new
mv -f /var/lib/wintips-ai/home/.ssh/authorized_keys.new /var/lib/wintips-ai/home/.ssh/authorized_keys
grep -qx wintips-ai /etc/cron.deny 2>/dev/null || echo wintips-ai >> /etc/cron.deny

if grep -q '^WINTIPS_EDITORIAL_AI_MODE=' "$ENV_FILE"; then
  sed -i "s/^WINTIPS_EDITORIAL_AI_MODE=.*/WINTIPS_EDITORIAL_AI_MODE=$MODE/" "$ENV_FILE"
else
  printf '\nWINTIPS_EDITORIAL_AI_MODE=%s\n' "$MODE" >> "$ENV_FILE"
fi

UNITS='wintips-ai-menu.service wintips-ai-menu.timer wintips-ai-verify.service wintips-ai-verify.path wintips-ai-verify.timer'
for unit in $UNITS; do
  install -m 0644 -o root -g root "$HERE/$unit" "/etc/systemd/system/$unit"
done
systemd-analyze verify $(for unit in $UNITS; do printf '/etc/systemd/system/%s ' "$unit"; done)
systemctl daemon-reload
systemctl enable --now wintips-ai-menu.timer wintips-ai-verify.path wintips-ai-verify.timer >/dev/null 2>&1
echo "wintips-ai mailbox installed; AI mode: $MODE"
