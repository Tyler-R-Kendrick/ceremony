/**
 * One operator in place of a whole ceremony, so a larger ceremony can be
 * checked without exploring the inside of each of its parts.
 *
 * `summarize(part)` first checks the part, from every starting world and with no
 * limit on faults:
 *
 * - on its own;
 * - where it requires facts it cannot make, with an operator that makes each of
 *   them from nothing. On its own the part has to stop when such a fact is gone;
 *   in a larger ceremony the rest may make the fact again and the part goes on;
 * - where its goal, or what the goal rests on, can be lost or spent, followed by
 *   a step that uses the goal, finds it gone and, where lint would let the rest
 *   spend it, spends it. On its own the part is over once the goal holds; in a
 *   larger ceremony it may have to make the goal again. There is one such check
 *   for each fact the step may name first, and one for a step that cannot tell
 *   which of them is gone.
 *
 * There is a summary only when all of them are complete and find nothing. In the
 * last kind, a property that breaks around the summary as well is left for the
 * check with the summary to report: the fault is in the step, not in the part.
 * The operator it returns then says:
 *
 * - `establishes`: the goal and what the goal rests on, less what it requires.
 * - `requires`: the facts no operator of the part makes and no plan of the part
 *   does without, with what they rest on. Those the part spends are consumed.
 * - `outcomes`: one for each ending the check on its own found, named by its key. Success
 *   establishes. `unreachable` is `blocked`: the part has no way left, and the
 *   rest may have another. A named stop, `unobservable` and `unstable` end the
 *   whole run, so they are `terminal`. One more outcome for each required fact
 *   that can be lost says that it is gone.
 * - `cost`: the cheapest way through the part from what it requires alone.
 * - `idempotent`: only when every operator of the part is.
 * - `inside`: for each step of the part that is not idempotent, which of the
 *   facts above it makes. The rest may have made some of them and not others,
 *   and a step whose own facts all hold then takes effect twice. The checker
 *   reports it where the controller, wanting only those facts, would run the
 *   step at once: where it believes them it skips the step, and where it does
 *   not know it asks a probe first. The same is asked for the moment after a
 *   lost reply inside the part, where the part can make those facts twice.
 * - `order`: only where one step of the part builds on another, or is itself a
 *   summary of a part in which one does. The checker then
 *   reports "terminates" where the controller runs the part though the plan that
 *   the ranking measure is taken from does without it. The first steps of the
 *   part would not lower the measure, and that they have run is not to be seen
 *   from outside. Where a step of the part spends what another one makes, it
 *   reports "belief-sound" as well: a write lost inside the part may bring that
 *   back unseen. And it takes up again a part that gave up, where the rest can
 *   make what the part does: one step inside has given up, and once the rest has
 *   made what that step could not, the others go on.
 * - `steps`: how many steps the part has, where it is more than one. Lint then
 *   refuses a ceremony in which another operator makes some of the facts under
 *   `establishes` and not all (`summary-shared`). Such an operator could take turns
 *   with the steps of the part, and what breaks on the way would not be seen.
 *
 * What is preserved. Take a ceremony made of the part and a rest, where the
 * rest shares with the part no fact but the ones the summary names, and reads
 * only the goal among those the part makes. Lint refuses a rest that makes only
 * some of them; that it reads no other is not checked. The summary can end in
 * every way the part can, and success leaves the same shared facts. The model
 * lets any operator lose its reply, so the summary can also end in ways the part cannot.
 * A property the rest breaks around the part is meant to be broken around the
 * summary too, and a part that breaks a property in any of its checks has no
 * summary. The `model-summar*` tests in `tests/kernel/` test this on random pairs
 * under faulty controllers; it is not proved, and there are pairs in which the
 * summary breaks another property than the whole does (below).
 *
 * What is not preserved:
 *
 * - Everything inside: the part's own steps, probes, interfaces and traces, and
 *   its order among the steps of the rest. The part is one step. A plan of the
 *   whole that leaves the part half way for something cheaper in the rest, and
 *   comes back, is not explored.
 * - Cost, where the part starts with more than it requires. A summary costs the
 *   same however much of the part is already done.
 * - What a lost reply inside the part left behind. The check of the part shows
 *   that the part reports it; the ceremony around the summary does not see it.
 * - What a part that failed got done first. It may have made what its goal
 *   rests on, or spent an input; after any ending but success or a lost reply
 *   the summary leaves the facts as they were.
 * - Which cause a `blocked` ending had. The summary may give up for want of a
 *   fact it requires where the whole would have made that fact again.
 * - A fault in the rest that only something inside the part sets off, such as a
 *   report there that a fact is gone. The mind the rest starts from is then
 *   another one, and the summary does not make it.
 * - Inputs the summary does not name. A fact the part can use but also do
 *   without is not in `requires`, so a rest that makes one is out of scope.
 * - Endings that need an input to come back, or the goal to go. The outcomes are those of the part
 *   on its own, so a stop it reaches only after the rest has made an input again,
 *   or has lost its goal, is not among them. Violations on such runs are looked for, as said above.
 * - A fault that shows only for some particular step of the rest. The part is
 *   checked with one step that uses its goal and one that makes each input. A
 *   controller that goes wrong in the part only after something else the rest
 *   does, such as a report that names a fact of the rest beside the goal, can
 *   pass every check.
 * - Too much is reported in one case. A step inside may make a fact the summary
 *   does not name beside one it does. Whether the first holds cannot be seen, so
 *   under a faulty controller the summary may report an effect landing twice
 *   that the larger ceremony never has. So may a step inside whose facts
 *   another one can make first: whether both are run is not looked at. And a
 *   part run against the plan to go is always reported, as said under `order`,
 *   although the larger ceremony may have had only its last step to run, or
 *   have asked a probe before each step inside. A part that is taken up again
 *   has all its steps, so also the one that gave up.
 * - Which property breaks, under a controller that decides from other beliefs
 *   than the ones it recorded. The rule under `order` finds a part run against
 *   the plan, not each step inside it that goes wrong. On random pairs under a
 *   controller that does this after every lost reply, a few wholes broke
 *   "recoverable" or "no-duplicate-effect" where the check with the summary
 *   reported only other properties. That it always reports one is not proved.
 *   Nesting adds a case: beside a step that is itself a summary, another step
 *   may be taken for the first to make a fact that a lost write inside that
 *   summary made already. "terminates" is reported there, and not
 *   "no-duplicate-effect".
 * - Refusals. The step that stands for the rest may lose or spend a goal that a
 *   given rest never does, so under a faulty controller a part may have no
 *   summary although the larger ceremony breaks nothing.
 * - Bounds. The checks each have their own `invalidations`, `attempts` and
 *   `faults`. Use the same options for all.
 *
 * It is for checking. No adapter runs it.
 */
import {
  bits,
  blocked,
  DEFAULT_ATTEMPTS,
  established,
  invalidates,
  MACHINE_COST,
  MAX_OPERATORS,
  names,
  terminal,
  validate,
  type Ceremony,
  type Compiled,
  type CompiledOperator,
  type Facts,
  type InnerEffect,
  type InnerOrder,
  type OperatorDecl,
  type Operators,
  type OutcomeDecl,
} from "./ceremony.js";
import {
  check,
  type CheckOptions,
  type CheckResult,
  type Ending,
} from "./model.js";
import { plan } from "./plan.js";

/**
 * How many more states than the other checks the one with the goal used and lost
 * may visit. It goes on where they stop, so it needs several times as many.
 */
const LONGER = 10;

/**
 * How the part is explored. A summary of only some of its runs is not one.
 * `maxStates` is for the part on its own and with its inputs made again; each
 * check with its goal used and lost may visit ten times as many. Without it
 * every check has the default limit.
 */
export type SummarizeOptions = Omit<CheckOptions, "faultDepth" | "worlds">;

/**
 * The part has no summary. `result` is the check that shows why: of the part on
 * its own, with its inputs made again, or with its goal used and lost.
 */
export class SummaryError extends Error {
  constructor(
    readonly ceremonyId: string,
    readonly result: CheckResult,
    message: string,
  ) {
    super(`Ceremony "${ceremonyId}" has no summary: ${message}`);
    this.name = "SummaryError";
  }
}

function union(masks: readonly number[], of: number): number {
  return bits(of).reduce((out, f) => out | (masks[f] as number), 0);
}

/**
 * Facts the part cannot make and cannot do without, and what they rest on. The
 * others it cannot make are taken as given, but not what they rest on: a fact
 * that rests on something the part makes would hand it that for nothing.
 */
function inputs(compiled: Compiled): number {
  const made = compiled.operators.reduce((out, op) => out | op.establishes, 0);
  const foreign = compiled.all & ~made;
  const needed = bits(foreign).filter((f) => {
    const others = foreign & ~(compiled.above[f] as number);
    return plan(compiled, others, compiled.allOperators) === null;
  });
  return needed.reduce((out, f) => out | (compiled.below[f] as number), 0);
}

/**
 * The part with one more operator for each fact it requires, which makes the
 * fact and what it rests on from nothing. It stands for a rest that can always
 * make them, so a run goes on where the part alone would have to stop.
 */
function supplied(
  ceremony: Ceremony,
  requires: number,
  attempts: number,
): Ceremony | null {
  const { compiled } = ceremony;
  const operators: Record<string, OperatorDecl> = { ...ceremony.operators };
  for (const f of bits(requires)) {
    const name = compiled.factNames[f] as string;
    const id = unused(`given:${name}`, Object.keys(operators));
    operators[id] = {
      description: `The rest makes "${name}".`,
      establishes: names(compiled, compiled.below[f] as number),
      requires: [],
      consumes: [],
      actor: "machine",
      idempotent: true,
      cost: MACHINE_COST,
      attempts,
      outcomes: { given: established("It holds.") },
    };
  }
  const decl = { ...ceremony, operators };
  // Lint is for people's declarations; only the size of this one can matter.
  const { compiled: larger } = validate(decl);
  return larger === null ? null : { ...decl, compiled: larger };
}

/** One way the rest of a ceremony may use the part's goal. */
interface Use {
  /** Sets of facts the step can report gone; a helpful world tries them in order. */
  readonly reports: readonly number[];
  /** The single-use fact the step spends, or 0. */
  readonly spends: number;
}

/**
 * Every way to use the goal that lint would let the rest declare: for each fact
 * under the goal that can go, a step that names that one first and, where the
 * rest may spend it, spends it; and a step that can only say one of them went.
 */
function uses(part: Compiled): Use[] {
  const under = union(part.below, part.goal);
  const read = part.operators.reduce((out, op) => out | op.requires, 0);
  const spendable = bits(part.goal & ~read)
    .filter((f) => part.above[f] === 1 << f)
    .reduce((out, f) => out | (1 << f), 0);
  const canGo = bits(under).filter(
    (f) => ((part.below[f] as number) & part.volatile) !== 0,
  );
  const reported = bits(
    canGo.reduce((out, f) => out | (1 << f), 0) | spendable,
  );
  const out: Use[] = reported.map((f) => ({
    reports: [f, ...canGo.filter((g) => g !== f)].map((g) => 1 << g),
    spends: spendable & (1 << f),
  }));
  const any = canGo.reduce((mask, f) => mask | (1 << f), 0);
  if (canGo.length > 1 && (union(part.above, any) & ~part.observable) === 0) {
    out.push({ reports: [any], spends: 0 });
  }
  return out;
}

/**
 * The steps of the part that must not take effect twice, by those of the
 * facts in `named` that each one makes. A step that makes none of them can only
 * land on top of the part's own work, which the checks of the part show.
 */
function insideOf(compiled: Compiled, named: number): InnerEffect[] {
  // What an operator makes and a lost reply does not take away again.
  const stands = (op: CompiledOperator): number =>
    op.establishes &
    ~union(compiled.above, op.establishes & ~compiled.discoverable);
  return compiled.operators
    .filter((op) => !op.idempotent)
    .flatMap((op) => {
      const steps =
        op.inside.length === 0 ? [{ ...op, madeBefore: false }] : op.inside;
      return steps.map((step) => ({ op, step }));
    })
    .filter(({ step }) => (step.establishes & named) !== 0)
    .map(({ op, step }) => ({
      establishes: names(compiled, step.establishes & named),
      actor: step.human ? "human" : "machine",
      madeBefore:
        step.madeBefore ||
        // A person's lost answer may also land after the next one.
        (step.human && op.attempts > 1) ||
        compiled.operators.some(
          (other) =>
            (other.index !== op.index || op.attempts > 1) &&
            (stands(other) & step.establishes) !== 0,
        ),
    }));
}

/**
 * Whether a step of the part builds on another one, and whether it spends what
 * that made. A step may itself be a summary, with an order inside it.
 */
function orderOf({ operators }: Compiled): InnerOrder | null {
  const made = operators.reduce((out, op) => out | op.establishes, 0);
  const builds = operators.some(
    (op) => op.order !== null || (op.requires & made) !== 0,
  );
  if (!builds) return null;
  return {
    spends: operators.some(
      (op) => op.order?.spends === true || (op.consumes & made) !== 0,
    ),
  };
}

function unused(name: string, taken: readonly string[]): string {
  let out = name;
  while (taken.includes(out)) out = `${out}'`;
  return out;
}

/**
 * The ceremony followed by one step that uses its goal, with that step's fact as
 * the goal instead. The step stands for the rest: it finds the goal gone, or
 * spends it, after the ceremony has made it, and the ceremony has to make it
 * again. No probe can see the step's fact, so the run always takes the step, and
 * takes it again after a lost reply. Built on the compiled form: lint asks for a
 * goal a probe can check, and for no more facts and operators than the limits
 * allow, and neither matters here.
 */
function followed(ceremony: Ceremony, { reports, spends }: Use): Ceremony {
  const { compiled } = ceremony;
  const index = compiled.operators.length;
  const at = compiled.factNames.length;
  const bit = 1 << at;
  const id = unused("use:goal", [...compiled.operatorIndex.keys()]);
  const name = unused("used:goal", compiled.factNames);
  // Once more only where a lost reply can have spent the goal.
  const attempts = spends === 0 ? 1 : 2;
  const outcomes = [
    { tag: "used", kind: "established" as const, facts: 0, reason: "" },
    ...reports.map((facts) => ({
      tag: `gone:${names(compiled, facts).join("+")}`,
      kind: "invalidates" as const,
      facts,
      reason: "",
    })),
  ];
  // The checker reads from the declaration which values a step takes.
  const step: OperatorDecl = {
    description: "The rest uses the goal.",
    establishes: [name],
    requires: names(compiled, compiled.goal),
    consumes: names(compiled, spends),
    actor: "machine",
    idempotent: true,
    cost: MACHINE_COST,
    attempts,
    outcomes: {
      used: established("It was used."),
      ...Object.fromEntries(
        reports.map((facts) => {
          const gone = names(compiled, facts);
          return [`gone:${gone.join("+")}`, invalidates(gone, "It is gone.")];
        }),
      ),
    },
  };
  return {
    ...ceremony,
    operators: { ...ceremony.operators, [id]: step },
    compiled: {
      ...compiled,
      factNames: [...compiled.factNames, name],
      factIndex: new Map([...compiled.factIndex, [name, at]]),
      below: [...compiled.below, bit],
      above: [...compiled.above, bit],
      all: compiled.all | bit,
      goal: bit,
      operators: [
        ...compiled.operators,
        {
          id,
          index,
          establishes: bit,
          requires: union(compiled.below, compiled.goal),
          consumes: spends,
          human: false,
          idempotent: true,
          leavesResidue: false,
          cost: MACHINE_COST,
          attempts,
          outcomes,
          outcomeIndex: new Map(outcomes.map(({ tag }, i) => [tag, i])),
          inside: [],
          order: null,
          steps: 1,
        },
      ],
      operatorIndex: new Map([...compiled.operatorIndex, [id, index]]),
      allOperators: compiled.allOperators | (1 << index),
      // Lint asks for more reports than there are facts.
      staleReports: Math.max(compiled.staleReports, at + 2),
    },
  };
}

function outcomeFor({ key, failure }: Ending): OutcomeDecl {
  if (failure === null) return established("The part reached its goal.");
  switch (failure.kind) {
    case "unreachable":
      return blocked("The part has no way left to its goal.");
    case "terminal":
      return terminal(failure.reason, "The part ended with a named stop.");
    default:
      return terminal(key, "The part could not tell what holds.");
  }
}

/** The operator that stands for the ceremony, or a `SummaryError`. */
export function summarize<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  options: SummarizeOptions = {},
): OperatorDecl {
  const compiled = ceremony.compiled;
  // A wider options object still type checks here; its limits must not apply.
  const everyRun: CheckOptions = { ...options };
  delete (everyRun as { faultDepth?: number }).faultDepth;
  delete (everyRun as { worlds?: unknown }).worlds;
  const refuse = (found: CheckResult, message: string): never => {
    throw new SummaryError(ceremony.id, found, message);
  };
  const mustHold = (found: CheckResult, how: string): void => {
    if (found.violations.length > 0) {
      const broken = found.violations.map((violation) => violation.property);
      refuse(found, `checked ${how} it breaks ${broken.join(", ")}`);
    }
    if (!found.complete) {
      refuse(found, `its check ${how} stopped after ${found.states} states`);
    }
  };
  const result = check(ceremony, everyRun);
  mustHold(result, "on its own");

  const requires = inputs(compiled);
  const cheapest = plan(compiled, requires, compiled.allOperators);
  if (cheapest === null) {
    return refuse(
      result,
      `its goal is out of reach from {${names(compiled, requires).join(", ")}}, the facts it needs and cannot make`,
    );
  }
  const establishes = union(compiled.below, compiled.goal) & ~requires;
  if (cheapest.steps.length === 0) {
    refuse(result, "it makes none of its goal itself");
  }
  const part = ceremony as unknown as Ceremony;
  if (requires !== 0) {
    // On its own the part cannot go on once an input is gone, so a fault in
    // how it takes the loss shows only where the input can come back.
    const open = supplied(part, requires, DEFAULT_ATTEMPTS);
    if (open === null) {
      return refuse(
        result,
        `with an operator for each of its inputs it has more than ${MAX_OPERATORS} operators`,
      );
    }
    mustHold(check(open, everyRun), "with its inputs made again");
  }

  const consumes =
    requires & compiled.operators.reduce((out, op) => out | op.consumes, 0);
  const outcomes: Record<string, OutcomeDecl> = {};
  for (const ending of result.endings) {
    outcomes[ending.key] = outcomeFor(ending);
  }
  for (const f of bits(requires)) {
    const canGo =
      ((compiled.below[f] as number) & compiled.volatile) !== 0 ||
      (consumes & (1 << f)) !== 0;
    if (!canGo) continue;
    const name = compiled.factNames[f] as string;
    outcomes[`lost:${name}`] = invalidates(
      [name],
      `The part found "${name}" gone.`,
    );
  }
  const inside = insideOf(compiled, establishes);
  const steps = compiled.operators.reduce((sum, op) => sum + op.steps, 0);
  const summary: OperatorDecl = {
    description: ceremony.title,
    establishes: names(compiled, establishes),
    requires: names(compiled, requires),
    consumes: names(compiled, consumes),
    actor: "machine",
    idempotent: compiled.operators.every((op) => op.idempotent),
    cost: cheapest.cost,
    attempts: DEFAULT_ATTEMPTS,
    outcomes,
    ...(inside.length === 0 ? {} : { inside }),
    ...(steps === 1 ? {} : { steps }),
  };

  // The part's own run ends at its goal, so a fault in how the part is run
  // again shows only where something after it finds the goal gone. The step that
  // makes an input has one attempt here, for a check of fewer states: how the
  // part takes a second one is in the check above.
  const longer: CheckOptions =
    options.maxStates === undefined
      ? everyRun
      : { ...everyRun, maxStates: options.maxStates * LONGER };
  const usedBy = (around: Ceremony, use: Use): CheckResult =>
    check(followed(supplied(around, requires, 1) as Ceremony, use), longer);
  for (const use of uses(compiled)) {
    const found = usedBy(part, use);
    // What breaks around the summary too is a fault in the step that stands for
    // the rest, and a check with the summary reports it.
    const reported =
      found.violations.length === 0
        ? []
        : usedBy({ ...part, operators: { part: summary } }, use).violations;
    const violations = found.violations.filter(
      ({ property }) => !reported.some((other) => other.property === property),
    );
    mustHold({ ...found, violations }, "with its goal used and lost");
  }
  // Only now: what `order` adds to a check with the summary is no reason to
  // leave a fault of the part unnamed above.
  const order = orderOf(compiled);
  return order === null ? summary : { ...summary, order };
}
