import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  advance,
  blocked,
  defineCeremony,
  established,
  fact,
  invalidates,
  JournalConflict,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import { options } from "./support.js";

/*
 * What a vault promises.
 *
 * `version(name)` names the state of what is kept under a name, a name that
 * keeps nothing included. Every change gives the name a version it never had
 * before. A `put` or `delete` given a version makes its change only if that is
 * still the version, in one indivisible step, and answers whether it did. Given
 * none, it always makes its change.
 */

interface Comparing {
  get(name: string): Promise<unknown>;
  version(name: string): Promise<unknown>;
  put(name: string, value: unknown, over?: unknown): Promise<boolean>;
  delete(name: string, over?: unknown): Promise<boolean>;
}

function comparing(vault: Vault): Comparing {
  assert.equal(
    typeof (vault as unknown as Partial<Comparing>).version,
    "function",
    "the vault does not say which version of a value it has",
  );
  return vault as unknown as Comparing;
}

test("a vault changes a value only over the version it is told, and says whether it did", async () => {
  const vault = comparing(memoryVault());
  const none = await vault.version("key");
  assert.equal(await vault.put("key", "one", none), true);
  assert.equal(await vault.put("key", "two", none), false);
  assert.equal(await vault.delete("key", none), false);
  assert.equal(await vault.get("key"), "one");

  const one = await vault.version("key");
  assert.equal(await vault.put("key", "two", one), true);
  assert.equal(await vault.delete("key", one), false);
  assert.equal(await vault.get("key"), "two");

  const two = await vault.version("key");
  assert.equal(await vault.delete("key", two), true);
  assert.equal(await vault.get("key"), undefined);
  assert.equal(await vault.put("key", "three", two), false);
  assert.equal(await vault.get("key"), undefined);
});

test("a vault told no version makes the change whatever is there", async () => {
  const vault = comparing(memoryVault());
  assert.equal(await vault.put("key", "one"), true);
  assert.equal(await vault.put("key", "two"), true);
  assert.equal(await vault.get("key"), "two");
  assert.equal(await vault.delete("key"), true);
  assert.equal(await vault.get("key"), undefined);
});

test("a version never comes back, not for the same value and not for no value", async () => {
  const name = fc.constantFrom("a", "b");
  const change = fc.record({
    name,
    value: fc.option(fc.constantFrom("same", "other"), { nil: undefined }),
    compared: fc.boolean(),
  });
  let deletions = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(change, { minLength: 1, maxLength: 12 }),
      async (changes) => {
        const vault = comparing(memoryVault());
        const seen = { a: [] as unknown[], b: [] as unknown[] };
        const kept: Record<string, unknown> = {};
        const look = async () => {
          for (const each of ["a", "b"] as const) {
            assert.equal(await vault.get(each), kept[each]);
            const version = await vault.version(each);
            if (!Object.is(seen[each].at(-1), version) || !seen[each].length) {
              assert.ok(!seen[each].includes(version), "a version came back");
              seen[each].push(version);
            }
          }
        };
        await look();
        for (const { name, value, compared } of changes) {
          // Dropping nothing is no change, so nothing is promised of it.
          if (value === undefined && kept[name] === undefined) continue;
          if (value === undefined) deletions += 1;
          const [mine, other] = name === "a" ? ["a", "b"] : ["b", "a"];
          const before = {
            mine: seen[mine as "a"].length,
            other: seen[other as "a"].length,
          };
          const over = compared ? [await vault.version(name)] : [];
          const done =
            value === undefined
              ? await vault.delete(name, ...over)
              : await vault.put(name, value, ...over);
          assert.equal(done, true);
          kept[name] = value;
          await look();
          assert.equal(seen[mine as "a"].length, before.mine + 1);
          assert.equal(seen[other as "a"].length, before.other);
          for (const old of seen[mine as "a"].slice(0, -1)) {
            assert.equal(await vault.put(name, "late", old), false);
            assert.equal(await vault.delete(name, old), false);
          }
          await look();
        }
      },
    ),
    options,
  );
  assert.ok(deletions > 0);
});

test("of several changes over one version a vault makes one", async () => {
  const values = new Map<string, unknown>([["key", "old"]]);
  // A process that starts again puts a vault of its own on the same values.
  const vaults = [1, 2, 3, 4].map(() => comparing(memoryVault(values)));
  const over = await vaults[0]?.version("key");
  const done = await Promise.all(
    vaults.map((vault, index) =>
      index === 3 ? vault.delete("key", over) : vault.put("key", index, over),
    ),
  );
  assert.equal(done.filter(Boolean).length, 1);
  const winner = done.indexOf(true);
  assert.equal(values.get("key"), winner === 3 ? undefined : winner);
});

test("the view of a vault compares what the vault keeps", async () => {
  const vault = memoryVault();
  const flow = asking(catalog.oauthAuthorizationCode, { scopes: ["read"] });
  const view = comparing(flow.view(vault));
  const none = await view.version("accessToken");
  assert.equal(await view.put("accessToken", token("one"), none), true);
  assert.equal(await view.put("accessToken", token("two"), none), false);
  const one = await view.version("accessToken");
  await flow.view(vault).put("accessToken", token("three"));
  assert.equal(await view.put("accessToken", token("two"), one), false);
  assert.equal(
    ((await view.get("accessToken")) as { token: string }).token,
    "three",
  );
  const three = await view.version("accessToken");
  assert.equal(await view.delete("accessToken", three), true);
  assert.equal(await view.get("accessToken"), undefined);
});

/*
 * Two callers, every order.
 *
 * Whatever a caller awaits of the vault, the journal or a provider waits for
 * its turn, and one turn is indivisible.
 */

class Caller {
  private readonly queue: (() => Promise<void>)[] = [];
  private wake = (): void => {};
  private over = false;
  status: RunStatus | undefined;
  error: unknown;

  constructor(run: (caller: Caller) => Promise<RunStatus>) {
    run(this)
      .then(
        (status) => (this.status = status),
        (error: unknown) => (this.error = error),
      )
      .finally(() => {
        this.over = true;
        this.wake();
      });
  }

  turn<T>(act: () => T | Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push(async () => {
        try {
          resolve(await act());
        } catch (error) {
          reject(error);
        }
      });
      this.wake();
    });
  }

  /** The same object, each of whose methods takes a turn. */
  gated<T extends object>(target: T): T {
    return new Proxy(target, {
      get: (_, key) => {
        const member: unknown = Reflect.get(target, key);
        return typeof member === "function"
          ? (...given: unknown[]) =>
              this.turn(() => member.apply(target, given) as unknown)
          : member;
      },
    });
  }

  /** Let one turn happen. False when the caller has none left to take. */
  async step(): Promise<boolean> {
    while (this.queue.length === 0 && !this.over) {
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
    const next = this.queue.shift();
    if (next === undefined) return false;
    await next();
    return true;
  }

  async rest(): Promise<void> {
    while (await this.step());
  }
}

interface Scene {
  readonly first: (caller: Caller) => Promise<RunStatus>;
  readonly second: (caller: Caller) => Promise<RunStatus>;
  /** What happens in the world as the second caller begins. */
  readonly between?: () => void;
  readonly check: (first: Caller, second: Caller) => Promise<void>;
}

/** The second number of turns goes up by this much. One tries them all. */
const stride = Math.max(1, Math.round(1_000 / options.numRuns));

/**
 * The first caller takes some turns, the second takes some, the first goes on
 * to its end and then the second does. The first stops at everything it awaits,
 * and each time the second gets to its end once.
 */
async function everyOrder(scene: () => Promise<Scene>): Promise<void> {
  let orders = 0;
  for (let before = 0, more = true; more; before += 1) {
    for (let amid = before % stride, again = true; again; amid += stride) {
      const { first, second, between, check } = await scene();
      const one = new Caller(first);
      for (let turn = 0; turn < before; turn += 1) more = await one.step();
      between?.();
      const two = new Caller(second);
      for (let turn = 0; turn < amid; turn += 1) again = await two.step();
      await one.rest();
      await two.rest();
      orders += 1;
      try {
        await check(one, two);
      } catch (error) {
        throw new Error(
          `with ${before} turns of the first, then ${amid} of the second`,
          { cause: error },
        );
      }
    }
  }
  assert.ok(orders > 100, `only ${orders} orders`);
}

function finished(caller: Caller): RunStatus {
  if (caller.error !== undefined) throw caller.error;
  assert.ok(caller.status);
  return caller.status;
}

const flow = catalog.oauthAuthorizationCode;
const all = ["admin", "read", "write"];
const token = (name: string, scope = all.join(" ")) => ({
  token: name,
  expiresAt: "2030-01-01T00:00:00Z",
  scope,
});
const kept = (vault: Vault, scopes: readonly string[], name = "accessToken") =>
  asking(flow, { scopes }).view(vault).get(name);

/** An authorization server, what it issued, and runs of the code flow at it. */
async function server(recorded: boolean) {
  const vault = memoryVault();
  const before = recorded ? asking(flow, { scopes: all }).view(vault) : vault;
  await before.put("accessToken", token("token 1"));
  /** The scopes of each access token that is live. */
  const live = new Map<string, string>([["token 1", all.join(" ")]]);
  let refreshes = 1;
  const run =
    (runId: string, scopes: readonly string[]) =>
    (caller: Caller): Promise<RunStatus> =>
      asking(flow, { scopes }).advance({
        runId,
        journal: caller.gated(memoryJournal()),
        vault: caller.gated(vault),
        now: () => 0,
        adapters: {
          probes: {
            client: async () => ({ held: true, value: { clientId: "client" } }),
            accessToken: async (context: {
              read(name: string): Promise<unknown>;
            }) => {
              const held = (await context.read("accessToken")) as
                ReturnType<typeof token> | undefined;
              if (held === undefined) return { held: false };
              return caller.turn(() => {
                const scope = live.get(held.token);
                return scope === undefined
                  ? { held: false }
                  : { held: true, value: { ...held, scope } };
              });
            },
          },
          operators: {
            // A refresh token works once, and brings the next one.
            refresh: async (context: { values: { refreshToken: string } }) =>
              caller.turn(() => {
                if (context.values.refreshToken !== `refresh ${refreshes}`) {
                  return { outcome: "refreshRejected" };
                }
                refreshes += 1;
                live.set(`token ${refreshes}`, all.join(" "));
                return {
                  outcome: "refreshed",
                  values: {
                    accessToken: token(`token ${refreshes}`),
                    refreshToken: `refresh ${refreshes}`,
                  },
                };
              }),
          },
        } as never,
      });
  return {
    vault,
    before,
    live,
    run,
    refreshToken: () => `refresh ${refreshes}`,
  };
}

for (const recorded of [true, false]) {
  const how = `${recorded ? "with" : "without"} a record of its access`;

  test(`a finding that a token is held never brings back one that another run found gone, ${how}`, async () => {
    for (const asked of [["read"], all]) {
      await everyOrder(async () => {
        const { vault, live, run } = await server(recorded);
        return {
          first: run("first", asked),
          between: () => live.clear(),
          second: run("second", all),
          check: async (one, two) => {
            finished(one);
            // It asked after the token was revoked.
            assert.equal(finished(two).status, "awaiting");
            assert.equal(await kept(vault, []), undefined);
          },
        };
      });
    }
  });

  test(`a finding that a token is held never gives back what another run found it to have lost, ${how}`, async () => {
    for (const asked of [["read"], all]) {
      await everyOrder(async () => {
        const { vault, live, run } = await server(recorded);
        return {
          first: run("first", asked),
          between: () => live.set("token 1", "read"),
          second: run("second", ["read", "write"]),
          check: async (one, two) => {
            finished(one);
            assert.equal(finished(two).status, "awaiting");
            assert.equal(await kept(vault, ["write"]), undefined);
            assert.equal(await kept(vault, ["admin"]), undefined);
            assert.deepEqual(
              await kept(vault, ["read"]),
              token("token 1", "read"),
            );
          },
        };
      });
    }
  });

  test(`a run that needs what a token has left is never asked while another finds what it lost, ${how}`, async () => {
    await everyOrder(async () => {
      const { vault, live, run } = await server(recorded);
      live.set("token 1", "read");
      return {
        first: run("first", ["read", "write"]),
        second: run("second", ["read"]),
        check: async (one, two) => {
          assert.equal(finished(one).status, "awaiting");
          assert.equal(finished(two).status, "success");
          assert.deepEqual(
            await kept(vault, ["read"]),
            token("token 1", "read"),
          );
        },
      };
    });
  });

  test(`what a run learns of the tokens it used takes none that another run has stored since, ${how}`, async () => {
    // A refresh token with no record of its access is known to cover no scope.
    const scopes = recorded ? ["read"] : [];
    await everyOrder(async () => {
      const { vault, before, live, run, refreshToken } = await server(recorded);
      await before.put("refreshToken", refreshToken());
      live.clear();
      return {
        first: run("first", scopes),
        second: run("second", scopes),
        check: async (one, two) => {
          const ends = [finished(one).status, finished(two).status];
          assert.ok(ends.includes("success"), ends.join());
          const access = (await kept(vault, scopes)) as
            ReturnType<typeof token> | undefined;
          assert.ok(access, "the new access token is gone");
          assert.ok(live.has(access.token));
          assert.equal(
            await kept(vault, scopes, "refreshToken"),
            refreshToken(),
          );
        },
      };
    });
  });
}

/** A key no probe can see, and a file sent with it. */
const sending = defineCeremony({
  id: "sending",
  title: "sending",
  facts: {
    key: fact({ description: "", value: of<string>() }),
    file: fact({
      description: "",
      value: of<string>(),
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
      outcomes: { made: established(""), refused: blocked("") },
    }),
    send: operator({
      description: "",
      establishes: ["file"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      outcomes: { sent: established(""), badKey: invalidates(["key"], "") },
    }),
  },
  goal: ["file"],
}) as unknown as Ceremony;

/** Keys, of which the first `bad` do not work and only `most` can be made. */
function keys({ bad, most }: { bad: number; most: number }) {
  const values = new Map<string, unknown>([["key", "key 0"]]);
  const vault = memoryVault(values);
  let made = 0;
  let clock = 0;
  const works = (key: unknown): boolean =>
    typeof key === "string" && Number(key.slice("key ".length)) >= bad;
  /** The key the last file was sent with. */
  let used: string | undefined;
  /** One run, which any number of callers may take on. */
  const run = (runId: string) => {
    const journal = memoryJournal();
    let file = false;
    return (caller: Caller): Promise<RunStatus> =>
      advance(sending, {
        runId,
        journal: caller.gated(journal),
        vault: caller.gated(vault),
        now: () => clock,
        adapters: {
          probes: {
            file: async () =>
              caller.turn(() =>
                file ? { held: true, value: "file" } : { held: false },
              ),
          },
          operators: {
            make: async () =>
              caller.turn(() => {
                if (made === most) return { outcome: "refused" };
                made += 1;
                return { outcome: "made", values: { key: `key ${made}` } };
              }),
            send: async ({ values: { key } }: { values: { key: string } }) =>
              caller.turn(() => {
                if (!works(key)) return { outcome: "badKey" };
                file = true;
                used = key;
                return { outcome: "sent", values: { file: "file" } };
              }),
          },
        } as never,
      });
  };
  return {
    values,
    run,
    used: () => used,
    leaseEnds: () => void (clock += 60_000),
  };
}

test("a key one run reports bad takes no key that another run has made since", async () => {
  // Only one can be made, so a run that dropped it could not make up for that.
  await everyOrder(async () => {
    const { values, run } = keys({ bad: 1, most: 1 });
    return {
      first: run("first"),
      second: run("second"),
      check: async (one, two) => {
        const ends = [finished(one).status, finished(two).status];
        assert.ok(ends.includes("success"), ends.join());
        assert.equal(values.get("key"), "key 1");
      },
    };
  });
});

for (const { bad, most, ends } of [
  { bad: 1, most: Infinity, ends: "success" },
  // The one key that can be made is bad as well, so the run ends with none.
  { bad: 2, most: 1, ends: "failed" },
] as const) {
  test(`a caller still changing the vault when its lease ends undoes nothing of the next one's, in a run that ends in ${ends}`, async () => {
    await everyOrder(async () => {
      const { values, run, used, leaseEnds } = keys({ bad, most });
      const call = run("run");
      return {
        first: call,
        between: leaseEnds,
        second: call,
        check: async (...callers) => {
          for (const { error } of callers) {
            if (error !== undefined && !(error instanceof JournalConflict)) {
              throw error;
            }
          }
          // Two that race may both be told to call again.
          leaseEnds();
          const last = new Caller(call);
          await last.rest();
          assert.equal(finished(last).status, ends);
          assert.equal(values.get("key"), used());
        },
      };
    });
  });
}

/** A token a probe can check, and a session opened with it. */
const session = defineCeremony({
  id: "session",
  title: "session",
  facts: {
    accessToken: fact({
      description: "",
      value: of<{ readonly token: string }>(),
      volatile: true,
      observable: true,
      access: "token",
    }),
    session: fact({
      description: "",
      value: of<string>(),
      requires: ["accessToken"],
      volatile: true,
    }),
    proof: fact({
      description: "",
      value: of<string>(),
      requires: ["accessToken"],
      volatile: true,
      access: "proof",
    }),
    report: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    issue: operator({
      description: "",
      establishes: ["accessToken"],
      actor: "machine",
      idempotent: true,
      outcomes: { issued: established(""), refused: blocked("") },
    }),
    open: operator({
      description: "",
      establishes: ["session", "proof"],
      requires: ["accessToken"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        opened: established(""),
        badToken: invalidates(["accessToken"], ""),
      },
    }),
    send: operator({
      description: "",
      establishes: ["report"],
      requires: ["session", "proof"],
      actor: "machine",
      idempotent: true,
      outcomes: {
        sent: established(""),
        badSession: invalidates(["session"], ""),
        badProof: invalidates(["proof"], ""),
      },
    }),
  },
  goal: ["accessToken", "report"],
});

for (const asked of [true, false]) {
  const how = asked ? "asked for an access" : "asked for none";
  const names = ["accessToken", "session", "proof"] as const;
  const scene = async (
    meanwhile: (store: (which: string) => Promise<void>) => Promise<void>,
  ) => {
    const vault = memoryVault();
    const access = asking(session, { scopes: ["read"] });
    const view = asked ? access.view(vault) : vault;
    const store = async (which: string): Promise<void> => {
      await view.put("accessToken", { token: which, scope: "read" });
      await view.put("session", which);
      await view.put("proof", which);
    };
    await store("old");
    let asks = 0;
    const deps = {
      runId: "run",
      journal: memoryJournal(),
      vault,
      adapters: {
        probes: {
          report: async () => ({ held: false }),
          accessToken: async () => {
            asks += 1;
            if (asks === 1) await meanwhile(store);
            return { held: false };
          },
        },
        operators: {
          issue: async () => ({ outcome: "refused" }),
          send: async () => ({ outcome: "sent", values: { report: "sent" } }),
        },
      } as never,
    };
    const status = asked
      ? await access.advance(deps)
      : await advance(session as never, deps);
    assert.equal(status.status, "failed");
    assert.ok(asks > 0);
    return Promise.all(names.map((name) => view.get(name)));
  };

  test(`what rests on a token goes with it when its probe finds it gone, in a run ${how}`, async () => {
    assert.deepEqual(await scene(async () => {}), [
      undefined,
      undefined,
      undefined,
    ]);
  });

  test(`what rests on a newer token stays when a probe finds the older one gone, in a run ${how}`, async () => {
    assert.deepEqual(await scene((store) => store("new")), [
      { token: "new", scope: "read" },
      "new",
      "new",
    ]);
  });
}
