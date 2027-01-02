/**
 * A provider that asks to be left alone ends the call of `advance`. Whoever calls once
 * the rest is over goes on with a run that waited, and not with a dead caller's work. So
 * nobody looks again at what the run holds.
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
  retry,
  type Ceremony,
  type JournalEntry,
} from "../../src/kernel/index.js";

const seen = (description: string) =>
  fact({
    description,
    value: of<string>(),
    observable: true,
    discoverable: true,
  });
const step = {
  description: "",
  actor: "machine",
  idempotent: true,
  attempts: 3,
} as const;
const sending = defineCeremony({
  id: "sending",
  title: "sending",
  facts: { token: seen("A token is held."), report: seen("It is sent.") },
  operators: {
    issue: operator({
      ...step,
      establishes: ["token"],
      outcomes: { done: established("") },
    }),
    send: operator({
      ...step,
      requires: ["token"],
      establishes: ["report"],
      outcomes: { done: established(""), later: retry("") },
    }),
  },
  goal: ["report", "token"],
}) as unknown as Ceremony;

const REST = 5_000;

/** Drives a run whose first `send` is told to come later. */
async function rested(diesAfterRest: boolean) {
  const entries: JournalEntry[] = [];
  const vault = memoryVault();
  const inner = memoryJournal(entries);
  const probes: string[] = [];
  let clock = 1_000;
  let sends = 0;
  let dies = false;
  const world = new Map<string, string>();
  const probe = (name: string) => async () => {
    probes.push(name);
    const value = world.get(name);
    return value === undefined ? { held: false } : { held: true, value };
  };
  const make = (name: string) => {
    world.set(name, name);
    return { outcome: "done", values: { [name]: name } };
  };
  const call = () =>
    advance(sending, {
      runId: "run",
      vault,
      now: () => clock,
      journal: {
        read: inner.read,
        append: async (entry) => {
          await inner.append(entry);
          if (dies && entry.kind === "begin") throw new Error("died");
        },
      },
      adapters: {
        probes: { token: probe("token"), report: probe("report") },
        operators: {
          issue: async () => make("token"),
          send: async () =>
            (sends += 1) === 1
              ? { outcome: "later", retryAfter: REST }
              : make("report"),
        },
      } as never,
    });
  assert.deepEqual(await call(), { status: "waiting", wakeAt: clock + REST });
  clock += REST;
  probes.length = 0;
  if (diesAfterRest) {
    dies = true;
    await assert.rejects(call(), /died/);
    dies = false;
  }
  assert.equal((await call()).status, "success");
  const resumed = entries.filter(
    (entry) => "resumes" in entry && entry.resumes,
  );
  return { probes, resumed: resumed.length };
}

test("a run that waited for a provider's rest asks no probe about what it holds", async () => {
  assert.deepEqual(await rested(false), { probes: [], resumed: 0 });
});

test("a run whose caller died after that rest looks at what it holds", async () => {
  const { probes, resumed } = await rested(true);
  assert.equal(resumed, 1);
  assert.ok(probes.includes("token"));
});
