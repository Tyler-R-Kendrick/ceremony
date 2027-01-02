---------------------------- MODULE RefreshMeets ----------------------------
(* How two requests of one person can end, for refresh.test.ts.  Each is   *)
(* made once.  The first finds that the access token has ended.  The       *)
(* second does too, or comes back with an approval, or is about another    *)
(* place that has the same refresh token.  TLC prints each end, with what  *)
(* went wrong on the way there (`how`).                                    *)
EXTENDS Refresh, Sequences
CONSTANTS first, second, Second
VARIABLES came, how,
  given, hand, has   \* access tokens by number: the last one, whose, and where
P == CHOOSE p \in Places : TRUE
PlaceOf(c) == IF c = second /\ Second = "elsewhere" THEN CHOOSE p \in Places : p # P ELSE P
Kind(c) == (IF c = second /\ Second = "approves" THEN Asks(c) ELSE Begins(c))
           /\ me'[c].p = PlaceOf(c)
(* A run whose step ended without an answer looks again, and goes on.      *)
Again(c) == me[c].said = "unknown" /\ pc[c] = "commit" /\ ~lost[c]
(* The provider of the test: a refresh gives a new token, and an approval  *)
(* the one it takes, where there is one.                                   *)
AsTheTest(c) ==
  /\ pc[c] \in {"send", "late"} /\ live' # live => issued' = issued + 1
  /\ pc[c] = "approve" /\ live # {} => live' = live
(* It has died, and its lease is not over yet.                             *)
LeavesOff ==
  /\ pc[first] \notin {"idle", "dead"} /\ faults = 0 /\ faults' = 1
  /\ Go(first, "dead") /\ me' = [me EXCEPT ![first] = [Fresh EXCEPT !.p = me[first].p]]
  /\ UNCHANGED <<Store, Locks, Kept, Provider, lost, starts, expires, approvals>>
MeetsNext ==
  \/ \E c \in Callers :
       /\ \/ c \notin came /\ Kind(c) /\ came' = came \cup {c}
          \/ Goes(c) /\ AsTheTest(c) /\ came' = IF Again(c) THEN came \ {c} ELSE came
       /\ UNCHANGED how
  \/ /\ Fails(first) /\ UNCHANGED came
     /\ how' = IF pc'[first] = "dead" THEN "dies" ELSE "stalls"
  \/ LeavesOff /\ UNCHANGED came /\ how' = "dies"
(* Which access token is where.  One that a caller finds, it has in hand.  *)
IsGiven(c) == pc[c] \in {"send", "late", "approve"} /\ me[c].got = 0 /\ me'[c].got # 0
IsPut(c) ==
  /\ pc'[c] \notin {pc[c], "dead"}
  /\ (pc[c] = "keepA" /\ Keeps(c)) \/ (pc[c] = "storeA" /\ Puts(c))
Access ==
  /\ given' = given + Cardinality({c \in Callers : IsGiven(c)})
  /\ hand' = [c \in Callers |->
       IF IsGiven(c) THEN given' ELSE IF pc[c] = "look" THEN has[me[c].p] ELSE hand[c]]
  /\ has' = [p \in Places |->
       LET by == {c \in Callers : me[c].p = p /\ IsPut(c)} IN
       IF by = {} THEN has[p] ELSE hand[CHOOSE c \in by : TRUE]]
Meets ==
  /\ Init /\ came = {} /\ how = "none"
  /\ given = 0 /\ hand = [c \in Callers |-> 0] /\ has = [p \in Places |-> 0]
  /\ [][MeetsNext /\ Access]_<<vars, came, how, given, hand, has>>

Token(t) ==
  ToString(t) \o (IF sent[t].n = 0 THEN "" ELSE IF ended[t].n # sent[t].n THEN " sent"
                  ELSE " ended " \o ToString(ended[t].next))
  \o (IF t \in live THEN " live; " ELSE "; ")
RECURSIVE Tokens_(_)
Tokens_(t) == IF t > issued THEN "" ELSE Token(t) \o Tokens_(t + 1)
(* What the places have, whichever has which: the smaller number first.    *)
Has ==
  LET all == {rt[p] : p \in Places}
      least == CHOOSE n \in all : \A m \in all : n <= m
      most == CHOOSE n \in all : \A m \in all : n >= m
  IN ToString(least) \o (IF Cardinality(Places) = 1 THEN "" ELSE " and " \o ToString(most))
End ==
  "has " \o Has \o ", " \o ToString(Cardinality({p \in Places : at[p] = "good"})) \o " good"
  (* Of one place: whether that is the last one that was given.            *)
  \o (IF Cardinality(Places) = 1 /\ at[P] = "good" /\ has[P] # given
         THEN ", not the last" ELSE "") \o ": "
  \o Tokens_(1) \o (IF reused THEN "reused" ELSE "")
IsOver ==
  /\ \A c \in Callers : pc[c] \in {"idle", "dead"}
  /\ \A c \in Callers \ came :
       ~(c = second /\ Second = "approves")
         /\ (rt[PlaceOf(c)] = 0 \/ at[PlaceOf(c)] = "good")
Prints == IsOver => PrintT(<<"end", how \o ": " \o End>>)
=============================================================================
