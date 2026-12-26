/** Two runs of one person that come to the same step at the same moment. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  asked,
  assertTaken,
  formOf,
  type Host,
  MINUTE,
  open,
  RUNS,
  TENANT,
  withApp,
} from "./host.js";
import { finish, gate, givenUpOn } from "./person.js";

/** Two sessions of one person, each with a new app and the way back from it. */
async function twoApps(host: Host) {
  const come = async (sessionId: string) => {
    const browser = host.as({ sessionId });
    const { runId } = await browser.begin();
    const page = await browser.page(runId);
    return { browser, runId, back: () => host.github.create(page) };
  };
  const a = await come("session-a");
  const b = await come("session-b");
  return [
    { ...a, back: a.back() },
    { ...b, back: b.back() },
  ] as const;
}

/** The codes GitHub was asked to trade. A call that was held counts once. */
const trades = (host: Host): string[] => [
  ...new Set(host.github.calls.filter((call) => call.endsWith("/conversions"))),
];

/** Both have the connection with the one app that is there, now and later. */
async function bothConnected(
  host: Host,
  runs: Awaited<ReturnType<typeof twoApps>>,
) {
  for (const { browser, runId } of runs) {
    // Whoever is still to make an app is handed over to a run that has it.
    await browser.get(`${RUNS}/${runId}/human`);
    await finish(host, browser);
  }
  assert.equal(
    new Set(host.github.installations.map(({ app }) => app)).size,
    1,
  );
  host.later(61 * MINUTE);
  for (const { browser } of runs) {
    assert.equal((await browser.begin()).status, "success");
  }
}

test("a code is not traded while the code of another run is, and is not used after it", async (t) => {
  const host = open(t);
  const { github } = host;
  const runs = await twoApps(host);
  const [a, b] = runs;
  const { say, waiting, release } = gate(github);
  github.instead.push({ path: /\/conversions$/, say });
  const first = a.browser.get(a.back);
  await waiting;
  const busy = await b.browser.get(b.back);
  assert.equal(busy.status, 409);
  assert.match(await busy.text(), /Load this page again/);
  asked(await b.browser.state(b.runId), "registerApp");
  assert.equal(trades(host).length, 1);
  release();
  assertTaken(await first, a.runId);
  const told = await b.browser.get(b.back);
  assert.equal(told.status, 409);
  assert.match(await told.text(), /delete it at GitHub/);
  assert.equal(trades(host).length, 1);
  await bothConnected(host, runs);
  assert.equal(github.conversions, 1);
});

test("of two returns at the same moment one code is traded, and the other's person is told", async (t) => {
  // Each turn meets the two at other places, and both ways round.
  for (let turn = 0; turn < 12; turn += 1) {
    const host = open(t);
    const { github } = host;
    const runs = await twoApps(host);
    const order = turn % 2 === 0 ? runs : [runs[1], runs[0]];
    const answers = await Promise.all(
      order.map(async ({ browser, runId, back }, place) => {
        await new Promise((resolve) => setTimeout(resolve, place * turn));
        return { back, runId, response: await browser.get(back) };
      }),
    );
    assert.equal(trades(host).length, 1);
    const [traded] = trades(host) as [string];
    for (const { back, runId, response } of answers) {
      const code = new URL(back).searchParams.get("code") as string;
      if (traded.includes(code)) assertTaken(response, runId);
      else assert.match(await response.text(), /delete it at GitHub/);
    }
    await bothConnected(host, runs);
    assert.equal(github.conversions, 1);
  }
});

test("a code that GitHub asked to wait with is not traded once another run has an app", async (t) => {
  const host = open(t);
  const { github } = host;
  const runs = await twoApps(host);
  const [a, b] = runs;
  github.instead.push({
    path: /\/conversions$/,
    say: () =>
      new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
  });
  assertTaken(await a.browser.get(a.back), a.runId);
  assert.equal((await a.browser.state(a.runId)).status, "waiting");
  assertTaken(await b.browser.get(b.back), b.runId);
  host.later(2 * MINUTE);
  await host.pass();
  // It goes on with the app there is, and nobody is asked for another.
  asked(await a.browser.state(a.runId), "installApp");
  assert.equal(github.conversions, 1);
  await bothConnected(host, runs);
  assert.equal(github.conversions, 1);
});

test("a waiting code is not traded while GitHub does not say whether the app of another run is there", async (t) => {
  // GitHub is silent on one look at the app after another, once or for long.
  for (const silences of [1, 99]) {
    let silent = 0;
    for (let at = 0; ; at += 1) {
      const host = open(t);
      const { github } = host;
      const runs = await twoApps(host);
      const [a, b] = runs;
      github.instead.push({
        path: /\/conversions$/,
        say: () =>
          new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
      });
      assertTaken(await a.browser.get(a.back), a.runId);
      assert.equal((await a.browser.state(a.runId)).status, "waiting");
      assertTaken(await b.browser.get(b.back), b.runId);
      await finish(host, b.browser);
      let looks = 0;
      const look = {
        path: /^\/app$/,
        say: async (request: Request) => {
          const answer =
            looks < at
              ? await github.fetch(request)
              : new Response(null, { status: 503 });
          looks += 1;
          if (looks < at + silences) github.instead.push(look);
          return answer;
        },
      };
      github.instead.push(look);
      host.later(2 * MINUTE);
      await host.pass();
      github.instead.length = 0;
      if (looks <= at) break;
      silent += 1;
      assert.equal(trades(host).length, 2, `at ${at}`);
      assert.equal(github.conversions, 1, `at ${at}`);
      await bothConnected(host, runs);
      assert.equal(github.conversions, 1, `at ${at}`);
    }
    assert.ok(silent > 0);
  }
});

test("wherever the store fails once after a trade, the app that was made is used", async (t) => {
  // The failure is of a transaction that did nothing, or of one that is done.
  for (const done of [false, true]) {
    for (let at = 0; ; at += 1) {
      const host = open(t);
      const { github } = host;
      const store = host.store as { transaction: Host["store"]["transaction"] };
      const { transaction } = store;
      const browser = host.as();
      const { runId } = await browser.begin();
      const back = github.create(await browser.page(runId));
      let left = at;
      github.instead.push({
        path: /\/conversions$/,
        say: async (request) => {
          const reply = await github.fetch(request);
          store.transaction = async (work) => {
            if (left-- !== 0) return transaction(work);
            if (done) await transaction(work);
            throw new Error("the store is away");
          };
          return reply;
        },
      });
      await browser.get(back);
      store.transaction = transaction;
      if (left >= 0) {
        assert.ok(at > 5, String(at));
        break;
      }
      // The failure may be of what ends the lease.
      await givenUpOn(host);
      await finish(host, browser);
      assert.equal(github.apps.length, 1, `at ${at}, done: ${done}`);
      assert.equal(github.conversions, 1, `at ${at}, done: ${done}`);
    }
  }
});

test("a trade whose caller is gone keeps no other run waiting, and its late reply replaces no app", async (t) => {
  const host = open(t);
  const { github } = host;
  const runs = await twoApps(host);
  const [a, b] = runs;
  const { say, waiting, release } = gate(github);
  github.instead.push({ path: /\/conversions$/, say });
  const first = a.browser.get(a.back);
  await waiting;
  await givenUpOn(host);
  assertTaken(await b.browser.get(b.back), b.runId);
  release();
  await first;
  const address = await b.browser.installAt(b.runId);
  const used = github.apps[1];
  assert.ok(used && address.includes(`/${used.slug}/`));
  await bothConnected(host, runs);
  assert.equal(github.installations[0]?.app, used);
});

test("a trade whose caller was given up on ends no trade but its own", async (t) => {
  hurry(t);
  const host = open(t);
  const { github } = host;
  const runs = await twoApps(host);
  const [a, b] = runs;
  const third = host.as({ sessionId: "session-c" });
  const { runId } = await third.begin();
  const back = github.create(await third.page(runId));
  const lost = gate(github);
  const out = gate(github);
  github.instead.push(
    {
      path: /\/conversions$/,
      say: async () => {
        await lost.say(new Request("https://api.github.com/app"));
        return new Response(null, { status: 503 });
      },
    },
    { path: /\/conversions$/, say: out.say },
  );
  const first = a.browser.get(a.back);
  await lost.waiting;
  await givenUpOn(host);
  const second = b.browser.get(b.back);
  await out.waiting;
  // The first caller comes to its end while the second one's trade is out.
  lost.release();
  // Its run has the code still, and goes on with it later.
  assertTaken(await first, a.runId);
  const busy = await third.get(back);
  assert.equal(busy.status, 409);
  assert.match(await busy.text(), /Load this page again/);
  assert.equal(trades(host).length, 2);
  out.release();
  assertTaken(await second, b.runId);
  assert.match(await (await third.get(back)).text(), /delete it at GitHub/);
  assert.equal(github.conversions, 1);
  await bothConnected(host, runs);
  assert.equal(github.conversions, 1);
});

test("a run that is asked for twice at once is handed over to one run", async (t) => {
  const host = open(t);
  const { github } = host;
  const second = host.as({ sessionId: "another-session" });
  const { runId } = await second.begin();
  await withApp(host);
  const held = [gate(github), gate(github)];
  for (const { say } of held) github.instead.push({ path: /^\/app$/, say });
  const loads = held.map(() => second.get(`${RUNS}/${runId}/human`));
  await Promise.all(held.map(({ waiting }) => waiting));
  for (const { release } of held) release();
  const answers = await Promise.all(loads);
  const next = (await second.state(runId)).runId;
  assert.notEqual(next, runId);
  for (const answer of answers) assertTaken(answer, next);
});

test("whatever hides the reply to a trade, the person is told what may be left at GitHub", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  github.instead.push({
    path: /\/conversions$/,
    say: async (request) => {
      await github.fetch(request);
      return new Response(null, { status: 502 });
    },
  });
  assertTaken(
    await browser.get(github.create(await browser.page(runId))),
    runId,
  );
  await finish(host, browser);
  const state = await browser.state(runId);
  assert.ok(state.status === "success", JSON.stringify(state));
  assert.deepEqual(state.leftBehind, ["convertManifest"]);
});

/**
 * Answers `outer` of a return in the midst of which, before its transaction
 * number `at`, `inner` is done from end to end. Answers nothing where there is
 * no such transaction.
 */
async function interrupted(
  host: Host,
  at: number,
  outer: () => Promise<Response>,
  inner: () => Promise<Response>,
) {
  const store = host.store as { transaction: Host["store"]["transaction"] };
  const { transaction } = store;
  let left = at;
  let between: Response | undefined;
  store.transaction = async (work) => {
    if (left-- === 0) {
      store.transaction = transaction;
      between = await inner();
    }
    return transaction(work);
  };
  const around = await outer();
  store.transaction = transaction;
  return between && { around, between };
}

/** What a return was answered with: it was taken, or what the page says. */
const said = async (response: Response): Promise<string> => {
  if (response.status === 303) return "taken";
  assert.equal(response.status, 409);
  const text = await response.text();
  if (/delete it at GitHub/.test(text)) return "not used";
  assert.match(text, /Load this page again/);
  return "busy";
};

/** Has whoever waits for somebody else give up after a quarter of a second. */
const hurry = (t: TestContext): void => {
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() * 20);
};

test("wherever one return meets another, one app is made and whoever made the other is told", async (t) => {
  hurry(t);
  const seen = new Set<string>();
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const runs = await twoApps(host);
    const [a, b] = runs;
    const met = await interrupted(
      host,
      at,
      () => a.browser.get(a.back),
      () => b.browser.get(b.back),
    );
    if (met === undefined) break;
    const [traded] = trades(host) as [string];
    assert.equal(trades(host).length, 1, `at ${at}`);
    for (const [run, response] of [
      [a, met.around],
      [b, met.between],
    ] as const) {
      const answers = [await said(response)];
      if (answers[0] === "busy") {
        answers.push(await said(await run.browser.get(run.back)));
      }
      const code = new URL(run.back).searchParams.get("code") as string;
      const told = traded.endsWith(`/${code}/conversions`)
        ? "taken"
        : "not used";
      assert.equal(answers.at(-1), told, `at ${at}`);
      seen.add(`${run === a ? "around" : "between"}: ${answers.join(", ")}`);
    }
    await bothConnected(host, runs);
    assert.equal(host.github.conversions, 1, `at ${at}`);
  }
  assert.deepEqual([...seen].sort(), [
    "around: not used",
    "around: taken",
    "between: busy, not used",
    "between: not used",
    "between: taken",
  ]);
});

test("a return whose code cannot be traded for now keeps the code, and goes on by itself", async (t) => {
  hurry(t);
  let waited = 0;
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const runs = await twoApps(host);
    const [a, b] = runs;
    const { say, waiting, release } = gate(github);
    let first: Promise<Response> | undefined;
    // The trade of the other run begins in the midst, and is out until the end.
    const met = await interrupted(
      host,
      at,
      () => a.browser.get(a.back),
      async () => {
        github.instead.push({ path: /\/conversions$/, say });
        first = b.browser.get(b.back);
        await Promise.race([waiting, first]);
        github.instead.length = 0;
        return new Response();
      },
    );
    if (met === undefined || first === undefined) break;
    const state = await a.browser.state(a.runId);
    if (state.status === "waiting") {
      waited += 1;
      assertTaken(met.around, a.runId);
      release();
      await first;
      host.later(2 * MINUTE);
      await host.pass();
      asked(await a.browser.state(a.runId), "installApp");
    }
    release();
    await first;
    assert.equal(trades(host).length, 1, `at ${at}`);
    await bothConnected(host, runs);
    assert.equal(github.conversions, 1, `at ${at}`);
  }
  assert.ok(waited > 0);
});

test("wherever a return meets itself, its app is used and nobody is told otherwise", async (t) => {
  hurry(t);
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const browser = host.as();
    const { runId } = await browser.begin();
    const back = host.github.create(await browser.page(runId));
    const once = () => browser.get(back);
    const met = await interrupted(host, at, once, once);
    if (met === undefined) {
      assert.ok(at > 10, String(at));
      break;
    }
    for (const response of [met.around, met.between]) {
      assert.notEqual(await said(response), "not used", `at ${at}`);
    }
    const state = await browser.state(runId);
    asked(state, "installApp");
    assert.equal(state.runId, runId, `at ${at}`);
    assert.equal(host.github.conversions, 1, `at ${at}`);
  }
});

test("a return that GitHub does not confirm for now says so, and is taken later", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  const back = host.github.install(await browser.installAt(runId));
  host.github.instead.push({
    path: /^\/app\/installations\/\d+$/,
    say: () => new Response(null, { status: 503 }),
  });
  const silent = await browser.get(back);
  assert.equal(silent.status, 503);
  assert.match(await silent.text(), /GitHub did not answer/);
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("wherever another caller has the run of a return, the code is taken or the person is told to come again", async (t) => {
  // The other caller goes in a moment, or stays until the person was answered.
  for (const stays of [false, true]) {
    if (stays) hurry(t);
    const seen = new Set<string>();
    for (let at = 0; ; at += 1) {
      const host = open(t);
      const browser = host.as();
      const { runId } = await browser.begin();
      const back = host.github.create(await browser.page(runId));
      let release = async (): Promise<void> => {};
      const met = await interrupted(
        host,
        at,
        () => browser.get(back),
        async () => {
          const journal = storeJournal(host.store, { tenant: TENANT, runId });
          const lease = await journal.hold?.(randomUUID());
          // There is none where the return has the run itself.
          if (lease !== undefined) {
            release = () => lease.release();
            if (!stays) setTimeout(() => void release(), 50);
          }
          return new Response();
        },
      );
      if (met === undefined) break;
      const first = await said(met.around);
      seen.add(first);
      await release();
      if (first === "busy") {
        assert.ok(stays, `at ${at}`);
        assertTaken(await browser.get(back), runId);
      }
      asked(await browser.state(runId), "installApp");
      assert.equal(host.github.conversions, 1, `at ${at}`);
    }
    assert.deepEqual([...seen].sort(), stays ? ["busy", "taken"] : ["taken"]);
  }
});

test("wherever a session begins twice at once, it has one run", async (t) => {
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const browser = host.as();
    const once = () => browser.post(RUNS, {});
    const met = await interrupted(host, at, once, once);
    if (met === undefined) {
      assert.ok(at > 3, String(at));
      break;
    }
    const ids = [];
    for (const response of [met.around, met.between]) {
      assert.equal(response.status, 200, `at ${at}`);
      ids.push(((await response.json()) as { runId: string }).runId);
    }
    const { runId } = await browser.begin();
    assert.deepEqual(ids, [runId, runId], `at ${at}`);
  }
});

test("however often the page of a request is loaded, its hand-off has one state", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const { state } = formOf(await browser.page(runId));
  assert.equal(formOf(await browser.page(runId)).state, state);
});
