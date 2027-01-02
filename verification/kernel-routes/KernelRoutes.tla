---------------------------- MODULE KernelRoutes ----------------------------
(***************************************************************************)
(* The runs behind the kernel's GitHub routes: which run a browser session *)
(* has, how one run goes on in place of another, and how the one-time code *)
(* of a new GitHub App is traded.  Models src/server/kernel/runs.ts and    *)
(* src/server/kernel/routes.ts, for ONE person with one or two sessions.   *)
(* runs.ts and routes.ts below always mean those two files; the lines are  *)
(* those of the sync commit in the skill verify-kernel-routes.             *)
(*                                                                         *)
(* One action of a caller is one store transaction, one call to GitHub, or *)
(* one question to the host.  README.md lists every await of the two files *)
(* with its action, every place where an action stands for more than one   *)
(* of them, and why nothing can come between them that matters.            *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS
  Callers,          \* requests and timer passes that can be under way at once
  Sessions,         \* 1..n, browser sessions of the one person
  MaxRuns, MaxApps, Configs,   \* bounds; Configs = 1..n, versions of the host's configuration
  Kinds,            \* the requests there are: subset of
                    \*   {"begin","state","human","made","installed","cancel","wake"}
  StartAt,          \* "nothing", or "codes": every session has a run, was sent to GitHub, has made
                    \*   an app there, and its code is not handed in yet; or "followed", see Followed
  Faults,           \* what may go wrong: subset of {"die","stall","github","lost","store","expire","gone","tired"}
  MaxFaults,        \* how often, all together
  First,            \* which of them may be the first; two configs that share these out have what one would
  Frail,            \* the callers that may die or be given up on; the same holds of two that share these out,
                    \*   where one thing goes wrong at most
  HostMoves,        \* what the host may do: subset of {"refuse","allow","next","back"}
  MaxMoves,         \* how often, all together
  Diligent,         \* <<caller>> for each session whose person does what they are asked for, one thing
                    \*   after the other; that caller is theirs.  << >>: nobody, and anything may be asked
  Extra,            \* requests beside those, when Diligent is not empty
  AppsEach,         \* how many apps a person makes at most from one page: it can be sent more than once
  Lapses,           \* whether the runs are of a connection that gives `lapsed`: API key and HTTP Basic do,
                    \*   GitHub does not

  \* --- the code as written is TRUE; FALSE takes one line away (Broken*.cfg) ---
  BeginComparesLatest,      \* runs.ts:529  put(place, ..., latest?.revision ?? null)
  BeginReplacesEnded,       \* runs.ts:489-496  a run that is over is not answered but followed by a new one
  HandOverOnce,             \* runs.ts:614-624  a run that has a next one is not given another
  HandOverMovesLatest,      \* runs.ts:636-638  the new run takes the place of the old one in `latest`
  HandOverAtOnce,           \* runs.ts:610-646  the new run, `next` and `latest` are written in one transaction
  FollowsNext,              \* runs.ts:404-410  `current`
  FollowsEveryNext,         \* runs.ts:409  ... to the last of them, however many there are
  AdmitComparesSession,     \* runs.ts:413-420  `admit`
  AdmitComparesConfig,      \* routes.ts:289 and :311  the run's configuration is the one the host has
  AdmitAsksPolicy,          \* routes.ts:281 and :286  allowedOn
  WakeAdmits,               \* runs.ts:793 and :798  wake
  TradesAlone,              \* routes.ts:444  `alone` around the look, the trade and the keeping
  TradeWaitsForLease,       \* runs.ts:253-271  tradeLeft goes on only where the run of the trade is free
  TradeEndsWithLease,       \* runs.ts:259-269  ... and there it does, though the record is still there
  TradeLooksForApp,         \* routes.ts:412-422  holdsApp before the trade
  TradeKeepsApp,            \* routes.ts:430-436  vault.put("app") before the trade is over
  KeepsOnlyOverSeen,        \* routes.ts:411 and :378  ... over the version from before the look
  KeepsWhereNothing,        \* routes.ts:381  ... and what was got is still used where nothing is there
  EndsOnlyOwnTrade,         \* runs.ts:328  `alone` ends the trade it has put, and no other
  TakesOnlyFreeTrade,       \* runs.ts:319  put(TRADE, mine, over): only over what tradeLeft has read
  TakesOverAsRead,          \* runs.ts:262  the version from before the other run's lease was tried is the one compared
  EndsAsStaged,             \* run.ts:1425-1435  the next caller ends a step as the lost one has staged it
  InstallLooksForApp,       \* routes.ts:777  isUsable before the way to the installation
  WakeCallsLapsed,          \* runs.ts:794 and :800  wake tells `lapsed` of a run it does not go on with
  ReturnComparesRequest,    \* routes.ts:822 and :826  returned: a code is for the request it was asked for in
  LateReturnComparesStep,   \* routes.ts:826  ... and only a return from an installation is taken for a later request
  RefusedRunIsFollowed,     \* runs.ts:525-537  begin gives the run it takes the place of a next one, unless it is over
  HandOverLooksAgain,       \* runs.ts:619-624  handOver looks, in its transaction, whether the run still asks for an app
  TakesTradeAsHolder,       \* runs.ts:312-318  a trade of the own run is taken only with the lease of that run
  AddressOfAskedApp,        \* routes.ts:774-777  GitHub is asked about the app whose address it is
  HostIsAskedAgain,         \* routes.ts:287-289  the host is asked for the configuration once more after its policy
  HostAnswersAtOnce,        \* routes.ts:279-282  ... or gives both answers in one (`admission`), where it can.  FALSE is a
                            \*   host that cannot
  FailedKeepLeavesTrade,    \* routes.ts:439  a trade whose app could not be kept is over only with the lease of its run
  TakeoverEndsOther,        \* runs.ts:261  ... and who takes a trade over from a free run first ends what that run has left
  EndComparesKept,          \* routes.ts:418 and :476  the end stores its app only over what was there before the look
  GoneAppGivesWay,          \* routes.ts:381  an app that GitHub knows is not given up for one that is gone
  LeftKeptWhereNothing,     \* routes.ts:383  ... nor where nothing is there any more as a lost caller's stage is taken
  NewAppNotAsked,           \* routes.ts:383 and :438  GitHub is not asked whether it knows an app that it has just given, not even
                            \*   where another one is there that it does not know
  SilentLookTriedAgain,     \* routes.ts:372 and :439  where GitHub does not say whether it knows the app there, the trade
                            \*   is left to the end of the step, which asks once more
  NotUsedIsAnothers,        \* routes.ts:873  a person is told that their new app is not used only while the vault has an
                            \*   app, and the code of this return was never about to be sent
  NotUsedGivesUp,           \* routes.ts:153  ... and only once that code is given up, in the write that finds it not sent
  TradeComparesNote,        \* routes.ts:425-427  a code that was given up is not sent

  \* --- the code as written is FALSE; TRUE is a line that looks as if it closed finding 9 (HalfNotUsedLooksAgain.cfg) ---
  NotUsedLooksAgain         \* before a person is told so, the vault is read once more, and it still has the app that was
                            \*   found in place of theirs

VARIABLES
  \* the host
  cfg, allowed,     \* the configuration it has now; whether its policy allows the connection
  \* records of the store
  latest,           \* session -> the last run it began (0: none), runs.ts:346-353
  runs,             \* <<[ses, cfg, next]>>, one record for each run, runs.ts:340-344
  j,                \* run -> what its journal says, and the clock, see Phases
  req,              \* run -> number of the request that is open, or was last
  over,             \* run -> the hour of the open request has passed
  staged,           \* run -> how the trade it began ended, for whoever has the run next, see NoStage
  lease,            \* run -> the caller that has it, Nobody, or Dead: its caller died
  issued,           \* hand-offs that were given a state, runs.ts:677-712
  app,              \* config -> the app in the person's vault (0: none), routes.ts:206
  code,             \* session -> config -> the code in the vault (0: none)
  trade,            \* config -> the record "#trade" in the vault, runs.ts:223-228
  \* GitHub
  made,             \* <<[t, st, told]>>: apps that were made; from which hand-off; the code is "ready",
                    \*   "noted" in the vault as one that is about to be sent, "given up" there, or "used".
                    \*   told: its person was told that it is not used.  Only a rule reads that
  inst, gone,       \* apps that are installed; apps that were deleted
  \* callers and persons
  c,                \* caller -> its request
  now,              \* session -> what a diligent person does next
  faults, moves, extra       \* what is left of each budget

vars == << cfg, allowed, latest, runs, j, req, over, staged, lease, issued, app, code, trade,
           made, inst, gone, c, now, faults, moves, extra >>

\* Values of Diligent, for the configs.
AnyFault == Faults
DeathFirst == {"die"}
AnyCaller == Callers
NoneDiligent == << >>
FirstDiligent == << "p1" >>
BothDiligent == << "p1", "p2" >>

\* A run that is done is opened again where the app it had is gone (docs/kernel.md, "A run is over when its
\* journal says so").  The configs of finding 10 have `Reopens <- Yes`.  Everywhere else such a run stays done,
\* and then no run that asks for something is any but the last one of its session.
Yes == TRUE
No == FALSE
Reopens == FALSE
\* runs.ts:572-592, lastOf: whoever finds a run that waits for the person looks for the last one of its session.
LastIsLookedFor == TRUE
\* runs.ts:515-521: begin looks in its transaction whether the last run is still over.
BeginLooksAgain == TRUE
\* runs.ts:626-634: a run gives way to the last one, and none is made.
GivesWayToLast == TRUE

Nobody == "nobody"
\* f goes wrong now.
Fails(f) == f \in Faults /\ faults > 0 /\ (faults = MaxFaults => f \in First) /\ faults' = faults - 1
Dead == "dead"

\* new       nothing was looked for yet, or the end of a step is unknown and all is looked at again, or whoever
\*           took over the trade of the run has ended its step
\* register  the person is asked to make an app          (registerApp)
\* code      there is a code to trade                    (before convertManifest)
\* rest      as code, but GitHub or a trade elsewhere is left alone for a while   (notBefore)
\* trading   a trade was begun, and nobody has said how it ended, or only that nobody knows
\* install   the person is asked to install the app      (installApp)
\* done, failed     the run is over.  The journal of a run that is done has one entry more, `over`
\*           (run.ts:1474-1485).  Who dies before that entry leaves a run that is connected, and that
\*           whoever comes next finds so, or finds to be without a token (README.md, Goes to done).
Phases == {"new", "register", "code", "rest", "trading", "install", "done", "failed"}
Asks == {"register", "install"}
Ended == {"done", "failed"}

NRuns == Len(runs)
RunIds == 1..NRuns
AppIds == 1..Len(made)
NoTrade == [r |-> 0, p |-> Nobody]
\* by      the caller that began the trade and may still put down here how it ended (Nobody: nobody)
\* out, n  how it ended, "none" while nobody has said so, and the app that was got
\* fresh   the app in the vault has not changed since
\* cd      the code that was there as the trade began.  A code is stored once at most, so another number is
\*         another version (run.ts, goneWith: it goes over the version that was read, and no other)
NoStage == [by |-> Nobody, out |-> "none", n |-> 0, fresh |-> TRUE, cd |-> 0]
NoToken == [r |-> 0, q |-> 0, op |-> "none", a |-> 0]

Idle == [pc |-> "idle", k |-> "none", s |-> 0, r |-> 0,
         tok |-> NoToken,   \* the hand-off a return is from
         q |-> 0,           \* the request that an answer is for, or that a page is made for
         ans |-> "none",    \* what is told to the run
         aft |-> "none",    \* what comes after `advance`
         st |-> "none",     \* how the run was found, or what the person is answered; begin: "over" where the
                            \*   last run was found to be so
         n |-> 0,           \* the code of a return or a trade; the app that was got, or whose address it is
         v |-> 0,           \* begin: the configuration as it was read; lookLast, giveWay: the request the run waits for
         l |-> 0,           \* begin: `latest` as it was read; noTrade: the other run it has the lease of;
                            \*   the look before a trade: the app it asks GitHub about
         cd |-> 0,          \* made: the code that this return came with
         out |-> "none",    \* how a trade ended
         sp |-> 0,          \* made: the app that was found there, so that the code was not traded or not taken.  It is
                            \*   never forgotten while the request is under way (`spared`, routes.ts:353)
         fresh |-> TRUE,    \* nobody has changed what this caller is about to replace
         bad |-> {},        \* configurations whose runs the host refused, all the time since the request came
         old |-> {},        \* configurations the host did not have, all that time
         no |-> FALSE,      \* the policy of the host refused, all that time
         sup |-> {}]        \* runs that had a next one when the request came

Fine(v) == allowed /\ v = cfg
\* A host that never moves gives one answer, whenever it is asked, and then it is asked in the step before.
Moving == HostMoves # {}
\* An app is replaced or dropped, or its answer at GitHub changes, only where apps may be deleted
\* (README.md, LooksBeforeTrade).  Elsewhere the look before a trade is one step.
Deleting == "gone" \in Faults
AppHeld(v) == app[v] # 0 /\ app[v] \notin gone

RECURSIVE Last(_)
Last(r) == IF runs[r].next = 0 THEN r ELSE Last(runs[r].next)
Current(r) == IF ~FollowsNext \/ runs[r].next = 0 THEN r ELSE IF FollowsEveryNext THEN Last(r) ELSE runs[r].next

-----------------------------------------------------------------------------
StartCodes == StartAt = "codes"
Token(r, q, op, a) == [r |-> r, q |-> q, op |-> op, a |-> a]
Records ==
  /\ cfg = 1 /\ allowed = TRUE
  /\ latest = [s \in Sessions |-> IF StartCodes THEN s ELSE 0]
  /\ runs = IF StartCodes THEN [s \in Sessions |-> [ses |-> s, cfg |-> 1, next |-> 0]] ELSE << >>
  /\ j = [r \in 1..MaxRuns |-> IF StartCodes /\ r \in Sessions THEN "register" ELSE "new"]
  /\ req = [r \in 1..MaxRuns |-> IF StartCodes /\ r \in Sessions THEN 1 ELSE 0]
  /\ over = [r \in 1..MaxRuns |-> FALSE] /\ staged = [r \in 1..MaxRuns |-> NoStage]
  /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = IF StartCodes THEN {Token(s, 1, "register", 0) : s \in Sessions} ELSE {}
  /\ app = [v \in Configs |-> 0]
  /\ code = [s \in Sessions |-> [v \in Configs |-> 0]]
  /\ trade = [v \in Configs |-> NoTrade]
  /\ made = IF StartCodes
            THEN [s \in Sessions |-> [t |-> Token(s, 1, "register", 0), st |-> "ready", told |-> FALSE]] ELSE << >>
  /\ inst = {} /\ gone = {}
  /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
  /\ faults = MaxFaults /\ moves = MaxMoves /\ extra = Extra
\* The run of the first session was handed over to a third one, as the second session had an app.  That app
\* was deleted at GitHub, both sessions were asked for one again, and the second has made it.  This can be
\* reached from "codes" (ReachFollowed.cfg), and a second run may be handed over soon after it.
Followed ==
  /\ cfg = 1 /\ allowed = TRUE
  /\ Sessions = {1, 2} /\ latest = << 3, 2 >>
  /\ runs = << [ses |-> 1, cfg |-> 1, next |-> 3], [ses |-> 2, cfg |-> 1, next |-> 0], [ses |-> 1, cfg |-> 1, next |-> 0] >>
  /\ j = [r \in 1..MaxRuns |-> IF r <= 3 THEN "register" ELSE "new"]
  /\ req = [r \in 1..MaxRuns |-> CASE r = 1 -> 1 [] r = 2 -> 3 [] r = 3 -> 2 [] OTHER -> 0]
  /\ over = [r \in 1..MaxRuns |-> FALSE] /\ staged = [r \in 1..MaxRuns |-> NoStage]
  /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = {Token(1, 1, "register", 0), Token(2, 1, "register", 0), Token(2, 3, "register", 0)}
  /\ app = [v \in Configs |-> 0]
  /\ code = [s \in Sessions |-> [v \in Configs |-> 0]]
  /\ trade = [v \in Configs |-> NoTrade]
  /\ made = << [t |-> Token(1, 1, "register", 0), st |-> "ready", told |-> FALSE],
               [t |-> Token(2, 1, "register", 0), st |-> "used", told |-> FALSE],
               [t |-> Token(2, 3, "register", 0), st |-> "ready", told |-> FALSE] >>
  /\ inst = {} /\ gone = {2}
\* The run of the first session is done, and the person has the app that it got.
Connected ==
  /\ cfg = 1 /\ allowed = TRUE
  /\ latest = [s \in Sessions |-> IF s = 1 THEN 1 ELSE 0] /\ runs = << [ses |-> 1, cfg |-> 1, next |-> 0] >>
  /\ j = [r \in 1..MaxRuns |-> IF r = 1 THEN "done" ELSE "new"]
  /\ req = [r \in 1..MaxRuns |-> IF r = 1 THEN 2 ELSE 0]
  /\ over = [r \in 1..MaxRuns |-> FALSE] /\ staged = [r \in 1..MaxRuns |-> NoStage]
  /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = {Token(1, 1, "register", 0), Token(1, 2, "install", 1)}
  /\ app = [v \in Configs |-> IF v = 1 THEN 1 ELSE 0]
  /\ code = [s \in Sessions |-> [v \in Configs |-> 0]]
  /\ trade = [v \in Configs |-> NoTrade]
  /\ made = << [t |-> Token(1, 1, "register", 0), st |-> "used", told |-> FALSE] >>
  /\ inst = {1} /\ gone = {}
Init == /\ IF StartAt \notin {"followed", "connected"} THEN Records
           ELSE IF StartAt = "connected"
           THEN Connected /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
                          /\ faults = MaxFaults /\ moves = MaxMoves /\ extra = Extra
           ELSE Followed /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
                         /\ faults = MaxFaults /\ moves = MaxMoves /\ extra = Extra
        /\ c = [p \in Callers |-> Idle]

-----------------------------------------------------------------------------
(* Requests come in.                                                       *)
host == << cfg, allowed >>
github == << made, inst, gone >>
vault == << app, code, trade >>
records == << latest, runs, issued >>
journal == << j, req, over, staged >>
budgets == << faults, moves, extra >>

Come(k, s) == [Idle EXCEPT !.k = k, !.s = s,
                 !.bad = {v \in Configs : ~Fine(v)}, !.old = Configs \ {cfg}, !.no = ~allowed,
                 !.sup = {r \in RunIds : runs[r].next # 0}]
Comes(p, x) == c[p].pc = "idle" /\ c' = [c EXCEPT ![p] = x]

BeginAt == IF Moving THEN "version" ELSE "latest"
\* What each request begins with.  A person may ask with any address they or another session has had.
Requests ==
  LET own(k) == {[Come(k, s) EXCEPT !.pc = "admit", !.r = r] : s \in Sessions, r \in RunIds}
  IN  UNION {
        IF "begin" \in Kinds THEN {[Come("begin", s) EXCEPT !.pc = BeginAt] : s \in Sessions} ELSE {},
        IF "state" \in Kinds THEN own("state") ELSE {},
        IF "human" \in Kinds THEN own("human") ELSE {},
        IF "cancel" \in Kinds
        THEN {[x EXCEPT !.ans = "cancel", !.q = req[x.r]] : x \in {y \in own("cancel") : j[y.r] \in Asks}}
        ELSE {},
        IF "made" \in Kinds
        THEN {[Come("made", s) EXCEPT !.pc = "admit", !.tok = made[n].t, !.r = made[n].t.r,
                                      !.q = made[n].t.q, !.n = n, !.cd = n] : s \in Sessions, n \in AppIds}
        ELSE {},
        IF "installed" \in Kinds
        THEN {[Come("installed", s) EXCEPT !.pc = "admit", !.tok = t, !.r = t.r]
                : s \in Sessions, t \in {x \in issued : x.op = "install" /\ x.a \in inst}}
        ELSE {},
        IF "wake" \in Kinds
        THEN {[Come("wake", runs[r].ses) EXCEPT !.pc = "wake", !.r = r]
                : r \in {x \in RunIds : j[x] \notin Ended}}
        ELSE {} }

\* Diligent gives such a person a caller of their own.
Persons == DOMAIN Diligent
Theirs == {Diligent[s] : s \in Persons}

RequestComes(p) ==
  /\ p \notin Theirs
  /\ Persons # {} => extra > 0
  /\ \E x \in Requests : Comes(p, x)
  /\ extra' = IF Persons = {} THEN extra ELSE extra - 1
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, faults, moves >>

PersonAsks(s) ==
  LET n == now[s]
      x == CASE n.do = "begin" -> [Come("begin", s) EXCEPT !.pc = BeginAt]
             [] n.do = "state" -> [Come("state", s) EXCEPT !.pc = "admit", !.r = n.t.r]
             [] n.do = "human" -> [Come("human", s) EXCEPT !.pc = "admit", !.r = n.t.r]
             [] n.do = "made" ->
                  LET a == CHOOSE i \in AppIds : made[i].t = n.t
                  IN  [Come("made", s) EXCEPT !.pc = "admit", !.tok = n.t, !.r = n.t.r, !.q = n.t.q, !.n = a, !.cd = a]
             [] n.do = "installed" -> [Come("installed", s) EXCEPT !.pc = "admit", !.tok = n.t, !.r = n.t.r]
             [] OTHER -> Idle
  IN  /\ s \in Persons /\ x.pc # "idle"
      /\ Comes(Diligent[s], x)
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

\* The caller answers the person, or the pass is over.
Answers(p) ==
  LET x == c[p]
      next == CASE x.st = "done" -> [do |-> "nothing", t |-> NoToken]
                [] x.st \in Asks /\ x.k \in {"begin", "state"} ->
                     [do |-> "human", t |-> Token(x.r, 0, "none", 0)]
                [] x.st = "page" -> [do |-> "github", t |-> x.tok]
                [] x.st \in Ended \cup {"refused"} -> [do |-> "begin", t |-> NoToken]
                [] OTHER -> [do |-> "state", t |-> Token(x.r, 0, "none", 0)]
  IN  /\ x.pc = "answer"
      /\ c' = [c EXCEPT ![p] = Idle]
      /\ now' = IF p \in Theirs THEN [now EXCEPT ![x.s] = next] ELSE now
      /\ UNCHANGED << host, records, journal, lease, vault, github, budgets >>

Answer(x, st) == [Idle EXCEPT !.pc = "answer", !.k = x.k, !.s = x.s, !.r = x.r, !.st = st,
                    !.tok = IF st = "page" THEN x.tok ELSE NoToken, !.bad = x.bad, !.old = x.old, !.no = x.no,
                    !.sup = x.sup]

-----------------------------------------------------------------------------
(* The host is asked three times for every run: which configuration it     *)
(* has, what its policy says, and the first once more (admitRun,           *)
(* routes.ts:273-326).  It may change its mind in between.  With           *)
(* HostAnswersAtOnce it is asked once.                                     *)
(* "Last", "New", "Run", "Wake" say what for.                              *)
For(x) == CASE x.pc \in {"cfgLast", "polLast", "againLast"} -> "Last" [] x.pc \in {"cfgNew", "polNew", "againNew"} -> "New"
            [] x.pc \in {"cfgRun", "polRun", "againRun"} -> "Run" [] x.pc \in {"cfgWake", "polWake", "againWake"} -> "Wake"
Admitted(x, f) ==
  CASE f = "Last" -> [x EXCEPT !.pc = "hold", !.aft = "begin"]                                 \* runs.ts:488
    [] f = "New" -> [x EXCEPT !.pc = "create"]                                                 \* runs.ts:510
    [] f = "Run" -> [x EXCEPT !.pc = "hold", !.aft = IF x.k \in {"begin", "state", "cancel"} THEN "answer" ELSE x.k]
    [] f = "Wake" -> [x EXCEPT !.pc = "hold", !.aft = "answer"]                                \* runs.ts:799
\* `lapsed` goes on with the run by itself, and asks nobody (credential-routes.ts, abandon).
RefusedWake(x) == IF ~Lapses THEN Idle
                  ELSE IF WakeCallsLapsed THEN [x EXCEPT !.pc = "hold", !.aft = "answer", !.k = "lapse"]
                  ELSE Answer(x, "refused")
AnswersTogether(v) == (AdmitComparesConfig => v = cfg) /\ (AdmitAsksPolicy => allowed)
AskedOf(x, f) == IF f = "New" THEN x.v ELSE runs[x.r].cfg
RECURSIVE Refused(_, _), ToHost(_, _)
Refused(x, f) == CASE f = "Last" -> ToHost([x EXCEPT !.r = 0], "New")                            \* runs.ts:487
                   [] f = "Wake" -> RefusedWake(x)                                             \* runs.ts:800-801
                   [] OTHER -> Answer(x, "refused")
\* The caller goes to the host with its first question.
ToHost(x, f) == IF Moving THEN [x EXCEPT !.pc = "cfg" \o f]
                ELSE IF AnswersTogether(AskedOf(x, f)) THEN Admitted(x, f) ELSE Refused(x, f)
AsksConfiguration(p) ==      \* routes.ts:305 and :311; :287-291 once more; :280-281 at once
  LET x == c[p]
      f == For(x)
      v == AskedOf(x, f)
  IN  /\ x.pc \in {"cfgLast", "cfgNew", "cfgRun", "cfgWake", "againLast", "againNew", "againRun", "againWake"}
      /\ c' = [c EXCEPT ![p] =
           IF HostAnswersAtOnce THEN IF AnswersTogether(v) THEN Admitted(x, f) ELSE Refused(x, f)
           ELSE IF AdmitComparesConfig /\ v # cfg THEN Refused(x, f)
           ELSE IF x.pc = "cfg" \o f THEN [x EXCEPT !.pc = "pol" \o f] ELSE Admitted(x, f)]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
AsksPolicy(p) ==             \* routes.ts:286
  LET x == c[p]
      f == For(x)
  IN  /\ x.pc \in {"polLast", "polNew", "polRun", "polWake"}
      /\ c' = [c EXCEPT ![p] = IF AdmitAsksPolicy /\ ~allowed THEN Refused(x, f)
                               ELSE IF HostIsAskedAgain THEN [x EXCEPT !.pc = "again" \o f] ELSE Admitted(x, f)]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

-----------------------------------------------------------------------------
(* begin, runs.ts:472-592                                                  *)
AsksVersion(p) ==            \* runs.ts:478
  /\ c[p].pc = "version"
  /\ c' = [c EXCEPT ![p].pc = "latest", ![p].v = cfg]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

LooksUpLatest(p) ==          \* runs.ts:479-484
  LET x == IF Moving THEN c[p] ELSE [c[p] EXCEPT !.v = cfg]
      l == latest[x.s]
  IN  /\ x.pc = "latest"
      /\ c' = [c EXCEPT ![p] = IF l # 0 /\ runs[l].cfg = x.v THEN ToHost([x EXCEPT !.l = l, !.r = l], "Last")
                               ELSE ToHost([x EXCEPT !.l = l], "New")]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

\* The run was over as begin has asked it, and has been opened again since.  It is the last one still, or all begins
\* again anyway.
IsOpenAgain(r) == Reopens /\ BeginLooksAgain /\ j[r] \notin Ended
Creates(p) ==                \* runs.ts:512-544
  LET x == c[p]
      r == NRuns + 1
      again == (BeginComparesLatest /\ latest[x.s] # x.l) \/ (x.st = "over" /\ IsOpenAgain(latest[x.s]))
  IN  /\ x.pc = "create"
      /\ again \/ r <= MaxRuns
      /\ IF again
         THEN /\ c' = [c EXCEPT ![p] = [x EXCEPT !.pc = BeginAt, !.v = 0, !.l = 0, !.st = "none"]]
              /\ UNCHANGED << latest, runs >>
         ELSE /\ latest' = [latest EXCEPT ![x.s] = r]
              /\ runs' = Append(IF RefusedRunIsFollowed /\ x.l # 0 /\ x.st # "over" THEN [runs EXCEPT ![x.l].next = r] ELSE runs,
                                [ses |-> x.s, cfg |-> x.v, next |-> 0])
              /\ c' = [c EXCEPT ![p] = [x EXCEPT !.pc = "hold", !.aft = "answer", !.r = r, !.v = 0, !.l = 0, !.st = "none"]]
      /\ UNCHANGED << host, issued, journal, lease, vault, github, now, budgets >>

(* Every other request: which run it is about, and whether it may go on.   *)
ReadsRun(p) ==               \* runs.ts:773 and :404-420; routes.ts:813-814 for a return
  LET x == c[p]
      r == Current(x.r)
      \* routes.ts:853 and :913: a return is of the step it comes back from
      step == CASE x.k = "made" -> x.tok.op = "register" [] x.k = "installed" -> x.tok.op = "install" [] OTHER -> TRUE
      own == AdmitComparesSession => runs[r].ses = x.s
  IN  /\ x.pc = "admit"
      /\ c' = [c EXCEPT ![p] = IF step /\ own
                 THEN ToHost([x EXCEPT !.r = r, !.q = IF r = x.r THEN @ ELSE 0], "Run")     \* a request is of one run
                 ELSE Answer(x, "refused")]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

AsksIsCurrent(p) ==          \* runs.ts:780 and :793-795
  LET x == c[p] IN
  /\ x.pc = "wake"
  /\ c' = [c EXCEPT ![p] = IF ~WakeAdmits THEN Admitted(x, "Wake")
                           ELSE IF AdmitComparesConfig /\ runs[x.r].cfg # cfg THEN RefusedWake(x)
                           ELSE ToHost(x, "Wake")]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

-----------------------------------------------------------------------------
(* advance (src/kernel/run.ts) under the lease of the run                  *)

\* The person is told that the app they have just created is not used, and otherwise that the run is at st.
NotUsed(x, st) == [x EXCEPT !.pc = "lookTold", !.st = st]

\* What the request goes on with once `advance` has answered st, for the request q where the run waits.
ThenFor(x, st, q) ==
  LET y == [x EXCEPT !.st = st, !.ans = "none", !.out = "none", !.fresh = TRUE,
                     !.aft = "none", !.n = IF x.aft \in {"made", "again"} THEN x.n ELSE 0]
      asked == st = "register" /\ (ReturnComparesRequest => q = x.q)
      \* Only without LateReturnComparesStep: the return of a registration is taken for an open installation.
      other == st = "install" /\ ~LateReturnComparesStep
  IN  CASE x.aft = "begin" /\ BeginReplacesEnded /\ st \in Ended ->      \* runs.ts:489-496
             ToHost([y EXCEPT !.r = 0, !.st = "over"], "New")
        [] x.aft = "human" /\ st \in Asks ->                             \* routes.ts:748-770
             [y EXCEPT !.pc = IF st = "register" THEN "lookPage" ELSE IF Deleting THEN "readInstall" ELSE "lookInstall",
                       !.q = q]
        [] x.aft = "made" /\ (asked \/ other) -> [y EXCEPT !.pc = "noTrade", !.q = q]        \* routes.ts:822-828, :886
        [] x.aft = "again" /\ asked -> [y EXCEPT !.pc = "handOver"]      \* routes.ts:894-898
        [] x.aft \in {"again", "back"} /\ st = "busy" -> Answer(y, "back")   \* routes.ts:894-895, :779-780
        [] x.aft = "installed" /\ st = "install" ->                      \* routes.ts:824-826: also a late one
             [y EXCEPT !.pc = "lookInstalled", !.q = q]
        [] x.k = "made" /\ x.aft = "answer" /\ x.sp # 0 -> NotUsed(y, st)    \* routes.ts:902-904
        [] OTHER -> Answer(y, st)
Then(x, st) ==
  IF Reopens /\ LastIsLookedFor /\ st \in Asks /\ x.k \notin {"wake", "lapse"}
  THEN [x EXCEPT !.pc = "lookLast", !.st = st, !.v = req[x.r]]
  ELSE ThenFor(x, st, req[x.r])

\* runs.ts:437-466.  Whoever waits may wait on, or give up.
FindsBusy(p) ==
  /\ c[p].pc = "hold" /\ lease[c[p].r] # Nobody
  /\ c' = [c EXCEPT ![p] = Then(@, "busy")]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
Holds(p) ==                  \* src/kernel/store/journal.ts, hold
  /\ c[p].pc = "hold" /\ lease[c[p].r] = Nobody
  /\ lease' = [lease EXCEPT ![c[p].r] = p]
  /\ c' = [c EXCEPT ![p].pc = "advance"]
  /\ UNCHANGED << host, records, journal, vault, github, now, budgets >>

Has(p) == lease[c[p].r] = p
\* Every entry is written under the lease.  Without it there is a JournalConflict (runs.ts:445), and
\* goOnSoon tries again (runs.ts:458-466).
FindsItLost(p) ==
  LET x == [c[p] EXCEPT !.out = "none"] IN
  /\ c[p].pc \in {"advance", "renew", "settle", "store"} /\ ~Has(p)
  \* What it has staged stays (run.ts:1128-1148), and it stages nothing any more.
  /\ staged' = [staged EXCEPT ![x.r].by = IF @ = p THEN Nobody ELSE @]
  /\ \/ c' = [c EXCEPT ![p] = Then(x, "busy")]
     \/ x.k \notin {"begin", "state", "wake", "lapse"} /\ c' = [c EXCEPT ![p] = [x EXCEPT !.pc = "hold", !.fresh = TRUE]]
  /\ UNCHANGED << host, records, j, req, over, lease, vault, github, now, budgets >>

\* The run comes to phase to.  A request that is opened is a new one.
Goes(r, to) == /\ j' = [j EXCEPT ![r] = to]
               /\ req' = IF to \in Asks THEN [req EXCEPT ![r] = @ + 1] ELSE req
               /\ over' = [over EXCEPT ![r] = FALSE]
\* A write in the vault has a new version: nobody's look at what was there holds any longer.
Stale(cs, v, pcs) == [q \in Callers |-> IF cs[q].pc \in pcs /\ runs[cs[q].r].cfg = v
                                        THEN [cs[q] EXCEPT !.fresh = FALSE] ELSE cs[q]]
Resting == {"note", "send", "keep"} \cup (IF Deleting THEN {"tradeRead", "tradeLook"} ELSE {})
           \cup IF EndComparesKept THEN {"tradeHas", "tradeEnd", "settle", "stage"} ELSE {}
StaleStages(sg, v) == [r \in 1..MaxRuns |-> IF r \in RunIds /\ runs[r].cfg = v /\ sg[r].out = "converted"
                                            THEN [sg[r] EXCEPT !.fresh = FALSE] ELSE sg[r]]
\* sg: the stages, but for that change.  It holds for the same app as well: vault.ts, stored.
PutApp(v, a, cs, sg) == app' = [app EXCEPT ![v] = a] /\ c' = Stale(cs, v, Resting) /\ staged' = StaleStages(sg, v)
\* A record that is found to be of no app is deleted.  Nothing is written where the app is there.
DropsGoneApp(v, cs, sg) == IF app[v] # 0 /\ ~AppHeld(v) THEN PutApp(v, 0, cs, sg)
                           ELSE c' = cs /\ staged' = sg /\ UNCHANGED app
\* The journal has moved on, and what was staged for the entry before is never looked at again.
NoneStaged(r) == [staged EXCEPT ![r] = NoStage]
AfterApp(a) == IF a \in inst THEN "done" ELSE "install"

\* The end entry of a trade of run r, which gave out and n, and the changes to the vault that it names
\* (run.ts, commit and apply; routes.ts, vaultOfRun).  fresh: the app there is the one from before the look that
\* led to this one.  itsOwn: this caller has made the app itself.  One that finds what another has staged cannot
\* tell whether it is what was dropped since, and asks GitHub.  An app that is there already is not stored again.
\* isNew: this caller has just got the app, and its trade has not kept it.  unsaid: GitHub does not say whether it
\* knows the app there, which stays.
Replaces(v, n, fresh, isNew, unsaid) ==
  /\ app[v] # n
  /\ \/ fresh
     \/ GoneAppGivesWay /\ ~unsaid /\ app[v] \in gone /\ (n \notin gone \/ isNew)
     \/ LeftKeptWhereNothing /\ app[v] = 0 /\ n \notin gone
\* GitHub is asked about another app that is there as what run r has staged is stored, and may be silent.
Unsaid(r) == LET v == runs[r].cfg IN
  /\ staged[r].out = "converted" /\ ~staged[r].fresh /\ app[v] \notin {0, staged[r].n}
  /\ Fails("github")
Said == UNCHANGED faults
EndsStep(r, out, n, fresh, itsOwn, isNew, unsaid, cs) ==
  LET v == runs[r].cfg
      s == runs[r].ses
      writes == Replaces(v, n, fresh, isNew, unsaid) \/ (itsOwn /\ app[v] = 0 /\ n # 0)
      put == IF writes THEN n ELSE app[v]
      without == code' = [code EXCEPT ![s][v] = IF @ = staged[r].cd THEN 0 ELSE @]
      same == c' = cs /\ staged' = NoneStaged(r) /\ UNCHANGED app
  IN  CASE out \in {"converted", "spared"} ->
             /\ Goes(r, IF put \in gone \cup {0} THEN "new" ELSE AfterApp(put)) /\ without
             /\ IF writes THEN PutApp(v, put, cs, NoneStaged(r)) ELSE same
        [] out = "rejected" -> Goes(r, "register") /\ without /\ same
        [] out \in {"unknown", "spared, gone"} -> Goes(r, "new") /\ same /\ UNCHANGED code
        [] out = "rest" -> Goes(r, "rest") /\ same /\ UNCHANGED code

IsStaged(r) == j[r] = "trading" /\ staged[r].out # "none"
\* It has the run, and is not there to end it for `lapsed`.
Works(p) == c[p].pc = "advance" /\ Has(p) /\ c[p].k # "lapse"
\* A caller of the run was lost once it had staged how its trade ended.  The next one ends it so.
FindsStage(p) ==             \* run.ts:1425-1435
  LET r == c[p].r IN
  /\ Works(p) /\ EndsAsStaged /\ IsStaged(r)
  /\ \E unsaid \in BOOLEAN :
       /\ IF unsaid THEN Unsaid(r) ELSE Said
       /\ EndsStep(r, staged[r].out, staged[r].n, staged[r].fresh, FALSE, FALSE, unsaid, c)
  /\ UNCHANGED << host, records, lease, trade, github, now, moves, extra >>

\* The probes: what the person has by now decides what comes next.  A trade that nobody has said the end
\* of is a defect first (run.ts:1462).
Looks(p) ==
  LET x == c[p]
      r == x.r
      v == runs[r].cfg
      s == runs[r].ses
  IN  /\ Works(p)
      /\ j[r] \in {"new", "trading"} \/ (j[r] \in Asks /\ over[r])
      /\ ~(EndsAsStaged /\ IsStaged(r))
      /\ Goes(r, IF AppHeld(v) THEN AfterApp(app[v])
                 ELSE IF j[r] = "register" THEN "failed"      \* an app may be there that nobody came back from
                 ELSE IF code[s][v] # 0 THEN "code" ELSE "register")
      /\ DropsGoneApp(v, c, NoneStaged(r))
      /\ UNCHANGED << host, records, lease, code, trade, github, now, budgets >>

\* GitHub stays silent, for so long that the run ends.
LooksInVain(p) ==
  /\ Fails("github")
  /\ Works(p)
  /\ j[c[p].r] \in {"new", "trading"} \/ (j[c[p].r] \in Asks /\ over[c[p].r])
  /\ ~(EndsAsStaged /\ IsStaged(c[p].r))
  /\ Goes(c[p].r, "failed") /\ staged' = NoneStaged(c[p].r)
  /\ UNCHANGED << host, records, lease, vault, github, c, now, moves, extra >>

Matches(x) == x.ans # "none" /\ j[x.r] \in Asks /\ ~over[x.r] /\ x.q = req[x.r]

\* x is told to its run, and the callers are cs then.
TellsRun(x, cs) ==
  LET r == x.r
      v == runs[r].cfg
      s == runs[r].ses
      drops == DropsGoneApp(v, cs, staged) /\ UNCHANGED code
      same == c' = cs /\ UNCHANGED << app, staged >>
  IN  CASE x.ans = "cancel" -> Goes(r, "failed") /\ same /\ UNCHANGED code
        [] x.ans = "created" /\ j[r] = "register" ->
             Goes(r, "code") /\ code' = [code EXCEPT ![s][v] = x.n] /\ same
        [] x.ans = "created" /\ j[r] = "install" -> Goes(r, "new") /\ same /\ UNCHANGED code   \* no answer to that
        \* The run looks for the app again: another run may have kept a new one since the page has looked.
        [] x.ans \in {"installed", "missing"} /\ j[r] = "install" ->
             Goes(r, IF AppHeld(v) THEN AfterApp(app[v]) ELSE "register") /\ drops
TakesAnswer(p) ==
  /\ c[p].pc = "advance" /\ Has(p) /\ Matches(c[p])
  /\ TellsRun(c[p], [c EXCEPT ![p].ans = "none"])
  /\ UNCHANGED << host, records, lease, trade, github, now, budgets >>
\* A caller that was given up on as it took the answer has staged it, and is told that the run is busy.
\* The next one takes it before anything else, so it is taken as soon as nobody has the run.
LeavesAnswer(p) ==           \* run.ts:1119, :1425-1435
  /\ c[p].pc = "advance" /\ lease[c[p].r] = Nobody /\ Matches(c[p])
  /\ TellsRun(c[p], [c EXCEPT ![p] = Then(@, "busy")])
  /\ UNCHANGED << host, records, lease, trade, github, now, budgets >>

\* Nothing is left to do for this caller: it lets go of the run and answers.
LetsGo(p) ==
  LET x == c[p] IN
  /\ x.pc = "advance" /\ Has(p)
  /\ ~Matches(x)
  /\ j[x.r] \in Ended \/ (j[x.r] = "rest" /\ x.k # "lapse") \/ (j[x.r] \in Asks /\ ~over[x.r])
  /\ lease' = [lease EXCEPT ![x.r] = Nobody]
  /\ c' = [c EXCEPT ![p] = Then(x, j[x.r])]
  /\ UNCHANGED << host, records, journal, vault, github, now, budgets >>

\* A run that is done is gone on with once the app it had is gone.
OpensAgain(p) ==             \* run.ts:1404-1422
  LET r == c[p].r IN
  /\ Reopens
  /\ Works(p) /\ j[r] = "done" /\ ~AppHeld(runs[r].cfg)
  /\ Goes(r, "new")
  /\ UNCHANGED << host, records, staged, lease, vault, github, c, now, budgets >>

\* The run that was begun since r, under the same configuration.
Since(r) == latest[runs[r].ses] \notin {0, r} /\ runs[latest[runs[r].ses]].cfg = runs[r].cfg
LooksForLast(p) ==           \* runs.ts:579-585
  LET x == c[p] IN
  /\ x.pc = "lookLast"
  /\ c' = [c EXCEPT ![p] = IF Since(x.r) THEN [x EXCEPT !.pc = "giveWay"] ELSE ThenFor([x EXCEPT !.v = 0], x.st, x.v)]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
GivesWay(p) ==               \* handOver, runs.ts:611-645, as lastOf calls it: :586-589
  LET x == c[p]
      n == NRuns + 1
      there == runs[x.r].next # 0
      stays == ~there /\ ~(j[x.r] \in Asks /\ req[x.r] = x.v)
      since == GivesWayToLast /\ ~there /\ ~stays /\ Since(x.r)
      to == IF there THEN Last(x.r) ELSE IF stays THEN x.r ELSE IF since THEN latest[x.s] ELSE n
  IN  /\ x.pc = "giveWay"
      /\ there \/ stays \/ since \/ n <= MaxRuns
      /\ IF there \/ stays THEN UNCHANGED << runs, latest >>
         ELSE IF since THEN runs' = [runs EXCEPT ![x.r].next = to] /\ UNCHANGED latest
         ELSE /\ runs' = Append([runs EXCEPT ![x.r].next = n], [runs[x.r] EXCEPT !.next = 0])
              /\ latest' = IF latest[x.s] = x.r THEN [latest EXCEPT ![x.s] = n] ELSE latest
      \* A request is of one run.  A new run is for the configuration of the one before it.
      /\ LET y == [x EXCEPT !.r = IF to = n THEN @ ELSE to, !.v = 0, !.st = "none", !.q = IF to = x.r THEN @ ELSE 0]
         IN  c' = [c EXCEPT ![p] = [ToHost(y, "Run") EXCEPT !.r = to]]
      /\ UNCHANGED << host, issued, journal, lease, vault, github, now, budgets >>

\* `lapsed`: a step that was under way or about to be made ends, what the person had handed in is dropped,
\* and nobody is asked for anything.  A request whose hour has not passed stays.
Abandons(p) ==               \* runs.ts:794 and :800; credential-routes.ts:207-236
  LET r == c[p].r
      left == j[r] \in {"code", "rest", "trading"}
  IN  /\ c[p].pc = "advance" /\ Has(p) /\ c[p].k = "lapse"
      /\ left \/ j[r] = "new" \/ (j[r] \in Asks /\ over[r])
      /\ Goes(r, "failed") /\ staged' = NoneStaged(r)
      /\ code' = IF left THEN [code EXCEPT ![runs[r].ses][runs[r].cfg] = 0] ELSE code
      /\ UNCHANGED << host, records, lease, app, trade, github, c, now, budgets >>

-----------------------------------------------------------------------------
(* convertManifest, routes.ts:397-450, with alone, tradeLeft and noTrade, runs.ts:223-333 *)
BeginsTrade(p) ==            \* the begin entry
  LET x == c[p]
      r == x.r
      mine == code[runs[r].ses][runs[r].cfg]
  IN  /\ Works(p) /\ j[r] = "code"
      /\ IF mine = 0 THEN Goes(r, "new") /\ UNCHANGED << c, staged >>       \* the value is gone: lost
         ELSE /\ Goes(r, "trading") /\ staged' = [staged EXCEPT ![r].by = p, ![r].cd = mine]
              /\ c' = [c EXCEPT ![p].pc = "renew", ![p].n = mine, ![p].fresh = TRUE]
      /\ UNCHANGED << host, records, lease, vault, github, now, budgets >>
LookFrom == IF Deleting THEN "tradeOver" ELSE "tradeLook"
RenewsLease(p) ==            \* run.ts:1538: who has lost the run by now makes no call
  /\ c[p].pc = "renew" /\ Has(p)
  /\ c' = [c EXCEPT ![p].pc = IF TradesAlone THEN "tradeFree" ELSE LookFrom]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

OwnOrNone(r, v) == trade[v].r \in {0, r} \/ ~TradeWaitsForLease
IsFree(r, v) == OwnOrNone(r, v) \/ (TradeEndsWithLease /\ lease[trade[v].r] = Nobody)
AfterFree(x) == IF x.pc \in {"noTrade", "freesMade"} THEN "lookMade" ELSE "tradeTake"
FindsTradeFree(p) ==         \* tradeLeft, runs.ts:250-253
  LET x == c[p]
      own == TakesTradeAsHolder /\ x.pc = "tradeFree" /\ trade[runs[x.r].cfg].r = x.r
  IN  /\ x.pc \in {"tradeFree", "noTrade"} /\ OwnOrNone(x.r, runs[x.r].cfg)
      /\ c' = [c EXCEPT ![p].pc = IF own THEN "tradeOwn" ELSE AfterFree(x), ![p].fresh = TRUE]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
\* The trade it has read is of its own run.  Where it has lost the run by now, the trade may be that of the
\* caller after it.  Where it has not, whoever trades for the run later puts another version.
AsksForItsLease(p) ==        \* runs.ts:312-318
  /\ c[p].pc = "tradeOwn"
  /\ c' = [c EXCEPT ![p] = IF Has(p) THEN [@ EXCEPT !.pc = "tradeTake"]
                           ELSE [@ EXCEPT !.pc = "settle", !.out = "rest", !.fresh = TRUE]]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
HoldsOther(p) ==             \* runs.ts:254-258: the run of the trade is free, and is held for a moment
  LET x == c[p]
      other == trade[runs[x.r].cfg].r
  IN  /\ x.pc \in {"tradeFree", "noTrade"}
      /\ ~OwnOrNone(x.r, runs[x.r].cfg) /\ IsFree(x.r, runs[x.r].cfg)
      /\ lease' = [lease EXCEPT ![other] = p]
      /\ c' = [c EXCEPT ![p].pc = IF x.pc = "noTrade" THEN "freesMade" ELSE "freesTake",
                        ![p].l = other, ![p].fresh = TRUE]
      /\ UNCHANGED << host, records, journal, vault, github, now, budgets >>
\* The step that run o was left in ends, and o begins nothing.  A trade nobody knows the end of stays one, and its
\* caller cannot say any more how it ended.  Whoever has o next looks at everything (routes.ts, endsStep).
EndsLeft(o, unsaid, cs) ==
  LET v == runs[o].cfg
      s == runs[o].ses
      n == staged[o].n
      writes == Replaces(v, n, staged[o].fresh, FALSE, unsaid)
  IN  /\ UNCHANGED << req, over >>
      /\ j' = IF IsStaged(o) THEN [j EXCEPT ![o] = "new"] ELSE j
      /\ code' = IF IsStaged(o) THEN [code EXCEPT ![s][v] = IF @ = staged[o].cd THEN 0 ELSE @] ELSE code
      /\ IF staged[o].out = "converted" /\ writes THEN PutApp(v, n, cs, NoneStaged(o))
         ELSE c' = cs /\ staged' = NoneStaged(o) /\ UNCHANGED app
FreesOther(p) ==             \* runs.ts:260-268
  LET x == c[p]
      o == x.l
      \* It has lost that run by now, and looks for the trade again.
      again == TakeoverEndsOther /\ lease[o] # p
      c1 == [c EXCEPT ![p].pc = IF again THEN IF x.pc = "freesTake" THEN "tradeFree" ELSE "noTrade"
                                ELSE IF x.pc = "freesTake" /\ ~TakesOverAsRead THEN "readsAgain" ELSE AfterFree(x),
                      ![p].l = 0]
  IN  /\ x.pc \in {"freesMade", "freesTake"}
      /\ lease' = [lease EXCEPT ![o] = IF @ = p THEN Nobody ELSE @]
      /\ IF TakeoverEndsOther /\ lease[o] = p /\ j[o] = "trading"
         THEN \E unsaid \in BOOLEAN : (IF unsaid THEN Unsaid(o) ELSE Said) /\ EndsLeft(o, unsaid, c1)
         ELSE c' = c1 /\ UNCHANGED << journal, app, code, faults >>
      /\ UNCHANGED << host, records, trade, github, now, moves, extra >>
ReadsAgain(p) ==             \* only without TakesOverAsRead
  /\ c[p].pc = "readsAgain"
  /\ c' = [c EXCEPT ![p].pc = "tradeTake", ![p].fresh = TRUE]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
FindsTradeBusy(p) ==         \* runs.ts:270: it waits, or gives up
  LET x == c[p] IN
  /\ x.pc \in {"tradeFree", "noTrade"} /\ ~IsFree(x.r, runs[x.r].cfg)
  /\ c' = [c EXCEPT ![p] = IF x.pc = "noTrade" THEN Answer(x, "busy")        \* routes.ts:886-888
                           ELSE [x EXCEPT !.pc = "settle", !.out = "rest"]]  \* routes.ts:449
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

PutTrade(v, t, cs) == /\ trade' = [trade EXCEPT ![v] = t]
                      /\ c' = Stale(cs, v, {"freesTake", "tradeOwn", "tradeTake"})
TakesTrade(p) ==             \* runs.ts:319
  LET x == c[p]
      v == runs[x.r].cfg
      free == TakesOnlyFreeTrade => x.fresh
  IN  /\ x.pc = "tradeTake"
      /\ IF free THEN PutTrade(v, [r |-> x.r, p |-> p], [c EXCEPT ![p].pc = LookFrom])
         ELSE /\ c' = [c EXCEPT ![p].pc = "tradeFree", ![p].fresh = TRUE]
              /\ UNCHANGED trade
      /\ UNCHANGED << host, records, journal, lease, app, code, github, now, budgets >>

\* The look before the trade: the version of `app`, the app, what GitHub says of it, and the app once more
\* where it is used.  These are four steps where an app may be deleted, and one elsewhere.
ReadsVersion(p) ==           \* routes.ts:411
  /\ c[p].pc = "tradeOver"
  /\ c' = [c EXCEPT ![p].pc = "tradeRead", ![p].fresh = TRUE]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
ReadsApp(p) ==               \* routes.ts:348
  LET a == app[runs[c[p].r].cfg] IN
  /\ c[p].pc = "tradeRead"
  /\ c' = [c EXCEPT ![p].pc = IF a = 0 THEN "note" ELSE "tradeLook", ![p].l = a]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
LooksBeforeTrade(p) ==       \* routes.ts:412-422
  LET x == c[p]
      a == IF Deleting THEN x.l ELSE app[runs[x.r].cfg]
      ends(o, n) == [x EXCEPT !.pc = "tradeEnd", !.out = o, !.n = n, !.l = 0, !.fresh = TRUE]
      found(y) == [y EXCEPT !.sp = IF x.k = "made" THEN a ELSE 0]                \* routes.ts:420
  IN  /\ x.pc = "tradeLook"
      /\ \/ /\ c' = [c EXCEPT ![p] = IF TradeLooksForApp /\ a \notin gone \cup {0}
                       THEN found(IF Deleting THEN [x EXCEPT !.pc = "tradeHas", !.l = 0] ELSE ends("spared", a))
                       ELSE [x EXCEPT !.pc = "note", !.l = 0, !.fresh = Deleting => @]]
            /\ UNCHANGED faults
         \/ /\ a # 0 /\ TradeLooksForApp
            /\ Fails("github")
            /\ c' = [c EXCEPT ![p] = ends("rest", 0)]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, moves, extra >>
TakesExisting(p) ==          \* routes.ts:408 and :421.  Where it was dropped by now, the step has no app to end with
  LET a == app[runs[c[p].r].cfg] IN
  /\ c[p].pc = "tradeHas"
  /\ c' = [c EXCEPT ![p].pc = "tradeEnd", ![p].out = IF a = 0 THEN "spared, gone" ELSE "spared",
                    ![p].n = a, ![p].fresh = EndComparesKept => @]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>

\* The code is noted before it is sent, so whoever finds an app got for it finds the note too.  One that was
\* given up is as good as refused.
NotesCode(p) ==              \* routes.ts:423-427
  LET n == c[p].n
      isGivenUp == TradeComparesNote /\ made[n].st = "given up"
  IN
  /\ c[p].pc = "note"
  /\ c' = [c EXCEPT ![p] = IF isGivenUp THEN [@ EXCEPT !.pc = "tradeEnd", !.out = "rejected", !.n = 0]
                           ELSE [@ EXCEPT !.pc = "send"]]
  /\ made' = IF made[n].st = "ready" THEN [made EXCEPT ![n].st = "noted"] ELSE made
  /\ UNCHANGED << host, records, journal, lease, vault, inst, gone, now, budgets >>

Sends(p) ==                  \* routes.ts:428: GitHub takes the code and gives the app
  LET x == c[p]
      ready == made[x.n].st # "used"
      used == [made EXCEPT ![x.n].st = "used"]
      ends(o) == [c EXCEPT ![p] = [x EXCEPT !.pc = "tradeEnd", !.out = o, !.n = 0]]
  IN  /\ x.pc = "send"
      /\ \/ ready /\ made' = used /\ c' = [c EXCEPT ![p].pc = "keep"] /\ UNCHANGED faults
         \/ ~ready /\ c' = ends("rejected") /\ UNCHANGED << made, faults >>
         \/ Fails("lost") /\ made' = used /\ c' = ends("unknown")       \* the reply never arrives
         \/ Fails("github") /\ c' = ends("rest") /\ UNCHANGED made      \* GitHub did nothing
      /\ UNCHANGED << host, records, journal, lease, vault, inst, gone, now, moves, extra >>

Keeps(p) ==                  \* routes.ts:430-441
  LET x == c[p]
      v == runs[x.r].cfg
      \* Where nothing is there, a run has dropped the app since the look.
      kept == \/ ~KeepsOnlyOverSeen \/ x.fresh \/ (KeepsWhereNothing /\ app[v] = 0)
              \/ GoneAppGivesWay /\ app[v] \in gone /\ (NewAppNotAsked \/ x.n \notin gone)
      \* Another app is there, so GitHub is asked about it, and may be silent.
      asks == TradeKeepsApp /\ KeepsOnlyOverSeen /\ ~x.fresh /\ app[v] # 0
      to(n, o) == [x EXCEPT !.pc = IF TradesAlone THEN "tradeEnd" ELSE "settle", !.out = o, !.n = n]
      got == IF ~TradeKeepsApp THEN to(x.n, "converted")
             ELSE IF kept THEN [to(x.n, "converted") EXCEPT !.fresh = FALSE]     \* over the app before it
             ELSE IF app[v] # 0 THEN to(app[v], "converted")
             ELSE to(0, "unknown")
  IN  /\ x.pc = "keep"
      /\ \/ /\ IF TradeKeepsApp /\ kept
               THEN /\ app' = [app EXCEPT ![v] = x.n] /\ c' = [Stale(c, v, Resting) EXCEPT ![p] = got]
                    /\ staged' = StaleStages(staged, v)
               ELSE c' = [c EXCEPT ![p] = got] /\ UNCHANGED << app, staged >>
            /\ UNCHANGED faults
         \/ /\ Fails("store") \/ (SilentLookTriedAgain /\ asks /\ Fails("github"))     \* leave()
            /\ c' = [c EXCEPT ![p] = [to(x.n, "converted") EXCEPT !.pc = IF FailedKeepLeavesTrade THEN "settle" ELSE @]]
            /\ UNCHANGED << app, staged >>
         \* Without one of the two lines a silent GitHub decides for the app there.
         \/ /\ asks /\ (~SilentLookTriedAgain \/ (~NewAppNotAsked /\ app[v] \in gone)) /\ Fails("github")
            /\ c' = [c EXCEPT ![p] = to(app[v], "converted")]
            /\ UNCHANGED << app, staged >>
      /\ UNCHANGED << host, records, j, req, over, lease, code, trade, github, now, moves, extra >>

EndsTrade(p) ==              \* runs.ts:325-331
  LET x == c[p]
      v == runs[x.r].cfg
      c1 == [c EXCEPT ![p].pc = "settle"]
  IN  /\ x.pc = "tradeEnd"
      /\ IF trade[v] = [r |-> x.r, p |-> p] \/ (~EndsOnlyOwnTrade /\ trade[v] # NoTrade) THEN PutTrade(v, NoTrade, c1)
         ELSE c' = c1 /\ UNCHANGED trade
      /\ UNCHANGED << host, records, journal, lease, app, code, github, now, budgets >>

\* How the trade ended.  Where that changes what the vault has, it is staged there first, and then the
\* end entry is written and the changes are made.
Changes == {"converted", "spared", "rejected"}
FindsItsOwn(p) ==            \* run.ts:1092, stillLast: the last look at the lease before the stage
  /\ c[p].pc = "settle" /\ Has(p) /\ c[p].out \in Changes
  /\ c' = [c EXCEPT ![p].pc = "stage"]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
\* `stage` of storeVault asks for the lease here, and stages nothing for who has lost it.  This action does
\* not ask, so it has more ways than the code.  It is staged for the entry with which this caller began the
\* trade, so nobody finds it where that has an end by now.
Stages(p) ==                 \* run.ts:1105-1120
  LET x == c[p]
      hasApp == x.out # "rejected"
  IN  /\ x.pc = "stage"
      /\ staged' = IF staged[x.r].by # p THEN staged
                   ELSE [staged EXCEPT ![x.r] =
                     [@ EXCEPT !.by = Nobody, !.out = IF hasApp THEN "converted" ELSE x.out, !.n = x.n,
                      !.fresh = hasApp /\ EndComparesKept => x.fresh]]
      /\ c' = [c EXCEPT ![p].pc = "store", ![p].fresh = TRUE]
      /\ UNCHANGED << host, records, j, req, over, lease, vault, github, now, budgets >>
Settles(p) ==                \* run.ts:1116-1153
  LET x == c[p]
      c1 == [c EXCEPT ![p] = [x EXCEPT !.pc = "advance", !.n = 0, !.fresh = TRUE, !.out = "none"]]
      \* Its trade is not over only where its app was not kept.
      isNew == NewAppNotAsked /\ trade[runs[x.r].cfg] = [r |-> x.r, p |-> p]
  IN  /\ x.pc = "store" \/ (x.pc = "settle" /\ x.out \notin Changes)
      /\ Has(p)
      /\ \E unsaid \in BOOLEAN :
           /\ IF unsaid THEN x.pc = "store" /\ Unsaid(x.r) ELSE Said
           /\ EndsStep(x.r, x.out, x.n, staged[x.r].fresh, TRUE, isNew, unsaid, c1)
      /\ UNCHANGED << host, records, lease, trade, github, now, moves, extra >>

\* A third trade that did not give an app leaves nothing to try (policy.ts, charge): the run has failed, and its
\* code is still there for the run after it.  Three things count: an answer that nothing was done ("rest"), a reply
\* that is lost or an end that has no app ("unknown", "spared, gone"), and a caller that is lost.  After the last
\* two the run looks for an app first, and goes on where there is one.  How many there were is not counted here:
\* any may be the last.
GivesUp(p) ==                \* routes.ts:417, :429 and :449
  LET x == c[p]
      r == x.r
      v == runs[r].cfg
      c1 == [c EXCEPT ![p].pc = "advance", ![p].n = 0, ![p].fresh = TRUE, ![p].out = "none"]
      looks == x.out # "rest"
  IN  /\ x.pc = "settle" /\ x.out \in {"rest", "unknown", "spared, gone"} /\ Has(p)
      /\ looks => ~AppHeld(v)
      /\ Fails("tired")
      /\ Goes(r, "failed")
      /\ IF looks THEN DropsGoneApp(v, c1, NoneStaged(r)) ELSE c' = c1 /\ staged' = NoneStaged(r) /\ UNCHANGED app
      /\ UNCHANGED << host, records, lease, code, trade, github, now, moves, extra >>
GivesUpLost(p) ==            \* run.ts:1462: the caller of the third trade was lost
  LET r == c[p].r IN
  /\ Works(p) /\ j[r] = "trading" /\ ~(EndsAsStaged /\ IsStaged(r)) /\ ~AppHeld(runs[r].cfg)
  /\ Fails("tired")
  /\ Goes(r, "failed") /\ DropsGoneApp(runs[r].cfg, c, NoneStaged(r))
  /\ UNCHANGED << host, records, lease, code, trade, github, now, moves, extra >>

-----------------------------------------------------------------------------
(* The page that hands a person over, routes.ts:743-789, and what comes    *)
(* back, routes.ts:801-933                                                 *)
Silent(p) == /\ Fails("github")
             /\ c' = [c EXCEPT ![p] = Answer(@, "silent")]

\* The page to the installation reads the app for its address, and then asks GitHub about that one.  These
\* are two steps where an app may be deleted, and one elsewhere.
ReadsAddress(p) ==           \* routes.ts:774
  LET x == c[p]
      a == app[runs[x.r].cfg]
  IN  /\ x.pc = "readInstall"
      /\ c' = [c EXCEPT ![p] = IF a # 0 THEN [x EXCEPT !.pc = "lookInstall", !.n = a]
                               ELSE [x EXCEPT !.pc = "hold", !.aft = "back", !.ans = "missing", !.st = "none"]]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
LooksForApp(p) ==            \* holdsApp: routes.ts:754 lookPage, :870 lookMade; isUsable: :761 lookInstall
  LET x == c[p]
      v == runs[x.r].cfg
      address == IF Deleting THEN x.n ELSE app[v]
      asked == IF x.pc = "lookInstall" /\ AddressOfAskedApp THEN address ELSE app[v]
      held == asked \notin gone \cup {0}
  IN  /\ x.pc \in {"lookPage", "lookMade", "lookInstall"}
      /\ \/ /\ c' = [c EXCEPT ![p] =
                 CASE x.pc = "lookPage" -> [x EXCEPT !.pc = IF held THEN "handOver" ELSE "page", !.st = "register"]
                   [] x.pc = "lookMade" ->
                        IF held THEN [x EXCEPT !.pc = "hold", !.aft = "again", !.st = "none", !.sp = asked]
                        ELSE [x EXCEPT !.pc = "hold", !.aft = "answer", !.ans = "created", !.st = "none"]
                   [] x.pc = "lookInstall" ->
                        IF held \/ ~InstallLooksForApp THEN [x EXCEPT !.pc = "page", !.n = address]
                        ELSE [x EXCEPT !.pc = "hold", !.aft = "back", !.ans = "missing", !.st = "none"]]
            /\ UNCHANGED faults
         \/ x.pc # "lookInstall" /\ app[v] # 0 /\ Silent(p)
         \/ /\ x.pc = "lookInstall" /\ asked # 0                       \* .catch(() => true)
            /\ Fails("github")
            /\ c' = [c EXCEPT ![p] = [x EXCEPT !.pc = "page", !.n = address]]
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, moves, extra >>

ServesPage(p) ==             \* stateFor, runs.ts:677-712
  LET x == c[p]
      t == Token(x.r, x.q, x.st, x.n)
  IN  /\ x.pc = "page"
      /\ issued' = issued \cup {t}
      /\ c' = [c EXCEPT ![p] = Answer([x EXCEPT !.tok = t], "page")]
      /\ UNCHANGED << host, latest, runs, journal, lease, vault, github, now, budgets >>

HandedOver(x) == IF x.k = "made" THEN NotUsed(x, "back") ELSE Answer(x, "back")      \* routes.ts:898, :759
HandsOver(p) ==              \* handOver, runs.ts:602-651
  LET x == c[p]
      n == NRuns + 1
      there == HandOverOnce /\ runs[x.r].next # 0
      stays == HandOverLooksAgain /\ ~there /\ ~(j[x.r] = "register" /\ req[x.r] = x.q)
      to == IF there THEN runs[x.r].next ELSE IF stays THEN x.r ELSE n
  IN  /\ x.pc = "handOver"
      /\ there \/ stays \/ n <= MaxRuns
      /\ IF there \/ stays THEN UNCHANGED << runs, latest >>
         ELSE /\ runs' = Append([runs EXCEPT ![x.r].next = n], [runs[x.r] EXCEPT !.next = 0])
              /\ latest' = IF HandOverAtOnce /\ HandOverMovesLatest /\ latest[runs[x.r].ses] = x.r
                           THEN [latest EXCEPT ![runs[x.r].ses] = n] ELSE latest
      /\ c' = [c EXCEPT ![p] = IF HandOverAtOnce \/ there \/ stays THEN HandedOver([x EXCEPT !.r = to])
                               ELSE [x EXCEPT !.pc = "moveLatest", !.r = to, !.l = x.r]]
      /\ UNCHANGED << host, issued, journal, lease, vault, github, now, budgets >>
MovesLatest(p) ==            \* only without HandOverAtOnce
  LET x == c[p] IN
  /\ x.pc = "moveLatest"
  /\ latest' = IF latest[runs[x.l].ses] = x.l THEN [latest EXCEPT ![runs[x.l].ses] = x.r] ELSE latest
  /\ c' = [c EXCEPT ![p] = HandedOver([x EXCEPT !.l = 0])]
  /\ UNCHANGED << host, runs, issued, journal, lease, vault, github, now, budgets >>

\* The app in the vault is read, and then the code is given up, unless it was sent or is about to be.  These
\* are two steps where an app may be deleted, and one elsewhere: an app that is there stays then.
IsTold(p, x) ==              \* routes.ts:152-153, notes
  LET n == x.cd
      isNot == NotUsedIsAnothers => made[n].st \in {"ready", "given up"}
  IN  /\ c' = [c EXCEPT ![p] = Answer(x, IF isNot THEN "not used" ELSE x.st)]
      /\ made' = IF ~isNot THEN made
                 ELSE [made EXCEPT ![n].told = TRUE,
                                   ![n].st = IF NotUsedGivesUp /\ @ = "ready" THEN "given up" ELSE @]
LooksBeforeTold(p) ==        \* routes.ts:873, asked at :152
  LET x == c[p]
      a == app[runs[x.r].cfg]
      isThere == (NotUsedLooksAgain => a = x.sp) /\ (NotUsedIsAnothers => a # 0)
  IN
  /\ x.pc = "lookTold"
  /\ IF ~isThere THEN c' = [c EXCEPT ![p] = Answer(x, x.st)] /\ UNCHANGED made
     ELSE IF Deleting THEN c' = [c EXCEPT ![p].pc = "giveUp"] /\ UNCHANGED made
     ELSE IsTold(p, x)
  /\ UNCHANGED << host, records, journal, lease, vault, inst, gone, now, budgets >>
GivesCodeUp(p) ==            \* routes.ts:153
  /\ c[p].pc = "giveUp"
  /\ IsTold(p, c[p])
  /\ UNCHANGED << host, records, journal, lease, vault, inst, gone, now, budgets >>

\* GitHub is asked for the number in the address, under the app there is: one of another app is not found.
LooksForInstallation(p) ==   \* routes.ts:917-931
  LET x == c[p]
      v == runs[x.r].cfg
  IN  /\ x.pc = "lookInstalled"
      /\ \/ /\ c' = [c EXCEPT ![p] = IF AppHeld(v) /\ app[v] \in inst /\ app[v] = x.tok.a
                       THEN [x EXCEPT !.pc = "hold", !.aft = "answer", !.ans = "installed", !.st = "none"]
                       ELSE Answer(x, "not confirmed")]
            /\ UNCHANGED faults
         \/ app[v] # 0 /\ Silent(p)
      /\ UNCHANGED << host, records, journal, lease, vault, github, now, moves, extra >>

-----------------------------------------------------------------------------
(* What the person does at GitHub.                                         *)
MakesApp(t) ==
  /\ t.op = "register" /\ Len(made) < MaxApps
  /\ Cardinality({n \in AppIds : made[n].t = t}) < AppsEach
  /\ made' = Append(made, [t |-> t, st |-> "ready", told |-> FALSE])
  /\ UNCHANGED << inst, gone >>
InstallsApp(t) ==
  /\ t.op = "install" /\ t.a \notin gone
  /\ inst' = inst \cup {t.a} /\ UNCHANGED << made, gone >>
AtGitHub ==
  /\ \E t \in issued : t.r \in RunIds /\ runs[t.r].ses \notin Persons /\ (MakesApp(t) \/ (t.a \notin inst /\ InstallsApp(t)))
  /\ UNCHANGED << host, records, journal, lease, vault, c, now, budgets >>
PersonAtGitHub(s) ==
  LET t == now[s].t IN
  /\ now[s].do = "github"
  /\ IF (\E n \in AppIds : made[n].t = t) \/ t.a \in gone \cup inst THEN UNCHANGED github
     ELSE MakesApp(t) \/ InstallsApp(t)
  /\ now' = [now EXCEPT ![s].do = IF t.a \in gone THEN "begin"
                                  ELSE IF t.op = "register" THEN "made" ELSE "installed"]
  /\ UNCHANGED << host, records, journal, lease, vault, c, budgets >>

(* Time, faults and the host.                                              *)
RestIsOver(r) == /\ j[r] = "rest" /\ j' = [j EXCEPT ![r] = "code"]
                 /\ UNCHANGED << host, records, req, over, staged, lease, vault, github, c, now, budgets >>
LeaseRunsOut(r) == /\ lease[r] = Dead /\ lease' = [lease EXCEPT ![r] = Nobody]
                   /\ UNCHANGED << host, records, journal, vault, github, c, now, budgets >>
Fault(f) == Fails(f) /\ UNCHANGED << moves, extra >>
CallerDies(p) ==
  /\ Fault("die") /\ p \in Frail /\ c[p].pc # "idle"
  /\ c' = [c EXCEPT ![p] = Idle]
  /\ lease' = [r \in DOMAIN lease |-> IF lease[r] = p THEN Dead ELSE lease[r]]
  /\ staged' = [r \in DOMAIN staged |-> IF staged[r].by = p THEN [staged[r] EXCEPT !.by = Nobody] ELSE staged[r]]
  /\ trade' = [v \in Configs |-> IF trade[v].p = p THEN [trade[v] EXCEPT !.p = Dead] ELSE trade[v]]
  \* The person loads the same address again, or begins again.
  /\ \/ UNCHANGED now
     \/ p \in Theirs /\ now' = [now EXCEPT ![c[p].s] = [do |-> "begin", t |-> NoToken]]
  /\ UNCHANGED << host, records, j, req, over, app, code, github >>
\* The caller lives, but said nothing for a whole lease (60 s).
CallerIsGivenUpOn(p) ==
  /\ Fault("stall") /\ p \in Frail /\ \E r \in RunIds : lease[r] = p
  /\ lease' = [r \in DOMAIN lease |-> IF lease[r] = p THEN Nobody ELSE lease[r]]
  /\ UNCHANGED << host, records, journal, vault, github, c, now >>
RequestExpires(r) ==
  /\ Fault("expire") /\ r \in RunIds /\ j[r] \in Asks /\ ~over[r]
  /\ over' = [over EXCEPT ![r] = TRUE]
  /\ UNCHANGED << host, records, j, req, staged, lease, vault, github, c, now >>
AppIsDeleted ==
  /\ Fault("gone")
  /\ \E a \in AppIds \ gone : made[a].st = "used" /\ gone' = gone \cup {a} /\ inst' = inst \ {a}
  /\ UNCHANGED << host, records, journal, lease, vault, made, c, now >>
HostChanges ==
  /\ moves > 0 /\ moves' = moves - 1
  /\ \/ "refuse" \in HostMoves /\ allowed /\ allowed' = FALSE /\ UNCHANGED cfg
     \/ "allow" \in HostMoves /\ ~allowed /\ allowed' = TRUE /\ UNCHANGED cfg
     \/ "next" \in HostMoves /\ cfg + 1 \in Configs /\ cfg' = cfg + 1 /\ UNCHANGED allowed
     \/ "back" \in HostMoves /\ cfg - 1 \in Configs /\ cfg' = cfg - 1 /\ UNCHANGED allowed
  /\ c' = [p \in Callers |-> IF c[p].pc = "idle" THEN c[p]
                             ELSE [c[p] EXCEPT !.bad = {v \in @ : ~(allowed' /\ v = cfg')},
                                               !.old = @ \ {cfg'}, !.no = @ /\ ~allowed']]
  /\ UNCHANGED << records, journal, lease, vault, github, now, faults, extra >>

-----------------------------------------------------------------------------
CallerGoesOn(p) ==
  \/ AsksVersion(p) \/ LooksUpLatest(p) \/ Creates(p)
  \/ ReadsRun(p) \/ AsksIsCurrent(p) \/ AsksConfiguration(p) \/ AsksPolicy(p)
  \/ FindsBusy(p) \/ Holds(p) \/ FindsItLost(p)
  \/ Looks(p) \/ LooksInVain(p) \/ FindsStage(p) \/ TakesAnswer(p) \/ LeavesAnswer(p) \/ LetsGo(p) \/ Abandons(p) \/ OpensAgain(p) \/ LooksForLast(p) \/ GivesWay(p)
  \/ BeginsTrade(p) \/ RenewsLease(p) \/ FindsTradeFree(p) \/ AsksForItsLease(p) \/ HoldsOther(p) \/ FreesOther(p) \/ ReadsAgain(p) \/ FindsTradeBusy(p) \/ TakesTrade(p)
  \/ ReadsVersion(p) \/ ReadsApp(p) \/ LooksBeforeTrade(p) \/ TakesExisting(p) \/ NotesCode(p) \/ Sends(p) \/ Keeps(p) \/ EndsTrade(p) \/ FindsItsOwn(p) \/ Stages(p) \/ Settles(p) \/ GivesUp(p) \/ GivesUpLost(p)
  \/ ReadsAddress(p) \/ LooksForApp(p) \/ ServesPage(p) \/ HandsOver(p) \/ MovesLatest(p) \/ LooksBeforeTold(p) \/ GivesCodeUp(p) \/ LooksForInstallation(p)
  \/ Answers(p)

Next ==
  \/ \E p \in Callers :
       \/ RequestComes(p)
       \/ AsksVersion(p) \/ LooksUpLatest(p) \/ Creates(p)
       \/ ReadsRun(p) \/ AsksIsCurrent(p) \/ AsksConfiguration(p) \/ AsksPolicy(p)
       \/ FindsBusy(p) \/ Holds(p) \/ FindsItLost(p)
       \/ Looks(p) \/ LooksInVain(p) \/ FindsStage(p) \/ TakesAnswer(p) \/ LeavesAnswer(p) \/ LetsGo(p) \/ Abandons(p) \/ OpensAgain(p) \/ LooksForLast(p) \/ GivesWay(p)
       \/ BeginsTrade(p) \/ RenewsLease(p) \/ FindsTradeFree(p) \/ AsksForItsLease(p) \/ HoldsOther(p) \/ FreesOther(p) \/ ReadsAgain(p) \/ FindsTradeBusy(p) \/ TakesTrade(p)
       \/ ReadsVersion(p) \/ ReadsApp(p) \/ LooksBeforeTrade(p) \/ TakesExisting(p) \/ NotesCode(p) \/ Sends(p) \/ Keeps(p) \/ EndsTrade(p) \/ FindsItsOwn(p) \/ Stages(p) \/ Settles(p) \/ GivesUp(p) \/ GivesUpLost(p)
       \/ ReadsAddress(p) \/ LooksForApp(p) \/ ServesPage(p) \/ HandsOver(p) \/ MovesLatest(p) \/ LooksBeforeTold(p) \/ GivesCodeUp(p) \/ LooksForInstallation(p)
       \/ Answers(p)
       \/ CallerDies(p) \/ CallerIsGivenUpOn(p)
  \/ \E s \in Persons : PersonAsks(s) \/ PersonAtGitHub(s)
  \/ \E r \in 1..MaxRuns : RestIsOver(r) \/ LeaseRunsOut(r) \/ RequestExpires(r)
  \/ AtGitHub \/ AppIsDeleted \/ HostChanges

Spec == Init /\ [][Next]_vars
\* Whoever is alive goes on, time passes, and a diligent person does what is next.
FairSpec == /\ Spec
            /\ \A p \in Callers : WF_vars(CallerGoesOn(p))
            /\ \A s \in Sessions : s \in Persons => WF_vars(PersonAsks(s)) /\ WF_vars(PersonAtGitHub(s))
            /\ \A r \in 1..MaxRuns : WF_vars(RestIsOver(r)) /\ WF_vars(LeaseRunsOut(r))

Symmetry == Permutations(Callers)

-----------------------------------------------------------------------------
(* The rules.                                                              *)
IsOpen(r) == runs[r].next = 0 /\ runs[r].cfg = cfg /\ j[r] \notin Ended

TypeOK ==
  /\ j \in [1..MaxRuns -> Phases]
  /\ lease \in [1..MaxRuns -> Callers \cup {Nobody, Dead}]
  /\ \A r \in RunIds : runs[r].ses \in Sessions /\ runs[r].cfg \in Configs /\ runs[r].next \in 0..MaxRuns
  /\ \A v \in Configs : app[v] \in 0..MaxApps
  /\ \A r \in 1..MaxRuns :
       /\ staged[r].by \in Callers \cup {Nobody} /\ staged[r].out \in {"none", "converted", "rejected"}
       /\ staged[r].n \in 0..MaxApps /\ staged[r].cd \in 0..MaxApps /\ (staged[r] # NoStage => j[r] = "trading")
  /\ faults \in 0..MaxFaults /\ moves \in 0..MaxMoves /\ extra \in 0..Extra

\* A session has at most one open run.
OneOpenRun == \A r1, r2 \in RunIds :
  r1 # r2 /\ runs[r1].ses = runs[r2].ses /\ IsOpen(r1) => ~IsOpen(r2)

\* A person is asked for something, or sent to GitHub, only for the last run of their session.  A run that is
\* followed, was begun under another configuration, or has gone on since is what other rules are about.
AskedForLastRun == [][\A p \in Callers :
  LET x == c'[p] IN
  c[p].pc # "answer" /\ x.pc = "answer" /\ x.k \notin {"wake", "lapse"} /\ x.r # 0 /\ x.st \in Asks \cup {"page"} =>
    \/ latest[x.s] = x.r \/ runs[x.r].next # 0 \/ runs[latest[x.s]].cfg # runs[x.r].cfg
    \/ j[x.r] \notin Asks \/ (x.st = "page" /\ req[x.r] # x.tok.q)]_vars

\* What a person is told is of a run of theirs, and of none that had been followed when they asked.  A pass
\* over the outbox tells nobody, also where it has told `lapsed`.
ToldOfTheRunThereIs == \A p \in Callers :
  c[p].pc = "answer" /\ c[p].k \notin {"wake", "lapse"} /\ c[p].r # 0 /\ c[p].st # "refused" =>
    runs[c[p].r].ses = c[p].s /\ c[p].r \notin c[p].sup

\* No caller works on a run of another session.  A return with somebody else's state is one case.
OnlyOwnRuns == \A p \in Callers :
  c[p].pc \notin {"idle", "answer", "admit"} /\ c[p].r # 0 => runs[c[p].r].ses = c[p].s

\* Before the host has said yes to both questions, nothing is done for a run.
Asking == {"idle", "answer", "admit", "version", "latest", "wake", "cfgLast", "polLast", "againLast",
           "cfgNew", "polNew", "againNew", "cfgRun", "polRun", "againRun", "cfgWake", "polWake", "againWake"}
GoesOnWith(p) == c[p].pc \notin Asking /\ c[p].r # 0 /\ c[p].k # "lapse"
\* No caller goes on with a run that the host refused, or whose configuration was gone,
\* all the time since the request came.
RefusedRunRests == \A p \in Callers : GoesOnWith(p) => runs[c[p].r].cfg \notin c[p].bad
\* The same of each of the two answers alone: the host had that configuration at some moment, and its policy
\* allowed the connection at some moment.  It need not be the same one.
EachAnswerWasGiven == \A p \in Callers : GoesOnWith(p) => runs[c[p].r].cfg \notin c[p].old /\ ~c[p].no

\* What `lapsed` is for: a wake-up that is refused leaves no step of the run half made, and nothing that the
\* person had handed in, unless another caller has the run.
LapsedLeavesNothing == [][\A p \in Callers :
  /\ c[p].k \in {"wake", "lapse"} /\ c[p].pc # "answer" /\ c'[p].pc = "answer" /\ c'[p].st # "busy"
  /\ c'[p].k = "lapse" \/ c'[p].st = "refused"
  => j[c[p].r] \notin {"code", "rest", "trading"}]_vars

\* Caller p sends a code to GitHub.
Sending(p) == c[p].pc = "send" /\ c'[p].pc \in {"keep", "tradeEnd"}
\* q has sent a code of a run under configuration v, and may still answer for it with an app that works.
IsOut(q, v) == /\ c[q].pc \in {"keep", "tradeEnd", "settle", "stage", "store"} /\ c[q].out \in {"none", "converted"}
               /\ runs[c[q].r].cfg = v /\ c[q].n \notin gone
\* Such an answer is staged, whoever lives, and the next caller of the run is about to store it: over what was there
\* before, or as nothing that works is there.
IsLeft(v) == \E r \in RunIds : /\ runs[r].cfg = v /\ j[r] = "trading" /\ staged[r].out = "converted"
                              /\ staged[r].n \notin gone /\ app[v] # staged[r].n /\ (staged[r].fresh \/ ~AppHeld(v))
Others(p, v) == {q \in Callers \ {p} : IsOut(q, v)}
\* A code is sent to GitHub only while nobody else may still answer for one.  Nobody is left out here.
OneTradeAtATime == [][\A p \in Callers : Sending(p) =>
  LET v == runs[c[p].r].cfg IN Others(p, v) = {} /\ ~IsLeft(v)]_vars
\* The same of those alone who have not been given up on: neither who sends nor who is out.
HoldersTradeAlone == [][\A p \in Callers : Sending(p) /\ Has(p) =>
  LET v == runs[c[p].r].cfg IN (\A q \in Others(p, v) : ~Has(q)) /\ ~IsLeft(v)]_vars
\* The same of who is out, whoever sends.
HolderIsOutAlone == [][\A p \in Callers : Sending(p) =>
  \A q \in Others(p, runs[c[p].r].cfg) : ~Has(q)]_vars
\* ... and only while the person has no app that works.
NoSecondApp == [][\A p \in Callers : Sending(p) => ~AppHeld(runs[c[p].r].cfg)]_vars
\* The same of a caller that has not been given up on.
HolderMakesNoSecondApp == [][\A p \in Callers : Sending(p) /\ Has(p) => ~AppHeld(runs[c[p].r].cfg)]_vars
\* An app that was kept stays, whoever dies, unless it was deleted at GitHub.
KeptAppStays == [][\A v \in Configs : AppHeld(v) => app'[v] = app[v]]_vars
\* An app that GitHub gave, and still has, is not given up while the person has no other that works.
GotAppIsKept == [][\A p \in Callers :
  LET v == runs[c[p].r].cfg IN
  c[p].pc \in {"keep", "store"} /\ c[p].n \notin gone \cup {0} /\ ~AppHeld(v) =>
    /\ c[p].pc = "keep" /\ c'[p].pc \in {"tradeEnd", "settle"} => c'[p].n = c[p].n
    /\ c[p].pc = "store" /\ c'[p].pc = "advance" => app'[v] = c[p].n]_vars
\* ... nor where its caller was lost and the next one finds it staged.
LeftAppIsKept == [][\A r \in RunIds :
  LET v == runs[r].cfg IN
  IsStaged(r) /\ staged[r].out = "converted" /\ staged[r].n \notin gone /\ ~AppHeld(v) /\ j'[r] # "trading" =>
    app'[v] = staged[r].n]_vars

\* Where GitHub knows the app it was asked about, the person is not sent to the address of one that is gone.
\* Where it does not say, they go there, and find out.
SentToAppThatIsThere == [][\A p \in Callers :
  c[p].pc = "lookInstall" /\ c'[p].pc = "page" /\ faults' = faults => c'[p].n \notin gone]_vars

\* Whoever is told that the app they have just created is not used, and can be deleted, has no app of their own
\* in the vault then.  Theirs is the app from the page that this return is from.  Where a page was sent twice
\* there may be two such apps, so the rule is for AppsEach = 1.
NotUsedIsNotInUse == [][\A p \in Callers :
  c[p].pc # "answer" /\ c'[p].pc = "answer" /\ c'[p].st = "not used" =>
    LET a == app'[runs[c[p].r].cfg] IN a = 0 \/ made[a].t # c[p].tok]_vars

\* ... nor ever after: the app they were told of never comes to be in the vault.  This one is about that very
\* app, however many there are from one page.
ToldAppStaysUnused == \A v \in Configs : app[v] # 0 => ~made[app[v]].told

\* A code is taken only for the request that the person was sent to GitHub in.
ReturnIsForItsRequest == \A p \in Callers :
  c[p].ans = "created" => c[p].tok.r = c[p].r /\ c[p].tok.q = c[p].q

\* A diligent person is connected in the end, unless the host refuses it to the end.
NobodyIsStranded == \A s \in Sessions : s \in Persons => <>[](now[s].do = "nothing" \/ ~allowed)
\* The bounds stop nobody who is on their way.
BoundsAreWide == \A p \in Theirs :
  /\ c[p].pc = "create" => NRuns < MaxRuns
  /\ c[p].pc = "handOver" => runs[c[p].r].next # 0 \/ NRuns < MaxRuns
  /\ \A s \in Persons : now[s].do = "github" /\ now[s].t.op = "register" =>
       Len(made) < MaxApps \/ \E n \in AppIds : made[n].t = now[s].t

\* Not rules: each says that a hard case never comes, and TLC has to show that it does.
NeverSpared == \A p \in Callers : c[p].out # "spared"
\* A caller is about to trade a code that was given up by then.
NeverGivenUpFound == \A p \in Callers : ~(c[p].pc = "note" /\ made[c[p].n].st = "given up")
NeverKeptLate == \A p \in Callers : ~(c[p].pc = "keep" /\ ~c[p].fresh)
NeverTakenOver == ~\E p \in Callers : c[p].pc = "tradeTake" /\ trade[runs[c[p].r].cfg].r \notin {0, c[p].r}
NeverOtherHeld == \A p \in Callers : c[p].pc \notin {"freesTake", "freesMade"}
\* A run gave up, and its code is still there.
NeverCodeLeft == ~\E r \in RunIds : j[r] = "failed" /\ code[runs[r].ses][runs[r].cfg] # 0
\* The app that a run is about to take in place of a trade is dropped by then.
NeverSparedGone == \A p \in Callers : c[p].out # "spared, gone"
\* The end of a trade finds another code than the one it traded.
NeverOtherCode == \A p \in Callers :
  c[p].pc = "store" /\ Has(p) => code[runs[c[p].r].ses][runs[c[p].r].cfg] \in {0, staged[c[p].r].cd}
NeverHandedOver == \A r \in RunIds : runs[r].next = 0
NeverFollowed == ~(Followed /\ \A p \in Callers : c[p] = Idle)
NeverHandedOverTwice == \A r \in RunIds : runs[r].next # 0 => runs[runs[r].next].next = 0
NeverFoundAfterDeath == ~\E r \in RunIds :
  j[r] = "trading" /\ lease[r] = Nobody /\ AppHeld(runs[r].cfg)
NeverLeftStaged == ~\E r \in RunIds : IsStaged(r) /\ lease[r] = Nobody
\* ... and the app is gone from GitHub by then, while the code of another run is out.  The stage is not fresh there:
\* its app was kept, so the version it may replace is an old one, and the next caller stores nothing (EndComparesKept).
NeverLeftGone == ~\E r \in RunIds, q \in Callers :
  IsStaged(r) /\ lease[r] = Nobody /\ staged[r].n \in gone /\ IsOut(q, runs[r].cfg)
\* ... or nothing is there, though its app is at GitHub: an older one was dropped once the store had failed.
NeverLeftWhereNothing == ~\E r \in RunIds :
  /\ IsStaged(r) /\ lease[r] = Nobody /\ staged[r].out = "converted" /\ ~staged[r].fresh
  /\ staged[r].n \notin gone /\ app[runs[r].cfg] = 0
=============================================================================
