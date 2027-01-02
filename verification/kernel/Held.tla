-------------------------------- MODULE Held --------------------------------
(***************************************************************************)
(* Several callers of `advance` on ONE run whose journal has a lease of    *)
(* its own: `hold` of storeJournal (src/kernel/store/journal.ts), and what *)
(* `advance` in src/kernel/run.ts does with it.  Leases.tla has the runs   *)
(* whose only leases are in the journal's entries.                         *)
(*                                                                         *)
(* The run needs one key, which one step makes.  Its reply may be lost,    *)
(* and then it is made again.                                              *)
(*                                                                         *)
(* There is no clock.  A lease may end at any moment (Expire), whether its *)
(* holder is dead or only held up: no caller can tell.  A holder that      *)
(* keeps its lease by renewing it is one for which Expire does not happen. *)
(* Only a lease renewed for a step's call lasts, until as much time as a   *)
(* whole lease has passed since the renewal was asked for (Age).           *)
(*                                                                         *)
(* One step here is one transaction of the store, one call on the vault or *)
(* one on the adapter.  README.md in this folder maps actions and          *)
(* variables to the code.                                                  *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Callers,      \* processes; each may call advance any number of times
    MaxLog,       \* bound: entries in the journal

    \* Each switch below is TRUE in the code.  FALSE takes one check out.
    FenceStage,   \* the stage is put by `stage` of storeVault, which asks for the
                  \* lease.  FALSE is `put`, for a vault that has no `stage`
    FenceAppend,  \* `assertFence` in the transaction of an append
    RenewFirst,   \* `held.renew()` between a step's begin entry and its call
    RenewWhole,   \* that renewal gives a whole lease again (`tx.heartbeat`)
    AgeCheck,     \* `renew` rejects when its answer took a whole lease
    ReleaseOwn,   \* `assertFence` before `cancel` in release
    KeepAdopted   \* a caller refused with LeaseLost keeps the stage of its step
                  \* while the journal has no entry in its place

VARIABLES
    holder,    \* who has the store's claim on the run's record, or NoOne
    late,      \* only for the rules: callers whose lease ended by its time
    log,       \* the journal
    staged,    \* the vault's "#staged:" keys
    key,       \* the vault's value of the key
    ver,       \* the version of that value
    \* ---- each caller ----
    pc,
    known,     \* the length of `entries`
    cur        \* the stage it will journal or apply, or NoStage

shared == <<holder, late, log, staged, key, ver>>
vars   == <<shared, pc, known, cur>>

Symmetry == Permutations(Callers)

NoOne   == "-"
\* A stage has the value its caller made: named after its place and its caller.
NoStage == [at |-> 0, by |-> NoOne, over |-> 0]

Entry(kind, c, s) == [kind |-> kind, owner |-> c, stage |-> s]

\* Position of the last entry that is no claim, or 0.
LastAt(l) == LET at == {i \in 1..Len(l) : l[i].kind # "claim"}
             IN IF at = {} THEN 0 ELSE CHOOSE i \in at : \A j \in at : j <= i
\* The last result says the key was made.
Made(l) == LET at == LastAt(l) IN at # 0 /\ l[at].stage # NoStage
Value(s) == <<s.at, s.by>>
NoKey   == Value(NoStage)

UpToDate(c) == Len(log) = known[c]
Holds(c) == holder = c

Init ==
    /\ holder = NoOne
    /\ late = {}
    /\ log = <<>>
    /\ staged = {}
    /\ key = NoKey
    /\ ver = 1
    /\ pc = [c \in Callers |-> "new"]
    /\ known = [c \in Callers |-> 0]
    /\ cur = [c \in Callers |-> NoStage]

Go(c, where) == pc' = [pc EXCEPT ![c] = where]

----------------------------------------------------------------------------
\* `tx.claim`: given only while no lease runs.  A caller told "busy" has done
\* nothing, so it is one that takes no step here.
Take(c) ==
    /\ pc[c] = "new" /\ holder = NoOne
    /\ holder' = c
    /\ late' = late \ {c}
    /\ Go(c, "read")
    /\ UNCHANGED <<log, staged, key, ver, known, cur>>

\* The database's clock has passed the end of the lease.  A lease given anew does
\* not end while its caller is "renewed": less time than it lasts has passed.
Expire ==
    /\ holder # NoOne
    /\ RenewWhole => pc[holder] # "renewed"
    /\ late' = late \cup {holder}
    /\ holder' = NoOne
    /\ UNCHANGED <<log, staged, key, ver, pc, known, cur>>

\* proceed: `entries = (await journal.read()).slice()`, refused to who holds no lease.
Read(c) ==
    /\ pc[c] = "read"
    /\ IF Holds(c)
       THEN known' = [known EXCEPT ![c] = Len(log)] /\ Go(c, "start")
       ELSE UNCHANGED known /\ Go(c, "release")
    /\ UNCHANGED <<shared, cur>>

\* Where the run stands.  Changes that are due are finished; a step whose caller
\* is gone ends as its stage says (stagedBefore), or as a lost reply; otherwise
\* the key is there or is made.  The lease in the last entry is not looked at.
\* The vault is read here and the journal was before: what is staged for the last
\* work may come or go in between, and is what is found now.
Start(c) ==
    /\ pc[c] = "start"
    /\ LET at == LastAt(SubSeq(log, 1, known[c]))
           begun == at # 0 /\ log[at].kind = "begin"
           found == {s \in staged : s.at = at /\ s.by = log[at].owner}
       IN CASE begun ->
                 /\ cur' = [cur EXCEPT ![c] =
                        IF found = {} THEN NoStage ELSE CHOOSE s \in found : TRUE]
                 /\ Go(c, "append")
            [] at # 0 /\ ~begun /\ log[at].stage \in staged ->
                 cur' = [cur EXCEPT ![c] = log[at].stage] /\ Go(c, "claim")
            [] at # 0 /\ ~begun /\ log[at].stage # NoStage /\ log[at].stage \notin staged ->
                 UNCHANGED cur /\ Go(c, "release")
            [] OTHER -> UNCHANGED cur /\ Go(c, "begin")
    /\ UNCHANGED <<shared, known>>

\* An append: the look at the record, the fence and the put are one transaction.
\* `next` is where the caller goes, `refused` where it goes when it is refused.
Append1(c, entry, next, refused) ==
    IF UpToDate(c) /\ (FenceAppend => Holds(c))
    THEN /\ Len(log) < MaxLog
         /\ log' = Append(log, entry)
         /\ known' = [known EXCEPT ![c] = known[c] + 1]
         /\ Go(c, next)
    ELSE UNCHANGED <<log, known>> /\ Go(c, refused)

\* `write({ kind: "claim" })`, and the second look at the stage.
Claim(c) ==
    /\ pc[c] = "claim"
    /\ Append1(c, Entry("claim", c, NoStage), "again", "release")
    /\ UNCHANGED <<holder, late, staged, key, ver, cur>>
Again(c) ==
    /\ pc[c] = "again"
    /\ Go(c, IF cur[c] \in staged THEN "apply" ELSE "start")
    /\ UNCHANGED <<shared, known, cur>>

\* The begin entry of the step.
Begin(c) ==
    /\ pc[c] = "begin"
    /\ Append1(c, Entry("begin", c, NoStage), "begun", "release")
    /\ UNCHANGED <<holder, late, staged, key, ver, cur>>

\* `held.renew()`: the store is asked whether the lease runs, and gives it anew.
Renew(c) ==
    /\ pc[c] = "begun"
    /\ Go(c, IF RenewFirst => Holds(c) THEN "renewed" ELSE "release")
    /\ UNCHANGED <<shared, known, cur>>

\* As much time as a whole lease has passed on the caller's clock since it asked.
Age(c) ==
    /\ pc[c] = "renewed"
    /\ Go(c, "stale")
    /\ UNCHANGED <<shared, known, cur>>

\* The caller compares its clock with when it asked, and calls the adapter.
\* Nothing is awaited in between.
Call(c) ==
    /\ pc[c] \in {"renewed", "stale"}
    /\ Go(c, IF AgeCheck => pc[c] = "renewed" THEN "out" ELSE "release")
    /\ UNCHANGED <<shared, known, cur>>

\* The adapter answers with a key, or its reply is lost.
Reply(c) ==
    /\ pc[c] = "out"
    /\ \E next \in {"made", "lost"} : Go(c, next)
    /\ UNCHANGED <<shared, known, cur>>

\* commit: `stillLast`, which reads the journal as its holder.
StillLast(c) ==
    /\ pc[c] \in {"made", "lost"}
    /\ Go(c, IF ~(UpToDate(c) /\ Holds(c)) THEN "release"
             ELSE IF pc[c] = "made" THEN "stage" ELSE "append")
    /\ cur' = [cur EXCEPT ![c] = NoStage]
    /\ UNCHANGED <<shared, known>>

\* commit: the stage, a call on the vault.  The lease is asked for in its
\* transaction, and a caller that has lost the run changes nothing.
Stage(c) ==
    /\ pc[c] = "stage"
    /\ IF FenceStage => Holds(c)
       THEN /\ LET s == [at |-> known[c], by |-> c, over |-> ver] IN
               staged' = staged \cup {s} /\ cur' = [cur EXCEPT ![c] = s]
            /\ Go(c, "append")
       ELSE UNCHANGED <<staged, cur>> /\ Go(c, "release")
    /\ UNCHANGED <<holder, late, log, key, ver, known>>

\* commit: the end entry.
End(c) ==
    /\ pc[c] = "append"
    /\ Append1(c, Entry("end", c, cur[c]), "sweep",
               IF cur[c].by = c /\ cur[c].at = known[c] THEN "refused" ELSE "release")
    /\ UNCHANGED <<holder, late, staged, key, ver, cur>>

\* commit: refused after staging.  The journal is read again, now by any caller.
Look(c) ==
    /\ pc[c] = "refused"
    /\ LET at == known[c] + 1
           needed == IF Len(log) < at THEN KeepAdopted
                     ELSE /\ log[at].stage = cur[c]
                          /\ \A i \in (at + 1)..Len(log) : log[i].kind = "claim"
       IN Go(c, IF needed THEN "release" ELSE "drop")
    /\ UNCHANGED <<shared, known, cur>>
Drop(c) ==
    /\ pc[c] = "drop"
    /\ staged' = staged \ {cur[c]}
    /\ Go(c, "release")
    /\ UNCHANGED <<holder, late, log, key, ver, known, cur>>

\* commit: what was staged for another ending of this work goes.
Sweep(c) ==
    /\ pc[c] = "sweep"
    /\ staged' = staged \ {s \in staged : s.at = known[c] - 1 /\ s # cur[c]}
    /\ Go(c, IF cur[c] = NoStage THEN "start" ELSE "apply")
    /\ UNCHANGED <<holder, late, log, key, ver, known, cur>>

\* apply: the change over the version the stage names; then the stage goes.
Apply(c) ==
    /\ pc[c] = "apply"
    /\ IF cur[c].over = ver
       THEN key' = Value(cur[c]) /\ ver' = ver + 1
       ELSE UNCHANGED <<key, ver>>
    /\ Go(c, "unstage")
    /\ UNCHANGED <<holder, late, log, staged, known, cur>>
Unstage(c) ==
    /\ pc[c] = "unstage"
    /\ staged' = staged \ {cur[c]}
    /\ Go(c, "start")
    /\ UNCHANGED <<holder, late, log, key, ver, known, cur>>

Forget(c) ==
    /\ Go(c, "new")
    /\ known' = [known EXCEPT ![c] = 0]
    /\ cur' = [cur EXCEPT ![c] = NoStage]

\* advance: the `finally`.  `assertFence` and `cancel` are one transaction, and
\* `cancel` ends the lease that runs, whoever's it is.
Release(c) ==
    /\ pc[c] = "release"
    /\ holder' = IF ReleaseOwn /\ ~Holds(c) THEN holder ELSE NoOne
    /\ Forget(c)
    /\ UNCHANGED <<late, log, staged, key, ver>>

\* A call on the store or the vault rejects, and the caller goes to its `finally`.
Fail(c) ==
    /\ pc[c] \notin {"new", "release", "out"}
    /\ Go(c, "release")
    /\ UNCHANGED <<shared, known, cur>>

\* The process dies and releases nothing, or its release never comes to the store.
Die(c) ==
    /\ pc[c] # "new"
    /\ Forget(c)
    /\ UNCHANGED shared

Step(c) ==
    \/ Take(c) \/ Read(c) \/ Start(c) \/ Claim(c) \/ Again(c) \/ Begin(c)
    \/ Renew(c) \/ Age(c) \/ Call(c) \/ Reply(c) \/ StillLast(c) \/ Stage(c) \/ End(c) \/ Look(c)
    \/ Drop(c) \/ Sweep(c) \/ Apply(c) \/ Unstage(c) \/ Release(c) \/ Fail(c)
    \/ Die(c)

Next == Expire \/ \E c \in Callers : Step(c)
Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Rule 1.  A machine step is called only by who holds the run at that moment.
HolderCalls ==
    [][\A c \in Callers : pc[c] # "out" /\ pc'[c] = "out" => Holds(c)]_vars

\* Rule 2.  Two steps are out only where the lease of one has run out.  So no
\* caller ends another one's lease.
OneStepOut ==
    \A c, d \in Callers :
        c # d /\ pc[c] = "out" /\ pc[d] = "out" => c \in late \/ d \in late

\* Rule 3.  Only who holds the run writes to its journal.
HolderWrites == [][log' # log => log'[Len(log')].owner = holder]_vars

\* Rule 4.  The vault holds the key the journal says was made, or the change that
\* makes it so is still staged where the journal says it is.
VaultFollowsJournal ==
    Made(log) => LET s == log[LastAt(log)].stage IN key = Value(s) \/ s \in staged

\* Rule 5.  Only who holds the run stages.
HolderStages ==
    [][\A s \in staged' \ staged : Holds(s.by)]_vars

\* Shown to be false (the Reach*.cfg files).
NeverTakenOver == ~\E i \in 1..Len(log) : log[i].kind = "claim"
NeverAdopted   == ~\E i \in 1..Len(log) :
                      log[i].stage # NoStage /\ log[i].stage.by # log[i].owner
\* A late caller is refused while the next one is about to journal its stage.
NeverRefusedUnmoved ==
    ~\E c, d \in Callers : /\ c # d
                           /\ pc[c] = "refused" /\ UpToDate(c)
                           /\ pc[d] = "append" /\ Holds(d) /\ cur[d] = cur[c]
\* A late caller comes to its `finally` while the next one's step is out.
NeverReleasedLate ==
    ~\E c, d \in Callers : c # d /\ pc[c] = "release" /\ Holds(d) /\ pc[d] = "out"
\* The answer to a renewal comes when another caller has the run.
NeverAnsweredLate ==
    ~\E c, d \in Callers : c # d /\ pc[c] = "stale" /\ Holds(d)
=============================================================================
