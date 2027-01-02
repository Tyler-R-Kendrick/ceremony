/**
 * The findings of README.md and its limit, each replayed on the real routes along
 * the path TLC gives for its config.
 *
 *   node --no-experimental-webstorage --import tsx --test \
 *     verification/kernel-routes/findings.test.ts
 *
 * All findings are closed: their tests take the same path and assert that it leads
 * nowhere, and that the place on it is reached where it did. Finding 9 has its paths in
 * tests/kernel-bind/routes-told.test.ts. The limit is none that can be closed: its test
 * passes while the code does what the README says of it.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import {
  ACCOUNT,
  alice,
  asked,
  type Browser,
  GitHub,
  type Host,
  open,
  RUNS,
  withApp,
} from "../../tests/kernel-bind/host.js";
import {
  finish,
  gate,
  givenUpOn,
  outcomes,
  textOf,
} from "../../tests/kernel-bind/person.js";
import { Caller, openInTurns } from "./turns.js";

type Store = { transaction: Host["store"]["transaction"] };

/** Two sessions of one person, each with a new app and the way back from it. */
async function twoApps(host: Host) {
  const come = async (sessionId: string) => {
    const browser = host.as({ sessionId });
    const { runId } = await browser.begin();
    return { browser, runId, page: await browser.page(runId) };
  };
  const a = await come("session-a");
  const b = await come("session-b");
  return [
    { ...a, back: host.github.create(a.page) },
    { ...b, back: host.github.create(b.page) },
  ] as const;
}

/** That this run waits for the person, and that the session goes on with it. */
async function assertOpen(browser: Browser, runId: string) {
  const state = await browser.state(runId);
  assert.equal(state.status, "awaiting", JSON.stringify(state));
  assert.equal(state.runId, runId);
  assert.equal((await browser.begin()).runId, runId);
}

/** Has whoever waits for a run or a trade give up after a twelfth of a second. */
const hurry = (t: TestContext): void => {
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() * 60);
};

test("FindingHandOver: a page that was slow leaves a run that has ended, and the one after it", async (t) => {
  const host = open(t);
  const browser = host.as({ sessionId: "slow" });
  const first = await browser.begin();
  const { requestId } = asked(first, "registerApp");
  // Another session of the person makes the app.
  await withApp(host);
  // The page asks GitHub whether the app is there, which may take 15 seconds.
  const { say, waiting, release } = gate(host.github);
  host.github.instead.push({ path: /^\/app$/, say });
  const page = browser.get(`${RUNS}/${first.runId}/human`);
  await waiting;
  // In another tab the person cancels, and begins again.
  await browser.post(`${RUNS}/${first.runId}/answer`, {
    requestId,
    action: "cancel",
  });
  assert.equal((await browser.state(first.runId)).status, "failed");
  const second = await browser.begin();
  release();
  assert.equal((await page).status, 303);

  // The address of the run that ended says so, and there is no third one.
  const ended = await browser.state(first.runId);
  assert.deepEqual([ended.runId, ended.status], [first.runId, "failed"]);
  await assertOpen(browser, second.runId);
});

test("FindingHandOver: ... so does a return that finds the app of another run", async (t) => {
  const ended: number[] = [];
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const [a, b] = await twoApps(host);
    await b.browser.get(b.back);
    const { requestId } = asked(await a.browser.state(a.runId), "registerApp");
    const back = await Caller.of(() => a.browser.get(a.back));
    if (!(await back.steps(at))) {
      await close();
      break;
    }
    // In another tab the person cancels, and begins again. Where the return has the
    // run at this moment, they are told that it is busy.
    const cancel = { requestId, action: "cancel" };
    const tab = await Caller.of(() =>
      a.browser.post(`${RUNS}/${a.runId}/answer`, cancel),
    );
    await tab.finish();
    const second = await a.browser.begin();
    await back.finish();
    const { runId } = await a.browser.state(a.runId);
    if (second.runId !== a.runId) {
      // Either the run ended first, or it was handed over to the one there is.
      assert.ok([a.runId, second.runId].includes(runId), `before turn ${at}`);
      await assertOpen(a.browser, second.runId);
      ended.push(at);
    }
    await close();
  }
  t.diagnostic(`another run was begun before turns ${ended.join(", ")}`);
  assert.ok(ended.length > 0);
});

test("FindingConfigReturns: a run whose configuration comes back has given way to the one begun since", async (t) => {
  let configurationVersion = "v1";
  const host = open(t, {
    configuration: async () => ({ configurationVersion }),
  });
  const browser = host.as();
  const old = await browser.begin();
  configurationVersion = "v2";
  const between = await browser.begin();
  configurationVersion = "v1";
  const next = await browser.begin();
  assert.equal(new Set([old, between, next].map((run) => run.runId)).size, 3);
  for (const { runId } of [old, between]) {
    assert.equal((await browser.state(runId)).runId, next.runId);
  }
  await assertOpen(browser, next.runId);
});

test("FindingRefusedOnce: a run that was refused once has given way to the one begun then", async (t) => {
  let refusals = 0;
  const host = open(t, { authorize: async () => refusals-- <= 0 });
  const browser = host.as();
  const first = await browser.begin();
  refusals = 1;
  const second = await browser.begin();
  assert.notEqual(second.runId, first.runId);
  assert.equal((await browser.state(first.runId)).runId, second.runId);
  await assertOpen(browser, second.runId);
});

for (const what of ["state", "human", "begin"] as const) {
  test(`FindingHostMovesOn: a run the host refuses rests where the host moves on between its answers: ${what}`, async () => {
    const { host, says, close } = openInTurns(new GitHub());
    const browser = host.as();
    const { runId } = await browser.begin();
    const ask = {
      state: () => browser.get(`${RUNS}/${runId}`),
      human: () => browser.get(`${RUNS}/${runId}/human`),
      begin: () => browser.post(RUNS, {}),
    }[what];
    // The run's configuration is refused, and from here on it is never allowed.
    says.allows = false;
    assert.equal((await browser.get(`${RUNS}/${runId}`)).status, 403);
    const caller = await Caller.of(ask);
    await caller.until("policy");
    says.configurationVersion = "v2";
    says.allows = true;
    const response = await caller.finish();
    assert.equal(response?.status, 403);
    assert.equal((await browser.get(`${RUNS}/${runId}`)).status, 403);
    await close();
  });
}

for (const atOnce of [false, true]) {
  test(`HalfHostIsAskedAgain: a run the host refuses ${atOnce ? "rests where the host gives both answers at once and" : "is gone on with where the host"} moves on and back as it answers`, async () => {
    const { host, says, close } = openInTurns(new GitHub(), { atOnce });
    const browser = host.as();
    const { runId } = await browser.begin();
    const refuses = { configurationVersion: "v1", allows: false };
    Object.assign(says, refuses);
    const look = await Caller.of(() => browser.get(`${RUNS}/${runId}`));
    await look.until(atOnce ? "admission" : "policy");
    Object.assign(says, { configurationVersion: "v2", allows: true });
    await look.step();
    Object.assign(says, refuses);
    assert.equal((await look.finish())?.status, atOnce ? 403 : 200);
    await close();
  });
}

/**
 * Makes `outer`, and does `between` before its transaction number `at` after the
 * code was traded. Answers whether there was one.
 */
async function afterTrade(
  host: Host,
  at: number,
  outer: () => Promise<Response>,
  between: () => Promise<void>,
  traded = () => host.github.conversions === 1,
): Promise<boolean> {
  const store = host.store as Store;
  const { transaction } = store;
  let left = at;
  let met = false;
  store.transaction = async (work) => {
    if (traded() && left-- === 0) {
      store.transaction = transaction;
      met = true;
      await between();
    }
    return store.transaction === transaction
      ? transaction(work)
      : failing(host, transaction, work);
  };
  await outer();
  store.transaction = transaction;
  return met;
}
const personsVault = JSON.stringify([
  githubAppAccess.id,
  alice.subjectId,
  "v1",
  ACCOUNT.toLowerCase(),
]);
const appRecord = createHash("sha256")
  .update(JSON.stringify([personsVault, "app"]))
  .digest("hex");
/** The number of the app in the vault that the person's runs share. */
const appKept = async ({ store }: Host): Promise<number | undefined> => {
  const vault = storeVault(store, {
    tenant: alice.tenantId,
    vault: personsVault,
  });
  return ((await vault.get("app")) as { appId: number } | undefined)?.appId;
};
/** The hosts whose store fails the next time an app is kept. */
const failsOnce = new WeakSet<Host>();
const failing: (
  host: Host,
  transaction: Store["transaction"],
  work: Parameters<Store["transaction"]>[0],
) => Promise<never> = (host, transaction, work) =>
  transaction((tx) =>
    work({
      ...tx,
      put: async (key, value, ...more) => {
        if (key.id === appRecord && value !== null && failsOnce.delete(host)) {
          throw new Error("the store is away");
        }
        return tx.put(key, value, ...more);
      },
    }),
  ) as Promise<never>;

test("FindingStoreFails: no code is traded beside an app that the store did not keep at once", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    failsOnce.add(host);
    const met = await afterTrade(
      host,
      at,
      () => a.browser.get(a.back),
      async () => {
        // Only once the store has failed: before, there was nothing to keep.
        if (failsOnce.has(host) || (await appKept(host)) !== undefined) return;
        await b.browser.get(b.back);
        found.push(at);
      },
    );
    if (!met) break;
    assert.equal(github.conversions, 1, `before transaction ${at}`);
    assert.equal(await appKept(host), github.apps[0]?.id);
    if (found.at(-1) !== at) continue;
    // The page of a run that asks for an app finds the one there is.
    await b.browser.get(`${RUNS}/${b.runId}/human`);
    await finish(host, b.browser);
  }
  t.diagnostic(`before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

test("FindingAppDropped: an app is kept before another code is traded, also where another run drops the one before it", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    // A third session has an app in the vault, and it is deleted at GitHub.
    const old = await withApp(host);
    github.apps.splice(2, 1);
    let replied = false;
    // While the code of the first session is out, the third one's page finds
    // the app gone, and its run drops it.
    github.instead.push({
      path: /\/conversions$/,
      say: async (request) => {
        const reply = await github.fetch(request);
        await old.browser.get(`${RUNS}/${old.runId}/human`);
        asked(await old.browser.state(old.runId), "registerApp");
        replied = true;
        return reply;
      },
    });
    const met = await afterTrade(
      host,
      at,
      () => a.browser.get(a.back),
      async () => {
        if ((await appKept(host)) === undefined) found.push(at);
        await b.browser.get(b.back);
      },
      () => replied,
    );
    if (!met) break;
    assert.equal(github.conversions, 2, `before transaction ${at}`);
    assert.equal(await appKept(host), github.apps[0]?.id);
  }
  t.diagnostic(`before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

test("FindingGoneApp: an app that was deleted is not put back over the one made since", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    const met = await afterTrade(
      host,
      at,
      () => a.browser.get(a.back),
      async () => {
        const kept = await host.store.transaction((tx) =>
          tx.get({
            tenant: alice.tenantId,
            kind: "kernel-vault",
            id: appRecord,
          }),
        );
        if (kept === undefined) return;
        // The person deletes the app of the first session at GitHub.
        github.apps.shift();
        await b.browser.get(b.back);
      },
    );
    if (!met) break;
    if (github.conversions < 2) continue;
    found.push(at);
    assert.equal(await appKept(host), github.apps[0]?.id, `before ${at}`);
    // The second app is there at GitHub, and the person is to install it.
    await b.browser.get(`${RUNS}/${b.runId}/human`);
    asked(await b.browser.state(b.runId), "installApp");
  }
  t.diagnostic(`before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

test("FindingKeptAppReplaced: an app that was kept is not replaced by another one, with both at GitHub", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    // The first caller has its app from GitHub, and says nothing for a minute.
    const got = gate(github);
    github.instead.push({ path: /\/conversions$/, say: got.say });
    const first = a.browser.get(a.back);
    await got.waiting;
    await givenUpOn(host);
    // The store fails as the second one keeps its app.
    failsOnce.add(host);
    let kept: number | undefined;
    const met = await afterTrade(
      host,
      at,
      () => b.browser.get(b.back),
      async () => {
        if (!failsOnce.has(host) && (await appKept(host)) === undefined) {
          got.release();
          await first;
          kept = await appKept(host);
        }
      },
    );
    got.release();
    await first;
    if (!met) break;
    const [one] = github.apps.map(({ id }) => id);
    if (kept !== one) continue;
    assert.equal(await appKept(host), one, `before transaction ${at}`);
    found.push(at);
    await finish(host, b.browser);
  }
  t.diagnostic(`before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

test("FindingAppGivenUp: an app is not given up for a deleted one", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [, there] = github.apps.map(({ id }) => id);
    const got = gate(github);
    let second: Promise<Response> | undefined;
    const met = await afterTrade(
      host,
      at,
      () => a.browser.get(a.back),
      async () => {
        if ((await appKept(host)) === undefined) return;
        // The person deletes the app of the first session at GitHub, and the
        // code of the second one is traded while the first run ends its step.
        github.apps.shift();
        github.instead.push({ path: /\/conversions$/, say: got.say });
        second = b.browser.get(b.back);
        await Promise.race([second, got.waiting]);
      },
    );
    got.release();
    await second;
    if (!met) break;
    if (github.conversions < 2) continue;
    assert.equal(await appKept(host), there, `before transaction ${at}`);
    // The second app is there at GitHub, and the person is to install it.
    await b.browser.get(`${RUNS}/${b.runId}/human`);
    asked(await b.browser.state(b.runId), "installApp");
    found.push(at);
    await finish(host, b.browser);
  }
  t.diagnostic(`before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

/**
 * Makes `outer`, and has its host stop before its transaction number `at` after
 * `since`: none is made any more, and a minute later its lease is over. Answers
 * whether there was one.
 */
async function dies(
  host: Host,
  at: number,
  outer: () => Promise<Response>,
  since: () => boolean,
): Promise<boolean> {
  const store = host.store as Store;
  const { transaction } = store;
  let left = at;
  let met = false;
  store.transaction = async (work) => {
    if (since() && left-- <= 0) {
      met = true;
      throw new Error("the host is gone");
    }
    return failing(host, transaction, work);
  };
  await outer().catch(() => undefined);
  store.transaction = transaction;
  if (met) await givenUpOn(host);
  return met;
}

/** The code of `one` is out, until it is released. */
async function out(host: Host, one: { browser: Browser; back: string }) {
  const got = gate(host.github);
  host.github.instead.push({ path: /\/conversions$/, say: got.say });
  const response = one.browser.get(one.back);
  await Promise.race([response, got.waiting]);
  host.github.instead.length = 0;
  return { release: got.release, response };
}

/**
 * The first line of what closes finding 4 leaves the trade of a caller whose app was
 * not kept. Where that one dies its run is free, and may have the app staged. So
 * whoever takes the trade over ends the step of that run before anything else.
 */
test("HalfStoreFails: the app of a caller that died is stored before the code of another run is out, or not at all", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [one, two] = github.apps.map(({ id }) => id);
    failsOnce.add(host);
    const died = await dies(
      host,
      at,
      () => a.browser.get(a.back),
      () => !failsOnce.has(host),
    );
    failsOnce.delete(host);
    if (!died) break;
    const second = await out(host, b);
    const before = await appKept(host);
    await a.browser.state(a.runId);
    assert.equal(await appKept(host), before, `before transaction ${at}`);
    second.release();
    await second.response;
    const [, ...ends] = outcomes(await host.journal(a.runId));
    if (github.conversions === 2) {
      assert.equal(await appKept(host), two, `before transaction ${at}`);
      assert.deepEqual(ends.slice(0, 1), ["#defect"]);
      continue;
    }
    // The step ended as its lost caller had staged it.
    found.push(at);
    assert.deepEqual(ends, ["converted"]);
    assert.equal(await appKept(host), one);
    await b.browser.get(`${RUNS}/${b.runId}/human`);
    await finish(host, b.browser);
  }
  t.diagnostic(`died before transactions ${found.join(", ")} after the store`);
  assert.ok(found.length > 0);
});

test("FindingAppGivenUp: ... nor where a caller has died, and the next one of its run ends the step", async (t) => {
  hurry(t);
  const found: number[] = [];
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [gone, there] = github.apps.map(({ id }) => id);
    const died = await dies(
      host,
      at,
      () => a.browser.get(a.back),
      () => github.conversions === 1,
    );
    if (!died) break;
    if ((await appKept(host)) !== gone) continue;
    github.apps.shift();
    const second = await out(host, b);
    await a.browser.state(a.runId);
    second.release();
    await second.response;
    if (github.conversions < 2) continue;
    assert.equal(await appKept(host), there, `before transaction ${at}`);
    found.push(at);
    await finish(host, b.browser);
  }
  t.diagnostic(`died before transactions ${found.join(", ")} after the trade`);
  assert.ok(found.length > 0);
});

for (const [whose, own] of [
  ["its own run", true],
  ["another run", false],
] as const) {
  test(`LimitSendsLate: a caller given up on sends its code while that of the next caller of ${whose} is out`, async (t) => {
    hurry(t);
    const found: number[] = [];
    for (let at = 0; ; at += 1) {
      const host = open(t);
      const { github } = host;
      const [a, b] = await twoApps(host);
      const store = host.store as Store;
      const { transaction } = store;
      const sent = () =>
        github.calls.filter((call) => call.endsWith("/conversions")).length;
      let next: Awaited<ReturnType<typeof out>> | undefined;
      let isOut = false;
      let left = at;
      store.transaction = async (work) => {
        if (left-- === 0) {
          store.transaction = transaction;
          await givenUpOn(host);
          const from = sent();
          next = await out(
            host,
            own ? { ...a, back: `${RUNS}/${a.runId}` } : b,
          );
          isOut = from === 0 && sent() === 1;
        }
        return transaction(work);
      };
      await a.browser.get(a.back);
      store.transaction = transaction;
      if (next === undefined) break;
      // Nobody has answered for the code of the next one.
      if (isOut && sent() > 1) found.push(at);
      next.release();
      await next.response;
      if (found.at(-1) !== at) continue;
      // One code is good for one app. Two codes make two.
      assert.equal(github.conversions, own ? 1 : 2);
      // The run may ask for an app that is there by now, and its page finds it.
      await a.browser.get(`${RUNS}/${a.runId}/human`);
      await finish(host, a.browser);
    }
    t.diagnostic(`given up on before transactions ${found.join(", ")}`);
    assert.ok(found.length > 0);
  });
}

test("FindingOldCaller: a caller that was given up on leaves the trade of the one after it on its run", async (t) => {
  hurry(t);
  let out = 0;
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const { github } = host;
    const [a, b] = await twoApps(host);
    const store = host.store as Store;
    const { transaction } = store;
    let release = (): void => {};
    let second: Promise<Response> | undefined;
    let isOut = false;
    let left = at;
    store.transaction = async (work) => {
      if (left-- === 0) {
        store.transaction = transaction;
        // This caller says nothing for a minute, and the next one trades.
        await givenUpOn(host);
        const released = new Promise<void>((resolve) => (release = resolve));
        const out = new Promise<void>((resolve) => {
          github.instead.push({
            path: /\/conversions$/,
            say: async (request) => {
              const reply = await github.fetch(request);
              isOut = true;
              resolve();
              await released;
              return reply;
            },
          });
        });
        second = a.browser.get(`${RUNS}/${a.runId}`);
        await Promise.race([second, out]);
        github.instead.length = 0;
      }
      return transaction(work);
    };
    await a.browser.get(a.back);
    store.transaction = transaction;
    if (second === undefined) break;
    if (isOut) {
      await b.browser.get(b.back);
      // The reply to the first code is still out, and no other code is sent.
      assert.equal(github.conversions, 1, `before transaction ${at}`);
      out += 1;
    }
    release();
    await second;
    if (!isOut) continue;
    await b.browser.get(`${RUNS}/${b.runId}/human`);
    await finish(host, b.browser);
  }
  assert.ok(out > 0, "the next caller is out with the code");
});

test("FindingGoneAddress: the person is not sent to an app that is gone where GitHub knows the one they have", async (t) => {
  const between: number[] = [];
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [, there] = github.apps;
    await a.browser.get(a.back);
    asked(await a.browser.state(a.runId), "installApp");
    // The person has deleted the app before they load the page.
    github.apps.shift();
    const page = await Caller.of(() =>
      a.browser.get(`${RUNS}/${a.runId}/human`),
    );
    if (!(await page.steps(at))) {
      await close();
      break;
    }
    // Another session makes a new one, and it is kept over the old one.
    await b.browser.get(b.back);
    assert.equal(await appKept(host), there?.id);
    const calls = github.calls.length;
    const to = (await page.finish())?.headers.get("location") ?? "";
    if (to.includes("/apps/")) {
      assert.ok(github.calls.slice(calls).includes("GET /app"));
      assert.ok(to.includes(`/apps/${there?.slug}/`), to);
    } else between.push(at);
    // Whoever was sent back is sent to the right one, once their run has looked again.
    let again = "";
    for (let left = 3; left > 0 && !again.includes("/apps/"); left -= 1) {
      again = await a.browser.installAt(a.runId);
    }
    assert.ok(again.includes(`/apps/${there?.slug}/`), again);
    await close();
  }
  t.diagnostic(`sent back, stopped before turns ${between.join(", ")}`);
  assert.ok(between.length > 0);
});
