/**
 * A session has one open run: a new one goes on in place of another only while that
 * one waits for the person, or where it is the last of its session. It is finding 1 of
 * verification/kernel-routes/README.md, for the runs of OAuth and of a secret that a
 * person enters.
 *
 * The providers are the doubles of `oauth-host.ts` and `credential-host.ts`. None of
 * their answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  Api,
  collecting,
  flows,
  connect as connectSecret,
  openCredential,
  secretOf,
} from "./credential-host.js";
import { asked, MINUTE, TENANT } from "./host.js";
import { connect, openOAuth, provider } from "./oauth-host.js";

/** How many runs the store has. */
const runsIn = (store: AsyncCeremonyStore): Promise<number> =>
  store.transaction(async (tx) => {
    const all = await tx.list(TENANT, "session", 1000);
    return all.filter(
      ({ value }) => "configurationVersion" in (value as object),
    ).length;
  });

/**
 * The store, which holds up the next caller that has a run give way once `arm` was
 * called: outside its transaction, which is then made again.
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
              if (
                isArmed &&
                key.kind === "session" &&
                "next" in Object(value)
              ) {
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

test("the address of a run whose token has ended leads to the run its session has begun since", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  const old = await browser.begin();
  assert.equal(old.status, "success");
  const before = await runsIn(host.store);
  host.later(61 * MINUTE);
  crm.instead.push({
    path: /\/token$/,
    say: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  const next = await browser.begin();
  asked(next, "authorize");
  assert.notEqual(next.runId, old.runId);
  for (let time = 0; time < 2; time += 1) {
    const state = await browser.state(old.runId);
    asked(state, "authorize");
    assert.equal(state.runId, next.runId);
  }
  assert.equal(await runsIn(host.store), before + 1);

  await browser.get(await crm.approve(await browser.goTo(old.runId)));
  assert.deepEqual(await browser.state(old.runId), {
    ...(await browser.state(next.runId)),
    runId: next.runId,
  });
  assert.equal((await browser.state(old.runId)).status, "success");
});

test("a run that its person has ended meanwhile does not give way to another", async (t) => {
  const crm = await provider(t);
  const slow = heldUp(openOAuth(t, [crm]).store);
  const host = openOAuth(t, [crm], { store: slow.store });
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  const other = host.as({ sessionId: "another-session" });
  assert.equal(await connect(host, other, crm), 1);
  slow.arm();
  const looks = browser.state(runId);
  await slow.waiting;
  await browser.get(back);
  const runs = await runsIn(host.store);
  slow.release();
  const state = await looks;
  assert.equal(state.runId, runId);
  assert.equal(state.status, "success");
  assert.equal(await runsIn(host.store), runs);
});

for (const flow of flows) {
  test(`${flow}: a run that its person has ended meanwhile does not give way to another`, async (t) => {
    const api = new Api(flow);
    api.knows(secretOf(flow));
    const slow = heldUp(openCredential(t, flow, [api]).store);
    const host = openCredential(t, flow, [api], { store: slow.store });
    const browser = host.as();
    const first = await browser.begin();
    collecting(first);
    const other = host.as({ sessionId: "another-session" });
    assert.equal(await connectSecret(host, other, secretOf(flow)), 1);
    slow.arm();
    const looks = browser.state(first.runId);
    await slow.waiting;
    const ended = await browser.enter(first, secretOf(flow));
    assert.equal(ended.status, "success");
    const runs = await runsIn(host.store);
    slow.release();
    const state = await looks;
    assert.equal(state.runId, first.runId);
    assert.equal(state.status, "success");
    assert.equal(await runsIn(host.store), runs);
  });
}
