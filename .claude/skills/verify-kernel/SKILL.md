---
name: verify-kernel
description: "Check a change to the kernel's interpreter and its store against the TLA+ models: leases, stages, claims and the vault in src/kernel/run.ts, the journal, vault and wakes in src/kernel/store/, decide and absorb in src/kernel/policy.ts. Use before you finish any change to src/kernel/run.ts, src/kernel/store/, src/kernel/policy.ts, src/kernel/plan.ts, src/kernel/model.ts, src/kernel/tla.ts, a flow in src/kernel/flows/, or deliverContinuations in src/server/commands.ts; when a change adds a journal entry, a vault key, an outbox entry or a place where a process can die; and for questions about several callers on one run, a step made twice, a value that went missing, a run nobody wakes, or a disagreement between check and TLC."
---

# Verify the kernel's interpreter

`src/kernel/run.ts` (`advance`) moves one run on from its journal. Any number of processes may call it for one run, each may die between any two writes, and the vault may drop a value. Five TLA+ models of what it does around the controller live in `verification/kernel/`, and TLC checks one promise:

> Only one caller has a step of a run out at a time, the vault ends up holding what the journal says it holds, a step is never repeated because a value went missing, a run is over only when its journal says so, and a run that waits or works always has something that will go on with it.

If it breaks, a person gets two apps, two orders or two mails for one consent, is told that they are connected with a token that is gone, or waits for a run that nobody goes on with.

| Model | What it has | Rules |
| --- | --- | --- |
| `Leases.tla` | Several callers, a journal with no lease of its own | `OneStepOut`, `OneOwner`, `OneHandInVault`, `VaultFollowsJournal` |
| `Held.tla` | Several processes, the lease of the run in the store | `HolderCalls`, `OneStepOut`, `HolderWrites`, `HolderStages`, `VaultFollowsJournal` |
| `Stages.tla` | What is staged under no lease: a person's answer, a value found missing | `NothingLeft`, `NamedIsThere` |
| `Wakes.tla` | Entries in the outbox and the passes that deliver them | `NotStranded`, `OldIsLeft`, `OverIsLeft`, `PassCloses`, `Woken`, `AnswerWoken`, `WorkClosed`, `AnswerClosed`, `NothingKept` |
| `Custody.tla` | Values that go missing, facts that go, callers that die | `OneEffect`, `NeverBlank`, `ReportsBelieved`, `Ends`, `NeverLapsed` |

All rules hold today, and no finding is open. `verification/kernel/README.md` says each rule in plain words, maps every action to its function, and gives the bounds and limits. Read the part about a model before you change that model.

A second check goes with them: `second-checker.ts` has TLC and `check` (`src/kernel/model.ts`) answer the same questions about every flow, and any difference fails.

## The models do not read the code

TLC checks the `.tla` files. It never opens a TypeScript file. If you change `run.ts` and run the check without changing the model, the five models tell you about the old code. So the order is always:

1. Decide whether your change touches the verified code (next section).
2. If it does, change the model to say what the code now does.
3. Run the check, and the tests named in the table below.
4. Read the result.

The second checker is different: it reads the declarations, `check`, `decide` and `absorb` as they are now. Only `src/kernel/tla.ts` has to follow the controller by hand.

## Does your change touch the verified code?

Yes, if it changes any of these:

| Code | Model |
| --- | --- |
| `src/kernel/run.ts`: `takesOver`, `starts`, `LEASE_MS`, `proceed` with `write`, `stillLast`, `sweep`, `apply`, `commit` and the main loop, its `catch`; `memoryJournal`, `memoryVault` | `Leases.tla`, `Held.tla` |
| `src/kernel/run.ts`: `enlist`, `delist`, `sweep`, `sweepLost`, `if (mind.pending !== null)` | `Stages.tla` |
| `src/kernel/run.ts`: `inCustody`, `together`, `probe`, `settle`, `unseen`, `isInterrupted`, `resumes` and the `over` entry; `src/kernel/policy.ts`: `decide`, `absorb`, `learn`, `reportStale` | `Custody.tla` |
| `src/kernel/store/journal.ts`: `append`, `hold`, `renew`, `beat`, `release` | `Held.tla`; `append` also `Leases.tla` and `Wakes.tla` |
| `src/kernel/store/vault.ts`: a change over a version | `Leases.tla` |
| `src/kernel/store/vault.ts`: `stage`, and `StoreLease` in `journal.ts` | `Held.tla` |
| `src/kernel/store/wakes.ts`, `workWith`, `answering` and `ended` in `journal.ts`, `ended` of `journalOf` in `src/server/kernel/credential-routes.ts`, `deliverContinuations` in `src/server/commands.ts` | `Wakes.tla` |
| `src/kernel/model.ts`, `plan.ts`, `policy.ts`, `tla.ts`, `src/kernel/flows/` | The second checker |

It also does if it adds, anywhere: a write to the journal, a vault key that starts with `#`, an entry in the outbox for a run, an `await` between a check and what rests on it, or another place that calls an adapter.

To see what changed since the models were last confirmed:

```sh
git diff b21530c8142aa36b85fa80513eb83bfca9c28a00 -- src/kernel/run.ts src/kernel/store src/kernel/policy.ts src/kernel/model.ts src/kernel/plan.ts src/kernel/tla.ts src/server/commands.ts src/server/kernel/credential-routes.ts
```

If git does not know that commit, compare single files with what they were then: `git diff <blob> HEAD:<path>`, with `1fadec36cc8213100a3c0ff6027ebd4a3b252942` for `src/kernel/run.ts`, `35531d2072cc0aba690cd345b19b965bb30bc37a` for `store/journal.ts`, `741d9f6000e3400f733257102e29a5c1482540de` for `store/wakes.ts` and `12afd5fb1d32e28a61dae7c2911e18d6d861f6ec` for `store/vault.ts`.

Types, comments, messages, a new kind of record and what a page looks like do not touch the models. The store's own claim, `cancel` and `heartbeat` are taken as given: they are checked by the `verify-persistence` skill. A changed flow only needs the second checker; for the GitHub flow use `verify-connect-github` too.

## Run the check

```sh
verification/kernel/check.sh
```

It needs Java 11 or later and `node_modules`. It took 32 minutes with `JOBS=2` on four cores that other work was using too; `JOBS` is how many configs run at once, 3 by default. So run the configs of the model you changed first, one at a time:

```sh
verification/tlc.sh kernel Leases BrokenNoStartCheck
```

The words are the folder, the model and the config. A `Broken*`, `Reach*` or `Custody*` config takes seconds; `BrokenNoClaim`, `BrokenNoLookAgain` and `BrokenNoCompare` take one or two minutes. Of those that hold, `Leases`, `LateVaultWrite`, `Held` and `HeldOwnVault` take one to two minutes each, `LeasesLong`, `HeldLong` and `StagesLost` under one, `WakesCallerDies` five, `WakesCaller` thirteen and `Wakes` nineteen. Before you hand off, run the whole script.

It prints one line for each config, then the tests of the comparison, the rows of the second checker and the tests of the CI job list:

- `ok ... holds`: the rules hold for the code as the model has it.
- `ok Broken... breaks <Rule>, as recorded`: one check was taken out of the model, and the rule fell. This shows that the rule can fail.
- `ok Reach... breaks <Rule>, as recorded`: a statement that must be false. It shows that TLC gets as far as a hard case, or, in `ReachStagesLeft` and `ReachWakesSlowPass`, where a rule ends.
- `FAIL <config> expected ..., got ...`: something changed. `got error` means that TLC could not run it, and says nothing about the code.
- `FAIL <config>.cfg has no row in check.sh`: a config that nobody runs. Give it a row.
- `The two checkers agree on all N rows.` A row that differs says which side found what.

Exit 0 means that every line is `ok`. `npm run verify:models` runs more rows of the second checker too (`bounds-and-moves.ts`, about two minutes). To run the rows of one flow: `ONLY=passkey node --no-experimental-webstorage --import tsx verification/kernel/second-checker.ts`.

## The checks in the code, and what fails without each

Each switch of the models stands for one check in the code. The last column names test files that fail when that check is taken out of the code, in the way the config takes it out of the model: every one was tried. Other files may fail too. A name with no folder is in the folder before it, and all end in `.test.ts`. Run them after a change near it, with `node --no-experimental-webstorage --import tsx --test <file>`.

| Switch, and the check in the code | Config, and the rule that breaks | Test files that fail |
| --- | --- | --- |
| `CheckLease`: `takesOver(out, now())` | `BrokenNoLeaseCheck`, `OneStepOut` | `tests/kernel/model-two-controllers`, `run`, `review` |
| `CheckStart`: `starts(mine, now())` before a call | `BrokenNoStartCheck`, `OneOwner` | `tests/kernel/model-two-controllers` |
| `ClaimFirst`: `write({ kind: "claim" })` before `apply` | `BrokenNoClaim`, `VaultFollowsJournal`; `BrokenNoClaimTwoHands`, `OneHandInVault` | `tests/kernel/review` |
| `LookAgain`: `stagedAt(due.key)` after the claim | `BrokenNoLookAgain`, `VaultFollowsJournal` | None: see below |
| `KeepNeeded`: `needed` in the `catch` of `commit` | `BrokenRefusedDropsStage`, `VaultFollowsJournal` | `tests/kernel/review`, `store-held` |
| The version a vault compares | `BrokenNoCompare`, `VaultFollowsJournal` | `tests/kernel/store-compare` (memory), `tests/kernel-store/vault` (store) |
| The place an entry is written for, in `append` | `BrokenNoRevision`, `OneStepOut` | `tests/kernel-store/journal` |
| `FenceAppend`: `assertFence` in `append` | `BrokenHeldNoFence`, `HolderWrites` | `tests/kernel-store/held` |
| `FenceStage`: `lease.assertIn(tx)` in `stage` | `BrokenHeldStagesLate`, `HolderStages` | `tests/kernel-store/staged-late`, `vault-stage`, `tests/kernel-bind/credential-staged-late` |
| `RenewFirst`: `held.renew()` before a call | `BrokenHeldNoRenew`, `HolderCalls` | `tests/kernel/store-held`, `tests/kernel-store/held`, `lease` |
| `RenewWhole`: `beat()` in `renew` | `BrokenHeldRenewsNothing`, `HolderCalls` | `tests/kernel-store/held` |
| `AgeCheck`: `performance.now()` around it | `BrokenHeldNoAgeCheck`, `HolderCalls` | `tests/kernel-store/held` |
| `ReleaseOwn`: `assertFence` before `cancel` | `BrokenHeldReleasesAny`, `OneStepOut` | `tests/kernel-store/held`, `lease` |
| `KeepAdopted`: `LeaseLost` in the `catch` of `commit` | `BrokenHeldDropsStage`, `VaultFollowsJournal` | `tests/kernel/store-held` |
| `KeepsOthers`: `enlist` keeps who is listed | `BrokenListsOnlyItself`, `NothingLeft` | `tests/kernel/store-lists` |
| `LooksForLost`: `sweepLost` | `BrokenLostNotLookedFor`, `NothingLeft` | `tests/kernel/store-lists` |
| `ListLast`: `sweep` drops the list after the stages | `BrokenListGoesFirst`, `NothingLeft` | `tests/kernel/store-lists`, `store-ends` |
| `ClaimsFirst`: the claim in `sweepLost` | `BrokenNoClaimForLost`, `NamedIsThere` | `tests/kernel/store-lists` |
| `ComparesList`: the version `delist` compares | `BrokenListPutBack`, `NothingLeft` | `tests/kernel/store-lists` |
| `WithEntry`: `wakeAt` in `append` | `BrokenWakesEntryLater`, `NotStranded` | `tests/kernel-store/wakes`, `wakes-over`, `wakes-again`, `wakes-died`, `wakes-entries` |
| `LooksFirst`: `gone` in `wakeRuns`, for a wait | `BrokenWakesNoLook`, `OldIsLeft` | `tests/kernel-store/wakes-again` |
| `LooksWork`: `gone` there, for work | `BrokenWakesOldWork`, `OldIsLeft` | `tests/kernel-store/wakes-entries` |
| `ArmFirst`: `wakeAgain` before `go` | `BrokenWakesNotArmed`, `NotStranded` | `tests/kernel-store/wakes-over` |
| `KeepsUnmoved`: the returns for a busy run and a clock behind | `BrokenWakesBusyIsDone`, `NotStranded` | `tests/kernel-store/wakes`, `wakes-again` |
| `LeavesInUse`: `wakeAgain` passes over what is pending | `BrokenWakesTakesPending`, `NotStranded` | `tests/kernel-store/wakes-over` |
| `LeavesClaimed`: `tx.claim` in `close` | `BrokenWakesNoClaim`, `PassCloses` | `tests/kernel-store/wakes`, `wakes-over`, `wakes-died`, `wakes-rests`, `wakes-answered` |
| `LooksOver`: `over` in `wakeRuns` | `BrokenWakesNotOver`, `OverIsLeft` | `tests/kernel-store/wakes-over` |
| `LooksThere`: the length of the journal there | `BrokenWakesDeleted`, `OldIsLeft`; `BrokenWakesDeletedAgain`, `OverIsLeft` | `tests/kernel-store/wakes-over` |
| `Reopens`: `append` leaves `over` out | `BrokenWakesStaysOver`, `NotStranded` | `tests/kernel-store/wakes-over`, `wakes-died`, `wakes-entries` |
| `UndoneOnly`: the length after a `go` that failed | `BrokenWakesUndoesAll`, `NotStranded` | `tests/kernel-store/wakes-again` |
| `WithWork`: `wakeForWork` in `append` | `BrokenWakesNoWork`, `Woken` | `tests/kernel-store/wakes`, `wakes-died`, `wakes-entries`, `wakes-rests`, `wakes-answered` |
| `OwnName`: the position in the name of that entry | `BrokenWakesSameName`, `Woken` | `tests/kernel-store/wakes-died` (the other `wakes*` pass) |
| `WithAnswer`: `held.answering()` in `commit` | `BrokenWakesNoAnswer`, `AnswerWoken` | `tests/kernel-store/wakes-answered` |
| `ClosesMade`: `closeMade` in `append` | `BrokenWakesAnswerStays`, `AnswerClosed` | `tests/kernel-store/wakes-died`, `wakes-entries` |
| `OnlyNext`: `goesOn` in `restOf` | `BrokenWakesAnyRest`, `Woken` | `tests/kernel-store/wakes-entries`, `wakes-rests` |
| `Closes`: `closeWake` | `BrokenWakesWorkStays`, `WorkClosed` | `tests/kernel-store/wakes`, `wakes-over`, `wakes-again`, `wakes-died`, `wakes-entries` |
| `DropsFirst`: `ENTERED` goes before `held.ended` | `BrokenWakesDropsLast`, `NothingKept` | `tests/kernel-bind/credential-ends` |
| `FailedProbeSaysNothing`: a failed probe in `learn` | `BrokenFailedProbeIsAbsent`, `OneEffect` | `tests/kernel/model-custody`, `model-readers`, `run-lapsed`, `run`, `review` |
| `DroppedIsStillThere`: a dropped value in `learn` | `BrokenDroppedIsAbsent`, `OneEffect` | `tests/kernel/model-custody`, `run`, `review` |
| `CountDropped`: `reportStale` for it, whether or not a probe can check the fact | `BrokenDroppedNotCounted`, `Ends` | `tests/kernel/model-custody`, `run`, `review`, `model-two-controllers` |
| `LastReportBelieved`: what `reportStale` ends with | `BrokenLastReportIgnored`, `ReportsBelieved` | `tests/kernel/model-custody` |
| `LooksAtWhatWasLeft`: `unseen` at `succeed` | `BrokenNotLookedAt`, `NeverLapsed` | `tests/kernel/run-lapsed`, `run-over`, `run-over-made-on`, `run-lapsed-between` |
| `LooksBeforeUse`: `used` before a step | `BrokenUsedUnseen`, `NeverLapsed` | `tests/kernel/run-over-made-on` |
| `SaysItResumes`: `resumes` in `write` | `BrokenResumesUnsaid`, `NeverLapsed` | `tests/kernel/run-lapsed`, `run-over`, `run-over-made-on`, `run-lapsed-between` |
| `OverOnlyWhenSaid`: `isInterrupted`, all seen | `BrokenOverUnsaid`, `NeverLapsed` | `tests/kernel/run-lapsed`, `run-over`, `run-over-made-on`, `run-lapsed-between` |
| `BetweenLooksIsNotOver`: `isInterrupted`, not all seen | `BrokenOverBetweenLooks`, `NeverLapsed` | `tests/kernel/run-lapsed`, `run-over`, `run-lapsed-between` |
| `GivesWhatItFound`: a step gets the values `inCustody` read | `BrokenReadsAgain`, `NeverBlank` | `tests/kernel/model-readers`, `run`, `store-compare`, `store-rest`, `store-three` |

**One check of the table has no test that fails without it.** With `LookAgain` taken out, all of `run*`, `store*`, `review` and `model-two-controllers` in `tests/kernel`, `credential-*` in `tests/kernel-bind` and `tests/kernel-store` but `lease-minutes` passed. The version that the vault compares guards the same rule, and the model breaks only with both out. If your change touches one of the two, no test will tell you. Say what holds the rule now, and show it with the config.

`UndoneOnly` counts only for work that has no entry of its own, as a version from before there was one leaves it: `BrokenWakesUndoesAll` has `WithWork` out too, and the test in `wakes-again` has a caller without a subject begin the work.

**The table has only the checks that have a switch.** The models have others in the guards of their actions, and nobody has gone through all of those. One in `run.ts` is known to have no switch, `stillLast()` in `enlist`, which is `StillLast` in `Stages.tla`. `Stages` and `StagesLost` hold without it, as a caller that was overtaken takes back what it stages unless it dies, and such deaths are the limit that `ReachStagesLeft` shows. The check keeps a caller that was overtaken before it staged from getting there, and `tests/kernel/store-lists` fails without it.

One in `src/server/commands.ts` has no switch either: `assertFence` in the last transaction of `deliverContinuations`, which is the claim that `Mark` asks for in `Wakes.tla`. Of the tests only `tests/commands.test.ts` fails without it (AC-27, by the order of the locks). So run that file too when you change `deliverContinuations`.

If your change touches a check that is not in the table, take it out of the model in a scratch copy first and see whether a rule falls. Do not count on a test.

## Read every result with /statechart

Read each result with the `/statechart` skill: give it the `.tla` file and the config. The folder has no view module, so the path comes in the names of the actions, with every variable. Take the action names in order, and give each caller one word, from the change of `pc`. The README's tables turn an action into its function. Every config that holds has more states than that skill draws, so it reports the rules and the paths and no whole chart. Its command runs the config again, so for `Leases`, `Held`, `Wakes` and the other slow ones that hold, the line that `check.sh` prints is enough.

## A rule broke: real bug or modelling error?

Decide with the code, not with the model.

1. Get the shortest path. If it is the path of a `Broken*` config, your change took that check out: the table above names it.
2. Turn each step into its function with the README's tables. One action is one write to the journal or the vault, one transaction of the store, or one answer from outside. `Tick`, `Expire`, `ClaimEnds`, `LeaseEnds`, `Come` and `Due` are time that passes; `Die`, `Fail` and `Lose` are a process that stops, a write that is rejected and a value that the vault dropped.
3. Replay the path on the real `advance`, one write per step. Pick the test that already does so for that model and copy one case: `tests/kernel/model-two-controllers.test.ts` (a journal that takes its time), `tests/kernel/store-held.test.ts` (a lease in memory), `tests/kernel/store-ends.test.ts` and `tests/kernel/dying.ts` (a caller that dies at each write), `tests/kernel-store/wakes-died.test.ts` (the outbox), `tests/kernel/run-lapsed.test.ts` with `tests/kernel/lapsing.ts` (facts that end).
4. Judge:
   - The code does what the path says: two calls are out, a value the journal names is nowhere, a run is told over on a fact that has gone. **Real bug.** Stop. Do not weaken the rule, narrow the bounds or drop the config. Report the path in the code's words. Fix the code only if the user asked for that.
   - The code refuses a step that the model allowed. **Modelling error.** Find the line that refuses, write it into the action, correct the README's table, and run again.
   - The path passes one of the README's limits, for example a pass held up for more than a minute. It is known. Say so.
   - You cannot replay it. Say so, and treat it as a bug candidate until someone shows otherwise.

Other changes in the output:

- **A `Broken*` config now holds.** The check it takes out no longer carries the rule. Either something else guards it now, which you must point to, or the model lost the path. Do not delete the config to get a clean run.
- **A `Reach*` config now holds.** TLC no longer gets to that case, so the rules that hold say less than before. Look for a guard that became too strong or a bound that became too small.
- **`Ends` breaks.** The path ends in a loop. Look for what no longer spends a budget.
- **The two checkers differ.** One of `check`, the controller or `tla.ts` is wrong. The row names the ending, outcome or property and who found it. Work out by hand what the declaration allows, and change the one that is wrong. Do not change the comparison.
- **A row of `mistake` or `generated unsound` finds nothing.** A property can no longer fail in one of the two.

## Update the verification for an intended change

Write the update from the code, before you run the check, and do not shape it by what passes.

- **The order of writes changed.** Change the order of the actions. Where an `await` now stands between two things that were one, split the action: another caller may come in between, or the process may die there.
- **A check was removed or replaced.** Keep its switch only if a broken variant still means something. Otherwise take out the switch, its config, its row in `check.sh`, its words in the README and its row above, and say what guards the rule now.
- **A new check carries a rule.** Add a switch, a `Broken*` config that turns it off, the row in `check.sh` with the rule that must break, the words in the README, and a row above. Take the check out of the code once and see a test fail.
- **A new case that is hard to get to** needs a `Reach*` config.
- **The controller changed** (`plan`, `decide`, `absorb`): change `src/kernel/tla.ts` from the description of the rule and not from the TypeScript, as the two are there to differ.
- **A new flow** is taken up by the second checker by itself, once `src/kernel/flows/index.ts` exports it.
- **The promise itself changed on purpose.** Change a rule only then, and write the old and the new wording in the README.
- **Bounds.** Keep them unless the change makes them wrong. If one gets too slow, lower it in one config and say so in the README.
- **References.** Models and README name functions, not lines. When you rename or move one, search both for the old name.

Then run `verification/kernel/check.sh`.

## Coverage record

| Check | Covers |
| --- | --- |
| `Leases`, `LeasesLong`, `LateVaultWrite` | `src/kernel/run.ts` on a journal with no lease of its own; `append` and the vaults' comparison |
| `Held`, `HeldLong`, `HeldOwnVault` | The same on `storeJournal`: `hold`, `append`, `renew`, `release`; `stage` of `storeVault`, and a vault without it |
| `Stages`, `StagesLost` | `enlist`, `delist`, `sweep`, `sweepLost`, `commit` in `run.ts` |
| `Wakes`, `WakesCaller`, `WakesCallerDies` | `src/kernel/store/wakes.ts`, its callers in `journal.ts` and `run.ts`, `deliverContinuations`, `journalOf` in `credential-routes.ts` |
| `Custody`, `CustodyUnfindable`, `CustodyDies`, `CustodyUnfindableDies` | `inCustody`, `probe`, `unseen`, `isInterrupted` and the `over` entry in `run.ts`; `decide` and `learn` in `policy.ts` |
| `Broken*`, `Reach*` | That each rule can fail, and that the hard cases are reached |
| `second-checker.ts`, `bounds-and-moves.ts` | `check`, `plan`, `decide` and `absorb`, for every flow in `src/kernel/flows` and for generated declarations |
| `ci.test.ts` | That CI makes every mutant of the kernel |

Not covered: what each model's "Left out" and limits in the README name; anything beyond the bounds; the store's own lease (`verify-persistence`); how a step is run by `src/server/commands.ts` (`verify-commands`); `one-owner` in the second checker, which has one caller; the pages; what an adapter does outside.

## Sync commit

`b21530c8142aa36b85fa80513eb83bfca9c28a00`

At this commit every action of the five models was compared with the function it names, and `check.sh` exited 0.

Move this commit forward only after you have confirmed that the models describe the code at the new commit: you read the diff of the covered files since this one, updated the models and the README where the code changed, and `check.sh` exited 0. A clean run alone is not that confirmation. When you move it, change the hash here and in the `git diff` command above, and the four blobs (`git rev-parse <commit>:<path>`).

If covered code changed in commits that did not go through this skill, use `/maintain-formal-verification-skill` to bring the models back in line.
