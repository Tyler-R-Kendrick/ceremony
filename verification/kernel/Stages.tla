------------------------------- MODULE Stages -------------------------------
(***************************************************************************)
(* What callers stage for work that has no lease: the answer to a page, and *)
(* a value found missing (`commit` in src/kernel/run.ts).  Any number of    *)
(* callers may stage something at the same place, and each may die.         *)
(* Leases.tla has the work with a lease, where the journal names the one    *)
(* caller there is.                                                         *)
(*                                                                          *)
(* A process is one call of `advance`, and its name is the owner that call  *)
(* makes up.  A place is known by the position of the journal's entry that  *)
(* was the last one when the work began.                                    *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Procs,
    None,
    MaxLog,          \* bound: entries in the journal
    Asked,           \* TRUE: the run begins with a page that is open.
                     \* FALSE: it begins with a result that is journaled
    Loses,           \* a value may be found missing
    Together,        \* calls may overlap.  FALSE: each begins when the one
                     \* before has returned or died
    DiesOvertaken,   \* a caller may also die while it stages, or while it
                     \* clears that away, once another has moved the run on

    \* Each switch below is TRUE in the code.  FALSE is a broken variant.
    KeepsOthers,     \* enlist: the others stay on the list
    LooksForLost,    \* sweepLost: a stage nobody would come across is looked for
    ListLast,        \* sweep: the list goes after the stages it names
    ClaimsFirst,     \* sweepLost: the journal moves on before a stage goes
    ComparesList     \* delist: the list goes only over the version it read

VARIABLES
    log,       \* the journal: [kind, stage]
    stages,    \* the vault's `#staged:...:<owner>` keys: <<place, owner>>
    lists,     \* the vault's `#staged:...` keys that list callers, by place
    ver,       \* the versions of those lists
    pc,
    known,     \* the length of a caller's `entries`
    at,        \* the place a caller is at
    key,       \* the stage its entry names, or None
    left,      \* `sweep`: the stages still to be looked at
    seen,      \* `enlist` and `delist`: the version, and the list
    then,      \* where a caller goes after `sweep`
    applied,   \* history: the stages whose changes were made
    ended      \* history: the last call to return had run to its end

vars == <<log, stages, lists, ver, pc, known, at, key, left, seen, then,
          applied, ended>>

Places == 1..MaxLog
Keys == Places \X Procs
Gone == {"new", "dead", "returned"}
Active(p) == pc[p] \notin Gone
Entry(kind, stage) == [kind |-> kind, stage |-> stage]

\* The last entry that is not a claim.
LastOf(l) ==
    CHOOSE i \in 1..Len(l) :
        /\ l[i].kind # "claim"
        /\ \A j \in (i + 1)..Len(l) : l[j].kind = "claim"

Init ==
    /\ log = <<Entry(IF Asked THEN "begin" ELSE "end", None)>>
    /\ stages = {}
    /\ lists = [i \in Places |-> {}]
    /\ ver = [i \in Places |-> 0]
    /\ pc = [p \in Procs |-> "new"]
    /\ known = [p \in Procs |-> 0]
    /\ at = [p \in Procs |-> 1]
    /\ key = [p \in Procs |-> None]
    /\ left = [p \in Procs |-> {}]
    /\ seen = [p \in Procs |-> [ver |-> 0, list |-> {}]]
    /\ then = [p \in Procs |-> "none"]
    /\ applied = {}
    /\ ended = FALSE

Goto(p, where) == pc' = [pc EXCEPT ![p] = where]
\* A change of a list: every one gives it a new version, but that nothing is
\* deleted.
SetList(i, new) ==
    /\ lists' = [lists EXCEPT ![i] = new]
    /\ ver' = [ver EXCEPT ![i] = IF new = {} /\ lists[i] = {} THEN @ ELSE @ + 1]
\* `journal.append`: refused unless the caller has seen the last entry.
Last(p) == Len(log) = known[p]
Append1(p, entry) ==
    /\ Len(log) < MaxLog
    /\ log' = Append(log, entry)
    /\ known' = [known EXCEPT ![p] = @ + 1]
Refused(p) ==
    /\ ~Last(p)
    /\ Goto(p, "returned")
    /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, seen, then,
                   applied, ended>>

-----------------------------------------------------------------------------
\* The start of `proceed`.
Read(p) ==
    /\ pc[p] = "new"
    /\ Together \/ \A q \in Procs : ~Active(q)
    /\ known' = [known EXCEPT ![p] = Len(log)]
    /\ ended' = FALSE
    /\ LET i == LastOf(log)
           last == log[i]
       IN  IF last.kind = "begin"
           THEN /\ at' = [at EXCEPT ![p] = i]
                /\ Goto(p, "pending")
                /\ UNCHANGED <<key, then>>
           ELSE /\ key' = [key EXCEPT ![p] = last.stage]
                \* The place of the work this result ended.
                /\ at' = [at EXCEPT ![p] = IF i = 1 THEN 1 ELSE i - 1]
                /\ then' = [then EXCEPT ![p] = "lost"]
                /\ Goto(p, IF last.stage # None /\ last.stage \in stages
                           THEN "claimDue"
                           ELSE IF i = 1 THEN "lost" ELSE "sweep")
    /\ UNCHANGED <<log, stages, lists, ver, left, seen, applied>>

\* `if (due !== undefined)` in `drive`.
ClaimDue(p) ==
    /\ pc[p] = "claimDue"
    /\ \/ Refused(p)
       \/ /\ Last(p)
          /\ Append1(p, Entry("claim", None))
          /\ Goto(p, "applyDue")
          /\ UNCHANGED <<stages, lists, ver, at, key, left, seen, then,
                         applied, ended>>

\* `apply`; its changes of values are in Leases.tla.
Apply(p) ==
    /\ pc[p] \in {"apply", "applyDue"}
    /\ stages' = stages \ {key[p]}
    /\ applied' = applied \cup ({key[p]} \cap stages)
    /\ Goto(p, IF pc[p] = "apply" THEN "go" ELSE "sweep")
    /\ UNCHANGED <<log, lists, ver, known, at, key, left, seen, then, ended>>

-----------------------------------------------------------------------------
\* `sweep`, for the place at[p] and the stage key[p], which stays.
SweepLook(p) ==
    /\ pc[p] = "sweep"
    /\ left' = [left EXCEPT ![p] = lists[at[p]] \ {p}]
    /\ IF ListLast
       THEN UNCHANGED <<lists, ver>>
       ELSE SetList(at[p], {})
    /\ Goto(p, "sweepDrop")
    /\ UNCHANGED <<log, stages, known, at, key, seen, then, applied, ended>>
SweepDrop(p) ==
    /\ pc[p] = "sweepDrop"
    /\ \E who \in left[p] :
        /\ stages' = stages \ ({<<at[p], who>>} \ {key[p]})
        /\ left' = [left EXCEPT ![p] = @ \ {who}]
    /\ UNCHANGED <<log, lists, ver, pc, known, at, key, seen, then, applied,
                   ended>>
SweepList(p) ==
    /\ pc[p] = "sweepDrop"
    /\ left[p] = {}
    /\ SetList(at[p], {})
    /\ Goto(p, then[p])
    /\ UNCHANGED <<log, stages, known, at, key, left, seen, then, applied,
                   ended>>

\* `sweepLost`: from the last result to the end of the journal.
SweepLost(p) ==
    /\ pc[p] = "lost"
    /\ LET listed == {i \in LastOf(SubSeq(log, 1, known[p]))..known[p] :
                        LooksForLost /\ lists[i] # {}}
       IN  IF listed = {}
           THEN /\ Goto(p, "go")
                /\ UNCHANGED <<log, known, at, key, then>>
           ELSE \E i \in listed :
                /\ \A j \in listed : i <= j
                /\ at' = [at EXCEPT ![p] = i]
                /\ key' = [key EXCEPT ![p] = None]
                /\ then' = [then EXCEPT ![p] = "lost"]
                /\ IF i = known[p] /\ ClaimsFirst
                   THEN IF Last(p)
                        THEN /\ Append1(p, Entry("claim", None))
                             /\ Goto(p, "sweep")
                        ELSE /\ Goto(p, "returned")
                             /\ UNCHANGED <<log, known>>
                   ELSE /\ Goto(p, "sweep")
                        /\ UNCHANGED <<log, known>>
    /\ UNCHANGED <<stages, lists, ver, left, seen, applied, ended>>

-----------------------------------------------------------------------------
\* `if (mind.pending !== null)`, for a person's step: what another caller staged
\* is taken; without it this call brings an answer, or returns "awaiting".
Pending(p) ==
    /\ pc[p] = "pending"
    /\ LET found == {who \in lists[at[p]] \ {p} : <<at[p], who>> \in stages}
       IN  \/ /\ found # {}
              /\ \E who \in found : key' = [key EXCEPT ![p] = <<at[p], who>>]
              /\ Goto(p, "commit")
           \/ /\ found = {}
              /\ key' = key
              /\ Goto(p, "enlist") \/ Goto(p, "returned")
    /\ UNCHANGED <<log, stages, lists, ver, known, at, left, seen, then,
                   applied, ended>>

\* The main loop: the run is over, or goes on some other way, or lacks a value.
Finish(p) ==
    /\ pc[p] = "go"
    /\ Goto(p, "returned")
    /\ ended' = TRUE
    /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, seen, then,
                   applied>>
GoOn(p) ==
    /\ pc[p] = "go"
    /\ \/ Refused(p)
       \/ /\ Last(p)
          /\ Append1(p, Entry("end", None))
          /\ UNCHANGED <<stages, lists, ver, pc, at, key, left, seen, then,
                         applied, ended>>
Lose(p) ==
    /\ pc[p] = "go"
    /\ Loses
    /\ known[p] < MaxLog
    /\ at' = [at EXCEPT ![p] = known[p]]
    /\ Goto(p, "enlist")
    /\ UNCHANGED <<log, stages, lists, ver, known, key, left, seen, then,
                   applied, ended>>

-----------------------------------------------------------------------------
\* `enlist` and `delist` read the version first and the list after it.
LookVersion(p) ==
    /\ pc[p] \in {"enlist", "delist"}
    /\ seen' = [seen EXCEPT ![p].ver = ver[at[p]]]
    /\ Goto(p, IF pc[p] = "enlist" THEN "enlistRead" ELSE "delistRead")
    /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, then,
                   applied, ended>>
LookList(p) ==
    /\ pc[p] \in {"enlistRead", "delistRead"}
    /\ seen' = [seen EXCEPT ![p].list = lists[at[p]]]
    /\ Goto(p, IF pc[p] = "enlistRead" THEN "enlistLast" ELSE "delistPut")
    /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, then,
                   applied, ended>>
\* `stillLast`.
StillLast(p) ==
    /\ pc[p] = "enlistLast"
    /\ \/ Refused(p)
       \/ /\ Last(p)
          /\ Goto(p, "enlistPut")
          /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, seen,
                         then, applied, ended>>
\* The vault compares versions: `put` in src/kernel/store/vault.ts.
Enlist(p) ==
    /\ pc[p] = "enlistPut"
    /\ IF ver[at[p]] = seen[p].ver
       THEN /\ SetList(at[p], IF KeepsOthers THEN seen[p].list \cup {p}
                                             ELSE {p})
            /\ Goto(p, "stage")
       ELSE /\ Goto(p, "enlist")
            /\ UNCHANGED <<lists, ver>>
    /\ UNCHANGED <<log, stages, known, at, key, left, seen, then, applied,
                   ended>>
Stage(p) ==
    /\ pc[p] = "stage"
    /\ stages' = stages \cup {<<at[p], p>>}
    /\ key' = [key EXCEPT ![p] = <<at[p], p>>]
    /\ Goto(p, "commit")
    /\ UNCHANGED <<log, lists, ver, known, at, left, seen, then, applied,
                   ended>>

\* `needed` in `commit`: another caller has journaled this very stage, and its
\* changes may not all be made.
Needed(p) ==
    /\ log[at[p] + 1].stage = key[p]
    /\ \A i \in (at[p] + 2)..Len(log) : log[i].kind = "claim"

\* `write` in `commit`, and its `catch`.
Commit(p) ==
    /\ pc[p] = "commit"
    /\ IF Last(p)
       THEN /\ Append1(p, Entry("end", key[p]))
            /\ then' = [then EXCEPT ![p] = "apply"]
            /\ Goto(p, "sweep")
       ELSE /\ Goto(p, IF key[p] = <<at[p], p>> /\ ~Needed(p)
                         THEN "unstage" ELSE "returned")
            /\ UNCHANGED <<log, known, then>>
    /\ UNCHANGED <<stages, lists, ver, at, key, left, seen, applied, ended>>
Unstage(p) ==
    /\ pc[p] = "unstage"
    /\ stages' = stages \ {key[p]}
    /\ Goto(p, "delist")
    /\ UNCHANGED <<log, lists, ver, known, at, key, left, seen, then, applied,
                   ended>>
Delist(p) ==
    /\ pc[p] = "delistPut"
    /\ IF p \notin seen[p].list
       THEN /\ Goto(p, "returned")
            /\ UNCHANGED <<lists, ver>>
       ELSE IF ver[at[p]] = seen[p].ver \/ ~ComparesList
       THEN /\ SetList(at[p], seen[p].list \ {p})
            /\ Goto(p, "returned")
       ELSE /\ Goto(p, "delist")
            /\ UNCHANGED <<lists, ver>>
    /\ UNCHANGED <<log, stages, known, at, key, left, seen, then, applied,
                   ended>>

-----------------------------------------------------------------------------
Staging == {"enlistPut", "stage", "commit", "unstage", "delist", "delistRead",
            "delistPut"}
Die(p) ==
    /\ Active(p)
    /\ DiesOvertaken \/ Last(p) \/ pc[p] \notin Staging
    /\ Goto(p, "dead")
    /\ UNCHANGED <<log, stages, lists, ver, known, at, key, left, seen, then,
                   applied, ended>>

Next ==
    \E p \in Procs :
        \/ Read(p) \/ ClaimDue(p) \/ Apply(p)
        \/ SweepLook(p) \/ SweepDrop(p) \/ SweepList(p) \/ SweepLost(p)
        \/ Pending(p) \/ Finish(p) \/ GoOn(p) \/ Lose(p)
        \/ LookVersion(p) \/ LookList(p) \/ StillLast(p) \/ Enlist(p)
        \/ Stage(p) \/ Commit(p) \/ Unstage(p) \/ Delist(p)
        \/ Die(p)

Spec == Init /\ [][Next]_vars
Symmetry == Permutations(Procs)

-----------------------------------------------------------------------------
\* Once a run has ended and nobody is at it, nothing of it is staged.
NothingLeft ==
    (ended /\ \A p \in Procs : ~Active(p))
        => stages = {} /\ \A i \in Places : lists[i] = {}

\* What the last result names is there until its changes are made.
NamedIsThere ==
    LET last == log[LastOf(log)]
    IN  last.stage = None \/ last.stage \in stages \cup applied

\* Not rules: they show how far the runs go.
NeverThreeStaged == Cardinality(stages) < 3
NeverEndedAfterThree ==
    ~(ended /\ Cardinality({p \in Procs : pc[p] = "dead"}) = 3)
=============================================================================
