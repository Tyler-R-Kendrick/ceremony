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
(* One caller only; Leases.tla has several.  A lost reply takes effect at  *)
(* once or never; src/kernel/model.ts plays the ones that land late.       *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    Findable,     \* a probe can find the fact and its value from nothing.
                  \* FALSE: no probe can check it, and its value came only in
                  \* the reply, so a dropped value is held by nobody
    Attempts,     \* OperatorDecl.attempts
    ProbeBudget,  \* probeAttempts
    StaleBudget,  \* staleReports

    \* Each switch below is TRUE in the code.  FALSE is a broken variant.
    FailedProbeSaysNothing, \* learn, probe "error": the belief stays
    DroppedIsStillThere,    \* learn, "lost": a findable fact stays believed
    CountDropped,           \* learn, "lost": reportStale spends the budget
    LastReportBelieved,     \* reportStale: the report that ends the run changes
                            \* the belief as every other does
    GivesWhatItFound        \* the reader is given the value inCustody read,
                            \* not one read from the vault again

VARIABLES
    there,     \* the fact holds in the world
    kept,      \* the vault has its value
    mind,      \* what the controller believes: "unknown", "held", "absent"
    hand,      \* the value inCustody read is in the caller's memory
    attempts, failures, stale,   \* budgets spent
    removals,  \* bound: times the environment may still take the fact away
    pc,
    twice,     \* latch: the step ran while its effect stood
    blank,     \* latch: a reader was given no value
    deaf       \* latch: the fact was reported gone and is still believed

vars == <<there, kept, mind, hand, attempts, failures, stale, removals, pc,
          twice, blank, deaf>>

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
    /\ twice = FALSE /\ blank = FALSE /\ deaf = FALSE

\* decide(): end on a spent budget, probe, act, or let the reader have it.
Decide ==
    /\ pc = "decide"
    /\ hand' = FALSE
    /\ pc' = IF failures >= ProbeBudget \/ stale >= StaleBudget THEN "failed"
             ELSE CASE mind = "unknown" -> "probe"
                    [] mind = "held"    -> "find"
                    [] mind = "absent"  -> IF attempts < Attempts THEN "act"
                                           ELSE "failed"
    /\ UNCHANGED <<there, kept, mind, attempts, failures, stale, removals,
                   twice, blank, deaf>>

\* The step runs, and its reply arrives or is lost.
Act ==
    /\ pc = "act"
    /\ \/ /\ there' = TRUE /\ kept' = TRUE /\ mind' = "held"
          /\ twice' = (twice \/ there)
          /\ UNCHANGED attempts
       \/ /\ attempts' = attempts + 1
          /\ mind' = IF Findable THEN "unknown" ELSE "absent"
          \* What only the reply carried is held by nobody.
          /\ \/ UNCHANGED <<there, twice>>
             \/ /\ Findable /\ there' = TRUE
                /\ twice' = (twice \/ there)
          /\ UNCHANGED kept
    /\ pc' = "decide"
    /\ UNCHANGED <<hand, failures, stale, removals, blank, deaf>>

\* A probe answers: from decide ("probe") or for a missing value ("fetch").
ProbeFinds ==
    /\ pc \in {"probe", "fetch"} /\ there
    /\ kept' = TRUE /\ mind' = "held"
    /\ pc' = IF pc = "fetch" THEN "refind" ELSE "decide"
    /\ UNCHANGED <<there, hand, attempts, failures, stale, removals, twice, blank, deaf>>

ProbeFindsNothing ==
    /\ pc \in {"probe", "fetch"} /\ ~there
    /\ kept' = FALSE
    /\ mind' = IF mind = "held" THEN AfterReport ELSE "absent"
    /\ deaf' = (deaf \/ mind' = "held")
    /\ stale' = IF mind = "held" THEN stale + 1 ELSE stale
    /\ pc' = "decide"
    /\ UNCHANGED <<there, hand, attempts, failures, removals, twice, blank>>

ProbeFails ==
    /\ pc \in {"probe", "fetch"}
    /\ failures' = failures + 1
    /\ mind' = IF FailedProbeSaysNothing THEN mind ELSE "absent"
    /\ pc' = "decide"
    /\ UNCHANGED <<there, kept, hand, attempts, stale, removals, twice, blank, deaf>>

\* inCustody: `await deps.vault.get(name)`, before a probe and after it.
Find ==
    /\ pc \in {"find", "refind"}
    /\ hand' = kept
    /\ pc' = IF kept THEN "give"
             ELSE IF Findable /\ pc = "find" THEN "fetch" ELSE "dropped"
    /\ UNCHANGED <<there, kept, mind, attempts, failures, stale, removals,
                   twice, blank, deaf>>

\* inCustody: `commit(..., { kind: "lost", fact: name })`.
Dropped ==
    /\ pc = "dropped"
    /\ stale' = IF CountDropped THEN stale + 1 ELSE stale
    /\ mind' = IF Findable /\ DroppedIsStillThere THEN mind ELSE AfterReport
    /\ deaf' = (deaf \/ (~Findable /\ mind' = "held"))
    /\ there' = (there /\ Findable)
    /\ pc' = "decide"
    /\ UNCHANGED <<kept, hand, attempts, failures, removals, twice, blank>>

\* The reader gets the value: a later step, a page, or the end of the run.
Give ==
    /\ pc = "give"
    /\ blank' = ~(IF GivesWhatItFound THEN hand ELSE kept)
    /\ pc' = "succeeded"
    /\ UNCHANGED <<there, kept, mind, hand, attempts, failures, stale, removals,
                   twice, deaf>>

Run == Decide \/ Act \/ ProbeFinds \/ ProbeFindsNothing \/ ProbeFails
       \/ Find \/ Dropped \/ Give

VaultDrops ==
    /\ kept /\ pc \notin {"succeeded", "failed"}
    /\ kept' = FALSE
    /\ UNCHANGED <<there, mind, hand, attempts, failures, stale, removals, pc,
                   twice, blank, deaf>>

EnvironmentRemoves ==
    /\ Findable /\ there /\ removals > 0
    /\ pc \notin {"succeeded", "failed"}
    /\ there' = FALSE /\ removals' = removals - 1
    /\ UNCHANGED <<kept, mind, hand, attempts, failures, stale, pc, twice, blank, deaf>>

Next == Run \/ VaultDrops \/ EnvironmentRemoves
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

\* Shown to be false (the Reach*.cfg files), so that the rules above are
\* checked on runs that get this far.
NeverDroppedAfterProbe == ~(pc = "dropped" /\ there /\ Findable)
NeverFailedOnHeld      == ~(pc = "fetch" /\ there /\ failures > 0)
NeverMadeAgain         == ~(pc = "act" /\ stale > 0)
=============================================================================
