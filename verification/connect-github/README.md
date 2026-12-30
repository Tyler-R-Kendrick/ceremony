# Connecting GitHub on the kernel: the flow as the person meets it

A TLA+ model of `githubAppAccess` in `src/kernel/flows/github-app.ts`, the
declaration the kernel plans "Connect GitHub" from. `ConnectGitHub.tla` has
the pages the person sees, what they answer, what GitHub answers, and an app
or an installation that goes away meanwhile. TLC 1.7.4 checks six rules, and
`chart.mmd` is the flow as a picture.

**Property.** Every step rests on the one before it: no app without a chosen
account, no installation without an app, no token without an installation, and
"connected" only with a token. The person is asked one thing at a time, and
is not asked for an account that is chosen, for an app that is there or can be had
for the code at hand, or for an installation that is there.

**Harm if it breaks.** A person is told that they are connected while nothing
can be read, or is sent to GitHub again for an installation they already
made.

## Run it

```sh
verification/connect-github/check.sh
```

From the repo root, a few seconds, Java 11 or later. It runs `ConnectGitHub.cfg`,
which is the flow as declared, and eleven `Broken` configs, and exits 0 when each
did what is recorded here. `verification/tlc.sh connect-github ConnectGitHub` runs
the first alone: 16 states, depth 10. `npm run verify:models` runs `check.sh`.

## The rules

| Rule | In plain words |
| --- | --- |
| `ATokenRestsOnAnInstallation` | While a token is held, the app is installed. |
| `AnInstallationRestsOnTheApp` | While the installation is there, so is the app. |
| `TheAppRestsOnAChosenAccount` | An app is held only for an account the person chose. |
| `ConnectedMeansATokenIsHeld` | A run that ended connected holds a token. |
| `OneQuestionAtATime` | A page is open only while the run goes on. That there is one page and no second is how the model is made: `screen` has one value. |
| `NothingIsAskedTwice` | The page for the account is not open once an account is chosen, nor the page for creating the app once there is one or a code to trade for it, nor the page for installing once the app is installed. |

TLC also reports a state with no step out, other than an end.

**Each rule can fail.** Every `Broken` config takes one check out, with the
constant `Without`, and breaks the rule named here. The steps are those of TLC's
path, the starting state not counted.

| Config | Change in `ConnectGitHub.tla` | What breaks |
| --- | --- | --- |
| `BrokenTokenWithoutInstallation` | `CeremonyMintsTheToken` asks for `app` in place of `installation` | `ATokenRestsOnAnInstallation`, 6 steps |
| `BrokenTokenStays` | `TheInstallationIsRemoved` leaves `token` as it was | `ATokenRestsOnAnInstallation`, 9 steps |
| `BrokenInstallationStays` | `TheAppIsDeleted` leaves `installation` as it was | `AnInstallationRestsOnTheApp`, 8 steps |
| `BrokenInstallWithoutApp` | `YouInstallTheApp` does not ask for `app` | `AnInstallationRestsOnTheApp`, 8 steps |
| `BrokenAppWithoutAccount` | `CeremonyAsksYouToCreateTheApp` and `CeremonyTradesTheCodeForTheApp` do not ask for `target` | `TheAppRestsOnAChosenAccount`, 3 steps |
| `BrokenConnectedWithoutToken` | `CeremonyFinishes` asks for `installation` in place of `token` | `ConnectedMeansATokenIsHeld`, 8 steps |
| `BrokenPageStays` | `YouSayNotNow` leaves `screen` as it was | `OneQuestionAtATime`, 2 steps |
| `BrokenAccountAskedAgain` | `CeremonyAsksWhichAccount` does not ask for `~target` | `NothingIsAskedTwice`, 3 steps |
| `BrokenAppAskedAgain` | `CeremonyAsksYouToCreateTheApp` does not ask for `~app` | `NothingIsAskedTwice`, 6 steps |
| `BrokenCodeUnused` | `CeremonyAsksYouToCreateTheApp` does not ask for `~code` | `NothingIsAskedTwice`, 5 steps |
| `BrokenInstallAskedAgain` | `CeremonyAsksYouToInstall` does not ask for `~installation` | `NothingIsAskedTwice`, 8 steps |

## Model and code

A variable that is true stands for a fact that holds. "Ceremony does" is what
the planner picks: look at what holds and do only what is missing.

| Variable | In `github-app.ts` |
| --- | --- |
| `target`, `code`, `app` | the facts `target`, `manifestCode`, `app` of `githubApp` |
| `installation`, `token` | the facts `installation`, `token` of `githubInstallation` |
| `screen` | the open page: `account` is `chooseTarget`, `create` is `registerApp`, `install` is `installApp` |
| `ended` | `connected` is the goal of `githubAppAccess`; the others are the outcomes named below |

| Action | In `github-app.ts` |
| --- | --- |
| `CeremonyAsksWhichAccount`, `YouNameTheAccount` | `chooseTarget`: its page; `chosen` |
| `CeremonyAsksYouToCreateTheApp`, `YouCreateTheAppOnGitHub` | `registerApp`: its page, `requires` `target`; `created` |
| `YouCannotCreateAppsHere` | `registerApp`: `notPermitted`, which blocks the only way to an app |
| `CeremonyTradesTheCodeForTheApp` | `convertManifest`: `requires` and `consumes` `manifestCode`; `converted` |
| `GitHubRejectsTheCode` | `convertManifest`: `codeRejected` |
| `CeremonyAsksYouToInstall`, `YouInstallTheApp` | `installApp`: its page, `requires` `app`; `installed` |
| `GitHubNoLongerKnowsTheApp` | `installApp`: `appMissing` |
| `AnOwnerMustApproveFirst` | `installApp`: `approvalRequested` |
| `CeremonyMintsTheToken` | `mintToken`: `requires` `installation` and `app`; `minted`. The model asks for `installation` alone, as `AnInstallationRestsOnTheApp` gives the app |
| `CeremonyFinishes` | `goal` of `githubAppAccess` |
| `YouSayNotNow` | `declined` of `chooseTarget`, `registerApp` and `installApp` |
| `TheAppIsDeleted` | `app` is `volatile`; `installation` `requires` it and `token` `requires` that, so all three go. `appRejected` of `mintToken` is how a run may hear of it |
| `TheInstallationIsRemoved` | `installation` is `volatile`, and `token` goes with it. `installationGone` of `mintToken` is how a run may hear of it |

## Left out

- An app the host configured: `appConfig`, `adoptConfiguredApp`. With one,
  `notPermitted` leaves another way to an app.
- An app made under another account (`wrongOwner`), which ends the run.
- Answers that say to try again (`rateLimited`, `unavailable`), those that
  leave it open what happened (`timedOut`, `abandoned`), and the end of a
  hand-off's time (`expires`).
- Probes, and how often anything is tried: a run in the model may go round for
  ever. That every run ends is a property of `check`.
- That the token runs out, and that the code does so before it is traded.
- What Ceremony believes that is no longer so: here it knows at once.
- `githubUserAccess`, the other flow in the file.
- Storing, leases and several callers: `verification/kernel/`.

`check` in `src/kernel/model.ts` plays the whole declaration, with what is left
out above, in `tests/kernel/github-app.test.ts` and `tests/kernel/flows.test.ts`,
and `verification/kernel/second-checker.ts` has TLC do the same with the module
that is made from the declaration. The model here is written by hand and nothing
compares it with the code. It adds the rules in the person's words and the
chart.

`verification/github-handoff/` is about another implementation,
`src/server/recipes/github.ts`.

## Chart

`chart.mmd` is drawn by the `/statechart` skill from `ConnectGitHub.tla` with
`view.mjs`. That view gives every action its words.

## Sync

The model describes `src/kernel/flows/github-app.ts` at commit
`8c5e3baf793917d3192431731219d90d6c244328`.
`.claude/skills/verify-connect-github/SKILL.md` says how to keep it in step.
