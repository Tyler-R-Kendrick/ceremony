/**
 * The kernel example in a real browser, on the cases an exploration reaches
 * only by luck: the longest account name at the narrowest width and largest
 * text, and a run that another caller is on.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test as base, expect } from "../fixtures/browser-test.js";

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
