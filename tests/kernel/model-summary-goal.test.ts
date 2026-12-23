/**
 * Parts whose goal the rest of the ceremony finds gone, or spends. Checked
 * alone a part's run ends at its goal; in the whole it may have to run again
 * after that, so a fault in how it does may show only there.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  absorb,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  MAX_OPERATORS,
  operator,
  summarize,
  SummaryError,
  type Ceremony,
  type CeremonyDecl,
  type Compiled,
  type Controller,
  type Mind,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import {
  githubApp,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import {
  options,
  unchecked,
  wellFormedPair,
  wholeOf,
  wholeWith,
} from "./support.js";

const define = (decl: CeremonyDecl): Ceremony =>
  defineCeremony(decl as never) as unknown as Ceremony;

/** Whether a faulty controller mishandles the operator with this name. */
type Mine = (id: string) => boolean;

/**
 * Gives up on the steps that make a fact once another step finds it gone. A
 * probe that does is no reason to: the vault may drop a part's goal just before
 * success reads it, so what a probe finds then shows in the part alone.
 */
const givesUp = (mine: Mine): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    const gone = goneBy(compiled, mind, observation);
    let blocked = next.blocked;
    for (const op of compiled.operators) {
      if (mine(op.id) && (op.establishes & gone) !== 0) {
        blocked |= 1 << op.index;
      }
    }
    return { ...next, blocked };
  },
});

/** What was believed to hold and a step has just reported gone. */
function goneBy(
  compiled: Compiled,
  mind: Mind,
  observation: Parameters<typeof absorb>[2],
): number {
  if (observation.kind !== "act") return 0;
  const outcome =
    compiled.operators[observation.op]?.outcomes[observation.outcome];
  return outcome?.kind === "invalidates" ? outcome.facts & mind.held : 0;
}

const broken = (ceremony: Ceremony, controller: Controller): string[] =>
  check(ceremony, { controller }).violations.map(({ property }) => property);

const refused = (part: Ceremony, controller: Controller): void => {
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
};

/* ------------------------------------------------------------ one part */

const seat = fact({
  description: "Something that can expire.",
  observable: true,
  volatile: true,
});
const ticket = fact({ description: "Good for one use.", observable: true });
const out = fact({ description: "What it is used for.", observable: true });

const make = (name: string): OperatorDecl =>
  operator({
    description: "Make it.",
    establishes: [name],
    actor: "machine",
    idempotent: true,
    outcomes: { made: established("Made.") },
  });
const use = (name: string, spends: boolean): OperatorDecl =>
  operator({
    description: "Use it.",
    establishes: ["out"],
    requires: [name],
    consumes: spends ? [name] : [],
    actor: "machine",
    idempotent: true,
    outcomes: {
      used: established("Used."),
      gone: invalidates([name], "It is gone."),
    },
  }) as unknown as OperatorDecl;

for (const [how, name, facts, spends] of [
  ["expires", "seat", { seat }, false],
  ["is spent behind a lost reply", "ticket", { ticket }, true],
] as const) {
  const part = define({
    id: "part",
    title: "Make what the rest uses",
    facts,
    operators: { "a-get": make(name) },
    goal: [name],
  });
  const whole = define({
    id: "whole",
    title: "Use what the part makes",
    facts: { ...facts, out },
    operators: { ...part.operators, use: use(name, spends) },
    goal: ["out"],
  });

  test(`a part that is not run again once its goal ${how} has no summary`, () => {
    const controller = givesUp((id) => id === "a-get");
    assert.deepEqual(broken(whole, controller), ["recoverable"]);
    // Its own run is over by then, so alone it looks sound.
    assert.deepEqual(broken(part, controller), []);
    refused(part, controller);
  });

  test(`what stands in for the rest is not in the summary of a part whose goal ${how}`, () => {
    const summary = summarize(part);
    assert.deepEqual(summary.requires, []);
    assert.deepEqual(summary.establishes, [name]);
    assert.deepEqual(
      Object.keys(summary.outcomes).sort(),
      check(part)
        .endings.map(({ key }) => key)
        .sort(),
    );
  });

  test(`a fault in the rest alone does not refuse a part whose goal ${how}`, () => {
    const controller: Controller = {
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        // Whatever finds the goal gone is not run again; the part is.
        return observation.kind === "act" &&
          goneBy(compiled, mind, observation) !== 0
          ? { ...next, blocked: next.blocked | (1 << observation.op) }
          : next;
      },
    };
    const summary = summarize(part, { controller });
    const small = define({
      ...whole,
      operators: { part: summary, use: use(name, spends) },
    });
    assert.deepEqual(broken(small, controller), ["recoverable"]);
  });
}

test("a part whose support goes, under a goal that cannot go by itself, is run again", () => {
  const floor = { ...seat };
  const top = fact({
    description: "Rests on the floor.",
    observable: true,
    requires: ["floor"],
  });
  const part = define({
    id: "part",
    title: "Build on a floor",
    facts: { floor, top },
    operators: {
      "a-floor": make("floor"),
      "a-top": {
        ...make("top"),
        requires: ["floor"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["floor"], "No floor."),
        },
      },
    },
    goal: ["top"],
  });
  // It shows only when a step of the rest names the goal: naming the floor
  // is what the part's own step does.
  const controller = givesUp((id) => id === "a-top");
  assert.deepEqual(broken(part, controller), []);
  refused(part, controller);
});

test("a part as large as a ceremony may be has a summary", () => {
  const part = define({
    id: "part",
    title: "Many ways to a seat",
    facts: { seat },
    operators: Object.fromEntries(
      Array.from({ length: MAX_OPERATORS }, (_, index) => [
        `get${index}`,
        make("seat"),
      ]),
    ),
    goal: ["seat"],
  });
  // Exploring so many ways takes too long; the first step is the whole run.
  const stops: Controller = {
    absorb,
    decide: () => ({
      kind: "fail",
      failure: { kind: "unreachable", missing: ["seat"], blocked: [] },
    }),
  };
  assert.ok(summarize(part, { controller: stops }));
});

test("getting a GitHub app has no summary where it is not done again once the app is gone", () => {
  const controller = givesUp((id) => id === "convertManifest");
  const bounds = { controller, invalidations: 2 };
  const part = define({
    id: "app",
    title: "Hold an app",
    facts: githubApp.facts,
    operators: githubApp.operators,
    goal: ["app"],
  });
  assert.ok(
    check(githubUserAccess as unknown as Ceremony, {
      ...bounds,
      faultDepth: 2,
    }).violations.some(({ property }) => property === "recoverable"),
  );
  assert.deepEqual(check(part, bounds).violations, []);
  assert.throws(() => summarize(part, bounds), SummaryError);
});

/* -------------------------------------------------------- random parts */

const perFault = {
  includeErrorInReport: true,
  ...options,
  numRuns: Math.max(1, Math.ceil(options.numRuns / 2)),
};

test("a controller that gives up on what went, in the part alone, is still caught where the rest loses the goal", () => {
  const bounds = {
    controller: givesUp((id) => id.startsWith("a-")),
    maxStates: 20_000,
  };
  let afterTheGoal = 0;
  fc.assert(
    fc.property(wellFormedPair, (pair) => {
      const all = check(unchecked(wholeOf(pair)), bounds).violations;
      if (all.length === 0) return;
      const alone = check(define(pair.part), bounds);
      let summary: OperatorDecl;
      try {
        summary = summarize(define(pair.part), bounds);
      } catch (error) {
        assert.ok(error instanceof SummaryError);
        // Refusing counts as a report only when it names a violation.
        fc.pre(error.result.complete || error.result.violations.length > 0);
        assert.ok(error.result.violations.length > 0, error.message);
        if (alone.violations.length === 0) afterTheGoal += 1;
        return;
      }
      const small = check(unchecked(wholeWith(pair, summary)), bounds);
      const found = small.violations.map(({ property }) => property);
      const lost = all.filter(({ property }) => !found.includes(property));
      fc.pre(small.complete || lost.length === 0);
      assert.deepEqual(lost, []);
    }),
    perFault,
  );
  assert.ok(afterTheGoal > 0, "no pair in which the fault shows only later");
});
