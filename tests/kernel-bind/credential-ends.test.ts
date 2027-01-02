/**
 * What was entered is gone once the run it was for has failed, wherever the process is
 * killed on the way. Nobody asks again: all there is besides are passes over the outbox.
 * The answers of the providers here were recorded from nobody, and every credential is
 * made up.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import {
  Api,
  collecting,
  connect,
  flows,
  openCredential,
  says,
  secretOf,
} from "./credential-host.js";
import { killable } from "./killable.js";
import { MINUTE } from "./host.js";

const over = LEASE_MS + 1000;
const slow = says(429);
/** Close to the longest rest that the flow keeps to. */
const verySlow = says(429, { "retry-after": "80000" });

for (const flow of flows) {
  const good = secretOf(flow);
  const opened = (t: TestContext) => {
    const api = new Api(flow);
    api.knows(good);
    const disk = killable(t);
    const host = openCredential(t, flow, [api], { store: disk.store });
    return { api, disk, host, browser: host.as() };
  };

  for (const [what, answerTo] of [
    ["asks to be left alone as often as it is asked", () => slow],
    [
      "asks for a day with the last attempt",
      (nth: number) => (nth < 3 ? slow : verySlow),
    ],
    ["refuses whoever has the secret", () => says(403)],
  ] as const) {
    test(`${flow}: wherever the process is killed as the provider ${what}, the secret is gone once the lease is over`, async (t) => {
      let entered = 0;
      for (let changes = 0; ; changes += 1) {
        assert.ok(changes < 60, "an answer makes fewer changes");
        const { api, disk, host, browser } = opened(t);
        const begun = await browser.begin();
        // It never takes the secret, so nothing is kept for the person either.
        Object.assign(api, {
          own: (request: Request) => answerTo(api.seen.length)(request),
        });
        disk.dieAfter(changes);
        const said = await browser
          .send(begun, { action: "submit", fields: good })
          .catch(() => undefined);
        if (!disk.dead()) {
          const { status } = (await said?.json()) as { status: string };
          assert.equal(status, "failed");
          assert.deepEqual(await host.secretsIn(), []);
          break;
        }
        disk.live();
        entered += (await host.secretsIn()).length;
        for (let more = 0; more < 2; more += 1) {
          host.later(over);
          await host.pass();
        }
        assert.deepEqual(await host.secretsIn(), [], `${changes}`);
      }
      assert.ok(entered > 0);
    });
  }

  for (const back of [false, true]) {
    test(`${flow}: wherever the process is killed as it gives up a run, the secret is gone${back ? " though the configuration is as it was again" : ""}`, async (t) => {
      let entered = 0;
      for (let changes = 0; ; changes += 1) {
        assert.ok(changes < 60, "a run is given up with fewer changes");
        const { api, disk, host, browser } = opened(t);
        api.instead.push(says(429, { "retry-after": "120" }));
        const state = await browser.enter(await browser.begin(), good);
        assert.equal(state.status, "waiting");
        host.later(2 * MINUTE + 1000);
        host.configure("v2");
        disk.dieAfter(changes);
        const next = await browser.begin().catch(() => undefined);
        if (!disk.dead()) {
          assert.ok(next);
          collecting(next);
          assert.deepEqual(await host.secretsIn(), []);
          break;
        }
        disk.live();
        entered += (await host.secretsIn()).length;
        if (back) host.configure("v1");
        for (let more = 0; more < 3; more += 1) {
          host.later(over);
          await host.pass();
        }
        const left = (await host.secretsIn()).length;
        assert.ok(left <= (back ? 1 : 0), `${changes}: ${left}`);
        host.configure("v1");
        assert.equal(
          await connect(host, host.as({ sessionId: "another" }), good),
          1 - left,
          `${changes}: what is left is the secret that is kept`,
        );
      }
      assert.ok(entered > 0);
    });
  }
}
