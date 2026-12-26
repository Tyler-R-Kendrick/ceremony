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
  freshMind,
  rank,
  type Controller,
  type Mind,
  type Observation,
} from "../../src/kernel/index.js";
import { mindKey } from "../../src/kernel/policy.js";
import { unchecked } from "./support.js";
import { byHand, vouchers } from "./vouchers.js";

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

test("a person asked twice made two requests, so the first may bring back what was spent", () => {
  for (const idempotent of [true, false]) {
    for (const attempts of [1, 2, 3]) {
      const result = check(byHand(idempotent, attempts), {
        invalidations: 1,
        attempts: 3,
      });
      assert.ok(result.complete);
      assert.deepEqual(result.violations, [], `${idempotent}, ${attempts}`);
    }
  }
});

test("a step without a key stays unsettled when a later attempt succeeds", () => {
  const { compiled: hand } = byHand(true, 3);
  const buy = hand.operatorIndex.get("buyPass") as number;
  const reply = (mind: Mind, outcome: number): Mind =>
    absorb(hand, mind, { kind: "act", op: buy, outcome });
  assert.equal(reply(freshMind(hand), 0).unsettled, 0);
  const lost = reply(freshMind(hand), DEFECT);
  assert.equal(reply(lost, 0).unsettled, 1 << buy);
  const voucher = hand.factIndex.get("voucher") as number;
  assert.equal(
    absorb(hand, reply(lost, 0), {
      kind: "probe",
      fact: voucher,
      result: "absent",
    }).unsettled,
    0,
  );
});

test("its success settles it where no step spends what it makes", () => {
  const { bookWithVoucher, ...others } = byHand(true, 3).operators;
  const { compiled: hand } = unchecked({
    ...vouchers,
    operators: { ...others, book: { ...bookWithVoucher!, consumes: [] } },
  });
  const buy = hand.operatorIndex.get("buyPass") as number;
  const mind = [DEFECT, 0].reduce<Mind>(
    (now, outcome) => absorb(hand, now, { kind: "act", op: buy, outcome }),
    freshMind(hand),
  );
  assert.equal(mind.unsettled, 0);
});

test("a new lost attempt makes the fact unknown again, so finding it is no stale belief", () => {
  const before = after(...spent, lose("buyPass"));
  assert.equal(before.mayReturn, 0);
  const held = absorb(compiled, before, probe("voucher", "held"));
  assert.equal(held.held & bit("voucher"), bit("voucher"));
  assert.equal(held.staleReports, before.staleReports);
});

test("a fact may return only until it is seen", () => {
  const waiting = after(...spent);
  assert.equal(waiting.mayReturn, bit("voucher"));
  for (const answer of ["held", "absent"] as const) {
    const seenAgain = absorb(compiled, waiting, probe("voucher", answer));
    assert.equal(seenAgain.mayReturn, 0, answer);
  }
});

test("the checker tells a mind in which a fact may return from one in which it may not", () => {
  // The next probe that finds the fact is counted in the one and not in the other.
  const waiting = after(...spent);
  assert.notEqual(mindKey(waiting), mindKey({ ...waiting, mayReturn: 0 }));
});
