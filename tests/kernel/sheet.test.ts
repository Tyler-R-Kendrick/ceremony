/**
 * What the proof of a whole layout covers: every rule, over the whole of
 * every range the layout names, and what it answers when a rule fails only
 * at one end of a range or cannot be settled. Then the lines of a shown value
 * at the lengths and widths where one character more needs another line.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { InterfaceSpec } from "../../src/kernel/index.js";
import type { Domain } from "../../src/kernel/interface/prove.js";
import {
  CHARACTER,
  measure,
  proveSheet,
  SHEET_DOMAIN,
  sheetLayout,
  type SheetLayout,
} from "../../src/kernel/interface/sheet.js";
import { Tape, type Ref } from "../../src/kernel/interface/tape.js";

const DOMAIN: Domain = {
  ...SHEET_DOMAIN,
  "length:address": [0, 39],
  "length:code": [0, 9],
};

/** A layout with no boxes, whose rules are the quantities given. */
function ruled(
  quantities: Readonly<Record<string, (tape: Tape) => Ref>>,
): SheetLayout {
  const tape = new Tape();
  const rules = Object.entries(quantities).map(([name, quantity]) => ({
    name,
    harm: `${name} is broken`,
    quantity: quantity(tape),
  }));
  return { tape, boxes: {}, height: tape.constant(0), rules, domain: DOMAIN };
}

/** False only in the last thousandth of a range, or only in the first. */
const ends = Object.entries(DOMAIN).flatMap(([input, [lo, hi]]) => {
  const sliver = (hi - lo) / 1_000;
  return [
    {
      input,
      end: "largest",
      failing: [hi - sliver, hi] as const,
      quantity: (t: Tape) => t.affine(t.input(input), -1, hi - sliver),
    },
    {
      input,
      end: "smallest",
      failing: [lo, lo + sliver] as const,
      quantity: (t: Tape) => t.affine(t.input(input), 1, -lo - sliver),
    },
  ];
});

for (const { input, end, failing, quantity } of ends) {
  test(`a rule that is false only for the ${end} values of ${input} is refuted, alone or among rules that hold`, () => {
    const holds = (t: Tape): Ref => t.affine(t.input("width"), 1, -320);
    for (const quantities of [
      { broken: quantity },
      { first: holds, broken: quantity, last: holds },
      // Rests on two inputs, so it is proved over the range of both.
      { broken: (t: Tape) => t.min(quantity(t), holds(t)) },
    ]) {
      const proof = proveSheet(ruled(quantities));
      assert.ok(proof.status === "refuted", `${proof.status}, not refuted`);
      assert.equal(proof.rule.name, "broken");
      assert.ok(proof.value < 0);
      const at = proof.at[input] as number;
      assert.ok(
        at >= failing[0] && at <= failing[1],
        `${input} is ${at}, outside ${failing.join(" to ")}`,
      );
      // The witness gives every input of the layout a value in its range.
      assert.deepEqual(
        Object.keys(proof.at).sort(),
        Object.keys(DOMAIN).sort(),
      );
      for (const [name, [lo, hi]] of Object.entries(DOMAIN)) {
        const value = proof.at[name] as number;
        assert.ok(value >= lo && value <= hi, `${name} is ${value}`);
      }
    }
  });
}

test("a rule that no point breaks and no bound settles is undecided, not proved", () => {
  // Never negative, and its bound dips below zero however narrow the range.
  const square = (t: Tape): Ref => {
    const shifted = t.affine(t.input("length:address"), 1, -12.7);
    return t.mul(shifted, shifted);
  };
  const holds = (t: Tape): Ref => t.affine(t.input("width"), 1, -320);
  const proof = proveSheet(ruled({ unsettled: square, holds }));
  assert.ok(proof.status === "undecided", `${proof.status}, not undecided`);
  assert.equal(proof.rule.name, "unsettled");
  const [lo, hi] = proof.within["length:address"] as readonly [number, number];
  assert.ok(lo <= 12.7 && 12.7 <= hi && hi - lo < 1e-3);
  assert.deepEqual(proof.within.width, DOMAIN.width);

  // A rule known to be false is the answer wherever it stands.
  const broken = (t: Tape): Ref => t.affine(t.input("length:code"), -1, 8);
  const refuted = proveSheet(ruled({ unsettled: square, broken }));
  assert.ok(refuted.status === "refuted", `${refuted.status}, not refuted`);
  assert.equal(refuted.rule.name, "broken");
});

test("a value one character past its full lines has another line, where a line leaves almost a character's room at its end", () => {
  const longest = 254;
  const spec: InterfaceSpec = {
    title: "Connect",
    body: "",
    shows: ["address"],
    actions: [{ id: "go", label: "Go", outcome: "ok", emphasis: "primary" }],
  };
  const layout = sheetLayout(spec, { longest: { address: longest } });
  let drawn = 0;
  for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
    const advance = CHARACTER * 16 * scale;
    for (let perLine = 10; perLine < 130; perLine += 1) {
      const room = (perLine + 1) * advance - 0.01;
      // The gutters are 16 wide on a phone and 24 on anything wider.
      const width = room + 32 < 480 ? room + 32 : room + 48;
      if (width < 320 || width > 1280) continue;
      for (let full = 1; full * perLine < longest; full += 1) {
        const { boxes } = measure(layout, {
          width,
          scale,
          "length:address": full * perLine + 1,
        });
        const box = boxes["shows:address"];
        assert.ok(box);
        assert.ok(Math.abs(box.width - room) < 1e-6);
        const lines = box.height / (1.5 * 16 * scale);
        assert.ok(
          lines >= full + 1 - 1e-6,
          `${full * perLine + 1} characters, ${perLine} to a line, are given ${lines} lines`,
        );
        drawn += 1;
      }
    }
  }
  assert.ok(drawn > 1_000, `${drawn} drawn`);
});
