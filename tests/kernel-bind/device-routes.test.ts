/**
 * A person who approves on another device, for a run of device authorization. The
 * code is shown until the provider says how it ended, and the provider is asked no
 * sooner than it wants (`deviceProvider` of device-host.ts checks that at the end
 * of every test).
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { asked, MINUTE, open, ORIGIN, RUNS } from "./host.js";
import {
  connectDevice,
  DEVICE,
  DEVICE_RUNS,
  deviceProvider,
  drive,
  nextAt,
  openDevice,
  SECOND,
  shownIn,
  TOKEN,
  wait,
} from "./device-host.js";
import { held, lostReply, tooMany } from "./oauth-host.js";
import { outcomes } from "./person.js";

const refuses = (error: string, status: number) => (): Response =>
  Response.json({ error }, { status });

test("a person is shown an address and a code, approves elsewhere and has the connection", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { runId } = begun;
  const { userCode, verificationUri } = shownIn(begun);
  assert.equal(verificationUri, `${tv.server.origin}/activate`);
  assert.match(userCode, /^[0-9A-F]{8}$/);
  // The page makes room for the longest there may be.
  const { longest, agentAnswers } = asked(begun, "approveOnDevice") as {
    longest?: unknown;
    agentAnswers?: unknown;
  };
  assert.deepEqual(longest, { deviceGrant: 160 });
  assert.equal(agentAnswers, false);
  assert.equal(tv.polls, 0);

  wait(host, begun);
  const still = await browser.state(runId);
  assert.deepEqual(shownIn(still), { userCode, verificationUri });
  assert.equal(tv.polls, 1);

  tv.enter(still);
  wait(host, still);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(tv.polls, 2);
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "started",
    "approved",
  ]);
  // It is there for the same person again, in another session too.
  assert.equal((await browser.begin()).status, "success");
  const elsewhere = host.as({ sessionId: "another-session" });
  assert.equal((await elsewhere.begin()).status, "success");
  assert.equal(tv.server.counts.device, 1);
  assert.equal(tv.polls, 2);
});

test("a run says when it is to be asked for again, and asks nobody before", async (t) => {
  const tv = await deviceProvider(t, "tv", { deviceInterval: 30 });
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const at = nextAt(begun);
  assert.ok(Math.abs(at - Date.now() - 30 * SECOND) < 5 * SECOND, String(at));
  tv.enter(begun);
  // The person may load the page as often as they like, and say that they did it.
  for (let time = 0; time < 5; time += 1) {
    host.later(5 * SECOND);
    assert.equal(nextAt(await browser.state(begun.runId)), at);
    assert.equal(nextAt(await browser.press(begun, "done")), at);
    assert.equal(nextAt(await browser.begin()), at);
  }
  assert.equal(tv.polls, 0);
  wait(host, begun);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 1);
});

test("a provider that says to slow down is asked less often from then on, also by a host that has started anew", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const begun = await host.as().begin();
  const { runId } = begun;
  let state = begun;
  /** One poll, and how long it is to the next one, in seconds. */
  const poll = async (browser = host.as()): Promise<number> => {
    wait(host, state);
    const { polls } = tv;
    state = await browser.state(runId);
    assert.equal(tv.polls, polls + 1);
    assert.deepEqual(shownIn(state), shownIn(begun));
    return Math.round((nextAt(state) - Date.now()) / SECOND);
  };
  assert.equal(await poll(), 5);
  tv.instead.push({ path: TOKEN, say: refuses("slow_down", 400) });
  assert.equal(await poll(), 10);
  assert.equal(await poll(), 10);
  tv.instead.push({ path: TOKEN, say: refuses("slow_down", 400) });
  assert.equal(await poll(), 15);
  // Each of these is asked by a caller that remembers nothing.
  assert.equal(await poll(), 15);
  assert.equal(await poll(), 15);
  tv.enter(state);
  wait(host, state);
  assert.equal((await host.as().state(runId)).status, "success");
});

test("the interval is kept in the store, for the next process", async (t) => {
  const tv = await deviceProvider(t);
  const first = openDevice(t, [tv]);
  const begun = await first.as().begin();
  wait(first, begun);
  tv.instead.push({ path: TOKEN, say: refuses("slow_down", 400) });
  const slowed = await first.as().state(begun.runId);
  assert.equal(tv.polls, 1);
  const passed = 5 * SECOND + 1;

  // The clock of the second host begins at this machine's.
  const second = openDevice(t, [tv], { store: first.store });
  second.later(passed);
  const browser = second.as();
  assert.equal(nextAt(await browser.state(begun.runId)), nextAt(slowed));
  second.later(6 * SECOND);
  assert.equal(nextAt(await browser.state(begun.runId)), nextAt(slowed));
  assert.equal(tv.polls, 1);
  tv.enter(begun);
  wait(second, slowed);
  assert.equal((await browser.state(begun.runId)).status, "success");
});

test("waiting is no attempt: a person may take long, and the run writes nothing meanwhile", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  let state = await browser.begin();
  const { runId } = state;
  const { requestId } = asked(state, "approveOnDevice");
  const journal = await host.journal(runId);
  for (let time = 0; time < 20; time += 1) {
    wait(host, state);
    state = await browser.state(runId);
    assert.equal(asked(state, "approveOnDevice").requestId, requestId);
  }
  assert.equal(tv.polls, 20);
  assert.deepEqual(await host.journal(runId), journal);
  tv.enter(state);
  wait(host, state);
  assert.equal((await browser.state(runId)).status, "success");
});

test("a provider that wants to be left alone is, for as long as it said", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  tv.instead.push({ path: TOKEN, say: tooMany(120) });
  wait(host, begun);
  const resting = await browser.state(begun.runId);
  shownIn(resting);
  const rest = nextAt(resting) - Date.now();
  assert.ok(Math.abs(rest - 120 * SECOND) < 5 * SECOND, String(rest));
  host.later(100 * SECOND);
  shownIn(await browser.state(begun.runId));
  assert.equal(tv.polls, 1);
  wait(host, resting);
  assert.equal((await browser.state(begun.runId)).status, "success");
});

test("a poll that is out is the only one, and nobody waits for it to be shown the code", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  const out = held(tv);
  tv.instead.push({ path: TOKEN, say: out.say });
  wait(host, begun);
  const first = browser.state(begun.runId);
  await out.waiting;
  // Longer than the interval, and less than a call may take.
  host.later(6 * SECOND);
  const { status } = await browser.state(begun.runId);
  assert.ok(["awaiting", "busy"].includes(status), status);
  assert.equal(tv.polls, 1);
  out.release();
  await first;
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 1);
});

test("many who ask at a time ask the provider once", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  wait(host, begun);
  const ask = () =>
    Promise.all([1, 2, 3, 4].map(() => browser.state(begun.runId)));
  await ask();
  assert.equal(tv.polls, 1);
  tv.enter(begun);
  host.later(5 * SECOND + 100);
  await ask();
  assert.equal(tv.polls, 2);
  assert.equal(await connectDevice(host, browser, tv), 0);
});

test("two sessions of one person each go on, and one approval is enough", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const other = host.as({ sessionId: "another-session" });
  const mine = await browser.begin();
  const theirs = await other.begin();
  shownIn(theirs);
  tv.enter(mine);
  wait(host, theirs);
  assert.equal((await browser.state(mine.runId)).status, "success");
  assert.equal((await other.state(theirs.runId)).status, "success");
  assert.equal(await connectDevice(host, other, tv), 0);
});

test("a person who says they are done has not approved by that", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { runId } = begun;
  const { requestId } = asked(begun, "approveOnDevice");
  const journal = await host.journal(runId);
  wait(host, begun);
  const still = await browser.press(begun, "done");
  assert.equal(asked(still, "approveOnDevice").requestId, requestId);
  assert.equal(tv.polls, 1);

  const answer = `${DEVICE_RUNS}/${runId}/answer`;
  const values = {
    accessToken: { token: "made-up", expiresAt: "2099-01-01T00:00:00Z" },
    refreshToken: "made-up",
  };
  for (const body of [
    { requestId, action: "done", values },
    { requestId, outcome: "approved", values },
    { requestId, outcome: "declined" },
    { requestId: `${requestId}1`, action: "cancel" },
    { requestId, action: "no-such-action" },
  ]) {
    await browser.post(answer, body);
    assert.deepEqual(await host.journal(runId), journal, JSON.stringify(body));
  }
  for (const headers of [
    { origin: "https://elsewhere.example" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    const cancel = { requestId, action: "cancel" };
    assert.equal((await browser.post(answer, cancel, headers)).status, 403);
  }
  assert.deepEqual(await host.journal(runId), journal);

  // Once they have, the button asks the provider like the page does.
  tv.enter(begun);
  wait(host, still);
  assert.equal((await browser.press(begun, "done")).status, "success");
});

test("a person who changes their mind here is not connected by an approval elsewhere", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  const over = await browser.press(begun, "cancel");
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  host.later(MINUTE);
  await host.pass();
  assert.deepEqual(await browser.state(begun.runId), over);
  assert.equal(tv.polls, 0);
});

test("a person who refuses at the provider is told so, and may ask again", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun, false);
  wait(host, begun);
  const over = await browser.state(begun.runId);
  assert.ok(over.status === "failed", JSON.stringify(over));
  assert.ok(over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  assert.deepEqual(outcomes(await host.journal(begun.runId)), [
    "started",
    "declined",
  ]);
  // The code they refused is not shown to them again.
  const next = await browser.begin();
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  assert.equal(await connectDevice(host, browser, tv), 1);
});

test("a code that is over is replaced by another, which begins at the interval it was given", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.instead.push({ path: TOKEN, say: refuses("expired_token", 400) });
  wait(host, begun);
  const next = await browser.state(begun.runId);
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  assert.notEqual(
    asked(next, "approveOnDevice").requestId,
    asked(begun, "approveOnDevice").requestId,
  );
  assert.ok(nextAt(next) > Date.now());
  // The page of the first code has no say any more.
  const late = await browser.press(begun, "cancel");
  assert.deepEqual(shownIn(late), shownIn(next));
  tv.enter(next);
  wait(host, next);
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.server.counts.device, 2);
});

test("whatever goes wrong with a poll, nobody is stranded", async (t) => {
  for (const [what, most] of [
    ["the reply with the tokens is lost", 2],
    ["the connection is reset", 1],
    ["it is down", 1],
    ["a page of somebody in between", 1],
    ["the client is refused", 2],
  ] as const) {
    const tv = await deviceProvider(t);
    const host = openDevice(t, [tv]);
    const down = () => new Response(null, { status: 503 });
    const say = {
      "the reply with the tokens is lost": lostReply(tv),
      "the connection is reset": () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        });
      },
      "it is down": down,
      "a page of somebody in between": () =>
        new Response("<html>Hello</html>", {
          headers: { "content-type": "text/html" },
        }),
      "the client is refused": refuses("invalid_client", 401),
    }[what];
    tv.instead.push({ path: TOKEN, say });
    const approvals = await connectDevice(host, host.as(), tv);
    assert.ok(approvals <= most, `${what}: ${approvals} approvals`);
    assert.equal(tv.instead.length, 0, what);
  }
});

test("a refusal of the request itself ends the run", async (t) => {
  for (const path of [DEVICE, TOKEN]) {
    const tv = await deviceProvider(t);
    const host = openDevice(t, [tv]);
    tv.instead.push({ path, say: refuses("unauthorized_client", 400) });
    const { state } = await drive(host, host.as(), tv);
    assert.ok(state.status === "failed", JSON.stringify(state));
    assert.ok(state.failure.kind === "terminal");
    assert.equal(state.failure.reason, "request-rejected");
  }
});

test("a provider the flow cannot go on with ends the run, and does not ask the person without end", async (t) => {
  const none = await deviceProvider(t, "none", { deviceFlow: false });
  const closed = openDevice(t, [none]);
  const without = await closed.as().begin();
  assert.ok(without.status === "failed", JSON.stringify(without));
  assert.equal(without.failure.kind, "unreachable");

  // It approves, and gives nothing to go on with when the token has ended.
  const once = await deviceProvider(t, "once", { deviceRefresh: false });
  const host = openDevice(t, [once]);
  const { state } = await drive(host, host.as(), once);
  assert.equal(state.status, "failed", JSON.stringify(state));
});

test("a code nobody can be shown is shown to nobody", async (t) => {
  for (const wrong of [
    { user_code: "A".repeat(200) },
    { verification_uri: "javascript:alert(1)" },
    { verification_uri: "http://provider.example/device" },
  ]) {
    const tv = await deviceProvider(t);
    const host = openDevice(t, [tv]);
    for (let time = 0; time < 10; time += 1) {
      tv.instead.push({
        path: DEVICE,
        say: async (request) =>
          Response.json({
            ...((await (await tv.own(request)).json()) as object),
            ...wrong,
          }),
      });
    }
    const state = await host.as().begin();
    assert.equal(state.status, "failed", JSON.stringify(state));
    assert.equal(tv.polls, 0);
  }
});

test("less than what was asked for is no connection", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  tv.instead.push({
    path: TOKEN,
    say: async (request) =>
      Response.json({
        ...((await (await tv.own(request)).json()) as object),
        scope: "items.read",
      }),
  });
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  wait(host, begun);
  const state = await browser.state(begun.runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.ok(state.failure.kind === "terminal");
  assert.equal(state.failure.reason, "request-rejected");
});

test("a page that was closed costs nobody the approval, and the same code is good after the deadline", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  host.later(31 * MINUTE);
  await host.pass();
  const again = await browser.begin();
  // The clock says nothing about the code; only the provider does.
  assert.deepEqual(shownIn(again), shownIn(begun));
  tv.enter(begun);
  host.later(31 * MINUTE);
  await host.pass();
  assert.equal(await connectDevice(host, browser, tv), 0);
  assert.equal(tv.server.counts.device, 1);
});

test("a run and its code are for the session that began it, while the host allows it", async (t) => {
  const tv = await deviceProvider(t);
  const seen: unknown[] = [];
  let allowed = true;
  const host = openDevice(t, [tv], {
    authorize: async (actor, run) => {
      const { subjectId, provider: name, profile, target, origin } = run;
      seen.push([actor.subjectId, subjectId, name, profile, target, origin]);
      return allowed;
    },
  });
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  wait(host, begun);
  const { requestId } = asked(begun, "approveOnDevice");
  const before = await host.kept();
  const refused = async (who: typeof browser, what: string) => {
    const run = `${DEVICE_RUNS}/${begun.runId}`;
    const cancel = { requestId, action: "cancel" };
    for (const response of [
      await who.get(run),
      await who.post(`${run}/answer`, cancel),
    ]) {
      assert.ok(response.status >= 400 && response.status < 500, what);
      assert.ok(!(await response.text()).includes(shownIn(begun).userCode));
    }
    assert.deepEqual(await host.kept(), before, what);
    assert.equal(tv.polls, 0, what);
  };
  const people: Record<string, Partial<ActorContext>> = {
    "another person": { subjectId: "bob", sessionId: "bob-session" },
    "another session of the person": { sessionId: "another-session" },
    "another tenant": { tenantId: "another-tenant" },
    "an agent of the person": { actorKind: "agent" },
    "a person who may not run anything": { capabilities: ["reviewer"] },
  };
  for (const [what, person] of Object.entries(people)) {
    await refused(host.as(person), what);
  }
  allowed = false;
  await refused(browser, "the host's policy");
  allowed = true;
  host.configure("v2");
  await refused(browser, "another configuration");
  host.configure("v1");
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.ok(seen.length > 0);
  for (const one of seen) {
    assert.deepEqual(one, [
      "alice",
      "alice",
      "tv",
      "oauth-device",
      tv.server.issuer,
      ORIGIN,
    ]);
  }
  // What one person has approved is there for nobody else.
  shownIn(await host.as({ subjectId: "bob", sessionId: "bob" }).begin());
});

test("a run is for a provider the host names, and for all of what it says", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  for (const [body, status] of [
    [{ provider: "nobody" }, 404],
    [{ provider: "tv", scopes: ["admin"] }, 400],
    [{}, 400],
  ] as const) {
    const response = await browser.post(DEVICE_RUNS, body);
    assert.equal(response.status, status, JSON.stringify(body));
  }
  assert.deepEqual(await host.kept(), []);
  assert.equal(tv.server.counts.device, 0);
});

test("a token that has ended is replaced, and the refresh token is sent once", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  assert.equal(await connectDevice(host, browser, tv), 1);
  for (const times of [1, 2]) {
    host.later(61 * MINUTE);
    const sessions = ["alice-session", "second", "third"].map((sessionId) =>
      host.as({ sessionId }),
    );
    await Promise.all(sessions.map((each) => each.begin()));
    for (const each of sessions) {
      assert.equal(await connectDevice(host, each, tv), 0);
    }
    assert.equal(tv.grants("refresh_token").length, times);
  }
  // One whose reply was lost is not sent again: the person approves once more.
  host.later(61 * MINUTE);
  tv.instead.push({ path: TOKEN, say: lostReply(tv) });
  assert.equal(await connectDevice(host, browser, tv), 1);
  assert.equal(tv.server.counts.device, 2);
});

test("the host registers itself for this flow, and only for somebody who may have it do so", async (t) => {
  const tv = await deviceProvider(
    t,
    "tv",
    { dynamicRegistration: true },
    { registration: { allowed: ["dynamic"] } },
  );
  const host = openDevice(t, [tv]);
  const alice = host.as();
  const refused = await alice.begin();
  assert.ok(refused.status === "failed", JSON.stringify(refused));
  assert.equal(refused.failure.kind, "unreachable");
  assert.equal(tv.server.counts.registration, 0);
  const author = host.as({
    subjectId: "author",
    sessionId: "author-session",
    capabilities: ["executor", "author"],
  });
  assert.equal(await connectDevice(host, author, tv), 1);
  assert.equal(await connectDevice(host, alice, tv), 1);
  assert.equal(tv.server.counts.registration, 1);
});

test("the runs of each family are their own, and one timer wakes them all", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const device = await browser.begin();
  const github = await host.githubAs().begin();
  for (const address of [
    `${RUNS}/${device.runId}`,
    `/api/v1/kernel/oauth/runs/${device.runId}`,
    `${DEVICE_RUNS}/${github.runId}`,
  ]) {
    const { status } = await browser.get(address);
    assert.ok(status >= 400 && status < 500, `${address}: ${status}`);
  }
  host.later(61 * MINUTE);
  await host.pass();
  assert.ok(outcomes(await host.journal(device.runId)).includes("unanswered"));
  assert.deepEqual(outcomes(await host.journal(github.runId)), ["abandoned"]);
  assert.equal(await connectDevice(host, browser, tv), 1);
});

test("without a word from the host there are no such runs", async (t) => {
  const without = open(t);
  const response = await without.as().post(DEVICE_RUNS, { provider: "tv" });
  assert.equal(response.status, 404);
  assert.deepEqual(await without.kept(), []);
  // The flow needs no GitHub.
  const tv = await deviceProvider(t);
  const alone = openDevice(t, [tv], { githubEnabled: false });
  assert.equal(await connectDevice(alone, alone.as(), tv), 1);
});
