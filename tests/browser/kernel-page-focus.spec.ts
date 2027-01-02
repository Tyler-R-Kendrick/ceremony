/**
 * The page of the GitHub connection on the kernel, where a control or the whole
 * page goes and comes back: what has the focus, and what is asked of the host.
 * The host is that of `kernel-page.spec.ts`.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "../fixtures/browser-test.js";

const test = base.extend<{ origin: string }>({
  origin: async ({}, use) => {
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
    await use(origin);
    child.kill();
    await exited;
  },
});

test.use({ actionTimeout: 15_000 });
test.setTimeout(90_000);

const open = async (page: Page, origin: string): Promise<void> => {
  await page.goto(`${origin}/?connector=github`);
  await expect(page.locator("ceremony-step")).toHaveAttribute(
    "data-request",
    /:chooseTarget:/,
    { timeout: 15_000 },
  );
};

test("the focus goes to the words that take the place of the control a person pressed", async ({
  page,
  origin,
}) => {
  await open(page, origin);
  await page.getByRole("button", { name: "Not now", exact: true }).focus();
  await page.keyboard.press("Enter");
  const run = page.locator("[data-kernel-run]");
  await expect(run).toHaveAttribute("data-status", "failed", {
    timeout: 15_000,
  });
  await expect(run.locator("[data-kernel-words]")).toBeFocused();
  // The way on is the next thing in the order of Tab.
  await page.keyboard.press("Tab");
  await expect(run.getByRole("button", { name: "Start again" })).toBeFocused();
});

test("a page the browser has kept forgets what it showed, and asks again when it is back", async ({
  page,
  origin,
}) => {
  await open(page, origin);
  const asked: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/kernel/")) asked.push(request.method());
  });
  // What the browser sends a page that it keeps, and one that it brings back.
  const sends = (type: "pagehide" | "pageshow"): Promise<void> =>
    page.evaluate((name) => {
      dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
    }, type);
  await sends("pagehide");
  await expect(page.locator("ceremony-step")).toHaveCount(0);
  expect(asked).toEqual([]);
  await sends("pageshow");
  await expect(page.locator("ceremony-step")).toHaveAttribute(
    "data-request",
    /:chooseTarget:/,
    { timeout: 15_000 },
  );
  expect(asked).toEqual(["GET"]);
});

test("a host with no style of its own shows which control has the focus", async ({
  page,
}) => {
  await page.setContent(
    `<style>${readFileSync(new URL("../../src/react/kernel.css", import.meta.url), "utf8")}</style>
     <div data-kernel-run style="--ceremony-accent: rgb(1, 2, 3)">
       <input aria-label="Account name"><button>Continue</button>
     </div>`,
  );
  for (const role of ["textbox", "button"] as const) {
    await page.keyboard.press("Tab");
    const control = page.getByRole(role);
    await expect(control).toBeFocused();
    await expect(control).toHaveCSS("outline-color", "rgb(1, 2, 3)");
    await expect(control).toHaveCSS("outline-style", "solid");
  }
});
