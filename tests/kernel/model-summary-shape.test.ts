/**
 * What a summary says of its part: what it needs and makes, what it costs, how
 * it can end, and what the checker is told of the steps inside it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  blocked,
  check,
  DEFAULT_ATTEMPTS,
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  summarize,
  SummaryError,
  terminal,
  type Ceremony,
  type CeremonyDecl,
  type FactDecl,
  type InnerEffect,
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
/** A probe finds the value too, so a lost reply does not lose it. */
const found = seen({ discoverable: true });
const expires = seen({ volatile: true });

const partOf = (
  facts: Record<string, FactDecl>,
  operators: Record<string, OperatorDecl>,
  goal: readonly string[] = ["seat"],
): Ceremony =>
  define({ id: "part", title: "Take a seat", facts, operators, goal });

/* ------------------------------------------------- the whole operator */

test("a summary says all that the ceremony around the part has to know", () => {
  const part = partOf(
    { ticket: seen({ volatile: true }), hall: seen(), seat: seen() },
    {
      trade: make("seat", {
        idempotent: false,
        attempts: 1,
        cost: 7,
        requires: ["ticket", "hall"],
        consumes: ["ticket"],
        outcomes: {
          made: established("Made."),
          used: invalidates(["ticket"], "The ticket was used."),
          full: terminal("sold-out", "There is no seat."),
          closed: blocked("Not now."),
        },
      }),
    },
  );
  const { outcomes, ...summary } = summarize(part);
  assert.deepEqual(summary, {
    description: "Take a seat",
    establishes: ["seat"],
    requires: ["ticket", "hall"],
    consumes: ["ticket"],
    actor: "machine",
    idempotent: false,
    cost: 7,
    attempts: DEFAULT_ATTEMPTS,
    inside: [{ establishes: ["seat"], actor: "machine", madeBefore: false }],
  });
  const unsure = "The part could not tell what holds.";
  const expected: OperatorDecl["outcomes"] = {
    success: established("The part reached its goal."),
    "terminal:sold-out": terminal(
      "sold-out",
      "The part ended with a named stop.",
    ),
    "unreachable:seat": blocked("The part has no way left to its goal."),
    // The hall stays, so nothing says that it is gone.
    "lost:ticket": invalidates(["ticket"], 'The part found "ticket" gone.'),
    ...Object.fromEntries(
      ["ticket", "hall", "seat"].map((name) => [
        `unobservable:${name}`,
        terminal(`unobservable:${name}`, unsure),
      ]),
    ),
  };
  assert.deepEqual(outcomes, expected);
});

test("a part that finds too many reports of the same fact ends the run", () => {
  const part = {
    ...partOf(
      { input: expires, seat: seen() },
      { get: make("input"), use: make("seat", needs("input")) },
    ),
  };
  const few = define({ ...part, staleReports: 3 });
  const { outcomes } = summarize(few, { invalidations: 3 });
  const unstable = check(few, { invalidations: 3 })
    .endings.map(({ key }) => key)
    .filter((key) => key.startsWith("unstable:"));
  assert.ok(unstable.length > 0);
  for (const key of unstable) {
    assert.deepEqual(outcomes[key]?.effect, { kind: "terminal", reason: key });
  }
});

/* -------------------------------------------------- what it can do without */

test("a summary asks for what its inputs rest on, and not for what it can do without", () => {
  const part = partOf(
    {
      floor: expires,
      input: seen({ requires: ["floor"] }),
      shortcut: expires,
      seat: seen(),
    },
    {
      slow: make("seat", { ...needs("input"), cost: 9 }),
      quick: make("seat", { ...needs("shortcut"), cost: 2 }),
      both: make("seat", { ...needs("input", "shortcut"), cost: 1 }),
      longer: make("seat", { ...needs("input"), cost: 10 }),
    },
  );
  // Either of two inputs will do, so it cannot do without neither of them.
  assert.throws(() => summarize(part), SummaryError);
  const { quick: _, ...others } = part.operators;
  const summary = summarize(partOf(part.facts, others));
  assert.deepEqual(summary.requires, ["floor", "input"]);
  // What the input rests on can go, and the input with it.
  assert.deepEqual(
    Object.keys(summary.outcomes).filter((tag) => tag.startsWith("lost:")),
    ["lost:floor", "lost:input"],
  );
  // From the input alone the cheapest way is not the one with the shortcut.
  assert.equal(summary.cost, 9);
  assert.equal(summary.idempotent, true);
  assert.equal("inside" in summary, false);
  assert.equal(summary.steps, 3);
  assert.equal("order" in summary, false);
});

test("a summary makes what the goal rests on, less what it is given", () => {
  const part = partOf(
    {
      given: seen(),
      base: seen({ requires: ["given"] }),
      side: seen(),
      seat: seen({ requires: ["base"] }),
    },
    {
      base: make("base", { requires: ["given"], cost: 2 }),
      side: make("side", { idempotent: false }),
      seat: make("seat", { requires: ["base"], cost: 3 }),
    },
  );
  const summary = summarize(part);
  assert.deepEqual(summary.requires, ["given"]);
  assert.deepEqual(summary.establishes, ["base", "seat"]);
  assert.deepEqual(summary.consumes, []);
  assert.equal(summary.cost, 5);
  assert.equal(summary.steps, 3);
  assert.deepEqual(summary.order, { spends: false });
  // One step is not idempotent, though it makes nothing the summary names.
  assert.equal(summary.idempotent, false);
  assert.equal("inside" in summary, false);
  assert.equal("lost:given" in summary.outcomes, false);
});

/* ------------------------------------------------- the steps inside it */

const machine = (madeBefore: boolean, ...facts: string[]): InnerEffect => ({
  establishes: facts,
  actor: "machine",
  madeBefore,
});
const once = { idempotent: false, attempts: 1 };
const again = { idempotent: false, attempts: 2 };
const byHand = (attempts: number): OperatorDecl =>
  make("seat", {
    idempotent: false,
    attempts,
    actor: "human",
    interface: {
      title: "Give a seat",
      body: "",
      fields: [{ name: "seat", label: "Seat", kind: "text" }],
      actions: [
        { id: "go", label: "Go", outcome: "made", emphasis: "primary" },
      ],
    },
  });
const typed = { value: of<string>(z.string()) };

const inside: readonly [
  what: string,
  part: Ceremony,
  expected: readonly InnerEffect[] | undefined,
][] = [
  [
    "a step with one attempt cannot have made it before",
    partOf({ seat: found }, { get: make("seat", once) }),
    [machine(false, "seat")],
  ],
  [
    "an earlier attempt can have, where a probe finds what it made",
    partOf({ seat: found }, { get: make("seat", again) }),
    [machine(true, "seat")],
  ],
  [
    "an earlier attempt cannot have, where its lost reply took it away",
    partOf({ seat: seen() }, { get: make("seat", again) }),
    [machine(false, "seat")],
  ],
  [
    "a lost reply takes away also what rests on the fact it lost",
    partOf(
      { base: seen(), seat: seen({ discoverable: true, requires: ["base"] }) },
      { get: make("seat", { ...again, establishes: ["base", "seat"] }) },
    ),
    [machine(false, "base", "seat")],
  ],
  [
    "an earlier answer of a person may land after the next",
    partOf({ seat: seen(typed) }, { ask: byHand(2) }),
    [{ establishes: ["seat"], actor: "human", madeBefore: true }],
  ],
  [
    "a person asked once has given no earlier answer",
    partOf({ seat: seen(typed) }, { ask: byHand(1) }),
    [{ establishes: ["seat"], actor: "human", madeBefore: false }],
  ],
  [
    "another step can have made it before",
    partOf(
      { seat: found },
      { get: make("seat", once), find: make("seat", { attempts: 1 }) },
    ),
    [machine(true, "seat")],
  ],
  [
    "a step that makes something else cannot have",
    partOf(
      { other: found, seat: found },
      {
        get: make("seat", once),
        other: make("other", { attempts: 2 }),
      },
    ),
    [machine(false, "seat")],
  ],
  [
    "only what the summary names is told, and a step that makes none of it is not",
    partOf(
      { side: found, seat: found },
      {
        get: make("seat", { ...once, establishes: ["side", "seat"] }),
        side: make("side", once),
      },
    ),
    [machine(true, "seat")],
  ],
  [
    "each step that is not idempotent is told, and no other",
    partOf(
      { base: found, middle: found, seat: found },
      {
        base: make("base", once),
        middle: make("middle", { requires: ["base"] }),
        seat: make("seat", { ...once, requires: ["middle"] }),
      },
      ["base", "seat"],
    ),
    [machine(false, "base"), machine(false, "seat")],
  ],
];

for (const [what, part, expected] of inside) {
  test(`what a summary tells of the steps inside: ${what}`, () => {
    assert.deepEqual(summarize(part).inside, expected);
  });
}

test("a part whose step is a summary tells of the steps inside that one", () => {
  const facts = { base: found, seat: seen({ requires: ["base"] }) };
  const inner = summarize(
    partOf(facts, {
      base: make("base", again),
      seat: make("seat", { ...once, requires: ["base"] }),
    }),
  );
  assert.deepEqual(inner.inside, [
    machine(true, "base"),
    machine(false, "seat"),
  ]);
  const outer = (attempts: number): OperatorDecl =>
    summarize(partOf(facts, { inner: { ...inner, attempts } }));
  assert.deepEqual(outer(1).inside, inner.inside);
  assert.equal(outer(1).steps, 2);
  assert.deepEqual(outer(1).order, { spends: false });
  // What an earlier attempt at the whole of it made stands without the seat.
  assert.deepEqual(outer(2).inside, inner.inside);
});

/* ------------------------------------------------- the order of the steps */

test("a part that spends only what it is given does not spend what its steps make", () => {
  const facts = { ticket: found, pass: found, seat: found };
  const spends = (made: boolean): OperatorDecl =>
    summarize(
      partOf(facts, {
        ...(made ? { ticket: make("ticket") } : {}),
        pass: make("pass"),
        trade: make("seat", {
          ...needs("ticket", "pass"),
          consumes: ["ticket"],
        }),
      }),
    );
  assert.deepEqual(spends(true).order, { spends: true });
  assert.deepEqual(spends(true).consumes, []);
  assert.deepEqual(spends(false).order, { spends: false });
  assert.deepEqual(spends(false).consumes, ["ticket"]);
  // The ticket never expires, and may have been spent behind a lost reply.
  assert.ok("lost:ticket" in spends(false).outcomes);
  assert.equal("lost:pass" in spends(true).outcomes, false);
  const nested = partOf(facts, { inner: spends(true) });
  assert.deepEqual(summarize(nested).order, { spends: true });
});

/* ------------------------------------------------- how far it is explored */

test("the checks after the goal may visit ten times as many states as the part alone", () => {
  const part = partOf({ seat: expires }, { get: make("seat") });
  const visited = (maxStates: number): SummaryError | null => {
    try {
      summarize(part, { maxStates });
      return null;
    } catch (error) {
      assert.ok(error instanceof SummaryError);
      assert.equal(error.result.complete, false);
      return error;
    }
  };
  // The least limit under which the part alone is explored to the end.
  let least = 1;
  while (!check(part, { maxStates: least }).complete) least += 1;
  assert.match(String(visited(least - 1)?.message), /its check on its own/);
  assert.equal(visited(least), null);
});
