----------------------------- MODULE PollMeets -----------------------------
(* How two requests for a run that shows a code can end, for poll.test.ts. *)
(* The first comes when it is time to poll.  The second comes too, or has  *)
(* the person's cancellation.  The first may be lost: while the second is  *)
(* on its way, or for longer than a lease before.  TLC prints each end.    *)
EXTENDS Poll, Sequences
CONSTANTS first, second, Second, Code
VARIABLES came, at,    \* who has come; where the first one was last
  how            \* what went wrong with it
Begun ==
  /\ now = Every
  /\ known = [Gone EXCEPT !.there = TRUE, !.every = Every, !.nextAt = Every]
  /\ code = Code /\ arrived = 0 /\ given = Every /\ early = "no"
  /\ open = 1 /\ closed = [q \in Requests |-> "no"] /\ told = "none" /\ grant = TRUE
  /\ heard = FALSE /\ successes = 0
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> NoOne]
  /\ stalled = [c \in Callers |-> FALSE]
  /\ starts = 0 /\ faults = 0 /\ cancels = 0 /\ came = {} /\ at = "idle" /\ how = "none"
Kind(c) == IF c = second /\ Second = "cancels" THEN Cancels(c) ELSE Comes(c)
(* The provider of the test never asks for a longer interval.              *)
(* Who does not poll after all takes the interval to be longer.            *)
AsTheTest(c) == me'[c].said # "slow" \/ pc'[c] # "reply"
(* The first one has the run as it asks how that is, and as it tells it.   *)
HasRun == now = Every /\ at \in {"look", "tell", "say"}
MeetsNext ==
  \/ \E c \in Callers :
       \/ c \notin came /\ Kind(c) /\ came' = came \cup {c}
       \/ /\ \/ Looks(c) \/ TakesEnding(c) \/ Marks(c) \/ LooksAgain(c)
             \/ Polls(c) \/ Hears(c) \/ Keeps(c) \/ Notes(c) \/ Tells(c) \/ Forgets(c) \/ Drops(c) \/ Leaves(c)
          /\ AsTheTest(c) /\ UNCHANGED came
          (* The second one is not stopped, so it never loses the run.     *)
          /\ c = first => pc[second] = "idle"
          (* The first one is held up until the second one has ended.      *)
          /\ c = first /\ stalled[c] => second \in came \/ told # "none"
          /\ ~(pc[c] = "say" /\ pc'[c] = "leaves")
  (* What goes wrong does so where the second one comes, or before.        *)
  \/ Fails(first) /\ second \notin came /\ UNCHANGED came
  (* The second one finds that the first has the run just then.           *)
  \/ /\ second \notin came /\ HasRun
     /\ came' = came \cup {second} /\ UNCHANGED vars
  (* Before the second one comes, so much time passes that it may poll,    *)
  (* whoever was lost.  That is after the lease of that one.               *)
  \/ /\ faults = 1 /\ now = Every /\ second \notin came
     /\ now' = Every + Max(Lease, Out + Call + Slower(Every)) /\ UNCHANGED came
     /\ UNCHANGED <<known, Provider, Run, pc, me, stalled, Counts>>
Where ==
  /\ at' = IF pc'[first] = "dead" THEN at ELSE pc'[first]
  /\ how' = IF faults' = faults THEN how ELSE IF pc'[first] = "dead" THEN "dies" ELSE "stalls"
Meets == Begun /\ [][MeetsNext /\ Where]_<<vars, came, at, how>>
End ==
  "told " \o told \o (IF grant THEN ", shown; " ELSE "; ")
  \o (IF ~known.there THEN "gone; "
      ELSE known.ending \o (IF known.out = Nobody THEN "; " ELSE ", polled; "))
  \o code \o (IF early # "no" THEN "; early" ELSE "")
IsOver ==
  /\ first \in came /\ (second \in came \/ told # "none")
  /\ \A c \in Callers : pc[c] \in {"idle", "dead"}
Prints == IsOver => PrintT(<<"end", how \o ": " \o End>>)
=============================================================================
