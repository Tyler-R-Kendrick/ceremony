---
name: verify-kernel-routes
description: "Check a change to the runs behind the kernel's GitHub routes against their TLA+ model. Use before you finish any change to src/server/kernel/runs.ts or src/server/kernel/routes.ts: begin, handOver, current, admit, wake, stateFor, tradeLeft, noTrade, alone, admitRun, convertManifest, the hand-off page or the returns from GitHub. Use it also for questions about two open runs in one session, two GitHub Apps made at once, a manifest code that is traded twice, a run that goes on in place of another, a host that changes its mind during a request, or a caller that dies during a trade."
---

# Verify the runs behind the kernel's GitHub routes

`verification/kernel-routes/KernelRoutes.tla` models `runs.ts` and `routes.ts` in `src/server/kernel/` for one person with one or two browser sessions. It checks these promises:

> A session has one open run. A person is told of their own run or the one that took its place, and is never left with nothing to do. One code is out at GitHub at a time, as long as no caller is given up on, and an app that was kept is not lost. Whoever is told that their new app is not used does not have it in use, then or later. A run that the host refuses rests, and a return with another session's state changes nothing. A wake-up that is refused leaves nothing that the person had handed in, where the connection gives `lapsed`.

Ten findings were made against them, and all are closed. `README.md` in that folder says what each is, and has two tables: from actions to code, and from every `await` and guard of the two files to its action and to what fails without the line.

## Does your change touch it

| File | What the model describes |
| --- | --- |
| `src/server/kernel/runs.ts` | `waitsIn`, `tradeLeft`, `noTrade`, `alone`, and in `createRuns`: `current`, `admit`, `stillAdmitted`, `goOn`, `goOnSoon`, `begin`, `handOver`, `chosen`, `stateFor`, `handOffOf`, `wake` |
| `src/server/kernel/routes.ts` | `notes`, `vaultOf`, `allowedOn`, `isCurrent`, `admitRun`, `appOf`, `isUsable`, `holdsApp`, `keepApp`, `convertManifest`, `vaultOfRun`, `advanceBy`, `endsStep`, `human`, `answered`, `replace`, `returned`, `manifestReturn`, `installationReturn` |
| `src/kernel/flows/github-app.ts` | the steps `registerApp`, `convertManifest`, `installApp`, and what each result drops |
| `src/kernel/store/journal.ts` | `hold`, and that an entry needs the lease |
| `src/kernel/run.ts` | that how a step ended is staged before its end entry (the model asks for no lease there, and `stage` of the store's vault does), and that the next caller ends the step with what it finds staged (`stagedBefore`); that a request is taken once, that the lease is renewed before a call, that the end entry is the commit point, that `commit` asks for the version of a value it makes (`over`) before it stages the end, and that `apply` always puts what was made, but not what another caller had staged where the app has changed since |
| `src/kernel/store/vault.ts` | that every put gives a new version, also of the same value |
| `src/kernel/policy.ts` | that the third trade that gives no app ends the run, with its code kept: an answer that nothing was done counts, and so do a lost reply and a caller that was lost |
| `src/server/kernel/credential-routes.ts` | that `lapsed` ends the run and drops what was entered |

```sh
git diff 3ad149fb745125775b5c967240ceb1beea5b0b0f -- src/server/kernel/runs.ts src/server/kernel/routes.ts src/kernel/flows/github-app.ts src/kernel/store/journal.ts src/kernel/store/vault.ts src/kernel/run.ts src/kernel/policy.ts src/server/kernel/credential-routes.ts
```

No output, and nothing changed in your working tree: the model describes the code. For `run.ts` and the kernel's store, run `/verify-kernel` as well. `runs.ts` serves other connections too; the model covers only what GitHub's uses.

Covered: the functions above. Not covered: everything under "Left out" in the README.

## Run the check

From the root of the repo:

```sh
verification/kernel-routes/check.sh
```

It needs Java 11 or later and takes 55 to 90 minutes on four cores. `JOBS` says how many configs run at a time (2 when it is not set). With the name of a group it runs that part alone, none longer than twenty minutes: `check.sh sessions`, `trades`, `host`, `stranded`, `closed`, `breaks`, or `tests`. Exit code 0 means that every line is as recorded and the three tests pass.

- `Finding...` breaks the rule it names while the finding is open, and holds once it is closed.
- `Closed...` holds: the model with what closes a finding, among more that goes wrong.
- `Half...` breaks: a line that looks as if it closed a finding and does not.
- `Broken...` breaks the rule it names: the model with one line of the code taken away.
- `Limit...` breaks: what no caller can prevent.
- `Reach...` "breaks" as well: it shows that a hard case is reached.
- Every other config holds.

For a change to the code alone, start with the tests. They need five to eight minutes, most of it for the first:

```sh
node --no-experimental-webstorage --import tsx --test verification/kernel-routes/conformance.test.ts verification/kernel-routes/broken.test.ts verification/kernel-routes/findings.test.ts
```

`conformance.test.ts` fails with the end the code has and the ends the model has, and also where the model has an end that the code was not seen to have. Its requests go on in turns (`turns.ts`): each stops before every store transaction, question to the host and call to GitHub, and the test says who goes on. So a schedule is the same on every machine, and a failure names it. `FIND_ENDS=1` stops both requests, everywhere in both, and prints the schedules that show an end nobody has shown yet: put them into `both` of the meeting. It fails for an end that the model does not have, so run it for each meeting you touched (`--test-name-pattern`). All of them together take more than an hour. `broken.test.ts` has the lines that no meeting notices. TLC alone cannot see a change to the code: it reads only the model. The README says which lines the tests notice, and what has no tie to the code.

## When the model no longer matches

Do this before you trust a result. Compare each function you changed with its actions.

- Go through the two files from top to bottom with the README's table of every `await` and guard. A new `await` or guard gets a row, with its action and with a test that you have seen fail without the line.
- One action is one store transaction, one question to the host, or one call to GitHub. The host may change its mind between any two questions, and GitHub what it knows. Where you split or merged a transaction, or moved an `await` across one, split or merge the action. The README lists the actions that stand for more, each with its reason; see that the reason is still true.
- A condition with several parts is several guards. Take each part away by itself, and see a test fail for it.
- A comparison inside a transaction is a guard of its action. A new one gets a switch and a `Broken...` config that shows which rule needs it, and a test that fails without the line: a meeting, or one in `broken.test.ts`. The version in a `put` or a `delete` is a comparison too.
- A caller can be lost between any two transactions. For each new one, ask what the next caller of the run finds, and give that a variable. What only the record of the caller has is gone with it.
- A rule that leaves somebody out, such as a caller that was given up on, says so in its name and in the README, and has a config beside it that breaks the rule for those.
- A new record or field gets a variable, a line in `TypeOK`, and a row in the README.
- A write is a new version for everybody who has read the one before, also where the value is the same.
- What a route answers where `goOnSoon` gives up is part of it. Some answer that the run is busy, and some send the person back: `Then` in the model has both.
- A rule in a config says something only if it can fail there. Take a line away with its switch and see it break; the README says where each rule was seen to.
- A new request gets a name in `Kinds`, a meeting in `Conformance.tla`, and the same meeting in `conformance.test.ts`.
- Every config has a row in `check.sh`; the script fails for one that has none. Keep each under four minutes with another TLC beside it. Split one that takes longer, by `Faults`, `First` or `Frail`, so that the parts have between them what the whole had.
- Correct the line numbers in the comments of the `.tla` file.

## Bug or modelling error

Read a path that breaks a rule with `/statechart`, or in TLC's output, then walk it along the code with the table in the README. At each step ask whether this transaction can happen in this state.

1. A step that cannot happen: the model is wrong. Correct the action, and run `Conformance` again, which would have missed it or gives an end the code never has.
2. Every step can happen: it is a bug. Replay it in `findings.test.ts`, with the callers of `turns.ts`, and with `givenUpOn` of `tests/kernel-bind/person.ts` to lose one. Then fix it, or record it as a finding with a config of its own.
3. `conformance.test.ts` finds an end the model does not have: the code does something nobody modelled. Find the transaction the schedule in the message names, and decide which of the two is right.

Do not weaken a rule, make a bound smaller, or take an end out of the comparison to get a pass.

`BoundsAreWide` breaks when a person needs more runs or apps than the config has. That is no bug: raise `MaxRuns` or `MaxApps`.

## When you fix a finding

1. Put the fix in the model, with a switch for each line that it needs. Those of the findings that are closed are lines of the code: `FailedKeepLeavesTrade` together with `TakeoverEndsOther` and `LeftKeptWhereNothing` (4: the first alone does not close it, see `HalfStoreFails`), `EndComparesKept` (5), that one with `GoneAppGivesWay`, `NewAppNotAsked` and `SilentLookTriedAgain` (6), `NotUsedIsAnothers` together with `NotUsedGivesUp` and `TradeComparesNote` (9: `NotUsedLooksAgain` alone does not close it, see `HalfNotUsedLooksAgain`, nor does the first alone, see `BrokenToldWithCodeLeft`), `HandOverLooksAgain` (1), `RefusedRunIsFollowed` (2), `TakesTradeAsHolder` (3), `HostIsAskedAgain` (7, with `HostAnswersAtOnce` for a host that has `admission`: see `HalfHostIsAskedAgain` for one that has not), `AddressOfAskedApp` (8), and `LastIsLookedFor` with `BeginLooksAgain` and `GivesWayToLast` (10). Those three are definitions, TRUE in every config that does not replace them, as is `Reopens`, which is FALSE. Set a new one to TRUE in every config if the fix does what it says.
2. Expect `holds` for the `Finding...` config in `check.sh`, put the rule back into the configs that leave it out (each says so in its first lines), and take the repair away in a `Broken...` config, which must break.
3. The test in `findings.test.ts` now fails. Turn it round: it asserts what the fixed code does.
4. Change the rule's row and the finding in the README.

## The chart

`chart.mmd` comes from `Chart.cfg` and `view.mjs` through `/statechart`, in a scratch folder. Draw it again when the way of a single person changes.

## Sync commit

The model was last compared with the code at

```
3ad149fb745125775b5c967240ceb1beea5b0b0f
```

Move it only after you have compared every changed function above with its actions and `check.sh` has passed.
