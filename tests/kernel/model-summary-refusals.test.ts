/**
 * What a part without a summary is told: which check shows why, what it found,
 * and which steps stood in for the rest of the ceremony in that check.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  absorb,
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
  type CheckOptions,
  type Controller,
  type FactDecl,
  type OperatorDecl,
} from "../../src/kernel/index.js";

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

const needs = (...names: string[]): Partial<OperatorDecl> => ({
  requires: names,
  outcomes: {
    made: established("Made."),
    ...Object.fromEntries(
      names.map((name) => [`no-${name}`, invalidates([name], "It is gone.")]),
    ),
  },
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

const refusal = (part: Ceremony, options: CheckOptions = {}): SummaryError => {
  try {
    summarize(part, options);
  } catch (error) {
    assert.ok(error instanceof SummaryError);
    assert.equal(error.name, "SummaryError");
    assert.equal(error.ceremonyId, "part");
    return error;
  }
  return assert.fail("the part has a summary");
};

const says = (error: SummaryError, message: string): void =>
  assert.equal(error.message, `Ceremony "part" has no summary: ${message}`);

/** Gives up on this step whenever a step reports that something is gone. */
const givesUp = (id: string): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    const op = compiled.operatorIndex.get(id);
    return op === undefined ||
      observation.kind !== "act" ||
      next.staleReports === mind.staleReports
      ? next
      : { ...next, blocked: next.blocked | (1 << op) };
  },
});

/** Ends every run at once, for parts that take too long to explore. */
const stops: Controller = {
  absorb,
  decide: () => ({
    kind: "fail",
    failure: { kind: "unreachable", missing: ["out"], blocked: [] },
  }),
};

const uses = partOf(
  { input: expires, out: seen() },
  { use: make("out", needs("input")) },
  ["out"],
);
const makes = partOf({ seat: expires }, { get: make("seat") }, ["seat"]);

test("a part that breaks properties on its own is told which", () => {
  const hasty: Controller = {
    absorb,
    decide: (compiled, mind) => {
      if (mind.terminal !== null) return decide(compiled, mind);
      return (mind.held & compiled.goal) === 0 &&
        mind.attempts[0] === 0 &&
        mind.staleReports === 0
        ? { kind: "act", op: 0, attempt: 1 }
        : { kind: "succeed" };
    },
  };
  const error = refusal(uses, { controller: hasty });
  const broken = error.result.violations.map(({ property }) => property);
  assert.ok(broken.length > 1);
  says(error, `checked on its own it breaks ${broken.join(", ")}`);
});

test("a part that goes wrong once its input is made again is told so, and what made it", () => {
  const error = refusal(uses, { controller: givesUp("use") });
  says(error, "checked with its inputs made again it breaks recoverable");
  assert.deepEqual(error.result.operatorsUsed, ["use", "given:input"]);
  assert.ok(error.result.complete);
});

test("a step that makes an input does not take the name of a step of the part", () => {
  const { operators } = uses;
  const part = partOf(
    uses.facts,
    { "given:input": operators.use as OperatorDecl },
    ["out"],
  );
  const { result } = refusal(part, { controller: givesUp("given:input") });
  assert.deepEqual(result.operatorsUsed, ["given:input", "given:input'"]);
});

test("a part that goes wrong once its goal is gone is told so, and what found it gone", () => {
  const error = refusal(makes, { controller: givesUp("get") });
  says(error, "checked with its goal used and lost it breaks recoverable");
  assert.deepEqual(error.result.operatorsUsed, ["get", "use:goal"]);
  assert.deepEqual(error.result.outcomesUnseen, []);
  // A limit on the states takes nothing else from the options.
  const limited = { controller: givesUp("get"), maxStates: 10_000 };
  assert.equal(refusal(makes, limited).message, error.message);
});

test("what uses the goal does not take a name of the part", () => {
  const part = partOf(
    { "used:goal": seen(), seat: expires },
    { get: make("seat"), "use:goal": make("used:goal") },
    ["seat"],
  );
  const { result } = refusal(part, { controller: givesUp("get") });
  assert.deepEqual(result.operatorsUsed, ["get", "use:goal'"]);
  assert.deepEqual(result.operatorsUnused, ["use:goal"]);
  // The step after the part makes a fact of its own, and only that is missing.
  const endings = result.endings.map(({ key }) => key);
  assert.ok(endings.includes("unreachable:used:goal'"), `${endings}`);
});

test("a part that was not explored to the end is told after how many states", () => {
  const error = refusal(makes, { maxStates: 3 });
  assert.equal(error.result.complete, false);
  assert.deepEqual(error.result.violations, []);
  says(
    error,
    `its check on its own stopped after ${error.result.states} states`,
  );
});

test("a part whose goal is out of reach is told from which facts", () => {
  // Only the goal can make the ticket, so nothing outside is missing.
  const part = (more: Record<string, FactDecl>, also: string[]): Ceremony =>
    partOf(
      { ...more, ticket: seen(), seat: seen() },
      {
        seat: make("seat", { requires: [...also, "ticket"] }),
        ticket: make("ticket", { requires: ["seat"] }),
      },
      ["seat"],
    );
  const facts = "the facts it needs and cannot make";
  says(refusal(part({}, [])), `its goal is out of reach from {}, ${facts}`);
  const both = partOf(
    { a: seen(), b: seen(), ticket: seen(), seat: seen() },
    {
      seat: make("seat", { requires: ["ticket"] }),
      ticket: make("ticket", { requires: ["seat", "a", "b"] }),
    },
    ["seat"],
  );
  says(refusal(both), `its goal is out of reach from {a, b}, ${facts}`);
});

test("a part that makes none of its goal is told so", () => {
  says(
    refusal(partOf({ seat: seen() }, {}, ["seat"])),
    "it makes none of its goal itself",
  );
});

test("a part with no room for a step that makes its input is told so", () => {
  const ways = Object.fromEntries(
    Array.from({ length: MAX_OPERATORS }, (_, index) => [
      `use${index}`,
      make("out", needs("input")),
    ]),
  );
  says(
    refusal(partOf(uses.facts, ways, ["out"]), { controller: stops }),
    `with an operator for each of its inputs it has more than ${MAX_OPERATORS} operators`,
  );
});

/*
 * Mutants of `summarize` no test can kill, because the mutated program behaves
 * the same:
 *
 * - `requires !== 0` replaced by true: with no input to make, `supplied` adds no
 *   step, and the same ceremony passes the check it has just passed once more.
 * - `found.violations.length === 0` replaced by false, or the empty list it leads
 *   to filled: what breaks around the summary is only used to leave something
 *   out of `found.violations`, which is empty there.
 *
 * One is not the same and still not killed. With `options.maxStates ===
 * undefined` replaced by false the checks after the goal have no limit where
 * they should have the default one, which shows only past a million states.
 */
