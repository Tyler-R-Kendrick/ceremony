import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ConnectorError } from "../../../src/server/connectors/errors.js";
import { human } from "../commands/harness.js";
import { ceremonyBackend } from "../doubles/ceremony-backend.js";

/*
 * A broker's hand-off is filed under the broker's own id, and the browser
 * comes back with the `state` of the return URL only. Both lead to the one
 * hand-off, and both stop leading anywhere when it is settled.
 */

const digest = (state: string) =>
  createHash("sha256").update(state).digest("hex");

const setup = async (t: Parameters<typeof ceremonyBackend>[0]) => {
  const { ports } = await ceremonyBackend(t, { now: Date.now });
  const person = human();
  const issue = (correlationKey: string | undefined, state?: string) =>
    ports.handoffs.issue({
      actor: person,
      connectionRef: "connection:broker",
      bindingRef: "binding:broker",
      generation: 0,
      kind: "provider-browser",
      presentation: "popup",
      expiresAt: Date.now() + 60_000,
      intent: "broker.connect",
      ...(correlationKey === undefined ? {} : { correlationKey }),
      ...(state === undefined ? {} : { returnStateDigest: digest(state) }),
      private: { url: "https://broker.example/connect" },
    });
  const find = async (correlation: string, tenant = person.tenantId) =>
    (await ports.handoffs.resolveCorrelation(tenant, correlation))?.handoffRef;
  return { ports, issue, find };
};

test("a hand-off is found by its correlation key and by its return state", async (t) => {
  const { issue, find } = await setup(t);
  const { handoffRef, summary } = await issue("request-1", "state-1");
  assert.equal(await find("request-1"), handoffRef);
  assert.equal(await find("state-1"), handoffRef);
  assert.equal(
    await find(digest("state-1")),
    undefined,
    "what the store holds is not what finds it",
  );
  assert.equal(await find("state-1", "tenant-other"), undefined);
  assert.equal(JSON.stringify(summary).includes(digest("state-1")), false);
});

test("a hand-off with a return state alone is found by it", async (t) => {
  const { issue, find } = await setup(t);
  const { handoffRef } = await issue(undefined, "state-2");
  assert.equal(await find("state-2"), handoffRef);
});

test("neither finds a hand-off that was settled or cancelled", async (t) => {
  const { ports, issue, find } = await setup(t);
  const first = await issue("request-3", "state-3");
  await ports.handoffs.complete(first.handoffRef, 0, "completed");
  assert.equal(await find("request-3"), undefined);
  assert.equal(await find("state-3"), undefined);
  await issue("request-4", "state-4");
  await ports.handoffs.cancelAll("connection:broker", "cancelled");
  assert.equal(await find("request-4"), undefined);
  assert.equal(await find("state-4"), undefined);
});

test("a return state an open hand-off holds cannot be taken by another", async (t) => {
  const { issue, find } = await setup(t);
  const { handoffRef } = await issue("request-5", "state-5");
  await assert.rejects(
    issue("request-6", "state-5"),
    (error: unknown) =>
      error instanceof ConnectorError &&
      error.detail === "handoff.correlation-in-use",
  );
  assert.equal(await find("state-5"), handoffRef);
  assert.equal(await find("request-6"), undefined, "nothing was issued");
});
