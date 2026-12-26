/**
 * How the rest of a ceremony may use the goal of a part, as far as `summarize`
 * looks at it: which facts a step after the part may find gone, and which it
 * may spend.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  absorb,
  check,
  decide,
  DEFECT,
  defineCeremony,
  established,
  fact,
  invalidates,
  operator,
  summarize,
  SummaryError,
  type Ceremony,
  type CeremonyDecl,
  type CheckOptions,
  type CheckResult,
  type Compiled,
  type Controller,
  type FactDecl,
  type Mind,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import { unchecked } from "./support.js";

const define = (decl: CeremonyDecl): Ceremony =>
  defineCeremony(decl as never) as unknown as Ceremony;

const make = (
  name: string,
  more: Partial<OperatorDecl> = {},
): OperatorDecl => ({
  ...(operator({
    description: `Make ${name}.`,
    establishes: [name],
    actor: "machine",
    idempotent: true,
    outcomes: { made: established("Made.") },
  }) as unknown as OperatorDecl),
  ...more,
});

const seen = (more: Partial<FactDecl> = {}): FactDecl => ({
  ...(fact({ description: "A fact.", observable: true }) as FactDecl),
  ...more,
});
const expires = seen({ volatile: true });

const partOf = (
  facts: Record<string, FactDecl>,
  operators: Record<string, OperatorDecl>,
  goal: readonly string[],
): Ceremony => define({ id: "part", title: "A part", facts, operators, goal });

/** The check in which the part breaks something, or null if it has a summary. */
const found = (part: Ceremony, options: CheckOptions): CheckResult | null => {
  // Alone it breaks nothing: what is found comes from the step after it.
  assert.deepEqual(check(part, options).violations, []);
  try {
    summarize(part, options);
    return null;
  } catch (error) {
    assert.ok(error instanceof SummaryError);
    assert.notDeepEqual(error.result.violations, []);
    return error.result;
  }
};

const stepsOfThePart = (compiled: Compiled): number =>
  compiled.operators
    .filter(({ id }) => id.startsWith("a-"))
    .reduce((out, { index }) => out | (1 << index), 0);

/** Gives up on the part once a report of these facts, and no other, is made. */
const givesUpAt = (...reported: string[]): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act" || observation.outcome === DEFECT) {
      return next;
    }
    const op = compiled.operators[observation.op];
    const outcome = op?.outcomes[observation.outcome];
    const facts = reported.reduce(
      (out, name) => out | (1 << (compiled.factIndex.get(name) as number)),
      0,
    );
    return outcome?.kind === "invalidates" && outcome.facts === facts
      ? { ...next, blocked: next.blocked | stepsOfThePart(compiled) }
      : next;
  },
});

/** Runs the first step of the part once more after a later step lost a reply. */
const lostAfter = (compiled: Compiled, mind: Mind): boolean =>
  (mind.unsettled & ~stepsOfThePart(compiled)) !== 0;
const runsAgain: Controller = {
  decide: (compiled, mind) => {
    const again = compiled.operators.findIndex(({ id }) => id.startsWith("a-"));
    return lostAfter(compiled, mind) &&
      again >= 0 &&
      mind.terminal === null &&
      mind.attempts[again] === 0
      ? { kind: "act", op: again, attempt: 1 }
      : decide(compiled, mind);
  },
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "act" || !lostAfter(compiled, mind)) return next;
    // Counted here, so the step is repeated once and not for ever.
    const attempts = next.attempts.with(
      observation.op,
      (mind.attempts[observation.op] as number) + 1,
    );
    return { ...next, attempts };
  },
};

test("a step after the part can say of each fact under the goal that can go that it is gone", () => {
  const part = partOf(
    { rock: seen(), floor: expires, top: seen({ requires: ["floor"] }) },
    {
      "a-rock": make("rock", { idempotent: false }),
      "a-floor": make("floor", { requires: ["rock"] }),
      "a-top": make("top", {
        requires: ["floor"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["floor"], "No floor."),
        },
      }),
    },
    ["rock", "top"],
  );
  // Nothing is removed here, so none of the reports is ever made. The rock never
  // goes, and as a step of the part reads it the rest may not spend it.
  const result = found(part, { controller: runsAgain, invalidations: 0 });
  assert.deepEqual(
    result?.outcomesUnseen.filter((outcome) => outcome.startsWith("use:goal")),
    ["use:goal.gone:floor", "use:goal.gone:top"],
  );
});

test("a fact of the goal that a step of the part reads is not one the rest may spend", () => {
  const read = { ticket: seen(), seat: seen() };
  const steps = {
    "a-ticket": make("ticket"),
    "a-seat": make("seat", { requires: ["ticket"] }),
  };
  const part = partOf(read, steps, ["ticket", "seat"]);
  // Nothing expires and the vault drops nothing: a fact goes only when spent.
  const spent = (name: string): CheckResult | null =>
    found(part, { controller: givesUpAt(name), invalidations: 0 });
  assert.notEqual(spent("seat"), null);
  assert.equal(spent("ticket"), null);
  // Lint would not let the rest spend it either.
  const spends = make("out", {
    requires: ["ticket"],
    consumes: ["ticket"],
    outcomes: {
      made: established("Made."),
      gone: invalidates(["ticket"], "No ticket."),
    },
  });
  assert.throws(
    () =>
      define({
        id: "whole",
        title: "Spend the ticket",
        facts: { ...read, out: seen() },
        operators: { ...steps, spends },
        goal: ["out"],
      }),
    /single-use/,
  );
});

test("a step that cannot tell which fact is gone names only those that can go", () => {
  // No probe can check what rests on the rock, so no step may be vague about
  // the rock. It never goes, and the step need not name it.
  const part = partOf(
    {
      rock: seen(),
      one: expires,
      two: expires,
      hidden: fact({
        description: "Rests on the rock.",
        requires: ["rock"],
      }) as FactDecl,
    },
    { "a-rock": make("rock"), "a-one": make("one"), "a-two": make("two") },
    ["rock", "one", "two"],
  );
  const result = found(part, { controller: givesUpAt("one", "two") });
  assert.deepEqual(
    result?.violations.map(({ property }) => property),
    ["recoverable"],
  );
  /** Learns from a report that names several facts, and does not count it. */
  const forgetsToCount: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      if (observation.kind !== "act" || stepsOfThePart(compiled) === 0) {
        return next;
      }
      const facts =
        compiled.operators[observation.op]?.outcomes[observation.outcome]
          ?.facts ?? 0;
      return (facts & (facts - 1)) === 0
        ? next
        : { ...next, staleReports: mind.staleReports };
    },
  };
  const loops = found(part, { controller: forgetsToCount });
  assert.equal(loops?.violations[0]?.trace.at(-1), "use:goal: gone:one+two");
});

test("a goal is spent by a step that succeeds, unless something rests on it", () => {
  const seats = (more: Record<string, FactDecl> = {}): Ceremony =>
    partOf({ seat: seen(), ...more }, { "a-seat": make("seat") }, ["seat"]);
  /** Makes what a step has spent again, once, though all that is wanted holds. */
  const makesAgain: Controller = {
    absorb,
    decide: (compiled, mind) => {
      const command = decide(compiled, mind);
      const seat = 1 << (compiled.factIndex.get("seat") as number);
      const again = compiled.operatorIndex.get("a-seat");
      return command.kind === "succeed" &&
        (mind.absent & seat) !== 0 &&
        again !== undefined
        ? { kind: "act", op: again, attempt: 1 }
        : command;
    },
  };
  const options = { controller: makesAgain, invalidations: 0 };
  const result = found(seats(), options);
  assert.deepEqual(result?.violations[0]?.trace, [
    "start with {seat}",
    "probe seat: held",
    "use:goal: used",
    "a-seat: made",
  ]);
  const card = seen({ requires: ["seat"] });
  assert.equal(found(seats({ card }), options), null);
});

test("a step after the part has a second attempt only where the first can have spent the goal", () => {
  const because = (read: boolean): string | undefined => {
    const part = partOf(
      { floor: expires, seat: seen() },
      {
        "a-floor": make("floor"),
        "a-seat": make(
          "seat",
          read
            ? {
                requires: ["floor"],
                outcomes: {
                  made: established("Made."),
                  gone: invalidates(["floor"], "No floor."),
                },
              }
            : {},
        ),
      },
      ["floor"],
    );
    const result = found(part, { controller: givesUpAt("floor") });
    const failures = result?.endings.map(({ failure }) => failure) ?? [];
    for (const failure of failures) {
      if (failure?.kind !== "unreachable") continue;
      const last = failure.blocked.find(
        ({ operator: id }) => id === "use:goal",
      );
      if (last !== undefined) return last.because;
    }
    return undefined;
  };
  assert.equal(because(true), "gave up after 1 attempts");
  assert.equal(because(false), "gave up after 2 attempts");
});

test("a controller is given the step after the part as it would be given a declared one", () => {
  const part = partOf({ seat: expires }, { "a-seat": make("seat") }, ["seat"]);
  const used = "used:goal";
  const declared = unchecked({
    id: "whole",
    title: "Spend the seat",
    facts: { ...part.facts, [used]: fact({ description: "Used." }) },
    operators: {
      ...part.operators,
      "use:goal": make(used, {
        requires: ["seat"],
        consumes: ["seat"],
        attempts: 2,
        outcomes: {
          used: established("Used."),
          "gone:seat": invalidates(["seat"], "It is gone."),
        },
      }),
    },
    goal: [used],
  }).compiled;
  const given: Compiled[] = [];
  const records: Controller = {
    absorb,
    decide: (compiled, mind) => {
      if (
        stepsOfThePart(compiled) !== 0 &&
        compiled.factIndex.has(used) &&
        !given.includes(compiled)
      ) {
        given.push(compiled);
      }
      return decide(compiled, mind);
    },
  };
  assert.equal(found(part, { controller: records }), null);
  assert.equal(given.length, 1);
  // A check gives every probe and step fewer attempts than are declared.
  const [seat, use] = declared.operators;
  assert.deepEqual(given[0], {
    ...declared,
    probeAttempts: 2,
    operators: [{ ...seat, attempts: 2 }, use],
  });
});

test("a step after the part reads the goal, and the vault may have dropped it", () => {
  const seat = seen({ volatile: true, discoverable: true });
  const part = partOf({ seat }, { "a-seat": make("seat") }, ["seat"]);
  /** Forgets a fact whose value it has found again, unless it is the goal. */
  const forgets: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      if (observation.kind !== "probe" || stepsOfThePart(compiled) === 0) {
        return next;
      }
      const again = mind.held & (1 << observation.fact) & ~compiled.goal;
      return { ...next, held: next.held & ~again };
    },
  };
  const result = found(part, { controller: forgets });
  assert.deepEqual(result?.violations[0]?.trace, [
    "start with {seat}",
    "probe seat: held",
    "the vault drops seat",
    "probe seat: held",
  ]);
});

test("a step after the part may be run twice, and leaves nothing behind", () => {
  // A card rests on the seat, so the rest may use the seat and not spend it.
  const part = partOf(
    { seat: expires, card: seen({ requires: ["seat"] }) },
    { "a-seat": make("seat") },
    ["seat"],
  );
  /** Uses the goal once more when it is done, and never says what may be left. */
  const usesTwice: Controller = {
    decide: (compiled, mind) => {
      const command = decide(compiled, mind);
      const user = compiled.operators.find(
        ({ establishes }) => (establishes & compiled.goal) !== 0,
      );
      return command.kind === "succeed" &&
        stepsOfThePart(compiled) !== 0 &&
        user !== undefined &&
        (mind.held & user.requires) === user.requires &&
        mind.attempts[user.index] === 0
        ? { kind: "act", op: user.index, attempt: 1 }
        : command;
    },
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      if (stepsOfThePart(compiled) === 0) return next;
      const twice =
        observation.kind === "act" && (mind.held & compiled.goal) !== 0;
      return {
        ...next,
        residue: next.residue & stepsOfThePart(compiled),
        // Counted here, so the step is repeated once and not for ever.
        attempts: twice ? next.attempts.with(observation.op, 1) : next.attempts,
      };
    },
  };
  assert.equal(found(part, { controller: usesTwice, invalidations: 0 }), null);
});

test("a controller finds all that a check adds to the part by its name", () => {
  const part = partOf(
    { input: expires, seat: expires },
    {
      "a-seat": make("seat", {
        requires: ["input"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["input"], "It expired."),
        },
      }),
    },
    ["seat"],
  );
  let most = 0;
  const looksUp: Controller = {
    absorb,
    decide: (compiled, mind) => {
      const { factNames, factIndex, operators, operatorIndex } = compiled;
      assert.deepEqual([...factIndex.keys()], factNames);
      factNames.forEach((name, at) => assert.equal(factIndex.get(name), at));
      assert.equal(operatorIndex.size, operators.length);
      for (const { id, index, outcomes, outcomeIndex } of operators) {
        assert.equal(operators[operatorIndex.get(id) as number]?.id, id);
        assert.equal(operators[index]?.id, id);
        assert.equal(outcomeIndex.size, outcomes.length);
        outcomes.forEach(({ tag }, at) =>
          assert.equal(outcomeIndex.get(tag), at),
        );
      }
      most = Math.max(most, operators.length);
      return decide(compiled, mind);
    },
  };
  assert.equal(found(part, { controller: looksUp }), null);
  // The step of the part, one that makes its input and one that uses its goal.
  assert.equal(most, 3);
});

test("a part whose goal can neither go nor be spent is not run again after it", () => {
  const part = partOf(
    { rock: seen(), seat: expires },
    {
      "a-rock": make("rock", { idempotent: false }),
      "a-seat": make("seat", { requires: ["rock"] }),
    },
    ["rock"],
  );
  assert.equal(found(part, { controller: runsAgain }), null);
});

test("a step after the part that is given up on is no fault of the part", () => {
  const part = partOf({ seat: expires }, { "a-seat": make("seat") }, ["seat"]);
  const givesUpOnTheRest: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      return observation.kind === "act" &&
        next.staleReports !== mind.staleReports
        ? { ...next, blocked: next.blocked | (1 << observation.op) }
        : next;
    },
  };
  assert.equal(found(part, { controller: givesUpOnTheRest }), null);
});

test("the step that makes an input leaves nothing behind", () => {
  const part = partOf(
    { input: seen(), out: seen() },
    { "a-use": make("out", { requires: ["input"] }) },
    ["out"],
  );
  const reportsOnlyThePart: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      return { ...next, residue: next.residue & stepsOfThePart(compiled) };
    },
  };
  assert.equal(found(part, { controller: reportsOnlyThePart }), null);
});

test("the step that makes an input reads no value of the part", () => {
  const part = partOf(
    {
      memo: fact({ description: "No probe can find it." }) as FactDecl,
      input: expires,
      out: seen(),
    },
    {
      "a-use": make("out", {
        requires: ["memo", "input"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["input"], "It expired."),
        },
      }),
    },
    ["out"],
  );
  /** Does not count that the memo is lost, once making the input failed. */
  const forgetsToCount: Controller = {
    decide,
    absorb: (compiled, mind, observation) => {
      const next = absorb(compiled, mind, observation);
      const input = 1 << (compiled.factIndex.get("input") as number);
      const failed = compiled.operators.some(
        ({ establishes, index }) =>
          establishes === input && mind.attempts[index] !== 0,
      );
      return observation.kind === "lost" && failed ? { ...mind } : next;
    },
  };
  const result = found(part, { controller: forgetsToCount });
  // A value shows as lost only where it is read, which is what `a-use` does.
  assert.deepEqual(result?.violations[0]?.trace.slice(-3), [
    "given:input: given",
    "the vault drops memo",
    "the value of memo is reported lost",
  ]);
});

/*
 * Mutants of summarize.ts no test can kill, because the mutated program behaves
 * the same. All are in the declarations of the two steps that stand for the
 * rest. A controller is given the compiled form, a refusal names steps and
 * outcomes from it, and neither declaration is handed out.
 *
 * In `supplied`, which makes the inputs of the part:
 * - `description` and the description of its outcome: `validate` does not read
 *   them and the compiled form has no place for them.
 * - `consumes: []` with an unknown fact: that adds an issue, which `supplied`
 *   leaves unread, and nothing to what the compiled step consumes.
 * - `actor: "machine"` emptied: every reader asks only whether it is "human".
 *
 * In `followed`, which uses the goal, the compiled form is written out beside
 * the declaration. `check` reads two things of a declared step: `requires`, and
 * `interface` where the compiled step is a person's.
 * - `description`, `actor: "machine"` and `idempotent: true`: not read.
 * - `establishes: [name]` emptied: not read.
 * - `outcomes` emptied, and each mutant of the names and descriptions in it:
 *   not read.
 */
