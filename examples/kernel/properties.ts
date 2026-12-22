/**
 * What must hold in the browser, whatever is clicked, typed or resized.
 *
 * Bombadil explores the harness on its own: it answers the ceremony's
 * interfaces, plays the environment (expires the token, removes the
 * installation, deletes the app, starts new runs, names new accounts), enlarges the text and
 * resizes the window. These properties are checked in every state it reaches.
 * The model checker proves the flow and the layout prover proves the
 * geometry; this checks that the pixels and the page obey what was proved.
 */
import { always, eventually, next, now } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/browser";
import model from "./model.json" with { type: "json" };

export * from "@antithesishq/bombadil/browser/defaults";

/** For each interface that shows values, the facts and their longest value. */
const shows = model.shows as Record<string, Record<string, number> | undefined>;

const page = extract((state) => {
  const body = state.document.body;
  const stage = state.document.querySelector("#stage");
  const origin = stage?.getBoundingClientRect() ?? { x: 0, y: 0 };
  const step = state.document.querySelector("ceremony-step");
  const html = state.document.documentElement.outerHTML;
  const copy = state.document.querySelector('[data-box="body"]');
  /** What the first character of an element's text takes, in pixels. */
  const characterOf = (element: Element | null): number => {
    if (!element?.firstChild) return 0;
    const range = state.document.createRange();
    range.setStart(element.firstChild, 0);
    range.setEnd(element.firstChild, 1);
    return range.getBoundingClientRect().width;
  };
  return {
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
    /** Characters of the body's own font that fit on one of its lines. */
    perLine:
      copy === null
        ? 0
        : copy.getBoundingClientRect().width / characterOf(copy),
    /** What a character takes in each piece of copy, as a share of its font size. */
    advances: Array.from(
      state.document.querySelectorAll(
        "#stage h1, #stage [data-box=body], #stage button",
      ),
    ).map(
      (element) =>
        characterOf(element) /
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
    targets: Array.from(state.document.querySelectorAll("button, input")).map(
      (element) => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      },
    ),
  };
});

/** Every box sits where the layout program, whose rules are proved, put it. */
export const drawnWhereProved = always(() =>
  page.current.boxes.every((box) => box.off <= 1),
);

/** No character of the real font is wider than the layout counts it. */
export const textIsNeverCutOff = always(() =>
  page.current.boxes.every((box) => !box.spills),
);

/**
 * Every value the current interface shows is on the page, in a box of its own
 * that holds all of it, and is no longer than the bound its layout was proved
 * for.
 */
export const shownValuesAreNeverCutOff = always(() =>
  Object.entries(shows[page.current.operator] ?? {}).every(([fact, longest]) =>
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
 * The page spaces its letters so a character takes 0.61 of the font size,
 * whatever the font: between the 0.6 and 0.62 the layout was proved for. The
 * margin is tight enough that a font of 0.602 with no spacing fails.
 */
export const charactersAreAsWideAsProved = always(() =>
  page.current.advances.every((advance) => Math.abs(advance - 0.61) < 0.005),
);

/** A line of the body holds no more characters than its rule allows. */
export const bodyLinesAreShortEnoughToFollow = always(
  () => page.current.perLine < 76,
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

/** The page only ever shows an interface the flow derives, or an ending it declares. */
export const onlyDerivedInterfacesAndDeclaredEndings = always(
  () =>
    (page.current.operator === "" ||
      model.interfaces.includes(page.current.operator)) &&
    (page.current.ending === "" || model.endings.includes(page.current.ending)),
);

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
]).when(typing);
