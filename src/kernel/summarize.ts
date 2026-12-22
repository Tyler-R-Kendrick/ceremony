/**
 * One operator in place of a whole ceremony, so a larger ceremony can be
 * checked without exploring the inside of each of its parts.
 *
 * `summarize(part)` first checks the part, from every starting world and with no
 * limit on faults: once on its own and, where it requires facts it cannot make,
 * once more with an operator that makes each of them from nothing. On its own
 * the part has to stop when such a fact is gone; in a larger ceremony the rest
 * may make the fact again and the part goes on. There is a summary only when
 * both checks are complete and find nothing. The operator it returns then says:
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
 *
 * What is preserved. Take a ceremony made of the part and a rest, where the
 * rest shares with the part no fact but the ones the summary names, and reads
 * only the goal among those the part makes. The summary can end in every way
 * the part can, and success leaves the same shared facts. The model lets any
 * operator lose its reply, so the summary can also end in ways the part cannot.
 * A property the rest breaks around the part is meant to be broken around the
 * summary too, and a part that breaks a property, on its own or with its inputs
 * made again, has no summary.
 * `tests/kernel/model-summaries.test.ts` tests this on random pairs under
 * faulty controllers; it is not proved.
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
 * - Inputs the summary does not name. A fact the part can use but also do
 *   without is not in `requires`, so a rest that makes one is out of scope.
 * - Endings that need an input to come back. The outcomes are those of the part
 *   on its own, so a stop it reaches only after the rest has made an input again
 *   is not among them. Violations on such runs are looked for, as said above.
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
  type Facts,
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

/** How the part is explored. A summary of only some of its runs is not one. */
export type SummarizeOptions = Omit<CheckOptions, "faultDepth" | "worlds">;

/**
 * The part has no summary. `result` is the check that shows why: of the part on
 * its own, or, where only that one fails, of the part with its inputs made again.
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

/** Facts the part cannot make and cannot do without, and what they rest on. */
function inputs(compiled: Compiled): number {
  const made = compiled.operators.reduce((out, op) => out | op.establishes, 0);
  const foreign = compiled.all & ~made;
  const needed = bits(foreign).filter((f) => {
    const others = foreign & ~(compiled.above[f] as number);
    const held = union(compiled.below, others);
    return plan(compiled, held, compiled.allOperators) === null;
  });
  return needed.reduce((out, f) => out | (compiled.below[f] as number), 0);
}

/**
 * The part with one more operator for each fact it requires, which makes the
 * fact and what it rests on from nothing. It stands for a rest that can always
 * make them, so a run goes on where the part alone would have to stop.
 */
function supplied(ceremony: Ceremony, requires: number): Ceremony | null {
  const { compiled } = ceremony;
  const operators: Record<string, OperatorDecl> = { ...ceremony.operators };
  for (const f of bits(requires)) {
    const name = compiled.factNames[f] as string;
    let id = `given:${name}`;
    while (id in operators) id = `${id}'`;
    operators[id] = {
      description: `The rest makes "${name}".`,
      establishes: names(compiled, compiled.below[f] as number),
      requires: [],
      consumes: [],
      actor: "machine",
      idempotent: true,
      cost: MACHINE_COST,
      attempts: DEFAULT_ATTEMPTS,
      outcomes: { given: established("It holds.") },
    };
  }
  const decl = { ...ceremony, operators };
  // Lint is for people's declarations; only the size of this one can matter.
  const { compiled: larger } = validate(decl);
  return larger === null ? null : { ...decl, compiled: larger };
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
  if (requires !== 0) {
    // On its own the part cannot go on once an input is gone, so a fault in
    // how it takes the loss shows only where the input can come back.
    const open = supplied(ceremony as unknown as Ceremony, requires);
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
  return {
    description: ceremony.title,
    establishes: names(compiled, establishes),
    requires: names(compiled, requires),
    consumes: names(compiled, consumes),
    actor: "machine",
    idempotent: compiled.operators.every((op) => op.idempotent),
    cost: cheapest.cost,
    attempts: DEFAULT_ATTEMPTS,
    outcomes,
  };
}
