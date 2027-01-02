/**
 * A browser that stops answering. Playwright gives `evaluate`, `count` and
 * `close` no time limit of their own, so one call into a page whose script
 * never yields would hold a sign-in for ever. Every attempt has to end.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { chromium, type Browser } from "playwright-core";
import {
  createAuthorizationBrowser,
  type IsolatedAccount,
} from "../src/server/browser-executor.js";

const TIMEOUT = 1_500;
/** Past its deadline an attempt may take this long to notice and tear down. */
const LIMIT = TIMEOUT + 30_000;

const never = () => new Promise<never>(() => {});

/** The page answers for a moment and then runs a script that never ends. */
const stuck = "<script>setTimeout(() => { for (;;); }, 300)</script>";

async function provider(t: TestContext, page: string, after = "") {
  let submissions = 0;
  const server = createServer((request, response) => {
    if (request.method === "POST") submissions += 1;
    request.resume();
    response.setHeader("content-type", "text/html");
    response.end(request.method === "POST" ? after : page);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    submissions: () => submissions,
  };
}

async function launch(t: TestContext): Promise<Browser> {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  return browser;
}

/** The result, or a failure once the limit has passed. */
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("the sign-in was still held")),
          LIMIT,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const input = (origin: string) => ({
  startUrl: `${origin}/login`,
  redirectUri: `${origin}/callback`,
  allowedOrigins: [origin],
  timeoutMs: TIMEOUT,
});

test("a page that stops answering ends the attempt as a timeout", async (t) => {
  const site = await provider(t, `<h1>Loading</h1>${stuck}`);
  const browser = await launch(t);
  const executor = createAuthorizationBrowser({
    driveGraceMs: 10_000,
    open: async () => ({ browser, close: async () => {} }),
  });
  const result = await inTime(
    executor.complete({ ...input(site.origin), sessionKey: "stuck" }),
  );
  // Nobody can go on in a page that does not answer, so none is kept.
  assert.deepEqual(result, { status: "blocked", reason: "timeout" });
  assert.equal(await executor.screenshot?.("stuck"), undefined);
  assert.equal(browser.contexts().length, 0);
});

test("a kept session whose page stopped answering ends when it is taken up again", async (t) => {
  const site = await provider(t, `<h1>Loading</h1>${stuck}`);
  const browser = await launch(t);
  let steps = 0;
  const executor = createAuthorizationBrowser({
    driveGraceMs: 10_000,
    open: async () => ({ browser, close: async () => {} }),
    // The model only waits at first, so the drive ends at its own deadline
    // and the session is kept for a person.
    interpreter: async () => {
      steps += 1;
      return { action: "wait" as const };
    },
  });
  const attempt = { ...input(site.origin), sessionKey: "kept" };
  const kept = await inTime(executor.complete(attempt));
  assert.deepEqual(kept, {
    status: "blocked",
    reason: "timeout",
    sessionPending: true,
  });
  assert.ok(steps > 0);
  const resumed = await inTime(
    executor.complete({ ...attempt, resumeSession: true }),
  );
  assert.equal(resumed.status, "blocked");
  await inTime(Promise.resolve(executor.close?.("kept")));
  assert.equal(browser.contexts().length, 0);
});

test("a registration whose page stops answering is submitted once and stays journaled", async (t) => {
  const site = await provider(
    t,
    `<h1>Sign up</h1><form method="post" action="/signup">
      <input name="email" type="email"><input name="password" type="password">
      <button>Create account</button></form>`,
    `<h1>One moment</h1>${stuck}`,
  );
  const browser = await launch(t);
  const staged: IsolatedAccount[] = [];
  let published = 0;
  const executor = createAuthorizationBrowser({
    driveGraceMs: 10_000,
    open: async () => ({ browser, close: async () => {} }),
  });
  const result = await inTime(
    executor.complete({
      ...input(site.origin),
      generateAccount: true,
      preferredUsername: "chosen@fixture.test",
      vault: {
        get: async () => undefined,
        stage: async (account) => {
          staged.push(account);
        },
        put: async () => {
          published += 1;
        },
      },
    }),
  );
  assert.deepEqual(result, { status: "blocked", reason: "timeout" });
  assert.equal(site.submissions(), 1);
  assert.equal(staged.length, 1);
  assert.equal(published, 0);
});

for (const held of ["context", "browser"] as const)
  test(`a ${held} that never closes does not hold the result`, async (t) => {
    const site = await provider(t, "<h1>Nothing here</h1>");
    const browser = await launch(t);
    if (held === "context") {
      const newContext = browser.newContext.bind(browser);
      t.mock.method(browser, "newContext", async () => {
        const context = await newContext();
        t.mock.method(context, "close", never);
        return context;
      });
    }
    const executor = createAuthorizationBrowser({
      driveGraceMs: 10_000,
      open: async () => ({
        browser,
        close: held === "browser" ? never : async () => {},
      }),
    });
    const result = await inTime(executor.complete(input(site.origin)));
    assert.equal(result.status, "blocked");
  });

test("setup ends when the browser never answers", async (t) => {
  const setUp = async (call: "newContext" | "newPage" | "newCDPSession") => {
    const browser = await launch(t);
    if (call === "newContext") t.mock.method(browser, "newContext", never);
    else {
      const newContext = browser.newContext.bind(browser);
      t.mock.method(browser, "newContext", async () => {
        const context = await newContext();
        t.mock.method(context, call, never);
        return context;
      });
    }
    let released = 0;
    const executor = createAuthorizationBrowser({
      driveGraceMs: 10_000,
      open: async () => ({
        browser,
        close: async () => {
          released += 1;
        },
      }),
    });
    const result = await inTime(executor.complete(input("http://127.0.0.1:9")));
    assert.deepEqual(
      result,
      { status: "blocked", reason: "browser-unavailable" },
      call,
    );
    assert.equal(released, 1, call);
  };
  await Promise.all([
    setUp("newContext"),
    setUp("newPage"),
    setUp("newCDPSession"),
  ]);
});

test("a step that takes longer than the deadline leaves the page to the person", async (t) => {
  // Something lies over the button, so a click waits for as long as it may: 30 s.
  const site = await provider(
    t,
    `<h1>Authorize Example</h1><form method="post" action="/allow">
      <button>Authorize</button></form>
      <div style="position:fixed;inset:0;background:#fff8"></div>`,
  );
  const browser = await launch(t);
  const executor = createAuthorizationBrowser({
    open: async () => ({ browser, close: async () => {} }),
  });
  const began = performance.now();
  const result = await executor.complete({
    ...input(site.origin),
    sessionKey: "slow",
  });
  assert.ok(performance.now() - began > 20_000, "no step was slow");
  assert.deepEqual(result, {
    status: "blocked",
    reason: "timeout",
    sessionPending: true,
  });
  assert.equal(site.submissions(), 0);
  assert.ok(await executor.screenshot?.("slow"));
  await executor.close?.("slow");
  assert.equal(browser.contexts().length, 0);
});
