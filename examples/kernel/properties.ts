/**
 * What must hold in the browser, whatever is clicked, typed or resized, and
 * whichever flow is on the page.
 *
 * Bombadil explores the harness on its own: it answers the ceremony's
 * interfaces, plays the environment (expires the token, removes the
 * installation, deletes the app, starts new runs, names new accounts), enlarges the text and
 * resizes the window. These properties are checked in every state it reaches.
 * The model checker proves the flow and the layout prover proves the
 * geometry; this checks that the pixels and the page obey what was proved.
 * `scripts/kernel-bombadil.mjs` explores every flow, and the font stacks of
 * `fonts.ts` between them, and all of this must hold in every one. What each
 * flow may show, and in which order, is in `flows.json`.
 */
import {
  always,
  eventually,
  next,
  now,
  type Formula,
} from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/browser";
import generated from "./flows.json" with { type: "json" };
import {
  isOfFlow,
  mayCome,
  settled,
  type FlowModels,
  type Seen,
} from "./transitions.ts"; // Bombadil finds no file by its built name.

export * from "@antithesishq/bombadil/browser/defaults";

const models = generated as FlowModels;

const page = extract((state) => {
  const body = state.document.body;
  const stage = state.document.querySelector("#stage");
  const origin = stage?.getBoundingClientRect() ?? { x: 0, y: 0 };
  const step = state.document.querySelector("ceremony-step");
  const html = state.document.documentElement.outerHTML;
  const copy = state.document.querySelector('[data-box="body"]');
  /** The most any character of an element's text takes, in pixels. */
  const widestOf = (element: Element): number => {
    const text = element.firstChild;
    const words = text?.textContent ?? "";
    let widest = 0;
    for (const character of new Set(words)) {
      const range = state.document.createRange();
      range.setStart(text as Node, words.indexOf(character));
      range.setEnd(text as Node, words.indexOf(character) + 1);
      widest = Math.max(widest, range.getBoundingClientRect().width);
    }
    return widest;
  };
  /** The most characters on one line of an element's text, as it is drawn. */
  const longestLineOf = (element: Element): number => {
    const text = element.firstChild;
    const words = text?.textContent ?? "";
    let longest = 0;
    let from = 0;
    let top = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < words.length; index += 1) {
      const range = state.document.createRange();
      range.setStart(text as Node, index);
      range.setEnd(text as Node, index + 1);
      // A space that ends a line may take no room and have no place.
      const rect = range.getClientRects()[0];
      if (rect === undefined || rect.top <= top + 2) continue;
      longest = Math.max(longest, words.slice(from, index).trim().length);
      from = index;
      top = rect.top;
    }
    return Math.max(longest, words.slice(from).trim().length);
  };
  return {
    /** The document is the harness's, and not one between two of its pages. */
    here: stage !== null,
    flow: body.dataset.flow ?? "",
    run: body.dataset.run ?? "",
    phase: body.dataset.phase ?? "",
    operator: body.dataset.operator ?? "",
    ending: body.dataset.ending ?? "",
    request: step?.getAttribute("data-request") ?? "",
    answered: step?.hasAttribute("data-answered") ?? false,
    windowWidth: state.window.innerWidth,
    pageWidth: state.document.documentElement.scrollWidth,
    leaked: ["PRIVATE-KEY-", "ghs_SECRET_", "manifest-code-"].some((marker) =>
      html.includes(marker),
    ),
    /** The most characters on one line of the body. */
    perLine: copy === null ? 0 : longestLineOf(copy),
    /**
     * The most the page told the layout a character takes, as a share of its
     * font size. Zero where it states no number, which no character keeps to.
     */
    counted: Number.parseFloat(stage?.getAttribute("data-advance") ?? "") || 0,
    /** The most a character takes in each piece of text, as a share of its font size. */
    advances: Array.from(
      state.document.querySelectorAll(
        "#stage h1, #stage p, #stage label, #stage button",
      ),
    ).map(
      (element) =>
        widestOf(element) /
        Number.parseFloat(state.window.getComputedStyle(element).fontSize),
    ),
    /** Where each control of the step is, in the order Tab reaches them. */
    stops: Array.from(
      state.document.querySelectorAll("#stage button, #stage input"),
    ).map((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return { left, right, top, bottom };
    }),
    boxes: Array.from(state.document.querySelectorAll("[data-box]")).map(
      (element) => {
        const el = element as HTMLElement;
        const rect = el.getBoundingClientRect();
        const proved = (el.dataset.model ?? "").split(",").map(Number);
        const drawn = [
          rect.x - origin.x,
          rect.y - origin.y,
          rect.width,
          rect.height,
        ];
        return {
          name: el.dataset.box ?? "",
          text: el.textContent ?? "",
          outside:
            stage === null ||
            rect.bottom > stage.getBoundingClientRect().bottom + 1 ||
            rect.right > stage.getBoundingClientRect().right + 1,
          off: Math.max(
            ...drawn.map((value, i) => Math.abs(value - (proved[i] ?? NaN))),
          ),
          spills:
            el.scrollHeight > el.clientHeight + 1 ||
            el.scrollWidth > el.clientWidth + 1,
        };
      },
    ),
    targets: Array.from(
      state.document.querySelectorAll("a, button, input"),
    ).map((element) => {
      const rect = element.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    }),
  };
});

/** Every box sits where the layout program, whose rules are proved, put it. */
export const drawnWhereProved = always(() =>
  page.current.boxes.every((box) => box.off <= 1),
);

/** Every box holds all of its text, whatever the font. */
export const textIsNeverCutOff = always(() =>
  page.current.boxes.every((box) => !box.spills),
);

/**
 * Every value the current interface shows is on the page, in a box of its own
 * that holds all of it, and is no longer than the bound its layout was proved
 * for.
 */
export const shownValuesAreNeverCutOff = always(() =>
  Object.entries(
    models[page.current.flow]?.shows[page.current.operator] ?? {},
  ).every(([fact, longest]) =>
    page.current.boxes.some(
      (box) =>
        box.name === `shows:${fact}` &&
        box.text.length > 0 &&
        box.text.length <= longest &&
        !box.spills &&
        !box.outside,
    ),
  ),
);

/**
 * No character of the real font is wider than the bound the page measured and
 * laid its text out for. With no bound stated, any text on the page breaks
 * this. That the bound is close to the font's widest and in the range of the
 * proof is checked in `tests/browser/kernel-harness.spec.ts`.
 */
export const noCharacterIsWiderThanMeasured = always(() => {
  const { counted, advances } = page.current;
  return advances.every((advance) => advance <= counted + 0.005);
});

/** A line of the body, as the browser draws it, is at most 75 characters. */
export const bodyLinesAreShortEnoughToFollow = always(
  () => page.current.perLine <= 75,
);

/** Tab goes right within a row and down everywhere else, never back. */
export const tabOrderIsReadingOrder = always(() =>
  page.current.stops.slice(1).every((to, index) => {
    const from = page.current.stops[index];
    if (from === undefined) return false;
    const inOneRow = to.top < from.bottom - 1 && from.top < to.bottom - 1;
    return inOneRow ? to.left >= from.right - 1 : to.top >= from.bottom - 1;
  }),
);

export const everyTargetCanBeHit = always(() =>
  page.current.targets.every(
    (target) => target.width >= 43.5 && target.height >= 43.5,
  ),
);

export const nothingSpillsSideways = always(
  () => page.current.pageWidth <= page.current.windowWidth,
);

export const noSecretReachesThePage = always(() => !page.current.leaked);

/**
 * The page says which flow it is on, and shows an interface that flow derives
 * or an ending it can come to, and nothing else.
 */
export const onlyDerivedInterfacesAndDeclaredEndings = always(() => {
  const { here, flow } = page.current;
  if (!here) return true;
  if (models[flow] === undefined) return false;
  const { operator, ending } = page.current;
  if (operator === "" && ending === "") return true;
  // Never both at once.
  return settled(page.current) && isOfFlow(models, page.current);
});

/** A page without the harness on it is one between two of its pages. */
export const theHarnessComesBack = always(
  now(() => !page.current.here).implies(
    eventually(() => page.current.here).within(10, "seconds"),
  ),
);

/**
 * Wait for what comes after `before`, and hold it against the model. Between
 * the two the page may be at work, or away while it is loaded again.
 */
const whatComesAfter = (before: Seen): Formula =>
  next(() =>
    page.current.here && settled(page.current)
      ? mayCome(models, before, page.current)
      : whatComesAfter(before),
  );

/** Each interface and each ending comes only where the kernel lets it come. */
export const onlyTransitionsTheKernelAllows = always(() => {
  const { here, flow, run, request, operator, ending } = page.current;
  const seen: Seen = { flow, run, request, operator, ending };
  return here && settled(seen) ? whatComesAfter(seen) : true;
});

/** A step takes one answer: once answered, that request never opens again. */
export const anAnswerIsFinal = always(
  now(() => {
    const { request, answered } = page.current;
    return next(
      () =>
        !answered || page.current.request !== request || page.current.answered,
    );
  }),
);

/** Work in flight settles: the page never stays busy. */
export const workSettles = always(
  now(() => page.current.phase === "working").implies(
    eventually(() => page.current.phase !== "working").within(5, "seconds"),
  ),
);

/** Every phone and desktop width the layout was proved for. */
export const resize = actions(() => [
  { SetViewport: { width: [320, 1280], height: [640, 900] } },
]);

const typing = extract(
  (state) => state.document.activeElement?.tagName === "INPUT",
);

/** Account names of every length, some of them longer than an interface may show. */
export const nameAnAccount = actions(() => [
  { TypeText: { text: { Regexp: "[a-zA-Z0-9-]{1,45}" } } },
  // The widest letters there are, which need the most room.
  { TypeText: { text: { Regexp: "[MW]{12,39}" } } },
]).when(typing);
