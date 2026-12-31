/**
 * A caller that is slow and has its run still sends no refresh token whose mark is gone
 * or has lapsed: findings 1 and 7 of verification/kernel-tokens/README.md, by the look
 * at the mark.
 *
 * It has written down that it sends the token, and takes longer than a lease to come to
 * the request, in one of its store transactions or in all of them together. Its process
 * lives, and renews its lease all the time. Meanwhile the person approves under another
 * name of the provider, and is given the refresh token they had. A mark that is older
 * than a lease counts for one of a caller that is gone, so that approval drops it, and
 * the token is for whoever refreshes next. By the clock of another process that may be
 * so sooner than by the one of the caller.
 *
 * A caller whose lease is over soon after it has written that down sends nothing either,
 * though its mark is there and has not lapsed: that is the look at the lease.
 *
 * One that comes to its request in time, but with less of that lease left than the
 * request may take, sends nothing: the provider may read it after that approval.
 *
 * The provider is the double of `oauth-host.ts` with its refresh tokens changed. None
 * of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type Fence,
} from "../../src/server/persistence/index.js";
import { CALL_MS } from "../../src/server/kernel/calls.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import { connect, held, openOAuth, provider, Provider } from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;
const SECOND = 1_000;
/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** The mark of a value that is good for once: when, by which call, and where. */
const isMark = (value: unknown): boolean =>
  typeof value === "string" && /^\S+Z [0-9a-f-]{36} \S+$/.test(value);

/**
 * One provider under two names. It replaces a refresh token whenever it is used, and
 * answers an approval with the one there is.
 */
async function twoNames(t: TestContext) {
  const { server, policy } = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    // The host reads its client from the store between the mark and the request.
    { registration: { allowed: ["dynamic"] } },
  );
  const crm = new Provider("crm", server, policy);
  const { own } = crm;
  let current: string | undefined;
  const say: Provider["own"] = async (request) => {
    if (!TOKEN.test(new URL(request.url).pathname)) return own(request);
    const form = new URLSearchParams(await request.clone().text());
    const response = await own(request);
    if (!response.ok) return response;
    const body = (await response.json()) as { readonly refresh_token: string };
    if (form.has("refresh_token")) current = body.refresh_token;
    current ??= body.refresh_token;
    return Response.json({ ...body, refresh_token: current });
  };
  Object.assign(crm, { own: say });
  return { crm, second: new Provider("second", server, policy) };
}

/** The same store, whose leases of runs can be renewed by hand, as their timers do. */
function beating(store: AsyncCeremonyStore) {
  const fences = new Set<Fence>();
  return {
    store: {
      close: async () => undefined,
      transaction: (work) =>
        store.transaction((tx) =>
          work({
            ...tx,
            claim: async (key, worker, durationMs) => {
              const fence = await tx.claim(key, worker, durationMs);
              if (key.kind === "kernel-journal") fences.add(fence);
              return fence;
            },
          }),
        ),
    } satisfies AsyncCeremonyStore,
    /** Renews each lease that is not over. How many those are. */
    beat: async (): Promise<number> => {
      for (const fence of fences) {
        try {
          await store.transaction((tx) => tx.heartbeat(fence, LEASE_MS));
        } catch (error) {
          if (!(error instanceof PersistenceConflict)) throw error;
          fences.delete(fence);
        }
      }
      return fences.size;
    },
  };
}

/** The refresh tokens the provider was sent, in order. */
const sentTo = (crm: Provider): readonly (string | undefined)[] =>
  crm.grants("refresh_token").map((one) => one.parameters["refresh_token"]);

interface Slow {
  /** How long the first transaction after the mark takes. */
  readonly first: number;
  /** How long the one takes that the caller is stopped at. */
  readonly here: number;
  /** By how much the clock of whoever approves is ahead of that of the caller. */
  readonly ahead: number;
}
/** What is long: each takes the mark past its lease for whoever approves. */
const slows: readonly (readonly [string, Slow])[] = [
  [
    "that takes longer than a lease for one transaction",
    { first: 0, here: (LEASE_MS * 4) / 3, ahead: 0 },
  ],
  [
    "that takes less than a lease for each transaction, and more for all",
    { first: (LEASE_MS * 2) / 3, here: (LEASE_MS * 5) / 12, ahead: 0 },
  ],
  [
    "whose clock is behind that of whoever approves",
    { first: 0, here: LEASE_MS / 12, ahead: LEASE_MS },
  ],
];

for (const [name, opens] of stores) {
  /** A caller that stops there, while the person is about to approve elsewhere. */
  const besideSlow = async (
    t: TestContext,
    number: number,
    { first, here, ahead }: Slow,
  ) => {
    const { crm, second } = await twoNames(t);
    const { store, beat } = beating(await opens(t));
    const callers = heldUpIn(store, isMark);
    const host = openOAuth(t, [crm, second], { store: callers.store });
    // Both clocks of the process go on while it waits.
    let gone = 0;
    const elapsed = performance.now.bind(performance);
    t.mock.method(performance, "now", () => elapsed() + gone);
    const later = (ms: number): void => {
      gone += ms;
      host.later(ms);
    };

    const browser = host.as(author);
    assert.equal(await connect(host, browser, crm), 1);
    later(HOUR);
    const late = await callers.begin(
      () => browser.begin("crm"),
      (since) => {
        if (since === 1) later(first);
        return since === number && sentTo(crm).length === 0;
      },
    );
    /** Lets the time go by, while the caller has its run. */
    const lives = async (ms: number): Promise<void> => {
      for (let beats = 0; beats < 4; beats += 1) {
        assert.equal(await beat(), 1, "the caller has its run");
        later(ms / 4);
      }
      assert.equal(await beat(), 1, "the caller has its run");
    };
    const other = host.as({ ...author, sessionId: "another-session" });
    return {
      crm,
      late,
      lives,
      waits: () => lives(here),
      /** The person approves, by a clock of their own. */
      approves: async () => {
        await lives(ahead);
        assert.equal(await connect(host, other, second), 1);
        later(-ahead);
        assert.equal(await beat(), 1, "the caller has its run");
      },
      /** How often they approve again to refresh, and what was sent twice by then. */
      refreshes: async () => {
        later(HOUR);
        const approvals = await connect(host, other, second);
        const sent = sentTo(crm);
        return { approvals, twice: sent.length - new Set(sent).size };
      },
    };
  };

  for (const [which, slow] of slows) {
    test(`${name}: a caller ${which} does not send a refresh token that was given again`, (t) =>
      atEachStop(t, async (inner, number) => {
        const { late, waits, approves, refreshes } = await besideSlow(
          inner,
          number,
          slow,
        );
        if (!late.stopped) return false;
        await waits();
        await approves();
        await Promise.allSettled([late.goesOn()]);
        assert.deepEqual(await refreshes(), { approvals: 0, twice: 0 });
        return true;
      }));
  }

  test(`${name}: a slow caller does not send a refresh token whose mark has lapsed and is there yet`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm, late, waits } = await besideSlow(inner, number, {
        first: (LEASE_MS * 2) / 3,
        here: (LEASE_MS * 5) / 12,
        ahead: 0,
      });
      if (!late.stopped) return false;
      await waits();
      await Promise.allSettled([late.goesOn()]);
      assert.deepEqual(sentTo(crm), []);
      return true;
    }));

  for (const [ms, sends] of [
    [LEASE_MS - CALL_MS - 5 * SECOND, true],
    [LEASE_MS - CALL_MS + SECOND, false],
    [LEASE_MS - SECOND, false],
  ] as const) {
    test(`${name}: a caller that comes to its request after ${ms / SECOND} s ${sends ? "sends it" : "does not, as the provider may read it after the mark has lapsed"}`, (t) =>
      atEachStop(t, async (inner, number) => {
        const { crm, late, lives, waits, approves, refreshes } =
          await besideSlow(inner, number, { first: 0, here: ms, ahead: 0 });
        if (!late.stopped) return false;
        await waits();
        const arrived = Promise.withResolvers<true>();
        const released = Promise.withResolvers<void>();
        crm.instead.push({
          path: TOKEN,
          say: async (request) => {
            arrived.resolve(true);
            await released.promise;
            return crm.own(request);
          },
        });
        const ended = Promise.allSettled([late.goesOn()]);
        const isSent = await Promise.race([
          arrived.promise,
          ended.then(() => false),
        ]);
        if (isSent) {
          // It is on its way for nearly as long as it may be.
          await lives(CALL_MS - SECOND);
          if (!sends) await approves();
          released.resolve();
          await ended;
        } else crm.instead.length = 0;
        const { twice } = await refreshes();
        assert.deepEqual({ isSent, twice }, { isSent: sends, twice: 0 });
        return true;
      }));
  }

  test(`${name}: a caller that has lost its run does not send a refresh token whose mark has not lapsed`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm } = await twoNames(inner);
      const store = await opens(inner);
      let isRenewed = false;
      const watched: AsyncCeremonyStore = {
        close: async () => undefined,
        transaction: (work) =>
          store.transaction((tx) =>
            work({
              ...tx,
              heartbeat: async (fence, ms) => {
                await tx.heartbeat(fence, ms);
                isRenewed = true;
              },
            }),
          ),
      };
      const callers = heldUpIn(watched, isMark);
      const host = openOAuth(inner, [crm], { store: callers.store });
      const browser = host.as(author);
      assert.equal(await connect(host, browser, crm), 1);
      host.later(HOUR);
      const late = await callers.begin(
        () => browser.begin(),
        (since) => {
          if (since === 1) isRenewed = false;
          return since === number && sentTo(crm).length === 0;
        },
      );
      if (!late.stopped) return false;
      // Its lease began before the mark was made, and ends a while after that. Where
      // the caller has renewed it since, it ends a whole lease after that.
      host.later(isRenewed ? LEASE_MS + 1 : LEASE_MS / 3);
      await givenUpOn({ ...host, as: host.githubAs });
      const other = host.as({ ...author, sessionId: "another-session" });
      const state = await other.begin();
      asked(state, "authorize");
      const back = await crm.approve(await other.goTo(state.runId));
      const out = held(crm);
      crm.instead.push({ path: TOKEN, say: out.say });
      const approval = other.get(back);
      await out.waiting;
      // The token is given again, and that answer is on its way.
      await Promise.allSettled([late.goesOn()]);
      assert.deepEqual(sentTo(crm), []);
      out.release();
      assertTaken(await approval, state.runId);
      host.later(HOUR);
      assert.equal(await connect(host, other, crm), 0);
      assert.equal(sentTo(crm).length, 1);
      return true;
    }));

  test(`${name}: a caller that takes less than a lease for all of it sends the token`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm, late, waits, refreshes } = await besideSlow(inner, number, {
        first: LEASE_MS / 3,
        here: LEASE_MS / 3,
        ahead: 0,
      });
      if (!late.stopped) return false;
      await waits();
      await late.goesOn();
      assert.equal(sentTo(crm).length, 1);
      assert.deepEqual(await refreshes(), { approvals: 1, twice: 0 });
      return true;
    }));
}
