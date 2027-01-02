import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { flows } from "../../examples/kernel/flows.js";
import { valueOf, words } from "../../examples/kernel/values.js";
import { World } from "../../examples/kernel/world.js";
import { checkValue } from "../../src/kernel/ceremony.js";
import { check, derive, type Ceremony } from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import {
  wrappedLines,
  wrapThresholds,
} from "../../src/kernel/interface/sheet.js";
import fc from "fast-check";
import { options } from "./support.js";

const model = JSON.parse(
  readFileSync(
    new URL("../../examples/kernel/model.json", import.meta.url),
    "utf8",
  ),
) as {
  ceremony: string;
  interfaces: string[];
  endings: string[];
  shows: Record<string, Record<string, number>>;
};

test("the browser properties name exactly the interfaces the flow derives", () => {
  const ceremony = githubAppAccess as unknown as Ceremony;
  assert.equal(model.ceremony, ceremony.id);
  assert.deepEqual(
    model.interfaces,
    derive(ceremony)
      .components.filter((component) => component.need !== "unreachable")
      .map((component) => component.operator),
  );
});

test("the browser properties name exactly the values each interface shows, with their bounds", () => {
  const ceremony = githubAppAccess as unknown as Ceremony;
  assert.deepEqual(
    model.shows,
    Object.fromEntries(
      model.interfaces.flatMap((id) => {
        const shows = ceremony.operators[id]?.interface?.shows ?? [];
        return shows.length === 0
          ? []
          : [
              [
                id,
                Object.fromEntries(
                  shows.map((name) => [name, ceremony.facts[name]?.longest]),
                ),
              ],
            ];
      }),
    ),
  );
});

interface Awaiting {
  readonly status: string;
  /** The moment the request closes, on the harness's clock. */
  readonly wakeAt?: number;
  readonly request: {
    readonly requestId: string;
    readonly operator: string;
    /** Whether an agent on the page may answer. */
    readonly agentAnswers?: boolean;
    /** The words the page draws for each shown fact, and their bound. */
    readonly shown?: Readonly<
      Record<string, { readonly text: string; readonly longest: number }>
    >;
  };
}

/** The harness in a process of its own, and the page's one call to it. */
async function harness(
  t: TestContext,
  environment: Readonly<Record<string, string>> = {},
): Promise<(answer: object) => Promise<Awaiting>> {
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
      env: { ...process.env, PORT: String(port), ...environment },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  const lines = createInterface({ input: child.stdout });
  await Promise.race([
    once(lines, "line"),
    exited.then(() => Promise.reject(new Error("the harness did not start"))),
  ]);
  return async (answer) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/advance`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(answer),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as Awaiting;
  };
}

test("the harness sends the page the words of each shown value, whole and with their bound", async (t) => {
  const send = await harness(t);
  const login = "a-login-of-thirty-nine-characters-long-";
  assert.equal(login.length, 39);
  const asked = await send({});
  assert.equal(asked.request.operator, "chooseTarget");
  const register = await send({
    requestId: asked.request.requestId,
    action: "continue",
    fields: { login },
  });
  assert.equal(register.request.operator, "registerApp");
  const shown = { target: { text: login, longest: 39 } };
  assert.deepEqual(register.request.shown, shown);
  const install = await send({
    requestId: register.request.requestId,
    action: "create",
  });
  assert.equal(install.request.operator, "installApp");
  assert.deepEqual(install.request.shown, shown);
});

test("the harness tells the page which request an agent may answer: the account's name, and no hand-off", async (t) => {
  const send = await harness(t);
  const asked = await send({});
  assert.equal(asked.request.operator, "chooseTarget");
  assert.equal(asked.request.agentAnswers, true);
  const register = await send({
    requestId: asked.request.requestId,
    action: "continue",
    fields: { login: "octo" },
  });
  assert.equal(register.request.operator, "registerApp");
  assert.equal(register.request.agentAnswers, false);
});

test("an account name longer than its bound is asked for again, never cut short and shown", async (t) => {
  const send = await harness(t);
  const asked = await send({});
  const refused = await send({
    requestId: asked.request.requestId,
    action: "continue",
    fields: { login: "x".repeat(40) },
  });
  assert.equal(refused.request.operator, "chooseTarget");
  assert.ok(!JSON.stringify(refused).includes("xxx"));
  const accepted = await send({
    requestId: refused.request.requestId,
    action: "continue",
    fields: { login: "octo" },
  });
  assert.equal(accepted.request.operator, "registerApp");
  assert.deepEqual(accepted.request.shown, {
    target: { text: "octo", longest: 39 },
  });
});

/** How long a person has at GitHub, short enough to wait for. */
const HAND_OFF_MS = 1_500;

/**
 * A harness whose hand-offs close after `HAND_OFF_MS`, waiting for the person
 * to install the app: a step that is asked for again once it has closed.
 */
async function handedOff(t: TestContext) {
  const send = await harness(t, { HAND_OFF_MS: String(HAND_OFF_MS) });
  const asked = await send({});
  const register = await send({
    requestId: asked.request.requestId,
    action: "continue",
    fields: { login: "octo" },
  });
  const before = Date.now();
  const open = await send({
    requestId: register.request.requestId,
    action: "create",
  });
  const after = Date.now();
  assert.equal(open.request.operator, "installApp");
  return { send, open, before, after };
}

test("the harness tells the page when a request closes, and says the same each time it is asked", async (t) => {
  const { send, open, before, after } = await handedOff(t);
  const { wakeAt } = open;
  assert.ok(wakeAt !== undefined, "the harness does not say when it closes");
  assert.ok(wakeAt >= before + HAND_OFF_MS && wakeAt <= after + HAND_OFF_MS);
  assert.equal((await send({})).wakeAt, wakeAt);
});

test("the harness closes a request at its deadline with nobody asking, and takes no answer to it afterwards", async (t) => {
  const { send, open, after } = await handedOff(t);
  // Nothing is sent for most of the time a second request would be open for.
  await setTimeout(1.6 * HAND_OFF_MS);
  const asked = Date.now();
  const next = await send({
    requestId: open.request.requestId,
    action: "install",
  });
  assert.equal(next.status, "awaiting");
  assert.equal(next.request.operator, "installApp");
  assert.notEqual(next.request.requestId, open.request.requestId);
  // One that opened only when it was asked for would close this long after.
  assert.ok(next.wakeAt !== undefined);
  assert.ok(
    next.wakeAt < asked + HAND_OFF_MS,
    "the request was open past its deadline until somebody asked",
  );
  assert.ok(next.wakeAt <= after + 2 * HAND_OFF_MS + 500);
});

test("the browser properties allow exactly the endings the model checker finds", () => {
  const found = new Set(
    check(githubAppAccess as unknown as Ceremony, {
      invalidations: 2,
    }).endings.map((ending) =>
      ending.failure === null
        ? "success"
        : ending.failure.kind === "terminal"
          ? ending.failure.reason
          : ending.failure.kind,
    ),
  );
  // "unstable" needs more stale reports than this flow's budget, which the
  // bounds used here do not reach; the interpreter can still end that way.
  found.add("unstable");
  assert.deepEqual([...found].sort(), [...model.endings].sort());
});

const copy = fc
  .array(
    fc.string({
      unit: fc.constantFrom("a", "b", "c"),
      minLength: 1,
      maxLength: 12,
    }),
    {
      minLength: 1,
      maxLength: 12,
    },
  )
  .map((words) => words.join(" "));

test("more room never needs more lines, and every line holds what it is given", () => {
  fc.assert(
    fc.property(copy, fc.integer({ min: 1, max: 40 }), (words, capacity) => {
      const lines = wrappedLines(words, capacity);
      assert.ok(lines >= 1);
      assert.ok(wrappedLines(words, capacity + 1) <= lines);
      // Enough lines for every character even if no space were wasted.
      const letters = words.replaceAll(" ", "").length;
      assert.ok(lines * capacity >= letters);
    }),
    options,
  );
});

test("each threshold is the least room at which the text fits that many lines", () => {
  fc.assert(
    fc.property(copy, (words) => {
      const most = wrappedLines(words, 1);
      wrapThresholds(words, most).forEach((capacity, index) => {
        const count = index + 1;
        assert.ok(wrappedLines(words, capacity) <= count);
        if (capacity > 1) assert.ok(wrappedLines(words, capacity - 1) > count);
      });
    }),
    options,
  );
});

test("the harness has a value for every fact it can come to hold, in every flow, and each is one its fact takes as it is", async () => {
  for (const [name, flow] of Object.entries(flows)) {
    for (const [fact, { value, longest = 0 }] of Object.entries(flow.facts)) {
      // The harness has configured no GitHub App.
      if (fact === "appConfig") continue;
      for (const run of [1, 2, 3, 4]) {
        const making = { serial: 9_999, run, typed: "", longest };
        const made = valueOf(flow.id, fact, making);
        assert.deepEqual(
          await checkValue(value, made),
          { ok: true, value: made },
          `${fact} of ${name}`,
        );
        if (longest === 0) continue;
        const { length } = words[fact]?.(made) ?? "";
        assert.ok(length > 0 && length <= longest, `${fact}: ${length}`);
        // The second run in four has the longest there is.
        if (run === 2) assert.equal(length, longest);
      }
    }
  }
});

test("an address in characters the page has not measured is asked for again, and one it has measured is taken", async () => {
  const world = new World(flows.magicLink as Ceremony, new Map());
  const typing = (address: string) =>
    world.answer("askAddress", {
      requestId: "1",
      action: "send",
      fields: { address },
    });
  for (const address of ["octo\u{1f98a}@mail.example", "\uff0a@mail.example"]) {
    assert.deepEqual(await typing(address), { requestId: "1", action: "send" });
  }
  assert.deepEqual((await typing("octo@mail.example"))?.values, {
    address: "octo@mail.example",
  });
  assert.equal((await typing("a".repeat(255)))?.values, undefined);
});
