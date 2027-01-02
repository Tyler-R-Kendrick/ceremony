/**
 * What the runner does with a value that the adapter has put in the vault itself
 * (`stored`) or that is to replace only what the adapter knew (`over`), and how it stages a change for a caller that has the run (`Vault.stage`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  LeaseLost,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type Journal,
  type ProbeContext,
  type Vault,
} from "../../src/kernel/index.js";
import { leasedJournal } from "./world.js";

/** A step that makes a pass, and uses one ticket and gives another for it. */
const passes = defineCeremony({
  id: "passes",
  title: "passes",
  facts: {
    ticket: fact({ description: "", value: of<string>() }),
    pass: fact({ description: "", value: of<string>(), observable: true }),
  },
  operators: {
    renew: operator({
      description: "",
      establishes: ["ticket", "pass"],
      requires: ["ticket"],
      actor: "machine",
      idempotent: true,
      attempts: 3,
      outcomes: { renewed: established("") },
    }),
  },
  goal: ["pass"],
}) as unknown as Ceremony;

type Fact = "ticket" | "pass";

function world(
  renews: (
    vault: Vault,
    count: number,
  ) => Promise<readonly Fact[] | { readonly over: object } | undefined>,
) {
  const values = new Map<string, unknown>([["ticket", "ticket 0"]]);
  const vault = memoryVault(values);
  let count = 0;
  return {
    values,
    vault,
    count: () => count,
    run: (journal: Journal = memoryJournal(), over: Vault = vault) =>
      advance(passes, {
        runId: "run",
        journal,
        vault: over,
        adapters: {
          probes: {
            pass: async ({ read }: ProbeContext) => {
              const value = await read("pass");
              return value === undefined
                ? { held: false }
                : { held: true, value };
            },
          },
          operators: {
            renew: async () => {
              count += 1;
              const stored = await renews(vault, count);
              return {
                outcome: "renewed",
                values: { ticket: `ticket ${count}`, pass: `pass ${count}` },
                ...(stored && ("over" in stored ? stored : { stored })),
              };
            },
          },
        } as never,
      }),
  };
}

const success = { status: "success", leftBehind: [] };

/** The adapter stores both, and then somebody else stores a newer pass. */
const keepsBoth = async (vault: Vault): Promise<void> => {
  await vault.put("ticket", "ticket 1");
  await vault.put("pass", "pass 1");
  await vault.put("pass", "a newer pass");
};

test("a value that the adapter has stored is not stored again over a newer one", async () => {
  const { values, run, count } = world(async (vault) => {
    await keepsBoth(vault);
    return ["ticket", "pass"];
  });
  const entries: Parameters<Journal["append"]>[0][] = [];
  assert.deepEqual(await run(memoryJournal(entries)), success);
  assert.equal(count(), 1);
  assert.deepEqual(
    [...values],
    [
      ["ticket", "ticket 1"],
      ["pass", "a newer pass"],
    ],
  );
  // There is nothing for anybody to finish.
  const ends = entries.filter(
    (entry) => entry.kind === "end" && entry.result.kind === "act",
  );
  assert.equal(ends.length, 1);
  assert.ok(ends.every((entry) => !("stage" in entry)));
});

test("a value of which the adapter says nothing replaces what there is", async () => {
  const { values, run } = world(async (vault) => {
    await keepsBoth(vault);
    return undefined;
  });
  assert.deepEqual(await run(), success);
  assert.equal(values.get("pass"), "pass 1");
});

test("the runner stores what the adapter could not", async () => {
  const { values, run } = world(async (vault) => {
    await vault.put("ticket", "ticket 1");
    await vault.put("ticket", "a newer ticket");
    return ["ticket"];
  });
  assert.deepEqual(await run(), success);
  assert.deepEqual(
    [...values],
    [
      ["ticket", "a newer ticket"],
      ["pass", "pass 1"],
    ],
  );
});

test("a value that the adapter has stored and that is gone by now does not come back", async () => {
  const { values, run, count } = world(async (vault, made) => {
    if (made > 1) return undefined;
    await vault.put("ticket", "ticket 1");
    await vault.put("pass", "pass 1");
    await vault.delete("pass");
    return ["ticket", "pass"];
  });
  // The run finds it missing, and makes another.
  assert.deepEqual(await run(), success);
  assert.equal(count(), 2);
  assert.equal(values.get("pass"), "pass 2");
});

test("a value is stored over the version that the adapter knew", async () => {
  const { vault, values, run } = world(async () => ({
    over: { ticket, pass },
  }));
  await vault.put("pass", "an old pass");
  const ticket = await vault.version("ticket");
  const pass = await vault.version("pass");
  await vault.delete("pass", pass);
  // What the adapter knew has gone since, and nothing is there.
  assert.deepEqual(await run(), success);
  assert.deepEqual(
    [...values],
    [
      ["ticket", "ticket 1"],
      ["pass", "pass 1"],
    ],
  );
});

test("a value is not stored over one that is newer than what the adapter knew", async () => {
  const { values, run } = world(async (vault) => {
    const over = {
      ticket: await vault.version("ticket"),
      pass: await vault.version("pass"),
    };
    await vault.put("ticket", "a newer ticket");
    await vault.put("pass", "a newer pass");
    return { over };
  });
  assert.deepEqual(await run(), success);
  assert.deepEqual(
    [...values],
    [
      ["ticket", "a newer ticket"],
      ["pass", "a newer pass"],
    ],
  );
});

/** Whether this is what a step made. A probe stages what it finds gone. */
const isMade = (value: unknown): boolean =>
  (value as { readonly outcome?: unknown }).outcome === "renewed";

/** By which call it was staged. */
function staging(vault: Vault, stage?: Vault["stage"]) {
  const calls: string[] = [];
  return {
    calls,
    vault: {
      get: (name) => vault.get(name),
      version: (name) => vault.version(name),
      delete: (name, over) => vault.delete(name, over),
      put: async (name, value, over) => {
        if (name.startsWith("#staged:") && isMade(value)) calls.push("put");
        return vault.put(name, value, over);
      },
      ...(stage && {
        stage: async (name, value, held) => {
          if (isMade(value)) calls.push("stage");
          await stage(name, value, held);
        },
      }),
    } satisfies Vault,
  };
}

test("a change is staged for who has the run where the vault can ask for that", async () => {
  const stage =
    (vault: Vault): NonNullable<Vault["stage"]> =>
    async (name, value, held) => {
      // It is given what the journal has answered.
      assert.equal(typeof held.renew, "function");
      await vault.put(name, value);
    };
  for (const [isHeld, asks, expected] of [
    [true, true, ["stage"]],
    [true, false, ["put"]],
    [false, true, ["put"]],
  ] as const) {
    const { vault, values, run } = world(async () => undefined);
    const seen = staging(vault, asks ? stage(vault) : undefined);
    const journal = isHeld ? leasedJournal([]).journal : memoryJournal();
    assert.deepEqual(await run(journal, seen.vault), success);
    assert.deepEqual(seen.calls, expected);
    assert.deepEqual([...values.keys()], ["ticket", "pass"]);
  }
});

test("a caller whose stage is refused has journaled nothing, and rejects", async () => {
  const { vault, values, run } = world(async () => undefined);
  const seen = staging(vault, async () => {
    throw new LeaseLost();
  });
  const { journal } = leasedJournal([]);
  await assert.rejects(run(journal, seen.vault), LeaseLost);
  assert.equal((await journal.read()).at(-1)?.kind, "begin");
  assert.deepEqual([...values], [["ticket", "ticket 0"]]);
});
