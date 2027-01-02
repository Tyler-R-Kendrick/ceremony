# Verification of the kernel's interpreter

`src/kernel/model.ts` checks the controller against every world a declaration
allows. With `controllers: 2` it also plays two callers whose machine steps are
leased (`one-owner`). The five models here cover what the interpreter,
`src/kernel/run.ts`, does around the controller: the leases, stages and claims of
several callers on one run, values the vault no longer has, and what wakes a run
that nobody calls.

    verification/kernel/check.sh

runs every config and compares it with the row it has in that script, then asks
two checkers about every flow (see "The second checker"). It took
seventeen minutes on four cores that other work was using too, and `Wakes`, added
since, takes fourteen more on one. `verification/tlc.sh kernel <Spec> <Config>` runs one
config.

## Leases.tla: leases, stages and claims

Several calls of `advance` on one journal and one vault. The journal has no lease
of its own, so only the leases in its entries count. The run needs a key;
one step makes it, another uses it and may report it bad, which drops it.

| Rule                  | What it says                                                                                          |
| --------------------- | ----------------------------------------------------------------------------------------------------- |
| `OneStepOut`          | While a machine step's lease runs, no other step of the run is out                                     |
| `OneOwner`            | No call is made while another caller's step is out under a lease that runs                              |
| `OneHandInVault`      | One caller at a time changes values in the vault                                                       |
| `VaultFollowsJournal` | The vault holds what the journal says it holds, or the changes that make it so are staged where the journal names them |

| Action                             | Code in `run.ts`                                                            |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `Read`, `LookForDue`, `LeaseCheck` | the start of `proceed`: `journal.read()`, `due`, `out` and `releasedKey`     |
| `ClaimDue`, `Again`                | `if (due !== undefined)` in `drive`: the claim, then the stage read once more |
| `Apply`, `Unstage`                 | `apply`: the change over the version the stage names; the stage dropped       |
| `Relook`, `Confirm`, `Store`       | `apply`: `while (made && !done)`, for a value refused that was just made      |
| `Tidy`, `Sweep`                    | `sweep`, on a restart and in `commit`                                        |
| `Recover`                          | `if (mind.pending !== null)`, for a machine step                             |
| `Free`                             | `if (released) await deps.vault.delete(releasedKey)`                         |
| `Decide`, `BeginStep`, `Call`, `Reply` | the main loop: `decide` and the version `inCustody` reads; the `begin` entry; `starts(mine, now())` and the adapter's call; its reply |
| `LengthCheck`, `Stage`, `Commit`, `Conflict` | `commit`                                                           |
| `Takes`, `Write`                   | `append` in `src/kernel/store/journal.ts`: one transaction that looks, compares and replaces the record; `memoryJournal` does the same in one turn |
| `Fail`, `FailAfterCommit`, `Die`   | the `catch` at the end of `proceed`; a process that stops                    |

| Variable                   | Code                                                       |
| -------------------------- | ---------------------------------------------------------- |
| `log`, `known[c]`          | the journal; the length of a caller's `entries`            |
| `staged`, `released`, `key` | the vault's `#staged:` and `#released:` keys, and the value |
| `due[c]`, `over[c]`        | `due`; `out.owner` when `released` is true                 |
| `cur[c]`, `until[c]`       | the ending `commit` is given; the last lease written        |
| `ver`                      | `vault.version` of the key                                 |
| `seen[c]`                  | `read` in the main loop; `now` in `apply`                  |

**Late changes.** `OneHandInVault` holds for callers that make their vault changes
within their lease. `LateVaultWrite` takes that assumption away, and
`VaultFollowsJournal` holds all the same: each change names the version it
replaces, so one that lands after a later caller's is refused. In
`BrokenNoCompare` the vault makes every change, and the rule breaks.
The claim and the second look at the stage guard the same rule in their own
way: with the comparison in the model it holds without them, so `BrokenNoClaim`
and `BrokenNoLookAgain` take the comparison out as well. The claim is still what
keeps callers out of the vault at the same moment (`BrokenNoClaimTwoHands`).
`ReachLeaseRefusedChange` shows that late changes do come and are refused. A
reply that comes in after its lease is refused by the journal.

**The journal's own refusal.** Every caller but the first of those that race for a
place in the journal is refused, by the store: an append names the revision its
caller has read (`Takes`). In `BrokenNoRevision` nothing is compared. Then two
callers that have read the same journal both begin the step, and `OneStepOut`
breaks. `tests/kernel-store/journal.test.ts` makes the same races on SQLite and
PostgreSQL, also with a caller that is shown an old record.

**The vault's own refusal.** `Apply` and `Store` compare and change in one step. So
does `storeVault` (`src/kernel/store/vault.ts`): a change names the revision of the
record it replaces, or that there is none, and the store refuses it when that is
no longer so. `tests/kernel-store/vault.test.ts` makes such changes race on both
databases, and has a caller that is shown an old record there too.

**Bounds.** Three callers, five journal entries and two ticks of the clock, or
two callers, seven entries and three ticks. A lease lasts one tick.

**Left out.** Other runs on the same vault, for which `Relook` is there:
`tests/kernel/store-compare.test.ts` plays two runs in every order. That a caller
which takes over does not look again (`JustMade`) costs a value only when another
run drops what is there: `tests/kernel/store-between.test.ts` plays that. The model
has one value, so nothing rests on it: `tests/kernel/store-rest.test.ts` plays
two runs with a value made from another. It keeps that value under one name, where
`asking` may have two (`heldIn` in `src/kernel/flows/access.ts`):
`tests/kernel/store-three.test.ts` stops or kills a run between the two changes
while two others use what it stored, and plays three runs in random orders.
A person's step, which has no lease and
whose stage is found through the vault (`Stages.tla`); probes, which are leased and committed
like steps; a vault write that was reported as failed and lands later.

## Held.tla: a lease that is the store's

Several processes on one run whose journal has a lease of its own, as
`storeJournal` has. The store's claim says who may go on, and the entries only
name whose work each piece was. There is no clock: a lease may end at any moment,
whether its holder is dead or held up. So nothing here rests on a renewal that
comes in time. Only the lease renewed right before a step's call is taken to last:
until its caller's own clock says that a whole lease has passed since it asked.

| Rule                  | What it says                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------- |
| `HolderCalls`         | A step is called only by the caller that holds the run at that moment                           |
| `OneStepOut`          | Two steps are out only where the lease of one ended by its time: no caller ends another's lease |
| `HolderWrites`        | Only the holder writes to the journal                                                           |
| `VaultFollowsJournal` | As in `Leases.tla`                                                                              |
| `HolderStages`        | Only the holder stages how a step ended                                                         |

| Action                              | Code                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `Take`, `Expire`                    | `hold` in `src/kernel/store/journal.ts`: `tx.claim`; the end of the claim by the database's clock |
| `Read`                              | the first `journal.read()` in `proceed`, in `run.ts`                                       |
| `Start`                             | `due`, `if (mind.pending !== null)` with `stagedBefore`, and the main loop                 |
| `Claim`, `Again`, `Begin`, `End`    | `write` in `proceed`, and `append` with a fence in `journal.ts`                            |
| `Renew`, `Age`                      | `beat` in `renew` in `journal.ts`: `tx.heartbeat`; the time its answer takes                |
| `Call`, `Reply`                     | the `performance.now()` check in `renew` and the adapter's call after it; its reply       |
| `StillLast`, `Look`, `Drop`         | `commit` and its `catch`                                                                  |
| `Stage`                             | `deps.vault.stage` in `commit`, which is `stage` in `src/kernel/store/vault.ts`: the lease (`StoreLease`) and the put are one transaction |
| `Sweep`, `Apply`, `Unstage`         | `sweep` and `apply`                                                                       |
| `Release`, `Fail`, `Die`            | the `finally` in `advance` and `release` in `journal.ts`; a rejected call; a process that stops |

`holder` is the row of the store's claim, `late` is there for the rules only, and
the rest is as in `Leases.tla`. Each `Broken` variant takes one check out:

- `FenceStage`: `lease.assertIn(tx)` in the transaction of `stage`. A vault of the host's
  own may have no `stage`, and is then asked for a `put`, which knows no lease:
  `HeldOwnVault` has that, and the other four rules hold.
- `FenceAppend`: `assertFence` in the transaction of an append.
- `RenewFirst`: `held.renew()` between a step's begin entry and its call.
- `RenewWhole`: `tx.heartbeat` in that renewal, where `assertFence` alone would
  leave a lease that may be over before its caller hears of it.
- `AgeCheck`: the comparison of `performance.now()` before and after it.
- `ReleaseOwn`: `assertFence` before `cancel`, which would end any lease.
- `KeepAdopted`: a caller refused with `LeaseLost` keeps the stage of its step
  while the journal has nothing in that place. The next holder may have read the
  stage and be about to journal it. Dropped then, and the next one dead before it
  has stored the value, the journal would name a value nobody has.

**Bounds.** Three processes and four journal entries, or two and seven. Each may
call `advance` any number of times.

**Left out.** That the claim is given to one caller at a time, and what `cancel`
and `heartbeat` do: `verification/persistence/Fence.tla`. That a lease is renewed
in time while its holder lives: `tests/kernel-store/lease-minutes.test.ts` waits
for it, and `tests/kernel-store/held.test.ts` checks that a renewal that fails or is
never answered keeps no later one from being asked for. Work staged without a
lease in the journal, which is found through a list: `tests/kernel/store-held.test.ts`
drops what was staged for a missing value by a caller that lost the run. That the
record says when a run is over (`Held.ended`), which adds no entry of its own: `Wakes.tla`.

## Stages.tla: what is staged without a lease

A person's answer and a value found missing are staged under no lease, so any
number of callers may stage one at the same place, and each may die. The vault
lists them there. A process here is one call of `advance`.

| Rule           | What it says                                                                      |
| -------------- | --------------------------------------------------------------------------------- |
| `NothingLeft`  | Once a run has ended and nobody is at it, no stage and no list is left            |
| `NamedIsThere` | A stage the last result names is there until its changes are made                 |

| Action                                        | Code in `run.ts`                                              |
| --------------------------------------------- | ------------------------------------------------------------- |
| `Read`, `ClaimDue`, `Apply`                   | the start of `proceed`; `if (due !== undefined)`; `apply`      |
| `SweepLook`, `SweepDrop`, `SweepList`         | `sweep`                                                       |
| `SweepLost`                                   | `sweepLost`                                                   |
| `Pending`                                     | `if (mind.pending !== null)`, for a person's step             |
| `Lose`                                        | the `lost` result in `inCustody`                              |
| `LookVersion`, `LookList`, `StillLast`, `Enlist` | `enlist`; the first two also `delist`                      |
| `Stage`, `Commit`, `Needed`, `Unstage`, `Delist` | `commit`, its `catch`, and `delist`                        |

**The limit.** `Stages` has several callers at once, and any of them may die at any
moment but one: while it stages, or clears that away, after another caller has
moved the run on. `ReachStagesLeft` lets it die there too, and its stage is left.
`StagesLost` has one caller after the other. Two at once, of which one stages a
missing value and dies as the other goes on some other way, can leave that stage
too. Where the vault has `stage`, as `storeVault` has, a caller that has lost its run
stages nothing (`FenceStage` in `Held.tla`): the limit is that of a vault without it.

**Bounds.** `Stages` has three calls, so two may die before the one that ends the
run, and four journal entries. With four calls it holds too, and takes five
minutes. `StagesLost` has four calls and six entries.

**Left out.** The versions and values a stage has, which are in `Leases.tla`; an
append that was made and whose reply is lost. `tests/kernel/store-ends.test.ts` and
`tests/kernel/store-lists.test.ts` drive the real `advance` through these deaths.

## Wakes.tla: what wakes a run that nobody calls

One run that waits, works, and waits once more or is over. A run that is over may
be opened again, by a call that finds a value of it gone from the vault. A moment
it waits for has an entry in the outbox, and passes over the outbox go on with the
run. The host may delete the journal of a run once its record says that it is over.
A pass may die or fail at any moment, and the claim of an entry may end while its
pass is still at it.

| Rule          | What it says                                                                                  |
| ------------- | --------------------------------------------------------------------------------------------- |
| `NotStranded` | A run that waits, or is in the middle of its work, has an entry left that goes on with it      |
| `OldIsLeft`   | The first entry of a wait does nothing when the run had left that wait before, nor the entry of some work once that is done |
| `OverIsLeft`  | No other entry does anything when the record of the run said that it is over, or was deleted   |
| `PassCloses`  | Nobody changes an entry while a pass delivers it                                              |
| `Woken`       | From its first `begin` until its record says that it is over, a run that does not wait has an entry left that goes on with it, whoever has it |
| `AnswerWoken` | The same while a person's answer is in the vault and the journal does not say so yet          |
| `WorkClosed`  | Once the run waits or its record says that it is over, no entry of its work is left but one that a pass was delivering then |
| `AnswerClosed` | Once a caller has journaled the answer it had, the entry it made for that is closed, unless a pass was delivering it then |
| `NothingKept` | When the record says that a run is over, the vault has nothing left that was to go with the run |

| Action                       | Code                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `Claim`, `Mark`              | `deliverContinuations` in `src/server/commands.ts`: the first and the last transaction            |
| `Look`, `Arm`, `Resolve`     | `wakeRuns` in `src/kernel/store/wakes.ts`: the first `look()`; `wakeAgain`; `resolve`      |
| `Ask`                        | `wakeAfterLease` in `src/kernel/store/wakes.ts`, by a caller that was told "busy"                  |
| `Reject`, `Failed`           | the `catch` around `go` there                                                                     |
| `Take`, `Answer`             | `hold` and `release` around `proceed` in `advance`, and what the handler makes of the answer       |
| `Leave`, `Wait`, `End`       | `append` in `src/kernel/store/journal.ts`, with `workWith`; in the same transaction `wakeForWork` and `closeMade` in `Leave`, `wakeAt` and `closeWake` in `Wait` |
| `Answering`, `Give`          | `Held.answering` in `commit` in `run.ts`, which is `wakeForAnswer`; the stage it puts in the vault after that, which the model lets a caller that has lost the run do too |
| `Rested`                     | the same `append`, for an entry with a rest and `goesOn`, which `settle` in `run.ts` says          |
| `Drop`                       | `ended` in `journalOf` in `src/server/kernel/credential-routes.ts`, before the `ended` of the journal |
| `Note`                       | `ended` in `src/kernel/store/journal.ts`, with `closeWake`, after the `over` entry of a run that succeeded; after it `proceed` in `run.ts` only answers |
| `Reopen`                     | an ending with a value missing: `inCustody` in `run.ts`, and the entry it appends, with `wakeForWork` |
| `Delete`                     | the host: `tx.delete` on the run's `kernel-journal` record                                         |
| `Come`, `Due`                | the clock of the run and that of the store                                                        |
| `ClaimEnds`, `LeaseEnds`     | the end of the claim on an entry and on the run                                                   |

`ent` is what is pending in the outbox, `claim` and `holder` are rows of the
store's claims, `by` stands for the revision `wakeAgain` answers, `noted` is `over`
in the run's record and `work` is `work` there, `given` is a stage for the request that
is open, and `moved` is the comparison of the journal's length. Each
`Broken` variant takes one check out:

- `WithEntry`: `wakeAt` in the transaction of the append.
- `LooksFirst`: `gone` in `wakeRuns`: the look for an entry after the one the delivery is
  about.
- `LooksWork`: `gone` there for the entry of some work: whether the run is still at that.
- `ArmFirst`: `wakeAgain` before `go`.
- `KeepsUnmoved`: the two returns that leave that entry, for a run that is busy and
  for one whose clock is behind.
- `LeavesInUse`: `wakeAgain` passes over entries that are pending. Two passes would
  share one otherwise, and the first to be done would close it for both.
- `LeavesClaimed`: `tx.claim` in `close`, which `resolve`, `closeWake` and `closeMade` share.
- `LooksOver`: the return in `wakeRuns` for a run whose record says that it is over.
- `LooksThere`: the return beside it for a journal that does not reach the entry the
  delivery is about.
- `Reopens`: an append leaves `over` out of the record it writes.
- `UndoneOnly`: the comparison of the journal's length after a `go` that failed.
- `WithWork`: `wakeForWork` in the append that begins the work of the run.
- `OwnName`: the position of that entry of the journal in the name. With one name for all
  work of a run, a pass that is about to close the entry of the work before takes away
  the one of the next.
- `WithAnswer`: `Held.answering` before an answer is staged.
- `ClosesMade`: `closeMade` in the append that journals the answer.
- `OnlyNext`: `goesOn` in the journal, which `restOf` in `src/kernel/store/wakes.ts` looks at.
  A provider may ask to be left alone with the last answer a step is given.
- `Closes`: `closeWake` in the append after which the run waits, and in `ended`.
- `DropsFirst`: a host with something in the vault that goes with the run drops it before
  the journal's own `ended`. That is where the routes for API keys and HTTP Basic drop what
  a person has entered. Nobody goes on with a run that is over, so what a process that
  dies between the two leaves would stay for good.

`BrokenWakesUndoesAll` and `ReachWakesSlowPass` have `WithWork` out too. The entry of the
work makes up for what they show, so with it nothing is stranded there. The check and the
limit are about what a pass makes for itself, which is all there is for a run that a
version without that entry has left in the middle of its work.

**The limits.** A pass is taken to have the lease of the run within a minute of
making the entry for itself (`Quick`). Held up longer than that, its entry may be
delivered and closed first, and if it then goes on with the run and dies, only the entry
of the work makes up for it (`ReachWakesSlowPass`, without that one). The same holds for a pass that has taken a
run just after it was over: if it adds an entry, as a value is gone, it is taken to
do so within that minute. And a caller is taken to put an answer in the vault within a
minute of making the entry for that. One held up for longer may leave it there until
somebody calls.

**Whichever caller dies.** `WakesCallerDies` has a caller that is no pass die anywhere, and
all rules hold. The work of a run has an entry from the transaction that begins it until
the one that ends it. A pass that finds the run busy closes that entry and leaves its own
(`KeepsUnmoved`), so `Woken` counts both. `ReachWakesByWork` shows that such an entry goes
on with a run whose caller died, and `ReachWakesAnswer` that a pass takes up an answer that
its caller never journaled. A caller that found the run busy may leave one more entry with
`wakeAfterLease` (`Ask`, and `ReachWakesAsked` shows that it is reached).

A rest is a wait only where the step that is next is the one it is for. Any other one is
`Rested`: the run stays in the middle of its work, and `Woken` holds for it. The model has
no moment for such a rest. `tests/kernel-store/wakes-rests.test.ts` looks at the outbox for
one, and has a caller die at every transaction around it.

A run is left alone once its record says that it is over. A pass that has looked at
the record before that goes on with the run all the same (`ReachWakesOverMeanwhile`).
So does one after a process that died between the last entry and `Note`: nobody has
been told then that the run is over. Where it died before the `over` entry the goal is
looked at again, which is a `Reopen` here. The same goes for a pass that has looked just
before the journal is deleted: `advance` then begins the run anew. A run that is
begun anew under its old name, by such a pass or by a caller, is not in the model.
`tests/kernel-store/wakes-over.test.ts` plays one that a caller begins.

**Bounds.** Two passes and two waits, or a pass, another caller and three waits.
Two entries besides those of waits and work may be pending at one time (`Agains`). Of work
there may be two with one pass and another caller, and one with two passes (`Works`): there
new work begins only once the entry of the work before is closed. Answers with values are
played in `WakesCallerDies` and the configs on its bounds (`Values`).

**Left out.** That a due entry is delivered at all: that is the host's to do. The
list `deliverContinuations` reads, which may be old: it claims an entry only at the
revision it has listed.

## Custody.tla: values the vault should hold

One caller at a time, one fact that may go, the step that makes it, which is not idempotent,
and a reader of its value. A caller may die, and the next one goes on from the journal
and from what is staged. The vault may drop the value at any moment, as often as
it likes; a probe may fail; the environment may take the fact away once. A second goal
fact is held from the start. It is there so that a caller can die between
two looks. The step may use it, and it may end while nobody is at the run: a step that is
given it then answers as always and makes nothing. Another run may drop its value from the vault once, so that a caller can also
die when it has fetched one of the two values and not the other. A run may have to ask a
person something before it can end, and then one caller opens the page and another goes on.

| Rule         | What it says                                             |
| ------------ | -------------------------------------------------------- |
| `OneEffect`  | The step never runs while its effect stands              |
| `NeverBlank` | Whoever reads the value is given one                     |
| `ReportsBelieved` | A fact reported gone is not believed any more, also not by a run that ends with that report |
| `Ends`       | The run ends, whatever the vault keeps dropping          |
| `NeverLapsed` | A run is over only when the last entry of its journal says so. Any other is not told over on a fact that a dead caller knew of and that has gone since |

| Action                                         | Code                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `Decide`                                       | `decide` in `policy.ts`; for a fact that is held, `unseen` and `resumes` at `succeed` in `drive` |
| `Act`                                          | the adapter and `settle` in `run.ts`; `established` and `unsure` in `learn` |
| `ProbeFinds`, `ProbeFindsNothing`, `ProbeFails` | `probe` in `run.ts`; the three answers in `learn`                          |
| `Stage`, `Journal`, `Store`, `Unstage`         | `commit` in `run.ts`, and `apply` for its last two                          |
| `Die`, `Resume`                                | a process that stops; `isInterrupted`, `due` and `if (mind.pending !== null)` in `drive` |
| `Entry`, `EntrySeen`                           | `resumes` in `write`; what `unseen` in `run.ts` makes of an entry            |
| `LookAtOther`                                  | the same `probe`, for another goal fact that is `unseen`: at `succeed`, or as `used` before a step |
| `OtherSeen`                                    | that probe, and where the fact has ended the step that makes it again       |
| `Find`                                         | `together` in `inCustody`, before and after a probe                         |
| `FetchOther`                                   | the same `probe`, for a value of the other goal fact that is missing in `inCustody` |
| `Dropped`                                      | the `lost` result in `inCustody`, and in `learn`                            |
| `Ask`, `Reply`                                 | the `begin` entry of a person's step and `awaiting`; the next call, with the answer |
| `SayOver`                                      | the `over` entry at `succeed` in `drive`                                    |
| `TakenForOver`                                 | `isInterrupted`, turned round                                               |
| `AfterReport`                                  | `reportStale` in `policy.ts`                                                |
| `Give`                                         | what a step's adapter is given, or success                                  |

**Over.** `said` is true while the last entry of the journal is `over`. `owed` says that a
caller died in a run that was not over, and that nobody has looked at the fact or made it
since, wherever that caller died. A caller that died when all was done but the entry has
left an open run (`ReachCustodyGoneWhenDone`). One that died after it has not, and the
next one answers without a look (`ReachCustodyOverAndGone`). Where a value is gone by
then, the entry of its probe opens the run again (`ReachCustodyOpenedAgain`).

**What a dead caller knew.** `unseen` is what the journal says of it and `owed` is what is
true, which the code cannot read. Five `Broken` variants take a check out:

- `LooksAtWhatWasLeft`: the probe of an `unseen` goal fact before success.
- `LooksBeforeUse`: the probe of an `unseen` goal fact before a step that uses it. What the
  step made on one that has ended would count as made anew, and be missed once that one
  is made again (`BrokenUsedUnseen`; `ReachCustodyUsesGone` shows the run gets there).
- `SaysItResumes`: `resumes` in the journal. A caller that resumes and opens a page before
  it has looked would leave a run that nobody knows was resumed (`BrokenResumesUnsaid`).
- `OverOnlyWhenSaid`: `isInterrupted`. A run in which all is held and seen would count as
  over without the entry, so a caller that died before it wrote that would leave one
  that nobody looks at (`BrokenOverUnsaid`).
- `BetweenLooksIsNotOver`: the same for a run in which all is held and not all is seen. A
  caller that looked at one goal fact and died before it looked at the other would leave a
  look that still counts, however old it is (`BrokenOverBetweenLooks`).

**The limit.** A caller that dies once it has opened a page, or journaled a provider's rest,
leaves what one leaves that has answered with it. So `Die` is not played while a run waits,
and what that caller itself knew is not `owed`.

A caller may also die between two steps with a goal fact in hand and another still to be
made. The second fact here is held from the start, so this model has no such run:
`tests/kernel/run-lapsed.test.ts` plays it.
`tests/kernel/run-over-made-on.test.ts` has the runs of `BrokenUsedUnseen`, with a caller
that dies at each write, and `tests/kernel/run-over-page.test.ts` those where the step
that uses the fact is a page.

Only a fact a probe can find is looked at. A goal fact always is one, and for the other
kind `CustodyUnfindableDies` does not ask for `NeverLapsed`.

**Left out.** The stage of a probe's answer, and a caller that dies while its probe is out:
what a probe says is taken as journaled and stored at once. A probe of the second goal
fact that fails, the budget spent where it is found gone, and a value of it that is dropped
twice. That it goes while a caller is at the run, or in a run where the step does not use
it, and that a run which was over is opened again on it: nobody looks at it then.
`tests/kernel/run-lapsed.test.ts` has a caller die at each write of a probe too. What a page shows, which the vault keeps apart from the facts while
its request is open, and a page that expires or is asked again (`keep` and `forgetPage` in `run.ts`). A lost reply takes
effect at once or never; `model.ts` plays the ones that land late, and plays
missing values for whole ceremonies. An adapter that has stored a value itself (`stored`): the
run then stores nothing for it, which is a vault that has it already, or has dropped it.
`tests/kernel/run-stored.test.ts` has it.

## The second checker

`check` in `src/kernel/model.ts` and `decide` and `absorb` in
`src/kernel/policy.ts` are written in one language by one hand. `toTla`
(`src/kernel/tla.ts`) states the same ceremony, world, controller and
properties as a TLA+ module, from the declaration alone. `second-checker.ts`
runs TLC on it and compares three things with `check`: the endings reached, the
outcomes reported and the properties violated. Any difference fails the run. It
means one of the two is wrong, and the one that is wrong is what to change.

    node --no-experimental-webstorage --import tsx verification/kernel/second-checker.ts

`ONLY=passkey` runs the rows with that in their name, `FUZZ_SEED` changes what
is generated.

| Rows                 | What they show                                                             |
| -------------------- | -------------------------------------------------------------------------- |
| every flow           | The two agree on what is shipped                                           |
| a flow with bounds   | They mean the same by each bound                                           |
| `generated sound`    | They agree on declarations nobody wrote                                    |
| `generated unsound`  | They agree where a lint rule is broken and a property fails                |
| `mistake`            | Each property can fail in both: one mistake is made in the controller of each |

| In the module                              | In the code                                               |
| ------------------------------------------ | --------------------------------------------------------- |
| `Plan`, `Settle`, `Spread`                 | `plan` in `plan.ts`                                       |
| `RightCommand`, `Pick`, `Relied`           | `decide` in `policy.ts`                                   |
| `After*`, `Stale`, `Charged`, `NoRepeats`  | `absorb` in `policy.ts`                                   |
| `Distance`, `Nearer`, `stuck`              | `rank` in `policy.ts` and its use in `check`              |
| `StepOf`, `Drop`, `ReportLost`             | `inCustody` in `run.ts`; `stepFor` and `drops` in `model.ts` |
| `Landing`, `Removal`, `Probe`, `Act`       | `successors` and `replies` in `model.ts`                  |
| `pass = "few"`, `"helped"`, `StillPossible` | the second pass of `check`                               |

`bounds-and-moves.ts` holds more rows. `npm run verify:models` runs it after
`check.sh`, and it takes the same three variables. It takes about two minutes on
four cores.

    node --no-experimental-webstorage --import tsx verification/kernel/bounds-and-moves.ts

| Rows                       | What they show                                                                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| every flow, 0 and 1 faults | Neither records a step that goes past the fault bound                                                                                                                  |
| `mistake`, 0 to 2 faults   | They agree on whether a mistake can be seen under a bound that small                                                                                                   |
| `generated`                | They agree under changing bounds, also with one stale report and with every input spent                                                                                |
| `needs`                    | A dropped value, a late write, a removal and the second look at what a lost fact rests on each change an answer: with that line taken out of the module the two differ |

**Bounds.** Those of `check`. A flow of more than 100,000 states is compared for
every combination of up to four faults, and its line says so.

**Left out.** `one-owner` and everything else that needs two callers. The
number of states is not compared, as the two do not cut a run into the same
states. An operator made by `summarize` may stand for steps whose effects are
counted one by one (`inside`) or that build on one another and may go on after
the part gave up (`order`); the module has no words for that, and `toTla` refuses it. Both follow one description of the rules, so a mistake in that
description is in both.

## Configs

- `Leases`, `LeasesLong`, `LateVaultWrite`, `Held`, `HeldLong`, `HeldOwnVault`, `Stages`, `StagesLost`, `Wakes`,
  `WakesCaller`, `WakesCallerDies`, `Custody`, `CustodyUnfindable`, `CustodyDies`, `CustodyUnfindableDies`: the
  rules hold.
- `Broken*`: one check taken out of the model. The rule named in the file must
  break, or the rule proves nothing about that check.
- `Reach*`: a statement that must be false. It shows the runs explored get as
  far as the hard cases. `ReachStagesLeft` and `ReachWakesSlowPass`
  break a rule outside its limit.

## What ties the models to the code

`tests/kernel-store/wakes.test.ts` makes passes over the outbox of SQLite and
PostgreSQL that are early, late, side by side or die on the way, with the real
`advance`. `tests/kernel-store/wakes-over.test.ts` does so with runs that are over,
or whose journal is deleted, and makes the two races of `BrokenWakesTakesPending` and `BrokenWakesNoClaim`.
`tests/kernel-store/wakes-again.test.ts` counts the entries that are left
after a pass that failed or found the run busy. `tests/kernel-store/wakes-died.test.ts`
has callers that are no passes die at every write: `Woken` on the code.
`tests/kernel-store/wakes-entries.test.ts` makes and closes the entries of an answer and of
work one at a time. `tests/kernel-bind/credential-ends.test.ts` kills a process at every
change until a run with a secret has failed: `NothingKept` on the code.
`tests/kernel-bind/credential-died.test.ts` does so while a secret is taken: `AnswerWoken`.
`tests/kernel-store/wakes-answered.test.ts` kills a caller at every write, between `Answering`
and `Give` too, and asks for an entry due within a lease whenever an answer is in the vault.

`tests/kernel-store/lease.test.ts` kills processes that hold a run on SQLite and
PostgreSQL and wakes callers whose lease is over, at the places of `Held.tla`.
`tests/kernel/store-held.test.ts` drives the real `advance` through the same with a
lease in memory, through the race of `BrokenHeldDropsStage` too.
`tests/kernel-store/held.test.ts` lets time pass for the leases in the store between
a begin entry, the renewal and its answer, as `BrokenHeldRenewsNothing` and
`BrokenHeldNoAgeCheck` do. `tests/kernel-store/staged-late.test.ts` has a caller lose its run
just before it stages, as `BrokenHeldStagesLate` does, and `vault-stage.test.ts` there asks
`stage` alone.

`tests/kernel/run-lapsed.test.ts` and `tests/kernel-store/lapsed.test.ts` have the callers of
the real `advance` die at every write, and hours pass: `NeverLapsed` on the code.
In the model one of two goal facts can go. `tests/kernel/run-lapsed-each.test.ts` has a goal
of three, of which two end, in every order of declaration. In
`tests/kernel/run-lapsed-between.test.ts` two or three callers die in turn, and short and
long waits come between them, so that a fact ends between two looks at the goal.
`tests/kernel/run-over.test.ts` generates ceremonies and has two callers die at every
write, between two looks, between two fetches and on either side of the entry that says
that the run is over.

`tests/kernel/model-two-controllers.test.ts` drives the real `advance` with a
journal that takes its time, on either side of a lease, and ties `OneOwner` to the
code. `tests/kernel/run.test.ts` and `tests/kernel/review.test.ts` drive the real
`advance` through the same cases: a caller told to wait, a claim under a race,
a stage kept for the caller that claimed it, changes already made when a
second caller claims them, a failed probe for a missing value and a value
dropped before its step begins. `tests/kernel/model-readers.test.ts` covers
`NeverBlank` for the other cases: a step is not called and a page is not opened
while a value is missing, and a page shows the values that were found though the
vault drops one before it opens. `tests/kernel/world.ts` drops values at random
in every scripted run. When `run.ts` changes in one of the places in the
tables, change the model first to match, then run `check.sh`.

`.claude/skills/verify-kernel/SKILL.md` says how to keep the models in step with
the code, and the commit at which the two were last compared.
