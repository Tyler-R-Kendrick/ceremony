/**
 * What the proof of a whole layout covers: every rule, over the whole of
 * every range the layout names, and what it answers when a rule fails only
 * at one end of a range or cannot be settled. Then the lines of a shown value
 * at the lengths and widths where one character more needs another line.
 *
 * Last, the four rules a layout can break while every box is in bounds and
 * apart from the others: tab order is reading order, the primary action is on
 * the first screen of the smallest phone, a line of body text is no longer
 * than a person can follow, and buttons in a row share a baseline. What each
 * means is judged here from the boxes alone, and compared with its rule.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { InterfaceSpec } from "../../src/kernel/index.js";
import type { Domain } from "../../src/kernel/interface/prove.js";
import {
  measure,
  proveSheet,
  SHEET_DOMAIN,
  sheetLayout,
  wrappedLines,
  type Box,
  type SheetLayout,
  type SheetOptions,
} from "../../src/kernel/interface/sheet.js";
import { exact } from "../../src/kernel/interface/algebras.js";
import { run, Tape, type Ref } from "../../src/kernel/interface/tape.js";
import { buttonSides, options } from "./support.js";

const DOMAIN: Domain = {
  ...SHEET_DOMAIN,
  "length:address": [0, 39],
  "length:code": [0, 9],
};

/** What a character takes in a fixed-width font, as a share of its size. */
const FIXED = 0.62;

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
  return {
    tape,
    boxes: {},
    order: [],
    height: tape.constant(0),
    rules,
    domain: DOMAIN,
  };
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
  for (const [scale, em] of [1, 1.25, 1.5, 1.75, 2].flatMap((scale) =>
    [0.55, FIXED, 0.9, 1.15].map((em) => [scale, em] as const),
  )) {
    const advance = em * 16 * scale;
    for (let perLine = 7; perLine < 130; perLine += 1) {
      const room = (perLine + 1) * advance - 0.01;
      // The gutters are 16 wide on a phone and 24 on anything wider.
      const width = room + 32 < 480 ? room + 32 : room + 48;
      if (width < 320 || width > 1280) continue;
      for (let full = 1; full * perLine < longest; full += 1) {
        const { boxes } = measure(layout, {
          width,
          scale,
          advance: em,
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

/** The smallest phone screen the primary action is to be reached on. */
const SCREEN = { width: 320, height: 568 };
/** An interface whose title, body, values and fields end by here must fit it. */
const CONTENT = 400;
/** The most characters on one line of body text. */
const MEASURE = 75;
/**
 * The layout's input `narrow`: the least a character takes on average over any
 * 76 characters in a row of the body, as a share of the font size. Only the
 * page can measure it, as it does `advance`. A line of 76 characters is at
 * least 76 times this wide, so a narrower body holds no more than 75, whatever
 * the font. In a fixed-width font it is `advance`; in a proportional one it is
 * about half of that.
 */
const NARROW = [0.3, 0.45, FIXED, 0.8];

type Kind = "tab" | "reach" | "body" | "baseline";

/** How each rule is named, whatever the interface. */
const RULES: Readonly<Record<Kind, RegExp>> = {
  tab: /^(field|action):\S+ follows (field|action):\S+ in reading order$/,
  reach: /^action \S+ is reachable without scrolling$/,
  body: /^body lines are at most 75 characters$/,
  baseline: /^action \S+ shares a baseline with action \S+$/,
};
const KINDS = Object.keys(RULES) as Kind[];

/** How far above zero each kind of rule is at a point; below zero is broken. */
function quantities(
  layout: SheetLayout,
  at: Readonly<Record<string, number>>,
): Record<Kind, number> {
  const values = run(layout.tape, exact, at);
  const least = (kind: Kind): number =>
    Math.min(
      ...layout.rules
        .filter((rule) => RULES[kind].test(rule.name))
        .map((rule) => values[rule.quantity] as number),
    );
  return {
    tab: least("tab"),
    reach: least("reach"),
    body: least("body"),
    baseline: least("baseline"),
  };
}

type Verdict = "kept" | "broken" | "close";

/** A size against its limit; `close` where rounding could settle it either way. */
const verdict = (excess: number): Verdict =>
  Math.abs(excess) < 0.1 ? "close" : excess > 0 ? "broken" : "kept";

const inOneRow = (a: Box, b: Box): boolean =>
  a.y < b.y + b.height - 0.1 && b.y < a.y + a.height - 0.1;

/** Whether each rule is kept, from where the boxes are and nothing else. */
function judge(
  spec: InterfaceSpec,
  layout: SheetLayout,
  at: {
    readonly width: number;
    readonly scale: number;
    readonly advance: number;
    readonly narrow: number;
  },
): Record<Kind, Verdict> {
  const { boxes } = measure(layout, at);
  const box = (name: string): Box => {
    const found = boxes[name];
    assert.ok(found, `no box "${name}"`);
    return found;
  };
  const bottom = ({ y, height }: Box): number => y + height;

  assert.ok(layout.order, "the layout does not say in what order its boxes go");
  const stops = layout.order.filter((name) => /^(field|action):/.test(name));
  const outOfOrder = stops.slice(1).some((name, index) => {
    const from = box(stops[index] as string);
    const to = box(name);
    return inOneRow(from, to)
      ? to.x < from.x + from.width - 0.1
      : to.y < bottom(from) - 0.1;
  });

  const primary = spec.actions.find(({ emphasis }) => emphasis === "primary");
  const content = Math.max(
    ...Object.entries(boxes)
      .filter(([name]) => !name.startsWith("action:"))
      .map(([, each]) => bottom(each)),
  );
  const under = primary ? verdict(content - CONTENT) : "broken";
  const reach =
    under === "broken" || primary === undefined
      ? "kept"
      : verdict(bottom(box(`action:${primary.id}`)) - SCREEN.height);

  const character = at.narrow * 16 * at.scale;
  const perLine = Math.min(
    spec.body.length,
    boxes.body === undefined ? 0 : boxes.body.width / character,
  );

  const advance = at.advance * 16 * at.scale;
  /** A button centres its label; the first line's baseline moves with its top. */
  const textTop = (id: string, label: string, room: number): number => {
    const button = box(`action:${id}`);
    const lines = wrappedLines(
      label,
      Math.max(1, Math.floor((button.width - buttonSides() - room) / advance)),
    );
    return button.y + (button.height - lines * 1.5 * 16 * at.scale) / 2;
  };
  let baseline: Verdict = "kept";
  for (const one of spec.actions) {
    for (const other of spec.actions) {
      if (!inOneRow(box(`action:${one.id}`), box(`action:${other.id}`)))
        continue;
      const apart = [0, 1].map((room) =>
        verdict(
          Math.abs(
            textTop(one.id, one.label, room) -
              textTop(other.id, other.label, room),
          ) - 0.2,
        ),
      );
      const found = apart[0] === apart[1] ? (apart[0] as Verdict) : "close";
      if (baseline !== "broken" && found !== "kept") baseline = found;
    }
  }
  return {
    tab: outOfOrder ? "broken" : "kept",
    reach: reach !== "kept" && under === "close" ? "close" : reach,
    // 76 characters have to be more than fit, not merely 75 to fit.
    body: verdict(perLine - (MEASURE + 1)),
    baseline,
  };
}

/**
 * A primary action declared after the others, as a dialog that ends in its
 * main button declares it, under a body of more than one full line.
 */
const lastly: InterfaceSpec = {
  title: "Check the account",
  body: "GitHub installs the app on the account you chose before. Check its name, because it cannot be changed later.",
  fields: [{ name: "note", label: "Note", kind: "text" }],
  actions: [
    {
      id: "other",
      label: "Use another account",
      outcome: "no",
      emphasis: "secondary",
    },
    {
      id: "later",
      label: "Not now, remind me",
      outcome: "later",
      emphasis: "secondary",
    },
    { id: "go", label: "Install", outcome: "ok", emphasis: "primary" },
  ],
};

/** One long label beside short ones, so equal shares of a row do not fit it. */
const uneven: InterfaceSpec = {
  title: "Connect",
  body: "",
  actions: [
    { id: "go", label: "Go", outcome: "ok", emphasis: "primary" },
    {
      id: "other",
      label: "Connect with another provider",
      outcome: "no",
      emphasis: "secondary",
    },
  ],
};

const wide = { width: 1280, scale: 1, advance: FIXED, narrow: FIXED };

test("the primary action comes first wherever it is declared, the others keep their order, and the page is told the order", () => {
  const { order } = sheetLayout(lastly);
  assert.deepEqual(order, [
    "title",
    "body",
    "field:note",
    "action:go",
    "action:other",
    "action:later",
  ]);
  const { boxes } = measure(sheetLayout(lastly), wide);
  const at = (id: string): number => (boxes[`action:${id}`] as Box).x;
  assert.ok(at("go") < at("other") && at("other") < at("later"));
});

test("body text is as wide as 75 characters of its font allow and the page has room for, and no wider", () => {
  const layout = sheetLayout(lastly);
  for (const [scale, narrow] of [1, 1.5, 2].flatMap((scale) =>
    NARROW.map((narrow) => [scale, narrow] as const),
  )) {
    for (let width = 320; width <= 1280; width += 40) {
      const { boxes } = measure(layout, {
        width,
        scale,
        advance: Math.max(FIXED, narrow),
        narrow,
      });
      const body = boxes.body as Box;
      const column = boxes.title as Box;
      const drawn = `${body.width}px at ${width}, ${scale} and ${narrow}`;
      assert.equal(body.x, column.x);
      assert.ok(body.width < (MEASURE + 1) * narrow * 16 * scale, drawn);
      // A column of a few words would keep the rule and be no easier to read.
      const readable = 60 * narrow * 16 * scale;
      assert.ok(body.width >= Math.min(column.width, readable) - 0.1, drawn);
    }
  }
});

for (const [name, spec] of Object.entries({ lastly, uneven })) {
  test(`every rule is stated and proved for an interface with ${name === "lastly" ? "its primary action declared last" : "one label much longer than the other"}`, () => {
    const layout = sheetLayout(spec);
    const stated = layout.rules.map((rule) => rule.name);
    const count = (kind: Kind): number =>
      stated.filter((rule) => RULES[kind].test(rule)).length;
    assert.deepEqual(Object.fromEntries(KINDS.map((k) => [k, count(k)])), {
      tab: (spec.fields ?? []).length + spec.actions.length - 1,
      reach: 1,
      body: spec.body === "" ? 0 : 1,
      baseline: spec.actions.length - 1,
    });
    const proof = proveSheet(layout);
    assert.equal(
      proof.status,
      "proved",
      proof.status === "proved" ? "" : `${proof.rule.name}: ${proof.rule.harm}`,
    );
  });
}

/** For each rule, a layout someone might well draw that breaks that rule alone. */
const variants: Readonly<
  Record<
    Kind,
    {
      readonly drawn: string;
      readonly options: SheetOptions;
      readonly spec: InterfaceSpec;
    }
  >
> = {
  tab: {
    drawn: "the primary action moved first and tab order left as declared",
    options: { tabAsPlaced: false },
    spec: lastly,
  },
  reach: {
    drawn: "actions placed in the order they are declared",
    options: { primaryFirst: false },
    spec: lastly,
  },
  body: {
    drawn: "body text as wide as the column",
    options: { limitBody: false },
    spec: lastly,
  },
  baseline: {
    drawn:
      "side-by-side actions given equal shares of the row and stretched to one height",
    options: { fitActions: false },
    spec: uneven,
  },
};

for (const kind of KINDS) {
  const { drawn, options: variant, spec } = variants[kind];
  test(`the prover refutes ${drawn}`, () => {
    const layout = sheetLayout(spec, variant);
    const proof = proveSheet(layout);
    assert.ok(proof.status === "refuted", `${proof.status}, not refuted`);
    assert.match(proof.rule.name, RULES[kind]);
    assert.ok(proof.value < 0);
    // The witness is a real layout, and what is wrong with it can be seen.
    const at = {
      width: proof.at.width as number,
      scale: proof.at.scale as number,
      advance: proof.at.advance ?? FIXED,
      narrow: proof.at.narrow ?? FIXED,
    };
    assert.notEqual(judge(spec, layout, at)[kind], "kept");
  });
}

const words = (max: number, min = 1): fc.Arbitrary<string> =>
  fc
    .array(fc.integer({ min: 1, max: 9 }), { minLength: min, maxLength: max })
    .map((lengths) => lengths.map((size) => "x".repeat(size)).join(" "));

/** Any copy, any number of actions, the primary one declared anywhere. */
const anySpec: fc.Arbitrary<InterfaceSpec> = fc
  .record({
    title: words(5),
    body: fc.oneof(fc.constant(""), words(8), words(36, 16)),
    fields: fc.array(words(3), { maxLength: 2 }),
    labels: fc.array(words(5), { minLength: 1, maxLength: 4 }),
    // Past the last action: an interface with no primary one.
    primary: fc.nat({ max: 4 }),
    last: fc.boolean(),
  })
  .map(({ title, body, fields, labels, primary, last }) => ({
    title,
    body,
    fields: fields.map((label, index) => ({
      name: `f${index}`,
      label,
      kind: "text" as const,
    })),
    actions: labels.map((label, index) => ({
      id: `a${index}`,
      label,
      outcome: `o${index}`,
      emphasis:
        index === (last ? labels.length - 1 : primary)
          ? ("primary" as const)
          : "secondary",
    })),
  }));

/** The most a character takes, from a narrow fixed-width font to a wide bold one. */
const anyAdvance = fc.oneof(
  fc.constantFrom(0.55, FIXED, 1.15),
  fc.double({ min: 0.55, max: 1.15, noNaN: true }),
);

/** The least a character takes on average over a full line, from a condensed font up. */
const anyNarrow = fc.oneof(
  fc.constantFrom(...NARROW),
  fc.double({ min: 0.3, max: 0.8, noNaN: true }),
);

test("the proof covers full lines of narrow letters in a condensed font and of wide ones in a wide font", () => {
  for (const domain of [SHEET_DOMAIN, sheetLayout(lastly).domain]) {
    const range = domain.narrow;
    assert.ok(range, "the layout does not take what a full line takes");
    assert.ok(range[0] <= 0.3 && range[1] >= 0.8, range.join(" to "));
  }
  // A range no rule rests on would be covered and prove nothing.
  const layout = sheetLayout(lastly);
  const widths = [0.3, 0.8].map(
    (narrow) =>
      measure(layout, { ...wide, advance: 0.8, narrow }).boxes.body?.width ?? 0,
  );
  assert.ok((widths[0] as number) < (widths[1] as number), widths.join());
});

test("the proof covers what a character takes in every font from a narrow fixed-width one to a wide bold one", () => {
  for (const domain of [SHEET_DOMAIN, sheetLayout(lastly).domain]) {
    const range = domain.advance;
    assert.ok(range, "the layout is proved for one font: it takes no advance");
    assert.ok(range[0] <= 0.55 && range[1] >= 1.15, range.join(" to "));
  }
  // A range no rule rests on would be covered and prove nothing.
  const layout = sheetLayout(lastly);
  const heights = [0.55, 1.15].map(
    (advance) => measure(layout, { width: 320, scale: 2, advance }).height,
  );
  assert.ok((heights[0] as number) < (heights[1] as number), heights.join());
});

test("every text is given the lines it needs in a font of any width, and no more than a pixel less room would need", () => {
  const seen = { more: 0, fewer: 0 };
  fc.assert(
    fc.property(
      anySpec,
      fc.oneof(
        fc.constant(SCREEN.width),
        fc.double({ min: 320, max: 1280, noNaN: true }),
      ),
      fc.oneof(
        fc.constantFrom(1, 2),
        fc.double({ min: 1, max: 2, noNaN: true }),
      ),
      anyAdvance,
      anyNarrow,
      (spec, width, scale, advance, narrow) => {
        const { boxes } = measure(sheetLayout(spec), {
          width,
          scale,
          advance,
          narrow: Math.min(narrow, advance),
        });
        const line = 1.5 * 16 * scale;
        const control = Math.max(44, 44 * scale) + 4;
        const texts = [
          { name: "title", words: spec.title, size: 20, padding: 0, rest: 0 },
          { name: "body", words: spec.body, size: 16, padding: 0, rest: 0 },
          ...(spec.fields ?? []).map(({ name, label }) => ({
            name: `field:${name}`,
            words: label,
            size: 16,
            padding: 0,
            rest: control,
          })),
          ...spec.actions.map(({ id, label }) => ({
            name: `action:${id}`,
            words: label,
            size: 16,
            padding: buttonSides(),
            rest: 20,
          })),
        ];
        for (const { name, words: copy, size, padding, rest } of texts) {
          if (copy === "") continue;
          const box = boxes[name] as Box;
          const needed = (em: number, spare: number): number =>
            wrappedLines(
              copy,
              Math.max(
                1,
                Math.floor((box.width - padding - spare) / (em * size * scale)),
              ),
            );
          // A hair of room, so a line that fits exactly is not lost to rounding.
          const least = needed(advance, -1e-6);
          const most = needed(advance, 1);
          const at = `${name} at ${width}, ${scale} and ${advance}`;
          const lineHeight = (line * size) / 16;
          const height = (lines: number): number =>
            name.startsWith("action:")
              ? Math.max(44, lines * lineHeight + rest)
              : lines * lineHeight + rest;
          assert.ok(
            box.height >= height(least) - 0.01,
            `${at} needs ${least} lines and is ${box.height} high`,
          );
          assert.ok(
            box.height <= height(most) + 0.01,
            `${at} needs at most ${most} lines and is ${box.height} high`,
          );
          const fixed = needed(FIXED, -1e-6);
          if (least > fixed) seen.more += 1;
          if (least < fixed) seen.fewer += 1;
        }
      },
    ),
    { ...options, numRuns: Math.max(options.numRuns, 2_000) },
  );
  // Otherwise every font needed the lines a fixed-width one does.
  assert.ok(seen.more >= 100 && seen.fewer >= 20, JSON.stringify(seen));
});

test("each rule is negative exactly where the boxes show it broken, for any copy, order and variant", () => {
  const broken = { tab: 0, reach: 0, body: 0, baseline: 0 };
  fc.assert(
    fc.property(
      anySpec,
      fc.constantFrom(...KINDS, undefined),
      fc.oneof(
        { weight: 2, arbitrary: fc.constant(SCREEN.width) },
        {
          weight: 1,
          arbitrary: fc.double({ min: 320, max: 1280, noNaN: true }),
        },
        { weight: 1, arbitrary: fc.constant(1280) },
      ),
      fc.oneof(
        fc.constantFrom(1, 2),
        fc.double({ min: 1, max: 2, noNaN: true }),
      ),
      anyAdvance,
      anyNarrow,
      (spec, variant, width, scale, advance, narrow) => {
        const layout = sheetLayout(
          spec,
          variant === undefined ? {} : variants[variant].options,
        );
        const at = {
          width,
          scale,
          advance,
          narrow: Math.min(narrow, advance),
        };
        const found = judge(spec, layout, at);
        const stated = quantities(layout, at);
        for (const kind of KINDS) {
          // The screen is a phone's; at other widths nothing is asked of it.
          if (kind === "reach" && width !== SCREEN.width) continue;
          // Only copy too long for the screen can keep the primary action off
          // it, and no copy excuses the other three.
          if (variant === undefined && kind !== "reach") {
            assert.notEqual(found[kind], "broken", kind);
          }
          if (found[kind] === "broken") {
            broken[kind] += 1;
            assert.ok(stated[kind] < 0, `${kind} is broken: ${stated[kind]}`);
          }
          // The body rule keeps half a pixel to spare, which may be more than this.
          if (found[kind] === "kept" && kind !== "body") {
            assert.ok(stated[kind] >= 0, `${kind} is kept: ${stated[kind]}`);
          }
        }
      },
    ),
    { ...options, numRuns: Math.max(options.numRuns, 4_000) },
  );
  for (const kind of KINDS) {
    assert.ok(broken[kind] >= 10, `${kind} broken ${broken[kind]} times`);
  }
});
