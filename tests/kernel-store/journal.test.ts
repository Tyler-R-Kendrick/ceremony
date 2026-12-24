/**
 * The journal on a store. A run journaled in the store its host keeps
 * everything else in goes as it does on the journal in memory, and a writer that
 * is late is refused by the store itself.
 *
 * It opens real databases, so it is no file of tests/kernel/: the kernel's
 * mutation test runs all of those for every mutant.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  JournalConflict,
  type Journal,
  type JournalEntry,
  type JournalResult,
  type JournalWork,
} from "../../src/kernel/index.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  PostgresCeremonyStore,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../../src/server/persistence/index.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { options } from "../kernel/support.js";
import {
  scriptedRuns,
  startTally,
  unreached,
  type Journals,
} from "../kernel/world.js";

/**
 * Scripted runs of the first property; each other makes three times as many. A
 * run on a database takes much longer than one in memory, so there is one here
 * for every ten in tests/kernel/run.test.ts.
 */
const runs = Math.ceil(options.numRuns / 10);

type Kind = JournalEntry["kind"];
type Entry<K extends Kind> = Extract<JournalEntry, { kind: K }>;
type Work<K extends JournalWork["kind"]> = Extract<JournalWork, { kind: K }>;
type Result<K extends JournalResult["kind"]> = Extract<
  JournalResult,
  { kind: K }
>;

/**
 * One entry of every kind the interpreter may write, with every field it may
 * have. A kind or a field that is added to `JournalEntry` and not here is a type
 * error, and one that a scripted run writes is a failure below.
 */
const everyEntry: {
  readonly [K in Kind]: K extends "begin"
    ? {
        readonly [W in JournalWork["kind"]]: Required<
          Omit<Entry<"begin">, "work">
        > & { readonly work: Required<Work<W>> };
      }
    : K extends "end"
      ? {
          readonly [R in JournalResult["kind"]]: Required<
            Omit<Entry<"end">, "result">
          > & { readonly result: Required<Result<R>> };
        }
      : { readonly only: Required<Entry<K>> };
} = {
  begin: {
    probe: {
      seq: 0,
      kind: "begin",
      work: { kind: "probe", fact: "token" },
      lease: { owner: "one", until: 1_700_000_060_000 },
      closesAt: 1_700_000_900_000,
      page: "page-1",
    },
    act: {
      seq: 0,
      kind: "begin",
      work: { kind: "act", operator: "mint", attempt: 2 },
      lease: { owner: "two", until: 1_700_000_060_001 },
      closesAt: 1_700_000_900_001,
      page: "page-2",
    },
  },
  end: {
    probe: {
      seq: 0,
      kind: "end",
      result: { kind: "probe", fact: "token", result: "held" },
      stage: "#staged:run:token:0:one",
      lease: { owner: "one", until: 1_700_000_060_002 },
    },
    act: {
      seq: 0,
      kind: "end",
      result: { kind: "act", operator: "mint", outcome: "minted" },
      stage: "#staged:run:mint:1:two",
      lease: { owner: "two", until: 1_700_000_060_003 },
    },
    lost: {
      seq: 0,
      kind: "end",
      result: { kind: "lost", fact: "token" },
      stage: "#staged:run:token:3:one",
      lease: { owner: "one", until: 1_700_000_060_004 },
    },
    custody: {
      seq: 0,
      kind: "end",
      result: { kind: "custody", facts: ["target", "app"] },
      stage: "#staged:run:none:0:one",
      lease: { owner: "one", until: 1_700_000_060_005 },
    },
  },
  claim: {
    only: {
      seq: 0,
      kind: "claim",
      lease: { owner: "three", until: 1_700_000_060_006 },
    },
  },
};

/** The entries of `everyEntry` as one journal. */
const allEntries: readonly JournalEntry[] = Object.values(everyEntry)
  .flatMap((entries): JournalEntry[] => Object.values(entries))
  .map((entry, seq) => ({ ...entry, seq }));

/** The kinds and fields of an entry: `begin.work.act.attempt`. */
function fieldsOf(value: object, path = ""): string[] {
  const { kind, ...fields } = value as Record<string, unknown>;
  const at = kind === undefined ? path : `${path}${String(kind)}.`;
  return Object.entries(fields).flatMap(([name, field]) =>
    typeof field === "object" && field !== null && !Array.isArray(field)
      ? fieldsOf(field, `${at}${name}.`)
      : [`${at}${name}`],
  );
}

const ring = { current: "first", keys: { first: randomBytes(32) } };

interface Backend {
  readonly name: string;
  /** Two stores on one database, as two processes have. */
  readonly stores: readonly [AsyncCeremonyStore, AsyncCeremonyStore];
  /** One more, closed by who opened it. */
  readonly another: () => AsyncCeremonyStore;
}

async function onSqlite(t: TestContext): Promise<Backend> {
  const directory = await mkdtemp(join(tmpdir(), "ceremony-journal-"));
  const another = () =>
    new SQLiteCeremonyStore(join(directory, "store.sqlite"), ring);
  const stores = [another(), another()] as const;
  t.after(async () => {
    await Promise.all(stores.map((store) => store.close()));
    await rm(directory, { recursive: true, force: true });
  });
  return { name: "SQLite", stores, another };
}

async function onPostgres(t: TestContext): Promise<Backend> {
  const fixture = await postgresFixture();
  const another = () => new PostgresCeremonyStore(fixture.config, ring);
  const stores = [another(), another()] as const;
  t.after(async () => {
    await Promise.all(stores.map((store) => store.close()));
    await fixture.close();
  });
  await stores[0].migrate();
  return { name: "PostgreSQL", stores, another };
}

const tenant = "tenant";
const probing = (seq: number, fact = "token"): JournalEntry => ({
  seq,
  kind: "begin",
  work: { kind: "probe", fact },
  lease: { owner: `caller-${fact}`, until: 1_700_000_060_000 },
});

async function write(journal: Journal, length: number): Promise<void> {
  for (let seq = 0; seq < length; seq += 1) await journal.append(probing(seq));
}

/** The store, with `method` in the place of every call made of a transaction. */
function around(
  store: AsyncCeremonyStore,
  method: (
    name: string,
    call: () => Promise<unknown>,
    args: readonly unknown[],
  ) => Promise<unknown>,
): AsyncCeremonyStore {
  return {
    transaction: (work) =>
      store.transaction((tx) =>
        work(
          new Proxy(tx, {
            get(target, name: keyof AsyncTransaction & string) {
              const real = target[name] as (...given: unknown[]) => unknown;
              return (...args: unknown[]) =>
                method(name, async () => real.apply(target, args), args);
            },
          }),
        ),
      ),
    close: () => store.close(),
  };
}

for (const open of [onSqlite, onPostgres]) {
  test(`a journal on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const { stores, another } = await open(t);
    const [one, two] = stores;
    const journalOf = (runId: string, store = one, owner = tenant) =>
      storeJournal(store, { tenant: owner, runId });

    await t.test("holds nothing before a run has begun", async () => {
      assert.deepEqual(await journalOf("unknown").read(), []);
    });

    await t.test("keeps every kind of entry with every field", async () => {
      for (const entry of allEntries) {
        await journalOf("every").append(entry);
      }
      assert.deepEqual(await journalOf("every", two).read(), allEntries);
    });

    await t.test("keeps a field and a kind it has not heard of", async () => {
      const entries = [
        { ...allEntries[0], addedLater: { deep: [1, "two", null] } },
        { seq: 1, kind: "added-later", note: "kept" },
      ] as unknown as JournalEntry[];
      for (const entry of entries) await journalOf("later").append(entry);
      assert.deepEqual(await journalOf("later", two).read(), entries);
    });

    /** What scripted runs handed to the journal: kinds and fields. */
    const written = new Set<string>();
    let run = 0;
    const journals: Journals = () => {
      const runId = `scripted-${(run += 1)}`;
      let calls = 0;
      return () => {
        // Each call comes from the process that did not make the one before.
        const journal = journalOf(runId, stores[(calls += 1) % 2]);
        return {
          read: () => journal.read(),
          append: async (entry) => {
            for (const field of fieldsOf(entry)) written.add(field);
            await journal.append(entry);
          },
        };
      };
    };
    startTally();
    for (const [name, property] of Object.entries(scriptedRuns)) {
      await t.test(`carries ${name} through every disturbance`, async () => {
        await property({ runs, journals });
      });
    }
    await t.test("met every ending, disturbance, kind and field", async () => {
      // Some come up once in a hundred runs, so a seed may need more of them.
      for (let more = 1; more <= 10 && unreached().length > 0; more += 1) {
        const seed = options.seed + more;
        for (const property of Object.values(scriptedRuns)) {
          await property({ runs, seed, journals });
        }
      }
      assert.deepEqual(unreached(), []);
      assert.deepEqual(
        [...written].sort(),
        [...new Set(allEntries.flatMap((entry) => fieldsOf(entry)))].sort(),
      );
    });

    await t.test("refuses an entry out of turn and keeps nothing", async () => {
      const journal = journalOf("turns");
      await assert.rejects(journal.append(probing(1)), JournalConflict);
      assert.deepEqual(await journal.read(), []);
      await write(journal, 3);
      const before = await journal.read();
      assert.equal(before.length, 3);
      for (const seq of [0, 1, 2, 4, 5]) {
        await assert.rejects(
          journal.append(probing(seq, "other")),
          JournalConflict,
          `entry ${seq} of a journal of three`,
        );
        assert.deepEqual(await journal.read(), before);
      }
      await journal.append(probing(3));
      assert.equal((await journal.read()).length, 4);
    });

    await t.test("takes one of the callers that race for a turn", async () => {
      for (let round = 0; round < 10; round += 1) {
        // Both the first entry, which makes the record, and a later one.
        for (const length of [0, 2]) {
          const runId = `race-${round}-${length}`;
          await write(journalOf(runId), length);
          const callers = Array.from({ length: 6 }, (_, n) =>
            journalOf(runId, stores[n % 2]).append(
              probing(length, `caller-${n}`),
            ),
          );
          const ends = await Promise.allSettled(callers);
          const won = ends.flatMap((end, n) =>
            end.status === "fulfilled" ? [n] : [],
          );
          assert.equal(won.length, 1, `${won.length} callers got the turn`);
          for (const end of ends) {
            if (end.status === "rejected") {
              assert.ok(end.reason instanceof JournalConflict, end.reason);
            }
          }
          const entries = await journalOf(runId).read();
          assert.equal(entries.length, length + 1);
          assert.deepEqual(
            entries.at(-1),
            probing(length, `caller-${won[0]}`),
            "the entry is not the winner's",
          );
        }
      }
    });

    /*
     * The journal may look before it writes, but what it saw may be old when it
     * writes. Here a caller is shown the record as it was before another entry
     * came, until the store has refused something.
     */
    await t.test("is refused by the store, not only by a look", async () => {
      for (const length of [0, 1, 3]) {
        const runId = `stale-${length}`;
        await write(journalOf(runId), length);
        const seen = new Map<string, unknown>();
        let stale = false;
        let changes = 0;
        const late = journalOf(
          runId,
          around(two, async (name, call, args) => {
            if (name !== "get" && name !== "list") {
              if (name !== "put") return call();
              changes += 1;
              stale = false;
              return call();
            }
            const asked = JSON.stringify([name, args]);
            if (stale && seen.has(asked)) return seen.get(asked);
            const answer = await call();
            seen.set(asked, answer);
            return answer;
          }),
        );
        assert.equal((await late.read()).length, length);
        // What an append looks at is learnt from one that is out of turn.
        await assert.rejects(late.append(probing(length + 5)), JournalConflict);
        changes = 0;
        await journalOf(runId).append(probing(length, "first"));
        stale = true;
        await assert.rejects(
          late.append(probing(length, "late")),
          JournalConflict,
        );
        assert.ok(changes > 0, "the store was never asked to refuse the entry");
        const entries = await journalOf(runId).read();
        assert.equal(entries.length, length + 1);
        assert.deepEqual(entries.at(-1), probing(length, "first"));
      }
    });

    await t.test("has one winner whenever another caller comes", async () => {
      for (const length of [0, 2]) {
        // The other caller comes just before the transaction numbered `at`.
        for (let at = 0, came = true; came; at += 1) {
          assert.ok(at < 20, "an append makes transactions without end");
          const runId = `between-${length}-${at}`;
          await write(journalOf(runId), length);
          let count = 0;
          came = false;
          let other: Promise<unknown> = Promise.resolve();
          const interrupted: AsyncCeremonyStore = {
            transaction: async (work) => {
              if (count++ === at) {
                came = true;
                other = journalOf(runId).append(probing(length, "other"));
                await other.catch(() => undefined);
              }
              return two.transaction(work);
            },
            close: () => two.close(),
          };
          const [mine] = await Promise.allSettled([
            journalOf(runId, interrupted).append(probing(length, "mine")),
          ]);
          const others = await other.then(
            () => came,
            (error: unknown) => {
              assert.ok(error instanceof JournalConflict, String(error));
              return false;
            },
          );
          if (mine.status === "rejected") {
            assert.ok(mine.reason instanceof JournalConflict, mine.reason);
          }
          assert.notEqual(mine.status === "fulfilled", others);
          const entries = await journalOf(runId).read();
          assert.equal(entries.length, length + 1);
          assert.deepEqual(
            entries.at(-1),
            probing(length, others ? "other" : "mine"),
          );
        }
      }
    });

    /*
     * A caller that is refused gives up its work; one whose store is out gives
     * up its lease, so that the next need not wait for it.
     */
    await t.test("does not take an outage for a refusal", async () => {
      const journal = journalOf("outage");
      await write(journal, 2);
      const before = await journal.read();
      let out = 0;
      const store = around(two, async (name, call) => {
        if (name !== "put") return call();
        out += 1;
        throw new Error("Persistence operation unavailable");
      });
      await assert.rejects(
        journalOf("outage", store).append(probing(2)),
        (error) =>
          error instanceof Error && !(error instanceof JournalConflict),
      );
      assert.ok(out > 0);
      assert.deepEqual(await journal.read(), before);
      const unreachable = new Error("Persistence connection unavailable");
      const gone: AsyncCeremonyStore = {
        transaction: () => Promise.reject(unreachable),
        close: async () => {},
      };
      await assert.rejects(journalOf("outage", gone).read(), unreachable);
      await assert.rejects(
        journalOf("outage", gone).append(probing(2)),
        (error) =>
          error instanceof Error && !(error instanceof JournalConflict),
      );
    });

    await t.test("is one run's and one tenant's", async () => {
      const owners = [
        ["tenant", "run"],
        ["tenant", "run:1"],
        ["tenant", "run/1"],
        ["tenant", "run1"],
        ["tenant", "RUN"],
        ["tenant:run", "1"],
        ["other", "run"],
      ] as const;
      for (const [at, [owner, runId]] of owners.entries()) {
        assert.deepEqual(await journalOf(runId, one, owner).read(), []);
        await journalOf(runId, one, owner).append(probing(0, `run-${at}`));
      }
      for (const [at, [owner, runId]] of owners.entries()) {
        assert.deepEqual(await journalOf(runId, two, owner).read(), [
          probing(0, `run-${at}`),
        ]);
      }
    });

    /*
     * The host lists what it keeps by kind. A journal among its runs or
     * commands would be read as one of them.
     */
    await t.test("is kept under a kind that is the kernel's", async () => {
      const kinds = new Set<string>();
      const journal = journalOf(
        "kinds",
        around(one, (name, call, args) => {
          if (name === "put") kinds.add((args[0] as RecordKey).kind);
          return call();
        }),
      );
      await write(journal, 2);
      assert.ok(kinds.size > 0);
      for (const kind of kinds) assert.match(kind, /^kernel-/);
    });

    await t.test("is there for a process that comes later", async () => {
      const runId = `later-${randomUUID()}`;
      const first = another();
      await write(journalOf(runId, first), 2);
      await first.close();
      const second = another();
      try {
        const journal = journalOf(runId, second);
        assert.deepEqual(await journal.read(), [probing(0), probing(1)]);
        await assert.rejects(journal.append(probing(1)), JournalConflict);
        await journal.append(probing(2));
        assert.equal((await journal.read()).length, 3);
      } finally {
        await second.close();
      }
    });
  });
}
