/**
 * Nothing on the harness's page can be pressed while what it shows is out of
 * date. Whoever chooses what to press by looking at the page, as Bombadil does,
 * then never answers an interface they have not seen: the choice is made in one
 * state of the page and the press lands in a later one, and what is under a
 * point may be another button by then.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "../fixtures/browser-test.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

async function freePort(): Promise<string> {
  const reserved = createServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const { port } = reserved.address() as AddressInfo;
  reserved.close();
  await once(reserved, "close");
  return String(port);
}

const test = base.extend<{ harness: string }>({
  harness: async ({}, use) => {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", `${root}examples/kernel/server.ts`],
      {
        cwd: root,
        env: { ...process.env, PORT: port, HAND_OFF_MS: "3000" },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exited = once(child, "exit");
    await Promise.race([
      once(createInterface({ input: child.stdout }), "line"),
      exited.then(() => Promise.reject(new Error("the harness did not start"))),
    ]);
    await use(`http://127.0.0.1:${port}/`);
    child.kill();
    await exited;
  },
});

/** The words of everything that can be pressed or typed into. */
const pressable = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    Array.from(
      document.querySelectorAll<HTMLElement>(
        "a, button:not(:disabled), input:not(:disabled)",
      ),
    )
      .filter((element) => getComputedStyle(element).visibility !== "hidden")
      .map((element) => element.textContent || element.tagName),
  );

const phase = (page: Page, is: string): Promise<void> =>
  expect(page.locator("body")).toHaveAttribute("data-phase", is);

/** Hold back what the host answers until `release` is called. */
async function hold(page: Page): Promise<() => void> {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/*", async (route) => {
    await held;
    await route.continue();
  });
  return release;
}

test("nothing can be pressed before the page shows where the run stands", async ({
  page,
  harness,
}) => {
  const release = await hold(page);
  await page.goto(harness);
  await phase(page, "working");
  expect(await pressable(page)).toEqual([]);
  release();
  await phase(page, "awaiting");
  const now = await pressable(page);
  for (const words of ["Continue", "Start a new run", "Larger text"]) {
    expect(now).toContain(words);
  }
  // The links to the flows.
  expect(now.length).toBeGreaterThan(28);
});

for (const button of ["Start with a new account", "Continue"]) {
  test(`nothing can be pressed after "${button}" until its answer is drawn, though the page is laid out again`, async ({
    page,
    harness,
  }) => {
    await page.setViewportSize({ width: 900, height: 900 });
    await page.goto(harness);
    await phase(page, "awaiting");
    await page.getByRole("textbox").fill("octo");
    const release = await hold(page);
    await page.getByRole("button", { name: button, exact: true }).click();
    await phase(page, "working");
    expect(await pressable(page)).toEqual([]);

    const field = page.locator('[data-box="field:login"]');
    const wide = await field.getAttribute("data-model");
    await page.setViewportSize({ width: 320, height: 900 });
    await expect(field).not.toHaveAttribute("data-model", wide ?? "");
    await phase(page, "working");
    expect(await pressable(page)).toEqual([]);

    release();
    await phase(page, "awaiting");
    expect(await pressable(page)).toContain("Start a new run");
  });
}

test("a button under the step keeps the focus over what it does", async ({
  page,
  harness,
}) => {
  await page.goto(harness);
  await phase(page, "awaiting");
  const button = page.getByRole("button", { name: "Start a new run" });
  await button.focus();
  const run = await page.locator("body").getAttribute("data-run");
  await page.keyboard.press("Enter");
  await expect(page.locator("body")).not.toHaveAttribute("data-run", run ?? "");
  await expect(button).toBeFocused();
});

test("a step that closes by itself is off for a while before the next one is drawn", async ({
  page,
  harness,
}) => {
  await page.goto(harness);
  await page.getByRole("textbox").fill("octo");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "registerApp",
  );
  // How long the page was at work, by its own clock, when the next one came.
  const [off, left] = await page.evaluate(
    () =>
      new Promise<[number, number]>((resolve) => {
        const step = document.querySelector("ceremony-step");
        let since = Number.NaN;
        let left = 0;
        new MutationObserver(() => {
          if (
            Number.isNaN(since) &&
            document.body.dataset.phase === "working"
          ) {
            since = performance.now();
            left = document.querySelectorAll(
              "button:not(:disabled), input:not(:disabled)",
            ).length;
          }
          if (!step?.isConnected) resolve([performance.now() - since, left]);
        }).observe(document.body, {
          attributes: true,
          childList: true,
          subtree: true,
        });
      }),
  );
  expect(left).toBe(0);
  // Bombadil clicks less than 250 ms after the state it chose the click in.
  expect(off).toBeGreaterThan(900);
});
