----------------------------- MODULE ToldMeets -----------------------------
(* What one request is told, for told.test.ts: somebody loads the address  *)
(* of run 1, and at some moment of that another session of the person gets *)
(* a token, or the one there is ends.  TLC prints each end.                *)
EXTENDS Told, Sequences
CONSTANTS
  only,          \* the caller
  Run,           \* how run 1 is: "asks" or "over"
  Token,         \* how the token of the place is
  Event          \* "gets" or "ends"
VARIABLES came, told, happened
all == <<vars, came, told, happened>>
Begun ==
  /\ at = Token /\ runs = 1 /\ latest = 1
  /\ st = [r \in Runs |-> IF r = 1 THEN Run ELSE "none"] /\ next = [r \in Runs |-> 0]
  /\ tok = [r \in Runs |-> "none"] /\ since = [r \in Runs |-> "nothing"]
  /\ holder = [r \in Runs |-> Nobody]
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> NoOne]
  /\ seen = [c \in Callers |-> FALSE] /\ lacked = [c \in Callers |-> FALSE]
  /\ ages = 0 /\ starts = 0 /\ others = 0 /\ deaths = 0
  /\ came = FALSE /\ told = "" /\ happened = FALSE
(* The provider of the test gives no refresh token.                        *)
AsTheTest == pc[only] \in {"look", "decide"} => pc'[only] # "ask"
Happens ==
  /\ ~happened /\ happened' = TRUE /\ UNCHANGED <<came, told>>
  /\ IF Event = "gets" THEN AnotherGets
     ELSE /\ at' = "old"
          /\ UNCHANGED <<st, Records, tok, since, holder, pc, me, Counts>>
Goes1 ==
  \/ ~came /\ Loads(only) /\ ~me'[only].returns /\ came' = TRUE /\ UNCHANGED told
  \/ /\ Goes(only) /\ AsTheTest /\ UNCHANGED came
     /\ told' = IF pc[only] # "answer" THEN told
                ELSE me[only].said \o (IF me[only].r = 1 THEN " in the run" ELSE " in another run")
Meets ==
  Begun /\ [][(Happens \/ (Goes1 /\ UNCHANGED happened)) /\ Remembers]_all
IsOver == came /\ happened /\ pc[only] = "idle"
Prints == IsOver => PrintT(<<"end", "none: " \o told>>)
=============================================================================
