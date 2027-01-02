/**
 * A ceremony as a TLA+ module, for a second checker.
 *
 * `check` in model.ts runs the controller of policy.ts against a model of the
 * world written in the same language by the same hand. A mistake in either is
 * a mistake in the answer. The module describes the same controller, world and
 * properties in TLA+, from the declaration alone, and TLC explores it.
 * `verification/kernel/check.sh` compares the two answers. That comparison is
 * worth what the two do not share, so this file takes nothing but the
 * declaration: no plan, no policy and no model. From the compiled form it takes
 * the order of facts and operators and the run's budgets; what rests on what is
 * worked out again in the module.
 */
import type { Ceremony, Facts, Operators } from "./ceremony.js";
import type { CheckOptions, Property } from "./model.js";

/** What TLC checks. `one-owner` needs two callers, which the module has not. */
export type TlaProperty = Exclude<Property, "one-owner">;

/**
 * One deliberate mistake in the module's controller, to show that a property
 * can fail. Each changes what the right controller did and nothing else.
 */
export type TlaMistake =
  /** The end of a step takes nothing away from what was held before it. */
  | "keeps-what-is-lost"
  /** Attempts, blocked operators, failed probes and stale reports never change. */
  | "spends-nothing"
  /** An open run that holds any fact declares success. */
  | "succeeds-early"
  /**
   * Instead of a step it runs the last operator, in declaration order, that is
   * not blocked, was never charged an attempt, and requires and establishes
   * something that is not held. Where there is none it runs the step.
   */
  | "skips-requirements"
  /** Nothing is ever recorded as possibly left behind. */
  | "hides-residue"
  /** The operator that reports a stale fact is blocked as well. */
  | "blames-the-reporter"
  /**
   * An unsure outcome or a lost reply is taken for proof that nothing happened:
   * the facts a probe could check are absent and the operator is settled.
   */
  | "lost-is-absent";

export interface TlaOptions extends Pick<
  CheckOptions,
  "invalidations" | "faults" | "attempts" | "faultDepth" | "worlds"
> {
  readonly mistake?: TlaMistake;
}

export interface TlaModule {
  /** The module's name, which its file must have too. */
  readonly name: string;
  /**
   * The module. It defines `Init` and `Next`. As TLC explores it, it prints
   * with `PrintT` the string "ending <key>" for each ending it reaches, with
   * the keys `check` uses, and "outcome <operator>.<tag>" for each declared
   * outcome an operator reports. A line may be printed more than once.
   */
  readonly text: string;
  /**
   * The definition that states each property: an invariant is a formula over
   * one state, an action property has the form `[][A]_vars`.
   */
  readonly properties: Readonly<
    Record<
      TlaProperty,
      { readonly kind: "invariant" | "action"; readonly name: string }
    >
  >;
}

/** A TLA+ string. */
function text(value: string): string {
  const escaped = value.replace(/[\\"\n\t\r\f]/g, (c) =>
    c === "\\" || c === '"' ? `\\${c}` : JSON.stringify(c).slice(1, -1),
  );
  return `"${escaped}"`;
}

const set = (values: readonly string[]): string =>
  `{${values.map(text).join(", ")}}`;

const sequence = (values: readonly string[]): string =>
  `<<${values.map(text).join(", ")}>>`;

const flag = (value: boolean): string => (value ? "TRUE" : "FALSE");

/** A function from strings, one line for each. */
const table = (rows: readonly (readonly [string, string])[]): string =>
  rows.length === 0
    ? "<<>>"
    : rows.map(([key, value]) => `(${text(key)} :> ${value})`).join(" @@\n  ");

function whole(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${what} is ${value}, and TLC counts in whole numbers`);
  }
  return value;
}

/** What the declaration says, as definitions. */
function declaration<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  attempts: number,
): string {
  const { compiled, facts, operators } = ceremony;
  const factsThat = (pick: (declared: Facts[string]) => boolean): string =>
    set(
      compiled.factNames.filter((name) => pick(facts[name] as Facts[string])),
    );
  const operator = (id: string): string => {
    const op = operators[id] as Operators[string];
    if (op.inside !== undefined || op.order !== undefined) {
      throw new Error(
        `${id} stands for a part, and the module has no steps inside a step`,
      );
    }
    const human = op.actor === "human";
    const outcomes = Object.entries(op.outcomes).map(([tag, { effect }]) => {
      const suspected = effect.kind === "invalidates" ? effect.facts : [];
      const reason = effect.kind === "terminal" ? effect.reason : "";
      return `[tag |-> ${text(tag)}, kind |-> ${text(effect.kind)}, facts |-> ${set(suspected)}, reason |-> ${text(reason)}]`;
    });
    return `[
    establishes |-> ${set(op.establishes)},
    requires |-> ${set(op.requires)},
    consumes |-> ${set(op.consumes)},
    reads |-> ${sequence(human ? (op.interface?.shows ?? []) : op.requires)},
    human |-> ${flag(human)},
    idempotent |-> ${flag(op.idempotent)},
    cost |-> ${whole(op.cost, `the cost of ${id}`)},
    attempts |-> ${whole(Math.min(op.attempts, attempts), `the attempts of ${id}`)},
    outcomes |-> <<${outcomes.map((outcome) => `\n      ${outcome}`).join(",")}>>]`;
  };
  return `FactOrder == ${sequence(compiled.factNames)}
RestsOn ==
  ${table(compiled.factNames.map((name) => [name, set((facts[name] as Facts[string]).requires)]))}
Observable == ${factsThat((declared) => declared.observable)}
Discoverable == ${factsThat((declared) => declared.discoverable)}
Volatile == ${factsThat((declared) => declared.volatile)}
Goal == ${set(ceremony.goal)}
OperatorOrder == ${sequence(compiled.operators.map((op) => op.id))}
Operator ==
  ${table(compiled.operators.map((op) => [op.id, operator(op.id)]))}
ProbeAttempts == ${whole(Math.min(compiled.probeAttempts, attempts), "probeAttempts")}
StaleReports == ${whole(compiled.staleReports, "staleReports")}`;
}

/** What the declaration implies, the plan and the right controller. */
const CONTROLLER = String.raw`
Range(s) == {s[i] : i \in DOMAIN s}
Facts == Range(FactOrder)
Operators == Range(OperatorOrder)

\* S and everything it cannot hold without.
RECURSIVE Under(_)
Under(S) ==
  LET T == S \cup UNION {RestsOn[f] : f \in S} IN IF T = S THEN S ELSE Under(T)
Below == [f \in Facts |-> Under({f})]
Above == [f \in Facts |-> {g \in Facts : f \in Below[g]}]
BelowAll(S) == UNION {Below[f] : f \in S}
AboveAll(S) == UNION {Above[f] : f \in S}

\* Every world a run can start in, grown from S one fact at a time: nothing
\* holds without what it rests on.
RECURSIVE Grown(_)
Grown(S) ==
  LET T == S \cup UNION {{W \cup {f} : f \in {g \in Facts : RestsOn[g] \subseteq W}} : W \in S}
  IN IF T = S THEN S ELSE Grown(T)

Gives == [o \in Operators |-> Operator[o].establishes]
Needs == [o \in Operators |->
  Under(Operator[o].requires) \cup (Under(Gives[o]) \ Gives[o])]
Spends == [o \in Operators |-> AboveAll(Operator[o].consumes)]
\* A lost reply may leave something nobody holds.
Leaves == [o \in Operators |->
  ~Operator[o].idempotent /\ ~(Gives[o] \subseteq Discoverable)]

\* The names of S in declaration order, with "+" between them.
Join(S) ==
  LET InS(f) == f \in S
      RECURSIVE Rest(_)
      Rest(s) == IF s = <<>> THEN "" ELSE "+" \o Head(s) \o Rest(Tail(s))
      named == SelectSeq(FactOrder, InS)
  IN IF named = <<>> THEN "" ELSE Head(named) \o Rest(Tail(named))

(***************************************************************************)
(* The cheapest sequence of usable operators from the facts held to the    *)
(* goal.  The search settles sets of facts in order of cost.  Between equal *)
(* costs the one found first goes first, and operators are tried in        *)
(* declaration order.                                                      *)
(***************************************************************************)
NoPlan == [held |-> {}, cost |-> 0, steps |-> <<"none">>]

Without(s, at) == SubSeq(s, 1, at - 1) \o SubSeq(s, at + 1, Len(s))

\* The open list after a step from one of its sets with each operator from i on.
RECURSIVE Spread(_, _, _, _, _)
Spread(open, settled, from, usable, i) ==
  IF i > Len(OperatorOrder) THEN open
  ELSE
    LET o == OperatorOrder[i]
        held == (from.held \ Spends[o]) \cup Gives[o]
        cost == from.cost + Operator[o].cost
        node == [held |-> held, cost |-> cost, steps |-> Append(from.steps, o)]
        known == {j \in DOMAIN open : open[j].held = held}
        next ==
          IF \/ o \notin usable
             \/ ~(Needs[o] \subseteq from.held)
             \/ held \in settled
             \/ \E j \in known : open[j].cost <= cost
          THEN open
          ELSE IF known = {} THEN Append(open, node)
          ELSE Append(Without(open, CHOOSE j \in known : TRUE), node)
    IN Spread(next, settled, from, usable, i + 1)

\* Settle the cheapest open set, or stop with an answer.
Settle(search, usable) ==
  LET open == search.open
      at == CHOOSE i \in DOMAIN open : \A j \in DOMAIN open :
              open[i].cost < open[j].cost \/ (open[i].cost = open[j].cost /\ i <= j)
      node == open[at]
      settled == search.settled \cup {node.held}
  IN IF open = <<>> THEN [search EXCEPT !.over = TRUE]
     ELSE IF Goal \subseteq node.held THEN [search EXCEPT !.over = TRUE, !.found = node]
     ELSE [search EXCEPT !.settled = settled,
                         !.open = Spread(Without(open, at), settled, node, usable, 1)]

\* Up to n of these.  Halving n keeps TLC's stack shallow however many it takes.
RECURSIVE Search(_, _, _)
Search(search, usable, n) ==
  IF search.over THEN search
  ELSE IF n = 1 THEN Settle(search, usable)
  ELSE Search(Search(search, usable, n \div 2), usable, n - (n \div 2))

\* TLC keeps each plan it has worked out, in registers by the size of the
\* question.  A plan depends on nothing but its arguments.
Shelf(held, usable) == 1 + Cardinality(held) + 32 * Cardinality(usable)
Shelves == 1..1100

Plan(held, usable) ==
  LET shelf == Shelf(held, usable)
      question == <<held, usable>>
      kept == TLCGet(shelf)
  IN IF question \in DOMAIN kept THEN kept[question]
     ELSE
       LET start == [open |-> <<[held |-> held, cost |-> 0, steps |-> <<>>]>>,
                     settled |-> {}, over |-> FALSE, found |-> NoPlan]
           \* Every set of facts is settled once at most, and then it stops.
           found == Search(start, usable, 2 ^ Cardinality(Facts) + 1).found
       IN IF TLCSet(shelf, kept @@ (question :> found)) THEN found ELSE found

(***************************************************************************)
(* The controller: what it does next, given what it knows (m).             *)
(***************************************************************************)
Unknown(m) == Observable \ (m.held \cup m.absent)
\* What it does not know it assumes to hold.
Hoped(m) == m.held \cup BelowAll(Unknown(m))
BestPlan(m) == Plan(Hoped(m), Operators \ m.blocked)

\* Of the facts assumed, those a plan leans on.
RECURSIVE Relied(_, _)
Relied(steps, assumed) ==
  IF steps = <<>> THEN Goal \cap assumed
  ELSE LET o == Head(steps)
       IN (Needs[o] \cap assumed)
            \cup Relied(Tail(steps), assumed \ (Gives[o] \cup Spends[o]))

Place == [f \in Facts |-> CHOOSE i \in DOMAIN FactOrder : FactOrder[i] = f]

\* The fact whose probe settles most of what is relied on.  Between equals the
\* one that rests on most, then the one declared first.
Pick(among, relied) ==
  LET Useful(f) == Cardinality(Below[f] \cap relied)
      Better(f, g) ==
        \/ Useful(f) > Useful(g)
        \/ /\ Useful(f) = Useful(g)
           /\ \/ Cardinality(Below[f]) > Cardinality(Below[g])
              \/ /\ Cardinality(Below[f]) = Cardinality(Below[g])
                 /\ Place[f] <= Place[g]
  IN CHOOSE f \in among : \A g \in among : Better(f, g)

RightCommand(m) ==
  IF m.ended # "" THEN [do |-> "fail", what |-> m.ended]
  ELSE
    LET best == BestPlan(m)
        relied == Relied(best.steps, Hoped(m) \ m.held)
    IN IF best = NoPlan
       THEN [do |-> "fail", what |-> "unreachable:" \o Join(Goal \ m.held)]
       ELSE IF relied # {} THEN [do |-> "probe", what |-> Pick(Unknown(m), relied)]
       ELSE IF best.steps = <<>> THEN [do |-> "succeed", what |-> "success"]
       ELSE [do |-> "act", what |-> Head(best.steps)]

(***************************************************************************)
(* The controller: what it knows after something happened.                 *)
(***************************************************************************)
Fresh == [held |-> {}, absent |-> {}, blocked |-> {},
          spent |-> [o \in Operators |-> 0], probeFailures |-> 0,
          staleReports |-> 0, residue |-> {}, unsettled |-> {},
          mayReturn |-> {}, ended |-> ""]

FoundHeld(m, S) ==
  [m EXCEPT !.held = @ \cup BelowAll(S), !.absent = @ \ BelowAll(S),
            !.mayReturn = @ \ BelowAll(S)]
FoundGone(m, S) ==
  [m EXCEPT !.held = @ \ AboveAll(S), !.absent = @ \cup AboveAll(S),
            !.mayReturn = @ \ AboveAll(S)]

\* What a lost write may still make, where a probe can see it.
MayLand(m) == UNION {Gives[o] : o \in m.unsettled} \cap Observable

\* A step has spent these.  What a lost write may make again is not taken for
\* gone: a probe has to look.
Spent(m, S) ==
  LET open == AboveAll(S) \cap MayLand(m)
  IN [FoundGone(m, S) EXCEPT !.absent = @ \ open, !.mayReturn = @ \cup open]

\* One attempt spent.  After the last the operator is not used again.
Charged(m, o) ==
  [m EXCEPT !.spent[o] = @ + 1,
            !.blocked = IF m.spent[o] + 1 < Operator[o].attempts THEN @ ELSE @ \cup {o}]

\* One belief reported stale.  Past the budget the run stops, and believes the
\* last report as it did the others.
Stale(m, suspected, after) ==
  IF m.staleReports + 1 < StaleReports
  THEN [after EXCEPT !.staleReports = m.staleReports + 1]
  ELSE [after EXCEPT !.staleReports = m.staleReports + 1, !.ended = "unstable:" \o Join(suspected)]

\* What the run has spent and finds again was a stale belief too.
AfterProbeHeld(m, f) ==
  IF f \in m.mayReturn THEN Stale(m, {f}, FoundHeld(m, {f})) ELSE FoundHeld(m, {f})

AfterProbeAbsent(m, f) ==
  LET n == [m EXCEPT !.unsettled = {o \in @ : f \notin Gives[o]}]
      gone == FoundGone(n, {f})
  IN IF f \in m.held THEN Stale(n, {f}, gone) ELSE gone

AfterProbeError(m, f) ==
  LET last == m.probeFailures + 1 >= ProbeAttempts
  IN [m EXCEPT !.probeFailures = @ + 1,
               !.ended = IF last THEN "unobservable:" \o f ELSE @]

\* A value no probe brought back.  Where a probe has found the fact, only the
\* value is missing.
AfterValueLost(m, f) ==
  Stale(m, {f}, IF f \in Observable THEN m ELSE FoundGone(m, {f}))

\* A lost reply is an outcome of this kind too.
LostReply == [tag |-> "", kind |-> "unsure", facts |-> {}, reason |-> ""]

\* A person's step has no key, so its success says nothing of an earlier
\* attempt.  That matters only where a step spends what it makes.
StaysOpen(o) ==
  /\ Operator[o].human
  /\ Gives[o] \cap Observable \cap UNION {Spends[x] : x \in Operators} # {}

AfterOutcome(m, o, outcome) ==
  LET seen == Gives[o] \cap Observable
      charged == Charged(m, o)
      suspected == outcome.facts
      doubted == AboveAll(suspected)
  IN CASE outcome.kind = "established" ->
            FoundHeld(Spent(IF StaysOpen(o) THEN m ELSE [m EXCEPT !.unsettled = @ \ {o}],
                            Operator[o].consumes),
                      Gives[o])
       [] outcome.kind = "retry" -> charged
       [] outcome.kind = "unsure" ->
            [charged EXCEPT !.held = @ \ seen,
                            !.absent = @ \ seen,
                            !.mayReturn = @ \ seen,
                            !.unsettled = @ \cup {o},
                            !.residue = IF Leaves[o] THEN @ \cup {o} ELSE @]
       [] outcome.kind = "blocked" -> [m EXCEPT !.blocked = @ \cup {o}]
       \* What no probe can check counts as gone.  The rest is looked at again,
       \* and so is all it rests on.
       [] outcome.kind = "invalidates" ->
            Stale(m, suspected,
              [m EXCEPT !.held = @ \ (doubted \cup (BelowAll(suspected) \cap Observable)),
                        !.absent = (@ \ (doubted \cap Observable))
                                     \cup (doubted \ Observable)])
       [] outcome.kind = "terminal" ->
            [m EXCEPT !.ended = "terminal:" \o outcome.reason]

\* A person's step has no idempotency key.  Once its reply is lost it is not
\* asked for again while a fact it establishes is known to be missing and no
\* probe has settled it.
NoRepeats(m) ==
  LET missing == Facts \ (m.held \cup Unknown(m))
  IN [m EXCEPT !.blocked = @ \cup
       {o \in m.unsettled : /\ Operator[o].human
                            /\ ~Operator[o].idempotent
                            /\ Gives[o] \cap missing # {}}]
`;

/**
 * The controller the world is played against. `Command` is what it does next.
 * `Learnt` is what it makes of an observation, given what it knew before, what
 * the right controller would know after, and the operator and the kind of
 * outcome, both "" where the observation is not the end of a step.
 */
function controller(mistake: TlaMistake | undefined): string {
  const command = "Command(m) == RightCommand(m)";
  const learnt = "Learnt(before, after, o, kind) == after";
  switch (mistake) {
    case undefined:
      return `${command}\n${learnt}`;
    case "keeps-what-is-lost":
      return String.raw`${command}
Learnt(before, after, o, kind) ==
  IF o = "" THEN after ELSE [after EXCEPT !.held = @ \cup before.held]`;
    case "spends-nothing":
      return `${command}
Learnt(before, after, o, kind) ==
  [after EXCEPT !.spent = before.spent,
                !.blocked = before.blocked,
                !.probeFailures = before.probeFailures,
                !.staleReports = before.staleReports]`;
    case "succeeds-early":
      return `Command(m) ==
  IF m.held # {} /\\ m.ended = ""
  THEN [do |-> "succeed", what |-> "success"]
  ELSE RightCommand(m)
${learnt}`;
    case "skips-requirements":
      return String.raw`Command(m) ==
  LET right == RightCommand(m)
      Early(o) == /\ o \notin m.blocked
                  /\ m.spent[o] = 0
                  /\ ~(Needs[o] \subseteq m.held)
                  /\ ~(Gives[o] \subseteq m.held)
      early == SelectSeq(OperatorOrder, Early)
  IN IF right.do = "act" /\ early # <<>>
     THEN [do |-> "act", what |-> early[Len(early)]]
     ELSE right
${learnt}`;
    case "hides-residue":
      return `${command}
Learnt(before, after, o, kind) == [after EXCEPT !.residue = {}]`;
    case "blames-the-reporter":
      return String.raw`${command}
Learnt(before, after, o, kind) ==
  IF kind = "invalidates" THEN [after EXCEPT !.blocked = @ \cup {o}] ELSE after`;
    case "lost-is-absent":
      return String.raw`${command}
Learnt(before, after, o, kind) ==
  IF kind = "unsure"
  THEN [after EXCEPT !.absent = @ \cup (Gives[o] \cap Observable),
                     !.unsettled = @ \ {o}]
  ELSE after`;
  }
}

/** The world, what may happen in it, and the properties. */
const WORLD = String.raw`
(***************************************************************************)
(* pass   "every": every run within the bounds, and all properties but one *)
(*        "few": every run in which at most FewFaults things go wrong      *)
(*        "helped": from a state of such a run on, the world does what it  *)
(*        can: it answers with the truth and every step that can succeed   *)
(*        does                                                             *)
(* faults the things that went wrong so far, where they are counted        *)
(* w      the world                                                        *)
(* m      what the controller knows                                        *)
(* stuck  the last step of the controller brought its end no nearer        *)
(***************************************************************************)
VARIABLES pass, faults, w, m, stuck
vars == <<pass, faults, w, m, stuck>>

\* facts      what holds
\* stale      what stopped holding without the controller having seen it
\* residue    operators whose effect left something nobody holds
\* late       operators with a lost write that may still land
\* overtaken  those of them a later attempt under a new key has overtaken
\* missing    facts whose value the vault has dropped
\* again      a fact a probe found, whose value was dropped before it was read
\* removals   removals and drops still to come
WorldOf(facts) ==
  [facts |-> facts, stale |-> {}, residue |-> {}, late |-> {}, overtaken |-> {},
   missing |-> {}, again |-> "", removals |-> Removals]

Init ==
  /\ pass \in {"every", "few"}
  /\ faults = 0
  /\ \E facts \in Worlds :
       /\ w = WorldOf(facts)
       \* What no probe can check is in custody, which is taken as belief.
       /\ m = [Fresh EXCEPT !.held = facts \ Observable]
  /\ stuck = FALSE

\* The plans worked out and the lines printed so far.  This is no part of Init,
\* which TLC runs again to tell how it reached a state.
ASSUME TLCSet(0, {}) /\ \A i \in Shelves : TLCSet(i, <<>>)

\* Print a line once.
Say(line) ==
  IF line \in TLCGet(0) THEN TRUE
  ELSE TLCSet(0, TLCGet(0) \cup {line}) /\ PrintT(line)

(***************************************************************************)
(* What happens to the world.                                              *)
(***************************************************************************)
\* These lost writes are no longer on their way.
NotLate(x, S) == [x EXCEPT !.late = @ \ S, !.overtaken = @ \ S]
\* A lost write is refused for good once anything it required is gone.
RefuseLate(x) == NotLate(x, {o \in x.late : ~(Needs[o] \subseteq x.facts)})

Removed(x, S) ==
  LET lost == S \cap x.facts
  IN RefuseLate([x EXCEPT !.facts = @ \ lost, !.stale = @ \cup lost,
                          !.removals = @ - 1])

\* The vault drops a value.  A value no probe can find is then held by nobody.
Dropped(x, f) ==
  Removed([x EXCEPT !.missing = @ \cup {f}],
          IF f \in Discoverable THEN {} ELSE Above[f])

\* The effect of an operator.  With its reply lost, a value that was only in
\* the reply is held by nobody, and what was consumed went unseen.
Effect(x, o, lost) ==
  LET gone == IF lost THEN AboveAll(Gives[o] \ Discoverable) ELSE {}
      gained == Gives[o] \ gone
      unseen == IF lost THEN x.facts \cap Spends[o] ELSE {}
  IN RefuseLate(
       [x EXCEPT !.facts = (@ \ Spends[o]) \cup gained,
                 !.stale = (@ \cup unseen) \ gained,
                 !.residue = IF lost /\ Leaves[o] THEN @ \cup {o} ELSE @])

\* An attempt takes effect while an earlier one may still land.  Under the same
\* idempotency key the two are one write.
Overtaking(o) ==
  IF o \notin w.late THEN w
  ELSE IF ~Operator[o].human /\ o \in m.unsettled THEN NotLate(w, {o})
  ELSE [w EXCEPT !.overtaken = @ \cup {o}]

Ready(o) == Needs[o] \subseteq w.facts

(***************************************************************************)
(* The next step: the command, or the care of a value the vault dropped.   *)
(***************************************************************************)
Reads(command) ==
  CASE command.do = "act" -> Operator[command.what].reads
    [] command.do = "succeed" -> SelectSeq(FactOrder, LAMBDA f : f \in Goal)
    [] OTHER -> <<>>

StepOf(command) ==
  LET gone == SelectSeq(Reads(command), LAMBDA f : f \in w.missing)
  IN IF w.again # "" THEN [do |-> "lost", what |-> w.again]
     ELSE IF gone = <<>> THEN command
     ELSE IF Head(gone) \in Observable THEN [do |-> "probe", what |-> Head(gone)]
     ELSE [do |-> "lost", what |-> Head(gone)]

Step == StepOf(Command(m))
Ended(step) == step.do \in {"succeed", "fail"}

(***************************************************************************)
(* What brings the end of a run nearer, in this order: that it ended, fewer *)
(* attempts left, fewer looks to take, less left to do.                    *)
(***************************************************************************)
RECURSIVE Left(_, _)
Left(n, S) ==
  IF S = {} THEN 0
  ELSE LET o == CHOOSE o \in S : TRUE
       IN Operator[o].attempts - n.spent[o] + Left(n, S \ {o})

Distance(n) ==
  <<IF n.ended = "" THEN 1 ELSE 0,
    Left(n, Operators \ n.blocked) + (ProbeAttempts - n.probeFailures)
      + (StaleReports - n.staleReports),
    Cardinality(Unknown(n)) + Cardinality(MayLand(n) \ n.mayReturn),
    BestPlan(n).cost>>

Nearer(a, b) ==
  \E i \in 1..4 : a[i] < b[i] /\ \A j \in 1..(i - 1) : a[j] = b[j]

(***************************************************************************)
(* Steps.                                                                  *)
(***************************************************************************)
\* Count what went wrong.  No run goes past its bound.
Count(wrong) ==
  IF pass = "every" /\ ~FaultsBounded THEN faults' = faults
  ELSE /\ faults' = faults + (IF wrong THEN 1 ELSE 0)
       /\ faults' <= (IF pass = "few" THEN FewFaults ELSE FaultDepth)

\* Something happens that the controller does not see.
Unseen(x, wrong) ==
  /\ Count(wrong)
  /\ w' = x
  /\ stuck' = FALSE
  /\ UNCHANGED <<pass, m>>

\* The controller learns something.  stored are the facts whose values reach the
\* vault with it.  Finding a value again teaches nothing new, so then the end
\* need only not be further away.
Learns(x, after, o, kind, stored, wrong, foundAgain) ==
  LET n == Learnt(m, NoRepeats(after), o, kind)
  IN /\ Count(wrong)
     /\ m' = n
     \* A fact known to be absent has no value to miss.
     /\ w' = [x EXCEPT !.missing = @ \ (stored \cup n.absent)]
     /\ stuck' = (/\ pass = "every"
                  /\ IF foundAgain THEN Nearer(Distance(m), Distance(n))
                     ELSE ~Nearer(Distance(n), Distance(m)))
     /\ UNCHANGED pass

Landing == \E o \in w.late : Unseen(NotLate(Effect(w, o, TRUE), {o}), FALSE)

Removal ==
  /\ w.removals > 0
  /\ \E f \in w.facts \cap Volatile : Unseen(Removed(w, Above[f]), TRUE)

\* A value about to be read turns out to have been dropped.
Drop(step) ==
  /\ w.removals > 0
  /\ step = Command(m)
  /\ \E f \in (Range(Reads(step)) \cap m.held) \ w.missing :
       Unseen(Dropped(w, f), TRUE)

ReportLost(f) ==
  Learns([w EXCEPT !.again = ""], AfterValueLost(m, f), "", "", {}, FALSE, FALSE)

\* A probe tells the truth.
Seen(f) ==
  IF f \in w.facts THEN [w EXCEPT !.stale = @ \ {f}]
  ELSE NotLate([w EXCEPT !.stale = @ \ Above[f]], {o \in Operators : f \in Gives[o]})

Answer(f, again) ==
  IF f \in w.facts
  THEN Learns(Seen(f), AfterProbeHeld(m, f), "", "", {f}, FALSE, again)
  ELSE Learns(Seen(f), AfterProbeAbsent(m, f), "", "", {}, FALSE, FALSE)

Probe(f, again) ==
  \/ Answer(f, again)
  \/ Learns(w, AfterProbeError(m, f), "", "", {}, TRUE, FALSE)
  \* The probe finds the fact, and the vault drops its value again at once.
  \/ /\ again /\ f \in w.facts /\ w.removals > 0
     /\ Learns([Dropped([Seen(f) EXCEPT !.missing = @ \ {f}], f) EXCEPT !.again = f],
               AfterProbeHeld(m, f), "", "", {}, TRUE, TRUE)

Reports(o, outcome, x, stored, wrong) ==
  /\ Learns(x, AfterOutcome(m, o, outcome), o, outcome.kind, stored, wrong, FALSE)
  /\ \/ pass # "every"
     \/ outcome.tag = ""
     \/ Say("outcome " \o o \o "." \o outcome.tag)

\* Nobody can tell whether the effect happened.  Where it could have and did
\* not, the write may still be on its way.
Unsure(o, outcome) ==
  \/ Reports(o, outcome, IF Ready(o) THEN [w EXCEPT !.late = @ \cup {o}] ELSE w,
             {}, TRUE)
  \/ Ready(o) /\ Reports(o, outcome, Effect(Overtaking(o), o, TRUE), {}, TRUE)

Act(o) ==
  \/ Unsure(o, LostReply)
  \/ \E outcome \in Range(Operator[o].outcomes) :
       CASE outcome.kind = "established" ->
              /\ Ready(o)
              /\ Reports(o, outcome, Effect(Overtaking(o), o, FALSE), Gives[o], FALSE)
         \* A report is true: a fact it names is gone.
         [] outcome.kind = "invalidates" ->
              ~(outcome.facts \subseteq w.facts) /\ Reports(o, outcome, w, {}, FALSE)
         [] outcome.kind = "unsure" -> Unsure(o, outcome)
         [] OTHER -> Reports(o, outcome, w, {}, TRUE)

Plays(step) ==
  \/ Drop(step)
  \/ /\ ~Ended(step)
     /\ \/ Landing
        \/ Removal
        \/ step.do = "lost" /\ ReportLost(step.what)
        \/ step.do = "probe" /\ Probe(step.what, step # Command(m))
        \/ step.do = "act" /\ Act(step.what)
  \/ /\ pass = "every" /\ Ended(step)
     /\ Say("ending " \o step.what)
     /\ FALSE

(***************************************************************************)
(* The help of the world.                                                  *)
(***************************************************************************)
\* Success can be had from what probes find alone, even if every single-use
\* fact is spent first.
StillPossible ==
  LET usable == Operators \ m.blocked
      found == BelowAll(w.facts \cap Observable) \ UNION {Spends[o] : o \in usable}
  IN Plan(found, usable) # NoPlan

GetsHelp(step) ==
  /\ pass = "few" /\ ~Ended(step) /\ StillPossible
  /\ pass' = "helped"
  /\ faults' = 0
  /\ w' = [w EXCEPT !.removals = 0]
  /\ UNCHANGED <<m, stuck>>

Helps(step) ==
  \/ step.do = "lost" /\ ReportLost(step.what)
  \/ step.do = "probe" /\ Answer(step.what, FALSE)
  \/ /\ step.do = "act"
     /\ LET o == step.what
            True(outcome) ==
              IF Ready(o) THEN outcome.kind = "established"
              ELSE outcome.kind = "invalidates" /\ ~(outcome.facts \subseteq w.facts)
            fit == SelectSeq(Operator[o].outcomes, True)
            outcome == IF fit = <<>> THEN LostReply ELSE Head(fit)
        IN IF Ready(o)
           THEN Reports(o, outcome, Effect(Overtaking(o), o, FALSE), Gives[o], FALSE)
           ELSE Reports(o, outcome, w, {}, FALSE)

Next ==
  LET step == Step
  IN IF pass = "helped" THEN Helps(step) ELSE Plays(step) \/ GetsHelp(step)

(***************************************************************************)
(* The properties.                                                         *)
(***************************************************************************)
\* Every step of the controller brings the end nearer, so every run ends.
Terminates == ~stuck

\* What it believes is true, or was until the world changed it.
BeliefSound ==
  pass = "every" =>
    /\ m.held \subseteq w.facts \cup w.stale
    /\ m.absent \cap Observable \cap w.facts = {}

\* An operator only runs when the controller holds all it requires.
Precondition ==
  pass = "every" =>
    LET step == Step IN step.do = "act" => Needs[step.what] \subseteq m.held

\* Success is only declared with every goal fact held.
SuccessSound ==
  pass = "every" => (Goal \subseteq m.held \/ Step.do # "succeed")

\* A non-idempotent effect never lands on top of itself: not that of the step
\* about to run, and not that of a lost write a later attempt has overtaken.
NoDuplicateEffect ==
  pass = "every" =>
    LET step == Step
        Doubles(o) == ~Operator[o].idempotent /\ Gives[o] \subseteq w.facts
    IN /\ step.do = "act" => ~(Ready(step.what) /\ Doubles(step.what))
       /\ \A o \in w.overtaken : ~Doubles(o)

\* Anything the run may have left behind is reported.
ResidueAccounted ==
  pass = "every" => (w.residue \subseteq m.residue \/ ~Ended(Step))

\* While probes alone could still find a way, a world that helps sees success.
Recoverable == pass = "helped" => Step.do # "fail"
`;

/**
 * The ceremony as a TLA+ module, with the bounds and defaults of `check`.
 * Throws where TLC could not count: a cost or a budget that is no whole number.
 */
export function toTla<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  options: TlaOptions = {},
): TlaModule {
  const { worlds, faultDepth } = options;
  for (const name of worlds?.flat() ?? []) {
    if (!ceremony.compiled.factIndex.has(name)) {
      throw new Error(`unknown fact "${name}"`);
    }
  }
  const starts =
    worlds === undefined
      ? "Grown({{}})"
      : `{${worlds.map((world) => `Under(${set(world)})`).join(", ")}}`;
  const invariant = (name: string) => ({ kind: "invariant", name }) as const;
  return {
    name: "Ceremony",
    text: `---- MODULE Ceremony ----
EXTENDS Naturals, Sequences, FiniteSets, TLC

${declaration(ceremony, options.attempts ?? 2)}

\\* The bounds.
Removals == ${whole(options.invalidations ?? 1, "invalidations")}
FewFaults == ${whole(options.faults ?? 1, "faults")}
FaultsBounded == ${flag(faultDepth !== undefined)}
FaultDepth == ${whole(faultDepth ?? 0, "faultDepth")}
${CONTROLLER}
${controller(options.mistake)}
Worlds == ${starts}
${WORLD}====
`,
    properties: {
      terminates: invariant("Terminates"),
      "belief-sound": invariant("BeliefSound"),
      precondition: invariant("Precondition"),
      "success-sound": invariant("SuccessSound"),
      "no-duplicate-effect": invariant("NoDuplicateEffect"),
      "residue-accounted": invariant("ResidueAccounted"),
      recoverable: invariant("Recoverable"),
    },
  };
}
