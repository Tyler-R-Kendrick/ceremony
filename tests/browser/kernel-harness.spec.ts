/**
 * The kernel example in a real browser, on the cases an exploration reaches
 * only by luck: the longest account name at the narrowest width and largest
 * text, a run that another caller is on, and what a person meets that no box
 * shows: the length of a real line, where Tab goes, and where labels sit. The
 * page is drawn in each font stack of the harness, and what it tells the
 * layout about its font is compared with what the browser draws. Two of the
 * properties an exploration checks are tried on pages that break them.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { FONT_STACKS, type FontStack } from "../../examples/kernel/fonts.js";
import { SHEET_DOMAIN } from "../../src/kernel/interface/sheet.js";
import { test as base, expect, type Page } from "../fixtures/browser-test.js";
import { buttonSides } from "../kernel/support.js";

/**
 * Each test has a harness of its own: runs and values live in its process.
 * `handOffMs` is how long a person has for each step that sends them to
 * GitHub; the harness reads it from `HAND_OFF_MS`.
 */
const test = base.extend<{ harness: string; handOffMs: number | undefined }>({
  handOffMs: [undefined, { option: true }],
  harness: async ({ handOffMs }, use) => {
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
        env: {
          ...process.env,
          PORT: String(port),
          ...(handOffMs === undefined
            ? {}
            : { HAND_OFF_MS: String(handOffMs) }),
        },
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
 * Wait until the page has laid its boxes out for its present size: a new height
 * makes it move them once more in the next frame.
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
      // Found and measured in one go: a new step replaces the box, and one that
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
    // Found and measured in one go: a box that a new step has replaced has no size.
    const value = await page.evaluate(() => {
      const el = document.querySelector('[data-box="shows:target"]');
      if (el === null) throw new Error("the name is not on the page");
      return { width: el.clientWidth, height: el.clientHeight };
    });
    const lines = (spare: number): number =>
      Math.ceil(
        WIDEST.length / (Math.floor(value.width / (advance * 16)) - spare),
      );
    const given = Math.round(value.height / 24);
    expect(given).toBeGreaterThanOrEqual(lines(0));
    expect(given).toBeLessThanOrEqual(lines(1));
  });
}

test("what a person has typed stays when the page is laid out again", async ({
  page,
  harness,
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(harness);
  await settled(page);
  const field = page.getByRole("textbox");
  await field.pressSequentially("octocat");
  await field.press("ArrowLeft");
  const place = (): Promise<string | null> =>
    page.locator('[data-box="field:login"]').getAttribute("data-model");

  const wide = await place();
  await resize(page, 320, 900);
  await settled(page);
  expect(await place(), "the page was not laid out again").not.toBe(wide);
  await expect(field).toHaveValue("octocat");
  await expect(field).toBeFocused();
  // The next letter goes where the person was, not at the end.
  await page.keyboard.type("-");
  await expect(field).toHaveValue("octoca-t");

  await page.getByRole("button", { name: "Larger text" }).click();
  await settled(page);
  await expect(field).toHaveValue("octoca-t");
  await page.locator('[data-box="action:continue"] button').click();
  await expect(page.locator('[data-box="shows:target"]')).toHaveText(
    "octoca-t",
  );
});

test("an answered step stays answered when the page is laid out again", async ({
  page,
  harness,
}) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(harness);
  await settled(page);
  await page.getByRole("textbox").fill("octocat");
  const sent: unknown[] = [];
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/advance", async (route) => {
    sent.push(route.request().postDataJSON());
    await held;
    await route.continue();
  });
  const place = (): Promise<string | null> =>
    page.locator('[data-box="field:login"]').getAttribute("data-model");

  const wide = await place();
  const go = page.locator('[data-box="action:continue"] button');
  await go.click();
  const step = page.locator("ceremony-step");
  await expect(step).toHaveAttribute("data-answered");
  await page.setViewportSize({ width: 320, height: 900 });
  await expect.poll(place, "the page was not laid out again").not.toBe(wide);
  await expect(step).toHaveAttribute("data-answered");
  await go.click({ force: true });

  release();
  await expect(page.locator('[data-box="shows:target"]')).toHaveText("octocat");
  expect(sent).toHaveLength(1);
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

/**
 * Resize the page and wait until its boxes are drawn for the new width. The
 * title is found and read in one go: a new step replaces it, and a poll does not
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
  // The page places its boxes once more, over whatever a test sets on them.
  await settled(page);
}

/** The most characters on one line of body text. */
const MEASURE = 75;

/** Lines of body text over `MEASURE` characters, by the width they appear at. */
interface BodyLines {
  readonly over: readonly string[];
  /** The most characters on a line at the widest page and default text size. */
  readonly widest: number;
}

/**
 * Count the characters the browser draws on each line of the body, at widths
 * from the narrowest page to the widest and at every text size.
 */
const bodyLines = (page: Page): Promise<BodyLines> =>
  page.evaluate((measure) => {
    const stage = document.querySelector<HTMLElement>("#stage");
    const larger = document.querySelector<HTMLElement>("#scale");
    if (stage === null || larger === null) throw new Error("no stage");
    const over: string[] = [];
    let widest = 0;
    for (let width = 320; width <= 1280; width += 10) {
      stage.style.width = `${width}px`;
      for (let size = 0; size < 3; size += 1) {
        // Drawn before this returns, for the width the stage has now.
        larger.click();
        const { scale } = document.body.dataset;
        const text = stage.querySelector('[data-box="body"]')
          ?.firstChild as Text;
        let top = Number.NEGATIVE_INFINITY;
        let from = 0;
        const end = (to: number): void => {
          const { length } = text.data.slice(from, to).trim();
          if (length > measure) over.push(`${length} at ${width} and ${scale}`);
          if (width === 1280 && scale === "1") {
            widest = Math.max(widest, length);
          }
          from = to;
        };
        for (let index = 0; index < text.length; index += 1) {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          const rect = range.getClientRects()[0];
          if (rect === undefined || rect.top <= top + 2) continue;
          if (index > 0) end(index);
          top = rect.top;
        }
        end(text.length);
      }
    }
    return { over, widest };
  }, MEASURE);

/** Make every interface the page is sent say `body`. */
async function declareBody(page: Page, body: string): Promise<void> {
  await page.route("**/api/*", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    if (status.request) status.request.interface.body = body;
    await route.fulfill({ response, json: status });
  });
}

/**
 * Bodies of more than one line. Nobody writes the last two; a limit that holds
 * for them rests on the letters a line has, not on what letters are like on
 * average.
 */
const BODIES = {
  "its own words": undefined,
  "the narrowest letters": "ill till fill it is still ".repeat(10).trim(),
  "narrow letters and then wide ones": `${"ill till fill it is still ".repeat(7)}${"WWW MMMM WW ".repeat(12).trim()}`,
};

for (const [font, copy] of FONTS.flatMap((font) =>
  (Object.keys(BODIES) as (keyof typeof BODIES)[]).map(
    (copy) => [font, copy] as const,
  ),
)) {
  test(`no line of body text is longer than ${MEASURE} characters as the browser draws it, with ${copy} in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    test.setTimeout(90_000);
    const body = BODIES[copy];
    if (body !== undefined) await declareBody(page, body);
    await registerApp(page, inFont(harness, font));
    const text = await page.locator('[data-box="body"]').textContent();
    // Otherwise the body is short enough to prove nothing.
    expect(text?.length).toBeGreaterThan(MEASURE);
    if (body !== undefined) expect(text).toBe(body);
    const { over, widest } = await bodyLines(page);
    expect(over).toEqual([]);
    // Lines of a few words would keep the limit and be no easier to follow.
    if (copy !== "narrow letters and then wide ones") {
      expect(widest).toBeGreaterThanOrEqual(45);
    }
  });
}

/**
 * The properties of `examples/kernel/properties.ts` that look at one state, as
 * functions of the page as it is. Bombadil's own library exists only inside
 * its program, so what the file takes from it is stood in for here.
 */
let properties: Promise<string> | undefined;
const bundled = (): Promise<string> =>
  (properties ??= build({
    entryPoints: [
      fileURLToPath(
        new URL("../../examples/kernel/properties.ts", import.meta.url),
      ),
    ],
    bundle: true,
    format: "iife",
    globalName: "kernelProperties",
    platform: "browser",
    target: "es2022",
    write: false,
    plugins: [
      {
        name: "bombadil-stand-in",
        setup(builder) {
          builder.onResolve({ filter: /^@antithesishq\// }, ({ path }) => ({
            path,
            namespace: "stand-in",
          }));
          builder.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
            contents: `
              const formula = (holds) => ({
                holds,
                implies: () => formula(),
                within: () => formula(),
              });
              export const always = (holds) => formula(holds);
              export const now = () => formula();
              export const next = () => formula();
              export const eventually = () => formula();
              export const actions = () => ({ when: () => ({}) });
              export const extract = (read) => ({
                get current() {
                  return read({ document, window });
                },
              });
            `,
          }));
        },
      },
    ],
  }).then(({ outputFiles }) => outputFiles[0]?.text ?? ""));

/** Whether the property called `name` holds on the page as it is now. */
async function holds(page: Page, name: string): Promise<boolean> {
  const script = await bundled();
  return page.evaluate(
    ([source, property]) => {
      const all = new Function(`${source}; return kernelProperties;`)() as {
        [name: string]: { holds?: () => boolean } | undefined;
      };
      const found = all[property as string]?.holds;
      if (typeof found !== "function") {
        throw new Error(`no property "${property}" of one state`);
      }
      return found();
    },
    [script, name],
  );
}

for (const font of FONTS) {
  test(`the property that no character is wider than measured fails where the page states no measure, in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    await registerApp(page, inFont(harness, font));
    const property = "noCharacterIsWiderThanMeasured";
    const state = (advance: string | null): Promise<void> =>
      page.locator("#stage").evaluate((stage, value) => {
        if (value === null) stage.removeAttribute("data-advance");
        else stage.setAttribute("data-advance", value);
      }, advance);
    const stated = await page.locator("#stage").getAttribute("data-advance");
    expect(await holds(page, property)).toBe(true);
    await state("0.1");
    expect(await holds(page, property)).toBe(false);
    for (const nothing of [null, "", "wide"]) {
      await state(nothing);
      expect(await holds(page, property), `with ${nothing} stated`).toBe(false);
    }
    await state(stated);
    expect(await holds(page, property)).toBe(true);
  });

  test(`the property on the length of a body line counts the characters drawn, in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await registerApp(page, inFont(harness, font));
    const property = "bodyLinesAreShortEnoughToFollow";
    /** Draw the body as one line of `count` characters, most of them narrow. */
    const line = (count: number): Promise<number> =>
      page.evaluate((length) => {
        // Found and measured in one go: a new step replaces the box, and one that
        // is off the page has no lines.
        const body = document.querySelector<HTMLElement>('[data-box="body"]');
        if (body === null) throw new Error("the page has no body text");
        body.textContent = `W${"i".repeat(length - 1)}`;
        body.style.width = "max-content";
        const range = document.createRange();
        range.selectNodeContents(body);
        return range.getClientRects().length;
      }, count);
    expect(await line(MEASURE)).toBe(1);
    expect(await holds(page, property)).toBe(true);
    expect(await line(MEASURE + 1)).toBe(1);
    expect(await holds(page, property)).toBe(false);
  });
}

/**
 * What does not fit in the step at each pixel from the narrowest page to the
 * widest, at every text size: a text larger than what holds it, or a field's
 * control that leaves its box, or leaves over anything but whole lines for the
 * label, which is when the page and the layout differ on its size or margin.
 */
const misfits = (page: Page) =>
  page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>("#stage");
    const larger = document.querySelector<HTMLElement>("#scale");
    if (stage === null || larger === null) throw new Error("no stage");
    const found: string[] = [];
    const drawn = new Set<string>();
    for (let width = 320; width <= 1280; width += 1) {
      stage.style.width = `${width}px`;
      for (let size = 0; size < 3; size += 1) {
        // Drawn before this returns, for the width the stage has now.
        larger.click();
        const { scale } = document.body.dataset;
        const [x = 0, , title = 0] = (
          stage.querySelector<HTMLElement>('[data-box="title"]')?.dataset
            .model ?? ""
        )
          .split(",")
          .map(Number);
        drawn.add(`${2 * x + title} at ${scale}`);
        for (const box of stage.querySelectorAll<HTMLElement>("[data-box]")) {
          const at = `${box.dataset.box} at ${width} and ${scale}`;
          const held = box.querySelector("button") ?? box;
          const range = document.createRange();
          range.selectNodeContents(held);
          const text = range.getBoundingClientRect();
          const outer = held.getBoundingClientRect();
          const left = outer.left + held.clientLeft;
          const top = outer.top + held.clientTop;
          if (
            held.scrollHeight > held.clientHeight + 1 ||
            held.scrollWidth > held.clientWidth + 1 ||
            text.top < top - 1 ||
            text.bottom > top + held.clientHeight + 1 ||
            text.left < left - 1 ||
            text.right > left + held.clientWidth + 1
          ) {
            found.push(at);
          }
          const input = box.querySelector("input");
          if (input !== null) {
            const style = getComputedStyle(input);
            const control = input.getBoundingClientRect();
            const rest =
              outer.height -
              control.height -
              Number.parseFloat(style.marginTop);
            const line = Number.parseFloat(style.lineHeight);
            if (
              control.bottom > outer.bottom + 1 ||
              Math.abs(rest - Math.round(rest / line) * line) > 0.5
            ) {
              found.push(`the control of ${at}`);
            }
          }
        }
      }
    }
    return { found, drawn: [...drawn] };
  });

for (const font of FONTS) {
  test(`no button's content is larger than the button, nor any text than its box, at any pixel of width and any text size, in the ${font} font stack`, async ({
    page,
    harness,
  }) => {
    test.setTimeout(120_000);
    const every = Array.from({ length: 961 }, (_, index) =>
      ["1.5", "2", "1"].map((scale) => `${320 + index} at ${scale}`),
    ).flat();
    await page.goto(inFont(harness, font));
    const found: string[] = [];
    for (const operator of ["chooseTarget", "registerApp", "installApp"]) {
      await expect(page.locator("body")).toHaveAttribute(
        "data-operator",
        operator,
      );
      const swept = await misfits(page);
      // Every width and size was drawn: none was measured on a stale page.
      expect(swept.drawn.toSorted()).toEqual(every.toSorted());
      found.push(...swept.found.map((what) => `${operator} ${what}`));
      await settled(page);
      if (operator === "chooseTarget") {
        await page.getByRole("textbox").fill("octo");
      }
      await page.locator('#stage button[data-emphasis="primary"]').click();
    }
    expect(found).toEqual([]);
  });
}

test("a button's padding and border take exactly what the layout keeps for them", async ({
  page,
  harness,
}) => {
  await registerApp(page, harness);
  for (const scale of ["1", "1.5", "2"]) {
    await expect(page.locator("body")).toHaveAttribute("data-scale", scale);
    // Found and measured in one go: a new step in between replaces the buttons.
    const buttons = await page.locator("#stage").evaluate((stage) =>
      Array.from(stage.querySelectorAll("button"), (element) => {
        const style = getComputedStyle(element);
        const sum = (...properties: string[]): number =>
          properties
            .map((name) => Number.parseFloat(style.getPropertyValue(name)))
            .reduce((total, each) => total + each, 0);
        return {
          sides: sum(
            "padding-left",
            "padding-right",
            "border-left-width",
            "border-right-width",
          ),
          ends: sum(
            "padding-top",
            "padding-bottom",
            "border-top-width",
            "border-bottom-width",
          ),
        };
      }),
    );
    expect(buttons).toHaveLength(3);
    for (const { sides, ends } of buttons) {
      expect(sides).toBeCloseTo(buttonSides(), 3);
      // The layout adds this to the lines of a label.
      expect(ends).toBeLessThanOrEqual(20);
    }
    await page.getByRole("button", { name: "Larger text" }).click();
  }
});

test.describe("with a deadline on what a person does at GitHub", () => {
  test.use({ handOffMs: 2_000 });

  for (const operator of ["registerApp", "installApp"])
    test(`a request of ${operator} closes by itself on the page, with nobody acting`, async ({
      page,
      harness,
    }) => {
      await registerApp(page, harness);
      if (operator === "installApp") {
        await page.locator('[data-box="action:create"] button').click();
      }
      await expect(page.locator("body")).toHaveAttribute(
        "data-operator",
        operator,
      );
      const step = page.locator("ceremony-step");
      const request = await step.getAttribute("data-request");
      expect(request).toBeTruthy();
      const answers: string[] = [];
      page.on("request", (sent) => {
        if (sent.postData()?.includes("action")) answers.push(sent.url());
      });
      // Nothing is clicked, typed or resized from here on.
      await expect
        .poll(
          () =>
            page.evaluate(
              (first) =>
                document.body.dataset.phase === "ended" ||
                (document.body.dataset.phase === "awaiting" &&
                  document
                    .querySelector("ceremony-step")
                    ?.getAttribute("data-request") !== first),
              request,
            ),
          { timeout: 8_000 },
        )
        .toBe(true);
      expect(answers).toEqual([]);
    });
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
    // Found and measured in one go: a new step in between replaces the buttons.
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
