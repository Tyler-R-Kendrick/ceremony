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
groups='refresh told poll shared entered'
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
refresh|Refresh|Refresh|holds|two places with one token, an approval, and a caller that dies, a reply that is lost or a provider that is down
refresh|Refresh|RefreshStalls|holds|the same, where a caller is given up on and lives, and a reply is lost; the provider never gives a token twice
refresh|Refresh|RefreshCalm|holds|nothing goes wrong: nobody is asked again
refresh|Refresh|RefreshDown|holds|... nor where the provider is down twice
refresh|Refresh|RefreshGiven|holds|... nor where approvals and refreshes give a token there was before
refresh|Refresh|RefreshMarked|holds|a token is sent only while the store says so, also by a caller that was given up on
refresh|Refresh|RefreshSlow|holds|... and by one that is slow and has its run still
refresh|Refresh|RefreshSettles|holds|every place gets an access token that is good, or its person is asked
refresh|Refresh|ClosedGivenBetween|holds|... in two places, with every rule
refresh|Refresh|ClosedAccessBack|holds|... and where a caller is given up on or dies: a token that a refresh got replaces none that is newer
refresh|Refresh|ClosedAccessBackEnded|holds|finding 4, closed: no token is sent for a place that has a good access token
refresh|Refresh|ClosedAccessUnkept|holds|... nor does one that the store has failed to keep, or that it has kept and failed to say so, replace any that is newer
refresh|Refresh|ClosedSlowSends|holds|the same, where a caller is slow and has its run still
refresh|Refresh|FindingGivenBetween|holds|finding 1, closed: a token is given again while a caller that was given up on has yet to send it
refresh|Refresh|FindingAccessBack|holds|finding 4, closed: an access token is approved between what a refresh has stored and what its runner says
refresh|Refresh|FindingAccessBackEnded|holds|finding 4, closed: ... and one that has ended by then does not come back
refresh|Refresh|FindingAccessUnkept|holds|finding 4, closed: the store fails as a refresh stores its access token, and one is approved before the runner stores it
refresh|Refresh|FindingSlowSends|holds|finding 7, closed: a slow caller that has its run comes to its request as its mark has lapsed, while an answer that gives the token again is on its way
refresh|Refresh|LimitSendsLate|SentOnce|the limit: a caller is held up between its last look and its request
refresh|Refresh|BrokenAlonePlace|SpentIsKnown|broken variant: two runs of a place refresh at once
refresh|Refresh|BrokenTakeOver|Settles|broken variant: the place and the token of a caller that died are not taken over
refresh|Refresh|BrokenTokenAlone|OneIsOut|broken variant: a token has neither a lock nor a look at its mark, either of which keeps it from two callers
refresh|Refresh|BrokenLookFresh|SendsForNone|broken variant: who gets the place does not look whether there is an access token by now
refresh|Refresh|BrokenFollow|NothingStuck|broken variant: what a token was replaced with is not used
refresh|Refresh|BrokenAloneToken|NobodyAsked|broken variant: two places send one token at once
refresh|Refresh|BrokenLookNext|NobodyAsked|broken variant: who gets the token does not look whether it was replaced by now
refresh|Refresh|BrokenLookMark|SentOnce|broken variant: a token is sent that was sent before
refresh|Refresh|BrokenLookLease|SentOnce|broken variant: a caller sends a token that has lost its run, which is finding 1
refresh|Refresh|BrokenLookMine|SendsMarked|broken variant: a slow caller that has its run sends a token whose mark is gone
refresh|Refresh|BrokenLookLapsed|SentOnce|broken variant: ... or whose mark has lapsed and is there yet, which is finding 7
refresh|Refresh|BrokenLookRoomSent|SentOnce|broken variant: ... or whose mark lapses before the provider has read the request
refresh|Refresh|BrokenLastLook|SendsMarked|broken variant: a caller that was given up on does so, as there is no last look at all
refresh|Refresh|LookMineTaken|holds|without the look at the mark, where nobody is slow: a caller that was given up on is stopped by the look at its lease
refresh|Refresh|BrokenLostIsUnknown|SpentIsKnown|broken variant: a lost reply counts as an answer that nothing was done
refresh|Refresh|BrokenUnmarkMine|SpentIsKnown|broken variant: the mark of another caller is taken back
refresh|Refresh|BrokenUnmark|NothingStuck|broken variant: the mark stays where the provider did not take the token
refresh|Refresh|BrokenKeepKnown|NewerStays|broken variant: what a refresh got replaces what was approved since
refresh|Refresh|BrokenGivenCompared|SpentIsKnown|broken variant: a token that is given again is taken for good, whoever has sent it since
refresh|Refresh|BrokenGiven|NothingStuck|broken variant: a token that is given again stays marked as sent
refresh|Refresh|BrokenQuiet|NothingStuck|broken variant: an approval does not wait for the refresh that is out
refresh|Refresh|BrokenEndMine|SpentIsKnown|broken variant: a caller says how the token of another ended
refresh|Refresh|BrokenStoresOnce|NewerAccessStays|broken variant: the runner stores what a refresh got once more, which is finding 4
refresh|Refresh|BrokenStoresOnceEnded|SendsForNone|broken variant: ... also where that has ended and is gone by then
refresh|Refresh|BrokenStoresOver|NewerAccessStays|broken variant: what the store has failed to keep the runner stores over whatever is there
refresh|Refresh|BrokenKeepsEnded|KeptGood|broken variant: a refresh leaves an access token there that has ended, and loses the one it got
refresh|Refresh|ReachFollowed|NeverFollowed|reached: a run goes on with what replaced its token
refresh|Refresh|ReachWentBack|NeverWentBack|reached: a run that finds its token replaced goes back to an earlier one, which was given again
refresh|Refresh|ReachGivenBack|NeverGivenBack|reached: a token that was sent is given again, and is good
refresh|Refresh|ReachBesideLost|NeverSentBesideLost|reached: two callers are out with one token, one of them given up on
refresh|Refresh|Chart|holds|the small model behind chart.mmd
told|Told|Told|holds|two requests, four runs of a session, a token that ends, another session that gets one, and a caller that dies
told|Told|ToldThree|holds|the same with four requests, one after another, and five runs
told|Told|ToldAges|holds|the same with three requests, two tokens from elsewhere, and two whole lives of a token
told|Told|BrokenLooksConnected|AskedWhereNeeded|broken variant: a run that asks is not followed where there is a token by now
told|Told|BrokenLooksExpired|ToldWhileValid|broken variant: a run that is connected is told as it is, however old its token
told|Told|BrokenSettlesAgain|ToldWhileValid|broken variant: the run that comes next is not looked at again
told|Told|ReachFollowedTwice|NeverFollowedTwice|reached: the run that comes next is behind as well
told|Told|ReachOpenedAgain|NeverOpened|reached: a run that was over finds that what it had got is gone
told|Told|ReachLeftStaged|NeverLeftStaged|reached: a caller died with a token in hand that has ended since
poll|Poll|Poll|holds|two callers, a deadline, a cancellation, an answer of the person, and a caller that dies or a reply that is lost
poll|Poll|ClosedLatePoll|holds|a caller that is held up before its request, or dies
poll|Poll|ClosedSlowUnheard|holds|no poll comes too soon, also after a caller that died with a longer interval in hand
poll|Poll|ClosedSlowLate|holds|... nor after one that was held up anywhere but between its last look and its request
poll|Poll|FindingLatePoll|holds|finding 2, closed: no approval is lost to a caller that was held up before its poll
poll|Poll|FindingLatePollEarly|holds|finding 2, closed: ... and it does not poll while another one does
poll|Poll|FindingSlowUnheard|holds|finding 5, closed: a caller dies that was told to poll less often, and the next one does so
poll|Poll|LimitPollsLate|ApprovalNotLost|the limit: a caller is held up between its last look and its request
poll|Poll|LimitHeardLate|ApprovalNotLost|the limit: a caller is held up with an approval in hand
poll|Poll|LimitSlowLate|NeverEarly|the limit: a poll that leaves late, after the last look, comes closer to the next one than a longer interval allows
poll|Poll|BrokenLookAgain|ApprovalNotLost|broken variant: nobody looks again before a poll leaves, which is finding 2
poll|Poll|BrokenLookTime|OneAtATime|broken variant: ... or not whether the time of the caller is over
poll|Poll|BrokenLookRoom|ApprovalNotLost|broken variant: ... or whether there is time left for the answer: a poll leaves in the last moment of its lease
poll|Poll|BrokenLookOut|AsksWhileOpen|broken variant: ... or not whether the poll is still its own
poll|Poll|BrokenSlowUnheard|NeverEarly|broken variant: who polls after a caller that was never heard of keeps the interval, which is finding 5
poll|Poll|BrokenFreeLonger|NeverEarly|broken variant: the next one may poll before the longer interval of a caller that died is over
poll|Poll|BrokenFreeRead|NeverEarly|broken variant: ... counted from when its poll has left at the latest, and not from when the provider has read it
poll|Poll|BrokenNextAt|NotEarly|broken variant: nobody looks whether it is time to poll
poll|Poll|BrokenFreeLate|OneAtATime|broken variant: the next one may poll before the lease of this one is over
poll|Poll|BrokenMarkCompared|EndingStays|broken variant: who says that it polls does not look whether anything has changed since it read
poll|Poll|BrokenMarkShorter|NeverShorter|broken variant: ... so that a shorter interval comes over a longer one
poll|Poll|BrokenSlower|IntervalKept|broken variant: the longer interval is not kept
poll|Poll|BrokenOutCompared|EndingStays|broken variant: what a poll came to is kept, whoever polls by now
poll|Poll|BrokenEndingCompared|EndingStays|broken variant: who takes an ending for its request does not look whether it is another one by now
poll|Poll|BrokenCancelOut|EndingStays|broken variant: a poll that is out as the person cancels is kept
poll|Poll|BrokenKeptFirst|ApprovalNotLost|broken variant: a run is told how the code ended before that is kept
poll|Poll|BrokenTakenLooked|ToldOnce|broken variant: an ending is given on without a look whether it was taken
poll|Poll|ReachTakenOver|NeverTakenOver|reached: somebody polls after a caller has died
poll|Poll|ReachToldNext|NeverToldNext|reached: a request is told whose predecessor has passed its deadline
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
entered|Entered|Entered|holds|two answers, a check, wake-ups, a host that takes the run back and allows it again, and a caller that dies
entered|Entered|ClosedStagedLate|holds|the same, where a caller dies, or is given up on and lives
entered|Entered|ClosedStagedLateOver|holds|... also where both happen
entered|Entered|ClosedKeyKept|holds|... and where two callers die and a third one comes
entered|Entered|FindingStagedLate|holds|finding 3, closed: a caller that was given up on is about to stage a secret after the run was woken, and the host has other plans by then
entered|Entered|FindingStagedLateOver|holds|finding 3, closed: ... or somebody else has brought the run to its end
entered|Entered|FindingKeyKept|holds|finding 6, closed: a caller dies with a key that the provider took, and so does the one that gives the run up
entered|Entered|FindingKeyKeptAsks|holds|finding 6, closed: ... and the run is allowed again and asks its person anew
entered|Entered|BrokenEnteredAnswerWake|NothingLeft|broken variant: a run is not woken where the caller with an answer dies
entered|Entered|BrokenEnteredWorkWake|NothingLeft|broken variant: a run is not woken where the caller at work dies
entered|Entered|BrokenEnteredAgain|NothingLeft|broken variant: a run that is given up and found busy is not woken again
entered|Entered|BrokenEnteredFence|NothingLeftAtTheEnd|broken variant: a caller stages an answer and is not asked whether it has the run, which is finding 3
entered|Entered|BrokenEnteredFenceOver|NothingLeftWhereOver|broken variant: ... where somebody else has brought the run to its end
entered|Entered|BrokenEnteredKeepsKey|NothingLeftWhereOver|broken variant: who gives a run up stores the key that the provider took, which is finding 6
entered|Entered|BrokenEnteredKeepsAsks|NothingLeftWhereAsked|broken variant: ... where the run asks its person again
entered|Entered|BrokenEnteredDrops|NothingLeft|broken variant: ... and leaves it, so that one death is enough
entered|Entered|EnteredAgainTaken|holds|without the line that has it woken again where whoever gives it up has lost it: no rule needs that
entered|Entered|EnteredDropsTaken|holds|without the line that has whoever gives a run up drop what was entered: no rule needs that
entered|Entered|BrokenEnteredEndedDrops|OverIsClean|broken variant: a run is over without a look at what was entered
entered|Entered|ReachAdopted|NeverAdopted|reached: a caller goes on with what one that died has staged
entered|Entered|ReachAbandonedBusy|NeverAbandonedBusy|reached: a run that is given up is in use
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
