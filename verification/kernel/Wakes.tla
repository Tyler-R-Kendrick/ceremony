-------------------------------- MODULE Wakes --------------------------------
(***************************************************************************)
(* ONE run in a store and the outbox entries that wake it: wakeRuns        *)
(* (src/kernel/store/wakes.ts) under deliverContinuations                  *)
(* (src/server/commands.ts), with other callers of `advance` beside it.    *)
(*                                                                         *)
(* The run waits, for a person's answer until a deadline or for the end of *)
(* a rest its provider asked for.  Then it works, and waits once more or   *)
(* is over.  Whoever goes on with a run that is over may open it again, as *)
(* its vault may have lost what it made.  How it works is in Held.tla.     *)
(* Here only counts whether it is left in the middle, or past its moment,  *)
(* or with an answer nobody has journaled, with nobody to go on with it.   *)
(*                                                                         *)
(* The host may delete the journal of a run whose record says that it is   *)
(* over.  A run that is begun anew under its name is not played here.      *)
(*                                                                         *)
(* There is no clock.  A moment may come for the store and for the caller  *)
(* in any order, and a lease may end whenever its holder has not renewed   *)
(* it.  One step here is one transaction of the store.  README.md in this  *)
(* folder maps actions and variables to the code.                          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Passes,       \* passes over the outbox; each delivers entry after entry
    Callers,      \* other callers of advance, with an answer or without
    Waits,        \* bound: how often the run waits
    Agains,       \* bound: entries that wake it once more, at one time
    Works,        \* bound: entries of its work, at one time.  One is that of the present
                  \* work, any other one that a pass has still, or left, of work done
    Values,       \* bound: whether the answers of callers have values, for the vault

    \* Each switch below is TRUE in the code.  FALSE takes one check out.
    WithEntry,    \* the entry of a wait is made in the transaction that names it
    LooksFirst,   \* the first entry of a wait does nothing once the run has left it
    ArmFirst,     \* `wakeAgain` comes before `go`
    KeepsUnmoved, \* the entry it made stays where the run was busy or its clock behind
    LeavesInUse,  \* `wakeAgain` takes no entry that is pending
    LeavesClaimed,\* `resolve` claims the entry it closes
    LooksOver,    \* no entry does anything once the record says the run is over
    LooksThere,   \* no entry does anything where the journal it is about is deleted
    Reopens,      \* an entry added to the journal takes that back
    UndoneOnly,   \* after a `go` that failed, it closes it only if nothing was done
    WithWork,     \* the work of a run has an entry from the transaction that begins it on
    OwnName,      \* that entry has a name no other work of the run had
    WithAnswer,   \* an answer is put in the vault only once there is an entry for that
    ClosesMade,   \* that entry is closed in the transaction that journals the answer
    OnlyNext,     \* a rest is a wait only where the step to do next is the one it is for
    LooksWork,    \* the entry of some work does nothing once that is done
    Closes,       \* it is closed in the transaction in which the work is done
    DropsFirst,   \* what a host keeps for the run alone goes before the record says that
                  \* the run is over

    \* Two assumptions, TRUE where the rules hold.
    Quick,        \* before the entry it made is due, a pass has the run's lease, and
                  \* has opened the run again if its record says that it is over, and
                  \* a caller has put the answer it has in the vault
    CallersLive   \* a caller that is no pass does not stop in the middle of work

VARIABLES
    at, st,       \* the journal: which wait, and "waits", "mid", "over" or "deleted"
    came,         \* the moment of this wait has come by the clock of the run
    noted,        \* the record says that the run is over
    named,        \* only without WithEntry: the entry of this wait is made
    work,         \* the entry of the work the run is in the middle of, or NoWork
    keeps,        \* the vault has what the host keeps for the run alone, until it is over
    given,        \* an answer to this wait is in the vault and not in the journal
    ent,          \* the outbox: the entries that are pending
    claim,        \* who has the store's claim on an entry, or NoOne
    holder,       \* who has the store's claim on the run, or NoOne
    \* ---- each process ----
    pc,
    e,            \* the entry it delivers, and the wait that one is about
    moved,        \* the journal has grown since it was read before `go`
    old           \* only for the rules: what it delivers was of no use when it began

run    == <<at, st, came, noted, named, work, keeps, given>>
box    == <<ent, claim>>
own    == <<e, moved, old>>
vars   == <<run, box, holder, pc, own>>

Procs == Passes \cup Callers
NoOne == "-"
Dead  == "dead"  \* had the claim and will not do anything with it
\* An entry is the first of a wait, that of some work, or one of those that wake the
\* run once more.  In the code work and each of the last have names of their own; here
\* a few are used again, once nobody has anything to do with them any more.
FirstOf(n) == <<"first", n>>
Firsts == {FirstOf(n) : n \in 1..Waits}
More   == {<<"again", n>> : n \in 1..Agains}
NoWork == <<"none", 0>>
Ids    == Firsts \cup More \cup Works
First(x) == x \in Firsts

\* `by` made it: nobody else makes it anew while it is pending.  So where the
\* maker finds another name there, it finds another revision.
None == [is |-> FALSE, due |-> FALSE, by |-> NoOne, about |-> 0]
\* An entry that is nobody's may be due at any moment, and nothing holds that up.  So
\* it is due from the start: a pass that comes later is one that comes when it is due.
Made(p, n) == [is |-> TRUE, due |-> p = NoOne, by |-> p, about |-> n]
\* Its maker has no use for it any more.
Left(entry) == IF entry.is THEN [entry EXCEPT !.by = NoOne, !.due = TRUE] ELSE entry
Pending(x) == ent[x].is

Idle == [x |-> FirstOf(1), about |-> 0]
Now == <<at, st>>

Init ==
    /\ at = 1 /\ st = "waits" /\ came = FALSE /\ noted = FALSE /\ named = TRUE
    /\ work = NoWork /\ keeps = TRUE /\ given = FALSE
    /\ ent = [x \in Ids |-> IF x = FirstOf(1) THEN Made(NoOne, 1) ELSE None]
    /\ claim = [x \in Ids |-> NoOne]
    /\ holder = NoOne
    /\ pc = [p \in Procs |-> "idle"]
    /\ e = [p \in Procs |-> Idle]
    /\ moved = [p \in Procs |-> FALSE]
    /\ old = [p \in Procs |-> FALSE]

Go(p, where) == pc' = [pc EXCEPT ![p] = where]
\* States that differ only in what nobody asks for any more are made the same: what
\* a process knew that has stopped, and which of the waits before this one an
\* entry is about.
Knows(p, x, n) == e' = [e EXCEPT ![p] = [x |-> x, about |-> n]]
Unseen(p) == /\ moved' = [moved EXCEPT ![p] = FALSE]
             /\ old' = [old EXCEPT ![p] = FALSE]
Stop(p, box1) ==
    /\ Go(p, "idle")
    /\ Knows(p, Idle.x, Idle.about)
    /\ Unseen(p)
    /\ ent' = [x \in Ids |-> IF box1[x].by = p THEN Left(box1[x]) ELSE box1[x]]

\* The length of the journal changes.  Only a pass that has looked asks later.
Grows == moved' = [p \in Procs |-> p \in Passes /\ pc[p] \in {"arm", "go", "in", "said", "failed"}]

\* closeWake, closeMade and resolve: these entries are closed, but for those that a
\* pass is delivering just then.
Closed(box1, xs) ==
    [x \in Ids |-> IF x \in xs /\ (LeavesClaimed => claim[x] = NoOne) THEN None ELSE box1[x]]
\* wakeForWork, in the transaction of the journal entry that begins the work.
Begins(box1) ==
    IF ~WithWork THEN work' = NoWork /\ ent' = box1
    ELSE LET same == {x \in Works : box1[x].is}
             free == {x \in Works : /\ ~box1[x].is /\ claim[x] = NoOne
                                    /\ \A p \in Procs : e[p].x # x}
         IN IF ~OwnName /\ same # {}
            THEN \E x \in same : work' = x /\ ent' = box1
            ELSE \E x \in free : work' = x /\ ent' = [box1 EXCEPT ![x] = Made(NoOne, 0)]
\* closeWake, in the transaction of the journal entry or the mark that ends the work.
WorkDone == IF Closes THEN Closed(ent, {work}) ELSE ent
\* What a caller made for the answer it had is no use to it once that is journaled.
Answered(p) ==
    LET mine == {x \in More : p \in Callers /\ ent[x].by = p}
        left == IF ClosesMade THEN Closed(ent, mine) ELSE ent
    IN [x \in Ids |-> IF x \in mine THEN Left(left[x]) ELSE left[x]]

----------------------------------------------------------------------------
\* Time.  The moment comes for the callers, and for an entry by the store's clock.
Come == /\ st = "waits" /\ ~came /\ came' = TRUE
        /\ UNCHANGED <<at, st, noted, named, work, keeps, given, box, holder, pc, own>>
Due(x) ==
    /\ Pending(x) /\ ~ent[x].due
    /\ Quick => ~\E p \in Passes : /\ ent[x].by = p
                                   /\ pc[p] = "go" \/ (pc[p] = "in" /\ noted)
    /\ Quick => ~\E c \in Callers : ent[x].by = c /\ pc[c] = "gives"
    /\ ent' = [ent EXCEPT ![x].due = TRUE]
    /\ UNCHANGED <<run, claim, holder, pc, own>>
\* The claim of an entry lasts half a minute, and nobody renews it.
ClaimEnds(x) ==
    /\ claim[x] # NoOne
    /\ claim' = [claim EXCEPT ![x] = NoOne]
    /\ UNCHANGED <<run, ent, holder, pc, own>>
\* A holder that works on renews its lease; one held up may lose it all the same.
Working(p) == pc[p] = "in" /\ holder = p /\ st = "mid"
LeaseEnds ==
    /\ holder # NoOne
    /\ CallersLive => ~(holder \in Callers /\ Working(holder))
    /\ holder' = NoOne
    /\ UNCHANGED <<run, box, pc, own>>

----------------------------------------------------------------------------
\* deliverContinuations: the transaction that looks at an entry and claims it.
\* wakeOf looks at it once more, and has from it what the entry is about.
Claim(p, x) ==
    /\ pc[p] = "idle"
    /\ Pending(x) /\ ent[x].due /\ claim[x] = NoOne
    /\ claim' = [claim EXCEPT ![x] = p]
    /\ Knows(p, x, ent[x].about)
    /\ old' = [old EXCEPT ![p] = IF First(x) THEN Now # <<ent[x].about, "waits">>
                                    ELSE IF x \in Works THEN x # work
                                    ELSE noted \/ st = "deleted"]
    /\ Go(p, "look")
    /\ UNCHANGED <<run, ent, holder, moved>>

\* The record of the run is read: its journal, and whether it is over.  Where there
\* is no record the journal is empty, so nothing in it says that the wait was left.
Look(p) ==
    /\ pc[p] = "look"
    /\ moved' = [moved EXCEPT ![p] = FALSE]
    /\ Go(p, IF \/ LooksOver /\ noted
                \/ LooksThere /\ st = "deleted"
                \/ /\ First(e[p].x) /\ LooksFirst
                   /\ st # "deleted" /\ Now # <<e[p].about, "waits">>
                \/ e[p].x \in Works /\ LooksWork /\ e[p].x # work
             THEN "mark" ELSE IF ArmFirst THEN "arm" ELSE "go")
    /\ UNCHANGED <<run, box, holder, e, old>>

\* wakeAgain: the first entry that is not in use, all in one transaction.
Arm(p) ==
    /\ pc[p] = "arm"
    /\ LET free == {n \in 1..Agains : /\ LeavesInUse => ~Pending(<<"again", n>>)
                                      /\ claim[<<"again", n>>] = NoOne}
       IN /\ free # {}
          /\ LET n == CHOOSE n \in free : \A m \in free : n <= m IN
             ent' = [ent EXCEPT ![<<"again", n>>] = Made(p, e[p].about)]
    /\ Go(p, "go")
    /\ UNCHANGED <<run, claim, holder, own>>

\* A pass that only has to mark what it delivers asks for nothing else it knew.
Leaves(p, where) ==
    ent' = IF where \in {"mark", "giveup"}
           THEN [x \in Ids |-> IF ent[x].by = p THEN Left(ent[x]) ELSE ent[x]] ELSE ent
\* Where a pass goes when advance has answered.
After(p, kept) == IF p \in Callers THEN "idle"
                  ELSE IF kept /\ KeepsUnmoved THEN "mark" ELSE "resolve"

\* `go`: advance takes the run, or is told "busy".  A caller that is no pass and is
\* told so may ask for the run to be woken.
Take(p) ==
    /\ pc[p] = IF p \in Callers THEN "idle" ELSE "go"
    /\ IF holder = NoOne
       THEN holder' = p /\ Go(p, "in") /\ UNCHANGED <<ent, moved>>
       ELSE LET where == IF p \in Callers THEN "asks" ELSE After(p, TRUE) IN
            /\ UNCHANGED holder
            /\ Go(p, where) /\ Leaves(p, where)
            /\ moved' = [moved EXCEPT ![p] = FALSE]
    /\ old' = [old EXCEPT ![p] = FALSE]
    /\ UNCHANGED <<run, claim, e>>

\* wakeAfterLease: an entry that is not in use, about the run wherever it is.  No wait
\* has the number 0.  Its maker does not come back to it, so it is nobody's.  The run
\* may be anywhere by now.  A caller that leaves it at "busy" is one that dies here.
Ask(c) ==
    /\ pc[c] = "asks"
    /\ LET free == {n \in 1..Agains : ~Pending(<<"again", n>>) /\ claim[<<"again", n>>] = NoOne}
       IN /\ free # {}
          /\ LET n == CHOOSE n \in free : \A m \in free : n <= m IN
             ent' = [ent EXCEPT ![<<"again", n>>] = Made(NoOne, 0)]
    /\ Go(c, "idle")
    /\ UNCHANGED <<run, claim, holder, own>>

\* `Held.answering`: a caller has the person's answer, with values.  It is about to
\* put them in the vault, and makes an entry before that.
Answering(c) ==
    /\ Values /\ pc[c] = "in" /\ holder = c /\ st = "waits" /\ named /\ ~given
    /\ IF ~WithAnswer THEN ent' = ent
       ELSE LET free == {n \in 1..Agains : ~Pending(<<"again", n>>) /\ claim[<<"again", n>>] = NoOne}
            IN /\ free # {}
               /\ LET n == CHOOSE n \in free : \A m \in free : n <= m IN
                  ent' = [ent EXCEPT ![<<"again", n>>] = Made(c, 0)]
    /\ Go(c, "gives")
    /\ UNCHANGED <<run, claim, holder, own>>
\* The stage in the vault, which asks for no lease.  A caller that has lost the run
\* may still get there.
Give(c) ==
    /\ pc[c] = "gives"
    /\ given' = TRUE
    /\ Go(c, "in")
    /\ UNCHANGED <<at, st, came, noted, named, work, keeps, box, holder, own>>

\* The journal entry that ends a wait.  A caller may have the person's answer, or
\* anybody finds the one that a dead caller had.  One that puts an answer to this wait
\* in the vault after that has left it for nobody: Stages.tla has what becomes of it.
Leave(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "waits" /\ named
    /\ came \/ given \/ p \in Callers
    /\ st' = "mid" /\ came' = FALSE /\ given' = FALSE
    /\ Begins(Answered(p))
    /\ pc' = [q \in Procs |-> IF pc[q] = "gives" THEN "in" ELSE pc[q]]
    /\ Grows
    /\ UNCHANGED <<at, noted, named, keeps, claim, holder, e, old>>

\* The journal entry that names the next moment, with its entry in the outbox.
Wait(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "mid" /\ at < Waits
    /\ st' = "waits" /\ at' = at + 1 /\ came' = FALSE /\ named' = WithEntry
    /\ work' = NoWork
    /\ LET left == WorkDone IN
       ent' = [x \in Ids |-> IF x = FirstOf(at + 1) /\ WithEntry
                             THEN Made(NoOne, at + 1) ELSE [left[x] EXCEPT !.about = 0]]
    /\ e' = [q \in Procs |-> [e[q] EXCEPT !.about = 0]]
    /\ Grows
    /\ UNCHANGED <<noted, keeps, given, claim, holder, pc, old>>
Name(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "waits" /\ ~named
    /\ named' = TRUE
    /\ ent' = [ent EXCEPT ![FirstOf(at)] = Made(NoOne, at)]
    /\ UNCHANGED <<at, st, came, noted, work, keeps, given, claim, holder, pc, own>>
\* A step ends for good and its provider asks to be left alone.  The run waits for
\* nobody: what it does next is another step, or to fail.  Taken for a wait, it would
\* have an entry for the moment the rest ends, which may be a day away.
Rested(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "mid"
    /\ IF OnlyNext THEN UNCHANGED <<work, ent>> ELSE work' = NoWork /\ ent' = WorkDone
    /\ Grows
    /\ UNCHANGED <<at, st, came, noted, named, keeps, given, claim, holder, pc, e, old>>
End(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "mid"
    /\ st' = "over"
    /\ Grows
    /\ UNCHANGED <<at, came, noted, named, work, keeps, given, box, holder, pc, e, old>>
\* The host drops what it keeps for the run alone, as a secret a person has entered.
\* The vault asks for no lease.
Drop(p) ==
    /\ pc[p] \in IF DropsFirst THEN {"in"} ELSE {"in", "said"}
    /\ st = "over" /\ keeps /\ keeps' = FALSE
    /\ UNCHANGED <<at, st, came, noted, named, work, given, box, holder, pc, own>>
\* `Held.ended`: all that the run made is in the vault, and the record says that the
\* run is over, if it did not before.  Then advance has only to answer.
Note(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "over"
    /\ DropsFirst => ~keeps
    /\ noted' = TRUE
    /\ work' = NoWork /\ ent' = WorkDone
    /\ Go(p, "said")
    /\ UNCHANGED <<at, st, came, named, keeps, given, claim, holder, own>>
\* The vault has lost what the run made, and the journal is told so.  An entry
\* that was of no use to a run that was over is of use to one that is open.
Reopen(p) ==
    /\ pc[p] = "in" /\ holder = p /\ st = "over"
    /\ st' = "mid" /\ noted' = (noted /\ ~Reopens) /\ keeps' = TRUE
    /\ IF work = NoWork THEN Begins(ent) ELSE UNCHANGED <<work, ent>>
    /\ old' = [q \in Procs |-> old[q] /\ e[q].x \notin More]
    /\ Grows
    /\ UNCHANGED <<at, came, named, given, claim, holder, pc, e>>

\* The host deletes the journal, and the mark with it.  It has been told that the
\* run is over, and may have taken what that made.  Whoever has the run still
\* cannot add an entry to what it has read, and is told so (Reject).
Delete ==
    /\ st = "over" /\ noted
    /\ st' = "deleted" /\ noted' = FALSE
    /\ Grows
    /\ UNCHANGED <<at, came, named, work, keeps, given, box, holder, pc, e, old>>

\* advance answers: it has noted that the run is over, or the run waits for a moment that had not come when
\* the clock was read.  It gives the run up.  One that has lost the run by then, or
\* takes long to do so, is one that takes long to come to its next step.
Answer(p) ==
    /\ \/ pc[p] = "said"
       \/ pc[p] = "in" /\ holder = p /\ st = "waits" /\ named /\ ~given
    /\ holder' = IF holder = p THEN NoOne ELSE holder
    /\ LET where == After(p, pc[p] = "in" /\ at = e[p].about) IN Go(p, where) /\ Leaves(p, where)
    /\ Unseen(p)
    /\ UNCHANGED <<run, claim, e>>

\* `go` rejects, and the journal is read again.  Then the entry is given up.
Reject(p) ==
    /\ p \in Passes /\ pc[p] \in {"in", "said"}
    /\ holder' = IF holder = p THEN NoOne ELSE holder
    /\ Go(p, "failed")
    /\ UNCHANGED <<run, box, own>>
Failed(p) ==
    /\ pc[p] = "failed"
    /\ LET where == IF UndoneOnly => ~moved[p] THEN "undo" ELSE "giveup" IN Go(p, where) /\ Leaves(p, where)
    /\ Unseen(p)
    /\ UNCHANGED <<run, claim, holder, e>>

\* resolve
Resolve(p) ==
    /\ pc[p] \in {"resolve", "undo"}
    /\ ent' = Closed(ent, {x \in More : ent[x].by = p})
    /\ Go(p, IF pc[p] = "resolve" THEN "mark" ELSE "giveup")
    /\ UNCHANGED <<run, claim, holder, own>>

\* deliverContinuations: the entry is delivered, or left as it is after a failure.
\* A pass whose claim is over does neither.
Mark(p) ==
    /\ pc[p] \in {"mark", "giveup"}
    /\ IF claim[e[p].x] = p
       THEN /\ claim' = [claim EXCEPT ![e[p].x] = NoOne]
            /\ Stop(p, IF pc[p] = "mark" THEN [ent EXCEPT ![e[p].x] = None] ELSE ent)
       ELSE UNCHANGED claim /\ Stop(p, ent)
    /\ UNCHANGED <<run, holder>>

\* A process may stop anywhere but where CallersLive says that it does not.
Stops(p) == pc[p] # "idle" /\ (CallersLive => ~(p \in Callers /\ Working(p)))
\* The process dies, or all it asks for is rejected.  It gives nothing up: what it
\* had ends by itself, at once or later (LeaseEnds, ClaimEnds).
Die(p) ==
    /\ Stops(p)
    /\ Stop(p, ent)
    /\ holder' = IF holder = p THEN Dead ELSE holder
    /\ claim' = [x \in Ids |-> IF claim[x] = p THEN Dead ELSE claim[x]]
    /\ UNCHANGED run

Next ==
    \/ Come \/ LeaseEnds \/ Delete
    \/ \E x \in Ids : Due(x) \/ ClaimEnds(x) \/ \E p \in Passes : Claim(p, x)
    \/ \E p \in Passes : \/ Look(p) \/ Arm(p) \/ Reject(p) \/ Failed(p)
                         \/ Resolve(p) \/ Mark(p)
    \/ \E c \in Callers : Ask(c) \/ Answering(c) \/ Give(c)
    \/ \E p \in Procs : \/ Take(p) \/ Leave(p) \/ Wait(p) \/ Name(p) \/ End(p)
                        \/ Rested(p) \/ Drop(p)
                        \/ Note(p) \/ Reopen(p)
                        \/ Answer(p) \/ Die(p)
Spec == Init /\ [][Next]_vars
Symmetry == Permutations(Passes) \cup Permutations(Works)

----------------------------------------------------------------------------
\* Rule 1.  A run that waits is woken: an entry about this wait is still to be
\* delivered.  A run in the middle of its work is gone on with: an entry that goes
\* on with a run wherever it is is still to be delivered, or a caller is at it.
GoesOn(x) == Pending(x) /\ (x \in More \/ x = work)
NotStranded ==
    /\ st = "waits" => \E x \in Ids : Pending(x) /\ ent[x].about = at
    /\ st = "mid" => \/ \E x \in Ids : GoesOn(x)
                     \/ \E c \in Callers : Working(c)

\* Rule 2.  The first entry of a wait does nothing when the run had left that wait
\* before the delivery began.  Nor does the entry of some work once that is done.
OldIsLeft == \A p \in Passes : pc[p] = "go" /\ e[p].x \notin More => ~old[p]

\* Rule 3.  No other entry does anything either when the run was over, and its
\* record said so or was deleted, before the delivery began.
OverIsLeft == \A p \in Passes : pc[p] = "go" /\ e[p].x \in More => ~old[p]

\* Rule 4.  Nobody has changed an entry that is being delivered: its pass closes it.
PassCloses == \A p \in Passes : pc[p] = "mark" /\ claim[e[p].x] = p => Pending(e[p].x)

\* Rule 5.  The same for whoever has the run, a caller that is no pass too: the run is
\* past its first `begin`, does not wait, and its record does not say that it is over.
\* An entry that goes on with it wherever it is is there all that time, not only once
\* its caller has died.
Woken == st = "mid" \/ (st = "over" /\ ~noted) => \E x \in Ids : GoesOn(x)

\* Rule 6.  The same while an answer is in the vault and the journal does not say so.
\* The entry of the wait does not count: that moment may be far away, or there is none.
AnswerWoken == given => \E x \in Ids : GoesOn(x)

\* Rule 7.  Once the run waits or is said to be over its work has no entry left, but
\* for one that a pass is delivering just then.
WorkClosed == [][work # NoWork /\ work' = NoWork => ~ent'[work].is \/ claim[work] # NoOne]_vars

\* Rule 8.  Once a caller has journaled the answer it had, the entry it made for that is
\* closed, but for one that a pass is delivering just then.
AnswerClosed ==
    [][st = "waits" /\ st' = "mid" =>
        \A x \in More : ent[x].by \in Callers /\ ent'[x].is =>
            ent'[x].by = ent[x].by \/ claim[x] # NoOne]_vars

\* Rule 9.  Nobody goes on with a run once its record says that it is over, so nothing
\* that is to go with the run is left by then.
NothingKept == noted => ~keeps

\* Shown to be false (the Reach*.cfg files).
\* A run whose pass died in the middle of its work is gone on with by another.
NeverTakenUp ==
    ~\E p \in Passes : pc[p] = "go" /\ st = "mid" /\ holder = NoOne
\* A caller that found the run busy asks for it to be woken.
NeverAsked == [][\A c \in Callers : ~Ask(c)]_vars
\* A run is gone on with after its work outlived the lease it began with, and by the
\* entry of that work.
NeverByWork == ~\E p \in Passes : pc[p] = "go" /\ e[p].x \in Works /\ st = "mid" /\ holder = NoOne
\* A pass takes up the answer of a caller that died before it could journal it.
NeverAnswerTakenUp == ~\E p \in Passes : pc[p] = "in" /\ holder = p /\ given
\* Two passes deliver one entry, as the claim of the first is over.
NeverTwice ==
    ~\E p, q \in Passes : p # q /\ e[p] = e[q] /\ pc[p] = "in" /\ pc[q] = "go"
\* A run that is over is looked at once more, as its record does not say so yet.
NeverAfterEnd == ~\E p \in Passes : pc[p] = "go" /\ st = "over"
\* The same though the record says so: it did not when the pass looked at it.
NeverAfterNoted == ~\E p \in Passes : pc[p] = "go" /\ noted
\* A pass delivers an entry about a journal that is deleted: the first of a wait
\* that a caller ended, and one that a pass made for itself.
NeverFirstAfterDelete ==
    ~\E p \in Passes : pc[p] = "look" /\ st = "deleted" /\ First(e[p].x)
NeverMoreAfterDelete ==
    ~\E p \in Passes : pc[p] = "look" /\ st = "deleted" /\ e[p].x \in More
=============================================================================
