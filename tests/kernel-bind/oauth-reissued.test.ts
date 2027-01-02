/**
 * A provider that keeps one refresh token for a person and a client, and answers
 * a new approval with the one there is (RFC 6749, section 5.1, says nothing
 * against it). What was sent before and may not have been taken is good again then.
 *
 * The provider is the double of `oauth-host.ts` with its refresh tokens changed.
 * None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import {
  connect,
  held,
  lostReply,
  openOAuth,
  provider,
  Provider,
  type OAuthBrowser,
  type OAuthHost,
} from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;

interface OneToken {
  readonly crm: Provider;
  /** Refresh tokens that were sent after the provider had replaced them. */
  readonly replaced: string[];
}

/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** `rotates` says whether a refresh replaces the token there is. */
async function oneToken(
  t: TestContext,
  rotates: boolean,
  expiresIn = 3600,
): Promise<OneToken> {
  const { server, policy } = await provider(
    t,
    "crm",
    {
      dynamicRegistration: true,
      redirectUris: [],
      misbehave: { noRefreshRotation: !rotates },
    },
    // The host reads its client from the store in each step.
    { registration: { allowed: ["dynamic"] } },
  );
  const crm = new Provider("crm", server, policy);
  const { own } = crm;
  const replaced: string[] = [];
  let current: string | undefined;
  const say: Provider["own"] = async (request) => {
    if (!TOKEN.test(new URL(request.url).pathname)) return own(request);
    const form = new URLSearchParams(await request.clone().text());
    const sent = form.get("refresh_token");
    if (sent !== null && sent !== current) replaced.push(sent);
    const response = await own(request);
    if (!response.ok) return response;
    const body = (await response.json()) as { readonly refresh_token: string };
    current =
      sent === null ? (current ?? body.refresh_token) : body.refresh_token;
    return Response.json({
      ...body,
      refresh_token: current,
      expires_in: expiresIn,
    });
  };
  Object.assign(crm, { own: say });
  t.after(() => assert.deepEqual(replaced, [], "sent after it was replaced"));
  return { crm, replaced };
}

/** How often the person approves in each of the hours that follow. */
async function hours(
  host: OAuthHost,
  browser: OAuthBrowser,
  crm: Provider,
  count: number,
): Promise<number[]> {
  const approvals: number[] = [];
  for (let hour = 0; hour < count; hour += 1) {
    host.later(HOUR);
    approvals.push(await connect(host, browser, crm));
  }
  return approvals;
}

const lost = {
  "a reply that is lost": lostReply,
  "a 500 after the refresh": (crm: Provider) => async (request: Request) => {
    await (await crm.own(request)).body?.cancel();
    return new Response(null, { status: 500 });
  },
  "a 500 instead of the refresh": () => () =>
    new Response(null, { status: 500 }),
};

for (const rotates of [false, true]) {
  for (const [what, say] of Object.entries(lost)) {
    test(`after ${what} the person approves once more, and then refreshes go on (${rotates ? "each replaces the token" : "the token stays"})`, async (t) => {
      const { crm } = await oneToken(t, rotates);
      const host = openOAuth(t, [crm]);
      const browser = host.as(author);
      assert.equal(await connect(host, browser, crm), 1);
      assert.deepEqual(await hours(host, browser, crm, 1), [0]);
      for (let again = 0; again < 2; again += 1) {
        crm.instead.push({ path: TOKEN, say: say(crm) });
        assert.deepEqual(await hours(host, browser, crm, 4), [1, 0, 0, 0]);
      }
    });
  }
}

/** A store that stops one caller once, before the first transaction `at` says. */
function stopped(store: AsyncCeremonyStore, at: (count: number) => boolean) {
  const caller = new AsyncLocalStorage<true>();
  const arrived = Promise.withResolvers<boolean>();
  const released = Promise.withResolvers<void>();
  let count = 0;
  let over = false;
  return {
    store: {
      close: () => store.close(),
      transaction: async (work) => {
        if (caller.getStore() && at(++count) && !over) {
          over = true;
          arrived.resolve(true);
          await released.promise;
        }
        return store.transaction(work);
      },
    } satisfies AsyncCeremonyStore,
    /** Whether the caller is stopped, or is over without. */
    begin: async (work: () => Promise<unknown>) => {
      const ended = caller.run(true, () => Promise.allSettled([work()]));
      void ended.then(() => arrived.resolve(false));
      return { stopped: await arrived.promise, ended };
    },
    release: () => released.resolve(),
    count: () => count,
  };
}

/** A host whose first caller is stopped, with both of its clocks. */
function late(t: TestContext, crm: Provider, at: (count: number) => boolean) {
  const kept = openOAuth(t, [crm]);
  const stop = stopped(kept.store, at);
  const own = openOAuth(t, [crm], { store: stop.store });
  const host: OAuthHost = {
    ...own,
    later: (ms) => {
      kept.later(ms);
      own.later(ms);
    },
  };
  return {
    host,
    stop,
    giveUp: () => givenUpOn({ ...host, as: host.githubAs }),
  };
}

test("a caller given up on in a refresh spends no token that an approval has given again", async (t) => {
  const refreshes = async (inner: TestContext, number: number) => {
    const { crm } = await oneToken(inner, true);
    const { host, stop, giveUp } = late(
      inner,
      crm,
      (count) => count === number,
    );
    const first = host.as(author);
    const other = host.as({ ...author, sessionId: "another-session" });
    assert.equal(await connect(host, first, crm), 1);
    host.later(HOUR);
    const caller = await stop.begin(() => first.begin());
    if (caller.stopped) {
      await giveUp();
      await connect(host, other, crm);
      stop.release();
    }
    await caller.ended;
    assert.deepEqual((await hours(host, other, crm, 3)).slice(1), [0, 0]);
    return { ...caller, count: stop.count() };
  };
  const whole = await refreshes(t, 0);
  assert.equal(whole.stopped, false);
  assert.ok(whole.count > 20, String(whole.count));
  for (let number = 1; number <= whole.count; number += 1) {
    await t.test(`before transaction ${number}`, async (inner) => {
      assert.equal((await refreshes(inner, number)).stopped, true);
    });
  }
});

for (const what of ["a refresh that was put off", "an approval"] as const) {
  test(`a caller given up on after the answer to ${what} leaves the mark of a later refresh`, async (t) => {
    const { crm } = await oneToken(t, true);
    let answered = false;
    const { host, stop, giveUp } = late(t, crm, () => answered);
    const [first, second, third] = ["first", "second", "third"].map(
      (sessionId) => host.as({ ...author, sessionId }),
    ) as [OAuthBrowser, OAuthBrowser, OAuthBrowser];
    const refreshes = what !== "an approval";
    const { runId } = await first.begin();
    const back = await crm.approve(await first.goTo(runId));
    if (refreshes) {
      await first.get(back);
      host.later(HOUR);
    }
    crm.instead.push({
      path: TOKEN,
      say: async (request) => {
        const response = refreshes
          ? new Response(null, { status: 503 })
          : await crm.own(request);
        answered = true;
        return response;
      },
    });
    const caller = await stop.begin(() =>
      refreshes ? first.begin() : first.get(back),
    );
    assert.equal(caller.stopped, true);

    // Another caller is given the same token, and its refresh stays out.
    await giveUp();
    assert.equal(await connect(host, second, crm), 1);
    host.later(HOUR);
    const out = held(crm);
    crm.instead.push({ path: TOKEN, say: out.say });
    const refresh = second.begin();
    await out.waiting;

    stop.release();
    await caller.ended;
    await giveUp();
    // That sends no token the provider has replaced.
    assert.equal(await connect(host, third, crm), 1);
    out.release();
    await Promise.allSettled([refresh]);
  });
}

test("a token that is given again while a refresh with it is out is not sent again", async (t) => {
  // The tokens end while the person of the second session is still approving.
  const { crm, replaced } = await oneToken(t, true, 90);
  const host = openOAuth(t, [crm]);
  const [first, second] = [
    host.as(author),
    host.as({ ...author, sessionId: "another-session" }),
  ];
  const { runId } = await second.begin();
  const back = await crm.approve(await second.goTo(runId));
  assert.equal(await connect(host, first, crm), 1);
  host.later(MINUTE);

  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  crm.instead.push({
    path: TOKEN,
    say: async (request) => {
      arrived.resolve();
      await released.promise;
      return crm.own(request);
    },
  });
  const refresh = first.begin();
  await arrived.promise;
  assertTaken(await second.get(back), runId);
  assert.equal(crm.grants("authorization_code").length, 2);
  released.resolve();
  assert.equal((await refresh).status, "success");

  assert.ok((await hours(host, second, crm, 1))[0]! <= 1);
  assert.deepEqual(await hours(host, second, crm, 2), [0, 0]);
  assert.deepEqual(replaced, []);
});

test("a return is not taken once the name stands for another issuer", async (t) => {
  const quiet = { misbehave: { omitIssParameterSupport: true } };
  const before = await provider(t, "crm", {
    misbehave: { ...quiet.misbehave, omitCallbackIssuer: true },
  });
  const first = openOAuth(t, [before]);
  const browser = first.as();
  const { runId } = await browser.begin();
  const back = await before.approve(await browser.goTo(runId));
  assert.ok(!new URL(back).searchParams.has("iss"));

  // The operator has forgotten to change the version.
  const after = await provider(t, "crm", quiet);
  const host = openOAuth(t, [after], { store: first.store });
  const same = host.as(author);
  assert.equal((await same.get(back)).status, 403);
  assert.deepEqual(after.server.tokenRequests, []);
  asked(await same.state(runId), "authorize");
  assert.equal(await connect(host, same, after), 1);
});
