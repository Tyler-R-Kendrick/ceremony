/**
 * The page: whatever interface the ceremony is waiting on, drawn by the UI
 * SDK primitive and placed by the layout program whose rules were proved. The
 * page knows nothing about GitHub and holds no secret; it shows a request and
 * sends back which action was chosen.
 */
import { createParts, wrappedButton, wrappedChild } from "@ui-sdk/web";
import {
  measure,
  sheetLayout,
  type Box,
} from "../../src/kernel/interface/sheet.js";
import type { PageRequest } from "./server.js";
import { ceremonyStep, type StepAnswer } from "./step.js";

createParts(ceremonyStep, {
  root: { tag: "ceremony-step", api: ["answer", "setField", "isAnswered"] },
  field: { tag: "ceremony-step-field", target: wrappedChild("input") },
  action: { tag: "ceremony-step-action", target: wrappedButton },
});

/** Another caller is on this step, until its lease runs out. */
type Busy = { readonly status: "busy"; readonly until: number };

type Status = Busy | Settled;

type Settled =
  | { readonly status: "awaiting"; readonly request: PageRequest }
  | { readonly status: "success"; readonly leftBehind: readonly string[] }
  | {
      readonly status: "failed";
      readonly ending: string;
      readonly leftBehind: readonly string[];
    };

const stage = document.querySelector<HTMLElement>("#stage") as HTMLElement;
let scale = 1;
let current: Settled | null = null;
/** What is on the page for the present request, by the box's name. */
let step: { root: HTMLElement; parts: Map<string, HTMLElement> } | null = null;

/** How long to wait before asking again about a step another caller is on. */
const ASK_AGAIN_MS = 500;

async function send(path: string, body: unknown): Promise<Status> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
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
  document.body.dataset.phase = "working";
  const again = path === "/api/world" ? {} : body;
  let status = await send(path, body);
  while (status.status === "busy") {
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    status = await send("/api/advance", again);
  }
  return status;
}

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
  const root = document.createElement("ceremony-step");
  root.dataset.request = request.requestId;
  root.addEventListener("answer", (event) => {
    const answer = (event as CustomEvent<{ value: StepAnswer }>).detail.value;
    void post("/api/advance", {
      requestId: request.requestId,
      action: answer.action,
      fields: answer.fields,
    }).then(show);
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
 * always follows it.
 */
function draw(): void {
  const status = current;
  if (status === null) return;
  stage.style.setProperty("--scale", String(scale));
  if (status.status !== "awaiting") {
    stage.replaceChildren();
    document.body.dataset.phase = "ended";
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
    longest: Object.fromEntries(
      shown.map(([name, { longest }]) => [name, longest]),
    ),
  });
  const drawn = measure(layout, {
    width: stage.clientWidth,
    scale,
    ...Object.fromEntries(
      shown.map(([name, { text }]) => [`length:${name}`, text.length]),
    ),
  });
  document.body.dataset.phase = "awaiting";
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
  draw();
}

new ResizeObserver(() => draw()).observe(stage);

for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-world]",
)) {
  button.addEventListener("click", () => {
    void post("/api/world", { event: button.dataset.world }).then(show);
  });
}
document.querySelector("#scale")?.addEventListener("click", () => {
  scale = scale === 1 ? 1.5 : scale === 1.5 ? 2 : 1;
  document.body.dataset.scale = String(scale);
  draw();
});

void post("/api/advance", {}).then(show);
