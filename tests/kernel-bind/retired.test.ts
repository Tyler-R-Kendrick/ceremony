/**
 * The path to GitHub from before the kernel, `AsyncGitHubChildren`, on a host
 * that has the connection on the kernel. Nothing begins there any more, and
 * what was begun there before the flag was turned still ends there. With the
 * flag off all of it is as it was.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import ts from "typescript";
import type { RecipeDefinition } from "../../src/core/recipe-contracts.js";
import { createCeremonyMcpHandler } from "../../src/server/mcp.js";
import { AsyncGitHubChildren } from "../../src/server/recipes/github.js";
import { githubConnectionRecipe } from "../../src/server/teaching-runtime.js";
import {
  ACCOUNT,
  alice,
  asked,
  assertTaken,
  type Browser,
  type Host,
  open,
  ORIGIN,
  TENANT,
} from "./host.js";

const TEACHING = "/api/v1/teaching";
const CAPABILITIES = ["executor", "author", "reviewer", "publisher"] as const;

/** Every method of the old path that is called while `work` goes on. */
async function reachedBy(work: () => Promise<void>): Promise<Set<string>> {
  const reached = new Set<string>();
  const { prototype } = AsyncGitHubChildren;
  const own = Object.getOwnPropertyDescriptors(prototype);
  for (const [name, { value }] of Object.entries(own)) {
    // A host registers the operations when it starts, whoever asks for them.
    if (name === "constructor" || name === "register") continue;
    assert.equal(typeof value, "function", name);
    Object.defineProperty(prototype, name, {
      configurable: true,
      writable: true,
      value(this: unknown, ...given: unknown[]) {
        reached.add(name);
        return Reflect.apply(value, this, given);
      },
    });
  }
  try {
    await work();
  } finally {
    Object.defineProperties(prototype, own);
  }
  return reached;
}

/** The answer to somebody who asks for a run, and whether it is a refusal. */
interface Said {
  readonly refused: boolean;
  readonly text: string;
}
type Way = (host: Host, browser: Browser) => Promise<Said>;

const post =
  (path: string, body: unknown, headers = {}): Way =>
  async (_, browser) => {
    const response = await browser.post(`${TEACHING}${path}`, body, headers);
    const text = await response.text();
    // An answer that is streamed has begun before anything is refused.
    return { refused: !response.ok || text.includes("event: error"), text };
  };

const tool =
  (name: string, input: unknown): Way =>
  async ({ runtime }) => {
    const mcp = createCeremonyMcpHandler(runtime, {
      resourceUrl: `${ORIGIN}/mcp`,
      issuer: "https://issuer.example",
      authenticate: () => ({ ...alice, capabilities: [...CAPABILITIES] }),
    });
    const response = await mcp.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer made-up",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: input },
        }),
      }),
    );
    const text = (await response?.text()) ?? "";
    assert.ok(text.includes('"content"'), text);
    return { refused: text.includes('"isError":true'), text };
  };

/** A recipe that people have published, and that somebody has run. */
const published =
  (
    connectorId: string,
    definition: RecipeDefinition,
    run: (input: unknown) => Way,
  ): Way =>
  async (host, browser) => {
    const actor = { ...alice, capabilities: [...CAPABILITIES] };
    const { recipes } = host.runtime;
    const draft = await recipes.createDraft(actor, definition);
    await recipes.review(actor, draft.id, draft.revision, draft.digest);
    const { version, digest } = await recipes.publish(
      actor,
      draft.id,
      draft.revision,
      draft.digest,
    );
    const { id } = definition;
    return run({ connectorId, id, version, digest, inputs: {} })(host, browser);
  };

const own: RecipeDefinition = { ...githubConnectionRecipe, id: "our-github" };
/** GitHub's steps in a recipe for another service. */
const placed: RecipeDefinition = {
  ...own,
  id: "our-jira",
  invocations: own.invocations.map((step) => ({
    ...step,
    connector: "github",
  })),
};
const execute = (input: unknown) => post("/recipes/execute", input);
const executeTool = (input: unknown) => tool("ceremony_recipe_execute", input);

/** Each way a route has to begin a run that goes to GitHub. */
const WAYS: Readonly<Record<string, Way>> = {
  "a run": post("/runs", { connectorId: "github" }),
  "a run that is streamed": post(
    "/runs",
    { connectorId: "github" },
    { accept: "text/event-stream" },
  ),
  "a run that is recorded": post("/runs", {
    connectorId: "github",
    teach: true,
  }),
  "a run for an account": post("/runs", {
    connectorId: "github",
    target: ACCOUNT,
  }),
  "a run by a method": post("/runs", {
    connectorId: "github",
    ceremony: "github-app",
  }),
  "an agent's run": post("/tools/connect", { connectorId: "github" }),
  "an agent's run over MCP": tool("ceremony_connect", {
    connectorId: "github",
  }),
  "a recipe": published("github", own, execute),
  "a recipe over MCP": published("github", own, executeTool),
  "a recipe for another service": published("jira", placed, execute),
  "a recipe for another service over MCP": published(
    "jira",
    placed,
    executeTool,
  ),
};

interface Run {
  readonly id: string;
  readonly status: string;
  readonly revision: number;
  readonly nodes: readonly { readonly id: string }[];
}

/** Tries each way on a host of its own, and goes on with a run there is. */
async function tryAll(t: TestContext, kernelGitHub: boolean) {
  const reached: string[] = [];
  const begun: string[] = [];
  const refused: string[] = [];
  for (const [name, way] of Object.entries(WAYS)) {
    const host = open(t, {
      kernelGitHub,
      allowTarget: async () => true,
      jira: {
        configuration: async () => ({
          version: "v1",
          clientId: "client",
          clientSecret: "made-up",
          siteUrl: "https://made-up.atlassian.net",
        }),
      },
    });
    const browser = host.as({ capabilities: [...CAPABILITIES] });
    const called = await reachedBy(async () => {
      const said = await way(host, browser);
      if (said.refused) refused.push(name);
      const runs = await host.store.transaction((tx) =>
        tx.list(TENANT, "run", 10),
      );
      if (runs.length > 0) begun.push(name);
      for (const { id } of runs) {
        const address = `${TEACHING}/runs/${encodeURIComponent(id)}`;
        const run = (await (await browser.get(address)).json()) as Run;
        await browser.post(`${address}/advance`, {
          nodeId: run.nodes[0]!.id,
          revision: run.revision,
          commandId: "first",
        });
      }
    });
    if (called.size > 0) reached.push(name);
    if (kernelGitHub) {
      // What the person is offered in its place.
      asked(await browser.begin(), "registerApp");
    }
  }
  return { reached, begun, refused };
}

test("with the flag off, each way to begin at GitHub reaches the old path", async (t) => {
  const every = Object.keys(WAYS);
  assert.deepEqual(await tryAll(t, false), {
    reached: every,
    begun: every,
    refused: [],
  });
});

test("with the flag on, no route reaches the old path, and none begins a run for it", async (t) => {
  assert.deepEqual(await tryAll(t, true), {
    reached: [],
    begun: [],
    refused: Object.keys(WAYS),
  });
});

/** What a person does to connect GitHub on the old path, one after the other. */
class OldRun {
  id = "";
  private address = "";
  constructor(private readonly github: Host["github"]) {}

  private get human() {
    return `${TEACHING}/github/${encodeURIComponent(this.id)}/human`;
  }

  async read(browser: Browser): Promise<Run> {
    const response = await browser.get(`${TEACHING}/runs/${this.id}`);
    assert.equal(response.status, 200);
    return (await response.json()) as Run;
  }

  readonly steps: readonly ((browser: Browser) => Promise<void>)[] = [
    async (browser) => {
      const response = await browser.post(`${TEACHING}/runs`, {
        connectorId: "github",
      });
      assert.equal(response.status, 200);
      this.id = ((await response.json()) as Run).id;
    },
    async (browser) => {
      const page = await browser.get(this.human);
      assert.equal(page.status, 200);
      this.address = this.github.create(await page.text());
    },
    async (browser) => assertTaken(await browser.get(this.address), this.id),
    async (browser) => {
      const sent = await browser.get(this.human);
      assert.equal(sent.status, 303);
      const at = sent.headers.get("location") ?? "";
      this.address = this.github.install(at);
    },
    async (browser) => assertTaken(await browser.get(this.address), this.id),
  ];
}

/** One deployment, with the flag off and with the flag on. */
function deployment(t: TestContext) {
  const off = open(t, { kernelGitHub: false });
  const on = open(t, { store: off.store }, off.github);
  return { github: off.github, off: off.as(), on: on.as() };
}

test("a run begun before the flag was turned on ends on the old path", async (t) => {
  // Whether the flag is on at each step.
  const turns = ["01111", "00111", "00011", "00001", "01010", "00110"];
  for (const turn of turns) {
    const { github, off, on } = deployment(t);
    const run = new OldRun(github);
    const reached = await reachedBy(async () => {
      for (const [at, step] of run.steps.entries()) {
        await step(turn[at] === "1" ? on : off);
      }
    });
    assert.ok(reached.has("verifyApp"), turn);
    assert.equal((await run.read(on)).status, "complete", turn);
    assert.equal((await run.read(off)).status, "complete", turn);
    assert.equal(github.conversions, 1, turn);
  }
});

test("a run begun before the flag was turned on can be cancelled with it on", async (t) => {
  const { github, off, on } = deployment(t);
  const run = new OldRun(github);
  await run.steps[0]!(off);
  await run.steps[1]!(off);
  const { revision } = await run.read(on);
  const cancel = `${TEACHING}/runs/${run.id}/cancel`;
  assert.equal((await on.post(cancel, { revision })).status, 200);
  assert.equal((await run.read(on)).status, "cancelled");
  // The person confirms the app all the same, and its code is not traded.
  await assert.rejects(run.steps[2]!(on));
  assert.equal(github.conversions, 0);
});

test("turning the flag off brings the old path back", async (t) => {
  const { github, off, on } = deployment(t);
  const { runId } = await on.begin();
  asked(await on.state(runId), "registerApp");
  const run = new OldRun(github);
  await assert.rejects(run.steps[0]!(on));
  for (const step of run.steps) await step(off);
  assert.equal((await run.read(off)).status, "complete");
  assert.equal(
    (await off.get(`/api/v1/kernel/github/runs/${runId}`)).status,
    404,
  );
  // Turned on again, the run of the kernel is where it was.
  asked(await on.state(runId), "registerApp");
});

const ROOT = join(import.meta.dirname, "..", "..");
const OLD = "src/server/recipes/github.ts";

/** The files under version control that import a module, by either extension. */
function importersOf(module: string): string[] {
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
    .filter((file) => existsSync(join(ROOT, file)));
  assert.ok(files.includes(module), `${module} is not there`);
  return files.filter((file) => {
    const { importedFiles } = ts.preProcessFile(
      readFileSync(join(ROOT, file), "utf8"),
      true,
      true,
    );
    return importedFiles.some(({ fileName }) => {
      if (!fileName.startsWith(".")) return false;
      const to = relative(ROOT, join(ROOT, dirname(file), fileName));
      return to.replace(/\.[jt]s$/, "") === module.replace(/\.ts$/, "");
    });
  });
}

test("nothing but what is listed here imports the old path", () => {
  assert.deepEqual(importersOf(OLD), [
    // Binds its operations, and resolves the return from an installation.
    "src/server/github-runtime.ts",
    // Has it in the public entry `@ceremony/auth/teaching`.
    "src/server/teaching.ts",
    // Its own tests.
    "tests/github-children.test.ts",
    "tests/github-installation-return.test.ts",
    "tests/github-run-cancel.test.ts",
    // This file.
    "tests/kernel-bind/retired.test.ts",
  ]);
});
