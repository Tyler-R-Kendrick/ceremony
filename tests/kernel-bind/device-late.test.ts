/**
 * What becomes of an approval when the caller who is told of it dies, or when the
 * person has changed their mind meanwhile. The provider is the double of
 * `device-host.ts`. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  connectDevice,
  deviceProvider,
  openDevice,
  shownIn,
  TOKEN,
  wait,
} from "./device-host.js";
import { asked } from "./host.js";
import { held } from "./oauth-host.js";
import { outcomes } from "./person.js";

test("a caller who dies with the tokens in hand loses no approval", async (t) => {
  const tv = await deviceProvider(t);
  const first = openDevice(t, [tv]);
  let dying = false;
  /** The run takes no entry any more, and all else is kept. */
  const store: AsyncCeremonyStore = {
    close: async () => undefined,
    transaction: (work) =>
      first.store.transaction((tx) =>
        work({
          ...tx,
          put: async (key, value, revision) => {
            if (dying && key.kind === "kernel-journal") {
              throw new Error("the caller is dead");
            }
            return tx.put(key, value, revision);
          },
        }),
      ),
  };
  const host = openDevice(t, [tv], { store });
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  first.later(10_000);
  wait(host, begun);
  dying = true;
  const { status } = await browser.get(
    `/api/v1/kernel/device/runs/${begun.runId}`,
  );
  assert.ok(status >= 500, String(status));
  assert.equal(tv.polls, 1);
  dying = false;
  assert.equal((await browser.state(begun.runId)).status, "success");
  assert.equal(tv.polls, 1);
  assert.equal(tv.server.counts.device, 1);
});

test("an approval that arrives after the person changed their mind connects nobody", async (t) => {
  const tv = await deviceProvider(t);
  const host = openDevice(t, [tv]);
  const browser = host.as();
  const begun = await browser.begin();
  tv.enter(begun);
  const out = held(tv);
  tv.instead.push({ path: TOKEN, say: out.say });
  wait(host, begun);
  const poll = browser.state(begun.runId);
  await out.waiting;
  const over = await browser.press(begun, "cancel");
  assert.ok(over.status === "failed" && over.failure.kind === "terminal");
  assert.equal(over.failure.reason, "declined");
  out.release();
  await poll;
  assert.deepEqual(await browser.state(begun.runId), over);
  assert.deepEqual(outcomes(await host.journal(begun.runId)), [
    "started",
    "declined",
  ]);
  const next = await browser.begin();
  asked(next, "approveOnDevice");
  assert.notEqual(shownIn(next).userCode, shownIn(begun).userCode);
  assert.equal(await connectDevice(host, browser, tv), 1);
});
