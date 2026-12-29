------------------------------- MODULE Leases -------------------------------
(***************************************************************************)
(* Several callers of `advance` on ONE run (src/kernel/run.ts): the lease  *)
(* on a machine step, the stage a result's vault changes wait in, and the  *)
(* claim a caller journals before it finishes them for one that is gone.   *)
(* The journal here has no lease of its own; Held.tla has one that does.   *)
(*                                                                         *)
(* The run needs one key.  `make` makes it; `use` uses it and either ends  *)
(* the run ("sent") or reports it bad, which drops it from the vault.  The *)
(* vault holds an old key when the run starts.  So a result may store a    *)
(* value, drop one, or change nothing, which is all a result can do.       *)
(*                                                                         *)
(* One step here is one awaited call on the journal, the vault or an       *)
(* adapter.  Two calls are one step only where nothing between them can    *)
(* change the second; each such place says so.  README.md in this folder   *)
(* maps actions and variables to the code.                                 *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Callers,      \* calls of advance; each has an owner id of its own
    Lease,        \* LEASE_MS, in clock ticks
    MaxNow,       \* bound: the clock runs from 0 to MaxNow
    MaxLog,       \* bound: entries in the journal
    VaultInTime,  \* TRUE: a caller that is alive makes its vault changes
                  \* within its lease.  FALSE: it may take any time

    \* Each switch below is TRUE in the code.  FALSE takes one check out.
    CheckLease,     \* `!takesOver(out, now())`: a live lease makes a caller
                    \* wait
    CheckStart,     \* `starts(mine, now())`: a caller makes its call only
                    \* while its own lease runs
    ClaimFirst,     \* the "claim" entry before `apply(still, false)`
    LookAgain,      \* after its claim a caller reads the stage again, and
                    \* applies it only if it is still there
    KeepNeeded      \* a refused caller keeps its stage while the journal
                    \* still names it (`needed` in commit)

\* Two more switches, TRUE in the code.  They are definitions, so that only a config
\* that puts Ignored in the place of one has to mention it.
\* A vault change is made only over the version it names.
Compare == TRUE
\* An append is made only over the journal its caller has read: `put` over the
\* revision seen, in storeJournal (src/kernel/store/journal.ts).
Revision == TRUE
Ignored == FALSE

VARIABLES
    now,       \* RunDeps.now
    log,       \* the journal
    staged,    \* the vault's "#staged:" keys, with what they hold
    key,       \* the vault's value of the key
    ver,       \* the version of that value: every change gives the next number,
               \* so none comes back.  Dropping nothing is no change
    released,  \* the vault's "#released:" key: owners whose lease is void
    \* ---- each caller ----
    pc,
    known,     \* the length of `entries`: the journal only grows, so what
               \* a caller knows of it is its first `known` entries
    due,       \* `due`: changes of the last result not all made yet
    over,      \* `out.owner` when `released` is true, else NoOne
    cur,       \* the ending being committed: its result, value and stage
    until,     \* the end of the last lease this caller wrote
    seen       \* the version of the key this caller will name in a change

shared == <<now, log, staged, key, ver, released>>
local  == <<pc, known, due, over, cur, until, seen>>
vars   == <<shared, local>>

Symmetry == Permutations(Callers)

NoOne   == "-"
NoKey   == 0
OldKey  == 100                  \* a new key is named after its begin entry
NoStage == [at |-> 0, by |-> NoOne, result |-> "-", value |-> NoKey,
            over |-> 0]
NoCur   == [result |-> "-", value |-> NoKey, stage |-> NoStage]

Begin(work, o, u) == [kind |-> "begin", work |-> work, result |-> "-",
                      value |-> NoKey, stage |-> NoStage, owner |-> o, until |-> u]
End(c, o, u) == [kind |-> "end", work |-> "-", result |-> c.result,
                 value |-> c.value, stage |-> c.stage, owner |-> o, until |-> u]
Claim(o, u) == [kind |-> "claim", work |-> "-", result |-> "-",
                value |-> NoKey, stage |-> NoStage, owner |-> o, until |-> u]

\* Position of the last entry that is no claim (`entries.findLast`), or 0.
LastAt(l) == LET at == {i \in 1..Len(l) : l[i].kind # "claim"}
             IN IF at = {} THEN 0 ELSE CHOOSE i \in at : \A j \in at : j <= i

\* The key a journal says there is: `replay`.
RECURSIVE KeyOf(_)
KeyOf(l) == IF l = <<>> THEN OldKey
            ELSE LET e == l[Len(l)] IN
                 CASE e.result = "made" -> e.value
                   [] e.result = "bad"  -> NoKey
                   [] OTHER             -> KeyOf(SubSeq(l, 1, Len(l) - 1))
Sent(l) == \E i \in 1..Len(l) : l[i].result = "sent"

Changes(result) == result \in {"made", "bad"}

\* `entries`.
mem(c) == SubSeq(log, 1, known[c])
\* The caller's view of the journal is the journal: append succeeds.
UpToDate(c) == Len(log) = known[c]
\* The journal takes an entry of this caller.  The look, the comparison and the
\* write are one transaction of the store, so they are one step.
Takes(c) == Revision => UpToDate(c)
\* What the caller that began the work at `at` staged for it (stagedBefore).
StagedBy(c, at) ==
    {s \in staged : s.at = at /\ s.by = log[at].owner /\ s.by # c}

\* Where a caller goes once the work it found is dealt with.  "#released:" is
\* only written where the caller took over from one that gave its lease up.
Onwards(c) == IF over[c] # NoOne THEN "free" ELSE "decide"

Init ==
    /\ now = 0
    /\ log = <<>>
    /\ staged = {}
    /\ key = OldKey
    /\ ver = 1
    /\ released = {}
    /\ pc = [c \in Callers |-> "new"]
    /\ known = [c \in Callers |-> 0]
    /\ due = [c \in Callers |-> NoStage]
    /\ over = [c \in Callers |-> NoOne]
    /\ cur = [c \in Callers |-> NoCur]
    /\ until = [c \in Callers |-> 0]
    /\ seen = [c \in Callers |-> 0]

Go(c, where) == pc' = [pc EXCEPT ![c] = where]

\* This call of advance is over, however it ended: it returned, was refused
\* with JournalConflict, failed or died.  What it knew is forgotten.
Leave(c) ==
    /\ Go(c, "gone")
    /\ known' = [known EXCEPT ![c] = 0]
    /\ due' = [due EXCEPT ![c] = NoStage]
    /\ over' = [over EXCEPT ![c] = NoOne]
    /\ cur' = [cur EXCEPT ![c] = NoCur]
    /\ until' = [until EXCEPT ![c] = 0]
    /\ seen' = [seen EXCEPT ![c] = 0]

\* Append an entry and take it into `entries` (write).  The store replaces the
\* whole record with what the caller knows and its entry.  Where the caller is up
\* to date that is one entry more; where nothing compares, it loses the others.
Write(c, entry) ==
    /\ log' = Append(mem(c), entry)
    /\ known' = [known EXCEPT ![c] = known[c] + 1]
    /\ until' = [until EXCEPT ![c] = entry.until]

----------------------------------------------------------------------------
\* proceed: `entries = (await journal.read()).slice()`.
Read(c) ==
    /\ pc[c] = "new"
    /\ known' = [known EXCEPT ![c] = Len(log)]
    /\ Go(c, "look")
    /\ UNCHANGED <<shared, due, over, cur, until, seen>>

\* `due = await stagedAt(last.stage)`.
LookForDue(c) ==
    /\ pc[c] = "look"
    /\ LET at == LastAt(mem(c)) IN
       due' = [due EXCEPT ![c] =
           IF at # 0 /\ log[at].stage # NoStage /\ log[at].stage \in staged
           THEN log[at].stage ELSE NoStage]
    /\ Go(c, "lease")
    /\ UNCHANGED <<shared, known, over, cur, until, seen>>

\* The lease check, with the read of "#released:".  A caller told to wait has
\* written nothing, so it may as well be the same one that calls again.
LeaseCheck(c) ==
    /\ pc[c] = "lease"
    /\ LET tail == log[known[c]]
           out  == /\ known[c] # 0
                   /\ tail.kind = "begin" \/ due[c] # NoStage
           live == CheckLease /\ out /\ now < tail.until
       IN IF live /\ tail.owner \notin released
          THEN /\ Go(c, "new")
               /\ known' = [known EXCEPT ![c] = 0]
               /\ due' = [due EXCEPT ![c] = NoStage]
               /\ UNCHANGED over
          ELSE /\ over' = [over EXCEPT ![c] = IF live THEN tail.owner ELSE NoOne]
               /\ Go(c, IF due[c] # NoStage THEN "claim" ELSE "tidy")
               /\ UNCHANGED <<known, due>>
    /\ UNCHANGED <<shared, cur, until, seen>>

\* `write({ kind: "claim" })` before `apply(still, false)`.
ClaimDue(c) ==
    /\ pc[c] = "claim"
    /\ LET mine == [cur EXCEPT ![c] = [result |-> due[c].result,
                                      value |-> due[c].value, stage |-> due[c]]]
           next == IF LookAgain THEN "again" ELSE "apply" IN
       IF ~ClaimFirst
       THEN /\ until' = [until EXCEPT ![c] = now + Lease]
            /\ cur' = mine
            /\ Go(c, next)
            /\ UNCHANGED <<log, known, due, over, seen>>
       ELSE IF Takes(c)
       THEN /\ Len(log) < MaxLog
            /\ Write(c, Claim(c, now + Lease))
            /\ cur' = mine
            /\ Go(c, next)
            /\ UNCHANGED <<due, over, seen>>
       ELSE /\ Leave(c)
            /\ UNCHANGED log
    /\ UNCHANGED <<now, staged, key, ver, released>>

\* The stage is read again under the claim.  It may be gone: the caller before
\* made its last change after this one first looked.  Then no lease holds
\* others back, because nothing is due, and there is nothing left to change.
Again(c) ==
    /\ pc[c] = "again"
    /\ IF cur[c].stage \in staged
       THEN Go(c, "apply") /\ UNCHANGED <<due, cur, until>>
       ELSE /\ Go(c, "tidy")
            /\ due' = [due EXCEPT ![c] = NoStage]
            /\ cur' = [cur EXCEPT ![c] = NoCur]
            /\ until' = [until EXCEPT ![c] = 0]
    /\ UNCHANGED <<shared, known, over, seen>>

\* apply: the one value the result stores or drops, over the version its stage
\* names.  A caller refused with a value it has just made (`made`) looks once more:
\* another run on the vault may have dropped what the value replaces.
JustMade(c) == /\ cur[c].result = "made"
               /\ due[c] = NoStage
               /\ cur[c].stage.by = c
Apply(c) ==
    /\ pc[c] = "apply"
    /\ IF Compare => cur[c].stage.over = ver
       THEN /\ key' = IF cur[c].result = "made" THEN cur[c].value ELSE NoKey
            /\ ver' = IF key' = NoKey /\ key = NoKey THEN ver ELSE ver + 1
            /\ Go(c, "unstage")
       ELSE /\ Go(c, IF JustMade(c) THEN "relook" ELSE "unstage")
            /\ UNCHANGED <<key, ver>>
    /\ UNCHANGED <<now, log, staged, released, known, due, over, cur, until, seen>>

\* apply: `version(name)` and `get(name)`.  They are one step: a change between
\* them has the put refused, and this is done again.
Relook(c) ==
    /\ pc[c] = "relook"
    /\ IF key = NoKey
       THEN Go(c, "confirm") /\ seen' = [seen EXCEPT ![c] = ver]
       ELSE Go(c, "unstage") /\ UNCHANGED seen
    /\ UNCHANGED <<shared, known, due, over, cur, until>>

\* apply: the journal is read.  A run that has gone on may have dropped the value.
Confirm(c) ==
    /\ pc[c] = "confirm"
    /\ IF UpToDate(c)
       THEN Go(c, "store") /\ UNCHANGED seen
       ELSE Go(c, "unstage") /\ seen' = [seen EXCEPT ![c] = 0]
    /\ UNCHANGED <<shared, known, due, over, cur, until>>

\* apply: the put over the version just seen.
Store(c) ==
    /\ pc[c] = "store"
    /\ IF Compare => seen[c] = ver
       THEN key' = cur[c].value /\ ver' = ver + 1 /\ Go(c, "unstage")
       ELSE UNCHANGED <<key, ver>> /\ Go(c, "relook")
    /\ seen' = [seen EXCEPT ![c] = 0]
    /\ UNCHANGED <<now, log, staged, released, known, due, over, cur, until>>

\* apply: `deps.vault.delete(key)` of the stage.
Unstage(c) ==
    /\ pc[c] = "unstage"
    /\ staged' = staged \ {cur[c].stage}
    /\ Go(c, IF due[c] # NoStage THEN "tidy" ELSE Onwards(c))
    /\ due' = [due EXCEPT ![c] = NoStage]
    /\ cur' = [cur EXCEPT ![c] = NoCur]
    /\ until' = [until EXCEPT ![c] = 0]
    /\ UNCHANGED <<now, log, key, ver, released, known, over, seen>>

\* After a restart: drop what the last work's caller staged for an ending that
\* is not the one journaled (sweep).  The read and the delete are one step: a
\* stage is written once, under a key only its caller writes.
Tidy(c) ==
    /\ pc[c] = "tidy"
    /\ LET at == LastAt(mem(c)) IN
       staged' = IF at > 1 /\ log[at].kind = "end"
                 THEN staged \ {s \in StagedBy(c, at - 1) : s # log[at].stage}
                 ELSE staged
    /\ Go(c, IF known[c] # 0 /\ log[known[c]].kind = "begin"
             THEN "recover" ELSE Onwards(c))
    /\ UNCHANGED <<now, log, key, ver, released, known, due, over, cur, until, seen>>

\* `mind.pending`: the work was begun and its caller is gone.  Its stage, when
\* there is one, says how it ended; otherwise nobody knows (DEFECT_TAG).
Recover(c) ==
    /\ pc[c] = "recover"
    /\ LET found == StagedBy(c, known[c]) IN
       cur' = [cur EXCEPT ![c] =
           IF found = {} THEN [NoCur EXCEPT !.result = "lost"]
           ELSE LET s == CHOOSE s \in found : TRUE IN
                [result |-> s.result, value |-> s.value, stage |-> s]]
    /\ Go(c, "check")
    /\ UNCHANGED <<shared, known, due, over, until, seen>>

\* `if (released) await deps.vault.delete(releasedKey)`.
Free(c) ==
    /\ pc[c] = "free"
    /\ released' = {}
    /\ over' = [over EXCEPT ![c] = NoOne]
    /\ Go(c, "decide")
    /\ UNCHANGED <<now, log, staged, key, ver, known, due, cur, until, seen>>

\* decide, and `inCustody` before the step it asks for: the version of the key is
\* read with its value.  A step that makes the key reads it later, in commit.
Decide(c) ==
    /\ pc[c] = "decide"
    /\ IF Sent(mem(c)) THEN Leave(c)
       ELSE /\ Go(c, "found")
            /\ seen' = [seen EXCEPT ![c] = IF KeyOf(mem(c)) = NoKey THEN 0 ELSE ver]
            /\ UNCHANGED <<known, due, over, cur, until>>
    /\ UNCHANGED shared

\* The begin entry of that step.
BeginStep(c) ==
    /\ pc[c] = "found"
    /\ IF ~Takes(c)
       THEN Leave(c) /\ UNCHANGED log
       ELSE /\ Len(log) < MaxLog
            /\ Write(c, Begin(IF KeyOf(mem(c)) = NoKey THEN "make" ELSE "use",
                              c, now + Lease))
            /\ Go(c, "begun")
            /\ UNCHANGED <<due, over, cur, seen>>
    /\ UNCHANGED <<now, staged, key, ver, released>>

\* The begin entry is confirmed, however long that took.  The clock is read and
\* the adapter called with nothing awaited in between, so they are one step.  A
\* caller that is too late makes no call and goes on to record a lost reply.
Call(c) ==
    /\ pc[c] = "begun"
    /\ IF CheckStart /\ now >= until[c]
       THEN /\ Go(c, "check")
            /\ cur' = [cur EXCEPT ![c] = [NoCur EXCEPT !.result = "lost"]]
            /\ until' = [until EXCEPT ![c] = 0]
            /\ seen' = [seen EXCEPT ![c] = 0]
       ELSE Go(c, "out") /\ UNCHANGED <<cur, until, seen>>
    /\ UNCHANGED <<shared, known, due, over>>

\* The adapter answers, or throws ("lost").
Reply(c) ==
    /\ pc[c] = "out"
    /\ \E r \in IF log[known[c]].work = "make" THEN {"made", "lost"}
                ELSE {"sent", "bad", "lost"} :
         cur' = [cur EXCEPT ![c] =
             [NoCur EXCEPT !.result = r,
                           !.value = IF r = "made" THEN known[c] ELSE NoKey]]
         /\ seen' = [seen EXCEPT ![c] = IF r = "bad" THEN @ ELSE 0]
    /\ Go(c, "check")
    /\ until' = [until EXCEPT ![c] = 0]
    /\ UNCHANGED <<shared, known, due, over>>

\* commit: the journal is read again before anything is staged.
LengthCheck(c) ==
    /\ pc[c] = "check"
    /\ IF ~UpToDate(c) THEN Leave(c)
       ELSE /\ Go(c, IF Changes(cur[c].result) /\ cur[c].stage = NoStage
                     THEN "stage" ELSE "append")
            /\ UNCHANGED <<known, due, over, cur, until, seen>>
    /\ UNCHANGED shared

\* commit: `deps.vault.put(mine.key, mine.stage)`.  A key reported bad is dropped
\* over the version it was used at; a new one replaces the version of now.  That
\* version is read just before.  The two are one step: another caller of the run
\* changes the key only once the journal has moved on, and then this stage is
\* never journaled.
Stage(c) ==
    /\ pc[c] = "stage"
    /\ LET s == [at |-> known[c], by |-> c,
                 result |-> cur[c].result, value |-> cur[c].value,
                 over |-> IF cur[c].result = "bad" THEN seen[c] ELSE ver] IN
       /\ staged' = staged \cup {s}
       /\ cur' = [cur EXCEPT ![c].stage = s]
    /\ Go(c, "append")
    /\ seen' = [seen EXCEPT ![c] = 0]
    /\ UNCHANGED <<now, log, key, ver, released, known, due, over, until>>

\* commit: the end entry, which is the commit point.
Commit(c) ==
    /\ pc[c] = "append"
    /\ IF Takes(c)
       THEN /\ Len(log) < MaxLog
            /\ IF cur[c].stage = NoStage THEN Write(c, End(cur[c], NoOne, 0))
               ELSE Write(c, End(cur[c], c, now + Lease))
            \* A caller sweeps only after work that another one began.
            /\ IF log[known[c]].owner # c
               THEN Go(c, "sweep") /\ UNCHANGED cur
               ELSE IF cur[c].stage # NoStage
               THEN Go(c, "apply") /\ UNCHANGED cur
               ELSE Go(c, Onwards(c)) /\ cur' = [cur EXCEPT ![c] = NoCur]
            /\ UNCHANGED <<due, over, seen>>
       ELSE /\ UNCHANGED log
            /\ IF cur[c].stage.by = c
               THEN Go(c, "conflict") /\ UNCHANGED <<known, due, over, cur, until, seen>>
               ELSE Leave(c)
    /\ UNCHANGED <<now, staged, key, ver, released>>

\* commit: refused after staging.  The stage goes unless the entry in this
\* caller's place names it and nothing but claims came after.  The read and the
\* delete are one step: the entry in that place never changes, and once
\* something other than a claim follows it, something always does.
Conflict(c) ==
    /\ pc[c] = "conflict"
    /\ LET at == known[c] + 1
           needed == /\ log[at].stage = cur[c].stage
                     /\ \A i \in (at + 1)..Len(log) : log[i].kind = "claim"
       IN staged' = IF KeepNeeded /\ needed THEN staged
                    ELSE staged \ {cur[c].stage}
    /\ Leave(c)
    /\ UNCHANGED <<now, log, key, ver, released>>

\* commit: sweep what the caller that began the work staged for another ending.
Sweep(c) ==
    /\ pc[c] = "sweep"
    /\ staged' = staged \ {s \in StagedBy(c, known[c] - 1) : s # cur[c].stage}
    /\ IF cur[c].stage # NoStage
       THEN Go(c, "apply") /\ UNCHANGED cur
       ELSE Go(c, Onwards(c)) /\ cur' = [cur EXCEPT ![c] = NoCur]
    /\ UNCHANGED <<now, log, key, ver, released, known, due, over, until, seen>>

----------------------------------------------------------------------------
Changing == {"again", "sweep", "apply", "relook", "confirm", "store", "unstage"}
\* Between calls that may reject and leave the caller a lease to give up.  An
\* adapter that throws is a "lost" reply instead.  At "begun" the begin entry
\* was written and the call that wrote it rejected all the same.
Calling == Changing \cup {"claim", "tidy", "recover", "free", "decide", "found", "begun",
                          "check", "stage", "append", "conflict"}

\* The process dies: nothing more of this caller happens.  Elsewhere a caller
\* that dies is one that takes no further step, which every run may contain; a
\* step of its own is needed where VaultInTime holds the clock for the living.
Die(c) ==
    /\ pc[c] \in Changing
    /\ Leave(c)
    /\ UNCHANGED shared

\* proceed's catch: a journal or vault call rejected, and the caller gives its
\* lease up, with the one it took over.  The call and this put are one step:
\* the call did nothing, so it may as well have been made just before.
GivenUp(c) == {c} \cup (IF over[c] # NoOne THEN {over[c]} ELSE {})
Fail(c) ==
    /\ pc[c] \in Calling \cup {"failing"}
    /\ released' = GivenUp(c)
    /\ Leave(c)
    /\ UNCHANGED <<now, log, staged, key, ver>>

\* The entry was written and the call rejected all the same.
FailAfterCommit(c) ==
    /\ pc[c] = "append" /\ UpToDate(c) /\ Len(log) < MaxLog
    /\ log' = Append(log, IF cur[c].stage = NoStage THEN End(cur[c], NoOne, 0)
                          ELSE End(cur[c], c, now + Lease))
    /\ Go(c, "failing")
    /\ UNCHANGED <<now, staged, key, ver, released, known, due, over, cur, until, seen>>

Tick ==
    /\ now < MaxNow
    /\ VaultInTime => \A c \in Callers :
           pc[c] \in Changing /\ cur[c].stage # NoStage => now + 1 < until[c]
    /\ now' = now + 1
    /\ UNCHANGED <<log, staged, key, ver, released, local>>

Step(c) ==
    \/ Read(c) \/ LookForDue(c) \/ LeaseCheck(c) \/ ClaimDue(c) \/ Again(c)
    \/ Apply(c)
    \/ Relook(c) \/ Confirm(c) \/ Store(c)
    \/ Unstage(c) \/ Tidy(c) \/ Recover(c) \/ Free(c) \/ Decide(c) \/ BeginStep(c)
    \/ Call(c) \/ Reply(c) \/ LengthCheck(c) \/ Stage(c) \/ Commit(c) \/ Conflict(c)
    \/ Sweep(c) \/ Die(c) \/ Fail(c) \/ FailAfterCommit(c)

Next == Tick \/ \E c \in Callers : Step(c)
Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Rule 1.  While a machine step's lease runs, no other step of the run is out.
OneStepOut ==
    \A c, d \in Callers :
        c # d /\ pc[c] = "out" /\ pc[d] = "out"
            => now >= until[c] \/ now >= until[d]

\* Rule 1 again, at the moment a call is made: no other call is out under a
\* lease that runs.  OneStepOut cannot see this where the caller that calls is
\* the one whose lease has ended.
OneOwner ==
    [][\A c, d \in Callers :
        c # d /\ pc[c] # "out" /\ pc'[c] = "out"
            => ~(pc[d] = "out" /\ now < until[d])]_vars

\* Rule 2.  One caller at a time changes values in the vault.
InVault == {"apply", "relook", "confirm", "store", "unstage"}
OneHandInVault ==
    \A c, d \in Callers : c # d => ~(pc[c] \in InVault /\ pc[d] \in InVault)

\* Rule 3.  The vault holds the key the journal says there is, or the changes
\* that will make it so are still staged where the journal says they are.
VaultFollowsJournal ==
    \/ key = KeyOf(log)
    \/ LET at == LastAt(log) IN
       at # 0 /\ log[at].stage # NoStage /\ log[at].stage \in staged

\* Shown to be false (the Reach*.cfg files), so that the rules above are
\* checked on runs that get this far.
NeverTakenOver  == ~\E i \in 1..Len(log) : log[i].kind = "claim"
NeverReleased   == ~\E c \in Callers : over[c] # NoOne
NeverCalledLate == ~\E c \in Callers : pc[c] = "begun" /\ now >= until[c]
NeverAdopted    == ~\E i \in 1..Len(log) :
                       log[i].stage # NoStage /\ log[i].stage.by # log[i].owner
NeverRefusedLate == ~\E c \in Callers :
                       pc[c] = "check" /\ ~UpToDate(c) /\ cur[c].result = "made"
NeverDoneAlready == ~\E c \in Callers : pc[c] = "again" /\ cur[c].stage \notin staged
NeverRefusedChange == ~\E c \in Callers :
                       pc[c] = "apply" /\ now >= until[c] /\ cur[c].stage.over # ver
NeverReplaced   == KeyOf(log) \in {OldKey, NoKey} \/ ~Sent(log)
=============================================================================
