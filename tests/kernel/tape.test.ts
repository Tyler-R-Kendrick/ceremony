/**
 * A tape can work out `a - b` and `a + by` for each side a maximum, a minimum
 * or a blend was built from. That is the same number, and its bound is one
 * from the sides, where a term that is on both cancels.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  exact,
  interval,
  type Interval,
} from "../../src/kernel/interface/algebras.js";
import { run, Tape, type Ref } from "../../src/kernel/interface/tape.js";
import { options } from "./support.js";

const coordinate = fc.double({ min: -8, max: 8, noNaN: true });

/** Maxima, minima and blends of `x`, `y` and `z`, some inside others. */
const built = fc.array(
  fc.tuple(
    fc.constantFrom("max" as const, "min" as const, "blend" as const),
    fc.nat(),
    fc.nat(),
    fc.nat(),
  ),
  { minLength: 1, maxLength: 5 },
);

function build(steps: typeof built extends fc.Arbitrary<infer T> ? T : never): {
  tape: Tape;
  x: Ref;
  out: Ref;
} {
  const tape = new Tape();
  const x = tape.input("x");
  const refs = [x, tape.input("y"), tape.input("z")];
  for (const [op, ...picks] of steps) {
    const [a, b, gate] = picks.map((i) => refs[i % refs.length]) as [
      Ref,
      Ref,
      Ref,
    ];
    refs.push(
      op === "blend" ? tape.blend(tape.step(gate), a, b) : tape[op](a, b),
    );
  }
  return { tape, x, out: refs[refs.length - 1] as Ref };
}

test("less is a difference and shift a sum, whatever they are given, and their bounds hold", () => {
  fc.assert(
    fc.property(
      built,
      coordinate,
      coordinate,
      coordinate,
      fc.double({ min: 0, max: 2, noNaN: true }),
      (steps, x, y, z, reach) => {
        const { tape, x: from, out } = build(steps);
        const less = tape.less(from, out);
        const shifted = tape.shift(out, 0.25);
        const values = run(tape, exact, { x, y, z });
        const at = (ref: Ref): number => values[ref] as number;
        assert.ok(Math.abs(at(less) - (x - at(out))) < 1e-9);
        assert.ok(Math.abs(at(shifted) - (at(out) + 0.25)) < 1e-9);
        const around = (value: number): Interval => ({
          lo: value - reach,
          hi: value + reach,
        });
        const bounds = run(tape, interval, {
          x: around(x),
          y: around(y),
          z: around(z),
        });
        for (const ref of [less, shifted]) {
          const { lo, hi } = bounds[ref] as Interval;
          assert.ok(lo <= at(ref) && at(ref) <= hi);
        }
      },
    ),
    options,
  );
});

test("a bound on what a minimum leaves of one of its sides is never negative", () => {
  const tape = new Tape();
  const x = tape.input("x");
  const least = tape.min(tape.input("y"), x);
  const left = tape.less(x, least);
  const flattened = tape.sub(x, least);
  const kept = tape.shift(left, -1);
  const bounds = run(tape, interval, {
    x: { lo: 0, hi: 8 },
    y: { lo: 0, hi: 8 },
  });
  assert.ok((bounds[left] as Interval).lo >= -1e-300);
  assert.ok((bounds[kept] as Interval).lo >= -1 - 1e-9);
  assert.ok((bounds[flattened] as Interval).lo < -1);
});
