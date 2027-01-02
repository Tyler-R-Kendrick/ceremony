/**
 * A caller that was given up on leaves the trade of the next caller of its run alone,
 * in each step that only one run of the person may be in: finding 3 of
 * verification/kernel-routes/README.md, for the runs of OAuth.
 *
 * It is held up just before it takes the trade. Then the next caller of its run has it,
 * and the answer of the provider to that one is on the way.
 *
 * The provider is the double of `oauth-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { asked, MINUTE } from "./host.js";
import { asks, flows, machineProvider, openMachine } from "./machine-host.js";
import {
  connect,
  held,
  openOAuth,
  provider,
  type Provider,
} from "./oauth-host.js";
import { givenUpOn } from "./person.js";

/** Whether this is what a run puts into a vault to say that it trades. */
const isTrade = (stored: unknown): boolean => {
  const { value } = (stored ?? {}) as { readonly value?: unknown };
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).sort().join() === "id,runId"
  );
};

/**
 * The store, which holds up the next caller that takes a trade once `arm` was called:
 * outside its transaction, which is then made again.
 */
function heldUp(store: AsyncCeremonyStore) {
  let isArmed = false;
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const slow: AsyncCeremonyStore = {
    close: () => store.close(),
    transaction: async (work) => {
      let waits = false;
      try {
        return await store.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              if (isArmed && key.kind === "kernel-vault" && isTrade(value)) {
                isArmed = false;
                waits = true;
                throw new Error("It is held up");
              }
              return tx.put(key, value, revision);
            },
          }),
        );
      } catch (error) {
        if (!waits) throw error;
      }
      arrived.resolve();
      await released.promise;
      return store.transaction(work);
    },
  };
  return {
    store: slow,
    arm: () => void (isArmed = true),
    waiting: arrived.promise,
    release: () => released.resolve(),
  };
}

const holds = (one: Provider, path: RegExp) => {
  const out = held(one);
  one.instead.push({ path, say: out.say });
  return out;
};

const REGISTERS = {
  capabilities: ["executor" as const, "author" as const],
};

test("one caller of a run registers a client at a time", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    { registration: { allowed: ["dynamic"] } },
  );
  const slow = heldUp(openOAuth(t, [crm]).store);
  const host = openOAuth(t, [crm], { store: slow.store });
  const browser = host.as(REGISTERS);
  slow.arm();
  const first = browser.begin();
  await slow.waiting;
  await givenUpOn({ ...host, as: host.githubAs });
  const out = holds(crm, /\/register$/);
  const second = browser.begin();
  await out.waiting;
  assert.equal(crm.server.counts.registration, 1);
  slow.release();
  await first;
  assert.equal(crm.server.counts.registration, 1);
  out.release();
  asked(await second, "authorize");
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(crm.server.counts.registration, 1);
});

test("a refresh of the next caller of the run is still waited for", async (t) => {
  const crm = await provider(t);
  const kept = openOAuth(t, [crm]);
  const slow = heldUp(kept.store);
  const host = openOAuth(t, [crm], { store: slow.store });
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  kept.later(61 * MINUTE);
  host.later(61 * MINUTE);
  slow.arm();
  const first = browser.begin();
  await slow.waiting;
  await givenUpOn({ ...host, as: host.githubAs });
  const out = holds(crm, /\/token$/);
  const second = browser.begin();
  await out.waiting;
  slow.release();
  await first;
  // Another session does not ask the person for what the second one is about to have.
  const other = host.as({ sessionId: "another-session" });
  const { status } = await other.begin();
  assert.ok(status === "waiting" || status === "busy", status);
  out.release();
  await second;
  kept.later(2 * MINUTE);
  host.later(2 * MINUTE);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
});

const oneToken = async (t: TestContext, flow: (typeof flows)[number]) => {
  const api = await machineProvider(t, flow);
  const slow = heldUp(openMachine(t, flow, api).store);
  const host = openMachine(t, flow, api, { store: slow.store });
  const browser = host.as();
  slow.arm();
  const first = browser.begin();
  await slow.waiting;
  await givenUpOn({ ...host, as: host.githubAs });
  const out = holds(api, /\/token$/);
  const second = browser.begin();
  await out.waiting;
  assert.equal(asks(api), 1);
  slow.release();
  await first;
  assert.equal(asks(api), 1);
  out.release();
  assert.equal((await second).status, "success");
  assert.equal(asks(api), 1);
};
for (const flow of flows) {
  test(`${flow}: one caller of a run asks for a token at a time`, (t) =>
    oneToken(t, flow));
}
