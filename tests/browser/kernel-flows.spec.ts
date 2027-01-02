/**
 * Every flow in the harness, in a real browser: a person changes from one to
 * another by its links, and each shows an interface or an ending of its own. And
 * Bombadil on the harness with a file of flows that is wrong: it has to find
 * the transition that the file says the kernel does not allow. How a page and
 * the harness speak of a flow is in `tests/kernel/ui-harness.test.ts`.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  isOfFlow,
  type FlowModels,
  type Seen,
} from "../../examples/kernel/transitions.js";
import {
  test as base,
  expect,
  type Locator,
  type Page,
} from "../fixtures/browser-test.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const models = JSON.parse(
  readFileSync(`${root}examples/kernel/flows.json`, "utf8"),
) as FlowModels;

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
        env: { ...process.env, PORT: port },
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

/** What the page says of itself, once it has come to an interface or an ending. */
async function seenOn(page: Page): Promise<Seen> {
  await expect(page.locator("body")).toHaveAttribute(
    "data-phase",
    /^(awaiting|ended)$/,
  );
  return page.evaluate(() => {
    const { flow, run, operator, ending } = document.body.dataset;
    const step = document.querySelector("ceremony-step");
    return {
      flow: flow ?? "",
      run: run ?? "",
      request: step?.getAttribute("data-request") ?? "",
      operator: operator ?? "",
      ending: ending ?? "",
    };
  });
}

/** The page's link to a flow, whatever else its address says. */
const linkTo = (page: Page, flow: string): Locator =>
  page.locator(`a[href$="flow=${flow}"], a[href*="flow=${flow}&"]`);

test("each flow has a link on the page, which leads to an interface or an ending of that flow", async ({
  page,
  harness,
}) => {
  test.setTimeout(90_000);
  await page.goto(harness);
  expect((await seenOn(page)).flow).toBe("githubAppAccess");
  const names = Object.keys(models);
  expect(names).not.toEqual([]);
  for (const name of names) {
    await linkTo(page, name).click();
    await expect(page.locator("body")).toHaveAttribute("data-flow", name);
    const seen = await seenOn(page);
    expect(isOfFlow(models, seen), JSON.stringify(seen)).toBe(true);
    // The first run of a flow begins with nothing, so it asks where it can.
    if (models[name]?.interfaces.length !== 0) {
      expect(seen.operator, name).not.toBe("");
      await expect(page.locator("#stage h1")).toBeVisible();
    }
  }
});

test("a flow is where it was left when the person comes back to it, in the font they chose", async ({
  page,
  harness,
}) => {
  await page.goto(`${harness}?flow=githubAppAccess&font=wide`);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-operator",
    "registerApp",
  );
  const left = await seenOn(page);
  await linkTo(page, "apiKey").click();
  await expect(page.locator("body")).toHaveAttribute("data-flow", "apiKey");
  expect(new URL(page.url()).searchParams.get("font")).toBe("wide");
  expect((await seenOn(page)).operator).toBe("collect");
  await linkTo(page, "githubAppAccess").click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-flow",
    "githubAppAccess",
  );
  expect(await seenOn(page)).toEqual(left);
});

/**
 * Let Bombadil explore the GitHub App against the file of flows at `path`, and
 * give back how that ended: 0 is nothing violated and 2 is a violation.
 */
async function explore(
  path: string,
  seconds: number,
): Promise<{ code: number | null; said: string }> {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      `${root}scripts/kernel-bombadil.mjs`,
      `${seconds}s`,
      "fixed",
      "--flow",
      "githubAppAccess",
      "--model",
      path,
    ],
    {
      cwd: root,
      env: { ...process.env, PORT: await freePort() },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let said = "";
  child.stdout.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (said += chunk.toString("utf8")));
  const [code] = (await once(child, "close")) as [number | null];
  return { code, said };
}

test("an exploration finds a transition that the file says the kernel does not allow, and nothing where the file is right", async ({}, testInfo) => {
  test.setTimeout(150_000);
  const flow = models.githubAppAccess;
  const after = flow?.follows.chooseTarget ?? [];
  // The step that comes right after an account is named.
  expect(after).toContain("registerApp");
  const files = {
    right: models,
    wrong: {
      ...models,
      githubAppAccess: {
        ...flow,
        follows: {
          ...flow?.follows,
          chooseTarget: after.filter((came) => came !== "registerApp"),
        },
      },
    },
  };
  const pathOf = (name: keyof typeof files): string => {
    const path = testInfo.outputPath(`${name}.json`);
    writeFileSync(path, JSON.stringify(files[name]));
    return path;
  };
  const wrong = await explore(pathOf("wrong"), 60);
  expect(wrong.said).toContain("onlyTransitionsTheKernelAllows was violated");
  expect(wrong.code).toBe(2);
  const right = await explore(pathOf("right"), 15);
  expect(right.said).not.toContain("was violated");
  expect(right.code).toBe(0);
});
