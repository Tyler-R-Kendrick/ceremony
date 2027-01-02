/**
 * The lease of a run in real time, which takes two minutes. A holder that lives
 * keeps it for as long as its step takes. One that was killed keeps it for what
 * was left of its last minute. The clock a caller reads is the time of day, which
 * is right here, and still does not tell the two apart: only the store does.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { LEASE_MS } from "../../src/kernel/index.js";
import { onPostgres, onSqlite } from "./backends.js";
import {
  assertBusy,
  counter,
  driver,
  gate,
  httpShop,
  kept,
  running,
  success,
  until,
} from "./lease-driving.js";
import { call } from "./lease-run.js";

test(
  "a holder keeps its lease while it lives",
  { concurrency: 2 },
  async (t) => {
    await Promise.all(
      [onSqlite, onPostgres].map((open) =>
        t.test(open === onSqlite ? "SQLite" : "PostgreSQL", async (t) => {
          const backend = await open(t);
          const [one, two] = backend.stores;
          const web = await httpShop(t);
          const shop = counter();
          const held = gate();
          let leased = 0;
          const living = call(one, "living", shop.seenBy({ placing: held }));
          try {
            await until(held.reached.fired, living, "it was not held");
            const dying = {
              place: backend.place,
              shop: web.url,
              runId: "killed",
            };
            const [first, second] = await Promise.all([
              driver(t, { ...dying, halt: "before the request" }),
              driver(t, dying),
            ]);
            first.begin();
            assert.deepEqual(await first.said(), {
              halted: "before the request",
            });
            leased = await running(backend);
            await first.kill();
            const killed = Date.now();
            assertBusy(await second.advance(), Date.now);

            const before = await kept(two, "living");
            for (
              let gone = false;
              Date.now() < killed + 2 * LEASE_MS + 5_000;
            ) {
              await delay(2_500);
              // The living one's run stays its own.
              assertBusy(await call(two, "living", shop.seenBy()), Date.now);
              assert.deepEqual(await kept(two, "living"), before);
              // The dead one's is free once a whole lease has passed.
              if (!gone && Date.now() > killed + LEASE_MS + 1_000) {
                gone = true;
                assert.deepEqual(await second.advance(), success);
                assert.deepEqual(web.placed("killed"), ["order-1"]);
              }
            }
          } finally {
            held.go.fire();
            await living.catch(() => undefined);
          }
          assert.deepEqual(await living, success);
          assert.deepEqual(shop.placed, ["order-1"]);
          assert.equal(leased, 2, "leases in the store while both were held");
          assert.equal(await running(backend), 0, "a lease outlives its run");
        }),
      ),
    );
  },
);
