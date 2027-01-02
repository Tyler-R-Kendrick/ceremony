/**
 * The kernel example in a real browser, on the cases an exploration reaches
 * only by luck: the longest account name at the narrowest width and largest
 * text, a run that another caller is on, and what a person meets that no box
 * shows: the length of a real line, where Tab goes, and where labels sit.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "../fixtures/browser-test.js";

/** Each test has a harness of its own: runs and values live in its process. */
const test = base.extend<{ harness: string }>({
  harness: async ({}, use) => {
    const reserved = createServer().listen(0, "127.0.0.1");
    await once(reserved, "listening");
    const { port } = reserved.address() as AddressInfo;
    reserved.close();
    await once(reserved, "close");
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const child = spawn(
      process.execPath,
      ["--import", "tsx", `${root}examples/kernel/server.ts`],
      {
        cwd: root,
        env: { ...process.env, PORT: String(port) },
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

/** As long as a login may be, with nowhere to break it. */
const LONGEST = "JtbrONVWXdskzTIvWT3weDIfyq8us69uYb5abcd";

test("the longest account name is drawn whole at every text size on the narrowest page", async ({
  page,
  harness,
}) => {
  expect(LONGEST).toHaveLength(39);
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto(harness);
  await page.getByRole("textbox").fill(LONGEST);
  await page.locator('[data-box="action:continue"] button').click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "registerApp",
  );
  for (const scale of ["1", "1.5", "2"]) {
    await expect(page.locator("body")).toHaveAttribute("data-scale", scale);
    // Found and measured in one go: a redraw replaces the box, and one that
    // is off the page measures nothing.
    const box = await page.evaluate(() => {
      const el = document.querySelector('[data-box="shows:target"]');
      if (el === null) throw new Error("the name is not on the page");
      return {
        text: el.textContent,
        spills:
          el.scrollHeight > el.clientHeight + 1 ||
          el.scrollWidth > el.clientWidth + 1,
        lines: Math.round(
          el.clientHeight / Number.parseFloat(getComputedStyle(el).lineHeight),
        ),
      };
    });
    expect(box.text).toBe(LONGEST);
    expect(box.spills).toBe(false);
    // Otherwise the name was short enough to prove nothing.
    expect(box.lines).toBeGreaterThan(1);
    await page.getByRole("button", { name: "Larger text" }).click();
  }
});

test("a page that finds the run busy asks again with the same answer", async ({
  page,
  harness,
}) => {
  await page.goto(harness);
  await page.getByRole("textbox").fill("octo");
  const sent: unknown[] = [];
  await page.route("**/api/advance", async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length > 2) return route.continue();
    return route.fulfill({
      json: { status: "busy", until: Date.now() + 1_000 },
    });
  });
  await page.locator('[data-box="action:continue"] button').click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "registerApp",
  );
  expect(sent).toHaveLength(3);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[2]).toEqual(sent[0]);
});

test("a page does not repeat an event in the world while the run is busy", async ({
  page,
  harness,
}) => {
  await page.goto(harness);
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "chooseTarget",
  );
  const sent: string[] = [];
  await page.route("**/api/*", async (route) => {
    const { pathname } = new URL(route.request().url());
    sent.push(`${pathname} ${route.request().postData()}`);
    if (sent.length > 1) return route.continue();
    return route.fulfill({
      json: { status: "busy", until: Date.now() + 1_000 },
    });
  });
  await page.getByRole("button", { name: "Token expires" }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent).toEqual([
    '/api/world {"event":"expire-token"}',
    "/api/advance {}",
  ]);
  await expect(page.locator("body")).toHaveAttribute("data-phase", "awaiting");
});

/** Resize the page and wait until its boxes are drawn for the new width. */
async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await expect
    .poll(() =>
      page.locator('[data-box="title"]').evaluate((el) => {
        const [x = 0, , drawn = 0] = (el.dataset.model ?? "")
          .split(",")
          .map(Number);
        return 2 * x + drawn;
      }),
    )
    .toBe(width);
}

/** Make every interface the page is sent declare its primary action last. */
async function declarePrimaryLast(page: Page): Promise<void> {
  await page.route("**/api/*", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    status.request?.interface.actions.reverse();
    await route.fulfill({ response, json: status });
  });
}

/** The lines the browser drew the text of `selector` in, top to bottom. */
const linesOf = (page: Page, selector: string): Promise<string[]> =>
  page.locator(selector).evaluate((el) => {
    const text = el.firstChild as Text;
    const lines: { top: number; words: string }[] = [];
    for (let index = 0; index < text.data.length; index += 1) {
      const range = document.createRange();
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      const rect = range.getClientRects()[0];
      const last = lines[lines.length - 1];
      if (rect && (last === undefined || rect.top > last.top + 2)) {
        lines.push({ top: rect.top, words: "" });
      }
      const line = lines[lines.length - 1];
      if (line) line.words += text.data[index];
    }
    return lines.map(({ words }) => words.trimEnd());
  });

async function registerApp(page: Page, harness: string): Promise<void> {
  await page.goto(harness);
  await page.getByRole("textbox").fill("octo");
  await page.locator('[data-box="action:continue"] button').click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "registerApp",
  );
}

test("no line of body text is longer than 75 characters in the browser's own font", async ({
  page,
  harness,
}) => {
  await registerApp(page, harness);
  for (const width of [320, 768, 1024, 1280]) {
    await resize(page, width, 900);
    const lines = await linesOf(page, '[data-box="body"]');
    // Otherwise the body was short enough to prove nothing.
    expect(lines.join(" ").length).toBeGreaterThan(75);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(
      75,
    );
  }
});

test("a primary action declared last is on the first screen, and Tab goes from box to box as they are read", async ({
  page,
  harness,
}) => {
  await declarePrimaryLast(page);
  await registerApp(page, harness);
  for (const [width, height] of [
    [320, 568],
    [1280, 900],
  ] as const) {
    await resize(page, width, height);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      window.scrollTo(0, 0);
    });
    const primary = page.locator('#stage button[data-emphasis="primary"]');
    await expect(primary).toBeInViewport({ ratio: 1 });
    const read = await page.locator("#stage").evaluate((stage) =>
      Array.from(stage.querySelectorAll<HTMLElement>("button, input"))
        .map((el) => ({
          name: el.closest<HTMLElement>("[data-box]")?.dataset.box,
          at: el.getBoundingClientRect(),
        }))
        .sort((a, b) => a.at.top - b.at.top || a.at.left - b.at.left)
        .map(({ name }) => name),
    );
    expect(read).toHaveLength(3);
    const tabbed: (string | undefined)[] = [];
    await page.locator("#stage").evaluate((stage) => {
      stage.tabIndex = -1;
      stage.focus();
    });
    for (const _ of read) {
      await page.keyboard.press("Tab");
      tabbed.push(
        await page.evaluate(
          () =>
            document.activeElement?.closest<HTMLElement>("[data-box]")?.dataset
              .box,
        ),
      );
    }
    expect(tabbed).toEqual(read);
    // The first thing a person reads and reaches is the primary action.
    await expect(
      primary.locator("xpath=ancestor::*[@data-box][1]"),
    ).toHaveAttribute("data-box", tabbed[0] as string);
  }
});

test("the labels of buttons in a row sit on one line at every text size", async ({
  page,
  harness,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await registerApp(page, harness);
  for (const scale of ["1", "1.5"]) {
    await expect(page.locator("body")).toHaveAttribute("data-scale", scale);
    // Found and measured in one go: a redraw in between replaces the buttons.
    const labels = await page.locator("#stage").evaluate((stage) =>
      Array.from(stage.querySelectorAll("button"), (button) => {
        const range = document.createRange();
        range.selectNodeContents(button);
        const text = range.getBoundingClientRect();
        const box = button.getBoundingClientRect();
        return {
          baseline: text.bottom,
          left: box.left,
          lines: range.getClientRects().length,
        };
      }),
    );
    expect(labels).toHaveLength(3);
    // Side by side: otherwise there is no row to speak of.
    expect(new Set(labels.map(({ left }) => left)).size).toBe(3);
    for (const { baseline, lines } of labels) {
      expect(lines).toBe(1);
      expect(Math.abs(baseline - (labels[0]?.baseline ?? 0))).toBeLessThan(0.5);
    }
    await page.getByRole("button", { name: "Larger text" }).click();
  }
});
