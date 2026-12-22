import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  CeremonyDefinitionError,
  compose,
  established,
  fact,
  fragment,
  of,
  operator,
  validate,
  type CeremonyDecl,
  type FactDecl,
  type InterfaceSpec,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import {
  dual,
  exact,
  interval,
  nextDown,
  nextUp,
  soft,
  type Interval,
} from "../../src/kernel/interface/algebras.js";
import { prove } from "../../src/kernel/interface/prove.js";
import {
  measure,
  proveSheet,
  SHEET_DOMAIN,
  sheetLayout,
  TOLERANCE,
} from "../../src/kernel/interface/sheet.js";
import { run, Tape, type Ref } from "../../src/kernel/interface/tape.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import { buttonSides, options } from "./support.js";

type Build =
  | {
      readonly op: "sum";
      readonly terms: readonly [number, number][];
      readonly bias: number;
    }
  | {
      readonly op: "mul" | "max" | "min";
      readonly a: number;
      readonly b: number;
    }
  | { readonly op: "relu" | "step"; readonly a: number }
  | {
      readonly op: "blend";
      readonly gate: number;
      readonly a: number;
      readonly b: number;
    };

// Arbitrary doubles, so sums and products round.
const weight = fc.double({ min: -2, max: 2, noNaN: true });
const pick = fc.nat({ max: 1_000 });

/** Random straight-line programs over two inputs, built from every operation. */
const program: fc.Arbitrary<Build[]> = fc.array(
  fc.oneof(
    fc.record({
      op: fc.constant("sum" as const),
      terms: fc.array(fc.tuple(weight, pick), { maxLength: 3 }),
      bias: weight,
    }),
    fc.record({
      op: fc.constantFrom("mul" as const, "max" as const, "min" as const),
      a: pick,
      b: pick,
    }),
    fc.record({
      op: fc.constantFrom("relu" as const, "step" as const),
      a: pick,
    }),
    fc.record({
      op: fc.constant("blend" as const),
      gate: pick,
      a: pick,
      b: pick,
    }),
  ),
  { minLength: 1, maxLength: 14 },
);

function build(steps: readonly Build[]): { tape: Tape; out: Ref } {
  const tape = new Tape();
  const refs: Ref[] = [tape.input("x"), tape.input("y")];
  const at = (index: number): Ref => refs[index % refs.length] as Ref;
  for (const step of steps) {
    switch (step.op) {
      case "sum":
        refs.push(
          tape.sum(
            step.terms.map(([w, index]) => [w, at(index)] as const),
            step.bias,
          ),
        );
        break;
      case "mul":
        refs.push(tape.mul(at(step.a), at(step.b)));
        break;
      case "max":
        refs.push(tape.max(at(step.a), at(step.b)));
        break;
      case "min":
        refs.push(tape.min(at(step.a), at(step.b)));
        break;
      case "relu":
        refs.push(tape.relu(at(step.a)));
        break;
      case "step":
        refs.push(tape.step(at(step.a)));
        break;
      case "blend":
        refs.push(tape.blend(tape.step(at(step.gate)), at(step.a), at(step.b)));
        break;
    }
  }
  return { tape, out: refs[refs.length - 1] as Ref };
}

const coordinate = fc.double({ min: -8, max: 8, noNaN: true });
const box = fc
  .tuple(coordinate, coordinate, coordinate, coordinate)
  .map(([a, b, c, d]) => ({
    x: { lo: Math.min(a, b), hi: Math.max(a, b) },
    y: { lo: Math.min(c, d), hi: Math.max(c, d) },
  }));
const share = fc.double({ min: 0, max: 1, noNaN: true });
// Clamped: `lo + (hi - lo) * part` can round to just outside the range.
const within = (side: Interval, part: number): number =>
  Math.min(side.hi, Math.max(side.lo, side.lo + (side.hi - side.lo) * part));

test("the bound of a range contains the exact value at every point of it, at every node", () => {
  fc.assert(
    fc.property(program, box, share, share, (steps, range, px, py) => {
      const { tape } = build(steps);
      const bounds = run(tape, interval, range);
      const values = run(tape, exact, {
        x: within(range.x, px),
        y: within(range.y, py),
      });
      values.forEach((value, index) => {
        const bound = bounds[index] as Interval;
        assert.ok(
          bound.lo <= value && value <= bound.hi,
          `node ${index}: ${value} outside [${bound.lo}, ${bound.hi}]`,
        );
      });
    }),
    { ...options, numRuns: options.numRuns * 10 },
  );
});

test("a proof is never contradicted by a sample, and a refutation is a real point", () => {
  fc.assert(
    fc.property(
      program,
      box,
      fc.array(fc.tuple(share, share), { minLength: 20, maxLength: 20 }),
      (steps, range, samples) => {
        const { tape, out } = build(steps);
        const domain = {
          x: [range.x.lo, range.x.hi] as const,
          y: [range.y.lo, range.y.hi] as const,
        };
        const proof = prove(tape, out, domain, { maxBoxes: 4_000 });
        if (proof.status === "proved") {
          for (const [px, py] of samples) {
            const value = run(tape, exact, {
              x: within(range.x, px),
              y: within(range.y, py),
            })[out] as number;
            assert.ok(value >= 0, `proved, yet ${value} at a sample`);
          }
        } else if (proof.status === "refuted") {
          assert.ok(domain.x[0] <= (proof.at.x as number));
          assert.ok((proof.at.x as number) <= domain.x[1]);
          assert.ok(domain.y[0] <= (proof.at.y as number));
          assert.ok((proof.at.y as number) <= domain.y[1]);
          assert.equal(run(tape, exact, proof.at)[out], proof.value);
          assert.ok(proof.value < 0);
        }
      },
    ),
    { ...options, numRuns: options.numRuns * 5 },
  );
});

test("the gradient agrees with a finite difference wherever the program is smooth", () => {
  const algebra = dual(2);
  fc.assert(
    fc.property(program, coordinate, coordinate, (steps, x, y) => {
      const { tape, out } = build(steps);
      const h = 1e-6;
      const here = { x, y };
      const smooth = [
        here,
        { x: x + h, y },
        { x: x - h, y },
        { x, y: y + h },
        { x, y: y - h },
      ]
        .map((at) => run(tape, exact, at))
        .every((values, _, all) =>
          tape.nodes.every((node, index) => {
            if (node.op !== "relu" && node.op !== "step") return true;
            const sign = (v: number): number =>
              node.op === "step" ? Number(v >= 0) : Number(v > 0);
            return (
              sign((all[0] as number[])[node.a] as number) ===
                sign(values[node.a] as number) &&
              Math.abs((all[0] as number[])[node.a] as number) > 1e-3
            );
          }),
        );
      fc.pre(smooth);
      const value = run(tape, algebra, {
        x: algebra.variable(x, 0),
        y: algebra.variable(y, 1),
      })[out];
      const f = (at: { x: number; y: number }): number =>
        run(tape, exact, at)[out] as number;
      const dx = (f({ x: x + h, y }) - f({ x: x - h, y })) / (2 * h);
      const dy = (f({ x, y: y + h }) - f({ x, y: y - h })) / (2 * h);
      const scale = 1 + Math.abs(dx) + Math.abs(dy);
      assert.ok(Math.abs((value?.gradient[0] as number) - dx) / scale < 1e-3);
      assert.ok(Math.abs((value?.gradient[1] as number) - dy) / scale < 1e-3);
    }),
    options,
  );
});

test("the softened program approaches the exact one as it hardens, away from breakpoints", () => {
  fc.assert(
    fc.property(program, coordinate, coordinate, (steps, x, y) => {
      const { tape, out } = build(steps);
      const values = run(tape, exact, { x, y });
      fc.pre(
        tape.nodes.every(
          (node, index) =>
            (node.op !== "relu" && node.op !== "step") ||
            Math.abs(values[node.a] as number) > 0.05 ||
            index < 0,
        ),
      );
      const hard = run(tape, soft(4_000), { x, y })[out] as number;
      const scale = 1 + Math.abs(values[out] as number);
      assert.ok(Math.abs(hard - (values[out] as number)) / scale < 1e-2);
    }),
    options,
  );
});

test("what cancels on paper cancels in the program", () => {
  const tape = new Tape();
  const width = tape.input("width");
  const pad = tape.affine(tape.step(tape.affine(width, 1, -480)), 8, 16);
  const content = tape.sum([
    [1, width],
    [-2, pad],
  ]);
  const rightGutter = tape.sum([
    [1, width],
    [-1, pad],
    [-1, content],
  ]);
  const bound = run(tape, interval, { width: { lo: 320, hi: 1280 } })[
    rightGutter
  ] as Interval;
  assert.ok(bound.lo > 15.99 && bound.hi < 24.01);
});

test("rounding outward moves by exactly one representable number", () => {
  assert.equal(nextUp(1), 1 + Number.EPSILON);
  assert.equal(nextDown(nextUp(1)), 1);
  assert.equal(nextUp(0), Number.MIN_VALUE);
  assert.equal(nextDown(0), -Number.MIN_VALUE);
  assert.equal(Math.abs(nextUp(-Number.MIN_VALUE)), 0);
});

/** The bound each fact an interface shows declares, as the layout takes it. */
function boundsOf(
  facts: Readonly<Record<string, FactDecl>>,
  spec: InterfaceSpec,
): Record<string, number> {
  const bounds: Record<string, number> = {};
  for (const name of spec.shows ?? []) {
    const longest = facts[name]?.longest;
    if (longest !== undefined) bounds[name] = longest;
  }
  return bounds;
}

/** The layout inputs for the lengths of the values shown, by fact. */
const lengthInputs = (
  lengths: Readonly<Record<string, number>>,
): Record<string, number> =>
  Object.fromEntries(
    Object.entries(lengths).map(([name, length]) => [`length:${name}`, length]),
  );

/** Every interface any modelled flow can show. */
const interfaces = Object.entries({
  githubAppAccess,
  githubUserAccess,
  ...catalog,
}).flatMap(([flow, ceremony]) =>
  Object.entries(ceremony.operators as Record<string, OperatorDecl>).flatMap(
    ([id, operator]) =>
      operator.interface === undefined
        ? []
        : [
            [
              `${flow}.${id}`,
              operator.interface,
              boundsOf(ceremony.facts, operator.interface),
            ] as const,
          ],
  ),
);

for (const [id, spec, longest] of interfaces) {
  test(`${id}: every layout rule holds for every width from 320 to 1280, every scale from 1 to 2, every font and every length a shown value can have`, () => {
    assert.deepEqual(
      Object.keys(longest),
      spec.shows ?? [],
      "every fact the interface shows declares the longest value it can hold",
    );
    const layout = sheetLayout(spec, { longest });
    assert.deepEqual(layout.domain, {
      ...SHEET_DOMAIN,
      ...Object.fromEntries(
        Object.entries(longest).map(([name, most]) => [
          `length:${name}`,
          [0, most],
        ]),
      ),
    });
    for (const name of spec.shows ?? []) {
      assert.ok(layout.boxes[`shows:${name}`], `no box for "${name}"`);
    }
    const proof = proveSheet(layout);
    assert.equal(
      proof.status,
      "proved",
      proof.status === "proved" ? "" : `${proof.rule.name}: ${proof.rule.harm}`,
    );
  });
}

for (const [id, spec, longest] of interfaces) {
  test(`${id}: tab order, the first screen, the length of a line and the baseline of a row are among its rules`, () => {
    const layout = sheetLayout(spec, { longest });
    const stated = layout.rules.map((rule) => rule.name);
    const primary = spec.actions.find(
      ({ emphasis }) => emphasis === "primary",
    )?.id;
    for (const rule of [
      `action ${primary} is reachable without scrolling`,
      "body lines are at most 75 characters",
    ]) {
      assert.ok(stated.includes(rule), `no rule "${rule}"`);
    }
    const placed = layout.order.filter((name) => /^(field|action):/.test(name));
    assert.deepEqual(
      [...layout.order].sort(),
      Object.keys(layout.boxes).sort(),
      "the order names every box once",
    );
    const actions = placed.flatMap((name) =>
      name.startsWith("action:") ? [name.slice("action:".length)] : [],
    );
    for (const rule of [
      ...placed
        .slice(1)
        .map(
          (name, index) => `${name} follows ${placed[index]} in reading order`,
        ),
      ...actions
        .slice(1)
        .map(
          (action, index) =>
            `action ${action} shares a baseline with action ${actions[index]}`,
        ),
    ]) {
      assert.ok(stated.includes(rule), `no rule "${rule}"`);
    }
    // The content is short enough for the first screen to be asked of it, so
    // the rule about it says something of this interface.
    const { boxes } = measure(layout, {
      width: 320,
      scale: 1,
      advance: 0.62,
      narrow: 0.62,
      ...lengthInputs(longest),
    });
    for (const [name, box] of Object.entries(boxes)) {
      if (name.startsWith("action:")) continue;
      assert.ok(
        box.y + box.height <= 400,
        `${name} ends at ${box.y + box.height}`,
      );
    }
    const reached = boxes[`action:${primary}`];
    assert.ok(reached && reached.y + reached.height <= 568);
  });
}

/** The font of a counterexample: what a character takes, as a share of its size. */
function advanceAt(at: Readonly<Record<string, number>>): number {
  assert.ok(
    at.advance !== undefined,
    "the counterexample names no font: the layout takes no advance",
  );
  return at.advance;
}

test("without wrapping, the prover finds the phone and text size that cut a label off", () => {
  const spec = (githubAppAccess.operators as Record<string, OperatorDecl>)
    .registerApp?.interface as InterfaceSpec;
  const layout = sheetLayout(spec, {
    wrapActions: false,
    longest: { target: 39 },
  });
  const proof = proveSheet(layout);
  assert.equal(proof.status, "refuted");
  assert.ok(proof.status === "refuted");
  assert.match(proof.rule.name, /holds its label/);
  assert.ok((proof.at.width as number) < 480);
  assert.ok(proof.value < 0);
  // The witness is a real layout: the label is wider than its button there.
  const drawn = measure(layout, {
    width: proof.at.width as number,
    scale: proof.at.scale as number,
    advance: advanceAt(proof.at),
    "length:target": proof.at["length:target"] as number,
  });
  const id = proof.rule.name.split(" ")[1] as string;
  const label = spec.actions.find((action) => action.id === id)?.label ?? "";
  const button = drawn.boxes[`action:${id}`];
  assert.ok(button);
  assert.ok(
    label.length * advanceAt(proof.at) * 16 * (proof.at.scale as number) >
      button.width - buttonSides(),
  );
});

/** The most a character takes, from a narrow fixed-width font to a wide bold one. */
const anyAdvance = fc.oneof(
  fc.constantFrom(0.55, 0.62, 1.15),
  fc.double({ min: 0.55, max: 1.15, noNaN: true }),
);

/** The least a character takes on average over a full line of body text. */
const anyNarrow = fc.double({ min: 0.3, max: 0.8, noNaN: true });

test("measured boxes obey the rules at sampled widths, scales and fonts", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...interfaces),
      fc.double({ min: 320, max: 1280, noNaN: true }),
      fc.double({ min: 1, max: 2, noNaN: true }),
      anyAdvance,
      anyNarrow,
      share,
      ([, spec, longest], width, scale, advance, narrow, part) => {
        const layout = sheetLayout(spec, { longest });
        const lengths = Object.fromEntries(
          Object.entries(longest).map(([name, most]) => [
            name,
            Math.round(most * part),
          ]),
        );
        const drawn = measure(layout, {
          width,
          scale,
          advance,
          narrow: Math.min(narrow, advance),
          ...lengthInputs(lengths),
        });
        const boxes = Object.entries(drawn.boxes);
        for (const [name, at] of boxes) {
          assert.ok(at.x >= 12 - TOLERANCE, name);
          assert.ok(at.x + at.width <= width - 12 + TOLERANCE, name);
          if (name.startsWith("action:")) {
            assert.ok(
              at.width >= 44 - TOLERANCE && at.height >= 44 - TOLERANCE,
            );
          }
        }
        for (const [a, first] of boxes) {
          for (const [b, second] of boxes) {
            if (a >= b) continue;
            const apart =
              first.x + first.width <= second.x ||
              second.x + second.width <= first.x ||
              first.y + first.height <= second.y ||
              second.y + second.height <= first.y;
            assert.ok(apart, `${a} overlaps ${b}`);
          }
        }
        assert.ok(
          drawn.height >= Math.max(...boxes.map(([, at]) => at.y + at.height)),
        );
      },
    ),
    options,
  );
});

/** An interface that shows two facts between its body and a field. */
const showing: InterfaceSpec = {
  title: "Check your email",
  body: "Open the link we sent. This page continues on its own.",
  shows: ["address", "code"],
  fields: [{ name: "note", label: "Note", kind: "text" }],
  actions: [
    { id: "opened", label: "I opened it", outcome: "ok", emphasis: "primary" },
    { id: "resend", label: "Send again", outcome: "no", emphasis: "secondary" },
  ],
};

const LINE_HEIGHT = 1.5 * 16;

/** Lines `length` characters need when they may break anywhere. */
const linesFor = (length: number, capacity: number): number =>
  Math.max(1, Math.ceil(length / capacity));

/** Bounds for the two facts, a value within each, and a place to draw them. */
const drawing = fc
  .record({
    address: fc.integer({ min: 1, max: 254 }),
    code: fc.integer({ min: 1, max: 60 }),
    addressShare: share,
    codeShare: share,
    width: fc.double({ min: 320, max: 1280, noNaN: true }),
    scale: fc.double({ min: 1, max: 2, noNaN: true }),
    advance: anyAdvance,
    narrow: anyNarrow,
  })
  .map((at) => {
    const lengths = {
      address: Math.round(at.address * at.addressShare),
      code: Math.round(at.code * at.codeShare),
    };
    return {
      longest: { address: at.address, code: at.code },
      lengths,
      inputs: {
        width: at.width,
        scale: at.scale,
        advance: at.advance,
        narrow: Math.min(at.narrow, at.advance),
        ...lengthInputs(lengths),
      },
    };
  });

test("a shown value's box has the lines its length needs, and no more than one character's slack on each", () => {
  fc.assert(
    fc.property(drawing, ({ longest, lengths, inputs }) => {
      const drawn = measure(sheetLayout(showing, { longest }), inputs);
      const advance = inputs.advance * 16 * inputs.scale;
      for (const [name, length] of Object.entries(lengths)) {
        const at = drawn.boxes[`shows:${name}`];
        assert.ok(at, `no box for the shown fact "${name}"`);
        const lines = at.height / (LINE_HEIGHT * inputs.scale);
        assert.ok(
          lines >= linesFor(length, Math.floor(at.width / advance)) - 1e-6,
          `${length} characters are cut off in ${lines} lines of ${at.width}px`,
        );
        assert.ok(
          lines <=
            linesFor(length, Math.floor((at.width - 1) / advance) - 1) + 1e-6,
          `${length} characters are given ${lines} lines of ${at.width}px`,
        );
      }
    }),
    options,
  );
});

test("shown values sit between the body and the fields, in the order they are named", () => {
  fc.assert(
    fc.property(drawing, ({ longest, inputs }) => {
      const { boxes } = measure(sheetLayout(showing, { longest }), inputs);
      const column = [
        "title",
        "body",
        "shows:address",
        "shows:code",
        "field:note",
        "action:opened",
      ].map((name) => {
        const at = boxes[name];
        assert.ok(at, `no box "${name}"`);
        return at;
      });
      column.slice(1).forEach((lower, index) => {
        const upper = column[index] as { y: number; height: number };
        assert.ok(upper.y + upper.height + 4 <= lower.y + TOLERANCE);
      });
    }),
    options,
  );
});

test("the rules for shown values are proved for every length up to the bound, the shortest and the longest included", () => {
  for (const longest of [
    { address: 1, code: 1 },
    { address: 39, code: 9 },
    { address: 254, code: 120 },
  ]) {
    const layout = sheetLayout(showing, { longest });
    assert.deepEqual(layout.domain, {
      ...SHEET_DOMAIN,
      "length:address": [0, longest.address],
      "length:code": [0, longest.code],
    });
    const rules = layout.rules.map((rule) => rule.name);
    for (const name of ["address", "code"]) {
      for (const rule of [
        `shows:${name} holds its value`,
        `shows:${name} keeps the left gutter`,
        `shows:${name} keeps the right gutter`,
      ]) {
        assert.ok(rules.includes(rule), `no rule "${rule}"`);
      }
    }
    const proof = proveSheet(layout);
    assert.equal(
      proof.status,
      "proved",
      proof.status === "proved" ? "" : `${proof.rule.name}: ${proof.rule.harm}`,
    );
  }
});

test("without wrapping, the prover finds the length, phone and text size that cut a shown value off", () => {
  const layout = sheetLayout(showing, {
    longest: { address: 254, code: 1 },
    wrapShown: false,
  });
  const proof = proveSheet(layout);
  assert.equal(proof.status, "refuted");
  assert.ok(proof.status === "refuted");
  assert.equal(proof.rule.name, "shows:address holds its value");
  assert.ok(proof.value < 0);
  const length = proof.at["length:address"] as number;
  assert.ok(length >= 0 && length <= 254);
  // The witness is a real layout: one line is too short for the value there.
  const drawn = measure(layout, {
    ...proof.at,
    advance: advanceAt(proof.at),
    width: proof.at.width as number,
    scale: proof.at.scale as number,
  }).boxes["shows:address"];
  assert.ok(drawn);
  const scale = proof.at.scale as number;
  assert.ok(drawn.height < 2 * LINE_HEIGHT * scale);
  assert.ok(
    (Math.ceil(length) + 1) * advanceAt(proof.at) * 16 * scale > drawn.width,
  );
});

test("the rule for a shown value is negative exactly where one line cuts it off, and never once it wraps", () => {
  fc.assert(
    fc.property(drawing, ({ longest, lengths, inputs }) => {
      const quantity = (wrapShown: boolean, name: string): number => {
        const layout = sheetLayout(showing, { longest, wrapShown });
        const rule = layout.rules.find(
          (candidate) => candidate.name === `shows:${name} holds its value`,
        );
        assert.ok(rule, `no rule that "${name}" is held`);
        return run(layout.tape, exact, inputs)[rule.quantity] as number;
      };
      const room = measure(sheetLayout(showing, { longest }), inputs).boxes[
        "title"
      ]?.width as number;
      const advance = inputs.advance * 16 * inputs.scale;
      for (const [name, length] of Object.entries(lengths)) {
        assert.ok(quantity(true, name) >= 0);
        if (length * advance > room) assert.ok(quantity(false, name) < 0);
        if ((length + 1) * advance < room - 1) {
          assert.ok(quantity(false, name) >= 0);
        }
      }
    }),
    options,
  );
});

/** Bounds that say nothing about how long a shown value can be. */
const unusable = [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY];

test("a layout is refused, naming the fact, when a value it shows has no usable bound", () => {
  assert.throws(() => sheetLayout(showing), /address/);
  assert.throws(
    () => sheetLayout(showing, { longest: { address: 254 } }),
    /code/,
  );
  for (const longest of unusable) {
    assert.throws(
      () => sheetLayout(showing, { longest: { address: 254, code: longest } }),
      /code/,
      `a bound of ${longest} was accepted`,
    );
  }
});

/** The GitHub flow, whose two hand-offs show `target`, with another bound. */
function boundedTarget(longest: number | undefined): CeremonyDecl {
  const { longest: _, ...target } = githubAppAccess.facts.target;
  return {
    id: githubAppAccess.id,
    title: githubAppAccess.title,
    facts: {
      ...githubAppAccess.facts,
      target: longest === undefined ? target : { ...target, longest },
    },
    operators: githubAppAccess.operators,
    goal: githubAppAccess.goal,
  };
}

test("an interface that shows a fact with no declared bound is refused", () => {
  for (const longest of [undefined, ...unusable]) {
    const issues = validate(boundedTarget(longest)).issues.filter(
      (issue) => issue.rule === "shows-unbounded",
    );
    assert.deepEqual(
      issues.map(({ severity, subject }) => ({ severity, subject })),
      [
        { severity: "error", subject: "operator registerApp" },
        { severity: "error", subject: "operator installApp" },
      ],
      `with a bound of ${longest}`,
    );
    for (const issue of issues) assert.match(issue.message, /"target"/);
  }
});

test("a declared bound is kept, and only a fact an interface shows needs one", () => {
  assert.equal(fact({ description: "", longest: 39 }).longest, 39);
  assert.equal(fact({ description: "" }).longest, undefined);
  for (const longest of [1, 39]) {
    const { issues } = validate(boundedTarget(longest));
    assert.deepEqual(
      issues.filter((issue) => issue.severity === "error"),
      [],
    );
  }
});

test("two parts that bound the same shown fact differently do not compose", () => {
  const part = (longest: number) =>
    fragment({
      id: `part-${longest}`,
      facts: {
        account: fact({
          description: "",
          value: of<string>(),
          observable: true,
          longest,
        }),
      },
      operators: {
        [`make-${longest}`]: operator({
          description: "",
          establishes: ["account"],
          actor: "machine",
          idempotent: true,
          outcomes: { made: established("") },
        }),
      },
    });
  const whole = { id: "whole", title: "whole", goal: ["account"] } as const;
  assert.throws(
    () => compose(whole, part(39), part(254)),
    (error: unknown) =>
      error instanceof CeremonyDefinitionError &&
      error.issues.some(
        (issue) =>
          issue.rule === "compose-fact" && issue.subject === "fact account",
      ),
  );
});
