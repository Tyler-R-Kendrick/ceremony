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
 * The provider is the double of `oauth-host.ts`, whose access tokens are good for five
 * minutes here. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test, { type TestContext } from "node:test";
import type { JournalEntry } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { atEachStop, stores } from "./held-up.js";
import { asked, assertTaken, TENANT } from "./host.js";
import { openOAuth, provider, type Provider } from "./oauth-host.js";

const SECONDS = 300;
/** Longer than an access token is good for, and not as long as a person has. */
const ENDED = (SECONDS + 1) * 1_000;

/** What others do right before a transaction of the caller. */
type Between = () => Promise<void>;

/**
 * The same store, for a caller others come between. Its transactions are counted from
 * the moment its run has begun a refresh.
 */
function betweenIn(store: AsyncCeremonyStore) {
  const current = new AsyncLocalStorage<{
    since?: number;
    before(since: number): Promise<void>;
  }>();
  return {
    store: {
      close: async () => undefined,
      transaction: async (work) => {
        const caller = current.getStore();
        if (caller?.since !== undefined) {
          const since = (caller.since += 1);
          await current.exit(() => caller.before(since));
        }
        let begins = false;
        const answer = await store.transaction((tx) => {
          begins = false;
          return work({
            ...tx,
            now: async () => Date.now(),
            put: async (key, value, revision) => {
              const { entries } = (value ?? {}) as {
                readonly entries?: readonly JournalEntry[];
              };
              const last = entries?.at(-1);
              begins ||=
                key.kind === "kernel-journal" &&
                last?.kind === "begin" &&
                "operator" in last.work &&
                last.work.operator === "refresh";
              return tx.put(key, value, revision);
            },
          });
        });
        if (caller !== undefined && begins) caller.since ??= 0;
        return answer;
      },
    } satisfies AsyncCeremonyStore,
    /** Makes a request, with `then[n]` right before the nth transaction. */
    during: <T>(
      request: () => Promise<T>,
      then: Readonly<Record<number, Between>>,
    ): Promise<T> =>
      current.run({ before: async (since) => then[since]?.() }, request),
  };
}

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** The token that a value in a vault is, if it is one that is in its place. */
const tokenIn = (kept: unknown): string | undefined => {
  const value = isObject(kept) && "value" in kept ? kept.value : undefined;
  if (typeof value === "string") return value;
  return isObject(value) && "expiresAt" in value && "token" in value
    ? String(value.token)
    : undefined;
};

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

for (const [name, opens] of stores) {
  test(`${name}: the tokens that a refresh has found there do not replace approved ones`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const { crm, given } = await shortly(inner);
      const callers = betweenIn(await opens(inner));
      const host = openOAuth(inner, [crm], { store: callers.store });
      const as = (sessionId: string) => host.as({ sessionId });
      const [one, two, three] = [as("one"), as("two"), as("three")];
      const values = () =>
        host.store.transaction(async (tx) =>
          (
            await tx.list<{ readonly value: unknown }>(
              TENANT,
              "kernel-vault",
              1000,
            )
          ).map(({ value }) => value.value),
        );
      // The request of the second session is open from before anybody has approved.
      const open = await two.begin();
      asked(open, "authorize");
      const back = await crm.approve(await two.goTo(open.runId));
      const begun = await one.begin();
      asked(begun, "authorize");
      await one.get(await crm.approve(await one.goTo(begun.runId)));
      assert.equal((await one.begin()).status, "success");
      host.later(ENDED);

      const approves = async () => assertTaken(await two.get(back), open.runId);
      let came = false;
      let waits = false;
      const state = await callers.during(() => one.begin(), {
        1: async () => {
          assert.equal((await three.begin()).status, "success");
        },
        [number + 1]: async () => {
          came = true;
          // Whoever approves waits for a caller that is at the tokens.
          waits = (await values()).some(
            (value) => isObject(value) && "runId" in value && "id" in value,
          );
          if (waits) return;
          beside += 1;
          await approves();
        },
      });
      assert.equal(state.status, "success");
      if (!came || waits) await approves();
      assert.equal(crm.grants("refresh_token").length, 1);
      assert.equal(given.count, 3);
      const kept = (await values()).flatMap((value) => tokenIn(value) ?? []);
      assert.deepEqual(kept.sort(), [given.access, given.refresh].sort());
      return came;
    });
    assert.ok(beside > 3, `the person approved ${beside} times meanwhile`);
  });
}
