/**
 * A run leased by the store goes on from every write its holder may die at, and
 * a store that is out for a while does not take the run from who holds it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  JournalConflict,
  LEASE_MS,
  LeaseLost,
} from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { handOverAtEveryWrite } from "../kernel/world.js";
import { onPostgres, onSqlite } from "./backends.js";
import {
  assertBusy,
  counter,
  gate,
  leasesEnd,
  running,
  success,
  until,
} from "./lease-driving.js";
import { call, journalOf, vaultOf } from "./lease-run.js";

const entry = (seq: number) =>
  ({ seq, kind: "claim", lease: { owner: "one", until: 0 } }) as const;

/**
 * The store, which may be out. `next` ends once the next transaction asked of it
 * has ended, whichever way.
 */
function failing(store: AsyncCeremonyStore) {
  const is = { out: false, asked: 0 };
  let told: (() => void)[] = [];
  return {
    is,
    next: () => new Promise<void>((resolve) => told.push(resolve)),
    store: {
      transaction: async (work) => {
        is.asked += 1;
        try {
          if (is.out) throw new Error("Persistence connection unavailable");
          return await store.transaction(work);
        } finally {
          const now = told;
          told = [];
          for (const tell of now) tell();
        }
      },
      close: () => store.close(),
    } satisfies AsyncCeremonyStore,
  };
}

/** How often a holder renews its lease. */
const BEAT_MS = LEASE_MS / 3;

for (const open of [onSqlite, onPostgres]) {
  test(`a run held on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);
    const [one, two] = backend.stores;

    await t.test("goes on from every write its holder dies at", async () => {
      let calls = 0;
      const next = () => ((calls += 1) % 2 === 0 ? one : two);
      await handOverAtEveryWrite((run) => ({
        mark: "value",
        journal: () => journalOf(next(), `at-${run}`),
        vault: () => vaultOf(next(), `at-${run}`),
        leaseEnds: async () => {
          assert.equal(await running(backend), 1, "it did not hold the run");
          await leasesEnd(backend);
        },
        ended: async () => assert.equal(await running(backend), 0),
      }));
    });

    await t.test("takes one of the callers that ask at once", async () => {
      for (let round = 0; round < 10; round += 1) {
        const held = await Promise.all(
          Array.from({ length: 6 }, (_, n) =>
            journalOf(backend.stores[n % 2]!, `race-${round}`).hold!(
              `caller-${n}`,
            ),
          ),
        );
        const won = held.filter((each) => each !== undefined);
        assert.equal(won.length, 1);
        await won[0]!.release();
      }
    });

    await t.test("refuses all of who has lost it", async () => {
      const late = await journalOf(one, "lost").hold!("late");
      assert.ok(late);
      await late.journal.append(entry(0));
      await leasesEnd(backend);
      // Also before anybody else has taken it.
      await assert.rejects(late.renew(), LeaseLost);
      await assert.rejects(late.journal.append(entry(1)), LeaseLost);
      await assert.rejects(late.journal.read(), LeaseLost);
      const next = await journalOf(two, "lost").hold!("next");
      assert.ok(next);
      await assert.rejects(late.renew(), LeaseLost);
      await assert.rejects(late.journal.append(entry(1)), LeaseLost);
      await late.release();
      assert.equal(await running(backend), 1);
      await next.journal.append(entry(1));
      // An entry out of turn says so, whoever makes it.
      await assert.rejects(
        late.journal.append(entry(1)),
        (error) =>
          error instanceof JournalConflict && !(error instanceof LeaseLost),
      );
      assert.equal((await next.journal.read()).length, 2);
      await next.release();
      assert.equal(await running(backend), 0);
    });

    await t.test("takes no outage for a lost lease", async () => {
      let out = false;
      const store: AsyncCeremonyStore = {
        transaction: async (work) => {
          if (out) throw new Error("Persistence connection unavailable");
          return one.transaction(work);
        },
        close: () => one.close(),
      };
      const held = await journalOf(store, "outage").hold!("one");
      assert.ok(held);
      out = true;
      for (const call of [held.renew, held.journal.read]) {
        await assert.rejects(call(), /unavailable/);
      }
      await assert.rejects(journalOf(store, "other").hold!("one"), /unavail/);
      // Whoever gives the run up need not know that it could not.
      await held.release();
      out = false;
      assert.equal(await running(backend), 1);
      await leasesEnd(backend);
    });

    /* Time passes for the timer of the holder and for the leases in the store. */
    await t.test("goes on renewing after a renewal that failed", async (t) => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      const { store, is, next } = failing(one);
      const shop = counter();
      const placing = gate();
      const living = call(store, "beats", shop.seenBy({ placing }));
      try {
        await until(placing.reached.fired, living, "it was not held");
        // Every other renewal fails, for three times as long as a lease lasts.
        for (let beat = 1; beat <= 9; beat += 1) {
          await backend.run(
            `UPDATE ceremony_claims SET expires=expires-${BEAT_MS}`,
          );
          is.out = beat % 2 === 1;
          const beaten = next();
          const asked = is.asked;
          t.mock.timers.tick(BEAT_MS);
          // The renewal is asked for by now, or in the turns that follow.
          await new Promise(setImmediate);
          assert.equal(
            is.asked,
            asked + 1,
            `renewal ${beat} was not asked for`,
          );
          await beaten;
          assertBusy(await call(two, "beats", shop.seenBy()), Date.now);
        }
      } finally {
        is.out = false;
        placing.go.fire();
        await living.catch(() => undefined);
      }
      assert.deepEqual(await living, success);
      assert.deepEqual(shop.placed, ["order-1"]);
      assert.equal(await running(backend), 0);
    });

    await t.test("is renewed no more once it is over", async (t) => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      const { store, is, next } = failing(one);
      const askedAfter = async (): Promise<number> => {
        const asked = is.asked;
        t.mock.timers.tick(BEAT_MS);
        await new Promise(setImmediate);
        return is.asked - asked;
      };
      const given = await journalOf(store, "given-up").hold!("one");
      assert.ok(given);
      await given.release();
      assert.equal(await askedAfter(), 0, "it was given up");

      const lost = await journalOf(store, "taken").hold!("one");
      assert.ok(lost);
      await leasesEnd(backend);
      const refused = next();
      assert.equal(await askedAfter(), 1);
      await refused;
      await new Promise(setImmediate);
      assert.equal(await askedAfter(), 0, "it was lost");
      await lost.release();
    });

    /* The answer that the lease was renewed may come once it is over again. */
    await t.test("makes no call on an answer that is too old", async (t) => {
      let late = 0;
      const real = performance.now.bind(performance);
      const store: AsyncCeremonyStore = {
        transaction: async (work) => {
          const answer = await one.transaction(work);
          if (late > 0) t.mock.method(performance, "now", () => real() + late);
          return answer;
        },
        close: () => one.close(),
      };
      const held = await journalOf(store, "slow").hold!("one");
      assert.ok(held);
      late = LEASE_MS / 2;
      await held.renew();
      t.mock.restoreAll();
      late = LEASE_MS;
      await assert.rejects(held.renew(), LeaseLost);
      t.mock.restoreAll();
      await held.release();
    });
  });
}
