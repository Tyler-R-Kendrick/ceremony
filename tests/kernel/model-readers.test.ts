/**
 * Whoever reads a value is given one. A step is not called and a page is not
 * opened while a value it needs is missing, and both get the very values that
 * were found, however soon the vault drops them. The first half drives the
 * interpreter. The second half shows that the checker, which plays the same
 * drops, catches a controller that goes wrong once a value is found again.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  absorb,
  advance,
  check,
  decide,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type Controller,
  type JournalEntry,
  type Mind,
  type Vault,
} from "../../src/kernel/index.js";

const quote = fact({
  description: "The price is quoted.",
  value: of<string>(),
  observable: true,
  discoverable: true,
  longest: 10,
});

const payment = fact({
  description: "The payment is made.",
  value: of<string>(z.string()),
  observable: true,
  discoverable: true,
});

const ask = operator({
  description: "Ask for a quote.",
  establishes: ["quote"],
  actor: "machine",
  idempotent: false,
  attempts: 3,
  outcomes: { quoted: established("Quoted.") },
});

/** A machine step is given the quote, and must not run twice. */
const charged = defineCeremony({
  id: "charged",
  title: "charged",
  facts: { quote, payment },
  operators: {
    ask,
    charge: operator({
      description: "Charge the quoted price.",
      establishes: ["payment"],
      requires: ["quote"],
      actor: "machine",
      idempotent: false,
      attempts: 3,
      outcomes: { paid: established("Paid.") },
    }),
  },
  goal: ["payment"],
} as never) as unknown as Ceremony;

/** A page shows the quote to the person who pays it. */
const paid = defineCeremony({
  id: "paid",
  title: "paid",
  facts: { quote, payment },
  operators: {
    ask,
    pay: operator({
      description: "Pay the quoted price.",
      establishes: ["payment"],
      requires: ["quote"],
      actor: "human",
      idempotent: true,
      outcomes: { paid: established("Paid.") },
      interface: {
        title: "Pay",
        body: "Pay the quoted price.",
        shows: ["quote"],
        actions: [
          { id: "pay", label: "Pay", outcome: "paid", emphasis: "primary" },
        ],
      },
    }),
  },
  goal: ["payment"],
} as never) as unknown as Ceremony;

/**
 * Runs to the first page or the end. `keeps` says whether the vault still has
 * the quote at its nth read; `fails` is how many probes of the quote fail once
 * it has been made.
 */
async function drive(
  ceremony: Ceremony,
  { keeps, fails }: { keeps: (read: number) => boolean; fails: number },
) {
  const values = new Map<string, unknown>();
  const inner = memoryVault(values);
  let reads = 0;
  const vault: Vault = {
    ...inner,
    get: async (name) => {
      if (name === "quote" && values.has(name)) {
        reads += 1;
        if (!keeps(reads)) values.delete(name);
      }
      return inner.get(name);
    },
  };
  const entries: JournalEntry[] = [];
  // Recorded as passed. An assertion made in the adapter would be taken for a
  // defect of the step and hidden.
  const given: unknown[] = [];
  let made = 0;
  let asked = 0;
  const status = await advance(ceremony, {
    runId: "run",
    journal: memoryJournal(entries),
    vault,
    adapters: {
      probes: {
        quote: async () => {
          if (made === 0) return { held: false };
          asked += 1;
          if (asked <= fails) throw new Error("upstream is down");
          return { held: true, value: "q" };
        },
        payment: async () =>
          given.length > 0 ? { held: true, value: "p" } : { held: false },
      },
      operators: {
        ask: async () => {
          made += 1;
          return { outcome: "quoted", values: { quote: "q" } };
        },
        charge: async (context: { values: unknown }) => {
          given.push(context.values);
          return { outcome: "paid", values: { payment: "p" } };
        },
      },
    } as never,
  });
  const probes = entries.flatMap((entry) =>
    entry.kind === "end" &&
    entry.result.kind === "probe" &&
    entry.result.fact === "quote"
      ? [entry.result.result]
      : [],
  );
  return { status, given, made, probes, reads };
}

test("a step that must not run twice is never called while a value it needs is missing", async () => {
  const run = await drive(charged, { keeps: (read) => read > 1, fails: 1 });
  assert.deepEqual(run.given, [{ quote: "q" }]);
  assert.equal(run.status.status, "success");
  assert.equal(run.made, 1, "the quote is asked for once");
  assert.deepEqual(run.probes.slice(-2), ["error", "held"]);
});

test("a step is never called when the value it needs cannot be fetched at all", async () => {
  const run = await drive(charged, { keeps: () => false, fails: Infinity });
  assert.deepEqual(run.given, []);
  assert.ok(run.status.status === "failed");
  assert.deepEqual(run.status.failure, { kind: "unobservable", fact: "quote" });
});

test("a page is not opened while a value it shows is missing", async () => {
  const run = await drive(paid, { keeps: (read) => read > 1, fails: 1 });
  assert.ok(run.status.status === "awaiting");
  assert.deepEqual(run.status.request.shows, { quote: "q" });
  assert.equal(run.made, 1, "the quote is asked for once");
  assert.deepEqual(run.probes.slice(-2), ["error", "held"]);
});

test("a page is opened with the values that were found, though the vault drops one before it opens", async () => {
  // The first read finds the quote; from then on it is gone.
  const run = await drive(paid, { keeps: (read) => read === 1, fails: 0 });
  assert.ok(run.status.status === "awaiting");
  assert.deepEqual(run.status.request.shows, { quote: "q" });
  assert.equal(run.reads, 1, "what was found is not read again");
});

/** Nothing reads the quote until the run says it succeeded. */
const quoted = defineCeremony({
  id: "quoted",
  title: "quoted",
  facts: { quote },
  operators: { ask },
  goal: ["quote"],
} as never) as unknown as Ceremony;

/** Goes wrong only when a probe finds a fact that was held all along. */
const onceFoundAgain = (wrong: (mind: Mind) => Mind): Controller => ({
  decide,
  absorb: (compiled, mind, observation) => {
    const next = absorb(compiled, mind, observation);
    return observation.kind === "probe" &&
      observation.result === "held" &&
      (mind.held & (1 << observation.fact)) !== 0
      ? wrong(next)
      : next;
  },
});

test("the checker catches a controller that takes back spent attempts when a value is found again", () => {
  const result = check(quoted, {
    worlds: [[]],
    controller: onceFoundAgain((mind) => ({
      ...mind,
      attempts: mind.attempts.map(() => 0),
    })),
  });
  const rises = result.violations.find(
    ({ property }) => property === "terminates",
  );
  assert.ok(rises, "the measure rises and the checker does not say so");
  assert.deepEqual(rises.trace.slice(-2), [
    "the vault drops quote",
    "probe quote: held",
  ]);
});

test("the checker catches a controller that gives up on a value dropped as the run ends", () => {
  const result = check(quoted, {
    worlds: [[]],
    controller: onceFoundAgain((mind) => ({
      ...mind,
      terminal: { kind: "unobservable", fact: "quote" },
    })),
  });
  const stuck = result.violations.find(
    ({ property }) => property === "recoverable",
  );
  assert.ok(stuck, "the run cannot recover and the checker does not say so");
  // The last line says what is wrong; the one before it is the last step.
  assert.equal(stuck.trace.at(-2), "the vault drops quote");
});
