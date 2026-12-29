/**
 * A journal that wakes its runs is told that a person's answer is about to be put in the
 * vault (`Held.answering`), while it still says that the run waits for them. Nothing
 * else is announced: a machine's step and a look have a journal entry by then that does
 * not wait.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Ceremony,
  type JournalEntry,
} from "../../src/kernel/index.js";

const step = { description: "", idempotent: true, attempts: 3 } as const;
const approving = defineCeremony({
  id: "approving",
  title: "approving",
  facts: {
    host: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
    key: fact({ description: "", value: of<string>() }),
    pass: fact({ description: "", value: of<string>(z.string()), longest: 8 }),
    order: fact({ description: "", value: of<string>(), observable: true }),
  },
  operators: {
    cut: operator({
      ...step,
      actor: "machine",
      requires: ["host"],
      establishes: ["key"],
      outcomes: { done: established("") },
    }),
    approve: operator({
      ...step,
      actor: "human",
      requires: ["key"],
      establishes: ["pass"],
      interface: {
        title: "Go on",
        body: "May we go on?",
        shows: [],
        actions: [
          { id: "ok", label: "OK", outcome: "done", emphasis: "primary" },
        ],
      },
      outcomes: { done: established("") },
    }),
    place: operator({
      ...step,
      actor: "machine",
      requires: ["pass"],
      establishes: ["order"],
      outcomes: { done: established("") },
    }),
  },
  goal: ["order"],
} as never) as unknown as Ceremony;

/** Drives the run to its end and lists what is announced and staged, in order. */
async function drive(hears: boolean) {
  const entries: JournalEntry[] = [];
  const inner = memoryJournal(entries);
  const vault = memoryVault();
  const order: string[] = [];
  const last = () => {
    const entry = entries.at(-1);
    return entry?.kind === "begin" && entry.work.kind === "act"
      ? `${entry.work.operator} begun`
      : entry?.kind;
  };
  const make = (name: string) => async () => ({
    outcome: "done",
    values: { [name]: name },
  });
  const call = (answer?: Parameters<typeof advance>[2]) =>
    advance(
      approving,
      {
        runId: "run",
        journal: {
          ...inner,
          hold: async () => ({
            journal: inner,
            renew: async () => {},
            release: async () => {},
            ...(hears && {
              answering: async () => {
                order.push(`announced: ${last()}`);
              },
            }),
          }),
        },
        vault: {
          ...vault,
          put: (name, value, over) => {
            const staged = /^#staged:run:(\w+)/.exec(name);
            if (staged && !Array.isArray(value)) {
              order.push(`staged: ${staged[1]}`);
            }
            return vault.put(name, value, over);
          },
        },
        adapters: {
          probes: {
            host: async () => ({ held: true, value: "host" }),
            order: async () => ({ held: false }),
          },
          operators: { cut: make("key"), place: make("order") },
        } as never,
      },
      answer,
    );
  const asked = await call();
  assert.equal(asked.status, "awaiting");
  if (asked.status !== "awaiting") throw new Error("the run asks nobody");
  const { requestId } = asked.request;
  const ended = await call({
    requestId,
    action: "ok",
    values: { pass: "pass" },
  });
  assert.equal(ended.status, "success");
  return order;
}

test("only a person's answer is announced, before it is in the vault and the journal", async () => {
  const order = await drive(true);
  assert.deepEqual(
    order.filter((what) => what.startsWith("announced")),
    ["announced: approve begun"],
  );
  assert.equal(
    order.indexOf("announced: approve begun") + 1,
    order.indexOf("staged: approve"),
  );
});

test("a journal that wakes nobody is told nothing", async () => {
  const order = await drive(false);
  assert.ok(order.includes("staged: approve"), order.join(", "));
});
