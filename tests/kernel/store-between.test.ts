/**
 * What another run stores between two calls a run makes to the vault stays,
 * and what another run changes ends what was kept about the value before.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Vault,
} from "../../src/kernel/index.js";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";

const flow = catalog.oauthAuthorizationCode;
const token = (name: string, scope: string) => ({
  token: name,
  expiresAt: "2030-01-01T00:00:00Z",
  scope,
});

const scopes = (list: string) => list.split(" ");

/** A vault that lets `other` act once, before the call numbered `at`. */
function interrupted(vault: Vault, at: number, other: () => Promise<unknown>) {
  let counting = false;
  let calls = 0;
  let acted = false;
  const before =
    <A extends unknown[], R>(call: (...given: A) => Promise<R>) =>
    async (...given: A): Promise<R> => {
      if (counting && calls++ === at) {
        acted = true;
        await other();
      }
      return call(...given);
    };
  return {
    vault: {
      get: before(vault.get),
      version: before(vault.version),
      put: before(vault.put),
      delete: before(vault.delete),
    } satisfies Vault,
    /** Calls are counted from here on. */
    start: () => {
      counting = true;
    },
    acted: () => acted,
  };
}

/** `scene` with the other run acting before each call in turn. */
async function beforeEveryCall(
  scene: (at: number) => Promise<boolean>,
): Promise<void> {
  let at = 0;
  while (await scene(at)) at += 1;
  assert.ok(at > 3, `only ${at} calls`);
}

/** A run of its own each time. */
let runs = 0;
const asked = (
  scopes: readonly string[],
  vault: Vault,
  accessToken: () => Promise<unknown>,
  refresh: () => Promise<unknown> = async () => ({
    outcome: "refreshRejected",
  }),
) =>
  asking(flow, { scopes }).advance({
    runId: `run ${(runs += 1)}`,
    journal: memoryJournal(),
    vault,
    now: () => 0,
    adapters: {
      probes: {
        client: async () => ({ held: true, value: { clientId: "client" } }),
        accessToken,
      },
      operators: { refresh },
    } as never,
  });

const seen = (vault: Vault, ...scopes: string[]) =>
  asking(flow, { scopes }).view(vault).get("accessToken");

test("what a token was found to have lost is forgotten once a run without asking drops or replaces the token", async () => {
  for (const next of [undefined, token("token 2", "read")]) {
    const vault = memoryVault();
    await vault.put("accessToken", token("token 1", "read write"));
    const less = token("token 1", "read");
    const status = await asked(["read", "write"], vault, async () => ({
      held: true,
      value: less,
    }));
    assert.equal(status.status, "awaiting");
    assert.deepEqual(await seen(vault, "read"), less);
    assert.equal(await seen(vault, "write"), undefined);

    await (next === undefined
      ? vault.delete("accessToken")
      : vault.put("accessToken", next));
    assert.deepEqual(await seen(vault, "read"), next);
    assert.deepEqual(await seen(vault), next);
  }
});

test("a refresh token stored at any time after a run used the one before stays", async () => {
  await beforeEveryCall(async (at) => {
    const values = new Map<string, unknown>([["refreshToken", "used once"]]);
    const store = memoryVault(values);
    const other = interrupted(store, at, () =>
      store.put("refreshToken", "stored since"),
    );
    const status = await asked(
      [],
      other.vault,
      async () => ({ held: false }),
      async () => {
        other.start();
        return {
          outcome: "refreshed",
          values: {
            accessToken: token("token 1", ""),
            refreshToken: "next",
          },
        };
      },
    );
    assert.equal(status.status, "success");
    if (!other.acted()) {
      assert.equal(values.get("refreshToken"), undefined);
      return false;
    }
    assert.equal(values.get("refreshToken"), "stored since", `call ${at}`);
    return true;
  });
});

test("what two runs find a token to have lost stays lost, whenever the other finds more", async () => {
  await beforeEveryCall(async (at) => {
    const vault = memoryVault();
    const finds = (scope: string) =>
      asking(flow, { scopes: [] })
        .view(vault)
        .put("accessToken", token("token 1", scope));
    await finds("admin read write");
    const other = interrupted(vault, at, () =>
      asked(["read"], vault, async () => ({
        held: true,
        value: token("token 1", "write"),
      })),
    );
    let probed = false;
    await asked(["read", "write"], other.vault, async () => {
      if (!probed) {
        probed = true;
        // The run's own finding is late already, so it has to be combined.
        await finds("read write");
        other.start();
      }
      return { held: true, value: token("token 1", "admin read") };
    });
    assert.equal(await seen(vault, "admin"), undefined, `call ${at}`);
    assert.equal(await seen(vault, "write"), undefined, `call ${at}`);
    if (other.acted()) {
      assert.equal(await seen(vault, "read"), undefined, `call ${at}`);
    }
    return other.acted();
  });
});

/** Token 1 with all its scopes, kept with or without a record of them. */
async function storedWith(recorded: boolean): Promise<Vault> {
  const vault = memoryVault();
  await (
    recorded
      ? asking(flow, { scopes: ["admin", "read", "write"] }).view(vault)
      : vault
  ).put("accessToken", token("token 1", "admin read write"));
  return vault;
}

for (const recorded of [true, false]) {
  const how = `${recorded ? "with" : "without"} a record of its access`;

  test(`a run adds what it finds lost to what another found, though the token is no use to it any more, ${how}`, async () => {
    // The other run has ended before this one starts, or acts at any moment
    // from then on, the time this one's probe is out included.
    await beforeEveryCall(async (at) => {
      const vault = await storedWith(recorded);
      const other = interrupted(vault, at, async () => {
        const status = await asked(["read"], vault, async () => ({
          held: true,
          value: token("token 1", "admin write"),
        }));
        assert.equal(status.status, "awaiting");
      });
      other.start();
      const status = await asked(["read"], other.vault, async () => {
        // A call the other run can act before while the probe is out.
        await other.vault.get("accessToken");
        return { held: true, value: token("token 1", "admin") };
      });
      assert.equal(status.status, "awaiting");
      const left = token("token 1", "admin");
      assert.deepEqual(await seen(vault, "admin"), left, `call ${at}`);
      assert.equal(await seen(vault, "read"), undefined, `call ${at}`);
      assert.equal(await seen(vault, "write"), undefined, `call ${at}`);
      return other.acted();
    });
  });

  test(`of two losses found one after the other only what both saw is left, ${how}`, async () => {
    const vault = await storedWith(recorded);
    for (const [scope, wanted] of [
      ["admin write", ["read"]],
      ["admin read", ["read", "write"]],
    ] as const) {
      const status = await asked(wanted, vault, async () => ({
        held: true,
        value: token("token 1", scope),
      }));
      assert.equal(status.status, "awaiting");
    }
    assert.deepEqual(await seen(vault, "admin"), token("token 1", "admin"));
    assert.equal(await seen(vault, "read"), undefined);
    assert.equal(await seen(vault, "write"), undefined);
    if (!recorded) {
      // A run without `asking` still finds what it stored, as it stored it.
      const own = await vault.get("accessToken");
      assert.deepEqual(own, token("token 1", "admin read write"));
    }
  });
}

test("a late finding about a token leaves a newer one whole, stored at any time after the probe", async () => {
  const every = "admin read write";
  const newer = token("token 2", every);
  const recording = (vault: Vault) =>
    asking(flow, { scopes: scopes(every) }).view(vault);
  for (const [recorded, store] of [
    [true, (vault: Vault) => recording(vault).put("accessToken", newer)],
    [false, (vault: Vault) => recording(vault).put("accessToken", newer)],
    [false, (vault: Vault) => vault.put("accessToken", newer)],
  ] as const) {
    await beforeEveryCall(async (at) => {
      const vault = await storedWith(recorded);
      const other = interrupted(vault, at, () => store(vault));
      let probed = false;
      const status = await asked(["read", "write"], other.vault, async () => {
        if (probed) return { held: false };
        probed = true;
        // Another finding comes first, so this one has to be combined with it.
        await asking(flow, { scopes: [] })
          .view(vault)
          .put("accessToken", token("token 1", "read write"));
        other.start();
        return { held: true, value: token("token 1", "admin read") };
      });
      assert.equal(status.status, "awaiting");
      assert.ok(probed);
      if (other.acted()) {
        const now = await seen(vault, ...scopes(every));
        assert.deepEqual(now, newer, `call ${at}`);
      }
      return other.acted();
    });
  }
});

test("a loss found of a token without a record leaves every other token whole", async () => {
  await beforeEveryCall(async (at) => {
    const vault = memoryVault();
    await vault.put("accessToken", token("token 1", "admin write"));
    await asking(flow, { scopes: ["write"] })
      .view(vault)
      .put("accessToken", token("token 2", "write"));
    const newer = token("token 3", "admin");
    const other = interrupted(vault, at, () => vault.put("accessToken", newer));
    let probed = false;
    const status = await asked(["read"], other.vault, async () => {
      if (probed) return { held: false };
      probed = true;
      other.start();
      return { held: true, value: token("token 1", "admin") };
    });
    assert.equal(status.status, "awaiting");
    assert.deepEqual(await seen(vault, "write"), token("token 2", "write"));
    assert.deepEqual(
      await seen(vault, "admin"),
      other.acted() ? newer : token("token 1", "admin"),
      `call ${at}`,
    );
    return other.acted();
  });
});

test("a token that states no scopes states none after it has lost one", async () => {
  const vault = memoryVault();
  const silent = { token: "token 1", expiresAt: "2030-01-01T00:00:00Z" };
  await asking(flow, { scopes: ["read", "write"] })
    .view(vault)
    .put("accessToken", silent);
  const status = await asked(["read", "write"], vault, async () => ({
    held: true,
    value: token("token 1", "read"),
  }));
  assert.equal(status.status, "awaiting");
  assert.deepEqual(await seen(vault, "read"), silent);
  assert.equal(await seen(vault, "write"), undefined);
});

test("a refresh that keeps its refresh token takes nothing from what was approved for it meanwhile", async () => {
  const vault = memoryVault();
  const approved = (...given: string[]) =>
    asking(flow, { scopes: given }).view(vault);
  await approved("read").put("refreshToken", "kept");
  const status = await asked(
    ["read"],
    vault,
    async () => ({ held: false }),
    async () => {
      await approved("read", "write").put("refreshToken", "kept");
      return {
        outcome: "refreshed",
        values: {
          accessToken: token("token 1", "read"),
          refreshToken: "kept",
        },
      };
    },
  );
  assert.equal(status.status, "success");
  const left = await approved("read", "write").get("refreshToken");
  assert.equal(left, "kept");
});

test("a probe that finds nothing new lost of a token this run has no use for changes nothing", async () => {
  const values = new Map<string, unknown>();
  const vault = memoryVault(values);
  await asking(flow, { scopes: ["admin"] })
    .view(vault)
    .put("accessToken", token("token 1", "admin"));
  const before = [...values];
  const written: string[] = [];
  const watched: Vault = {
    ...vault,
    put: async (name, ...rest) => {
      written.push(name);
      return vault.put(name, ...rest);
    },
  };
  const { scope: _, ...silent } = token("token 1", "");
  for (const found of [token("token 1", "admin"), silent]) {
    const status = await asked(["read"], watched, async () => ({
      held: true,
      value: found,
    }));
    assert.equal(status.status, "awaiting");
  }
  assert.deepEqual(
    written.filter((name) => name.startsWith("accessToken")),
    [],
  );
  assert.deepEqual([...values].slice(0, 1), before);
});

test("a token over the version of an older one is refused when only the record has changed", async () => {
  const vault = memoryVault();
  await vault.put("accessToken", token("token 1", "read"));
  const view = asking(flow, { scopes: ["read"] }).view(vault);
  const over = await view.version("accessToken");
  const newer = token("token 3", "read");
  await view.put("accessToken", newer);
  assert.equal(
    await view.put("accessToken", token("token 2", "read"), over),
    false,
  );
  assert.deepEqual(await seen(vault, "read"), newer);
});

/** A key that is replaced at a step that also uses it. */
const renewing = defineCeremony({
  id: "renewing",
  title: "renewing",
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
    renew: operator({
      description: "",
      establishes: ["key", "file"],
      requires: ["key"],
      actor: "machine",
      idempotent: true,
      outcomes: { renewed: established("") },
    }),
  },
  goal: ["file"],
});

test("a value just made never replaces one stored at any time after the one before it was dropped", async () => {
  await beforeEveryCall(async (at) => {
    const values = new Map<string, unknown>([["key", "key 1"]]);
    const store = memoryVault(values);
    const other = interrupted(store, at, () => store.put("key", "another's"));
    const status = await advance(renewing as never, {
      runId: "run",
      journal: memoryJournal(),
      vault: other.vault,
      adapters: {
        probes: { file: async () => ({ held: false }) },
        operators: {
          renew: async () => {
            await store.delete("key");
            other.start();
            return {
              outcome: "renewed",
              values: { key: "key 2", file: "file" },
            };
          },
        },
      } as never,
    });
    assert.equal(status.status, "success");
    assert.equal(
      values.get("key"),
      other.acted() ? "another's" : "key 2",
      `call ${at}`,
    );
    return other.acted();
  });
});

test("a caller that takes over stores no new value once another run has dropped what is there", async () => {
  // The caller before dies with "key 2" journaled: just before it is stored, or
  // just after. Then the other run drops what it finds, "key 1" or "key 2". The
  // next caller cannot tell the two apart, and "key 2" may be what was found bad.
  for (const stored of [false, true]) {
    const values = new Map<string, unknown>([["key", "key 1"]]);
    const store = memoryVault(values);
    const journal = memoryJournal();
    let clock = 0;
    let dead = false;
    let made = 0;
    const alive = () => {
      if (dead) throw new Error("the process died");
    };
    const dying: Vault = {
      ...store,
      put: async (name, value, over) => {
        alive();
        if (name !== "key") return store.put(name, value, over);
        dead = true;
        if (stored) await store.put(name, value, over);
        throw new Error("the process died");
      },
    };
    const call = (vault: Vault) =>
      advance(renewing as never, {
        runId: "run",
        journal,
        vault,
        now: () => clock,
        adapters: {
          probes: {
            file: async () =>
              made === 0 ? { held: false } : { held: true, value: "file" },
          },
          operators: {
            renew: async () => {
              made += 1;
              return {
                outcome: "renewed",
                values: { key: "key 2", file: "file" },
              };
            },
          },
        } as never,
      });
    await assert.rejects(call(dying), /the process died/);
    assert.equal(values.get("key"), stored ? "key 2" : "key 1");
    await store.delete("key");
    clock += 24 * 60 * 60 * 1000;
    assert.equal((await call(store)).status, "success");
    assert.equal(made, 1);
    assert.equal(values.get("key"), undefined);
    assert.equal(values.get("file"), "file");
    assert.deepEqual(
      [...values.keys()].filter((name) => name.startsWith("#staged")),
      [],
    );
  }
});
