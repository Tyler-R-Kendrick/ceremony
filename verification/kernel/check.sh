#!/bin/sh
# Check the models of the kernel's interpreter (src/kernel/run.ts) against
# what README.md in this folder records.  Run from anywhere:
#   verification/kernel/check.sh
# It runs every config in this folder with the pinned TLC (../tlc.sh), JOBS at
# a time (default 3), and compares each result with the expected one below.
# Then second-checker.ts asks TLC about every flow in src/kernel/flows, through
# the module toTla makes of it, and compares the answer with check's.
# Last, ci.test.ts reads verify.yml: CI has to run the kernel's mutation test.
# Exit 0: every config did what is recorded and the two checkers agree.
# Exit 1: something changed, or one of the two checkers is wrong.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

# spec | config | expected | what it is
#   expected is "holds", or the name of the rule that must break
table='
Leases|Leases|holds|the four rules, three callers
Leases|LeasesLong|holds|the four rules, two callers on longer runs
Leases|LateVaultWrite|holds|the vault follows the journal, also when a change lands after its lease
Leases|BrokenNoCompare|VaultFollowsJournal|broken variant: a vault change is made whatever version is there
Leases|BrokenNoRevision|OneStepOut|broken variant: the journal takes an entry over a revision nobody compares
Leases|BrokenNoLeaseCheck|OneStepOut|broken variant: a step that is out is taken for a crash
Leases|BrokenNoStartCheck|OneOwner|broken variant: a caller makes its call after its lease ended
Leases|BrokenNoClaim|VaultFollowsJournal|broken variant: vault changes are finished without a claim
Leases|BrokenNoClaimTwoHands|OneHandInVault|the same, at the first moment two callers change the vault
Leases|BrokenNoLookAgain|VaultFollowsJournal|broken variant: a claimer applies what it read before its claim
Leases|BrokenRefusedDropsStage|VaultFollowsJournal|broken variant: a refused caller drops a stage the journal names
Leases|ReachLeaseTakenOver|NeverTakenOver|reached: a dead caller is taken over from
Leases|ReachLeaseReleased|NeverReleased|reached: a lease given up is taken over early
Leases|ReachLeaseCalledLate|NeverCalledLate|reached: a begin entry is confirmed after its lease ended
Leases|ReachLeaseAdopted|NeverAdopted|reached: a dead caller'"'"'s stage is journaled by the next
Leases|ReachLeaseRefusedLate|NeverRefusedLate|reached: a value comes in after its caller was given up on
Leases|ReachLeaseDoneAlready|NeverDoneAlready|reached: a claimer finds the changes made
Leases|ReachLeaseRefusedChange|NeverRefusedChange|reached: a late vault change is refused, as its version is gone
Leases|ReachLeaseReplaced|NeverReplaced|reached: a bad key is replaced and the run ends
Held|Held|holds|the five rules for a lease the store has, three callers
Held|HeldLong|holds|the same, two callers on longer runs
Held|HeldOwnVault|holds|the first four rules, with a vault that has no `stage`
Held|BrokenHeldStagesLate|HolderStages|broken variant: a change is staged by a caller that has lost the run
Held|BrokenHeldNoFence|HolderWrites|broken variant: an entry is taken from a caller whose lease is over
Held|BrokenHeldNoRenew|HolderCalls|broken variant: a caller makes its call and does not ask if the run is still its own
Held|BrokenHeldRenewsNothing|HolderCalls|broken variant: before its call a caller asks if the lease runs and does not renew it
Held|BrokenHeldNoAgeCheck|HolderCalls|broken variant: a caller makes its call on an answer older than its lease
Held|BrokenHeldReleasesAny|OneStepOut|broken variant: a late caller ends the lease of the next one
Held|BrokenHeldDropsStage|VaultFollowsJournal|broken variant: a caller that lost the run drops a stage the next one is about to journal
Held|ReachHeldTakenOver|NeverTakenOver|reached: changes are finished for a caller that is gone
Held|ReachHeldAdopted|NeverAdopted|reached: the stage of a caller that is gone is journaled by the next
Held|ReachHeldRefusedUnmoved|NeverRefusedUnmoved|reached: a late caller is refused just before its stage is journaled
Held|ReachHeldReleasedLate|NeverReleasedLate|reached: a late caller gives the run up while the next one'"'"'s step is out
Held|ReachHeldAnsweredLate|NeverAnsweredLate|reached: the answer to a renewal comes when another caller has the run
Stages|Stages|holds|nothing stays staged: answers to one page that are staged at once
Stages|StagesLost|holds|the same, a value found missing by one caller after the other
Stages|BrokenListsOnlyItself|NothingLeft|broken variant: a caller takes the others off the list
Stages|BrokenLostNotLookedFor|NothingLeft|broken variant: what was staged for a missing value is not looked for
Stages|BrokenListGoesFirst|NothingLeft|broken variant: the list goes before the stages it names
Stages|BrokenListPutBack|NothingLeft|broken variant: a caller that was refused puts back the list that is gone
Stages|BrokenNoClaimForLost|NamedIsThere|broken variant: such a stage goes before the journal moves on
Stages|ReachStagesThree|NeverThreeStaged|reached: three callers have staged an answer
Stages|ReachStagesEndedAfterThree|NeverEndedAfterThree|reached: a run ends after three deaths
Stages|ReachStagesLeft|NothingLeft|the limit: a caller overtaken while it stages dies and leaves its stage
Wakes|Wakes|holds|the rules: two passes over the outbox at once
Wakes|WakesCaller|holds|the same, a pass beside another caller and one wait more
Wakes|WakesCallerDies|holds|the same, also when a caller that is no pass dies in the middle of its work or as it takes an answer
Wakes|BrokenWakesEntryLater|NotStranded|broken variant: the entry of a moment is made after the journal names it
Wakes|BrokenWakesNoLook|OldIsLeft|broken variant: a pass goes on with a run that has left that wait
Wakes|BrokenWakesNotArmed|NotStranded|broken variant: a pass goes on with a run and has made no other entry before
Wakes|BrokenWakesBusyIsDone|NotStranded|broken variant: that entry is closed though the run was busy
Wakes|BrokenWakesTakesPending|NotStranded|broken variant: a pass makes an entry anew that another one still needs
Wakes|BrokenWakesNoClaim|PassCloses|broken variant: a pass closes an entry that another one is delivering
Wakes|BrokenWakesUndoesAll|NotStranded|broken variant: that entry is closed after a call that failed on the way
Wakes|BrokenWakesNotOver|OverIsLeft|broken variant: a pass goes on with a run whose record says that it is over
Wakes|BrokenWakesDeleted|OldIsLeft|broken variant: the first entry of a wait begins a run whose journal is deleted
Wakes|BrokenWakesDeletedAgain|OverIsLeft|broken variant: the same, by an entry that a pass has made for itself
Wakes|BrokenWakesStaysOver|NotStranded|broken variant: the record goes on to say so when the run was opened again
Wakes|BrokenWakesNoWork|Woken|broken variant: the work of a run has no entry of its own
Wakes|BrokenWakesSameName|Woken|broken variant: all work of a run has one entry, which a pass may be about to close
Wakes|BrokenWakesNoAnswer|AnswerWoken|broken variant: an answer is put in the vault and nothing wakes the run
Wakes|BrokenWakesAnyRest|Woken|broken variant: a rest that no step waits for counts as a wait
Wakes|BrokenWakesOldWork|OldIsLeft|broken variant: the entry of work that is done goes on with a run that waits
Wakes|BrokenWakesWorkStays|WorkClosed|broken variant: the entry of work that is done is not closed
Wakes|BrokenWakesAnswerStays|AnswerClosed|broken variant: the entry for an answer is not closed once the journal has the answer
Wakes|BrokenWakesDropsLast|NothingKept|broken variant: what is kept for a run goes after its record says that it is over
Wakes|ReachWakesTakenUp|NeverTakenUp|reached: a run is found in the middle of its work
Wakes|ReachWakesTwice|NeverTwice|reached: two passes deliver one entry
Wakes|ReachWakesAfterEnd|NeverAfterEnd|reached: a run that is over is looked at once more
Wakes|ReachWakesOverMeanwhile|NeverAfterNoted|reached: a pass that looked just before the run was over goes on with it
Wakes|ReachWakesDeleted|NeverFirstAfterDelete|reached: the first entry of a wait outlives the journal
Wakes|ReachWakesDeletedAgain|NeverMoreAfterDelete|reached: an entry that a pass has made for itself outlives the journal
Wakes|ReachWakesSlowPass|NotStranded|the limit: a pass held up for a minute before it takes the run
Wakes|ReachWakesByWork|NeverByWork|reached: a run whose caller died is gone on with by the entry of its work
Wakes|ReachWakesAnswer|NeverAnswerTakenUp|reached: a pass takes up the answer of a caller that died
Wakes|ReachWakesAsked|NeverAsked|reached: a caller that finds the run busy asks for it to be woken
Custody|Custody|holds|the four rules, a fact a probe can find
Custody|CustodyUnfindable|holds|the four rules, a value only its reply carried
Custody|CustodyDies|holds|the same and a fifth, callers die: no run ends on what a dead one knew and that is gone
Custody|CustodyUnfindableDies|holds|the four rules, callers die, a value only its reply carried
Custody|BrokenFailedProbeIsAbsent|OneEffect|broken variant: a failed probe is read as absent
Custody|BrokenDroppedIsAbsent|OneEffect|broken variant: a value dropped after its probe is read as absent
Custody|BrokenDroppedNotCounted|Ends|broken variant: a dropped value spends no budget
Custody|BrokenLastReportIgnored|ReportsBelieved|broken variant: the report that ends the run leaves the belief as it was
Custody|BrokenReadsAgain|NeverBlank|broken variant: a found value is read from the vault again
Custody|BrokenNotLookedAt|NeverLapsed|broken variant: nobody looks at what a dead caller knew
Custody|BrokenResumesUnsaid|NeverLapsed|broken variant: the journal does not say that a caller resumed the work of a dead one
Custody|BrokenUsedUnseen|NeverLapsed|broken variant: a step is given a goal fact that only a dead caller knew, and nobody has looked
Custody|BrokenOverUnsaid|NeverLapsed|broken variant: a run counts as over though its journal does not say so
Custody|BrokenOverBetweenLooks|NeverLapsed|broken variant: a caller that died between two looks is taken to have ended the run
Custody|ReachCustodyDroppedAfterProbe|NeverDroppedAfterProbe|reached: a probe finds the fact and the vault drops its value
Custody|ReachCustodyFailedOnHeld|NeverFailedOnHeld|reached: a probe for a missing value fails
Custody|ReachCustodyMadeAgain|NeverMadeAgain|reached: a fact really gone is made again
Custody|ReachCustodyUnfindableMadeAgain|NeverMadeAgain|reached: a value nobody can find is made again
Custody|ReachCustodyAdoptedGone|NeverAdoptedGone|reached: what a dead caller staged is journaled once it is gone
Custody|ReachCustodyStoredGone|NeverStoredGone|reached: what a dead caller journaled is stored once it is gone
Custody|ReachCustodyGoneBetweenLooks|NeverGoneBetweenLooks|reached: a caller dies between two looks, and what it had looked at goes
Custody|ReachCustodyGoneBetweenFetches|NeverGoneBetweenFetches|reached: a caller dies between fetching two values, and the fact goes
Custody|ReachCustodyGoneWhenDone|NeverGoneWhenDone|reached: a caller dies when all is done, and the fact goes
Custody|ReachCustodyUsesGone|NeverUsesGone|reached: a step is to run on a fact that a dead caller knew and that has gone
Custody|ReachCustodyWaitsAndGone|NeverWaitsAndGone|reached: a run waits for a person, and what a dead caller knew has gone
Custody|ReachCustodyOverAndGone|NeverOverAndGone|reached: a run that is over is answered for after the fact went
Custody|ReachCustodyOpenedAgain|NeverOpenedAgain|reached: a run that was over has lost a value and goes on
'

status=0

# A config nobody expects anything of is a check nobody makes.
for file in "$here"/*.cfg; do
  config=$(basename "$file" .cfg)
  if ! printf '%s\n' "$table" | cut -d'|' -f2 | grep -qx "$config"; then
    printf 'FAIL  %s.cfg has no row in check.sh\n' "$config"
    status=1
  fi
done

printf '%s\n' "$table" | sed '/^$/d' | cut -d'|' -f1,2 | tr '|' ' ' |
  xargs -P "${JOBS:-3}" -L 1 sh -c \
    '"$1/../tlc.sh" kernel "$3" "$4" >"$2/$4.out" 2>&1; exit 0' tlc "$here" "$out"

printf '%s\n' "$table" | sed '/^$/d' >"$out/table"
while IFS='|' read -r spec config expected what; do
  log="$out/$config.out"
  if grep -q '^Model checking completed. No error has been found.' "$log"; then
    got=holds
  elif grep -q '^Error: Temporal properties were violated.' "$log"; then
    # Ends is the only temporal rule here.
    got=Ends
  else
    got=$(sed -n -e 's/^Error: Action property \(.*\) is violated\.$/\1/p' \
      -e 's/^Error: Invariant \(.*\) is violated\.$/\1/p' "$log" | head -n 1)
    [ -n "$got" ] || got=error
  fi
  if [ "$got" = "$expected" ]; then
    case $expected in
      holds) printf 'ok    %-32s holds: %s\n' "$config" "$what" ;;
      *) printf 'ok    %-32s breaks %s, as recorded: %s\n' "$config" "$expected" "$what" ;;
    esac
  else
    status=1
    printf 'FAIL  %-32s expected %s, got %s: %s\n' "$config" "$expected" "$got" "$what"
    printf '      see it with: verification/tlc.sh kernel %s %s\n' "$spec" "$config"
    if [ "$got" = error ]; then
      grep -v '^Picked up' "$log" | tail -n 15 | sed 's/^/      | /'
    fi
  fi
done <"$out/table"

if [ "$status" -eq 0 ]; then
  echo 'All configs did what README.md records.'
else
  echo 'Something changed. Read verification/kernel/README.md before you go on.'
fi

cd "$here/../.."
node="node --no-experimental-webstorage --import tsx"
$node --test verification/kernel/tlc.test.ts || status=1
$node verification/kernel/second-checker.ts || status=1
$node --test verification/kernel/ci.test.ts || status=1
exit "$status"
