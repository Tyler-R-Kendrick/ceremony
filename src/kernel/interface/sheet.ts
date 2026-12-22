/**
 * The layout of one ceremony interface, and the rules it must keep.
 *
 * A human step's interface (title, body, fields, actions) is laid out by one
 * straight-line program in the container's width, the reader's font scale, the
 * most a character of the page's font takes, the least a character of a full
 * line of the body takes on average, and the length of each value it shows. The copy is the interface's own, so its lengths are constants of the
 * program; a shown value's length is an input, from nothing up to the longest
 * its fact declares. The rules below are quantities that must never go
 * negative; they are proved for every width, scale, font and length in the
 * stated range, not sampled.
 */
import { isBound, type InterfaceSpec } from "../ceremony.js";
import { exact } from "./algebras.js";
import { prove, type Domain, type Proof } from "./prove.js";
import { run, slice, Tape, type Ref } from "./tape.js";

export interface BoxRefs {
  readonly x: Ref;
  readonly y: Ref;
  readonly width: Ref;
  readonly height: Ref;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Rule {
  readonly name: string;
  /** What breaks for a person when the quantity goes negative. */
  readonly harm: string;
  readonly quantity: Ref;
}

export interface SheetLayout {
  readonly tape: Tape;
  readonly boxes: Readonly<Record<string, BoxRefs>>;
  /**
   * Every box once, in the order a page puts them in its document, which is
   * the order Tab and a screen reader go through them.
   */
  readonly order: readonly string[];
  readonly height: Ref;
  readonly rules: readonly Rule[];
  readonly domain: Domain;
}

export interface SheetOptions {
  /** Let an action's label wrap inside its button. Off shows why it must. */
  readonly wrapActions?: boolean;
  /** For each fact the interface shows, the most characters its value takes. */
  readonly longest?: Readonly<Record<string, number>>;
  /** Give a shown value the lines it needs. Off shows why it must. */
  readonly wrapShown?: boolean;
  /** Place the primary action before the others. Off shows why it must be. */
  readonly primaryFirst?: boolean;
  /** Put actions in the document as they are placed. Off, as they are declared. */
  readonly tabAsPlaced?: boolean;
  /** Keep a line of body text short enough to follow. Off shows why it must be. */
  readonly limitBody?: boolean;
  /**
   * Make each action in a row as wide as its label. Off, they get equal shares
   * of the row and one height, and a label that wraps leaves the baseline.
   */
  readonly fitActions?: boolean;
  readonly domain?: Domain;
}

/**
 * Narrowest phone to a wide desktop column; default text size to doubled.
 *
 * `advance` is the most one character takes, its letter spacing included, as a
 * share of the font size. The renderer measures it: only it knows the font. A
 * line that holds a count of the widest character holds that count of any, so
 * the model never fits more on a line than the browser does. The range goes
 * from a narrow fixed-width font to the percent sign of a bold Verdana.
 *
 * `narrow` is the least a character takes on average over any `MEASURE + 1`
 * characters in a row of the body, as a share of the font size. The renderer
 * measures that too: it depends on the words as well as the font. A line of so
 * many characters is at least so many times this wide, so a body narrower than
 * that never has one. The range goes from a line of nothing but the letter i to
 * a wide fixed-width font. Where a line takes more than the range allows, the
 * top of the range is a safe number to give: the body is only narrower.
 */
export const SHEET_DOMAIN: Domain = {
  width: [320, 1280],
  scale: [1, 2],
  advance: [0.5, 1.3],
  narrow: [0.2, 0.8],
};

const GUTTER = 16;
const TARGET = 44;
/**
 * The sizes the layout counts on and a page has to draw, in pixels at the
 * default text size. A page writes its styles from these, so what is drawn and
 * what is proved have one source. Every other text box has no padding, border
 * or margin.
 */
export const SHEET_STYLE = {
  /** Font size of the title; it grows with the text scale. */
  titleFont: 20,
  /** Font size of all other text; it grows with the text scale. */
  bodyFont: 16,
  /** Height of a line, as a multiple of its font size. */
  line: 1.5,
  /** On each side of a label, the same at every text scale. */
  button: { paddingInline: 16, paddingBlock: 9, border: 1 },
  /**
   * A field's control. It is never lower than `height`, and that much times
   * the text scale where the text is larger. `gap` is the space above it.
   */
  control: { height: TARGET, gap: 4 },
} as const;
/** Space the layout leaves between neighbours. */
const GAP = 8;
/** Space the rules insist on: less than the layout leaves, so rounding cannot break a rule. */
const CLEARANCE = 4;
/** Distance from either edge the rules insist on; the layout leaves `GUTTER`. */
const EDGE = GUTTER - CLEARANCE;
/** Every rule holds to within this much of a pixel. */
export const TOLERANCE = 1 / 64;
/** The most characters on one line of body text. */
export const MEASURE = 75;
/** The smallest phone screen the primary action is to be reached on. */
const SCREEN = { width: 320, height: 568 };
/** An interface whose content ends by here must show its primary action there. */
const SCREEN_CONTENT = 400;
/** How far apart two baselines may be and still look like one. */
const LEVEL = 0.2;
/** Room a line must have to spare before the model trusts the text to fit on it. */
const SPARE = 0.5;

/**
 * Lines a browser needs for `words` when `capacity` whole characters fit on a
 * line. It breaks at spaces and, as browsers do, after a hyphen or a slash
 * inside a word; a piece longer than a line is broken wherever the line ends.
 */
export function wrappedLines(words: string, capacity: number): number {
  let lines = 1;
  let used = 0;
  for (const word of words.split(/\s+/).filter((part) => part.length > 0)) {
    const pieces = word.match(/[^-/]*[-/]+|[^-/]+/g) ?? [word];
    pieces.forEach((piece, index) => {
      // A space goes before a word, never before a later piece of one.
      const gap = index === 0 && used > 0 ? 1 : 0;
      let rest = piece.length;
      if (used > 0 && used + gap + rest > capacity) {
        lines += 1;
        used = 0;
      } else {
        used += gap;
      }
      while (used + rest > capacity) {
        rest -= capacity - used;
        lines += 1;
        used = 0;
      }
      used += rest;
    });
  }
  return lines;
}

/**
 * For each line count, the fewest characters per line at which `words` fits
 * in that many lines. The line count is then a sum of steps over the room.
 */
export function wrapThresholds(words: string, most: number): number[] {
  const thresholds: number[] = [];
  const longest = Math.max(1, words.length);
  for (let count = 1; count < most; count += 1) {
    let capacity = 1;
    while (capacity < longest && wrappedLines(words, capacity) > count) {
      capacity += 1;
    }
    thresholds.push(capacity);
  }
  return thresholds;
}
const { titleFont: TITLE_FONT, bodyFont: BODY_FONT, line: LINE } = SHEET_STYLE;
/** What a button takes beside its label, both sides together. */
const BUTTON_SIDES =
  2 * (SHEET_STYLE.button.paddingInline + SHEET_STYLE.button.border);
/** What a button takes above and below its label, together. */
const BUTTON_ENDS =
  2 * (SHEET_STYLE.button.paddingBlock + SHEET_STYLE.button.border);

export function sheetLayout(
  spec: InterfaceSpec,
  options: SheetOptions = {},
): SheetLayout {
  const wrapActions = options.wrapActions ?? true;
  const wrapShown = options.wrapShown ?? true;
  const primary = spec.actions.find(({ emphasis }) => emphasis === "primary");
  /** The actions from left to right in a row, or from top to bottom. */
  const placed =
    primary === undefined || !(options.primaryFirst ?? true)
      ? spec.actions
      : [primary, ...spec.actions.filter((action) => action !== primary)];
  const shown = (spec.shows ?? []).map((fact) => {
    const longest = options.longest?.[fact];
    if (!isBound(longest)) {
      throw new RangeError(
        `the interface shows "${fact}" and is given no longest value for it`,
      );
    }
    return { fact, longest };
  });
  const domain: Domain = {
    ...SHEET_DOMAIN,
    ...options.domain,
    ...Object.fromEntries(
      shown.map(({ fact, longest }) => [`length:${fact}`, [0, longest]]),
    ),
  };
  const [narrowest] = domain.width as readonly [number, number];
  const [smallest, largest] = domain.scale as readonly [number, number];
  const [thinnest, widest] = domain.advance as readonly [number, number];
  const [leastNarrow] = domain.narrow as readonly [number, number];
  const t = new Tape();
  const width = t.input("width");
  const scale = t.input("scale");
  const advance = t.input("advance");
  const narrow = t.input("narrow");
  /** The most a character takes, in pixels, for each pixel of unscaled font size. */
  const em = t.mul(advance, scale);
  const rules: Rule[] = [];
  const boxes: Record<string, BoxRefs> = {};

  const pad = t.affine(t.step(t.affine(width, 1, -480)), 8, GUTTER);
  const content = t.sum([
    [1, width],
    [-2, pad],
  ]);
  const smallestContent = narrowest - 2 * GUTTER;

  /** Characters sure to fit on a line of `room` pixels when each takes `each`. */
  const holds = (room: number, each: number): number =>
    Math.max(1, Math.floor((room - SPARE) / each));

  /**
   * Lines `words` needs in `room`, wrapping at spaces as a browser does. The
   * copy is fixed, so for each line count there is a least room in which it
   * fits, and the count is one step per such threshold. `fewest` is a number
   * of characters that fit on a line everywhere in the range.
   */
  const lines = (
    words: string,
    font: number,
    room: Ref,
    fewest: number,
  ): Ref => {
    const most = wrappedLines(words, fewest);
    const steps = wrapThresholds(words, most).map(
      (capacity) =>
        [
          1,
          t.step(
            t.sum(
              [
                [capacity * font, em],
                [-1, room],
              ],
              SPARE,
            ),
          ),
        ] as const,
    );
    return t.sum(steps, 1);
  };

  const text = (
    name: string,
    words: string,
    font: number,
    top: Ref,
    room: Ref = content,
    fewest: number = holds(smallestContent, font * widest * largest),
  ): BoxRefs => {
    const box: BoxRefs = {
      x: pad,
      y: top,
      width: room,
      height: t.mul(
        lines(words, font, room, fewest),
        t.affine(scale, LINE * font),
      ),
    };
    boxes[name] = box;
    return box;
  };

  const bottom = (box: BoxRefs): Ref => t.add(box.y, box.height);
  const below = (upper: BoxRefs, gap: number): Ref =>
    t.affine(bottom(upper), 1, gap);
  const order: [string, BoxRefs][] = [];

  const title = text("title", spec.title, TITLE_FONT, pad);
  order.push(["title", title]);
  let last = title;
  if (spec.body.length > 0) {
    /** The least a character of a full line takes on average, in pixels. */
    const counted = t.affine(t.mul(narrow, scale), BODY_FONT);
    const limited = t.min(content, t.affine(counted, MEASURE));
    last =
      (options.limitBody ?? true)
        ? text(
            "body",
            spec.body,
            BODY_FONT,
            below(last, GAP),
            limited,
            Math.min(
              holds(smallestContent, BODY_FONT * widest * largest),
              // The limit and the text grow together with the scale, so the
              // pixels to spare weigh the most at the smallest.
              holds(
                MEASURE * leastNarrow * BODY_FONT * smallest,
                BODY_FONT * widest * smallest,
              ),
            ),
          )
        : text("body", spec.body, BODY_FONT, below(last, GAP));
    order.push(["body", last]);
    rules.push({
      name: `body lines are at most ${MEASURE} characters`,
      harm: "a line is so long that the eye loses the start of the next",
      quantity:
        spec.body.length <= MEASURE
          ? t.constant(MEASURE - spec.body.length)
          : // Less room than any line of one character more takes.
            t.less(t.affine(counted, MEASURE + 1, -SPARE), last.width),
    });
  }

  /**
   * A shown value breaks anywhere, so `k` lines hold `k` times the whole
   * characters that fit on one. The layout counts on less than that: the room
   * over the advance, less one. The value is given a line past `k` where its
   * length reaches `k` times what the layout counts on.
   */
  const surePerLine = t.sum(
    [
      [1, content],
      [-BODY_FONT, em],
    ],
    -SPARE,
  );
  const fewestPerLine = Math.max(
    1,
    (smallestContent - SPARE) / (BODY_FONT * widest * largest) - 1,
  );
  for (const { fact, longest } of shown) {
    const name = `shows:${fact}`;
    const length = t.input(`length:${fact}`);
    const taken = t.affine(t.mul(length, em), BODY_FONT);
    const most = Math.floor(longest / fewestPerLine + 1e-6) + 1;
    /** For each `k` up to `most`: zero or more where `k` lines are too few. */
    const beyond = Array.from({ length: most }, (_, index) =>
      t.sum([
        [1, taken],
        [-(index + 1), surePerLine],
      ]),
    );
    const steps = beyond.map((over) => [1, t.step(over)] as const);
    const count = wrapShown ? t.sum(steps.slice(0, -1), 1) : t.constant(1);
    // The rule counts one line past `most`, so it also proves that `most`
    // lines are enough for the longest value.
    const need = t.sum(steps, 1);
    // The room `k` lines are sure to have for whole characters, less what the
    // value takes: a line can leave almost one character's room empty at its
    // end, and never more. Stated from the width, the font and the length, it
    // must be zero or more wherever `beyond` is negative, which holds where
    // the two add up to zero or more.
    const spare = beyond
      .map((over, index) =>
        t.sum([
          [index + 1, content],
          [-(index + 1) * BODY_FONT, em],
          [-BODY_FONT, t.mul(length, em)],
          [1, over],
        ]),
      )
      .reduce((least, room) => t.min(least, room));
    const box: BoxRefs = {
      x: pad,
      y: below(last, GAP),
      width: content,
      height: t.mul(count, t.affine(scale, LINE * BODY_FONT)),
    };
    boxes[name] = box;
    order.push([name, box]);
    rules.push({
      name: `${name} holds its value`,
      harm: `the value of "${fact}" is cut off`,
      quantity: t.sub(count, need),
    });
    rules.push({
      name: `${name} is given its next line in time`,
      harm: `the value of "${fact}" is cut off at the end of a full line`,
      quantity: spare,
    });
    last = box;
  }

  const { height: controlHeight, gap: controlGap } = SHEET_STYLE.control;
  const control = t.max(
    t.constant(controlHeight),
    t.affine(scale, controlHeight),
  );
  for (const field of spec.fields ?? []) {
    // The label wraps like any other text; the control sits under it.
    const label = t.mul(
      lines(
        field.label,
        BODY_FONT,
        content,
        holds(smallestContent, BODY_FONT * widest * largest),
      ),
      t.affine(scale, LINE * BODY_FONT),
    );
    const box: BoxRefs = {
      x: pad,
      y: below(last, 2 * GAP),
      width: content,
      height: t.sum(
        [
          [1, label],
          [1, control],
        ],
        controlGap,
      ),
    };
    boxes[`field:${field.name}`] = box;
    order.push([`field:${field.name}`, box]);
    rules.push({
      name: `field ${field.name} is tall enough to hit`,
      harm: "the field is too small to tap",
      quantity: t.affine(control, 1, -TARGET),
    });
    last = box;
  }

  // Two characters more than the label, so one line is never a tight fit.
  const natural = placed.map((action) =>
    t.max(
      t.affine(em, (action.label.length + 2) * BODY_FONT, BUTTON_SIDES),
      t.constant(TARGET),
    ),
  );
  const gaps = GAP * (placed.length - 1);
  const needed = t.sum(
    natural.map((size) => [1, size] as const),
    gaps,
  );
  /** What a row of the actions leaves free of the column; negative where they do not fit. */
  const free = t.sub(content, needed);
  const inline = t.step(free);
  const top = below(last, 3 * GAP);
  const fitActions = options.fitActions ?? true;
  const share = t.affine(content, 1 / placed.length, -gaps / placed.length);
  // A row holds every label and two characters more for each, so an equal
  // share of it holds at least the average label and two characters.
  const averageLabel =
    placed.reduce((sum, { label }) => sum + label.length, 0) / placed.length;

  /**
   * The actions laid out one way: side by side, or stacked. Both are computed
   * and blended by the breakpoint. Each rule is stated per arrangement and
   * blended once, so near the breakpoint it has to hold for both, and a bound
   * never mixes the position of one arrangement with the size of the other.
   */
  const arrange = (
    sideBySide: boolean,
  ): {
    readonly boxes: BoxRefs[];
    readonly counts: Ref[];
    readonly needs: Ref[];
  } => {
    const arranged: BoxRefs[] = [];
    /** Lines each button is given. */
    const counts: Ref[] = [];
    /** Lines each label needs. */
    const needs: Ref[] = [];
    let x = pad;
    let y = top;
    placed.forEach((action, index) => {
      const actionWidth = !sideBySide
        ? content
        : fitActions
          ? (natural[index] as Ref)
          : share;
      // Side by side a button is its label and two characters wide, so the
      // label needs one line; stacked, it wraps in the column's width.
      const need = lines(
        action.label,
        BODY_FONT,
        t.affine(actionWidth, 1, -BUTTON_SIDES),
        sideBySide
          ? // The room and the label grow together with the font, so the
            // pixels to spare weigh the most in the smallest.
            holds(
              ((fitActions ? action.label.length : averageLabel) + 2) *
                BODY_FONT *
                thinnest *
                smallest,
              BODY_FONT * thinnest * smallest,
            )
          : holds(smallestContent - BUTTON_SIDES, BODY_FONT * widest * largest),
      );
      const count = wrapActions ? need : t.constant(1);
      needs.push(need);
      const height = t.max(
        t.constant(TARGET),
        t.add(
          t.mul(count, t.affine(scale, LINE * BODY_FONT)),
          t.constant(BUTTON_ENDS),
        ),
      );
      arranged.push({ x, y, width: actionWidth, height });
      counts.push(count);
      if (sideBySide)
        x = t.sum(
          [
            [1, x],
            [1, actionWidth],
          ],
          GAP,
        );
      else
        y = t.sum(
          [
            [1, y],
            [1, height],
          ],
          GAP,
        );
    });
    if (sideBySide && !fitActions) {
      const height = arranged
        .map((box) => box.height)
        .reduce((tallest, each) => t.max(tallest, each));
      return {
        boxes: arranged.map((box) => ({ ...box, height })),
        counts,
        needs,
      };
    }
    return { boxes: arranged, counts, needs };
  };
  const beside = arrange(true);
  const stacked = arrange(false);
  const either = (quantity: (arrangement: typeof beside) => Ref): Ref =>
    t.blend(inline, quantity(beside), quantity(stacked));

  const actionBoxes: BoxRefs[] = placed.map((action, index) => {
    const pick = (side: keyof BoxRefs): Ref =>
      either((arrangement) => (arrangement.boxes[index] as BoxRefs)[side]);
    const box: BoxRefs = {
      x: pick("x"),
      y: pick("y"),
      width: pick("width"),
      height: pick("height"),
    };
    boxes[`action:${action.id}`] = box;
    const own = (arrangement: typeof beside): BoxRefs =>
      arrangement.boxes[index] as BoxRefs;
    rules.push(
      {
        name: `action ${action.id} is wide enough to hit`,
        harm: "the button is too narrow to tap",
        quantity: either((m) => t.affine(own(m).width, 1, -TARGET)),
      },
      {
        name: `action ${action.id} is tall enough to hit`,
        harm: "the button is too short to tap",
        quantity: either((m) => t.affine(own(m).height, 1, -TARGET)),
      },
      {
        name: `action ${action.id} holds its label`,
        harm: `the label "${action.label}" is cut off`,
        quantity: either((m) =>
          t.sub(m.counts[index] as Ref, m.needs[index] as Ref),
        ),
      },
      {
        name: `action ${action.id} keeps the left gutter`,
        harm: "the button touches or leaves the left edge",
        quantity: either((m) => t.affine(own(m).x, 1, -EDGE)),
      },
      {
        name: `action ${action.id} keeps the right gutter`,
        harm: "the button touches or leaves the right edge",
        quantity: either((m) => {
          const left = t.sum(
            [
              [1, width],
              [-1, own(m).x],
              [-1, own(m).width],
            ],
            -EDGE,
          );
          // A row is drawn only where `free` is not negative, and there
          // `free` is its own ReLU. In its place the ReLU says so to the
          // prover, which otherwise has to find it out along the whole edge
          // between a row that fits and one that does not.
          return m === beside && fitActions
            ? t.sum([
                [1, left],
                [-1, free],
                [1, t.relu(free)],
              ])
            : left;
        }),
      },
    );
    if (index > 0) {
      rules.push({
        name: `action ${action.id} clears action ${placed[index - 1]?.id}`,
        harm: "two buttons overlap or touch",
        quantity: t.blend(
          inline,
          t.sum(
            [
              [1, own(beside).x],
              [-1, (beside.boxes[index - 1] as BoxRefs).x],
              [-1, (beside.boxes[index - 1] as BoxRefs).width],
            ],
            -CLEARANCE,
          ),
          t.sum(
            [
              [1, own(stacked).y],
              [-1, (stacked.boxes[index - 1] as BoxRefs).y],
              [-1, (stacked.boxes[index - 1] as BoxRefs).height],
            ],
            -CLEARANCE,
          ),
        ),
      });
      // A button centres its label, so the first line of a label is as far
      // down as half the room the label leaves in its button.
      const textTop = (at: number): Ref =>
        t.sum([
          [1, (beside.boxes[at] as BoxRefs).y],
          [0.5, (beside.boxes[at] as BoxRefs).height],
          [(-LINE * BODY_FONT) / 2, t.mul(beside.needs[at] as Ref, scale)],
        ]);
      const lower = t.sub(textTop(index), textTop(index - 1));
      rules.push({
        name: `action ${action.id} shares a baseline with action ${placed[index - 1]?.id}`,
        harm: "the labels of buttons in a row sit at different heights",
        // Stacked buttons are in no row.
        quantity: t.blend(
          inline,
          t.affine(t.max(lower, t.affine(lower, -1)), -1, LEVEL),
          t.constant(LEVEL),
        ),
      });
    }
    return box;
  });

  if (primary !== undefined) {
    const reached = actionBoxes[placed.indexOf(primary)] as BoxRefs;
    const onScreen = t.affine(bottom(reached), -1, SCREEN.height);
    const tooLong = t.affine(bottom(last), 1, -SCREEN_CONTENT);
    rules.push({
      name: `action ${primary.id} is reachable without scrolling`,
      harm: `a person with a ${SCREEN.width} by ${SCREEN.height} screen does not see the main button`,
      // Zero or more where the button ends on the screen, where the content is
      // too long for this to be asked, and where the page is wider than the
      // screen by a pixel or more.
      // The mean of two numbers is never more than the larger, so it changes no
      // value. It tells the prover what the two have in common: where the
      // content ends cancels out, and only the height of the button is left.
      quantity: t.max(
        t.max(
          t.max(onScreen, tooLong),
          t.affine(t.add(onScreen, tooLong), 0.5),
        ),
        t.affine(width, 1, -SCREEN.width - 1),
      ),
    });
  }

  const tabbed = (options.tabAsPlaced ?? true) ? placed : spec.actions;
  const inOrder = [
    ...order.map(([name]) => name),
    ...tabbed.map(({ id }) => `action:${id}`),
  ];
  // From one control to the next, in the order Tab reaches them: to the right
  // within a row of actions, and down everywhere else.
  const stops = [
    ...(spec.fields ?? []).map((field) => {
      const box = boxes[`field:${field.name}`] as BoxRefs;
      return {
        name: `field:${field.name}`,
        row: false,
        beside: box,
        stacked: box,
      };
    }),
    ...tabbed.map((action) => {
      const at = placed.indexOf(action);
      return {
        name: `action:${action.id}`,
        row: true,
        beside: beside.boxes[at] as BoxRefs,
        stacked: stacked.boxes[at] as BoxRefs,
      };
    }),
  ];
  stops.slice(1).forEach((to, index) => {
    const from = stops[index] as (typeof stops)[number];
    const down = (upper: BoxRefs, lower: BoxRefs): Ref =>
      t.sub(lower.y, bottom(upper));
    rules.push({
      name: `${to.name} follows ${from.name} in reading order`,
      harm: "Tab jumps back over what a person has yet to read",
      quantity: t.blend(
        inline,
        from.row && to.row
          ? t.sum([
              [1, to.beside.x],
              [-1, from.beside.x],
              [-1, from.beside.width],
            ])
          : down(from.beside, to.beside),
        down(from.stacked, to.stacked),
      ),
    });
  });

  for (const [name, box] of order) {
    rules.push(
      {
        name: `${name} keeps the left gutter`,
        harm: `${name} touches or leaves the left edge`,
        quantity: t.affine(box.x, 1, -EDGE),
      },
      {
        name: `${name} keeps the right gutter`,
        harm: `${name} touches or leaves the right edge`,
        quantity: t.less(t.sub(width, box.x, -EDGE), box.width),
      },
    );
  }
  for (let i = 1; i < order.length; i += 1) {
    const [upperName, upper] = order[i - 1] as [string, BoxRefs];
    const [lowerName, lower] = order[i] as [string, BoxRefs];
    rules.push({
      name: `${lowerName} starts below ${upperName}`,
      harm: `${lowerName} overlaps ${upperName}`,
      quantity: t.sum(
        [
          [1, lower.y],
          [-1, bottom(upper)],
        ],
        -CLEARANCE,
      ),
    });
  }
  const first = actionBoxes[0];
  if (first !== undefined) {
    rules.push({
      name: "actions start below the content",
      harm: "the first button overlaps the content",
      quantity: t.sum(
        [
          [1, first.y],
          [-1, bottom(last)],
        ],
        -CLEARANCE,
      ),
    });
  }
  let lowest = bottom(last);
  for (const box of actionBoxes) lowest = t.max(lowest, bottom(box));
  const height = t.add(lowest, pad);
  return {
    tape: t,
    boxes,
    order: inOrder,
    height,
    rules: rules.map((rule) => ({
      ...rule,
      quantity: t.shift(rule.quantity, TOLERANCE),
    })),
    domain,
  };
}

export interface Measured {
  readonly boxes: Readonly<Record<string, Box>>;
  readonly height: number;
}

/**
 * Where everything goes at one width, one scale, one `advance` and one `narrow`
 * measured from the font and the body, and one `length:<fact>` for each value
 * shown: what the renderer draws. A renderer that states no `advance` gets the
 * widest one proved: room is left over, and no text is cut off. One that states
 * no `narrow` gets the least: the body is narrow, and no line is too long.
 */
export function measure(
  layout: SheetLayout,
  at: Readonly<Record<string, number>> & {
    readonly width: number;
    readonly scale: number;
    readonly advance?: number;
    readonly narrow?: number;
  },
): Measured {
  const [, widest] = layout.domain.advance as readonly [number, number];
  const [least] = layout.domain.narrow as readonly [number, number];
  const values = run(layout.tape, exact, {
    advance: widest,
    narrow: least,
    ...at,
  });
  const read = (ref: Ref): number => values[ref] as number;
  return {
    height: read(layout.height),
    boxes: Object.fromEntries(
      Object.entries(layout.boxes).map(([name, box]) => [
        name,
        {
          x: read(box.x),
          y: read(box.y),
          width: read(box.width),
          height: read(box.height),
        },
      ]),
    ),
  };
}

export type SheetProof =
  | {
      readonly status: "proved";
      readonly rules: number;
      readonly boxes: number;
    }
  | {
      readonly status: "refuted";
      readonly rule: Rule;
      readonly at: Readonly<Record<string, number>>;
      readonly value: number;
    }
  | {
      readonly status: "undecided";
      readonly rule: Rule;
      readonly within: Domain;
    };

/**
 * Every rule, for every width, scale, font and length in the layout's range.
 *
 * The lines of a shown value move everything under it by the same amount, so
 * its length cancels out of every rule but its own. Rules that rest on the
 * same inputs are proved together, over the range of those inputs alone.
 */
export function proveSheet(layout: SheetLayout): SheetProof {
  const groups = new Map<string, Rule[]>();
  for (const rule of layout.rules) {
    const inputs = [...slice(layout.tape, [rule.quantity]).tape.inputs.keys()];
    const key = JSON.stringify(inputs.sort());
    groups.set(key, [...(groups.get(key) ?? []), rule]);
  }
  let boxes = 0;
  let undecided: SheetProof | undefined;
  for (const rules of groups.values()) {
    const { tape, wanted } = slice(
      layout.tape,
      rules.map((rule) => rule.quantity),
    );
    const proof: Proof = prove(
      tape,
      wanted,
      Object.fromEntries(
        Object.entries(layout.domain).filter(([name]) => tape.inputs.has(name)),
      ),
    );
    boxes += proof.boxes;
    if (proof.status === "proved") continue;
    const rule = rules[proof.quantity] as Rule;
    if (proof.status === "refuted") {
      // An input the rule does not rest on may be anything in its range.
      const least = Object.entries(layout.domain).map(
        ([name, [lo]]) => [name, lo] as const,
      );
      let at = { ...Object.fromEntries(least), ...proof.at };
      let value = proof.value;
      // Where the rule is broken for the least value of an input too, that is
      // the case to show: a phone rather than a wide window.
      for (const [name, lo] of least) {
        const simpler = { ...at, [name]: lo };
        const found = run(layout.tape, exact, simpler)[rule.quantity] as number;
        if (found >= 0) continue;
        at = simpler;
        value = found;
      }
      return { status: "refuted", rule, at, value };
    }
    undecided ??= {
      status: "undecided",
      rule,
      within: { ...layout.domain, ...proof.within },
    };
  }
  return undecided ?? { status: "proved", rules: layout.rules.length, boxes };
}
