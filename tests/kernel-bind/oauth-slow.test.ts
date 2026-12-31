/**
 * A caller that is slow and has its run still sends no refresh token whose mark is
 * gone: guarantee 1 of verification/kernel-tokens/README.md, by the look at the mark.
 *
 * It has written down that it sends the token, and takes longer than a lease to come to
 * the request. Its process lives, and renews its lease all the time. Meanwhile the
 * person approves under another name of the provider, and is given the refresh token
 * they had. A mark that is older than a lease counts for one of a caller that is gone,
 * so that approval drops it, and the token is for whoever refreshes next.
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
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { MINUTE } from "./host.js";
import { connect, openOAuth, provider, Provider } from "./oauth-host.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;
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

for (const [name, opens] of stores) {
  test(`${name}: a slow caller that has its run still does not send a refresh token that was given again`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm, second } = await twoNames(inner);
      const { store, beat } = beating(await opens(inner));
      const callers = heldUpIn(store, isMark);
      const host = openOAuth(inner, [crm, second], { store: callers.store });
      // Both clocks of the process go on while it waits.
      let ahead = 0;
      const elapsed = performance.now.bind(performance);
      inner.mock.method(performance, "now", () => elapsed() + ahead);
      const later = (ms: number): void => {
        ahead += ms;
        host.later(ms);
      };

      const browser = host.as(author);
      assert.equal(await connect(host, browser, crm), 1);
      later(HOUR);
      const late = await callers.begin(
        () => browser.begin("crm"),
        (since) => since === number && sentTo(crm).length === 0,
      );
      if (!late.stopped) return false;
      for (let beats = 0; beats < 4; beats += 1) {
        later(LEASE_MS / 3);
        assert.equal(await beat(), 1, "the caller has its run");
      }
      const other = host.as({ ...author, sessionId: "another-session" });
      assert.equal(await connect(host, other, second), 1);
      assert.equal(await beat(), 1, "the caller has its run");
      await Promise.allSettled([late.goesOn()]);
      later(HOUR);
      const approvals = await connect(host, other, second);
      const sent = sentTo(crm);
      assert.deepEqual(
        { approvals, twice: sent.length - new Set(sent).size },
        { approvals: 0, twice: 0 },
      );
      return true;
    }));
}
