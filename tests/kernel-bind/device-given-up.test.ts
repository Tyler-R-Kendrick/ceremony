/**
 * A caller that is about to poll looks whether the poll is still its own, and not only
 * whether something is known of the code: finding 2 of
 * verification/kernel-tokens/README.md.
 *
 * The person has given the code up. That is kept, and the run is not told yet. The
 * provider is the double of `device-host.ts`. None of its answers was recorded from a
 * provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { deviceProvider, openDevice, wait } from "./device-host.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";

/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** What is known of a code, with this beside it. */
const knownWith =
  (name: "out" | "ending") =>
  (value: unknown): boolean =>
    typeof value === "object" &&
    value !== null &&
    "deviceCode" in value &&
    name in value;

for (const [name, opens] of stores) {
  test(`${name}: a caller does not poll for a code whose ending is kept and that no run was told of`, (t) =>
    atEachStop(t, async (inner, number) => {
      const tv = await deviceProvider(
        inner,
        "tv",
        { dynamicRegistration: true },
        // The host reads its client from the store between the mark and the request.
        { registration: { allowed: ["dynamic"] } },
      );
      const polls = heldUpIn(await opens(inner), knownWith("out"));
      const gives = heldUpIn(polls.store, knownWith("ending"));
      const host = openDevice(inner, [tv], { store: gives.store });
      const browser = host.as(author);
      const begun = await browser.begin();
      tv.enter(begun);
      wait(host, begun);
      const late = await polls.begin(
        () => browser.state(begun.runId),
        (since) => since === number && tv.polls === 0,
      );
      if (!late.stopped) return false;
      const cancels = await gives.begin(
        () => browser.press(begun, "cancel"),
        (since) => since === 1,
      );
      assert.ok(cancels.stopped, "its ending is kept, and the run goes on");
      await Promise.allSettled([late.goesOn()]);
      assert.equal(tv.polls, 0);
      await Promise.allSettled([cancels.goesOn()]);
      assert.equal((await browser.state(begun.runId)).status, "failed");
      return true;
    }));
}
