/**
 * The GitHub connection on the kernel, in the application a person uses: the
 * page of `examples/web` on the production host, with a web site in place of
 * GitHub (`tests/kernel-bind/page-host.ts`). Nothing of the page is called: it
 * is opened, read and operated as a person or a screen reader does.
 *
 * Where the host serves the connection on the kernel, `/?connector=github` opens
 * the drawer on it, and so does `/?kernelRun={runId}`, which is where the host
 * sends a person who comes back from GitHub. What the page is held to:
 *
 * - The connection is in an element with `data-kernel-run`, whose `data-status`
 *   is the `status` of the `RunStatus` it shows.
 * - An open request is a `ceremony-step`, the UI SDK primitive, with the id of
 *   the request in `data-request`. It is in the stage, which is the element that
 *   states what the layout was given: `data-advance`, `data-narrow` and
 *   `data-scale`. The scale is the reader's text size, which is that of the root
 *   element over the usual 16 pixels. The width is the stage's own.
 * - Each box of the layout is an element of the stage with its name in
 *   `data-box`, in the order of the layout, where the layout puts it.
 * - What failed is said in an element with the role `alert`, and a run that is
 *   over, waits or is busy in one with the role `status`. Where a person can go
 *   on from there, a button that says "start again" or "try again" does it.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { AxeBuilder } from "@axe-core/playwright";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import type { RunStatus } from "../../src/kernel/index.js";
import {
  measure,
  SHEET_DOMAIN,
  sheetLayout,
} from "../../src/kernel/interface/sheet.js";
import {
  test as base,
  expect,
  type Locator,
  type Page,
} from "../fixtures/browser-test.js";
import type { World } from "../kernel-bind/page-host.js";

interface Shell {
  readonly origin: string;
  world(event: World): Promise<void>;
}

/** Each test has an application of its own, in a process of its own. */
const test = base.extend<{ shell: Shell }>({
  shell: async ({}, use) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("../kernel-bind/page-host.ts", import.meta.url)),
      ],
      {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: { ...process.env, PORT: "0" },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exited = once(child, "exit");
    const [origin] = (await Promise.race([
      once(createInterface({ input: child.stdout }), "line"),
      exited.then(() => Promise.reject(new Error("the host did not start"))),
    ])) as [string];
    await use({
      origin,
      world: async (event) => {
        const { status } = await fetch(`${origin}/__world`, {
          method: "POST",
          body: JSON.stringify(event),
        });
        expect(status).toBe(204);
      },
    });
    child.kill();
    await exited;
  },
});

test.use({ actionTimeout: 15_000 });
test.setTimeout(90_000);

const KERNEL = "/api/v1/kernel/github/";
const MINUTE = 60_000;
const ACCOUNT = "octocat";
/** As long as a login may be, in the widest letters, with nowhere to break it. */
const WIDEST = "W".repeat(39);
const AGAIN = /start again|try again/i;

const run = (page: Page): Locator => page.locator("[data-kernel-run]");
const status = (page: Page, is: RunStatus["status"]) =>
  expect(run(page)).toHaveAttribute("data-status", is, { timeout: 15_000 });

const TITLES = {
  chooseTarget: "Choose a GitHub account",
  registerApp: "Create the GitHub App",
  installApp: "Install the app",
} as const;
type Operator = keyof typeof TITLES;

/** The interface of this step is there, for a request that is open. */
async function asked(page: Page, operator: Operator): Promise<void> {
  await expect(
    page.getByRole("heading", { name: TITLES[operator], exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await status(page, "awaiting");
  await expect(run(page).locator("ceremony-step")).toHaveAttribute(
    "data-request",
    new RegExp(`:${operator}:`),
  );
}

const press = (page: Page, name: string): Promise<void> =>
  page.getByRole("button", { name, exact: true }).click();

const open = async (page: Page, shell: Shell): Promise<void> => {
  await page.goto(`${shell.origin}/?connector=github`);
  await asked(page, "chooseTarget");
};

async function choose(page: Page, account: string): Promise<void> {
  await page.getByRole("textbox", { name: "Account name" }).fill(account);
  await press(page, "Continue");
}

/** From the open page to where the app has to be installed. */
async function withApp(page: Page, account = ACCOUNT): Promise<void> {
  await choose(page, account);
  await asked(page, "registerApp");
  await press(page, "Create on GitHub");
  await press(page, "Create GitHub App");
  await asked(page, "installApp");
}

/** What the page asks of the connection, as method and path, from now on. */
function requests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(KERNEL)) {
      seen.push(`${request.method()} ${pathname.slice(KERNEL.length)}`);
    }
  });
  return seen;
}

/** Tab to the control, as somebody who has no other way to it. */
async function tabTo(page: Page, control: Locator): Promise<void> {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  for (let count = 0; count < 60; count += 1) {
    if (
      await control.evaluate((element) => element === document.activeElement)
    ) {
      const shown = await control.evaluate((element) => {
        const { outlineStyle, outlineWidth, boxShadow } =
          getComputedStyle(element);
        return (
          (outlineStyle !== "none" && Number.parseFloat(outlineWidth) > 0) ||
          boxShadow !== "none"
        );
      });
      expect(shown, "nothing shows that the control has the focus").toBe(true);
      return;
    }
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
}

const tabToButton = async (page: Page, name: string): Promise<void> => {
  await tabTo(page, page.getByRole("button", { name, exact: true }));
  await page.keyboard.press("Enter");
};

/** The page as a whole breaks no rule of axe, and does not scroll sideways. */
async function accessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map(({ id, nodes }) => [id, nodes.map(({ html }) => html)]),
  ).toEqual([]);
  const { drawn, window } = await page.evaluate(() => ({
    drawn: document.documentElement.scrollWidth,
    window: innerWidth,
  }));
  expect(drawn).toBeLessThanOrEqual(window);
}

/** Focus is in the step, so a person without a mouse goes on from there. */
const focusIsInStep = (page: Page): Promise<void> =>
  expect
    .poll(() =>
      page.evaluate(() => {
        const step = document.querySelector("ceremony-step");
        return step?.contains(document.activeElement) ?? false;
      }),
    )
    .toBe(true);

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
]) {
  test(`the whole connection is made with the keyboard alone, and every interface of it is accessible, at ${viewport.width} pixels`, async ({
    page,
    shell,
  }) => {
    await page.setViewportSize(viewport);
    await open(page, shell);
    await accessible(page);
    await tabTo(page, page.getByRole("textbox", { name: "Account name" }));
    await page.keyboard.type(ACCOUNT);
    await tabToButton(page, "Continue");

    await asked(page, "registerApp");
    // The button that was pressed is gone. Where the focus was is not.
    await focusIsInStep(page);
    await accessible(page);
    await tabToButton(page, "Create on GitHub");
    await tabToButton(page, "Create GitHub App");

    await asked(page, "installApp");
    await accessible(page);
    await tabToButton(page, "Install on GitHub");
    await tabToButton(page, "Install");

    await status(page, "success");
    await expect(run(page).getByRole("status")).toContainText(/connected/i);
    await expect(run(page).locator("ceremony-step")).toHaveCount(0);
    await accessible(page);
  });
}

/** The stage as the browser has drawn it, read in one go. */
const drawn = (page: Page) =>
  page.evaluate(() => {
    const step = document.querySelector("[data-kernel-run] ceremony-step");
    const stage = step?.closest<HTMLElement>("[data-advance]");
    if (step == null || stage == null) throw new Error("there is no stage");
    const origin = stage.getBoundingClientRect();
    const left = origin.x + stage.clientLeft;
    const top = origin.y + stage.clientTop;
    /** The most a character of the text takes, as a share of its font size. */
    let widest = 0;
    const texts = document.createTreeWalker(step, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()) {
      const text = texts.currentNode as Text;
      const holder = text.parentElement as Element;
      const size = Number.parseFloat(getComputedStyle(holder).fontSize);
      for (let index = 0; index < text.length; index += 1) {
        const range = document.createRange();
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        widest = Math.max(widest, range.getBoundingClientRect().width / size);
      }
    }
    return {
      request: step.getAttribute("data-request") ?? "",
      primitives: ["", "-field", "-action"].map(
        (part) => customElements.get(`ceremony-step${part}`) !== undefined,
      ),
      width: stage.clientWidth,
      height: stage.clientHeight,
      advance: Number(stage.dataset.advance),
      narrow: Number(stage.dataset.narrow),
      scale: Number(stage.dataset.scale),
      widest,
      boxes: Array.from(
        stage.querySelectorAll<HTMLElement>("[data-box]"),
        (box) => {
          const rect = box.getBoundingClientRect();
          return {
            name: box.dataset.box ?? "",
            text: box.textContent ?? "",
            at: [rect.x - left, rect.y - top, rect.width, rect.height],
            spills:
              box.scrollHeight > box.clientHeight + 1 ||
              box.scrollWidth > box.clientWidth + 1,
          };
        },
      ),
    };
  });

/**
 * The stage is drawn as the layout has it. The layout is worked out here from
 * the declaration, so a page that says where it has put a box proves nothing.
 */
async function placedByLayout(
  page: Page,
  operator: Operator,
  scale: number,
  account: string,
): Promise<void> {
  const spec = githubAppAccess.operators[operator].interface;
  if (spec === undefined) throw new Error(`${operator} has no interface`);
  const { longest } = githubAppAccess.facts.target;
  const shows = spec.shows !== undefined;
  await expect(async () => {
    const stage = await drawn(page);
    const [least, most] = SHEET_DOMAIN.width as readonly [number, number];
    expect(stage.request).toContain(`:${operator}:`);
    expect(stage.primitives).toEqual([true, true, true]);
    // The rules are proved for these widths and no others.
    expect(stage.width).toBeGreaterThanOrEqual(least);
    expect(stage.width).toBeLessThanOrEqual(most);
    expect(stage.scale).toBe(scale);
    // No character is wider than the page has told the layout.
    expect(stage.widest).toBeGreaterThan(0);
    expect(stage.advance).toBeGreaterThanOrEqual(stage.widest - 0.005);
    const layout = sheetLayout(spec, {
      domain: {
        advance: [
          SHEET_DOMAIN.advance?.[0] ?? 0,
          Math.max(SHEET_DOMAIN.advance?.[1] ?? 0, stage.advance),
        ],
        narrow: [
          Math.min(SHEET_DOMAIN.narrow?.[0] ?? 0, stage.narrow),
          SHEET_DOMAIN.narrow?.[1] ?? 0,
        ],
      },
      longest: { target: longest ?? 0 },
    });
    const { boxes, height } = measure(layout, {
      width: stage.width,
      scale,
      advance: stage.advance,
      narrow: stage.narrow,
      ...(shows ? { "length:target": account.length } : {}),
    });
    expect(stage.boxes.map(({ name }) => name)).toEqual(layout.order);
    expect(Math.abs(stage.height - height)).toBeLessThanOrEqual(1);
    for (const { name, at, spills } of stage.boxes) {
      const box = boxes[name];
      if (box === undefined) throw new Error(`the layout has no box ${name}`);
      const off = [box.x, box.y, box.width, box.height].map((value, index) =>
        Math.abs(value - (at[index] ?? Number.NaN)),
      );
      expect(Math.max(...off), `${name} is off its place`).toBeLessThanOrEqual(
        1,
      );
      expect(spills, `${name} is cut off`).toBe(false);
    }
    if (shows) {
      const value = stage.boxes.find(({ name }) => name === "shows:target");
      expect(value?.text).toBe(account);
    }
  }).toPass({ timeout: 10_000 });
}

for (const scale of [1, 2]) {
  test(`every interface is placed by the layout at every width, with text at ${scale} times its usual size`, async ({
    page,
    shell,
  }) => {
    if (scale !== 1) {
      await page.addInitScript((size) => {
        document.addEventListener("DOMContentLoaded", () => {
          document.documentElement.style.fontSize = `${size}px`;
        });
      }, scale * 16);
    }
    const everywhere = async (operator: Operator): Promise<void> => {
      for (const width of [320, 390, 681, 1024, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await test.step(`${operator} at ${width}`, () =>
          placedByLayout(page, operator, scale, WIDEST));
      }
    };
    await open(page, shell);
    await everywhere("chooseTarget");
    await choose(page, WIDEST);
    await asked(page, "registerApp");
    await everywhere("registerApp");
    await press(page, "Create on GitHub");
    await press(page, "Create GitHub App");
    await asked(page, "installApp");
    await everywhere("installApp");
  });
}

test("a page that changes its size keeps what the person has typed, and where", async ({
  page,
  shell,
}) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await open(page, shell);
  const field = page.getByRole("textbox", { name: "Account name" });
  await field.click();
  await page.keyboard.type("octo");
  // As when a phone is turned, or its keyboard comes up.
  await page.setViewportSize({ width: 390, height: 500 });
  await placedByLayout(page, "chooseTarget", 1, "");
  await expect(field).toBeFocused();
  await page.keyboard.type("cat");
  await expect(field).toHaveValue("octocat");
  await press(page, "Continue");
  await asked(page, "registerApp");
  await expect(page.locator('[data-box="shows:target"]')).toHaveText("octocat");
});

test("a person whose account the host refuses is told so, and names another", async ({
  page,
  shell,
}) => {
  await open(page, shell);
  await choose(page, "not-allowed");
  await expect(run(page).getByRole("alert")).toHaveText(/\S/);
  await accessible(page);
  // The request is still open, so there is nothing to begin again.
  await asked(page, "chooseTarget");
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
  await expect(run(page).getByRole("alert")).toHaveCount(0);
});

test("a person whom the host does not answer is told so, and tries again", async ({
  page,
  shell,
}) => {
  await page.route(`**${KERNEL}**`, (route) => route.abort());
  const seen = requests(page);
  await page.goto(`${shell.origin}/?connector=github`);
  await expect(run(page).getByRole("alert")).toHaveText(/\S/);
  await accessible(page);
  await page.unroute(`**${KERNEL}**`);
  // It is the person who tries again: a page left open asks nobody.
  const before = seen.length;
  await page.waitForTimeout(2_000);
  expect(seen).toHaveLength(before);
  await run(page).getByRole("button", { name: AGAIN }).click();
  await asked(page, "chooseTarget");
});

test("an answer that is lost on its way can be given again", async ({
  page,
  shell,
}) => {
  await open(page, shell);
  await page.route(`**${KERNEL}runs/*/answer`, (route) => route.abort(), {
    times: 1,
  });
  await choose(page, ACCOUNT);
  await expect(run(page).getByRole("alert")).toHaveText(/\S/);
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
});

test("the address of a run that is not the person's leads to a connection of their own", async ({
  page,
  shell,
}) => {
  await page.goto(`${shell.origin}/?kernelRun=${randomUUID()}`);
  await expect(run(page).getByRole("alert")).toHaveText(/\S/);
  await run(page).getByRole("button", { name: AGAIN }).click();
  await asked(page, "chooseTarget");
});

test("a person who turns back at GitHub, or loads the page again, goes on with the same run", async ({
  page,
  shell,
}) => {
  await open(page, shell);
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
  const request = await run(page)
    .locator("ceremony-step")
    .getAttribute("data-request");
  await press(page, "Create on GitHub");
  await expect(
    page.getByRole("heading", { name: "Register a GitHub App" }),
  ).toBeVisible();
  await page.goto(`${shell.origin}/?connector=github`);
  await asked(page, "registerApp");
  await expect(run(page).locator("ceremony-step")).toHaveAttribute(
    "data-request",
    request ?? "",
  );
  await press(page, "Create on GitHub");
  await press(page, "Create GitHub App");
  await asked(page, "installApp");
});

test("a person who declines is told that it is over, and may begin again", async ({
  page,
  shell,
}) => {
  await open(page, shell);
  await press(page, "Not now");
  await status(page, "failed");
  await expect(run(page).getByRole("status")).toHaveText(/\S/);
  await expect(run(page).locator("ceremony-step")).toHaveCount(0);
  await accessible(page);
  await run(page).getByRole("button", { name: AGAIN }).click();
  await asked(page, "chooseTarget");
});

/** Has the host answer everything that is asked about the connection so. */
async function hostSays(
  page: Page,
  answer: (request: { method: string; path: string }) => RunStatus,
): Promise<string> {
  const runId = randomUUID();
  await page.route(`**${KERNEL}runs**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    await route.fulfill({
      json: {
        ...answer({
          method: request.method(),
          path: pathname.slice(KERNEL.length),
        }),
        runId,
      },
    });
  });
  return runId;
}

// With the page loaded again its service worker is at work, and WebKit then asks
// the host itself, whatever `page.route` has been told.
test.describe("the host says what the test has it say, load after load", () => {
  test.use({ serviceWorkers: "block" });

  test("every way a run ends is told apart, in words", async ({
    page,
    shell,
  }) => {
    const terminal = (reason: string, operator: string, outcome: string) =>
      ({ kind: "terminal", reason, operator, outcome }) as const;
    type Failed = Extract<RunStatus, { status: "failed" }>;
    const endings: Readonly<Record<string, Failed["failure"]>> = {
      declined: terminal("declined", "registerApp", "declined"),
      "wrong owner": terminal("wrong-owner", "convertManifest", "wrongOwner"),
      "awaiting approval": terminal(
        "awaiting-approval",
        "installApp",
        "approvalRequested",
      ),
      unreachable: {
        kind: "unreachable",
        missing: ["app"],
        blocked: [{ operator: "registerApp", because: "notPermitted" }],
      },
      unobservable: { kind: "unobservable", fact: "installation" },
      unstable: { kind: "unstable", facts: ["installation", "token"] },
    };
    /** What the page says of a run that ended so. */
    const said = async (now: RunStatus): Promise<string> => {
      await page.unrouteAll();
      const runId = await hostSays(page, () => now);
      await page.goto(`${shell.origin}/?kernelRun=${runId}`);
      await status(page, now.status);
      await expect(
        run(page).getByRole("button", { name: AGAIN }).first(),
      ).toBeVisible({ visible: now.status === "failed" });
      const text = (await run(page).innerText()).replaceAll(/\s+/g, " ").trim();
      // The names in a declaration are for whoever reads the declaration.
      expect(text).not.toMatch(
        /registerApp|convertManifest|installApp|mintToken|notPermitted|wrongOwner|approvalRequested|undefined|null|\[object/,
      );
      expect(text).toMatch(/\w+ \w+/);
      return text;
    };
    const words = new Map<string, string>();
    for (const [name, failure] of Object.entries(endings)) {
      const text = await said({ status: "failed", failure, leftBehind: [] });
      expect(
        [...words.values()],
        `${name} says no more than another`,
      ).not.toContain(text);
      words.set(name, text);
    }
    await accessible(page);
    // An app nobody came back from may be there, and the person can delete it.
    const left = await said({
      status: "failed",
      failure: endings.declined as Failed["failure"],
      leftBehind: ["registerApp"],
    });
    expect(left).not.toBe(words.get("declined"));
    const done = await said({ status: "success", leftBehind: [] });
    const doneWith = await said({
      status: "success",
      leftBehind: ["registerApp"],
    });
    expect(doneWith).not.toBe(done);
  });
});

test("a run that waits says so, asks nobody until its moment, and then goes on by itself", async ({
  page,
  shell,
}) => {
  await page.clock.install();
  await open(page, shell);
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
  await shell.world({ rest: 60 });
  await press(page, "Create on GitHub");
  await press(page, "Create GitHub App");
  await status(page, "waiting");
  await expect(run(page).getByRole("status")).toContainText("GitHub");
  await expect(run(page).locator("ceremony-step")).toHaveCount(0);
  await accessible(page);

  const seen = requests(page);
  await page.clock.fastForward(30_000);
  await page.waitForTimeout(1_000);
  expect(seen).toEqual([]);
  await status(page, "waiting");

  await shell.world({ later: 61_000 });
  await page.clock.fastForward(31_000);
  await asked(page, "installApp");
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.length).toBeLessThanOrEqual(2);
});

test("a page that finds the run busy says so and gives the same answer again", async ({
  page,
  shell,
}) => {
  await open(page, shell);
  const sent: unknown[] = [];
  await page.route(`**${KERNEL}runs/*/answer`, async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length > 2) return route.continue();
    const runId = new URL(route.request().url()).pathname.split("/").at(-2);
    return route.fulfill({
      json: { status: "busy", until: Date.now() + 1_500, runId },
    });
  });
  await choose(page, ACCOUNT);
  await status(page, "busy");
  await expect(run(page).getByRole("status")).toHaveText(/\S/);
  await accessible(page);
  await asked(page, "registerApp");
  expect(sent).toHaveLength(3);
  expect(sent[0]).toMatchObject({
    action: "continue",
    fields: { login: ACCOUNT },
  });
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual(sent[0]);
});

test("a page does not press a run that is busy for long", async ({
  page,
  shell,
}) => {
  // What the host says where another caller took the run: ask again, at once.
  const seen = requests(page);
  let free = false;
  const runId = await hostSays(page, () =>
    free
      ? { status: "success", leftBehind: [] }
      : { status: "busy", until: Date.now() },
  );
  await page.goto(`${shell.origin}/?kernelRun=${runId}`);
  await status(page, "busy");
  const before = seen.length;
  await page.waitForTimeout(5_000);
  expect(seen.length - before).toBeGreaterThan(0);
  expect(seen.length - before).toBeLessThanOrEqual(10);
  free = true;
  await status(page, "success");
});

test("the directory begins no run, and an open request without a deadline is never asked about", async ({
  page,
  shell,
}) => {
  await page.clock.install();
  const seen = requests(page);
  // The directory is no connection, and nothing is begun by looking at it.
  await page.goto(shell.origin);
  await expect(
    page.getByRole("button", { name: /GitHub/ }).first(),
  ).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(seen).toEqual([]);

  await open(page, shell);
  expect(seen).toEqual(["POST runs"]);
  // This one has no deadline. A day is nothing to it.
  await page.clock.fastForward(24 * 60 * MINUTE);
  await page.waitForTimeout(1_000);
  expect(seen).toEqual(["POST runs"]);
});

test("a hand-off that closes with the page open is asked about once, then", async ({
  page,
  shell,
}) => {
  await page.clock.install();
  await open(page, shell);
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
  const step = run(page).locator("ceremony-step");
  const request = (await step.getAttribute("data-request")) ?? "";
  const seen = requests(page);
  await page.clock.fastForward(59 * MINUTE);
  await page.waitForTimeout(1_000);
  expect(seen).toEqual([]);
  await expect(step).toHaveAttribute("data-request", request);

  await shell.world({ later: 61 * MINUTE });
  await page.clock.fastForward(2 * MINUTE);
  // What was open is closed, and the page shows what there is instead.
  await expect(
    run(page).locator(`ceremony-step[data-request="${request}"]`),
  ).toHaveCount(0);
  await expect(run(page)).toHaveAttribute("data-status", /^(awaiting|failed)$/);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.length).toBeLessThanOrEqual(2);
});

test("a computer whose clock is wrong does not have its page ask all the time", async ({
  page,
  shell,
}) => {
  // By this clock every hand-off of the host has been over for an hour.
  await page.clock.install({ time: Date.now() + 120 * MINUTE });
  await open(page, shell);
  await choose(page, ACCOUNT);
  await asked(page, "registerApp");
  const seen = requests(page);
  await page.waitForTimeout(6_000);
  expect(seen.length).toBeLessThanOrEqual(6);
  await asked(page, "registerApp");
  await press(page, "Create on GitHub");
  await press(page, "Create GitHub App");
  await asked(page, "installApp");
});
