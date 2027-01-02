import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterCallContext,
  CompletionInput,
  CompletionResult,
  ConnectorAdapter,
} from "../../../src/server/connectors/adapter.js";
import { runtimeBindingSchema } from "../../../src/server/connectors/binding.js";
import { ConnectorError } from "../../../src/server/connectors/errors.js";
import type { HandoffPort } from "../../../src/server/connectors/ports.js";
import {
  accountSetup,
  connectionRefOf,
  userCodeOf,
} from "../vercel-account/harness.js";
import { providerRig } from "./provider-rig.js";

/*
 * Who settles a hand-off. The command layer gives an adapter the hand-off
 * port, and an adapter may settle the hand-off it was called for before it
 * answers. The store keeps the first settling, so the connection has to show
 * that one: what an adapter says about it (`handoffSettled`), or forgets to
 * say, cannot change it. The adapters here are a host's own, as small as one
 * can be; the store, the ports and the command service are the real ones.
 */

const ORIGIN = "https://app.example";

type Complete = (
  ctx: AdapterCallContext,
  input: CompletionInput,
  own: { handoffs: HandoffPort },
) => Promise<CompletionResult>;

const proposal = (ctx: AdapterCallContext, intent: string) => ({
  kind: "provider-browser" as const,
  presentation: "popup" as const,
  expiresAt: ctx.environment.now() + 600_000,
  intent,
  correlationKey: `${intent}:${ctx.connection!.connectionRef}`,
  private: { url: "https://provider.example/authorize" },
});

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

async function hostAdapter(
  t: TestContext,
  complete: Complete,
  options: { kind?: "input-required"; callTimeoutMs?: number } = {},
) {
  /** A reference to the port that did not come through the call context. */
  const own = {} as { handoffs: HandoffPort };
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
    authorize: async (ctx) => ({
      kind: "handoff",
      handoff: {
        ...proposal(ctx, "host.sign-in"),
        ...(options.kind ? { kind: options.kind } : {}),
      },
    }),
    complete: (ctx, input) => complete(ctx, input, own),
  };
  const rig = await providerRig(t, {
    adapter,
    origin: ORIGIN,
    ...(options.callTimeoutMs === undefined
      ? {}
      : { callTimeoutMs: options.callTimeoutMs }),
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
  own.handoffs = rig.ports.handoffs;
  const { connectionRef, handoff } = await rig.connect();
  const callback = () =>
    rig.service.callback(
      rig.person,
      new URL(
        `${rig.service.callbackUrl}?state=${encodeURIComponent(handoff.correlationKey!)}`,
      ),
    );
  const poll = () => rig.service.poll(rig.person, connectionRef);
  return { rig, connectionRef, handoffRef: handoff.handoffRef, callback, poll };
}

const settle = (
  ctx: AdapterCallContext,
  state: "completed" | "denied" | "expired",
) =>
  ctx.environment.handoffs.complete(
    ctx.handoff!.handoffRef,
    ctx.generation,
    state,
  );

for (const way of ["callback", "poll"] as const) {
  test(`an adapter that settles its hand-off and does not say so still signs the person in (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      await settle(ctx, "completed");
      return {
        state: "complete",
        claims: [],
        credentialRef: await store(ctx),
      };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.lifecycle, "active");
    assert.equal(record.handoff?.state, "completed");
    assert.equal(record.credentialRef, host.rig.stored[0]);
  });

  test(`an adapter that settles its hand-off as denied and then fails leaves no open hand-off behind (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      await settle(ctx, "denied");
      throw new ConnectorError("denied", { detail: "host.refused" });
    });
    await assert.rejects(
      host[way](),
      (error: unknown) =>
        error instanceof ConnectorError && error.detail === "host.refused",
    );
    const record = await host.rig.record(host.connectionRef);
    assert.equal(
      record.handoff?.state,
      "denied",
      "the connection does not show a hand-off as open that is over",
    );
    assert.equal(record.lifecycle, "authorization-required");
    assert.equal(record.lastOutcome, "host.refused");
  });

  test(`an adapter that settles its hand-off as denied cannot make the connection active (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      await settle(ctx, "denied");
      return {
        state: "complete",
        claims: [],
        credentialRef: await store(ctx),
      };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.lifecycle, "authorization-required");
    assert.equal(record.handoff?.state, "denied");
    assert.equal(record.credentialRef, undefined);
    assert.equal(
      await host.rig.held(host.connectionRef, host.rig.stored[0]!),
      false,
      "a credential the connection does not name is not kept",
    );
  });

  test(`an adapter that settles its hand-off and answers pending is not waited for (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      await settle(ctx, "expired");
      return { state: "pending", claims: [], code: "host.waiting" };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.handoff?.state, "expired");
    assert.equal(record.lifecycle, "authorization-required");
  });

  test(`an adapter that settled through a reference of its own says so, and is believed (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx, _input, own) => {
      await own.handoffs.complete(
        ctx.handoff!.handoffRef,
        ctx.generation,
        "completed",
      );
      return {
        state: "complete",
        claims: [],
        credentialRef: await store(ctx),
        handoffSettled: true,
      };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.lifecycle, "active");
    assert.equal(record.handoff?.state, "completed");
  });

  test(`a hand-off the adapter left open is settled by the command layer (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      // A settling the store refuses is not a settling.
      await ctx.environment.handoffs
        .complete(ctx.handoff!.handoffRef, ctx.generation + 1, "denied")
        .catch(() => {});
      return {
        state: "complete",
        claims: [],
        credentialRef: await store(ctx),
      };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.lifecycle, "active");
    assert.equal(
      (await host.rig.handoff(host.handoffRef)).state,
      "completed",
      "one that stayed open could be used again",
    );
  });

  test(`an adapter that finds its hand-off settled by another call cannot answer for that call (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx, _input, own) => {
      await own.handoffs.complete(
        ctx.handoff!.handoffRef,
        ctx.generation,
        "completed",
      );
      await settle(ctx, "completed").catch(() => {});
      return { state: "complete", claims: [], code: "host.already" };
    });
    await assert.rejects(
      host[way](),
      (error: unknown) =>
        error instanceof ConnectorError && error.code === "conflict",
    );
    const record = await host.rig.record(host.connectionRef);
    assert.equal(
      record.lifecycle,
      "authorization-required",
      "the call that settled it writes what it stored",
    );
  });

  test(`settling another hand-off of the connection does not settle this one (${way})`, async (t) => {
    const host = await hostAdapter(t, async (ctx) => {
      const task = await ctx.environment.handoffs.issue({
        ...proposal(ctx, "host.task"),
        actor: ctx.actor,
        connectionRef: ctx.connection!.connectionRef,
        bindingRef: ctx.binding.bindingRef,
        generation: ctx.generation,
      });
      await ctx.environment.handoffs.complete(
        task.handoffRef,
        ctx.generation,
        "denied",
      );
      return {
        state: "complete",
        claims: [],
        credentialRef: await store(ctx),
      };
    });
    await host[way]();
    const record = await host.rig.record(host.connectionRef);
    assert.equal(record.lifecycle, "active");
    assert.equal(record.handoff?.state, "completed");
    assert.equal((await host.rig.handoff(host.handoffRef)).state, "completed");
  });
}

test("a submission whose claim has passed to another cannot settle the hand-off through its adapter", async (t) => {
  const host = await hostAdapter(
    t,
    async (ctx, _input, own) => {
      // The run outlives its claim (twice the call timeout), and another
      // submission claims the hand-off meanwhile.
      await sleep(150);
      assert.equal(
        await own.handoffs.claim(
          ctx.handoff!.handoffRef,
          ctx.generation,
          "b".repeat(64),
          "attempt-of-another",
          60_000,
        ),
        "claimed",
      );
      await settle(ctx, "completed");
      return { state: "complete", claims: [], credentialRef: await store(ctx) };
    },
    { kind: "input-required", callTimeoutMs: 50 },
  );
  const before = await host.rig.record(host.connectionRef);
  await assert.rejects(
    host.rig.service.provideInput(
      host.rig.person,
      host.connectionRef,
      host.handoffRef,
      { value: "first" },
    ),
    (error: unknown) =>
      error instanceof ConnectorError && error.code === "conflict",
  );
  assert.equal(
    (await host.rig.handoff(host.handoffRef)).state,
    "issued",
    "the hand-off is still there for the submission that holds it",
  );
  const after = await host.rig.record(host.connectionRef);
  assert.equal(after.lifecycle, before.lifecycle);
  assert.equal(after.handoff?.state, "issued");
  assert.deepEqual(host.rig.stored, []);
});

/*
 * The same with an adapter of the product: the Vercel account sign-in settles
 * its device hand-off and can fail after that. The double answers as Vercel's
 * documentation and published discovery document describe.
 */

async function vercelAccount(t: TestContext) {
  const setup = await accountSetup(t);
  const connected = await setup.service.connect(setup.person, {
    bindingRef: setup.binding.bindingRef,
    intent: {},
  });
  const connectionRef = connectionRefOf(connected);
  setup.fixture.approve(userCodeOf(connected));
  setup.advance(6_000);
  /** The failed poll, then what the page sees when it goes on polling. */
  const failedPoll = async (settled: string) => {
    await assert.rejects(setup.service.poll(setup.person, connectionRef));
    const { handoff, lifecycle } = await setup.record(connectionRef);
    const stored = await setup.ports.handoffs.present(
      setup.person,
      handoff!.handoffRef,
    );
    assert.equal(stored?.state, settled);
    assert.equal(
      handoff?.state,
      settled,
      "the connection shows the hand-off as it was settled",
    );
    assert.equal(lifecycle, "authorization-required");
    setup.advance(6_000);
    const sent = setup.fixture.counts.token;
    await setup.service.poll(setup.person, connectionRef);
    assert.equal(setup.fixture.counts.token, sent, "nothing is asked again");
  };
  return { setup, failedPoll };
}

test("Vercel account: a device code the issuer refuses ends the attempt on the connection too", async (t) => {
  const { setup, failedPoll } = await vercelAccount(t);
  setup.fixture.failTokens(400);
  await failedPoll("denied");
});

test("Vercel account: teams that cannot be listed after the sign-in end the attempt on the connection too", async (t) => {
  const { setup, failedPoll } = await vercelAccount(t);
  setup.fixture.failRest(503);
  await failedPoll("completed");
});
