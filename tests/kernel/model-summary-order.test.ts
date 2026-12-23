/**
 * What a summary must not lose of the order of the steps inside a part: a part
 * that is run though nothing the controller has recorded asks for it, and one
 * step inside taking effect twice where only one rule of the checker sees it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { z } from "zod";
import {
  absorb,
  blocked,
  CeremonyDefinitionError,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  summarize,
  SummaryError,
  toTla,
  validate,
  type Ceremony,
  type CeremonyDecl,
  type Controller,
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
  type Pair,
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

const broken = (
  ceremony: Ceremony,
  by: Controller | null = controller,
): string[] => {
  const result = check(ceremony, by ? { controller: by } : {});
  assert.equal(result.complete, true);
  return result.violations.map(({ property }) => property).sort();
};

/** The same, and it takes what a step has spent for gone though it may come back. */
const forgets: Controller = {
  decide: controller.decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    return { ...next, absent: next.absent | next.mayReturn, mayReturn: 0 };
  },
};

/** What the whole breaks and what it breaks with the part summarized. */
function compare(
  part: Ceremony,
  makes: readonly string[],
  by: Controller = controller,
): { whole: string[]; summarized: string[] } {
  // The part is sound, and so are both with the kernel's own controller.
  assert.deepEqual(broken(part, by), []);
  assert.deepEqual(broken(whole(part, part.operators, makes), null), []);
  assert.deepEqual(
    broken(whole(part, { part: summarize(part) }, makes), null),
    [],
  );
  const summary = summarize(part, { controller: by });
  return {
    whole: broken(whole(part, part.operators, makes), by),
    summarized: broken(whole(part, { part: summary }, makes), by),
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
  const { whole: all, summarized } = compare(part, ["a-seam"], forgets);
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

/* ------------------------------- a part of which one step has given up */

const twice = (ceremony: Ceremony): string[] =>
  check(ceremony, { controller })
    .violations.filter(({ property }) => property === "no-duplicate-effect")
    .map(({ property }) => property);

/** The part registers and takes a seat, each for next to nothing. */
const registers = (
  first: Partial<OperatorDecl>,
  second: Partial<OperatorDecl> = {},
): Ceremony =>
  partOf(
    {
      "a-reg": found,
      "a-seam": {
        ...found,
        requires: ["a-reg"],
        value: of<string>(z.string()),
      },
    },
    {
      "a-reg": make("a-reg", { cost: 0.001, ...first }),
      "a-seam": make("a-seam", {
        idempotent: false,
        requires: ["a-reg"],
        cost: 0.001,
        ...second,
      }),
    },
  );

const givesOut = {
  made: established("Made."),
  no: blocked("It cannot be done."),
};

const all = ["a-seam", "a-reg"];

/** Both of these make all of the part, and the seam is wanted a second time. */
const spentAndWanted = (
  part: Ceremony,
  operators: Record<string, OperatorDecl>,
): Ceremony =>
  define({
    id: "whole",
    title: "Use the seam, and use it again",
    facts: {
      ...part.facts,
      "b-mid": seen({ ...found, volatile: true }),
      "b-out": seen(),
    },
    operators: {
      ...operators,
      "b-both": make("a-seam", { establishes: all, attempts: 1, cost: 1 }),
      "b-other": make("a-seam", { establishes: all, attempts: 1, cost: 2 }),
      "b-mid": make("b-mid", {
        requires: ["a-seam"],
        consumes: ["a-seam"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["a-seam"], "No seam."),
        },
      }),
      "b-out": make("b-out", {
        requires: ["b-mid"],
        outcomes: {
          made: established("Made."),
          gone: invalidates(["b-mid"], "It is gone."),
        },
      }),
    },
    goal: ["b-out"],
  });

const asksForASeat: Partial<OperatorDecl> = {
  actor: "human",
  interface: {
    title: "Give a seat",
    body: "",
    fields: [{ name: "a-seam", label: "Seat", kind: "text" }],
    actions: [{ id: "go", label: "Go", outcome: "made", emphasis: "primary" }],
  },
};

for (const [how, first, second] of [
  ["loses its replies", { idempotent: true }, {}],
  ["loses its replies and is not idempotent", { idempotent: false }, {}],
  ["says it is blocked", { outcomes: givesOut }, {}],
  ["loses its replies, and a person takes the next", {}, asksForASeat],
] as const) {
  // The first step of the part gives up. One way through the rest loses its
  // reply, the other succeeds, the seam is spent, and the lost write lands. The
  // registration is still believed, so the part goes on with its last step.
  test(`the steps left of a part go on once the rest has made what the first one could not: it ${how}`, () => {
    const part = registers(first, second);
    assert.deepEqual(broken(part), []);
    assert.deepEqual(broken(spentAndWanted(part, part.operators), null), []);
    assert.deepEqual(
      broken(spentAndWanted(part, { part: summarize(part) }), null),
      [],
    );
    assert.deepEqual(twice(spentAndWanted(part, part.operators)), [
      "no-duplicate-effect",
    ]);
    const summary = summarize(part, { controller });
    assert.deepEqual(twice(spentAndWanted(part, { part: summary })), [
      "no-duplicate-effect",
    ]);
  });
}

/* -------------------------------------------- a summary inside a summary */

/** The same part once more, with its summary as the only step. */
const nested = (part: Ceremony, by: { controller?: Controller }): Ceremony =>
  partOf(part.facts, { inner: summarize(part, by) });

test("a part whose step is a summary keeps the order of the steps inside it", () => {
  const part = partOf({ "a-first": seen(), "a-seam": found }, twoSteps);
  const around = (by: { controller?: Controller }): Ceremony =>
    whole(part, { part: summarize(nested(part, by), by) }, ["a-seam"]);
  assert.deepEqual(broken(around({}), null), []);
  assert.deepEqual(broken(whole(part, part.operators, ["a-seam"])), [
    "terminates",
  ]);
  assert.deepEqual(broken(around({ controller })), ["terminates"]);
});

test("a part whose step is a summary keeps that a step inside spends what another made", () => {
  const part = partOf(
    { "a-ticket": found, "a-seam": found },
    {
      "a-ticket": make("a-ticket", { cost: 1000 }),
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
  const once = summarize(part);
  assert.deepEqual(once.order, { spends: true });
  assert.deepEqual(summarize(nested(part, {})).order, once.order);
});

for (const [how, first] of [
  ["loses its replies", { idempotent: true }],
  ["loses its replies and is not idempotent", { idempotent: false }],
  ["says it is blocked", { outcomes: givesOut }],
] as const) {
  test(`the steps left of a part inside a summary go on after the first one gave up: it ${how}`, () => {
    const part = registers(first);
    const around = (by: { controller?: Controller }): Ceremony =>
      spentAndWanted(part, { part: summarize(nested(part, by), by) });
    assert.deepEqual(broken(around({}), null), []);
    const whole = broken(spentAndWanted(part, part.operators));
    assert.ok(whole.includes("no-duplicate-effect"));
    const reported = broken(around({ controller }));
    for (const property of whole) assert.ok(reported.includes(property));
  });
}

const refusedFor = (rule: string, declare: () => unknown): void => {
  assert.throws(declare, (error: unknown) => {
    assert.ok(error instanceof CeremonyDefinitionError);
    assert.deepEqual(
      error.issues
        .filter(({ severity }) => severity === "error")
        .map((issue) => issue.rule),
      [rule],
    );
    return true;
  });
};

for (const [what, makes, requires] of [
  ["what its goal rests on", "a-reg", []],
  ["its goal alone", "a-seam", ["a-reg"]],
] as const) {
  test(`a summary is refused where the rest makes only some of what it stands for: ${what}`, () => {
    // The whole may then take turns with the steps of the part, which one step
    // cannot. Here it does so and makes the seam on top of itself.
    const part = registers({});
    const helped = (operators: Record<string, OperatorDecl>): Ceremony =>
      whole(
        part,
        {
          ...operators,
          "b-some": make(makes, { requires, attempts: 1, cost: 3 }),
        },
        all,
      );
    assert.deepEqual(broken(helped(part.operators), null), []);
    if (makes === "a-reg") {
      assert.deepEqual(twice(helped(part.operators)), ["no-duplicate-effect"]);
    }
    refusedFor("summary-shared", () => helped({ part: summarize(part) }));
  });
}

test("a summary of one step may share what it makes, and does not go on once it has given up", () => {
  const both = { establishes: all, idempotent: false, cost: 0.001 };
  const part = partOf(
    { "a-reg": found, "a-seam": { ...found, requires: ["a-reg"] } },
    { "a-both": make("a-seam", both) },
  );
  for (const faulty of [null, controller]) {
    const by = faulty ? { controller: faulty } : {};
    const around = (operators: Record<string, OperatorDecl>): Ceremony =>
      whole(
        part,
        { ...operators, "b-reg": make("a-reg", { attempts: 1, cost: 3 }) },
        all,
      );
    assert.deepEqual(
      broken(around({ part: summarize(part, by) }), faulty),
      broken(around(part.operators), faulty),
    );
  }
});

/** Takes for absent what any tried step of the rest makes, settled or not. */
const doubtsWhatWasTried: Controller = {
  absorb,
  decide: (compiled, mind) => {
    const doubted = compiled.operators
      .filter(({ id, index }) => id.startsWith("b-") && mind.attempts[index])
      .reduce((out, op) => out | op.establishes, 0);
    return decide(compiled, {
      ...mind,
      absent: mind.absent | (doubted & ~mind.held),
    });
  },
};

/** In half of the pairs, what makes the seam in the rest is there twice. */
const pairs = fc
  .tuple(wellFormedPair, fc.boolean())
  .map(([pair, twoWays]): Pair => {
    const way = Object.entries(pair.rest.operators).find(([, op]) =>
      op.establishes.includes(pair.seam),
    );
    if (!twoWays || way === undefined) return pair;
    const [id, op] = way;
    const again = { ...op, cost: op.cost + 1, attempts: 1 };
    const operators = { ...pair.rest.operators, [`${id}-again`]: again };
    return { ...pair, rest: { ...pair.rest, operators } };
  })
  .filter((pair) => {
    const { issues } = validate(wholeOf(pair));
    return !issues.some(({ severity }) => severity === "error");
  });

for (const [when, faulty] of [
  ["a lost reply is not looked into", controller],
  ["nothing a step of the rest has tried is looked into", doubtsWhatWasTried],
] as const) {
  test(`random pairs break with a part summarized all that the whole breaks when ${when}`, () => {
    const bounds = { controller: faulty, maxStates: 20_000 };
    const broke = new Map<string, number>();
    fc.assert(
      fc.property(pairs, fc.boolean(), (pair, again) => {
        const all = check(unchecked(wholeOf(pair)), bounds).violations;
        if (all.length === 0) return;
        let summary: OperatorDecl;
        try {
          summary = summarize(define(pair.part), bounds);
          if (again) {
            const operators = { inner: summary };
            summary = summarize(define({ ...pair.part, operators }), bounds);
          }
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
}

test("a random part that gave up and goes on breaks nothing under the kernel's own controller", () => {
  const bounds = { maxStates: 20_000 };
  const label = /a part that gave up goes on/;
  let wentOn = 0;
  fc.assert(
    fc.property(pairs, (pair) => {
      const part = define(pair.part);
      fc.pre(check(part, bounds).complete);
      let summary: OperatorDecl;
      try {
        summary = summarize(part, bounds);
      } catch (error) {
        if (!(error instanceof SummaryError)) throw error;
        fc.pre(!error.result.complete);
        return;
      }
      const result = check(define(wholeWith(pair, summary)), bounds);
      assert.deepEqual(result.violations, []);
      if (result.endings.some(({ trace }) => trace.some((l) => label.test(l))))
        wentOn += 1;
    }),
    { ...options, includeErrorInReport: true },
  );
  assert.ok(wentOn > 0, "no ending was reached by a part that went on");
});
