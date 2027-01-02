import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type {
  AdapterCallContext,
  CompletionResult,
  ConnectorAdapter,
} from "../../../src/server/connectors/adapter.js";
import { runtimeBindingSchema } from "../../../src/server/connectors/binding.js";
import { ConnectorError } from "../../../src/server/connectors/errors.js";
import { providerRig } from "./provider-rig.js";

/*
 * What is left on the connection, and in custody, when an adapter settled its
 * hand-off and its answer cannot simply be taken over. A small adapter of a
 * host's own answers; the store, the ports and the command service are the
 * real ones.
 */

const ORIGIN = "https://app.example";
const PAGE = "https://provider.example/authorize";

async function host(t: TestContext) {
  /** What the next completion does. */
  const next = {} as {
    answer: (ctx: AdapterCallContext) => Promise<CompletionResult>;
  };
  let issued = 0;
  const handoff = (ctx: AdapterCallContext) => ({
    kind: "provider-browser" as const,
    presentation: "popup" as const,
    expiresAt: ctx.environment.now() + 600_000,
    intent: "host.sign-in",
    correlationKey: `state-${++issued}`,
    private: { url: PAGE },
  });
  const adapter: ConnectorAdapter = {
    id: "host-adapter",
    ecosystem: "openapi",
    adapterVersion: "1.0.0",
    runtime: "hosted-server",
    displayName: "Host adapter",
    description: "An adapter a host wrote.",
    service: "host",
    support: "provider-backed",
    custody: ["host-owned"],
    configuration: [],
    profiles: [],
    capabilities: () => [],
    authorize: async (ctx) => ({ kind: "handoff", handoff: handoff(ctx) }),
    complete: (ctx) => next.answer(ctx),
  };
  const rig = await providerRig(t, {
    adapter,
    origin: ORIGIN,
    binding: runtimeBindingSchema.parse({
      bindingRef: "binding:host-1",
      definitionRef: "definition:host",
      revision: 1,
      adapterId: adapter.id,
      adapterVersion: adapter.adapterVersion,
      runtime: "hosted-server",
      custody: "host-owned",
      authorityInstance: "host",
      status: "approved",
      approvedAt: "2026-10-01T00:00:00.000Z",
      policyRevision: "policy:1",
      tenantId: "tenant-a",
      destinations: [
        {
          id: "api",
          origin: "https://provider.example",
          network: "public",
        },
      ],
      operations: [],
      configuration: [],
      permittedTargets: [],
      reviewedDigest: "a".repeat(64),
      settings: {},
    }),
  });
  const { connectionRef } = await rig.connect();
  const ways = {
    callback: async () => {
      const { handoffRef } = (await rig.record(connectionRef)).handoff!;
      const { correlationKey } = await rig.handoff(handoffRef);
      return rig.service.callback(
        rig.person,
        new URL(`${rig.service.callbackUrl}?state=${correlationKey}`),
      );
    },
    poll: () => rig.service.poll(rig.person, connectionRef),
  };
  const reconnect = async () => {
    const found = await rig.ports.connections.get(rig.person, connectionRef);
    await rig.service.reconnect(rig.person, connectionRef, {
      expectedRevision: found!.revision,
    });
  };
  return { rig, next, connectionRef, ways, reconnect };
}

const settle = (ctx: AdapterCallContext, state: "completed" | "denied") =>
  ctx.environment.handoffs.complete(
    ctx.handoff!.handoffRef,
    ctx.generation,
    state,
  );

const store = (ctx: AdapterCallContext) =>
  ctx.environment.credentials.store(
    {
      tenantId: ctx.connection!.tenantId,
      ownerKind: ctx.connection!.ownerKind,
      ownerId: ctx.connection!.ownerId,
      connectionRef: ctx.connection!.connectionRef,
      bindingRef: ctx.connection!.bindingRef,
      custody: "host-owned",
    },
    { access_token: "dummy-access-token" },
  );

const signIn = async (ctx: AdapterCallContext): Promise<CompletionResult> => {
  await settle(ctx, "completed");
  return { state: "complete", claims: [], credentialRef: await store(ctx) };
};

for (const way of ["callback", "poll"] as const) {
  test(`a refused sign-in that names the credential already bound does not drop it (${way})`, async (t) => {
    const { rig, next, connectionRef, ways, reconnect } = await host(t);
    next.answer = signIn;
    await ways[way]();
    const bound = (await rig.record(connectionRef)).credentialRef!;
    await reconnect();
    next.answer = async (ctx) => {
      await settle(ctx, "denied");
      return { state: "complete", claims: [], credentialRef: bound };
    };
    await ways[way]();
    const record = await rig.record(connectionRef);
    assert.equal(record.lifecycle, "authorization-required");
    assert.equal(record.lastOutcome, "authorization.denied");
    assert.equal(record.handoff?.state, "denied");
    assert.equal(record.credentialRef, bound);
    assert.equal(await rig.held(connectionRef, bound), true);
  });

  test(`an answer that cannot be applied leaves no settled hand-off shown as open (${way})`, async (t) => {
    const { rig, next, connectionRef, ways } = await host(t);
    next.answer = async (ctx) => {
      await settle(ctx, "completed");
      return {
        state: "complete",
        claims: [],
        externalIds: { "not a name": "1" },
      };
    };
    await assert.rejects(
      ways[way](),
      (error: unknown) =>
        error instanceof ConnectorError &&
        error.detail === "external-id.invalid",
    );
    const record = await rig.record(connectionRef);
    assert.equal(record.handoff?.state, "completed");
    assert.equal(record.lifecycle, "authorization-required");
    assert.equal(record.lastOutcome, "external-id.invalid");
  });

  test(`a further step that stored a new credential names it and drops the old one (${way})`, async (t) => {
    const { rig, next, connectionRef, ways, reconnect } = await host(t);
    next.answer = signIn;
    await ways[way]();
    const before = (await rig.record(connectionRef)).credentialRef!;
    await reconnect();
    next.answer = async (ctx) => {
      await settle(ctx, "completed");
      return {
        state: "human-required",
        claims: [],
        code: "host.choose",
        credentialRef: await store(ctx),
        adapterState: { choice: "open" },
      };
    };
    await ways[way]();
    const record = await rig.record(connectionRef);
    assert.equal(record.lifecycle, "human-required");
    assert.equal(record.credentialRef, rig.stored[1]);
    assert.equal(record.state.choice, "open");
    assert.equal(await rig.held(connectionRef, rig.stored[1]!), true);
    assert.equal(await rig.held(connectionRef, before), false);
  });
}

test("a poll shows the provider's page only while the hand-off is open", async (t) => {
  const { next, ways } = await host(t);
  next.answer = async () => ({ state: "pending", claims: [] });
  assert.ok(JSON.stringify(await ways.poll()).includes(PAGE));
  next.answer = async (ctx) => {
    await settle(ctx, "completed");
    return { state: "pending", claims: [] };
  };
  assert.equal(JSON.stringify(await ways.poll()).includes(PAGE), false);
});
