---
name: verify-connect-github
description: "Check a change to the kernel's GitHub App flow (githubAppAccess in src/kernel/flows/github-app.ts) against its TLA+ model and chart: which page the person is shown next, what an app, an installation and a token rest on, and when the run says connected. Use before you finish any change to src/kernel/flows/github-app.ts that adds, removes or rewires a fact, an operator, an outcome, requires, consumes or the goal; when the pages of Connect GitHub change; and for questions about the order of those pages, being asked twice, or a token without an installation. For the older hand-off in src/server/recipes/github.ts use verify-github-handoff."
---

# Verify connecting GitHub on the kernel

`githubAppAccess` in `src/kernel/flows/github-app.ts` declares facts and operators, and the kernel's planner works out from it which page to show and which call to make. A TLA+ model of that flow as the person meets it lives in `verification/connect-github/`, and TLC checks one promise:

> No app without a chosen account, no installation without an app, no token without an installation, and "connected" only with a token; and the person is asked one thing at a time, and is not asked for an account that is chosen, for an app that is there or can be had for the code at hand, or for an installation that is there.

If it breaks, a person is told that they are connected while nothing can be read, or is sent to GitHub again for an installation they already made.

| Rule | Says | Today |
| --- | --- | --- |
| `ATokenRestsOnAnInstallation` | While a token is held, the app is installed. | Holds |
| `AnInstallationRestsOnTheApp` | While the installation is there, so is the app. | Holds |
| `TheAppRestsOnAChosenAccount` | An app is held only for an account the person chose. | Holds |
| `ConnectedMeansATokenIsHeld` | A run that ended connected holds a token. | Holds |
| `OneQuestionAtATime` | A page is open only while the run goes on. | Holds |
| `NothingIsAskedTwice` | No page for the account once one is chosen, nor for creating the app once there is one or a code to trade for it, nor for installing once the app is installed. | Holds |

The model does not read the code (next section). If your change touches when `registerApp` is asked for, look also at the steps from `app` and from `target,manifestCode` in `tests/kernel/github-app.test.ts`, which name every step that runs.

`verification/connect-github/README.md` has the map from every action and variable to the declaration, what is left out, and for each rule the `Broken` configs that break it. Read it before you change the model.

## The model does not read the code

TLC checks `ConnectGitHub.tla`. It never opens a TypeScript file, and no test compares the two. If you change the flow and run TLC without changing the model, it tells you about the old flow. So the order is always:

1. Decide whether your change touches the verified code (next section).
2. If it does, change the model to say what the code now does.
3. Run the checks.
4. Read the result.

## Does your change touch the verified code?

Yes, if it changes any of these in `src/kernel/flows/github-app.ts`:

- `githubApp`: the facts `target`, `manifestCode`, `app`; the operators `chooseTarget`, `registerApp`, `convertManifest`.
- `githubInstallation`: the facts `installation`, `token`; the operators `installApp`, `mintToken`.
- What a fact or an operator there `requires`, also where the name is one of the other fragment: `installation` and `installApp` require `app`.
- `githubAppAccess`: its goal and the fragments it is composed of.
- Of a fact: `requires`, `volatile`. Of an operator: `establishes`, `requires`, `consumes`, `actor`, `outcomes` and the kind of each (`established`, `invalidates`, `blocked`, `terminal`).
- A new fact, operator or outcome the person can meet.

To see what changed since the model was last confirmed:

```sh
git diff 8c5e3baf793917d3192431731219d90d6c244328 -- src/kernel/flows/github-app.ts
```

If git does not know that commit, compare with the file it had, `git diff 30e89bfc39e3d7a7d882027490693933ee8a48b6 HEAD:src/kernel/flows/github-app.ts`. If it does not know that either, read the whole declaration against the README's tables.

Titles, page texts, descriptions, schemas and `githubUserAccess` do not touch the model. Neither does anything under "Not covered" below.

How the planner picks a step (`src/kernel/plan.ts`, `src/kernel/policy.ts`) is taken as given: look at what holds, do only what is missing. A change there needs the `verify-kernel` skill.

## Run the checks

```sh
verification/connect-github/check.sh
node --no-experimental-webstorage --import tsx --test tests/kernel/github-app.test.ts
```

The first takes a few seconds and needs Java 11 or later. It runs the flow as declared and the `Broken` configs, each with one check taken out, and exits 0 when every row says `ok`. `FAIL ... expected holds, got <rule>` names a rule that broke. `expected <rule>, got holds` means that a rule no longer notices a missing check. `got error` is a mistake in the model and says nothing about the flow. `verification/tlc.sh connect-github ConnectGitHub` runs the flow alone: 16 distinct states and depth 10 for the model as it is. `npm run verify:models` runs it with every other model.

The second takes about ten seconds and runs the real declaration: `check` with zero, one and two removals, every ending by name, and from each starting point the steps that run. It refuses a declaration that is not well formed, for example an outcome that takes away a fact its own step does not rest on. It is the part that reads the declaration, and it does not notice every change: it passes with `notPermitted` of `registerApp` turned from `blocked` into `terminal` with the reason `declined`, and with `requires` taken out of `installApp`, whose fact `installation` requires the app too. So compare the outcomes and their kinds with the README's tables by eye.

## Read every result with /statechart

Read each result with the `/statechart` skill, a passing one too: the model is small enough for the whole chart. Give it `ConnectGitHub.tla` and `view.mjs` from a scratch copy of `verification/connect-github/`. For a broken rule it gives the shortest path in the person's words ("you name the account", "Ceremony asks you to install").

## A rule broke: real bug or modelling error?

Decide with the code, not with the model.

1. Get the shortest path from `/statechart`.
2. Turn each step into the operator and outcome it stands for, with the README's tables.
3. Replay it on the real declaration. `cooperate(githubAppAccess, [facts that hold at the start])` from `src/kernel/index.ts` gives the status and the steps of a run in which everybody does their part; `tests/kernel/github-app.test.ts` shows it. For a path with an app deleted or an installation removed, use `check` with `removals`, or the fake GitHub that `connectFromNothing` uses in the same test.
4. Judge:
   - The real flow does what the path says, for example it ends in success and never minted a token. **Real bug.** Stop. Do not weaken the rule and do not take the step out of the model. Report the path in the person's words with the fact or operator that is wrong. Fix the declaration only if the user asked for that.
   - The planner never takes the step, or the declaration refuses it. **Modelling error.** Find the `requires`, `consumes` or outcome that says so, correct the action, and run again.
   - The path cannot be replayed. Say so, and treat it as a bug candidate until someone shows otherwise.

Other results:

- **TLC passes and `github-app.test.ts` fails.** The model does not have your change yet, or your change is in something it leaves out. Start with the test's own message.
- **TLC reports a deadlock.** A page has no way on. Compare the outcomes of its operator with the actions for that `screen`.
- **The number of states changed** though you meant to change no behaviour. The model was edited in a way that matters. Find out where before you go on.

## Update the model for an intended change

Write the update from the declaration, before you run TLC, and do not shape it by what passes.

- **A new fact** is a variable, `FALSE` in `Init`. Whatever `requires` it goes when it goes: say so in `TheAppIsDeleted` or `TheInstallationIsRemoved`, or in a new action if it is `volatile`.
- **A new operator.** For a person's, one action that opens its page (a new value of `screen`) and one for each outcome. For a machine's, one action for each outcome. Its `requires` and that the fact is missing are the guard. Name each in `Next`, and give it a label in `view.mjs` in the person's words.
- **An outcome** that `established` makes its fact true, `invalidates` makes the named fact and all that rest on it false, `terminal` and `blocked` with no other way set `ended`.
- **The goal** is the guard of `CeremonyFinishes`.
- **A new rule** has to be seen failing. Give its guard a value of `Without` and a `Broken` config, with a row in `check.sh`, and add the change and the path's length to the README's table. A rule that nobody has seen fail proves nothing.
- **The promise itself changed on purpose.** Change a rule only then. Write the new wording in the README first.
- **The README's tables** name operators and outcomes: keep them right.
- **The chart.** When the model or `view.mjs` changed, draw it again with `/statechart` and replace `verification/connect-github/chart.mmd`.

Then run both checks. The `Broken` configs that touch your change must still say what they take out. A flow with changed steps also has a second reader: `ONLY=githubAppAccess node --no-experimental-webstorage --import tsx verification/kernel/second-checker.ts`.

## Coverage record

| Check | Rules | Covers |
| --- | --- | --- |
| `ConnectGitHub.cfg` in `check.sh` | All six, and that only an end has no step out | `src/kernel/flows/github-app.ts`: `githubApp` without `appConfig` and `adoptConfiguredApp`, `githubInstallation`, the goal of `githubAppAccess` |
| `tests/kernel/github-app.test.ts` | Not a model check. The properties of `check`, the endings, the steps from each start | The same declaration as it is written, with what the model leaves out |

Not covered: an app the host configured; an app made under another account; answers that say to try again or leave it open what happened, and hand-offs that expire; probes and budgets, so also whether every run ends; a token that runs out; `githubUserAccess`; storage, leases and several callers (`verify-kernel`); the routes and pages that show the flow.

## Sync commit

`8c5e3baf793917d3192431731219d90d6c244328`

At this commit every action was compared with the declaration, and both checks passed.

Move this commit forward, here, in the `git diff` commands above (the second takes `git rev-parse <commit>:src/kernel/flows/github-app.ts`) and in the README's "Sync" section, only after you have confirmed that the model describes the declaration at the new commit: you read the diff since this one, updated the model and the README where the flow changed, and both checks passed. A clean run alone is not that confirmation.

If the flow changed in commits that did not go through this skill, use `/maintain-formal-verification-skill` to bring the model back in line.
