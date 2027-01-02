# The ceremony kernel

`src/kernel` is a restart of Ceremony's core from first principles. It does not
replace the existing server yet; it is the foundation the existing flows move
onto. This page says what it is, why it has this shape, what is checked and
what is not.

## The problem with a script

The existing GitHub path was built as a script: prepare the app, hand off,
convert, install, verify. Every way a step could go wrong was then added where
it was first met. The survey behind this work found the result: every GitHub
API error funnels through one `catch` into `uncertain`; rate limits, a pending
organization approval, a name conflict and an existing installation have no
handling of their own; a finished installation is never looked for, so an
expired artifact sends the person back to GitHub.

A script has a position, and a failure is a detour from it. Each detour needs
its own way back. That is the whack-a-mole.

## The shape

A ceremony is declared, not scripted:

- **Facts** are what has to be true: an account is chosen, Ceremony holds an
  app, the app is installed, a token is held. A fact says what it rests on,
  whether the world can take it away, whether a probe can see it, whether a
  probe can find it from nothing, and whether its value is secret.
- **Operators** establish facts. An operator names what it requires, what it
  establishes, what single-use input it spends, who runs it, and **every way it
  can end**. An ending is one of six kinds: established, retry, unsure (the
  effect may have happened), blocked (plan around it), invalidates (a belief
  was stale), terminal (a named stop). There is no seventh. An adapter cannot
  return an ending its operator does not declare: that is a type error, and at
  run time it is treated as a lost reply.
- The **controller** is two pure functions. `decide` maps what the controller
  knows to the next thing to do; `absorb` folds what happened back in. There is
  no step counter. Its state is its knowledge, so resuming after a crash, being
  run a second time, and taking the next step are the same act.

Everything else follows from that shape.

**Skipping and minimal paths.** `decide` plans the cheapest operator sequence
from what it knows to the goal, assuming unknown facts hold. If the plan leans
on an unknown fact, that fact is probed first; if it leans on none, the plan is
already the cheapest for the real world and its first step runs. So nothing is
established that already holds and nothing is probed that could not change the
plan. With a valid token the GitHub flow does one probe and stops. With the app
held and not installed it asks for one thing.

**Fallbacks.** Several operators can establish the same fact. When one reports
`blocked` or spends its attempts, the next plan simply does not contain it. A
fallback is not written; it is what replanning does. Device sign-in appears in
the GitHub user flow only when the consent page cannot be opened.

**Minimal components.** A human operator carries the interface it needs. The
interfaces on some fault-free path are necessary; the ones only a fallback
reaches are contingent; the rest are dead declarations. `derive` computes this
from the flow. Nobody lists components.

**Durability.** Work is journaled before it starts and when it ends. Values
are staged before the journal entry that commits them and promoted after. The
vault is the controller's durable memory: a run starts believing the facts it
has custody of that no probe can check, and the operators that use them are
the ones that report them stale.

`storeJournal(store, { tenant, runId })` from `@ceremony/auth/kernel/store` keeps
the journal in an `AsyncCeremonyStore`, on SQLite or PostgreSQL, encrypted like
the rest of the store. A run has one record, of kind `kernel-journal`, and an
append replaces it over the revision it has read. So when two callers race for a
place in the journal the store itself refuses one of them, and that refusal is
the `JournalConflict`. Any other failure of the store is passed on as it is. A
`runId` has to be one the store takes as an id: letters, digits and `_.:@/-`, at
most 200 of them.

`storeVault(store, { tenant, vault })` from the same entry keeps values there.
Each value has a record of its own, of kind `kernel-vault`, encrypted with the
host's keys. Its id is a digest of the vault's name and the value's, so both may
be any text. The names are not secret and the digest has no key. A change names
the revision of the record it replaces, or that there is none, and the database
makes that comparison. A name that keeps nothing has no record. A value is kept
as JSON: one that JSON would change, such as a date or a number that is not
finite, is refused with an error that does not say the value, and a field that is
`undefined` is left out. The version of a value is kept with it, so sealing the
records again under a new key changes no version. Every name whose value was
deleted leaves its last revision in the store, without the value. A run leaves
one for each thing it staged, and `encryptedBackup` refuses a store that has more
than 50,000 of them.

**What a vault must promise.** Any number of runs may share one vault, and each
of them changes it. So a vault says which version of a value it has, and changes
the value only over the version it is told:

- `version(name)` names the state of what is kept under a name, a name that
  keeps nothing included. Every change gives the name a version it never had
  before, also a change to an equal value and a deletion. Deleting nothing is no
  change.
- `put(name, value, over)` and `delete(name, over)` make their change only if
  `over` is still the version, and answer whether they did. The comparison and
  the change are one indivisible step for every process that uses the vault.
- Without `over` the change is always made.
- What `get` returns after a change was answered is that change or a later one.

A vault may have a `stage(name, value, held)` too: `put` for as long as the caller has
its run, and nothing but a `LeaseLost` after that. A caller that was held up for longer
than its lease then leaves nothing that a step made, or that a person has entered, in
the vault of a run that nobody goes on with. `storeVault` has it. It asks for the lease
in the transaction of its change, where `storeJournal` was given the same `store`
object, and beside any other journal `stage` is `put`. A host with a vault of its own
has two ways to the same promise:

- A vault that hands its calls on to one of `storeVault` hands `stage` on as well.
- One of another kind needs a journal of its own in the same database. What `hold` of
  that journal answers has a `lease`, which is whatever the two agree on, and `stage`
  looks at it in the same indivisible step as it makes the change.

A vault without `stage` works, and has the limit that is named below.

A version is a string and may be stored: the kernel keeps it with the changes a
journal entry stands for. A finding of a probe names the versions there were
before the probe was asked, for the fact and all that rests on it. A step that
reports a value bad or uses it up names the version it was given, and the versions
there were then of all that rests on it. A run that finds a value missing does the
same for what rests on that. So a value goes with the one it was made from, and
never with a report about an older one. The values a step or a page is given
belong together: they are read again as long as another run stores one of them, or
something that rests on them, meanwhile. A value whose version nobody knows is not
dropped. A value a step makes replaces what there is when it is made, or the one
it used. An adapter that puts a value in the vault itself, so that other runs have
it at once, names its fact in `stored` beside the values. The run then stores
nothing for it, and what others have put there since stays. An adapter may also
name in `over` the version that it knew before it asked for a value. The run then
stores the value over that version or where nothing is left, and over nothing
newer. That is for an adapter that could not put it in the vault. A change that is
refused is not made: somebody has stored something since. If what is there is then
no use to the run, the run finds the value missing and looks for it again. One
case is made good at once. When another run drops the value that a new one was
about to replace, the caller that made the new one stores it all the same.

That holds only for the caller that made it. If that caller dies after its result
is journaled and another run drops what is there, the caller that takes over
leaves the place empty: what was dropped may as well have been the new value,
stored just before the first caller died and found bad since. The run then finds
the value missing and gets another, from a probe or a step. For a value that
nothing but a person can bring back, such as a refresh token that was just
rotated, the person is asked again.

Some of this is done over when another run changes the same name in between:
reading values that belong together, keeping a page, and adding to what another
run found a token to have lost. None of these loops has a count that ends it, and
none needs one. Each turn is there only because somebody else's change was made,
and it takes a few calls to the vault, where a run that stores a value anew has
had to ask a provider or a person first. A page is written only by callers of the
one run, twice each at most. A caller held up past its lease is taken over from
like any other, and the journal then refuses what it found.

**A page shows one thing.** What a page shows is kept in the vault from just
before its request is opened until it is closed, apart from the facts. A page
shown again shows that, whatever has become of the facts. If the vault loses it,
nobody can tell what the person saw: an answer that has come in is taken, though
it drops no value, and otherwise the request is closed as a lost reply and asked
anew.

**One caller at a time.** Every machine step is journaled with an owner and
the moment its lease runs out, one minute after it began. Until then the step
is another caller's work, not a crash: a second `advance` returns
`{ status: "busy", until }` and changes nothing. From `until` on the step is
taken for a crash and the run goes on. A reply that comes in after that is
refused with `JournalConflict`, and nothing of it reaches the vault. A caller
makes its call only while its own lease runs: one whose begin entry took longer
than that to write makes none, and the attempt counts as a lost reply. What a
result changes in the vault is leased the same way, from its journal entry until
the last change is made. A caller that finishes those changes for one that is
gone journals a claim first, so of several that resume at once only one touches
the vault. It then looks again, and changes nothing if they were made meanwhile.
A person's answer and a value found missing are staged under no lease, so any
number of callers may stage one at the same place. The vault lists them there
before they do. Whoever goes on drops what the others left, with a claim first
where the journal has not moved on. So a run that has ended leaves nothing
staged, whichever of its processes died one after the other. Where the vault has no
`stage`, or the journal no lease of its own, a caller that another one overtakes while
it stages, and that dies before its own entry is refused, may leave a stage behind.
`verification/kernel/Stages.tla` checks this.
A caller that fails without dying, because its journal or vault rejected a call,
gives its lease up and nobody waits for it. `now` in
`RunDeps` is the clock; it defaults to the time of day.

**A run is over when its journal says so.** Once the values of the goal are in the
vault, and before `advance` answers `success`, the journal gets the entry
`{ kind: "over" }`. `advance` on a run whose last entry is that one asks no probe about
what it holds and adds no entry, however old its values are. If the vault has lost a
value the run has to get it again. It is open from that entry on, until the next `over`.
Only the lost value is asked for then: the other goal facts are not looked at, for
success or for a step that uses one, though one of them may have ended since.

Whoever comes to any other journal goes on from the middle of somebody's work, and what
the caller before knew may have ended since. The first entry of the next caller says
that it goes on from there (`resumes: true`, or the claim). From that entry on no goal
fact counts for success until a step has made it anew or its probe has looked at it.
Every goal fact is observable, so each can be looked at. One that a step uses, or that
something it uses `requires`, is looked at before that step begins: the step need not
notice that it has ended, and what it made would count as made anew. A caller that dies
between two of these looks, or after the last one and before `over`, has not ended the
run, so the next one looks at all of them again. A probe that finds the fact gone sends
the run on to get another. One that fails says nothing: it is asked again within
`probeAttempts`, and where nobody answers the run fails and the value stays. Any other
fact is not looked at: the step that uses it can say that it is bad (`invalidates`), and
that holds for one no probe can check too. So where such a fact has ended and the step
that uses it answers that all is well, what it made counts.

Two other journals ask for no look, as the caller before may have answered with what they
show: one with an open request and no answer staged for it, and one whose last entry is
the rest that the next step waits for. The journal does not say whether that caller got to
answer. So where it died just then, what it had looked at or made before still counts when
the run goes on, however old it is by then.

A journal written before there was such an entry does not say that its run is over. The
next call looks at each goal fact once and adds the entry. Code from before then cannot
read a journal with the entry: `advance` rejects with a `TypeError`, and changes
neither the journal nor the vault. So while two versions run side by side, a run that the
newer one has ended is answered by that one only.

**The lease is the store's.** A journal may have a lease of its own on the whole
run, and `storeJournal` does. It is the store's claim on the run's record, ended
by the database's clock, so the clocks of the callers do not matter. `advance`
takes it before it reads anything and gives it up when it returns or fails.
While one caller has it every other is told `busy`, whatever that one is doing.
So a run that waits for a person is held by nobody, but a call may find it taken
for the moment another caller looks at it. `until` is then one whole lease from
now, as the store does not say what is left of the one that runs: a host with a
person's answer in its hand should call again sooner.

A holder renews its lease three times a minute for as long as it lives, so a
step may take longer than a minute. One that is killed keeps the run for what is
left of its last minute. A renewal that fails or is never answered does not keep
the next one from being asked for. A holder that was held up may have lost its lease
without knowing. So every entry is appended in the transaction that finds the
lease still running, and no machine step is called before the store has said
once more, after the step's begin entry, that the run is still this caller's. A
caller that has lost it is refused with `LeaseLost`, a `JournalConflict`.

The journal's entries are the same with either lease. In a run the store leases,
the `lease` of an entry says only whose the work was: the next holder finds by it
what that caller had staged, and finishes it as after any crash, with the same
claim. The end of that lease is not looked at. The store's lease says who may go
on, and the journal says from where. A journal without a lease of its own, such
as `memoryJournal`, has only the leases in its entries. All callers of one run
must go through the same kind of journal.

**Deadlines.** A human operator may declare `expires: { after, outcome }`:
how many milliseconds its request stays open, and the declared outcome that is
recorded when nobody has answered by then. The moment is written to the journal
when the request is opened, and `advance` returns it as `wakeAt`. The kernel
holds no timer: the host calls `advance` with no answer at `wakeAt`. An answer
one tick before it is taken; from `wakeAt` on every call records the declared
outcome and ignores the answer it carries. Waking a run early, or twice, changes
nothing. If the host never wakes it, the next call finds the deadline passed.

**A provider's rest.** An adapter of a machine step may add `retryAfter` to an
outcome that is a retry: how many milliseconds the provider asked to be left
alone. The journal keeps the moment that ends, and until then `advance` returns
`{ status: "waiting", wakeAt }`, asks nobody and reads no fact. A `retryAfter`
that is no positive whole number is no rest. Where the step is given up with that
answer, the run fails or goes another way at once, and the journal says so beside the
moment (`goesOn`).

**Woken by the outbox.** `storeJournal(store, { tenant, runId, subjectId })` puts
each such moment, a deadline or the end of a rest it waits for, in the outbox of the
store, in the transaction of the journal entry that names it. So does the work of the
run, for the case that whoever does it dies. The host's pass then goes on with the run,
and nobody else has to call:

```ts
await deliverContinuations(
  store,
  actor, // the tenant and the subject the run was given
  new Map([[WAKE_TASK, wakeRuns(store, tenant, (runId) => goOn(runId))]]),
);
```

`goOn` calls `advance` with no answer: only the host knows the ceremony and the
adapters of a run. Nothing here makes the passes. The host does, from a timer, a
cron or a worker, and a run goes on at the first one after its moment, by the
clock of the store.

A pass that is early leaves the entry alone. An entry that is delivered twice, or
after the run has gone on, does nothing. Before a run is gone on with, the outbox
gets another entry for it, due a minute later, which is closed once the run waits
or has ended. So a pass that dies, fails, finds the run busy or has a clock that is
behind is made up for by a later one. That other entry is about the run wherever
it is by then. `verification/kernel/Wakes.tla` checks that a run always has an entry
left that will wake it, whichever caller dies.

From its first `begin` on, a run that is neither over nor waiting has one entry for
all the work it does until then, however long that is. It is made in the transaction
of the journal entry that begins the work, due a minute later, and closed in the one
that ends it. An entry that a pass is delivering just then is left to that pass. A
caller that lives for longer renews its lease: the pass finds the run busy and leaves
another entry. While a person's answer is put in the vault the journal still says that
the run waits for them. So the run gets an entry before that, in a transaction of its
own, which the answer's own journal entry closes. A run whose journal is given no
`subjectId` gets none of these.

A provider's rest wakes the run when it ends, not before. One that the run does not wait
for wakes nobody: the run is in the middle of its work, and is woken as such.

A caller that finds a run busy and has more to do for it than going on can leave an
entry too: `wakeAfterLease(store, { tenant, runId, subjectId })` has the run woken a
minute later, wherever it is by then.

A run that is over is not woken. `advance` on it would make again, or ask the person
again for, whatever the host has taken out of the vault since. So the run's record
says that it is over, whoever ended it, before `advance` answers `success` or
`failed`, and a delivery that finds this does nothing. Take what a run made out of
the vault only after one of these answers, not when it shows up there. A caller may
still call `advance` on a run that is over. If that adds an entry to the journal the
run is open again, and is woken again.

After such an answer the host may delete the journal too, with the entries of the
run still in the outbox. A delivery that finds no journal, or one that does not
reach the entry it is about, does nothing, so it does not begin the run anew.

A delivery that has looked at the record just before the run ended, or just before
its journal was deleted, goes on to call `advance` all the same.

A request that ran out says nothing about what the person did elsewhere: a
write behind it may still land. So a step that is not idempotent may only expire
as `unsure`, the same ending as a lost reply. It is asked for again only after a
probe has found its fact absent. If a probe finds the fact, the run goes on from
it; if no probe can tell, the step leaves the plan and is reported in
`leftBehind`. The checker plays an expiry as what it is, one of the operator's
declared outcomes.

## What was compared

| Approach                                 | What it gives                                         | Why it is not the kernel                                                                                 |
| ---------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Free monad or generator effects (Effect) | Typed errors, composition, a good runtime             | Continuations are opaque functions: the flow cannot be enumerated, so it can only be tested, not checked |
| Explicit state machines (statecharts)    | Enumerable, drawable                                  | Transitions are hand-written, so the ones nobody thought of are missing: the same whack-a-mole, tidier   |
| Durable execution (Workflow, Temporal)   | Replay, timers, retries                               | Durability of a script. It resumes the position; it does not ask whether the position still makes sense  |
| Session types, choreographies            | Protocol fidelity between parties, no deadlock        | Describes the conversation, not what to do when the world changed between two messages                   |
| Workflow nets and soundness              | A precise meaning of "always able to finish"          | The right property, taken; the net itself would be a second artefact to keep in step                     |
| TLA+ for the whole design                | Mature checker, good counterexamples                  | A model beside the code drifts. Used here for existing code, and generated as a second checker           |
| Planning with nondeterministic outcomes  | Fallback as policy, "reach the goal whatever happens" | Taken: this is the controller. The declarations are the planning domain                                  |
| Build systems (Make, Shake)              | Do only what is out of date                           | Taken: a probe is an up-to-date check, a fact is a target                                                |

The kernel is the combination the table points to: a planning domain with
typed, total outcomes; a controller that is a pure policy over knowledge; an
explicit-state checker that runs that same controller; a journal for
durability. The one move that matters is that **the checker and the
interpreter call the same `decide` and `absorb`**. Only the world is modelled,
and its contract is the declarations.

## What is checked, and how far

`check` plays every environment the declarations allow against the controller,
from every starting world, and checks on every state:

| Property              | In one sentence                                                                |
| --------------------- | ------------------------------------------------------------------------------ |
| `terminates`          | Every controller step lowers a ranking measure, so every run ends (see below)  |
| `belief-sound`        | What the controller believes is true, or was until the world changed it unseen |
| `precondition`        | An operator runs only when everything it requires is held                      |
| `success-sound`       | Success is declared only with every goal fact held                             |
| `no-duplicate-effect` | A non-idempotent effect never lands on top of itself                           |
| `one-owner`           | No call of a machine step starts while it is out under another caller's lease  |
| `residue-accounted`   | Anything a lost reply may have left behind is reported by the run              |
| `recoverable`         | While probes alone could still find a way, a cooperating world reaches success |

Scope, stated plainly:

- **One step need not lower the measure.** A probe that brings back the missing
  value of a fact that was held all along teaches nothing new, so there the
  measure need only not rise. The step the value was fetched for comes next.
- **The world is a model.** Outcome reports are assumed truthful: an operator
  says a fact is gone only when it is. A probe is assumed to tell the truth. An
  adapter that lies can end a run as `unstable`; it cannot make it loop.
- **Lost writes.** The effect of a lost reply happens at once, never, or after
  any later step. It no longer lands once something it required is gone, a probe
  has found its fact absent, or an attempt under the same idempotency key has
  taken effect.
  So a fact a step has spent is not taken for gone while a lost write may still
  make it again: a probe looks once something needs it, and finding it back is
  counted as a stale belief. A person's step has no key, so an earlier attempt
  may land even after a later one has succeeded.
- **Two callers.** With `controllers: 2` the checker also plays a second caller
  on the same journal. Time passes between a machine step's begin entry, its
  call and its reply, and the second caller may take the step over at any moment
  the lease allows. `one-owner` can fail only there; the default is one caller.
  The leases of probes and of vault changes are left to
  `verification/kernel/Leases.tla`.
- **Missing values.** Before a step, a page or success reads values, the vault
  may turn out to have dropped one. The checker then plays what the interpreter
  does: a probe that finds the fact, finds it gone or fails, a value dropped
  again after its probe, and a value no probe can bring back.
- **Bounds.** By default the environment removes at most one fact, or the vault
  drops at most one value, per run (`invalidations`), and each operator's
  attempts are capped at two while checking. The properties depend on a budget
  running out, not on its size.
- **Large ceremonies.** Two flows are checked under a bound. GitHub user access
  is too large to explore whole under unbounded faults. Whole, it is checked
  against every combination of up to three. With one of its two parts replaced
  by a summary it is explored without a bound, once for each part. MCP
  authorization has close to two million states under unbounded faults, so the
  tests check up to four. The result reports the bound (`faultDepth`). The other
  twenty-six flows are explored whole without one.
- **Summaries.** `summarize(part)` checks a part on its own, again with
  every fact it needs and cannot make made for it, and again followed by a step
  that uses its goal, finds it gone or spends it, as the rest of the ceremony
  may do. It returns one operator whose outcomes are the endings of the part on
  its own. A part that breaks a property in any of these checks,
  was not explored to the end, or cannot reach its goal from what it asks for
  has none. The rest of the ceremony may share with the part only the facts the
  summary names. The part becomes one step, so an order in which the run leaves
  it half way and comes back is not explored, and what a failed part got done
  first is not shown. The summary names what each step inside that is not
  idempotent makes (`inside`), and the checker reports a step inside that
  the controller would run again while its effect stands or may stand. Where one
  step inside builds on another (`order`), the checker also reports a part that
  is run though the plan the ranking measure is taken from does without it. That
  is "terminates", and "belief-sound" too where the part spends what it made. It
  is reported in every such case, so also in some where the whole does not break
  it; the kernel's own controller never runs a part so. A part gives up when one
  of its steps has. Where the rest can make what the part does, the checker also
  lets such a part go on, as its other steps would. Lint refuses a summary beside
  an operator that makes only some of what the part does (`summary-shared`),
  since that operator could take turns with the steps inside. That a check with the
  summary reports what a check of the whole does is tested on random pairs and
  named examples under faulty controllers, not proved. Under a controller that
  decides from other beliefs than the ones it recorded, the check with the
  summary may name another property than the whole breaks.
  `src/kernel/summarize.ts` lists what is and is not preserved.
- **A second checker.** `toTla` (`src/kernel/tla.ts`) states a ceremony, its
  world, the controller and every property but `one-owner` as a TLA+ module,
  from the declaration alone. `verification/kernel/check.sh` asks TLC about
  every flow and compares the endings reached, the outcomes reported and the
  properties violated with what `check` found. A flow of more than 100,000
  states is compared for every combination of up to four faults.
  `verification/kernel/bounds-and-moves.ts` compares every flow for runs of no
  fault and of one, and generated declarations under changing bounds. The two share
  the declaration and this description of the rules, so a mistake in the
  description itself would be in both.
- **What `recoverable` does not promise.** No controller can undo having spent
  a one-time input on a belief the environment silently invalidated. The
  property is stated against what probes can find, net of single-use facts.
- **Lint is part of the proof.** `validate` refuses declarations the
  properties do not hold for. `stale-precondition`, `observable-support`,
  `single-use`, `consumed-detectable`, `ambiguous-invalidation` and the bound
  on the stale budget each came out of a counterexample; the rules are listed
  below.

Property tests carry the claims past the flows that happen to be declared:

- random well-formed ceremonies pass every property (`metatheory.test.ts`);
- a random ceremony with one part summarized breaks every property the whole
  one breaks, or the part has no summary, under controllers with one deliberate
  fault (`model-summaries.test.ts`, `model-summary-supplied.test.ts` for
  parts that need a fact the rest makes, `model-summary-faults.test.ts` for one
  step inside a part taking effect twice, `model-summary-order.test.ts` for one
  that takes what a lost reply of the rest may have made for absent and for the
  steps left of a part that gave up, and
  `model-summary-goal.test.ts` for parts whose goal the rest finds gone). The
  pairs are limited in two ways: the rest shares with the part only what the
  summary names, and the part costs far more or far less than the rest, so no run
  leaves the part half way for something cheaper and comes back;
- the fault-free run costs exactly what an independent search over fact sets
  says is cheapest;
- a finished ceremony run again does nothing but look;
- each property is shown failing for a controller with one deliberate fault;
- the interpreter is driven through scripted crashes, lost replies, removals,
  replayed answers, deadlines, second callers and dropped values on random
  ceremonies, with a world double written against the declarations (`run.test.ts`).

## What the checks found while this was built

These are kept because they are the argument for working this way. Each was
found by a property, not by inspection.

1. **Stale reports charged the wrong party.** An operator that truthfully
   reported a removed installation lost an attempt for it; with one attempt it
   was gone for good though success was still possible. Stale reports now have
   their own budget, and on one the controller re-probes what the step rests
   on before sending a person anywhere.
2. **A lint rule was unsound.** Requiring an operator to be able to report the
   loss of each volatile fact it needs is not enough: the app can be lost and
   made again while the installation of the old app stays gone. The rule now
   covers every requirement that rests on something volatile.
3. **Knowing is not holding.** A step that creates two things and loses its
   reply was modelled as both existing. A key nobody received is gone.
   "Lives only in the reply" became a property of the fact, and the interpreter
   checks custody before anything reads a value.
4. **A crash window.** Storing a result's values and journaling the result are
   two writes. Values are now staged under the journal position and promoted
   after the commit.
5. **An answer could be replayed.** A request was identified by the attempt
   number, which does not advance when a step is re-asked after a stale
   report. An old answer could be taken for a new one. Requests are now
   identified by where they were opened in the journal.
6. **The layout proof assumed the wrong browser.** See below.

## What an independent review found

After the above, a reviewer with no part in the design was asked to break the
claims with running code. It confirmed twelve findings; none was in a declared
flow, several broke general claims. All are fixed or stated as limits here,
and each fix has a regression test in `tests/kernel/review.test.ts`.

| Finding                                                                                          | Now                                                                                               |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| An invalidation naming two facts made the controller forget a third that still held              | Refused by lint unless a probe can check everything resting on the named facts                    |
| One removal could exhaust the stale-report budget on a long chain                                | The budget must exceed the number of facts; the default scales with them                          |
| Staged values were keyed without the run and promoted whatever was committed                     | Keyed by run and journal position; promoted only for the outcome the journal committed            |
| The interpreter could loop on a probe that says held with no value, or a vault that drops values | Both spend a budget and end the run; the loop has a hard ceiling                                  |
| A human answer could name any declared outcome                                                   | A person's choice must be an action the interface offers; other outcomes are the host's to report |
| The checker excused any false belief about a fact the environment had ever removed               | Seeing a fact gone ends the excuse for what rests on it; a controller that ignores it is caught   |
| `no-duplicate-effect` had no failing-controller test                                             | It has one                                                                                        |
| The interval reading of a maximum did not bound what the renderer computed                       | The renderer takes the operand itself; tests use arbitrary doubles                                |
| The prover took a bound that is not a number as non-negative                                     | Non-finite ranges are refused and such a bound is open                                            |
| Field labels were not wrapped, so a proved layout overflowed at 320 px and doubled text          | Labels are laid out like other text                                                               |
| Text breaks after a hyphen or slash before mid-word; the model did not                           | It does                                                                                           |
| The idempotency key did not change after a settled attempt                                       | It changes when the operator succeeds or a probe finds its fact absent                            |

It tried and failed to break the planner's optimality (4,300 declarations
against the independent search), the checked properties with single-fact
invalidations (6,500 declarations), the interpreter under scripted crashes
(63,000 runs) and interval arithmetic without hints (40,000 programs).

What it found that stays a limit:

- **A lease is a guess about time.** A machine step that is still out when its
  lease ends can run again beside the first. Where the leases are the journal's
  entries, an adapter must give up well within the minute, and callers on
  different machines must agree on the time to within that margin. Where the
  store has the lease, that takes a process that cannot reach the store, or does
  not run, for a minute while its call is out. An adapter that never returns then
  keeps its run for as long as its process lives, so it needs a time limit of its
  own. A change to the vault has no such limit: one that lands
  after its lease is refused if a later caller has changed the value. Two callers that go on at the
  same moment race for the journal: one wins, the other is rejected with
  `JournalConflict` before its step runs or a fact's value changes.
- **What wakes a run waits a minute for a slow caller, no longer.** A caller makes an
  entry in the outbox before it puts a person's answer in the vault. If it is held up
  for longer than a minute between the two, that entry may be used up. A vault that has
  `stage` takes the answer only from a caller that has the run still. In one without it
  the answer of a caller that then dies stays until somebody calls or the request's
  deadline comes, and for good where the run is over. A run in the middle of its work
  has an entry until the work is done, however slow its caller is.
- **A late write is only as safe as the provider's key or the probe.** In the
  model a lost reply's effect may land after any later step, the end of the run
  included. The next attempt carries the same idempotency key until the operator
  succeeds or a probe finds its fact absent. A provider that ignores the key can
  still leave two, and so can one that applies a request after a probe has
  answered that its effect is absent.
- **A lost hand-off can end the run.** A person's step is given no key, so a
  non-idempotent one whose reply is lost is asked for again only after a probe
  has found its fact absent. Where a fact it establishes can only come back with
  the reply, no probe can say that: the step leaves the plan, and a run with no
  other way fails as `unreachable` with the step in `leftBehind`. Creating a
  GitHub App is such a step. The host decides whether to start another run.
- **A deadline is read from the caller's clock.** Callers on different machines
  close a request at different moments if their clocks differ. A run whose journal
  names no `subjectId` is woken by nobody: it stays as it is until the host calls.
  And a request opened before its operator declared `expires` has no deadline.
- **A value is only as strict as its schema.** Each fact declares a validator
  (`value: of<T>(schema)`, any Standard Schema). An adapter result, a probe
  result or a person's answer whose value fails it is a defect, and nothing
  reaches the vault. What the schema leaves open, the kernel cannot see.
- **Some layout rules are true by construction.** Gutters, clearance and
  "starts below" hold because the layout is built that way; what their proof
  adds is the breakpoint arithmetic. Four rules are not: tab order, the first
  screen, the length of a body line and the baseline of a row. Each has a
  layout with every box in bounds that the prover refutes.
- **The first screen is a phone's, and only for short content.** The primary
  action is proved to be on a 320 by 568 screen where the title, body, values
  and fields end by 400 px. Longer content, and a wider or shorter screen, are
  not covered.
- **A shown value is measured in characters.** A fact an interface shows
  declares `longest`, the most characters shown of it. The kernel does not
  know which words a host draws for a value, so the host has to refuse one
  longer than that, as the harness does. The harness measures the printable
  characters of ASCII. One that is wider than all of those in the page's font
  (CJK in a narrow font, emoji) takes more room than the layout counts.
- **The length of a body line rests on what the page measures.** At most 75
  characters is proved for the `narrow` a page states. A page that measures it
  wrongly, or before its font is there, can draw a longer line. The harness uses
  system fonts and measures each body once. Of narrow letters followed by wide
  ones, the limit fits the narrow ones, so the other lines are shorter than they
  need be.

## Lint rules

`support-cycle`, `observable-support` (a fact a probe can see cannot rest on
one it cannot), `discoverable-observable`, `goal-observable`,
`given-observable`, `stale-precondition`, `consumed-detectable`, `single-use`
(a single-use fact is an input to exactly one step), `ambiguous-invalidation`,
`invalidates-required`, `operator-success`, `interface-required`,
`interface-outcome`, `secret-exposure`, `interface-shows`, `goal`, `bounds`,
`deadline` (only a human step expires, after a positive whole number of
milliseconds, with a declared outcome that is unsure, retry, blocked or
terminal, and only unsure where the step is not idempotent),
`value-unchecked` (a fact a person establishes declares a validator),
`shows-unbounded` (a fact an interface shows declares the longest value it can
hold), `summary-shared` (where a step stands for a summarized part, any other
operator makes all of the facts it makes, or none).
Warning: `given-fact`.

## Interfaces: the calculus

`src/kernel/interface` follows Shu Ding's calculus of interfaces. A layout is
one function from its inputs to the position and size of every box, written as
a straight-line program over four operations: a weighted sum, a product, a
ReLU and a step. A breakpoint is a step that blends both outcomes; a maximum
is a ReLU; a line count is a sum of steps.

The same program is read four ways (`algebras.ts`): exactly, which is what is
drawn; softened, so a layout can move through its own breakpoints; with
gradients; and as intervals, which bound it over a whole range of inputs.

`prove` shows a quantity never goes negative over a range. It bounds, splits,
reasons by cases where a range straddles a step, and uses a mean-value bound
where no step is left undecided. It returns a counterexample when one exists.

Two things go past the original:

- **Floating point.** Interval results are widened by one representable number
  on each side, so a bound contains the rounded answer the renderer computes,
  not only the real-number one.
- **Cancellation.** Weighted sums are flattened and like terms merged, so
  `width - (pad + (width - 2 * pad))` is stored as `pad`.

`sheet.ts` lays out a ceremony interface and states its rules: gutters, target
sizes of 44 px, clearance between neighbours, labels that fit their buttons.
They are proved for every width from 320 to 1280, every text scale from 1 to 2
and every font whose widest character takes from 0.5 to 1.3 of the font size
and whose full lines take from 0.2 to 0.8 of it a character,
for all 34 interfaces the flows derive, in under two seconds each but for the
link approval of auth.md identity assertion, which takes about ten. Without
label wrapping the prover returns the phone, text size and font that cut a
label off.

Four more rules are about what a person meets when every box is in bounds:

| Rule                                                                         | The layout keeps it by                                          | Refuted without it (`SheetOptions`) |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------- |
| Tab order is reading order                                                   | listing its boxes in `order`, which the page's document follows | `tabAsPlaced: false`                |
| The primary action is on a 320 by 568 screen when the content ends by 400 px | placing the primary action first, wherever it is declared       | `primaryFirst: false`               |
| A line of body text is at most 75 characters                                 | a body no wider than 75 characters of the least a full line has | `limitBody: false`                  |
| Buttons in a row share a baseline                                            | making each button in a row as wide as its label                | `fitActions: false`                 |

A value an interface shows is the one content whose length is not known in
advance. Its length is an input of the program, `length:<fact>`, and the rules
are proved for every length from nothing to the `longest` its fact declares.
The value has a box of its own below the body, breaks anywhere, and is given
the lines it needs; without them the prover returns a length, a phone and a
text size that cut it off. A second rule, stated from the width, the font and
the length alone, shows that the next line is given before the whole characters
that fit on the last one run out. An interface that shows a fact with no
declared bound is refused.

Scope: the rules hold to within 1/64 px. Text is measured by two numbers. The
first is `advance`: the most any character takes, as a share of the font size. Only the
page knows its font, so it measures that once, over every printable character,
kind of text and text size, and hands it to the layout as an input. A line with
room for so many of the widest character has room for as many of any, so text
always fits; in a proportional font a box can have a line to spare. The page
states the number in `data-advance`. A font wider than the range still gets
the lines it needs, but the other rules are not proved for it.

The second is `narrow`: the least a character takes on average over any 76 in a
row of the body, which depends on the words as well as the font. The page
measures it for each body, at every text size it offers. Every line of 76
characters is at least 76 times that wide, and the body is narrower, so no line
has more than 75, in a proportional font as in a fixed-width one.

What a page adds around its text is in `SHEET_STYLE`: the padding and border of
a button, the height of a field's control and the space above it, the font sizes
and the line height. The layout counts on those numbers and the harness writes
its styles from them, so the two cannot differ.

## In the browser

`examples/kernel` runs every flow the kernel declares behind a UI SDK primitive
(`@ui-sdk/core`, rendered as custom elements by `@ui-sdk/web`), which is in
`src/kernel/ui` and which the package exports as `@ceremony/auth/kernel/ui`. The
React component in `src/react/kernel-step.tsx` draws the same one. The primitive
holds the behaviour of one step: it takes one answer and then its controls are
off. The page places every box where the layout program puts it, and puts them
in the document in the layout's order, which Tab follows. The page
holds no secret and names no value; it says which action was chosen. For each
fact an interface shows, the server sends the words to draw and their bound.
An account name that does not fit its bound is asked for again, not cut short.

The page has a link to each flow (`/?flow=<name>`), and a flow is where it was
left when the page comes back to it. What the flows connect to is played from
their declarations (`examples/kernel/world.ts`): a step ends as one hopes until a
button of the page takes away what the run rests on, or has the next step end
another way. A flow in which nobody is asked anything has no choice to make, so
there each new run is what may end another way.

The step is a group with the title of its interface as its name. Enter in a field
gives the primary answer. Where an answer was not taken, `reopen` turns the
controls on again and puts the focus back where the person had it, unless they
have moved it since.

An agent on the page may answer through the bridge of the UI SDK
(`@ui-sdk/core/agent`). It is shown the open request, with its id, its actions
and the names of its fields, and never what a person typed. Its one action is
`answerRequest(requestId, action, fields)`. An answer to any other request is
refused, as is a second one. The host says with `agentAnswers` which requests an
agent may answer, and `agentMayAnswer(ceremony, operator)` works that out from
the declaration: not a step that asks for a secret or makes one, sends the
person to a provider, or asks only for consent. The primitive refuses an agent
all of those but a secret that is made of the answer, which only the declaration
shows, even where the host says otherwise. Without `agentAnswers` only a person
may answer. This keeps an agent that uses the bridge to its part; code that runs
on the page can still press the buttons.

Each step that has a deadline keeps it in the harness, or closes after
`HAND_OFF_MS` milliseconds. The server sets a timer for `wakeAt` and advances
the run then, whether or not a page is open. It passes `wakeAt` on to the page,
which asks where the run stands at that time and draws what it is told.

`examples/kernel/properties.ts` is a Bombadil specification. Bombadil answers
the interfaces, plays the environment, enlarges the text and resizes the
window, and checks in every state that boxes are where the proved layout put
them, text is never cut off, every value an interface shows is there and
whole, body lines are short enough to follow, tab order is reading order,
every target can be hit, nothing spills sideways,
no secret reaches the page, only derived interfaces and declared endings
appear, each only where the kernel lets it come after the one before, an answer
is final, and work settles.

Bombadil chooses what to press in one state of the page and presses it a moment
later. So that it never answers an interface it has not seen, nothing on the
page can be pressed while the page is at work, and a step that closes by itself
is off for a second before the next one is drawn. Two interfaces that Bombadil
sees one after the other then also came one after the other.

What each flow may show, and which interface or ending may come after which, is
in `examples/kernel/flows.json`. It is generated from the kernel:
`examples/kernel/generate.ts` listens to the controller while the model checker
plays every environment against it. Run it after a change to a flow or to the
controller; `tests/kernel/ui-flows.test.ts` works the same out a second way and
fails on a file that is out of date.

`npm run test:bombadil` explores every flow for the time given, one after
another, each in one of three font stacks: a fixed-width one, a proportional one
and a wide one (`/?font=wide`). The GitHub App is explored in all three. With 90
seconds each that takes 48 minutes, so CI does it in four jobs.
`npm run test:bombadil -- 90s --flow apiKey` explores one flow, and
`--model <path>` holds the page against another file of flows.

Its first run failed, usefully. The layout wrapped text by character count;
the browser wraps at spaces. The body of one interface needed a line more than
it was given at 390 px. The proof was sound for its model and the model was
wrong about the browser. Line counts are now the exact thresholds of greedy
word wrapping for the interface's own copy, still a sum of steps.

That is the division of labour. The model checker proves the flow. The prover
proves the geometry. Bombadil checks that the page obeys both, and tests the
assumptions the proofs rest on.

```sh
npm run test:kernel      # declarations, controller, checker, interpreter, layouts
# The journal, its lease and the values on SQLite and PostgreSQL, in about two
# minutes; the CI job kernel-store runs it
node --no-experimental-webstorage --import tsx --test "tests/kernel-store/*.test.ts"
npm run kernel:harness   # http://127.0.0.1:4180
node --import tsx examples/kernel/generate.ts   # writes examples/kernel/flows.json
npm run test:bombadil    # needs Chromium; not part of npm test, CI jobs of its own
```

## Flows declared

GitHub App access and GitHub user access (`flows/github-app.ts`, three parts
that compose by shared fact names), and twenty-six families in
`flows/catalog.ts`: API key, HTTP Basic, OAuth authorization code with PKCE and
refresh, device authorization, client credentials, token exchange, JWT assertion
grant, password with a second factor, magic link, passkey, federated sign-in,
mutual TLS, OpenID Connect with ID-token validation, account sign-in with a
choice after approval, auth.md anonymous start, auth.md claim, auth.md
service_auth, auth.md identity assertion, account registration confirmed by a
code, by a link or not at all, authenticator (TOTP) enrolment, MCP
authorization, HTTP request signing, Web Bot Auth, and public access. These are models of the protocols. A
connector binds one to a provider by supplying adapters for its machine steps.
`src/server/kernel/github.ts` has those of the two GitHub flows: each step is one
request with a time limit well under the lease, and
`tests/contracts/kernel-github.test.ts` has an answer for every outcome a step
declares. `probes.ts` beside it asks GitHub what is true now, and `routes.ts`
binds GitHub App access to a browser ([below](#the-github-routes)). `oauth.ts` has
the steps of the authorization code flow, with
`tests/contracts/kernel-oauth.test.ts` for its answers, and `oauth-routes.ts` binds
it to a browser ([below](#the-oauth-routes)). `device.ts` and `device-routes.ts` do
the same for device authorization ([below](#the-device-routes)), with
`tests/contracts/kernel-device.test.ts`. `client-credentials.ts` and
`token-exchange.ts` have the steps of the two OAuth flows in which no person takes
part, with `tests/contracts/kernel-machine.test.ts`, and the `-routes.ts` beside each
binds it ([below](#the-routes-without-a-person)). What these OAuth flows share is in
`oauth-runs.ts`. `credential.ts` has the steps of API key and HTTP Basic, with
`tests/contracts/kernel-credential.test.ts`, and `credential-routes.ts` binds both
([below](#the-api-key-and-http-basic-routes)). GitHub user access is bound to no host, and no other flow to a live
provider.

Every family in [the auth catalog](auth-catalog.md) has a declaration.
`tests/kernel/flows.test.ts` states what each one promises: every ending and the
document it comes from, the inputs a step spends, the facts that can be lost and
the steps that must not be repeated.

A person's step that waits on something at the provider declares how long it
stays open. A form that nothing waits for stays open until it is answered. The
ending the clock records says only that nobody answered, so the same code or
link is shown again. Each unanswered deadline spends one of the step's attempts,
three unless it declares another number; when they are spent the step leaves the
plan, and a run with no other way fails.

### Scopes, audience and tenant

A token for `read` is not the token a run needs when it asks for `write`.
`asking(flow, { scopes, audience, tenant })` returns the flow for one request,
with its own `advance` and a `view` of the vault. The steps, the interfaces and
every checked property stay those of the flow; what changes is which stored
values count as its facts.

- A fact whose value is good only for some access declares `access`: `token`,
  `approval` (a code, a refresh token, a grant), `request` (a device code or a
  signed assertion, which nobody has approved yet), `proof` or `place`. Its value
  is kept together with the scopes, audience and tenant it is good for. A `place`
  value is what the flow learned about one server (its metadata, the client
  registered there): the audience and tenant count, the scopes do not. A fact
  that declares no `access` is the same for every request on the vault.
- A value counts when it has every scope asked for, at the same audience, in the
  same tenant. A `request` has to match exactly. So asking for more than is held
  goes back to the person, and asking for the same or less asks nobody.
- Values for different audiences and tenants are kept side by side. For one
  audience and tenant the vault keeps the latest approval only. A value with too
  little is not deleted: it stays for a run that asks for less.
- A token that a probe finds to have lost some of its scopes is kept for the
  scopes it still has. A later run that asks for no more than those asks nobody.
  When two runs have each seen another scope gone, only what both saw is left,
  also when the token is of no more use to the run that adds its finding. A lost
  scope comes back only when a later probe finds all that its run asks for.
- A run that finds a token gone drops it only if nobody has written about it
  since. If another run has just recorded that it lost a scope, the token stays
  until the next probe.
- A value stored without `asking` has no record of its access. What a run learns
  about it is kept beside it and counts only as long as the value is there
  unchanged. A run that replaces it drops it. That takes two changes, so the
  newer value is stored with the version of the one it replaces, and from then on
  no run that was asked for an access finds the older one, also when the newer one
  is dropped or the run dies before it has deleted the older.
- The scopes of a token are the ones its value states in `scope`. When it states
  none, they are the ones that were approved or, for a refresh, the ones asked
  for. A probe that states none says nothing about a token the vault does not
  have, and that token covers no scope. Neither does a value stored by the flow
  without `asking`.
- What a probe finds is kept for the audience and tenant the run asks for. A
  probe that finds a token for another one has to answer that it is not held.
- An answer with less than was asked ends the step as `requestRejected`, or as
  `refreshRejected` for a refresh, which goes back to the person. Nothing of the
  answer is kept, so a token the provider did issue stays live there until it
  expires. The refresh token that was used is dropped as well, so a later request
  for less goes to the person too unless a token for it is still held.

Scopes are compared as names. An adapter for a provider that answers with other
names than it was asked with, or leaves some out (`offline_access` is a common
one), has to state the names the run uses. The adapter of the OAuth and device
routes adds `offline_access` where it was asked for and the answer lets the host
refresh. For a provider with other names, like Google with `email`, the connector
has to ask for the names the provider answers with. The adapter also has to send the
access that was asked for; the kernel does not. The families that can be asked
are the ones that end with an OAuth access token: authorization code, device,
client credentials, token exchange, JWT assertion and MCP authorization.
`asking` refuses any other flow.

## The GitHub routes

A deployment serves GitHub App access on the
kernel under `/api/v1/kernel/github/`, in place of the path that was there
before, `AsyncGitHubChildren`, unless `CEREMONY_KERNEL_GITHUB` is `0`. A run on the
kernel does not resume a host task when it is done, so a deployment with a
`CEREMONY_CONTINUATION_URL` stays on the path before unless the flag is `1`. No run begins on that path while the flag is on: a
connection, a recipe with a step at GitHub and an agent's `ceremony_connect` are
refused before there is a run. A run that was begun there goes on and ends there,
and connecting again in its session goes on with it. With the flag off the old
path is as it was, and the runs of the kernel are kept for when it is on again. An
embedded host passes `kernelGitHub: true` to
`createGitHubRuntime`. The routes are in `src/server/kernel/routes.ts`, on what all
connections share in `runs.ts`, and `hostedHttp` mounts them:

| Route                      | What it does                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| `POST runs`                | Begins a run, or goes on with the one this session has open. Answers a `RunStatus` and `runId` |
| `GET runs/{runId}`         | Goes on with the run if it can, and answers the same                                           |
| `POST runs/{runId}/answer` | Takes `{ requestId, action, fields? }` from a page, and answers the same                       |
| `GET runs/{runId}/human`   | Hands the person to GitHub: a page that posts the manifest, or a redirect to install the app   |
| `GET manifest-return`      | Where GitHub sends the person with the code of the new app                                     |

The return from an installation comes to
`/api/v1/teaching/github/installation-return` for both paths, because an app keeps
that address at GitHub for good. Its `state` says which path it is for.

- A run belongs to the browser session that began it. Another session of the same
  person begins a run of its own, and finds what the person has made before.
- A session has one open run. Where the host refuses the last one, or has another
  configuration by now, `POST runs` begins a run that takes its place, and the address of
  the old one answers for the new one from then on. A run that `POST runs` finds to be
  over keeps its address, which says how it ended. Where what it got is gone by now, it
  is opened again instead of saying that the person is connected. If it would ask the
  person for something then, and its session has begun another run since, its address
  answers for that one from then on.
- Where the host names no account, the person names one, and an app, its
  installation and its token are kept for each account. The name is for the runs
  of one session, so two sessions may connect two accounts. The first run of a
  session goes on with the account the person last connected. When a run ends
  because the person declined, GitHub made the app under another account, or the
  person cannot create apps there, the next run asks for the account again. So it
  does when the host no longer allows the account.
- Two runs of one person share one app. A run that would have the person create an
  app where another run has made one by now hands over to a new run, which finds
  that app. The address of the old run then answers for the new one, `runId`
  included. If the person has created a second app from a page that was open
  already, its code is not traded, and they are told that they can delete the app. The
  code is given up before they are told, so no other caller of their run trades it later:
  GitHub is not asked, and the run asks for an app again where there is none. They
  are not told so where the code was sent to GitHub by any caller, as that app may be the
  one in use.
  Of the runs of one person only one trades a code at a time, under the lease of
  that run, and only where there is no app. A run that comes to that step later
  takes the app there is. Where the store fails to keep a new app at once, the end of
  the step keeps it, unless another one that works was kept since, and no other code is traded until then. Whoever takes over the
  trade of a run that has lost its caller ends the step of that run first. An app that
  GitHub no longer knows gives way to one that it has just given, and GitHub is not asked
  about that one, as it may not know it yet. Where GitHub does not say whether it knows
  the app there, it is asked once more at the end of the step, and that app stays where
  it is silent then too. One that a lost caller had left
  is kept too where the older app is gone or its record was dropped meanwhile, unless
  GitHub says that it does not know the one that was left.
  A caller that has lost its lease leaves a trade that the next
  caller of its run has begun. It may still send its own code, which GitHub trades once.
  A return that comes while another run's trade is out for
  more than a few seconds is answered with a page that asks to load it again.
- A hand-off has a `state` of 32 random bytes, for one request of one run. The
  return becomes an outcome the host reports for that request, so it counts once
  and only while the request is open. One that comes again changes nothing. The
  exception is an installation: where its request is over and the run asks for an
  installation again, the return counts for that request, as GitHub confirms it.
- An installation is only claimed by the address the person comes back to. The
  host asks GitHub, signed by the app, whether it is there, on the target,
  without permissions the connection does not ask for, and
  usable, before the run hears of it. `setup_action=request` is reported as
  `approvalRequested`, which ends the run as `awaiting-approval`.
- A page sends the name of an action. An action that is done at GitHub is refused
  there, and the one value a page may name, the account, is checked against the
  host's `allowTarget` and with GitHub.
- The host's `authorize` is asked before anything is begun, taken or gone on with.
  A run whose configuration version is not the current one goes on for nobody. The
  configuration is asked for before the policy and once more after it, as the host may
  move on in between. A host that may also move back gives both answers at once, with
  `admission`, and is then asked nothing else about a run.
- `flushContinuations` wakes the runs of a subject, each under the session that
  began it. So the timer that calls `/api/internal/continuations` closes a hand-off
  nobody came back from and ends a rest GitHub asked for.

### The page

`@ceremony/auth/react/kernel` draws the connection. `KernelConnection` begins a
run or goes on with the one it is given, and shows every `RunStatus`: an open
request as its interface, and the others in words. It needs the optional peers
`@ui-sdk/core` and `@ui-sdk/web`, which the other React components do not, so it is
an entry of its own; its colours are in `@ceremony/auth/kernel.css`. The application
in `examples/web` shows it for the services that `/api/config` names in
`kernelConnectors`, and at `/?kernelRun={runId}`, where a person comes back to.

- `KernelStep` places an interface with the layout that was proved. It measures the
  font, the reader's text size (that of the root element over 16 pixels) and its own
  width, and again when one of them changes, without losing what was typed. Whatever
  decides a size is in the style of the element, so a stylesheet of the host cannot
  change what the layout counts on. The layout is proved from 320 pixels, so on a
  phone the connection has the whole width of its drawer. In a narrower one the
  texts still get their lines.
- The host answers each open request with `longest`, the bound of each value it
  shows, which the layout needs, and with `agentAnswers`, which is always `false`: an
  agent on the page answers over the person's session, and the host could not tell
  its answer from theirs.
- The page asks when a person does something and at the moment the host has named
  (`wakeAt`), and not otherwise. It reckons that moment from the `Date` of the
  host's answer, so a computer whose clock is wrong does not ask too soon. A run
  that is busy is asked again after one second, then two, then four and then every
  five, with the same answer if there was one. A moment that has passed with nothing
  changed is asked about ever less, down to once a minute.
- An answer that was lost or refused leaves the request open, with what was typed.
  An answer that comes back after the person has done something else is dropped.

`tests/browser/kernel-page.spec.ts` holds the page to this in the application, and
`npm run test:bombadil:page` explores it.

## The OAuth routes

A deployment with `CEREMONY_KERNEL_OAUTH=1` serves the authorization code flow
under `/api/v1/kernel/oauth/`. It is off otherwise. The providers are the connectors
somebody has approved: a run names a `bindingRef`, and is under the issuer policy,
the configuration and the scopes of that approval. Only an imported OpenAPI
description whose operations need one authorization code profile is offered. The
connection is one of the kernel: the operations of the connector do not use it, and
its own way to connect is as it was. An embedded host passes `kernelOAuth` to
`createGitHubRuntime`, which names the providers itself, and needs no GitHub.

| Route                      | What it does                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `POST runs`                | Takes `{ provider }`. Begins a run for it, or goes on with the one this session has open for it         |
| `GET runs/{runId}`         | Goes on with the run if it can, and answers the same                                                    |
| `POST runs/{runId}/answer` | Takes `{ requestId, action }` from a page, and answers the same                                         |
| `GET runs/{runId}/human`   | Sends the person to the provider                                                                        |
| `GET return`               | Where every provider sends the person back to. The host registers this address, under its public origin |

What is said of runs, sessions, actions, `authorize` and wake-ups
[of GitHub](#the-github-routes) holds here too. Beyond that:

- Each visit to the provider has a `state` and an S256 verifier of its own, so a
  person may be sent twice and come back by either. A provider that says it takes no
  S256 is sent nobody. One that wants the request pushed (RFC 9126) gets it so, anew
  for each visit.
- A return is looked at before the run hears of it: the session, the `state`, that
  the provider is still the one the person was sent to, the issuer in `iss`
  (RFC 9207) where the provider says it names itself or the policy asks for it, and
  one code or one error. Anything else is refused and changes nothing. An `iss` that
  is there has to be right in any case.
- What a person approved is kept for each provider and each configuration of it, so
  another session of theirs finds it. A change of the configuration asks again.
- An access token counts as there while it is good for another minute by the host's
  clock. Nobody asks the provider whether it was withdrawn.
- No run is answered as connected with an access token that has expired, however long
  ago it got the token, and also where a caller died before the run was told. A new run
  goes on in its place, and is answered at the address of the old one too. It
  refreshes, or asks the person again where it cannot.
- One run of a person refreshes at a time, and the others take what it got. That a
  refresh token or a code is sent is written down first, and one that was sent is not
  sent again unless the provider said that it did not take it. So where a reply is
  lost the person approves once more, and a provider that watches for a token used
  twice sees none. A provider may answer that approval with the refresh token there
  was before, and refreshes go on with it.
- A provider may keep one refresh token for an account and the client the host is, and
  so give the same one to a run under another name for that provider, under another
  configuration, or of another person who uses the account. What is written down of a
  refresh token is for everybody of the tenant who has it from that issuer: one of
  them sends it at a time, and the others go on with the one it was replaced with, up
  to 1,000 replacements later. After that the person approves again.
- The client is the one in the configuration, or one the host registers (RFC 7591)
  where the policy allows it. It registers one for the whole tenant, and only in a
  run that somebody with the `author` capability began. A client the provider says it
  does not know is dropped, and the next such run registers another.
- A provider that gives no refresh token, or does not say when an access token ends,
  is not one this flow connects: the step fails.

No page here shows these runs yet.

## The device routes

A deployment with `CEREMONY_KERNEL_DEVICE=1` serves device authorization (RFC 8628)
under `/api/v1/kernel/device/`. It is off otherwise. The providers are the approved
connectors whose operations need one device authorization profile. An embedded host
passes `kernelDevice` to `createGitHubRuntime`.

| Route                      | What it does                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST runs`                | Takes `{ provider }`. Begins a run for it, or goes on with the one this session has open for it |
| `GET runs/{runId}`         | Goes on with the run if it can, and answers the same                                            |
| `POST runs/{runId}/answer` | Takes `{ requestId, action }` from a page, and answers the same                                 |

What is said of clients, refresh tokens and what a person approved
[of OAuth](#the-oauth-routes) holds here too, and what is written down of a refresh
token is shared with those routes. Beyond that:

- The open request shows the address and the code, in at most 160 characters. The
  address has to be one with `https`, without a name or a password in it. A code that
  cannot be shown so is shown to nobody, and the step fails.
- Only a request asks the provider whether the person has approved: each of the three
  asks once, if the provider may be asked by then. `wakeAt` of the run says when to ask
  again. No timer asks, so an approval is found when the page is open or opened again.
- The first time is one interval after the code was given. `slow_down` adds five
  seconds to the interval. A poll without an answer doubles it up to a minute, and adds
  five seconds from there, and so does one whose caller died before it had kept the
  answer. It never gets shorter. It is kept in the store, for each code. A
  `Retry-After` is kept to as well, for a day at most.
- One caller asks at a time, and the others are shown the code meanwhile. A poll that
  ends nothing writes nothing to the run and spends none of its attempts.
- An action that says the person is done asks the provider like the others do. One that
  cancels ends the code here, and tokens that come for it later are dropped. They stay
  live at the provider until they expire.
- How a code ended is kept before the run is told, so a caller that dies in between
  loses no tokens. It is kept until a request has taken it: where the deadline of one
  passes meanwhile, the next request for the code is told, and an approval also goes to
  the next run. One whose access token has expired by then is refreshed. After a caller
  that died while it asked, the provider is asked again a minute later, or half a minute
  after the longer interval where that is more. A code is for one session, and another session of the person that
  has the approval by then goes on with it.
- The deadline of the request, half an hour, says nothing about the code. The same code
  is shown until the provider says that it is over.

No page here shows these runs yet.

## The routes without a person

Two OAuth flows end with a token that nobody approves. Client credentials (RFC 6749,
4.4) are under `/api/v1/kernel/client-credentials/`, and token exchange (RFC 8693)
is under `/api/v1/kernel/token-exchange/`. Both are off by default.

A deployment with `CEREMONY_KERNEL_CLIENT_CREDENTIALS=1` serves the first. The
providers are the approved connectors whose operations need one client credentials
profile. An embedded host passes `kernelClientCredentials` to `createGitHubRuntime`.
A deployment has no flag for token exchange, since it keeps no token of the person who
is signed in. An embedded host passes `kernelTokenExchange`, which also answers with
the token to trade.

| Route              | What it does                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| `POST runs`        | Takes `{ provider }`. Begins a run for it, or goes on with the one this session has open for it |
| `GET runs/{runId}` | Goes on with the run if it can, and answers the same                                            |

No run is ever `awaiting`. It is over, or says when to come again, and a timer wakes
it as well. What is said of runs, sessions, `authorize` and wake-ups
[of GitHub](#the-github-routes) holds here too. Beyond that:

- A signed-in person with the `executor` capability begins a run where `authorize`
  allows it, and an agent does not. The token of client credentials is the tenant's:
  whoever is allowed a run has the one there is. A token that was traded is the
  person's. Both are kept for each provider and each configuration of it.
- A second begin goes on with the run that is open. Where there is a token that is
  good for another minute, the run is connected with it and the provider is not asked.
  Of several runs that need one at a time, one asks, and the others take what it got.
- Both requests may be repeated, so one whose reply was lost is made again, a few
  times at most. A token that has ended is replaced by asking once more. A refresh
  token in an answer is dropped.
- The secret of the client and the token that is traded are written down nowhere. An
  answer with either of them in its access token or its scope is refused, whatever
  stands around it and whichever of its characters are escaped as a form does it. So a
  provider that answers an exchange with the token it was sent is not one this connects.
  Any other encoding of a secret is not noticed. The
  host is asked for the token each time one is to be sent, also by a run that a timer
  has woken, with `actorKind` "system".
- What the provider refused is not sent again in the same run. A digest of it with the
  id of the run is kept for that. The next run may send it.
- An exchange is asked for only where `tokenExchange` of the issuer policy allows its
  audience, its resource and the types of both tokens. Before it is sent, it is settled
  for whom the new token has to be: the `subject` the host names, or that of the token
  to trade, which has to be a JWT of the same issuer then. The new token is checked
  against that, the audience and the issuer, by its signature or by introspection,
  before it is kept.
- A provider that does not say when a token ends is not one these flows connect: the
  step fails.

No page here shows these runs yet.

## The API key and HTTP Basic routes

In two flows a person hands over a secret they have. A deployment with
`CEREMONY_KERNEL_API_KEY=1` serves API keys under `/api/v1/kernel/api-key/`, and one
with `CEREMONY_KERNEL_HTTP_BASIC=1` serves a username and a password (RFC 7617) under
`/api/v1/kernel/http-basic/`. Both are off otherwise. An embedded host passes
`kernelApiKey` or `kernelHttpBasic` to `createGitHubRuntime`.

The providers are the approved connectors whose operations need the one profile of
that kind, in a header or in the query, and whose reviewer has named a verifier: a GET
that needs the same profile, and that the fixed input gives no header and no body.
The verifier is what a secret is checked with.

| Route                      | What it does                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST runs`                | Takes `{ provider }`. Begins a run for it, or goes on with the one this session has open for it |
| `GET runs/{runId}`         | Goes on with the run if it can, and answers the same                                            |
| `GET runs/{runId}/human`   | The page that asks for the secret. Leads back where the run asks for nothing                    |
| `POST runs/{runId}/answer` | Takes `{ requestId, action, fields }` from that page, and answers as the first does             |

What is said of runs, sessions, `authorize` and wake-ups
[of GitHub](#the-github-routes) holds here too. Beyond that:

- The page sends what was entered in the body of one request, and clears the secret
  fields as it does. Without its script it sends nothing. No address, answer, error or
  journal has the secret.
- A field has 1 to 4,096 characters and no control character. Space around a key is
  dropped, and a username or password is kept as it is. A username has no colon. What
  cannot be used is refused before the run is told, so the request stays open.
- A check is one GET, and only the status of its answer counts. A success accepts the
  secret, 401 asks the person again, and 403 ends the run. After 429, 5xx or no answer
  it is checked again later, and a `Retry-After` is kept to, for a day at most. Any
  other status fails the step. A redirect is not followed. The verifier must refuse
  who has no good secret: a description that also allows the call without one is not
  noticed.
- The address of the check has `https`. Only a connector approved for loopback may have
  `http`, on this machine.
- What was entered is in the vault for that run alone, and is deleted when the run is
  over, however it ended. Where the configuration has changed, or the host refuses the
  run, the next wake-up of the run or the next run of the session deletes it. If another
  caller has the run at that moment, or died with it less than a minute before, the run
  is woken again a minute later, until it is deleted. What the provider took is kept for
  the person, for each provider and each configuration of it.
- A process that dies as it takes an answer may leave what was entered in the vault,
  sealed. The run is woken a minute later and goes on, and what was entered goes with its
  end: a run is said to be over only once that is gone.
- A new run checks the secret that is kept and asks the person only where there is none
  or the provider refuses it. Where the provider keeps giving a status that is none of
  those above, the run fails and the secret is deleted, so the next one asks. A run that
  is open when another session gets one gives way to a new run, which checks it.

## The existing code

The state machines already in the server are verified separately, as TLA+
models that point at the code, each with a project skill that reruns it. See
[verification](../verification/README.md).

## Coming from an earlier version

Two things changed for a host with declarations or a store of its own:

- A `Vault` also has `version(name)`, and its `put` and `delete` take the version
  they are to replace and answer whether they did.
- A fact that an interface shows has to say how long it can be, with `longest`. A
  ceremony that shows one without is refused (`shows-unbounded`). `CHARACTER` is no
  longer exported from `@ceremony/auth/kernel/interface`.

## Not done

- The existing server does not run on the kernel, but for the GitHub connection
  of a deployment, where `CEREMONY_KERNEL_GITHUB` is not `0` and no host task is
  configured. An embedded host has that off unless it passes `kernelGitHub: true`.
- A run on the kernel resumes no host task: `continuation` is for the runs of the
  existing server.
- The OAuth and device routes, and those without a person, use no client that is a
  metadata document, since they serve none, check no ID token, and offer no connector of an MCP server.
- The journal of a run, its record and the `state` of its hand-offs stay in the
  store after the run is over, and so does the note that a code or a refresh token
  was sent, with the refresh token that replaced it. Nothing deletes them. What is
  known of a device code goes when it has ended, and stays where nobody asks again.
- The harness keeps its journal in memory and sets a timer for `wakeAt`. It sets
  its own deadline on the two steps at GitHub.
