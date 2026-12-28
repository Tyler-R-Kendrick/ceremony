/**
 * What somebody finds who begins while another run has the provider's answer and has
 * not written all of it down: the token that run got, and no reason to ask again.
 *
 * The provider is the double of `machine-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import {
  asks,
  connectMachine,
  type Flow,
  flows,
  machineProvider,
  openMachine,
} from "./machine-host.js";
import { reset } from "./person.js";

/** Who else the token is for: anybody of the tenant, or the person elsewhere. */
const OTHER = {
  "client-credentials": { subjectId: "bob", sessionId: "bob-session" },
  "token-exchange": { sessionId: "another-session" },
} as const;

/**
 * Has another begin before the transaction number `at` that the first one makes
 * after the provider has answered. Answers how the other's run stood then, or
 * nothing where the first one makes no such transaction.
 */
async function between(t: TestContext, flow: Flow, at: number) {
  const api = await machineProvider(t, flow);
  const host = openMachine(t, flow, api);
  const other = host.as(OTHER[flow]);
  const store = host.store as {
    transaction: AsyncCeremonyStore["transaction"];
  };
  const { transaction } = store;
  let left = at;
  let found: { readonly status: string; readonly asks: number } | undefined;
  store.transaction = async (work) => {
    if (asks(api) > 0 && left-- === 0) {
      store.transaction = transaction;
      // Looked at below: a failure here would be the first run's.
      const { status } = await other.begin();
      found = { status, asks: asks(api) };
    }
    return transaction(work);
  };
  const first = host.as();
  const { status } = await first.begin();
  store.transaction = transaction;
  assert.ok(found === undefined || found.asks === 1, `asked again at ${at}`);
  assert.equal(status, "success");
  await connectMachine(host, other);
  assert.equal(asks(api), 1, `before transaction ${at}, in the end`);
  return found?.status;
}

for (const flow of flows) {
  test(`${flow}: who begins while the answer to another is written down has nobody asked`, async (t) => {
    const found: string[] = [];
    for (;;) {
      const status = await between(t, flow, found.length);
      if (status === undefined) break;
      found.push(status);
      assert.ok(found.length < 100, "the first run comes to no end");
    }
    // First the other waits its turn. From when the first has let go, and is still
    // to write in its journal, the other is connected.
    const connected = found.indexOf("success");
    assert.ok(connected > 0, found.join());
    assert.ok(connected < found.length - 1, found.join());
    assert.deepEqual(
      new Set(found.slice(0, connected)),
      new Set(["waiting"]),
      found.join(),
    );
    assert.deepEqual(new Set(found.slice(connected)), new Set(["success"]));
  });
}

test("a connection that breaks while a token is looked at does not end the run", async (t) => {
  const api = await machineProvider(t, "token-exchange");
  const host = openMachine(t, "token-exchange", api);
  api.instead.push({ path: /\/jwks$/, say: reset });
  await connectMachine(host, host.as());
  assert.equal(api.instead.length, 0);
  assert.equal(asks(api), 1);
});
