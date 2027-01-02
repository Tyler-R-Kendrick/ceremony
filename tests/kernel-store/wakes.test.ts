/**
 * A run in a store goes on at the moments it names though nobody calls it. All
 * there is besides the run is the host's pass over its outbox,
 * `deliverContinuations`, made again and again. A pass that comes early, twice,
 * beside another one, after the run is over or while somebody has it does no
 * harm, and one that fails or dies is made up for by a later one.
 *
 * Time passes here for the clock of the store and that of the callers, each as
 * far as a test says. The last test waits instead.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  advance,
  defineCeremony,
  established,
  fact,
  LEASE_MS,
  of,
  operator,
  retry,
  unsure,
  type Ceremony,
  type HumanAnswer,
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
import type {
  AsyncCeremonyStore,
  StoredRecord,
} from "../../src/server/persistence/index.js";
import { around, onPostgres, onSqlite, type Backend } from "./backends.js";
import { leasesEnd, running, signal, success, until } from "./lease-driving.js";
import { haltedAfter, putsStep, tenant } from "./lease-run.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a person has to place the order. */
const AFTER = 10 * MINUTE;

/** A person places an order somewhere else, and a receipt is fetched for it. */
const ordering = (after: number): Ceremony =>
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
        attempts: 3,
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
        expires: { after, outcome: "expired" },
      }),
      fetch: operator({
        description: "Fetch the receipt.",
        establishes: ["receipt"],
        requires: ["order"],
        actor: "machine",
        idempotent: true,
        attempts: 4,
        outcomes: {
          fetched: established("Fetched."),
          slow: retry("The shop asked the caller to slow down."),
        },
      }),
    },
    goal: ["receipt"],
  } as never) as unknown as Ceremony;

interface Shop {
  order: string | undefined;
  /** How long it asks to be left alone, for each fetch it does not answer yet. */
  readonly slow: number[];
  fetches: number;
  probes: number;
  /** The shop holds the fetch until this ends. */
  held?: (() => Promise<void>) | undefined;
}

type Input = { runId: string; deliveryId: string };

/** The store, on whose clock `ahead` more milliseconds have passed. */
const onClock = (
  store: AsyncCeremonyStore,
  ahead: () => number,
): AsyncCeremonyStore =>
  around(store, async (name, call) =>
    name === "now" ? Number(await call()) + ahead() : call(),
  );

let subjects = 0;

/** A host with runs of its own, for one person, and nobody else's. */
function hostOn(backend: Backend, after = AFTER) {
  const subjectId = `subject-${(subjects += 1)}`;
  const actor: ActorContext = {
    tenantId: tenant,
    subjectId,
    sessionId: "outbox",
    actorKind: "system",
    capabilities: ["executor"],
  };
  const ceremony = ordering(after);
  /** What has passed since the start, for the store and for the callers. */
  const passed = { store: 0, callers: 0 };
  const stores = backend.stores.map((store) =>
    onClock(store, () => passed.store),
  ) as [AsyncCeremonyStore, AsyncCeremonyStore];
  const shops = new Map<string, Shop>();
  const shopOf = (runId: string): Shop => {
    const shop = shops.get(runId) ?? {
      order: undefined,
      slow: [],
      fetches: 0,
      probes: 0,
    };
    shops.set(runId, shop);
    return shop;
  };
  const now = () => Date.now() + passed.callers;
  const journalOf = (runId: string, store = stores[0]) =>
    storeJournal(store, { tenant, runId, subjectId });
  // The name of a vault may be of any length.
  const vaultOf = (runId: string, store = stores[0]) =>
    storeVault(store, { tenant, vault: runId });
  /** One call of `advance`, as a process that knows only the store makes it. */
  const call = (
    runId: string,
    answer?: HumanAnswer,
    store = stores[0],
    journal = journalOf(runId, store),
  ): Promise<RunStatus> => {
    const shop = shopOf(runId);
    return advance(
      ceremony,
      {
        runId,
        journal,
        vault: vaultOf(runId, store),
        now,
        adapters: {
          probes: {
            order: async () => {
              shop.probes += 1;
              return shop.order === undefined
                ? { held: false }
                : { held: true, value: shop.order };
            },
            // The shop does not say what it has sent.
            receipt: async () => {
              shop.probes += 1;
              return { held: false };
            },
          },
          operators: {
            fetch: async () => {
              shop.fetches += 1;
              await shop.held?.();
              const retryAfter = shop.slow.shift();
              return retryAfter === undefined
                ? { outcome: "fetched", values: { receipt: "receipt" } }
                : { outcome: "slow", retryAfter };
            },
          },
        } as never,
      },
      answer,
    );
  };
  /** The runs that passes have gone on with, and what they were delivered. */
  const went: string[] = [];
  const delivered: Input[] = [];
  const handlerOn = (
    store = stores[0],
    go: (runId: string) => Promise<RunStatus> = (runId) =>
      call(runId, undefined, store),
  ) => {
    const handler = wakeRuns(store, tenant, (runId) => {
      went.push(runId);
      return go(runId);
    });
    return async (input: Input): Promise<void> => {
      delivered.push(input);
      await handler(input);
    };
  };
  /** The host's pass over its outbox: the one there has always been. */
  const pass = (
    store = stores[0],
    go?: (runId: string) => Promise<RunStatus>,
    who: ActorContext = actor,
  ): Promise<void> =>
    deliverContinuations(
      store,
      who,
      new Map([[WAKE_TASK, handlerOn(store, go)]]),
    );
  /** The outbox entries about these runs, or about all of this person's. */
  const outbox = async (...runs: string[]) => {
    type Entry = { subjectId?: string; runId?: string; status?: string };
    const found: (StoredRecord<Entry> & { id: string })[] = [];
    for (let after = ""; ;) {
      const page = await stores[0].transaction((tx) =>
        tx.list<Entry>(tenant, "outbox", 100, after),
      );
      found.push(...page);
      if (page.length < 100) break;
      after = page.at(-1)!.id;
    }
    return found.filter(
      ({ value }) =>
        value.subjectId === subjectId &&
        (runs.length === 0 || runs.includes(String(value.runId))),
    );
  };
  const self = {
    actor,
    stores,
    passed,
    shopOf,
    now,
    journalOf,
    vaultOf,
    call,
    pass,
    handlerOn,
    went,
    delivered,
    outbox,
    /** Time passes for everybody. */
    wait: (ms: number): void => {
      passed.store += ms;
      passed.callers += ms;
    },
    /** All there is of a run, whoever looks: a change of any kind shows here. */
    all: async (runId: string) => {
      const { fetches, probes, slow } = shopOf(runId);
      const vault = vaultOf(runId);
      return {
        entries: await journalOf(runId).read(),
        receipt: await vault.get("receipt"),
        order: await vault.get("order"),
        outbox: await outbox(runId),
        shop: { fetches, probes, slow: [...slow] },
      };
    },
    /** How each asking of the person ended. */
    ends: async (runId: string): Promise<string[]> =>
      (await journalOf(runId).read()).flatMap((entry) =>
        entry.kind === "end" &&
        entry.result.kind === "act" &&
        entry.result.operator === "place"
          ? [entry.result.outcome]
          : [],
      ),
    /** Nothing is left to do for the run, and it is nobody's. */
    settled: async (runId: string): Promise<void> => {
      const left = (await outbox(runId)).filter(
        ({ value }) => value.status === "pending",
      );
      assert.deepEqual(left, [], "the outbox still has something for the run");
      assert.equal(await running(backend), 0, "something is still leased");
    },
    /** Passes are made, minutes apart, until the run has its receipt. */
    passUntilDone: async (runId: string): Promise<void> => {
      for (let more = 0; more < 5; more += 1) {
        self.wait(2 * LEASE_MS);
        await pass();
      }
      assert.equal(
        await vaultOf(runId).get("receipt"),
        "receipt",
        "no pass has gone on with the run",
      );
    },
  };
  return self;
}

type Awaiting = Extract<RunStatus, { status: "awaiting" }>;
function awaiting(status: RunStatus): Awaiting {
  assert.ok(status.status === "awaiting", `the run is ${status.status}`);
  return status;
}

const placed = (status: Awaiting): HumanAnswer => ({
  requestId: status.request.requestId,
  outcome: "placed",
  values: { order: "order" },
});

for (const open of [onSqlite, onPostgres]) {
  test(`a run nobody calls, on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);

    /* The person placed the order and never came back to say so. */
    await t.test("goes on when its request closes, not before", async () => {
      const h = hostOn(backend);
      awaiting(await h.call("closes"));
      h.shopOf("closes").order = "order";
      const before = await h.all("closes");
      for (const ms of [0, MINUTE, AFTER - 2 * MINUTE]) {
        h.wait(ms);
        await h.pass();
        assert.deepEqual(await h.all("closes"), before);
      }
      assert.deepEqual(h.went, []);
      h.wait(MINUTE + 1);
      await h.pass();
      assert.deepEqual(await h.ends("closes"), ["expired"]);
      assert.equal(await h.vaultOf("closes").get("receipt"), "receipt");
      assert.deepEqual(h.went, ["closes"]);
      await h.settled("closes");

      const after = await h.all("closes");
      h.wait(24 * HOUR);
      await h.pass();
      assert.deepEqual(await h.all("closes"), after);
      assert.deepEqual(h.went, ["closes"]);
    });

    await t.test("comes to its end when nobody ever answers", async () => {
      const h = hostOn(backend);
      awaiting(await h.call("alone"));
      for (let asked = 1; asked <= 3; asked += 1) {
        assert.equal((await h.ends("alone")).length, asked - 1);
        h.wait(AFTER + 1);
        await h.pass();
        assert.equal((await h.ends("alone")).length, asked);
      }
      assert.deepEqual(await h.ends("alone"), [
        "expired",
        "expired",
        "expired",
      ]);
      await h.settled("alone");
      const over = await h.all("alone");
      h.wait(24 * HOUR);
      await h.pass();
      assert.deepEqual(await h.all("alone"), over);
      assert.equal(h.went.length, 3);
      assert.equal((await h.call("alone")).status, "failed");
    });

    await t.test("goes on when its provider has had its rest", async () => {
      const h = hostOn(backend);
      const shop = h.shopOf("rests");
      shop.order = "order";
      shop.slow.push(AFTER, 2 * AFTER);
      const status = await h.call("rests");
      assert.ok(status.status === "waiting", `the run is ${status.status}`);
      assert.ok(Math.abs(status.wakeAt - h.now() - AFTER) < MINUTE);
      const before = await h.all("rests");
      h.wait(AFTER - MINUTE);
      await h.pass();
      assert.deepEqual(await h.all("rests"), before);
      h.wait(MINUTE + 1);
      await h.pass();
      assert.equal(shop.fetches, 2);
      // The rest it asked for the second time is another one.
      h.wait(AFTER);
      await h.pass();
      assert.equal(shop.fetches, 2);
      h.wait(AFTER + 1);
      await h.pass();
      assert.equal(shop.fetches, 3);
      assert.equal(await h.vaultOf("rests").get("receipt"), "receipt");
      await h.settled("rests");
    });

    /*
     * The run is over and its vault has lost the receipt since. Calling
     * `advance` on it now would ask the shop for another one.
     */
    await t.test("is left as it is once it is over", async () => {
      const h = hostOn(backend);
      const answered = awaiting(await h.call("over-by-answer"));
      assert.deepEqual(
        await h.call("over-by-answer", placed(answered)),
        success,
      );
      awaiting(await h.call("over-by-pass"));
      h.shopOf("over-by-pass").order = "order";
      const runs = ["over-by-answer", "over-by-pass"];
      const lose = () =>
        Promise.all(runs.map((run) => h.vaultOf(run).delete("receipt")));
      await h.vaultOf("over-by-answer").delete("receipt");
      const { outbox: _, ...before } = await h.all("over-by-answer");
      h.wait(AFTER + 1);
      await h.pass();
      const { outbox: __, ...after } = await h.all("over-by-answer");
      assert.deepEqual(after, before);
      for (const run of runs) await h.settled(run);
      assert.equal(await h.vaultOf("over-by-pass").get("receipt"), "receipt");

      await lose();
      const over = [await h.all(runs[0]!), await h.all(runs[1]!)];
      // Whoever delivers may not have heard that it was done, and does it again.
      assert.ok(h.delivered.some(({ runId }) => runId === "over-by-pass"));
      for (const input of [...h.delivered]) {
        await h.handlerOn(h.stores[1])(input);
      }
      await h.pass();
      assert.deepEqual([await h.all(runs[0]!), await h.all(runs[1]!)], over);
    });

    await t.test(
      "is asked once more, not twice, when woken twice",
      async () => {
        const h = hostOn(backend);
        awaiting(await h.call("twice"));
        h.wait(AFTER + 1);
        await h.pass();
        assert.deepEqual(await h.ends("twice"), ["expired"]);
        const asked = awaiting(await h.call("twice"));
        assert.equal(asked.request.attempt, 2);
        const before = await h.all("twice");
        const [input] = h.delivered;
        assert.ok(input);
        await h.handlerOn(h.stores[1])(input);
        await h.pass();
        assert.deepEqual(await h.all("twice"), before);
        // Nor is the wake-up of the second request spent.
        h.shopOf("twice").order = "order";
        h.wait(AFTER + 1);
        await h.pass();
        assert.equal(await h.vaultOf("twice").get("receipt"), "receipt");
      },
    );

    await t.test("goes on once when passes are made side by side", async () => {
      const h = hostOn(backend);
      const runs = Array.from({ length: 5 }, (_, n) => `beside-${n}`);
      for (const run of runs) awaiting(await h.call(run));
      h.wait(AFTER + 1);
      const other = hostOn(backend);
      await Promise.all([
        h.pass(h.stores[0]),
        h.pass(h.stores[1]),
        h.pass(h.stores[0]),
        // Somebody else's pass finds nothing of this person's.
        other.pass(),
      ]);
      assert.deepEqual(other.went, []);
      for (const run of runs) {
        assert.deepEqual(await h.ends(run), ["expired"], run);
        const next = awaiting(await h.call(run));
        assert.equal(next.request.attempt, 2, run);
      }
    });

    await t.test("is woken in a pass for its own person only", async () => {
      const h = hostOn(backend);
      awaiting(await h.call("owned"));
      h.wait(AFTER + 1);
      const before = await h.all("owned");
      for (const who of [
        { ...h.actor, subjectId: "someone-else" },
        { ...h.actor, tenantId: "elsewhere" },
      ]) {
        await h.pass(h.stores[0], undefined, who);
      }
      // A host that has no runs of the kernel makes its passes too.
      await deliverContinuations(
        h.stores[0],
        h.actor,
        new Map([["resume-host", async () => assert.fail("not its task")]]),
      );
      assert.deepEqual(await h.all("owned"), before);
      await h.pass();
      assert.deepEqual(await h.ends("owned"), ["expired"]);
    });

    await t.test("has nothing in the outbox when it names nobody", async () => {
      const h = hostOn(backend);
      const count = async () =>
        (
          await h.stores[0].transaction((tx) =>
            tx.list<{ runId?: string }>(tenant, "outbox", 100),
          )
        ).filter(({ value }) => value.runId === "nobodys").length;
      const journal = storeJournal(h.stores[0], { tenant, runId: "nobodys" });
      awaiting(await h.call("nobodys", undefined, h.stores[0], journal));
      assert.equal(await count(), 0);
    });

    /* The store takes 200 characters, and the run has used all of them. */
    await t.test("is woken however long its name is", async () => {
      const h = hostOn(backend);
      const run = `r:${"n".repeat(197)}`;
      const names = [`${run}a`, `${run}b`];
      for (const name of names) {
        awaiting(await h.call(name));
        h.shopOf(name).order = "order";
      }
      h.wait(AFTER + 1);
      await h.pass();
      for (const name of names) {
        assert.equal(await h.vaultOf(name).get("receipt"), "receipt");
      }
      assert.deepEqual([...h.went].sort(), names);
    });

    /* The process dies as soon as the journal has the entry. */
    for (const what of ["request", "rest"] as const) {
      await t.test(
        `goes on though who opened its ${what} died at once`,
        async () => {
          const h = hostOn(backend);
          const run = `opened-${what}`;
          const shop = h.shopOf(run);
          if (what === "rest") {
            shop.order = "order";
            shop.slow.push(AFTER);
          }
          let died = false;
          const dying = haltedAfter(
            h.stores[0],
            putsStep(what === "request" ? "begin" : "end"),
            async () => {
              died = true;
              throw new Error("the process died");
            },
          );
          await assert.rejects(h.call(run, undefined, dying), /process died/);
          assert.ok(died);
          await leasesEnd(backend);
          shop.order = "order";
          const fetches = shop.fetches;
          await h.pass();
          assert.equal(shop.fetches, fetches, "it was woken early");
          h.wait(AFTER + 1);
          await h.pass();
          assert.equal(await h.vaultOf(run).get("receipt"), "receipt");
          assert.equal(shop.fetches, fetches + 1);
        },
      );
    }

    /* Two are held, so that one of them comes first in whatever order. */
    await t.test("is woken later when somebody has it", async () => {
      const h = hostOn(backend);
      const runs = ["a-held", "m-free", "z-held"];
      for (const run of runs) {
        awaiting(await h.call(run));
        h.shopOf(run).order = "order";
      }
      for (const run of ["a-held", "z-held"]) {
        assert.ok(await h.journalOf(run, h.stores[1]).hold!("somebody"));
      }
      const before = [
        await h.journalOf("a-held").read(),
        await h.journalOf("z-held").read(),
      ];
      h.wait(AFTER + 1);
      await h.pass();
      assert.equal(await h.vaultOf("m-free").get("receipt"), "receipt");
      assert.deepEqual(
        [
          await h.journalOf("a-held").read(),
          await h.journalOf("z-held").read(),
        ],
        before,
      );
      // Whoever had them is dead, and did nothing.
      await leasesEnd(backend);
      h.wait(2 * LEASE_MS);
      await h.pass();
      for (const run of runs) {
        assert.equal(await h.vaultOf(run).get("receipt"), "receipt", run);
        await h.settled(run);
      }
    });

    /*
     * A caller that is no pass dies in the middle of the work. A run has an entry
     * for that only where somebody has made one.
     */
    await t.test(
      "is woken when who found it busy has asked for it",
      async () => {
        const h = hostOn(backend);
        const reached = new Map([
          ["asked-for", signal()],
          ["left", signal()],
        ]);
        for (const [run, { fire, fired }] of reached) {
          h.shopOf(run).order = "order";
          h.shopOf(run).held = async () => {
            fire();
            await new Promise<never>(() => {});
          };
          await until(
            fired,
            h.call(run, undefined, h.stores[1]),
            "the call did not get there",
          );
          h.shopOf(run).held = undefined;
        }
        const run = {
          tenant,
          runId: "asked-for",
          subjectId: h.actor.subjectId,
        };
        // Two callers find it busy, and neither takes the place of the other.
        for (let more = 0; more < 2; more += 1) {
          assert.equal((await h.call("asked-for")).status, "busy");
          await wakeAfterLease(h.stores[0], run);
        }
        assert.equal((await h.outbox("asked-for")).length, 2);
        h.wait(LEASE_MS - 10_000);
        await h.pass();
        assert.equal(h.went.length, 0, "it was woken early");
        await leasesEnd(backend);
        h.wait(10_001);
        await h.pass();
        assert.equal(await h.vaultOf("asked-for").get("receipt"), "receipt");
        await h.passUntilDone("asked-for");
        await h.settled("asked-for");
        assert.equal(await h.vaultOf("left").get("receipt"), undefined);
        assert.ok(!h.went.includes("left"));
      },
    );

    await t.test("is woken again when going on with it failed", async () => {
      const h = hostOn(backend);
      const runs = ["a-fails", "m-works", "z-fails"];
      for (const run of runs) {
        awaiting(await h.call(run));
        h.shopOf(run).order = "order";
      }
      h.wait(AFTER + 1);
      const tried = new Set<string>();
      // Whoever makes the pass hears of it, and the others go on all the same.
      await assert.rejects(
        h.pass(h.stores[0], async (run) => {
          tried.add(run);
          if (run !== "m-works") throw new Error("no adapters for this run");
          return h.call(run);
        }),
      );
      assert.deepEqual([...tried].sort(), runs);
      assert.equal(await h.vaultOf("m-works").get("receipt"), "receipt");
      h.wait(2 * LEASE_MS);
      await h.pass();
      for (const run of runs) {
        assert.equal(await h.vaultOf(run).get("receipt"), "receipt", run);
        await h.settled(run);
      }
    });

    /*
     * The pass has gone on with the run and dies on the way. Nobody else calls,
     * so the run would stay in the middle of its work for good.
     */
    for (const where of ["during a step", "between two steps"] as const) {
      await t.test(`goes on though a pass died ${where}`, async () => {
        const h = hostOn(backend);
        const run = `died-${where.replaceAll(" ", "-")}`;
        const shop = h.shopOf(run);
        awaiting(await h.call(run));
        shop.order = "order";
        const reached = signal();
        const forGood = async (): Promise<void> => {
          reached.fire();
          await new Promise<never>(() => {});
        };
        let halted = false;
        // After the person's step has ended the order is looked for.
        const dying = haltedAfter(
          h.stores[1],
          (name, args) =>
            where === "between two steps" &&
            !halted &&
            (halted = putsStep("end")(name, args)),
          forGood,
        );
        if (where === "during a step") shop.held = forGood;
        h.wait(AFTER + 1);
        const first = h.pass(h.stores[1], (id) => h.call(id, undefined, dying));
        await until(reached.fired, first, "the pass did not get there");
        shop.held = undefined;
        await leasesEnd(backend);
        await h.passUntilDone(run);
        assert.deepEqual(await h.ends(run), ["expired"]);
        await h.settled(run);
      });
    }

    /* By the clock of who calls the request is open for an hour yet. */
    await t.test("is woken again when its own clock is behind", async () => {
      const h = hostOn(backend);
      h.passed.callers = -HOUR;
      const asked = awaiting(await h.call("behind"));
      h.shopOf("behind").order = "order";
      const before = await h.journalOf("behind").read();
      for (let more = 0; more < 3; more += 1) {
        await h.pass();
        h.passed.store += MINUTE;
      }
      assert.deepEqual(await h.journalOf("behind").read(), before);
      assert.deepEqual(await h.call("behind"), asked);
      h.wait(AFTER);
      await h.passUntilDone("behind");
      assert.deepEqual(await h.ends("behind"), ["expired"]);
      await h.settled("behind");
    });

    await t.test("goes on by the real clock of the store", async () => {
      const after = 400;
      const h = hostOn(backend, after);
      const begun = performance.now();
      awaiting(await h.call("real"));
      h.shopOf("real").order = "order";
      while ((await h.ends("real")).length === 0) {
        assert.ok(performance.now() - begun < 20_000, "nobody woke the run");
        await delay(25);
        await h.pass();
      }
      // The two clocks are read in whole milliseconds.
      assert.ok(performance.now() - begun >= after - 2, "it was woken early");
      assert.equal(await h.vaultOf("real").get("receipt"), "receipt");
    });
  });
}
