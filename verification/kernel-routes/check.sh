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
  all | sessions | trades | host | stranded | closed | breaks | tests) ;;
  *)
    echo "check.sh: no group \"$group\": sessions, trades, host, stranded, closed, breaks or tests" >&2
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
stranded|StrandedReopened|holds|the same, where the session has a run that is over and is opened again, as its app is deleted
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
closed|ClosedReopened|holds|finding 10 has no other cause: a run that is opened again gives way to the last one
closed|ClosedReopenedDied|holds|... nor where a caller dies
breaks|FindingHandOver|holds|finding 1: a run that has ended is handed over beside the one after it
breaks|FindingHandOverReturn|holds|finding 1: ... by a return that finds the app of another run
breaks|FindingConfigReturns|holds|finding 2: a configuration that comes back brings its open run back
breaks|FindingRefusedOnce|holds|finding 2: a run that was refused and is allowed again is open beside the next
breaks|FindingOldCaller|holds|finding 3: a caller that was given up on ends the trade of the next one on its run
breaks|FindingStoreFails|holds|finding 4: a trade is over though its app was not kept
breaks|FindingAppDropped|holds|finding 4: the same, as another run drops the record of a deleted app during the trade
breaks|FindingGoneApp|holds|finding 5: an app that was deleted is put back over the one made since
breaks|FindingKeptAppReplaced|holds|finding 5: an app is stored over one that was kept since, with nothing deleted
breaks|FindingAppGivenUp|holds|finding 6: an app is given up for a deleted one that was stored once more
breaks|FindingLeftAppGivenUp|holds|finding 6: ... also one that a lost caller had staged
breaks|FindingHostMovesOn|holds|finding 7: a refused run is gone on with, where the host moves on between its two answers
breaks|FindingGoneAddress|holds|finding 8: the person is sent to the address of an app that is gone, though GitHub knows the one they have
breaks|FindingNotUsedInUse|holds|finding 9: a person is told to delete the app that is in use, as their code was traded after all
breaks|FindingNotUsedOwnApp|holds|finding 9: ... or as it is their own app that was found, kept by a caller that was given up on
breaks|FindingToldThenInUse|holds|finding 9: ... or later, as another caller of their run has their code still and trades it
breaks|FindingReopened|holds|finding 10: a run that is over is opened again beside the one its session has begun since
breaks|HalfStoreFails|OneTradeAtATime|finding 4 is not closed by a trade that is left where its app was not kept
breaks|HalfHostIsAskedAgain|RefusedRunRests|finding 7 is not closed by asking for the configuration once more
breaks|HalfNotUsedLooksAgain|NotUsedIsNotInUse|finding 9 is not closed by a look whether the app that was found is still there
breaks|LimitStalled|HolderMakesNoSecondApp|the limit: a caller given up on after its trade keeps its app when the next has looked
breaks|LimitSendsLate|HolderIsOutAlone|the limit: a caller given up on before it sends its code sends it while the next one is out
breaks|LimitGivenUpOn|OneTradeAtATime|the limit: with a caller that is given up on, one code at a time cannot be had
breaks|LimitSilentTwice|GotAppIsKept|the limit: where GitHub is silent twice about a deleted app that is there, that one stays
breaks|BrokenLatestNotCompared|OneOpenRun|broken variant: a beginning takes the place of whatever run is the last
breaks|BrokenHandedOverTwice|OneOpenRun|broken variant: a run that has a next one is given another
breaks|BrokenLatestLeftBehind|ToldOfTheRunThereIs|broken variant: the session goes on to begin with the run that was followed
breaks|BrokenHandOverInTwo|ToldOfTheRunThereIs|broken variant: a run is handed over in two transactions, and the caller dies between them
breaks|BrokenNextNotFollowed|ToldOfTheRunThereIs|broken variant: the address of a run that was followed answers for that run
breaks|BrokenNextFollowedOnce|ToldOfTheRunThereIs|broken variant: the address of a run is followed for one step only
breaks|BrokenAnySession|OnlyOwnRuns|broken variant: a return is taken whoever brings its state
breaks|BrokenAnyConfig|RefusedRunRests|broken variant: a run goes on under another configuration
breaks|BrokenPolicyNotAsked|RefusedRunRests|broken variant: the policy of the host is not asked
breaks|BrokenWakeAsksNobody|RefusedRunRests|broken variant: a pass over the outbox goes on with a refused run
breaks|BrokenNeverConfigured|EachAnswerWasGiven|broken variant: a run goes on under a configuration the host did not have all the time
breaks|BrokenNeverAllowed|EachAnswerWasGiven|broken variant: the policy of the host is not asked, and had refused all the time
breaks|BrokenWakeNeverAsked|EachAnswerWasGiven|broken variant: a pass over the outbox goes on with a run the host said no to all the time
breaks|BrokenNotAlone|OneTradeAtATime|broken variant: two runs trade at once
breaks|BrokenTradeNotWaitedFor|OneTradeAtATime|broken variant: a trade that is out is taken for one that is over
breaks|BrokenTakesAnyTrade|OneTradeAtATime|broken variant: a trade is put over whatever is there by then
breaks|BrokenTakesOverAnyTrade|OneTradeAtATime|broken variant: the trade of a caller that died is taken over whatever is there by then
breaks|BrokenEndsAnyTrade|HoldersTradeAlone|broken variant: a caller ends the trade of another
breaks|BrokenAppNotLookedFor|NoSecondApp|broken variant: a code is traded though there is an app
breaks|BrokenAppKeptLate|OneTradeAtATime|broken variant: a trade is over before its app is kept
breaks|BrokenKeptOverAnything|KeptAppStays|broken variant: a late reply replaces the app there is
breaks|BrokenNothingKept|GotAppIsKept|broken variant: what was got is not used where nothing is there
breaks|BrokenStageNotFound|LeftAppIsKept|broken variant: the next caller of a run does not look for how the lost one had staged its end
breaks|BrokenInstallNotLookedFor|SentToAppThatIsThere|broken variant: GitHub is not asked for the app before the person is sent to install it
breaks|BrokenOldReturn|ReturnIsForItsRequest|broken variant: the return for a request that is over answers the one that is open
breaks|BrokenLateReturn|ReturnIsForItsRequest|broken variant: the return of a registration answers a later request, which is for the installation
breaks|BrokenEndedAnswered|NobodyIsStranded|broken variant: a run that has failed is all a session ever gets
breaks|BrokenDeadTradeWaitedFor|NobodyIsStranded|broken variant: the trade of a caller that died is waited for
breaks|BrokenLapsedLeft|LapsedLeavesNothing|broken variant: a wake-up that is refused does not tell `lapsed`
breaks|BrokenEndedHandedOver|OneOpenRun|broken variant: a run that has ended is handed over beside the one after it
breaks|BrokenRefusedNotFollowed|OneOpenRun|broken variant: the run that a beginning takes the place of has no next one
breaks|BrokenTradeOfTheNextTaken|HoldersTradeAlone|broken variant: a caller that was given up on takes the trade of the next one of its run for its own
breaks|BrokenHostNotAskedAgain|RefusedRunRests|broken variant: the host is not asked for its configuration once more after its policy
breaks|BrokenAddressNotAsked|SentToAppThatIsThere|broken variant: GitHub is asked about the app there is by then, and not about the one whose address it is
breaks|BrokenUnkeptTradeEnds|OneTradeAtATime|broken variant: a trade is over though the store has not kept its app
breaks|BrokenOtherNotEnded|OneTradeAtATime|broken variant: a trade is taken over from a run whose step has not ended
breaks|BrokenEndOverAnything|KeptAppStays|broken variant: the end of a trade stores its app over whatever is there by then
breaks|BrokenGoneAppStays|GotAppIsKept|broken variant: an app that is gone from GitHub does not give way to a new one
breaks|BrokenNewAppAsked|GotAppIsKept|broken variant: a new app is given up for a deleted one, as GitHub does not say whether it knows the new one
breaks|BrokenSilentLookDecides|GotAppIsKept|broken variant: a new app is given up for a deleted one, as GitHub does not say whether it knows the deleted one
breaks|BrokenLeftAppDropped|LeftAppIsKept|broken variant: what a lost caller had staged is not stored where an older app was dropped since
breaks|BrokenNotUsedNotAsked|NotUsedIsNotInUse|broken variant: a person is told that their app is not used though its code was sent
breaks|BrokenToldWithCodeLeft|ToldAppStaysUnused|broken variant: a person is told that their app is not used, and its code is not given up
breaks|BrokenGivenUpCodeSent|ToldAppStaysUnused|broken variant: a code that was given up is sent
breaks|BrokenLastNotLookedFor|AskedForLastRun|broken variant: nobody looks for the last run of the session
breaks|BrokenBeginLooksOnce|AskedForLastRun|broken variant: a beginning does not look again whether the last run is over
breaks|BrokenGivesWayToNew|BoundsAreWide|broken variant: a run gives way to a new one, though there is a last one, and so without end
breaks|ReachSpared|NeverSpared|reached: a code is not traded, as there is an app by then
breaks|ReachGivenUpFound|NeverGivenUpFound|reached: a code that is about to be traded was given up by then
breaks|ReachKeptLate|NeverKeptLate|reached: the reply to a trade comes when another app was kept
breaks|ReachTakenOver|NeverTakenOver|reached: a trade is taken over from a caller of another run that died
breaks|ReachOtherHeld|NeverOtherHeld|reached: a caller holds the run of a trade that is over, for a moment
breaks|ReachFoundAfterDeath|NeverFoundAfterDeath|reached: an app was kept, its caller died, and its run is free
breaks|ReachLeftStaged|NeverLeftStaged|reached: a caller died once it had staged how its trade ended, and its run is free
breaks|ReachLeftGone|NeverLeftGone|reached: ... and its app is deleted by then, while the code of another run is out
breaks|ReachLeftWhereNothing|NeverLeftWhereNothing|reached: ... or GitHub has its app, and nothing is there in the vault any more
breaks|ReachHandedOver|NeverHandedOver|reached: a run is handed over
breaks|ReachFollowed|NeverFollowed|reached: what the configs that begin with "followed" begin with
breaks|ReachHandedOverTwice|NeverHandedOverTwice|reached: a run is handed over, and the one in its place is handed over too
breaks|ReachCodeLeft|NeverCodeLeft|reached: a run gave up, and its code is still there
breaks|ReachSparedGone|NeverSparedGone|reached: the app that is taken in place of a trade is dropped by then
breaks|ReachOtherCode|NeverOtherCode|reached: a trade ends where another code is there by then
breaks|Chart|holds|the small model behind chart.mmd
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
  for test in conformance broken findings; do
    node --no-experimental-webstorage --import tsx \
      --test "verification/kernel-routes/$test.test.ts" || status=1
  done
fi
exit "$status"
