/**
 * One refresh token that several connections have: a provider keeps one for its
 * account and the client, and the host has two names for that provider, two
 * configurations of it, or two people who use the account. To the provider they
 * are all one client.
 *
 * The provider is the double of `oauth-host.ts` with its refresh tokens changed.
 * None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import {
  connect,
  lostReply,
  openOAuth,
  provider,
  Provider,
  tooMany,
  type OAuthBrowser,
} from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;

/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** What the provider replaces the token that was sent with; `next` is a new one. */
type Replaces = (sent: string, next: string) => string;

/**
 * One provider under two names. It answers an approval with the refresh token
 * there is, and replaces that one with each refresh.
 */
async function twoNames(
  t: TestContext,
  replaces: Replaces = (_sent, next) => next,
  expiresIn = 3600,
) {
  const { server, policy } = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    { registration: { allowed: ["dynamic"] } },
  );
  const crm = new Provider("crm", server, policy);
  const { own } = crm;
  /** Refresh tokens that came when the provider had replaced them. */
  const replaced: string[] = [];
  /** The one there is, and the double's own for it. */
  let current: { readonly said: string; readonly real: string } | undefined;
  const say: Provider["own"] = async (request) => {
    if (!TOKEN.test(new URL(request.url).pathname)) return own(request);
    const form = new URLSearchParams(await request.text());
    const sent = form.get("refresh_token");
    if (sent !== null && sent !== current?.said) replaced.push(sent);
    if (sent !== null && current) form.set("refresh_token", current.real);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const response = await own(
      new Request(request.url, { method: "POST", headers, body: form }),
    );
    if (!response.ok) return response;
    const body = (await response.json()) as { readonly refresh_token: string };
    const { refresh_token: real } = body;
    if (sent !== null) current = { said: replaces(sent, real), real };
    current ??= { said: real, real };
    return Response.json({
      ...body,
      refresh_token: current.said,
      expires_in: expiresIn,
    });
  };
  Object.assign(crm, { own: say });
  t.after(() => assert.deepEqual(replaced, [], "sent after it was replaced"));
  return { crm, second: new Provider("second", server, policy) };
}

/** How many refreshes the provider has had. */
const refreshes = (crm: Provider) => crm.grants("refresh_token").length;

test("two names of one provider that refresh at a time send no refresh token twice", async (t) => {
  const { crm, second } = await twoNames(t);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  for (let hour = 1; hour <= 2; hour += 1) {
    host.later(HOUR);
    const both = await Promise.all([
      browser.begin("crm"),
      browser.begin("second"),
    ]);
    assert.deepEqual(
      both.map(({ status }) => status),
      ["success", "success"],
    );
    assert.equal(refreshes(crm), 2 * hour);
  }
});

test("each name goes on with what the token was replaced with under the other", async (t) => {
  const { crm, second } = await twoNames(t);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  // One is not used for a while, in which the token is replaced some times.
  for (let hour = 0; hour < 3; hour += 1) {
    host.later(HOUR);
    assert.equal(await connect(host, browser, crm), 0);
  }
  for (let hour = 0; hour < 2; hour += 1) {
    assert.equal(await connect(host, browser, second), 0);
    assert.equal(await connect(host, browser, crm), 0);
    host.later(HOUR);
  }
  assert.equal(crm.grants("authorization_code").length, 2);
});

test("a configuration that comes back goes on with what its token was replaced with", async (t) => {
  const { crm } = await twoNames(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  host.configure("v2");
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  assert.equal(await connect(host, browser, crm), 0);
  host.configure("v1");
  assert.equal(await connect(host, browser, crm), 0);
});

test("two people with one account at the provider send no refresh token twice", async (t) => {
  const { crm } = await twoNames(t);
  const host = openOAuth(t, [crm]);
  const people = ["one", "other"].map((subjectId) =>
    host.as({ ...author, subjectId, sessionId: `${subjectId}-session` }),
  );
  for (const each of people) assert.equal(await connect(host, each, crm), 1);
  host.later(HOUR);
  const both = await Promise.all(people.map((each) => each.begin()));
  assert.deepEqual(
    both.map(({ status }) => status),
    ["success", "success"],
  );
  assert.equal(refreshes(crm), 2);
});

test("after a lost reply under one name the other sends nothing, and one approval is good for both", async (t) => {
  const { crm, second } = await twoNames(t);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  host.later(HOUR);
  crm.instead.push({
    path: TOKEN,
    say: () => new Response(null, { status: 500 }),
  });
  asked(await browser.begin("crm"), "authorize");
  // It may have been replaced, and nobody knows with what.
  asked(await browser.begin("second"), "authorize");
  assert.equal(refreshes(crm), 0);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  for (let hour = 0; hour < 2; hour += 1) {
    host.later(HOUR);
    assert.equal(await connect(host, browser, second), 0);
    assert.equal(await connect(host, browser, crm), 0);
  }
});

test("a refresh put off under one name is made under the other", async (t) => {
  const { crm, second } = await twoNames(t);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  host.later(HOUR);
  crm.instead.push({ path: TOKEN, say: tooMany(30) });
  assert.equal((await browser.begin("crm")).status, "waiting");
  assert.equal(await connect(host, browser, second), 0);
  assert.equal(await connect(host, browser, crm), 0);
});

for (const [what, replaced] of [
  ["replaces it", true],
  ["may have replaced it", false],
] as const) {
  test(`a token is given again under one name while a refresh under the other is out, which ${what}`, async (t) => {
    const { crm, second } = await twoNames(t);
    const host = openOAuth(t, [crm, second]);
    const browser = host.as(author);
    assert.equal(await connect(host, browser, crm), 1);
    host.later(HOUR);
    const { runId } = await browser.begin("second");
    const back = await crm.approve(await browser.goTo(runId));

    // The provider hears of the refresh only after the code.
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    crm.instead.push({
      path: TOKEN,
      say: async (request) => {
        arrived.resolve();
        await released.promise;
        return replaced ? crm.own(request) : lostReply(crm)(request);
      },
    });
    const refresh = browser.begin("crm");
    await arrived.promise;
    assertTaken(await browser.get(back), runId);
    released.resolve();
    await refresh;

    // Where nobody knows what it was replaced with, the person approves again.
    const approvals = replaced ? 0 : 1;
    assert.equal(await connect(host, browser, crm), approvals);
    host.later(HOUR);
    assert.equal(await connect(host, browser, second), approvals);
    for (let hour = 0; hour < 2; hour += 1) {
      assert.equal(await connect(host, browser, crm), 0);
      assert.equal(await connect(host, browser, second), 0);
      host.later(HOUR);
    }
  });
}

test("a caller that is gone in a refresh under one name does not hold up the other for long", async (t) => {
  const { crm, second } = await twoNames(t);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  const absent = host.as({ ...author, subjectId: "absent", sessionId: "s" });
  assert.equal(await connect(host, absent, second), 1);
  host.later(HOUR);
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  crm.instead.push({
    path: TOKEN,
    say: async () => {
      arrived.resolve();
      await released.promise;
      return new Response(null, { status: 500 });
    },
  });
  const gone = browser.begin("crm");
  await arrived.promise;
  await givenUpOn({ ...host, as: host.githubAs });
  assert.equal(await connect(host, browser, second), 1);
  host.later(HOUR);
  // Whether it is gone is known only a while after it asked.
  assert.equal(await connect(host, browser, second), 1);
  for (let hour = 0; hour < 2; hour += 1) {
    host.later(HOUR);
    assert.equal(await connect(host, browser, second), 0);
  }
  for (let hour = 0; hour < 2; hour += 1) {
    host.later(HOUR);
    assert.equal(await connect(host, browser, second), 0);
    assert.equal(await connect(host, browser, crm), 0);
  }
  // What it says when it goes on after all is of no refresh but its own.
  released.resolve();
  await Promise.allSettled([gone]);
  assert.equal(await connect(host, absent, second), 0);
});

test("a provider that replaces a token with one there was before goes on being used", async (t) => {
  /** The tokens that came, as the provider said them. */
  const came: string[] = [];
  const { crm, second } = await twoNames(t, (was, next) => {
    came.push(was);
    return came[came.length - 2] ?? next;
  });
  const host = openOAuth(t, [crm, second]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, second), 1);
  for (let hour = 0; hour < 5; hour += 1) {
    host.later(HOUR);
    assert.equal(await connect(host, browser, crm), 0);
    assert.equal(await connect(host, browser, second), 0);
  }
  assert.equal(came.length, 10);
  assert.equal(new Set(came).size, 2);
});

test("a token that was replaced in a circle ends at the person", async (t) => {
  const came: string[] = [];
  const { crm } = await twoNames(t, (was, next) => {
    came.push(was);
    return came[came.length - 2] ?? next;
  });
  const kept = openOAuth(t, [crm]);
  let fails = false;
  // The store fails when the mark of a token that was given again is dropped.
  const store: AsyncCeremonyStore = {
    close: () => kept.store.close(),
    transaction: (work) =>
      kept.store.transaction((tx) =>
        work({
          ...tx,
          delete: async (key, revision) => {
            const { value } = (await tx.get<{ value?: unknown }>(key)) ?? {};
            if (fails && /^\d{4}-.*Z /.test(String(value?.value))) {
              fails = false;
              throw new Error("The store is not there");
            }
            return tx.delete(key, revision);
          },
        }),
      ),
  };
  const host = openOAuth(t, [crm], { store });
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  assert.equal(await connect(host, browser, crm), 0);
  host.later(HOUR);
  fails = true;
  assert.equal(await connect(host, browser, crm), 0);
  assert.equal(fails, false);
  host.later(HOUR);
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  assert.equal(await connect(host, browser, crm), 0);
});

test("an approval that waited for a refresh without an answer gives a token that is good", async (t) => {
  // The tokens end while the person of the other session is still approving.
  const { crm } = await twoNames(t, undefined, 90);
  const host = openOAuth(t, [crm]);
  const first = host.as(author);
  const other = host.as({ ...author, sessionId: "another-session" });
  const { runId } = await other.begin();
  const back = await crm.approve(await other.goTo(runId));
  assert.equal(await connect(host, first, crm), 1);
  host.later(MINUTE);

  const arrived = Promise.withResolvers<void>();
  crm.instead.push({
    path: TOKEN,
    say: async () => {
      arrived.resolve();
      await delay(300);
      return new Response(null, { status: 500 });
    },
  });
  const refresh = first.begin();
  await arrived.promise;
  assertTaken(await other.get(back), runId);
  await refresh;
  for (let times = 0; times < 2; times += 1) {
    assert.equal(await connect(host, other, crm), 0);
    host.later(MINUTE);
  }
  assert.equal(refreshes(crm), 1);
});
