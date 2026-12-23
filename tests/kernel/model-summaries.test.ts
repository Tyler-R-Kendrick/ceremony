/**
 * Summaries: one operator in place of a whole part of a ceremony. Checking
 * with the summary has to find whatever checking the whole would have found,
 * or the smaller check proves nothing about the larger ceremony.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  absorb,
  check,
  cooperate,
  decide,
  DEFECT,
  defineCeremony,
  plan,
  summarize,
  SummaryError,
  type Ceremony,
  type CeremonyDecl,
  type CheckResult,
  type Compiled,
  type CompiledOutcome,
  type Controller,
  type Observation,
  type OperatorDecl,
  type OutcomeEffect,
  type Property,
} from "../../src/kernel/index.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  githubApp,
  githubUser,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import {
  doubtsWhatMayHaveLanded,
  options,
  supports,
  unchecked,
  wellFormedPair,
  wholeOf,
  wholeWith,
  type Pair,
} from "./support.js";

const define = (decl: CeremonyDecl): Ceremony =>
  defineCeremony(decl as never) as unknown as Ceremony;

const kernel: Controller = { decide, absorb };
const MAX_STATES = 20_000;

/** The endings a person or a host can tell apart: success and the named stops. */
const named = (result: CheckResult): string[] =>
  result.endings
    .map((ending) => ending.key)
    .filter((key) => key === "success" || key.startsWith("terminal:"));

const missingFrom = (from: CheckResult, wanted: CheckResult): string[] =>
  named(wanted).filter((key) => !named(from).includes(key));

/* ---------------------------------------------------------------- shape */

const appPart = define({
  id: "app",
  title: "Hold an app",
  facts: githubApp.facts,
  operators: githubApp.operators,
  goal: ["app"],
});

/** It needs an app, and has no way of its own to one. */
const userPart = define({
  id: "user",
  title: "Act for the person",
  facts: {
    target: githubApp.facts.target,
    app: githubApp.facts.app,
    ...githubUser.facts,
  },
  operators: githubUser.operators,
  goal: ["userToken"],
});

const { mcpAuthorization, ...flows } = catalog as unknown as Record<
  string,
  Ceremony
>;

const parts: Record<string, Ceremony> = {
  ...flows,
  githubApp: appPart,
  githubUser: userPart,
};

/** What an ending of the part has to mean to the ceremony around it. */
function meaning(
  ending: CheckResult["endings"][number],
): OutcomeEffect["kind"] {
  if (ending.failure === null) return "established";
  // With no way left inside, the rest may still have another one. Every other
  // failure ends the whole run.
  return ending.failure.kind === "unreachable" ? "blocked" : "terminal";
}

for (const [name, part] of Object.entries(parts)) {
  test(`${name}: the summary can end in each way the part can, and in no other`, () => {
    const summary = summarize(part);
    const { endings } = check(part);
    assert.deepEqual(
      Object.entries(summary.outcomes)
        .filter(([, outcome]) => outcome.effect.kind !== "invalidates")
        .map(([tag, outcome]) => `${tag} is ${outcome.effect.kind}`)
        .sort(),
      endings.map((ending) => `${ending.key} is ${meaning(ending)}`).sort(),
    );
    for (const { failure, key } of endings) {
      if (failure?.kind !== "terminal") continue;
      assert.deepEqual(summary.outcomes[key]?.effect, {
        kind: "terminal",
        reason: failure.reason,
      });
    }
    // The only other thing it may say is that something it was given is gone.
    for (const { effect } of Object.values(summary.outcomes)) {
      if (effect.kind !== "invalidates") continue;
      for (const lost of effect.facts) {
        assert.ok(summary.requires.includes(lost), lost);
      }
    }
    if (summary.idempotent) {
      assert.ok(Object.values(part.operators).every((op) => op.idempotent));
    }
  });

  test(`${name}: the summary stands in for the part as a ceremony of its own`, () => {
    const summary = summarize(part);
    const facts = supports(part.facts, [...part.goal, ...summary.requires]);
    const alone = define({
      id: `${name}-summary`,
      title: name,
      facts: Object.fromEntries(
        Object.entries(part.facts).filter(([fact]) => facts.has(fact)),
      ),
      operators: { part: summary },
      goal: part.goal,
    });
    const result = check(alone);
    assert.equal(result.complete, true);
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.operatorsUnused, []);
    assert.deepEqual(missingFrom(result, check(part)), []);
  });
}

test("a summary asks for what the part needs and cannot make itself", () => {
  const user = summarize(userPart);
  assert.ok(user.requires.includes("app"));
  assert.deepEqual(user.establishes, ["userToken"]);
  const app = summarize(appPart);
  assert.deepEqual(app.requires, []);
  assert.deepEqual([...app.establishes].sort(), ["app", "target"]);
});

test("a part that breaks a property has no summary", () => {
  const spendsNothing: Controller = {
    decide,
    absorb: (compiled, mind, observation) => ({
      ...absorb(compiled, mind, observation),
      attempts: mind.attempts,
      blocked: mind.blocked,
    }),
  };
  assert.ok(
    check(appPart, { controller: spendsNothing, maxStates: MAX_STATES })
      .violations.length > 0,
  );
  assert.throws(
    () =>
      summarize(appPart, { controller: spendsNothing, maxStates: MAX_STATES }),
    SummaryError,
  );
});

test("a part that was not explored to the end has no summary", () => {
  assert.equal(check(appPart, { maxStates: 50 }).complete, false);
  assert.throws(() => summarize(appPart, { maxStates: 50 }), SummaryError);
});

test("MCP authorization, which is too large to explore without a bound, has no summary", () => {
  assert.ok(mcpAuthorization !== undefined);
  const few = { maxStates: MAX_STATES };
  assert.equal(
    check(mcpAuthorization, { ...few, faultDepth: 1 }).complete,
    true,
  );
  assert.throws(
    () => summarize(mcpAuthorization, { ...few, faultDepth: 1 } as never),
    (error: unknown) =>
      error instanceof SummaryError &&
      !error.result.complete &&
      error.result.bounds.faultDepth === null,
  );
});

test("a part that cannot reach its goal from what it asks for has no summary", () => {
  const { convertManifest, chooseTarget } = githubApp.operators;
  const stranded = define({
    id: "stranded",
    title: "Trade a ticket only an app can get",
    facts: {
      target: githubApp.facts.target,
      app: githubApp.facts.app,
      ticket: { ...githubApp.facts.manifestCode, requires: [] },
    },
    operators: {
      chooseTarget,
      convertManifest: {
        ...convertManifest,
        requires: ["ticket", "target"],
        consumes: ["ticket"],
        outcomes: {
          ...convertManifest.outcomes,
          codeRejected: {
            description: "Used.",
            effect: { kind: "invalidates", facts: ["ticket"] },
          },
        },
      },
      reissue: {
        ...githubApp.operators.adoptConfiguredApp,
        establishes: ["ticket"],
        requires: ["app"],
        outcomes: {
          reissued: convertManifest.outcomes.converted,
          appGone: {
            description: "Gone.",
            effect: { kind: "invalidates", facts: ["app"] },
          },
        },
      },
    },
    goal: ["app"],
  });
  assert.deepEqual(check(stranded).violations, []);
  assert.equal(cooperate(stranded, []).status, "failed");
  assert.throws(() => summarize(stranded), SummaryError);
});

/* --------------------------------------------------------- random pairs */

test("a sound ceremony is still sound, and ends as it did, with a part summarized", () => {
  let compared = 0;
  let stopsInPart = 0;
  fc.assert(
    fc.property(wellFormedPair, (pair) => {
      const bounds = { maxStates: MAX_STATES };
      const whole = check(define(wholeOf(pair)), bounds);
      const alone = check(define(pair.part), bounds);
      fc.pre(whole.complete && alone.complete);
      const small = check(
        define(wholeWith(pair, summarize(define(pair.part), bounds))),
        bounds,
      );
      fc.pre(small.complete);
      compared += 1;
      if (named(whole).some((key) => key.startsWith("terminal:a-"))) {
        stopsInPart += 1;
      }
      assert.deepEqual(small.violations, []);
      assert.deepEqual(missingFrom(small, whole), []);
    }),
    { ...options, includeErrorInReport: true },
  );
  assert.ok(compared > 0);
  assert.ok(stopsInPart > 0, "no pair in which the part can stop the run");
});

const outcomeOf = (
  compiled: Compiled,
  observation: Observation,
): CompiledOutcome | undefined =>
  observation.kind === "act"
    ? compiled.operators[observation.op]?.outcomes[observation.outcome]
    : undefined;

/** Which operators a faulty controller mishandles. */
type Scope = (compiled: Compiled, op: number) => boolean;
const everywhere: Scope = () => true;
const inTheRest: Scope = (compiled, op) =>
  compiled.operators[op]?.id.startsWith("b-") === true;

const maskOf = (compiled: Compiled, scope: Scope): number =>
  compiled.operators.reduce(
    (mask, op) => (scope(compiled, op.index) ? mask | (1 << op.index) : mask),
    0,
  );

/**
 * One deliberate fault each. Without one nothing here would ever be violated,
 * and "reports it whenever the whole does" would hold of any summary at all.
 */
const faults: readonly {
  readonly fault: string;
  readonly breaks: Property;
  readonly controller: (scope: Scope) => Controller;
  /** Compare only the property the fault is about, for the reason given there. */
  readonly nothingElse?: true;
}[] = [
  {
    fault: "never spends an attempt",
    breaks: "terminates",
    controller: (scope) => ({
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        return observation.kind === "act" && scope(compiled, observation.op)
          ? {
              ...next,
              attempts: mind.attempts,
              blocked: mind.blocked,
              staleReports: mind.staleReports,
            }
          : next;
      },
    }),
  },
  {
    fault: "takes a lost reply for success",
    breaks: "belief-sound",
    controller: (scope) => ({
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        if (
          observation.kind !== "act" ||
          observation.outcome !== DEFECT ||
          !scope(compiled, observation.op)
        ) {
          return next;
        }
        const made = compiled.operators[observation.op]?.establishes ?? 0;
        return { ...next, held: next.held | made, absent: next.absent & ~made };
      },
    }),
  },
  {
    fault: "runs the last step of the plan first",
    breaks: "precondition",
    controller: (scope) => ({
      absorb,
      decide: (compiled, mind) => {
        const command = decide(compiled, mind);
        if (command.kind !== "act") return command;
        const usable = compiled.allOperators & ~mind.blocked;
        const last = plan(compiled, mind.held, usable)?.steps.at(-1);
        return last !== undefined &&
          scope(compiled, last) &&
          mind.attempts[last] === 0
          ? { kind: "act", op: last, attempt: 1 }
          : command;
      },
    }),
  },
  {
    fault: "declares success as soon as anything is held",
    breaks: "success-sound",
    controller: () => ({
      absorb,
      decide: (compiled, mind) =>
        mind.held !== 0 && mind.terminal === null
          ? { kind: "succeed" }
          : decide(compiled, mind),
    }),
  },
  {
    fault: "runs a step again right after it succeeded",
    breaks: "no-duplicate-effect",
    controller: (scope) => ({
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        if (
          observation.kind !== "act" ||
          !scope(compiled, observation.op) ||
          outcomeOf(compiled, observation)?.kind !== "established"
        ) {
          return next;
        }
        // Counted here, so the step is repeated once and not for ever.
        const attempts = next.attempts.slice();
        attempts[observation.op] = (attempts[observation.op] as number) + 1;
        return { ...next, attempts };
      },
      decide: (compiled, mind) => {
        const command = decide(compiled, mind);
        if (mind.terminal !== null) return command;
        const again = compiled.operators.find(
          (op) =>
            scope(compiled, op.index) &&
            !op.idempotent &&
            mind.attempts[op.index] === 1 &&
            (mind.held & op.establishes) === op.establishes &&
            (mind.held & op.requires) === op.requires,
        );
        return again === undefined
          ? command
          : { kind: "act", op: again.index, attempt: 2 };
      },
    }),
  },
  {
    // The steps of the rest lose their replies and the steps of the part repeat
    // what those did, so the fault shows inside a part that is sound alone.
    //
    // Deciding from other beliefs than the ones recorded has two more effects,
    // and a summary may lose both: a step inside the part that does not lower
    // the ranking measure ("terminates"), and a late write inside the part that
    // lands on a fact nobody asked a probe about ("belief-sound").
    fault: "makes again what a lost reply may have made",
    breaks: "no-duplicate-effect",
    controller: () => doubtsWhatMayHaveLanded((id) => id.startsWith("b-")),
    nothingElse: true,
  },
  {
    fault: "does not report what a lost reply may have left behind",
    breaks: "residue-accounted",
    controller: (scope) => ({
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        return { ...next, residue: next.residue & ~maskOf(compiled, scope) };
      },
    }),
  },
  {
    fault: "treats a stale belief as a reason to give up on the operator",
    breaks: "recoverable",
    controller: (scope) => ({
      decide,
      absorb: (compiled, mind, observation) => {
        const next = absorb(compiled, mind, observation);
        return observation.kind === "act" &&
          scope(compiled, observation.op) &&
          outcomeOf(compiled, observation)?.kind === "invalidates"
          ? { ...next, blocked: next.blocked | (1 << observation.op) }
          : next;
      },
    }),
  },
];

interface Tally {
  /** Pairs whose whole breaks the property the fault is about. */
  wholes: number;
  /** Those of them in which the first step to break it is one of the part. */
  insideThePart: number;
  /** Pairs whose whole breaks a property while the part alone breaks none. */
  acrossTheSeam: number;
}

/** The property itself, for one pair under one controller. */
function reportsWhatTheWholeDoes(
  pair: Pair,
  controller: Controller,
  breaks: Property,
  tally: Tally,
  nothingElse = false,
): void {
  const bounds = { controller, maxStates: MAX_STATES };
  const whole = check(unchecked(wholeOf(pair)), bounds);
  // A violation is one however much was left unexplored.
  const violations = whole.violations.filter(
    ({ property }) => !nothingElse || property === breaks,
  );
  if (violations.length === 0) return;
  const about = violations.find(({ property }) => property === breaks);
  if (about !== undefined) tally.wholes += 1;
  if (about?.message.startsWith("a-")) tally.insideThePart += 1;
  let summary: OperatorDecl;
  try {
    summary = summarize(define(pair.part), bounds);
  } catch (error) {
    if (!(error instanceof SummaryError)) throw error;
    // Refusing counts as a report only when it names a violation. That need not
    // be one of the part alone: some faults show only once the goal was lost.
    const { result } = error;
    fc.pre(result.complete || result.violations.length > 0);
    assert.ok(result.violations.length > 0, error.message);
    return;
  }
  const small = check(unchecked(wholeWith(pair, summary)), bounds);
  const found = small.violations.map((violation) => violation.property);
  const lost = violations.filter(
    (violation) => !found.includes(violation.property),
  );
  fc.pre(small.complete || lost.length === 0);
  assert.deepEqual(
    lost.map((violation) => ({
      property: violation.property,
      trace: violation.trace,
    })),
    [],
    "the whole breaks this and the check with the summary does not say so",
  );
  if (found.includes(breaks)) tally.acrossTheSeam += 1;
}

const perFault = {
  includeErrorInReport: true,
  ...options,
  numRuns: Math.max(1, Math.ceil(options.numRuns / 2)),
};

for (const { fault, breaks, controller, nothingElse } of faults) {
  test(`with a part summarized, a controller that ${fault} is still caught`, () => {
    const tally: Tally = { wholes: 0, insideThePart: 0, acrossTheSeam: 0 };
    fc.assert(
      fc.property(wellFormedPair, fc.boolean(), (pair, everyStep) => {
        const scope = everyStep ? everywhere : inTheRest;
        reportsWhatTheWholeDoes(
          pair,
          controller(scope),
          breaks,
          tally,
          nothingElse,
        );
      }),
      nothingElse ? { ...perFault, numRuns: options.numRuns } : perFault,
    );
    assert.ok(
      tally.wholes > 0,
      `no pair in which the whole breaks "${breaks}"`,
    );
    assert.ok(
      tally.acrossTheSeam > 0,
      `no pair broke "${breaks}" outside the part`,
    );
    if (nothingElse) {
      assert.ok(tally.insideThePart > 0, `no part broke "${breaks}" itself`);
    }
  });
}

test("with a part summarized, a step that cannot say the part's result is gone is still caught", () => {
  const tally: Tally = { wholes: 0, insideThePart: 0, acrossTheSeam: 0 };
  fc.assert(
    fc.property(wellFormedPair, (pair) => {
      const operators = Object.fromEntries(
        Object.entries(pair.rest.operators).map(([id, op]) => [
          id,
          {
            ...op,
            outcomes: Object.fromEntries(
              Object.entries(op.outcomes).filter(
                ([, { effect }]) =>
                  effect.kind !== "invalidates" ||
                  !effect.facts.includes(pair.seam),
              ),
            ),
          },
        ]),
      );
      const silent = { ...pair, rest: { ...pair.rest, operators } };
      reportsWhatTheWholeDoes(silent, kernel, "recoverable", tally);
    }),
    options,
  );
  assert.ok(tally.wholes > 0);
  assert.ok(tally.acrossTheSeam > 0);
});

/* -------------------------------------------------- GitHub user access */

const bounds = { invalidations: 2 };

/** The checks with a goal used and lost need more than the default limit. */
const partBounds = { ...bounds, maxStates: 400_000 };

/** Runs with few faults in the whole ceremony, to compare endings with. */
const bounded = (): CheckResult =>
  check(githubUserAccess as unknown as Ceremony, { ...bounds, faultDepth: 2 });

function holdsWithoutABound(ceremony: Ceremony): void {
  const result = check(ceremony, bounds);
  assert.equal(result.complete, true);
  assert.equal(result.bounds.faultDepth, null);
  assert.deepEqual(result.violations, []);
  // Nothing is out of reach, so nothing was passed over.
  assert.deepEqual(result.operatorsUnused, []);
  assert.deepEqual(result.outcomesUnseen, []);
  assert.deepEqual(missingFrom(result, bounded()), []);
  // With nothing going wrong the summary is worth what the part is.
  assert.equal(
    cooperate(ceremony, []).cost,
    cooperate(githubUserAccess as unknown as Ceremony, []).cost,
  );
}

test("GitHub user access holds under any number of faults, with getting the app summarized", () => {
  holdsWithoutABound(
    define({
      id: "github-user-access",
      title: "Act on GitHub for the person",
      facts: {
        target: githubApp.facts.target,
        app: githubApp.facts.app,
        ...githubUser.facts,
      },
      operators: {
        getApp: summarize(appPart, partBounds),
        ...githubUser.operators,
      },
      goal: ["userToken"],
    }),
  );
});

test("GitHub user access holds under any number of faults, with authorizing the person summarized", () => {
  holdsWithoutABound(
    define({
      id: "github-user-access",
      title: "Act on GitHub for the person",
      facts: { ...githubApp.facts, userToken: githubUser.facts.userToken },
      operators: {
        ...githubApp.operators,
        authorize: summarize(userPart, partBounds),
      },
      goal: ["userToken"],
    }),
  );
});
