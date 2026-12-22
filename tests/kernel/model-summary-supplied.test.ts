/**
 * Parts that need something the rest makes. Checked alone such a part has to
 * stop once its input is gone; in the whole the rest makes it again and the
 * part goes on, so a fault in the part's own steps may show only there.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  absorb,
  check,
  decide,
  DEFAULT_ATTEMPTS,
  DEFECT,
  defineCeremony,
  established,
  fact,
  invalidates,
  MAX_OPERATORS,
  operator,
  plan,
  summarize,
  SummaryError,
  validate,
  type Ceremony,
  type CeremonyDecl,
  type Controller,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import {
  options,
  unchecked,
  wellFormedPair,
  wholeOf,
  wholeWith,
  type Pair,
} from "./support.js";

const define = (decl: CeremonyDecl): Ceremony =>
  defineCeremony(decl as never) as unknown as Ceremony;

const MAX_STATES = 5_000;

/** Whether a faulty controller mishandles the operator with this name. */
type Mine = (id: string) => boolean;
const ofThePart: Mine = (id) => id.startsWith("a-");

const givesUpWhenStale = (mine: Mine): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act") return next;
    const op = compiled.operators[observation.op];
    return op !== undefined &&
      mine(op.id) &&
      op.outcomes[observation.outcome]?.kind === "invalidates"
      ? { ...next, blocked: next.blocked | (1 << op.index) }
      : next;
  },
});

const takesLostForDone = (mine: Mine): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act" || observation.outcome !== DEFECT) {
      return next;
    }
    const op = compiled.operators[observation.op];
    if (op === undefined || !mine(op.id)) return next;
    return {
      ...next,
      held: next.held | op.establishes,
      absent: next.absent & ~op.establishes,
    };
  },
});

const runsTheLastStepFirst = (mine: Mine): Controller => ({
  absorb,
  decide: (compiled, mind) => {
    const command = decide(compiled, mind);
    if (command.kind !== "act") return command;
    const usable = compiled.allOperators & ~mind.blocked;
    const last = plan(compiled, mind.held, usable)?.steps.at(-1);
    const op = last === undefined ? undefined : compiled.operators[last];
    return op !== undefined && mine(op.id) && mind.attempts[op.index] === 0
      ? { kind: "act", op: op.index, attempt: 1 }
      : command;
  },
});

/* ------------------------------------------------------------ one part */

const input = fact({
  description: "Something that can expire.",
  observable: true,
  volatile: true,
});
const out = fact({ description: "What it is used for.", observable: true });

const get = operator({
  description: "Make the input.",
  establishes: ["input"],
  actor: "machine",
  idempotent: true,
  outcomes: { made: established("Made.") },
});
const use = operator({
  description: "Use the input.",
  establishes: ["out"],
  requires: ["input"],
  actor: "machine",
  idempotent: true,
  outcomes: {
    used: established("Used."),
    gone: invalidates(["input"], "The input expired."),
  },
});

const part = define({
  id: "part",
  title: "Use what the rest makes",
  facts: { input, out },
  operators: { use },
  goal: ["out"],
});
const whole = define({ ...part, id: "whole", operators: { get, use } });

const broken = (ceremony: Ceremony, controller: Controller): string[] =>
  check(ceremony, { controller }).violations.map(({ property }) => property);

test("a part that goes wrong only when its input is made again has no summary", () => {
  const controller = givesUpWhenStale((id) => id === "use");
  assert.deepEqual(broken(whole, controller), ["recoverable"]);
  // Nothing in the part can make the input again, so alone it looks sound.
  assert.deepEqual(broken(part, controller), []);
  assert.throws(
    () => summarize(part, { controller }),
    (error: unknown) => {
      assert.ok(error instanceof SummaryError);
      assert.deepEqual(
        error.result.violations.map(({ property }) => property),
        ["recoverable"],
      );
      return true;
    },
  );
});

test("a sound part that needs an input has a summary, and what stands in for the rest is not in it", () => {
  const summary = summarize(part);
  assert.deepEqual(summary.requires, ["input"]);
  assert.deepEqual(summary.establishes, ["out"]);
  assert.equal(summary.idempotent, true);
  assert.equal(summary.attempts, DEFAULT_ATTEMPTS);
  assert.deepEqual(
    Object.keys(summary.outcomes).sort(),
    [...check(part).endings.map(({ key }) => key), "lost:input"].sort(),
  );
});

test("a part is checked with as many removals as the options allow", () => {
  const controller = givesUpWhenStale((id) => id === "use");
  // This one can make its input again, so its check alone finds the fault.
  assert.throws(() => summarize(whole, { controller }), SummaryError);
  for (const ceremony of [part, whole]) {
    assert.ok(summarize(ceremony, { controller, invalidations: 0 }));
  }
});

test("a part with no room for an operator that makes its input has no summary", () => {
  const stops: Controller = {
    absorb,
    decide: () => ({
      kind: "fail",
      failure: { kind: "unreachable", missing: ["out"], blocked: [] },
    }),
  };
  const ways = (count: number): Ceremony =>
    define({
      ...part,
      operators: Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`use${index}`, use]),
      ),
    });
  assert.ok(summarize(ways(MAX_OPERATORS - 1), { controller: stops }));
  assert.throws(
    () => summarize(ways(MAX_OPERATORS), { controller: stops }),
    SummaryError,
  );
});

/* -------------------------------------------------------- random parts */

const accepted = (decl: CeremonyDecl): boolean =>
  !validate(decl).issues.some((issue) => issue.severity === "error");

/** The pair with the part's own ways to one fact replaced by one in the rest. */
function supplied(pair: Pair, cost: number, idempotent: boolean): Pair {
  const given = "a-f0";
  const give: OperatorDecl = {
    description: "Make what the part needs.",
    establishes: [given],
    requires: [],
    consumes: [],
    actor: "machine",
    idempotent,
    cost,
    attempts: 2,
    outcomes: { made: established("Made.") },
  };
  const declared = pair.part.facts[given];
  assert.ok(declared !== undefined);
  return {
    ...pair,
    part: {
      ...pair.part,
      operators: Object.fromEntries(
        Object.entries(pair.part.operators).filter(
          ([, op]) => !op.establishes.includes(given),
        ),
      ),
    },
    rest: {
      ...pair.rest,
      facts: { [given]: declared, ...pair.rest.facts },
      operators: { ...pair.rest.operators, "b-give": give },
    },
  };
}

/** Pairs whose part cannot reach its goal without the fact the rest makes. */
const suppliedPair: fc.Arbitrary<Pair> = fc
  .tuple(
    wellFormedPair.filter((pair) => pair.seam !== "a-f0"),
    fc.constantFrom(0.0001, 1, 5000),
    fc.boolean(),
  )
  .map(([pair, cost, idempotent]) => supplied(pair, cost, idempotent))
  .filter((pair) => {
    if (!accepted(pair.part) || !accepted(wholeOf(pair))) return false;
    const { compiled } = unchecked(pair.part);
    const reaches = (held: number): boolean =>
      plan(compiled, held, compiled.allOperators) !== null;
    const given = 1 << (compiled.factIndex.get("a-f0") as number);
    return reaches(given) && !reaches(0);
  });

const perFault = {
  includeErrorInReport: true,
  ...options,
  numRuns: Math.max(1, Math.ceil(options.numRuns / 2)),
};

test("a sound part that needs an input has a summary, and the ceremony around it is sound", () => {
  let compared = 0;
  fc.assert(
    fc.property(suppliedPair, (pair) => {
      const bounds = { maxStates: MAX_STATES };
      let summary: OperatorDecl;
      try {
        summary = summarize(define(pair.part), bounds);
      } catch (error) {
        assert.ok(error instanceof SummaryError);
        assert.deepEqual(error.result.violations, []);
        fc.pre(error.result.complete);
        throw error;
      }
      assert.ok(summary.requires.includes("a-f0"));
      const small = check(define(wholeWith(pair, summary)), bounds);
      assert.deepEqual(small.violations, []);
      compared += 1;
    }),
    perFault,
  );
  assert.ok(compared > 0);
});

for (const [fault, controller] of [
  ["treats a stale belief as a reason to give up", givesUpWhenStale],
  ["takes a lost reply for success", takesLostForDone],
  ["runs the last step of the plan first", runsTheLastStepFirst],
] as const) {
  test(`a controller that ${fault}, in the part alone, is still caught where the rest makes an input`, () => {
    const bounds = { controller: controller(ofThePart), maxStates: MAX_STATES };
    let caught = 0;
    fc.assert(
      fc.property(suppliedPair, (pair) => {
        const all = check(unchecked(wholeOf(pair)), bounds).violations;
        if (all.length === 0) return;
        let summary: OperatorDecl;
        try {
          summary = summarize(define(pair.part), bounds);
        } catch (error) {
          assert.ok(error instanceof SummaryError);
          // Refusing counts as a report only when it names a violation.
          fc.pre(error.result.complete || error.result.violations.length > 0);
          assert.ok(error.result.violations.length > 0, error.message);
          caught += 1;
          return;
        }
        const small = check(unchecked(wholeWith(pair, summary)), bounds);
        const found = small.violations.map(({ property }) => property);
        const lost = all.filter(({ property }) => !found.includes(property));
        fc.pre(small.complete || lost.length === 0);
        assert.deepEqual(lost, []);
        caught += 1;
      }),
      perFault,
    );
    assert.ok(caught > 0, "no pair in which the fault does harm");
  });
}
