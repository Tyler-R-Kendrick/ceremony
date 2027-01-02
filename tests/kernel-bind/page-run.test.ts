/**
 * What the page of the GitHub connection asks of the host, and when: the cases
 * that a browser in front of the real host does not come to.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { createKernelRun } from "../../src/react/kernel-run.js";

const HOUR = 60 * 60_000;
type Say = () => Response | Promise<Response>;

const status = (body: object, headers: Record<string, string> = {}): Response =>
  Response.json({ runId: "one", ...body }, { headers });
const awaiting = (requestId: string, wakeAt?: number): object => ({
  status: "awaiting",
  request: {
    requestId,
    operator: "registerApp",
    attempt: 1,
    interface: githubAppAccess.operators.registerApp.interface,
    shows: {},
  },
  ...(wakeAt === undefined ? {} : { wakeAt }),
});

/** A page whose host says these things in turn, and the last one ever after. */
function page(t: TestContext, ...says: Say[]) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10 * HOUR });
  const asked: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (path: string, init: RequestInit) => {
      asked.push(`${init.method ?? "GET"} ${path}`);
      return (says.length > 1 ? says.shift() : says[0])?.();
    },
  );
  const left: string[] = [];
  const run = createKernelRun({ path: "/", leave: (to) => left.push(to) });
  /** Lets what is under way get as far as it can without the clock. */
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    asked,
    left,
    run,
    settle,
    pass: async (ms: number, step = 1_000) => {
      for (let gone = 0; gone < ms; gone += step) {
        t.mock.timers.tick(step);
        await settle();
      }
    },
  };
}

test("a clock that is ahead, of a host that does not say its time, asks less and less", async (t) => {
  const { run, asked, settle, pass } = page(t, () =>
    status(awaiting("r", 9 * HOUR)),
  );
  run.start();
  await settle();
  await pass(10 * 60_000);
  assert.equal(run.getState().status?.status, "awaiting");
  assert.ok(asked.length > 2 && asked.length <= 17, String(asked.length));
});

test("the host's own time says how long it is, whatever this clock says", async (t) => {
  const { run, asked, settle, pass } = page(
    t,
    () =>
      status(awaiting("r", 2 * HOUR), {
        date: new Date(HOUR).toUTCString(),
      }),
    () => status({ status: "success", leftBehind: [] }),
  );
  run.start();
  await settle();
  await pass(HOUR - 60_000, 60_000);
  assert.deepEqual(asked, ["POST /runs"]);
  await pass(60_000);
  assert.deepEqual(asked, ["POST /runs", "GET /runs/one"]);
  assert.equal(run.getState().status?.status, "success");
});

test("a host that is gone when the moment comes is asked again, and what was open stays", async (t) => {
  const { run, settle, pass } = page(
    t,
    () => status(awaiting("r", 10 * HOUR + 5_000)),
    () => Promise.reject(new Error("no network")),
    () => status({ status: "busy", until: 0 }),
    () => status(awaiting("s")),
  );
  run.start();
  await settle();
  const requestOf = () => {
    const { status } = run.getState();
    return status?.status === "awaiting" ? status.request.requestId : undefined;
  };
  await pass(6_000);
  assert.equal(requestOf(), "r");
  assert.equal(run.getState().alert, undefined);
  await pass(10_000);
  assert.equal(requestOf(), "s");
});

test("what is answered late, or after the page has gone, changes nothing", async (t) => {
  let answer: (response: Response) => void = () => undefined;
  const { run, asked, settle, pass } = page(
    t,
    () => new Promise((resolve) => (answer = resolve)),
  );
  run.start();
  run.stop();
  answer(status(awaiting("r", 0)));
  await settle();
  await pass(60_000);
  assert.deepEqual(run.getState(), {});
  assert.equal(asked.length, 1);
});

test("each way the host does not answer has its own way on", async (t) => {
  const cases: [Say, string | undefined][] = [
    [() => new Response(null, { status: 401 }), "sign in"],
    [() => new Response(null, { status: 403 }), "start again"],
    [() => new Response(null, { status: 404 }), "start again"],
    [() => new Response(null, { status: 409 }), "try again"],
    [() => new Response(null, { status: 429 }), "try again"],
    [() => new Response(null, { status: 503 }), "try again"],
    [() => new Response("<html>"), "try again"],
    [() => status({ status: "unheard of" }), "try again"],
  ];
  for (const [say, offers] of cases) {
    await t.test(String(say), async (t) => {
      const { run, settle } = page(t, say);
      run.start();
      await settle();
      const state = run.getState();
      assert.equal(state.offers, offers);
      assert.match(state.alert ?? "", /\w+ \w+/);
      assert.equal(state.status, undefined);
    });
  }
});

test("an answer the host refuses because the run is not this person's any more ends there", async (t) => {
  const { run, settle } = page(
    t,
    () => status(awaiting("r")),
    () => new Response(null, { status: 403 }),
  );
  run.start();
  await settle();
  assert.equal(await run.answer("cancel", {}), true);
  assert.equal(run.getState().offers, "start again");
});

test("an answer that is lost leaves the request open, and its moment too", async (t) => {
  const { run, asked, settle, pass } = page(
    t,
    () => status(awaiting("r", 10 * HOUR + 30_000)),
    () => new Response(null, { status: 503 }),
    () => status({ status: "success", leftBehind: [] }),
  );
  run.start();
  await settle();
  assert.equal(await run.answer("cancel", {}), false);
  assert.match(run.getState().alert ?? "", /answer again/);
  assert.equal(run.getState().status?.status, "awaiting");
  await pass(31_000);
  assert.equal(asked.at(-1), "GET /runs/one");
  assert.equal(run.getState().status?.status, "success");
});

test("an action that is done at GitHub leaves the page, and can be pressed again if it did not", async (t) => {
  const { run, asked, left, settle, pass } = page(t, () =>
    status(awaiting("r")),
  );
  run.start();
  await settle();
  const taken = run.answer("create", {});
  assert.deepEqual(left, ["/runs/one/human"]);
  await pass(10_000);
  assert.equal(await taken, false);
  assert.equal(asked.length, 1);
});
