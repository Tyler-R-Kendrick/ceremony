/**
 * A caller that is held up after it has said that it polls looks again before it
 * does: finding 2 of verification/kernel-tokens/README.md.
 *
 * It is held up before its request, at each of the transactions there are in between.
 * The provider is the double of `device-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  deviceProvider,
  openDevice,
  SECOND,
  TOKEN,
  wait,
  type DeviceBrowser,
  type DeviceHost,
} from "./device-host.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import type { State } from "./host.js";

const LEASE_IS_OVER = LEASE_MS + SECOND;
/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** What is known of a code while somebody polls for it. */
const isMark = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "deviceCode" in value &&
  "out" in value;

/** The page asks whenever it is to, until the run is over. */
async function atLast(
  host: DeviceHost,
  browser: DeviceBrowser,
  { runId }: State,
): Promise<State> {
  let state = await browser.state(runId);
  for (let turn = 0; state.status === "awaiting" && turn < 5; turn += 1) {
    wait(host, state);
    state = await browser.state(runId);
  }
  return state;
}

for (const [name, opens] of stores) {
  /** A person who has approved, and whose poll is held up at this stop. */
  const polling = async (t: TestContext, number: number) => {
    const tv = await deviceProvider(
      t,
      "tv",
      { dynamicRegistration: true },
      // The host reads its client from the store between the mark and the request.
      { registration: { allowed: ["dynamic"] } },
    );
    const callers = heldUpIn(await opens(t), isMark);
    const host = openDevice(t, [tv], { store: callers.store });
    const browser = host.as(author);
    const begun = await browser.begin();
    tv.enter(begun);
    wait(host, begun);
    const late = await callers.begin(
      () => browser.state(begun.runId),
      (since) => since === number && tv.polls === 0,
    );
    return { tv, host, browser, begun, late };
  };

  test(`${name}: an approval is not lost to a poll that is late, while the next caller polls`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { tv, host, browser, begun, late } = await polling(inner, number);
      if (!late.stopped) return false;
      host.later(LEASE_IS_OVER);
      // The request of the next caller has left, and the provider has yet to read it.
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      tv.instead.push({
        path: TOKEN,
        say: async (request) => {
          arrived.resolve();
          await released.promise;
          return tv.own(request);
        },
      });
      const next = browser.state(begun.runId);
      await arrived.promise;
      await Promise.allSettled([late.goesOn()]);
      const byLate = tv.polls - 1;
      released.resolve();
      const { status } = await next;
      assert.deepEqual({ byLate, status }, { byLate: 0, status: "success" });
      return true;
    }));

  test(`${name}: a caller whose time is over does not poll, as the next one may by then`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { tv, host, browser, begun, late } = await polling(inner, number);
      if (!late.stopped) return false;
      host.later(LEASE_IS_OVER);
      await Promise.allSettled([late.goesOn()]);
      assert.equal(tv.polls, 0);
      assert.equal((await atLast(host, browser, begun)).status, "success");
      assert.equal(tv.polls, 1);
      return true;
    }));

  test(`${name}: a caller does not poll for a code that the person has given up meanwhile`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { tv, browser, begun, late } = await polling(inner, number);
      if (!late.stopped) return false;
      const over = await browser.press(begun, "cancel");
      assert.equal(over.status, "failed");
      await Promise.allSettled([late.goesOn()]);
      assert.equal(tv.polls, 0);
      assert.deepEqual(await browser.state(begun.runId), over);
      return true;
    }));

  test(`${name}: a caller that is held up for a moment polls`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { tv, host, late } = await polling(inner, number);
      host.later(SECOND);
      assert.equal((await late.goesOn()).status, "success");
      assert.equal(tv.polls, 1);
      return late.stopped;
    }));
}
