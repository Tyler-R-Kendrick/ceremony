----------------------------- MODULE Conformance -----------------------------
(***************************************************************************)
(* Two requests that meet, one of each kind of meeting: every way they can *)
(* end in KernelRoutes.tla, printed for conformance.test.ts.  That test    *)
(* has the same requests meet at the real routes and looks for each end it *)
(* sees in this list.  Nothing here is a rule.                             *)
(***************************************************************************)
EXTENDS KernelRoutes

VARIABLES
  meeting,    \* the name of the meeting; it never changes
  phase,      \* "meet": both requests are under way at once.  Where the first one is stopped: "first",
              \*   then "second", the other one alone, then "third", the first one where it lives on
              \*   and after it a last look by its person
  told        \* what the person was told of the first request, where there is a last look
cvars == << vars, meeting, phase, told >>

\* The store fails as the first one keeps its app.
Unkept == {"a return whose app is not kept, and that dies",
           "a return whose app is not kept, and that dies, and another run's return"}
\* The first one finds an app of another run, and hands its own run over.
HandingOver == {"a page that dies, with an app there", "a return that dies, with an app there"}
Dying == {"a return that dies", "a return that dies, and another run's return"} \cup Unkept \cup HandingOver
GivenUp == {"a return given up on, and another run's return"}
LooksAgain == {"a return that dies, and another run's return",
               "a return whose app is not kept, and that dies, and another run's return"} \cup GivenUp \cup HandingOver

\* No caller of these belongs to a diligent person, and nothing goes wrong but what the name says.
Meets(name, x, y) == /\ meeting = name /\ told = << >>
                     /\ phase = IF name \in Dying \cup GivenUp THEN "first" ELSE "meet"
                     /\ c = [p \in Callers |-> IF p = "p1" THEN x ELSE y]
Begin(s) == [Come("begin", s) EXCEPT !.pc = BeginAt]
Ask(k, s, r) == [Come(k, s) EXCEPT !.pc = "admit", !.r = r]
Cancel(s, r) == [Ask("cancel", s, r) EXCEPT !.ans = "cancel", !.q = req[r]]
Installed(s, t) == [Ask("installed", s, t.r) EXCEPT !.tok = t]
Wake(r) == [Come("wake", runs[r].ses) EXCEPT !.pc = "wake", !.r = r]
Made(s, n) == [Ask("made", s, made[n].t.r) EXCEPT !.tok = made[n].t, !.q = made[n].t.q, !.n = n, !.cd = n]

\* Two sessions, each with a run and an app whose code is not handed in: Records with "codes".
\* In "kept" the second one has handed in its code, and its run asks for the installation.
Codes ==
  /\ Records
  /\ \/ Meets("two returns", Made(1, 1), Made(2, 2))
     \/ Meets("one return twice", Made(1, 1), Made(1, 1))
     \/ Meets("a return and its page", Made(1, 1), Ask("human", 1, 1))
     \/ Meets("a page and another run's return", Ask("human", 1, 1), Made(2, 2))
     \/ Meets("a return and a look", Made(1, 1), Ask("state", 1, 1))
     \/ Meets("a return and a beginning", Made(1, 1), Begin(1))
     \/ Meets("a return and a cancel", Made(1, 1), Cancel(1, 1))
     \/ Meets("a return with another's state", Made(1, 2), Ask("state", 2, 2))
     \/ Meets("a return that dies", Made(1, 1), Begin(1))
     \/ Meets("a return that dies, and another run's return", Made(1, 1), Made(2, 2))
     \/ Meets("a return whose app is not kept, and that dies", Made(1, 1), Begin(1))
     \/ Meets("a return whose app is not kept, and that dies, and another run's return", Made(1, 1), Made(2, 2))
     \/ Meets("a return given up on, and another run's return", Made(1, 1), Made(2, 2))
     \* The other one is the host, which changes its mind once at any moment.
     \/ Meets("a return and a refusal", Made(1, 1), Idle)
     \/ Meets("a page and a refusal", Ask("human", 1, 1), Idle)
     \/ Meets("a beginning and a refusal", Begin(1), Idle)
     \/ Meets("a return and another configuration", Made(1, 1), Idle)
     \/ Meets("a beginning and another configuration", Begin(1), Idle)
\* n: how often the second run has asked its person for something.
Kept(installed, deleted, n) ==
  /\ cfg = 1 /\ allowed = TRUE
  /\ latest = [s \in Sessions |-> s]
  /\ runs = [s \in Sessions |-> [ses |-> s, cfg |-> 1, next |-> 0]]
  /\ j = [r \in 1..MaxRuns |-> IF r = 1 THEN "register" ELSE IF r = 2 THEN "install" ELSE "new"]
  /\ req = [r \in 1..MaxRuns |-> IF r = 1 THEN 1 ELSE IF r = 2 THEN n ELSE 0]
  /\ over = [r \in 1..MaxRuns |-> FALSE] /\ staged = [r \in 1..MaxRuns |-> NoStage] /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = {Token(s, 1, "register", 0) : s \in Sessions} \cup {Token(2, 2, "install", 2)}
  /\ app = [v \in Configs |-> IF v = 1 THEN 2 ELSE 0] /\ code = [s \in Sessions |-> [v \in Configs |-> 0]]
  /\ trade = [v \in Configs |-> NoTrade]
  /\ made = [s \in Sessions |-> [t |-> Token(s, 1, "register", 0), st |-> IF s = 1 THEN "ready" ELSE "used", told |-> FALSE]]
  /\ inst = installed /\ gone = deleted
  /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
  /\ moves = 0 /\ extra = 0
NotInstalled ==
  /\ Kept({}, {}, 2) /\ faults = 0
  /\ \/ Meets("a page twice, with an app there", Ask("human", 1, 1), Ask("human", 1, 1))
     \/ Meets("a return and a page, with an app there", Made(1, 1), Ask("human", 1, 1))
     \/ Meets("a page and a cancel, with an app there", Ask("human", 1, 1), Cancel(1, 1))
     \/ Meets("a page and a beginning, with an app there", Ask("human", 1, 1), Begin(1))
     \/ Meets("an installation GitHub does not have, and a look",
              Installed(2, Token(2, 2, "install", 2)), Ask("state", 2, 2))
     \/ Meets("a new app with the state of an installation, and a look",
              [Made(2, 1) EXCEPT !.r = 2, !.tok = Token(2, 2, "install", 2), !.q = 2], Ask("state", 2, 2))
HandsOverAndDies ==
  /\ Kept({}, {}, 2) /\ faults = MaxFaults
  /\ \/ Meets("a page that dies, with an app there", Ask("human", 1, 1), Begin(1))
     \/ Meets("a return that dies, with an app there", Made(1, 1), Begin(1))
\* The second session's app was deleted at GitHub, and its run has not noticed.
Deleted ==
  /\ Kept({}, {2}, 2) /\ faults = 0
  /\ \/ Meets("a page to the installation of an app that is gone, and a look", Ask("human", 2, 2), Ask("state", 2, 2))
     \/ Meets("a page twice, to the installation of an app that is gone", Ask("human", 2, 2), Ask("human", 2, 2))
     \/ Meets("a page to the installation of an app that is gone, and another run's return", Ask("human", 2, 2), Made(1, 1))
WithInstalled ==
  /\ Kept({2}, {}, 2) /\ faults = 0
  /\ LET back == Installed(2, Token(2, 2, "install", 2)) IN
     \/ Meets("a return from the installation twice", back, back)
     \/ Meets("a return from the installation and a look", back, Ask("state", 2, 2))
     \/ Meets("a return from the installation and a cancel", back, Cancel(2, 2))
     \/ Meets("an installation with the state of a registration, and a look",
              Installed(1, Token(1, 1, "register", 0)), Ask("state", 1, 1))
\* The installation was asked for once more, as the hour of the first request had passed.
InstalledLate ==
  /\ Kept({2}, {}, 3) /\ faults = 0
  /\ Meets("a late return from the installation, and a look", Installed(2, Token(2, 2, "install", 2)), Ask("state", 2, 2))
\* One session has a run in phase at, whose request is the n-th.  The person made these apps from the page
\* of the first request.
Alone(at, n, late, apps, v, yes) ==
  /\ cfg = v /\ allowed = yes
  /\ latest = [s \in Sessions |-> IF s = 1 THEN 1 ELSE 0] /\ runs = << [ses |-> 1, cfg |-> 1, next |-> 0] >>
  /\ j = [r \in 1..MaxRuns |-> IF r = 1 THEN at ELSE "new"] /\ req = [r \in 1..MaxRuns |-> IF r = 1 THEN n ELSE 0]
  /\ over = [r \in 1..MaxRuns |-> r = 1 /\ late] /\ staged = [r \in 1..MaxRuns |-> NoStage] /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = {Token(1, 1, "register", 0)}
  /\ app = [w \in Configs |-> 0] /\ code = [s \in Sessions |-> [w \in Configs |-> 0]]
  /\ trade = [w \in Configs |-> NoTrade]
  /\ made = [i \in 1..Len(apps) |-> [t |-> Token(1, 1, "register", 0), st |-> apps[i], told |-> FALSE]]
  /\ inst = {} /\ gone = {}
  /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
  /\ faults = 0 /\ extra = 0
One(at, n, late, apps, v, yes) == Alone(at, n, late, apps, v, yes) /\ moves = 0
AloneMeets ==
  \/ One("register", 1, TRUE, << "ready" >>, 1, TRUE) /\
       \/ Meets("a wake and a look, once the hour is over", Wake(1), Ask("state", 1, 1))
       \/ Meets("a return and a wake, once the hour is over", Made(1, 1), Wake(1))
  \/ Alone("register", 1, TRUE, << "ready" >>, 1, TRUE) /\ moves = MaxMoves /\
       Meets("a wake and a refusal, once the hour is over", Wake(1), Idle)
  \/ Alone("register", 1, FALSE, << "ready" >>, 1, FALSE) /\ moves = 2 /\
       \/ Meets("a look at a refused run, and a host that moves on and allows", Ask("state", 1, 1), Idle)
       \/ Meets("a beginning after a refused run, and a host that moves on and allows", Begin(1), Idle)
  \/ One("register", 1, TRUE, << "ready" >>, 1, FALSE) /\
       Meets("a wake and a look, of a refused run", Wake(1), Ask("state", 1, 1))
  \/ One("register", 1, TRUE, << "ready" >>, 2, TRUE) /\
       Meets("a wake and a look, of a run whose configuration is gone", Wake(1), Ask("state", 1, 1))
  \/ One("register", 1, FALSE, << "ready" >>, 1, FALSE) /\
       Meets("a return and a page, of a refused run", Made(1, 1), Ask("human", 1, 1))
  \/ One("register", 1, FALSE, << "ready" >>, 2, TRUE) /\
       Meets("a return and a beginning, under another configuration", Made(1, 1), Begin(1))
  \/ One("register", 2, FALSE, << "used", "ready" >>, 1, TRUE) /\
       Meets("a return for a request that is over, and a look", Made(1, 2), Ask("state", 1, 1))
  \/ One("failed", 1, FALSE, << "ready" >>, 1, TRUE) /\
       Meets("two beginnings after a run that failed", Begin(1), Begin(1))
\* Nothing is there yet, and one session asks twice.
Nothing ==
  /\ cfg = 1 /\ allowed = TRUE
  /\ latest = [s \in Sessions |-> 0] /\ runs = << >>
  /\ j = [r \in 1..MaxRuns |-> "new"] /\ req = [r \in 1..MaxRuns |-> 0]
  /\ over = [r \in 1..MaxRuns |-> FALSE] /\ staged = [r \in 1..MaxRuns |-> NoStage] /\ lease = [r \in 1..MaxRuns |-> Nobody]
  /\ issued = {} /\ app = [v \in Configs |-> 0] /\ code = [s \in Sessions |-> [v \in Configs |-> 0]]
  /\ trade = [v \in Configs |-> NoTrade] /\ made = << >> /\ inst = {} /\ gone = {}
  /\ now = [s \in Sessions |-> [do |-> "begin", t |-> NoToken]]
  /\ faults = 0 /\ moves = 0 /\ extra = 0
  /\ Meets("two beginnings", Begin(1), Begin(1))

ConformanceInit == Codes \/ NotInstalled \/ HandsOverAndDies \/ Deleted \/ WithInstalled \/ InstalledLate \/ AloneMeets \/ Nothing

Over(p) == c[p].pc \in {"idle", "answer"}
StoreFails(p) == meeting \in Unkept /\ phase = "first" /\ p = "p1" /\ c[p].pc = "keep"
GoesOn(p) == ~Over(p) /\ CallerGoesOn(p) /\ faults' = IF StoreFails(p) THEN faults - 1 ELSE faults
Refusals == {"a return and a refusal", "a page and a refusal", "a beginning and a refusal",
             "a wake and a refusal, once the hour is over"}
NewConfigurations == {"a return and another configuration", "a beginning and another configuration"}
\* Here it does both, one after the other in either order.
MovesOn == {"a look at a refused run, and a host that moves on and allows",
            "a beginning after a refused run, and a host that moves on and allows"}
HostMeets == Refusals \cup NewConfigurations \cup MovesOn
HostChangesMind == /\ meeting \in HostMeets /\ HostChanges
                   /\ CASE meeting \in Refusals -> ~allowed' [] meeting \in NewConfigurations -> cfg' # cfg
                        [] OTHER -> allowed' \/ cfg' # cfg
Shown(x) ==    \* what the person is shown of an answer
  IF x.pc = "idle" \/ x.k = "wake" THEN "nothing"
  ELSE IF x.k \in {"begin", "state", "cancel"} \/ x.st \in {"page", "busy", "not used", "refused", "not confirmed"}
       THEN x.st ELSE "back"
Told(x) == << Shown(x), IF Shown(x) \in {"nothing", "refused"} THEN 0 ELSE x.r >>
IsStopped ==
  /\ phase = "first" /\ phase' = "second"
  /\ IF meeting \in Dying THEN CallerDies("p1")
     ELSE /\ ~Over("p1") /\ lease' = [r \in DOMAIN lease |-> Nobody]
          /\ UNCHANGED << host, records, journal, vault, github, c, now, budgets >>
ItsPersonLooks ==
  /\ phase = "third" /\ phase' = "look" /\ Over("p1") /\ meeting \in LooksAgain
  /\ told' = Told(c["p1"]) /\ c' = [c EXCEPT !["p1"] = Ask("state", 1, 1)]
  /\ UNCHANGED << host, records, journal, lease, vault, github, now, budgets >>
ConformanceNext ==
  /\ UNCHANGED meeting
  /\ \/ UNCHANGED << phase, told >> /\
          \/ phase = "meet" /\ (HostChangesMind \/ \E p \in Callers : GoesOn(p))
          \/ phase \in {"first", "third", "look"} /\ GoesOn("p1")
          \* Its person or another one comes once the lease of the one who died is over.
          \/ phase = "second" /\ IF \E r \in RunIds : lease[r] = Dead
                                 THEN \E r \in RunIds : LeaseRunsOut(r) ELSE GoesOn("p2")
     \/ IsStopped /\ UNCHANGED told
     \/ phase = "second" /\ Over("p2") /\ phase' = "third" /\ UNCHANGED << vars, told >>
     \/ ItsPersonLooks

Ends == /\ Over("p1") /\ Over("p2")
        /\ \/ phase = "look"
           \/ phase = "third" /\ meeting \notin LooksAgain
           \/ phase = "meet" /\ (meeting \in HostMeets => moves = 0)
\* Always true: it prints every end.
Printed == Ends => PrintT("END " \o ToString(<< meeting, Told(c["p1"]), Told(c["p2"]), told,
  [r \in RunIds |-> << runs[r].ses, runs[r].cfg, runs[r].next, j[r], req[r] >>],
  latest, app,
  [n \in AppIds |-> IF made[n].st = "used" THEN "used" ELSE "ready"] >>))
=============================================================================
