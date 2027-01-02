/**
 * The planner keeps answers it has worked out. A process that serves runs for
 * days asks about ever more sets of facts, so what is kept has to be bounded,
 * and the bound may change neither an answer nor the use of keeping it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  defineCeremony,
  established,
  fact,
  of,
  operator,
  plan,
  type Ceremony,
  type Compiled,
} from "../../src/kernel/index.js";

/** The most answers the planner may keep for one ceremony. */
const MOST_KEPT = 4_096;

const FACTS = 14;
const EVERY = 1 << FACTS;

const names = Array.from({ length: FACTS }, (_, index) => `f${index}`);

/** Facts that rest on nothing, each with its own step. Only the first is wanted. */
const wide = defineCeremony({
  id: "wide",
  title: "wide",
  facts: Object.fromEntries(
    names.map((name) => [
      name,
      fact({
        description: name,
        value: of<string>(),
        observable: true,
        discoverable: true,
      }),
    ]),
  ),
  operators: Object.fromEntries(
    names.map((name, index) => [
      `make${index}`,
      operator({
        description: name,
        establishes: [name],
        actor: "machine",
        idempotent: true,
        outcomes: { made: established("") },
      }),
    ]),
  ),
  goal: ["f0"],
} as never) as unknown as Ceremony;

/** The ceremony as the planner sees it, counting the times it searches. */
function counted() {
  const { operators } = wide.compiled;
  let reads = 0;
  const compiled: Compiled = {
    ...wide.compiled,
    get operators() {
      reads += 1;
      return operators;
    },
  };
  return {
    compiled,
    /** Whether the question was answered without looking at any step. */
    remembers: (held: number, usable: number): boolean => {
      const before = reads;
      plan(compiled, held, usable);
      return reads === before;
    },
  };
}

const all = wide.compiled.allOperators;
/** With the first step blocked, the goal is out of reach unless it is held. */
const stuck = all & ~1;

for (const [what, usable] of [
  ["plans", all],
  ["questions that have no plan", stuck],
] as const) {
  for (const order of ["oldest", "newest"] as const) {
    test(`the planner keeps a bounded number of ${what}, asked again ${order} first`, () => {
      const { remembers } = counted();
      for (let held = 0; held < EVERY; held += 1) {
        assert.equal(remembers(held, usable), false, "every question is new");
      }
      let kept = 0;
      for (let at = 0; at < EVERY; at += 1) {
        const held = order === "oldest" ? at : EVERY - 1 - at;
        if (remembers(held, usable)) kept += 1;
      }
      assert.ok(
        kept <= MOST_KEPT,
        `${kept} of ${EVERY} answers were kept, more than ${MOST_KEPT}`,
      );
    });
  }
}

test("past the bound a question asked again at once is not searched again", () => {
  const { remembers } = counted();
  for (let held = 0; held < EVERY; held += 1) {
    remembers(held, all);
    assert.equal(remembers(held, all), true);
    remembers(held, stuck);
    assert.equal(remembers(held, stuck), true);
  }
});

test("a small set of questions is kept whole", () => {
  const { remembers } = counted();
  for (let held = 0; held < 64; held += 1) remembers(held, all);
  for (let held = 0; held < 64; held += 1) {
    assert.equal(remembers(held, all), true);
  }
});

test("an answer given up and worked out again is the same answer", () => {
  const { compiled } = counted();
  const first = Array.from({ length: EVERY }, (_, held) => [
    plan(compiled, held, all),
    plan(compiled, held, stuck),
  ]);
  for (let held = 0; held < EVERY; held += 1) {
    assert.deepEqual(
      [plan(compiled, held, all), plan(compiled, held, stuck)],
      first[held],
    );
    const has = (held & 1) !== 0;
    assert.equal(first[held]?.[0]?.cost, has ? 0 : 1);
    assert.equal(first[held]?.[1] === null, !has);
  }
});
