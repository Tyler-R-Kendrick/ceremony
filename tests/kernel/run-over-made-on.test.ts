/**
 * No step is given a goal fact that a dead caller knew before somebody has looked at it,
 * and a run that could not write that it is over has not succeeded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  defineCeremony,
  established,
  fact,
  JournalConflict,
  memoryJournal,
  memoryVault,
  of,
  operator,
  type Held,
  type Journal,
  type JournalEntry,
} from "../../src/kernel/index.js";
import {
  before,
  begin,
  drive,
  endedOn,
  LONG,
  MINUTE,
  saysOver,
  SHORT,
  wrongWith,
  type Small,
} from "./dying.js";

/** The badge comes with the key, and the pass is made on the key alone. */
const keyed = (declared: readonly string[], leased: boolean): Small => ({
  facts: [
    { name: "key", life: 10 * MINUTE, requires: [], before: false },
    { name: "badge", life: Infinity, requires: ["key"], before: false },
    { name: "pass", life: 60 * MINUTE, requires: ["key"], before: false },
  ],
  declared,
  steps: [["key", "badge"], ["pass"]],
  drops: [],
  dropsIn: [],
  dropsLater: false,
  leased,
  waits: [LONG, SHORT],
});
const orders = [
  ["key", "badge", "pass"],
  ["key", "pass", "badge"],
  ["badge", "key", "pass"],
  ["badge", "pass", "key"],
  ["pass", "key", "badge"],
  ["pass", "badge", "key"],
];
const makesPass = (entry: JournalEntry): boolean =>
  entry.kind === "begin" &&
  entry.work.kind === "act" &&
  entry.work.operator === "step1";

for (const leased of [false, true]) {
  for (const declared of orders) {
    test(`a pass made on a key that has ended does not count, declared ${declared.join(", ")}${leased ? ", with a lease of the journal" : ""}`, async () => {
      const what = keyed(declared, leased);
      let reached = 0;
      for (let at = 0; ; at += 1) {
        const run = await drive(what, [before(at)]);
        if (run === undefined) break;
        assert.deepEqual(endedOn(run), [], `died before ${at}`);
        assert.deepEqual(wrongWith(run), [], `died before ${at}`);
        const from = run.entries.findIndex(
          (entry) =>
            entry.kind === "claim" ||
            (entry.kind !== "over" && entry.resumes === true),
        );
        // The pass was still to be made, and the key was there and has ended.
        if (
          run.deaths[0]?.ended &&
          !run.entries.slice(0, from).some(makesPass)
        ) {
          reached += 1;
        }
        const made = run.entries.filter(makesPass).length;
        assert.ok(made <= 2, `made ${made} times, died before ${at}`);
      }
      assert.ok(reached > 0, "no key ended before the pass was made");
    });
  }
}

/** What each step makes, and what on. The first makes a key that is good for ten minutes. */
type Steps = Readonly<
  Record<string, { readonly makes: string; readonly on?: string }>
>;
const cut = { makes: "key" };
const issue = { makes: "pass", on: "key" };

for (const [how, declared, goal, steps] of [
  [
    "by way of a fact that is not in the goal and requires the key",
    ["pass", "key", "ticket"],
    ["pass", "key"],
    {
      cut,
      print: { makes: "ticket", on: "key" },
      issue: { makes: "pass", on: "ticket" },
    },
  ],
  [
    "where a key can be renewed",
    ["pass", "key"],
    ["pass", "key"],
    { cut, issue, renew: { makes: "key", on: "key" } },
  ],
  [
    "where a pass can be changed for a key",
    ["pass", "key"],
    ["pass", "key"],
    { cut, issue, change: { makes: "key", on: "pass" } },
  ],
] satisfies [string, string[], string[], Steps][]) {
  test(`nor does one made on it ${how}`, async () => {
    const makers: Steps = steps;
    const ceremony = defineCeremony({
      id: "made-on",
      title: "made on",
      facts: Object.fromEntries(
        declared.map((name) => [
          name,
          fact({
            description: "",
            value: of<string>(z.string()),
            observable: true,
            discoverable: true,
            requires: name === "ticket" ? ["key"] : [],
          }),
        ]),
      ),
      operators: Object.fromEntries(
        Object.entries(makers).map(([name, { makes, on }]) => [
          name,
          operator({
            description: "",
            actor: "machine",
            idempotent: true,
            attempts: 9,
            requires: on === undefined ? [] : [on],
            establishes: [makes],
            outcomes: { done: established("") },
          }),
        ]),
      ),
      goal,
    } as never);
    let ran = 0;
    for (let at = 0, died = true; died; at += 1) {
      died = false;
      /** Until when each holds. One is good for no longer than what it is made on. */
      const until = new Map<string, number>();
      let clock = 0;
      const entries: JournalEntry[] = [];
      const journal = memoryJournal(entries);
      const vault = memoryVault();
      const probes: string[] = [];
      const call = (to: Journal) =>
        advance(ceremony, {
          runId: "run",
          vault,
          journal: to,
          now: () => clock,
          adapters: {
            probes: Object.fromEntries(
              declared.map((name) => [
                name,
                async () => {
                  probes.push(name);
                  return clock < (until.get(name) ?? 0)
                    ? { held: true, value: name }
                    : { held: false };
                },
              ]),
            ),
            operators: Object.fromEntries(
              Object.entries(makers).map(([name, { makes, on }]) => [
                name,
                async () => {
                  until.set(
                    makes,
                    on === undefined
                      ? clock + 10 * MINUTE
                      : (until.get(on) ?? 0),
                  );
                  return { outcome: "done", values: { [makes]: name } };
                },
              ]),
            ),
          } as never,
        });
      await call({
        ...journal,
        append: async (entry) => {
          died ||= entry.seq === at;
          // Not one that gives its lease up.
          if (died) throw new JournalConflict(0, 0);
          await journal.append(entry);
        },
      }).catch(() => undefined);
      if (!died) break;
      ran += 1;
      clock += LONG;
      probes.length = 0;
      assert.equal((await call(journal)).status, "success", `at ${at}`);
      for (const name of declared) {
        assert.ok(
          clock < (until.get(name) ?? 0),
          `success without a ${name} that holds, at ${at}`,
        );
      }
      assert.ok(probes.length <= 2 * declared.length + 1, probes.join());
    }
    assert.ok(ran >= 5, `died ${ran} times only`);
  });
}

const plain = defineCeremony({
  id: "plain",
  title: "plain",
  facts: {
    key: fact({
      description: "",
      value: of<string>(z.string()),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    cut: operator({
      description: "",
      actor: "machine",
      idempotent: true,
      establishes: ["key"],
      outcomes: { done: established("") },
    }),
  },
  goal: ["key"],
});

for (const refusal of [
  new JournalConflict(1, 2),
  new Error("the store is away"),
]) {
  for (const holds of [false, true]) {
    test(`a caller that lives and may not write that the run is over does not answer success: ${refusal.name}${holds ? ", with a lease of the journal" : ""}`, async () => {
      const entries: JournalEntry[] = [];
      const inner = memoryJournal(entries);
      let refuses = true;
      let ended = 0;
      const through = {
        read: inner.read,
        append: async (entry: JournalEntry) => {
          if (refuses && saysOver(entry)) throw refusal;
          await inner.append(entry);
        },
      };
      const held: Held = {
        journal: through,
        renew: async () => undefined,
        ended: async () => {
          ended += 1;
        },
        release: async () => undefined,
      };
      const journal: Journal = {
        ...through,
        ...(holds && { hold: async () => held }),
      };
      const vault = memoryVault();
      const probes: string[] = [];
      const call = () =>
        advance(plain, {
          runId: "run",
          vault,
          journal,
          adapters: {
            probes: {
              key: async () => {
                probes.push("key");
                return entries.length < 3
                  ? { held: false }
                  : { held: true, value: "key" };
              },
            },
            operators: {
              cut: async () => ({
                outcome: "done" as const,
                values: { key: "key" },
              }),
            },
          },
        });
      await assert.rejects(call(), (error) => error === refusal);
      assert.ok(!entries.some(saysOver));
      assert.equal(ended, 0, "the journal was told that the run has ended");
      refuses = false;
      probes.length = 0;
      assert.equal((await call()).status, "success");
      assert.deepEqual(probes, ["key"]);
      assert.ok(saysOver(entries.at(-1)));
      assert.equal(ended, holds ? 1 : 0);
    });
  }
}

test("a run that was over and lost one value asks for that one alone", async () => {
  const run = begin({
    facts: [
      { name: "key", life: 10 * MINUTE, requires: [], before: false },
      { name: "badge", life: 60 * MINUTE, requires: [], before: false },
    ],
    declared: ["key", "badge"],
    steps: [["key"], ["badge"]],
    drops: ["badge"],
    dropsIn: [],
    dropsLater: false,
    leased: false,
    waits: [LONG],
  });
  await run.call();
  run.wait(LONG);
  await run.drop();
  const next = await run.call();
  assert.ok(!next.died && next.status === "success");
  assert.deepEqual(next.probes, ["badge"]);
  assert.ok(!run.holds("key"));
  assert.ok(saysOver(run.entries.at(-1)));
});
