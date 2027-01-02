# Verification of the runs behind the kernel's GitHub routes

`src/server/kernel/runs.ts` decides which run a browser session has, and
`src/server/kernel/routes.ts` has the runs of one person share a GitHub App.
`KernelRoutes.tla` models both for one person with one or two sessions, two
callers at once, a host that changes its mind, and callers that die or are given up on. What one run does by
itself is in `verification/kernel/`, and is taken as given here.

    verification/kernel-routes/check.sh

runs every config, compares it with its row in that script, and runs the three
tests that tie the model to the code. `check.sh <group>` runs one part of that:
`sessions`, `trades`, `host`, `stranded`, `closed`, `breaks` or `tests`.
`verification/tlc.sh kernel-routes KernelRoutes <Config>` runs one config. `JOBS=1`
runs one at a time.

## What is promised

| Rule | What it says | Result |
| --- | --- | --- |
| `OneOpenRun` | A session has at most one open run, and two beginnings at once get the same one | Holds |
| `AskedForLastRun` | A person is asked for something only in the last run their session has begun, also where an earlier one that was over is opened again | Holds |
| `ToldOfTheRunThereIs` | What a person is told is of their own run, or of the one that took its place. A pass over the outbox tells nobody | Holds |
| `OnlyOwnRuns` | No caller works on a run of another session, so a return with another session's state changes nothing | Holds |
| `RefusedRunRests` | A run that the host refused, or whose configuration was gone, all the time since the request came, is not gone on with | Holds while the host moves up to three times, and with any number where it gives both answers at once (`admission`, `ClosedHostMovesOn`). Without that a host that moves on and back can be mistaken: `HalfHostIsAskedAgain`, and "The limit" |
| `EachAnswerWasGiven` | The host had the configuration of a run at some moment since the request came, and its policy allowed the connection at some moment, before the run is gone on with | Holds |
| `LapsedLeavesNothing` | A wake-up that is refused leaves no step half made and nothing that the person had handed in, where the connection gives `lapsed`. Where another caller has the run it is woken again, and that is left out | Holds |
| `OneTradeAtATime` | A code is sent to GitHub, by whoever it is, only while nobody else may still answer for one | Holds while nobody is given up on. With such a caller it cannot hold: "The limit" |
| `HoldersTradeAlone` | The same, of those alone who have not been given up on: neither who sends nor who is out | Holds |
| `ReturnIsForItsRequest` | A code is taken only for the request in which the person was sent to GitHub | Holds |
| `NoSecondApp` | A code is sent, by whoever it is, only while the person has no app that works | Holds while nobody is given up on: "The limit" |
| `KeptAppStays` | An app that was kept stays, whoever dies, unless it is deleted at GitHub | Holds, also where a caller is given up on and the store fails |
| `GotAppIsKept` | An app that GitHub gave, and still has, is not given up while the person has no other that works | Holds, also where GitHub is silent once: "The limit" |
| `LeftAppIsKept` | The same, of an app that was got by a caller that is lost, where that one had staged it | Holds |
| `SentToAppThatIsThere` | Where GitHub knows the app it was asked about, the person is not sent to install one that is gone | Holds |
| `NotUsedIsNotInUse` | Whoever is told that the app they have just created is not used, and can be deleted, has no app of their own in the vault at that moment | Holds |
| `ToldAppStaysUnused` | ... nor ever after: the app they were told of never comes to be in the vault | Holds |
| `NobodyIsStranded` | A person who does what they are asked for is connected in the end, unless the host refuses to the end | Holds |

Somebody may still answer for a code from when it is sent until the end of the step is in the
journal. A caller that dies on the way leaves nothing before it has staged how the step ended. From
then on the next caller of its run answers in its place (`FindsStage`), so the two rules of a
trade count such a stage as well. `HolderIsOutAlone` and `HolderMakesNoSecondApp` leave out one of the two callers.
They are there to show one part of the limit each, and nothing else rests on them.

`RefusedRunRests` and `EachAnswerWasGiven` leave out a run that `lapsed` goes on with. It abandons
the run and asks nobody. "Open" means: not followed by another run, begun under the
configuration the host has now, and neither connected nor failed.

`NobodyIsStranded` is a liveness rule. It assumes that whoever is alive goes on,
that time passes, and that the person does what is next: they load the page, go to
GitHub, come back, and ask again when they are told to wait. When the caller that
answers them dies, they load the same address again or begin again.

`NotUsedIsNotInUse` takes the app from the page that a return is from for the person's own. Where a page
was sent twice there may be two of these, so the rule is for configs with `AppsEach = 1`. What happens to the vault once the person has
been told is what `ToldAppStaysUnused` is about. That rule is for the very app whose code came with the return (`told`), so
it holds with two apps from one page as well (`TradesTwoApps`).

`ToldOfTheRunThereIs` compares the run that an answer names. That the state in the answer is
the state of that run is so in the model by construction. `conformance.test.ts` compares
both with what the real routes answer.

## One step of the model

One action of a caller is **one store transaction, one question to the host, or one call to
GitHub**. Other callers may come between any two of them, and so may the host. The table below lists every
`await` of the two files with its action. Where one action has more than one `await`, this is why nothing that comes
between them is lost. "As one after the action" means: the model has the order in which it comes after, and that
ends the same.

| Action | What it takes together | Why nothing between matters |
| --- | --- | --- |
| every action, where the host never moves | the three questions of `admitRun`, with the step before them | the configs with `HostMoves = {}` have a host with one answer. In all others each question is a step |
| `LooksUpLatest` | `latest`, and the run it names | the run was written in one transaction with `latest`, and its owner, session and configuration never change |
| `ReadsRun` | the hand-off of a return, and the runs along `next` | a hand-off is written once. A `next` never changes once it is there; one that is added behind the read is one added after the action |
| `AsksIsCurrent` | the run of a wake-up, and the host's configuration | the configuration of the run never changes, so only the question counts |
| `FindsTradeFree`, `HoldsOther`, `FindsTradeBusy` | the version of `#trade`, the record, and the try for the other run's lease | the version is read first, and `TakesTrade` compares it. Where the trade is of the own run, the look at the lease is an action of its own (`AsksForItsLease`). `manifestReturn` puts nothing with it: a trade that is put behind the look is one put after the action |
| `LooksForApp` on the way to the installation, where no app can be deleted | the app whose address it is (756), and the question to GitHub (759) | an app that is there is at most replaced by another one that is at GitHub too, so the answer is the same for both, and the address is the one from the moment of the action. Where nothing was there, the run is told so either way. Where an app can be deleted these are two actions, and `ReadsAddress` is the first. In `HandedOverTwice` an app was deleted before anything began, and it is not in the vault |
| `ReadsApp`, `LooksForApp` | whether `app` is there, and which one it is | it is one read. An app that comes behind a read that found none is one that comes after the action |
| `LooksBeforeTrade`, where no app can be deleted | the version of `app`, the app, the question to GitHub, and the app again | An app that is there is not dropped then, and at most replaced by one that works. A change behind the version makes the put refused, and one behind the look is one after the action. Where an app can be deleted these are four actions |
| `LooksForApp` | the app in the vault, and the question to GitHub | the answer is about the app that was read, and that one can only go from "there" to "deleted". Whoever acts on it is asked again: the page leads to a new look, the code is looked at again before it is traded |
| `LooksForInstallation` | the app, the account, and the question to GitHub | as `LooksForApp`. The account of a configuration that names it never changes. GitHub is asked for the number in the address under the app that was read, so an installation of another app is not confirmed |
| `Keeps` | the put, and where it is refused the version and the app that are there, GitHub's word for that one and for the new one, and the put once more over that version | the second put compares the version, which is read first: whatever is stored or dropped behind it has it look again. GitHub's word for an app can only go from "there" to "deleted". An app that is found to work and dropped behind that makes the step a defect, and the run looks for an app again, as after `TakesExisting` |
| `NotesCode` | the version of `#sent:...`, what it says, and its put (`notes`) | the version is read first and the put compares it, and what a note says never changes. So the put finds what the action does, or `notes` begins again |
| `LooksBeforeTold`, where no app can be deleted | the version of `#sent:...`, what it says, the app in the vault, and the put (`notes`) | an app that is there stays there or gives way to another one, so the look may as well come with the put. A code that was sent is found so before the app is read, and the answer is the same whatever the app is |
| `GivesCodeUp`, where an app can be deleted | the version of `#sent:...`, what it says, and the put | the look for the app (`LooksBeforeTold`) comes right before the put. The two reads before it are as those of `NotesCode` |
| `FreesOther` | the record of the other run, its journal, its stage, the end entry, the changes to the vault, and the release | all of it is done with the lease of that run, and the entry asks for it. Who has lost it looks for the trade again. A caller that dies there leaves the run leased, with its step as it was, or ended and its stage there: the next caller of that run goes on as after its own caller's death (`FindsStage`). The app that is stored is compared with its version, as in `Settles` |
| `Creates` | the last run, `latest`, and the new run | it is one transaction in the code (497-514) |
| `HandsOver` | the run, its journal, `latest`, and the three puts | it is one transaction in the code (610-646). In two, a caller that dies between them leaves `latest` with a run that was followed (`BrokenHandOverInTwo`) |
| `ServesPage` | the run, and its two puts | it is one transaction in the code (604-626) |
| `EndsTrade` | version, record, delete | the delete compares the version, which is read first |
| `TakesAnswer`, for a cancel | the pass that looks for the open request, and the pass that brings the answer | the first pass is what a look of the same person does, and it changes nothing where the request is open. One that closes between them is not that of the answer any more, and the second pass does what the first one does |
| `Goes` to `done` | finding the installation, and the token for it | no other run takes part. That GitHub may be silent in between, or give no token, is under "Left out" |
| `Goes` to `done` | the end entry of the last step, and the entry `over` after it (`proceed` in `run.ts`) | nobody but a caller of the run reads its journal. Who dies between the two leaves a run that has its token and no `over`. The next caller looks at the token once more, and writes `over` where GitHub takes it. One that GitHub does not take any more is under "Left out" |

These are actions of `src/kernel/run.ts` and its store, which `verification/kernel/` checks:

| Action | What it takes together | Why nothing between matters |
| --- | --- | --- |
| `LetsGo` | the last look at the journal and the release | nobody else writes the journal of a run that is held |
| `OpensAgain` | that the token is gone, and that the run is gone on with | the token goes with the app, and may be there for longer: then the run stays done, which is a step as well (`LetsGo`) |
| `GivesWay` | the run, its journal, `latest` and the put; then the runs along `next` | the first four are one transaction. Who is followed after it is found by the next look |
| `Looks` | every probe, and the request that follows from them | a probe changes nothing; what it found is compared as it is stored |
| `BeginsTrade` | the look at the code, and the begin entry | only a run of the same session stores or drops the code. The version that is read is compared as the code is dropped (`EndsStep`) |
| `Stages` | the version of `app` and the put of the stage. `stage` of `storeVault` asks for the lease in the transaction of the put. The model does not, so it has more ways than the code | one app that is stored between them makes the stage as old as one stored after both |
| `Settles` | the end entry and the changes to the vault | who dies after the entry leaves the same changes to the same next caller as who dies before it, once they are staged: that one makes them over the same version (`FindsStage`). `verification/kernel/` shows that the vault follows the journal |
| `FindsStage` | the look for a stage, the end entry, and the changes | as `Settles`. A stage that is put after the look is for a step that has an end by then. Where the app that was staged is not to replace what is there, the vault is read again and GitHub is asked about both. Where GitHub does not say of the one there, that one stays (`Unsaid` in the model). Where it does not say of the one staged, that is as if it knew it, and the next look decides |
| `TakesAnswer` | the stage, the end entry, and the changes of a person's step | the next caller takes an answer that was staged before anything else, so it is as good as taken. Where the caller lives and was given up on, it is told "busy" and the answer is taken: `LeavesAnswer`. An answer names its request, which is compared |
| `TakesAnswer`, for an installation or an app that is missing | the answer, and the look for the app after it | the answer decides nothing by itself: it has the run look again, and what the look finds is what counts. So the answer drops the app only over the version from when the request was opened, and the look drops whatever GitHub does not know by then ("TellsRun"). Another run may have kept a new app before the look, and then the run asks for the installation of that one (meeting "a page to the installation of an app that is gone, and another run's return") |
| `GivesUp`, `GivesUpLost` | the end of the third trade, and the look for an app after it | the run gives up only where the look finds none. An app that is stored behind the look is one stored after the action. After an answer that nothing was done there is no look |
| `Abandons` | every entry of `lapsed` | it has the run, and asks nobody |

`tradeLeft` has the other run's lease from `HoldsOther` to `FreesOther`, and ends the step that run was left in (`endsStep` in `routes.ts`). A request for that run is
told in between that it is busy, and a caller that dies there leaves the run leased for what is
left of 60 seconds. Both are in the model, and no rule breaks by them.

## Model and code

| Action | Code |
| --- | --- |
| `AsksVersion`, `LooksUpLatest`, `Creates` | `begin` in `runs.ts` |
| `ReadsRun`, `AsksIsCurrent` | `current`, `admit` and `wake` in `runs.ts`; the look at the hand-off in `routes.ts` |
| `AsksConfiguration`, `AsksPolicy` | `admitRun` in `routes.ts`, for the last run, the new one, the one that is asked for and the one that is woken |
| `Abandons` | `lapsed` of `credential-routes.ts`, which `wake` calls |
| `Holds`, `FindsBusy`, `FindsItLost` | `hold` in `src/kernel/store/journal.ts`; `goOn` and `goOnSoon` in `runs.ts` |
| `Looks`, `LooksInVain`, `TakesAnswer`, `LetsGo`, `OpensAgain` | `advance` in `src/kernel/run.ts`; the flow in `src/kernel/flows/github-app.ts` |
| `FindsStage` | `stagedBefore`, and `commit` with what it found, in `run.ts` |
| `LeavesAnswer` | `commit` of a person's step by a caller that has lost the lease, and the next one's `stagedBefore` |
| `BeginsTrade`, `RenewsLease`, `FindsItsOwn`, `Stages`, `Settles` | the begin entry of `convertManifest`, the renewal before its call, and the end entry; `stillLast`, the stage, the entry and `apply` in `commit`, `run.ts` |
| `FindsTradeFree`, `AsksForItsLease`, `HoldsOther`, `FreesOther`, `FindsTradeBusy`, `TakesTrade`, `EndsTrade` | `tradeLeft`, `noTrade` and `alone` in `runs.ts` |
| `GivesUp`, `GivesUpLost` | `charge` in `src/kernel/policy.ts`: the third trade that gave no app. An answer that nothing was done counts, a lost reply (the app may have been made), and a caller that was lost |
| `ReadsVersion`, `ReadsApp`, `LooksBeforeTrade`, `TakesExisting`, `NotesCode`, `Sends`, `Keeps` | the work in `convertManifest`, and `keepApp`, `routes.ts` |
| `EndsLeft` in the model, as part of `FreesOther` | `endsStep` in `routes.ts`, which `tradeLeft` calls |
| `fresh` of a stage, and `writes` in the model | `vaultOfRun` in `routes.ts`: what the end of a step may store its app over |
| `ReadsAddress`, `LooksForApp`, `ServesPage`, `HandsOver` | `human` and `manifestReturn` in `routes.ts`; `stateFor` and `handOver` in `runs.ts` |
| `LooksForLast`, `GivesWay` | `lastOf` in `runs.ts`, and `handOver` as that calls it. `settled` in `routes.ts` has every answer go through it |
| `LooksForInstallation` | `installationReturn` in `routes.ts` |
| `NotUsed` in the model, `LooksBeforeTold`, `GivesCodeUp` | the answer `notUsed` of `manifestReturn` in `routes.ts`, and `notes` |
| `CallerDies`, `LeaseRunsOut` | a process that stops, and the 60 seconds of its lease |
| `CallerIsGivenUpOn` | a caller that lives and says nothing for 60 seconds |
| `HostChanges` | `configuration` and `authorize`, or `admission`, which the host gives |

| Variable | Code |
| --- | --- |
| `latest`, `runs` | the records `kernel-github-latest:` and `kernel-github-run:` |
| `j`, `req`, `over` | what the journal of a run says: where it is, which request is open, whether its hour has passed |
| `staged` | `#staged:...` in the vault: how the last trade of the run ended, for the entry that is last in its journal, the version of `app` it is to be stored over, and the version of `manifestCode` it is to drop |
| `lease` | the lease of a run |
| `issued` | the hand-offs that a `state` stands for |
| `app`, `trade` | `app` and `#trade` in the vault that the person's runs under one configuration share |
| `fresh` of a caller | whether the version of `app` or `#trade` that it has read is still the one there. Every put gives a new one, also of the same app: `stored` in `src/kernel/store/vault.ts` |
| `code` | `manifestCode` in the vault of one session |
| `sp` of a caller | `spared` in `routes.ts`, for the return whose code was not traded, and the app that `manifestReturn` has found before it hands a run over. It stays until the request is over. That it says which app was found is read only with `NotUsedLooksAgain` |
| `bad`, `old`, `no` of a caller | what the host has said no to all the time since the request came. The rules read them, and no action does |
| `made`, `inst`, `gone` | the apps at GitHub, whether their code is noted as one to be sent or as one that was given up (`#sent:...` in the vault that the person's runs share) or used, whether their person was told that they are not used (`told`, which only a rule reads), whether they are installed or deleted |
| `cd` of a caller | the code that its return came with |

Each switch in the `.tla` file names the line it stands for. The lines are those of
the sync commit in `.claude/skills/verify-kernel-routes/SKILL.md`.

## Results and bounds

`ReadsAgain` and `MovesLatest` are no steps of the code. They are what two of the `Broken...` configs have in place of a line.

The run on record had two configs at a time on four cores, with tests of `tests/kernel-bind` beside most of it:
`sessions` 1 min 34 s, `trades` 12 min 25 s, `host` 11 min 11 s, `stranded` 6 min 41 s, `closed` 16 min 49 s,
`breaks` 15 min 04 s, `tests` 7 min 03 s.
`ClosedLeftAppKept` has an app deleted first, before the store fails and a caller dies, as the older app is in what is
left of finding 4. `ClosedGoneAppSilent` has a caller that dies first, before an app is deleted and GitHub is silent. With the three of `ClosedLeftAppKept` in any order it held as well, on 6,843,886 states in 14 min 55 s, which is too long for the
run on record. Two at a time need about 8 GB of memory: where there is less, use `JOBS=1`.

| Group | Config | What it is | Result | States | Time |
| --- | --- | --- | --- | --- | --- |
| sessions | `Sessions` | one session, every request but a cancel, two at once, where a caller dies | holds | 96,693 | 14 s |
| sessions | `SessionsLate` | the same, where the hour of a request passes | holds | 125,975 | 18 s |
| sessions | `SessionsSilent` | the same, where GitHub is silent, or a run gives up | holds | 50,659 | 9 s |
| sessions | `Cancels` | one session whose person cancels before an app is installed, two requests at once | holds | 536,222 | 1 min 03 s |
| sessions | `TwoSessions` | two sessions of one person who come back with two codes, and runs that are handed over | holds | 326,770 | 45 s |
| sessions | `HandedOverTwice` | a run that is handed over twice, beside another session: what every address answers | holds | 122,489 | 21 s |
| trades | `Trades` | the trades of two sessions, with two faults: a death, silence, a lost reply, a run that gives up | holds | 1,669,739 | 3 min 28 s |
| trades | `TradesStalled` | the trades of two sessions, where a caller is given up on and lives, and that or a death comes once more | holds | 1,465,742 | 2 min 49 s |
| trades | `TradesDied` | the same, where a caller dies first | holds | 2,059,015 | 4 min 06 s |
| trades | `TradesGone` | the trades of two sessions, where an app is deleted at GitHub | holds | 1,969,247 | 4 min 02 s |
| trades | `TradesTwoApps` | the trades of two sessions, where a page is sent twice, so that two codes come back for one request | holds | 1,595,644 | 3 min 16 s |
| trades | `TradesGivenUp` | a run gives up on its code, and the next one of its session finds it | holds | 258,584 | 29 s |
| trades | `ClosedLeftAppKept` | finding 4 has no other cause, where an older app is dropped as well once the store has failed | holds | 2,264,088 | 4 min 23 s |
| host | `Host` | the host refuses the connection for good, or moves on to another configuration | holds | 127,215 | 16 s |
| host | `HostWavers` | the host refuses and allows, and its configuration comes and goes | holds | 1,885,671 | 3 min 12 s |
| host | `Lapsed` | a connection that gives `lapsed`: a wake-up that is refused drops what the person had handed in, where a caller dies | holds | 2,894,549 | 4 min 25 s |
| host | `LapsedSilent` | the same, where GitHub is silent | holds | 720,807 | 1 min 05 s |
| host | `HostTrades` | the trades of two sessions, while the host refuses and allows, and its configuration comes and goes | holds | 297,002 | 34 s |
| host | `HostTradesBegun` | ... where a session begins again | holds | 713,275 | 1 min 18 s |
| host | `HostTradesDied` | ... where a caller dies | holds | 2,183,602 | 3 min 59 s |
| host | `StrandedHost` | a person who does what they are asked for is connected, where the host wavers | holds | 421,389 | 1 min 53 s |
| host | `ClosedRefused` | finding 2 has no other cause: the run that a beginning replaces has a next one | holds | 1,885,671 | 3 min 13 s |
| host | `ClosedHostMovesOn` | finding 7 has no other cause: the host gives both answers at once | holds | 1,084,147 | 1 min 42 s |
| stranded | `Stranded` | a person who does what they are asked for is connected, whatever goes wrong twice: callers and GitHub | holds | 379,198 | 1 min 58 s |
| stranded | `StrandedStore` | the same: callers, the store and the hour of a request | holds | 540,159 | 2 min 48 s |
| stranded | `StrandedSilent` | the same: GitHub, the store and the hour of a request | holds | 241,758 | 1 min 07 s |
| stranded | `StrandedTwo` | the same, beside another session of theirs that is left where it is: their caller dies | holds | 450,612 | 2 min 23 s |
| stranded | `StrandedTwoOther` | ... another caller dies | holds | 292,152 | 1 min 32 s |
| stranded | `StrandedTwoStalled` | ... a caller is given up on and lives | holds | 333,161 | 1 min 40 s |
| stranded | `StrandedTwoSilent` | ... GitHub is silent, a reply is lost, or a run gives up | holds | 250,024 | 1 min 16 s |
| stranded | `StrandedGone` | the same, where an app is deleted at GitHub or the store fails | holds | 64,587 | 19 s |
| stranded | `StrandedReopened` | the same, where the session has a run that is over and is opened again, as its app is deleted | holds | 124,174 | 37 s |
| closed | `ClosedHandOver` | finding 1 has no other cause: with a look at the run in handOver its rule holds | holds | 536,222 | 57 s |
| closed | `ClosedHandOverTwo` | the look at the run in handOver breaks no other rule for two sessions | holds | 326,770 | 38 s |
| closed | `ClosedHandOverReturn` | finding 1 has no other cause, where it is a return that hands the run over, and the person cancels it before | holds | 783,748 | 1 min 32 s |
| closed | `ClosedOldCaller` | finding 3 has no other cause: only who has the run takes the trade | holds | 1,465,742 | 2 min 21 s |
| closed | `ClosedOldCallerDied` | ... nor where a caller dies first | holds | 2,059,015 | 3 min 18 s |
| closed | `ClosedStoreFails` | finding 4 has no other cause: such a trade is not over, and who takes it over ends its run first | holds | 1,467,855 | 2 min 33 s |
| closed | `ClosedAppDropped` | ... nor where the record of a deleted app was dropped | holds | 1,969,247 | 3 min 26 s |
| closed | `ClosedKeptAppReplaced` | finding 5 has no other cause with nothing deleted: what was got is compared as it is stored | holds | 808,088 | 1 min 19 s |
| closed | `ClosedGoneApp` | findings 5 and 6 have no other cause: the same, and a deleted app gives way | holds | 1,969,247 | 3 min 35 s |
| closed | `ClosedGoneAppSilent` | ... nor where one answer of GitHub is lost | holds | 2,870,063 | 4 min 45 s |
| closed | `ClosedGoneAddress` | finding 8 has no other cause: the address is that of the app GitHub was asked about | holds | 711,726 | 1 min 07 s |
| closed | `ClosedNotUsedInUse` | finding 9 has no other cause: a person is told so only while an app from another page is in the vault | holds | 1,379,012 | 2 min 04 s |
| closed | `ClosedNotUsedInUseDied` | ... nor where a caller dies | holds | 1,969,247 | 3 min 03 s |
| closed | `ClosedReopened` | finding 10 has no other cause: a run that is opened again gives way to the last one | holds | 869,795 | 1 min 32 s |
| closed | `ClosedReopenedDied` | ... nor where a caller dies | holds | 308,909 | 32 s |
| breaks | `FindingHandOver` | finding 1: a run that has ended is handed over beside the one after it | holds | 536,222 | 46 s |
| breaks | `FindingHandOverReturn` | finding 1: ... by a return that finds the app of another run | holds | 783,748 | 1 min 24 s |
| breaks | `FindingConfigReturns` | finding 2: a configuration that comes back brings its open run back | holds | 273,672 | 21 s |
| breaks | `FindingRefusedOnce` | finding 2: a run that was refused and is allowed again is open beside the next | holds | 30,726 | 3 s |
| breaks | `FindingOldCaller` | finding 3: a caller that was given up on ends the trade of the next one on its run | holds | 2,525,681 | 3 min 42 s |
| breaks | `FindingStoreFails` | finding 4: a trade is over though its app was not kept | holds | 31,174 | 3 s |
| breaks | `FindingAppDropped` | finding 4: the same, as another run drops the record of a deleted app during the trade | holds | 1,969,247 | 2 min 50 s |
| breaks | `FindingGoneApp` | finding 5: an app that was deleted is put back over the one made since | holds | 48,882 | 6 s |
| breaks | `FindingKeptAppReplaced` | finding 5: an app is stored over one that was kept since, with nothing deleted | holds | 808,088 | 1 min 08 s |
| breaks | `FindingAppGivenUp` | finding 6: an app is given up for a deleted one that was stored once more | holds | 48,882 | 5 s |
| breaks | `FindingLeftAppGivenUp` | finding 6: ... also one that a lost caller had staged | holds | 48,882 | 5 s |
| breaks | `FindingHostMovesOn` | finding 7: a refused run is gone on with, where the host moves on between its two answers | holds | 243,520 | 18 s |
| breaks | `FindingGoneAddress` | finding 8: the person is sent to the address of an app that is gone, though GitHub knows the one they have | holds | 711,726 | 1 min 00 s |
| breaks | `FindingNotUsedInUse` | finding 9: a person is told to delete the app that is in use, as their code was traded after all | holds | 48,882 | 5 s |
| breaks | `FindingNotUsedOwnApp` | finding 9: ... or as it is their own app that was found, kept by a caller that was given up on | holds | 139,798 | 12 s |
| breaks | `FindingToldThenInUse` | finding 9: ... or later, as another caller of their run has their code still and trades it | holds | 48,882 | 5 s |
| breaks | `FindingReopened` | finding 10: a run that is over is opened again beside the one its session has begun since | holds | 115,292 | 13 s |
| breaks | `HalfStoreFails` | finding 4 is not closed by a trade that is left where its app was not kept | breaks `OneTradeAtATime` | 270,851 | 23 s |
| breaks | `HalfHostIsAskedAgain` | finding 7 is not closed by asking for the configuration once more | breaks `RefusedRunRests` | 458 | 0 s |
| breaks | `HalfNotUsedLooksAgain` | finding 9 is not closed by a look whether the app that was found is still there | breaks `NotUsedIsNotInUse` | 19,525 | 3 s |
| breaks | `LimitStalled` | the limit: a caller given up on after its trade keeps its app when the next has looked | breaks `HolderMakesNoSecondApp` | 17,458 | 3 s |
| breaks | `LimitSendsLate` | the limit: a caller given up on before it sends its code sends it while the next one is out | breaks `HolderIsOutAlone` | 15,599 | 2 s |
| breaks | `LimitGivenUpOn` | the limit: with a caller that is given up on, one code at a time cannot be had | breaks `OneTradeAtATime` | 15,561 | 3 s |
| breaks | `LimitSilentTwice` | the limit: where GitHub is silent twice about a deleted app that is there, that one stays | breaks `GotAppIsKept` | 2,234,550 | 2 min 59 s |
| breaks | `BrokenLatestNotCompared` | broken variant: a beginning takes the place of whatever run is the last | breaks `OneOpenRun` | 19 | 1 s |
| breaks | `BrokenHandedOverTwice` | broken variant: a run that has a next one is given another | breaks `OneOpenRun` | 8,647 | 2 s |
| breaks | `BrokenLatestLeftBehind` | broken variant: the session goes on to begin with the run that was followed | breaks `ToldOfTheRunThereIs` | 3,593 | 1 s |
| breaks | `BrokenHandOverInTwo` | broken variant: a run is handed over in two transactions, and the caller dies between them | breaks `ToldOfTheRunThereIs` | 56,025 | 6 s |
| breaks | `BrokenNextNotFollowed` | broken variant: the address of a run that was followed answers for that run | breaks `ToldOfTheRunThereIs` | 4,121 | 1 s |
| breaks | `BrokenNextFollowedOnce` | broken variant: the address of a run is followed for one step only | breaks `ToldOfTheRunThereIs` | 92,080 | 13 s |
| breaks | `BrokenAnySession` | broken variant: a return is taken whoever brings its state | breaks `OnlyOwnRuns` | 42 | 0 s |
| breaks | `BrokenAnyConfig` | broken variant: a run goes on under another configuration | breaks `RefusedRunRests` | 1,290 | 1 s |
| breaks | `BrokenPolicyNotAsked` | broken variant: the policy of the host is not asked | breaks `RefusedRunRests` | 134 | 0 s |
| breaks | `BrokenWakeAsksNobody` | broken variant: a pass over the outbox goes on with a refused run | breaks `RefusedRunRests` | 494 | 0 s |
| breaks | `BrokenNeverConfigured` | broken variant: a run goes on under a configuration the host did not have all the time | breaks `EachAnswerWasGiven` | 7,455 | 1 s |
| breaks | `BrokenNeverAllowed` | broken variant: the policy of the host is not asked, and had refused all the time | breaks `EachAnswerWasGiven` | 1,308 | 1 s |
| breaks | `BrokenWakeNeverAsked` | broken variant: a pass over the outbox goes on with a run the host said no to all the time | breaks `EachAnswerWasGiven` | 2,236 | 1 s |
| breaks | `BrokenNotAlone` | broken variant: two runs trade at once | breaks `OneTradeAtATime` | 25,611 | 3 s |
| breaks | `BrokenTradeNotWaitedFor` | broken variant: a trade that is out is taken for one that is over | breaks `OneTradeAtATime` | 39,147 | 4 s |
| breaks | `BrokenTakesAnyTrade` | broken variant: a trade is put over whatever is there by then | breaks `OneTradeAtATime` | 43,042 | 4 s |
| breaks | `BrokenTakesOverAnyTrade` | broken variant: the trade of a caller that died is taken over whatever is there by then | breaks `OneTradeAtATime` | 130,752 | 12 s |
| breaks | `BrokenEndsAnyTrade` | broken variant: a caller ends the trade of another | breaks `HoldersTradeAlone` | 1,056,051 | 1 min 29 s |
| breaks | `BrokenAppNotLookedFor` | broken variant: a code is traded though there is an app | breaks `NoSecondApp` | 50,361 | 5 s |
| breaks | `BrokenAppKeptLate` | broken variant: a trade is over before its app is kept | breaks `OneTradeAtATime` | 42,866 | 5 s |
| breaks | `BrokenKeptOverAnything` | broken variant: a late reply replaces the app there is | breaks `KeptAppStays` | 28,783 | 4 s |
| breaks | `BrokenNothingKept` | broken variant: what was got is not used where nothing is there | breaks `GotAppIsKept` | 11,777 | 2 s |
| breaks | `BrokenStageNotFound` | broken variant: the next caller of a run does not look for how the lost one had staged its end | breaks `LeftAppIsKept` | 46,899 | 5 s |
| breaks | `BrokenInstallNotLookedFor` | broken variant: GitHub is not asked for the app before the person is sent to install it | breaks `SentToAppThatIsThere` | 4,337 | 1 s |
| breaks | `BrokenOldReturn` | broken variant: the return for a request that is over answers the one that is open | breaks `ReturnIsForItsRequest` | 6,732 | 2 s |
| breaks | `BrokenLateReturn` | broken variant: the return of a registration answers a later request, which is for the installation | breaks `ReturnIsForItsRequest` | 84,395 | 8 s |
| breaks | `BrokenEndedAnswered` | broken variant: a run that has failed is all a session ever gets | breaks `NobodyIsStranded` | 143 | 1 s |
| breaks | `BrokenDeadTradeWaitedFor` | broken variant: the trade of a caller that died is waited for | breaks `NobodyIsStranded` | 44,105 | 15 s |
| breaks | `BrokenLapsedLeft` | broken variant: a wake-up that is refused does not tell `lapsed` | breaks `LapsedLeavesNothing` | 22,528 | 3 s |
| breaks | `BrokenEndedHandedOver` | broken variant: a run that has ended is handed over beside the one after it | breaks `OneOpenRun` | 37,058 | 4 s |
| breaks | `BrokenRefusedNotFollowed` | broken variant: the run that a beginning takes the place of has no next one | breaks `OneOpenRun` | 5,410 | 1 s |
| breaks | `BrokenTradeOfTheNextTaken` | broken variant: a caller that was given up on takes the trade of the next one of its run for its own | breaks `HoldersTradeAlone` | 980,373 | 1 min 23 s |
| breaks | `BrokenHostNotAskedAgain` | broken variant: the host is not asked for its configuration once more after its policy | breaks `RefusedRunRests` | 1,429 | 1 s |
| breaks | `BrokenAddressNotAsked` | broken variant: GitHub is asked about the app there is by then, and not about the one whose address it is | breaks `SentToAppThatIsThere` | 46,367 | 5 s |
| breaks | `BrokenUnkeptTradeEnds` | broken variant: a trade is over though the store has not kept its app | breaks `OneTradeAtATime` | 5,445 | 1 s |
| breaks | `BrokenOtherNotEnded` | broken variant: a trade is taken over from a run whose step has not ended | breaks `OneTradeAtATime` | 270,851 | 25 s |
| breaks | `BrokenEndOverAnything` | broken variant: the end of a trade stores its app over whatever is there by then | breaks `KeptAppStays` | 11,663 | 2 s |
| breaks | `BrokenGoneAppStays` | broken variant: an app that is gone from GitHub does not give way to a new one | breaks `GotAppIsKept` | 788,102 | 1 min 05 s |
| breaks | `BrokenNewAppAsked` | broken variant: a new app is given up for a deleted one, as GitHub does not say whether it knows the new one | breaks `GotAppIsKept` | 881,538 | 1 min 08 s |
| breaks | `BrokenSilentLookDecides` | broken variant: a new app is given up for a deleted one, as GitHub does not say whether it knows the deleted one | breaks `GotAppIsKept` | 881,537 | 1 min 06 s |
| breaks | `BrokenLeftAppDropped` | broken variant: what a lost caller had staged is not stored where an older app was dropped since | breaks `LeftAppIsKept` | 721,597 | 1 min 05 s |
| breaks | `BrokenNotUsedNotAsked` | broken variant: a person is told that their app is not used though its code was sent | breaks `NotUsedIsNotInUse` | 31,839 | 4 s |
| breaks | `BrokenToldWithCodeLeft` | broken variant: a person is told that their app is not used, and its code is not given up | breaks `ToldAppStaysUnused` | 32,647 | 4 s |
| breaks | `BrokenGivenUpCodeSent` | broken variant: a code that was given up is sent | breaks `ToldAppStaysUnused` | 32,647 | 4 s |
| breaks | `BrokenLastNotLookedFor` | broken variant: nobody looks for the last run of the session | breaks `AskedForLastRun` | 1,740 | 1 s |
| breaks | `BrokenBeginLooksOnce` | broken variant: a beginning does not look again whether the last run is over | breaks `AskedForLastRun` | 3,859 | 1 s |
| breaks | `BrokenGivesWayToNew` | broken variant: a run gives way to a new one, though there is a last one, and so without end | breaks `BoundsAreWide` | 32,516 | 10 s |
| breaks | `ReachSpared` | reached: a code is not traded, as there is an app by then | breaks `NeverSpared` | 41,770 | 5 s |
| breaks | `ReachGivenUpFound` | reached: a code that is about to be traded was given up by then | breaks `NeverGivenUpFound` | 25,820 | 3 s |
| breaks | `ReachKeptLate` | reached: the reply to a trade comes when another app was kept | breaks `NeverKeptLate` | 26,433 | 4 s |
| breaks | `ReachTakenOver` | reached: a trade is taken over from a caller of another run that died | breaks `NeverTakenOver` | 18,489 | 4 s |
| breaks | `ReachOtherHeld` | reached: a caller holds the run of a trade that is over, for a moment | breaks `NeverOtherHeld` | 9,622 | 2 s |
| breaks | `ReachFoundAfterDeath` | reached: an app was kept, its caller died, and its run is free | breaks `NeverFoundAfterDeath` | 7,847 | 2 s |
| breaks | `ReachLeftStaged` | reached: a caller died once it had staged how its trade ended, and its run is free | breaks `NeverLeftStaged` | 13,215 | 3 s |
| breaks | `ReachLeftGone` | reached: ... and its app is deleted by then, while the code of another run is out | breaks `NeverLeftGone` | 470,579 | 41 s |
| breaks | `ReachLeftWhereNothing` | reached: ... or GitHub has its app, and nothing is there in the vault any more | breaks `NeverLeftWhereNothing` | 442,531 | 40 s |
| breaks | `ReachHandedOver` | reached: a run is handed over | breaks `NeverHandedOver` | 2,209 | 2 s |
| breaks | `ReachFollowed` | reached: what the configs that begin with "followed" begin with | breaks `NeverFollowed` | 11,671 | 3 s |
| breaks | `ReachHandedOverTwice` | reached: a run is handed over, and the one in its place is handed over too | breaks `NeverHandedOverTwice` | 50,855 | 10 s |
| breaks | `ReachCodeLeft` | reached: a run gave up, and its code is still there | breaks `NeverCodeLeft` | 852 | 1 s |
| breaks | `ReachSparedGone` | reached: the app that is taken in place of a trade is dropped by then | breaks `NeverSparedGone` | 431,540 | 40 s |
| breaks | `ReachOtherCode` | reached: a trade ends where another code is there by then | breaks `NeverOtherCode` | 242,015 | 19 s |
| breaks | `Chart` | the small model behind chart.mmd | holds | 201 | 1 s |

For a config that breaks, the states are those found until then. A `Reach...` config
breaks a rule that is none: it shows that a hard case is reached.

Two callers are under way at once in every config but `Chart` and `ReachFollowed`. `Faults` lists what may go wrong,
`MaxFaults` how often, and `First` what may go wrong first. A config is to take less than
four minutes with another one beside it. `ClosedGoneAppSilent` and, with the tests beside it, `Lapsed` take up to five. Where one did not it was split, and the parts have between them what the whole had:

- `Sessions`, `SessionsLate` and `SessionsSilent` allow one fault each, of different ones.
- `StrandedTwo`, `StrandedTwoOther`, `StrandedTwoStalled` and `StrandedTwoSilent` do the same. The first two have a
  death, of one caller or of the other (`Frail`).
- `Stranded`, `StrandedStore` and `StrandedSilent` allow two faults. Every two of the seven are in one of them.
- `Lapsed` and `LapsedSilent` allow one fault each, of different ones.
- `TradesStalled` and `TradesDied`, and `ClosedOldCaller` and `ClosedOldCallerDied`, differ in which of the two faults is first.

These bounds are smaller than they could be:

- `Sessions` has no cancel, and `Cancels` has every other request but a look, a wake
  and the return from an installation, with no fault. All of them together had found no
  error, but were not finished, after 5.0 million states in nine minutes.
- `TwoSessions` has at most three runs and no fault. With four runs it held as well, on
  1.4 million states, in 3 min 39 s.
- `StrandedTwo` and the three beside it, `StrandedGone` and `StrandedHost` have one fault or none, where
  `Stranded` has two. `StrandedHost` has a host that wavers and no caller that dies. With a death it was
  not finished after nine minutes, at 1.9 million states. `Stranded` has the deaths, with a host that does not waver.
- `HostWavers` lets the host move three times, and `Lapsed`, `StrandedHost`, `HostTrades` and `Host` twice.
  In `HostTradesBegun` and `HostTradesDied`, where codes are traded too, it moves once. `HostTrades` with a death and two
  moves was not finished after seven minutes, at 1.8 million states.
- A run is handed over twice in `HandedOverTwice` alone. It begins with a run that was handed over once (`Followed`), as
  the way there from the beginning was not finished at 0.8 million states. `ReachFollowed` shows that there is one.
  Nothing goes wrong in it but the app that was deleted before.
- `GivesUp` and `GivesUpLost` do not count the trades before them: any trade that gave no app may be the third.
- A person makes two apps from one page in `TradesTwoApps` alone (`AppsEach`), where one thing goes wrong at most.
- A run is opened again in the configs of finding 10 alone. They begin with one that is done (`"connected"`), and one app is
  deleted. `AskedForLastRun` is listed there only. In the others a run that asks for something is the last one by `OneOpenRun`.

### Where a rule can fail

A rule in a config says something only if a break would show there. So for the configs that hold, and that
have no diligent person, the lines that keep each rule were taken away one at a time, up to four of them, or
two together, and TLC was run for that rule alone for up to 200 seconds. A run
that was not finished by then counts as not seen to break. These are the configs in which it broke:

| Rule | Seen to break in | Listed, and not seen to break |
| --- | --- | --- |
| `OneOpenRun` | `Host`, `HostWavers`, `Lapsed`, `Sessions`, `SessionsLate`, `SessionsSilent`, `Cancels`, `TradesGivenUp`, `ClosedHandOver`, `ClosedRefused`, `ClosedHostMovesOn` | the other configs of trades, and those that close findings 3 to 6: with two sessions of one run each, and nobody who begins again, it cannot. `ClosedHandOverTwo`, `TwoSessions`, `HandedOverTwice`: nobody cancels there. `HostTrades`, `HostTradesBegun`, `HostTradesDied`: the host moves twice or once there |
| `ToldOfTheRunThereIs` | all others | `Host`, `ClosedHandOver`: they have one session, and a run that was handed over is asked for by nobody whom the host allows it |
| `OnlyOwnRuns` | all with two sessions | those with one session, where it cannot |
| `RefusedRunRests` | `Host`, `HostWavers`, `ClosedRefused`, `ClosedHostMovesOn`, `Lapsed`, `HostTrades`, `HostTradesBegun`, `HostTradesDied` | those whose host never moves, where it cannot. In the last four it breaks without the policy, and not without the last question to the host: their host moves twice or once, and that takes three moves |
| `EachAnswerWasGiven` | all that list it | |
| `LapsedLeavesNothing` | `Lapsed` | `LapsedSilent`: it has been one config with `Lapsed` when this was tried |
| `ReturnIsForItsRequest` | `Sessions`, `HandedOverTwice`, `Trades`, `TradesStalled`, `TradesDied`, `TradesGone`, `HostTradesDied`, and those that close findings 3 to 6 | the others |
| `OneTradeAtATime`, `NoSecondApp`, `KeptAppStays` | `TwoSessions`, `HostTrades` and the two beside it, and every config of trades or of findings 3 to 6 that lists it | those with one session |
| `HoldersTradeAlone` | `TradesStalled`, `TradesDied`, `ClosedOldCaller`, `ClosedOldCallerDied` | |
| `GotAppIsKept` | `ClosedGoneAppSilent`, by `BrokenNewAppAsked` and `BrokenSilentLookDecides`, which have the same bounds; `ClosedGoneApp`, and so `TradesGone` and `ClosedAppDropped`, which have the same bounds | the others: it was seen to fail only where an app is deleted |
| `LeftAppIsKept` | `ClosedLeftAppKept`, and `Sessions`, `Trades`, `HostTradesDied`, `ClosedStoreFails`, `ClosedKeptAppReplaced`, `ClosedGoneApp` | the others: nobody dies there, or not with an app that is staged and not kept |
| `SentToAppThatIsThere` | `ClosedGoneAddress` | |
| `NotUsedIsNotInUse` | `ClosedNotUsedInUse`: `FindingNotUsedInUse` and `FindingNotUsedOwnApp` break it with less that goes wrong | `ClosedNotUsedInUseDied`: it has the first of these two causes as well, and was not in this trial |
| `ToldAppStaysUnused` | `FindingToldThenInUse`, by `BrokenToldWithCodeLeft` and `BrokenGivenUpCodeSent`, which have the same bounds | the others: they were not in this trial. `ClosedNotUsedInUse` and `ClosedNotUsedInUseDied` have wider bounds |

This trial was made while findings 4, 5, 6 and 9 were open, with the lines that close them in the configs of those findings.
Since then the lines are in all of them, and `TradesGone` lists the rules of a trade: each was seen to break there without
one line, and `LeftAppIsKept` without the two that close finding 6. `NotUsedIsNotInUse` is in more configs than before. It was seen to
break without `NotUsedIsAnothers` in `TradesGone`, `TradesStalled`, `TradesDied` and `ClosedKeptAppReplaced`, and not in `TwoSessions`,
`Trades` and `ClosedStoreFails`. With a deleted app and a caller given up on, `KeptAppStays`, `GotAppIsKept`, `LeftAppIsKept`
and `NotUsedIsNotInUse` held too, on what were then the 1.2 million states of `ClosedNotUsedInUse`. No config has that.

`Host`, `HostWavers` and `ClosedHostMovesOn` have no code that is handed in, so they list no rule of a trade. The three
configs whose names begin with `HostTrades` have the trades beside a host that moves. `ClosedHandOverReturn` was not
in this trial: `FindingHandOverReturn` breaks `OneOpenRun` with the same bounds. Nor was `TradesTwoApps`, which has the
rules of `Trades` with one more app. The configs whose names begin with
`Stranded` have `BrokenEndedAnswered` and `BrokenDeadTradeWaitedFor` beside them.

## The code against the model

Three tests drive the real routes. GitHub's answers in all three are those of `tests/kernel-bind/host.ts`.
They are written from GitHub's documentation, not recorded.

`conformance.test.ts` has two requests meet at the real routes, over a SQLite store. Each request goes on in turns
(`turns.ts`): it stops before every store transaction, every question to the host and every call to GitHub. One
is stopped before its first turn, its second, and so on, and the other is made there, in both orders. Where the other
one finds something busy it gives up there, or waits until the first is done. In place of the other request the host
may change its mind there, also between any two of its answers. In five more meetings a return dies, or is given up on and
lives, before each of its turns, and then its person or another session comes. In two more a page or a return
dies that is to hand its run over. In two of those the store has failed
as the app was kept. There are 46 meetings and 4,311 schedules. What each person is answered and
what is left (the runs, where each is and how often it asked the person, `latest`, the app in the vault of each
configuration, the used codes) has to be one of the ends that TLC prints for `Conformance.tla`, and every end that
TLC prints has to be seen. In six meetings a schedule is needed that stops both requests; it is written down there.
With `FIND_ENDS=1` both requests are stopped, each before every turn of its own, in both orders: 66,681 schedules
in about an hour, with two halves side by side. No end was seen that the model does not have. Since then the lines that close
findings 4, 5, 6 and 9 have come, and the twelve meetings with a trade of two callers, or of one that is lost, were run so once more: 34,544
schedules, with the same result.
No test waits for real time in these meetings, and no number in them depends on the machine.

`broken.test.ts` has the lines that no meeting notices. Each of its tests takes the path on which one
line matters, and asserts what the code does there. "CallerDies" loses each kind of request before each of its
turns: its person loads the same address again, does what they are asked for, and is connected.

`findings.test.ts` replays each finding, and both forms of the limit's `LimitSendsLate`, on the real
routes. It passes while the code does what is said of it here.

What has no such tie:

- The faults of GitHub and of the store (`github`, `lost`, `store`) are in no meeting but the two above, and an app is
  deleted (`gone`) only before a meeting begins. `broken.test.ts` and `findings.test.ts` have one path for each. What else the model
  says of them is compared with the code by reading.
- The liveness rule as such. A test sees ends, and not that there always is one.

## Every await and every guard

These are all awaits of the two files that reach the store, the host or GitHub, all conditions that
guard a write, and what fails when the line is changed. "Meeting" is a test of `conformance.test.ts`
by its name; the other names in quotation marks begin a test of `broken.test.ts`. `Broken...` is a config,
and its switch is in the `.tla` file with the line. For a guard, the test named was seen to fail with the
line taken away or turned round. A condition with several parts has a row for each part, or one row that names
them, and each part was taken away by itself. For an `await` that guards nothing, the tests named go through it and stop there.
"Read only" means that no test fails without the line, and gives the reason.
What is in no action is under "Left out".

### `runs.ts`

| Line | What | Action | What ties it |
| --- | --- | --- | --- |
| 215 | which family a wake-up is of | none | left out: other connections |
| 250, 251 | `tradeLeft`: the version and the record of `#trade` | `FindsTradeFree`, `HoldsOther`, `FindsTradeBusy` | the meetings with two runs |
| 252 | there is no trade | `FindsTradeFree` | every test with a return |
| 253 | ... or the one there is of this run | `FindsTradeFree` | "FindsStage" |
| 258, 259 | the try for the run of the trade | `HoldsOther` | `BrokenTradeNotWaitedFor`, `BrokenDeadTradeWaitedFor`; "BrokenEndsAnyTrade" |
| 261 | the step of that run is ended first | `FreesOther` | `BrokenOtherNotEnded`; "HalfStoreFails" of `findings.test.ts` |
| 265 | who has lost the run by then looks for the trade again | `FreesOther` | `tests/kernel-bind/routes-over.test.ts`, "a run that takes its trade for free loses the run of the one before", for `alone`. `tests/kernel-bind/routes-kept.test.ts`, "whoever loses the run of a trade", has it come through `noTrade`, and passes without the line |
| 265 | ... and any other error ends the request | none | `tests/kernel-bind/routes-kept.test.ts`, "a store that fails as the step of another run is ended" |
| 267 | the lease is given back | `FreesOther` | every test of `broken.test.ts` with two runs |
| 262 | the version that is answered is the one from before the lease was tried | `FreesOther`, `TakesTrade` | `BrokenTakesOverAnyTrade`; "BrokenTakesOverAnyTrade" |
| 270, 271 | the end of patience, and the moment between | `FindsTradeBusy` | `BrokenTradeNotWaitedFor`; "FindsTradeBusy" |
| 285 | `noTrade`: the version alone, for a return that puts nothing | as 250 to 271 | "FindsTradeBusy" |
| 308, 309 | nothing is put where another trade is out | `FindsTradeBusy` | `BrokenNotAlone`; "BrokenTakesAnyTrade" |
| 312-318 | a trade of the own run is taken only with the lease of that run | `AsksForItsLease` | `BrokenTradeOfTheNextTaken`; "FindingOldCaller" of `findings.test.ts`; `tests/kernel-bind/routes-trade.test.ts`, also where the lease is asked for before the trade is read |
| 312 | ... and only there it is asked for | none | read only: it saves one transaction in every other trade |
| 319 | the trade is put, over the version that was read | `TakesTrade` | `BrokenTakesAnyTrade`; "BrokenTakesAnyTrade" |
| 323 | the work | the actions of `convertManifest` | below |
| 326, 327 | the version and the record, at the end | `EndsTrade` | "EndsTrade" |
| 328 | only its own trade is deleted, over the version that was read | `EndsTrade` | `BrokenEndsAnyTrade`; "BrokenEndsAnyTrade" for the id, "EndsTrade" for the version |
| 331 | a trade that was left is not ended | `EndsTrade` | `BrokenUnkeptTradeEnds`; "FindingStoreFails" of `findings.test.ts` |
| 331 | an end that fails is forgotten | none | read only: the trade stays as if its caller had died before 328 (`CallerDies`) |
| 401 | the record of a run | `LooksUpLatest`, `ReadsRun`, `AsksIsCurrent` | every meeting |
| 408, 409 | the runs along `next` | `ReadsRun` | `BrokenNextNotFollowed`; "FindingHandOver" of `findings.test.ts`. That they are followed to the last one: `BrokenNextFollowedOnce`; "BrokenNextFollowedOnce" |
| 414-419 | the run is of this session | `ReadsRun` | `BrokenAnySession`; meeting "a return with another's state" |
| 415, 416 | ... and there is one, of this person | none | "OnlyOwnRuns". No action: other people are left out |
| 421 | the host is asked | `AsksConfiguration`, `AsksPolicy` | below, `admitRun` |
| 430-433 | a refusal is an answer, any other error is none | `Refused` in the model | "BrokenLapsedLeft"; the error: read only, an error ends the request before anything is written |
| 442-448 | another caller has the run | `FindsItLost`, `FindsBusy` | meeting "a return given up on, and another run's return" |
| 463 | who will not ask again waits while the run is busy | `FindsBusy`, `Holds` | meeting "a return given up on, and another run's return" |
| 463 | ... and no longer than that, or than five seconds | `FindsBusy` | every test waits without end where one that is not busy is asked again |
| 478 | the host's configuration | `AsksVersion` | `HostWavers`; meeting "a beginning and another configuration" |
| 479, 482 | `latest` and its run | `LooksUpLatest` | meeting "two beginnings" |
| 484 | only a run of this configuration is gone on with | `LooksUpLatest` | read only: `admitRun` makes the same comparison for that run a moment later (281, 303) |
| 487 | the last run may be refused, and another begun | `AsksConfiguration`, `AsksPolicy` for "Last" | meeting "a beginning after a refused run, and a host that moves on and allows" |
| 488 | the last run goes on | `Holds` and what follows | meeting "a return and a beginning" |
| 490, 491 | the last run was admitted, and has answered | `Then` in the model | read only: 488 sets `ended` where it was admitted, and nowhere else, so each says what the other does |
| 492 | one that is connected is followed by a new one | `Then` in the model | `BrokenEndedAnswered`; "BeginReplacesEnded" |
| 493 | ... and one that has failed | `Then` in the model | `BrokenEndedAnswered`; "GivesUp" |
| 509 | the host is asked for the new run | `AsksConfiguration`, `AsksPolicy` for "New" | meeting "a beginning and a refusal" |
| 510 | `ready` | none | left out: it recalls the account the person named |
| 525-527 | the record of the last run is read before `latest`, as in `handOver` | `Creates` | `tests/kernel-bind/routes-session.test.ts` on PostgreSQL, where the other order has two callers wait for each other |
| 526 | ... where nobody could ask whether it is over: `ended === undefined` | `Creates` | `tests/kernel-bind/routes-next.test.ts`, "a run that is over" |
| 531-537 | that run is given the new one as its next | `Creates` | `BrokenRefusedNotFollowed`; "FindingConfigReturns" and "FindingRefusedOnce" of `findings.test.ts` |
| 515-521 | the last run is looked at once more, and where it is over no longer all begins again | `Creates` | `BrokenBeginLooksOnce`; `tests/kernel-bind/reopened.test.ts`, "however a beginning and a look at it meet" |
| 529, 530 | the new run, over the `latest` that was read | `Creates` | `BrokenLatestNotCompared`; meeting "two beginnings" |
| 542, 543 | who was too late looks again | `Creates` | meeting "two beginnings" |
| 546 | the new run goes on | `Holds` and what follows | meeting "two beginnings" |
| 610-612 | `handOver`: the record of the run | `HandsOver` | meetings "with an app there"; that there is one: read only, no run is ever deleted |
| 614-617 | one that has a next is not given another | `HandsOver` | `BrokenHandedOverTwice`; meeting "a page twice, with an app there" |
| 619-624 | one that does not wait for the request the caller has seen stays | `HandsOver` | `BrokenEndedHandedOver`; "FindingHandOver" of `findings.test.ts` for a page and a return. For an account that is named, and for a run that waits for something else by now: `tests/kernel-bind/routes-next.test.ts` |
| 620 | ... where the caller has seen one | none | left out: the runs of OAuth hand over one that is over, and name no request then. `tests/kernel-bind/oauth-expired.test.ts` has tests that fail. For a run that waits: `tests/kernel-bind/oauth-handover.test.ts` |
| 636 | the new run takes the place in `latest` | `HandsOver` | `BrokenLatestLeftBehind`; "BrokenNextFollowedOnce" |
| 626-634 | a run that is not the last one is given that one as its next, and none is made | `GivesWay` | `BrokenGivesWayToNew`; `tests/kernel-bind/reopened.test.ts`. `HandsOver` leaves it out: a page and a return have looked for the last run just before |
| 560-564 | ... where it is of the same configuration | `Since` in the model | read only: no config has a host that moves beside a run that is opened again |
| 636 | the place is given to the new one only where it is this one's | `HandsOver` | read only, for these routes: a run that is not the last one gives way before that, unless that one is of another configuration |
| 579-590 | `lastOf`: whoever finds that a run waits for the person looks for the last one of its session, until there is none | `LooksForLast`, `GivesWay` | `BrokenLastNotLookedFor`; `tests/kernel-bind/reopened.test.ts` |
| 610-646 | ... all of it in one transaction | `HandsOver` | `BrokenHandOverInTwo`; meetings "a page that dies, with an app there" and "a return that dies, with an app there"; "CallerDies" |
| 639-644 | the two records, over the revision that was read | `HandsOver` | the store refuses the put otherwise; meeting "a page twice, with an app there" |
| 648 | who was too late looks again | `HandsOver` | "ServesPage, HandsOver" |
| 667, 668 | an answer is for the request that is open | `TakesAnswer` | read only: `run.ts` compares the request again as it takes the answer |
| 672 | the action is one of the request | none | read only: it ends the request before anything is written |
| 685-689 | `stateFor`: a request has one state | `ServesPage` | "ServesPage" |
| 691-704 | the state and its hand-off, over the revision that was read | `ServesPage` | the store refuses the put otherwise; meeting "a return and its page" |
| 685-707 | ... both in one transaction | `ServesPage` | "CallerDies" |
| 709 | who was too late looks again | `ServesPage` | "ServesPage, HandsOver" |
| 723 | `keepHandOff` | none | left out: GitHub's routes do not call it |
| 734 | the state has the form of one | none | read only: no hand-off is kept for any other (738) |
| 738 | the hand-off of a return | `ReadsRun` | the meetings with a return |
| 748, 750 | who asks, and how often | none | left out: before a run is looked up |
| 773 | the run of an address, and whether it is admitted | `ReadsRun` | "BrokenAnyConfig" |
| 780, 781 | the run of a wake-up | `AsksIsCurrent` | meetings with a wake |
| 782 | ... is of this person | none | "OnlyOwnRuns". No action: other people are left out |
| 793 | its configuration is there still | `AsksIsCurrent` | `BrokenWakeAsksNobody`; "BrokenLapsedLeft" |
| 794 | `lapsed`, where it is not | `RefusedWake` in the model, `Abandons` | `BrokenLapsedLeft`; "BrokenLapsedLeft" with a configuration that is gone |
| 797 | the record of the wake-up | none | left out: `wakes.ts`. It is of the wake-up alone, and no other action reads it |
| 798, 799 | the host is asked, and the run goes on | `AsksConfiguration`, `AsksPolicy` for "Wake" | `BrokenWakeAsksNobody`; "BrokenLapsedLeft" |
| 800 | `lapsed`, where the host refuses | `RefusedWake` in the model, `Abandons` | `BrokenLapsedLeft`; "BrokenLapsedLeft" with a run that the host refuses |

### `routes.ts`

| Line | What | Action | What ties it |
| --- | --- | --- | --- |
| 150, 151 | the version of the note and the note | `NotesCode`, `GivesCodeUp` | `tests/kernel-bind/routes-given-up.test.ts`, "an app is given up or used, and never both" |
| 152 | what a note says stays: `noted === !isSent` | `NotesCode`, `GivesCodeUp` | `BrokenGivenUpCodeSent`; the same test, and "each of its returns is told so" |
| 153 | a note is put only over the version that was read, and otherwise looked at again | `NotesCode`, `GivesCodeUp` | the same test, and "where the two of them give its code up at once" |
| 206-215 | one vault for each configuration | `app`, `trade`, `code` have one place for each | "Configs" |
| 218-221 | a code for each session | `code` | "EndsStep", "LooksBeforeTrade" |
| 226 | the account the person named | none | left out: naming the account |
| 230-234 | the four ways into the vault | the action of each caller | they pass on what they are given |
| 240 | the account of the run | `LooksForInstallation` | read only: it does not change where the host names it |
| 247 | whether the host allows an account | none | left out: naming the account |
| 305, 311 | the configuration, for a wake-up | `AsksIsCurrent` | as `runs.ts` 793 |
| 306-310 | ... or both answers, from a host that gives them at once | `AsksIsCurrent` | `tests/kernel-bind/routes-next.test.ts`, "a host that gives both answers at once" |
| 319, 320 | the first question: the configuration of the host is that of the run | `AsksConfiguration` | `BrokenAnyConfig`; `tests/kernel-bind/routes-next.test.ts`, "a run whose configuration is gone is not gone on with" |
| 319 | ... which a host with `admission` is not asked | `AsksConfiguration` | `tests/kernel-bind/routes-next.test.ts`, "a host that gives both answers at once" |
| 267, 322 | the account the person named | none | left out: naming the account. Not awaited where the host names it |
| 280, 281 | both answers in one: the policy refuses | `AsksConfiguration` | `ClosedHostMovesOn`; `tests/kernel-bind/routes-host.test.ts` |
| 286 | the policy | `AsksPolicy` | `BrokenPolicyNotAsked`; meeting "a return and a refusal" |
| 287, 289 | the configuration once more, after the policy, and it is that of the run | `AsksConfiguration` with "again" | `BrokenHostNotAskedAgain`; "FindingHostMovesOn" of `findings.test.ts`; `tests/kernel-bind/routes-host.test.ts` |
| 296 | the same for an account that is named | none | left out: naming the account |
| 329, 348, 349 | whether there is an app | `ReadsApp`, `LooksForApp` | meeting "two returns" |
| 340-342 | GitHub's word for the app that was read | `LooksBeforeTrade`, `LooksForApp` | "BrokenNothingKept", "LooksBeforeTrade" |
| 408 | the app that is taken in place of a trade | `TakesExisting`, `Keeps` | `ReachSparedGone`; meeting "two returns" |
| 444 | all of it alone, under the lease of the run | `FindsTradeFree` to `EndsTrade` | `BrokenNotAlone`; "BrokenTakesAnyTrade" |
| 445, 446 | ... and with the step of a lost run ended first: `ends` | `FreesOther` | `BrokenOtherNotEnded`; `tests/kernel-bind/routes-kept.test.ts`, "a run that has its code already" |
| 411 | the version of `app` | `ReadsVersion`, or `LooksBeforeTrade` | meeting "a return given up on, and another run's return" |
| 414 | the look | `ReadsApp`, `LooksBeforeTrade` | `BrokenAppNotLookedFor`; "BrokenEndsAnyTrade" |
| 415-417 | GitHub does not say, so nothing is sent | `LooksBeforeTrade` | "LooksBeforeTrade" |
| 419-421 | there is one, so nothing is sent | `TakesExisting` | `BrokenAppNotLookedFor`; "BrokenEndsAnyTrade"; meeting "two returns" that it is noted |
| 428, 429 | the code is sent | `Sends` | every meeting with a return |
| 418 | the end of the step may replace what was there before the look: `got.over` | `Keeps`, `TakesExisting` | `BrokenEndOverAnything`; "FindingGoneApp" and "FindingKeptAppReplaced" of `findings.test.ts` |
| 418 | ... which is that from before the look, also where the look found an app (419) | `Keeps`, `TakesExisting` | `tests/kernel-bind/routes-over.test.ts`, "the end of a trade does not replace an app that was kept as the look before it ended" and "the end of a return that took an app" |
| 425 | the code is noted before it is sent | `NotesCode` | `BrokenNotUsedNotAsked`; `tests/kernel-bind/routes-told.test.ts`. That it is noted first: `tests/kernel-bind/routes-kept.test.ts`, "a code that the store has not noted" |
| 425, 426 | ... and is not sent where it was given up: the run asks for an app again, or looks for one | `NotesCode` | `BrokenGivenUpCodeSent`; `tests/kernel-bind/routes-given-up.test.ts` |
| 432, 378 | the app is kept, over the version from before the look | `Keeps` | `BrokenAppKeptLate`, `BrokenKeptOverAnything`; "FindsStage" that it is kept, meeting "a return given up on, and another run's return" for the version |
| 379-383 | ... or, where that is refused, over nothing or over an app that GitHub does not know, if GitHub has just given it: `isNew`. GitHub is not asked about it, as it may not know it yet, or its answer may be lost | `Keeps` | `BrokenNothingKept`, `BrokenNewAppAsked`; "BrokenNothingKept"; `tests/kernel-bind/routes-over.test.ts`, "an app that GitHub has just given"; `tests/kernel-bind/routes-unsaid.test.ts`, "a new app is not given up"; `tests/kernel-bind/routes-between.test.ts` for the version that is read first |
| 383 | ... or if GitHub knows it, for an app that the end of a step stores: that one may be what was dropped | `Settles`, `FindsStage`, `FreesOther` | `BrokenLeftAppDropped`; `tests/kernel-bind/routes-lost.test.ts`; `tests/kernel-bind/routes-kept.test.ts`, "the next caller of a run does not store an app that was dropped since". One that this caller has made itself `apply` in `run.ts` stores there |
| 374, 383 | ... also where GitHub does not say, as no other one works | `Settles`, `FindsStage` | `tests/kernel-bind/routes-over.test.ts`, "an app that was staged is kept where nothing is"; `tests/kernel-bind/routes-unsaid.test.ts`, "an app that a lost caller had staged beside a deleted one is kept" |
| 381 | another app is there that GitHub knows, so that one is used | `Keeps` | `BrokenKeptOverAnything`; "FindingKeptAppReplaced" of `findings.test.ts` |
| 381 | ... where there is one: `there !== undefined` | `Keeps` | read only: `isUsable` says no of none. The compiler asks for it |
| 373, 439 | where GitHub does not say, the trade is left to the end of the step, which asks once more: `isTriedAgain` | `Keeps` with the fault "github" | `BrokenSilentLookDecides`; `tests/kernel-bind/routes-unsaid.test.ts`, "a new app is not given up" and "a run whose app waits for GitHub's word" |
| 374, 489 | ... and where it is silent then too, the app there stays, and the request goes on | `Settles`, `FindsStage`, `EndsLeft` with the fault "github" | `LimitSilentTwice`; `tests/kernel-bind/routes-unsaid.test.ts`, "an app that is there stays where GitHub says nothing of it twice"; `tests/kernel-bind/routes-kept.test.ts`, "an app that is there stays" |
| 381 | ... and one that GitHub does not know gives way | `Keeps`, `EndsStep` in the model | `BrokenGoneAppStays`; `tests/kernel-bind/routes-kept.test.ts`, "a deleted app that is stored once more" and "a deleted app gives way to one that GitHub has just given" |
| 383 | ... for an app that a lost caller had staged only where GitHub does not say no to that one | `EndsStep` in the model | `tests/kernel-bind/routes-unsaid.test.ts`, "an app that a lost caller had staged beside a deleted one", for one that is deleted too and for one GitHub says nothing of |
| 436 | what was got is used where it was kept, and the other one where not | `Keeps` | "FindingAppGivenUp" of `findings.test.ts`; `tests/kernel-bind/routes-over.test.ts`, "a trade that finds another app in use" |
| 439 | the store has failed, so the trade is left to who has the run next: `leave` | `Keeps` with the fault "store" | `BrokenUnkeptTradeEnds`; "FindingStoreFails" of `findings.test.ts` |
| 438, 488 | ... and the end of the step does not ask GitHub about the new app either: `got.isNew` | `Settles` | `tests/kernel-bind/routes-unsaid.test.ts`, "a deleted app gives way to a new one that the store did not keep at once" |
| 440 | ... and what was got is used | `Keeps` | "Keeps" |
| 474-479 | the version of `app` that the end of a step names is `got.over` | `Stages` | `BrokenEndOverAnything`; "FindingGoneApp" of `findings.test.ts` |
| 476 | ... of `app` alone: `name !== "app"` | none | read only: once `got.over` is there, `commit` in `run.ts` asks for the version of `app` before any other, as it is the one value the step makes |
| 477 | ... and once | `EndsStep` in the model | `tests/kernel-bind/routes-kept.test.ts`, "the end of a trade is over where its app was deleted" |
| 481 | the other values are stored as they are: `name !== "app"` | `Settles` | every test in which a trade ends |
| 481 | ... and so is an app that is to replace nothing: `over === undefined` | none | read only: each stage names a version for every value |
| 486 | an app that is there already is not stored again | `Settles`, `FindsStage` | `tests/kernel-bind/routes-kept.test.ts`, "an app that is there is not stored once more" |
| 487-490 | the end of a step stores its app only as 378 to 383 say | `Settles`, `FindsStage` | `BrokenGoneAppStays`; `tests/kernel-bind/routes-kept.test.ts`, "a deleted app gives way to one that the store did not keep at once" |
| 509 | `advance` | the actions from `Holds` to `LetsGo` | `verification/kernel/` |
| 555, 556 | `endsStep`: the other run and its journal | `FreesOther` | "HalfStoreFails" of `findings.test.ts` |
| 559 | there are both | none | read only: a run that has put a trade has a record and a step, and neither is ever deleted. The compiler asks for it |
| 560 | a run that waits for its person is left as it is | `FreesOther` | `tests/kernel-bind/routes-kept.test.ts`, "a run that waits for its person" |
| 564 | nothing is begun for the other run | `FreesOther` | `tests/kernel-bind/routes-kept.test.ts`, "a run whose step was ended by another one" |
| 565, 570 | its step ends, with the lease of that run | `FreesOther` | `BrokenOtherNotEnded`; "HalfStoreFails" of `findings.test.ts` |
| 572 | any other error is one | `FreesOther` | `tests/kernel-bind/routes-kept.test.ts`, "a store that fails as the step of another run is ended" |
| 543 | `remember` | none | left out: naming the account |
| 621-626 | `recall` | none | left out: naming the account |
| 646, 691 | the body of a request | none | left out: before a run is looked up, or before it goes on |
| 647, 650 | `begin` and the host's configuration | as `runs.ts` 478-546 | there |
| 659, 660 | `recall` | none | left out: naming the account |
| 678-683, 698-700 | `chosenTarget` | none | left out: naming the account |
| 693 | the request that is open | `TakesAnswer` | as `runs.ts` 667, 668 |
| 702-704 | an action that is done at GitHub is no answer | none | read only: it ends the request before anything is written |
| 706 | the answer, for a cancel | `TakesAnswer` | meeting "a return and a cancel" |
| 714-724 | a run that goes on once the account is named | none | left out: naming the account |
| 744 | the run goes on before its page | `Holds` and what follows | meeting "a return and its page" |
| 747 | it is busy | `FindsBusy` | meeting "a return and a page, with an app there" |
| 748 | the run asks for something | `Then` in the model | meeting "a page and a cancel, with an app there" |
| 770 | it asks for the account | none | left out: naming the account |
| 754 | the look before the page | `LooksForApp` | meeting "a page twice, with an app there" |
| 755, 756 | GitHub does not say | `LooksForApp`, `Silent` | "LooksForApp" |
| 758, 759 | there is one, so the run is handed over, if it waits for this request still | `HandsOver` | meeting "a page twice, with an app there" |
| 764, 786 | the state of the hand-off | `ServesPage` | as `runs.ts` 685-709 |
| 774 | the app whose address it is | `ReadsAddress`, or `LooksForApp` | "FindingGoneAddress" of `findings.test.ts` stops before it and behind it |
| 776 | there was no app to go to, whatever is there by now: `app === undefined` | `ReadsAddress` | "ReadsAddress" |
| 777 | ... or GitHub does not know it | `LooksForApp` | `BrokenInstallNotLookedFor`; "BrokenNothingKept" |
| 777, 341 | ... that very app, and not the one there is by then | `LooksForApp` | `BrokenAddressNotAsked`; "FindingGoneAddress" of `findings.test.ts`; `tests/kernel-bind/routes-host.test.ts` |
| 777 | where GitHub does not say, the person goes there | `LooksForApp` | "LooksForApp: the person is sent to install the app" |
| 779 | the run is told that the app is gone | `TakesAnswer` | "BrokenNothingKept" |
| 779, 780 | the person goes back, also where the run is busy | `Then` in the model, with "back" | meeting "a page to the installation of an app that is gone, and a look" |
| 813 | the run of a return, along `next` | `ReadsRun` | meeting "a return and a page, with an app there" |
| 814 | whether it is admitted | `ReadsRun`, `AsksConfiguration`, `AsksPolicy` | meetings "a return with another's state", "a return and a refusal" |
| 815-818 | the run goes on before the return is looked at | `Holds` and what follows | the meetings with a return |
| 821 | it is busy | `FindsBusy` | meeting "one return twice" |
| 824, 826 | the return is for the request that is open: `late` | `Then` in the model | `BrokenOldReturn`; meeting "a return for a request that is over, and a look" |
| 826 | ... or the open request is for an installation: `operator === "installApp"` | `Then` in the model | `BrokenOldReturn`; the same meeting, where the run asks for an app again |
| 826 | ... and the late return is from one too: `handOff.operator === operator` | `Then` in the model | `BrokenLateReturn`; "BrokenLateReturn" |
| 826 | such a late return is taken for the request there is now | `Then` in the model | meeting "a late return from the installation, and a look" |
| 831-834 | what is seen, or GitHub does not say | `LooksForApp`, `LooksForInstallation`, `Silent` | "LooksForApp" |
| 836 | the run is told | `TakesAnswer` | every meeting with a return |
| 836 | ... where there is something to tell: `seen &&` | `Answer` "not confirmed" | read only: without an outcome `run.ts` (1439) takes nothing, and the run waits for the same request, which 822 finds |
| 837 | it is busy | `FindsBusy` | meeting "a return given up on, and another run's return" |
| 838 | nothing was taken, as GitHub does not have it | `Answer` "not confirmed" | meeting "an installation GitHub does not have, and a look" |
| 838 | ... or as the run still waits for the same request | none | read only: no way there was found. Each outcome that `observe` gives is one of its step, so `run.ts` (1406-1409) ends the request that it is for, by the answer or by its hour, and the next one has another id. A caller that cannot do that is told that the run is busy |
| 851 | the hand-off | `ReadsRun` | as `runs.ts` 738 |
| 853 | ... is of the first step | `ReadsRun` | meeting "a new app with the state of an installation, and a look" |
| 854, 855 | there is a code, and it has the form of one | none | no action: it ends the request before anything is written. `tests/kernel-bind/routes.test.ts` has a test that fails for the form, and the form asks for a text |
| 886 | another trade is out, so the code is not taken | `FindsTradeFree`, `HoldsOther`, `FindsTradeBusy` | "FindsTradeBusy" |
| 889 | the look before the code is taken | `LooksForApp` | "LooksForApp" |
| 894 | the return may have come twice | `Holds` with "again" | meeting "one return twice" |
| 894, 895 | the person goes back, also where the run is busy | `Then` in the model | meeting "a return and a page, with an app there" |
| 898 | the run is handed over, if it waits for this request still | `HandsOver` | meeting "a return and a page, with an app there" |
| 152, 873 | ... which the person is told only while the vault has an app: `holds`, asked right before the put | `LooksBeforeTold` | `tests/kernel-bind/routes-kept.test.ts`, "nobody is told that their app is not used"; `tests/kernel-bind/routes-given-up.test.ts`, "nor is it given up where no app is there any more" |
| 869 | ... and their code was sent by nobody | `GivesCodeUp` | `BrokenNotUsedNotAsked`; `tests/kernel-bind/routes-told.test.ts` |
| 869 | ... and is given up, so nobody sends it later | `GivesCodeUp` | `BrokenToldWithCodeLeft`; `tests/kernel-bind/routes-given-up.test.ts` |
| 899 | the person is told that their app is not used | `NotUsed` in the model | meeting "two returns"; `tests/kernel-bind/routes-told.test.ts` |
| 902-904 | ... also by a return whose code was taken, and not traded | `NotUsed` in the model | meeting "two returns"; `tests/kernel-bind/routes-told.test.ts` |
| 911, 912 | the hand-off of an installation | `ReadsRun` | the meetings with an installation. Where there is none, the answer is left to the other path |
| 913 | ... is of the second step | `ReadsRun` | meeting "an installation with the state of a registration, and a look" |
| 917 | an owner has to approve it | none | left out; `tests/kernel-bind/routes.test.ts` has a test that fails |
| 918 | ... which is no answer to a later request | none | left out; `tests/kernel-bind/handover.test.ts` has a test that fails |
| 921 | the number has the form of one | none | read only: GitHub is asked about it either way (926) |
| 922, 923 | the app and the account | `LooksForInstallation` | the meetings with an installation |
| 924 | there are both | `LooksForInstallation` | read only: without an app there is nobody to ask GitHub as, and the account is always there where the host names it. The compiler refuses the call without either |
| 926 | GitHub's word for the installation | `LooksForInstallation` | meeting "an installation GitHub does not have, and a look"; "LooksForInstallation" for one of another app |
| 668 | a look goes on with the run once | `Holds` and what follows | the meetings with a look |

## Findings

All ten are closed. `findings.test.ts` takes the path of each but the last two, and shows that it leads nowhere.
`tests/kernel-bind/routes-app.test.ts` (4, 5 and 6), `tests/kernel-bind/routes-told.test.ts` and `tests/kernel-bind/routes-given-up.test.ts` (9), and `tests/kernel-bind/reopened.test.ts` (10), stop two requests at every
turn around that path. Each `Finding...` config
holds, and a `Broken...` config takes the repair away. Each needs a rare order of
events. None strands anybody: `NobodyIsStranded` holds with each of their causes among
what goes wrong (the configs whose names begin with `Stranded`).

An ordinary connection, from its beginning to the token, takes 258 transactions of the store and 5 calls to GitHub. It was 251
before findings 4, 5, 6 and 9 were closed. The note of the code is three more, and the end of the trade reads no version of `app`. Finding 10
is five more: each answer that asks the person for something looks for the last run first.

**1. Closed: a slow page handed over a run that had ended.** `FindingHandOver`, `handOver` in
`runs.ts`. The page `/human` finds that the run asks for an app and that the person has
one, and asks GitHub about it. In another tab the person cancels the run and begins
again. A `handOver` that looks only for a `next` makes a third run in place of the first then, and the second and the
third are both open (`BrokenEndedHandedOver`). A return that finds an app of another run calls `handOver` too
(`FindingHandOverReturn`), and so does an account that is named. So `handOver` is given the request that
its caller has seen open, and reads the journal of the run in its transaction. Where the run does not wait for that
request any more it stays as it is, and the person goes back to its address.

The other connections name no request: they hand over a run that has connected, once its token is over. An old
tab of such a run can still begin a run beside a newer one. That is outside this model.

**2. Closed: a run that was refused came back beside the next one.** `FindingConfigReturns` and
`FindingRefusedOnce`, `begin` in `runs.ts`. Where the last run is not admitted, or is of another configuration, `begin`
replaces it in `latest`. If it leaves it at that, a configuration that is rolled back (`v1`,
`v2`, `v1`) admits the first run again beside the one begun since, and so does a policy that
refuses the first question of a beginning and allows the second (`BrokenRefusedNotFollowed`). So the
transaction that begins a run gives the last one a `next`, the new one. A run that was
found to be over is left as it is, and its address says how it ended.

**3. Closed: a caller that was given up on ended the trade of the next one.** `FindingOldCaller`,
`alone` in `runs.ts`. A caller says nothing for 60 seconds before it looks for a trade. Another
takes over its run, puts `#trade` and is out with the code. The first wakes up and finds a
trade of its own run. If it takes that for its own and ends it, a run of another session
trades while the reply to the first code is still out: two apps (`BrokenTradeOfTheNextTaken`). So a caller that finds a
trade of its own run renews its lease before it takes it. The version of the trade was read before that. So whoever
had the lease then takes only what was there while it had it, and whoever has lost it answers that nothing was done.
That does not stop the first caller from sending its own code late: see "The limit".

`alone` asks for the lease only where its caller hands in `renew`. GitHub's routes and `oauth-runs.ts` do. The trades of
`oauth-runs.ts` are outside this model: `tests/kernel-bind/oauth-trades.test.ts` has them.

**4. Closed: a trade was over though its app was not kept.** `FindingStoreFails` and
`FindingAppDropped`, `convertManifest` in `routes.ts`. Either the store fails as the app is
kept, or the put is refused and nothing is there: an older app was
deleted at GitHub, and while the code was out another run looked for it and dropped its
record. If the trade ends all the same, then until the run writes the app down itself a run
of another session finds no app and trades its own code: two apps (`BrokenUnkeptTradeEnds`). So an app that GitHub has just given is
put once more where nothing is there. Where the store fails, the trade stays until its run is free.

That alone does not close it (`HalfStoreFails`, `BrokenOtherNotEnded`). The caller whose app
was not kept may die once it has staged how the step ended. Its run is free a lease later, and another run takes
over the trade and is out with its code. Then the next caller of the first run finds the stage and stores the first app
(`FindsStage`). So whoever takes a trade over from a free run first ends the step that the run has left, with what is staged for
it or as a step nobody knows the end of (`endsStep`). It asks nobody anything for that run, and leaves
one that waits for its person as it is. The outbox still wakes the run where it would have. Who loses the run while they do so looks for
the trade again (`ClosedStoreFails`, `ClosedAppDropped`).

Three things can go wrong at once: an older app is deleted and its record dropped, the store fails, and the caller is
lost with its app staged. The stage is over the older app, and nothing is there. The app may also be what was dropped, so whoever ends
the step asks GitHub whether it knows it, and stores it then (`ClosedLeftAppKept`, `BrokenLeftAppDropped`; `tests/kernel-bind/routes-lost.test.ts`).
Otherwise it would be lost, though GitHub has it. It does not matter when the record was dropped, before the stage or after it.
Where GitHub does not say, the app is stored: the next look finds out whether it is there. A caller that is lost
before it has staged its app still leaves it to nobody. The same goes for one that lives and was given up on where the
store has failed to keep its app: it stages nothing any more. `GotAppIsKept` looks only at callers that have their run.

The step is ended for a caller that hands in `ends`. GitHub's routes do. `oauth-runs.ts` does not: a trade there gives a token
of the run, and none that another run would find.

**5. Closed: a deleted app was put back over a newer one.** `FindingGoneApp`, `convertManifest` in
`routes.ts` with `commit` in `run.ts`. A run keeps its app and ends the trade. The person
deletes the app at GitHub, and a run of another session makes and keeps a second one. If the
end of the first trade reads the version it replaces as the end is staged, it stores the deleted app over the second one, and the
person is asked to make a third (`BrokenEndOverAnything`).

The same end would replace an app with nothing deleted, where two things go wrong
(`FindingKeptAppReplaced`). A caller is given up on while it is out with its code. The next one trades
a second code, and the store fails as it keeps that app. The first caller now keeps its own app,
which is in use. The end of the second trade would store the second app over it.

So the end stores its app only over what was there before the look that led to it: `vaultOfRun` answers `commit`
with that version. Where the app is there already, it is not stored again (`ClosedKeptAppReplaced`).

**6. Closed: an app was given up for a deleted one that was stored once more.** `FindingAppGivenUp`,
`convertManifest` in `routes.ts` with `apply` in `run.ts`. This is the other order of finding 5. A run
has kept its app and ended the trade, and has not written its end. The person deletes the app at
GitHub. A run of another session looks, finds no app that works, and trades its code. If the end of the
first run stores the deleted app again, that gives the record a new version, so the put of the second
run is refused, and it finds the deleted app and takes that one for its own. The same happened where the caller of the first
run had died with its end staged or journaled, and the next caller of that run stored the app (`FindingLeftAppGivenUp`; `ReachLeftGone` shows that the
case still comes). The end of a kept app has an old version now, and stores nothing.

Two ways are left on which a deleted app is stored again. Where its record was dropped before the end of its step, the caller that has made
it stores it where nothing is, as it cannot tell why that is so (`BrokenGoneAppStays`). Any other one that ends the step asks GitHub first, and
stores it only where GitHub stays silent, which the model leaves out. So a run whose put is refused asks GitHub about
the app that is there. That one gives way where GitHub does not know it (`ClosedGoneApp`).

One lost answer does not give the new app up either (`ClosedGoneAppSilent`; `tests/kernel-bind/routes-unsaid.test.ts`). GitHub is not
asked whether it knows an app that it has just given: that answer may be lost too, or say no as GitHub does not know the app yet
(`BrokenNewAppAsked`). Where GitHub does not say whether it knows the app there, the trade is left to the end of the step
as where the store has failed, and that end asks once more (`BrokenSilentLookDecides`). Where GitHub is silent then too, the app there
stays, as it may be the one in use (`LimitSilentTwice`).

`Keeps` is one step in the model: the put that is refused, the version, the app that is there, the question to GitHub and the
next put. In the code others may come between any two of them. It is one step still, as the version is read
before the app is: the next put is made only if the record is the one GitHub was asked about, and an app that was deleted
does not come back. Read after the question, the version would be that of an app that was kept
meanwhile, and that app would be replaced. No config can tell the two orders apart, so
`tests/kernel-bind/routes-between.test.ts` has a third caller keep an app at every turn between them.

**7. Closed: a refused run was gone on with where the host moved on between its two answers.**
`FindingHostMovesOn`, `admitRun` in `routes.ts`. For each run the host is asked two things: which
configuration it has, and what its policy says. A run was begun under `v1`, whose connection
the host refuses. A request for it comes. The host still has `v1`, so the first answer is yes. Now
the host moves on to `v2`, whose connection it allows, and the policy is asked: yes. At no moment did the host
allow this run (`BrokenHostNotAskedAgain`). So the host is asked for its configuration once more, after its policy.
One that has moved on is found out by that.

One that moves on and back again is not: it has said yes three times (`HalfHostIsAskedAgain`, four moves of
the host during one request). For such a host there is `admission`, an option of `createGitHubRuntime`: it gives the
configuration and the policy's word in one answer, and is asked in place of the other two (`ClosedHostMovesOn`). A
host that has none keeps this limit. It can also close it for itself, by reading: `authorize` is given
the configuration of the run (`configurationVersion`), and can answer for that one. No config has that.

**8. Closed: the person was sent to an app that is gone, though GitHub knows the one they have.**
`FindingGoneAddress`, `human` in `routes.ts`. The page to the installation reads the app from the vault
for its address. If it then has the vault read again for the question to GitHub, a run of another session can make and
keep a new app between the two. GitHub knows that one, and the person is sent to the address of
the old one, where they find nothing (`BrokenAddressNotAsked`). So GitHub is asked about the very app whose address it
is. Where it does not know that one, the person goes back, and their run looks again. Where GitHub does not say
whether the app is there, the person goes to it on purpose, and the rule leaves that out.

**9. Closed: a person was told to delete the app that is in use.** `manifestReturn` in `routes.ts`. A return
whose code was not traded, as there was an app by then, is noted in `spared`, and nothing takes it out. In the end the
person is told: "The app you have just created is not used, and you can delete it at GitHub." If they do, their connection
is gone. By itself that is wrong in four cases (the first three: `BrokenNotUsedNotAsked`):

- The app that was found is gone before the vault is read again: its owner has deleted it, and a page of its run has
  dropped the record. The step has no app to end with, so it ends as `#defect`. The run looks for an app, finds none, and
  the same request trades its own code and keeps its own app (`FindingNotUsedInUse`).
- The return came twice. The first has found an app of another run (870), and its run still waits for the request (875).
  Then that app goes, and the second takes the code, trades it and keeps the app. `handOver` leaves the run as it is, as it does not wait
  for the request any more, and the first answers all the same that its app is not used (880).
- The return came twice, and the app that is found is the person's own. A caller is out with the code and is given up on. The
  second one goes on with the run, finds no app, and begins to trade the same code. Now the first keeps its app, and the
  second finds that one before it sends anything (`FindingNotUsedOwnApp`).
- The return came twice. The second has looked for an app and found none. Then another run keeps its app, and the first finds
  that one. The second hands in the code, and has not sent it when the first tells the person that their app is not used. The app
  that was found is deleted, so the second finds none, trades the code and keeps the app (`FindingToldThenInUse`). At the
  moment of the answer nothing is wrong yet.

A look at the end whether the app that was found is still in the vault closes the first two and not the third
(`HalfNotUsedLooksAgain`). So what becomes of a code is noted in the vault (`#sent:...`, with the digest of
the code), by one compared write, and the first note stays. A caller notes that a code is sent before it sends it. Whoever is to
tell the person that their app is not used looks whether the vault has an app, and right after notes that the code is given up. Where
it was sent, or no app is there, the person goes back to their run instead (`ClosedNotUsedInUse`, `ClosedNotUsedInUseDied`).
A caller that finds its code given up does not send it, and its step ends as one whose code was refused: the run asks for an
app again where there is none. Without the look at what is noted, or without the note of a code that is given up, the last case is back
(`BrokenGivenUpCodeSent`, `BrokenToldWithCodeLeft`). A code that was sent and gave nothing is noted as sent, so a person may
not be told of an app that is not used. A note is never deleted: each connection leaves one.

**10. Closed: a session had two runs that asked its person.** `lastOf` and `begin` in `runs.ts`. A run that is over is
opened again once what it got is gone (`docs/kernel.md`, "A run is over when its journal says so"). The model took such a
run to stay over, so `OneOpenRun` held in it, and not at the routes. A person is connected, begins again, and has a second
run. Then their app is deleted at GitHub. Whoever loads the address of the first run opens it again, and it asks for an app
beside the second (`BrokenLastNotLookedFor`). So whoever finds that a run waits for the person looks for the last run of its session. Where
that is another one, the first is given it as its next, and it is the one that is answered (`FindingReopened`, `ClosedReopened`, `ClosedReopenedDied`). The person is connected in the end
(`StrandedReopened`). By
itself that is not enough (`BrokenBeginLooksOnce`): `begin` finds the last run over, somebody else opens it again and is asked for
an app, and `begin` adds a run. So it looks again in the transaction that would add it, and goes on with the last run instead.

A run is open beside the last one for as long as it takes to look, and longer where the caller that has opened it dies. Nobody
is told of it: the next one who asks for it is answered for the last one. So these configs have `AskedForLastRun` in place of
`OneOpenRun`, which is about what the store has. All others keep `Reopens` as it is, FALSE, and are about runs that stay over.

## The limit

A caller that is given up on is not stopped by it. It lives, and does what it was about to do without
a look at its lease. GitHub knows nothing of leases. So with such a caller `OneTradeAtATime` and `NoSecondApp`
cannot hold, whatever the code compares (`LimitGivenUpOn`). It
comes in two forms:

- **It has sent its code** (`LimitStalled`). Its reply comes after the next caller has looked. It keeps its app
  late, and two apps are made. No caller can tell that this will happen.
- **It has not sent its code yet** (`LimitSendsLate`). It has taken the trade and found no app, and sends the code while the next
  caller is out. Where that one is of the same run it is the same code. GitHub trades it once and
  refuses the other, and where the one refused is of the caller that has the run, the person is
  asked for an app again, though there is one. Where the next caller is of another run there are two
  codes, and two apps. In the replay these are the callers given up on before transactions 50, 51 and 52 of their request. A
  look at the lease right before the code is sent would leave less time for this, and not none.

`KeptAppStays` holds there (`TradesStalled`), so the app that was
kept first is the one in use, also where the store fails as well (`ClosedKeptAppReplaced`).

One limit is of GitHub, and not of a caller (`LimitSilentTwice`). A new app cannot be kept at once, as another one is there,
and GitHub does not say, twice, whether it knows that one. The run cannot tell whether it is in use, so it stays, and the new
one is given up. Where the one there was deleted, the person is asked to make an app once more.

A host that moves on and back again while it is asked can be mistaken for one that allows the run, unless it gives both
answers at once: see finding 7.

## Assumptions

- The store's transactions are serializable, and a lease is given to one caller at a time
  (`verification/persistence/`).
- The vault follows the journal of a run (`verification/kernel/`).
- GitHub trades a code once, and answers a second try with a refusal.
- GitHub knows an app by the time another caller asks about it. What it does not know is taken for deleted, unless
  that caller has just made it. An app of another caller that GitHub took longer to know than that would be replaced.
- A caller that waits may give up at any time.
- A person makes one app from each page. Nothing stops them from sending the page twice, and then two codes come
  back for one request. The run takes the one that comes first. The other return is answered with the way back to
  the run, and nobody says that its app is not used ("MakesApp"). No rule breaks by it (`TradesTwoApps`).

## Left out

- Two more ways to end a run as failed: the person says that they may not create apps
  (`notPermitted`), and GitHub says that an owner has to approve the installation
  (`setup_action=request`, `approvalRequested`). To the runs they are what a cancel is. A person
  who waits for an owner is outside `NobodyIsStranded`.
- How `lapsed` abandons a run, beyond what `wake` needs of it: `credential-routes.ts` is not modelled. One
  difference is known: `abandon` deletes what was entered (235) also where another caller has the run, and asks to be
  woken again. The model drops nothing there.
- What goes wrong between the installation and the token. A run whose person has installed the app can rest at
  `mintToken`, or give up there after three tries, as GitHub does not answer. It holds no trade then, and its app and
  installation are in the vault, so the next run finds them. The same holds of a token that ends between the
  end of `mintToken` and `over`: the run looks for the installation again.
- An installation that is suspended or removed at GitHub, other than with its app, and a code that is an hour old.
  GitHub refuses such a code like a used one.
- Naming the account (`#connected`, `chooseTarget`), and an app the host configures.
- A store that fails anywhere but as an app is kept. The request ends with an error there, and to the
  store that is a caller that dies between the same two transactions.
- Tokens that run out, other than with their app (finding 10), an app of the wrong owner, and the details of a rate limit.
- Other people and tenants. They fail the same comparison as another session.
- The checks of a request before a run is looked up, and the other connections that use
  `runs.ts`: which of them a wake-up is for, and `keepHandOff`.
- The record of a wake-up (`wakes.ts`), and that it is woken again. The store keeps one for all work of a run
  too, so a run whose caller has died is woken a lease later. The model has a wake-up of any run that is not over,
  at any time, and so these as well.
- What `begin` does after a connection is made is bounded by `MaxRuns`.
- A run that is opened again beside another session, a host that moves, or a wake-up. The configs of finding 10 have one
  session, and `tests/kernel-bind/reopened.test.ts` has a second one, which drops what is gone.

## The chart

`chart.mmd` is the way of one person with one request at a time (`Chart.cfg`, drawn with
`/statechart` and `view.mjs`). It leaves out steps that stay within one state.
