/**
 * Values that go missing from the vault. Believing a fact is not holding its
 * value, so before anything reads values the interpreter looks for each one,
 * and has a missing one fetched by its probe. That probe may fail, may find
 * the fact gone, or may find it only for the vault to drop the value again.
 * The checker has to play all of it: a controller that takes any of these for
 * an absent fact runs a step whose effect still stands.
 *
 * The vault losing a value is something the environment takes away, and is
 * drawn from the same allowance (`invalidations`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  absorb,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  invalidates,
  of,
  operator,
  type Ceremony,
  type Controller,
} from "../../src/kernel/index.js";

const place = operator({
  description: "Place the order.",
  establishes: ["order"],
  actor: "machine",
  idempotent: false,
  attempts: 3,
  outcomes: { placed: established("Placed.") },
});

const order = fact({
  description: "The order is placed.",
  value: of<string>(),
  observable: true,
  discoverable: true,
  longest: 10,
});

const receipt = fact({
  description: "The receipt is there.",
  value: of<string>(z.string()),
  observable: true,
  discoverable: true,
});

/** Nothing reads the order's value until the run says it succeeded. */
const wanted = defineCeremony({
  id: "wanted",
  title: "wanted",
  facts: { order },
  operators: { place },
  goal: ["order"],
} as never) as unknown as Ceremony;

/** A later machine step is given the order's value. */
const used = defineCeremony({
  id: "used",
  title: "used",
  facts: { order, receipt },
  operators: {
    place,
    print: operator({
      description: "Print the receipt.",
      establishes: ["receipt"],
      requires: ["order"],
      actor: "machine",
      idempotent: true,
      outcomes: { printed: established("Printed.") },
    }),
  },
  goal: ["receipt"],
} as never) as unknown as Ceremony;

/** A later page shows the order's value to a person. */
const shown = defineCeremony({
  id: "shown",
  title: "shown",
  facts: { order, receipt },
  operators: {
    place,
    sign: operator({
      description: "Sign for the order.",
      establishes: ["receipt"],
      requires: ["order"],
      actor: "human",
      idempotent: true,
      outcomes: { signed: established("Signed.") },
      interface: {
        title: "Sign",
        body: "Sign for the order.",
        shows: ["order"],
        actions: [
          { id: "sign", label: "Sign", outcome: "signed", emphasis: "primary" },
        ],
      },
    }),
  },
  goal: ["receipt"],
} as never) as unknown as Ceremony;

const readers = [
  ["the end of the run", wanted],
  ["a machine step", used],
  ["a page", shown],
] as const;

const isHeld = (mask: number, index: number): boolean =>
  (mask & (1 << index)) !== 0;

/** Takes a failed look at a fact it holds for the answer that it is gone. */
const failedLookIsAbsent: Controller = {
  decide,
  absorb: (compiled, mind, observation) =>
    absorb(
      compiled,
      mind,
      observation.kind === "probe" &&
        observation.result === "error" &&
        isHeld(mind.held, observation.fact)
        ? { ...observation, result: "absent" }
        : observation,
    ),
};

/** Takes a value the vault dropped for a fact that does not hold. */
const droppedIsAbsent: Controller = {
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    if (observation.kind !== "lost") return next;
    const bit = 1 << observation.fact;
    return { ...next, held: next.held & ~bit, absent: next.absent | bit };
  },
};

for (const [reader, ceremony] of readers) {
  for (const [fault, controller, invalidations] of [
    ["a failed probe of a held fact read as absent", failedLookIsAbsent, 1],
    ["a value dropped after its probe read as absent", droppedIsAbsent, 2],
  ] as const) {
    test(`the checker catches ${fault}, where ${reader} needs the value`, () => {
      const result = check(ceremony, {
        controller,
        invalidations,
        worlds: [[]],
      });
      const twice = result.violations.find(
        ({ property }) => property === "no-duplicate-effect",
      );
      assert.ok(
        twice,
        `the order is placed twice and the checker reports ${result.violations.map(({ property }) => property).join(", ") || "nothing"}`,
      );
      assert.equal(
        twice.trace.filter((line) => line === "place: placed").length,
        2,
        twice.trace.join("\n"),
      );
      assert.ok(
        twice.trace.includes("the vault drops order"),
        twice.trace.join("\n"),
      );
    });
  }

  test(`the kernel's controller places one order whatever the vault drops, where ${reader} needs the value`, () => {
    const answers = new Set<string>();
    const result = check(ceremony, {
      invalidations: 2,
      controller: {
        decide,
        absorb: (compiled, mind, observation) => {
          if (observation.kind === "lost") {
            assert.ok(isHeld(mind.held, observation.fact));
            answers.add("dropped again");
          }
          if (
            observation.kind === "probe" &&
            isHeld(mind.held, observation.fact)
          ) {
            answers.add(observation.result);
          }
          return absorb(compiled, mind, observation);
        },
      },
    });
    assert.ok(result.complete);
    assert.deepEqual(result.violations, []);
    assert.deepEqual([...answers].sort(), ["dropped again", "error", "held"]);
  });
}

/** An order the environment may cancel, and a pass only its reply carries. */
const cancellable = defineCeremony({
  id: "cancellable",
  title: "cancellable",
  facts: {
    order: fact({
      description: "The order is placed.",
      value: of<string>(),
      observable: true,
      discoverable: true,
      volatile: true,
    }),
    pass: fact({ description: "The pass is held.", value: of<string>() }),
    receipt,
  },
  operators: {
    place,
    issue: operator({
      description: "Issue a pass.",
      establishes: ["pass"],
      actor: "machine",
      idempotent: false,
      outcomes: { issued: established("Issued.") },
    }),
    print: operator({
      description: "Print the receipt.",
      establishes: ["receipt"],
      requires: ["order", "pass"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        printed: established("Printed."),
        cancelled: invalidates(["order"], "The order was cancelled."),
      },
    }),
  },
  goal: ["receipt"],
} as never) as unknown as Ceremony;

test("a value that is gone for good is made again, and that is no duplicate", () => {
  const seen = new Set<string>();
  const { order, pass } = Object.fromEntries(
    cancellable.compiled.factIndex,
  ) as Record<"order" | "pass", number>;
  const result = check(cancellable, {
    invalidations: 2,
    controller: {
      decide: (compiled, mind) => {
        const command = decide(compiled, mind);
        if (
          command.kind === "act" &&
          compiled.operators[command.op]?.id === "issue" &&
          mind.staleReports > 0
        ) {
          seen.add("pass issued again");
        }
        return command;
      },
      absorb: (compiled, mind, observation) => {
        if (observation.kind === "lost" && observation.fact === pass) {
          seen.add("pass lost");
        }
        if (
          observation.kind === "probe" &&
          observation.fact === order &&
          observation.result === "absent" &&
          isHeld(mind.held, order)
        ) {
          seen.add("order found gone");
        }
        return absorb(compiled, mind, observation);
      },
    },
  });
  assert.ok(result.complete);
  assert.deepEqual(result.violations, []);
  assert.deepEqual([...seen].sort(), [
    "order found gone",
    "pass issued again",
    "pass lost",
  ]);
});

test("with nothing for the environment to take away, no value goes missing", () => {
  check(cancellable, {
    invalidations: 0,
    controller: {
      decide,
      absorb: (compiled, mind, observation) => {
        assert.notEqual(observation.kind, "lost");
        return absorb(compiled, mind, observation);
      },
    },
  });
});

test("a run that ends because a fact kept going does not end believing it", () => {
  const seat = defineCeremony({
    id: "seat",
    title: "seat",
    facts: {
      seat: fact({ description: "A seat is held.", observable: true }),
    },
    operators: {
      sit: operator({
        description: "Take a seat.",
        establishes: ["seat"],
        actor: "machine",
        idempotent: true,
        outcomes: { taken: established("Taken.") },
      }),
    },
    goal: ["seat"],
    staleReports: 2,
  });
  // The second probe that finds the seat gone is one report too many.
  const result = check(seat, { invalidations: 2 });
  assert.equal(result.complete, true);
  assert.ok(result.endings.some(({ key }) => key.startsWith("unstable")));
  assert.deepEqual(result.violations, []);
});
