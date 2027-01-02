# Verification of refreshes, polls and entered secrets

The connections of the kernel keep values that outlive one request, and that more than
one run may want at once: refresh tokens, access tokens, device codes, and what a person
has entered. `src/server/kernel/oauth-runs.ts`, `oauth-routes.ts`, `device-routes.ts` and
`credential-routes.ts` say what is written beside each, so that nothing is sent twice or
left behind. Each of these protocols has a model of its own here:

| Group | Model | About |
| --- | --- | --- |
| `refresh` | `Refresh.tla` | a refresh token that is replaced whenever it is used |
| `told` | `Told.tla` | what a person is told of an access token that may have ended, or come since |
| `poll` | `Poll.tla` | the polls for one device code, and how it ended |
| `shared` | `Shared.tla` | the token that all runs of a tenant share, for which nobody approves |
| `entered` | `Entered.tla` | what a person has entered, until the run is over |

    verification/kernel-tokens/check.sh

runs every config, compares it with its row in that script, and runs the tests that tie
the models to the code. `check.sh <group>` does so for one model.
`verification/tlc.sh kernel-tokens <Model> <Config>` runs one config. `JOBS=1` runs one at
a time. A config that names no rule but `TypeOK`, or that has no row, makes the script fail.

## What is taken as given

- What one run does by itself, its journal and its lease: `verification/kernel/`.
- What the runs of one session and of one person do beside each other in
  `src/server/kernel/runs.ts`: `verification/kernel-routes/`. That is where it is shown that
  `alone` lets one trade at a time into a vault, that a trade is taken over from a caller
  whose lease is over, and that `noTrade` waits for the ones that are out. Here `alone` is one
  step that takes a lock and one that frees it.
- What the runner does with one step, from the look that begins it to the changes that its
  end names, and that whoever comes next finishes those where a caller died:
  `verification/kernel/`.
- A process that is late with its clock is not modelled. Where the code compares two times
  (`asked`, `made`), the model compares which came first.

## One step

One action of a model is **one store transaction or one request to the provider**. The
request is one step with its answer: whoever sends it at a moment gets the answer of that
moment. Anybody else may come between any two steps. A caller can die before each, or be
held up there for longer than its lease and go on (`stalls`): somebody else then has its
run, and it does not know. In `Refresh.tla` one can also take as long and have its run still, as its
process renews the lease (`slow`).

Where an action stands for more than one transaction, its section below says why nothing
that comes between them is lost.

## How a model is compared with the code

Each model has a test that drives the real routes over a real store. Two requests meet: the
first is stopped after each of its steps, and there the second is made, while the first goes on
later, has died, or was given up on. TLC prints how the same two can end (the `...Meets.tla`),
each end with what went wrong on the way there: nothing (`none`), the first died (`dies`), or
it was held up for longer than its lease and went on (`stalls`). The two sets have to be the
same. An end that the code comes to only where a caller was given up on, and by a mistake also
where nothing goes wrong, is a difference.

The first request is stopped after each of its steps, and the second one runs to its end there.
In a few tests the lease of the first one is over only after the second one has found it at work
(`lags`). Where that does not reach an end of the model, a test names further orders: the second request
is stopped too (`meetingsBehind` of `meets.ts`), or it is over before the first one comes
(`meetingsAfter`).

These tests do not see every line of the tables below. Where a section says that a test fails
without a line, or does not notice one, that line was taken out of the code to see it.

## A refresh token

`Refresh.tla` has two places (a person, a name and a configuration) that begin with the same
refresh token, and two callers. A caller is a step `refresh` or an approval of the person.
The provider replaces a token whenever it is used, and may answer with one there was before.

| Rule | What it says | Result |
| --- | --- | --- |
| `SentOnce` | The provider never sees a refresh token that it has taken already | Holds where a caller dies or is given up on, up to the limit below (`LimitSendsLate`). Holds for one that is slow and has its run still. Findings 1 and 7, which are closed, broke it |
| `OneIsOut` | While a caller that has its run is out with a token, no other such caller is | Holds. Two lines keep it, the lock of a token and the look at its mark, and it breaks only without both (`BrokenTokenAlone`) |
| `SendsMarked` | A token is sent only while the store says that it is sent | Holds |
| `SpentIsKnown` | A place whose token is spent has what replaced it, or the store says that the token was sent. The next run then asks the person | Holds as `SentOnce` does |
| `NewerStays` | What a refresh got takes the place only of the token that it began with, or of nothing | Holds |
| `NobodyAsked`, `NothingStuck` | Where nothing goes wrong, or the provider only says that it is down, nobody is asked again and every place has a token that is good | Holds |
| `NewerAccessStays` | The access token a refresh got takes the place only of the one there was as it began, of nothing, or of one that has ended | Holds, also where a caller dies, is given up on or is slow. Finding 4, which is closed, broke it (`BrokenStoresOnce`) |
| `SendsForNone` | No token is sent for a place that has a good access token | Holds without approvals and where nothing goes wrong. Finding 4, which is closed, broke it (`BrokenStoresOnceEnded`) |
| `Settles` | Once no access token ends any more and callers go on, every place gets an access token that is good and keeps it, or its person is asked | Holds where a caller dies. A refresh is begun as often as it takes. That the person is asked only where something went wrong is `NobodyAsked` |

A caller that dies while it is out leaves the mark that the token was sent, and the person is
asked. That is meant: nobody can say what came of it.

| Action | Code (`oauth-runs.ts`) | Config without it |
| --- | --- | --- |
| `Begins` | the step `refresh`, line 734, begun by the runner where `freshIn` has found nothing | |
| `TakesPlace`, `FreesPlace` | `aloneAs(admitted, vault, ...)`, line 735 | `BrokenAlonePlace`, `BrokenTakeOver` (`tradeLeft` of `runs.ts`) |
| `Looks` | lines 736 to 753, and `latestOf`, line 765 | `BrokenLookFresh`, `BrokenFollow` |
| `TakesToken`, `FreesToken` | `aloneAs(admitted, one.vault, ...)`, line 663 | `BrokenAloneToken`, `BrokenTokenAlone` (with the look of `Marks`) |
| `LooksNext` | `one.next()`, line 664, and then `latestOf` again, line 765 | `BrokenLookNext` |
| `Marks` | `sentOnce`, lines 262 to 266 | `BrokenLookMark` |
| `Renews` | `renew()`, the look at the lease of the run, line 678 | `BrokenLookLease`, `BrokenLastLook` (with the look at the mark) |
| `LooksMine`, `Sends` | `isMine()`, the last look before the request, line 681, which is lines 267 to 270, and the request | `BrokenLookMine` (line 681), `BrokenLookLapsed` (the clock in line 270), `BrokenLookRoomSent` (`CALL_MS` there), `BrokenLastLook` |
| `Unmarks` | `untaken`, lines 272 to 275 and 690 to 698 | `BrokenUnmark`, `BrokenUnmarkMine`, `BrokenLostIsUnknown` |
| `KeepsRefresh`, `KeepsAccess` | `keepAll`, lines 755 to 763 | `BrokenKeepKnown` |
| `Given` | `givenAgain(asked)`, lines 707 to 709 | `BrokenGivenCompared` |
| `Ends` | `one.end(mark, next)`, line 716 | `BrokenEndMine` |
| `Commits` | the runner writes how a step ended, and drops the refresh token for `refreshRejected`. What a refresh got is stored by then: `stored`, line 761, and lines 1212 to 1215 of `src/kernel/run.ts` | `BrokenStoresOnce`, `BrokenStoresOnceEnded` (those lines) |
| `Asks`, `IsQuiet`, `Approves` | `approvedBy`, lines 796 to 799 | `BrokenQuiet` |
| `ApprovedAgain` | lines 803 to 807 | `BrokenGiven`, `BrokenGivenCompared` |
| `Stores`, `StoresRefresh`, `StoresAccess` | the runner reads the versions (`commit`, line 1105 of `src/kernel/run.ts`), says how the step ended, and stores one value after the other (`apply`, lines 1060 to 1068), for an approval | |

`Looks` reads two versions and two values, and then follows the marks from token to token. The
versions come first, so a change in between is seen when the values are stored. A token that is
replaced in between is seen by `LooksNext`. That one then follows the marks once more, from the
token that the place had as `Looks` read it (`from`): where the mark of an earlier token was dropped
meanwhile, because that one was given again, the caller goes back to it (`ReachWentBack`). `Marks`
reads the version, looks, and puts over that version: who loses that comparison has sent nothing, as
whoever finds the mark. `givenAgain` and `end` read and then change over the version they read. A
mark that is made in between keeps them from changing anything, which in the model is the order in
which they come after it and find a younger mark.

`Commits` is the entry of the journal and then the drop, over the version that the step began
with. Whoever stores something between the two makes the drop fail, as if they had come after
both. Whoever reads the refused token between them finds its mark, sends nothing, and is refused
as well. A caller that dies there leaves the drop to the next caller of its run, as one that dies
before the entry leaves the whole step. `StoresRefresh` is the entry of an approval and the first
of its two changes. A caller that loses its run after the entry goes on, as in the code: each
change is over a version, so one that comes late changes nothing.

What a refresh has got, or has found there, is stored once: by `keepAll`, under the lock of its place
and over the versions from before. The step says so (`stored`), and its runner stores none of that. For
a step that says nothing the runner takes a value that the step does not require for newer than whatever
was stored meanwhile (lines 1208 to 1210), and stores it over the version it reads after the step (line
1105). For a refresh that is what `BrokenStoresOnce` does.

The store may fail as a refresh stores what it got, with the change or without it (`unkept`). `keepAll`
ends there, and what it has not stored is for the runner (`left`). The step names the versions it knew
before the request (`over`, line 1211), and the runner puts nothing over a newer one
(`BrokenStoresOver`).

`keep` puts a token over the version from before the step, or where there is none. A caller that was
given up on between its two tokens may so bring its access token after the next one has stored a newer
refresh token, and before that one has stored its access token, which then stays out. The place has an
access token that is good and not the last one. `MeetsRefresh` has that end.

A caller looks twice before the request, and each look is a step. `renew` asks for the lease of the
run, and gets a whole one from then on (`renew` in `src/kernel/store/journal.ts`). `isMine` asks for the
mark, and reads the clock once it has the answer. That clock is what holds the two together. The mark
was made before the lease was renewed, so a caller that loses its run after `renew` comes to its request
when the mark is a lease old (`IsRenewed` in `Fails`), and sends nothing. It does not matter whether one
transaction took that long, or all of them together.

Each look stops another caller. One that was given up on may find its mark still there, and less than a
lease old: its lease began before it made the mark (`BrokenLookLease`). One that is slow and alive
(`IsSlow`) has its lease, which its process renews. But `givenAgain` takes its mark for lapsed a lease
after it was made (line 328), and an approval that gives the token again drops it (`BrokenLookMine`), or
is about to (`BrokenLookLapsed`). Where nobody is slow the look at the lease is enough by itself, as
nothing comes between it and the request then (`LookMineTaken`). `RefreshSlow` has the rules for a slow
caller. `refresh.test.ts` and `tests/kernel-bind/oauth-slow.test.ts` have one on the real routes.

By one clock no mark is gone that is less than a lease old and whose caller has its run. So no rule needs
that `isMine` asks whether the mark is there, beside its age (line 267). By the clock of another process,
which may be ahead, a mark lapses sooner. `oauth-slow.test.ts` has such a process, and fails without that
half. The clocks can differ by so much that the mark is dropped after this look, and nothing here
prevents that.

`isMine` leaves the time that a call may take (`CALL_MS`) before the mark is a lease old. A request that
leaves after that look is over before the mark lapses, also where the provider takes its time to read it.
Without that the provider may read it after an approval that was asked for once the mark had lapsed, and
the token is sent twice (`BrokenLookRoomSent`). In the model a mark is a lease old or it is not, so a
caller that comes in the last quarter of its lease sends nothing in the code, and sends here.

`Sends` has the last look and the request in one step. A caller that is held up between
those two sends a token that others may have by then. Nothing in this process can prevent
that: `LimitSendsLate` shows it, and the `Meets` configs have it too (`SendsLate`).

Bounds: two callers, two places, three tokens, three beginnings of a refresh, one end of an
access token, one approval and one fault. What differs from that:

| Config | |
| --- | --- |
| `RefreshCalm`, `FindingAccessBackEnded`, `ClosedAccessBackEnded`, `BrokenStoresOnceEnded`, `BrokenLookFresh`, `BrokenAloneToken`, `BrokenTokenAlone`, `BrokenLookNext`, `BrokenFollow` | four tokens, four beginnings, two ends, no approval and no fault |
| `RefreshStalls` | two faults |
| `RefreshDown`, `BrokenUnmark` | two faults, no approval |
| `RefreshGiven`, `BrokenGiven`, `BrokenQuiet` | one place, two ends, two approvals, no fault |
| `ClosedGivenBetween` | the one fault is a caller that is given up on. `Refresh` has the others |
| `FindingAccessBack`, `BrokenStoresOnce` | one place, no fault |
| `RefreshMarked`, `BrokenLastLook`, `LookMineTaken`, `FindingGivenBetween`, `BrokenLookLease`, `LimitSendsLate` | one place, four tokens |
| `RefreshSlow`, `BrokenLookMine`, `BrokenLookLapsed`, `BrokenLookRoomSent`, `FindingSlowSends` | one place, four tokens, and the one fault is a slow caller |
| `ClosedSlowSends` | the one fault is a slow caller |
| `RefreshSettles`, `BrokenTakeOver` | six tokens, no approval, and no bound on the beginnings |
| `BrokenUnmarkMine` | two tokens, two beginnings, two faults |
| `BrokenEndMine` | one place, two faults |
| `Chart` | one caller, one place, two beginnings |

Left out:

- a slow caller beside anything else that goes wrong, and in the `Meets` configs;
- three callers at once, scopes that are not enough (`isEnough`), and a store that fails anywhere but in `keepAll`;
- a provider that answers a refresh with the token it was sent (line 692 takes the mark back
  then, and line 702 says that nothing replaced it): in the model every refresh gets another
  one. The tests here do not notice line 692, and four `oauth-` tests in `tests/kernel-bind/`
  fail without it;
- a caller that finishes the changes of one that died (`apply` with `made` false). It puts them
  over the versions that the dead one read, so it changes nothing that the other would not have;
- a client that is refused, and the registration of one (`registerClient`, line 723: `aloneAs`
  and a second look at the client that is held);
- the limit in `latestOf` (`MOST_REPLACED`): after a thousand replacements that one place has not
  followed, its person is asked again;
- the trade of an authorization code. `exchangeCode` in `oauth-routes.ts` (line 84) sends the
  code through `sentOnce`, with a mark in the vault of the person and without a look at that mark
  before the request. Only one session has the code, and its mark is made and taken back by the
  lines that `Marks` and `Unmarks` stand for. Nobody gives a code a second time, so its mark never
  goes in any other way, and whoever finds it asks the person anew. Here the trade is one step,
  `Approves`, as in `Told.tla`. `refresh.test.ts` shows on the real routes that a code is not
  sent again after its caller died.

The group takes eight to nine minutes with two configs at a time, about half of them for the
tests. `ClosedGivenBetween` is the longest config, with a minute and a half.

### Finding 1, closed: a token is given again while a caller may still send it

The path is that of `BrokenLookLease`, which has the code without line 678. `refresh.test.ts` and
`tests/kernel-bind/oauth-slow.test.ts` go there on the real routes. `oauth-held-up.test.ts` there has
callers that either of the two looks stops.

1. A caller A marks the refresh token T as sent, and is held up for longer than its lease
   before it looks whether the mark is still its own.
2. The person is asked again and approves. The provider answers with T, as some do that keep
   one refresh token for each client and person.
3. A goes on, and asks for the lease of its run (line 678), which another caller has or which is over.
   It sends nothing. `givenAgain` has not taken the mark away yet, and the mark may be younger than a
   lease, so `isMine()` would say yes.
4. The approval goes on: the mark is older than what it asked for, so `givenAgain` drops it. T is
   stored as a good one, and it is good.

Without line 678 A sends T in step 3, and the provider replaces it. Step 4 then drops what T was
replaced with, and the next refresh sends T a second time. A provider that watches for that
withdraws every token of this approval.

`FindingGivenBetween` has the shortest way there, and holds. In `ClosedGivenBetween` `SentOnce`,
`OneIsOut`, `SpentIsKnown` and `NewerStays` hold for two places where one caller is given up on. No
config has a provider that gives a token twice with two things that go wrong and every rule.

### Finding 4, closed: the runner stores an older access token over an approved one

The path is that of `BrokenStoresOnce`, which has the code without lines 1212 to 1215 of
`src/kernel/run.ts`. `refresh.test.ts` and `tests/kernel-bind/oauth-stored-once.test.ts` go there on the
real routes. In `tests/kernel-bind/oauth-found-fresh.test.ts` the run finds a good token that another
one has got, and says the same of it (line 751). Nobody dies in it and nobody is held up for longer than a lease.

1. A run refreshes. `keepAll` stores the refresh token and the access token it got (lines 759
   to 761), and the place is free for others from line 777 on.
2. Before the runner writes how the step ended, the person comes back with an approval from
   another session. The trade is made, and both of its tokens are stored.
3. The runner of the refresh writes how the step ended. The step has said that both are stored, so
   the runner stores neither.

Without those lines the runner reads the version of the access token in step 3 (line 1105), which is
that of the approved one, and stores its own over it. The place then has the refresh token of the
approval and the access token from before it. A provider that withdraws what it gave before an approval
leaves the person with an access token that is refused until it ends by the clock, and a scope that was
approved just then is missing. With no approval, a token that ends between the two stores is put back in
the same way after another run has dropped it, and keeps out what the next refresh got
(`BrokenStoresOnceEnded`).

`FindingAccessBack` and `FindingAccessBackEnded` have the shortest ways there, and hold.
`ClosedAccessBack` has two places, a caller that dies or is given up on, and a provider that may give a
token again.

A token that `keepAll` could not store is not in `stored`, and the runner stores it. The step gives the
versions from before the request with it (`over`, line 774), so an approval that came since stays.
`FindingAccessUnkept` has the shortest way there, and `ClosedAccessUnkept` two places and a reply that is
lost as well. Both hold. Without `over` (`BrokenStoresOver`) the older access token replaces the approved
one. `oauth-stored-once.test.ts` has a store that fails before the change, and one that fails after it.

The runner may store such a token only once it has ended, while another run refreshes. What that one gets
goes over it (`isGone`, line 359), and `KeptGood` says so. Without that it would be lost, and the next run
would refresh once more (`BrokenKeepsEnded`). In `Refresh.tla` a token ends only in its place. In
`Shared.tla` it also ends in the hand of a caller that has yet to store it.

`tokenBy` does the same for the token of a tenant, and for one that was traded: see "The token of a
tenant", and `tests/kernel-bind/machine-stored-once.test.ts`.

### Finding 7, closed: a slow caller sends a token whose mark has lapsed

The path is that of `BrokenLookLapsed`, which has the code without the clock in line 270.
`refresh.test.ts` and `tests/kernel-bind/oauth-slow.test.ts` go there on the real routes. Nobody has lost
its run in it.

1. A caller A marks the refresh token T as sent, and takes longer than a lease from there to the
   request. Its process lives and renews the lease of its run.
2. The person approves, under another name of the provider or from another session. The provider
   answers with T, and that answer is on its way.
3. A looks. It has its run, and the mark is still its own, as nobody has dropped it yet. But it is more
   than a lease old, so A sends nothing.
4. The approval goes on before A has said how that ended (line 716). The mark was made more than a
   lease before the approval was asked for, so `givenAgain` takes A for gone and drops it (lines 328
   to 330). T is stored as a good one, and it is good.

Without the clock in line 270 A sends T in step 3, the provider replaces it, and the next refresh sends
it a second time. The same comes of a request that leaves before the mark is a lease old and is read after
that, so A sends nothing either where less is left than a call may take. The clock has to be read after the store has answered. Where it is read before that,
or where only one of the looks is timed, A sends T after an approval that came during the last of them.

Where A says how that ended before the approval goes on, the mark stays, as `end` does not say that
nothing was sent. The next refresh then sends nothing and the person is asked once more.

`FindingSlowSends` has the shortest way there, and holds. In `ClosedSlowSends` `SentOnce`, `OneIsOut`,
`SpentIsKnown` and `NewerStays` hold for two places where one caller is slow.

### Against the code

`refresh.test.ts` has two requests of one person meet, with a provider in the same process that
replaces every token it takes. Some ends need the second request to be stopped too, or to be over
before the first one comes, and the test has those orders as well. The end is what the store has
for each place, the mark of each token and how that ended, and which tokens the provider takes
(`RefreshMeets.tla`). Where there is one place, `not the last` says that its access token is not
the one that the provider gave last. Each of the last two configs has two files, one for the first
request that dies and one for the rest, since `--test-timeout` counts for a whole file.

| Config | The second request | Ends |
| --- | --- | --- |
| `MeetsRefresh` | begins another run, which refreshes too | 17 |
| `MeetsApproval` | comes back with an approval, and the provider gives the token there is | 25 |
| `MeetsPlaces` | refreshes in another place that has the same token | 23 |

Tests of their own have a provider that did not take the token (`Unmarks`), one that has refused it,
so that its mark stays for the other place that has it, a caller whose mark is gone, before its
request (`LooksMine`) and after it (`Unmarks`, `Ends`), and a slow one. The `refresh` tests fail
without any one of lines 663, 664, 678, 681, 746, 272 to 275, 308, 359 and 806 of `oauth-runs.ts`
(without line 806 only the test of finding 1), or without the clock in line 270, and do not end where `latestOf` follows no
replacement. `refresh-places.test.ts` fails where line 702 records no token that replaced the one it
sent. They do not notice lines 707 to 709, for which `MeetsRefresh` would need a provider that gives
an old token again: two `oauth-` tests in `tests/kernel-bind/` fail without them.

## What a person is told

`Told.tla` has one session with up to five runs that share the access token of one place, and
two callers. A caller begins a run, loads the address of any run there was, or comes back with
an approval. A token is fresh, then short (`freshIn` does not take it any more), then old
(`isExpired`). Another session of the person may get a token at any time.

| Rule | What it says | Result |
| --- | --- | --- |
| `ToldWhileValid` | Nobody is answered `success` unless a token of theirs was valid at some moment since the request came, whoever died before | Holds |
| `AskedWhereNeeded` | Nobody is answered `awaiting` who had a fresh token in their place all that time | Holds |

"Since the request came" cannot be stronger: a token may end between the last look and the
answer. A token that is staged by a run and not in its place yet counts as one of theirs.

| Action | Code (`oauth-runs.ts`) | Config without it |
| --- | --- | --- |
| `Begins`, `Loads` | `beginFor`, line 989, and `current` in `runs.ts` | |
| `Holds`, `Looks`, `Decides`, `Asks`, `Applies` | `goOn` of one run: the probe `accessToken`, which has the runner drop a token that is short or old (`goneWith` in `src/kernel/run.ts`, lines 1021 to 1037), a refresh or the trade of a code, and the end of that step. A caller that dies between the last two leaves the token to the next one | |
| `LooksLast` | `lastOf`, line 972 | none: no rule needs it. A test of its own fails without it |
| `LooksBehind` | `isBehind`, lines 973 to 976 | `BrokenLooksConnected`, `BrokenLooksExpired` |
| `Follows` | `inNewRun`, line 978, and `settled` once more, line 982 | `BrokenSettlesAgain` |

`HandsOver` is `handOver` of `runs.ts` in one step: one transaction. `Holds` finds the run
busy or takes it, `Looks` stands for all that the runner reads before it decides. A token that
comes or ends in between is seen as if it had just before, or by `LooksBehind`. The probe and
the drop are one step: the drop is over the version that was looked at, so a token that comes
in between stays, as if it had come after both. A run that is over and finds its token dropped
by another one is opened again (`ReachOpenedAgain`). `Applies` stores over the version that
was there when the token was staged. Where that one was only dropped since, the caller who
made the token stores it still, and one that finishes for a dead caller does not. A step that
`Asks` a provider and stages the answer is one action: nothing is told before it is staged.

Bounds: `Told` 4 runs, 3 requests, 2 steps of ageing; `ToldThree` 5 runs, 4 requests, 3 steps;
`ToldAges` 5 runs, 3 requests, 4 steps. One caller dies in each. Left out: three requests at
once, a host that changes its configuration, and that a refresh puts its token in the place
before it is staged too (`KeepsAccess` of `Refresh.tla`): the place then has it earlier than
here. `settled` runs once more after a device code was approved (`device-routes.ts`, line
385), which is the same steps again. The group takes
two to three minutes, most of it for `ToldThree` and `ToldAges`, with a minute and a half each.

`told.test.ts` stops a request for the address of a run after each of its steps, and there another
session gets a token, or the token ends. Every answer is one that TLC prints (`ToldMeets.tla`), and
the other way round: `MeetsAsked` (2 answers), `MeetsConnected` (3) and `MeetsEnding` (2). It fails
without either half of `isBehind`. Another test loads the address of a run that was over and asks
again, after its session has begun another one, and fails without `lastOf`.

## The polls for a device code

`Poll.tla` has one code, two callers and two requests that show it, one after the other. Time
goes in ticks. A caller looks what is known of the code, says that it polls, polls, keeps what
came of it, and tells the run. The person may approve or decline at the provider at any time,
and may cancel here.

| Rule | What it says | Result |
| --- | --- | --- |
| `OneAtATime` | One caller at a time is out with a poll | Holds, also where a caller is held up before its poll (finding 2, closed), up to the limit below (`LimitPollsLate`) |
| `NeverEarly` | No poll comes before the interval that the provider has given for the code has passed since the last one | Holds where a caller dies (finding 5, closed) or is held up before its poll. Holds where it is held up anywhere else, but for the moment after its last look (`ClosedSlowLate`, `LimitSlowLate`) |
| `NotEarly` | The same, unless a caller has died that was told of the longer interval and had not kept it | Holds as `OneAtATime` does |
| `NeverShorter` | The interval of a code never gets shorter | Holds |
| `IntervalKept` | It is kept as long as the provider has made it, with the same exception | Holds as `OneAtATime` does |
| `AsksWhileOpen` | Nobody polls for a code that has ended here | Holds as `OneAtATime` does |
| `EndingStays` | How a code ended stays until a run has taken it. Only a cancellation of the person comes over it | Holds |
| `ApprovalNotLost` | No run is told that a code has expired whose approval was heard, unless the caller that heard it died with it in hand | Holds as `OneAtATime` does |
| `ToldOnce` | One approval is told to one request | Holds |

| Action | Code (`device-routes.ts`) | Config without it |
| --- | --- | --- |
| `Looks` | `hear`, lines 253 to 282 | `BrokenNextAt` (line 278), `BrokenTakenLooked` (line 267), `BrokenSlowUnheard` (lines 284 to 287) |
| `TakesEnding` | line 272: over the version it has read | `BrokenEndingCompared` |
| `Marks` | lines 284 to 294 | `BrokenFreeLate` (line 292), `BrokenFreeLonger` (line 290), `BrokenFreeRead` (line 291), `BrokenMarkCompared`, `BrokenMarkShorter` (line 294) |
| `LooksAgain`, `Polls`, `Hears` | `poll`, line 302: the last look `isMine`, lines 295 to 298, called in line 189, and the request, line 192. Line 305 where there is no answer | `BrokenLookOut`, `BrokenLookTime` (line 297, one half each), `BrokenLookRoom` (the lease in place of `POLL_OUT_MS` there), `BrokenLookAgain` (both) |
| `Keeps` | `keepHeard`, lines 207 to 219, called in lines 311 and 318. The longer interval (`Slower`) is made in `device.ts`: line 237 for `slow_down`, and `unanswered`, lines 183 to 191, for a reply that is lost | `BrokenSlower` (line 310), `BrokenOutCompared` (line 216), `BrokenKeptFirst` (line 318) |
| `Notes`, `Tells` | the version read in line 344, then `goOnSoon` and `isTaken`, lines 347 to 353, and lines 358 to 363 | |
| `Forgets`, `Drops` | lines 354 and 355; `Drops` only over the version of `Notes` | |
| `Cancels` | `answered`, lines 407 to 419 | `BrokenCancelOut` (`out` goes, line 412) |

`hear` reads the version before the value, and changes the value only over that version: what comes
in between makes the change fail, which in the model is `knows`. `keepHeard` reads and puts in a
loop until nothing came in between, so it is one step. Where nothing is known of the code any more,
a poll that has ended it tells its run that it has expired (line 320), and one that has not tells it
nothing (line 313). `Cancels` reads and puts without a comparison. What comes between those two is
lost to the cancellation, and that is what it is for. The longer interval counts from the moment the
provider gives it (`given` in `Polls`), whoever hears of it. `Tells` is one step of a run, which
`verification/kernel/` has.

A caller that looks again and does not poll goes on as one whose reply was lost: the interval gets
longer, where the poll is still its own. `Polls` has the look and the request in one step. A caller
that is held up between those two polls beside the next one, and nothing in this process can prevent
that: `LimitPollsLate` shows it, and the `Meets` configs have it too (`SendsLate`).

A tick is a quarter of a lease, which is as long as a call may take (`CALL_MS`). A caller that is not
held up has sent its poll two ticks after it looked (`POLL_OUT_MS`), and has kept the answer before four
have passed. One that was held up polls until then and not after that (line 297). An answer comes one
tick after its poll has left at the latest (`Call`, `left`), however late that was. The provider may read the poll at any time until then
(`arrived`), and counts from there. So the next poll comes the longer interval after the last moment at
which this one may be read (`BrokenFreeRead`). The answer is there a
tick before the next caller may poll, and that tick is to keep it. Without that (`BrokenLookRoom`) a poll
leaves in the last tick of the lease, and its answer comes when the next caller polls.

Bounds: two callers, three requests to the host, two requests of the run, seven ticks, an interval of one
tick that can become three (two in the `Limit` and `Reach` configs, in `FindingSlowUnheard`, and in the
`Broken` ones of findings 2 and 5 but for `BrokenFreeLonger` and `BrokenFreeRead`), or that stays at one
(`ClosedLatePoll`, `FindingLatePoll`, `FindingLatePollEarly`, `BrokenLookRoom`), one cancellation and one
fault. Where the interval stays at one tick, the next caller polls right at the end of the lease, as it
does in the code for an interval of five seconds. With a longer one it polls later than that, and then no
answer comes too late to be kept. The bounds are room for three polls. Left out: a third caller, another
code with the same letters, which is what the comparisons of lines 354 and 355 are for (with one code, no
rule here needs them, so they have no config, and the one of line 354 is not in the model: nothing but
`Forgets` changes that value), the approval of one code that is told to another run of the person (the
same lines with another run in place of another request), that a cancellation or an expiry is told to no
other run (line 266: `device-deadline.test.ts` in `tests/kernel-bind/` fails without that, and the tests
here do not), a provider that says for how long to leave it alone (`Retry-After`, line 309: here the next
poll always comes after the interval, and `poll.test.ts` has the other case), a client that is refused,
and a store that fails. The group takes about seven minutes, with a minute and a quarter to a minute and
three quarters each for `Poll`, `ClosedLatePoll`, `ClosedSlowUnheard` and `ClosedSlowLate`.

### Finding 2, closed: a late poll loses the approval

The path is that of `BrokenLookAgain`, which has the code without the last look. `poll.test.ts` and
`tests/kernel-bind/device-held-up.test.ts` go there on the real routes.

1. A caller A says that it polls (line 294), and is held up for longer than its lease before
   the request leaves: in `serverOf`, which may ask the issuer for its metadata, or because its
   process stands still.
2. `nextAt` has passed. A caller B says that it polls, as it may.
3. A goes on, and looks again right before the request (line 189): the poll that is out is that of
   B, or half a lease has passed since A looked first (line 297). It does not poll.
4. B polls, and is given the approval.

A need not be held up for a whole lease. One that polls just before its lease is over gets its answer
after that, while B polls. So the look leaves time for the answer, and to keep it (`BrokenLookRoom`).
`tests/kernel-bind/device-room.test.ts` has a caller that is held up for less than a lease, and an answer
that takes nearly as long as it may.

Without the look A polls in step 3 and is given the tokens. `keepHeard` finds that B polls now (line
216) and drops them, and B is told `invalid_grant`. The person, who has approved, is asked to do so
once more.

`FindingLatePoll` and `FindingLatePollEarly` are the shortest ways there, and hold. `ClosedLatePoll`
has every rule but `NeverEarly` for a caller that is held up before its request, and
`ClosedSlowUnheard` has that one too. A caller that is held up later, with the approval in hand,
loses it still (`LimitHeardLate`). An approval that `keepHeard` kept while the code has no other
ending would close that too, and is not modelled.

### Finding 5, closed: nobody hears that a code is to be polled less often

The path is that of `BrokenSlowUnheard`, which has the code without lines 284 to 287. `poll.test.ts`
and `tests/kernel-bind/device-unheard.test.ts` go there on the real routes.

1. A caller A polls. The provider answers `slow_down`: from now on the interval is five seconds
   longer (RFC 8628, 3.5).
2. A dies before `keepHeard` has stored that (line 311).
3. Its lease is over, and the longer interval has passed since the provider has read its poll at the
   latest (`BrokenFreeLonger` and `BrokenFreeRead` without that, lines 290 and 291). A caller B finds that a poll is out (`out`) of which nobody has heard. It takes
   that for a reply that is lost, which makes the interval longer, and polls.
4. The next poll comes after the longer interval.

Without lines 284 to 287 B keeps the interval from before, and the poll of step 4 comes too soon.
`FindingSlowUnheard` is the shortest way there, and holds. The longer interval is a guess: a provider
that named one of more than that in its `slow_down`, or a `Retry-After`, has told nobody.

A caller that is given up on and comes back with `slow_down` in hand loses it as well: another
one polls by then, and `keepHeard` drops what it brings (line 216). That poll
comes after the longer interval all the same (`ClosedSlowLate`), as the late one left within
`POLL_OUT_MS`. Only one that is held up after its last look leaves later. The provider counts from that
poll, and the callers from when it was to leave, so the next one can come too soon (`LimitSlowLate`).

### Against the code

`poll.test.ts` has two requests for a run that shows a code meet at the real routes, as
`refresh.test.ts` does. The end is what the run was told, whether it still has the code, what
is known of the code, what the provider says of it, and whether a poll came too soon. The
model prints the same ends (`PollMeets.tla`).

| Config | What meets | Ends |
| --- | --- | --- |
| `MeetsPending` | two requests for the run, before the person has decided | 5 |
| `MeetsApproved` | the same, after the approval | 12 |
| `MeetsCancel` | a request for the run and a cancellation, after the approval | 13 |

Tests of their own have a provider that asks for more time, does not answer, or says nothing that
can be used (`Hears`, `Keeps`, the look at `nextAt`), one that asks for more time and names a
shorter interval (`Slower`), one that sends `Retry-After`, a poll that brings nothing after the run
was told (`Keeps`), a run that shows a code of which it was told before (`isTaken`), a person who
cancels while a poll is out, and one who cancels while another request takes an approval that was
kept for the one before. `poll.test.ts` fails without any one of lines 216, 267, 294, 305, 309, 310,
355 and 412, and where line 272 puts without a comparison. It does not notice line 292, whose ends
are those of other schedules too: `device-deadline.test.ts` and `device-routes.test.ts` in
`tests/kernel-bind/` fail without it. It fails without the look of line 189, and not without line 290, line 291
or one half of line 297: `device-unheard.test.ts` there fails without the first two, or without the lease
in line 292, and
`device-held-up.test.ts` without either half. `device-room.test.ts` fails where the second half allows more
than `POLL_OUT_MS`. `device-given-up.test.ts` fails where the first half asks
only whether something is known of the code.

## The token of a tenant

`Shared.tla` has the client credentials of a host: a token that the tenant has, for each
provider and configuration. Three runs at a time want it. `tokenBy` in `oauth-runs.ts` lets one
of them ask, and the others take what it got, or come later where it takes too long. The tokens
of `token-exchange-routes.ts` come through `tokenBy` too: they are those of one person, and the
lines are the same.

| Rule | What it says | Result |
| --- | --- | --- |
| `OneAsks` | One run at a time is out with a request for the token | Holds while no caller is given up on |
| `OneAsksOfThose` | The same, of the callers that have their run still | Holds |
| `AskedOnce` | The provider is asked once, and once more for each token that ended and for each time something went wrong | Holds |
| `GoodStays` | A token that is good for a while yet is not replaced | Holds |
| `KeptGood` | Once a caller has kept a token it was just given, there is a good one | Holds |
| `NoneComesBack` | A token that has gone does not come back | Holds while the store does not fail |
| `LaterWhileOut` | Only a run that finds another one asking is told to come later | Holds |

| Action | Code (`oauth-runs.ts`) | Config without it |
| --- | --- | --- |
| `Finds` | the probe `accessToken`, before the runner begins the step. The runner drops one that has ended | |
| `Locks`, `Unlocks` | `aloneAs`, line 816, which is `alone` of `runs.ts` (lines 299 to 333) | `BrokenSharedLock`, `BrokenSharedTakeOver` (`tradeLeft`), `BrokenSharedUnlockMine` (line 328 of `runs.ts`) |
| `Looks` | lines 817 to 819 | `BrokenSharedLook` |
| `Asks`, `Hears` | `ask()`, line 823 | |
| `Keeps` | line 833, inside `aloneAs` and over the version of line 817 | `BrokenSharedKeptFirst`, `BrokenSharedKeepKnown`, `BrokenSharedKeepsEnded` (`isGone`, line 359) |
| `Ends`, `Stores` | the runner writes how the step ended, and stores the token where the step has not: `stored` and `over`, line 840 | `BrokenSharedStoredOnce`, `BrokenSharedStoresOver` |

`Looks` reads the version and then the value: a token that comes in between makes `Keeps` fail,
and is newer. A caller that is slow may come to `Ends` when its token has ended and another run has
stored the next one. So the runner stores nothing that `Keeps` has stored: an older token would replace
that one (`BrokenSharedStoresOver`), or come back after it was dropped
(`BrokenSharedStoredOnce`). Where the store has failed in `Keeps`, with the change or without it, the
runner stores the token over the version from before the request. It may have ended by then, and the
runner does not know that. So `Keeps` puts a new token over one that has ended, or the next caller would
find it there and leave it (`BrokenSharedKeepsEnded`). `machine-stored-once.test.ts` and
`machine-found-fresh.test.ts` in `tests/kernel-bind/` go there on the real routes. A caller that is held up between `Locks` and `Asks` asks beside the next one
(`LimitAsksLate`): that is one request too many, and both tokens are good.

Bounds: `Shared` 6 runs, 3 ends of a token and 3 faults, `SharedStalls` 6, 2 and 2, each with
three callers. The other configs have 4, 1 and 1. Left out: two callers of one run, which
`verification/kernel-routes/` has for `alone`, a token with less than was asked for
(`isEnough`, which is not kept), and a client that is refused. The group takes about three minutes.

`shared.test.ts` has two sessions of one tenant begin a run at the real routes, as `refresh.test.ts`
does. The end is how often the provider was asked, what each session was told, and which token the
tenant has. TLC prints the same 10 ends (`SharedMeets.tla`, `MeetsShared`). Another test has a late
caller whose token must not replace the one there is, and one has a late caller that must not end
the trade of the next one. They fail without the look of line 818, where line 357 puts without a
comparison, and where line 328 of `runs.ts` ends any trade.

## What a person has entered

`Entered.tla` has one run that asks for a secret (an API key, or a name and a password), checks it with
the provider, and is over. The secret is in the vault under its own name, and before that in what a
caller stages to say how a step ended. Where the provider takes it, it becomes the `credential` of the
person, in a vault of theirs, which is what they came for. But `abandon` hands the runner no vault but
that of the run, and that one takes no `credential` (lines 215 to 219 of `credential-routes.ts`): it
would be there for nobody (`kept`). Two callers bring an answer, ask for the run, begin another one
where the host does not allow this one any more, or deliver a wake-up.

| Rule | What it says | Result |
| --- | --- | --- |
| `NothingLeft` | Where no caller is at the run and no wake-up is left, nothing in the vault has the secret | Holds where one caller dies or is given up on, wherever that is, and where two die. Findings 3 and 6, which are closed, broke it |
| `NothingLeftAtTheEnd`, `NothingLeftWhereOver`, `NothingLeftWhereAsked` | The same, only where nobody may go on with the run or it is over, only where it is over, and only where it may go on and is not over | Hold. The first two break without the repair of finding 3, the last two without that of finding 6 |
| `OverIsClean` | A run whose record says that it is over has no secret under its own name | Holds |

`NothingLeft` says more than was asked for: while the run waits for its person, no secret is
left there either. "No wake-up is left" is what "once a lease is over" means for a caller that
died: until then its wake-up is there.

| Action | Code | Config without it |
| --- | --- | --- |
| `Answers`, `AsksFor`, `BeginsAnother` | the routes, and `ready` in `credential-routes.ts`, line 386 | |
| `Delivers`, `DeliversLater` | `wake` in `runs.ts`, lines 779 to 804 | |
| `Arms` | `held.answering`, line 1111 of `src/kernel/run.ts` | `BrokenEnteredAnswerWake` |
| `Enlists`, `Puts` | lines 1112 and 1119 of `src/kernel/run.ts`, and `stage` in `src/kernel/store/vault.ts`: the lease and the change are one transaction | `BrokenEnteredFence`, `BrokenEnteredFenceOver` (the lease) |
| `Ends`, `Sweeps`, `Applies`, `Unstages` | lines 1122 to 1154 of `src/kernel/run.ts`. `Applies` stores the `credential` in the vault that its caller has: that of `vaultOf`, or in `abandon` one that refuses it, line 218 of `credential-routes.ts` | `BrokenEnteredKeepsKey`, `BrokenEnteredKeepsAsks` (line 218) |
| `Seeks` | line 1481 of `src/kernel/run.ts`, and the probe `credential`: a caller that finds none in its vault asks the person anew. The probe of `abandon` always fails, and so does the run then | |
| `Writes` | an entry of the journal, with `wakeForWork` in the same transaction | `BrokenEnteredWorkWake` |
| `DropsEntered`, `SaysOver` | `ended`, lines 162 to 165 of `credential-routes.ts` | `BrokenEnteredEndedDrops` |
| `WakesAgain`, `Drops` | `abandon`, lines 229 to 235 of `credential-routes.ts` | `BrokenEnteredAgain` (line 229), `BrokenEnteredDrops` (`credential` in line 235, together with line 218). Line 233: `EnteredAgainTaken`, and `entered` in line 235: `EnteredDropsTaken`. Those two hold |

`Enlists` reads and changes a list over its version until nothing came in between. `ended` finds the
secret there only where the runner has not dropped it with the outcome of the check, so its config
breaks only where a check ends in another way. What `sweep` drops (`Sweeps`) can be seen only after a
caller was given up on, so it has no config of its own. A test has two callers stage an answer to one
request, and fails without it.

Without line 218 `Applies` stores a `credential` in the vault of the run once at most: the change is
over the version of nothing that the vault of the person had, and a name that was dropped has another
one. `Seeks` is one entry of the journal. In the code the runner of `abandon` asks its probe five times
before the run has failed, and each entry it makes for that leaves the run to be woken.

Nothing here needs that line 235 drops the `credential`, as none comes there (line 218). It is for what
an earlier version of this code has left. `BrokenEnteredDrops` takes out both.

Nothing here needs that line 235 drops `entered` (`EnteredDropsTaken`): where `abandon` brings the
run to its end `ended` drops it, and where it loses the run a wake-up is left.

Nothing here needs line 233, which has the run woken again where whoever gives it up has lost it. A
delivery is claimed for half a lease (`deliverContinuations` in `src/server/commands.ts`, lines 1358 to
1362) and before the run is. So a delivery that loses the run has lost its claim too: its entry stays,
and comes again. Where the run was given up by a request, the entry is there that whoever was at work
before has left. `EnteredAgainTaken` takes the line out and has a caller that dies and one that is given
up on. It says so only for wake-ups that come through `deliverContinuations`.

`Ends` keeps what the caller has staged where the entry that ended the step names it (`needed`,
lines 1138 to 1143 of `src/kernel/run.ts`), and else drops it once the journal has moved on.

A person whose answer finds the run in use tries again for five seconds. In the model that is
one more request, for which `MaxStarts` has to leave room, or none. `EnteredMeets.tla` has it
as a second try of the same request.

Bounds: two callers, four requests or deliveries, two answers, one answer to come later, one death.
What differs from that:

| Config | |
| --- | --- |
| `ClosedStagedLate` | a caller that dies or is given up on |
| `ClosedStagedLateOver`, `FindingStagedLateOver`, `BrokenEnteredFenceOver` | three requests, one caller that is given up on besides one that dies, and a host that does not allow the run again |
| `EnteredAgainTaken` | one caller that dies and one that is given up on, one answer, and a host that does not allow the run again |
| `FindingStagedLate`, `BrokenEnteredFence` | one answer, one caller that is given up on, and a host that does not allow the run again |
| `ClosedKeyKept` | three callers, of which two die, and one answer |
| `FindingKeyKept`, `BrokenEnteredKeepsKey` | three requests, one answer, two deaths, and a host that does not allow the run again |
| `FindingKeyKeptAsks`, `BrokenEnteredKeepsAsks` | three callers, of which two die, three requests and one answer |

Left out: a third caller, but for finding 6, an answer of the person that is no secret (it closes the
request and brings nothing), a store that fails, a person who had a `credential` in this place before,
and a vault that has no `stage` (`storeVault` has it; `verification/kernel/` has one that has none). The
group takes two and a half minutes, with a minute and a quarter for `ClosedKeyKept`.

### Finding 3, closed: a secret is staged by a caller that was given up on

The path is that of `BrokenEnteredFence`, which has the code without the lease in `stage`.
`entered.test.ts` and `tests/kernel-bind/credential-staged-late.test.ts` go there on the real routes.
In `tests/kernel-bind/routes-staged-late.test.ts` the person comes back from an OAuth provider and from
GitHub, whose answers are staged in the same way.

1. A caller A has the answer of the person. It is on the list of those who stage one
   (line 1100), and is held up there for longer than its lease.
2. The wake-up for that answer comes. It finds a run that waits for its person and nothing
   that is staged, and it is done.
3. The configuration of the host changes, or the host does not allow the run any more.
4. A goes on. `vault.stage` (line 1107) asks for the lease of the run in the transaction of the change.
   Another caller has it or it is over, so nothing is staged, and A finds that it has lost the run.

Without the lease A stages the answer in step 4, with the secret in it, and dies there, or leaves what
it staged for whoever has the run now (`needed`, line 1126). No wake-up is left, and nobody may go on
with the run. The secret stays until the same session asks for this connection again. Where another
caller has taken an answer and ended the run in step 2, it stays for good: a run that is over is neither
woken nor given up (`BrokenEnteredFenceOver`).

`FindingStagedLate` and `FindingStagedLateOver` have the shortest ways there, and hold. `NothingLeft`
holds where one caller dies or is given up on (`ClosedStagedLate`), and where one dies and another one
is given up on (`ClosedStagedLateOver`).

### Finding 6, closed: a key that the provider took stays in the vault of a run that was given up

The path is that of `BrokenEnteredKeepsKey`, which has the code without line 218 of
`credential-routes.ts`. `entered.test.ts` and `tests/kernel-bind/credential-given-up.test.ts` go there
on the real routes. Two callers die in it, and nobody is held up.

1. The provider takes what the person has entered. A caller A stages that, with the `credential` in
   it, and dies before it has stored it for the person.
2. The configuration of the host changes, or the host does not allow the run any more. The person
   begins another run, or the wake-up comes, and a caller B gives the run up (`abandon`).
3. The runner of B finds what is staged. The vault it was handed is that of the run, and it takes no
   `credential` (line 218). What was entered goes, and then the stage.
4. The run fails, as B may ask nobody whether the key is good, and the journal says that it is over.
5. B dies before line 235. Nothing is left of the key.

Without line 218 the `credential` is in the vault of the run from step 3 on, and only line 235 drops it.
A run that is over is not woken, so the key stays until the same session begins a run for this
connection again, under another configuration. Where B dies before step 4 and the host allows the run again by then, the wake-up has
the run go on for its person. It asks them anew, and the key stays in the vault while it waits and after
they answer (`BrokenEnteredKeepsAsks`). To drop it in `ended` too (line 163) would not be enough for
that: no run ends there before the person is asked again.

`FindingKeyKept` and `FindingKeyKeptAsks` have the shortest ways there, and hold. `NothingLeft` holds
where two callers die and a third one comes (`ClosedKeyKept`).

### Against the code

`entered.test.ts` has a person enter a key at the real routes, where the provider takes it or does
not allow it, so the run is over then. A name and a password have the same routes. A second request
meets that one, as in `refresh.test.ts`. The end is whether the secret is there under its own name,
whether it is in the vault of the run as `credential` (`kept`), whether it is staged, whether the
run is over, and whether a wake-up is left. TLC prints the same ends (`EnteredMeets.tla`).

| Config | The provider | The second request | Ends |
| --- | --- | --- | --- |
| `MeetsEntered` | does not allow it | asks for the run | 10 |
| `MeetsAbandoned` | does not allow it | begins another run, under another configuration | 12 |
| `MeetsTaken` | takes it | asks for the run | 10 |
| `MeetsTakenAbandoned` | takes it | begins another run, under another configuration | 12 |

The first two fail without line 163 of `credential-routes.ts`, the second and the fourth without line
229. Two tests go on until every wake-up has come. One has the path of `BrokenEnteredAgain`: a run is
given up while its caller is alive, and that caller dies later. It fails without line 229. In the other
a caller dies with the answer staged, and the delivery of the last wake-up gives the run up, is held up
after each of its steps, and loses the run there. It passes without line 233 too, as the model says.

## The chart

`chart.mmd` is one refresh token as one run meets it, from `Chart.cfg` and `view.mjs`
through `/statechart`. It leaves out other callers and other places.
