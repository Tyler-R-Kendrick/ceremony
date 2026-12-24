/**
 * Three runs on one vault, and what a late finding says of a token that is
 * still of use to the run that made it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  memoryJournal,
  memoryVault,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import { options } from "./support.js";

const flow = catalog.oauthAuthorizationCode;
const token = (name: string, scope: string) => ({
  token: name,
  expiresAt: "2030-01-01T00:00:00Z",
  scope,
});
type Token = ReturnType<typeof token>;
const view = (vault: Vault, ...scopes: string[]) =>
  asking(flow, { scopes }).view(vault);
const seen = (vault: Vault, ...scopes: string[]) =>
  view(vault, ...scopes).get("accessToken");

/** `vault` that waits for `before` ahead of each call. */
function waiting(
  vault: Vault,
  before: (method: string, name: string) => Promise<void>,
): Vault {
  const wait =
    <A extends [string, ...unknown[]], R>(
      method: string,
      call: (...given: A) => Promise<R>,
    ) =>
    async (...given: A): Promise<R> => {
      await before(method, given[0]);
      return call(...given);
    };
  return {
    get: wait("get", vault.get),
    version: wait("version", vault.version),
    put: wait("put", vault.put),
    delete: wait("delete", vault.delete),
  };
}

/** A server whose refresh tokens work once, each bringing the next one. */
function rotating() {
  const live = new Set<string>();
  let newest = 1;
  let runs = 0;
  return {
    live,
    newest: () => newest,
    /** `during` waits before each call to the server, and after a refresh. */
    run: (
      vault: Vault,
      during: (what: "probe" | "refresh" | "reply") => Promise<unknown>,
    ): Promise<RunStatus> =>
      asking(flow, { scopes: [] }).advance({
        runId: `run ${(runs += 1)}`,
        journal: memoryJournal(),
        vault,
        now: () => 0,
        adapters: {
          probes: {
            client: async () => ({ held: true, value: { clientId: "client" } }),
            accessToken: async (context: {
              read(name: string): Promise<unknown>;
            }) => {
              const held = (await context.read("accessToken")) as
                Token | undefined;
              await during("probe");
              return held !== undefined && live.has(held.token)
                ? { held: true, value: held }
                : { held: false };
            },
          },
          operators: {
            refresh: async (context: { values: { refreshToken: string } }) => {
              await during("refresh");
              if (context.values.refreshToken !== `refresh ${newest}`) {
                return { outcome: "refreshRejected" };
              }
              newest += 1;
              const issued = newest;
              live.add(`token ${issued}`);
              await during("reply");
              return {
                outcome: "refreshed",
                values: {
                  accessToken: token(`token ${issued}`, ""),
                  refreshToken: `refresh ${issued}`,
                },
              };
            },
          },
        } as never,
      }),
  };
}

const quiet = async () => {};

for (const dies of [false, true]) {
  test(`the newest refresh token is kept though the run that brought the one before ${dies ? "died" : "stopped"} at any moment`, async () => {
    let reached = 0;
    for (const rejected of [true, false]) {
      for (let at = 0, more = true; more; at += 1) {
        const values = new Map<string, unknown>([
          ["refreshToken", "refresh 1"],
        ]);
        const vault = memoryVault(values);
        const { live, newest, run } = rotating();
        let calls: number | undefined;
        let dead = false;
        more = false;
        const first = waiting(vault, async () => {
          if (dead) throw new Error("the process died");
          if (calls === undefined || calls++ !== at) return;
          more = true;
          // The second run uses what the first has stored, if it has. Before
          // its reply is in, the third is told that this was used already.
          live.clear();
          await run(vault, async (what) => {
            if (what !== "reply" || !rejected) return;
            const third = await run(vault, quiet);
            assert.equal(third.status, "awaiting");
          });
          dead = dies;
        });
        const ended = run(first, async (what) => {
          if (what === "reply") calls = 0;
        });
        if (dies) await ended.catch(() => undefined);
        else await ended;
        if (dies && newest() < 3) continue;
        const how = `call ${at}, ${rejected ? "rejected" : "not rejected"}`;
        const now = await view(vault).get("refreshToken");
        assert.equal(now, `refresh ${newest()}`, how);
        assert.equal(values.get("refreshToken"), undefined, how);
        if (newest() === 3) reached += 1;
      }
    }
    assert.ok(reached > 1, `only ${reached} times three tokens`);
  });
}

test("three runs in any order never lose the newest refresh token", async () => {
  let third = 0;
  let used = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.boolean(),
      fc.array(fc.nat({ max: 11 }), { minLength: 60, maxLength: 200 }),
      async (recorded, stale, order) => {
        const vault = memoryVault();
        await (recorded ? view(vault) : vault).put("refreshToken", "refresh 1");
        if (stale) await vault.put("accessToken", token("token 1", ""));
        const { live, newest, run } = rotating();
        const waits: ((() => void) | undefined)[] = [];
        const ended = [false, false, false];
        const settle = () => new Promise((resolve) => setImmediate(resolve));
        const all = ended.map((_, who) => {
          const turn = () =>
            new Promise<void>((resolve) => (waits[who] = resolve));
          return run(waiting(vault, turn), turn).finally(
            () => (ended[who] = true),
          );
        });
        const step = async (who: number) => {
          const go = waits[who];
          waits[who] = undefined;
          go?.();
          await settle();
        };
        await settle();
        for (const next of order) {
          // One run goes on for some calls. Now and then what is live is revoked.
          if (next === 11) live.clear();
          else for (let n = 0; n < 1 + next; n += 1) await step(next % 3);
        }
        while (ended.includes(false))
          for (const who of [0, 1, 2]) await step(who);
        await Promise.all(all);
        used += 1;
        if (newest() > 2) third += 1;
        if (newest() === 1) return;
        assert.equal(
          await view(vault).get("refreshToken"),
          `refresh ${newest()}`,
        );
        assert.equal(await vault.get("refreshToken"), undefined);
      },
    ),
    options,
  );
  if (used >= 100) assert.ok(third > 0, "no run used a second refresh token");
});

test("a value that was replaced is not found again once the newer one is gone", async () => {
  // The run that replaced it stops, or dies, before it deletes it.
  const stopped = async () => {
    const vault = memoryVault();
    await vault.put("accessToken", token("token 1", "admin read write"));
    const over = await view(vault, "read").version("accessToken");
    let reached = false;
    const dying = waiting(vault, async (method) => {
      if (method !== "delete") return;
      reached = true;
      throw new Error("the process died");
    });
    await assert.rejects(
      view(dying, "read").put("accessToken", token("token 2", "read"), over),
      /the process died/,
    );
    assert.ok(reached);
    assert.notEqual(await vault.get("accessToken"), undefined);
    assert.deepEqual(await seen(vault, "read"), token("token 2", "read"));
    assert.equal(await seen(vault, "admin"), undefined);
    return vault;
  };
  const dropped = async (vault: Vault) => {
    await view(vault).delete("accessToken");
    assert.equal(await seen(vault), undefined);
  };

  await dropped(await stopped());

  // Replaced again: by a run that sees the newer one, and by one it is no use to.
  for (const [scope, compared] of [
    ["read", true],
    ["read", false],
    ["other", true],
  ] as const) {
    const vault = await stopped();
    const own = view(vault, scope);
    const over = await own.version("accessToken");
    await own.put(
      "accessToken",
      token("token 3", scope),
      ...(compared ? [over] : []),
    );
    assert.deepEqual(await seen(vault), token("token 3", scope));
    assert.equal(await vault.get("accessToken"), undefined);
    await dropped(vault);
  }

  // Found to have lost what it was good for.
  const vault = await stopped();
  const status = await finding(vault, ["read"], async () =>
    token("token 2", "other"),
  );
  assert.equal(status.status, "awaiting");
  assert.deepEqual(await seen(vault), token("token 2", ""));
  assert.equal(await seen(vault, "admin"), undefined);
  await dropped(vault);
});

test("a value stored beside one that is no replacement for it leaves that one", async () => {
  for (const [bare, asked, held] of [
    ["admin", "read", "read"],
    ["read", "read", "admin"],
  ] as const) {
    const vault = memoryVault();
    await vault.put("accessToken", token("token 1", bare));
    const own = view(vault, asked);
    const over = await own.version("accessToken");
    const made = await own.put("accessToken", token("token 2", held), over);
    assert.equal(made, true);
    assert.deepEqual(await seen(vault, held), token("token 2", held));
    assert.deepEqual(await seen(vault, bare), token("token 1", bare));
  }
});

let runs = 0;
/** A run that asks for `scopes` and whose probe finds what `probe` answers. */
const finding = (
  vault: Vault,
  scopes: readonly string[],
  probe: () => Promise<Token | undefined>,
) =>
  asking(flow, { scopes }).advance({
    runId: `finding ${(runs += 1)}`,
    journal: memoryJournal(),
    vault,
    now: () => 0,
    adapters: {
      probes: {
        client: async () => ({ held: true, value: { clientId: "client" } }),
        accessToken: async () => {
          const value = await probe();
          return value === undefined ? { held: false } : { held: true, value };
        },
      },
      operators: { refresh: async () => ({ outcome: "refreshRejected" }) },
    } as never,
  });

for (const recorded of [true, false]) {
  const how = `${recorded ? "with" : "without"} a record of its access`;
  const every = ["admin", "read", "write"];
  const stored = async () => {
    const vault = memoryVault();
    const own = recorded ? view(vault, ...every) : vault;
    await own.put("accessToken", token("token 1", every.join(" ")));
    return { vault };
  };
  /** One run finds `scope`, enough for it, after `other` has acted. */
  const late = async (
    vault: Vault,
    scope: string,
    other: () => Promise<unknown>,
  ) => {
    let probed = false;
    return finding(vault, ["read"], async () => {
      if (probed) return undefined;
      probed = true;
      await other();
      return token("token 1", scope);
    });
  };

  test(`a late finding that a token still has enough never brings it back, ${how}`, async () => {
    const { vault } = await stored();
    await late(vault, "read write", async () => {
      const other = await finding(vault, every, async () => undefined);
      assert.equal(other.status, "awaiting");
    });
    assert.equal(await seen(vault), undefined);

    const next = await stored();
    const newer = token("token 2", every.join(" "));
    await late(next.vault, "read write", () =>
      (recorded ? view(next.vault, ...every) : next.vault).put(
        "accessToken",
        newer,
      ),
    );
    assert.deepEqual(await seen(next.vault, ...every), newer);
  });

  test(`a late finding that a token still has enough is added to what another run found, ${how}`, async () => {
    for (const mine of ["read write", "read"]) {
      const { vault } = await stored();
      const status = await late(vault, mine, async () => {
        const other = await finding(vault, ["read", "write"], async () =>
          token("token 1", "admin read"),
        );
        assert.equal(other.status, "awaiting");
      });
      assert.equal(status.status, "success");
      assert.deepEqual(await seen(vault, "read"), token("token 1", "read"));
      assert.equal(await seen(vault, "write"), undefined);
      assert.equal(await seen(vault, "admin"), undefined);
    }
  });
}
