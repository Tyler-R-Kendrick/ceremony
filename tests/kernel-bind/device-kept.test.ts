/**
 * What the routes of device authorization keep for the next request: a code for each
 * session, a client the provider still knows, what an approval says of a refresh
 * token, and how a code ended where the run cannot be told yet.
 *
 * The provider is the double of `device-host.ts`. Its answers with an error are
 * written from RFC 8628 and RFC 6749. None was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  connectDevice,
  DEVICE,
  DeviceProvider,
  deviceProvider,
  nextAt,
  openDevice,
  SECOND,
  shownIn,
  TOKEN,
  wait,
} from "./device-host.js";
import { MINUTE, TENANT, type State } from "./host.js";
import { held, lostReply } from "./oauth-host.js";

const secondsTo = (state: State): number =>
  Math.round((nextAt(state) - Date.now()) / SECOND);

for (const [how, end] of [
  ["cancelled here", "cancel"],
  ["refused at the provider", "refuse"],
] as const) {
  test(`each session of a person has a code of its own, and one that is ${how} ends no other`, async (t) => {
    const tv = await deviceProvider(t);
    const host = openDevice(t, [tv]);
    const first = host.as();
    const second = host.as({ sessionId: "another-session" });
    const one = await first.begin();
    const other = await second.begin();
    const codes = [shownIn(one).userCode, shownIn(other).userCode];
    assert.notEqual(codes[0], codes[1]);
    assert.equal(tv.server.counts.device, 2);
    // Each goes on being shown its own.
    assert.equal(shownIn(await first.state(one.runId)).userCode, codes[0]);
    assert.equal(shownIn(await second.state(other.runId)).userCode, codes[1]);

    let over: State;
    if (end === "cancel") {
      over = await first.press(one, "cancel");
      wait(host, other);
    } else {
      tv.enter(one, false);
      wait(host, other);
      over = await first.state(one.runId);
    }
    assert.equal(over.status, "failed", JSON.stringify(over));

    // The next request finds the approval.
    tv.enter(other);
    const connected = await second.state(other.runId);
    assert.equal(connected.status, "success", JSON.stringify(connected));
    assert.equal(tv.server.counts.device, 2);
  });
}

test("each session is shown its own code again after the deadline of its request", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const sessions = [host.as(), host.as({ sessionId: "another-session" })];
  const begun = [];
  for (const each of sessions) begun.push(await each.begin());
  host.later(31 * MINUTE);
  await host.pass();
  for (const [index, each] of sessions.entries()) {
    assert.deepEqual(shownIn(await each.begin()), shownIn(begun[index]!));
  }
  assert.equal(tv.server.counts.device, 2);
});

test("a session that ends its code leaves alone the same letters that were given to another", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const first = host.as();
  const second = host.as({ sessionId: "another-session" });
  const one = await first.begin();
  const { userCode } = shownIn(one);
  // Codes are short, and a provider may use one again.
  let given = "";
  tv.instead.push({
    path: DEVICE,
    say: async (request) => {
      const body = (await (await tv.own(request)).json()) as {
        user_code: string;
      };
      given = body.user_code;
      return Response.json({ ...body, user_code: userCode });
    },
  });
  const other = await second.begin();
  assert.equal(shownIn(other).userCode, userCode);
  assert.equal((await first.press(one, "cancel")).status, "failed");
  assert.ok(tv.server.approveDevice(given));
  wait(host, other);
  const connected = await second.state(other.runId);
  assert.equal(connected.status, "success", JSON.stringify(connected));
  assert.equal(tv.server.counts.device, 2);
});

test("a client the provider refuses when it is asked for a code is registered anew", async (t) => {
  const tv = await deviceProvider(
    t,
    "tv",
    { dynamicRegistration: true },
    { registration: { allowed: ["dynamic"] } },
  );
  const host = openDevice(t, [tv]);
  const author = host.as({ capabilities: ["executor", "author"] });
  tv.instead.push({
    path: DEVICE,
    say: () => Response.json({ error: "invalid_client" }, { status: 401 }),
  });
  assert.equal(await connectDevice(host, author, tv), 1);
  assert.equal(tv.instead.length, 0);
  assert.equal(tv.server.counts.registration, 2);
});

test("an approval that gives the refresh token there was makes that one good again", async (t) => {
  const { server, policy } = await deviceProvider(t, "tv", {
    misbehave: { noRefreshRotation: true },
  });
  const tv = new DeviceProvider("tv", server, policy);
  t.after(() => assert.deepEqual(tv.early, []));
  const { own } = tv;
  // It keeps one refresh token for a person and a client.
  let only: string | undefined;
  Object.assign(tv, {
    own: async (request: Request) => {
      const response = await own(request);
      if (!TOKEN.test(new URL(request.url).pathname) || !response.ok) {
        return response;
      }
      const body = (await response.json()) as { refresh_token: string };
      only ??= body.refresh_token;
      return Response.json({ ...body, refresh_token: only });
    },
  });
  const host = openDevice(t, [tv]);
  const browser = host.as();
  assert.equal(await connectDevice(host, browser, tv), 1);
  host.later(61 * MINUTE);
  tv.instead.push({ path: TOKEN, say: lostReply(tv) });
  assert.equal(await connectDevice(host, browser, tv), 1);
  for (let hour = 0; hour < 3; hour += 1) {
    host.later(61 * MINUTE);
    assert.equal(await connectDevice(host, browser, tv), 0, `hour ${hour}`);
  }
});

test("an approval is kept while another caller has the run for longer than this one waits", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const { runId } = begun;
  tv.enter(begun);
  const out = held(tv);
  tv.instead.push({ path: TOKEN, say: out.say });
  wait(host, begun);
  const poll = browser.state(runId);
  await out.waiting;
  const other = await storeJournal(host.store, { tenant: TENANT, runId }).hold!(
    "another-caller",
  );
  assert.ok(other);
  out.release();
  assert.equal((await poll).status, "busy");
  await other.release();
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(tv.polls, 1);
  assert.equal(tv.server.counts.device, 1);
});

test("a provider whose answer to a poll nobody can use is asked less often from then on", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  let state = begun;
  for (const seconds of [10, 20]) {
    tv.instead.push({
      path: TOKEN,
      say: () =>
        new Response("<html>Hello</html>", {
          headers: { "content-type": "text/html" },
        }),
    });
    wait(host, state);
    state = await browser.state(begun.runId);
    assert.equal(shownIn(state).userCode, shownIn(begun).userCode);
    assert.equal(secondsTo(state), seconds);
  }
  tv.enter(state);
  wait(host, state);
  assert.equal((await browser.state(begun.runId)).status, "success");
});

test("a code of which nothing is known any more is replaced", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  const lost = await host.store.transaction(async (tx) => {
    let count = 0;
    for (const { id } of await tx.list(TENANT, "kernel-vault", 1000)) {
      const key = { tenant: TENANT, kind: "kernel-vault", id } as const;
      const record = await tx.get<{ value?: unknown }>(key);
      const value = record?.value.value;
      if (typeof value !== "object" || value === null) continue;
      if (!("deviceCode" in value) || record === undefined) continue;
      await tx.delete(key, record.revision);
      count += 1;
    }
    return count;
  });
  assert.equal(lost, 1);
  const next = await browser.state(begun.runId);
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  assert.equal(tv.polls, 0);
  assert.equal(await connectDevice(host, browser, tv), 1);
});
