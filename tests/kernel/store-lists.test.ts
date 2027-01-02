/**
 * Work that no lease covers may be tried by any number of callers, and each may
 * die once it has staged something: a value found missing, and the answer to a
 * page. Whoever goes on finds all of it, also where the run takes another way.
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
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type JournalEntry,
  type ProbeContext,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { sameKept } from "../../src/kernel/run.js";
import { handOver } from "./world.js";

const staged = (values: ReadonlyMap<string, unknown>) =>
  [...values.keys()].filter((name) => name.startsWith("#staged"));

const never = () => new Promise<never>(() => {});

test("three processes that die one after the other leave nothing staged", async () => {
  const left: string[] = [];
  let dead = 0;
  // From write 30 on the first one is near the value it finds missing.
  for (let first = 30; first < 42; first += 1) {
    for (let second = 0; second < 8; second += 1) {
      for (let third = 0; third < 8; third += 1) {
        for (const made of [false, true]) {
          const values = new Map<string, unknown>();
          const entries: JournalEntry[] = [];
          const run = await handOver({
            mark: "value",
            journal: () => memoryJournal(entries),
            vault: () => memoryVault(values),
            dies: [first, second, third].map((at) => ({ at, made })),
          });
          if (run.died === 3) dead += 1;
          left.push(...staged(values));
        }
      }
    }
  }
  assert.ok(dead > 500, `only ${dead} runs with three deaths`);
  assert.deepEqual(left, []);
});

/** A page shows a key that only the vault has, and asks for a name. */
const naming = defineCeremony({
  id: "naming",
  title: "naming",
  facts: {
    key: fact({ description: "", value: of<string>(), longest: 10 }),
    name: fact({
      description: "",
      value: of<string>(z.string()),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["key"],
      actor: "machine",
      idempotent: true,
      attempts: 4,
      outcomes: { made: established("") },
    }),
    ask: operator({
      description: "",
      establishes: ["name"],
      requires: ["key"],
      actor: "human",
      idempotent: true,
      attempts: 4,
      outcomes: { said: established("") },
      interface: {
        title: "Name",
        body: "What is it called?",
        shows: ["key"],
        actions: [
          { id: "ok", label: "OK", outcome: "said", emphasis: "primary" },
        ],
      },
    }),
  },
  goal: ["name"],
}) as unknown as Ceremony;

type Append = (
  entry: JournalEntry,
  append: () => Promise<void>,
) => Promise<void>;

/** One run that has begun, whose vault has a key. */
function namingRun() {
  const values = new Map<string, unknown>([["key", "kept"]]);
  const entries: JournalEntry[] = [
    { seq: 0, kind: "end", result: { kind: "custody", facts: ["key"] } },
  ];
  const vault = memoryVault(values);
  const call = (
    how: { readonly vault?: Vault; readonly append?: Append } = {},
    answer?: string,
  ): Promise<RunStatus> => {
    const journal = memoryJournal(entries);
    const append = how.append ?? ((_, write) => write());
    const begun = entries.findLastIndex(({ kind }) => kind === "begin");
    return advance(
      naming,
      {
        runId: "run",
        journal: {
          read: journal.read,
          append: (entry) => append(entry, () => journal.append(entry)),
        },
        vault: how.vault ?? vault,
        now: () => 0,
        adapters: {
          probes: {
            // What was said and taken is so, whoever looks.
            name: async ({ read }: ProbeContext) => {
              const value = await read("name");
              return value === undefined
                ? { held: false }
                : { held: true, value };
            },
          },
          operators: {
            make: async () => ({ outcome: "made", values: { key: "made" } }),
          },
        } as never,
      },
      answer === undefined
        ? undefined
        : {
            requestId: `run:ask:${begun}`,
            action: "ok",
            values: { name: answer },
          },
    );
  };
  /** A process that dies when it is about to journal the end of its work. */
  const dying = (
    end: "lost" | "act",
    how: { readonly vault?: Vault } = {},
    answer?: string,
  ): Promise<void> =>
    new Promise((died, failed) => {
      const append: Append = async (entry, write) => {
        if (entry.kind !== "end" || entry.result.kind !== end) return write();
        died();
        return never();
      };
      call({ ...how, append }, answer).then(
        () => failed(new Error("it did not die")),
        failed,
      );
    });
  /** The vault while it does not have this value. Another run brings it back. */
  const without = (gone: string): Vault => ({
    ...vault,
    get: async (of) => (of === gone ? undefined : vault.get(of)),
  });
  return { values, entries, vault, call, dying, without };
}

const claims = (entries: readonly JournalEntry[]) =>
  entries.filter(({ kind }) => kind === "claim").length;

test("what a dead caller staged for a missing value goes though the value is there again", async () => {
  const { values, entries, call, dying, without } = namingRun();
  // Each of them clears what the one before it left.
  for (let dead = 0; dead < 3; dead += 1) {
    await dying("lost", { vault: without("key") });
    assert.equal(staged(values).length, 2);
    assert.equal(claims(entries), dead);
  }
  const status = await call();
  assert.ok(status.status === "awaiting");
  assert.deepEqual(status.request.shows, { key: "kept" });
  assert.deepEqual(staged(values), []);
  assert.equal(claims(entries), 3);
  // There is nothing left to take over.
  const { length } = entries;
  assert.deepEqual(await call(), status);
  assert.equal(entries.length, length);
});

test("a process that dies while it clears such a stage leaves the rest to the next", async () => {
  // It writes the claim and drops the stage and the list.
  for (let writes = 0; writes < 3; writes += 1) {
    const { values, vault, call, dying, without } = namingRun();
    await dying("lost", { vault: without("key") });
    let made = 0;
    await new Promise<void>((died, failed) => {
      const last = async <T>(write: () => Promise<T>): Promise<T> => {
        if (made === writes) {
          died();
          return never();
        }
        made += 1;
        return write();
      };
      call({
        vault: {
          ...vault,
          put: (...given) => last(() => vault.put(...given)),
          delete: (...given) => last(() => vault.delete(...given)),
        },
        append: (_, write) => last(write),
      }).then(() => failed(new Error("it did not die")), failed);
    });
    assert.notDeepEqual(staged(values), []);
    assert.equal((await call()).status, "awaiting");
    assert.deepEqual(staged(values), [], `died after ${writes} writes`);
  }
});

test("the answers of callers that died at once are all found, and one is taken", async () => {
  const { values, vault, call, dying } = namingRun();
  assert.equal((await call()).status, "awaiting");
  // All three have looked for an earlier answer before any of them stages one.
  let waiting = 0;
  let go = (): void => {};
  const together = new Promise<void>((resolve) => (go = resolve));
  const names = ["one", "two", "three"];
  await Promise.all(
    names.map((name) => {
      let first = true;
      const version = async (of: string): Promise<string> => {
        if (first) {
          first = false;
          if ((waiting += 1) === names.length) go();
          await together;
        }
        return vault.version(of);
      };
      return dying("act", { vault: { ...vault, version } }, name);
    }),
  );
  // Each of the three stages, and the list of them.
  assert.equal(staged(values).length, 4);
  assert.equal((await call()).status, "success");
  assert.ok(names.includes(values.get("name") as string));
  assert.deepEqual(staged(values), []);
});

test("a caller that is refused takes only itself off the list", async () => {
  const { values, entries, vault, call, dying } = namingRun();
  assert.equal((await call()).status, "awaiting");
  let raced = false;
  const late = call(
    {
      vault: {
        ...vault,
        version: async (name) => {
          // One caller dies with its answer staged after this one has looked.
          if (!raced && name.startsWith("#staged")) {
            raced = true;
            await dying("act", {}, "dead");
          }
          return vault.version(name);
        },
      },
      append: async (_, write) => {
        // Another ends the request, and dies before it clears anything.
        entries.push({
          seq: entries.length,
          kind: "end",
          result: { kind: "act", operator: "ask", outcome: "#defect" },
        });
        return write();
      },
    },
    "late",
  );
  await assert.rejects(late, JournalConflict);
  assert.equal(staged(values).length, 2);
  assert.doesNotMatch(JSON.stringify([...values]), /late/);
  assert.equal((await call()).status, "awaiting");
  assert.deepEqual(staged(values), []);
});

test("a run that finds a value the vault keeps without its empty field changes nothing", async () => {
  const given = { a: [undefined, { b: undefined }], c: 1, d: undefined };
  assert.equal(sameKept({ a: [undefined, {}], c: 1 }, given), true);
  assert.equal(sameKept(given, { c: 1, a: [undefined, {}] }), true);
  assert.equal(sameKept({ a: [{}], c: 1 }, given), false);
  assert.equal(sameKept({ a: [undefined, {}] }, given), false);
  assert.equal(sameKept({ c: null }, { c: undefined }), false);
  assert.equal(sameKept([undefined], []), false);
});
