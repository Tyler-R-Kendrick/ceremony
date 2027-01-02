/**
 * What the two flows without a person have got is stored once: finding 4 of
 * verification/kernel-tokens/README.md, where nobody refreshes.
 *
 * A run stores its token before another one may ask. Its caller is held up before
 * each of the transactions there are from then on, until its run is over. Meanwhile
 * the token ends and another session gets the next. The one from before does not take
 * its place. That is so too where the store fails as the first token is stored.
 *
 * The provider is the double of `machine-host.ts`, whose tokens are good for five
 * minutes here. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { TENANT } from "./host.js";
import {
  asks,
  flows,
  machineProvider,
  openMachine,
  TOKEN,
  type Flow,
} from "./machine-host.js";

const SECONDS = 300;
/** Longer than a token is good for. */
const ENDED = (SECONDS + 1) * 1_000;

/** The access token that a value in a vault is, if it is one that is in its place. */
const accessIn = (kept: unknown): string | undefined => {
  const { value } = (kept ?? {}) as { readonly value?: unknown };
  return typeof value === "object" && value !== null && "expiresAt" in value
    ? String((value as { readonly token?: unknown }).token)
    : undefined;
};

/** When the store fails once as a token is put there: before or after the change. */
type Fails = "never" | "before" | "after";

function failing(store: AsyncCeremonyStore, fails: Fails) {
  const is = { kept: false, over: false };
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
              const put = (value as { readonly value?: unknown } | null)?.value;
              if (key.kind === "kernel-journal") {
                const { entries } = value as {
                  readonly entries?: readonly { readonly kind: string }[];
                };
                is.over = entries?.at(-1)?.kind === "over";
              }
              if (
                !is.kept &&
                key.kind === "kernel-vault" &&
                accessIn(put) !== undefined
              ) {
                is.kept = true;
                isLost = fails === "after";
                if (fails === "before") {
                  throw new Error("Persistence connection unavailable");
                }
              }
              return tx.put(key, value, revision);
            },
          }),
        );
        if (isLost) throw new Error("The reply of the store was lost");
        return done;
      },
    } satisfies AsyncCeremonyStore,
  };
}

async function opened(
  t: TestContext,
  flow: Flow,
  store: AsyncCeremonyStore,
  fails: Fails,
) {
  const api = await machineProvider(t, flow);
  const given: string[] = [];
  const { own } = api;
  Object.assign(api, {
    own: async (request: Request) => {
      const response = await own(request);
      if (!TOKEN.test(new URL(request.url).pathname) || !response.ok) {
        return response;
      }
      const body = (await response.json()) as { readonly access_token: string };
      given.push(body.access_token);
      return Response.json({ ...body, expires_in: SECONDS });
    },
  });
  const seen = failing(store, fails);
  const callers = heldUpIn(seen.store, () => false);
  const host = openMachine(t, flow, api, { store: callers.store });
  return {
    api,
    given,
    host,
    callers,
    is: seen.is,
    begins: (sessionId: string) => host.as({ sessionId }).begin(),
    /** The access tokens that are in a place, which are one at most. */
    stored: () =>
      host.store.transaction(async (tx) =>
        (
          await tx.list<{ readonly value: unknown }>(
            TENANT,
            "kernel-vault",
            1000,
          )
        ).flatMap(({ value }) => accessIn(value.value) ?? []),
      ),
  };
}

for (const [name, opens] of stores) {
  for (const flow of flows) {
    for (const fails of ["never", "before", "after"] as const) {
      test(`${name}, ${flow}: a token is not replaced by the one before it, where the store fails ${fails}`, async (t) => {
        let beside = 0;
        await atEachStop(t, async (inner, number) => {
          const there = await opened(inner, flow, await opens(inner), fails);
          const { is, api, given } = there;
          let since = 0;
          const late = await there.callers.begin(
            () => there.begins("one"),
            () => is.kept && !is.over && (since += 1) === number,
            "start",
          );
          if (!late.stopped) return false;
          there.host.later(ENDED);
          const other = await there.begins("two");
          if (other.status === "success") {
            beside += 1;
            assert.equal(asks(api), 2);
            assert.deepEqual(await there.stored(), given.slice(-1));
          }
          await late.goesOn();
          if (other.status === "success") {
            assert.deepEqual(await there.stored(), [given[1]]);
            assert.equal((await there.begins("three")).status, "success");
            assert.equal(asks(api), 2);
          }
          return true;
        });
        assert.ok(beside > 1, `another session asked ${beside} times`);
      });
    }
  }
}
