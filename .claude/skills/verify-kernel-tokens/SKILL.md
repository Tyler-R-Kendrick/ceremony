---
name: verify-kernel-tokens
description: "Check a change to what the kernel's connections keep beside their runs against its TLA+ models: refresh tokens, access tokens, device codes and what a person entered. Use before you finish any change to src/server/kernel/oauth-runs.ts, oauth-routes.ts, device-routes.ts, device.ts, credential-routes.ts, client-credentials-routes.ts or token-exchange-routes.ts, or to what src/kernel/run.ts stores once a step is done: sentOnce, givenAgain, untaken, refreshWith, approvedBy, tokenBy, settled, isBehind, hear, keepHeard, tell, answered, abandon or ended. Use it also for questions about a refresh token that is sent twice, an approved access token that an older one replaces, a person who is told of a token that has ended, two polls at once, an approval that is lost, or a secret that stays in the vault."
---

# Verify what the kernel's connections keep beside their runs

`verification/kernel-tokens/` has five models, one for each protocol. They check these promises:

> `Refresh`: a refresh token that is replaced when it is used is sent once, and nobody is left with one that is known to be spent. `Told`: nobody is answered `success` with an access token that had ended when they asked. `Poll`: one caller at a time polls for a device code, never before its interval, which never gets shorter, and how the code ended is not lost. `Shared`: of the runs that share a token for which nobody approves, one asks and the others take what it got. `Entered`: what a person entered is gone from the vault of the run once that is over or nobody may go on with it, also as the `credential` that the provider took.

All seven findings are closed. A caller looks at its lease, and then at the mark it has made and how old that is, right before it sends a refresh token. It looks at what it has written down, and how long ago, right before it polls. Both looks leave time for the call: a request is over before anybody else may take its caller for gone. A poll nobody heard of makes the interval longer. How a step ended is staged only by who has the run, which the vault asks for in the same transaction. What a refresh has stored its runner does not store again. Where the store failed, the runner stores it over the version from before the request and over nothing newer. Whoever gives a run up stores no key that the provider took. `README.md` in that folder says what each is, and has for each model a table from actions to code and to what fails without the line.

## Does your change touch it

| File | What the models describe |
| --- | --- |
| `src/server/kernel/oauth-runs.ts` | `Refresh`: `tokenOf` with `sentOnce`, `untaken`, `givenAgain` and `end`, `refreshWith`, the step `refresh`, `approvedBy`. `Told`: `lastOf`, `isBehind`, `inNewRun`, `settled`, `beginFor`. `Shared`: `tokenBy`, and `keep` with `isGone`, which `Refresh` has too |
| `src/server/kernel/oauth-routes.ts` | that the trade of a code goes through `approvedBy`, and that whoever comes back is told by `settled` |
| `src/server/kernel/device-routes.ts` | `Poll`: `hear` with `isMine`, `poll`, `keepHeard`, `isTaken`, `tell`, `answered` |
| `src/server/kernel/device.ts` | `Poll`: the interval after `slow_down` and after a reply that is lost, which never gets shorter (`pollDevice`, `unanswered`) |
| `src/server/kernel/client-credentials-routes.ts`, `src/server/kernel/token-exchange-routes.ts` | that their tokens come through `tokenBy` |
| `src/server/kernel/credential-routes.ts` | `Entered`: `journalOf`, `vaultOf`, `abandon`, `ready`, `lapsed` |
| `src/server/kernel/runs.ts` | `alone` and `noTrade`, taken as given, and `wake` |
| `src/kernel/run.ts` | `Refresh`: what a refresh and an approval store, and over which version (`settle` with `stored`, `commit`, `apply`). `Entered`: `commit` with `stage`, `enlist`, `sweep`, `apply`, and what a caller does with a step that another one left |
| `src/kernel/store/journal.ts`, `src/kernel/store/wakes.ts` | `Entered`: `answering`, and which entry leaves a wake-up |
| `src/kernel/store/vault.ts` | `Entered`: `stage`, which asks for the lease that `hold` of `journal.ts` gives (`StoreLease`) |

```sh
git diff b21530c8142aa36b85fa80513eb83bfca9c28a00 -- src/server/kernel/oauth-runs.ts src/server/kernel/oauth-routes.ts src/server/kernel/device-routes.ts src/server/kernel/device.ts src/server/kernel/client-credentials-routes.ts src/server/kernel/token-exchange-routes.ts src/server/kernel/credential-routes.ts src/server/kernel/runs.ts src/kernel/run.ts src/kernel/store/journal.ts src/kernel/store/wakes.ts src/kernel/store/vault.ts
```

No output, and nothing changed in your working tree: the models describe the code. For `runs.ts` run `/verify-kernel-routes` as well, and for `run.ts` and the store `/verify-kernel`.

Not covered: what the README calls "Left out", under each model.

## Run the check

From the root of the repo:

```sh
verification/kernel-tokens/check.sh
```

It needs Java 11 or later and takes about fifteen minutes on four cores. `JOBS` says how many configs run at a time (2 when it is not set). With the name of a group it runs one model and its tests (`<group>*.test.ts`): `check.sh refresh`, `told`, `poll`, `shared` or `entered`. Exit code 0 means that every line is as recorded and the tests pass.

- `Finding...` breaks the rule it names for as long as the finding is open, and holds once it is closed. A `Broken...` config without the repair breaks the rule then.
- `Closed...` holds: the model with what closes a finding.
- `Broken...` breaks the rule it names: the model with one line of the code taken away.
- `Limit...` breaks: what no caller can prevent.
- `Reach...` "breaks" as well: it shows that a hard case is reached.
- `Meets...` is run by the test of its group: it prints the ends that two requests come to.
- Every other config holds. One that ends in `Taken` does so without a line of the code, which no rule needs. That says something only of the rules it names, so the script fails for a config that names none but `TypeOK`.

For a change to the code alone, start with the test of the model:

```sh
node --no-experimental-webstorage --import tsx --test --test-timeout=300000 verification/kernel-tokens/poll.test.ts
```

TLC alone cannot see a change to the code: it reads only the model. The tests have two requests meet at the real routes with a real store, the first stopped before every store transaction and every request to the provider, and compare every end, with what went wrong on the way there, with those of the model, in both directions. The README says which lines a test does not notice.

## When the model no longer matches

Do this before you trust a result. Compare each function you changed with its actions.

- One action is one store transaction or one request to the provider with its answer. Where you split or merged a transaction, or moved an `await` across one, split or merge the action. The README lists the actions that stand for more, each with its reason; see that the reason is still true.
- A version in a `put` or a `delete` is a comparison, and so a guard of its action. A new guard gets a name for `Without` and a `Broken...` config that shows which rule needs it.
- A request takes time. A look at the clock before one has to leave as much as the call may take (`CALL_MS`), and what keeps the answer comes after that. In `Poll` that is `Call` and `Bound`: see that no bound makes an answer come sooner than the provider has to give it.
- Two looks at the store are two actions, also where they stand beside each other. Either may take almost as long as a lease, and both together longer.
- A caller can die between any two transactions, or be held up there for longer than its lease and go on. For each new one, ask what the next caller finds.
- A new field of a record gets a variable, and a place in `End` of the `...Meets.tla` and in `end` of the test.
- A rule in a config says something only if it can fail there. Each rule has a config that breaks it. For one that says what comes in the end, see that no bound makes it true.
- A model whose test finds an end that it does not have is wrong, or the code is. A model with an end that the code never has lets something happen that cannot.
- Every config has a row in `check.sh`; the script fails for one that has none. Keep each under two minutes with another TLC beside it.
- Correct the line numbers in the README.

## Bug or modelling error

Read a path that breaks a rule with `/statechart`, or in TLC's output, then walk it along the code with the table in the README. At each step ask whether this transaction can happen in this state.

1. A step that cannot happen: the model is wrong. Correct the action, and run the test of the group again.
2. Every step can happen: it is a bug. Replay it in the test of the group, as the ones named "finding" do, with `Caller` and `LEASE_IS_OVER` of `meets.ts`. Then fix it, or record it as a finding with a config of its own.
3. The test finds an end that the model does not have: the message names the end, the fault and how many turns the first request had. Find the transaction there, and decide which of the two is right.

Do not weaken a rule, make a bound smaller, or take an end out of the comparison to get a pass.

## When you fix a finding

1. Make the repair what the model does in every config, and give it a name for `Without` and a `Broken...` config, as `LookLease` (1), `LookAgain` (2), `PutFenced` (3), `StoresOnce`, `StoresOver` and `KeepsEnded` (4), `SlowUnheard` and `FreeRead` (5), `KeepsNoKey` (6) and `LookLapsed` (7) have. A constant that had the repair before goes. A line that no rule needs any more with the repair keeps a config only together with it, as `DropsKept` does.
2. Expect `holds` for the `Finding...` config in `check.sh`, or drop it where the `Closed...` config says the same. The configs that run with `stalls` and leave a rule out for the finding get the rule back.
3. The test named "finding" now fails. Turn it round: it asserts what the fixed code does.
4. Change the rule's row and the finding in the README.

## The chart

`chart.mmd` comes from `Chart.cfg` and `view.mjs` through `/statechart`, in a scratch folder. Draw it again when the way of one refresh token changes.

## Sync commit

The models were last compared with the code at

```
b21530c8142aa36b85fa80513eb83bfca9c28a00
```

Move it only after you have compared every changed function above with its actions and `check.sh` has passed.
