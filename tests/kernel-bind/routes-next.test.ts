/**
 * Which run goes on in place of which, beside what routes-session.test.ts has: a run
 * that is over keeps its address, and one that waits for something else by now is
 * not handed over. And what the host is asked about a run, and how often.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostsOn,
  runsOf,
  twoApps,
  wrongWith,
} from "../../verification/kernel-routes/scenes.js";
import { Caller } from "../../verification/kernel-routes/turns.js";
import { AuthorizationError } from "../../src/server/identity.js";
import { createKernelGitHub } from "../../src/server/kernel/routes.js";
import {
  ACCOUNT,
  alice,
  asked,
  type Host,
  MINUTE,
  open,
  ORIGIN,
  RUNS,
  withApp,
} from "./host.js";
import { gate } from "./person.js";

test("a run that is over says how it ended, whatever its session begins after it", async (t) => {
  const host = open(t);
  const canceled = host.as({ sessionId: "session-canceled" });
  const first = await canceled.begin();
  await canceled.post(`${RUNS}/${first.runId}/answer`, {
    requestId: asked(first, "registerApp").requestId,
    action: "cancel",
  });
  const connected = await withApp(host);
  const { browser } = connected;
  await browser.get(
    host.github.install(await browser.installAt(connected.runId)),
  );
  for (const [whose, runId, status] of [
    [browser, connected.runId, "success"],
    [canceled, first.runId, "failed"],
  ] as const) {
    assert.notEqual((await whose.begin()).runId, runId);
    const state = await whose.state(runId);
    assert.deepEqual([state.runId, state.status], [runId, status]);
  }
});

test("a page that was slow does not hand over a run that asks for the installation by now", async (t) => {
  const opens = await hostsOn(t, "SQLite");
  let movedOn = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = await opens();
    const [a, b] = await twoApps(host);
    // The return has found no app, and the other session makes one.
    const back = await Caller.of(() => a.browser.get(a.back));
    const isUnderWay = await back.steps(at);
    if (isUnderWay) {
      await (await Caller.of(() => b.browser.get(b.back))).finish();
      // The page finds that app, and is about to hand its run over.
      const page = await Caller.of(() =>
        a.browser.get(`${RUNS}/${a.runId}/human`),
      );
      while (!page.over && page.place !== "/app") await page.steps(1);
      await page.steps(1);
      await back.finish();
      const now = await a.browser.state(a.runId);
      if (!page.over && now.runId === a.runId) {
        asked(now, "installApp");
        movedOn += 1;
        await page.finish();
        // It goes on, and no run takes its place.
        assert.equal((await a.browser.state(a.runId)).runId, a.runId);
        assert.equal((await runsOf(host)).length, 2);
      }
      await page.finish();
    }
    await close();
    if (!isUnderWay) break;
  }
  assert.ok(movedOn > 0, "the run moves on while the page is under way");
});

test("a run that ends while its account is looked at is not handed over", async (t) => {
  const host = open(t, {
    expectedAccount: undefined,
    allowTarget: async () => true,
  } as unknown as Parameters<typeof open>[1]);
  const name = async (sessionId: string) => {
    const browser = host.as({ sessionId });
    const { runId, ...state } = await browser.begin();
    const { requestId } = asked({ runId, ...state }, "chooseTarget");
    const answer = () =>
      browser.post(`${RUNS}/${runId}/answer`, {
        requestId,
        action: "continue",
        fields: { login: "Octo-Org" },
      });
    return { browser, runId, answer };
  };
  const other = await name("session-b");
  await other.answer();
  await other.browser.get(
    host.github.create(await other.browser.page(other.runId), "Octo-Org"),
  );
  asked(await other.browser.state(other.runId), "installApp");

  const { browser, runId, answer } = await name("session-a");
  // GitHub is asked whether the app of the other session is there.
  const slow = gate(host.github);
  host.github.instead.push({ path: /^\/app$/, say: slow.say });
  const named = answer();
  await slow.waiting;
  // In another tab the person cancels, and begins again.
  const { requestId } = asked(await browser.state(runId), "registerApp");
  await browser.post(`${RUNS}/${runId}/answer`, {
    requestId,
    action: "cancel",
  });
  const second = await browser.begin();
  slow.release();
  const answered = (await (await named).json()) as { runId: string };
  assert.equal(answered.runId, runId);
  assert.equal(await wrongWith(host, browser, "session-a"), undefined);
  assert.equal((await browser.state(second.runId)).runId, second.runId);
});

/** The policy here looks at nothing but the account. That of a runtime asks more. */
test("a run whose configuration is gone is not gone on with where the host moves back as it answers", async (t) => {
  const says = { configurationVersion: "v1" };
  let asks = (): void => {};
  const kernel = createKernelGitHub({
    store: open(t).store,
    identity: { authenticate: async () => alice },
    origin: ORIGIN,
    environment: "test",
    account: ACCOUNT,
    calls: { fetch: () => assert.fail("GitHub is asked") },
    returnUrl: (runId) => `${ORIGIN}/workspace?run=${runId}`,
    configuration: async () => ({ ...says }),
    authorize: async () => {
      asks();
      return true;
    },
  });
  const begun = await kernel.http(
    new Request(ORIGIN + RUNS, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: "{}",
    }),
  );
  const { runId } = (await begun.json()) as { runId: string };
  const look = () => kernel.http(new Request(`${ORIGIN}${RUNS}/${runId}`));
  assert.equal((await look()).status, 200);
  // It says yes for v2, and has v1 again when it is asked once more.
  says.configurationVersion = "v2";
  asks = () => {
    says.configurationVersion = "v1";
  };
  await assert.rejects(look(), AuthorizationError);
});

const QUESTIONS = ["configuration", "policy", "admission"];
const ASKS: Readonly<
  Record<string, (host: Host, runId: string) => Promise<Response | undefined>>
> = {
  look: (host, runId) => host.as().get(`${RUNS}/${runId}`),
  page: (host, runId) => host.as().get(`${RUNS}/${runId}/human`),
  "wake-up": async (host) => {
    host.later(61 * MINUTE);
    await host.pass();
    return undefined;
  },
};
for (const [what, asks] of Object.entries(ASKS)) {
  test(`a host that gives both answers at once is asked nothing else about a run, and once for each time it is let go on: ${what}`, async (t) => {
    const { host, close } = await (
      await hostsOn(t, "SQLite")
    )({
      atOnce: true,
    });
    const { runId } = await host.as().begin();
    const questions: string[] = [];
    const caller = await Caller.of(() => asks(host, runId));
    while (!caller.over) {
      if (QUESTIONS.includes(caller.place)) questions.push(caller.place);
      await caller.steps(1);
    }
    await caller.finish();
    // A wake-up asks first whether the configuration is there still.
    assert.deepEqual(
      questions,
      what === "wake-up" ? ["admission", "admission"] : ["admission"],
    );
    await close();
  });
}

for (const atOnce of [false, true]) {
  test(`the wake-up of a run whose configuration is gone is over, from a host that ${atOnce ? "gives both answers at once" : "is asked one thing after the other"}`, async (t) => {
    const { host, says, close } = await (
      await hostsOn(t, "SQLite")
    )({
      atOnce,
    });
    const { runId } = await host.as().begin();
    const before = await host.journal(runId);
    host.later(61 * MINUTE);
    says.configurationVersion = "v2";
    // A pass that fails is made again, and this one is not.
    await host.pass();
    assert.deepEqual(await host.journal(runId), before);
    await close();
  });
}
