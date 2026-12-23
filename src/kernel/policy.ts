/**
 * The controller, as two pure functions.
 *
 * `decide` maps what the controller knows to the next thing to do. `absorb`
 * folds what happened back into what it knows. There is no step counter: the
 * controller's whole state is its knowledge, so resuming after a crash is the
 * same act as taking the next step. The interpreter and the model checker both
 * call these functions; only the world differs between them.
 */
import { bits, type Compiled, type CompiledOperator } from "./ceremony.js";
import { plan, type Plan } from "./plan.js";

export type Failure =
  | {
      readonly kind: "terminal";
      readonly reason: string;
      readonly operator: string;
      readonly outcome: string;
    }
  | {
      readonly kind: "unreachable";
      readonly missing: readonly string[];
      readonly blocked: readonly {
        readonly operator: string;
        readonly because: string;
      }[];
    }
  | { readonly kind: "unobservable"; readonly fact: string }
  /** Probes and operators kept disagreeing about these facts. */
  | { readonly kind: "unstable"; readonly facts: readonly string[] };

export type Command =
  | { readonly kind: "probe"; readonly fact: number }
  | { readonly kind: "act"; readonly op: number; readonly attempt: number }
  | { readonly kind: "succeed" }
  | { readonly kind: "fail"; readonly failure: Failure };

export type Work = Extract<Command, { kind: "probe" | "act" }>;

/** An outcome index for an undeclared ending: a thrown error or a lost reply. */
export const DEFECT = -1;
export const DEFECT_TAG = "#defect";
const NOT_BLOCKED = -3;
const EXHAUSTED = -2;
const UNSETTLED = -4;

export type Observation =
  | {
      readonly kind: "probe";
      readonly fact: number;
      readonly result: "held" | "absent" | "error";
    }
  | { readonly kind: "act"; readonly op: number; readonly outcome: number }
  /** A fact believed held whose value is no longer in custody. */
  | { readonly kind: "lost"; readonly fact: number }
  /**
   * What the vault already holds as the run starts. For facts no probe can
   * check, custody is the only knowledge there is, so it is taken as belief
   * and left to the operators that use it to report it stale.
   */
  | { readonly kind: "custody"; readonly facts: number };

export interface Mind {
  readonly held: number;
  readonly absent: number;
  /** Operators the plan may no longer use. */
  readonly blocked: number;
  /** Per operator: why it is blocked. */
  readonly why: readonly number[];
  /** Per operator: attempts spent. */
  readonly attempts: readonly number[];
  /** Failed probes so far in this run. */
  readonly probeFailures: number;
  /** Times a belief has been reported stale in this run. */
  readonly staleReports: number;
  /** Operators whose effect may have left something nobody holds. */
  readonly residue: number;
  /**
   * Operators whose lost reply no probe has settled: the write may still land,
   * so the next attempt carries the same idempotency key as the last one. A
   * person's step has no key, so a non-idempotent one is not asked for again
   * until a probe has settled it, and a later success settles it
   * only where no step spends what it makes.
   */
  readonly unsettled: number;
  /**
   * Facts a step of this run has spent while a lost write that would make them
   * again may still land. Nobody knows whether they are gone until a probe has
   * looked.
   */
  readonly mayReturn: number;
  /** Work written ahead of its result. */
  readonly pending: Work | null;
  readonly terminal: Failure | null;
}

export function freshMind(compiled: Compiled): Mind {
  return {
    held: 0,
    absent: 0,
    blocked: 0,
    why: compiled.operators.map(() => NOT_BLOCKED),
    attempts: compiled.operators.map(() => 0),
    probeFailures: 0,
    staleReports: 0,
    residue: 0,
    unsettled: 0,
    mayReturn: 0,
    pending: null,
    terminal: null,
  };
}

function closeBelow(compiled: Compiled, mask: number): number {
  let out = 0;
  for (const f of bits(mask)) out |= compiled.below[f] as number;
  return out;
}

function closeAbove(compiled: Compiled, mask: number): number {
  let out = 0;
  for (const f of bits(mask)) out |= compiled.above[f] as number;
  return out;
}

function popcount(mask: number): number {
  let count = 0;
  for (let rest = mask; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

function explainBlock(op: CompiledOperator, why: number): string {
  if (why === EXHAUSTED) return `gave up after ${op.attempts} attempts`;
  if (why === UNSETTLED) return "its last attempt may still take effect";
  return op.outcomes[why]?.tag ?? "unknown";
}

/** Facts a probe can check and has yet to. */
function unknownFacts(compiled: Compiled, mind: Mind): number {
  return compiled.all & ~mind.held & ~mind.absent & compiled.observable;
}

/**
 * Take out of the plan every step that could repeat a lost effect. A person's
 * step carries no idempotency key for the provider to recognise it by, so once
 * its reply is lost only a probe can make it safe to ask for again. A step
 * whose facts are all held or still open to a probe is left in: it is not
 * needed until a probe finds one absent, and that answer settles it.
 */
function withoutRepeats(compiled: Compiled, mind: Mind): Mind {
  if (mind.unsettled === 0) return mind;
  const missing = compiled.all & ~mind.held & ~unknownFacts(compiled, mind);
  let blocked = mind.blocked;
  const why = mind.why.slice();
  for (const op of compiled.operators) {
    const bit = 1 << op.index;
    if (!op.human || op.idempotent || (mind.unsettled & ~blocked & bit) === 0) {
      continue;
    }
    if ((op.establishes & missing) === 0) continue;
    blocked |= bit;
    why[op.index] = UNSETTLED;
  }
  return blocked === mind.blocked ? mind : { ...mind, blocked, why };
}

/**
 * The next thing to do.
 *
 * Unknown facts are assumed to hold while planning. If the cheapest plan under
 * that assumption leans on one of them, a fact that would settle it is probed
 * before anything is done (the one resting on most of what the plan leans on,
 * so one look can settle several); if it leans on none, the plan is already
 * the cheapest one for the real world and its first step runs. So no operator
 * runs whose facts all already hold, and a probe is only made where the plan
 * depends on its answer. An operator that establishes several facts does run
 * when only some are missing.
 */
export function decide(compiled: Compiled, mind: Mind): Command {
  if (mind.terminal !== null) return { kind: "fail", failure: mind.terminal };
  const unknown = unknownFacts(compiled, mind);
  const optimistic = mind.held | closeBelow(compiled, unknown);
  const best = planToGo(compiled, mind);
  if (best === null) {
    return {
      kind: "fail",
      failure: {
        kind: "unreachable",
        missing: bits(compiled.goal & ~mind.held).map(
          (f) => compiled.factNames[f] as string,
        ),
        blocked: compiled.operators
          .filter((op) => (mind.blocked & (1 << op.index)) !== 0)
          .map((op) => ({
            operator: op.id,
            because: explainBlock(op, mind.why[op.index] as number),
          })),
      },
    };
  }

  let assumed = optimistic & ~mind.held;
  let relied = 0;
  for (const index of best.steps) {
    const op = compiled.operators[index] as CompiledOperator;
    relied |= op.requires & assumed;
    assumed &= ~(op.establishes | op.consumes);
  }
  relied |= compiled.goal & assumed;

  if (relied !== 0) {
    let pick = -1;
    let pickScore = -1;
    for (const f of bits(unknown)) {
      const reach = compiled.below[f] as number;
      const useful = popcount(reach & relied);
      if (useful === 0) continue;
      const score = useful * 64 + popcount(reach);
      if (score > pickScore) {
        pick = f;
        pickScore = score;
      }
    }
    return { kind: "probe", fact: pick };
  }
  const first = best.steps[0];
  if (first === undefined) return { kind: "succeed" };
  return {
    kind: "act",
    op: first,
    attempt: (mind.attempts[first] as number) + 1,
  };
}

export function begin(mind: Mind, work: Work): Mind {
  return { ...mind, pending: work };
}

function withHeld(compiled: Compiled, mind: Mind, mask: number): Mind {
  const gained = closeBelow(compiled, mask);
  return {
    ...mind,
    held: mind.held | gained,
    absent: mind.absent & ~gained,
    mayReturn: mind.mayReturn & ~gained,
  };
}

function withAbsent(compiled: Compiled, mind: Mind, mask: number): Mind {
  const lost = closeAbove(compiled, mask);
  return {
    ...mind,
    held: mind.held & ~lost,
    absent: mind.absent | lost,
    mayReturn: mind.mayReturn & ~lost,
  };
}

/** Facts a probe can check that a lost write may still make. */
function mayLand(compiled: Compiled, mind: Mind): number {
  let made = 0;
  for (const op of compiled.operators) {
    if ((mind.unsettled & (1 << op.index)) !== 0) made |= op.establishes;
  }
  return made & compiled.observable;
}

/**
 * A step has spent these facts. They are gone, but one that a lost write may
 * make again is not taken for gone: a probe has to look once it is needed.
 */
function withSpent(compiled: Compiled, mind: Mind, mask: number): Mind {
  const gone = withAbsent(compiled, mind, mask);
  const open = closeAbove(compiled, mask) & mayLand(compiled, mind);
  return {
    ...gone,
    absent: gone.absent & ~open,
    mayReturn: gone.mayReturn | open,
  };
}

/**
 * How many looks the unknown facts may still take. A fact that a lost write may
 * make counts once more: it can be spent and then has to be looked for again.
 */
function looksToGo(compiled: Compiled, mind: Mind): number {
  const unknown = unknownFacts(compiled, mind);
  const again = mayLand(compiled, mind) & ~mind.mayReturn;
  return popcount(unknown) + popcount(again);
}

/** Forget a belief: observable facts become unknown, the rest count as lost. */
function withDoubt(compiled: Compiled, mind: Mind, mask: number): Mind {
  const doubted = closeAbove(compiled, mask);
  return {
    ...mind,
    held: mind.held & ~doubted,
    absent:
      (mind.absent & ~(doubted & compiled.observable)) |
      (doubted & ~compiled.observable),
  };
}

function charge(mind: Mind, op: CompiledOperator): Mind {
  const attempts = mind.attempts.slice();
  attempts[op.index] = (attempts[op.index] as number) + 1;
  if ((attempts[op.index] as number) < op.attempts) {
    return { ...mind, attempts };
  }
  const why = mind.why.slice();
  if ((mind.blocked & (1 << op.index)) === 0) why[op.index] = EXHAUSTED;
  return { ...mind, attempts, why, blocked: mind.blocked | (1 << op.index) };
}

/** Count one stale belief; past the budget the run stops instead of looping. */
function reportStale(
  compiled: Compiled,
  mind: Mind,
  suspected: number,
  apply: (counted: Mind) => Mind,
): Mind {
  const staleReports = mind.staleReports + 1;
  // The report that ends the run is believed too.
  const told = apply({ ...mind, staleReports });
  if (staleReports < compiled.staleReports) return told;
  return {
    ...told,
    terminal: {
      kind: "unstable",
      facts: bits(suspected).map((f) => compiled.factNames[f] as string),
    },
  };
}

/**
 * The operator whose lost writes a success answers for, as a mask. With the
 * same key the provider takes all its attempts for one. A person's step has no
 * key, so an earlier attempt may still land after a later one has succeeded.
 * That matters only where a step spends what it makes: anywhere else what the
 * success made still stands, and the late write changes nothing.
 */
function answered(compiled: Compiled, op: CompiledOperator): number {
  const keyless = op.human || op.inside.some(({ human }) => human);
  const seen = op.establishes & compiled.observable;
  const spent = compiled.operators.some(
    ({ consumes }) => (consumes & seen) !== 0,
  );
  return keyless && spent ? 0 : 1 << op.index;
}

/** A probe's true answer that a fact does not hold. */
function foundAbsent(compiled: Compiled, before: Mind, fact: number): Mind {
  const bit = 1 << fact;
  // It answers for every lost write that would have established the fact.
  let settled = 0;
  for (const op of compiled.operators) {
    if ((op.establishes & bit) !== 0) settled |= 1 << op.index;
  }
  const mind = { ...before, unsettled: before.unsettled & ~settled };
  // Finding a believed fact gone is a stale belief like any other, and is
  // counted, so a world or a vault that keeps losing it ends the run.
  return (mind.held & bit) !== 0
    ? reportStale(compiled, mind, bit, (counted) =>
        withAbsent(compiled, counted, bit),
      )
    : withAbsent(compiled, mind, bit);
}

export function absorb(
  compiled: Compiled,
  before: Mind,
  observation: Observation,
): Mind {
  const after = learn(compiled, before, observation);
  return withoutRepeats(compiled, after);
}

function learn(
  compiled: Compiled,
  before: Mind,
  observation: Observation,
): Mind {
  if (observation.kind === "custody") {
    const remembered = observation.facts & ~compiled.observable;
    return {
      ...before,
      held: before.held | remembered,
      absent: before.absent & ~remembered,
    };
  }
  if (observation.kind === "lost") {
    const bit = 1 << observation.fact;
    // Where a probe can check the fact, the probe has just found it: only the
    // value is missing, and running the step again would repeat its effect.
    // Elsewhere holding the value is all there was to believe in.
    return reportStale(compiled, before, bit, (counted) =>
      (compiled.observable & bit) !== 0
        ? counted
        : withAbsent(compiled, counted, bit),
    );
  }
  const mind: Mind = { ...before, pending: null };
  if (observation.kind === "probe") {
    const bit = 1 << observation.fact;
    if (observation.result === "held") {
      // What this run spent is back, so a lost write has landed. That it was
      // gone was a stale belief like any other, and is counted, so a run in
      // which spent facts keep coming back ends.
      return (mind.mayReturn & bit) !== 0
        ? reportStale(compiled, mind, bit, (counted) =>
            withHeld(compiled, counted, bit),
          )
        : withHeld(compiled, mind, bit);
    }
    if (observation.result === "absent") {
      return foundAbsent(compiled, mind, observation.fact);
    }
    const probeFailures = mind.probeFailures + 1;
    const exhausted = probeFailures >= compiled.probeAttempts;
    return {
      ...mind,
      probeFailures,
      terminal: exhausted
        ? {
            kind: "unobservable",
            fact: compiled.factNames[observation.fact] as string,
          }
        : mind.terminal,
    };
  }

  const op = compiled.operators[observation.op] as CompiledOperator;
  const outcome =
    observation.outcome === DEFECT
      ? undefined
      : op.outcomes[observation.outcome];
  const kind = outcome?.kind ?? "unsure";
  switch (kind) {
    case "established":
      return withHeld(
        compiled,
        withSpent(
          compiled,
          { ...mind, unsettled: mind.unsettled & ~answered(compiled, op) },
          op.consumes,
        ),
        op.establishes,
      );
    case "retry":
      return charge(mind, op);
    case "unsure": {
      // Look again at what a probe can see. What was consumed stays believed:
      // running the operator again is the cheap way to learn it is gone.
      const charged = charge(mind, op);
      const doubted = {
        ...charged,
        held: charged.held & ~(op.establishes & compiled.observable),
        absent: charged.absent & ~(op.establishes & compiled.observable),
        // This attempt may have made them, so finding them is no surprise.
        mayReturn: charged.mayReturn & ~op.establishes,
        unsettled: charged.unsettled | (1 << op.index),
      };
      return op.leavesResidue
        ? { ...doubted, residue: doubted.residue | (1 << op.index) }
        : doubted;
    }
    case "blocked": {
      const why = mind.why.slice();
      why[op.index] = observation.outcome;
      return { ...mind, why, blocked: mind.blocked | (1 << op.index) };
    }
    case "invalidates": {
      const suspected = outcome?.facts ?? 0;
      return reportStale(compiled, mind, suspected, (counted) => {
        // Whatever the suspected facts rest on is looked at again too, so the
        // next step is not built on a second stale belief.
        const recheck =
          closeBelow(compiled, suspected) & compiled.observable & counted.held;
        const doubted = withDoubt(compiled, counted, suspected);
        return { ...doubted, held: doubted.held & ~recheck };
      });
    }
    case "terminal":
      return {
        ...mind,
        terminal: {
          kind: "terminal",
          reason: outcome?.reason ?? "",
          operator: op.id,
          outcome: outcome?.tag ?? "",
        },
      };
  }
}

/** The cheapest plan that is left where every fact still open to a probe holds. */
export function planToGo(compiled: Compiled, mind: Mind): Plan | null {
  const unknown = unknownFacts(compiled, mind);
  return plan(
    compiled,
    mind.held | closeBelow(compiled, unknown),
    compiled.allOperators & ~mind.blocked,
  );
}

/**
 * A measure that strictly decreases on every controller step, in dictionary
 * order, except where a probe finds again a fact that was held and only its
 * value was missing. That step may leave the measure where it was, and the
 * work the value was read for follows it. The measure is: whether the run is
 * still open, the attempts left to spend, the looks still to take, and the
 * cost of the plan still to run. The model checker checks the decrease on every
 * transition it visits, which is what makes "the run always ends" a checked
 * claim.
 */
export function rank(compiled: Compiled, mind: Mind): readonly number[] {
  let budget = 0;
  for (const op of compiled.operators) {
    if ((mind.blocked & (1 << op.index)) === 0) {
      budget += op.attempts - (mind.attempts[op.index] as number);
    }
  }
  budget += compiled.probeAttempts - mind.probeFailures;
  budget += compiled.staleReports - mind.staleReports;
  const toGo = planToGo(compiled, mind);
  return [
    mind.terminal === null ? 1 : 0,
    budget,
    looksToGo(compiled, mind),
    toGo === null ? 0 : toGo.cost,
  ];
}

/** Identity of a mind for the checker. The block reasons only explain, so they are left out. */
export function mindKey(mind: Mind): string {
  const terminal =
    mind.terminal === null
      ? ""
      : mind.terminal.kind === "terminal"
        ? `t:${mind.terminal.operator}:${mind.terminal.outcome}`
        : mind.terminal.kind === "unobservable"
          ? `u:${mind.terminal.fact}`
          : `s:${mind.terminal.kind === "unstable" ? mind.terminal.facts.join("+") : ""}`;
  return [
    mind.held,
    mind.absent,
    mind.blocked,
    mind.residue,
    mind.unsettled,
    mind.mayReturn,
    mind.attempts.join("."),
    mind.probeFailures,
    mind.staleReports,
    terminal,
  ].join("|");
}
