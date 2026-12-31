/**
 * A caller that was held up polls only while there is room in its lease for the answer:
 * finding 2 of verification/kernel-tokens/README.md. The next caller may poll once that
 * lease is over, and by then this one has kept what it was given.
 *
 * It is held up before its request, at each of the transactions there are in between,
 * and the provider takes nearly as long to answer as a call may. The provider is the
 * double of `device-host.ts`, which also says where two polls are out at once. None of
 * its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import { CALL_MS } from "../../src/server/kernel/calls.js";
import {
  deviceProvider,
  openDevice,
  SECOND,
  TOKEN,
  wait,
} from "./device-host.js";
import { atEachStop, heldUpIn, stores } from "./held-up.js";

/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** What is known of a code while somebody polls for it. */
const isMark = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "deviceCode" in value &&
  "out" in value;

/**
 * How long a caller is held up, and whether it polls then: half a lease is for the way to
 * the request, and the other half for the answer and to keep it.
 */
const holds = [
  [LEASE_MS / 2 - 5 * SECOND, true],
  [LEASE_MS / 2 + SECOND, false],
  [LEASE_MS - 10 * SECOND, false],
  [LEASE_MS - SECOND, false],
] as const;

for (const [name, opens] of stores) {
  for (const [ms, polls] of holds) {
    test(`${name}: an approval is not lost where a caller is held up for ${ms / SECOND} s and the answer takes long`, (t) =>
      atEachStop(t, async (inner, number) => {
        const tv = await deviceProvider(
          inner,
          "tv",
          { dynamicRegistration: true },
          // The host reads its client from the store between the mark and the request.
          { registration: { allowed: ["dynamic"] } },
        );
        const callers = heldUpIn(await opens(inner), isMark);
        const host = openDevice(inner, [tv], { store: callers.store });
        const browser = host.as(author);
        const begun = await browser.begin();
        tv.enter(begun);
        wait(host, begun);
        const late = await callers.begin(
          () => browser.state(begun.runId),
          (since) => since === number && tv.polls === 0,
        );
        if (!late.stopped) return false;
        host.later(ms);

        const arrived = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        tv.instead.push({
          path: TOKEN,
          say: async (request) => {
            const answer = await tv.own(request);
            arrived.resolve();
            await released.promise;
            return answer;
          },
        });
        const goesOn = late.goesOn();
        await Promise.race([arrived.promise, goesOn]);
        const byLate = tv.polls;
        // The provider has given the tokens to whoever polled, and nobody has them yet.
        host.later(CALL_MS - SECOND);
        if (byLate === 0) released.resolve();
        // Where the lease of the first one is over, this one polls.
        let state = await browser.state(begun.runId);
        released.resolve();
        await goesOn;
        for (let turn = 0; state.status === "awaiting" && turn < 5; turn += 1) {
          state = await browser.state(begun.runId);
          if (state.status === "awaiting") wait(host, state);
        }
        // Nobody was asked to approve another code.
        assert.deepEqual(
          { byLate, polls: tv.polls, status: state.status },
          { byLate: polls ? 1 : 0, polls: 1, status: "success" },
        );
        return true;
      }));
  }
}
