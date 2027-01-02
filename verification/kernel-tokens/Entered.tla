------------------------------ MODULE Entered ------------------------------
(***************************************************************************)
(* What a person entered (credential-routes.ts): one run that asks for a   *)
(* secret, checks it once with the provider, and is over.                  *)
(*                                                                         *)
(* The secret is in the vault of the run under its own name (`entered`)    *)
(* and in what a caller stages before it writes how a step ended           *)
(* (`stages`, ../../src/kernel/run.ts).  Where the provider takes it, it   *)
(* becomes the `credential` of the person, in a vault of theirs (`got`).   *)
(* `abandon` hands the runner no vault but that of the run, and that one   *)
(* takes no `credential`.  Without this (KeepsNoKey) it comes in there     *)
(* (`kept`), until `abandon` drops it.  The journal, its lease and the     *)
(* wake-ups are those of ../kernel, taken as given: here is only what they *)
(* have to do with the secret.                                             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Callers, Nobody,
  MaxStarts,     \* how many requests, begins and deliveries there are
  MaxAnswers, MaxCalls,
  Wavers,        \* the host may take the run back again
  Faults,        \* of "dies", "stalls"
  MaxFaults,
  Without        \* the line that is taken out, the name of two, or "nothing"

VARIABLES
  entered,       \* the secret is there under its own name
  kept,          \* it is there as `credential`: "never" yet, "there" or "gone"
  got,           \* the person has it as their `credential`
  stages,        \* what is staged: the entry it is for, by whom, what for
  listed,        \* who may have staged an answer to which request
  phase,         \* where the journal is: see Phases
  seq,           \* how many entries it has
  by,            \* who began the check that is open
  due,           \* the stage the last entry names, and which is there still
  done,          \* the changes it says are made
  over,          \* the record of the journal says that the run is over
  holder, lost,  \* who has the run, and who had it for longer than the lease
  rested,        \* it is time by now for who is to be left alone
  wakes,         \* what will wake the run: work not done in time, the end of a rest
  later,         \* how many entries wake it a lease later, wherever it is by then
  since,         \* by "work" and "rest": the entry of the journal it is about
  current,       \* the host has the configuration of the run and allows it
  pc, me,
  starts, answers, calls, faults

vars == <<entered, kept, got, stages, listed, phase, seq, by, due, done, over, holder, lost,
          rested, wakes, later, since, current, pc, me, starts, answers, calls, faults>>

(* asks: the request is open.  entered: a check comes next.  checks: one   *)
(* is open.  rests: the provider is to be left alone.  opens: the person   *)
(* is to be asked anew.  taken: the provider took the secret, and the run  *)
(* is over where the person has it.  ends: it has failed.  In both that is *)
(* not said yet.                                                           *)
Phases == {"asks", "entered", "checks", "rests", "opens", "taken", "ends"}
Working == {"entered", "checks", "opens", "taken", "ends"}
NoStage == [at |-> 0, c |-> Nobody, for |-> "none"]
Fresh == [kind |-> "none", wake |-> "none", made |-> FALSE, since |-> 0, at |-> 0,
          said |-> "none", stage |-> NoStage, own |-> FALSE, busy |-> FALSE]

Init ==
  /\ entered = FALSE /\ kept = "never" /\ got = FALSE /\ stages = {} /\ listed = {}
  /\ phase = "asks" /\ seq = 1 /\ by = Nobody /\ due = NoStage /\ done = FALSE /\ over = FALSE
  /\ holder = Nobody /\ lost = [c \in Callers |-> FALSE]
  /\ rested = FALSE /\ since = [w \in {"work", "rest"} |-> 0]
  /\ wakes = {} /\ later = 0 /\ current = TRUE
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> Fresh]
  /\ starts = 0 /\ answers = 0 /\ calls = 0 /\ faults = 0

Free == IF holder = Nobody THEN TRUE ELSE lost[holder]
Has(c) == holder = c /\ ~lost[c]
Go(c, to) == pc' = [pc EXCEPT ![c] = to]
Set(c, field, value) == me' = [me EXCEPT ![c][field] = value]

Credential == <<kept, got>>
Vault == <<entered, Credential, stages, listed>>
Journal == <<phase, seq, by, due, done, since>>
Lease == <<holder, lost, rested>>
Outbox == <<wakes, later>>
Counts == <<starts, answers, calls, faults>>

(* The transaction of an entry: only who has the run makes it.  The entry  *)
(* that wakes whoever takes over from its work is made and closed in it.   *)
Writes(c, to, stage) ==
  /\ seq' = seq + 1
  /\ phase' = to
  /\ due' = stage /\ done' = (done /\ stage = due)
  /\ since' = [w \in {"work", "rest"} |->
                IF \/ w = "work" /\ to \in Working /\ w \notin wakes
                   \/ w = "rest" /\ to = "rests"
                  THEN seq + 1 ELSE since[w]]
  /\ wakes' = (wakes \ {"work"})
                \cup (IF to \in Working /\ Without # "WorkWake"
                        THEN {"work"} ELSE {})
                \cup (IF to = "rests" THEN {"rest"} ELSE {})

---------------------------------------------------------------------------
(* Who comes.                                                              *)
Comes(c, kind, wake) ==
  /\ pc[c] = "idle" /\ starts < MaxStarts
  /\ starts' = starts + 1
  /\ me' = [me EXCEPT ![c] = [Fresh EXCEPT !.kind = kind, !.wake = wake,
               !.since = IF wake \in {"work", "rest"} THEN since[wake] ELSE 0,
               !.made = kind = "goes" /\ wake # "none"]]
  /\ Go(c, "hold")
(* A request with an answer, or with none.  Its run is admitted first.     *)
Answers(c) ==
  /\ current /\ answers < MaxAnswers /\ answers' = answers + 1
  /\ Comes(c, "answers", "none") /\ UNCHANGED later
  /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, calls, faults>>
AsksFor(c) ==
  /\ current /\ Comes(c, "goes", "none") /\ UNCHANGED later
  /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, answers, calls, faults>>
(* ready: the session begins another run where nobody may go on with this. *)
BeginsAnother(c) ==
  /\ ~current /\ Comes(c, "abandons", "none") /\ UNCHANGED later
  /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, answers, calls, faults>>
(* wake: a delivery stays until its pass is done.  Another entry is there  *)
(* before the run goes on (wakeRuns), or where `abandon` finds it busy.    *)
(* A run that is over is left alone, and so is work that is done.          *)
Delivers(c, w) ==
  /\ w \in wakes /\ \A d \in Callers : me[d].wake # w
  /\ IF current /\ (over \/ (w = "work" /\ phase \in {"asks", "rests"}))
       THEN /\ pc[c] = "idle"
            /\ wakes' = wakes \ {w}
            /\ UNCHANGED <<pc, me, starts>>
       ELSE /\ Comes(c, IF current THEN "goes" ELSE "abandons", w)
            /\ UNCHANGED wakes
  /\ rested' = (rested \/ w = "rest")
  /\ UNCHANGED <<Vault, Journal, over, later, holder, lost, current, answers, calls, faults>>
(* An entry for a lease later is nobody's, or one that its maker would     *)
(* close, and now cannot.                                                  *)
DeliversLater(c) ==
  /\ IF current /\ over
       THEN /\ later > 0 /\ later' = 0
            /\ UNCHANGED <<pc, me, starts>>
       ELSE \/ /\ later > 0 /\ later' = later - 1
               /\ Comes(c, IF current THEN "goes" ELSE "abandons", "later")
            \/ \E d \in Callers :
                 /\ me[d].made /\ d # c /\ pc[c] = "idle" /\ starts < MaxStarts
                 /\ starts' = starts + 1 /\ UNCHANGED later
                 /\ me' = [me EXCEPT ![d].made = FALSE,
                      ![c] = [Fresh EXCEPT !.kind = IF current THEN "goes" ELSE "abandons",
                                           !.wake = "later", !.made = current]]
                 /\ Go(c, "hold")
  /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, answers, calls, faults>>

(* hold: a caller that finds the run in use is answered so.                *)
Holds(c) ==
  /\ pc[c] = "hold"
  /\ IF Free
       THEN holder' = c /\ Go(c, "read") /\ UNCHANGED me
       ELSE /\ UNCHANGED holder
            /\ Set(c, "busy", TRUE)
            /\ Go(c, IF me[c].kind = "abandons" THEN "again" ELSE "leaves")
  /\ UNCHANGED <<Vault, Journal, over, lost, rested, Outbox, current, Counts>>

---------------------------------------------------------------------------
(* What the runner does first: it makes the changes the last entry names,  *)
(* and drops what others staged for the step that has ended.               *)
Reads(c) ==
  /\ pc[c] = "read"
  /\ IF ~Has(c)
       THEN Go(c, "conflict") /\ UNCHANGED <<me, Journal, wakes, stages, calls>>
       ELSE IF due # NoStage
         (* A claim, and then the stage is looked at again.                *)
         THEN /\ Writes(c, phase, due)
              /\ me' = [me EXCEPT ![c].stage = due, ![c].own = FALSE]
              /\ Go(c, "apply")
              /\ UNCHANGED <<by, stages, calls>>
         ELSE /\ UNCHANGED <<Journal, wakes, stages, calls>>
              /\ LET left == {s \in stages : s.at = seq /\
                                (IF phase = "asks" THEN [at |-> s.at, c |-> s.c] \in listed ELSE s.c = by)}
                 IN CASE phase \in {"asks", "checks"} /\ left # {} ->
                           (* The step had ended, and nobody had said so.  *)
                           /\ \E s \in left :
                                me' = [me EXCEPT ![c].stage = s, ![c].own = FALSE, ![c].at = seq,
                                                 ![c].said = s.for]
                           /\ Go(c, "write")
                      [] phase = "asks" /\ left = {} ->
                           /\ me' = [me EXCEPT ![c].at = seq]
                           /\ Go(c, IF me[c].kind = "answers" THEN "arm" ELSE "free")
                      [] phase = "checks" /\ left = {} ->
                           /\ me' = [me EXCEPT ![c].at = seq, ![c].said = "unknown"]
                           /\ Go(c, "write")
                      [] phase = "entered" -> Go(c, "begin") /\ UNCHANGED me
                      [] phase = "rests" ->
                           (* It may be time by now, or not.               *)
                           /\ UNCHANGED me
                           /\ \/ ~rested /\ Go(c, "free")
                              \/ Go(c, "begin")
                      [] phase = "opens" -> Go(c, "open") /\ UNCHANGED me
                      [] phase = "taken" -> Go(c, "seek") /\ UNCHANGED me
                      [] phase = "ends" -> Go(c, "ended") /\ UNCHANGED me
  /\ UNCHANGED <<entered, Credential, listed, over, Lease, later, current, starts, answers, faults>>

(* The answer of the person.                                               *)
(* held.answering(): the run is woken if this caller dies.                 *)
Arms(c) ==
  /\ pc[c] = "arm"
  /\ me' = [me EXCEPT ![c].said = "entered", ![c].made = Without # "AnswerWake"]
  /\ Go(c, "list")
  /\ UNCHANGED <<Vault, Journal, over, Lease, Outbox, current, Counts>>
(* enlist: it is on the list before it stages anything, and has the run.   *)
Enlists(c) ==
  /\ pc[c] = "list"
  /\ IF Has(c) THEN listed' = listed \cup {[at |-> me[c].at, c |-> c]} /\ Go(c, "put")
     ELSE UNCHANGED listed /\ Go(c, "conflict")
  /\ UNCHANGED <<entered, Credential, stages, Journal, over, Lease, Outbox, current, me, Counts>>
(* `stage` of the vault puts it, and asks for the lease in the same         *)
(* transaction.                                                            *)
Puts(c) ==
  LET stage == [at |-> me[c].at, c |-> c, for |-> me[c].said] IN
  /\ pc[c] = "put"
  /\ IF ~Has(c) /\ Without # "PutFenced"
       THEN Go(c, "conflict") /\ UNCHANGED <<stages, me>>
       ELSE /\ stages' = stages \cup {stage}
            /\ me' = [me EXCEPT ![c].stage = stage, ![c].own = TRUE]
            /\ Go(c, "write")
  /\ UNCHANGED <<entered, Credential, listed, Journal, over, Lease, Outbox, current, Counts>>

(* The entry that says how the step ended.  Where it is refused, what this *)
(* caller staged is dropped, unless whoever took the run may yet name it,  *)
(* or the entry that ended the step names it and its changes are to come.  *)
After(said) ==
  CASE said = "entered" -> "entered"
    [] said = "refused" -> "opens"
    [] said = "rests" -> "rests"
    [] said = "unknown" -> "entered"
    [] said = "taken" -> "taken"
    [] said = "forbidden" -> "ends"
Ends(c) ==
  LET mine == me[c].own IN
  /\ pc[c] = "write"
  /\ IF Has(c)
       THEN /\ Writes(c, After(me[c].said), me[c].stage)
            /\ by' = Nobody
            /\ rested' = FALSE
            /\ Set(c, "made", me[c].made /\ ~(mine /\ me[c].said = "entered"))
            /\ Go(c, "sweep")
            /\ UNCHANGED stages
       ELSE /\ UNCHANGED <<Journal, rested, wakes, me>>
            /\ stages' = IF mine /\ seq # me[c].at /\ due # me[c].stage
                            THEN stages \ {me[c].stage} ELSE stages
            /\ Go(c, "conflict")
  /\ UNCHANGED <<entered, Credential, listed, over, holder, lost, later, current, Counts>>
(* sweep: what others staged for that step, and then the list.             *)
Sweeps(c) ==
  /\ pc[c] = "sweep"
  /\ stages' = {s \in stages : s.at # me[c].at \/ s = me[c].stage}
  /\ listed' = {l \in listed : l.at # me[c].at}
  /\ Go(c, "apply")
  /\ UNCHANGED <<entered, Credential, Journal, over, Lease, Outbox, current, me, Counts>>
(* apply: each change is over the version it was decided on, so one that   *)
(* comes late, or twice, changes nothing.  The stage goes last.  What the  *)
(* provider took goes over nothing, in the vault this caller has.  That of *)
(* the run refuses it (KeepsNoKey), and would have it once at most, as no  *)
(* version comes twice.  "DropsKept" is this and the drop of `abandon`:    *)
(* what is not stored there needs no drop.                                 *)
Applies(c) ==
  LET s == me[c].stage
      isDue == s # NoStage /\ due = s /\ ~done
      brings == s # NoStage /\ due = s /\ s.for = "taken"
  IN
  /\ pc[c] = "apply"
  /\ entered' = IF ~isDue THEN entered
                ELSE IF s.for = "entered" THEN TRUE
                ELSE IF s.for \in {"taken", "refused"} THEN FALSE ELSE entered
  /\ kept' = IF brings /\ me[c].kind = "abandons" /\ kept = "never"
                   /\ Without \in {"KeepsNoKey", "DropsKept"}
                THEN "there" ELSE kept
  /\ got' = (got \/ (brings /\ me[c].kind # "abandons"))
  /\ done' = (done \/ isDue)
  /\ Go(c, "unstage")
  /\ UNCHANGED <<stages, listed, phase, seq, by, due, since, over, Lease, Outbox,
                 current, me, Counts>>
Unstages(c) ==
  LET s == me[c].stage IN
  /\ pc[c] = "unstage"
  /\ stages' = stages \ {s}
  /\ due' = IF due = s THEN NoStage ELSE due
  /\ done' = (done /\ due # s)
  /\ me' = [me EXCEPT ![c].stage = NoStage, ![c].own = FALSE]
  /\ Go(c, IF Has(c) THEN "read" ELSE "conflict")
  /\ UNCHANGED <<entered, Credential, listed, phase, seq, by, since, over, Lease, Outbox, current, Counts>>

(* The check.  The secret is read first: where it is gone, the person is   *)
(* asked again.  `abandon` asks no provider.                               *)
Begins(c) ==
  /\ pc[c] = "begin"
  /\ IF ~Has(c)
       THEN Go(c, "conflict") /\ UNCHANGED <<Journal, wakes, me, calls>>
       ELSE IF ~entered
         THEN Writes(c, "opens", NoStage) /\ Go(c, "read") /\ UNCHANGED <<by, me, calls>>
         ELSE /\ Writes(c, "checks", NoStage)
              /\ by' = c
              /\ me' = [me EXCEPT ![c].at = seq + 1]
              /\ calls' = calls + 1
              /\ Go(c, "call")
  /\ UNCHANGED <<Vault, over, Lease, later, current, starts, answers, faults>>
Opens(c) ==
  /\ pc[c] = "open"
  /\ IF Has(c) THEN Writes(c, "asks", NoStage) /\ Go(c, "free")
     ELSE UNCHANGED <<seq, phase, due, done, since, wakes>> /\ Go(c, "conflict")
  /\ UNCHANGED <<Vault, by, over, Lease, later, current, me, Counts>>
Calls(c) ==
  /\ pc[c] = "call"
  /\ \E said \in IF me[c].kind = "abandons" THEN {"forbidden"}
                 ELSE {"taken", "refused", "forbidden"} \cup
                      (IF calls < MaxCalls THEN {"rests"} ELSE {}) :
       /\ Set(c, "said", said)
       (* Only what changes the vault is staged, by who still has the run. *)
       /\ Go(c, IF ~Has(c) THEN "conflict"
                ELSE IF said \in {"taken", "refused"} THEN "put" ELSE "write")
  /\ UNCHANGED <<Vault, Journal, over, Lease, Outbox, current, Counts>>

(* The provider took it, and the run is over where this caller finds it in *)
(* the vault of the person.  Else the person is asked anew.  Who gives the *)
(* run up may ask nobody whether it is good, and so the run fails.         *)
Seeks(c) ==
  /\ pc[c] = "seek"
  /\ IF ~Has(c)
       THEN Go(c, "conflict") /\ UNCHANGED <<seq, phase, due, done, since, wakes, over>>
       ELSE IF me[c].kind # "abandons" /\ got
         THEN Go(c, "ended") /\ UNCHANGED <<seq, phase, due, done, since, wakes, over>>
         (* A run that was over is opened again by this entry.             *)
         ELSE /\ Writes(c, IF me[c].kind = "abandons" THEN "ends" ELSE "opens", NoStage)
              /\ over' = FALSE
              /\ Go(c, "read")
  /\ UNCHANGED <<Vault, by, Lease, later, current, me, Counts>>

(* journalOf: what was entered goes just before the record says that the   *)
(* run is over.                                                            *)
DropsEntered(c) ==
  /\ pc[c] = "ended"
  /\ entered' = IF Without = "EndedDrops" THEN entered ELSE FALSE
  /\ Go(c, "over")
  /\ UNCHANGED <<Credential, stages, listed, Journal, over, Lease, Outbox, current, me, Counts>>
SaysOver(c) ==
  /\ pc[c] = "over"
  /\ IF Has(c)
       THEN over' = TRUE /\ wakes' = wakes \ {"work"} /\ Go(c, "free")
       ELSE UNCHANGED <<over, wakes>> /\ Go(c, "conflict")
  /\ UNCHANGED <<Vault, Journal, Lease, later, current, me, Counts>>

---------------------------------------------------------------------------
(* How a caller leaves.                                                    *)
Frees(c) ==
  /\ pc[c] = "free"
  /\ holder' = IF holder = c THEN Nobody ELSE holder
  /\ Go(c, IF me[c].kind = "abandons" THEN "drop" ELSE "leaves")
  /\ UNCHANGED <<Vault, Journal, over, lost, rested, Outbox, current, me, Counts>>
(* JournalConflict: another caller has the run, which is `busy`.           *)
Conflicts(c) ==
  /\ pc[c] = "conflict"
  /\ holder' = IF holder = c THEN Nobody ELSE holder
  /\ Set(c, "busy", TRUE)
  /\ Go(c, IF me[c].kind # "abandons" THEN "leaves"
            ELSE IF Without = "AgainTaken" THEN "drop" ELSE "again")
  /\ UNCHANGED <<Vault, Journal, over, lost, rested, Outbox, current, Counts>>
(* abandon: wakeAfterLease, and then it drops what is there under a name.  *)
WakesAgain(c) ==
  /\ pc[c] = "again"
  /\ later' = IF Without = "Again" THEN later ELSE later + 1
  /\ Go(c, "drop")
  /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, me, Counts>>
Drops(c) ==
  /\ pc[c] = "drop"
  /\ entered' = (entered /\ Without = "DropsEntered")
  /\ kept' = IF kept = "there" /\ Without # "DropsKept" THEN "gone" ELSE kept
  /\ Go(c, "leaves")
  /\ UNCHANGED <<got, stages, listed, Journal, over, Lease, Outbox, current, me, Counts>>
(* The delivery is done.  The other entry goes too where the run rests.    *)
(* A delivery is claimed for half a lease and before the run is, so who has *)
(* lost the run has lost the delivery as well, and its entry stays.        *)
Leaves(c) ==
  LET m == me[c]
      isNewer == m.wake \in {"work", "rest"} /\ since[m.wake] # m.since
  IN
  /\ pc[c] = "leaves"
  /\ wakes' = wakes \ (IF isNewer \/ lost[c] THEN {} ELSE {m.wake})
  /\ later' = later + (IF m.made /\ m.busy THEN 1 ELSE 0)
                    + (IF m.wake = "later" /\ lost[c] THEN 1 ELSE 0)
  /\ me' = [me EXCEPT ![c] = Fresh]
  /\ lost' = [lost EXCEPT ![c] = FALSE]
  /\ Go(c, "idle")
  /\ UNCHANGED <<Vault, Journal, over, holder, rested, current, Counts>>

(* What was to be delivered, and the entry for a lease later, stay.        *)
Fails(c) ==
  /\ pc[c] \notin {"idle", "dead"} /\ ~lost[c] /\ faults < MaxFaults
  /\ \/ /\ "dies" \in Faults /\ Go(c, "dead")
        /\ later' = later + (IF me[c].made THEN 1 ELSE 0)
                          + (IF me[c].wake = "later" THEN 1 ELSE 0)
        /\ me' = [me EXCEPT ![c] = Fresh]
     \/ "stalls" \in Faults /\ holder = c /\ UNCHANGED <<pc, me, later>>
  /\ lost' = [lost EXCEPT ![c] = TRUE]
  /\ faults' = faults + 1
  /\ UNCHANGED <<Vault, Journal, over, holder, rested, wakes, current, starts, answers, calls>>
HostMoves ==
  /\ current \/ Wavers
  /\ current' = ~current
  /\ UNCHANGED <<Vault, Journal, over, Lease, Outbox, pc, me, Counts>>

Goes(c) ==
  \/ Holds(c) \/ Reads(c) \/ Arms(c) \/ Enlists(c) \/ Puts(c) \/ Ends(c)
  \/ Sweeps(c) \/ Applies(c) \/ Unstages(c) \/ Begins(c) \/ Opens(c) \/ Calls(c)
  \/ Seeks(c)
  \/ DropsEntered(c) \/ SaysOver(c) \/ Frees(c) \/ Conflicts(c) \/ WakesAgain(c) \/ Drops(c)
  \/ Leaves(c)
Next ==
  \/ HostMoves
  \/ \E c \in Callers :
       \/ Answers(c) \/ AsksFor(c) \/ BeginsAnother(c) \/ Goes(c) \/ Fails(c)
       \/ DeliversLater(c) \/ \E w \in wakes : Delivers(c, w)
Symmetry == Permutations(Callers)
Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK ==
  /\ phase \in Phases /\ wakes \subseteq {"work", "rest"}
  /\ calls <= MaxCalls + MaxStarts /\ faults <= MaxFaults
HasSecret == entered \/ kept = "there" \/ \E s \in stages : s.for \in {"entered", "taken"}

(* A run that is said to be over has nothing left of what was entered.     *)
OverIsClean == over => ~entered

(* Where nobody is at the run and nothing will wake it, nothing is left.   *)
Quiet == wakes = {} /\ later = 0 /\ \A c \in Callers : pc[c] \in {"idle", "dead"}
NothingLeft == Quiet => ~HasSecret
(* ... and where nothing is left to do, none of it is, once it is over.    *)
NothingLeftWhereOver == Quiet /\ over => ~HasSecret
(* ... and once it waits for its person again.                             *)
NothingLeftWhereAsked == Quiet /\ current /\ ~over => ~HasSecret
(* The same, only where the run is over or nobody may go on with it.       *)
NothingLeftAtTheEnd == Quiet /\ (over \/ ~current) => ~HasSecret

NeverAdopted == \A c \in Callers : ~(pc[c] = "write" /\ me[c].stage # NoStage /\ ~me[c].own)
NeverAbandonedBusy == \A c \in Callers : pc[c] # "again"
=============================================================================
