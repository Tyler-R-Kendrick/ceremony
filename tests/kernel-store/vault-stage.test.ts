/**
 * `stage` of the vault on a store: the change is made only for who has the run, which
 * the store says in the same transaction, and beside any other journal it is `put`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { LeaseLost, type Held } from "../../src/kernel/index.js";
import { storeJournal, storeVault } from "../../src/kernel/store/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { onPostgres, onSqlite } from "./backends.js";
import { leasesEnd } from "./lease-driving.js";

const tenant = "tenant";

const hold = async (
  store: AsyncCeremonyStore,
  runId: string,
): Promise<Held> => {
  const held = await storeJournal(store, { tenant, runId }).hold?.("owner");
  assert.ok(held !== undefined, "somebody else has the run");
  return held;
};

for (const open of [onSqlite, onPostgres]) {
  test(`stage on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);
    const [one, two] = backend.stores;
    const vault = storeVault(one, { tenant, vault: "stage" });

    await t.test("puts for who has the run, over what is there", async () => {
      const held = await hold(one, "has");
      await vault.stage("name", 1, held);
      const before = await vault.version("name");
      await vault.stage("name", 2, held);
      assert.equal(await vault.get("name"), 2);
      assert.notEqual(await vault.version("name"), before);
      await held.release();
    });

    await t.test("changes nothing for who has lost it", async () => {
      const held = await hold(one, "lost");
      await vault.put("name", "before");
      await leasesEnd(backend);
      await assert.rejects(vault.stage("name", "late", held), LeaseLost);
      await assert.rejects(vault.stage("another", "late", held), LeaseLost);
      // Nor where somebody else has the run.
      const next = await hold(two, "lost");
      await assert.rejects(vault.stage("name", "late", held), LeaseLost);
      assert.equal(await vault.get("name"), "before");
      assert.equal(await vault.get("another"), undefined);
      await next.release();
      await held.release();
    });

    await t.test("is a put beside a journal that it cannot ask", async () => {
      const held = await hold(two, "elsewhere");
      const { lease: _, ...without } = held;
      await leasesEnd(backend);
      for (const each of [held, without]) {
        await vault.put("name", "before");
        await vault.stage("name", "after", each);
        assert.equal(await vault.get("name"), "after");
      }
      await held.release();
    });

    await t.test("refuses what JSON would change", async () => {
      const held = await hold(one, "plain");
      await assert.rejects(vault.stage("name", new Date(0), held), TypeError);
      await held.release();
    });
  });
}
