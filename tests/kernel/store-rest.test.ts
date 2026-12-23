/**
 * A session rests on the key it was opened with: it goes with that key, and
 * never with a newer one's report. No probe can check either of them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  blocked,
  defineCeremony,
  established,
  fact,
  invalidates,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type HumanAnswer,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { options } from "./support.js";

type Need = "key" | "session";

/** A file sent by a machine with what `needs` names, in that order. */
const sending = (needs: readonly Need[]) =>
  ceremony(
    operator({
      description: "",
      establishes: ["file"],
      requires: [...needs],
      actor: "machine",
      idempotent: true,
      outcomes: {
        sent: established(""),
        badKey: invalidates(["key"], ""),
        ...(needs.includes("session")
          ? { badSession: invalidates(["session"], "") }
          : {}),
      },
    }),
  );

/** A file sent by a person with a key, which the page may show. */
const asking = (shows: readonly Need[]) =>
  ceremony(
    operator({
      description: "",
      establishes: ["file"],
      requires: ["key"],
      actor: "human",
      idempotent: true,
      outcomes: { sent: established(""), badKey: invalidates(["key"], "") },
      interface: {
        title: "Send",
        body: "Send the file with this key.",
        shows: [...shows],
        actions: [
          { id: "sent", label: "Sent", outcome: "sent", emphasis: "primary" },
          { id: "bad", label: "No", outcome: "badKey", emphasis: "secondary" },
        ],
      },
    }),
  );

function ceremony(send: unknown): Ceremony {
  return defineCeremony({
    id: "resting",
    title: "resting",
    facts: {
      key: fact({ description: "", value: of<string>(), longest: 20 }),
      session: fact({
        description: "",
        value: of<string>(),
        requires: ["key"],
      }),
      file: fact({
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
        outcomes: { made: established(""), refused: blocked("") },
      }),
      open: operator({
        description: "",
        establishes: ["session"],
        requires: ["key"],
        actor: "machine",
        idempotent: true,
        outcomes: {
          opened: established(""),
          badKey: invalidates(["key"], ""),
        },
      }),
      send: send as never,
    },
    goal: ["file"],
  }) as unknown as Ceremony;
}

const numberOf = (value: unknown): number =>
  Number(String(value).split(" ")[1]);

/** The values of number 0 do not work any more. One new key can be made. */
function world() {
  const values = new Map<string, unknown>([
    ["key", "key 0"],
    ["session", "session 0"],
  ]);
  const inner = memoryVault(values);
  /** What was dropped or written over. */
  const undone: unknown[] = [];
  const change = async (name: string, make: () => Promise<boolean>) => {
    const before = values.get(name);
    const done = await make();
    if (
      done &&
      before !== undefined &&
      (name === "key" || name === "session")
    ) {
      undone.push(before);
    }
    return done;
  };
  const vault: Vault = {
    ...inner,
    put: (name, ...rest) => change(name, () => inner.put(name, ...rest)),
    delete: (name, ...rest) => change(name, () => inner.delete(name, ...rest)),
  };
  let made = 0;
  const given: Readonly<Record<string, string>>[] = [];
  const adapters = (
    sent: () => Promise<void> = async () => {},
    opened: () => Promise<void> = async () => {},
  ) => {
    let file = false;
    return {
      probes: {
        file: async () => (file ? { held: true, value: "f" } : { held: false }),
      },
      operators: {
        make: async () => {
          if (made === 1) return { outcome: "refused" };
          made += 1;
          return { outcome: "made", values: { key: "key 1" } };
        },
        open: async ({ values: { key } }: { values: { key: string } }) => {
          await opened();
          return numberOf(key) === 0
            ? { outcome: "badKey" }
            : {
                outcome: "opened",
                values: { session: `session ${numberOf(key)}` },
              };
        },
        send: async (context: { values: Record<string, string> }) => {
          await sent();
          given.push(context.values);
          const { key, session } = context.values;
          if (key !== undefined && numberOf(key) === 0) {
            return { outcome: "badKey" };
          }
          if (session !== undefined && numberOf(session) === 0) {
            return { outcome: "badSession" };
          }
          file = true;
          return { outcome: "sent", values: { file: "f" } };
        },
      },
    };
  };
  return { values, vault, undone, given, adapters };
}

/** A run that stops before everything it awaits until it is let go on. */
class Stepped {
  private go: (() => void)[] = [];
  private stopped = (): void => {};
  result: { status?: RunStatus; error?: unknown } | undefined;

  constructor(
    run: (gate: <T extends object>(on: T) => T) => Promise<RunStatus>,
  ) {
    const gate = <T extends object>(on: T): T =>
      Object.fromEntries(
        Object.entries(on).map(([key, act]) => [
          key,
          async (...given: unknown[]) => {
            await new Promise<void>((resolve) => {
              this.go.push(resolve);
              this.stopped();
            });
            return (act as (...all: unknown[]) => unknown)(...given);
          },
        ]),
      ) as T;
    void run(gate).then(
      (status) => this.end({ status }),
      (error: unknown) => this.end({ error }),
    );
  }

  private end(result: { status?: RunStatus; error?: unknown }): void {
    this.result = result;
    this.stopped();
  }

  /** On to the next stop. False when the run is over. */
  async step(): Promise<boolean> {
    const next = async (): Promise<void> => {
      if (this.go.length === 0 && this.result === undefined) {
        await new Promise<void>((resolve) => (this.stopped = resolve));
      }
    };
    await next();
    if (this.result !== undefined) return false;
    (this.go.shift() as () => void)();
    await next();
    return true;
  }

  async rest(): Promise<RunStatus> {
    while (await this.step());
    if (this.result?.status === undefined) throw this.result?.error;
    return this.result.status;
  }
}

for (const needs of [
  ["key"],
  ["session"],
  ["key", "session"],
  ["session", "key"],
] as const) {
  test(`of two runs neither undoes a key or a session that works, sending with ${needs.join(" and ")}`, async () => {
    const compiled = sending(needs);
    const stride = Math.max(1, Math.round(1_000 / options.numRuns));
    let orders = 0;
    let shared = 0;
    for (let before = 0, more = true; more; before += 1) {
      for (let amid = before % stride, again = true; again; amid += stride) {
        const w = world();
        const run = (runId: string) =>
          new Stepped((gate) => {
            const { probes, operators } = w.adapters();
            return advance(compiled, {
              runId,
              journal: gate(memoryJournal()),
              vault: gate(w.vault),
              now: () => 0,
              adapters: { probes, operators: gate(operators) } as never,
            });
          });
        const one = run("first");
        for (let turn = 0; turn < before; turn += 1) more = await one.step();
        const two = run("second");
        for (let turn = 0; turn < amid; turn += 1) again = await two.step();
        const ends = [(await one.rest()).status, (await two.rest()).status];
        const where = `${before} turns of the first, then ${amid} of the second`;
        orders += 1;
        assert.ok(ends.includes("success"), where);
        if (ends.every((end) => end === "success")) shared += 1;
        const works = w.undone.filter((value) => numberOf(value) !== 0);
        // Writing a session again over an equal one takes nothing away.
        assert.deepEqual(
          works.filter((value) => w.values.get("session") !== value),
          [],
          where,
        );
        assert.equal(w.values.get("key"), "key 1", where);
        if ((needs as readonly string[]).includes("session")) {
          assert.equal(w.values.get("session"), "session 1", where);
        }
        for (const { key, session } of w.given) {
          if (key === undefined || session === undefined) continue;
          assert.equal(numberOf(key), numberOf(session), where);
        }
      }
    }
    assert.ok(orders > 100, `only ${orders} orders`);
    assert.ok(shared > 0, "in no order did both runs succeed");
  });
}

/** Another run finds number 0 bad and stores a key and a session that work. */
const replace = async (vault: Vault): Promise<void> => {
  await vault.put("key", "key 1");
  await vault.put("session", "session 1");
};

test("a step that reports a key bad takes the session opened with it, and none opened with a newer key", async () => {
  for (const newer of [false, true]) {
    const w = world();
    let sends = 0;
    let after: unknown[] = [];
    const { probes, operators } = w.adapters(async () => {
      sends += 1;
      if (sends === 1 && newer) await replace(w.vault);
      if (sends === 2) after = [w.values.get("key"), w.values.get("session")];
    });
    const status = await advance(sending(["key"]), {
      runId: "run",
      journal: memoryJournal(),
      vault: w.vault,
      adapters: { probes, operators } as never,
    });
    // The run takes the key for gone, and makes the one that can be made.
    assert.equal(status.status, "success");
    assert.deepEqual(after, ["key 1", newer ? "session 1" : undefined]);
  }
});

test("a run that finds a key missing drops the session opened with it", async () => {
  const w = world();
  let sessionAtSend: unknown = "not sent";
  const { probes, operators } = w.adapters(async () => {
    sessionAtSend = w.values.get("session");
  });
  const status = await advance(sending(["key"]), {
    runId: "run",
    journal: memoryJournal(),
    vault: {
      ...w.vault,
      get: async (name) => {
        const value = await w.vault.get(name);
        // The run has seen that it holds the key, and then the key goes.
        if (value === "key 0") w.values.delete(name);
        return value;
      },
    },
    adapters: { probes, operators } as never,
  });
  assert.equal(status.status, "success");
  assert.equal(sessionAtSend, undefined);
  assert.deepEqual(w.given, [{ key: "key 1" }]);
});

test("a session just opened replaces one that was stored meanwhile", async () => {
  const w = world();
  w.values.set("key", "key 1");
  w.values.delete("session");
  const { probes, operators } = w.adapters(undefined, async () => {
    await w.vault.put("session", "session 0");
  });
  const status = await advance(sending(["session"]), {
    runId: "run",
    journal: memoryJournal(),
    vault: w.vault,
    adapters: { probes, operators } as never,
  });
  assert.equal(status.status, "success");
  assert.deepEqual(w.given, [{ session: "session 1" }]);
});

for (const { shows, lost } of [
  { shows: ["key"], lost: false },
  { shows: [], lost: false },
  { shows: ["key"], lost: true },
] as const) {
  test(`a person's report that a key is bad takes nothing stored since the page was opened, which ${shows.length > 0 ? "shows" : "does not show"} it${lost ? " and which the vault lost" : ""}`, async () => {
    for (const newer of [false, true]) {
      const w = world();
      const journal = memoryJournal();
      const call = (answer?: HumanAnswer) =>
        advance(
          asking(shows),
          {
            runId: "run",
            journal,
            vault: w.vault,
            adapters: w.adapters() as never,
          },
          answer,
        );
      const status = await call();
      assert.ok(status.status === "awaiting");
      assert.deepEqual(
        status.request.shows,
        shows.length > 0 ? { key: "key 0" } : {},
      );
      if (newer) await replace(w.vault);
      if (lost) {
        for (const key of [...w.values.keys()]) {
          if (key.startsWith("#page")) w.values.delete(key);
        }
      }
      const { requestId } = status.request;
      const next = await call({ requestId, action: "bad" });
      assert.equal(next.status, "awaiting");
      assert.equal(w.values.get("key"), "key 1");
      // With the page went what tells a newer session from the one that is bad.
      const kept = lost ? "session 0" : undefined;
      assert.equal(w.values.get("session"), newer ? "session 1" : kept);
    }
  });
}
