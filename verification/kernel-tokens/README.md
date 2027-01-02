# Verification of refreshes, polls and entered secrets

The connections of the kernel keep values that outlive one request, and that more than
one run may want at once: refresh tokens, access tokens, device codes, and what a person
has entered. `src/server/kernel/oauth-runs.ts`, `oauth-routes.ts`, `device-routes.ts` and
`credential-routes.ts` say what is written beside each, so that nothing is sent twice or
left behind. Each of these protocols has a model of its own here:

| Group | Model | About |
| --- | --- | --- |
| `told` | `Told.tla` | what a person is told of an access token that may have ended, or come since |
| `shared` | `Shared.tla` | the token that all runs of a tenant share, for which nobody approves |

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
