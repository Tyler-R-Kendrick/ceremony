/**
 * The page: whatever interface the ceremony is waiting on, drawn by the UI
 * SDK primitive and placed by the layout program whose rules were proved. The
 * page knows nothing about the flow it is on and holds no secret; it shows a
 * request and sends back which action was chosen.
 */
import {
  measure,
  MEASURE,
  SHEET_DOMAIN,
  sheetLayout,
  type Box,
} from "../../src/kernel/interface/sheet.js";
import {
  defineCeremonyStep,
  type CeremonyStepElement,
  type StepAnswer,
} from "../../src/kernel/ui/index.js";
import type { PageRequest } from "./server.js";
import { wakeAt } from "./wake.js";

defineCeremonyStep();

/** Another caller is on this step, until its lease runs out. */
type Busy = { readonly status: "busy"; readonly until: number };

type Status = Busy | Settled;

/** Where the run stands. `run` is another one after a new run is started. */
type Settled = { readonly run: string } & (
  | {
      readonly status: "awaiting";
      readonly request: PageRequest;
      /** When the request closes, on the host's clock. */
      readonly wakeAt?: number;
    }
  | { readonly status: "success"; readonly leftBehind: readonly string[] }
  | {
      readonly status: "failed";
      readonly ending: string;
      readonly leftBehind: readonly string[];
    }
);

/** The flow the page's address names, for what is sent. The host knows its own. */
const named = new URLSearchParams(location.search).get("flow");
const query = named === null ? "" : `?flow=${encodeURIComponent(named)}`;

const stage = document.querySelector<HTMLElement>("#stage") as HTMLElement;
/** The text sizes the page offers, in the order its button goes through them. */
const SCALES = [1, 1.5, 2];
let scale = 1;
let current: Settled | null = null;
/** What is on the page for the present request, by the box's name. */
let step: { root: HTMLElement; parts: Map<string, HTMLElement> } | null = null;
/** How many times something was done on the page: an answer or an event. */
let acts = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** How long to wait before asking again about a step another caller is on. */
const ASK_AGAIN_MS = 500;

/**
 * How long nothing can be pressed before a step that closed by itself makes
 * room for the next one. A press that was meant for the step that closed then
 * lands on nothing, and does not answer the next step in its place. Between
 * the state Bombadil chooses a click in and that click there are less than 250
 * milliseconds.
 */
const CLOSING_MS = 1_000;

/** Whether the page waits for where the run stands. It does from the start. */
let working = true;
/** The world's button that had the focus when the page went to work. */
let pressed: HTMLButtonElement | null = null;

/** The buttons under the step. They are off until the first step is drawn. */
const others = document.querySelectorAll<HTMLButtonElement>("#world button");

/**
 * The page is at work: what it shows is out of date, so no control can be
 * pressed until it shows where the run stands. Drawing that moves what is under
 * the step, so another button, or a link, could be the next step's by the time
 * it is pressed. The style sheet hides the links while the page is at work.
 */
function toWork(): void {
  if (!working) {
    const focused = document.activeElement;
    pressed = [...others].find((button) => button === focused) ?? null;
  }
  working = true;
  document.body.dataset.phase = "working";
  for (const control of document.querySelectorAll<
    HTMLButtonElement | HTMLInputElement
  >("button, input")) {
    control.disabled = true;
  }
}

/** The buttons under the step can be pressed again. */
function fromWork(): void {
  working = false;
  for (const button of others) button.disabled = false;
  // A button that is off loses the focus to the page itself.
  if ((document.activeElement ?? document.body) === document.body) {
    pressed?.focus({ preventScroll: true });
  }
  pressed = null;
}

async function send(path: string, body: unknown): Promise<Status> {
  const response = await fetch(`${path}${query}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`the host answered ${response.status}`);
  return (await response.json()) as Status;
}

/**
 * Send a request and wait until the run ends or needs a person. A busy run took
 * no answer, so an answer is sent again; an event in the world has happened, so
 * after it the page only asks where the run stands.
 */
async function post(
  path: "/api/advance" | "/api/world",
  body: unknown,
): Promise<Settled> {
  acts += 1;
  clearTimeout(timer);
  toWork();
  const again = path === "/api/world" ? {} : body;
  let status = await send(path, body);
  while (status.status === "busy") {
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    status = await send("/api/advance", again);
  }
  return status;
}

/**
 * Do something and draw where that leaves the run. An answer of the host that
 * comes after something else was done is out of date, and may be of a run that
 * is over: the answer to the later one is drawn instead.
 */
async function act(
  path: "/api/advance" | "/api/world",
  body: unknown,
): Promise<void> {
  const done = post(path, body);
  const mine = acts;
  try {
    const status = await done;
    if (acts === mine) show(status);
  } catch (error) {
    // The host gave no answer. A button under the step asks it again.
    if (acts === mine) fromWork();
    throw error;
  }
}

/** Every printable character in ASCII but the space. */
const PRINTABLE = Array.from({ length: 94 }, (_, index) =>
  String.fromCharCode(33 + index),
);

/**
 * The most any printable character takes in the page's font, as a share of the
 * font size. A title is bold and a browser may round what a character takes at
 * each size, so every kind of text is measured at every size the page offers.
 * Each character is measured in a run of its own kind, long enough for the
 * space between two of them to count.
 */
function widestCharacter(): number {
  const RUN = 20;
  let widest = 0;
  for (const size of SCALES) {
    stage.style.setProperty("--scale", String(size));
    for (const tag of ["h1", "p", "label", "button"]) {
      const text = document.createElement(tag);
      const runs = PRINTABLE.map((character) => {
        const run = document.createElement("span");
        run.style.cssText = "display: inline-block; white-space: nowrap";
        run.textContent = character.repeat(RUN);
        return run;
      });
      text.append(...runs);
      stage.append(text);
      const em = Number.parseFloat(getComputedStyle(text).fontSize);
      for (const run of runs) {
        const { width } = run.getBoundingClientRect();
        widest = Math.max(widest, width / RUN / em);
      }
      text.remove();
    }
  }
  return widest;
}

/**
 * The least a character takes on average over any `MEASURE + 1` in a row of
 * `words`, drawn as body text, as a share of the font size. Shorter words fill
 * no such line and are measured whole.
 */
function narrowestLine(words: string): number {
  const text = document.createElement("p");
  text.textContent = words;
  text.style.cssText = "position: absolute; white-space: nowrap";
  stage.append(text);
  const node = text.firstChild as Text;
  const length = Math.min(MEASURE + 1, node.length);
  let least = Number.POSITIVE_INFINITY;
  for (const size of SCALES) {
    stage.style.setProperty("--scale", String(size));
    const em = Number.parseFloat(getComputedStyle(text).fontSize);
    const widths = Array.from({ length: node.length }, (_, index) => {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      return range.getBoundingClientRect().width;
    });
    for (let from = 0; from + length <= widths.length; from += 1) {
      const line = widths.slice(from, from + length);
      const sum = line.reduce((total, width) => total + width, 0);
      least = Math.min(least, sum / length / em);
    }
  }
  text.remove();
  return least;
}

const narrowestLines = new Map<string, number>();
/** `narrowestLine`, measured once for each body the page draws. */
function narrowOf(words: string): number {
  let narrow = narrowestLines.get(words);
  if (narrow === undefined) {
    narrow = narrowestLine(words);
    narrowestLines.set(words, narrow);
  }
  return narrow;
}

const [narrowest, widest] = SHEET_DOMAIN.advance as readonly [number, number];
/**
 * What the layout is told a character takes. The page's fonts are the
 * system's own, so they are there from the start and this is measured once.
 */
const advance = Math.max(narrowest, widestCharacter());
stage.dataset.advance = String(advance);
const [leastNarrow, mostNarrow] = SHEET_DOMAIN.narrow as readonly [
  number,
  number,
];

function place(el: HTMLElement, name: string, box: Box): void {
  el.dataset.box = name;
  el.dataset.model = [box.x, box.y, box.width, box.height].join(",");
  Object.assign(el.style, {
    position: "absolute",
    left: `${box.x}px`,
    top: `${box.y}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  });
}

/** The elements of a request, not yet placed. */
function build(request: PageRequest): NonNullable<typeof step> {
  const spec = request.interface;
  const root = document.createElement("ceremony-step") as CeremonyStepElement;
  root.request = request;
  root.agentAnswers = request.agentAnswers;
  root.dataset.request = request.requestId;
  root.addEventListener("answer", (event) => {
    const answer = (event as CustomEvent<{ value: StepAnswer }>).detail.value;
    void act("/api/advance", {
      requestId: request.requestId,
      action: answer.action,
      fields: answer.fields,
    });
  });

  /** An element for each box, by the box's name. */
  const parts = new Map<string, HTMLElement>();
  const title = document.createElement("h1");
  title.textContent = spec.title;
  parts.set("title", title);
  if (spec.body.length > 0) {
    const body = document.createElement("p");
    body.textContent = spec.body;
    parts.set("body", body);
  }
  for (const [name, { text }] of Object.entries(request.shown)) {
    const value = document.createElement("p");
    value.textContent = text;
    parts.set(`shows:${name}`, value);
  }
  for (const field of spec.fields ?? []) {
    const part = document.createElement("ceremony-step-field");
    part.setAttribute("name", field.name);
    const label = document.createElement("label");
    label.textContent = field.label;
    const input = document.createElement("input");
    input.type = field.kind === "secret" ? "password" : "text";
    input.autocomplete = "off";
    input.setAttribute("aria-label", field.label);
    label.append(input);
    part.append(label);
    parts.set(`field:${field.name}`, part);
  }
  for (const action of spec.actions) {
    const part = document.createElement("ceremony-step-action");
    part.setAttribute("value", action.id);
    const button = document.createElement("button");
    button.textContent = action.label;
    button.dataset.emphasis = action.emphasis;
    part.append(button);
    parts.set(`action:${action.id}`, part);
  }
  return { root, parts };
}

/**
 * Lay the page out for its present size and text. The elements of a request
 * stay and only move, so that what a person has typed, and where they are in
 * it, is still there. The first drawing changes the stage's height, so one more
 * always follows it. A page at work stays at work.
 */
function draw(): void {
  const status = current;
  if (status === null) return;
  const narrow =
    status.status === "awaiting" && status.request.interface.body.length > 0
      ? Math.min(mostNarrow, narrowOf(status.request.interface.body))
      : mostNarrow;
  stage.style.setProperty("--scale", String(scale));
  document.body.dataset.run = status.run;
  if (status.status !== "awaiting") {
    stage.replaceChildren();
    if (!working) document.body.dataset.phase = "ended";
    document.body.dataset.ending =
      status.status === "success" ? "success" : status.ending;
    document.body.dataset.operator = "";
    const ended = document.createElement("p");
    ended.id = "ending";
    ended.textContent =
      status.status === "success" ? "Connected." : `Stopped: ${status.ending}.`;
    stage.style.height = "auto";
    stage.append(ended);
    if (status.leftBehind.length > 0) {
      const note = document.createElement("p");
      note.id = "left-behind";
      note.textContent = `May have left something behind: ${status.leftBehind.join(", ")}.`;
      stage.append(note);
    }
    return;
  }

  const { request } = status;
  const spec = request.interface;
  const shown = Object.entries(request.shown);
  const layout = sheetLayout(spec, {
    // A font wider than the layout is proved for still gets the lines it
    // needs, and a body of narrower letters still a short enough line; only
    // the other rules are then not known to hold.
    domain: {
      advance: [narrowest, Math.max(widest, advance)],
      narrow: [Math.min(leastNarrow, narrow), mostNarrow],
    },
    longest: Object.fromEntries(
      shown.map(([name, { longest }]) => [name, longest]),
    ),
  });
  const drawn = measure(layout, {
    width: stage.clientWidth,
    scale,
    advance,
    narrow,
    ...Object.fromEntries(
      shown.map(([name, { text }]) => [`length:${name}`, text.length]),
    ),
  });
  if (!working) document.body.dataset.phase = "awaiting";
  document.body.dataset.operator = request.operator;
  document.body.dataset.ending = "";
  stage.style.height = `${drawn.height}px`;

  step ??= build(request);
  // Tab follows the document, so the document follows the layout's order.
  for (const name of layout.order) {
    const part = step.parts.get(name) as HTMLElement;
    place(part, name, drawn.boxes[name] as Box);
    if (part.parentElement === null) step.root.append(part);
  }
  if (step.root.parentElement === null) stage.replaceChildren(step.root);
}

function show(status: Settled): void {
  current = status;
  step = null;
  fromWork();
  draw();
  wakeWith(status);
}

/**
 * Ask where the run stands when its request closes, with nobody acting. Where
 * it has not closed yet nothing is drawn again, so what a person has typed
 * stays. What comes back after they have acted is out of date and is dropped.
 */
function wakeWith(status: Settled): void {
  clearTimeout(timer);
  if (status.status !== "awaiting" || status.wakeAt === undefined) return;
  const before = acts;
  const again = (at: number): void => {
    timer = wakeAt(at, () => void ask(), ASK_AGAIN_MS);
  };
  const ask = async (): Promise<void> => {
    const next = await send("/api/advance", {}).catch(() => undefined);
    if (acts !== before) return;
    // Busy, or no answer from the host: ask again soon.
    if (next === undefined || next.status === "busy") again(0);
    else if (
      next.status === "awaiting" &&
      next.request.requestId === status.request.requestId
    )
      again(next.wakeAt ?? 0);
    else {
      toWork();
      timer = setTimeout(() => show(next), CLOSING_MS);
    }
  };
  timer = wakeAt(status.wakeAt, () => void ask());
}

new ResizeObserver(() => draw()).observe(stage);

for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-world]",
)) {
  button.addEventListener("click", () => {
    void act("/api/world", { event: button.dataset.world });
  });
}
document.querySelector("#scale")?.addEventListener("click", () => {
  scale = SCALES[(SCALES.indexOf(scale) + 1) % SCALES.length] as number;
  document.body.dataset.scale = String(scale);
  draw();
});

void act("/api/advance", {});
