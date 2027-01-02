-------------------------------- MODULE Poll --------------------------------
(***************************************************************************)
(* The polls for one device code (RFC 8628, 3.4 and 3.5): `hear`,          *)
(* `keepHeard`, `tell` and `answered` in device-routes.ts.                 *)
(*                                                                         *)
(* Whoever asks for a run that shows a code polls the provider, if it is   *)
(* time to and nobody else does.  What is known of the code is one value   *)
(* in the vault of the person.  Time goes in ticks: a caller that is not   *)
(* held up has sent its poll `Out` ticks after it looked, and has written  *)
(* down what came of it before `Lease` ticks have passed.  An answer      *)
(* takes `Call` ticks at most, whenever its request has left, and the      *)
(* provider may read the request at any time until then.                   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Callers, Nobody,
  MaxTime, MaxStarts, MaxRequests,
  Every, MaxEvery,   \* the interval the provider gives, and the longest it comes to
  Out, Lease,
  Faults, MaxFaults, \* of "dies", "lost", "stalls" anywhere, "waits" with a poll to send
  SendsLate,         \* a caller may be held up between its last look and its request
  Without            \* the line that is taken out, "LookAgain" for two, or "nothing"

VARIABLES
  now,
  known,             \* the value, and whether it is there
  code,              \* the provider: "pending", "approved", "denied" or "spent"
  arrived, given,    \* when it was polled last; the interval that it has given by then
  early,             \* a poll came before that: "no", "early", or "unheard"
  open, closed,      \* the request that is open, and how each before it was closed
  told, grant,       \* what the open request was told; the run has the code still
  heard, successes,  \* an approval was heard; how many requests were told of one
  pc, me, stalled,
  starts, faults, cancels

vars == <<now, known, code, arrived, given, early, open, closed, told, grant,
          heard, successes, pc, me, stalled, starts, faults, cancels>>
Requests == 1..MaxRequests
(* A tick is as long as a call to the provider may take (CALL_MS).         *)
Call == 1
(* The last look before a request has two halves: "LookAgain" is both.     *)
Lacks(line) == Without = line \/ (Without = "LookAgain" /\ line \in {"LookOut", "LookTime"})
Max(a, b) == IF a > b THEN a ELSE b
Min(a, b) == IF a < b THEN a ELSE b
Gone == [there |-> FALSE, every |-> 0, nextAt |-> 0, out |-> Nobody, ending |-> "none", for |-> 0]
Slower(every) == Min(MaxEvery, every + 1)
(* since, left: when it looked first, and when its poll left.              *)
(* knows: the value is the one this caller has read.                       *)
NoOne == [q |-> 0, every |-> 0, since |-> 0, left |-> 0, said |-> "none", knows |-> FALSE]

Init ==
  /\ now = 0
  /\ known = [Gone EXCEPT !.there = TRUE, !.every = Every, !.nextAt = Every]
  /\ code = "pending" /\ arrived = 0 /\ given = Every /\ early = "no"
  /\ open = 1 /\ closed = [q \in Requests |-> "no"] /\ told = "none" /\ grant = TRUE
  /\ heard = FALSE /\ successes = 0
  /\ pc = [c \in Callers |-> "idle"] /\ me = [c \in Callers |-> NoOne]
  /\ stalled = [c \in Callers |-> FALSE]
  /\ starts = 0 /\ faults = 0 /\ cancels = 0

Go(c, to) == pc' = [pc EXCEPT ![c] = to]
Set(c, field, value) == me' = [me EXCEPT ![c][field] = value]
Provider == <<code, arrived, given, early>>
Run == <<open, closed, told, grant, heard, successes>>
Counts == <<starts, faults, cancels>>
(* Every change gives the value another version.                           *)
Puts(c, value, then) ==
  /\ known' = value
  /\ me' = [d \in Callers |->
       LET old == IF d = c THEN then ELSE me[d] IN [old EXCEPT !.knows = FALSE]]

---------------------------------------------------------------------------
Comes(c) ==
  /\ pc[c] = "idle" /\ starts < MaxStarts /\ told = "none"
  /\ starts' = starts + 1
  /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.q = open]]
  /\ Go(c, "look")
  /\ UNCHANGED <<now, known, Provider, Run, stalled, faults, cancels>>

(* hear: what is known, with its version.                                  *)
Looks(c) ==
  LET q == me[c].q
      isOther == known.for # 0 /\ known.for # q
      isTaken == closed[known.for] = "taken" /\ Without # "TakenLooked"
  IN
  /\ pc[c] = "look"
  /\ CASE ~known.there -> Set(c, "said", "expired") /\ Go(c, "tell")
       [] known.there /\ known.ending # "none" /\ ~isOther ->
            Set(c, "said", known.ending) /\ Go(c, "tell")
       [] known.there /\ known.ending # "none" /\ isOther /\ isTaken ->
            Set(c, "said", "expired") /\ Go(c, "tell")
       [] known.there /\ known.ending # "none" /\ isOther /\ ~isTaken ->
            /\ me' = [me EXCEPT ![c].knows = TRUE, ![c].said = known.ending]
            /\ Go(c, "mine")
       [] known.there /\ known.ending = "none" /\ now < known.nextAt /\ Without # "NextAt" ->
            UNCHANGED me /\ Go(c, "leaves")
       [] OTHER ->
            (* A poll that is out still was never heard of, so it counts as  *)
            (* one whose reply is lost.                                      *)
            /\ me' = [me EXCEPT ![c].knows = TRUE, ![c].since = now, ![c].every =
                 IF known.out # Nobody /\ ~Lacks("SlowUnheard") THEN Slower(known.every)
                 ELSE known.every]
            /\ Go(c, "mark")
  /\ UNCHANGED <<now, known, Provider, Run, stalled, Counts>>
(* The ending is for this request from now on.                             *)
TakesEnding(c) ==
  /\ pc[c] = "mine"
  /\ IF me[c].knows \/ Without = "EndingCompared"
       THEN Puts(c, [known EXCEPT !.for = me[c].q, !.ending = me[c].said], me[c]) /\ Go(c, "tell")
       ELSE UNCHANGED <<known, me>> /\ Go(c, "look")
  /\ UNCHANGED <<now, Provider, Run, stalled, Counts>>
(* It says that it polls, over the version it has read.  If it dies with a *)
(* longer interval in hand, the next one polls late enough for that, from  *)
(* when the provider may have read its poll.                               *)
Marks(c) ==
  LET read == IF Lacks("FreeRead") THEN Out ELSE Out + Call
      free == me[c].since + (IF Without = "FreeLate" THEN me[c].every
                             ELSE Max(Lease, read + (IF Lacks("FreeLonger") THEN me[c].every
                                                     ELSE Slower(me[c].every)))) IN
  /\ pc[c] = "mark"
  /\ IF me[c].knows \/ Without = "MarkCompared"
       THEN Puts(c, [known EXCEPT !.out = c, !.nextAt = free, !.every = me[c].every], me[c])
            /\ Go(c, "ask")
       ELSE UNCHANGED <<known, me>> /\ Go(c, "leaves")
  /\ UNCHANGED <<now, Provider, Run, stalled, Counts>>

---------------------------------------------------------------------------
(* A last look, whether the poll is still its own and there is time left   *)
(* for the answer and to keep it: `Out` ticks and no more have passed.      *)
(* Then the poll comes to the provider, which says what there is.  The     *)
(* reply is a step of its own.  A poll that does not leave counts as one    *)
(* without an answer.  Only with SendsLate is there time after the look.   *)
(* A caller that died with the word that the interval is longer: `Fails`.   *)
Unheard == IF \E c \in Callers : pc[c] = "dead" /\ me[c].said = "slow" THEN 1 ELSE 0
IsMine(c) == known.there /\ known.out = c
MayPoll(c) ==
  /\ IsMine(c) \/ Lacks("LookOut")
  /\ \/ now <= me[c].since + Out \/ Lacks("LookTime")
     \/ now < me[c].since + Lease /\ Lacks("LookRoom")
Asked(c, said) == me' = [me EXCEPT ![c].said = said, ![c].left = now]
LooksAgain(c) ==
  /\ SendsLate /\ pc[c] = "ask" /\ MayPoll(c)
  /\ Go(c, "late")
  /\ UNCHANGED <<now, known, Provider, Run, me, stalled, Counts>>
Polls(c) ==
  /\ pc[c] = "late" \/ (pc[c] = "ask" /\ ~(SendsLate /\ MayPoll(c)))
  (* Who was held up only until here goes on at once.                      *)
  /\ stalled' = [stalled EXCEPT ![c] = @ /\ "waits" \notin Faults]
  /\ IF pc[c] = "ask" /\ ~MayPoll(c)
       THEN Set(c, "said", "slow") /\ Go(c, "keep") /\ UNCHANGED Provider
       ELSE /\ arrived' \in {now, now + Call}
            (* This poll may come at once, however long the one before took. *)
            /\ early' = IF now >= arrived + given THEN early
                         ELSE IF now < arrived + given - Unheard THEN "early"
                         ELSE IF early = "no" THEN "unheard" ELSE early
            /\ Go(c, "reply")
            /\ \/ /\ code = "pending" /\ UNCHANGED code
                  /\ \E said \in {"pending", "slow"} : Asked(c, said)
               \/ /\ code # "pending"
                  /\ code' = "spent"
                  /\ Asked(c, IF code = "spent" THEN "expired" ELSE code)
            (* The provider counts by what it has said, whoever hears it.    *)
            /\ given' = IF me'[c].said = "slow" THEN Slower(given) ELSE given
  /\ UNCHANGED <<now, known, Run, Counts>>
Hears(c) ==
  /\ pc[c] = "reply" /\ now >= arrived
  /\ \/ UNCHANGED <<me, faults>>
     \/ /\ "lost" \in Faults /\ faults < MaxFaults
        /\ faults' = faults + 1 /\ Set(c, "said", "slow")
  /\ heard' = (heard \/ me'[c].said = "approved")
  /\ Go(c, "keep")
  /\ UNCHANGED <<now, known, Provider, open, closed, told, grant, successes,
                 stalled, starts, cancels>>
(* keepHeard: unless the code has ended without it.                        *)
Keeps(c) ==
  LET isEnd == me[c].said \notin {"pending", "slow"}
      every == IF me[c].said = "slow" /\ Without # "Slower"
                 THEN Slower(me[c].every) ELSE me[c].every
      before == [known EXCEPT !.out = Nobody, !.every = every]
      next == IF isEnd THEN [before EXCEPT !.ending = me[c].said, !.for = me[c].q]
                       ELSE [before EXCEPT !.nextAt = now + every]
      heardOf == IF known.there THEN known.ending ELSE IF isEnd THEN "expired" ELSE "none"
      isOut == (known.there /\ known.out = c) \/ Without = "OutCompared"
  IN
  /\ pc[c] = "keep"
  /\ IF Without = "KeptFirst" /\ isEnd
       THEN UNCHANGED <<known, me>> /\ Go(c, "tell")
     ELSE IF isOut
       THEN /\ Puts(c, next, me[c])
            /\ Go(c, IF isEnd THEN "tell" ELSE "leaves")
     ELSE /\ UNCHANGED known
          (* What is there by now counts.  Where that is nothing, the code *)
          (* has expired for who brings its end, and nobody else says so.  *)
          /\ Set(c, "said", heardOf)
          /\ Go(c, IF heardOf = "none" THEN "leaves" ELSE "tell")
  /\ UNCHANGED <<now, Provider, Run, stalled, Counts>>

---------------------------------------------------------------------------
(* tell: the run is told, unless the request was closed meanwhile.  Then   *)
(* the next one that shows the code is.  Where another caller has the run  *)
(* nobody is told, and what is kept stays for whoever comes next.  The     *)
(* version of what is known is read before that.                           *)
Notes(c) ==
  /\ pc[c] = "tell"
  /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.q = me[c].q, !.said = me[c].said, !.knows = TRUE]]
  /\ Go(c, "say")
  /\ UNCHANGED <<now, known, Provider, Run, stalled, Counts>>
Tells(c) ==
  LET q == me[c].q IN
  /\ pc[c] = "say"
  /\ \/ /\ \E d \in Callers \ {c} : pc[d] # "idle"
        /\ Go(c, "leaves") /\ UNCHANGED <<told, closed, successes, me>>
     \/ IF q = open /\ told = "none"
       THEN /\ told' = me[c].said
            /\ closed' = [closed EXCEPT ![q] = "taken"]
            /\ successes' = successes + (IF me[c].said = "approved" THEN 1 ELSE 0)
            /\ Go(c, "forget") /\ UNCHANGED me
        ELSE IF closed[q] = "taken" \/ told # "none"
          THEN Go(c, "forget") /\ UNCHANGED <<told, closed, successes, me>>
        ELSE /\ Set(c, "q", open) /\ Go(c, "look")
             /\ UNCHANGED <<told, closed, successes>>
  /\ UNCHANGED <<now, known, Provider, open, grant, heard, stalled, Counts>>
(* The run has the code no more, and then what is known of it goes, over   *)
(* the version that was read.                                              *)
Forgets(c) ==
  /\ pc[c] = "forget"
  /\ IF closed[me[c].q] = "taken"
       THEN grant' = FALSE /\ Go(c, "forgotten")
       ELSE UNCHANGED grant /\ Go(c, "leaves")
  /\ UNCHANGED <<now, known, Provider, open, closed, told, heard, successes, me,
                 stalled, Counts>>
Drops(c) ==
  /\ pc[c] = "forgotten"
  /\ IF me[c].knows THEN Puts(c, Gone, me[c]) ELSE UNCHANGED <<known, me>>
  /\ Go(c, "leaves")
  /\ UNCHANGED <<now, Provider, Run, stalled, Counts>>
Leaves(c) ==
  /\ pc[c] = "leaves"
  /\ Go(c, "idle") /\ stalled' = [stalled EXCEPT ![c] = FALSE]
  /\ me' = [me EXCEPT ![c] = NoOne]
  /\ UNCHANGED <<now, known, Provider, Run, Counts>>

(* answered: the person has chosen something else here.  It is kept first, *)
(* over whatever is there.                                                 *)
Cancels(c) ==
  /\ pc[c] = "idle" /\ told = "none" /\ cancels < 1 /\ starts < MaxStarts
  /\ cancels' = cancels + 1 /\ starts' = starts + 1
  /\ LET mine == [NoOne EXCEPT !.q = open, !.said = "declined"] IN
     IF known.there
       THEN Puts(c, [known EXCEPT !.out = IF Without = "CancelOut" THEN @ ELSE Nobody,
                                 !.ending = "declined", !.for = open], mine)
       ELSE UNCHANGED known /\ me' = [me EXCEPT ![c] = mine]
  /\ Go(c, "tell")
  /\ UNCHANGED <<now, Provider, Run, stalled, faults>>

---------------------------------------------------------------------------
PersonDecides ==
  /\ code = "pending" /\ \E said \in {"approved", "denied"} : code' = said
  /\ UNCHANGED <<now, known, given, arrived, early, Run, pc, me, stalled, Counts>>
(* The deadline of the request passes, and the run asks anew with the code *)
(* it has.                                                                 *)
Deadline ==
  /\ told = "none" /\ open < MaxRequests
  /\ closed' = [closed EXCEPT ![open] = "late"] /\ open' = open + 1
  /\ UNCHANGED <<now, known, Provider, told, grant, heard, successes, pc, me,
                 stalled, Counts>>
(* A run that was told, and finds the code it was told of still there.     *)
ShowsAgain ==
  /\ told # "none" /\ grant /\ open < MaxRequests
  /\ \A c \in Callers : pc[c] \in {"idle", "dead"}
  /\ open' = open + 1 /\ told' = "none"
  /\ UNCHANGED <<now, known, Provider, closed, grant, heard, successes, pc, me,
                 stalled, Counts>>
(* Time passes only as far as those let it who are not held up.            *)
Bound(c) ==
  IF stalled[c] \/ pc[c] \in {"idle", "dead", "look"} THEN MaxTime
  ELSE IF pc[c] \in {"mark", "ask", "late"} THEN me[c].since + Out
  ELSE IF pc[c] = "reply" THEN me[c].left + Call
  (* The answer of a poll that left late may come as late as that.         *)
  ELSE IF pc[c] = "keep" THEN Max(me[c].since + Lease - 1, me[c].left + Call)
  ELSE MaxTime
Passes ==
  /\ now < MaxTime /\ \A c \in Callers : now < Bound(c)
  /\ now' = now + 1
  /\ UNCHANGED <<known, Provider, Run, pc, me, stalled, Counts>>
Fails(c) ==
  /\ pc[c] \notin {"idle", "dead"} /\ ~stalled[c] /\ faults < MaxFaults
  /\ \/ /\ "dies" \in Faults /\ Go(c, "dead") /\ UNCHANGED stalled
        (* An answer that was kept is not in its hand any more.              *)
        /\ me' = [me EXCEPT ![c] = [NoOne EXCEPT !.said =
             IF me[c].said = "slow" /\ pc[c] \notin {"reply", "keep"} THEN "none"
             ELSE me[c].said]]
     \/ /\ "stalls" \in Faults \/ ("waits" \in Faults /\ pc[c] \in {"ask", "late"})
        /\ stalled' = [stalled EXCEPT ![c] = TRUE] /\ UNCHANGED <<pc, me>>
  /\ faults' = faults + 1
  /\ UNCHANGED <<now, known, Provider, Run, starts, cancels>>

Next ==
  \/ Passes \/ PersonDecides \/ Deadline \/ ShowsAgain
  \/ \E c \in Callers :
       \/ Comes(c) \/ Looks(c) \/ TakesEnding(c) \/ Marks(c) \/ LooksAgain(c)
       \/ Polls(c) \/ Hears(c) \/ Keeps(c) \/ Notes(c) \/ Tells(c) \/ Forgets(c) \/ Drops(c) \/ Leaves(c)
       \/ Cancels(c) \/ Fails(c)
Symmetry == Permutations(Callers)
Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------
TypeOK == now \in 0..MaxTime /\ open \in Requests /\ faults <= MaxFaults
(* The code is asked about by one caller at a time.  One that is held up   *)
(* with the answer at its door is not asking any more.                     *)
OneAtATime == Cardinality({c \in Callers : pc[c] = "reply" /\ ~stalled[c]}) <= 1
(* ... and never before the interval that was given for it has passed.     *)
NotEarly == early # "early"
(* ... also where a caller died that had heard that it is longer.           *)
NeverEarly == early = "no"
(* Nobody polls for a code that has ended here.                            *)
AsksWhileOpen ==
  [][\A c \in Callers :
       pc[c] = "ask" /\ pc'[c] = "reply" => known.there /\ known.ending = "none"]_vars
(* The interval that is kept never gets shorter, and is the one that was   *)
(* given, unless a caller died with the longer one in hand.                *)
NeverShorter == [][known.there /\ known'.there => known'.every >= known.every]_vars
IntervalKept == known.there /\ known.ending = "none" /\ known.out = Nobody => known.every >= given - Unheard
(* How a code ended stays, unless the person has cancelled.                *)
EndingStays ==
  [][known.ending # "none" =>
       known'.ending \in {known.ending, "declined"} \/ ~known'.there]_vars
(* A run that shows a code whose approval was heard is not told that it    *)
(* has expired, unless the code has ended for the person before, by an     *)
(* approval or by a cancellation.  Only a caller that died with the        *)
(* approval in hand leaves it to nobody.                                   *)
IsHeldByDead == \E c \in Callers : pc[c] = "dead" /\ me[c].said = "approved"
IsFirstEnd == \A q \in Requests \ {open} : closed[q] # "taken"
ApprovalNotLost == told = "expired" /\ heard /\ IsFirstEnd => IsHeldByDead
(* One approval is told once.                                              *)
ToldOnce == successes <= 1

NeverTakenOver ==
  ~\E c, d \in Callers : pc[d] = "dead" /\ pc[c] = "ask" /\ me[c].since > Every
NeverToldNext == ~(told = "approved" /\ closed[1] = "late")
=============================================================================
