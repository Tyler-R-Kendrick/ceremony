------------------------------- MODULE Shared -------------------------------
(***************************************************************************)
(* A token that no person approves, and that all runs of a tenant share:   *)
(* `tokenBy` in oauth-runs.ts, for the client credentials of a host.  A    *)
(* caller is a run with its lease.  Of those that find no good token one   *)
(* asks the provider, and the others take what it got or come later.       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Callers, Nobody,
  MaxComes, MaxAges,  \* how often a run is begun, and how often a token ends
  Faults, MaxFaults,  \* of "dies", "stalls", "down", "unkept"
  Without             \* the line that is taken out, or "nothing"

VARIABLES
  token,   \* the one the tenant has, 0 where there is none
  good,    \* whether it is good for a while yet
  version, \* changes with every change of `token`
  seen,    \* the newest one that was ever there
  trade,   \* who trades into this vault
  asks,    \* how many requests the provider has seen
  leased,  \* who has a run
  pc, me,
  comes, ages, faults

vars == <<token, good, version, seen, trade, asks, leased, pc, me, comes, ages, faults>>
(* kept: it has stored what it got, or found that there.  isOld: that has   *)
(* ended.                                                                  *)
NoOne == [version |-> 0, got |-> 0, kept |-> FALSE, isOld |-> FALSE]
Init ==
  /\ token = 0 /\ good = FALSE /\ version = 0 /\ seen = 0 /\ trade = Nobody
  /\ asks = 0 /\ leased = {}
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> NoOne]
  /\ comes = 0 /\ ages = 0 /\ faults = 0

Go(c, to) == pc' = [pc EXCEPT ![c] = to]
Store == <<token, good, version, seen>>
Counts == <<comes, ages, faults>>

---------------------------------------------------------------------------
Comes(c) ==
  /\ pc[c] \in {"idle", "has", "later"} /\ comes < MaxComes
  /\ comes' = comes + 1 /\ leased' = leased \cup {c}
  /\ me' = [me EXCEPT ![c] = NoOne] /\ Go(c, "find")
  /\ UNCHANGED <<Store, trade, asks, ages, faults>>
(* A token that has ended goes as somebody looks for a good one.           *)
DropsOld ==
  IF good \/ token = 0 THEN UNCHANGED Store
  ELSE token' = 0 /\ version' = version + 1 /\ UNCHANGED <<good, seen>>
(* A token goes over the version its caller knew, or where there is none.  *)
(* What a caller was just given goes over one that has ended, too: isGone. *)
(* The runner does not know whether one has.                               *)
Puts(c, over, isGone) ==
  IF over = version \/ token = 0 \/ isGone
    THEN /\ token' = me[c].got /\ good' = ~me[c].isOld /\ version' = version + 1
         /\ seen' = IF me[c].got > seen THEN me[c].got ELSE seen
    ELSE UNCHANGED Store
(* The runner asks for a good token before it begins the step.             *)
Finds(c) ==
  /\ pc[c] = "find"
  /\ IF good THEN me' = [me EXCEPT ![c].got = token, ![c].kept = TRUE] /\ Go(c, "end")
             ELSE UNCHANGED me /\ Go(c, "lock")
  /\ DropsOld
  /\ UNCHANGED <<trade, asks, leased, Counts>>
(* A trade is free where there is none, or where nobody has its run.       *)
IsFree == trade = Nobody \/ (trade \notin leased /\ Without # "TakeOver")
Locks(c) ==
  /\ pc[c] = "lock"
  /\ \/ /\ IsFree \/ Without = "Lock"
        /\ trade' = c /\ Go(c, "look") /\ UNCHANGED leased
     (* It waits for as long as it has patience, and comes later.          *)
     \/ /\ ~IsFree /\ Without # "Lock"
        /\ Go(c, "later") /\ leased' = leased \ {c} /\ UNCHANGED trade
  /\ UNCHANGED <<Store, asks, me, Counts>>
Looks(c) ==
  /\ pc[c] = "look"
  /\ IF good /\ Without # "Look"
       THEN me' = [me EXCEPT ![c].got = token, ![c].kept = TRUE] /\ Go(c, "unlock")
       ELSE me' = [me EXCEPT ![c].version = version] /\ Go(c, "ask")
  /\ UNCHANGED <<Store, trade, asks, leased, Counts>>
(* The provider gives a token, whether or not anybody hears of it.         *)
Asks(c) ==
  /\ pc[c] = "ask" /\ asks' = asks + 1
  /\ me' = [me EXCEPT ![c].got = asks + 1] /\ Go(c, "out")
  /\ UNCHANGED <<Store, trade, leased, Counts>>
Hears(c) ==
  /\ pc[c] = "out"
  /\ \/ /\ Go(c, IF Without = "KeptFirst" THEN "unlock" ELSE "keep")
        /\ UNCHANGED <<me, faults>>
     \/ /\ "down" \in Faults /\ faults < MaxFaults /\ faults' = faults + 1
        /\ me' = [me EXCEPT ![c].got = 0] /\ Go(c, "unlock")
  /\ UNCHANGED <<Store, trade, asks, leased, comes, ages>>
(* It is kept over what was there before it was asked for.                 *)
IsGone == ~good /\ Without # "KeepsEnded"
Keeps(c) ==
  /\ pc[c] = "keep"
  /\ \/ /\ Puts(c, IF Without = "KeepKnown" THEN version ELSE me[c].version, IsGone)
        /\ me' = [me EXCEPT ![c].kept = TRUE] /\ UNCHANGED faults
     (* The store fails, with the change or without it, and the run is     *)
     (* still to store the token.                                          *)
     \/ /\ "unkept" \in Faults /\ faults < MaxFaults /\ faults' = faults + 1
        /\ UNCHANGED me
        /\ UNCHANGED Store \/ Puts(c, me[c].version, IsGone)
  /\ Go(c, IF Without = "KeptFirst" THEN "end" ELSE "unlock")
  /\ UNCHANGED <<trade, asks, leased, comes, ages>>
Unlocks(c) ==
  /\ pc[c] = "unlock"
  /\ trade' = IF trade = c \/ Without = "UnlockMine" THEN Nobody ELSE trade
  /\ Go(c, IF Without = "KeptFirst" /\ me[c].got > token
             THEN "keep" ELSE "end")
  /\ UNCHANGED <<Store, asks, leased, me, Counts>>
(* A run that another caller has by now says nothing of what this one got. *)
(* The runner stores what the step has not (`stored`), over the version the *)
(* step knew (`over`).                                                     *)
IsStored(c) == me[c].kept /\ Without \notin {"StoredOnce", "StoresOver"}
Ends(c) ==
  /\ pc[c] = "end"
  /\ IF me[c].got = 0 \/ c \notin leased THEN Go(c, "later") /\ leased' = leased \ {c} /\ UNCHANGED me
     ELSE IF IsStored(c) THEN Go(c, "has") /\ leased' = leased \ {c} /\ UNCHANGED me
     ELSE /\ Go(c, "store") /\ UNCHANGED leased
          /\ me' = IF Without = "StoresOver" THEN [me EXCEPT ![c].version = version] ELSE me
  /\ UNCHANGED <<Store, trade, asks, Counts>>
Stores(c) ==
  /\ pc[c] = "store" /\ Puts(c, me[c].version, FALSE)
  /\ Go(c, "has") /\ leased' = leased \ {c}
  /\ UNCHANGED <<trade, asks, me, Counts>>

(* A token ends, in its place or in the hand of who has yet to store it.   *)
Holds(c, t) == me[c].got = t /\ pc[c] \in {"keep", "unlock", "end", "store"}
Ages ==
  /\ ages < MaxAges /\ ages' = ages + 1
  /\ \E t \in 1..asks :
       /\ (good /\ token = t) \/ \E c \in Callers : Holds(c, t) /\ ~me[c].isOld
       /\ good' = (good /\ token # t)
       (* Whoever has just got it has one that has ended.                  *)
       /\ me' = [c \in Callers |-> IF me[c].got = t THEN [me[c] EXCEPT !.isOld = TRUE] ELSE me[c]]
  /\ UNCHANGED <<token, version, seen, trade, asks, leased, pc, comes, faults>>
Fails(c) ==
  /\ c \in leased /\ faults < MaxFaults /\ faults' = faults + 1
  /\ leased' = leased \ {c}
  /\ \/ "dies" \in Faults /\ Go(c, "dead")
     \/ "stalls" \in Faults /\ UNCHANGED pc
  /\ UNCHANGED <<Store, trade, asks, me, comes, ages>>

Next ==
  \/ Ages
  \/ \E c \in Callers :
       \/ Comes(c) \/ Finds(c) \/ Locks(c) \/ Looks(c) \/ Asks(c) \/ Hears(c)
       \/ Keeps(c) \/ Unlocks(c) \/ Ends(c) \/ Stores(c) \/ Fails(c)
Symmetry == Permutations(Callers)
Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK == token <= asks /\ faults <= MaxFaults
(* Of the runs that share the token one asks at a time.                    *)
OneAsks == Cardinality({c \in Callers : pc[c] = "out"}) <= 1
OneAsksOfThose == Cardinality({c \in leased : pc[c] = "out"}) <= 1
(* One request is enough for all of them, unless what it brought is over   *)
(* by now, or something went wrong with it.                                *)
AskedOnce == asks <= 1 + ages + faults
(* A token that is good stays, whatever a late caller got.                 *)
GoodStays == [][good /\ good' => token' = token]_vars
(* A token that a caller was just given is there once it has kept it, or   *)
(* another one that is good.                                               *)
KeptGood ==
  [][\A c \in Callers :
       pc[c] = "keep" /\ ~me[c].kept /\ me'[c].kept /\ ~me[c].isOld => good']_vars
(* One that has gone does not come back, where the store does not fail.    *)
NoneComesBack == [][token' # token /\ token' # 0 => token' > seen \/ faults > 0]_vars
(* Nobody waits in vain: only while another one trades.                    *)
LaterWhileOut ==
  [][\A c \in Callers : pc[c] = "lock" /\ pc'[c] = "later" => trade \in leased \ {c}]_vars

NeverTaken ==
  ~\E c, d \in Callers : c # d /\ pc[c] = "has" /\ pc[d] = "has" /\ me[c].got = me[d].got
NeverTakenOver == ~\E c \in Callers : pc[c] = "dead" /\ asks = 2 /\ token = 2
=============================================================================
