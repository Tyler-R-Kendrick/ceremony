/**
 * The lease of a run whose journal is in a store is the store's own. The store
 * says who drives the run, by the one clock every caller shares: the
 * database's. Whoever is told that the run is held waits, and once the lease is
 * over goes on, whatever its own clock says.
 *
 * Callers are given a store and nothing else in common, so `storeJournal` is all
 * a host needs to have its runs leased there. Every lease is ended here by the
 * database, as when its time has passed: `lease-minutes.test.ts` waits instead.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  defineCeremony,
  established,
  fact,
  JournalConflict,
  of,
  operator,
  type Ceremony,
  type RunStatus,
} from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { around, onPostgres, onSqlite } from "./backends.js";
import {
  assertBusy,
  counter,
  driver,
  endOfLate,
  gate,
  httpShop,
  kept,
  leasesEnd,
  running,
  success,
  until,
} from "./lease-driving.js";
import {
  call,
  entryIn,
  haltedAfter,
  isStep,
  journalOf,
  putsStep,
  vaultOf,
} from "./lease-run.js";
import { halts } from "./lease-worker.js";

const HOUR = 3_600_000;

for (const open of [onSqlite, onPostgres]) {
  test(`a run on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);
    const [one, two] = backend.stores;
    const web = await httpShop(t);

    /*
     * The processes are killed, so they say nothing and clean nothing up. The
     * second is another process too, and its clock is the time of day: only the
     * store can tell it that the first one's lease is over.
     */
    for (const halt of halts) {
      const runId = `killed-${halt.replaceAll(" ", "-")}`;
      await t.test(`goes on once when killed ${halt}`, async (t) => {
        const where = { place: backend.place, shop: web.url, runId };
        const [first, second] = await Promise.all([
          driver(t, { ...where, halt }),
          driver(t, where),
        ]);
        first.begin();
        if (halt === "during the request") await web.held;
        else assert.deepEqual(await first.said(), { halted: halt });

        const before = await kept(one, runId);
        assertBusy(await second.advance(), Date.now);
        const leased = await running(backend);
        await first.kill();
        // Nobody knows that it is dead until its lease is over.
        assertBusy(await second.advance(), Date.now);
        assert.deepEqual(await kept(one, runId), before);

        await leasesEnd(backend);
        assert.deepEqual(await second.advance(), success);
        assert.deepEqual(web.placed(runId), ["order-1"]);
        assert.equal((await kept(one, runId)).order, "order-1");
        assert.equal(leased, 1, "leases in the store while it held the run");
        assert.equal(await running(backend), 0, "a lease outlives the run");
      });
    }

    /*
     * One caller holds the run, wherever it is held up. The clock of the other
     * is an hour wrong, and so says nothing about the first one's lease.
     */
    for (const where of ["probe", "step", "change"] as const) {
      for (const [how, off] of [
        ["ahead", HOUR],
        ["behind", -HOUR],
      ] as const) {
        const runId = `clock-${where}-${how}`;
        await t.test(
          `is left to who holds it at a ${where} by a caller whose clock is ${how}`,
          async () => {
            const shop = counter();
            const held = gate();
            // A change is made after the entry that says how the step ended.
            const halted = haltedAfter(
              one,
              (name, args) => where === "change" && putsStep("end")(name, args),
              held.pass,
            );
            const first = call(
              halted,
              runId,
              shop.seenBy({
                ...(where === "probe" ? { finding: held } : {}),
                ...(where === "step" ? { placing: held } : {}),
              }),
            );
            await until(held.reached.fired, first, "it was not held");
            const before = await kept(two, runId);
            const now = () => Date.now() + off;
            try {
              const status = await call(two, runId, shop.seenBy(), now);
              assertBusy(status, now);
              assert.deepEqual(await kept(two, runId), before);
            } finally {
              held.go.fire();
              await first.catch(() => undefined);
            }
            assert.deepEqual(await first, success);
            assert.deepEqual(shop.placed, ["order-1"]);
            assert.deepEqual(
              await call(two, runId, shop.seenBy(), now),
              success,
            );
            assert.deepEqual(shop.placed, ["order-1"]);
          },
        );
      }
    }

    /*
     * The holder is not dead but held up, and its lease ends. It must find that
     * out before it calls anybody, as its own clock may say otherwise.
     */
    for (const at of ["begin", "end"] as const) {
      const runId = `late-${at}`;
      await t.test(
        `is not touched by a holder that wakes after its lease, held up at the ${at} of its step`,
        async () => {
          const shop = counter();
          const held = gate();
          const first = call(
            haltedAfter(one, putsStep(at), held.pass),
            runId,
            shop.seenBy(),
          );
          await until(held.reached.fired, first, "it was not held");
          await leasesEnd(backend);
          try {
            assert.deepEqual(await call(two, runId, shop.seenBy()), success);
            const after = await kept(two, runId);
            held.go.fire();
            await endOfLate(first);
            assert.deepEqual(await kept(two, runId), after);
          } finally {
            held.go.fire();
            await first.catch(() => undefined);
          }
          assert.deepEqual(shop.placed, ["order-1"]);
        },
      );
    }

    /*
     * The next caller has the lease and has not written anything yet. So the
     * journal is still as the late one knows it, and only the store can tell
     * that the run is not its own any more.
     */
    await t.test("is not written to once another caller holds it", async () => {
      const runId = "fenced";
      const shop = counter();
      const [answered, claimed] = [gate(), gate()];
      const sees = shop.seenBy();
      const first = call(one, runId, {
        ...sees,
        place: async () => {
          const order = await sees.place();
          await answered.pass();
          return order;
        },
      });
      await until(answered.reached.fired, first, "it was not held");
      await leasesEnd(backend);
      const second = call(
        haltedAfter(two, (name) => name === "claim", claimed.pass),
        runId,
        shop.seenBy(),
      );
      try {
        await until(claimed.reached.fired, second, "it took no lease");
        const before = await kept(one, runId);
        answered.go.fire();
        await assert.rejects(first, JournalConflict);
        assert.deepEqual(await kept(one, runId), before);
      } finally {
        answered.go.fire();
        claimed.go.fire();
        await Promise.allSettled([first, second]);
      }
      assert.deepEqual(await second, success);
      assert.deepEqual(shop.placed, ["order-1"]);
      assert.equal((await kept(one, runId)).order, "order-1");
    });

    /* The lease a late caller gives up is its own, not the next one's. */
    for (const outage of [false, true]) {
      const runId = outage ? "wakes-to-an-outage" : "wakes";
      await t.test(
        `stays with the next caller when the late one ${outage ? "meets an outage" : "is refused"}`,
        async () => {
          const shop = counter();
          const [stuck, working] = [gate(), gate()];
          let out = false;
          const store: AsyncCeremonyStore = {
            transaction: async (work) => {
              if (out) {
                out = false;
                throw new Error("Persistence connection unavailable");
              }
              return one.transaction(work);
            },
            close: () => one.close(),
          };
          const first = call(
            haltedAfter(store, putsStep("begin"), stuck.pass),
            runId,
            shop.seenBy(),
          );
          await until(stuck.reached.fired, first, "it was not held");
          await leasesEnd(backend);
          const second = call(two, runId, shop.seenBy({ placing: working }));
          try {
            await until(working.reached.fired, second, "it did not go on");
            out = outage;
            stuck.go.fire();
            const [late] = await Promise.allSettled([first]);
            assert.equal(late.status, "rejected");
            assert.ok(
              outage || late.reason instanceof JournalConflict,
              String(late.reason),
            );
            const before = await kept(two, runId);
            assertBusy(await call(one, runId, shop.seenBy()), Date.now);
            assert.deepEqual(await kept(two, runId), before);
          } finally {
            stuck.go.fire();
            working.go.fire();
            await Promise.allSettled([first, second]);
          }
          assert.deepEqual(await second, success);
          assert.deepEqual(shop.placed, ["order-1"]);
        },
      );
    }

    await t.test("is taken over by one of many", async () => {
      for (let round = 0; round < 5; round += 1) {
        const runId = `many-${round}`;
        const shop = counter();
        const held = gate();
        const first = call(
          haltedAfter(one, putsStep("begin"), held.pass),
          runId,
          shop.seenBy(),
        );
        await until(held.reached.fired, first, "it was not held");
        await leasesEnd(backend);
        const working = gate();
        const others = Array.from({ length: 6 }, (_, n) =>
          call(
            backend.stores[n % 2]!,
            runId,
            shop.seenBy({ placing: working }),
          ),
        );
        try {
          await until(
            working.reached.fired,
            Promise.allSettled(others),
            "nobody went on",
          );
        } finally {
          working.go.fire();
        }
        const ends = await Promise.allSettled(others);
        let won = 0;
        for (const end of ends) {
          if (end.status === "rejected") {
            assert.ok(end.reason instanceof JournalConflict, end.reason);
          } else if (end.value.status === "success") won += 1;
          else assertBusy(end.value, Date.now);
        }
        assert.ok(won > 0, "nobody ended the run");
        assert.deepEqual(shop.placed, ["order-1"]);
        held.go.fire();
        await endOfLate(first);
        assert.deepEqual(shop.placed, ["order-1"]);
      }
    });

    /* A caller that fails and lives gives the run up at once. */
    await t.test("is given up by a caller that fails", async () => {
      const shop = counter();
      let failed = 0;
      const store = around(one, async (name, make, args) => {
        if (failed === 0 && isStep(entryIn(name, args), "end")) {
          failed += 1;
          throw new Error("Persistence operation unavailable");
        }
        return make();
      });
      await assert.rejects(
        call(store, "failed", shop.seenBy()),
        /Persistence operation unavailable/,
      );
      assert.equal(failed, 1);
      assert.equal(await running(backend), 0);
      assert.deepEqual(await call(two, "failed", shop.seenBy()), success);
      assert.deepEqual(shop.placed, ["order-1"]);
    });

    /*
     * A person takes their time, and the answer may come in anywhere. A lease
     * that still ran would also make the store refuse a backup.
     */
    await t.test("is held by nobody while it waits for a person", async () => {
      const confirming = defineCeremony({
        id: "leased-confirming",
        title: "confirming",
        facts: {
          code: fact({ description: "A code is made.", value: of<string>() }),
          consent: fact({
            description: "Somebody agreed.",
            value: of(z.string()),
            observable: true,
          }),
        },
        operators: {
          make: operator({
            description: "",
            establishes: ["code"],
            actor: "machine",
            idempotent: true,
            attempts: 2,
            outcomes: { made: established("") },
          }),
          ask: operator({
            description: "",
            establishes: ["consent"],
            requires: ["code"],
            actor: "human",
            idempotent: true,
            attempts: 2,
            outcomes: { agreed: established("") },
            interface: {
              title: "Agree",
              body: "Do you agree?",
              actions: [
                {
                  id: "yes",
                  label: "Yes",
                  outcome: "agreed",
                  emphasis: "primary",
                },
              ],
            },
          }),
        },
        goal: ["consent"],
      }) as unknown as Ceremony;
      const runId = "person";
      let consent: string | undefined;
      const ask = (
        store: AsyncCeremonyStore,
        answer?: Parameters<typeof advance>[2],
      ): Promise<RunStatus> =>
        advance(
          confirming,
          {
            runId,
            journal: journalOf(store, runId),
            vault: vaultOf(store, runId),
            adapters: {
              probes: {
                consent: async () =>
                  consent === undefined
                    ? { held: false }
                    : { held: true, value: consent },
              },
              operators: {
                make: async () => ({
                  outcome: "made",
                  values: { code: "1234" },
                }),
              },
            } as never,
          },
          answer,
        );
      const asked = await ask(one);
      assert.ok(asked.status === "awaiting", asked.status);
      assert.equal(await running(backend), 0);
      // Also not by whoever looks at it again.
      assert.deepEqual(await ask(two), asked);
      assert.equal(await running(backend), 0);
      const { requestId } = asked.request;
      consent = "me";
      assert.deepEqual(
        await ask(two, { requestId, action: "yes", values: { consent } }),
        success,
      );
      assert.equal(await running(backend), 0);
    });
  });
}
