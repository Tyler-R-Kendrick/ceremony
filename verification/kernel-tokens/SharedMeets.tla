---------------------------- MODULE SharedMeets ----------------------------
(* How two runs of a tenant can end that want its token at once, for       *)
(* shared.test.ts.  The first is stopped somewhere, and is lost there or   *)
(* not.  The second one comes there and is not stopped.  TLC prints each   *)
(* end.                                                                    *)
EXTENDS Shared, Sequences, Integers
CONSTANTS first, second
VARIABLES came, how     \* what went wrong with the first one
Goes(c) ==
  \/ Finds(c) \/ Locks(c) \/ Looks(c) \/ Asks(c) \/ Hears(c) \/ Keeps(c)
  \/ Unlocks(c) \/ Ends(c) \/ Stores(c)
(* What goes wrong with the first one does so where the second one comes.  *)
IsLost == faults = 1 /\ pc[second] = "idle"
MeetsNext ==
  \/ \E c \in Callers \ came : Comes(c) /\ came' = came \cup {c}
  \/ Goes(second) /\ UNCHANGED came
  \/ Goes(first) /\ pc[second] \in {"idle", "has", "later"} /\ ~IsLost /\ UNCHANGED came
  \/ second \notin came /\ Fails(first) /\ UNCHANGED came
  (* It is held up before it has a run, and has nothing to lose.           *)
  \/ /\ came = {} /\ faults = 0 /\ faults' = 1
     /\ UNCHANGED <<Store, trade, asks, leased, pc, me, comes, ages, came>>
  (* It has died, and its lease is not over yet.                           *)
  \/ /\ second \notin came /\ first \in leased /\ faults = 0 /\ faults' = 1
     /\ Go(first, "dead")
     /\ UNCHANGED <<Store, trade, asks, leased, me, comes, ages, came>>
Went == how' = IF faults' = faults THEN how ELSE IF pc'[first] = "dead" THEN "dies" ELSE "stalls"
Meets == Init /\ came = {} /\ how = "none" /\ [][MeetsNext /\ Went]_<<vars, came, how>>
End ==
  "asked " \o ToString(asks) \o "; first " \o pc[first] \o ", second " \o pc[second]
  \o "; kept " \o ToString(token)
IsOver == came = Callers /\ \A c \in Callers : pc[c] \in {"has", "later", "dead"}
Prints == IsOver => PrintT(<<"end", how \o ": " \o End>>)
=============================================================================
