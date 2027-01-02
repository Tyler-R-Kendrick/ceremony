import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import {
  ProtectedCommandService,
  deliverContinuations,
} from "../src/server/commands.js";
import { Demonstrations } from "../src/server/demonstrations.js";
import { SQLiteCeremonyStore } from "../src/server/persistence/index.js";
import { OperationRegistry } from "../src/server/recipes/registry.js";
import type { ActorContext } from "../src/core/operation-contracts.js";

const actor: ActorContext = {
  tenantId: "tenant",
  subjectId: "alice",
  sessionId: "session",
  actorKind: "human",
  capabilities: ["executor", "author", "reviewer", "publisher"],
};
async function fixture(
  t: TestContext,
  options: { verified?: boolean; handler?: () => Promise<void> } = {},
) {
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => store.close());
  let effects = 0,
    authorized = true;
  const registry = new OperationRegistry(
    new Map([["verified", { classification: "public", schema: z.boolean() }]]),
  );
  for (const id of ["prepare", "verify"])
    registry.register({
      contract: {
        id,
        version: "1.0.0",
        provider: "github",
        profile: "app",
        inputs: {},
        outputs: { verified: { contract: "verified", required: true } },
        effects: ["read"],
        verifier: "provider",
        humanFallback: "provider-consent",
      },
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({ verified: z.boolean() }),
      classifications: {},
      fixtures: ["signed-local-provider"],
      handler: async () => {
        effects++;
        await options.handler?.();
        return { state: "complete", outputs: { verified: true } };
      },
      verify: async () => options.verified ?? true,
    });
  const commands = new ProtectedCommandService(
    store,
    registry,
    async () => authorized,
  );
  const run = await commands.createRun(
    actor,
    {
      provider: "github",
      profile: "app",
      target: "personal",
      origin: "https://app.example",
      environment: "test",
      configurationVersion: "v1",
    },
    [
      {
        id: "prepare",
        operationId: "prepare",
        operationVersion: "1.0.0",
        dependsOn: [],
        bindings: {},
      },
      {
        id: "verify",
        operationId: "verify",
        operationVersion: "1.0.0",
        dependsOn: ["prepare"],
        bindings: {},
      },
    ],
    {},
    "resume-host",
  );
  return {
    store,
    commands,
    run,
    registry,
    effects: () => effects,
    revoke: () => {
      authorized = false;
    },
  };
}

test("AC-16 AC-27: protected commands reject unmet dependencies and deduplicate concurrent commands", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.commands.advance(actor, f.run.id, "verify", 1, "forged"),
  );
  assert.equal(f.effects(), 0);
  const results = await Promise.all([
    f.commands.advance(actor, f.run.id, "prepare", 1, "same"),
    f.commands.advance(actor, f.run.id, "prepare", 1, "same"),
  ]);
  assert.equal(f.effects(), 1);
  assert.ok(results.some((x) => x.verified));
  const repeat = await f.commands.advance(
    actor,
    f.run.id,
    "prepare",
    1,
    "same",
  );
  assert.equal(repeat.verified, true);
  await assert.rejects(
    f.commands.advance(actor, f.run.id, "verify", 2, "same"),
  );
  await assert.rejects(
    f.commands.snapshot({ ...actor, subjectId: "mallory" }, f.run.id),
    { code: "denied" },
  );
  assert.equal(f.effects(), 1);
});

test("AC-07 AC-10 AC-35: authoritative recording consent and durable continuation survive without UI callbacks", async (t) => {
  const f = await fixture(t);
  const demos = new Demonstrations(f.store);
  const demo = await demos.start(actor, f.run.id);
  await f.commands.advance(actor, f.run.id, "prepare", 1, "first");
  const timeline = await demos.timeline(actor, demo.id);
  assert.equal(timeline.events.length, 1);
  assert.equal(timeline.events[0]!.verification, "accepted");
  const stopped = await demos.change(actor, demo.id, demo.revision, "stopped");
  await f.commands.advance(actor, f.run.id, "verify", 2, "second");
  assert.equal((await demos.timeline(actor, demo.id)).events.length, 1);
  const seen = new Set<string>();
  let deliveries = 0;
  const handlers = new Map([
    [
      "resume-host",
      async ({ deliveryId }: { deliveryId: string }) => {
        deliveries++;
        seen.add(deliveryId);
        if (deliveries === 1) throw new Error("ack lost");
      },
    ],
  ]);
  await assert.rejects(deliverContinuations(f.store, actor, handlers));
  await f.store.transaction((tx) =>
    tx.cancel({
      tenant: actor.tenantId,
      kind: "outbox",
      id: `continuation:${f.run.id}`,
    }),
  );
  await deliverContinuations(f.store, actor, handlers);
  await deliverContinuations(f.store, actor, handlers);
  assert.equal(seen.size, 1);
  assert.equal(deliveries, 2);
  await demos.change(actor, demo.id, stopped.revision, "discarded");
  await assert.rejects(demos.timeline(actor, demo.id));
  assert.equal((await f.commands.snapshot(actor, f.run.id)).status, "complete");
  assert.ok(
    (await f.store.transaction((tx) => tx.list(actor.tenantId, "audit")))
      .length > 0,
  );
});

/** Entries of the outbox, by id, and what a pass over them delivers. */
async function outbox(t: TestContext) {
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => store.close());
  let ahead = 0;
  const transaction = store.transaction.bind(store);
  t.mock.method(
    store,
    "transaction",
    (work: Parameters<typeof transaction>[0]) =>
      transaction((tx) => {
        const now = tx.now.bind(tx);
        t.mock.method(tx, "now", async () => (await now()) + ahead);
        return work(tx);
      }),
  );
  const key = (id: string) => ({
    tenant: actor.tenantId,
    kind: "outbox" as const,
    id,
  });
  const entry = (id: string, dueAt?: number) => ({
    task: "wake",
    runId: "run",
    subjectId: actor.subjectId,
    status: "pending",
    deliveryId: id,
    ...(dueAt === undefined ? {} : { dueAt }),
  });
  return {
    store,
    now: () => store.transaction((tx) => tx.now()),
    wait: (ms: number) => void (ahead += ms),
    add: (id: string, dueAt?: number) =>
      store.transaction((tx) => tx.put(key(id), entry(id, dueAt), null)),
    /** The entry is put in the place of the one there is. */
    change: (id: string, dueAt: number) =>
      store.transaction(async (tx) => {
        const there = await tx.get(key(id));
        await tx.put(key(id), entry(id, dueAt), there?.revision ?? null);
      }),
    look: (id: string) =>
      store.transaction((tx) => tx.get<{ status: string }>(key(id))),
    pass: async (deliver: (id: string) => Promise<void> = async () => {}) => {
      const delivered: string[] = [];
      const handler = async ({ deliveryId }: { deliveryId: string }) => {
        delivered.push(deliveryId);
        await deliver(deliveryId);
      };
      let failure: unknown;
      await deliverContinuations(
        store,
        actor,
        new Map([["wake", handler]]),
      ).catch((error: unknown) => {
        failure = error;
      });
      return { delivered, failure };
    },
  };
}

test("an outbox entry that names a moment is left alone until the store's clock reads it", async (t) => {
  const box = await outbox(t);
  const dueAt = (await box.now()) + 600_000;
  await box.add("later", dueAt);
  await box.add("now");
  const before = await box.look("later");
  assert.deepEqual((await box.pass()).delivered, ["now"]);
  assert.deepEqual(await box.look("later"), before);
  box.wait(600_000);
  assert.deepEqual((await box.pass()).delivered, ["later"]);
  assert.equal((await box.look("later"))?.value.status, "delivered");
  assert.deepEqual((await box.pass()).delivered, []);
});

test("an outbox entry whose delivery fails keeps no other waiting", async (t) => {
  const box = await outbox(t);
  for (const id of ["a", "b", "c", "d"]) await box.add(id);
  const first = await box.pass(async (id) => {
    if (id === "a" || id === "c") throw new Error(`${id} failed`);
  });
  assert.deepEqual(first.delivered, ["a", "b", "c", "d"]);
  assert.match(String(first.failure), /a failed/);
  // Those that failed are still to be delivered, at once.
  const second = await box.pass();
  assert.deepEqual(second.delivered, ["a", "c"]);
  assert.equal(second.failure, undefined);
});

test("an outbox entry that was changed after a pass listed it is left to a later pass", async (t) => {
  const box = await outbox(t);
  await box.add("a");
  await box.add("b");
  const pass = await box.pass(async (id) => {
    if (id === "a") await box.change("b", 0);
  });
  assert.deepEqual(pass, { delivered: ["a"], failure: undefined });
  assert.deepEqual((await box.pass()).delivered, ["b"]);
});

test("AC-27: execution, revalidation and continuation lock their record before its lease", async (t) => {
  const f = await fixture(t);
  const transaction = f.store.transaction.bind(f.store);
  const fences: string[] = [];
  t.mock.method(
    f.store,
    "transaction",
    (work: Parameters<typeof transaction>[0]) =>
      transaction(async (tx) => {
        const locked = new Set<string>();
        const get = tx.get.bind(tx);
        const assertFence = tx.assertFence.bind(tx);
        t.mock.method(tx, "get", async (...args: Parameters<typeof get>) => {
          const record = await get(...args);
          const key = args[0];
          if (record) locked.add(`${key.tenant}:${key.kind}:${key.id}`);
          return record;
        });
        t.mock.method(
          tx,
          "assertFence",
          async (...args: Parameters<typeof assertFence>) => {
            const fence = args[0];
            assert.equal(
              locked.has(`${fence.tenant}:${fence.kind}:${fence.id}`),
              true,
              "Owning record must be locked before its lease",
            );
            await assertFence(...args);
            fences.push(fence.kind);
          },
        );
        return work(tx);
      }),
  );
  await f.commands.advance(actor, f.run.id, "prepare", 1, "first");
  await f.commands.advance(actor, f.run.id, "verify", 2, "second");
  await f.commands.revalidate(actor, f.run.id);
  let deliveries = 0;
  await deliverContinuations(
    f.store,
    actor,
    new Map([
      [
        "resume-host",
        async () => {
          deliveries++;
        },
      ],
    ]),
  );
  assert.deepEqual(fences, ["run", "run", "run", "outbox"]);
  assert.equal(f.effects(), 2);
  assert.equal(deliveries, 1);
});

test("AC-18 AC-33: revocation and cancellation during an external call fence late results", async (t) => {
  let release!: () => void;
  const wait = new Promise<void>((r) => {
    release = r;
  });
  const f = await fixture(t, { handler: () => wait });
  const pending = f.commands.advance(actor, f.run.id, "prepare", 1, "slow");
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = performance.now() + 1_000;
  try {
    while (f.effects() === 0 && !settled && performance.now() < deadline)
      await new Promise<void>((r) => setImmediate(r));
    assert.equal(
      f.effects(),
      1,
      "authorized command must enter the provider handler before cancellation",
    );
    await f.commands.cancel(actor, f.run.id, 1);
  } finally {
    release();
    await pending.catch(() => undefined);
  }
  await assert.rejects(pending);
  assert.equal(
    (await f.commands.snapshot(actor, f.run.id)).status,
    "cancelled",
  );
  assert.equal(
    (await f.commands.snapshot(actor, f.run.id)).nodes[0]!.verified,
    false,
  );
  f.revoke();
  await assert.rejects(
    f.commands.advance(actor, f.run.id, "prepare", 2, "revoked"),
  );
  assert.equal(f.effects(), 1);
});

test("AC-29: an unverified handler response or uncertain effect cannot satisfy a dependency", async (t) => {
  const f = await fixture(t, { verified: false });
  const result = await f.commands.advance(
    actor,
    f.run.id,
    "prepare",
    1,
    "unverified",
  );
  assert.equal(result.verified, false);
  assert.equal(result.state, "failed");
  await assert.rejects(
    f.commands.advance(actor, f.run.id, "verify", 2, "downstream"),
  );
  assert.equal(f.effects(), 1);
  assert.equal(
    JSON.stringify(await f.commands.snapshot(actor, f.run.id)).includes(
      "outputs",
    ),
    false,
  );
});

for (const nodeState of [
  { state: "uncertain", verified: false },
  { state: "verifying", verified: true },
  { state: "complete", verified: false },
] as const) {
  test(`AC-29: fresh command cannot repeat ${nodeState.state} child with verified=${nodeState.verified}`, async (t) => {
    const f = await fixture(t);
    await f.store.transaction(async (tx) => {
      const key = {
        tenant: actor.tenantId,
        kind: "node" as const,
        id: `${f.run.id}:prepare`,
      };
      const record = await tx.get(key);
      await tx.put(
        key,
        { ...nodeState, outputs: {} },
        record?.revision ?? null,
      );
    });
    await assert.rejects(
      f.commands.advance(actor, f.run.id, "prepare", 1, "fresh-command"),
      /denied/,
    );
    assert.equal(f.effects(), 0);
    assert.equal((await f.commands.snapshot(actor, f.run.id)).revision, 1);
    assert.equal(
      (await f.store.transaction((tx) => tx.list(actor.tenantId, "command")))
        .length,
      0,
    );
  });
}

test("AC-27: a completed child cannot repeat under a new command ID while its parent remains active", async (t) => {
  const f = await fixture(t);
  const first = await f.commands.advance(
    actor,
    f.run.id,
    "prepare",
    1,
    "first-command",
  );
  assert.equal(first.verified, true);
  const current = await f.commands.snapshot(actor, f.run.id);
  assert.equal(current.status, "active");
  await assert.rejects(
    f.commands.advance(
      actor,
      f.run.id,
      "prepare",
      current.revision,
      "different-command",
    ),
    /denied/,
  );
  assert.equal(
    (await f.commands.advance(actor, f.run.id, "prepare", 1, "first-command"))
      .verified,
    true,
  );
  assert.equal(f.effects(), 1);
  await f.commands.advance(
    actor,
    f.run.id,
    "verify",
    current.revision,
    "second-child",
  );
  assert.equal(f.effects(), 2);
});
