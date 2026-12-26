#!/bin/sh
# Install the browsers named, and the system packages they need, in CI.
#
# Playwright downloads up to two hundred packages from the runner's Ubuntu
# mirror. That takes under a minute, until the mirror is slow. On 2026-12-22
# single packages stalled for up to 142 seconds, so apt drops a connection that
# has stalled and tries again. On 2026-12-23 and 2026-12-26 nothing stalled, but
# the mirror sent some 35 kB a second and `browser-login` spent its twenty
# minutes on the packages. So the first mirror has three minutes, and then
# Ubuntu's own archive is asked.
set -eu
etc=${APT_ETC:-/etc/apt}

sudo tee "$etc/apt.conf.d/80-steady" >/dev/null <<'CONF'
Acquire::Retries "5";
Acquire::http::Timeout "10";
Acquire::https::Timeout "10";
CONF

# As root, so that the limit reaches apt: nobody else may stop it.
packages() {
  limit=$1
  shift
  sudo env "PATH=$PATH" timeout -k 10 "$limit" npx playwright install-deps "$@"
}

if ! packages "${FIRST_TRY:-180}" "$@"; then
  echo "The packages did not come from the first mirror; asking archive.ubuntu.com."
  echo "http://archive.ubuntu.com/ubuntu/" |
    sudo tee "$etc/apt-mirrors.txt" >/dev/null
  # Apt may have been stopped while it installed what it had.
  sudo dpkg --configure -a
  packages "${SECOND_TRY:-420}" "$@"
fi
npx playwright install "$@"
