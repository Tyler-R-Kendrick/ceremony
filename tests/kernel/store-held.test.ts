/**
 * A run whose journal has a lease of its own (`Journal.hold`), as one in a store
 * has. Here the lease is in memory, so that a test can end it at any moment;
 * tests/kernel-store/ has the real ones.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  JournalConflict,
  LEASE_MS,
  LeaseLost,
  memoryJournal,
  memoryVault,
  of,
  operator,
  retry,
  type Ceremony,
  type Held,
  type Journal,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";
import { handOverAtEveryWrite, leasedJournal } from "./world.js";

const NOW = 1_000_000;

/** A key that only its maker knows, and an order placed with it. */
const orders = defineCeremony({
  id: "held-orders",
  title: "orders",
  facts: {
    key: fact({ description: "", value: of<string>() }),
    order: fact({ description: "", value: of<string>(), observable: true }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["key"],
      actor: "machine",
      idempotent: true,
      attempts: 3,
      outcomes: { made: established("") },
    }),
    place: operator({
      description: "",
      establishes: ["order"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      attempts: 3,
      outcomes: { placed: established("") },
    }),
  },
  goal: ["order"],
}) as unknown as Ceremony;

function signal() {
  let fire = (): void => {};
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire: () => fire() };
}

function shop(entries: JournalEntry[] = []) {
  const values = new Map<string, unknown>();
  const lease = leasedJournal(entries);
  let made = 0;
  let order: string | undefined;
  return {
    entries,
    values,
    lease,
    made: () => made,
    staged: () => [...values.keys()].filter((name) => name.startsWith("#")),
    call: (how: { journal?: Journal; vault?: Vault } = {}) =>
      advance(orders, {
        runId: "run",
        journal: how.journal ?? lease.journal,
        vault: how.vault ?? memoryVault(values),
        now: () => NOW,
        adapters: {
          probes: {
            order: async () =>
              order === undefined
                ? { held: false }
                : { held: true, value: order },
          },
          operators: {
            make: async () => ({
              outcome: "made",
              values: { key: `key-${(made += 1)}` },
            }),
            place: async ({ values }: { values: { key: string } }) => {
              order = `order with ${values.key}`;
              return { outcome: "placed", values: { order } };
            },
          },
        } as never,
      }),
  };
}

/** The journal, with some of what a holder is given replaced. */
const holding = (
  journal: Journal,
  replace: (held: Held) => Partial<Held>,
): Journal => ({
  ...journal,
  hold: async (owner) => {
    const held = await journal.hold!(owner);
    return held && { ...held, ...replace(held) };
  },
});

/** The journal, whose holder waits for `go` before it appends such an entry. */
function stopped(
  journal: Journal,
  which: (entry: JournalEntry) => boolean,
): { journal: Journal; reached: Promise<void>; go: () => void } {
  const [reached, go] = [signal(), signal()];
  return {
    reached: reached.fired,
    go: go.fire,
    journal: holding(journal, ({ journal: { read, append } }) => ({
      journal: {
        read,
        append: async (entry) => {
          if (which(entry)) {
            reached.fire();
            await go.fired;
          }
          await append(entry);
        },
      },
    })),
  };
}

const ends =
  (kind: "act" | "lost") =>
  (entry: JournalEntry): boolean =>
    entry.kind === "end" && entry.result.kind === kind;

/** A process that is gone: it began to make the key an hour from now. */
const begun: readonly JournalEntry[] = [
  { seq: 0, kind: "end", result: { kind: "custody", facts: [] } },
  {
    seq: 1,
    kind: "begin",
    work: { kind: "act", operator: "make", attempt: 1 },
    lease: { owner: "gone", until: NOW + 3_600_000 },
  },
];

test("a caller is told to wait for the journal's own lease, whatever the entries say", async () => {
  const s = shop([...begun]);
  assert.ok(await s.lease.journal.hold!("other"));
  assert.deepEqual(await s.call(), { status: "busy", until: NOW + LEASE_MS });
  assert.deepEqual(s.entries, begun);
  assert.equal(s.values.size, 0);
  assert.equal(s.made(), 0);
  // It has the run once it holds it, though the lease in the entry goes on.
  s.lease.ends();
  assert.deepEqual(await s.call(), { status: "success", leftBehind: [] });
  assert.equal(s.made(), 1);
  assert.equal(s.lease.held(), false);
});

test("the owner in an entry is the one that held the run", async () => {
  const s = shop();
  await s.call();
  const [owner] = s.lease.owners;
  const named = s.entries.flatMap((entry) =>
    "lease" in entry && entry.lease ? [entry.lease.owner] : [],
  );
  assert.ok(named.length > 2);
  assert.deepEqual(new Set(named), new Set([owner]));
});

test("a caller that is no longer the holder when its step has begun makes no call", async () => {
  const s = shop();
  const journal = holding(s.lease.journal, () => ({
    renew: async () => {
      throw new LeaseLost();
    },
  }));
  await assert.rejects(s.call({ journal }), LeaseLost);
  assert.equal(s.made(), 0);
  assert.equal(s.entries.at(-1)?.kind, "begin");
  assert.equal(s.lease.held(), false);
});

test("a run is said to have ended only once its journal remembers that", async () => {
  const s = shop();
  const said: number[] = [];
  let out = true;
  const journal = holding(s.lease.journal, () => ({
    ended: async () => {
      // Every change is made by then: nothing is staged any more.
      assert.deepEqual(s.staged(), []);
      said.push(s.entries.length);
      if (out) throw new Error("the store is out");
    },
  }));
  await assert.rejects(s.call({ journal }), /the store is out/);
  assert.equal(s.lease.held(), false);
  out = false;
  const { length } = s.entries;
  assert.deepEqual(await s.call({ journal }), {
    status: "success",
    leftBehind: [],
  });
  assert.deepEqual(said, [length, length]);
  assert.equal(s.made(), 1);
});

test("a run that failed has ended too, and one that waits has not", async () => {
  const entries: JournalEntry[] = [];
  let ended = 0;
  const journal = holding(leasedJournal(entries).journal, () => ({
    ended: async () => {
      ended += 1;
    },
  }));
  let now = NOW;
  const rests = defineCeremony({
    id: "rests",
    title: "rests",
    facts: {
      key: fact({ description: "", value: of<string>(), observable: true }),
    },
    operators: {
      make: operator({
        description: "",
        establishes: ["key"],
        actor: "machine",
        idempotent: true,
        attempts: 2,
        outcomes: { made: established(""), slow: retry("") },
      }),
    },
    goal: ["key"],
  }) as unknown as Ceremony;
  const call = () =>
    advance(rests, {
      runId: "run",
      journal,
      vault: memoryVault(new Map()),
      now: () => now,
      adapters: {
        probes: { key: async () => ({ held: false }) },
        operators: { make: async () => ({ outcome: "slow", retryAfter: 10 }) },
      } as never,
    });
  assert.equal((await call()).status, "waiting");
  assert.equal(ended, 0);
  now += 10;
  assert.equal((await call()).status, "failed");
  assert.equal(ended, 1);
});

test("a caller that fails gives up the run and leaves no word of it in the vault", async () => {
  const s = shop();
  const journal = holding(s.lease.journal, ({ journal: { read } }) => ({
    journal: {
      read,
      append: () => Promise.reject(new Error("the store is out")),
    },
  }));
  await assert.rejects(s.call({ journal }), /the store is out/);
  assert.equal(s.lease.held(), false);
  assert.deepEqual(s.staged(), []);
});

/*
 * The next caller has read what the late one staged and is about to journal it.
 * Then the late one is refused, and nothing in the journal says yet that its
 * stage is needed.
 */
test("a stage that the next holder is about to journal stays, though its own caller is refused", async () => {
  const s = shop();
  const late = stopped(s.lease.journal, ends("act"));
  const first = s.call({ journal: late.journal });
  await late.reached;
  s.lease.ends();

  const next = stopped(s.lease.journal, ends("act"));
  const vault = memoryVault(s.values);
  let dead = false;
  const second = s.call({
    journal: next.journal,
    vault: {
      ...vault,
      // It dies between the entry and the change that stores the key.
      put: async (name, value, over) => {
        if (dead) return new Promise<never>(() => {});
        return vault.put(name, value, over);
      },
      delete: async (name, over) => {
        if (dead) return new Promise<never>(() => {});
        return vault.delete(name, over);
      },
    },
  });
  await next.reached;
  late.go();
  await assert.rejects(first, LeaseLost);
  dead = true;
  const length = s.entries.length;
  next.go();
  while (s.entries.length === length) await new Promise(setImmediate);
  void second;
  s.lease.ends();

  assert.deepEqual(await s.call(), { status: "success", leftBehind: [] });
  assert.equal(s.made(), 1, "the key was made again");
  assert.equal(s.values.get("key"), "key-1");
  assert.deepEqual(s.staged(), []);
});

/* Nobody adopts such a stage, and the next may have looked for it already. */
test("what was staged for a missing value goes with the caller that lost the run", async () => {
  const s = shop([
    { seq: 0, kind: "end", result: { kind: "custody", facts: ["key"] } },
  ]);
  const late = stopped(s.lease.journal, ends("lost"));
  const first = s.call({ journal: late.journal });
  await late.reached;
  assert.ok(s.staged().length > 0, "nothing was staged");
  s.lease.ends();
  late.go();
  await assert.rejects(first, LeaseLost);
  assert.deepEqual(s.staged(), []);
  assert.equal(s.entries.at(-1)?.kind, "end");
});

test("a lost lease is a conflict like any other to who calls", () => {
  const error = new LeaseLost();
  assert.ok(error instanceof JournalConflict);
  assert.equal(error.name, "LeaseLost");
  assert.match(error.message, /lease/);
});

test("a journal that has no lease of its own is asked for none", async () => {
  const s = shop([...begun]);
  assert.deepEqual(await s.call({ journal: memoryJournal(s.entries) }), {
    status: "busy",
    until: NOW + 3_600_000,
  });
  assert.deepEqual(s.lease.owners, []);
});

test("a run goes on from any write its holder died at, and leaves nothing staged", async () => {
  await handOverAtEveryWrite(() => {
    const values = new Map<string, unknown>();
    const lease = leasedJournal();
    return {
      journal: () => lease.journal,
      leaseEnds: async () => {
        assert.ok(lease.held(), "it died and did not hold the run");
        lease.ends();
      },
      vault: () => memoryVault(values),
      mark: "value",
      ended: async (facts) => {
        assert.equal(lease.held(), false, "the run is still held");
        assert.equal(
          [...values.keys()].filter((name) => !(name in facts)).join(),
          "",
          "left behind",
        );
      },
    };
  }, [0, 1, 2, 3, 5, 8]);
});
