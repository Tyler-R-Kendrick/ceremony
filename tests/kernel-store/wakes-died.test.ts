/**
 * A run in the middle of its work is always woken. Whoever calls `advance` on it, a
 * pass over the outbox or a person's request, may die at any of its writes. From the
 * first `begin` of the run on, as long as it is neither over nor waiting for a person,
 * the outbox has an entry left that wakes it once the lease of the dead caller is over.
 *
 * The callers here are no passes. One that dies makes no transaction from then on, and
 * keeps its lease on the run until that runs out.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  advance,
  blocked,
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
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import {
  storeJournal,
  storeVault,
  wakeRuns,
  WAKE_TASK,
} from "../../src/kernel/store/index.js";
import { deliverContinuations } from "../../src/server/commands.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { around, onPostgres, onSqlite, type Backend } from "./backends.js";
import { gate, leasesEnd, success, until } from "./lease-driving.js";

/** How long a request is open, and how long a provider rests. */
const AFTER = 10 * LEASE_MS;

interface Kind {
  /** How many parts are made after the order, one from the other. */
  readonly parts?: number;
  /** The request of the person has a deadline. */
  readonly closes?: boolean;
}

/** A person places an order somewhere else, and its parts are fetched. */
const ordering = ({ parts = 2, closes = false }: Kind): Ceremony => {
  const names = Array.from({ length: parts }, (_, n) => `part${n}`);
  return defineCeremony({
    id: "ordering",
    title: "ordering",
    facts: {
      order: fact({
        description: "An order is placed.",
        value: of<string>(z.string()),
        observable: true,
        discoverable: true,
      }),
      ...Object.fromEntries(
        names.map((name) => [
          name,
          fact({
            description: "A part is held.",
            value: of<string>(),
            observable: true,
          }),
        ]),
      ),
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
        ...(closes ? { expires: { after: AFTER, outcome: "expired" } } : {}),
      }),
      ...Object.fromEntries(
        names.map((name, n) => [
          `fetch-${name}`,
          operator({
            description: "Fetch a part.",
            establishes: [name],
            requires: [n === 0 ? "order" : names[n - 1]!],
            actor: "machine",
            idempotent: true,
            attempts: 4,
            outcomes: {
              fetched: established("Fetched."),
              slow: retry("The shop asked the caller to slow down."),
              refused: blocked("The shop does not sell this."),
            },
          }),
        ]),
      ),
    },
    goal: [names.at(-1)!],
  } as never) as unknown as Ceremony;
};

const WRITES = new Set(["put", "delete", "claim", "heartbeat", "cancel"]);

/** The store of a process that is gone after so many more of its writes. */
function mortal(store: AsyncCeremonyStore, writes: number) {
  let left = writes;
  const all = { transactions: 0, writes: 0 };
  const process: AsyncCeremonyStore = {
    transaction: async (work) => {
      if (left <= 0) throw new Error("the process is gone");
      let wrote = false;
      const answer = await around(store, (name, call) => {
        wrote ||= WRITES.has(name);
        return call();
      }).transaction(work);
      all.transactions += 1;
      if (wrote) {
        all.writes += 1;
        left -= 1;
      }
      return answer;
    },
    close: async () => {},
  };
  return { process, all, isGone: () => left <= 0 };
}

interface Stored {
  readonly entries: readonly JournalEntry[];
  readonly over?: true;
}

/** Whether the last work of the run is a person's, and still open. */
const asksPerson = (entries: readonly JournalEntry[]): boolean => {
  const last = entries.findLast(
    ({ kind }) => kind === "begin" || kind === "end",
  );
  return (
    last?.kind === "begin" &&
    last.work.kind === "act" &&
    last.work.operator === "place"
  );
};

let runs = 0;

/** One run of a person, and passes over the outbox for nobody else. */
function hostOn(backend: Backend, kind: Kind = {}) {
  runs += 1;
  const runId = `run-${runs}`;
  // A pass goes over the whole outbox of a tenant.
  const tenant = `tenant-${runs}`;
  const subjectId = "subject";
  const actor: ActorContext = {
    tenantId: tenant,
    subjectId,
    sessionId: "outbox",
    actorKind: "system",
    capabilities: ["executor"],
  };
  const ceremony = ordering(kind);
  const last = `part${(kind.parts ?? 2) - 1}`;
  let ahead = 0;
  const [one, two] = backend.stores.map((store) =>
    around(store, async (name, call) =>
      name === "now" ? Number(await call()) + ahead : call(),
    ),
  ) as [AsyncCeremonyStore, AsyncCeremonyStore];
  const shop = {
    order: undefined as string | undefined,
    /** What it says in place of the next parts. */
    instead: [] as { outcome: string; retryAfter?: number }[],
    fetches: 0,
    held: async (): Promise<void> => {},
  };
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
          probes: new Proxy(
            {},
            {
              get: (_, name) => async () =>
                name === "order" && shop.order !== undefined
                  ? { held: true, value: shop.order }
                  : { held: false },
            },
          ),
          operators: new Proxy(
            {},
            {
              get: (_, name) => async () => {
                shop.fetches += 1;
                await shop.held();
                const part = String(name).replace("fetch-", "");
                return (
                  shop.instead.shift() ?? {
                    outcome: "fetched",
                    values: { [part]: part },
                  }
                );
              },
            },
          ),
        } as never,
      },
      answer,
    );
  let went = 0;
  const pending = async () =>
    (
      await one.transaction((tx) =>
        tx.list<{ subjectId?: string; status: string; dueAt: number }>(
          tenant,
          "outbox",
          1000,
        ),
      )
    ).filter(
      ({ value }) =>
        value.subjectId === subjectId && value.status === "pending",
    );
  const record = async (): Promise<Stored> =>
    (
      await one.transaction((tx) =>
        tx.get<Stored>({ tenant, kind: "kernel-journal", id: runId }),
      )
    )?.value ?? { entries: [] };
  const self = {
    one,
    two,
    shop,
    call,
    pending,
    record,
    went: () => went,
    now: () => Date.now() + ahead,
    wait: (ms: number) => void (ahead += ms),
    pass: (store = two, go = () => call(store)): Promise<void> =>
      deliverContinuations(
        store,
        actor,
        new Map([
          [
            WAKE_TASK,
            wakeRuns(store, tenant, () => {
              went += 1;
              return go();
            }),
          ],
        ]),
      ),
    /** The run waits for the person, whose answer this is. */
    asked: async (): Promise<HumanAnswer> => {
      const status = await call();
      assert.ok(status.status === "awaiting", `the run is ${status.status}`);
      return {
        requestId: status.request.requestId,
        outcome: "placed",
        values: { order: "order" },
      };
    },
    /** The run has begun its work, is not over, and nobody is asked for anything. */
    isMidway: async (): Promise<boolean> => {
      const { entries, over } = await record();
      return (
        over !== true &&
        entries.some(({ kind }) => kind === "begin") &&
        !asksPerson(entries)
      );
    },
    takeAway: () => vault.delete(last),
    /** The run is over, and stays as it is however long passes are made. */
    isOver: async (why: string): Promise<void> => {
      const { over, entries } = await record();
      assert.equal(
        over,
        true,
        `${why}: nobody went on with it: ${JSON.stringify(entries.at(-1))}`,
      );
      // `advance` would make this again.
      await vault.delete(last);
      const { fetches } = shop;
      self.wait(2 * AFTER);
      await self.pass();
      assert.deepEqual(await record(), { schemaVersion: 1, entries, over });
      assert.equal(shop.fetches, fetches, `${why}: it was gone on with`);
      assert.deepEqual(await pending(), [], `${why}: something is left`);
    },
  };
  return self;
}
type Host = ReturnType<typeof hostOn>;

/**
 * Nobody but passes over the outbox calls the run from now on. It has an entry that is
 * due by the time the lease of who had it is over, or when its provider has rested,
 * and one pass after that brings it to its end.
 */
async function isWoken(
  backend: Backend,
  h: Host,
  why: string,
  rest = 0,
): Promise<void> {
  const by = h.now() + rest + LEASE_MS + 1000;
  const left = await h.pending();
  assert.ok(
    left.some(({ value }) => value.dueAt <= by),
    `${why}: nothing wakes the run, which is at ${JSON.stringify(
      (await h.record()).entries.at(-1),
    )}`,
  );
  await leasesEnd(backend);
  h.wait(rest + 2 * LEASE_MS);
  await h.pass();
  const last = (await h.record()).entries.at(-1);
  if (last?.kind === "end" && last.notBefore !== undefined) {
    // It is the pass that was told to leave the provider alone.
    h.wait(rest + 1);
    await h.pass();
  }
  await h.isOver(why);
}

interface Case {
  readonly kind?: Kind;
  /** What comes before the call that dies: that call's answer, if it has one. */
  readonly before: (h: Host) => Promise<HumanAnswer | undefined | void>;
  /** How long the provider asks to be left alone. */
  readonly rest?: number;
  /** How the call ends when it lives. */
  readonly ends: RunStatus["status"];
}

const refused = { outcome: "refused" };
const cases: Readonly<Record<string, Case>> = {
  "who begins the run": {
    before: async (h) => void (h.shop.order = "order"),
    ends: "success",
  },
  "the request of a person who answers": {
    before: (h) => h.asked(),
    ends: "success",
  },
  "the same, where the request has a deadline": {
    kind: { closes: true },
    before: (h) => h.asked(),
    ends: "success",
  },
  "who is told to leave the provider alone": {
    before: async (h) => {
      h.shop.order = "order";
      h.shop.instead.push({ outcome: "slow", retryAfter: AFTER });
    },
    rest: AFTER,
    ends: "waiting",
  },
  "who calls after the provider has rested": {
    before: async (h) => {
      h.shop.order = "order";
      h.shop.instead.push({ outcome: "slow", retryAfter: AFTER });
      assert.equal((await h.call()).status, "waiting");
      h.wait(AFTER + 1);
    },
    ends: "success",
  },
  "who finds that the run has failed": {
    before: async (h) => {
      h.shop.order = "order";
      h.shop.instead.push(refused, refused, refused, refused);
    },
    ends: "failed",
  },
  "who opens a run again that was over": {
    before: async (h) => {
      h.shop.order = "order";
      assert.deepEqual(await h.call(), success);
      await h.takeAway();
    },
    ends: "success",
  },
};

const MOST = 80;

/**
 * Calls `at` with 1, 2, 3 and so on, or every `step`th from `from` on, for as long as
 * that many writes are made.
 */
async function atEachWrite(
  at: (writes: number) => Promise<boolean>,
  { from = 1, step = 1 } = {},
): Promise<void> {
  for (let writes = from; await at(writes); writes += step) {
    assert.ok(writes < MOST, "a call makes fewer writes");
  }
}

for (const open of [onSqlite, onPostgres]) {
  const on = open === onSqlite ? "SQLite" : "PostgreSQL";
  test(`a run whose caller died, on ${on}`, async (t) => {
    const backend = await open(t);

    for (const [who, { kind, before, rest, ends }] of Object.entries(cases)) {
      await t.test(`is woken wherever it was ${who}`, async () => {
        const kinds = new Set<string>();
        await atEachWrite(async (writes) => {
          const h = hostOn(backend, kind);
          const answer = (await before(h)) ?? undefined;
          const { process, isGone } = mortal(h.one, writes);
          const ended = await h.call(process, answer).catch(() => undefined);
          if (!isGone()) {
            assert.equal(ended?.status, ends);
            return false;
          }
          if (await h.isMidway()) {
            kinds.add((await h.record()).entries.at(-1)!.kind);
            await isWoken(backend, h, `after ${writes} writes`, rest);
          }
          return true;
        });
        // It has died at a step that is out, and between two steps.
        assert.ok(kinds.has("begin") && kinds.has("end"), `${[...kinds]}`);
      });
    }

    /* The second one takes over what the first has left, and is no pass either. */
    await t.test("is woken when who took it over died too", async () => {
      const last = new Set<string>();
      let deaths = 0;
      // The slower store has every fourth pair of deaths, the other one has all.
      const step = open === onSqlite ? 1 : 4;
      await atEachWrite(async (first) => {
        let isFirstGone = true;
        const at = async (second: number): Promise<boolean> => {
          const h = hostOn(backend, { parts: 1 });
          const answer = await h.asked();
          const one = mortal(h.one, first);
          await h.call(one.process, answer).catch(() => undefined);
          isFirstGone = one.isGone();
          if (!isFirstGone || !(await h.isMidway())) return false;
          await leasesEnd(backend);
          const two = mortal(h.two, second);
          await h.call(two.process).catch(() => undefined);
          if (!two.isGone()) return false;
          if (await h.isMidway()) {
            deaths += 1;
            last.add((await h.record()).entries.at(-1)!.kind);
            await isWoken(backend, h, `after ${first} and ${second} writes`);
          }
          return true;
        };
        await atEachWrite(at, { from: 1 + (first % step), step });
        return isFirstGone;
      });
      assert.ok(deaths > 0 && last.has("claim"), `${deaths}: ${[...last]}`);
    });

    /*
     * Passes find the run busy for as long as its caller lives, whose step takes many
     * leases. What wakes the run is still there when that caller dies at last.
     */
    await t.test("is woken when it had been busy for long", async () => {
      const h = hostOn(backend);
      h.shop.order = "order";
      const fetching = gate();
      h.shop.held = fetching.pass;
      const { process } = mortal(h.one, Infinity);
      let isGone = false;
      const dying: AsyncCeremonyStore = {
        ...process,
        transaction: async (work) => {
          if (isGone) throw new Error("the process is gone");
          return process.transaction(work);
        },
      };
      const first = h.call(dying);
      await until(fetching.reached.fired, first, "nothing was fetched");
      for (let more = 0; more < 4; more += 1) {
        h.wait(LEASE_MS + 1);
        await h.pass();
        const { length } = await h.pending();
        assert.ok(length === 1 || length === 2, `${length} are pending`);
      }
      assert.equal(h.shop.fetches, 1);
      isGone = true;
      fetching.go.fire();
      await assert.rejects(first, /the process is gone/);
      h.shop.held = async () => {};
      await isWoken(backend, h, "after four leases");
    });

    /*
     * A pass has gone on with the run until that waits for a person, and is about to
     * close the entries it has. The person answers just then. The entry that woke the
     * run is no use to it any more, though it is still pending.
     */
    for (const woken of ["a deadline", "a dead caller"] as const) {
      await t.test(
        `is woken when a pass woken by ${woken} was closing its entries`,
        async () => {
          let midway = 0;
          await atEachWrite(async (writes) => {
            const h = hostOn(backend, { closes: true });
            if (woken === "a deadline") {
              await h.asked();
              h.wait(AFTER + 1);
            } else {
              // It has the run, and the first look at the order is out.
              const dead = mortal(h.one, 3);
              await h.call(dead.process).catch(() => undefined);
              assert.ok(dead.isGone() && (await h.isMidway()));
              await leasesEnd(backend);
              h.wait(2 * LEASE_MS);
            }
            const closing = gate();
            const pass = h.pass(h.two, async () => {
              const status = await h.call(h.two);
              await closing.pass();
              return status;
            });
            await until(closing.reached.fired, pass, "the run was not woken");
            const answer = await h.asked();
            const { process, isGone } = mortal(h.one, writes);
            await h.call(process, answer).catch(() => undefined);
            closing.go.fire();
            await pass;
            if (!isGone()) return false;
            if (await h.isMidway()) {
              midway += 1;
              await isWoken(backend, h, `after ${writes} writes`);
            }
            return true;
          });
          assert.ok(midway > 0);
        },
      );
    }
  });

  test(`what a run leaves in the outbox, on ${on}`, async (t) => {
    const backend = await open(t);

    /** The call is made, and the entries that wait are counted after each write. */
    const most = async (
      h: Host,
      answer?: HumanAnswer,
    ): Promise<{ most: number; least: number; ended: RunStatus }> => {
      const counts: number[] = [];
      const watched: AsyncCeremonyStore = {
        transaction: async (work) => {
          const done = await h.one.transaction(work);
          if (await h.isMidway()) counts.push((await h.pending()).length);
          return done;
        },
        close: async () => {},
      };
      const ended = await h.call(watched, answer);
      assert.ok(counts.length > 0);
      return { most: Math.max(...counts), least: Math.min(...counts), ended };
    };

    for (const closes of [false, true]) {
      for (const parts of [1, 3, 9]) {
        const what = `${parts} parts${closes ? " and a deadline" : ""}`;
        await t.test(`is one or two entries for ${what}`, async () => {
          const h = hostOn(backend, { parts, closes });
          const seen = await most(h, await h.asked());
          assert.deepEqual(seen.ended, success);
          assert.ok(seen.least >= 1, "for a moment nothing would wake the run");
          assert.ok(seen.most <= 2, `${seen.most} are pending at once`);
          // That of a deadline that never came may stay until then.
          assert.ok((await h.pending()).length <= (closes ? 1 : 0));
          await h.isOver("it was over");
          assert.equal(h.went(), 0);
        });
      }
    }

    for (const ends of ["success", "failed"] as const) {
      await t.test(`is nothing once it is over by ${ends}`, async () => {
        const h = hostOn(backend);
        h.shop.order = "order";
        if (ends === "failed") {
          h.shop.instead.push(refused, refused, refused, refused);
        }
        const seen = await most(h);
        assert.equal(seen.ended.status, ends);
        assert.ok(seen.least >= 1, "for a moment nothing would wake the run");
        assert.deepEqual(await h.pending(), []);
        await h.isOver("it was over");
        assert.equal(h.went(), 0);
      });
    }

    await t.test("is nothing while it waits for a person", async () => {
      const h = hostOn(backend);
      await h.asked();
      const before = await h.record();
      h.wait(2 * LEASE_MS);
      await h.pass();
      assert.deepEqual(await h.pending(), []);
      h.wait(2 * AFTER);
      await h.pass();
      assert.deepEqual(await h.record(), before);
    });

    await t.test("costs so many transactions", async (t: TestContext) => {
      const h = hostOn(backend);
      const asking = mortal(h.one, Infinity);
      await h.call(asking.process);
      const answer = await h.asked();
      const answered = mortal(h.one, Infinity);
      assert.deepEqual(await h.call(answered.process, answer), success);
      t.diagnostic(
        `until it asks: ${JSON.stringify(asking.all)}, from the answer on: ${JSON.stringify(answered.all)}`,
      );
    });
  });
}
