/**
 * Lines of the code that keep a promise, and that no meeting in
 * conformance.test.ts notices when they are taken away. Each test takes the real
 * routes along the path where the line matters, which TLC gives for a Broken*.cfg
 * where the name is one, and asserts what the code does with the line there.
 *
 *   node --no-experimental-webstorage --import tsx --test \
 *     verification/kernel-routes/broken.test.ts
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import { createKernelGitHub } from "../../src/server/kernel/routes.js";
import { digest } from "../../src/server/kernel/runs.js";
import { AuthorizationError } from "../../src/server/identity.js";
import { PersistenceConflict } from "../../src/server/persistence/index.js";
import {
  Api,
  openCredential,
  says,
  secretOf,
} from "../../tests/kernel-bind/credential-host.js";
import {
  ACCOUNT,
  alice,
  asked,
  formOf,
  GitHub,
  type Host,
  MINUTE,
  open,
  ORIGIN,
  RUNS,
  withApp,
} from "../../tests/kernel-bind/host.js";
import {
  finish,
  gate,
  givenUpOn,
  lostReply,
  outcomes,
  reset,
  textOf,
} from "../../tests/kernel-bind/person.js";
import { Caller, failsOnce, failsToKeep, openInTurns } from "./turns.js";

const CONVERSIONS = /\/conversions$/;

/** Has whoever waits for a run or a trade give up after a twelfth of a second. */
const hurry = (t: TestContext): void => {
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() * 60);
};

/** A session of the person with a new app, and the way back from it. */
async function came(host: Host, sessionId: string) {
  const browser = host.as({ sessionId });
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  return { browser, runId, back };
}
const personsVault = JSON.stringify([
  githubAppAccess.id,
  alice.subjectId,
  "v1",
  ACCOUNT.toLowerCase(),
]);
const vaultOf = ({ store }: Host) =>
  storeVault(store, { tenant: alice.tenantId, vault: personsVault });
const appKept = async (host: Host): Promise<number | undefined> =>
  ((await vaultOf(host).get("app")) as { appId: number } | undefined)?.appId;
/** How often the host has sent a code. One that is kept at a gate counts again there. */
const sent = ({ github }: Host): number =>
  github.calls.filter((call) => CONVERSIONS.test(call)).length;

test("BrokenEndsAnyTrade: a caller that was given up on leaves the trade of the next one", async (t) => {
  hurry(t);
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  const b = await came(host, "session-b");
  // The first caller is out with its code, and given up on.
  const lost = gate(github);
  github.instead.push({
    path: CONVERSIONS,
    say: async (request) => {
      await lost.say(request);
      return reset();
    },
  });
  const first = a.browser.get(a.back);
  await lost.waiting;
  await givenUpOn(host);
  // Another run takes over the trade, and is out with its own code.
  const got = gate(github);
  github.instead.push({ path: CONVERSIONS, say: got.say });
  const second = b.browser.get(b.back);
  await got.waiting;
  assert.equal(sent(host), 2);
  // The first caller learns that its reply is lost, and its trade is over.
  lost.release();
  await first;
  // Its run has the code still, and may not trade while the other one is out.
  await a.browser.state(a.runId);
  assert.equal(sent(host), 3);
  got.release();
  await second;
  assert.equal(await appKept(host), github.apps[1]?.id);
  await finish(host, a.browser);
});

test("BrokenNothingKept: an app is used where the one before was dropped while its code was out", async (t) => {
  hurry(t);
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  const old = await withApp(host);
  github.apps.splice(1, 1);
  github.instead.push({
    path: CONVERSIONS,
    say: async (request) => {
      const reply = await github.fetch(request);
      await old.browser.get(`${RUNS}/${old.runId}/human`);
      asked(await old.browser.state(old.runId), "registerApp");
      return reply;
    },
  });
  await a.browser.get(a.back);
  assert.equal(await appKept(host), github.apps[0]?.id);
  asked(await a.browser.state(a.runId), "installApp");
});

test("Keeps: a new app is used where the store fails to put it over one that was deleted", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  await withApp(host);
  // The person deletes the app that is kept, and nobody has looked for it since.
  github.apps.splice(1, 1);
  const fault = failsToKeep(host);
  await a.browser.get(a.back);
  assert.ok(fault.failed);
  assert.equal(github.conversions, 2);
  assert.equal(await appKept(host), github.apps[0]?.id);
  asked(await a.browser.state(a.runId), "installApp");
});

/** `routes.ts` with a run, for a host whose policy looks at nothing. */
async function trusting(t: TestContext) {
  const says = { configurationVersion: "v1", actor: alice };
  const kernel = createKernelGitHub({
    store: open(t).store,
    identity: { authenticate: async () => says.actor },
    origin: ORIGIN,
    environment: "test",
    account: ACCOUNT,
    calls: { fetch: () => assert.fail("GitHub is asked") },
    returnUrl: (runId) => `${ORIGIN}/workspace?run=${runId}`,
    configuration: async () => says,
    authorize: async () => true,
  });
  const ask = (path: string, init: RequestInit = {}) =>
    kernel.http(new Request(new URL(path, ORIGIN), init));
  const begun = await ask(RUNS, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: "{}",
  });
  const { runId } = JSON.parse(await textOf(begun)) as { runId: string };
  assert.equal((await ask(`${RUNS}/${runId}`)).status, 200);
  return { kernel, says, runId, look: () => ask(`${RUNS}/${runId}`) };
}

test("BrokenAnyConfig: a run rests under another configuration, whatever the policy allows", async (t) => {
  const { says, look } = await trusting(t);
  says.configurationVersion = "v2";
  await assert.rejects(look(), AuthorizationError);
});

test("OnlyOwnRuns: a run is its person's alone, whatever the policy allows", async (t) => {
  const { kernel, says, runId, look } = await trusting(t);
  const input = { runId, deliveryId: "delivery" };
  const { tenantId } = alice;
  await assert.rejects(
    kernel.wake({ tenantId, subjectId: "somebody" }, input),
    AuthorizationError,
  );
  // The session is the same, and the person is not.
  says.actor = { ...alice, subjectId: "somebody" };
  await assert.rejects(look(), AuthorizationError);
});

test("FindsTradeBusy: the code of a return is not taken while the code of another run is out", async (t) => {
  hurry(t);
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  const b = await came(host, "session-b");
  const got = gate(github);
  github.instead.push({ path: CONVERSIONS, say: got.say });
  const second = b.browser.get(b.back);
  await got.waiting;
  assert.match(
    await textOf(await a.browser.get(a.back)),
    /Load this page again/,
  );
  asked(await a.browser.state(a.runId), "registerApp");
  got.release();
  await second;
  // The same address is still good, and there is an app by now.
  assert.match(
    await textOf(await a.browser.get(a.back)),
    /delete it at GitHub/,
  );
  assert.equal(github.conversions, 1);
  assert.equal(github.codes.size, 1);
});

test("ServesPage: a request has one state, however often its page is loaded", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const states = [
    formOf(await browser.page(runId)).state,
    formOf(await browser.page(runId)).state,
  ];
  assert.equal(states[0], states[1]);
});

test("FindsStage: a trade ends as its caller has staged it, though that one is lost before the end entry", async (t) => {
  hurry(t);
  const appRecord = createHash("sha256")
    .update(JSON.stringify([personsVault, "app"]))
    .digest("hex");
  const ends = new Set<string>();
  for (let at = 0; ; at += 1) {
    const host = open(t);
    const a = await came(host, "session-a");
    const store = host.store as { transaction: Host["store"]["transaction"] };
    const { transaction } = store;
    // The store fails as the app is kept, and the host stops some time after.
    let failed = false;
    let died = false;
    let left = at;
    store.transaction = async (work) => {
      if (failed && left-- <= 0) {
        died = true;
        throw new Error("the host is gone");
      }
      return transaction((tx) =>
        work({
          ...tx,
          put: async (key, value, ...more) => {
            if (!failed && key.id === appRecord && value !== null) {
              failed = true;
              throw new Error("the store is away");
            }
            return tx.put(key, value, ...more);
          },
        }),
      );
    };
    await a.browser.get(a.back).catch(() => undefined);
    store.transaction = transaction;
    if (!died) break;
    await givenUpOn(host);
    const last = (await host.journal(a.runId)).at(-1);
    // Nobody has said how the trade ended.
    if (
      last?.kind !== "begin" ||
      last.work.kind !== "act" ||
      last.work.operator !== "convertManifest"
    ) {
      continue;
    }
    await a.browser.state(a.runId);
    const how = outcomes(await host.journal(a.runId)).join();
    const kept = (await appKept(host)) === host.github.apps[0]?.id;
    ends.add(`${how}: ${kept ? "kept" : "lost"}`);
  }
  assert.deepEqual(
    [...ends],
    [
      // Before the stage, and with it.
      "created,#defect,codeRejected: lost",
      "created,converted: kept",
    ],
  );
});

/** Whether the caller is about to send its code. */
const isOut = ({ over, place }: Caller): boolean =>
  !over && CONVERSIONS.test(place);
/** GitHub has a bad moment, and did nothing. */
const away = () => new Response(null, { status: 503 });

test("BrokenTakesAnyTrade: a trade is taken only over what was read, whenever another run has taken it since", async () => {
  let outBeside = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const a = await came(host, "session-a");
    const b = await came(host, "session-b");
    const first = await Caller.of(() => a.browser.get(a.back));
    if (!(await first.steps(at))) {
      await close();
      break;
    }
    // The other session's return goes on until its code is about to be sent, and
    // is held there. Where the first one has the trade, it cannot come so far.
    const second = await Caller.of(() => b.browser.get(b.back));
    while (!second.over && !second.waits && !isOut(second)) await second.step();
    if (isOut(second)) {
      assert.ok(!isOut(first), `both are out, at ${at}`);
      while (!first.over) {
        if (first.waits) first.losesPatience();
        await first.step();
        assert.ok(!isOut(first), `stopped at ${at}, it sends its code too`);
      }
      outBeside += 1;
    }
    await first.finish();
    await second.finish();
    assert.equal(host.github.conversions, 1, `at ${at}`);
    await close();
  }
  assert.ok(outBeside > 30, String(outBeside));
});

test("BrokenTakesOverAnyTrade: the trade of a caller that died is taken over by one run, whoever else finds it", async () => {
  let outBeside = 0;
  let without = false;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const { github } = host;
    const dead = await came(host, "session-a");
    const b = await came(host, "session-b");
    const c = await came(host, "session-c");
    // The first caller dies as it is about to send its code.
    await (await Caller.of(() => dead.browser.get(dead.back))).until(isOut);
    await givenUpOn(host);
    assert.ok(await vaultOf(host).get("#trade"));
    const first = await Caller.of(() => b.browser.get(b.back));
    if (!(await first.steps(at))) {
      await close();
      break;
    }
    const second = await Caller.of(() => c.browser.get(c.back));
    while (!second.over && !second.waits && !isOut(second)) await second.step();
    if (isOut(second)) {
      assert.ok(!isOut(first), `both are out, at ${at}`);
      while (!first.over) {
        if (first.waits) first.losesPatience();
        await first.step();
        assert.ok(!isOut(first), `stopped at ${at}, it sends its code too`);
      }
      outBeside += 1;
    } else {
      without = true;
    }
    await first.finish();
    await second.finish();
    assert.equal(github.conversions, 1, `at ${at}`);
    await close();
  }
  assert.ok(outBeside > 30, String(outBeside));
  assert.ok(without, "the first one never has the trade");
});

test("BrokenNextFollowedOnce: every address of a run that was handed over twice answers for the last one", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  const b = await came(host, "session-b");
  await b.browser.get(b.back);
  /** The page of the first session finds the app of the other one. */
  const handedOver = async (runId: string): Promise<string> => {
    asked(await a.browser.state(runId), "registerApp");
    await a.browser.get(`${RUNS}/${runId}/human`);
    const next = await a.browser.state(runId);
    assert.notEqual(next.runId, runId);
    asked(next, "installApp");
    return next.runId;
  };
  const second = await handedOver(a.runId);
  // The app is deleted at GitHub, both pages find it gone, and the other session
  // makes a new one.
  github.apps.length = 0;
  await a.browser.get(`${RUNS}/${second}/human`);
  await b.browser.get(`${RUNS}/${b.runId}/human`);
  await b.browser.get(github.create(await b.browser.page(b.runId)));
  const third = await handedOver(second);
  assert.equal(new Set([a.runId, second, third]).size, 3);
  for (const runId of [a.runId, second, third]) {
    assert.equal((await a.browser.state(runId)).runId, third);
  }
  assert.equal((await a.browser.begin()).runId, third);
});

/** What the person of one session asks for, made ready on a new host. */
const REQUESTS: Readonly<
  Record<string, (host: Host) => Promise<() => Promise<Response>>>
> = {
  "a beginning": async (host) => {
    const browser = host.as({ sessionId: "session-a" });
    return () => browser.post(RUNS, {});
  },
  "a page": async (host) => {
    const browser = host.as({ sessionId: "session-a" });
    const { runId } = await browser.begin();
    return () => browser.get(`${RUNS}/${runId}/human`);
  },
  "a return": async (host) => {
    const { browser, back } = await came(host, "session-a");
    return () => browser.get(back);
  },
  "a page, with an app there": async (host) => {
    const { browser, runId } = await came(host, "session-a");
    await withApp(host);
    return () => browser.get(`${RUNS}/${runId}/human`);
  },
  "a return, with an app there": async (host) => {
    const { browser, back } = await came(host, "session-a");
    await withApp(host);
    return () => browser.get(back);
  },
  "a page to the installation": async (host) => {
    const { browser, runId, back } = await came(host, "session-a");
    await browser.get(back);
    return () => browser.get(`${RUNS}/${runId}/human`);
  },
  "a return from the installation": async (host) => {
    const { browser, runId, back } = await came(host, "session-a");
    await browser.get(back);
    const to = host.github.install(await browser.installAt(runId));
    return () => browser.get(to);
  },
};
/** `givenUpOn`, also for a run that has a caller and no entry yet. */
const leasesEnd = ({ store }: Host): Promise<void> =>
  store.transaction(async (tx) => {
    const { tenantId: tenant } = alice;
    for (const { id } of await tx.list(tenant, "session", 1000)) {
      const [, runId] = /^kernel-github-run:(.*)$/.exec(id) ?? [];
      if (runId === undefined) continue;
      await tx.cancel({ tenant, kind: "kernel-journal", id: runId });
    }
  });
for (const [what, prepare] of Object.entries(REQUESTS)) {
  test(`CallerDies: ${what} that is lost before any of its turns leaves its person a way to go on`, async (t) => {
    hurry(t);
    for (let at = 0, died = true; died; at += 1) {
      const { host, close } = openInTurns(new GitHub());
      const request = await prepare(host);
      died = await (await Caller.of(request)).steps(at);
      await leasesEnd(host);
      // The person loads the address again, and goes on from there.
      await request();
      const browser = host.as({ sessionId: "session-a" });
      await finish(host, browser, `${what}, lost before turn ${at}`);
      assert.ok(died || at > 5, String(at));
      await close();
    }
  });
}

test("EndsTrade: a caller that was given up on never ends the trade of another run, wherever it was", async () => {
  let ended = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const a = await came(host, "session-a");
    const b = await came(host, "session-b");
    // GitHub does nothing for the first, so there is no app as its trade ends.
    host.github.instead.push({ path: CONVERSIONS, say: away });
    const first = await Caller.of(() => a.browser.get(a.back));
    if (!(await first.steps(at))) {
      await close();
      break;
    }
    await givenUpOn(host);
    const tradeOf = async () =>
      ((await vaultOf(host).get("#trade")) as { runId: string } | undefined)
        ?.runId;
    const had = await tradeOf();
    const second = await Caller.of(() => b.browser.get(b.back));
    while (!second.over && !second.waits && !isOut(second)) await second.step();
    if (isOut(second)) {
      assert.equal(await tradeOf(), b.runId);
      await first.finish();
      assert.equal(await tradeOf(), b.runId, `stopped at ${at}`);
      if (had === a.runId) ended += 1;
    }
    await second.finish();
    await close();
  }
  // Before the code is sent, and before the trade's version, its record and its end.
  assert.ok(ended > 3, String(ended));
});

test("EndsStep: a code that is put while another one is out stays when that trade ends", async () => {
  let put = 0;
  for (let at = 1; ; at += 1) {
    const { host, says, close } = openInTurns(new GitHub());
    const { github } = host;
    // The first run is let go on before its session is given another one. Both runs
    // are of one session and one configuration, so they have one place for a code.
    const one = await came(host, "session-a");
    const first = await Caller.of(() => one.browser.get(one.back));
    await first.until("policy");
    await first.until("configuration");
    await first.step();
    // It has looked for the last run of its session as well, and that is this one.
    await first.steps(7);
    says.configurationVersion = "v2";
    await one.browser.begin();
    says.configurationVersion = "v1";
    const two = await came(host, "session-a");
    assert.notEqual(two.runId, one.runId);
    const codeKept = () =>
      vaultOf(host).get(`manifestCode:${digest("session-a")}`);
    // The second one has looked for a trade, and found none.
    const second = await Caller.of(() => two.browser.get(two.back));
    if (!(await second.steps(at))) {
      await first.finish();
      await close();
      break;
    }
    const before = await codeKept();
    while (!first.over && !first.waits && !isOut(first)) await first.step();
    if (before === undefined && isOut(first)) {
      const traded = await codeKept();
      while (!second.over && !second.waits && (await codeKept()) === traded) {
        await second.step();
      }
      const kept = await codeKept();
      if (kept !== traded) {
        put += 1;
        while (!first.over && github.conversions === 0) await first.step();
        await first.finish();
        assert.deepEqual(outcomes(await host.journal(one.runId)), [
          "created",
          "converted",
        ]);
        assert.equal(await codeKept(), kept, `at ${at}`);
      }
    }
    await second.finish();
    await first.finish();
    await close();
  }
  assert.ok(put > 0);
});

test("GivesUp: the code of a run that gave up is traded by the next run of its session", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  for (let left = 3; left > 0; left -= 1) {
    github.instead.push({ path: CONVERSIONS, say: away });
  }
  await a.browser.get(a.back);
  assert.equal((await a.browser.state(a.runId)).status, "failed");
  assert.deepEqual(outcomes(await host.journal(a.runId)), [
    "created",
    "unavailable",
    "unavailable",
    "unavailable",
  ]);
  assert.equal(github.codes.size, 1);
  const next = await a.browser.begin();
  assert.notEqual(next.runId, a.runId);
  asked(next, "installApp");
  assert.equal(github.conversions, 1);
  assert.equal(github.apps.length, 1);
});

test("GivesUp: a reply that is lost counts as well, and the app that was made with it is lost", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  github.instead.push(
    { path: CONVERSIONS, say: away },
    { path: CONVERSIONS, say: away },
    { path: CONVERSIONS, say: lostReply(github) },
  );
  await a.browser.get(a.back);
  assert.equal((await a.browser.state(a.runId)).status, "failed");
  assert.deepEqual(outcomes(await host.journal(a.runId)), [
    "created",
    "unavailable",
    "unavailable",
    "#defect",
  ]);
  assert.equal(github.conversions, 1);
  assert.equal(await appKept(host), undefined);
  // The code is there for the next run, which learns that it is used.
  const next = await a.browser.begin();
  assert.notEqual(next.runId, a.runId);
  asked(next, "registerApp");
  assert.deepEqual(outcomes(await host.journal(next.runId)), ["codeRejected"]);
  await finish(host, a.browser);
});

test("GivesUpLost: a caller that is lost counts as well, and the next run trades the code", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const a = await came(host, "session-a");
  await (await Caller.of(() => a.browser.get(a.back))).until(isOut);
  for (let lost = 1; lost < 3; lost += 1) {
    await givenUpOn(host);
    const look = () => a.browser.get(`${RUNS}/${a.runId}`);
    await (await Caller.of(look)).until(isOut);
  }
  await givenUpOn(host);
  assert.equal((await a.browser.state(a.runId)).status, "failed");
  assert.deepEqual(outcomes(await host.journal(a.runId)), [
    "created",
    "#defect",
    "#defect",
    "#defect",
  ]);
  assert.equal(github.conversions, 0);
  asked(await a.browser.begin(), "installApp");
  assert.equal(github.conversions, 1);
  await close();
});

test("LooksInVain: a run whose request has passed its hour fails too where GitHub stays silent", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  host.later(61 * MINUTE);
  // Whatever GitHub is asked about the app, or about its installation.
  for (let left = 10; left > 0; left -= 1) {
    github.instead.push({ path: /^\/(app|orgs|users)\b/, say: away });
  }
  const state = await browser.state(runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.equal(state.failure.kind, "unobservable");
  github.instead.length = 0;
  assert.equal(await appKept(host), github.apps[0]?.id);
  await finish(host, browser);
});

test("BrokenLateReturn: the return of a registration is no answer to the installation that is asked for now", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  await a.browser.get(a.back);
  const before = asked(await a.browser.state(a.runId), "installApp");
  // The app is deleted, so nothing but the request tells this return from a new one.
  github.apps.length = 0;
  for (let time = 1; time <= 3; time += 1) {
    const { status, headers } = await a.browser.get(a.back);
    assert.equal(status, 303, `time ${time}`);
    assert.ok(headers.get("location")?.startsWith(`${ORIGIN}/workspace`));
    const now = asked(await a.browser.state(a.runId), "installApp");
    assert.equal(now.requestId, before.requestId, `time ${time}`);
  }
  assert.deepEqual(outcomes(await host.journal(a.runId)), [
    "created",
    "converted",
  ]);
});

test("MakesApp: a page that is sent twice makes two apps, and the run takes the code that comes first", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as({ sessionId: "session-a" });
  const { runId } = await browser.begin();
  const page = await browser.page(runId);
  const [one, two] = [github.create(page), github.create(page)];
  await browser.get(two);
  const before = asked(await browser.state(runId), "installApp");
  assert.equal((await browser.get(one)).status, 303);
  const now = asked(await browser.state(runId), "installApp");
  assert.equal(now.requestId, before.requestId);
  assert.equal(github.conversions, 1);
  assert.equal(await appKept(host), github.apps[1]?.id);
});

test("LooksForInstallation: an installation of another app is not taken, though GitHub has it", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  const back = new URL(github.install(await browser.installAt(runId)));
  const { requestId } = asked(await browser.state(runId), "installApp");
  // Another app of the person, on the same account.
  const other = github.newApp(ACCOUNT, back.origin + back.pathname);
  github.installations.length = 0;
  github.installations.push({ id: 7, app: other, account: ACCOUNT });
  back.searchParams.set("installation_id", "7");
  assert.match(await textOf(await browser.get(back.href)), /does not confirm/);
  const now = asked(await browser.state(runId), "installApp");
  assert.equal(now.requestId, requestId);
});

test("TellsRun: a deleted app that was stored once more is dropped by the look that follows the answer", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { browser, runId } = await withApp(host);
  host.github.apps.length = 0;
  const page = await Caller.of(() => browser.get(`${RUNS}/${runId}/human`));
  await page.until("/app");
  // Findings 5 and 6 do this. The answer drops the record only over the version
  // from when the request was opened, and it has another one now.
  const vault = vaultOf(host);
  const before = await vault.version("app");
  await vault.put("app", await vault.get("app"));
  assert.notEqual(await vault.version("app"), before);
  await page.finish();
  asked(await browser.state(runId), "registerApp");
  assert.equal(await appKept(host), undefined);
  await close();
});

test("ReadsAddress: a run whose app was dropped is told so, though another one is kept before the look", async () => {
  let told = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const { github } = host;
    const a = await came(host, "session-a");
    const b = await came(host, "session-b");
    await a.browser.get(a.back);
    asked(await a.browser.state(a.runId), "installApp");
    // The app is deleted, and another run has found that out and dropped it.
    github.apps.shift();
    await vaultOf(host).delete("app");
    const page = await Caller.of(() =>
      a.browser.get(`${RUNS}/${a.runId}/human`),
    );
    if (!(await page.steps(at))) {
      await close();
      break;
    }
    await b.browser.get(b.back);
    const kept = github.apps[0];
    assert.equal(await appKept(host), kept?.id);
    const response = await page.finish();
    assert.equal(response?.status, 303, `at ${at}`);
    if (outcomes(await host.journal(a.runId)).includes("appMissing")) told += 1;
    // Either way the person comes to the app there is. A run that asks for an app
    // hands over first.
    let to = await a.browser.installAt(a.runId);
    if (to.startsWith(ORIGIN)) {
      to = await a.browser.installAt((await a.browser.begin()).runId);
    }
    assert.ok(to.includes(`/apps/${kept?.slug}/`), `at ${at}: ${to}`);
    await close();
  }
  assert.ok(told > 0);
});

test("LooksBeforeTrade: no code is sent where GitHub does not say whether there is an app", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  const b = await came(host, "session-b");
  // GitHub asks the first run to wait a minute with its code.
  github.instead.push({
    path: CONVERSIONS,
    say: () =>
      new Response(null, { status: 429, headers: { "retry-after": "60" } }),
  });
  await a.browser.get(a.back);
  assert.equal((await a.browser.state(a.runId)).status, "waiting");
  // Meanwhile another run of the person has its app.
  await b.browser.get(b.back);
  assert.equal(github.conversions, 1);
  const before = sent(host);
  host.later(2 * MINUTE);
  for (let left = 3; left > 0; left -= 1) {
    github.instead.push({ path: /^\/app$/, say: away });
  }
  await a.browser.state(a.runId);
  assert.ok(github.instead.length < 3, "GitHub was asked");
  assert.equal(sent(host), before);
  assert.equal(github.conversions, 1);
  assert.equal(await appKept(host), github.apps[1]?.id);
});

test("ServesPage, HandsOver: a page whose transaction meets another one is made all the same", async (t) => {
  const host = open(t);
  const browser = host.as({ sessionId: "session-a" });
  const { runId } = await browser.begin();
  // SQLite takes one transaction at a time, so the store is made to say it.
  const meets = () =>
    failsOnce(
      host,
      ({ id }, _, over) => id === `kernel-github-run:${runId}` && over !== null,
      new PersistenceConflict(),
    );
  const page = meets();
  assert.ok(formOf(await browser.page(runId)));
  assert.ok(page.failed);
  await withApp(host);
  const handOver = meets();
  const response = await browser.get(`${RUNS}/${runId}/human`);
  assert.ok(handOver.failed);
  assert.equal(response.status, 303);
  const next = await browser.state(runId);
  assert.notEqual(next.runId, runId);
  asked(next, "installApp");
});

test("LooksForApp: the person is not sent to make an app where GitHub does not say whether there is one", async (t) => {
  const host = open(t);
  const { github } = host;
  const a = await came(host, "session-a");
  await withApp(host);
  github.instead.push({ path: /^\/app$/, say: away });
  const page = await a.browser.get(`${RUNS}/${a.runId}/human`);
  assert.equal(page.status, 503);
  assert.match(await textOf(page), /GitHub did not answer/);
  // Nor is a code taken there, and the same address is still good.
  github.instead.push({ path: /^\/app$/, say: away });
  const back = await a.browser.get(a.back);
  assert.equal(back.status, 503);
  assert.match(await textOf(back), /GitHub did not answer/);
  asked(await a.browser.state(a.runId), "registerApp");
  assert.match(
    await textOf(await a.browser.get(a.back)),
    /delete it at GitHub/,
  );
});

test("LooksForApp: the person is sent to install the app where GitHub does not say whether it is there", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  github.instead.push({ path: /^\/app$/, say: away });
  const { pathname } = new URL(await browser.installAt(runId));
  assert.equal(github.instead.length, 0, "GitHub was asked");
  assert.equal(pathname, `/apps/${github.apps[0]?.slug}/installations/new`);
  asked(await browser.state(runId), "installApp");
});

test("Configs: an app of one configuration is none of another", async (t) => {
  let configurationVersion = "v1";
  const host = open(t, {
    configuration: async () => ({ configurationVersion }),
  });
  const { browser, runId } = await withApp(host);
  configurationVersion = "v2";
  const next = await browser.begin();
  assert.notEqual(next.runId, runId);
  asked(next, "registerApp");
  // Nor does what is made under the second replace that of the first.
  await browser.get(host.github.create(await browser.page(next.runId)));
  asked(await browser.state(next.runId), "installApp");
  assert.equal(await appKept(host), host.github.apps[0]?.id);
});

test("BeginReplacesEnded: a session that is connected and begins again gets a run that looks again", async (t) => {
  const host = open(t);
  const browser = host.as();
  await finish(host, browser);
  const first = await browser.begin();
  assert.equal(first.status, "success");
  const second = await browser.begin();
  assert.equal(second.status, "success");
  assert.notEqual(second.runId, first.runId);
  // The person has deleted the app since, and its token is no good any more.
  host.github.apps.length = 0;
  host.github.installations.length = 0;
  host.github.instead.push({
    path: /^\/installation\/repositories$/,
    say: () => new Response(null, { status: 401 }),
  });
  asked(await browser.begin(), "registerApp");
});

/** `runs.ts` with a family that gives `lapsed`: GitHub's runs give none. */
for (const [how, isRefused] of [
  ["whose configuration is gone", false],
  ["that the host refuses", true],
] as const) {
  test(`BrokenLapsedLeft: a wake-up of a run ${how} drops what the person entered`, async (t) => {
    const secret = secretOf("api-key");
    const api = new Api("api-key");
    api.knows(secret);
    let allowed = true;
    const host = openCredential(t, "api-key", [api], {
      authorize: async () => allowed,
    });
    const browser = host.as();
    api.instead.push(says(429, { "retry-after": "120" }));
    const state = await browser.enter(await browser.begin(), secret);
    assert.equal(state.status, "waiting");
    assert.notDeepEqual(await host.secretsIn(), []);
    if (isRefused) allowed = false;
    else host.configure("v2");
    host.later(3 * MINUTE);
    await host.pass().catch(() => assert.ok(isRefused));
    assert.deepEqual(await host.secretsIn(), []);
    assert.equal(api.seen.length, 1, "nobody else is asked");
  });
}
