#!/bin/sh
# Check the model of the runs behind the kernel's GitHub routes
# (src/server/kernel/runs.ts and routes.ts) against what README.md in this
# folder records.  Run from anywhere:
#   verification/kernel-routes/check.sh [group]
# It runs the configs of the group with the pinned TLC (../tlc.sh), JOBS at a
# time (default 2), and compares each result with the expected one below.  The
# groups are sessions, trades, host, stranded, closed and breaks, and "tests":
# conformance.test.ts has requests meet at the real routes and compares every
# end with the model's, broken.test.ts takes the lines that no meeting notices,
# and findings.test.ts replays each finding.  Without a group it runs all seven.
# Exit 0: every config did what is recorded, and the code does what the model
# says.  Exit 1: something changed.  Exit 2: there is no such group.
set -u
group=${1:-all}
case $group in
  all | sessions | trades | host | stranded | closed | tests) ;;
  *)
    echo "check.sh: no group \"$group\": sessions, trades, host, stranded, closed or tests" >&2
    exit 2
    ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

# group | config | expected | what it is
#   expected is "holds", or the name of the rule that must break
table='
sessions|Sessions|holds|one session, every request but a cancel, two at once, where a caller dies
sessions|SessionsLate|holds|the same, where the hour of a request passes
sessions|SessionsSilent|holds|the same, where GitHub is silent, or a run gives up
sessions|Cancels|holds|one session whose person cancels before an app is installed, two requests at once
sessions|TwoSessions|holds|two sessions of one person who come back with two codes, and runs that are handed over
sessions|HandedOverTwice|holds|a run that is handed over twice, beside another session: what every address answers
trades|Trades|holds|the trades of two sessions, with two faults: a death, silence, a lost reply, a run that gives up
trades|TradesStalled|holds|the trades of two sessions, where a caller is given up on and lives, and that or a death comes once more
trades|TradesDied|holds|the same, where a caller dies first
trades|TradesGone|holds|the trades of two sessions, where an app is deleted at GitHub
trades|TradesTwoApps|holds|the trades of two sessions, where a page is sent twice, so that two codes come back for one request
trades|TradesGivenUp|holds|a run gives up on its code, and the next one of its session finds it
trades|ClosedLeftAppKept|holds|finding 4 has no other cause, where an older app is dropped as well once the store has failed
host|Host|holds|the host refuses the connection for good, or moves on to another configuration
host|HostWavers|holds|the host refuses and allows, and its configuration comes and goes
host|Lapsed|holds|a connection that gives `lapsed`: a wake-up that is refused drops what the person had handed in, where a caller dies
host|LapsedSilent|holds|the same, where GitHub is silent
host|HostTrades|holds|the trades of two sessions, while the host refuses and allows, and its configuration comes and goes
host|HostTradesBegun|holds|... where a session begins again
host|HostTradesDied|holds|... where a caller dies
host|StrandedHost|holds|a person who does what they are asked for is connected, where the host wavers
host|ClosedRefused|holds|finding 2 has no other cause: the run that a beginning replaces has a next one
host|ClosedHostMovesOn|holds|finding 7 has no other cause: the host gives both answers at once
stranded|Stranded|holds|a person who does what they are asked for is connected, whatever goes wrong twice: callers and GitHub
stranded|StrandedStore|holds|the same: callers, the store and the hour of a request
stranded|StrandedSilent|holds|the same: GitHub, the store and the hour of a request
stranded|StrandedTwo|holds|the same, beside another session of theirs that is left where it is: their caller dies
stranded|StrandedTwoOther|holds|... another caller dies
stranded|StrandedTwoStalled|holds|... a caller is given up on and lives
stranded|StrandedTwoSilent|holds|... GitHub is silent, a reply is lost, or a run gives up
stranded|StrandedGone|holds|the same, where an app is deleted at GitHub or the store fails
closed|ClosedHandOver|holds|finding 1 has no other cause: with a look at the run in handOver its rule holds
closed|ClosedHandOverTwo|holds|the look at the run in handOver breaks no other rule for two sessions
closed|ClosedHandOverReturn|holds|finding 1 has no other cause, where it is a return that hands the run over, and the person cancels it before
closed|ClosedOldCaller|holds|finding 3 has no other cause: only who has the run takes the trade
closed|ClosedOldCallerDied|holds|... nor where a caller dies first
closed|ClosedStoreFails|holds|finding 4 has no other cause: such a trade is not over, and who takes it over ends its run first
closed|ClosedAppDropped|holds|... nor where the record of a deleted app was dropped
closed|ClosedKeptAppReplaced|holds|finding 5 has no other cause with nothing deleted: what was got is compared as it is stored
closed|ClosedGoneApp|holds|findings 5 and 6 have no other cause: the same, and a deleted app gives way
closed|ClosedGoneAppSilent|holds|... nor where one answer of GitHub is lost
closed|ClosedGoneAddress|holds|finding 8 has no other cause: the address is that of the app GitHub was asked about
closed|ClosedNotUsedInUse|holds|finding 9 has no other cause: a person is told so only while an app from another page is in the vault
closed|ClosedNotUsedInUseDied|holds|... nor where a caller dies
'

status=0

# A config nobody expects anything of is a check nobody makes.
for file in "$here"/*.cfg; do
  config=$(basename "$file" .cfg)
  # conformance.test.ts runs this one.
  [ "$config" = Conformance ] && continue
  if ! printf '%s\n' "$table" | cut -d'|' -f2 | grep -qx "$config"; then
    printf 'FAIL  %s.cfg has no row in check.sh\n' "$config"
    status=1
  fi
done

printf '%s\n' "$table" | sed '/^$/d' | while IFS='|' read -r of row; do
  if [ "$group" = all ] || [ "$group" = "$of" ]; then printf '%s\n' "$row"; fi
done >"$out/table"

cut -d'|' -f1 "$out/table" |
  xargs -r -P "${JOBS:-2}" -L 1 sh -c \
    '"$1/../tlc.sh" kernel-routes KernelRoutes "$3" >"$2/$3.out" 2>&1; exit 0' tlc "$here" "$out"

while IFS='|' read -r config expected what; do
  log="$out/$config.out"
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    got=holds
  elif grep -q '^Error: Temporal properties were violated.' "$log"; then
    # NobodyIsStranded is the only temporal rule here.
    got=NobodyIsStranded
  else
    got=$(sed -n -e 's/^Error: Action property \(.*\) is violated\.$/\1/p' \
      -e 's/^Error: Invariant \(.*\) is violated\.$/\1/p' "$log" | head -n 1)
    [ -n "$got" ] || got=error
  fi
  states=$(sed -n 's/.* generated, \([0-9]*\) distinct states found, .*/\1/p' "$log" | tail -n 1)
  took=$(sed -n 's/^Finished in \(.*\) at .*/\1/p' "$log")
  if [ "$got" = "$expected" ]; then
    case $expected in
      holds) printf 'ok    %-26s %-11s %7s states, holds: %s\n' "$config" "$took" "$states" "$what" ;;
      *) printf 'ok    %-26s %-11s %7s states, breaks %s, as recorded: %s\n' "$config" "$took" "$states" "$expected" "$what" ;;
    esac
  else
    status=1
    printf 'FAIL  %-26s expected %s, got %s: %s\n' "$config" "$expected" "$got" "$what"
    printf '      see it with: verification/tlc.sh kernel-routes KernelRoutes %s\n' "$config"
    if [ "$got" = error ]; then
      grep -v '^Picked up' "$log" | tail -n 15 | sed 's/^/      | /'
    fi
  fi
done <"$out/table"

if [ "$status" -ne 0 ]; then
  echo 'Something changed. Read .claude/skills/verify-kernel-routes/SKILL.md before you go on.'
elif [ "$group" != tests ]; then
  echo 'All configs did what README.md records.'
fi

if [ "$group" = all ] || [ "$group" = tests ]; then
  cd "$here/../.." || exit 1
  for test in broken findings; do
    node --no-experimental-webstorage --import tsx \
      --test "verification/kernel-routes/$test.test.ts" || status=1
  done
fi
exit "$status"
