------------------------------ MODULE Refresh ------------------------------
(***************************************************************************)
(* The refresh tokens of a tenant at one issuer.  oauth-runs.ts keeps them *)
(* in a vault for each place (a person, a name and a configuration), and   *)
(* what was done with each token beside that, for whoever has it.          *)
(*                                                                         *)
(* A caller is one step `refresh` of a run (stepsOf), or one approval of   *)
(* the person (approvedBy).  Its run is leased, so a caller that is dead   *)
(* or was given up on has lost its run (`lost`).  That `alone` lets one    *)
(* trade at a time into a vault, and takes over from who has lost its run, *)
(* is shown in ../kernel-routes and taken as given: `lockP`, `lockT`.      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Callers, Nobody,
  Places,        \* they all begin with the refresh token 1
  MaxToken,      \* how many refresh tokens the provider can give
  MaxStarts,     \* how often a refresh is begun, or 0 for as often as it takes
  MaxExpires, MaxApprovals,
  Faults,        \* of "dies", "stalls", "slow", "lost", "down", "unkept"
  MaxFaults,
  GivesAgain,    \* an approval, or a refresh, may give a token there was before
  SendsLate,     \* a caller may be held up between its last look and its request
  Without        \* the line that is taken out, the name of two, or "nothing"

VARIABLES
  rt, at,        \* by place: the refresh token or 0, and the access token
  lockP, lockT,  \* by place, and by token: who trades there, or Nobody
  sent, ended,   \* by token: the mark that it was sent, and how that ended
  live, issued,  \* the provider: the tokens it takes, and how many there are
  reused,        \* it has seen one that it had taken already
  pc, me, lost,
  marks, starts, expires, approvals, faults

vars == <<rt, at, lockP, lockT, sent, ended, live, issued, reused, pc, me, lost,
          marks, starts, expires, approvals, faults>>

(* Two lines keep a token from two callers at once: "TokenAlone" is both.  *)
(* A caller looks twice before a request, at the lease of its run and then  *)
(* at its mark: "LastLook" is both.                                        *)
Lacks(line) ==
  \/ Without = line
  \/ Without = "TokenAlone" /\ line \in {"AloneToken", "LookMark"}
  \/ Without = "LastLook" /\ line \in {"LookMine", "LookLease"}
Tokens == 1..MaxToken
(* n: which mark it is.  isOld: a lease has passed since it was made.       *)
NoMark == [n |-> 0, c |-> Nobody, p |-> Nobody, isOld |-> FALSE]
NoEnd == [n |-> 0, next |-> 0]
Nothing == [ended |-> {}, lapsed |-> {}, made |-> {}]
(* from: the token of the place as it looked.  tok: the one it has come to. *)
(* ranR, knowsR, knowsA: the versions that the runner read before the step, *)
(* and that the caller read last, are still those there.  isMine: the access *)
(* token of the place is the one this caller has got, or began with.  isOld: *)
(* the one it has got has ended.  left: which of the two the store has     *)
(* failed to keep.                                                         *)
Fresh == [p |-> Nobody, from |-> 0, tok |-> 0, got |-> 0, n |-> 0, said |-> "none",
          ranR |-> FALSE, knowsR |-> FALSE, knowsA |-> FALSE, isMine |-> FALSE,
          isOld |-> FALSE, quiet |-> FALSE, before |-> Nothing, left |-> {}]

Init ==
  /\ rt = [p \in Places |-> 1]
  /\ at = [p \in Places |-> "none"]
  /\ lockP = [p \in Places |-> Nobody]
  /\ lockT = [t \in Tokens |-> Nobody]
  /\ sent = [t \in Tokens |-> NoMark]
  /\ ended = [t \in Tokens |-> NoEnd]
  /\ live = {1} /\ issued = 1 /\ reused = FALSE
  /\ pc = [c \in Callers |-> "idle"]
  /\ me = [c \in Callers |-> Fresh]
  /\ lost = [c \in Callers |-> FALSE]
  /\ marks = 0 /\ starts = 0 /\ expires = 0 /\ approvals = 0 /\ faults = 0

(* What a token was replaced with: `next`, only for the mark there is now. *)
NextOf(t) ==
  IF sent[t].n # 0 /\ ended[t].n = sent[t].n THEN ended[t].next ELSE 0
RECURSIVE Follow(_, _)
Follow(t, left) ==
  IF NextOf(t) = 0 \/ Lacks("Follow") THEN t
  ELSE IF left = 0 THEN 0 ELSE Follow(NextOf(t), left - 1)
Latest(t) == Follow(t, MaxToken)

Free(lock) == IF lock = Nobody THEN TRUE ELSE lost[lock] /\ ~Lacks("TakeOver")
IsMine(c) == sent[me[c].tok].n = me[c].n
(* The last look before a request is isMine(): the mark is still there, and *)
(* there is time for a call before it is a lease old.  So the provider does *)
(* not read the request after that, and the look and the request are one    *)
(* step.  Without that time ("LookRoom") the mark may lapse in between.     *)
(* Without the look the one at the lease is the last.                      *)
HasRun(c) == ~lost[c] \/ Lacks("LookLease")
MaySend(c) ==
  IF Lacks("LookMine") THEN HasRun(c)
  ELSE IsMine(c) /\ (~sent[me[c].tok].isOld \/ Lacks("LookLapsed"))
(* `asked` is a time in the code.  Here a caller remembers which marks had *)
(* ended, had lapsed, or were made by then.  A mark lapses with the lease   *)
(* of its caller, or while that one is slow and has its run still.         *)
Now ==
  LET there == {t \in Tokens : sent[t].n # 0} IN
  [ended |-> {sent[t].n : t \in {u \in there : ended[u].n = sent[u].n}},
   lapsed |-> {sent[t].n : t \in {u \in there : lost[sent[u].c] \/ sent[u].isOld}},
   made |-> {sent[t].n : t \in there}]

(* A change of a vault: whoever knew the version before knows it no more.  *)
Knows(p, r, a) ==
  [d \in Callers |->
     IF me[d].p # p THEN me[d]
     ELSE [me[d] EXCEPT !.ranR = @ /\ ~r, !.knowsR = @ /\ ~r,
                        !.knowsA = @ /\ ~a, !.isMine = @ /\ ~a]]

Go(c, to) == pc' = [pc EXCEPT ![c] = to]
Store == <<rt, at>>
Locks == <<lockP, lockT>>
Kept == <<sent, ended, marks>>
Provider == <<live, issued, reused>>
Counts == <<starts, expires, approvals, faults>>

---------------------------------------------------------------------------
(* The step `refresh`.                                                     *)
(* It is begun where a look has found no access token that is good, which  *)
(* drops one that is not.                                                  *)
Begins(c) ==
  /\ pc[c] = "idle" /\ (starts < MaxStarts \/ MaxStarts = 0)
  /\ \E p \in Places :
       /\ rt[p] # 0 /\ at[p] # "good"
       /\ at' = [at EXCEPT ![p] = "none"]
       /\ me' = [Knows(p, FALSE, at[p] = "old") EXCEPT ![c] = [Fresh EXCEPT !.p = p, !.ranR = TRUE]]
  /\ starts' = IF MaxStarts = 0 THEN 0 ELSE starts + 1
  /\ Go(c, "place")
  /\ UNCHANGED <<rt, Locks, Kept, Provider, lost, expires, approvals, faults>>

(* aloneAs(admitted, vault): the only one of its place, or none at all.    *)
TakesPlace(c) ==
  /\ pc[c] = "place"
  /\ IF Free(lockP[me[c].p]) \/ Lacks("AlonePlace")
       THEN lockP' = [lockP EXCEPT ![me[c].p] = c] /\ Go(c, "look")
       ELSE UNCHANGED lockP /\ Go(c, "idle")
  /\ UNCHANGED <<Store, lockT, Kept, Provider, me, lost, Counts>>

(* The versions are read before the values, so a change in between shows.  *)
Looks(c) ==
  LET p == me[c].p
      tok == Latest(rt[p])
      isFound == rt[p] # 0 /\ at[p] = "good" /\ ~Lacks("LookFresh")
      goesOn == rt[p] # 0 /\ ~isFound /\ tok # 0
  IN
  /\ pc[c] = "look"
  /\ me' = [me EXCEPT ![c].knowsR = TRUE, ![c].knowsA = TRUE, ![c].isMine = TRUE,
              ![c].from = IF goesOn THEN rt[p] ELSE 0,
              ![c].tok = IF goesOn THEN tok ELSE 0,
              ![c].got = IF isFound THEN rt[p] ELSE 0,
              ![c].said = IF isFound THEN "refreshed"
                          ELSE IF rt[p] = 0 \/ goesOn THEN "none" ELSE "rejected"]
  /\ Go(c, IF goesOn THEN "token" ELSE "freeP")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, lost, Counts>>

(* aloneAs(admitted, one.vault): the only one with this token.             *)
TakesToken(c) ==
  LET t == me[c].tok IN
  /\ pc[c] = "token"
  /\ IF Free(lockT[t]) \/ Lacks("AloneToken")
       THEN lockT' = [lockT EXCEPT ![t] = c] /\ Go(c, "next")
       ELSE UNCHANGED lockT /\ Go(c, "freeP")
  /\ UNCHANGED <<Store, lockP, Kept, Provider, me, lost, Counts>>

(* one.next(): another run had it replaced meanwhile.  Then latestOf goes  *)
(* from the token that the place had once more.                            *)
LooksNext(c) ==
  LET t == me[c].tok
      latest == Latest(me[c].from)
      isReplaced == NextOf(t) # 0 /\ ~Lacks("Follow") /\ ~Lacks("LookNext")
  IN
  /\ pc[c] = "next"
  /\ IF isReplaced
       THEN /\ me' = [me EXCEPT ![c].tok = latest,
                         ![c].said = IF latest = 0 THEN "rejected" ELSE "none"]
            /\ lockT' = [lockT EXCEPT ![t] = IF @ = c THEN Nobody ELSE @]
            /\ Go(c, IF latest = 0 THEN "freeP" ELSE "token")
       ELSE /\ me' = [me EXCEPT ![c].before = Now, ![c].from = 0]
            /\ UNCHANGED lockT
            /\ Go(c, "mark")
  /\ UNCHANGED <<Store, lockP, Kept, Provider, lost, Counts>>

(* sentOnce: it is written down before the token is sent that it is.       *)
Marks(c) ==
  LET t == me[c].tok IN
  /\ pc[c] = "mark"
  /\ IF sent[t].n # 0 /\ ~Lacks("LookMark")
       THEN /\ me' = [me EXCEPT ![c].said = "rejected"]
            /\ Go(c, "freeT")
            /\ UNCHANGED <<sent, marks>>
       ELSE /\ marks' = marks + 1
            /\ sent' = [sent EXCEPT ![t] = [n |-> marks + 1, c |-> c, p |-> me[c].p, isOld |-> FALSE]]
            /\ me' = [me EXCEPT ![c].n = marks + 1]
            /\ Go(c, "renew")
  /\ UNCHANGED <<Store, Locks, ended, Provider, lost, Counts>>

(* renew(): only who has the run gets a whole lease from here on.  A caller *)
(* that is given up on after this is so a lease later: see Fails.          *)
Renews(c) ==
  /\ pc[c] = "renew"
  /\ Go(c, IF ~(HasRun(c) \/ Lacks("LookMine")) THEN "end"
           ELSE IF SendsLate \/ Lacks("LookRoom") THEN "mine" ELSE "send")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, me, lost, Counts>>
IsRenewed(c) == pc[c] \in {"mine", "send", "late"} /\ ~Lacks("LookLease")

(* isMine() just before the request, which reads the clock last.  Only with *)
(* SendsLate, or without LookRoom, is there time between that and the      *)
(* moment at which the provider reads the request.                         *)
LooksMine(c) ==
  /\ pc[c] = "mine"
  /\ Go(c, IF MaySend(c) THEN "late" ELSE "end")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, me, lost, Counts>>

New == IF issued < MaxToken THEN {issued + 1} ELSE {}
Old == IF GivesAgain THEN 1..issued ELSE {}
Gives(n) == issued' = IF n > issued THEN n ELSE issued

Sends(c) ==
  LET t == me[c].tok
      isSent == pc[c] = "late" \/ MaySend(c)
      isLost == "lost" \in Faults /\ faults < MaxFaults
      isDown == "down" \in Faults /\ faults < MaxFaults
  IN
  /\ pc[c] \in {"send", "late"}
  /\ \/ /\ ~isSent
        /\ Go(c, "end")
        /\ UNCHANGED <<me, Provider, faults>>
     \/ /\ isSent
        /\ reused' = (reused \/ t \notin live)
        /\ \E n \in New \cup (Old \ {t}) :
             /\ live' = (live \ {t}) \cup {n}
             /\ Gives(n)
             /\ \/ /\ me' = [me EXCEPT ![c].got = n, ![c].said = "refreshed"]
                   /\ Go(c, "keepR")
                   /\ UNCHANGED faults
                \/ /\ isLost
                   /\ faults' = faults + 1
                   /\ me' = [me EXCEPT ![c].said = "unknown"]
                   /\ Go(c, IF Lacks("LostIsUnknown") THEN "unmark" ELSE "end")
     \/ /\ isSent /\ isDown
        /\ faults' = faults + 1
        /\ Go(c, "unmark")
        /\ UNCHANGED <<me, Provider>>
  /\ UNCHANGED <<Store, Locks, Kept, lost, starts, expires, approvals>>

(* The provider has said that it did not take it.                          *)
Unmarks(c) ==
  LET t == me[c].tok IN
  /\ pc[c] = "unmark"
  /\ sent' = [sent EXCEPT ![t] =
       IF (IsMine(c) \/ Lacks("UnmarkMine")) /\ ~Lacks("Unmark") THEN NoMark ELSE @]
  /\ Go(c, "end")
  /\ UNCHANGED <<Store, Locks, ended, marks, Provider, me, lost, Counts>>

(* keep(): in place of the version it knew, or of nothing.  An access token *)
(* that this caller puts is as good as the one it has got.                 *)
AccessBy(c) == [at EXCEPT ![me[c].p] = IF me[c].isOld THEN "old" ELSE "good"]
(* The store fails with the change or without it (`made`).  Then keepAll    *)
(* ends, and what it has not stored is for the runner.                     *)
IsUnkept(c) ==
  /\ "unkept" \in Faults /\ faults < MaxFaults /\ faults' = faults + 1
  /\ Go(c, "given")
KeepsRefresh(c) ==
  LET p == me[c].p
      keeps == me[c].knowsR \/ rt[p] = 0 \/ Lacks("KeepKnown")
  IN
  /\ pc[c] = "keepR"
  /\ \/ /\ IF keeps
             THEN rt' = [rt EXCEPT ![p] = me[c].got] /\ me' = Knows(p, TRUE, FALSE)
             ELSE UNCHANGED <<rt, me>>
        /\ Go(c, "keepA") /\ UNCHANGED faults
     \/ /\ IsUnkept(c)
        /\ \/ UNCHANGED rt /\ me' = [me EXCEPT ![c].left = {"R", "A"}]
           \/ /\ keeps /\ rt' = [rt EXCEPT ![p] = me[c].got]
              /\ me' = [Knows(p, TRUE, FALSE) EXCEPT ![c].left = {"R", "A"}]
  /\ UNCHANGED <<at, Locks, Kept, Provider, lost, starts, expires, approvals>>
(* It goes over an access token that has ended, too.                       *)
Keeps(c) ==
  \/ me[c].knowsA \/ at[me[c].p] = "none" \/ Lacks("KeepKnown")
  \/ at[me[c].p] = "old" /\ ~Lacks("KeepsEnded")
KeepsAccess(c) ==
  LET p == me[c].p IN
  /\ pc[c] = "keepA"
  /\ \/ /\ IF Keeps(c)
             THEN at' = AccessBy(c) /\ me' = [Knows(p, FALSE, TRUE) EXCEPT ![c].isMine = TRUE]
             ELSE UNCHANGED <<at, me>>
        /\ Go(c, "given") /\ UNCHANGED faults
     \/ /\ IsUnkept(c)
        /\ \/ UNCHANGED at /\ me' = [me EXCEPT ![c].left = {"A"}]
           \/ /\ Keeps(c) /\ at' = AccessBy(c)
              /\ me' = [Knows(p, FALSE, TRUE) EXCEPT ![c].isMine = TRUE, ![c].left = {"A"}]
  /\ UNCHANGED <<rt, Locks, Kept, Provider, lost, starts, expires, approvals>>

(* givenAgain(asked, quiet): the mark of the token an answer has goes only *)
(* where nobody can have sent it after that answer was asked for.          *)
IsOlder(c, t) ==
  LET m == sent[t] IN
  \/ Lacks("GivenCompared")
  \/ IF me[c].quiet /\ m.p = me[c].p THEN m.n \in me[c].before.made
     ELSE IF ended[t].n = m.n THEN m.n \in me[c].before.ended
     ELSE m.n \in me[c].before.lapsed
GivenAgain(c) ==
  LET t == me[c].got IN
  sent' = [sent EXCEPT ![t] =
    IF @.n # 0 /\ IsOlder(c, t) /\ ~Lacks("Given") THEN NoMark ELSE @]
(* What a caller needs no more is forgotten, which makes fewer states.     *)
Forgets(c) == me' = [me EXCEPT ![c].before = Nothing, ![c].quiet = FALSE]
Given(c) ==
  /\ pc[c] = "given"
  /\ GivenAgain(c) /\ Forgets(c)
  /\ Go(c, "end")
  /\ UNCHANGED <<Store, Locks, ended, marks, Provider, lost, Counts>>

(* one.end(mark, next)                                                     *)
Ends(c) ==
  LET t == me[c].tok IN
  /\ pc[c] = "end"
  /\ IF IsMine(c) \/ Lacks("EndMine")
       THEN ended' = [ended EXCEPT ![t] = [n |-> sent[t].n, next |-> me[c].got]]
       ELSE UNCHANGED ended
  /\ Go(c, "freeT")
  /\ UNCHANGED <<Store, Locks, sent, marks, Provider, me, lost, Counts>>
StillNeeded(m) ==
  LET n == [Fresh EXCEPT !.p = m.p, !.said = m.said, !.ranR = m.ranR]
      kept == [n EXCEPT !.got = m.got, !.isMine = m.isMine, !.isOld = m.isOld]
  IN
  IF m.said # "refreshed" THEN n
  ELSE IF m.left # {} THEN [kept EXCEPT !.left = m.left, !.knowsR = m.knowsR, !.knowsA = m.knowsA]
  ELSE IF Lacks("StoresOnce") THEN kept ELSE n
FreesToken(c) ==
  LET t == me[c].tok IN
  /\ pc[c] = "freeT"
  /\ lockT' = [lockT EXCEPT ![t] = IF @ = c THEN Nobody ELSE @]
  /\ me' = [me EXCEPT ![c] = StillNeeded(@)]
  /\ Go(c, "freeP")
  /\ UNCHANGED <<Store, lockP, Kept, Provider, lost, Counts>>
FreesPlace(c) ==
  LET p == me[c].p IN
  /\ pc[c] = "freeP"
  /\ lockP' = [lockP EXCEPT ![p] = IF @ = c THEN Nobody ELSE @]
  /\ me' = [me EXCEPT ![c] = StillNeeded(@)]
  /\ Go(c, "commit")
  /\ UNCHANGED <<Store, lockT, Kept, Provider, lost, Counts>>

(* The run writes down how the step ended.  `refreshRejected` drops the    *)
(* version it was about, and then the person is asked.  A caller that has  *)
(* lost its run writes nothing.  What a refresh got, or has found there, is *)
(* stored by then (`stored`), and the runner stores it no second time.     *)
IsRefresh(c) == me[c].said = "refreshed"
StoresStill(c) == IsRefresh(c) /\ (Lacks("StoresOnce") \/ me[c].left # {}) /\ ~lost[c]
Commits(c) ==
  LET p == me[c].p
      drops == me[c].said = "rejected" /\ me[c].ranR /\ ~lost[c]
  IN
  /\ pc[c] = "commit" /\ ~StoresStill(c)
  /\ rt' = [rt EXCEPT ![p] = IF drops THEN 0 ELSE @]
  /\ me' = [(IF drops THEN Knows(p, TRUE, FALSE) ELSE me) EXCEPT ![c] = Fresh]
  /\ lost' = [lost EXCEPT ![c] = FALSE]
  /\ Go(c, "idle")
  /\ UNCHANGED <<at, Locks, Kept, Provider, Counts>>

---------------------------------------------------------------------------
(* An approval: approvedBy, for the trade of a code and for a device code. *)
(* One that was asked for earlier may come at any time.                    *)
Asks(c) ==
  /\ pc[c] = "idle" /\ approvals < MaxApprovals
  /\ \E p \in Places :
       me' = [me EXCEPT ![c] = [Fresh EXCEPT !.p = p, !.before = Now]]
  /\ approvals' = approvals + 1
  /\ Go(c, "quiet")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, lost, starts, expires, faults>>
(* noTrade: nobody of this place is out any more, or it has waited long.   *)
IsQuiet(c) ==
  /\ pc[c] = "quiet"
  /\ me' = [me EXCEPT ![c].quiet = Free(lockP[me[c].p]) \/ Lacks("Quiet")]
  /\ Go(c, "approve")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, lost, Counts>>
Approves(c) ==
  /\ pc[c] = "approve"
  /\ \E n \in New \cup Old :
       /\ live' = live \cup {n}
       /\ Gives(n)
       /\ me' = [me EXCEPT ![c].got = n]
  /\ Go(c, "again")
  /\ UNCHANGED <<Store, Locks, Kept, reused, lost, Counts>>
ApprovedAgain(c) ==
  /\ pc[c] = "again"
  /\ GivenAgain(c) /\ Forgets(c)
  /\ Go(c, "store")
  /\ UNCHANGED <<Store, Locks, ended, marks, Provider, lost, Counts>>
(* What an approval got the runner stores (settle, commit and apply in      *)
(* ../../src/kernel/run.ts).  It reads the version of each value that the  *)
(* step does not need, says in the journal how the step ended, which only  *)
(* who has the run can, and puts one value after the other over the version *)
(* it read, or where there is nothing.                                     *)
(* What the store has failed to keep of a refresh the runner stores too,   *)
(* over the version the refresh knew (`over`).  Without StoresOver, or     *)
(* StoresOnce, it goes by what it read itself.  The step needs the refresh *)
(* token, so that goes over the version from before the step.  It does not *)
(* need the access token: that goes over whatever is there.                *)
Puts(c) == me[c].knowsA \/ at[me[c].p] = "none"
Stores(c) ==
  /\ pc[c] = "store" \/ (pc[c] = "commit" /\ StoresStill(c))
  /\ me' = IF me[c].left # {} /\ ~Lacks("StoresOver") THEN me
           ELSE [me EXCEPT ![c].knowsR = IF IsRefresh(c) THEN me[c].ranR ELSE TRUE,
                           ![c].knowsA = TRUE]
  /\ Go(c, IF me[c].left = {"A"} THEN "storeA" ELSE "storeR")
  /\ UNCHANGED <<Store, Locks, Kept, Provider, lost, Counts>>
StoresRefresh(c) ==
  LET p == me[c].p IN
  /\ pc[c] = "storeR"
  /\ IF lost[c]
       THEN /\ me' = [me EXCEPT ![c] = Fresh]
            /\ lost' = [lost EXCEPT ![c] = FALSE]
            /\ Go(c, "idle") /\ UNCHANGED rt
       ELSE /\ Go(c, "storeA") /\ UNCHANGED lost
            /\ IF me[c].knowsR \/ rt[p] = 0
                 THEN rt' = [rt EXCEPT ![p] = me[c].got] /\ me' = Knows(p, TRUE, FALSE)
                 ELSE UNCHANGED <<rt, me>>
  /\ UNCHANGED <<at, Locks, Kept, Provider, Counts>>
StoresAccess(c) ==
  /\ pc[c] = "storeA"
  /\ at' = IF Puts(c) THEN AccessBy(c) ELSE at
  (* Where the same token was there already, it is still whose it was.      *)
  /\ me' = [d \in Callers |->
       IF d = c THEN Fresh ELSE IF ~Puts(c) THEN me[d]
       ELSE [Knows(me[c].p, FALSE, TRUE)[d] EXCEPT !.isMine = @ \/ (me[c].isMine /\ me[d].isMine)]]
  /\ lost' = [lost EXCEPT ![c] = FALSE]
  /\ Go(c, "idle")
  /\ UNCHANGED <<rt, Locks, Kept, Provider, Counts>>

---------------------------------------------------------------------------
Expires ==
  /\ expires < MaxExpires
  /\ \E p \in Places :
       /\ at[p] = "good" /\ at' = [at EXCEPT ![p] = "old"]
       /\ me' = [c \in Callers |-> IF me[c].p = p /\ me[c].isMine /\ me[c].got # 0
                                    THEN [me[c] EXCEPT !.isOld = TRUE] ELSE me[c]]
  /\ expires' = expires + 1
  /\ UNCHANGED <<rt, Locks, Kept, Provider, pc, lost, starts, approvals, faults>>
(* A caller dies, or is held up for longer than its lease and goes on.  One *)
(* that has asked for its lease since it made its mark had it for as long   *)
(* from then, so the mark is a lease old as well.                          *)
Fails(c) ==
  /\ pc[c] \notin {"idle", "dead"} /\ ~lost[c] /\ faults < MaxFaults
  /\ \/ /\ "dies" \in Faults /\ Go(c, "dead")
        /\ me' = [me EXCEPT ![c] = [Fresh EXCEPT !.p = me[c].p]]
        /\ UNCHANGED sent
     \/ /\ "stalls" \in Faults
        /\ sent' = IF IsRenewed(c) /\ IsMine(c) THEN [sent EXCEPT ![me[c].tok].isOld = TRUE] ELSE sent
        /\ UNCHANGED <<pc, me>>
  /\ lost' = [lost EXCEPT ![c] = TRUE]
  /\ faults' = faults + 1
  /\ UNCHANGED <<Store, Locks, ended, marks, Provider, starts, expires, approvals>>
(* A caller takes longer than a lease, and its process renews that all the *)
(* time.  Its mark is as old as that of one that is gone.                  *)
IsSlow(c) ==
  LET t == me[c].tok IN
  /\ "slow" \in Faults /\ faults < MaxFaults
  /\ pc[c] \notin {"idle", "dead"} /\ ~lost[c]
  /\ t # 0 /\ me[c].n # 0 /\ IsMine(c) /\ ~sent[t].isOld
  /\ sent' = [sent EXCEPT ![t].isOld = TRUE]
  /\ faults' = faults + 1
  /\ UNCHANGED <<Store, Locks, ended, marks, Provider, pc, me, lost, starts, expires, approvals>>

Goes(c) ==
  \/ TakesPlace(c) \/ Looks(c) \/ TakesToken(c) \/ LooksNext(c) \/ Marks(c)
  \/ Renews(c) \/ LooksMine(c) \/ Sends(c) \/ Unmarks(c) \/ KeepsRefresh(c) \/ KeepsAccess(c)
  \/ Given(c) \/ Ends(c) \/ FreesToken(c) \/ FreesPlace(c) \/ Commits(c)
  \/ IsQuiet(c) \/ Approves(c) \/ ApprovedAgain(c) \/ Stores(c)
  \/ StoresRefresh(c) \/ StoresAccess(c)
Next == Expires \/ \E c \in Callers : Begins(c) \/ Asks(c) \/ Goes(c) \/ Fails(c) \/ IsSlow(c)
Symmetry == Permutations(Callers) \cup Permutations(Places)
Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK ==
  /\ rt \in [Places -> 0..MaxToken] /\ at \in [Places -> {"good", "old", "none"}]
  /\ live \subseteq 1..issued /\ issued \in Tokens /\ faults <= MaxFaults

(* The provider never sees a token it has taken before.                    *)
SentOnce == ~reused

(* A token is sent only while the store says that it is.                   *)
SendsMarked ==
  [][\A c \in Callers :
       pc[c] \in {"send", "late"} /\ me[c].tok \in live /\ me[c].tok \notin live'
         => sent[me[c].tok].n # 0]_vars
(* With no approval that comes meanwhile, none is sent for a place that    *)
(* has an access token that is good.                                       *)
SendsForNone ==
  [][\A c \in Callers : pc[c] = "send" /\ live' # live => at[me[c].p] # "good"]_vars

(* While a caller that has its run is out with a token, nobody else is.    *)
Out(c) == pc[c] \in {"send", "late", "unmark", "keepR", "keepA", "given"}
OneIsOut ==
  \A c, d \in Callers :
    c # d /\ Out(c) /\ Out(d) /\ me[c].tok = me[d].tok => lost[c] \/ lost[d]

(* What a person has approved is not replaced by what is older.  A caller  *)
(* puts a token only over the one it had, or where there is none.          *)
NewerStays ==
  [][\A c \in Callers :
       KeepsRefresh(c) \/ (StoresRefresh(c) /\ IsRefresh(c)) => \A p \in Places :
         rt'[p] # rt[p] => rt[p] = 0 \/ me[c].knowsR]_vars

(* The same of the access token a refresh got: it comes in place of the one *)
(* that there was as the step looked, or of nothing.  The step itself puts  *)
(* it over one that has ended as well.                                     *)
NewerAccessStays ==
  [][\A c \in Callers :
       /\ KeepsAccess(c) /\ Keeps(c) => at[me[c].p] # "good" \/ me[c].isMine
       /\ StoresAccess(c) /\ IsRefresh(c) /\ Puts(c)
            => at[me[c].p] = "none" \/ me[c].isMine]_vars
(* Once a refresh has kept its access token the place has a good one.      *)
KeptGood ==
  [][\A c \in Callers :
       KeepsAccess(c) /\ faults' = faults /\ ~me[c].isOld => at'[me[c].p] = "good"]_vars

(* Nobody is left with a token that is spent.  With nobody at work, one    *)
(* that the provider does not take any more is known as sent: the next run *)
(* goes on with what replaced it, or asks the person and sends nothing.    *)
Idle == \A c \in Callers : pc[c] \in {"idle", "dead"}
SpentIsKnown ==
  Idle => \A p \in Places : rt[p] # 0 =>
    LET t == Latest(rt[p]) IN t = 0 \/ t \in live \/ sent[t].n # 0

(* With no fault, and no approval that nobody was asked for, no person is  *)
(* asked again, and every place has a token that is good for a refresh.    *)
NobodyAsked == \A p \in Places : rt[p] # 0
NothingStuck ==
  Idle => \A p \in Places : Latest(rt[p]) \in live /\ sent[Latest(rt[p])].n = 0

(* Hard cases that are to be reached.                                      *)
NeverFollowed == \A c \in Callers : ~(pc[c] = "mark" /\ me[c].tok # rt[me[c].p])
(* An earlier token was given again meanwhile, and it goes back to that.   *)
NeverWentBack ==
  [][\A c \in Callers :
       pc[c] = "next" /\ pc'[c] = "token" => me'[c].tok = Latest(me[c].tok)]_vars
NeverGivenBack ==
  \A c \in Callers : ~(pc[c] = "again" /\ sent[me[c].got].n # 0 /\ IsOlder(c, me[c].got))
NeverSentBesideLost ==
  \A c, d \in Callers : ~(c # d /\ Out(c) /\ Out(d) /\ me[c].tok = me[d].tok)

---------------------------------------------------------------------------
(* Once no access token expires any more and callers go on, each place has *)
(* a good one or its person is asked.  With MaxStarts = 0 nothing but that *)
(* ends the refreshes.                                                     *)
Fair ==
  /\ Spec
  /\ \A c \in Callers : WF_vars(Goes(c)) /\ WF_vars(Begins(c))
Settles == \A p \in Places : <>[](at[p] = "good" \/ rt[p] = 0)
=============================================================================
