/**
 * What the interpreter keeps and what it clears away when a step breaks, a
 * caller loses a race, or a caller dies between writing an ending and tidying
 * up after it. Each test ends with the vault holding what it should and
 * nothing that was only staged.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  advance,
  defineCeremony,
  established,
  fact,
  invalidates,
  JournalConflict,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type JournalEntry,
  type RunDeps,
  type Vault,
} from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";

const LATER = 61_000;
const never = () => new Promise<never>(() => {});
const staged = (values: ReadonlyMap<string, unknown>) =>
  [...values.keys()].filter((key) => key.startsWith("#staged"));

/** A moment two callers wait for each other at. */
const moment = () => {
  let come = (): void => {};
  const came = new Promise<void>((resolve) => (come = resolve));
  return { came, come: () => come() };
};

/** A voucher only the vault knows of is spent on a booking. */
const booking = defineCeremony({
  id: "booking",
  title: "booking",
  facts: {
    voucher: fact({ description: "A voucher is held.", value: of<string>() }),
    booked: fact({
      description: "The place is booked.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    buy: operator({
      description: "Buy a voucher.",
      establishes: ["voucher"],
      actor: "machine",
      idempotent: true,
      outcomes: { bought: established("Done.") },
    }),
    book: operator({
      description: "Book by spending the voucher.",
      requires: ["voucher"],
      consumes: ["voucher"],
      establishes: ["booked"],
      actor: "machine",
      idempotent: true,
      attempts: 3,
      // The order matters here: a step that broke is not the second ending.
      outcomes: {
        used: invalidates(["voucher"], "It was used."),
        booked: established("Done."),
      },
    }),
  },
  goal: ["booked"],
});

function bookings(breaks: number) {
  const values = new Map<string, unknown>();
  let bought = 0;
  let booked: string | undefined;
  const keys: string[] = [];
  const deps: RunDeps<typeof booking.facts, typeof booking.operators> = {
    runId: "run",
    journal: memoryJournal([]),
    vault: memoryVault(values),
    now: () => 0,
    adapters: {
      operators: {
        buy: async () => {
          bought += 1;
          return { outcome: "bought", values: { voucher: `v${bought}` } };
        },
        book: async ({ values: given, idempotencyKey }) => {
          keys.push(idempotencyKey);
          if (keys.length <= breaks) throw new Error("broken off");
          booked = given.voucher;
          return { outcome: "booked", values: { booked } };
        },
      },
      probes: {
        booked: async () =>
          booked === undefined
            ? { held: false }
            : { held: true, value: booked },
      },
    },
  };
  return { deps, values, keys, bought: () => bought };
}

test("a step that breaks off spends nothing, wherever its success is declared", async () => {
  const t = bookings(1);
  let kept: unknown;
  const { book } = t.deps.adapters.operators;
  const status = await advance(booking, {
    ...t.deps,
    adapters: {
      ...t.deps.adapters,
      operators: {
        ...t.deps.adapters.operators,
        book: async (context) => {
          kept = t.values.get("voucher");
          return book(context);
        },
      },
    },
  });
  assert.equal(status.status, "success");
  // Only the two looks that found no booking count, not the step that broke.
  assert.deepEqual(t.keys, ["run:book:1", "run:book:2"]);
  assert.equal(t.bought(), 1);
  assert.equal(kept, "v1");
  assert.equal(t.values.get("voucher"), undefined);
});

test("a caller that dies after writing that a value was lost leaves nothing staged behind", async () => {
  const t = bookings(0);
  const { journal, vault } = t.deps;
  let dropped = false;
  const died = moment();
  void advance(booking, {
    ...t.deps,
    vault: {
      ...vault,
      get: async (name) => {
        if (name === "voucher" && t.bought() === 1 && !dropped) {
          dropped = true;
          return undefined;
        }
        return vault.get(name);
      },
    },
    journal: {
      read: journal.read,
      append: async (entry) => {
        await journal.append(entry);
        if (entry.kind !== "end" || entry.result.kind !== "lost") return;
        died.come();
        await never();
      },
    },
  });
  await died.came;
  assert.notDeepEqual(staged(t.values), []);
  const status = await advance(booking, { ...t.deps, now: () => LATER });
  assert.equal(status.status, "success");
  assert.equal(t.bought(), 2);
  assert.deepEqual(staged(t.values), []);
});

/** The first request of the GitHub App flow, open, and two answers to it. */
async function asked() {
  const values = new Map<string, unknown>();
  const vault = memoryVault(values);
  const entries: JournalEntry[] = [];
  const base = {
    runId: "run",
    journal: memoryJournal(entries),
    vault,
    now: () => 0,
    adapters: {
      operators: {},
      probes: new Proxy({}, { get: () => async () => ({ held: false }) }),
    },
  } as never as RunDeps<
    typeof githubAppAccess.facts,
    typeof githubAppAccess.operators
  >;
  const open = await advance(githubAppAccess, base);
  assert.ok(open.status === "awaiting");
  const { requestId } = open.request;
  const chosen = (login: string) => ({
    requestId,
    outcome: "chosen",
    values: { target: { login, kind: "User" } },
  });
  /** `vault`, with `before` run ahead of each value it is given. */
  const putting = (before: (name: string) => Promise<void>): Vault => ({
    ...vault,
    put: async (name, value, over) => {
      await before(name);
      return vault.put(name, value, over);
    },
  });
  return { base, values, chosen, putting };
}

test("an answer staged only after another one was taken clears itself away", async () => {
  const { base, values, chosen, putting } = await asked();
  let first = true;
  const late = advance(
    githubAppAccess,
    {
      ...base,
      vault: putting(async () => {
        if (!first) return;
        first = false;
        await advance(githubAppAccess, base, chosen("mine"));
        assert.deepEqual(staged(values), []);
      }),
    },
    chosen("theirs"),
  );
  await assert.rejects(late, JournalConflict);
  assert.deepEqual(values.get("target"), { login: "mine", kind: "User" });
  assert.deepEqual(staged(values), []);
});

test("a refusal with nothing written in its place is still a conflict and leaves nothing staged", async () => {
  const { base, values, chosen } = await asked();
  const refused = advance(
    githubAppAccess,
    {
      ...base,
      journal: {
        read: base.journal.read,
        append: async (entry) => {
          throw new JournalConflict(entry.seq, entry.seq + 1);
        },
      },
    },
    chosen("mine"),
  );
  await assert.rejects(refused, JournalConflict);
  assert.deepEqual(staged(values), []);
  assert.equal(values.get("target"), undefined);
});

test("when both callers of a race die, the next one keeps the answer written and drops the other", async () => {
  const { base, values, chosen, putting } = await asked();
  const looked = moment();
  const mineStaged = moment();
  const theirsStaged = moment();
  const written = moment();
  void advance(
    githubAppAccess,
    {
      ...base,
      vault: putting(async () => {
        looked.come();
        await mineStaged.came;
      }),
      journal: {
        read: base.journal.read,
        append: async () => {
          theirsStaged.come();
          await never();
        },
      },
    },
    chosen("theirs"),
  );
  await looked.came;
  void advance(
    githubAppAccess,
    {
      ...base,
      journal: {
        read: base.journal.read,
        append: async (entry) => {
          mineStaged.come();
          await theirsStaged.came;
          await base.journal.append(entry);
          written.come();
          await never();
        },
      },
    },
    chosen("mine"),
  );
  await written.came;
  assert.match(JSON.stringify([...values]), /theirs/);
  await advance(githubAppAccess, { ...base, now: () => LATER });
  assert.deepEqual(values.get("target"), { login: "mine", kind: "User" });
  assert.deepEqual(staged(values), []);
});

/** A caller dies with a voucher staged, before the journal says it was bought. */
async function boughtUnsaid() {
  const t = bookings(0);
  const { journal } = t.deps;
  const died = moment();
  void advance(booking, {
    ...t.deps,
    journal: {
      read: journal.read,
      append: async (entry) => {
        if (entry.kind === "end" && entry.result.kind === "act") {
          died.come();
          await never();
        }
        await journal.append(entry);
      },
    },
  });
  await died.came;
  assert.equal(t.bought(), 1);
  assert.equal(staged(t.values).length, 1);
  return t;
}

test("a value staged by one dead caller and journaled by another is still kept by a third", async () => {
  const t = await boughtUnsaid();
  const { journal, vault } = t.deps;
  const died = moment();
  void advance(booking, {
    ...t.deps,
    now: () => LATER,
    vault: {
      ...vault,
      put: async (name, value, over) => {
        if (name === "voucher") {
          died.come();
          await never();
        }
        return vault.put(name, value, over);
      },
    },
  });
  await died.came;
  // The purchase is in the journal, and its voucher only in what was staged.
  const last = (await journal.read()).at(-1);
  assert.ok(last?.kind === "end" && last.result.kind === "act");
  assert.equal(last.result.outcome, "bought");
  assert.equal(t.values.get("voucher"), undefined);
  const status = await advance(booking, { ...t.deps, now: () => 2 * LATER });
  assert.equal(status.status, "success");
  assert.equal(t.bought(), 1);
  assert.deepEqual(staged(t.values), []);
});

test("a voucher dropped since a dead caller staged it is not brought back by the next one", async () => {
  const t = await boughtUnsaid();
  const { vault } = t.deps;
  // Another run keeps this very voucher, and finds it bad.
  await vault.put("voucher", "v1");
  await vault.delete("voucher");
  const spent: unknown[] = [];
  const { operators, probes } = t.deps.adapters;
  const status = await advance(booking, {
    ...t.deps,
    now: () => LATER,
    adapters: {
      probes,
      operators: {
        ...operators,
        book: async (context) => {
          spent.push(context.values.voucher);
          return operators.book(context);
        },
      },
    },
  });
  assert.equal(status.status, "success");
  assert.deepEqual(spent, ["v2"]);
  assert.deepEqual(staged(t.values), []);
});
