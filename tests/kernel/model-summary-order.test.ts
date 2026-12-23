/**
 * What a summary must not lose of the order of the steps inside a part: a part
 * that is run though nothing the controller has recorded asks for it, and one
 * step inside taking effect twice where only one rule of the checker sees it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  check,
  defineCeremony,
  established,
  fact,
  invalidates,
  operator,
  summarize,
  SummaryError,
  toTla,
  type Ceremony,
  type CeremonyDecl,
  type FactDecl,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import {
  doubtsWhatMayHaveLanded,
  options,
  unchecked,
  wellFormedPair,
  wholeOf,
  wholeWith,
} from "./support.js";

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
const found = seen({ discoverable: true });

/** Takes what a lost reply of the rest may have made for absent, and asks no probe. */
const controller = doubtsWhatMayHaveLanded((id) => id.startsWith("b-"));

const partOf = (
  facts: Record<string, FactDecl>,
  operators: Record<string, OperatorDecl>,
): Ceremony =>
  define({
    id: "part",
    title: "Make the seam",
    facts,
    operators,
    goal: ["a-seam"],
  });

/** The rest can make the seam, and all it rests on, cheaply and once. */
const whole = (
  part: Ceremony,
  operators: Record<string, OperatorDecl>,
  makes: readonly string[],
): Ceremony =>
  define({
    id: "whole",
    title: "Use the seam",
    facts: { ...part.facts, "b-out": seen() },
    operators: {
      ...operators,
      "b-both": make("a-seam", { establishes: makes, attempts: 1, cost: 1 }),
      "b-use": make("b-out", { requires: ["a-seam"] }),
    },
    goal: ["b-out"],
  });

const broken = (ceremony: Ceremony, faulty = true): string[] => {
  const result = check(ceremony, faulty ? { controller } : {});
  assert.equal(result.complete, true);
  return result.violations.map(({ property }) => property).sort();
};

/** What the whole breaks and what it breaks with the part summarized. */
function compare(
  part: Ceremony,
  makes: readonly string[],
): { whole: string[]; summarized: string[] } {
  // The part is sound, and so are both with the kernel's own controller.
  assert.deepEqual(broken(part), []);
  assert.deepEqual(broken(whole(part, part.operators, makes), false), []);
  assert.deepEqual(
    broken(whole(part, { part: summarize(part) }, makes), false),
    [],
  );
  const summary = summarize(part, { controller });
  return {
    whole: broken(whole(part, part.operators, makes)),
    summarized: broken(whole(part, { part: summary }, makes)),
  };
}

const twoSteps = {
  "a-first": make("a-first", { cost: 1000 }),
  "a-seam": make("a-seam", { requires: ["a-first"], cost: 1000 }),
};

test("a step inside a part that does not lower the ranking measure is reported", () => {
  const part = partOf({ "a-first": seen(), "a-seam": found }, twoSteps);
  assert.deepEqual(compare(part, ["a-seam"]), {
    whole: ["terminates"],
    summarized: ["terminates"],
  });
});

test("a part of one step is not reported for running against the plan", () => {
  const part = partOf(
    { "a-seam": found },
    { "a-seam": make("a-seam", { cost: 1000 }) },
  );
  assert.deepEqual(compare(part, ["a-seam"]), { whole: [], summarized: [] });
});

test("a lost write inside a part that brings back what the part spent is reported", () => {
  // The run starts with a ticket. The step that makes both loses its reply, the
  // ticket is traded for the seam, and only then does the lost write land.
  const part = partOf(
    { "a-ticket": found, "a-seam": found },
    {
      "a-both": make("a-seam", {
        establishes: ["a-ticket", "a-seam"],
        cost: 1000,
        attempts: 1,
      }),
      "a-trade": make("a-seam", {
        requires: ["a-ticket"],
        consumes: ["a-ticket"],
        cost: 1500,
        outcomes: {
          made: established("Made."),
          gone: invalidates(["a-ticket"], "No ticket."),
        },
      }),
    },
  );
  const { whole: all, summarized } = compare(part, ["a-seam"]);
  assert.ok(all.includes("belief-sound"));
  for (const property of all) assert.ok(summarized.includes(property));
});

test("a step inside a part that is run on its own standing effect is reported though it has one attempt", () => {
  // Nothing else in the part makes the registration, so only that it stands
  // when the part runs shows this.
  const once = { idempotent: false, attempts: 1, cost: 1000 };
  const part = partOf(
    { "a-reg": found, "a-seam": seen({ requires: ["a-reg"] }) },
    {
      "a-reg": make("a-reg", once),
      "a-seam": make("a-seam", { ...once, requires: ["a-reg"] }),
    },
  );
  const { whole: all, summarized } = compare(part, ["a-seam", "a-reg"]);
  assert.ok(all.includes("no-duplicate-effect"));
  assert.ok(summarized.includes("no-duplicate-effect"));
});

test("a step run twice inside one run of a part is reported though its effect never stands outside", () => {
  // A lost reply of the summary takes the base away, and the seam with it.
  const part = partOf(
    { "a-base": seen(), "a-seam": seen({ ...found, requires: ["a-base"] }) },
    {
      "a-base": make("a-base", { cost: 1000 }),
      "a-seam": make("a-seam", {
        idempotent: false,
        requires: ["a-base"],
        cost: 1000,
      }),
    },
  );
  const { whole: all, summarized } = compare(part, ["a-seam", "a-base"]);
  assert.ok(all.includes("no-duplicate-effect"));
  assert.ok(summarized.includes("no-duplicate-effect"));
});

test("a summary whose steps have an order is refused by the second checker", () => {
  const part = partOf({ "a-first": seen(), "a-seam": found }, twoSteps);
  const summary = summarize(part);
  assert.equal(summary.inside, undefined);
  const alone = define({ ...part, operators: { part: summary } });
  assert.throws(() => toTla(alone), /stands for a part/);
});

test("random pairs break with a part summarized all that the whole breaks when a lost reply is not looked into", () => {
  const bounds = { controller, maxStates: 20_000 };
  const broke = new Map<string, number>();
  fc.assert(
    fc.property(wellFormedPair, (pair) => {
      const all = check(unchecked(wholeOf(pair)), bounds).violations;
      if (all.length === 0) return;
      let summary: OperatorDecl;
      try {
        summary = summarize(define(pair.part), bounds);
      } catch (error) {
        // Refused for a violation is reported; for its size it says nothing.
        if (!(error instanceof SummaryError)) throw error;
        fc.pre(error.result.violations.length > 0);
        return;
      }
      const small = check(unchecked(wholeWith(pair, summary)), bounds);
      const reported = small.violations.map(({ property }) => property);
      const lost = all.filter(({ property }) => !reported.includes(property));
      fc.pre(small.complete || lost.length === 0);
      assert.deepEqual(lost, []);
      for (const { property } of all) {
        broke.set(property, (broke.get(property) ?? 0) + 1);
      }
    }),
    { ...options, includeErrorInReport: true },
  );
  for (const property of ["no-duplicate-effect", "terminates"]) {
    assert.ok(broke.has(property), `no whole broke "${property}"`);
  }
});
