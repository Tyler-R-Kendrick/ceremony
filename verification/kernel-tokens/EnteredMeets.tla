--------------------------- MODULE EnteredMeets ---------------------------
(* How two requests can leave what a person entered, for entered.test.ts.  *)
(* The first brings it, and is lost somewhere or not.  The second comes    *)
(* there and is not stopped: it asks for the run, or the configuration has *)
(* changed and it begins another one.  The provider takes what was entered *)
(* or does not allow it, and the run is over then.  TLC prints each end.   *)
EXTENDS Entered, Sequences
CONSTANTS
  first, second,
  Second,        \* "asks" or "begins"
  Answer         \* "taken" or "forbidden"
VARIABLES
  came, how,     \* what went wrong with the first one
  again          \* it has found the run busy, and has tried once more
Works(c) ==
  \/ Goes(c) /\ (pc[c] = "call" /\ me[c].kind # "abandons" => me'[c].said = Answer)
             /\ (pc[c] = "read" /\ phase = "rests" => FALSE)
IsDone(c) == c \in came /\ pc[c] \in {"idle", "dead"}
IsLost == faults = 1 /\ second \notin came
(* Who brings an answer and finds the run in use asks again a moment later. *)
TriesAgain == pc[first] = "leaves" /\ me[first].busy /\ ~again
Again ==
  /\ TriesAgain /\ ~IsLost
  /\ later' = later + (IF me[first].made THEN 1 ELSE 0)
  /\ me' = [me EXCEPT ![first] = [Fresh EXCEPT !.kind = "answers"]]
  /\ lost' = [lost EXCEPT ![first] = FALSE]
  /\ Go(first, "hold")
  /\ UNCHANGED <<Vault, Journal, over, holder, rested, wakes, current, Counts, came>>
MeetsNext ==
  \/ first \notin came /\ Answers(first) /\ came' = {first}
  (* Where the host has moved before the first one was admitted, it is not. *)
  \/ /\ came = {first} \/ (came = {} /\ Second = "begins")
     /\ came' = Callers
     /\ IF Second = "asks"
          THEN AsksFor(second)
          ELSE /\ current' = FALSE /\ Comes(second, "abandons", "none")
               /\ UNCHANGED <<Vault, Journal, over, Lease, Outbox, answers, calls, faults>>
  \/ second \in came /\ Works(second) /\ UNCHANGED came
  \/ /\ first \in came /\ (second \notin came \/ IsDone(second)) /\ ~IsLost
     /\ ~TriesAgain /\ Works(first) /\ UNCHANGED came
  \/ second \notin came /\ Fails(first) /\ UNCHANGED came
  (* It is held up before it is admitted.                                  *)
  \/ /\ came = {} /\ faults = 0 /\ faults' = 1
     /\ UNCHANGED <<Vault, Journal, over, Lease, Outbox, current, pc, me, starts, answers, calls, came>>
  (* It has died, and its lease is not over yet.                           *)
  \/ /\ second \notin came /\ first \in came /\ pc[first] \notin {"idle", "dead"} /\ faults = 0
     /\ faults' = 1 /\ Go(first, "dead")
     /\ later' = later + (IF me[first].made THEN 1 ELSE 0)
     /\ me' = [me EXCEPT ![first] = Fresh]
     /\ UNCHANGED <<Vault, Journal, over, Lease, wakes, current, starts, answers, calls, came>>
Went ==
  /\ again' = (again \/ Again)
  /\ how' = IF faults' = faults THEN how ELSE IF pc'[first] = "dead" THEN "dies" ELSE "stalls"
Meets == Init /\ came = {} /\ how = "none" /\ again = FALSE /\ [][(MeetsNext \/ Again) /\ Went]_<<vars, came, how, again>>
End ==
  (IF entered THEN "entered" ELSE "") \o (IF kept = "there" THEN " kept" ELSE "")
  \o (IF \E s \in stages : s.for \in {"entered", "taken"} THEN " staged" ELSE "")
  \o (IF over THEN " over" ELSE "") \o (IF Quiet THEN "" ELSE " wakes")
Prints == came = Callers /\ (\A c \in Callers : IsDone(c)) => PrintT(<<"end", how \o ": " \o End>>)
=============================================================================
