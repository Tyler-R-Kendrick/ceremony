/**
 * The kernel example in a real browser, on the cases an exploration reaches
 * only by luck: the longest account name at the narrowest width and largest
 * text, a run that another caller is on, and what a person meets that no box
 * shows: the length of a real line, where Tab goes, and where labels sit. The
 * page is drawn in each font stack of the harness, and what it tells the
 * layout about its font is compared with what the browser draws.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { FONT_STACKS, type FontStack } from "../../examples/kernel/fonts.js";
import { SHEET_DOMAIN } from "../../src/kernel/interface/sheet.js";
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

/**
 * Wait until the page has drawn its boxes for its present size: a new height
 * makes it replace them all, fields included, once more in the next frame.
 */
const settled = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

/** As long, in the widest letter: in most fonts it takes the most room. */
const WIDEST = "W".repeat(39);

const FONTS = Object.keys(FONT_STACKS) as FontStack[];

const inFont = (harness: string, font: FontStack): string =>
  `${harness}?font=${font}`;

for (const [font, account] of FONTS.flatMap((font) =>
  [LONGEST, WIDEST].map((account) => [font, account] as const),
)) {
  test(`the longest account name is drawn whole at every text size on the narrowest page, as ${account} in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    expect(account).toHaveLength(39);
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(inFont(harness, font));
    await page.getByRole("textbox").fill(account);
    await page.locator('[data-box="action:continue"] button').click();
    await expect(page.locator("body")).toHaveAttribute(
      "data-operator",
      "registerApp",
    );
    for (const scale of ["1", "1.5", "2"]) {
      await expect(page.locator("body")).toHaveAttribute("data-scale", scale);
      await settled(page);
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
            el.clientHeight /
              Number.parseFloat(getComputedStyle(el).lineHeight),
          ),
        };
      });
      expect(box.text).toBe(account);
      expect(box.spills, `at ${scale} the name spills from its box`).toBe(
        false,
      );
      // Otherwise the name was short enough to prove nothing.
      expect(box.lines).toBeGreaterThan(1);
      await page.getByRole("button", { name: "Larger text" }).click();
    }
  });
}

/** Boxes of the step whose text does not fit in them, by name. */
const cutOff = (page: Page): Promise<string[]> =>
  page.locator("#stage").evaluate((stage) =>
    Array.from(stage.querySelectorAll<HTMLElement>("[data-box]"))
      .filter((box) => {
        const held = box.querySelector("button") ?? box;
        const range = document.createRange();
        range.selectNodeContents(held);
        const text = range.getBoundingClientRect();
        const room = held.getBoundingClientRect();
        return (
          box.scrollHeight > box.clientHeight + 1 ||
          box.scrollWidth > box.clientWidth + 1 ||
          text.top < room.top - 1 ||
          text.bottom > room.bottom + 1
        );
      })
      .map((box) => box.dataset.box ?? ""),
  );

for (const font of FONTS) {
  test(`every text of an interface is drawn whole at every width and text size, in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    await page.goto(inFont(harness, font));
    const found: string[] = [];
    for (const operator of ["chooseTarget", "registerApp"]) {
      await expect(page.locator("body")).toHaveAttribute(
        "data-operator",
        operator,
      );
      for (const scale of ["1", "1.5", "2"]) {
        await expect(page.locator("body")).toHaveAttribute("data-scale", scale);
        for (const width of [320, 390, 480, 600, 768, 1024, 1280]) {
          await resize(page, width, 900);
          for (const name of await cutOff(page)) {
            found.push(`${operator} ${name} at ${width} and ${scale}`);
          }
        }
        await page.getByRole("button", { name: "Larger text" }).click();
      }
      if (operator === "registerApp") break;
      await settled(page);
      await page.getByRole("textbox").fill(WIDEST);
      await page.locator('[data-box="action:continue"] button').click();
      await expect(page.locator('[data-box="shows:target"]')).toHaveText(
        WIDEST,
      );
    }
    expect(found).toEqual([]);
  });
}

/** Characters a page may draw: every printable one in ASCII but the space. */
const PRINTABLE = Array.from({ length: 94 }, (_, index) =>
  String.fromCharCode(33 + index),
);

/**
 * The most any of `characters` takes in the page's own title, body or button,
 * letter spacing included, as a share of the font size.
 */
const widestDrawn = (page: Page, characters: readonly string[]) =>
  page.locator("#stage").evaluate((stage, each) => {
    let widest = 0;
    for (const element of stage.querySelectorAll<HTMLElement>(
      "h1, [data-box=body], button",
    )) {
      const probe = document.createElement("span");
      probe.style.cssText = "position: absolute; white-space: nowrap";
      element.append(probe);
      const size = Number.parseFloat(getComputedStyle(probe).fontSize);
      for (const character of each) {
        probe.textContent = character.repeat(20);
        const { width } = probe.getBoundingClientRect();
        widest = Math.max(widest, width / 20 / size);
      }
      probe.remove();
    }
    return widest;
  }, characters);

for (const font of FONTS) {
  test(`the page lays its text out for the widest character it draws, in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await registerApp(page, inFont(harness, font), WIDEST);
    await settled(page);
    await expect(page.locator("body")).toHaveCSS(
      "font-family",
      FONT_STACKS[font],
    );
    const letter = await widestDrawn(page, ["W"]);
    const narrow = await widestDrawn(page, ["i"]);
    if (font === "fixed") {
      expect(Math.abs(letter - narrow)).toBeLessThan(0.005);
    } else {
      // Otherwise the stack is as easy as a fixed-width font: it proves nothing.
      expect(letter).toBeGreaterThan(0.75);
      expect(narrow).toBeLessThan(letter / 2);
    }

    // What the page measured, once, and gave the layout: an input of the proof.
    const stated = await page.locator("#stage").getAttribute("data-advance");
    expect(
      stated,
      "the page states no advance measured from its font",
    ).not.toBeNull();
    const advance = Number(stated);
    const words = await page
      .locator("#stage")
      .evaluate((stage) => stage.textContent ?? "");
    const drawn = [...new Set(words.replaceAll(/\s/g, ""))];
    expect(advance).toBeGreaterThanOrEqual(
      (await widestDrawn(page, drawn)) - 0.005,
    );
    // Room for a character no font draws would leave boxes half empty.
    expect(advance).toBeLessThanOrEqual(
      (await widestDrawn(page, PRINTABLE)) * 1.05,
    );
    const [least, most] = SHEET_DOMAIN.advance ?? [NaN, NaN];
    expect(advance).toBeGreaterThanOrEqual(least);
    expect(advance).toBeLessThanOrEqual(most);

    // The layout used it: a shown value has the lines it needs at that advance.
    const value = await page
      .locator('[data-box="shows:target"]')
      .evaluate((el) => ({ width: el.clientWidth, height: el.clientHeight }));
    const lines = (spare: number): number =>
      Math.ceil(
        WIDEST.length / (Math.floor(value.width / (advance * 16)) - spare),
      );
    const given = Math.round(value.height / 24);
    expect(given).toBeGreaterThanOrEqual(lines(0));
    expect(given).toBeLessThanOrEqual(lines(1));
  });
}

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

/**
 * Resize the page and wait until its boxes are drawn for the new width. The
 * title is found and read in one go: a redraw replaces it, and a poll does not
 * try again after an element is lost between the two.
 */
async function resize(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const title = document.querySelector<HTMLElement>('[data-box="title"]');
        const [x = 0, , drawn = 0] = (title?.dataset.model ?? "")
          .split(",")
          .map(Number);
        return 2 * x + drawn;
      }),
    )
    .toBe(width);
  await settled(page);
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
  page.evaluate((selector) => {
    const text = document.querySelector(selector)?.firstChild;
    if (!(text instanceof Text)) throw new Error(`no text in ${selector}`);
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
  }, selector);

async function registerApp(
  page: Page,
  harness: string,
  account = "octo",
): Promise<void> {
  await page.goto(harness);
  await page.getByRole("textbox").fill(account);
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
