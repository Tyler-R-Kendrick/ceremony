# GitHub App hand-off: formal check

A TLA+ model of "Connect GitHub" (create the app, install it, get a token) in
the production path, checked with TLC 1.7.4. The model is
`GitHubHandoff.tla`. `github.ts` below always means
`src/server/recipes/github.ts`.

**Property.** During one "Connect GitHub" run, in whatever order returns from
GitHub, expiries, recovery, restart and cancel arrive: the one-time manifest
code of a hand-off is sent to GitHub at most once, nothing is recorded after
the hand-off is cancelled, only an installation that GitHub confirmed is
recorded and given a token, and the person is never left where Cancel is the
only thing that still works.

**Harm if it breaks.** A person ends up with a GitHub App that Ceremony lost
or created twice, a cancelled connection that still stores an app or a token,
a token for an installation nobody checked, or a connection that can neither
finish nor be repaired.

**Result at the sync commit.** All four parts hold. The code had four kinds
of dead end, listed under [Findings](#findings); each was replayed against
the real code and each is fixed. `GitHubHandoff.cfg` checks `NoDeadEnd`
itself.

## Run it

```sh
verification/github-handoff/check.sh
```

From the repo root, about 20 seconds, Java 11 or later. It runs every
configuration below through `verification/tlc.sh` (TLC 1.7.4, checksum
pinned) and compares each result with the result recorded here. Exit 0 means
every result is as recorded.

One configuration alone: `verification/tlc.sh github-handoff GitHubHandoff
DeadEndGitHubSilent` (the last word is the `.cfg` name; leave it out for
`GitHubHandoff.cfg`).

| Configuration | What it checks | Recorded result |
| --- | --- | --- |
| `GitHubHandoff.cfg` | The code as written; two returns, GitHub may fail anywhere, processes may die, wrong account possible. Rules: `TypeOK`, `ConvertedAtMostOnce`, `CancelledStaysCancelled`, `InstallationCheckedBeforeToken`, `RefusedReturnLeavesRun`, `AppReadyNeverStranded`, `ExpiredHandoffNeverStranded`, `LaterStepsNeverStranded`, `WrongAccountNeverStranded`, `NoDeadEnd`, `RestartWithoutWaiting`, `TimersNeverRescue`, `NothingStoredAfterCancel`, `ExpiryWrittenByTheStep` | No error. 170,218 states, depth 48, 8 s |
| `NoDeadEndOneAtATime.cfg` | The code as written with none of the findings' triggers: one request at a time, GitHub fails only while a return is handled, right account, no process dies. Rule: `NoDeadEnd` | No error. 287 states, depth 30 |
| `DeadEndGitHubSilent.cfg` | The code as written; `AppReadyNeverStranded` | No error: `prepare-app` is replay `read-only`, so an `uncertain` app step runs again |
| `DeadEndReplayedReturn.cfg` | The code as written; `AppReadyNeverStranded`, `RefusedReturnLeavesRun` | No error: the replayed return is refused and the route does not advance the run (`github-runtime.ts:1474`); the first return alone moves it on. Should the app step become `uncertain` another way, `prepare-app` is replay `read-only` and runs again |
| `DeadEndExpiry.cfg` | The code as written; `ExpiredHandoffNeverStranded`, `ExpiryWrittenByTheStep` | No error: the step that finds the hand-off expired writes phase `uncertain` (or a new hour) even when the page was served after it read the record, and "Start a new registration" is offered |
| `DeadEndLaterStep.cfg` | The code as written; `LaterStepsNeverStranded` | No error: `authorize-installation` and `verify-access` are replay `read-only`, so an `uncertain` step runs again |
| `DeadEndWrongAccount.cfg` | The code as written; `WrongAccountNeverStranded` | No error: an app stored under another account fails the owner check, and "Start a new registration" replaces it, recording the orphaned app (`github.ts:822-878`) |
| `RestartAtOnce.cfg` | The code as written, widest surroundings; `RestartWithoutWaiting` | No error: a failed return ends its claim (`github.ts:769`) |
| `CancelStoresNothing.cfg` | The code as written, widest surroundings; `NothingStoredAfterCancel` | No error: every write of an app or an artifact reads the run's record in its transaction (`github.ts:203-214`) |
| `BrokenAdmit.cfg` | `github.ts:712-716` without the revision; `ConvertedAtMostOnce` | Violated, as it must be |
| `BrokenFence.cfg` | `github.ts:745` removed; `CancelledStaysCancelled` | Violated, as it must be |
| `BrokenSave.cfg` | `github.ts:316-318` removed, with the run check at `319`; `CancelledStaysCancelled` | Violated, as it must be |
| `BrokenInstallCheck.cfg` | `github.ts:783` removed; `InstallationCheckedBeforeToken` | Violated, as it must be |
| `BrokenReplay.cfg` | `github.ts:377` removed; `LaterStepsNeverStranded` | Violated, as it must be |
| `BrokenRefusal.cfg` | `github-runtime.ts:1474` removed; `RefusedReturnLeavesRun` | Violated, as it must be |
| `BrokenExpiryRetry.cfg` | `github.ts:457-463` removed; `ExpiryWrittenByTheStep` | Violated, as it must be |
| `BrokenRestart.cfg` | `github.ts:822-828` reduced to phase `uncertain` and no app; `WrongAccountNeverStranded` | Violated, as it must be |
| `BrokenRelease.cfg` | `github.ts:769` removed; `RestartWithoutWaiting` | Violated, as it must be |
| `BrokenRunCheck.cfg` | `github.ts:203-214` removed; `NothingStoredAfterCancel` | Violated, as it must be |
| `Chart.cfg` | For the chart only: one return, one request at a time | No error |

## The rules

| Rule | In plain words |
| --- | --- |
| `ConvertedAtMostOnce` | For one nonce, `POST /app-manifests/{code}/conversions` is sent at most once. |
| `CancelledStaysCancelled` | After `cancel()` (`github.ts:927-971`) has committed, the run's record stays `cancelled`, a cancelled setup record keeps its phase and app, and no app, installation or connection artifact is written. |
| `InstallationCheckedBeforeToken` | The installation artifact, and so the installation a token is minted for, is one that `checkInstallation` (`github.ts:972-1004`) accepted. |
| `RefusedReturnLeavesRun` | A return that `callback()` refuses (`GitHubCallbackRefused`: wrong or consumed state, admission lost to another return, hand-off already past its installation return) does not make the engine run a step. The route answers 409 and the run stays as it was. |
| `ExpiryWrittenByTheStep` | When `prepare()` finds the registration hand-off's hour over (`github.ts:438-456`), the step that found it moves the hand-off on, even when the record moved since `prepare()` read it: step `prepare-app` never settles `uncertain` with the hand-off still an expired `registration`. An action property. |
| `NoDeadEnd` | While the run is active and not connected, some request, return or step other than Cancel can still change something. The four `...NeverStranded` rules are its parts for the four findings. |
| `RestartWithoutWaiting` | Once a return that wrote `uncertain` has ended, it leaves no claim on the setup key: "Start a new registration" goes through at once, not after the 60-second claim lapses. |
| `NothingStoredAfterCancel` | Once the run's cancel (`commands.ts`, the first of the two cancel transactions) has committed, no app is written into the setup record and no app, installation or connection artifact is written. An action property. |
| `TimersNeverRescue` | Once in a dead end, no timer running out makes anything possible again. It justifies that `NoDeadEnd` counts only one timer as a way forward: the 60-second claim of a return whose process died, which must lapse before "Start a new registration" goes through (`github.ts:849-853`). |

`NoDeadEnd` asks that some step is possible, not that "connected" can still
be reached. A loop of steps that never ends would not be caught.

## Findings

All four are fixed. The paths below are those of the code before each fix.
All four were dead ends: step state and hand-off phase no longer fit, the
engine never runs an `uncertain` step again (`commands.ts:799-805`), and the
recovery page is the only way out of `uncertain`, for step `prepare-app` only
(`github-runtime.ts:1220-1233`). Each list is TLC's shortest path, in the
code's words.

### 1. The app exists and is stored, but the run is stranded

State: hand-off phase `app-ready`, step `prepare-app` in state `uncertain`.
`recover()` accepts only the phases `uncertain` and `converting`
(`github.ts:806-807`), `restartRegistration()` only `uncertain`
(`github.ts:772`), `advance` refuses the step, and the hand-off page and the
return URL refuse the phase (`github.ts:588`, `638`).

One unanswered GitHub call, nothing else (`DeadEndGitHubSilent.cfg`, 10
steps):

1. The engine runs `prepare-app`; `prepare()` creates the hand-off in phase
   `registration` (`github.ts:430-474`).
2. The person opens the hand-off page; `human()` sets `handoffIssued` and
   posts the manifest to GitHub (`github.ts:546-581`).
3. The person creates the app; GitHub sends them back with a code.
4. `callback()` claims the fence and writes `converting`, nonce `consumed`
   (`github.ts:654-666`), converts the code and stores the app (`668-685`),
   verifies it and writes `app-ready` (`686-696`).
5. The route advances the run (`github-runtime.ts:1489`). `prepare()` finds
   the stored app and calls `verifyApp` (`github.ts:394`). GitHub does not
   answer within 15 seconds; `prepare()` throws.
6. The engine records the exception as step state `uncertain`
   (`commands.ts:891-894`).

No failure at all, only a second request while the first is converting
(`DeadEndReplayedReturn.cfg`, 10 steps):

1. to 3. as above.
4. `callback()` writes `converting` (`github.ts:654-666`) and waits for
   GitHub.
5. The engine runs `prepare-app` meanwhile. One way: the same return arrives
   again, is refused (`github.ts:638`), and the route then advances the run
   (`github-runtime.ts:1470-1471`). `prepare()` sees `converting` and returns
   `uncertain` (`github.ts:423-429`). The route no longer does this: a
   refused return ends in `GitHubCallbackRefused` and the route does not
   advance the run (`github-runtime.ts:1471-1475`; rule
   `RefusedReturnLeavesRun`). The connection page or the assistant can still
   run the step meanwhile, which the model keeps.
6. The first `callback()` stores the app and writes `app-ready`
   (`github.ts:668-696`). Its own `advance` is refused.

The process dying between the two transactions of a recovery
(`github.ts:832-839`, then `github-runtime.ts:1339-1419`) ends in the same
state.

### 2. The hand-off expired and nothing may move it on

State: phase `registration`, expired, `handoffIssued`, step `prepare-app` in
state `uncertain`. Only `prepare()` moves an expired registration on
(`github.ts:403-422`), and the engine no longer runs it.

`DeadEndExpiry.cfg`, 7 steps:

1. `prepare()` creates the hand-off.
2. The engine runs `prepare-app` again; `prepare()` reads the record:
   `registration`, page not yet shown (`github.ts:382-387`).
3. The person opens the hand-off page; `human()` writes `handoffIssued`
   (`github.ts:546-565`). The record's revision moves on.
4. The hour passes.
5. `prepare()` finds the hand-off expired (`github.ts:403-405`) and writes
   with the revision it read in step 2 (`github.ts:419`):
   `PersistenceConflict`. Only the creation transaction retries
   (`github.ts:469-473`), so the exception leaves `prepare()` and the step
   becomes `uncertain`.

TLC's path keeps `prepare()` in flight across the end of the hour. The
likelier order of the same race, and the one replayed: `human()` passes its
own expiry check just before the hour ends (`github.ts:533`) and calls
GitHub; the hour ends; `prepare()` reads; `human()` writes `handoffIssued`;
`prepare()` writes and conflicts.

Fixed: `prepare()` catches `PersistenceConflict` on its expiry write and
starts again from its reads, at most twice (`github.ts:457-463`),
as the creation transaction does. Reading again it finds
`handoffIssued` and writes phase `uncertain`, nonce `consumed`, so "Start a
new registration" is offered. `DeadEndExpiry.cfg` checks
`ExpiryWrittenByTheStep` with `ExpiredHandoffNeverStranded`, and
`BrokenExpiryRetry.cfg` shows the rule failing without the retry. The test
"a hand-off that expires while its page is served is moved on by the step
that finds it" in `tests/github-children.test.ts` replays the order above.

### 3. One unanswered GitHub call strands the install step or the token step

State: step `authorize-installation` or `verify-access` in state `uncertain`.
There is no recovery page for these steps.

`DeadEndLaterStep.cfg`, 12 steps: steps 1 to 4 of finding 1, then
`prepare-app` completes, the engine runs `authorize-installation`,
`install()` calls `verifyApp` (`github.ts:483`), GitHub does not answer, and
the step becomes `uncertain`. Any GitHub call in `verifyAccess()`
(`github.ts:933-967`) does the same to `verify-access`.

### 4. An app created under another GitHub account cannot be replaced

State: phase `uncertain` (or `converting`) with the wrong app stored, step
`prepare-app` in state `uncertain`. For a user account the hand-off goes to
`https://github.com/settings/apps/new` (`github.ts:568`), which creates the
app under whichever account the browser is signed in to.

`DeadEndWrongAccount.cfg`, 10 steps: steps 1 to 3 of finding 1 with the
other account, then `callback()` converts the code and stores the app
(`github.ts:668-685`); `verifyApp` rejects its owner (`github.ts:257-264`);
the catch block writes `uncertain` and keeps the app (`697-712`); the route
advances, `prepare()` verifies the stored app again (`392-394`) and throws.
`restartRegistration()` refuses because an app is stored (`github.ts:773`),
the page does not offer it (`github.ts:754`), and `recover()` takes only an
app that passes `verifyApp`. The model assumes the person has no other app
to enter.

Fixed: the hand-off page names the account the app must be created under,
for a user as for an organization (`github.ts:610-616`,
`github-runtime.ts:1527`). `restartRegistration()` accepts the phase
`uncertain` or `converting` with no app or with an app whose owner is not the
chosen account, which `verifyApp` rejects every time (`restartable`,
`github.ts:822-828`). It drops that app and keeps its id, slug and owner,
never its private key, in the setup record's `orphaned` list
(`github.ts:855-873`), and the recovery page offers it
(`github.ts:810-815`). The restart's own claim (`github.ts:849-853`) fails
while a return still holds a live claim, so a `converting` left by a return
whose process died is replaced once its claim lapses. In the model this is
`RestartPhase` and `RestartApp` (constant `RestartReplacesForeignApp`);
`BrokenRestart.cfg` shows `WrongAccountNeverStranded` failing without it. The
test "an app created under another GitHub account is replaced by a new
registration" in `tests/github-children.test.ts` drives this through the
runtime's routes.

### What Cancel does afterwards

Replayed for findings 1 and 2: after Cancel, `cancel()` leaves the setup
record `cancelled` and not `restartable` (`github.ts:942-958`), the next
run's `prepare()` throws "GitHub setup requires reconciliation"
(`github.ts:480-484`), and that run is `uncertain` at once with a recovery
page that fails. Finding 4 takes the same path (not replayed). After finding
3 the next run completed the app step from the saved artifact. The refusal
itself is intended (`tests/github-children.test.ts:509-524`); together with
a dead end it blocks the account until the configuration changes.

### Replays

Each finding was replayed once through `createGitHubRuntime` with an
in-memory store and a fake GitHub: findings 1 (both routes), 2, 3 and 4 end
in the states above, and every exit named above is refused. The replays are
not in the repo.

### Two notes, now rules

- For up to 60 seconds after a failed return, "Start a new registration" was
  refused: the return never released its claim and the restart claims the
  same key. Fixed: the catch block of `callback()` ends the return's claim in
  the transaction that writes `uncertain` (`github.ts:769`). Rule
  `RestartWithoutWaiting`, `RestartAtOnce.cfg`; `BrokenRelease.cfg` shows it
  failing without the release (constant `ReturnReleasesClaim`). Test "Start a
  new registration goes through as soon as a return fails".
- Between the run's cancel (`commands.ts:443-473`) and the hand-off's cancel
  (`github.ts:927-971`) a request that already passed `authorize` could still
  store an app or an artifact. Fixed: every write of an app or an artifact
  reads the run's record in its own transaction and refuses a cancelled run
  (`assertRunActive`, `github.ts:203-214`; called at `319`, `734`, `786`,
  `916`). On PostgreSQL the read locks the run's record, so a cancel that
  commits later waits for the write. Rule `NothingStoredAfterCancel`,
  `CancelStoresNothing.cfg`; `BrokenRunCheck.cfg` shows it failing without
  the check (constant `StoreChecksRun`). The model has one constant for the
  four call sites; each call site has its own test, which holds one GitHub
  call open while the run's cancel commits: `734` in "nothing is stored once
  the run's cancel has committed" (`tests/github-children.test.ts`); `319`
  in "a verified app is not saved ..." and "a verified connection is not
  saved ...", `786` in "an installation return stores nothing ...", and
  `916` in "a recovered app is not stored ..." (all four in
  `tests/github-run-cancel.test.ts`).

## Broken variants

Each removes one check through a constant and must fail. Paths are TLC's
shortest, and the starting state is not counted as a step.

| Configuration | Constant = FALSE | Code | What TLC finds |
| --- | --- | --- | --- |
| `BrokenAdmit.cfg` | `AdmitComparesRevision` | `github.ts:712-716` | Two deliveries of one return both pass `read()`. The first claims the fence, writes `converting` and converts the code. Its 60-second claim lapses. The second claims the fence, its put is no longer compared with the revision it read, and it converts the code again. 11 steps |
| `BrokenFence.cfg` | `AppReadyAssertsFence` | `github.ts:745` | A return has stored the app. The person cancels; `cancel()` marks both records `cancelled` and ends the fence. The return's last transaction writes `app-ready` over `cancelled`. 10 steps |
| `BrokenSave.cfg` | `SaveChecksCancelled`, and `StoreChecksRun`, which refuses the same writes since the hand-off is cancelled only after the run | `github.ts:316-318`, `319` | `prepare()` has read the stored app. The person cancels and `cancel()` commits. `saveArtifact` writes the app artifact afterwards. 11 steps |
| `BrokenInstallCheck.cfg` | `ReturnChecksInstallation` | `github.ts:783` | A return carries an installation id GitHub would reject; it is recorded as `installed` with an installation artifact. 13 steps |
| `BrokenReplay.cfg` | `RerunUncertain = {}` | `github.ts:377` | The app is created, confirmed and stored, and the app step completes. The engine runs `authorize-installation`; GitHub does not answer `verifyApp`, the step is `uncertain`, and the engine never runs it again. 12 steps |
| `BrokenRefusal.cfg` | `RefusalLeavesRun` | `github-runtime.ts:1474` | The engine prepares the hand-off. A return whose state is not the current nonce arrives and is refused; the route advances the run and the engine starts the app step. 3 steps |
| `BrokenRestart.cfg` | `RestartReplacesForeignApp` | `github.ts:822-828` | You create the app under another account; the return stores it, `verifyApp` rejects its owner and the catch block writes `uncertain`; the app step runs again and fails again; "Start a new registration" refuses because an app is stored. 10 steps |
| `BrokenRelease.cfg` | `ReturnReleasesClaim` | `github.ts:769` | A return is admitted and GitHub does not answer the conversion; the catch block writes `uncertain` and the return ends with its claim still live. 7 steps |
| `BrokenRunCheck.cfg` | `StoreChecksRun` | `github.ts:203-214` | A return is admitted; you cancel and the run's cancel commits; the conversion answers and the app is stored in the setup record before the hand-off's cancel. 8 steps |
| `BrokenExpiryRetry.cfg` | `ExpiryRetriesOnConflict` | `github.ts:457-463` | The engine prepares the hand-off and runs the app step again; `prepare()` reads `registration`, page not shown. The person opens the page and `human()` writes `handoffIssued`. The hour ends. `prepare()` writes with the revision it read, gets `PersistenceConflict`, and the step settles `uncertain` with the hand-off still an expired `registration`. 7 steps |

In the `BrokenFence` and `BrokenSave` paths the cancel must land between an
`authorize` call (`github.ts:743`, and `313` for `BrokenSave`) and the transaction after it. The
model allows that; see Assumptions.

## Model and code

One action is one store transaction, or one GitHub call together with the
transaction that follows it. Whatever an awaited call separates in the code
is a separate action.

An action that ends a step of the engine joins more. The transaction that
settles the step (`Settle`, `commands.ts:1083-1135`) goes with what the handler
wrote before it, and in `AppConfirmed` and `TokenStored` so does the engine's
`verify`, which calls GitHub between the two. So the model has no state in which
an artifact is saved and its step not settled yet, and nothing that another
request does in between. `AppCheckUnanswered` has the ending where the app
artifact is saved and `verify` then gets no answer. For the connection artifact
that ending is not modelled.

| Action | Code |
| --- | --- |
| `StepStarts` | `commands.ts:757-1015` (step state check `927-937`, run lease `964-968`); for `prepare-app` also the reads at `github.ts:415-427` |
| `HandoffPrepared` | `github.ts:473-517` |
| `AppConfirmed` | `github.ts:428-437`, `312-324`, engine verify `379-408`; step state written at `commands.ts:1083-1135` |
| `AppCheckUnanswered` | `github.ts:429` or `387` throws (`238-268`, `276-293`); `commands.ts:1055-1058` |
| `HandoffLapsed` | `github.ts:438-465`, with the retry on `PersistenceConflict` at `457-463` (`ExpiryRetriesOnConflict`, the field `eng.tries` counts `admissionAttempt`) |
| `StepStillWaiting`, `StepMarkedUnclear` | `github.ts:466-472` |
| `AppStepRefused` | `github.ts:425-426`, `476-477`, `316-319` |
| `InstallHandoffPrepared` | `github.ts:519-572` |
| `InstallConfirmed` | `github.ts:527-532`, engine verify `388-393` |
| `InstallStepRefused` | `github.ts:526`, `540-541` |
| `TokenStored` | `github.ts:1005-1061` |
| `AccessStepRefused` | `github.ts:1017-1053`, `316-319` |
| `PageOpens` | `github-runtime.ts:970-1053`, `1499`; `github.ts:574-588` |
| `PageRenders` | `github.ts:589-629`; `github-runtime.ts:1525-1536` |
| `PageFails` | `github.ts:590-602`; `github-runtime.ts:1499-1515` |
| `ReturnArrives` | `github-runtime.ts:1468-1470`; `github.ts:680-691` |
| `ReturnAdmitted`, `ReturnRefused` | `github.ts:693-721` (a lost admission throws `GitHubCallbackRefused`, `719-721`) |
| `RefusalAnswered` | `github-runtime.ts:1471-1475`: no `advance` after `GitHubCallbackRefused`; with `RefusalLeavesRun = FALSE`, `advance` (`github-runtime.ts:1538-1552`) |
| `DuplicateReturnRefused` | `github.ts:680-689` and `775-776` throw `GitHubCallbackRefused`; then `RefusalAnswered`. In `Next` only, not in `Acts` |
| `ConversionSaved` | `github.ts:722-741`; with the run cancelled the run check (`734`) throws and the catch block (`753-771`) runs |
| `ConversionDropped` | `github.ts:733`, `753-759` |
| `ConversionFails` | `github.ts:722-730`, `753-771` |
| `CatchWrites` | `github.ts:753-771`: `uncertain` under the fence, and the return's claim ended (`769`) |
| `AppVerified` | `github.ts:742-752` |
| `AppVerifyFails` | `github.ts:742`, `753-771` |
| `InstallReturnArrives` | `github-runtime.ts:889-902`; `github.ts:73-102`, `680-691`, `775-782` |
| `InstallReturnRecorded` | `github.ts:785-808`, run check `786` |
| `InstallReturnRefused` | `github.ts:783` (`972-1004`), `785-791` |
| `RecoveryStarts` | `github-runtime.ts:1221-1284`; `github.ts:881-890` |
| `RecoveryStoresApp` | `github-runtime.ts:1285-1337`; `github.ts:881-923`, run check `916` |
| `RecoveryFails` | `github.ts:904-913`, `915-923` |
| `RecoveryReleasesStep` | `github-runtime.ts:1338-1420` |
| `RegistrationRestarted` | `github-runtime.ts:1340-1420` with `github.ts:822-878` (`restartable`, `RestartPhase`, `RestartApp`); the run claim at `github-runtime.ts:1365-1369` waits for the engine's (`commands.ts:964-968`) |
| `YouCancel` | `commands.ts:443-473` |
| `CancelReachesHandoff` | `github-runtime.ts:904-924`; `github.ts:927-971` |
| `HandoffExpires` | `expires` set at `github.ts:453`, `496`, `872`; read at `440`, `576`, `690` |
| `InstallHandoffExpires` | `expires` set at `github.ts:548`; read at `544`, `576`, `690` |
| `ClaimLapses` | `github.ts:707-711`; `persistence/index.ts:403-444` |
| `ReturnDies`, `RecoveryDies` | The process dies between two awaited calls |
| `Done` | Nothing; lets TLC end in a finished state |

| Variable | Code |
| --- | --- |
| `run` | Run record `status` (`commands.ts:461-465`, `1096-1100`) |
| `step` | Node records of `prepare-app`, `authorize-installation`, `verify-access` (`commands.ts:1119-1135`). `open` stands for every state the engine may run |
| `eng` | The command in flight (`commands.ts:964-1015`) and what `prepare()` read (`github.ts:415-427`) |
| `setup`, `issued`, `app` | `State.phase`, `handoffIssued`, `app` of the record `github-setup:{scope}` (`github.ts:29-49`, `178-184`). The `orphaned` list a restart writes is not modelled |
| `expired`, `instExpired` | `State.expires` compared with the clock |
| `claim` | Row of `ceremony_claims` for the setup key (`persistence/index.ts:208-211`) |
| `local` | The record `github:{runId}` (`github.ts:171-177`). `shared` means it carries `sharedSetup`, so `read()` returns the setup record (`github.ts:222-237`) |
| `appArt`, `instArt`, `token` | Artifact records (`github.ts:50-57`, `185-196`) |
| `ret`, `page`, `rec` | Where a `callback()`, a `human()` and a recovery request stand between their transactions. `...Stale` means the record moved since the request read it, so its compare-and-set fails (`persistence/index.ts:349-364`). `ret[c].old` is bookkeeping: the return was admitted for a nonce a restart has replaced, so its conversion does not count for `ConvertedAtMostOnce` |
| `converted`, `created`, `haveRight`, `frozen`, `deadSeen`, `refusedMoved` | Bookkeeping for the rules; not in the code |

## Bounds

- One run, one account, one configuration.
- Two deliveries of a return (`Returns = {r1, r2}`), reused without limit;
  one hand-off page request, one recovery request and one engine step in
  flight at a time.
- Installation ids are `good` or `bad`; apps are `right` or `wrong` account.
- Time is three timers that may run out at any moment: the hand-off hour,
  the install hand-off hour, the 60-second claim.
- Revisions and nonces carry no numbers. A writer marks the requests that
  still hold the old revision; a return always carries the current nonce.

## Assumptions

- A store transaction is atomic and serial against the others
  (`persistence/index.ts:489-530`, `739-766`).
- GitHub converts a manifest code once.
- `authorize` (`github-runtime.ts:347-358`) is not a guard in the model: a
  request may have passed it just before a cancel lands. The model therefore
  allows more than is likely, never less.
- The engine behaves as `commands.ts` reads: a `complete` step is not run
  again, an `uncertain` one only when its operation is registered replay
  `read-only`, and a step's state is written only while the run is active
  and the lease holds.
- For recovery the person has only the apps this flow made them create.

## Left out

- Several runs that share one setup record: subscribers, the 32-run limit,
  `activeSetupSubscriber` (`github.ts:639-678`), the `restartable` flag.
- Artifacts and tokens expiring, and `revalidate` (`commands.ts:546-665`).
- An engine worker dying and the lease takeover (`commands.ts:811-899`).
- A configured app (`options.app`) and configuration rotation.
- Scope, origin, account and URL checks, the recovery ticket and collector
  (`github-runtime.ts:1245-1337`), and the routing record of the
  installation return beyond "the return reaches the run".
- Cancel after the connection is complete.
- GitHub-side changes after a return, such as uninstalling the app.
- The GitHub connection on the kernel (`src/server/kernel/routes.ts`), which is
  behind a flag. With the flag on, its `installationReturn`
  (`github-runtime.ts:887-888`) looks first whether the state of an installation
  return is one of its own. It has its own record of states, reads and writes no
  record of this hand-off, and leaves every other return to the code below it.
  No run described here begins while the flag is on (`begins`,
  `github-runtime.ts:763-768`); one that began before goes on as modelled.
- The legacy adapter `src/server/github.ts`. It keeps phase and progress in
  one record in one process, with no fence, no revision compare and no
  separate step state. Nothing here describes it.
- `verification/connect-github/` models another implementation,
  `src/kernel/flows/github-app.ts`.

## Chart

`chart.mmd` is the flow as the person connecting meets it, drawn by the
`/statechart` skill from `GitHubHandoff.tla` with `Chart.cfg` and
`view.mjs`. It hides nothing; "you cancel" is one arrow from the parent
state. `Chart.cfg` takes one request at a time and the right account, so
it shows none of the findings.

## Sync

The model describes these files at commit
`8c5e3baf793917d3192431731219d90d6c244328`:

- `src/server/recipes/github.ts`: all of `AsyncGitHubChildren`
- `src/server/github-runtime.ts`: `childOptions.authorize`, `humanReturn`,
  `cancel`, `human`, `githubHumanResponse`, `advance`
- `src/server/commands.ts`: `cancel`, `advance`, `execute`
- `src/server/persistence/index.ts`: `put`, `claim`, `assertFence`,
  `cancel`

`.claude/skills/verify-github-handoff/SKILL.md` says how to keep it in step.
