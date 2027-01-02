#!/bin/sh
# Check the models of what the kernel's connections keep beside their runs
# (src/server/kernel/oauth-runs.ts, oauth-routes.ts, device-routes.ts and
# credential-routes.ts) against what README.md in this folder records.  Run from
# anywhere:
#   verification/kernel-tokens/check.sh [group]
# Each group is one spec: its configs with the pinned TLC (../tlc.sh), JOBS at a
# time (default 2), each compared with the expected result below, and then the tests
# <group>*.test.ts, which compare the spec with the real routes and replay its
# findings.  Without a group it runs all of them.
# Exit 0: every config did what is recorded, and the code does what the models
# say.  Exit 1: something changed.  Exit 2: there is no such group.
set -u
groups='told shared'
group=${1:-all}
case " all $groups " in
  *" $group "*) ;;
  *)
    echo "check.sh: no group \"$group\": $groups" >&2
    exit 2
    ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

# group | spec | config | expected | what it is
#   expected is "holds", or the name of the rule that must break
table='
told|Told|Told|holds|two requests, four runs of a session, a token that ends, another session that gets one, and a caller that dies
told|Told|ToldThree|holds|the same with four requests, one after another, and five runs
told|Told|ToldAges|holds|the same with three requests, two tokens from elsewhere, and two whole lives of a token
told|Told|BrokenLooksConnected|AskedWhereNeeded|broken variant: a run that asks is not followed where there is a token by now
told|Told|BrokenLooksExpired|ToldWhileValid|broken variant: a run that is connected is told as it is, however old its token
told|Told|BrokenSettlesAgain|ToldWhileValid|broken variant: the run that comes next is not looked at again
told|Told|ReachFollowedTwice|NeverFollowedTwice|reached: the run that comes next is behind as well
told|Told|ReachOpenedAgain|NeverOpened|reached: a run that was over finds that what it had got is gone
told|Told|ReachLeftStaged|NeverLeftStaged|reached: a caller died with a token in hand that has ended since
shared|Shared|Shared|holds|three runs at a time, six in all, a token that ends, and three things that go wrong: a caller dies, the provider is down, the store does not keep the token
shared|Shared|SharedStalls|holds|the same where callers are given up on and live, with two things that go wrong
shared|Shared|LimitAsksLate|OneAsks|the limit: a caller that was held up asks beside the next one
shared|Shared|BrokenSharedLock|OneAsksOfThose|broken variant: nobody waits for the run that asks
shared|Shared|BrokenSharedLook|AskedOnce|broken variant: who has waited does not look whether there is a token by now
shared|Shared|BrokenSharedKeptFirst|AskedOnce|broken variant: the next one may ask before the token is kept
shared|Shared|BrokenSharedKeepKnown|GoodStays|broken variant: what a late caller got replaces the token there is
shared|Shared|BrokenSharedStoredOnce|NoneComesBack|broken variant: the runner stores a token once more that the step has stored, and one that has ended comes back
shared|Shared|BrokenSharedStoresOver|GoodStays|broken variant: ... or stores it over whatever is there
shared|Shared|BrokenSharedKeepsEnded|KeptGood|broken variant: a new token is lost where one is there that has ended
shared|Shared|BrokenSharedUnlockMine|OneAsksOfThose|broken variant: a late caller ends the trade of another one
shared|Shared|BrokenSharedTakeOver|LaterWhileOut|broken variant: the trade of a caller that died is not taken over
shared|Shared|ReachTaken|NeverTaken|reached: two runs have one token
shared|Shared|ReachTakenAfter|NeverTakenOver|reached: a run asks after the one that asked has died
'

status=0

# A config nobody expects anything of is a check nobody makes.
for file in "$here"/*.cfg; do
  config=$(basename "$file" .cfg)
  # The tests run these.
  case $config in Meets*) continue ;; esac
  if ! printf '%s\n' "$table" | cut -d'|' -f3 | grep -qx "$config"; then
    printf 'FAIL  %s.cfg has no row in check.sh\n' "$config"
    status=1
  fi
  # That a config holds says nothing where it names no rule.
  if ! grep -E '^(INVARIANTS?|PROPERTY|PROPERTIES) ' "$file" | cut -d' ' -f2- |
    tr ' ' '\n' | grep -v '^TypeOK$' | grep -q .; then
    printf 'FAIL  %s.cfg names no rule\n' "$config"
    status=1
  fi
done

printf '%s\n' "$table" | sed '/^$/d' | while IFS='|' read -r of row; do
  if [ "$group" = all ] || [ "$group" = "$of" ]; then printf '%s\n' "$row"; fi
done >"$out/table"

cut -d'|' -f1,2 "$out/table" | tr '|' ' ' |
  xargs -r -P "${JOBS:-2}" -L 1 sh -c \
    '"$1/../tlc.sh" kernel-tokens "$3" "$4" >"$2/$4.out" 2>&1; exit 0' tlc "$here" "$out"

while IFS='|' read -r spec config expected what; do
  log="$out/$config.out"
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    got=holds
  elif grep -q '^Error: Temporal properties were violated.' "$log"; then
    got=Settles
  else
    got=$(sed -n -e 's/^Error: Action property \(.*\) is violated\.$/\1/p' \
      -e 's/^Error: Invariant \(.*\) is violated\.$/\1/p' "$log" | head -n 1)
    [ -n "$got" ] || got=error
  fi
  states=$(sed -n 's/.* generated, \([0-9]*\) distinct states found, .*/\1/p' "$log" | tail -n 1)
  took=$(sed -n 's/^Finished in \(.*\) at .*/\1/p' "$log")
  if [ "$got" = "$expected" ]; then
    case $expected in
      holds) printf 'ok    %-23s %-11s %7s states, holds: %s\n' "$config" "$took" "$states" "$what" ;;
      *) printf 'ok    %-23s %-11s %7s states, breaks %s, as recorded: %s\n' "$config" "$took" "$states" "$expected" "$what" ;;
    esac
  else
    status=1
    printf 'FAIL  %-23s expected %s, got %s: %s\n' "$config" "$expected" "$got" "$what"
    printf '      see it with: verification/tlc.sh kernel-tokens %s %s\n' "$spec" "$config"
    if [ "$got" = error ]; then
      grep -v '^Picked up' "$log" | tail -n 15 | sed 's/^/      | /'
    fi
  fi
done <"$out/table"

cd "$here/../.." || exit 1
for each in $groups; do
  if [ "$group" = all ] || [ "$group" = "$each" ]; then
    # The limit is one for each file too.
    node --no-experimental-webstorage --import tsx --test --test-timeout=300000 \
      "--test-concurrency=${JOBS:-2}" "verification/kernel-tokens/$each"*.test.ts || status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo 'Something changed. Read .claude/skills/verify-kernel-tokens/SKILL.md before you go on.'
else
  echo 'All configs and tests did what README.md records.'
fi
exit "$status"
