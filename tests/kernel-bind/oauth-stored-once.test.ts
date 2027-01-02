/**
 * What a refresh has got is stored once: finding 4 of
 * verification/kernel-tokens/README.md.
 *
 * A refresh stores its tokens before another run may refresh. Its caller is held up
 * before each of the transactions there are from then on, until its run is over. It keeps its run all that time, and nothing goes wrong. Meanwhile the person
 * approves from another session, or the token ends and another session refreshes. The
 * access token of the first one does not take the place of the newer one then.
 *
 * Where the store failed as the refresh stored its tokens, they are still for its run to
 * store.
 *
 * The provider is the double of `oauth-host.ts`, whose access tokens are good for five
 * minutes here. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { JournalEntry } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { asked, assertTaken, TENANT } from "./host.js";
import { openOAuth, provider, type Provider } from "./oauth-host.js";

const SECOND = 1_000;
const SECONDS = 300;
/** Longer than an access token is good for, and not as long as a person has. */
const ENDED = (SECONDS + 1) * SECOND;

/** The access token that a value in a vault is, if it is one that is in its place. */
const accessIn = (kept: unknown): string | undefined => {
  const { value } = (kept ?? {}) as { readonly value?: unknown };
  return typeof value === "object" && value !== null && "expiresAt" in value
    ? String((value as { readonly token?: unknown }).token)
    : undefined;
};

/** A provider whose access tokens end soon. All it has given, in order. */
async function shortly(t: TestContext) {
  const crm: Provider = await provider(t);
  const { own } = crm;
  const given: string[] = [];
  const say: Provider["own"] = async (request) => {
    const response = await own(request);
    if (!new URL(request.url).pathname.endsWith("/token") || !response.ok) {
      return response;
    }
    const body = (await response.json()) as { readonly access_token: string };
    given.push(body.access_token);
    return Response.json({ ...body, expires_in: SECONDS });
  };
  Object.assign(crm, { own: say });
  return { crm, given };
}

/** Whether the store fails before it has made the change, or after. */
type Fails = "before" | "after";

/**
 * A store that fails once where an access token is put there, if it is told to. It says
 * when a run was over last.
 */
function watched(store: AsyncCeremonyStore) {
  const is: {
    out: false | Fails;
    failed: number;
    kept: boolean;
    over: boolean;
    /** What happens as the next run is over, before its caller goes on. */
    onceOver?: () => Promise<void>;
  } = { out: false, failed: 0, kept: false, over: false };
  return {
    is,
    store: {
      close: async () => undefined,
      transaction: async (work) => {
        let isLost = false;
        const done = await store.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              const kept = (value as { readonly value?: unknown } | null)
                ?.value;
              const isToken =
                key.kind === "kernel-vault" && accessIn(kept) !== undefined;
              is.kept ||= isToken;
              if (is.out && isToken) {
                isLost = is.out === "after";
                is.out = false;
                is.failed += 1;
                if (!isLost)
                  throw new Error("Persistence connection unavailable");
              }
              const { entries } = (value ?? {}) as {
                readonly entries?: readonly JournalEntry[];
              };
              if (key.kind === "kernel-journal") {
                is.over = entries?.at(-1)?.kind === "over";
              }
              return tx.put(key, value, revision);
            },
          }),
        );
        const { onceOver } = is;
        if (is.over && onceOver !== undefined) {
          delete is.onceOver;
          await onceOver();
        }
        if (isLost) throw new Error("The reply of the store was lost");
        return done;
      },
    } satisfies AsyncCeremonyStore,
  };
}

for (const [name, opens] of stores) {
  /**
   * Two sessions of one person. The first has a token that has ended, and the second
   * has a request that is open since before that.
   */
  const twoSessions = async (t: TestContext) => {
    const { crm, given } = await shortly(t);
    const { is, store } = watched(await opens(t));
    const callers = heldUpIn(store, (value) => accessIn(value) !== undefined);
    const host = openOAuth(t, [crm], { store: callers.store });
    const [one, two] = [host.as(), host.as({ sessionId: "another-session" })];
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
          await tx.list<{ readonly value: unknown }>(
            TENANT,
            "kernel-vault",
            1000,
          )
        ).map(({ value }) => value.value),
      );
    return {
      crm,
      given,
      is,
      host,
      callers,
      one,
      /** The access tokens that are in a place, which are one at most. */
      stored: async () =>
        (await values()).flatMap((value) => accessIn(value) ?? []),
      /** The refresh tokens there are in a place. */
      refreshTokens: async () =>
        (await values()).flatMap((value) => {
          const kept = (value as { readonly value?: unknown } | null)?.value;
          return typeof kept === "string" ? [kept] : [];
        }),
      /** The refresh is not over yet, and whoever approves waits for it. */
      trades: async () =>
        (await values()).some(
          (value) =>
            typeof value === "object" &&
            value !== null &&
            "runId" in value &&
            "id" in value,
        ),
      approves: async () => assertTaken(await two.get(back), open.runId),
      another: () => host.as({ sessionId: "a-third-session" }).begin(),
      refreshes: () => crm.grants("refresh_token").length,
    };
  };
  type There = Awaited<ReturnType<typeof twoSessions>>;

  /** The refresh stops there, once it has stored its access token and until it is over. */
  const held = ({ callers, one, is }: There, number: number) =>
    callers.begin(
      () => one.begin(),
      (since) => since === number && !is.over,
    );

  test(`${name}: an access token that a person has approved is not replaced by one from before that`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const there = await twoSessions(inner);
      const late = await held(there, number);
      if (!late.stopped) return false;
      const waits = await there.trades();
      if (!waits) {
        beside += 1;
        await there.approves();
        assert.deepEqual(await there.stored(), there.given.slice(-1));
      }
      assert.equal((await late.goesOn()).status, "success");
      if (waits) await there.approves();
      assert.equal(there.given.length, 3);
      assert.deepEqual(await there.stored(), there.given.slice(-1));
      return true;
    });
    assert.ok(beside > 3, `the person approved ${beside} times meanwhile`);
  });

  test(`${name}: an access token that has ended does not come back over the one of the next refresh`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const there = await twoSessions(inner);
      const late = await held(there, number);
      if (!late.stopped) return false;
      const waits = await there.trades();
      if (!waits) {
        beside += 1;
        there.host.later(ENDED);
        assert.equal((await there.another()).status, "success");
        assert.equal(there.refreshes(), 2);
      }
      assert.equal((await late.goesOn()).status, "success");
      assert.equal((await there.another()).status, "success");
      // One for each token that has ended, and no more.
      assert.equal(there.refreshes(), waits ? 1 : 2);
      assert.deepEqual(await there.stored(), there.given.slice(-1));
      return true;
    });
    assert.ok(beside > 3, `another session refreshed ${beside} times`);
  });

  test(`${name}: what a refresh got is there once its run has it, where nobody else comes`, (t) =>
    atEachStop(t, async (inner, number) => {
      const there = await twoSessions(inner);
      const late = await held(there, number);
      there.host.later(SECOND);
      assert.equal((await late.goesOn()).status, "success");
      assert.equal(there.refreshes(), 1);
      assert.equal(there.given.length, 2);
      assert.deepEqual(await there.stored(), there.given.slice(-1));
      return late.stopped;
    }));

  for (const fails of ["before", "after"] as const) {
    test(`${name}: nor by one that the store failed to keep, ${fails} it was there`, async (t) => {
      let beside = 0;
      await atEachStop(t, async (inner, number) => {
        const there = await twoSessions(inner);
        const { is } = there;
        is.out = fails;
        let since = 0;
        const late = await there.callers.begin(
          () => there.one.begin(),
          () => is.failed > 0 && !is.over && (since += 1) === number,
          "start",
        );
        if (!late.stopped) return false;
        const waits = await there.trades();
        if (!waits) {
          beside += 1;
          await there.approves();
          assert.deepEqual(await there.stored(), there.given.slice(-1));
        }
        assert.equal((await late.goesOn()).status, "success");
        if (waits) await there.approves();
        assert.equal(is.failed, 1);
        assert.equal(there.given.length, 3);
        assert.deepEqual(await there.stored(), there.given.slice(-1));
        return true;
      });
      assert.ok(beside > 3, `the person approved ${beside} times meanwhile`);
    });
  }

  test(`${name}: what a refresh could not store is stored by its run`, async (t) => {
    const there = await twoSessions(t);
    there.is.out = "before";
    assert.equal((await there.one.begin()).status, "success");
    assert.equal(there.is.failed, 1);
    assert.deepEqual(await there.stored(), there.given.slice(-1));
    assert.equal((await there.another()).status, "success");
    assert.equal(there.refreshes(), 1);
  });

  for (const fails of ["never", "before", "after"] as const) {
    test(`${name}: an access token is not kept out by the one before it, where the store fails ${fails}`, async (t) => {
      let over = 0;
      await atEachStop(t, async (inner, number) => {
        const there = await twoSessions(inner);
        const { is, host, given } = there;
        is.out = fails === "never" ? false : fails;
        is.kept = false;
        let since = 0;
        const late = await there.callers.begin(
          () => there.one.begin(),
          () => is.kept && !is.over && (since += 1) === number,
          "start",
        );
        if (!late.stopped) return false;
        if (await there.trades()) {
          await late.goesOn();
          return true;
        }
        host.later(ENDED);
        // It has its tokens, and has stored neither yet.
        const other = await there.callers.begin(
          () => there.another(),
          () => given.length === 3,
          "start",
        );
        assert.ok(other.stopped);
        let kept: readonly string[] = [];
        let isOver = false;
        is.onceOver = async () => {
          isOver = true;
          over += 1;
          await other.goesOn();
          kept = await there.stored();
        };
        await late.goesOn();
        delete is.onceOver;
        assert.equal((await other.goesOn()).status, "success");
        if (isOver) assert.deepEqual(kept, [given[2]]);
        assert.deepEqual(await there.stored(), [given[2]]);
        assert.equal((await there.another()).status, "success");
        assert.equal(there.refreshes(), 2);
        return true;
      });
      assert.ok(over > 3, `the first one was over ${over} times meanwhile`);
    });
  }

  test(`${name}: a refresh token that was withdrawn does not come back`, async (t) => {
    let beside = 0;
    await atEachStop(t, async (inner, number) => {
      const there = await twoSessions(inner);
      const late = await held(there, number);
      if (!late.stopped) return false;
      const waits = await there.trades();
      if (!waits) {
        beside += 1;
        there.host.later(ENDED);
        there.crm.instead.push({
          path: /\/token$/,
          say: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
        });
        asked(await there.another(), "authorize");
        assert.deepEqual(await there.refreshTokens(), []);
      }
      let between: readonly string[] = [];
      there.is.onceOver = async () => {
        between = await there.refreshTokens();
      };
      await late.goesOn();
      if (!waits) {
        assert.deepEqual(between, []);
        assert.deepEqual(await there.refreshTokens(), []);
      }
      return true;
    });
    assert.ok(beside > 3, `the provider withdrew it ${beside} times`);
  });
}
