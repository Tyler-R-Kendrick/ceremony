/**
 * A code is polled less often once for each poll that came to nothing: the caller of
 * the first died with its answer, and the answer to the second is one nobody can use.
 *
 * The provider is the double of `device-host.ts`. None of its answers was recorded from
 * a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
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

/** What is known of a code while somebody polls for it. */
const isMark = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "deviceCode" in value &&
  "out" in value;

for (const [name, opens] of stores) {
  test(`${name}: a poll that takes over from one nobody heard of, and has no answer to use, makes the interval longer again`, async (t) => {
    const tv = await deviceProvider(t);
    const callers = heldUpIn(await opens(t), isMark);
    const host = openDevice(t, [tv], { store: callers.store });
    const browser = host.as();
    const begun = await browser.begin();
    wait(host, begun);
    const first = await callers.begin(
      () => browser.state(begun.runId),
      () => tv.polls === 1,
    );
    assert.ok(first.stopped);
    await first.dies();
    host.later(LEASE_MS + SECOND);
    // Tokens of a kind the flow cannot go on with.
    tv.instead.push({
      path: TOKEN,
      say: () => Response.json({ access_token: "made-up", token_type: "mac" }),
    });
    const state = await browser.state(begun.runId);
    assert.equal(tv.polls, 2);
    // Five seconds, ten after the first poll, and twenty after the second.
    const every = Math.ceil((nextAt(state) - Date.now()) / SECOND);
    assert.equal(every, 20);
  });
}
