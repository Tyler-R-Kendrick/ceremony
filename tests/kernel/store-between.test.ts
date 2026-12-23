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

const asked = (
  scopes: readonly string[],
  vault: Vault,
  accessToken: () => Promise<unknown>,
  refresh: () => Promise<unknown> = async () => ({
    outcome: "refreshRejected",
  }),
) =>
  asking(flow, { scopes }).advance({
    runId: "run",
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
    const other = interrupted(vault, at, () => finds("write"));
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
    if (other.acted()) {
      assert.equal(await seen(vault, "read"), undefined, `call ${at}`);
    }
    return other.acted();
  });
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
