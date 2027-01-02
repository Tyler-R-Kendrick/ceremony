/**
 * The vault on a store: what a vault promises, kept by the database, and the
 * scripted runs of the kernel with their journal and their values on it.
 *
 * What a vault in memory does is the measure: whatever is asked of the one on a
 * store is asked of that too, and both have to answer alike.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import {
  memoryJournal,
  memoryVault,
  type Vault,
} from "../../src/kernel/index.js";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import { storeJournal, storeVault } from "../../src/kernel/store/index.js";
import type {
  AsyncCeremonyStore,
  Keyring,
  RecordKey,
} from "../../src/server/persistence/index.js";
import { rotateTenant } from "../../src/server/persistence/maintenance.js";
import { options } from "../kernel/support.js";
import {
  heldTo,
  scriptedRuns,
  startTally,
  unreached,
  type Journals,
  type Vaults,
} from "../kernel/world.js";
import { around, onPostgres, onSqlite, ring } from "./backends.js";

const tenant = "tenant";

/**
 * Scripted runs of the first property; each other makes three times as many. A
 * run asks its vault for far more than its journal, so there are fewer here than
 * in journal.test.ts.
 */
const runs = Math.ceil(options.numRuns / 40);

/** What changes a record, or who holds it. Everything else only looks. */
const changing = new Set(["put", "delete", "claim", "heartbeat", "cancel"]);

/** Names a run gives, and names that a careless spelling takes for another. */
const names = [
  "token",
  "Token",
  "#staged:run:token:3:owner",
  "#staged:run:token:3",
  '#page:run/1 "x"',
  'accessToken@["https://api.example/v1",null]',
  "a/b",
  "a%2Fb",
  "a_b",
  "a b",
  "\u00e9",
  "e\u0301",
  "",
  "__proto__",
  "constructor",
  `${"long".repeat(100)}1`,
  `${"long".repeat(100)}2`,
];

/** What JSON has: these come back as they were. */
const values: readonly unknown[] = [
  "text",
  "",
  "a \u0000 \u2028 \ud83d\ude00 \"'\\",
  0,
  -1.5,
  1e300,
  true,
  false,
  null,
  [],
  {},
  [[1, "two", null], { three: { four: [] } }],
  JSON.parse('{"__proto__":{"a":1},"constructor":2,"kept":false}') as unknown,
  { schemaVersion: 2, value: "nested", kept: null },
  "long ".repeat(20_000),
];

for (const open of [onSqlite, onPostgres]) {
  test(`a vault on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const { stores, another } = await open(t);
    const [one, two] = stores;
    const vaultOf = (vault: string, store = one, owner = tenant) =>
      storeVault(store, { tenant: owner, vault });

    await t.test(
      "keeps nothing at first, and has a version of it",
      async () => {
        assert.equal(await vaultOf("empty").get("token"), undefined);
        const version = await vaultOf("empty").version("token");
        assert.equal(typeof version, "string");
        assert.equal(await vaultOf("empty", two).version("token"), version);
        assert.equal(await vaultOf("empty").get("token"), undefined);
      },
    );

    await t.test("keeps every value as it was handed over", async () => {
      for (const value of values) {
        assert.equal(await vaultOf("every").put("token", value), true);
        assert.deepEqual(await vaultOf("every", two).get("token"), value);
      }
      // A field that has no value may be left out, as it is by a flow that is
      // asked for no audience.
      const value = { scopes: ["read"], audience: undefined };
      assert.equal(await vaultOf("every").put("token", value), true);
      const got = (await vaultOf("every", two).get("token")) as typeof value;
      assert.deepEqual({ ...got, audience: got.audience }, value);
    });

    await t.test("never keeps a value as another one", async () => {
      const circle: Record<string, unknown> = {};
      circle.itself = circle;
      const others: readonly unknown[] = [
        NaN,
        Infinity,
        10n,
        new Date(0),
        new Map([["a", 1]]),
        new Uint8Array([1, 2]),
        Symbol("a"),
        () => 1,
        [undefined, 1],
        // What JSON would drop without a word.
        Object.assign([1, 2], { more: 3 }),
        Object.assign([1, 2], { [Symbol("a")]: 3 }),
        { one: 1, [Symbol("a")]: 3 },
        { deep: [{ at: new Date(0) }] },
        circle,
      ];
      const vault = vaultOf("others");
      for (const value of others) {
        await vault.put("token", "before");
        const version = await vault.version("token");
        const kept = await vault.put("token", value).then(
          () => true,
          (error: unknown) => {
            assert.ok(error instanceof TypeError, String(error));
            assert.match(error.message, /keeps only values that JSON has/);
            assert.equal(error.cause, undefined);
            return false;
          },
        );
        const got = await vaultOf("others", two).get("token");
        if (kept) {
          assert.ok(isDeepStrictEqual(got, value), `${typeof value} changed`);
        } else {
          assert.equal(got, "before");
          assert.equal(await vault.version("token"), version);
        }
      }
    });

    await t.test("answers every call as a vault in memory does", async () => {
      const seen = { stale: 0, over: 0, nothing: 0, gone: 0 };
      const call = fc.record({
        name: fc.nat({ max: names.length - 1 }),
        value: fc.option(fc.nat({ max: values.length - 2 }), {
          nil: undefined,
          freq: 2,
        }),
        /** Which of the versions the name has had, from the last one back. */
        over: fc.option(fc.nat({ max: 4 }), { nil: undefined, freq: 4 }),
      });
      await fc.assert(
        fc.asyncProperty(
          // Few names, so that each of them changes often.
          fc.uniqueArray(fc.nat({ max: names.length - 1 }), {
            minLength: 3,
            maxLength: 3,
          }),
          fc.array(call, { minLength: 1, maxLength: 15 }),
          async (some, calls) => {
            const id = randomUUID();
            const problems: string[] = [];
            const inMemory = new Map<string, unknown>();
            let turn = 0;
            const vault = heldTo(
              memoryVault(inMemory),
              () => vaultOf(id, stores[(turn += 1) % 2]),
              (what) => problems.push(what),
            );
            const chosen = some.map((at) => names[at] as string);
            const had = new Map<string, string[]>();
            const look = async (): Promise<void> => {
              for (const name of chosen) {
                await vault.get(name);
                const version = await vault.version(name);
                const before = had.get(name) ?? [];
                if (before[0] !== version) before.unshift(version);
                had.set(name, before);
              }
              assert.deepEqual(problems, []);
            };
            await look();
            for (const { name: at, value, over } of calls) {
              const name = chosen[at % chosen.length] as string;
              const versions = had.get(name) as string[];
              const version =
                over === undefined
                  ? undefined
                  : versions[over % versions.length];
              if (over !== undefined) {
                seen[version === versions[0] ? "over" : "stale"] += 1;
              }
              if (value === undefined) {
                seen[inMemory.has(name) ? "gone" : "nothing"] += 1;
                await vault.delete(name, version);
              } else {
                await vault.put(name, values[value], version);
              }
              await look();
            }
          },
        ),
        {
          seed: options.seed,
          numRuns: Math.ceil(options.numRuns / 10),
          endOnFailure: true,
        },
      );
      for (const [kind, count] of Object.entries(seen)) {
        assert.ok(count > 0, `no call of the kind "${kind}"`);
      }
    });

    await t.test(
      "makes one of the changes that race over one version",
      async () => {
        for (let round = 0; round < 8; round += 1) {
          for (const start of ["never", "gone", "there"] as const) {
            const id = `race-${round}-${start}`;
            if (start !== "never") await vaultOf(id).put("token", "old");
            if (start === "gone") await vaultOf(id).delete("token");
            const over = await vaultOf(id).version("token");
            // Deleting nothing is no change, so only values race for a free name.
            const deletes = (n: number) => start === "there" && n % 3 === 2;
            const done = await Promise.all(
              Array.from({ length: 6 }, (_, n) => {
                const vault = vaultOf(id, stores[n % 2]);
                return deletes(n)
                  ? vault.delete("token", over)
                  : vault.put("token", `caller ${n}`, over);
              }),
            );
            assert.equal(done.filter(Boolean).length, 1, id);
            const winner = done.indexOf(true);
            assert.equal(
              await vaultOf(id).get("token"),
              deletes(winner) ? undefined : `caller ${winner}`,
            );
          }
        }
      },
    );

    await t.test("makes every change that is told no version", async () => {
      for (let round = 0; round < 8; round += 1) {
        const id = `all-${round}`;
        const done = await Promise.all(
          Array.from({ length: 9 }, (_, n) => {
            const vault = vaultOf(id, stores[n % 2]);
            return n % 3 === 0
              ? vault.delete("token")
              : vault.put("token", `caller ${n}`);
          }),
        );
        assert.deepEqual(new Set(done), new Set([true]));
        assert.equal(await vaultOf(id).put("token", "last"), true);
        assert.equal(await vaultOf(id, two).get("token"), "last");
      }
    });

    /*
     * A vault may look before it writes, but what it saw may be old by then.
     * Here a caller is shown everything as it was before another one came, until
     * it asks the database for a change.
     */
    await t.test("is refused by the database, not only by a look", async () => {
      type Change = (vault: Vault, over?: string) => Promise<boolean>;
      const put: Change = (vault, over) => vault.put("token", "mine", over);
      const drop: Change = (vault, over) => vault.delete("token", over);
      const theirs = async (vault: Vault): Promise<void> => {
        await vault.put("token", "theirs");
      };
      const back = async (vault: Vault): Promise<void> => {
        await vault.put("token", "theirs");
        await vault.delete("token");
      };
      const over = async (vault: Vault): Promise<void> => {
        await vault.delete("token");
        await vault.put("token", "old");
      };
      const cases = [
        ["never", put, theirs],
        ["never", put, back],
        ["never", drop, theirs],
        ["gone", put, theirs],
        ["gone", put, back],
        ["gone", drop, theirs],
        ["there", put, theirs],
        ["there", put, over],
        ["there", put, back],
        ["there", drop, theirs],
        ["there", drop, over],
        ["there", drop, back],
      ] as const;
      for (const [at, [start, change, other]] of cases.entries()) {
        const id = `stale-${at}`;
        if (start !== "never") await vaultOf(id).put("token", "old");
        if (start === "gone") await vaultOf(id).delete("token");
        const seen = new Map<string, unknown>();
        let stale = false;
        let asked = 0;
        const late = vaultOf(
          id,
          around(two, async (name, call, args) => {
            if (changing.has(name)) {
              asked += 1;
              stale = false;
              return call();
            }
            const key = JSON.stringify([name, args]);
            if (stale && seen.has(key)) return seen.get(key);
            const answer = await call();
            seen.set(key, answer);
            return answer;
          }),
        );
        await late.get("token");
        const version = await late.version("token");
        await other(vaultOf(id));
        const [value, now] = [
          await vaultOf(id).get("token"),
          await vaultOf(id).version("token"),
        ];
        asked = 0;
        stale = true;
        assert.equal(await change(late, version), false, `case ${at}`);
        assert.ok(asked > 0, `case ${at}: the database was never asked`);
        assert.equal(await vaultOf(id).get("token"), value, `case ${at}`);
        assert.equal(await vaultOf(id).version("token"), now, `case ${at}`);
      }
    });

    await t.test("has one winner whenever another caller comes", async () => {
      for (const start of ["never", "gone", "there"] as const) {
        for (const drops of [false, true]) {
          if (drops && start !== "there") continue;
          // The other comes just before the transaction numbered `at`.
          for (let at = 0, came = true; came; at += 1) {
            assert.ok(at < 20, "a change makes transactions without end");
            const id = `between-${start}-${drops}-${at}`;
            if (start !== "never") await vaultOf(id).put("token", "old");
            if (start === "gone") await vaultOf(id).delete("token");
            const over = await vaultOf(id).version("token");
            let count = 0;
            let theirs = false;
            came = false;
            const interrupted: AsyncCeremonyStore = {
              transaction: async (work) => {
                if (count++ === at) {
                  came = true;
                  theirs = await vaultOf(id).put("token", "theirs", over);
                }
                return two.transaction(work);
              },
              close: () => two.close(),
            };
            const vault = vaultOf(id, interrupted);
            const mine = drops
              ? await vault.delete("token", over)
              : await vault.put("token", "mine", over);
            assert.notEqual(mine, theirs, id);
            const left = drops ? undefined : "mine";
            assert.equal(
              await vaultOf(id).get("token"),
              theirs ? "theirs" : left,
              id,
            );
          }
        }
      }
    });

    await t.test(
      "is one owner's, and each name's in it is its own",
      async () => {
        const owners = [
          ["tenant", "own"],
          ["tenant", "own:1"],
          ["tenant", "own/1"],
          ["tenant", "OWN"],
          ["tenant:own", "1"],
          ["other", "own"],
        ] as const;
        // `own:1` and `token` read like `own` and `1:token` when put together.
        const all = [...names, "1:token", "1/token"];
        const places = owners.flatMap(([owner, vault]) =>
          all.map((name) => ({ owner, vault, name })),
        );
        for (const [at, { owner, vault, name }] of places.entries()) {
          const mine = vaultOf(vault, one, owner);
          assert.equal(await mine.get(name), undefined, `${vault} ${name}`);
          await mine.put(name, at);
        }
        for (const [at, { owner, vault, name }] of places.entries()) {
          assert.equal(await vaultOf(vault, two, owner).get(name), at);
        }
      },
    );

    await t.test("is no journal's, nor the host's", async () => {
      const keys: RecordKey[] = [];
      const store = around(one, (name, call, args) => {
        if (changing.has(name)) keys.push(args[0] as RecordKey);
        return call();
      });
      await vaultOf("kinds", store).put("token", "kept");
      assert.ok(keys.length > 0);
      for (const { kind } of keys) {
        assert.match(kind, /^kernel-/);
        assert.notEqual(kind, "kernel-journal");
      }
    });

    await t.test(
      "keeps its versions for a process that comes later",
      async () => {
        const first = another();
        const vault = vaultOf("later", first);
        const never = await vault.version("token");
        await vault.put("token", "one");
        const old = await vault.version("token");
        await vault.put("token", "two");
        const now = await vault.version("token");
        await vault.put("gone", "one");
        const there = await vault.version("gone");
        await vault.delete("gone");
        const gone = await vault.version("gone");
        await first.close();
        const second = another();
        try {
          const later = vaultOf("later", second);
          assert.equal(await later.get("token"), "two");
          assert.equal(await later.version("token"), now);
          assert.equal(await later.version("gone"), gone);
          for (const before of [never, old]) {
            assert.equal(await later.put("token", "late", before), false);
            assert.equal(await later.delete("token", before), false);
          }
          assert.equal(await later.put("gone", "late", there), false);
          assert.equal(await later.put("gone", "next", gone), true);
          assert.equal(await later.put("token", "three", now), true);
        } finally {
          await second.close();
        }
      },
    );

    await t.test("is found again once the keys were changed", async () => {
      const owner = "rotated";
      for (const name of names) {
        await vaultOf("keys", one, owner).put(name, `value of ${name}`);
      }
      const added: Keyring = {
        current: "second",
        keys: { ...ring.keys, second: randomBytes(32) },
      };
      const only: Keyring = {
        current: "second",
        keys: { second: added.keys.second as Uint8Array },
      };
      for (const keys of [added, only]) {
        const store = another(keys);
        try {
          const vault = vaultOf("keys", store, owner);
          for (const name of names) {
            assert.equal(await vault.get(name), `value of ${name}`);
            const version = await vault.version(name);
            const value = `value of ${name}`;
            assert.equal(await vault.put(name, value, version), true);
          }
          await rotateTenant(store, owner);
        } finally {
          await store.close();
        }
      }
    });

    await t.test(
      "in a form this version lacks is neither read nor replaced",
      async () => {
        const keys: RecordKey[] = [];
        const store = around(one, (name, call, args) => {
          if (name === "put") keys.push(args[0] as RecordKey);
          return call();
        });
        const vault = vaultOf("form");
        await vaultOf("form", store).put("token", "kept");
        const key = keys.at(-1) as RecordKey;
        const stored = () => one.transaction((tx) => tx.get<object>(key));
        const before = await stored();
        assert.ok(before);
        assert.equal(
          (before.value as { schemaVersion: number }).schemaVersion,
          1,
        );
        await one.transaction((tx) =>
          tx.put(key, { ...before.value, schemaVersion: 2 }, before.revision),
        );
        const changed = await stored();
        await assert.rejects(vault.get("token"), Error);
        await assert.rejects(vault.put("token", "new"), Error);
        await assert.rejects(vault.delete("token"), Error);
        assert.deepEqual(await stored(), changed);
      },
    );

    /*
     * A run that stores again what is there refuses another that has found out
     * more. The flow keeps with a token what it is good for, and says there that
     * it was asked for no audience.
     */
    await t.test(
      "is not written to by a run that finds what is there",
      async () => {
        const flow = asking(catalog.oauthAuthorizationCode, {
          scopes: ["read"],
        });
        const held = {
          token: "token 1",
          expiresAt: "2030-01-01T00:00:00Z",
          scope: "read",
        };
        const vault = vaultOf("same");
        const view = flow.view(vault);
        await view.put("accessToken", held);
        const find = async (runId: string) => {
          const status = await flow.advance({
            runId,
            journal: memoryJournal(),
            vault,
            adapters: {
              probes: {
                client: async () => ({ held: true, value: { clientId: "c" } }),
                accessToken: async () => ({ held: true, value: held }),
              },
              operators: {},
            } as never,
          });
          assert.equal(status.status, "success");
        };
        await find("first");
        const version = await view.version("accessToken");
        await find("second");
        assert.deepEqual(await view.get("accessToken"), held);
        assert.equal(await view.version("accessToken"), version);
      },
    );

    let run = 0;
    let ended = 0;
    /** Each call comes from the process that did not make the one before. */
    const next = (() => {
      let calls = 0;
      return () => stores[(calls += 1) % 2];
    })();
    const journals: Journals = () => {
      const runId = `scripted-${(run += 1)}`;
      return () => storeJournal(next() ?? one, { tenant, runId });
    };
    const vaults: Vaults = () => {
      const id = `scripted-${run}`;
      const written = new Map<string, RecordKey>();
      const open = () =>
        vaultOf(
          id,
          around(next() ?? one, (name, call, args) => {
            const key = args[0] as RecordKey;
            if (name === "put") written.set(JSON.stringify(key), key);
            return call();
          }),
        );
      return {
        open,
        ended: async (kept) => {
          ended += 1;
          for (const [name, value] of kept) {
            assert.deepEqual(await open().get(name), value);
          }
          // The store has a record for each of these and for nothing else.
          const left = await one.transaction(async (tx) => {
            const records = [];
            for (const key of written.values()) {
              const record = await tx.get(key);
              if (record !== undefined) records.push(record.value);
            }
            return records;
          });
          assert.equal(
            left.length,
            kept.size,
            `${kept.size} values and ${left.length} records are left`,
          );
        },
      };
    };
    startTally();
    for (const [name, property] of Object.entries(scriptedRuns)) {
      await t.test(`carries ${name} through every disturbance`, async () => {
        await property({ runs, journals, vaults });
      });
    }
    await t.test("met every ending and disturbance", async () => {
      // Some come up once in a hundred runs, so a seed may need more of them.
      for (let more = 1; more <= 40 && unreached().length > 0; more += 1) {
        const seed = options.seed + more;
        for (const property of Object.values(scriptedRuns)) {
          await property({ runs, seed, journals, vaults });
        }
      }
      assert.deepEqual(unreached(), []);
      assert.ok(ended >= 10 * runs, `only ${ended} runs ended`);
    });
  });
}
