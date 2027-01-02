/**
 * A code is polled less often after a caller that died with the answer in hand:
 * finding 5 of verification/kernel-tokens/README.md. Nobody knows what the provider
 * has told it, which may be `slow_down`.
 *
 * The provider is the double of `device-host.ts`, which says of every poll whether it
 * came too soon. Its `slow_down` is written from RFC 8628, section 3.5. None of its
 * answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  deviceProvider,
  nextAt,
  openDevice,
  SECOND,
  TOKEN,
  wait,
} from "./device-host.js";
import { heldUpIn, stores } from "./held-up.js";

const LEASE_IS_OVER = LEASE_MS + SECOND;

/** What is known of a code while somebody polls for it. */
const isMark = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "deviceCode" in value &&
  "out" in value;

for (const [name, opens] of stores) {
  /**
   * A code whose first poll is answered, and whose caller is stopped before it has
   * kept that. Its request leaves so many milliseconds after it has said that it polls,
   * and the provider reads it so many after that.
   */
  const answered = async (
    t: TestContext,
    { seconds = 5, slower = true, leavesAfter = 0, travels = 0 },
  ) => {
    const tv = await deviceProvider(t, "tv", { deviceInterval: seconds });
    const callers = heldUpIn(await opens(t), isMark);
    const host = openDevice(t, [tv], { store: callers.store });
    const browser = host.as();
    const begun = await browser.begin();
    wait(host, begun);
    tv.onItsWay = () => {
      delete tv.onItsWay;
      host.later(travels);
    };
    if (slower) {
      tv.instead.push({
        path: TOKEN,
        say: () => Response.json({ error: "slow_down" }, { status: 400 }),
      });
    }
    const caller = await callers.begin(
      () => browser.state(begun.runId),
      (since) => {
        if (since === 1) host.later(leavesAfter);
        return tv.polls === 1;
      },
    );
    assert.ok(caller.stopped);
    assert.equal(tv.polls, 1);
    /** The page asks whenever it is to, until there were so many polls. */
    const until = async (polls: number) => {
      let state = await browser.state(begun.runId);
      for (let turn = 0; tv.polls < polls; turn += 1) {
        assert.ok(turn < 10, "nobody polls");
        wait(host, state);
        state = await browser.state(begun.runId);
      }
      return state;
    };
    return { tv, host, browser, begun, caller, until };
  };

  test(`${name}: a code is polled less often after a caller died that was told so`, async (t) => {
    const { tv, host, begun, caller, until } = await answered(t, {});
    await caller.dies();
    host.later(LEASE_IS_OVER);
    await until(4);
    assert.deepEqual(tv.early, []);
    tv.enter(begun);
    assert.equal((await until(5)).status, "success");
    assert.deepEqual(tv.early, []);
  });

  // Only with a long interval does the time that the provider takes to read it count.
  for (const [how, seconds, travels] of [
    ["", 30, 0],
    [" and was read late", 60, 14 * SECOND],
  ] as const) {
    test(`${name}: the next poll waits for the longer interval where the one of a dead caller left late${how}`, async (t) => {
      const leavesAfter = 29 * SECOND;
      const { tv, host, begun, caller, until } = await answered(t, {
        seconds,
        leavesAfter,
        travels,
      });
      await caller.dies();
      host.later(LEASE_IS_OVER - leavesAfter - travels);
      tv.enter(begun);
      assert.equal((await until(2)).status, "success");
      assert.deepEqual(tv.early, []);
    });
  }

  test(`${name}: nobody polls before the lease of a dead caller is over`, async (t) => {
    const { tv, host, begun, caller, browser } = await answered(t, {});
    await caller.dies();
    host.later(LEASE_MS - SECOND);
    await browser.state(begun.runId);
    assert.equal(tv.polls, 1);
    host.later(2 * SECOND);
    await browser.state(begun.runId);
    assert.equal(tv.polls, 2);
  });

  for (const [slower, seconds] of [
    [true, 10],
    [false, 5],
  ] as const) {
    test(`${name}: a code is polled every ${seconds} seconds where the caller lives that was told ${slower ? "to poll less often" : "nothing new"}`, async (t) => {
      const { tv, begun, caller, until } = await answered(t, { slower });
      const every = [nextAt(await caller.goesOn()) - Date.now()];
      for (const polls of [2, 3]) {
        every.push(nextAt(await until(polls)) - Date.now());
      }
      assert.deepEqual(
        every.map((ms) => Math.ceil(ms / SECOND)),
        [seconds, seconds, seconds],
      );
      tv.enter(begun);
      assert.equal((await until(4)).status, "success");
      assert.deepEqual(tv.early, []);
    });
  }
}
