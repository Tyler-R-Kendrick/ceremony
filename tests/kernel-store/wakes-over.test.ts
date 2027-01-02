/**
 * A run that is over is woken no more. What it made is the host's to take out of
 * the vault, and `advance` on it after that would make it, or ask for it, again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  advance,
  defineCeremony,
  established,
  fact,
  JournalConflict,
  LEASE_MS,
  LeaseLost,
  of,
  operator,
  unsure,
  type Ceremony,
  type HumanAnswer,
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import {
  storeJournal,
  storeVault,
  wakeAfterLease,
  wakeRuns,
  WAKE_TASK,
} from "../../src/kernel/store/index.js";
import { deliverContinuations } from "../../src/server/commands.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { around, onPostgres, onSqlite, type Backend } from "./backends.js";
import { gate, leasesEnd, success, until } from "./lease-driving.js";
import { haltedAfter, putsStep, tenant } from "./lease-run.js";

const AFTER = 600_000;
const subjectId = "subject";
const actor: ActorContext = {
  tenantId: tenant,
  subjectId,
  sessionId: "outbox",
  actorKind: "system",
  capabilities: ["executor"],
};

/** A person places an order somewhere else, and a receipt is fetched for it. */
const ordering = (attempts: number): Ceremony =>
  defineCeremony({
    id: "ordering",
    title: "ordering",
    facts: {
      order: fact({
        description: "An order is placed.",
        value: of<string>(z.string()),
        observable: true,
        discoverable: true,
      }),
      receipt: fact({
        description: "The receipt is held.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      place: operator({
        description: "Ask the person to place the order.",
        establishes: ["order"],
        actor: "human",
        idempotent: false,
        attempts,
        outcomes: {
          placed: established("Placed."),
          expired: unsure("The order may have been placed anyway."),
        },
        interface: {
          title: "Place the order",
          body: "",
          actions: [
            {
              id: "place",
              label: "Place",
              outcome: "placed",
              emphasis: "primary",
            },
          ],
        },
        expires: { after: AFTER, outcome: "expired" },
      }),
      fetch: operator({
        description: "Fetch the receipt.",
        establishes: ["receipt"],
        requires: ["order"],
        actor: "machine",
        idempotent: true,
        attempts: 4,
        outcomes: { fetched: established("Fetched.") },
      }),
    },
    goal: ["receipt"],
  } as never) as unknown as Ceremony;

/** The call of a transaction that puts it in the record that the run is over. */
const saysOver = (name: string, args: readonly unknown[]): boolean =>
  name === "put" && (args[1] as { over?: unknown } | null)?.over === true;

/** One run, of which the person never says that the order was placed. */
function hostOn(backend: Backend, runId: string, attempts = 3) {
  const ceremony = ordering(attempts);
  let ahead = 0;
  const [one, two] = backend.stores.map((store) =>
    around(store, async (name, call) =>
      name === "now" ? Number(await call()) + ahead : call(),
    ),
  ) as [AsyncCeremonyStore, AsyncCeremonyStore];
  const shop = {
    order: undefined as string | undefined,
    fetches: 0,
    held: async (): Promise<void> => {},
  };
  const journal = storeJournal(one, { tenant, runId, subjectId });
  const vault = storeVault(one, { tenant, vault: runId });
  const call = (store = one, answer?: HumanAnswer): Promise<RunStatus> =>
    advance(
      ceremony,
      {
        runId,
        journal: storeJournal(store, { tenant, runId, subjectId }),
        vault: storeVault(store, { tenant, vault: runId }),
        now: () => Date.now() + ahead,
        adapters: {
          probes: {
            order: async () =>
              shop.order === undefined
                ? { held: false }
                : { held: true, value: shop.order },
            receipt: async () => ({ held: false }),
          },
          operators: {
            fetch: async () => {
              shop.fetches += 1;
              await shop.held();
              return { outcome: "fetched", values: { receipt: "receipt" } };
            },
          },
        } as never,
      },
      answer,
    );
  let went = 0;
  /** An entry about the run that is due a lease from now, and still to be delivered. */
  const wakeLater = () => wakeAfterLease(one, { tenant, runId, subjectId });
  return {
    wakeLater,
    one,
    two,
    shop,
    journal,
    vault,
    call,
    went: () => went,
    wait: (ms: number) => void (ahead += ms),
    pass: (store = one, go = () => call(store)): Promise<void> =>
      deliverContinuations(
        store,
        actor,
        new Map([
          [
            WAKE_TASK,
            wakeRuns(store, tenant, (id) => {
              assert.equal(id, runId);
              went += 1;
              return go();
            }),
          ],
        ]),
      ),
    pending: async (): Promise<number> =>
      (
        await one.transaction((tx) =>
          tx.list<{ runId?: string; status: string }>(tenant, "outbox"),
        )
      ).filter(
        ({ value }) => value.runId === runId && value.status === "pending",
      ).length,
    /** The host has the receipt, and the order is gone from the shop too. */
    take: async () => {
      assert.equal(await vault.get("receipt"), "receipt");
      await vault.delete("receipt");
      await vault.delete("order");
      shop.order = undefined;
    },
    /** The host keeps nothing of a run that is over, its journal included. */
    forget: () =>
      one.transaction(async (tx) => {
        const key = { tenant, kind: "kernel-journal" as const, id: runId };
        const there = await tx.get(key);
        assert.ok(there, "there is no journal");
        await tx.delete(key, there.revision);
      }),
    all: async () => ({
      entries: await journal.read(),
      receipt: await vault.get("receipt"),
      fetches: shop.fetches,
    }),
  };
}

for (const open of [onSqlite, onPostgres]) {
  test(`a run that is over, on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);

    /*
     * The fetch takes longer than a lease, so a second pass finds the run busy and
     * leaves an entry that is due after the first one is done.
     */
    await t.test("is left alone by an entry that is still due", async () => {
      const h = hostOn(backend, "slow-pass");
      await h.call();
      h.shop.order = "order";
      const fetching = gate();
      h.shop.held = fetching.pass;
      h.wait(AFTER + 1);
      const first = h.pass(h.two);
      await until(fetching.reached.fired, first, "nothing was fetched");
      h.wait(LEASE_MS + 1);
      await h.pass();
      assert.ok(h.went() >= 2);
      fetching.go.fire();
      await first;
      await h.wakeLater();
      const went = h.went();

      await h.take();
      const before = await h.all();
      h.wait(LEASE_MS + 1);
      await h.pass();
      assert.deepEqual(await h.all(), before);
      assert.equal(h.went(), went);
      assert.equal(await h.pending(), 0);
    });

    /* The pass dies on the way, and somebody else who calls ends the run. */
    await t.test("is left alone whoever ended it", async () => {
      const h = hostOn(backend, "ended-by-caller");
      await h.call();
      h.shop.order = "order";
      h.wait(AFTER + 1);
      const between = gate();
      const dying = haltedAfter(h.two, putsStep("end"), between.pass);
      const dead = h.pass(h.two, () => h.call(dying));
      await until(between.reached.fired, dead, "it did not get there");
      await leasesEnd(backend);
      assert.deepEqual(await h.call(), success);
      await h.wakeLater();
      await h.take();
      const before = await h.all();
      h.wait(2 * LEASE_MS);
      await h.pass();
      assert.deepEqual(await h.all(), before);
      assert.equal(h.went(), 1);
      assert.equal(await h.pending(), 0);
      // The one that was held up is told that the run is not its own.
      between.go.fire();
      await assert.rejects(dead, JournalConflict);
      assert.deepEqual(await h.all(), before);
    });

    await t.test("is left alone when it has failed", async () => {
      const h = hostOn(backend, "failed", 1);
      await h.call();
      const asking = gate();
      h.wait(AFTER + 1);
      const first = h.pass(h.two, async () => {
        const status = await h.call(h.two);
        await asking.pass();
        return status;
      });
      await until(asking.reached.fired, first, "nobody went on");
      assert.equal((await h.call()).status, "failed");
      // The answer is late, and the entry it made for itself is due by then.
      h.wait(LEASE_MS + 1);
      h.shop.order = "order";
      const before = await h.all();
      await h.pass();
      assert.deepEqual(await h.all(), before);
      assert.equal(h.went(), 1);
      asking.go.fire();
      await first;
    });

    /* The person answered, so the entry of the request is still to be delivered. */
    await t.test("is left alone when its journal is deleted", async () => {
      const h = hostOn(backend, "deleted");
      const asked = await h.call();
      assert.ok(asked.status === "awaiting");
      const { requestId } = asked.request;
      const values = { order: "order" };
      assert.deepEqual(
        await h.call(h.one, { requestId, outcome: "placed", values }),
        success,
      );
      await h.take();
      await h.forget();
      h.wait(AFTER + 1);
      await h.pass();
      assert.equal(h.went(), 0);
      assert.deepEqual(await h.journal.read(), []);
      assert.equal(h.shop.fetches, 1);
      assert.equal(await h.pending(), 0);
    });

    /* The order can still be found, so going on would fetch a second receipt. */
    await t.test(
      "is left alone by an entry that outlives its journal",
      async () => {
        const h = hostOn(backend, "deleted-slow-pass");
        await h.call();
        h.shop.order = "order";
        const fetching = gate();
        h.shop.held = fetching.pass;
        h.wait(AFTER + 1);
        const first = h.pass(h.two);
        await until(fetching.reached.fired, first, "nothing was fetched");
        h.wait(LEASE_MS + 1);
        await h.pass();
        fetching.go.fire();
        await first;
        await h.wakeLater();
        const went = h.went();
        await h.take();
        await h.forget();
        h.shop.order = "order";
        h.wait(LEASE_MS + 1);
        await h.pass();
        assert.equal(h.went(), went);
        assert.equal(h.shop.fetches, 1);
        assert.deepEqual(await h.journal.read(), []);
        assert.equal(await h.pending(), 0);
      },
    );

    /* A run of the same name has moments of its own. */
    await t.test("is woken when it is begun anew", async () => {
      const h = hostOn(backend, "anew");
      await h.call();
      h.shop.order = "order";
      h.wait(AFTER + 1);
      await h.pass();
      await h.take();
      await h.forget();
      assert.equal((await h.call()).status, "awaiting");
      h.shop.order = "another";
      await h.pass();
      assert.equal(h.went(), 1);
      h.wait(AFTER + 1);
      await h.pass();
      assert.equal(h.went(), 2);
      assert.equal(await h.vault.get("receipt"), "receipt");
      assert.equal(await h.pending(), 0);
    });

    /* A caller may still ask for what is missing, and the run is open again. */
    await t.test("is woken again once a caller has reopened it", async () => {
      const h = hostOn(backend, "reopened");
      await h.call();
      h.shop.order = "order";
      h.wait(AFTER + 1);
      await h.pass();
      await h.take();
      assert.equal((await h.call()).status, "awaiting");
      h.shop.order = "another";
      h.wait(AFTER + 1);
      await h.pass();
      assert.equal(await h.vault.get("receipt"), "receipt");
      assert.equal(h.shop.fetches, 2);
      assert.equal(await h.pending(), 0);
    });

    /* Whoever is told that the run is over may take what it made. */
    await t.test("is said to be over only once the store has it", async () => {
      const h = hostOn(backend, "not-kept");
      await h.call();
      h.shop.order = "order";
      h.wait(AFTER + 1);
      const failing = around(h.one, async (name, call, args) => {
        if (saysOver(name, args)) {
          throw new Error("the store is out");
        }
        return call();
      });
      await assert.rejects(h.call(failing), /the store is out/);
      assert.deepEqual(await h.call(), success);
      const { length } = await h.journal.read();
      const held = (await h.journal.hold!("one"))!;
      const revision = async () =>
        (
          await h.one.transaction((tx) =>
            tx.get({ tenant, kind: "kernel-journal", id: "not-kept" }),
          )
        )?.revision;
      const kept = await revision();
      await held.ended!();
      assert.equal(await revision(), kept, "it was written again");
      await leasesEnd(backend);
      await assert.rejects(held.ended!(), LeaseLost);
      assert.equal((await h.journal.read()).length, length);
      await held.release();
    });

    /* An append that asks for no lease changes the record too. */
    await t.test(
      "is not said to be over in a record that was changed",
      async () => {
        const h = hostOn(backend, "raced");
        const claim = (seq: number): JournalEntry => ({
          seq,
          kind: "claim",
          lease: { owner: "one", until: 0 },
        });
        await h.journal.append(claim(0));
        const racing = around(h.one, async (name, call, args) => {
          if (saysOver(name, args)) await call();
          return call();
        });
        const held = (await storeJournal(racing, {
          tenant,
          runId: "raced",
        }).hold!("one"))!;
        // Of two changes over one revision the store refuses the second.
        await assert.rejects(held.ended!(), JournalConflict);
        await held.release();
        assert.deepEqual(await h.journal.read(), [claim(0)]);
      },
    );
  });
}

/*
 * The first pass is inside `go` when its claim on the entry ends. The second one
 * delivers the same entry, and closes what it made for itself. What the first one
 * made is still there when that one ends the next wait and dies.
 */
test("a pass leaves alone what another one has made for itself", async (t) => {
  const backend = await onSqlite(t);
  const h = hostOn(backend, "two-passes");
  await h.call();
  h.wait(AFTER + 1);
  const [begins, dies] = [gate(), gate()];
  const dying = haltedAfter(h.two, putsStep("end"), dies.pass);
  const first = h.pass(h.two, async () => {
    await begins.pass();
    return h.call(dying);
  });
  await until(begins.reached.fired, first, "the first pass did not begin");
  await leasesEnd(backend);
  await h.pass();
  assert.equal(h.went(), 2);
  // What the first pass made for itself, and the moment of the second request.
  assert.equal(await h.pending(), 2);
  h.wait(AFTER + 1);
  h.shop.order = "order";
  begins.go.fire();
  await until(dies.reached.fired, first, "the first pass did not go on");
  await leasesEnd(backend);
  await h.pass();
  assert.equal(await h.vault.get("receipt"), "receipt");
});

/*
 * What a pass made for itself is due and is being delivered when that pass is
 * done. Closing it then would fail the delivery that has it.
 */
test("a pass does not close an entry that another one is delivering", async (t) => {
  const backend = await onSqlite(t);
  const h = hostOn(backend, "delivered");
  await h.call();
  h.shop.order = "order";
  h.wait(AFTER + 1);
  const [slow, other] = [gate(), gate()];
  const first = h.pass(h.two, async () => {
    await slow.pass();
    return h.call(h.two);
  });
  await until(slow.reached.fired, first, "the first pass did not begin");
  h.wait(LEASE_MS + 1);
  let entered = 0;
  const second = h.pass(h.one, async () => {
    entered += 1;
    await other.pass();
    return success;
  });
  await until(other.reached.fired, second, "the second pass did not begin");
  slow.go.fire();
  await first;
  other.go.fire();
  // It could not say that this one is delivered had somebody changed it.
  await second;
  assert.equal(entered, 1);
  assert.equal(await h.pending(), 0);
});

/* The name of a run is used again, and its new journal is not as long yet. */
test("a run is not woken by an entry about a journal it no longer has", async (t) => {
  const backend = await onSqlite(t);
  const h = hostOn(backend, "shorter");
  const claim: JournalEntry = {
    seq: 0,
    kind: "claim",
    lease: { owner: "one", until: 0 },
  };
  await h.journal.append(claim);
  await h.journal.append({
    seq: 1,
    kind: "begin",
    work: { kind: "act", operator: "place", attempt: 1 },
    closesAt: Date.now(),
  });
  await h.forget();
  await h.journal.append(claim);
  h.wait(1000);
  await h.pass();
  assert.equal(h.went(), 0);
  assert.deepEqual(await h.journal.read(), [claim]);
  assert.equal(await h.pending(), 0);
});

test("a pass over the outbox leaves an entry that was changed since it was listed", async (t) => {
  const backend = await onSqlite(t);
  const store = backend.stores[0];
  const entryOf = (id: string) => ({
    runId: id,
    subjectId,
    task: "some-task",
    deliveryId: id,
    status: "pending",
  });
  const key = (id: string) => ({ tenant, kind: "outbox" as const, id });
  for (const id of ["a", "b", "c"]) {
    await store.transaction((tx) => tx.put(key(id), entryOf(id), null));
  }
  const given: string[] = [];
  let changed = false;
  const pass = () =>
    deliverContinuations(
      store,
      actor,
      new Map([
        [
          "some-task",
          async ({ runId }: { runId: string }) => {
            given.push(runId);
            if (runId !== "a" || changed) return;
            changed = true;
            await store.transaction(async (tx) => {
              const there = await tx.get(key("b"));
              const next = { ...entryOf("b"), runId: "b-anew" };
              await tx.put(key("b"), next, there!.revision);
            });
            throw new Error("not this time");
          },
        ],
      ]),
    );
  // One that fails keeps no other waiting, and the pass says that it failed.
  await assert.rejects(pass(), /not this time/);
  assert.deepEqual(given, ["a", "c"]);
  await pass();
  assert.deepEqual(given, ["a", "c", "a", "b-anew"]);
});
