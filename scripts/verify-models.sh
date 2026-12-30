#!/bin/sh
# Run every TLA+ verification in verification/: each area's check.sh, which
# compares every config's result with its expected row, more rows for the
# kernel's two checkers. Exit 0 only when all of them do.
#   npm run verify:models
# The routes take more than an hour, so CI runs their groups in jobs of their own
# (kernel-routes-models) and this with "--but-routes".
set -u
case ${1:-} in
  "" | --but-routes) ;;
  *)
    echo "verify-models.sh: only --but-routes can be left out, not \"$1\"" >&2
    exit 2
    ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
failed=""
run() {
  echo "== $*"
  if ! "$@"; then
    failed="$failed
  $*"
  fi
}
run sh verification/ceremony-steps/check.sh
run sh verification/commands/check.sh
run sh verification/connect-github/check.sh
run sh verification/github-handoff/check.sh
run sh verification/kernel/check.sh
run node --no-experimental-webstorage --import tsx \
  verification/kernel/bounds-and-moves.ts
run sh verification/persistence/check.sh
[ "${1:-}" = --but-routes ] || run sh verification/kernel-routes/check.sh
if [ -n "$failed" ]; then
  echo "failed:$failed"
  exit 1
fi
echo "every model verification passed${1:+, without those of the routes}"
