#!/bin/sh
# Make apt drop a connection that has stalled and try again.
#
# `playwright install --with-deps` downloads up to two hundred packages from
# the runner's Ubuntu mirror. That takes under a minute, until the mirror is
# slow: on 2026-12-22 single packages stalled for up to 142 seconds, one job
# spent ten minutes on the step and `coverage` was cancelled at its limit
# without having run a test.
set -eu
sudo tee /etc/apt/apt.conf.d/80-steady >/dev/null <<'CONF'
Acquire::Retries "5";
Acquire::http::Timeout "10";
Acquire::https::Timeout "10";
CONF
