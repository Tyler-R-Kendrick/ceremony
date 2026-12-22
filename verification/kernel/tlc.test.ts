/**
 * The comparison itself, on a module written by hand. If TLC's answer were
 * misread, two checkers that differ would look alike.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { TlaModule } from "../../src/kernel/index.js";
import { answerOf, breaks, differences, type Answer } from "./tlc.js";

/** Counts to three. `top` is the most the invariant allows. */
const counter = (top: number, most: number): TlaModule => {
  const always = { kind: "invariant", name: "Always" } as const;
  return {
    name: "Counter",
    text: `---- MODULE Counter ----
EXTENDS Naturals, TLC
VARIABLE n
Init == n = 0
Next ==
  /\\ n < 3
  /\\ n' = n + 1
  /\\ PrintT("outcome step.ok")
  /\\ IF n' = 3
     THEN PrintT("ending success") /\\ PrintT("ending terminal:a \\"b\\" \\\\ c")
     ELSE TRUE
Always == TRUE
AtMost == n <= ${top}
Small == [][n' <= ${most}]_n
====
`,
    properties: {
      terminates: { kind: "action", name: "Small" },
      "belief-sound": { kind: "invariant", name: "AtMost" },
      precondition: always,
      "success-sound": always,
      "no-duplicate-effect": always,
      "residue-accounted": always,
      recoverable: always,
    },
  };
};

const whole: Answer = {
  endings: ["success", 'terminal:a "b" \\ c'],
  outcomes: ["step.ok"],
  violated: [],
};

test("endings and outcomes are read from a run that finds nothing wrong", async () => {
  assert.deepEqual(await answerOf(counter(3, 3)), whole);
});

test("every violated property is named, and what was reached is still whole", async () => {
  assert.deepEqual(await answerOf(counter(1, 1)), {
    ...whole,
    violated: ["belief-sound", "terminates"],
  });
});

test("a property that breaks in the starting state is read as broken", async () => {
  const module = counter(3, 3);
  const text = module.text.replace("n <= 3\nSmall", "n > 0\nSmall");
  assert.notEqual(text, module.text);
  assert.equal(await breaks({ ...module, text }, "belief-sound"), true);
  assert.equal(await breaks({ ...module, text }, "terminates"), false);
});

test("a module TLC cannot run is an error and not an answer", async () => {
  const module = counter(3, 3);
  await assert.rejects(
    answerOf({ ...module, text: module.text.replace("n = 0", "m = 0") }),
    /TLC gave no answer/,
  );
});

test("a difference on either side is reported", () => {
  assert.deepEqual(differences(whole, whole), []);
  const other: Answer = {
    endings: ["success", "unreachable:a"],
    outcomes: [],
    violated: ["recoverable"],
  };
  assert.deepEqual(differences(whole, other), [
    'only TLC reaches the ending terminal:a "b" \\ c',
    "only check reaches the ending unreachable:a",
    "only TLC sees the outcome step.ok",
    "only check finds a violation of recoverable",
  ]);
  assert.deepEqual(differences(other, whole), [
    "only TLC reaches the ending unreachable:a",
    'only check reaches the ending terminal:a "b" \\ c',
    "only check sees the outcome step.ok",
    "only TLC finds a violation of recoverable",
  ]);
});
