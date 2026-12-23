/**
 * A lost write that lands after another step has spent what it makes. The
 * controller spent the fact itself, so it knows the fact is gone; it does not
 * know that the fact stays gone while a write that would bring it back may
 * still be on its way.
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
  freshMind,
  invalidates,
  of,
  operator,
  rank,
  unsure,
  type Ceremony,
  type Controller,
  type Mind,
  type Observation,
} from "../../src/kernel/index.js";

const seen = (description: string) =>
  fact({
    description,
    value: of<string>(),
    observable: true,
    discoverable: true,
  });

/**
 * Buying a pass gives a voucher too, and its permit is only in the reply. With
 * the reply lost the run takes the longer way and spends the voucher that was
 * there. If the booking then turns out to be gone, it needs a voucher again.
 */
const vouchers = defineCeremony({
  id: "vouchers",
  title: "vouchers",
  facts: {
    voucher: seen("A voucher is held."),
    permit: fact({ description: "The permit is held.", value: of<string>() }),
    booked: seen("The place is booked."),
    delivered: seen("The delivery is ordered."),
  },
  operators: {
    buyPass: operator({
      description: "Buy a pass, which comes with a voucher.",
      establishes: ["voucher", "permit"],
      actor: "machine",
      idempotent: false,
      attempts: 1,
      outcomes: {
        bought: established(),
        lost: unsure({ description: "No reply." }),
      },
    }),
    bookWithPermit: operator({
      description: "Book with the permit.",
      requires: ["permit"],
      establishes: ["booked"],
      actor: "machine",
      idempotent: true,
      outcomes: { booked: established() },
    }),
    bookWithVoucher: operator({
      description: "Book by spending the voucher.",
      requires: ["voucher"],
      consumes: ["voucher"],
      establishes: ["booked"],
      actor: "machine",
      idempotent: true,
      cost: 9,
      outcomes: {
        booked: established(),
        used: invalidates(["voucher"], { description: "It was used." }),
      },
    }),
    buyVoucher: operator({
      description: "Buy a voucher.",
      establishes: ["voucher"],
      actor: "machine",
      idempotent: false,
      cost: 20,
      outcomes: { bought: established() },
    }),
    deliver: operator({
      description: "Order the delivery for the booking.",
      requires: ["booked"],
      establishes: ["delivered"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        ordered: established(),
        cancelled: invalidates(["booked"], { description: "No booking." }),
      },
    }),
  },
  goal: ["delivered"],
}) as unknown as Ceremony;

const { compiled } = vouchers;
const f = (name: string): number => compiled.factIndex.get(name) as number;
const bit = (name: string): number => 1 << f(name);
const op = (name: string): number => compiled.operatorIndex.get(name) as number;

const probe = (name: string, result: "held" | "absent"): Observation => ({
  kind: "probe",
  fact: f(name),
  result,
});
const act = (name: string, outcome: number): Observation => ({
  kind: "act",
  op: op(name),
  outcome,
});
const done = (name: string): Observation => act(name, 0);
const lose = (name: string): Observation => act(name, DEFECT);
const after = (...seenSoFar: readonly Observation[]): Mind =>
  seenSoFar.reduce(
    (mind, observation) => absorb(compiled, mind, observation),
    freshMind(compiled),
  );

/** The pass's reply is lost, a voucher is found, and it is spent. */
const spent = [
  probe("booked", "absent"),
  probe("delivered", "absent"),
  lose("buyPass"),
  probe("voucher", "held"),
  done("bookWithVoucher"),
] as const;

const found = (controller?: Controller): string[] =>
  check(vouchers, { invalidations: 1, ...(controller ? { controller } : {}) })
    .violations.map(({ property }) => property)
    .sort();

test("a lost write may bring back what another step spent, and every property still holds", () => {
  const result = check(vouchers, { invalidations: 1 });
  assert.ok(result.complete);
  assert.deepEqual(result.violations, []);
});

test("what was spent is looked for again while a lost write may bring it back", () => {
  const mind = after(...spent);
  assert.equal(mind.held & bit("voucher"), 0);
  assert.equal(mind.absent & bit("voucher"), 0);
  // It is looked for only once something needs it: the booking was cancelled.
  assert.equal(decide(compiled, mind).kind, "act");
  const again = [act("deliver", 1), probe("booked", "absent")].reduce(
    (now, observation) => absorb(compiled, now, observation),
    mind,
  );
  assert.deepEqual(decide(compiled, again), {
    kind: "probe",
    fact: f("voucher"),
  });
});

test("what was spent is gone where no lost write can bring it back", () => {
  const mind = after(
    probe("booked", "absent"),
    probe("delivered", "absent"),
    probe("voucher", "held"),
    done("bookWithVoucher"),
  );
  assert.equal(mind.absent & bit("voucher"), bit("voucher"));
});

test("a probe settles it: absent ends the wait, held counts as a stale belief", () => {
  const before = after(...spent);
  const absent = absorb(compiled, before, probe("voucher", "absent"));
  assert.equal(absent.absent & bit("voucher"), bit("voucher"));
  assert.equal(absent.unsettled, 0);
  assert.equal(absent.staleReports, before.staleReports);
  const held = absorb(compiled, before, probe("voucher", "held"));
  assert.equal(held.held & bit("voucher"), bit("voucher"));
  assert.equal(held.staleReports, before.staleReports + 1);
  // Only the first look after it was spent is counted.
  assert.equal(
    absorb(compiled, held, probe("voucher", "held")).staleReports,
    held.staleReports,
  );
});

test("each of these steps lowers the measure, the spending one included", () => {
  const lower = (a: readonly number[], b: readonly number[]): boolean => {
    const at = a.findIndex((value, i) => value !== b[i]);
    return at >= 0 && (b[at] as number) < (a[at] as number);
  };
  for (const answer of ["held", "absent"] as const) {
    let mind = freshMind(compiled);
    for (const observation of [...spent, probe("voucher", answer)]) {
      const next = absorb(compiled, mind, observation);
      assert.ok(
        lower(rank(compiled, mind), rank(compiled, next)),
        `${JSON.stringify(observation)}: ${rank(compiled, mind)} to ${rank(compiled, next)}`,
      );
      mind = next;
    }
  }
});

test("the checker catches a controller that takes what it spent for gone", () => {
  const forgetful: Controller = {
    decide,
    absorb: (compiled_, mind, observation) => {
      const next = absorb(compiled_, mind, observation);
      if (observation.kind !== "act" || observation.outcome === DEFECT) {
        return next;
      }
      const { consumes } = compiled_.operators[observation.op] as {
        readonly consumes: number;
      };
      const gone = consumes & ~next.held;
      return { ...next, absent: next.absent | gone };
    },
  };
  const properties = found(forgetful);
  assert.ok(properties.includes("belief-sound"));
  assert.ok(properties.includes("no-duplicate-effect"));
});
