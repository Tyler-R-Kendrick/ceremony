/**
 * A token that a run without a person has found there is not stored again: finding 4
 * of verification/kernel-tokens/README.md, where nobody refreshes.
 *
 * Three sessions of one tenant. The first is about to ask for a token, and before it
 * looks the second one gets one. So the first one finds that and asks for none. Before
 * each of the transactions it has left, the token ends and the third session gets the
 * next one, which stays.
 *
 * The provider is the double of `machine-host.ts`, whose tokens are good for five
 * minutes here. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { betweenIn, tokenIn } from "./between.js";
import { atEachStop, stores } from "./held-up.js";
import { TENANT } from "./host.js";
import {
  asks,
  flows,
  machineProvider,
  openMachine,
  TOKEN,
} from "./machine-host.js";

const SECONDS = 300;
/** Longer than a token is good for. */
const ENDED = (SECONDS + 1) * 1_000;

for (const [name, opens] of stores) {
  for (const flow of flows) {
    test(`${name}, ${flow}: a token that a run has found there does not replace the next one`, async (t) => {
      let beside = 0;
      await atEachStop(t, async (inner, number) => {
        const api = await machineProvider(inner, flow);
        const given: string[] = [];
        const { own } = api;
        Object.assign(api, {
          own: async (request: Request) => {
            const response = await own(request);
            if (!TOKEN.test(new URL(request.url).pathname)) return response;
            const body = (await response.json()) as {
              readonly access_token: string;
            };
            given.push(body.access_token);
            return Response.json({ ...body, expires_in: SECONDS });
          },
        });
        const callers = betweenIn(
          await opens(inner),
          flow === "client-credentials" ? "requestToken" : "exchange",
        );
        const host = openMachine(inner, flow, api, { store: callers.store });
        const begins = (sessionId: string) => host.as({ sessionId }).begin();
        let came = false;
        const state = await callers.during(() => begins("one"), {
          1: async () => {
            assert.equal((await begins("two")).status, "success");
          },
          [number + 1]: async () => {
            came = true;
            host.later(ENDED);
            // It comes later where the first one is at the token still.
            if ((await begins("three")).status === "success") beside += 1;
          },
        });
        assert.equal(state.status, "success");
        const kept = await host.store.transaction(async (tx) =>
          (
            await tx.list<{ readonly value: unknown }>(
              TENANT,
              "kernel-vault",
              1000,
            )
          ).flatMap(({ value }) => tokenIn(value.value) ?? []),
        );
        if (asks(api) > 1) assert.deepEqual(kept, given.slice(-1));
        assert.ok(asks(api) <= 2);
        return came;
      });
      assert.ok(beside > 3, `another session asked ${beside} times`);
    });
  }
}
