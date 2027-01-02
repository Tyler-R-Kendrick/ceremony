/**
 * What a caller stages that has lost its run does not stay, where the journal and the
 * vault are the ones of this package and share a database: finding 3 of
 * verification/kernel-tokens/README.md. A stage has every value a step made.
 *
 * A caller is held up before each of its transactions once a step has begun, and loses
 * its run there. Another one goes on with it, or nobody does. Then the first one goes on,
 * and dies as soon as it has staged something. A run that is over has nobody who drops
 * that. Where nobody has come yet, whoever comes next does.
 *
 * A host may have a vault of its own, with no more than `Vault` asks of it, beside a
 * journal of this package. A run goes on with one as before.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { memoryVault, type Vault } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { onPostgres, onSqlite } from "./backends.js";
import {
  counter,
  endOfLate,
  gate,
  leasesEnd,
  running,
  success,
  type Gate,
} from "./lease-driving.js";
import { call, callWith, putsStep, tenant } from "./lease-run.js";

/** Whether this call of a transaction puts what a caller stages in the vault. */
const stages = (name: string, args: readonly unknown[]): boolean => {
  if (name !== "put") return false;
  const [key, record] = args as [
    { readonly kind: string },
    { readonly value?: unknown } | null,
  ];
  return key.kind === "kernel-vault" && isStage(record?.value);
};
const isStage = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "outcome" in value &&
  "values" in value;

/**
 * The store for a caller that is held before its transaction `number` after the entry
 * that begins its step, and that dies once it has staged something after that.
 */
function lateAt(
  store: AsyncCeremonyStore,
  number: number,
  held: Gate,
): AsyncCeremonyStore {
  let since: number | undefined;
  let dead = false;
  return {
    transaction: async (work) => {
      if (since !== undefined && (since += 1) === number) await held.pass();
      if (dead) throw new Error("the caller is dead");
      let begins = false;
      let staged = false;
      const answer = await store.transaction((tx) => {
        begins = false;
        staged = false;
        return work({
          ...tx,
          put: async (...args) => {
            begins ||= putsStep("begin")("put", args);
            staged ||= stages("put", args);
            return tx.put(...args);
          },
        });
      });
      if (begins) since ??= 0;
      dead ||= staged && since !== undefined && since >= number;
      return answer;
    },
    close: () => store.close(),
  };
}

for (const open of [onSqlite, onPostgres]) {
  test(`what a late caller stages on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);
    const [one, two] = backend.stores;
    /** How many stages the runs here have left. */
    const staged = () =>
      one.transaction(async (tx) => {
        const vaults = await tx.list<{ readonly value: unknown }>(
          tenant,
          "kernel-vault",
          1000,
        );
        return vaults.filter(({ value }) => isStage(value.value)).length;
      });

    for (const [when, isTaken] of [
      ["the run is over", true],
      ["nobody has taken the run yet", false],
    ] as const) {
      await t.test(`is not there where ${when}`, async (inner) => {
        let stops = 0;
        for (let number = 1, stopped = true; stopped; number += 1) {
          assert.ok(number < 40, "a step takes fewer transactions");
          await inner.test(`at stop ${number}`, async () => {
            stopped = false;
            const before = await staged();
            const runId = `${isTaken}-${number}`;
            const shop = counter();
            const held = gate();
            const late = call(lateAt(one, number, held), runId, shop.seenBy());
            const ended = endOfDead(late);
            stopped = await Promise.race([
              held.reached.fired.then(() => true),
              ended.then(() => false),
            ]);
            if (stopped) {
              stops += 1;
              await leasesEnd(backend);
              const next = () => call(two, runId, shop.seenBy());
              if (isTaken) assert.deepEqual(await next(), success);
              held.go.fire();
              await ended;
              if (isTaken) assert.equal(await staged(), before);
              await leasesEnd(backend);
              assert.deepEqual(await next(), success);
            }
            assert.equal(await staged(), before);
          });
        }
        assert.ok(stops > 3, `it was held up ${stops} times only`);
      });
    }

    await t.test("is stored where the caller has its run", async () => {
      const before = await staged();
      const shop = counter();
      assert.deepEqual(await call(one, "in-time", shop.seenBy()), success);
      assert.deepEqual(shop.placed, ["order-1"]);
      assert.equal(await staged(), before);
      assert.equal(await running(backend), 0);
    });

    await t.test("may be in a vault of the host's own", async () => {
      const values = new Map<string, unknown>();
      const memory = memoryVault(values);
      const own: Vault = {
        get: (name) => memory.get(name),
        version: (name) => memory.version(name),
        put: (name, value, over) => memory.put(name, value, over),
        delete: (name, over) => memory.delete(name, over),
      };
      const shop = counter();
      assert.deepEqual(
        await callWith(one, "own-vault", own, shop.seenBy()),
        success,
      );
      assert.deepEqual([...values], [["order", "order-1"]]);
    });
  });
}

/** How a caller ends that may have lost its run, or have died. */
async function endOfDead(work: ReturnType<typeof call>): Promise<void> {
  const [end] = await Promise.allSettled([work]);
  if (end.status === "rejected" && /is dead/.test(String(end.reason))) return;
  await endOfLate(work);
}
