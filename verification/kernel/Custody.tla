------------------------------- MODULE Custody -------------------------------
(***************************************************************************)
(* One fact, the step that makes it, and a reader that needs its value:    *)
(* the values the vault should hold (`inCustody` in src/kernel/run.ts) and *)
(* what the controller learns when one is missing (`learn` in policy.ts).  *)
(*                                                                         *)
(* The step is not idempotent: run while its effect stands, it makes a     *)
(* second one.  The vault may drop the value at any moment and as often as *)
(* it likes.  The environment may take the fact away once.                 *)
(*                                                                         *)
(* A run may need a second goal fact, which is held from the start.  It is *)
(* here for the time between two looks: a caller may look at one fact and  *)
(* die before it looks at the other.  Another run on the vault may drop its*)
(* value once, so a caller may also fetch one of the two values and die    *)
(* before it fetches the other.                                            *)
(*                                                                         *)
(* The step may use the second fact.  That one may end while nobody is at  *)
(* the run.  A step that is given one that has ended answers as it always  *)
(* does and makes nothing.  Whoever looks at the second fact then finds it *)
(* gone and has it made again, which is one step here.                     *)
(*                                                                         *)
(* A run may have to ask a person something before it can end.  The caller *)
(* that opens the page has answered with it, and another goes on later.    *)
(*                                                                         *)
(* One caller at a time; Leases.tla has several at once.  A caller may die,*)
(* and the next one goes on from the journal and from what is staged in    *)
(* the vault.  A lost reply takes effect at once or never;                 *)
(* src/kernel/model.ts plays the ones that land late.                      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Findable,     \* a probe can find the fact and its value from nothing.
                  \* FALSE: no probe can check it, and its value came only in
                  \* the reply, so a dropped value is held by nobody
    Attempts,     \* OperatorDecl.attempts
    ProbeBudget,  \* probeAttempts
    StaleBudget,  \* staleReports
    Deaths,       \* bound: callers that die before the run is over

    \* Each switch below is TRUE in the code.  FALSE is a broken variant.
    FailedProbeSaysNothing, \* learn, probe "error": the belief stays
    DroppedIsStillThere,    \* learn, "lost": a findable fact stays believed
    CountDropped,           \* learn, "lost": reportStale spends the budget
    LastReportBelieved,     \* reportStale: the report that ends the run changes
                            \* the belief as every other does
    LooksAtWhatWasLeft,     \* `succeed` in drive: what is unseen is probed first
    SaysItResumes,          \* write: the journal keeps that a caller resumed the
                            \* work of a dead one.  FALSE: only that caller knows
    OverOnlyWhenSaid,       \* isInterrupted: a run whose facts are all held and seen
                            \* is open, too, until the journal says that it is over
    BetweenLooksIsNotOver,  \* isInterrupted: and so is one with a goal fact unseen
    LooksBeforeUse,         \* `used` in drive: a goal fact that is unseen is looked at
                            \* before a step that uses it begins
    GivesWhatItFound        \* the reader is given the value inCustody read,
                            \* not one read from the vault again

VARIABLES
    there,     \* the fact holds in the world
    kept,      \* the vault has its value
    mind,      \* what the controller believes: "unknown", "held", "absent"
    hand,      \* the value inCustody read is in the caller's memory
    attempts, failures, stale,   \* budgets spent
    removals,  \* bound: times the environment may still take the fact away
    deaths,    \* callers that may still die
    pc,
    staged,    \* the value the step gave is in the vault's `#staged:` key
    open,      \* the journal says that the step began and not how it ended
    over,      \* the version that stage names is still the value's
    resumes,   \* this caller goes on from the middle of somebody's work, and has
               \* no entry in the journal yet
    unseen,    \* `unseen` in run.ts: by the journal, nobody has made the fact or
               \* looked at it since a caller resumed
    unseenOther, \* the same of the other goal fact
    other,     \* the value of the other goal fact: "kept", "dropped" from the
               \* vault, or fetched "again" for good
    uses,      \* the step uses the other goal fact.  Fixed for a run
    good,      \* the other goal fact holds
    owedOther, \* history: `owed`, of the other goal fact
    page,      \* what a person is asked: "none", or "to open", "open", "answered"
    said,      \* the last entry of the journal says that the run is over
    owed,      \* history: a caller died before the journal said that the run is
               \* over, and nobody has made the fact or looked at it since
    twice,     \* latch: the step ran while its effect stood
    blank,     \* latch: a reader was given no value
    deaf,      \* latch: the fact was reported gone and is still believed
    lapsed     \* latch: the run was told over on what a dead caller knew, and
               \* that had gone

\* What the death of a caller changes, and what it leaves for the next.
base == <<uses, good, owedOther>>
left == <<resumes, unseen, unseenOther, other, said, page, base>>
death == <<deaths, staged, open, over, owed, lapsed, left>>

\* `write` in proceed: the first entry of a caller that resumes says so.  Any entry
\* but the one that says over opens the run again.
Entry == /\ unseen' = (unseen \/ resumes)
         /\ unseenOther' = (unseenOther \/ resumes)
         /\ resumes' = FALSE
         /\ said' = FALSE
\* The entries say that the fact was made, or looked at.  The begin entry, which
\* comes first, has what a caller that resumes says of every goal fact.
EntrySeen == /\ unseen' = FALSE
             /\ unseenOther' = (unseenOther \/ resumes)
             /\ resumes' = FALSE
             /\ said' = FALSE
vars == <<there, kept, mind, hand, attempts, failures, stale, removals, pc,
          twice, blank, deaf, death>>

\* reportStale, for a believed fact that is reported gone.
AfterReport ==
    IF ~LastReportBelieved /\ stale + 1 >= StaleBudget THEN mind ELSE "absent"

Init ==
    /\ there \in BOOLEAN
    /\ kept \in BOOLEAN
    /\ Findable \/ (there <=> kept)
    \* A run starts by believing what the vault holds and no probe can check.
    /\ mind = IF Findable THEN "unknown" ELSE IF kept THEN "held" ELSE "absent"
    /\ hand = FALSE
    /\ attempts = 0 /\ failures = 0 /\ stale = 0
    /\ removals = 1
    /\ pc = "decide"
    /\ deaths = Deaths
    /\ staged = FALSE /\ open = FALSE /\ over = FALSE /\ owed = FALSE
    /\ resumes = FALSE /\ unseen = FALSE /\ unseenOther = FALSE
    /\ other = "kept" /\ said = FALSE
    /\ page \in {"none", "to open"}
    /\ uses \in BOOLEAN /\ (uses => Findable)
    /\ good = TRUE /\ owedOther = FALSE
    /\ twice = FALSE /\ blank = FALSE /\ deaf = FALSE /\ lapsed = FALSE

\* decide(): end on a spent budget, probe, act, or let the reader have it.
Decide ==
    /\ pc = "decide"
    /\ hand' = FALSE
    /\ pc' \in IF failures >= ProbeBudget \/ stale >= StaleBudget THEN {"failed"}
             ELSE CASE mind = "unknown" -> {"probe"}
                    [] mind = "held"    ->
                         IF page = "to open" THEN {"ask"}
                         ELSE IF ~LooksAtWhatWasLeft \/ ~Findable THEN {"find"}
                         ELSE IF ~unseen /\ ~unseenOther /\ ~resumes THEN {"find"}
                         \* The one declared first, which may be either.
                         ELSE (IF unseen \/ resumes THEN {"probe"} ELSE {}) \cup
                              (IF unseenOther \/ resumes THEN {"look"} ELSE {})
                    [] mind = "absent"  ->
                         IF attempts >= Attempts THEN {"failed"}
                         ELSE IF LooksBeforeUse /\ uses /\ (unseenOther \/ resumes)
                              THEN {"look"}
                         ELSE {"act"}
    /\ UNCHANGED <<there, kept, mind, attempts, failures, stale, removals,
                   twice, blank, deaf, death>>

\* The step runs, and its reply arrives or is lost.  On a fact that has ended it makes
\* nothing, and what it says that it made rests on what a dead caller knew.
OnEnded == uses /\ ~good
Act ==
    /\ pc = "act"
    /\ \/ /\ there' = (there \/ ~OnEnded)
          /\ twice' = (twice \/ there)
          /\ open' = TRUE /\ owed' = (OnEnded /\ owedOther)
          /\ pc' = "stage"
          /\ UNCHANGED <<mind, attempts>>
       \/ /\ attempts' = attempts + 1
          /\ mind' = IF Findable THEN "unknown" ELSE "absent"
          \* What only the reply carried is held by nobody.
          /\ \/ UNCHANGED <<there, twice>>
             \/ /\ Findable /\ ~OnEnded /\ there' = TRUE
                /\ twice' = (twice \/ there)
          /\ pc' = "decide"
          /\ UNCHANGED <<open, owed>>
    /\ Entry
    /\ UNCHANGED <<kept, hand, failures, stale, removals, blank, deaf, deaths,
                   staged, over, lapsed, other, page, base>>

\* commit: the value is staged, the ending is journaled, and `apply` stores the
\* value and drops the stage.
Stage ==
    /\ pc = "stage"
    /\ staged' = TRUE /\ over' = TRUE
    /\ pc' = "journal"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, open, owed, lapsed, left>>
\* The ending says that the fact was made.  One that is adopted is what a dead
\* caller knew, and its entry says that too.
Journal ==
    /\ pc = "journal"
    /\ open' = FALSE /\ mind' = "held"
    /\ pc' = "store"
    /\ unseen' = resumes /\ resumes' = FALSE /\ said' = FALSE
    /\ unseenOther' = (unseenOther \/ resumes)
    /\ UNCHANGED <<there, kept, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, over, owed, lapsed, other,
                   page, base>>
\* The change is refused where the version is gone.  `while (made && !done)`,
\* for the caller that made the value, is in Leases.tla.
Store ==
    /\ pc = "store"
    /\ kept' = (kept \/ over)
    /\ over' = FALSE
    /\ pc' = "unstage"
    /\ UNCHANGED <<there, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, owed, lapsed, left>>
Unstage ==
    /\ pc = "unstage"
    /\ staged' = FALSE
    /\ pc' = "decide"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, open, over, owed, lapsed, left>>

\* A probe answers: from decide ("probe"), also for a fact that is `unseen`, or
\* for a missing value ("fetch").
ProbeFinds ==
    /\ pc \in {"probe", "fetch"} /\ there
    /\ kept' = TRUE /\ mind' = "held"
    /\ pc' = IF pc = "fetch" THEN "refind" ELSE "decide"
    /\ owed' = FALSE
    /\ EntrySeen
    /\ UNCHANGED <<there, hand, attempts, failures, stale, removals, twice, blank,
                   deaf, deaths, staged, open, over, lapsed, other, page, base>>

ProbeFindsNothing ==
    /\ pc \in {"probe", "fetch"} /\ ~there
    /\ kept' = FALSE
    /\ mind' = IF mind = "held" THEN AfterReport ELSE "absent"
    /\ deaf' = (deaf \/ mind' = "held")
    /\ stale' = IF mind = "held" THEN stale + 1 ELSE stale
    /\ pc' = "decide"
    /\ owed' = FALSE
    /\ EntrySeen
    /\ UNCHANGED <<there, hand, attempts, failures, removals, twice, blank, deaths,
                   staged, open, over, lapsed, other, page, base>>

ProbeFails ==
    /\ pc \in {"probe", "fetch"}
    /\ failures' = failures + 1
    /\ mind' = IF FailedProbeSaysNothing THEN mind ELSE "absent"
    /\ pc' = "decide"
    /\ Entry
    /\ UNCHANGED <<there, kept, hand, attempts, stale, removals, twice, blank,
                   deaf, deaths, staged, open, over, owed, lapsed, other, page,
                   base>>

\* The look at the other goal fact, for success or before the step that uses it.  Its
\* begin entry comes first, as in `EntrySeen`.  Where it has ended it is made again.
OtherSeen == good' = TRUE /\ owedOther' = FALSE /\ UNCHANGED uses
LookAtOther ==
    /\ pc = "look"
    /\ OtherSeen
    /\ unseenOther' = FALSE
    /\ unseen' = (unseen \/ resumes)
    /\ resumes' = FALSE /\ said' = FALSE
    /\ pc' = "decide"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   other, page>>

\* The begin entry of a person's step, and the answer `awaiting`.  This caller is done.
Ask ==
    /\ pc = "ask"
    /\ page' = "open"
    /\ pc' = "waiting"
    /\ Entry
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   other, base>>
\* The next caller has the person's answer.  To `isInterrupted` a run that waits is in
\* the middle of nobody's work, so only the journal can say what was still to be seen.
Reply ==
    /\ pc = "waiting"
    /\ page' = "answered"
    /\ pc' = "decide"
    /\ unseen' = (unseen /\ SaysItResumes)
    /\ unseenOther' = (unseenOther /\ SaysItResumes)
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   resumes, other, said, base>>

\* inCustody: `await deps.vault.get(name)`, before a probe and after it.  The value
\* fetched first is that of the fact declared first, which may be either.
Find ==
    /\ pc \in {"find", "refind"}
    /\ hand' = kept
    /\ pc' \in IF kept /\ other # "dropped"
              \* A goal fact is one a probe can find.  The reader of another is a step.
              THEN IF Findable /\ ~said THEN {"say"} ELSE {"give"}
              ELSE (IF kept THEN {}
                    ELSE IF Findable /\ pc = "find" THEN {"fetch"} ELSE {"dropped"})
                   \cup
                   (IF other # "dropped" THEN {}
                    ELSE IF pc = "find" THEN {"fetch other"} ELSE {"refetch other"})
    /\ UNCHANGED <<there, kept, mind, attempts, failures, stale, removals,
                   twice, blank, deaf, death>>

\* The probe for the other value.  It is a look at that fact too.
FetchOther ==
    /\ pc \in {"fetch other", "refetch other"}
    /\ OtherSeen
    /\ other' = "again"
    /\ unseenOther' = FALSE
    /\ unseen' = (unseen \/ resumes)
    /\ resumes' = FALSE /\ said' = FALSE
    /\ pc' = IF pc = "fetch other" THEN "find" ELSE "refind"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   page>>

\* inCustody: `commit(..., { kind: "lost", fact: name })`.
Dropped ==
    /\ pc = "dropped"
    /\ stale' = IF CountDropped THEN stale + 1 ELSE stale
    /\ mind' = IF Findable /\ DroppedIsStillThere THEN mind ELSE AfterReport
    /\ deaf' = (deaf \/ (~Findable /\ mind' = "held"))
    /\ there' = (there /\ Findable)
    /\ pc' = "decide"
    /\ Entry
    /\ UNCHANGED <<kept, hand, attempts, failures, removals, twice, blank,
                   deaths, staged, open, over, owed, lapsed, other, page, base>>

\* `succeed` in drive: the journal is told that the run is over, if it does not say so.
SayOver ==
    /\ pc = "say"
    /\ said' = TRUE
    /\ pc' = "give"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   resumes, unseen, unseenOther, other, page, base>>

\* The reader gets the value: a later step, a page, or the end of the run.
Give ==
    /\ pc = "give"
    /\ blank' = ~(IF GivesWhatItFound THEN hand ELSE kept)
    /\ lapsed' = (owed /\ ~there)
    /\ pc' = "succeeded"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, deaf, deaths, staged, open, over, owed, left>>

\* `isInterrupted`: a caller that comes to a run that is not said to be over goes on
\* from the middle of somebody's work.  Each of the two switches takes one more journal
\* for that of a run that is over, where all is held and nobody is to be asked: one by
\* which every goal fact is seen, and one by which some are not.
TakenForOver ==
    \/ said
    \/ /\ mind = "held" /\ page # "to open"
       /\ IF unseen \/ unseenOther THEN ~BetweenLooksIsNotOver ELSE ~OverOnlyWhenSaid

\* The next call of `advance`: `isInterrupted`, `due` with its claim, and
\* `if (mind.pending !== null)`.  What the controller believes and the budgets it
\* has spent come back from the journal, and so does `unseen`.
Resume ==
    /\ pc = "dead"
    /\ \/ /\ open /\ staged
          /\ pc' = "journal"
          /\ resumes' = TRUE
          /\ UNCHANGED <<there, mind, attempts, open, unseen, unseenOther, said>>
       \* As a reply that is lost.  The entry that says so is the first.
       \/ /\ open /\ ~staged
          /\ open' = FALSE
          /\ attempts' = attempts + 1
          /\ mind' = IF Findable THEN "unknown" ELSE "absent"
          /\ there' = (there /\ Findable)
          /\ pc' = "decide"
          /\ unseen' = TRUE /\ unseenOther' = TRUE /\ said' = FALSE
          /\ UNCHANGED resumes
       \* The claim is an entry.
       \/ /\ ~open /\ staged
          /\ pc' = "store"
          /\ unseen' = TRUE /\ unseenOther' = TRUE /\ said' = FALSE
          /\ UNCHANGED <<there, mind, attempts, open, resumes>>
       \/ /\ ~open /\ ~staged
          /\ pc' = "decide"
          /\ resumes' = ~TakenForOver
          /\ UNCHANGED <<there, mind, attempts, open, unseen, unseenOther, said>>
    /\ UNCHANGED <<kept, hand, failures, stale, removals, twice, blank, deaf,
                   deaths, staged, over, owed, lapsed, other, page, base>>

Run == Decide \/ Act \/ Stage \/ Journal \/ Store \/ Unstage
       \/ ProbeFinds \/ ProbeFindsNothing \/ ProbeFails \/ LookAtOther
       \/ Ask \/ Reply \/ Find \/ FetchOther \/ Dropped \/ SayOver \/ Give \/ Resume

\* The process stops.  Where the journal does not say that the run is over, whoever
\* comes next goes on from the middle of the work, wherever this one died.  One that dies
\* once its page is open leaves what one leaves that has answered.
Die ==
    /\ deaths > 0 /\ pc \notin {"dead", "waiting", "succeeded", "failed"}
    /\ deaths' = deaths - 1
    /\ hand' = FALSE
    /\ resumes' = FALSE
    /\ unseen' = (unseen /\ SaysItResumes)
    /\ unseenOther' = (unseenOther /\ SaysItResumes)
    /\ owed' = (owed \/ ~said)
    /\ owedOther' = (owedOther \/ ~said)
    /\ pc' = "dead"
    /\ UNCHANGED <<there, kept, mind, attempts, failures, stale, removals, twice,
                   blank, deaf, staged, open, over, lapsed, other, said, page,
                   uses, good>>

VaultDrops ==
    /\ kept /\ pc \notin {"succeeded", "failed"}
    /\ kept' = FALSE /\ over' = FALSE
    /\ UNCHANGED <<there, mind, hand, attempts, failures, stale, removals, pc,
                   twice, blank, deaf, deaths, staged, open, owed, lapsed, left>>

VaultDropsOther ==
    /\ other = "kept" /\ pc \notin {"succeeded", "failed"}
    /\ other' = "dropped"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals, pc,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   resumes, unseen, unseenOther, said, page, base>>

\* Only while nobody is at the run.  It may end again after it was made again.
OtherEnds ==
    /\ uses /\ good /\ pc = "dead"
    /\ good' = FALSE
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals, pc,
                   twice, blank, deaf, deaths, staged, open, over, owed, lapsed,
                   resumes, unseen, unseenOther, other, said, page, uses, owedOther>>

EnvironmentRemoves ==
    /\ Findable /\ there /\ removals > 0
    /\ pc \notin {"succeeded", "failed"}
    /\ there' = FALSE /\ removals' = removals - 1
    /\ UNCHANGED <<kept, mind, hand, attempts, failures, stale, pc, twice, blank,
                   deaf, death>>

Next == Run \/ Die \/ VaultDrops \/ VaultDropsOther \/ OtherEnds \/ EnvironmentRemoves
Spec == Init /\ [][Next]_vars /\ WF_vars(Run)

----------------------------------------------------------------------------
\* Rule 1.  The step never runs while its effect stands.
OneEffect == ~twice

\* Rule 2.  Whoever reads the value is given one.
NeverBlank == ~blank

\* Rule 3.  A fact reported gone is not believed any more, also not by a run
\* that ends with that report.
ReportsBelieved == ~deaf

\* Rule 4.  The run ends, whatever the vault keeps dropping.
Ends == <>(pc \in {"succeeded", "failed"})

\* Rule 5.  A run is over only when its journal says so.  Any other run is not told
\* over on what a dead caller knew when that has gone: somebody has looked, or made it
\* again.
NeverLapsed == ~lapsed

\* Shown to be false (the Reach*.cfg files), so that the rules above are
\* checked on runs that get this far.
NeverDroppedAfterProbe == ~(pc = "dropped" /\ there /\ Findable)
NeverFailedOnHeld      == ~(pc = "fetch" /\ there /\ failures > 0)
NeverMadeAgain         == ~(pc = "act" /\ stale > 0)
\* A caller journals, or stores, what a dead one had staged, and it has gone.
NeverAdoptedGone       == ~(pc = "journal" /\ owed /\ ~there)
NeverStoredGone        == ~(pc = "store" /\ owed /\ ~there)
\* A caller looked at the fact and died before it looked at the other, and the fact
\* has gone.
NeverGoneBetweenLooks  == ~(/\ pc = "dead" /\ page # "to open"
                            /\ mind = "held" /\ ~staged /\ ~open
                            /\ ~unseen /\ unseenOther /\ ~there)
\* A caller had one of the two values, died before it fetched the other, and the fact
\* has gone.
NeverGoneBetweenFetches ==
    ~(/\ pc = "dead" /\ page # "to open"
      /\ mind = "held" /\ ~staged /\ ~open /\ kept
      /\ other = "dropped" /\ ~unseen /\ ~unseenOther /\ ~there)
\* A caller died when all was done but to say so, and the fact has gone.
NeverGoneWhenDone      == ~(/\ pc = "dead" /\ page # "to open" /\ ~said
                            /\ mind = "held" /\ ~staged /\ ~open
                            /\ kept /\ other # "dropped"
                            /\ ~unseen /\ ~unseenOther /\ ~there)
\* The step is to run and uses the other goal fact, which a dead caller knew and which
\* has gone.
NeverUsesGone          == ~(/\ pc \in {"look", "act"} /\ mind = "absent"
                            /\ uses /\ ~good /\ owedOther)
\* A run waits for a person with a fact in hand that a dead caller knew and that has gone.
NeverWaitsAndGone      == ~(pc = "waiting" /\ owed /\ ~there)
\* A run that is over is answered for though the fact has gone.
NeverOverAndGone       == ~(pc = "succeeded" /\ said /\ ~there /\ deaths < Deaths)
\* A run that was over has lost a value, and is about to be opened again.
NeverOpenedAgain       == ~(pc = "fetch" /\ said /\ deaths < Deaths)
=============================================================================
