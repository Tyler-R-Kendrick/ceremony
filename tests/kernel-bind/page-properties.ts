/**
 * What must hold of the GitHub connection in the application, whatever a person
 * does and whatever becomes of what they made at GitHub.
 *
 * Bombadil explores the page of `page-host.ts`: the real application on the real
 * routes. It answers the interfaces, goes to the site that stands in for GitHub
 * and comes back or does not, loads the page again, turns the phone, and has the
 * world do what no page can. It uses the controls of the connection and leaves
 * the rest of the application alone. `tests/browser/kernel-page.spec.ts` says
 * how the page shows which run and which status it is on.
 */
import { always, eventually, next, now } from "@antithesishq/bombadil";
import {
  actions,
  extract,
  getFingerprint,
  registerCustomAction,
  weighted,
} from "@antithesishq/bombadil/browser";
import {
  back,
  reload,
  scroll,
} from "@antithesishq/bombadil/browser/defaults/actions";
import model from "../../examples/kernel/model.json" with { type: "json" };

export {
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const STATUSES = ["awaiting", "waiting", "busy", "success", "failed"];
/** For each interface that shows values, the facts and their longest value. */
const shows = model.shows as Record<string, Record<string, number> | undefined>;

/** The window of the application, with the moments something was clicked. */
type Clicked = Window & { clicksSeen?: number[] };

const page = extract((state) => {
  const { document } = state;
  const window = state.window as Clicked;
  if (window.clicksSeen === undefined) {
    const clicks: number[] = (window.clicksSeen = []);
    window.addEventListener(
      "click",
      () => clicks.push(window.performance.now()),
      true,
    );
  }
  const lately = window.performance.now() - 10_000;
  const run = document.querySelector("[data-kernel-run]");
  const step = run?.querySelector("ceremony-step") ?? null;
  const stage = step?.closest("[data-advance]") ?? null;
  const room = stage?.getBoundingClientRect();
  const request = step?.getAttribute("data-request") ?? "";
  const html = document.documentElement?.outerHTML ?? "";
  return {
    /** Somebody is at the application, and not at GitHub or between the two. */
    here: document.querySelector("#root") !== null,
    status: run?.getAttribute("data-status") ?? "",
    request,
    operator: request.split(":").at(-2) ?? "",
    words: (run?.textContent ?? "").trim().length,
    /** What the page says, besides an interface: that it waits, or what failed. */
    said: Array.from(
      run?.querySelectorAll("[role=status], [role=alert]") ?? [],
    ).some((element) => (element.textContent ?? "").trim().length > 0),
    windowWidth: window.innerWidth,
    pageWidth: document.documentElement?.scrollWidth ?? 0,
    leaked: [
      "canaryClientSecret",
      "canaryManifestCode",
      "canaryInstallationToken",
      "PRIVATE KEY",
    ].some((secret) => html.includes(secret)),
    /** What was asked of the connection in the last ten seconds. */
    asked: window.performance
      .getEntriesByType("resource")
      .filter(
        ({ name, startTime }) =>
          name.includes("/api/v1/kernel/github/") && startTime > lately,
      ).length,
    /** What the person clicked in that time. */
    clicked: window.clicksSeen.filter((at) => at > lately).length,
    boxes: Array.from(stage?.querySelectorAll("[data-box]") ?? []).map(
      (element) => {
        const box = element as HTMLElement;
        const rect = box.getBoundingClientRect();
        return {
          name: box.dataset.box ?? "",
          text: box.textContent ?? "",
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          outside:
            room === undefined ||
            rect.left < room.left - 1 ||
            rect.top < room.top - 1 ||
            rect.right > room.right + 1 ||
            rect.bottom > room.bottom + 1,
          spills:
            box.scrollHeight > box.clientHeight + 1 ||
            box.scrollWidth > box.clientWidth + 1,
        };
      },
    ),
    /** Where each control of the step is, in the order Tab reaches them. */
    stops: Array.from(step?.querySelectorAll("button, input") ?? []).map(
      (element) => {
        const { left, right, top, bottom, width, height } =
          element.getBoundingClientRect();
        return { left, right, top, bottom, width, height };
      },
    ),
  };
});

/** The drawer opens on the connection, and the page never loses the run. */
export const theConnectionIsOnThePage = always(
  now(
    () => page.current.here && !STATUSES.includes(page.current.status),
  ).implies(
    eventually(
      () => !page.current.here || STATUSES.includes(page.current.status),
    ).within(20, "seconds"),
  ),
);

/** Whatever the run is at, a person is told: by an interface or in words. */
export const everyStatusIsDrawn = always(() => {
  const { status, request, said, words } = page.current;
  if (!STATUSES.includes(status)) return true;
  return words > 0 && (status === "awaiting" ? request !== "" : said);
});

/** An interface is there for as long as the run waits for a person, no longer. */
export const onlyDerivedInterfaces = always(() => {
  const { status, request, operator } = page.current;
  return (
    request === "" ||
    (status === "awaiting" && model.interfaces.includes(operator))
  );
});

/** Every box holds its text, is in the stage and touches no other. */
export const boxesAreWholeAndApart = always(() =>
  page.current.boxes.every(
    (box, index, all) =>
      !box.spills &&
      !box.outside &&
      all
        .slice(index + 1)
        .every(
          (other) =>
            other.left >= box.right - 1 ||
            other.right <= box.left + 1 ||
            other.top >= box.bottom - 1 ||
            other.bottom <= box.top + 1,
        ),
  ),
);

/** The account a person is asked about is there, whole and not too long. */
export const shownValuesAreThere = always(() =>
  Object.entries(shows[page.current.operator] ?? {}).every(([fact, longest]) =>
    page.current.boxes.some(
      ({ name, text }) =>
        name === `shows:${fact}` && text.length > 0 && text.length <= longest,
    ),
  ),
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
  page.current.stops.every(
    ({ width, height }) => width >= 43.5 && height >= 43.5,
  ),
);

export const nothingSpillsSideways = always(
  () =>
    !page.current.here || page.current.pageWidth <= page.current.windowWidth,
);

export const noSecretReachesThePage = always(() => !page.current.leaked);

/** A click asks for one thing. What the page asks by itself is twice a second. */
export const theHostIsAskedSparingly = always(
  () => page.current.asked <= page.current.clicked + 20,
);

/**
 * A request that is gone does not come back: what was answered is answered. A
 * run that is busy took no answer, so its request may be the same one after.
 */
let gone: string[] = [];
export const noRequestComesBack = always(
  now(() => {
    const { here, request, status } = page.current;
    return next(() => {
      const after = page.current;
      if (
        here &&
        request !== "" &&
        status === "awaiting" &&
        after.here &&
        after.status !== "busy" &&
        STATUSES.includes(after.status) &&
        after.request !== request
      ) {
        gone = [...gone, request];
      }
      return after.request === "" || !gone.includes(after.request);
    });
  }),
);

/** The controls of the connection, and those of the site at GitHub's place. */
const controls = extract((state) => {
  /** The account has no name yet, so there is little to press. */
  const unnamed = Array.from(
    state.document.querySelectorAll("[data-kernel-run] input"),
  ).some((field) => (field as HTMLInputElement).value === "");
  return Array.from(
    state.document.querySelectorAll(
      "[data-kernel-run] button:enabled, [data-kernel-run] input:enabled, [data-github] button, main > a[href*='kernelRun=']",
    ),
  ).flatMap((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
    const inView =
      point.x > 0 &&
      point.y > 0 &&
      point.x < state.window.innerWidth &&
      point.y < state.window.innerHeight;
    const words = element.textContent ?? "";
    // A field that is typed in, or has a name by now, has nothing left to click.
    const done =
      element === state.document.activeElement && element.matches("input");
    const full =
      element.matches("input") && (element as HTMLInputElement).value !== "";
    return inView && !done && !full
      ? [
          {
            click: { point, fingerprint: getFingerprint(element) },
            /** Whether this is a way out of the connection, or a wrong turn. */
            leaves:
              /not now|can't|somebody else|request/i.test(words) ||
              (unnamed && element.matches("button")),
          },
        ]
      : [];
  });
});
const press = (leaves: boolean) =>
  actions(() =>
    controls.current
      .filter((control) => control.leaves === leaves)
      .map(({ click }) => ({ Click: click })),
  );

const typing = extract((state) => {
  const field = state.document.activeElement;
  return (
    (field?.matches("[data-kernel-run] input") ?? false) &&
    (field as HTMLInputElement).value === ""
  );
});
/** Names of every length, and the widest letters. */
const nameAnAccount = actions(() => [
  { TypeText: { text: { Regexp: "[a-zA-Z0-9]{1,39}" } } },
  { TypeText: { text: { Regexp: "[MW]{12,39}" } } },
]).when(typing);
/** Longer than a login may be, so the host refuses it. */
const nameNobody = actions(() => [
  { TypeText: { text: { Regexp: "[a-z]{40,45}" } } },
]).when(typing);

/** Phones and desktops, and a phone whose keyboard is up. */
const resize = actions(() => [
  { SetViewport: { width: [320, 1440], height: [480, 1000] } },
]);

const happens = registerCustomAction(
  "world",
  async (_document, window, event: string) => {
    await window.fetch("/__world", { method: "POST", body: event });
  },
);
const here = extract((state) => state.document.querySelector("#root") !== null);
const world = actions(() =>
  [
    { gone: "apps" },
    { gone: "installations" },
    { rest: 3 },
    { person: "another" },
  ].map((event) => happens(JSON.stringify(event))),
).when(here);

/**
 * The host answers a return that is not this person's with no more than an error,
 * and a person who sees that opens the application again. So does one who has the
 * connection: there is nothing more to press.
 */
const openAgain = registerCustomAction(
  "open again",
  async (_document, window) => {
    window.location.assign("/?connector=github");
  },
);
const atAnEnd = extract(
  (state) =>
    state.document.querySelector("#root, [data-github], main > a") === null ||
    state.document.querySelector("[data-kernel-run][data-status=success]") !==
      null,
);
const startOver = actions(() => [openAgain()]).when(atAnEnd);

export const explore = weighted([
  [80, press(false)],
  [4, press(true)],
  [40, nameAnAccount],
  [6, nameNobody],
  [10, startOver],
  [2, scroll],
  [2, resize],
  [1, reload],
  [1, back],
  [1, world],
]);
