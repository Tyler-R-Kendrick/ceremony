-------------------------------- MODULE Told --------------------------------
(***************************************************************************)
(* What a person is told of their connection: `settled` in oauth-runs.ts.  *)
(* A run looks for an access token once.  By the time somebody asks for it *)
(* the token may have ended, or another run may have got one.              *)
(*                                                                         *)
(* One session, whose runs share the place of one access token.  A caller  *)
(* begins a run, or loads the address of one, or comes back from the       *)
(* provider.  What the lease, the journal and `handOver` do is shown in    *)
(* ../kernel and ../kernel-routes: here each is one step.                  *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS
  Callers, Nobody,
  MaxRuns, MaxAges, MaxStarts, MaxOthers, MaxDeaths,
  Without        \* the line that is taken out, or "nothing"

VARIABLES
  at,            \* the access token of the place
  st, next,      \* by run: how far it is, and the one that took its place
  tok, since,    \* by run: a token it has staged, and what was done to the place
                 \* since: "nothing", "dropped" or "stored"
  runs, latest,
  holder,        \* by run: who has it
  pc, me,
  seen, lacked,  \* since the request came: a token was valid, also one that
                 \* is staged; the place had none that was fresh
  ages, starts, others, deaths

vars == <<at, st, next, tok, since, runs, latest, holder, pc, me, seen, lacked,
          ages, starts, others, deaths>>
Runs == 1..MaxRuns

(* fresh: good for a while yet (freshIn).  short: not ended (isExpired).   *)
Ages == {"none", "old", "short", "fresh"}
Older(age) == IF age = "fresh" THEN "short" ELSE "old"
IsFresh(age) == age = "fresh"
IsValid(age) == age \in {"short", "fresh"}
NoOne == [r |-> 0, returns |-> FALSE, left |-> 0, said |-> "none", own |-> FALSE]

Init ==
  /\ at = "none" /\ runs = 0 /\ latest = 0
  /\ st = [r \in Runs |-> "none"] /\ next = [r \in Runs |-> 0]
  /\ tok = [r \in Runs |-> "none"] /\ since = [r \in Runs |-> "nothing"]
  /\ holder = [r \in Runs |-> Nobody]
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> NoOne]
  /\ seen = [c \in Callers |-> FALSE] /\ lacked = [c \in Callers |-> FALSE]
  /\ ages = 0 /\ starts = 0 /\ others = 0 /\ deaths = 0

Go(c, to) == pc' = [pc EXCEPT ![c] = to]
Set(c, field, value) == me' = [me EXCEPT ![c][field] = value]
Records == <<next, runs, latest>>
Staged == <<tok, since>>
Counts == <<ages, starts, others, deaths>>
(* Whatever is stored in the place has a version of its own.               *)
Stores(age) ==
  /\ at' = age
  /\ since' = [r \in Runs |-> IF tok'[r] = "none" THEN "nothing" ELSE "stored"]
Loses ==
  /\ at' = "none"
  /\ since' = [r \in Runs |-> IF tok[r] # "none" /\ since[r] = "nothing" /\ at # "none" THEN "dropped" ELSE since[r]]
RECURSIVE Last(_)
Last(r) == IF next[r] = 0 THEN r ELSE Last(next[r])

---------------------------------------------------------------------------
(* begin: the last run of the session, or a new one where that is over.    *)
Begins(c) ==
  /\ pc[c] = "idle" /\ starts < MaxStarts /\ starts' = starts + 1
  /\ IF latest # 0 /\ st[Last(latest)] # "over"
       THEN /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.r = Last(latest), !.left = 2]]
            /\ UNCHANGED <<st, Records>>
       ELSE /\ runs < MaxRuns
            /\ runs' = runs + 1 /\ latest' = runs + 1
            /\ st' = [st EXCEPT ![runs + 1] = "new"]
            /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.r = runs + 1, !.left = 2]]
            /\ UNCHANGED next
  /\ Go(c, "hold")
  /\ UNCHANGED <<at, Staged, holder, ages, others, deaths>>
(* current: any address of the session, also an old one.  `returns` has    *)
(* the approval for the request of that run.                               *)
Loads(c) ==
  /\ pc[c] = "idle" /\ starts < MaxStarts /\ starts' = starts + 1
  /\ \E r \in 1..runs, returns \in BOOLEAN :
       /\ returns => st[Last(r)] = "asks"
       /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.r = Last(r), !.returns = returns, !.left = 2]]
  /\ Go(c, "hold")
  /\ UNCHANGED <<at, st, Records, Staged, holder, ages, others, deaths>>

(* goOn, goOnSoon.                                                         *)
Holds(c) ==
  LET r == me[c].r IN
  /\ pc[c] = "hold"
  /\ IF holder[r] = Nobody \/ pc[holder[r]] = "dead"
       THEN holder' = [holder EXCEPT ![r] = c] /\ Go(c, "look") /\ UNCHANGED me
       ELSE Set(c, "said", "busy") /\ Go(c, "answer") /\ UNCHANGED holder
  /\ UNCHANGED <<at, st, Records, Staged, Counts>>
Frees(c, said) ==
  /\ holder' = [holder EXCEPT ![me[c].r] = Nobody]
  /\ me' = [me EXCEPT ![c].said = said, ![c].own = FALSE, ![c].returns = FALSE]
  (* The run that comes after two others is told as it is found.          *)
  /\ Go(c, IF me[c].left = 0 THEN "answer" ELSE "last")
Looks(c) ==
  LET r == me[c].r IN
  /\ pc[c] = "look"
  /\ CASE st[r] = "over" /\ at # "none" ->
            Frees(c, "success") /\ UNCHANGED <<at, since, st>>
       (* What it had got is gone, so it is opened again.                  *)
       [] st[r] = "over" /\ at = "none" ->
            st' = [st EXCEPT ![r] = "new"] /\ UNCHANGED <<at, since, holder, me, pc>>
       [] st[r] = "staged" -> Go(c, "apply") /\ UNCHANGED <<at, since, holder, me, st>>
       [] st[r] = "asks" /\ ~me[c].returns ->
            Frees(c, "awaiting") /\ UNCHANGED <<at, since, st>>
       [] st[r] = "asks" /\ me[c].returns ->
            Go(c, "ask") /\ UNCHANGED <<at, since, holder, me, st>>
       (* The probe: a token that is not good for a while yet is dropped.  *)
       [] st[r] = "new" ->
            IF IsFresh(at)
              THEN st' = [st EXCEPT ![r] = "over"] /\ Frees(c, "success") /\ UNCHANGED <<at, since>>
              ELSE Loses /\ Go(c, "decide") /\ UNCHANGED <<holder, me, st>>
  /\ UNCHANGED <<tok, Records, Counts>>
(* The person is asked, or there is a refresh token.                       *)
Decides(c) ==
  /\ pc[c] = "decide"
  /\ \/ st' = [st EXCEPT ![me[c].r] = "asks"] /\ Frees(c, "awaiting")
     \/ Go(c, "ask") /\ UNCHANGED <<holder, me, st>>
  /\ UNCHANGED <<at, Records, Staged, Counts>>
(* The provider gives a token, and it is staged before the journal says so.*)
Asks(c) ==
  LET r == me[c].r IN
  /\ pc[c] = "ask"
  /\ tok' = [tok EXCEPT ![r] = "fresh"] /\ since' = [since EXCEPT ![r] = "nothing"]
  /\ st' = [st EXCEPT ![r] = "staged"]
  /\ me' = [me EXCEPT ![c].own = TRUE, ![c].returns = FALSE]
  /\ Go(c, "apply")
  /\ UNCHANGED <<at, Records, holder, Counts>>
(* It is stored over the version it was to replace.  Where that was only   *)
(* dropped since, who has made it stores it still, and nobody else does.   *)
(* A run that ends without a token in the place looks again.               *)
Applies(c) ==
  LET r == me[c].r
      stores == since[r] = "nothing" \/ (since[r] = "dropped" /\ me[c].own)
  IN
  /\ pc[c] = "apply"
  /\ tok' = [tok EXCEPT ![r] = "none"]
  /\ IF stores THEN Stores(tok[r]) ELSE UNCHANGED at /\ since' = [since EXCEPT ![r] = "nothing"]
  /\ st' = [st EXCEPT ![r] = "over"]
  /\ IF at' = "none"
       THEN Go(c, "look") /\ Set(c, "own", FALSE) /\ UNCHANGED holder ELSE Frees(c, "success")
  /\ UNCHANGED <<Records, Counts>>

---------------------------------------------------------------------------
(* handOver: the next run of this one, the last of the session, or a new   *)
(* one.  One that asks is followed only while it still does.               *)
HandsOver(c, left) ==
  LET r == me[c].r
      to == IF next[r] # 0 THEN next[r]
            ELSE IF me[c].said = "awaiting" /\ st[r] # "asks" THEN r
            ELSE IF Last(latest) # r THEN Last(latest) ELSE runs + 1
      isNew == to = runs + 1
  IN
  /\ isNew => runs < MaxRuns
  /\ next' = IF to = r THEN next ELSE [next EXCEPT ![r] = to]
  /\ runs' = IF isNew THEN runs + 1 ELSE runs
  /\ latest' = IF isNew THEN to ELSE latest
  /\ st' = IF isNew THEN [st EXCEPT ![to] = "new"] ELSE st
  /\ me' = [me EXCEPT ![c].r = to, ![c].returns = FALSE, ![c].left = left]
  /\ Go(c, "hold")
(* lastOf: a run that asks gives way to the last of the session.           *)
LooksLast(c) ==
  /\ pc[c] = "last"
  /\ IF me[c].said = "awaiting" /\ Last(latest) # me[c].r
       THEN HandsOver(c, me[c].left)
       ELSE Go(c, "behind") /\ UNCHANGED <<st, Records, me>>
  /\ UNCHANGED <<at, Staged, holder, Counts>>
(* isBehind.                                                               *)
LooksBehind(c) ==
  LET isBehind ==
        \/ me[c].said = "awaiting" /\ IsFresh(at) /\ Without # "LooksConnected"
        \/ me[c].said = "success" /\ ~IsValid(at) /\ Without # "LooksExpired"
  IN
  /\ pc[c] = "behind"
  /\ Go(c, IF isBehind THEN "hand" ELSE "answer")
  /\ UNCHANGED <<at, st, Records, Staged, holder, me, Counts>>
(* inNewRun, and then `settled` once more (canFollow).                     *)
Follows(c) ==
  /\ pc[c] = "hand"
  /\ HandsOver(c, IF Without = "SettlesAgain" THEN 0 ELSE me[c].left - 1)
  /\ UNCHANGED <<at, Staged, holder, Counts>>
Answers(c) ==
  /\ pc[c] = "answer"
  /\ Go(c, "idle")
  /\ me' = [me EXCEPT ![c] = NoOne]
  /\ UNCHANGED <<at, st, Records, Staged, holder, Counts>>

---------------------------------------------------------------------------
Dies(c) ==
  /\ pc[c] \notin {"idle", "dead"} /\ deaths < MaxDeaths
  /\ deaths' = deaths + 1 /\ Go(c, "dead")
  /\ UNCHANGED <<at, st, Records, Staged, holder, me, ages, starts, others>>
Passes ==
  /\ ages < MaxAges /\ ages' = ages + 1
  /\ \/ at \in {"fresh", "short"} /\ at' = Older(at) /\ UNCHANGED tok
     \/ \E r \in Runs : /\ tok[r] \in {"fresh", "short"}
                        /\ tok' = [tok EXCEPT ![r] = Older(@)] /\ UNCHANGED at
  /\ UNCHANGED <<st, Records, since, holder, pc, me, starts, others, deaths>>
(* Another session of the person gets a token.                             *)
AnotherGets ==
  /\ others < MaxOthers /\ others' = others + 1
  /\ UNCHANGED <<st, Records, tok, holder, pc, me, ages, starts, deaths>>
  /\ Stores("fresh")

Goes(c) ==
  \/ Holds(c) \/ Looks(c) \/ Decides(c) \/ Asks(c) \/ Applies(c) \/ LooksLast(c)
  \/ LooksBehind(c) \/ Follows(c) \/ Answers(c)
Acts ==
  \/ Passes \/ AnotherGets
  \/ \E c \in Callers : Begins(c) \/ Loads(c) \/ Goes(c) \/ Dies(c)
Remembers ==
  /\ seen' = [c \in Callers |-> pc'[c] # "idle" /\ (seen[c] \/ IsValid(at') \/ \E r \in Runs : IsValid(tok'[r]))]
  /\ lacked' = [c \in Callers |-> pc'[c] # "idle" /\ (lacked[c] \/ ~IsFresh(at'))]
Next == Acts /\ Remembers
Symmetry == Permutations(Callers)
Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK ==
  /\ at \in Ages /\ runs <= MaxRuns
  /\ \A r \in Runs : (r <= runs) = (st[r] # "none")

(* Nobody is told that they are connected with a token that had ended      *)
(* before they asked.                                                      *)
ToldWhileValid ==
  \A c \in Callers : pc[c] = "answer" /\ me[c].said = "success" => seen[c]
(* Nobody is asked to approve who had a fresh token all the time.          *)
AskedWhereNeeded ==
  \A c \in Callers : pc[c] = "answer" /\ me[c].said = "awaiting" => lacked[c]

NeverFollowedTwice ==
  \A c \in Callers : ~(pc[c] = "hand" /\ me[c].left = 1)
NeverOpened == \A c \in Callers :
  ~(pc[c] = "look" /\ st[me[c].r] = "over" /\ at = "none" /\ holder[me[c].r] = c)
NeverLeftStaged == \A r \in Runs : ~(st[r] = "staged" /\ tok[r] = "old")
=============================================================================
