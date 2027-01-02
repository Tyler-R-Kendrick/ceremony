/**
 * A token that a refresh has found there is not stored again: finding 4 of
 * verification/kernel-tokens/README.md, for a caller that comes to a refresh as another
 * one has made it.
 *
 * Three sessions of one person. The access token has ended, and the first session is
 * about to refresh. Before it looks, the third one refreshes. So the first one finds a
 * good token and asks the provider for none. The person approves in the second session,
 * before each of the transactions the first one has left. The access token of that
 * approval is the one that stays, and so is its refresh token.
 *
 * Where the provider withdraws the refresh token at those moments, it stays away. And
 * where the first one does refresh, the token it gets replaces the one it has sent, not
 * the one that was there as its run began.
 *
 * The provider is the double of `oauth-host.ts`, whose access tokens are good for five
 * minutes here. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { betweenIn, isObject, tokenIn } from "./between.js";
import { atEachStop, stores } from "./held-up.js";
import { asked, assertTaken, TENANT } from "./host.js";
import { openOAuth, provider, type Provider } from "./oauth-host.js";

const SECONDS = 300;
/** Longer than an access token is good for, and not as long as a person has. */
const ENDED = (SECONDS + 1) * 1_000;

/** A provider whose access tokens end soon. The tokens it has given last. */
async function shortly(t: TestContext) {
  const crm: Provider = await provider(t);
  const { own } = crm;
  const given = { count: 0, access: "", refresh: "" };
  const say: Provider["own"] = async (request) => {
    const response = await own(request);
    if (!new URL(request.url).pathname.endsWith("/token") || !response.ok) {
      return response;
    }
    const body = (await response.json()) as {
      readonly access_token: string;
      readonly refresh_token: string;
    };
    given.count += 1;
    given.access = body.access_token;
    given.refresh = body.refresh_token;
    return Response.json({ ...body, expires_in: SECONDS });
  };
  Object.assign(crm, { own: say });
  return { crm, given };
}

/**
 * Three sessions of one person, who has approved in the first. Its access token has
 * ended.
 */
async function sessions(t: TestContext, store: AsyncCeremonyStore) {
  const { crm, given } = await shortly(t);
  const callers = betweenIn(store, "refresh");
  const host = openOAuth(t, [crm], { store: callers.store });
  const as = (sessionId: string) => host.as({ sessionId });
  const [one, two, three] = [as("one"), as("two"), as("three")];
  // The request of the second session is open from before anybody has approved.
  const open = await two.begin();
  asked(open, "authorize");
  const back = await crm.approve(await two.goTo(open.runId));
  const begun = await one.begin();
  asked(begun, "authorize");
  await one.get(await crm.approve(await one.goTo(begun.runId)));
  assert.equal((await one.begin()).status, "success");
  host.later(ENDED);
  const values = () =>
    host.store.transaction(async (tx) =>
      (
        await tx.list<{ readonly value: unknown }>(TENANT, "kernel-vault", 1000)
      ).map(({ value }) => value.value),
    );
  return {
    crm,
    given,
    callers,
    host,
    one,
    three,
    approves: async () => assertTaken(await two.get(back), open.runId),
    /** A caller is at the tokens, and whoever comes waits for it. */
    trades: async () =>
      (await values()).some(
        (value) => isObject(value) && "runId" in value && "id" in value,
      ),
    /** The tokens of the place. */
    kept: async () =>
      (await values()).flatMap((value) => tokenIn(value) ?? []).sort(),
  };
}

for (const [name, opens] of stores) {
  test(`${name}: the tokens that a refresh has found there do not replace approved ones`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const there = await sessions(inner, await opens(inner));
      const { crm, given, callers, one, three, approves } = there;
      let came = false;
      let waits = false;
      const state = await callers.during(() => one.begin(), {
        1: async () => {
          assert.equal((await three.begin()).status, "success");
        },
        [number + 1]: async () => {
          came = true;
          // Whoever approves waits for a caller that is at the tokens.
          waits = await there.trades();
          if (waits) return;
          beside += 1;
          await approves();
        },
      });
      assert.equal(state.status, "success");
      if (!came || waits) await approves();
      assert.equal(crm.grants("refresh_token").length, 1);
      assert.equal(given.count, 3);
      assert.deepEqual(
        await there.kept(),
        [given.access, given.refresh].sort(),
      );
      return came;
    });
    assert.ok(beside > 3, `the person approved ${beside} times meanwhile`);
  });

  test(`${name}: a refresh token that was withdrawn does not come back by one that found it there`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const there = await sessions(inner, await opens(inner));
      const { crm, callers, host, one, three } = there;
      let came = false;
      let isGone = false;
      const looks = async () => {
        if (isGone) assert.deepEqual(await there.kept(), []);
      };
      await callers.during(() => one.begin(), {
        ...Object.fromEntries(
          Array.from({ length: 100 }, (_, later) => [later, looks]),
        ),
        1: async () => {
          assert.equal((await three.begin()).status, "success");
        },
        [number + 1]: async () => {
          came = true;
          if (await there.trades()) return;
          beside += 1;
          host.later(ENDED);
          crm.instead.push({
            path: /\/token$/,
            say: () =>
              Response.json({ error: "invalid_grant" }, { status: 400 }),
          });
          asked(await three.begin(), "authorize");
          isGone = true;
          await looks();
        },
      });
      await looks();
      return came;
    });
    assert.ok(beside > 3, `the provider withdrew it ${beside} times`);
  });

  test(`${name}: what the store failed to keep of a refresh replaces the token that was sent for it`, async (t) => {
    const store = { fails: false, failed: 0 };
    const inner = await opens(t);
    const there = await sessions(t, {
      close: async () => undefined,
      transaction: (work) =>
        inner.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              if (
                key.kind === "kernel-vault" &&
                store.fails &&
                tokenIn(isObject(value) && "value" in value && value.value) !==
                  undefined
              ) {
                store.fails = false;
                store.failed += 1;
                throw new Error("Persistence connection unavailable");
              }
              return tx.put(key, value, revision);
            },
          }),
        ),
    });
    const { crm, given, callers, host, one, three } = there;
    // The run has read the version of the token before the one it sends.
    const state = await callers.during(() => one.begin(), {
      1: async () => {
        assert.equal((await three.begin()).status, "success");
        host.later(ENDED);
        store.fails = true;
      },
    });
    assert.equal(state.status, "success");
    assert.equal(store.failed, 1);
    assert.equal(crm.grants("refresh_token").length, 2);
    assert.deepEqual(await there.kept(), [given.access, given.refresh].sort());
  });
}
