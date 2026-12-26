/**
 * Where the values of a run may be read: in the vault, with its keys, and nowhere
 * else. Not in the database, whoever has its files, nor in an error or a log. And
 * once the run has ended, only the facts it holds are there at all.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import { storeJournal, storeVault } from "../../src/kernel/store/index.js";
import type {
  AsyncCeremonyStore,
  RecordKey,
} from "../../src/server/persistence/index.js";
import type { Vault } from "../../src/kernel/index.js";
import { handOver, handOverAtEveryWrite } from "../kernel/world.js";
import { around, onPostgres, onSqlite, type Backend } from "./backends.js";

const tenant = "tenant";

const newMark = () => `mark-${randomBytes(12).toString("hex")}`;

/** `text` as it reads in base64, wherever in the encoded bytes it begins. */
function inBase64(text: Buffer): string[] {
  return [0, 1, 2].map((before) => {
    const encoded = Buffer.concat([Buffer.alloc(before), text]).toString(
      "base64",
    );
    // The digits at both ends also depend on what is beside the text.
    const from = Math.ceil((before * 4) / 3);
    const to = Math.floor(((before + text.length) * 4) / 3);
    return encoded.slice(from, to);
  });
}

/** The ways `text` may be written down without a key. */
function spellings(text: string): Map<string, Buffer> {
  const plain = Buffer.from(text);
  const ways = new Map<string, Buffer>([
    ["plain", plain],
    ["UTF-16", Buffer.from(text, "utf16le")],
  ]);
  const add = (how: string, digits: string) => {
    ways.set(how, Buffer.from(digits));
    // The rows are read with bytes in hexadecimal, and may hold any of these.
    ways.set(
      `${how}, as bytes`,
      Buffer.from(Buffer.from(digits).toString("hex")),
    );
  };
  add("hexadecimal", plain.toString("hex"));
  add("HEXADECIMAL", plain.toString("hex").toUpperCase());
  inBase64(plain).forEach((digits, at) => add(`base64 at ${at}`, digits));
  return ways;
}

/** Digests anyone can make: enough to know a short value again. */
function digests(value: unknown): Map<string, Buffer> {
  const ways = new Map<string, Buffer>();
  const texts = [
    JSON.stringify(value),
    ...(typeof value === "string" ? [value] : []),
  ];
  for (const text of texts) {
    for (const algorithm of ["sha256", "sha1", "md5"]) {
      const digest = createHash(algorithm).update(text).digest();
      for (const [how, bytes] of [
        ["bytes", digest],
        ["hexadecimal", Buffer.from(digest.toString("hex"))],
        ["base64", Buffer.from(digest.toString("base64").replace(/=+$/, ""))],
      ] as const) {
        ways.set(`${algorithm} of a value in ${how}`, bytes);
      }
    }
  }
  return ways;
}

/** How any of `ways` is found in `places`. */
const foundIn = (
  places: readonly Buffer[],
  ways: ReadonlyMap<string, Buffer>,
): string[] =>
  [...ways].flatMap(([how, bytes]) =>
    places.some((place) => place.includes(bytes)) ? [how] : [],
  );

/** The store, with the key of every record it is given noted in `keys`. */
const noting = (store: AsyncCeremonyStore, keys: Map<string, RecordKey>) =>
  around(store, (name, call, args) => {
    const key = args[0] as RecordKey;
    if (name === "put") keys.set(JSON.stringify(key), key);
    return call();
  });

/** What the store has under these keys, opened. */
const records = (store: AsyncCeremonyStore, keys: Iterable<RecordKey>) =>
  store.transaction(async (tx) => {
    const found: string[] = [];
    for (const key of keys) {
      const record = await tx.get(key);
      if (record !== undefined) found.push(JSON.stringify(record.value));
    }
    return found;
  });

/** Everything said on the console until the test ends. */
function listening(t: TestContext): string[] {
  const said: string[] = [];
  for (const method of [
    "log",
    "info",
    "warn",
    "error",
    "debug",
    "trace",
  ] as const) {
    t.mock.method(console, method, (...given: unknown[]) => {
      said.push(given.map((each) => inspect(each, { depth: 9 })).join(" "));
    });
  }
  return said;
}

/** All an error says, also of what caused it. */
const all = (error: unknown): string =>
  `${String(error)} ${(error as Error).stack} ${inspect(error, { depth: 9, showHidden: true })}`;

async function rejection(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  return undefined;
}

for (const open of [onSqlite, onPostgres]) {
  test(`the values of a run on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend: Backend = await open(t);
    const [one, two] = backend.stores;

    await t.test("would be found if they were kept unsealed", async () => {
      const mark = newMark();
      const value = { deep: [`${mark} 1`] };
      const text = Buffer.from(JSON.stringify(value));
      await backend.run("CREATE TABLE unsealed (value TEXT NOT NULL)");
      for (const written of [
        text.toString(),
        text.toString("hex"),
        text.toString("base64"),
        createHash("sha256").update(text).digest("hex"),
      ]) {
        await backend.run(`INSERT INTO unsealed VALUES ('${written}')`);
      }
      for (const places of [await backend.files(), [await backend.rows()]]) {
        const found = foundIn(places, spellings(mark));
        assert.ok(found.includes("plain"));
        assert.ok(found.includes("hexadecimal"));
        assert.ok(found.some((how) => how.startsWith("base64")));
        assert.deepEqual(foundIn(places, digests(value)), [
          "sha256 of a value in hexadecimal",
        ]);
      }
      await backend.run("DROP TABLE unsealed");
    });

    await t.test("are nowhere in the database at any moment", async (t) => {
      const said = listening(t);
      const mark = newMark();
      const ways = spellings(mark);
      const keys = new Map<string, RecordKey>();
      const kept = { staged: 0, page: 0, facts: 0 };
      let writes = 0;
      let opened = 0;
      const vault = (): Vault => {
        const inner = storeVault(noting(one, keys), { tenant, vault: "own" });
        return {
          ...inner,
          put: (name, value, over) => {
            const kind = name.startsWith("#staged")
              ? "staged"
              : name.startsWith("#page")
                ? "page"
                : "facts";
            if (JSON.stringify(value).includes(mark)) kept[kind] += 1;
            return inner.put(name, value, over);
          },
        };
      };
      const run = await handOver({
        mark,
        journal: () => storeJournal(two, { tenant, runId: "run" }),
        vault,
        wrote: async () => {
          writes += 1;
          assert.deepEqual(foundIn([await backend.rows()], ways), []);
          // A PostgreSQL server has a hundred megabytes of files.
          if (open === onSqlite || writes % 8 === 0) {
            assert.deepEqual(foundIn(await backend.files(), ways), []);
          }
          const found = await records(two, keys.values());
          opened += found.filter((text) => text.includes(mark)).length;
        },
      });
      // They were there all the same, for who has the keys.
      assert.ok(opened > writes, `${opened} values in ${writes} writes`);
      for (const [kind, count] of Object.entries(kept)) {
        assert.ok(count > 0, `no value was kept as ${kind}`);
      }
      const places = [...(await backend.files()), await backend.rows()];
      assert.deepEqual(foundIn(places, ways), []);
      for (const value of run.given) {
        assert.deepEqual(foundIn(places, digests(value)), []);
      }
      assert.deepEqual(said, []);
    });

    await t.test(
      "are the facts it holds and no others once it has ended",
      async () => {
        await handOverAtEveryWrite((run) => {
          const mark = newMark();
          const keys = new Map<string, RecordKey>();
          let calls = 0;
          const next = () => ((calls += 1) % 2 === 0 ? one : two);
          return {
            mark,
            journal: () => storeJournal(next(), { tenant, runId: `at-${run}` }),
            vault: () =>
              storeVault(noting(next(), keys), { tenant, vault: `at-${run}` }),
            ended: async (facts) => {
              const left = await records(one, keys.values());
              const held = Object.values(facts);
              assert.equal(
                left.length,
                held.length,
                `${left.length} records of ${held.length} facts`,
              );
              for (const value of held) {
                const text = JSON.stringify(value).slice(1, -1);
                const those = left.filter((record) => record.includes(text));
                assert.ok(those.length > 0, "a fact is not in the store");
              }
            },
          };
        });
      },
    );

    await t.test("are in no error and no log", async (t) => {
      const said = listening(t);
      const mark = newMark();
      const errors: unknown[] = [];
      const vault = storeVault(one, { tenant, vault: "errors" });
      await vault.put("token", { token: `${mark} kept` });

      const circle: Record<string, unknown> = { token: mark };
      circle[mark] = { [mark]: circle };
      const unkept: readonly unknown[] = [
        circle,
        { token: mark, count: 10n },
        { token: mark, at: new Date(NaN) },
        {
          token: mark,
          toJSON: () => {
            throw new Error(`cannot write ${mark}`);
          },
        },
        {
          get token() {
            throw new Error(`cannot read ${mark}`);
          },
        },
        new Map([[mark, mark]]),
      ];
      for (const [at, value] of unkept.entries()) {
        const error = await rejection(vault.put("token", value));
        // One that is not refused is kept as it is: vault.test.ts.
        if (at < 2 || at === 3 || at === 4) assert.ok(error, `value ${at}`);
        if (error !== undefined) errors.push(error);
      }
      assert.deepEqual(await vault.get("token"), { token: `${mark} kept` });

      // A store that is out, for one call of a transaction and for all of it.
      const down = new Error("Persistence operation unavailable");
      const version = await vault.version("token");
      for (const store of [
        around(one, (name, call) =>
          name === "put" || name === "delete" ? Promise.reject(down) : call(),
        ),
        {
          transaction: () => Promise.reject(down),
          close: async () => {},
        } satisfies AsyncCeremonyStore,
      ]) {
        const out = storeVault(store, { tenant, vault: "errors" });
        for (const over of [undefined, version]) {
          for (const work of [
            () => out.put("token", `${mark} new`, over),
            () => out.delete("token", over),
          ]) {
            const error = await rejection(work());
            // An outage is no refusal: the caller cannot tell what was done.
            assert.ok(
              error instanceof Error,
              "an outage was taken for an answer",
            );
            errors.push(error);
          }
        }
      }
      assert.deepEqual(await vault.get("token"), { token: `${mark} kept` });

      // A record that is opened with other keys, as after a mistaken change.
      const other = backend.another({
        current: "first",
        keys: { first: randomBytes(32) },
      });
      try {
        const closed = storeVault(other, { tenant, vault: "errors" });
        const error = await rejection(closed.get("token"));
        assert.ok(
          error instanceof Error,
          "a record was opened with other keys",
        );
        errors.push(error);
      } finally {
        await other.close();
      }
      for (const error of errors) {
        assert.ok(!all(error).includes(mark), "an error says a value");
      }
      assert.deepEqual(said, []);
    });
  });
}
