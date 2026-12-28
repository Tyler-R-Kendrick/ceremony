/**
 * No page is opened on a goal fact that a dead caller knew before somebody has looked
 * at it: what a person gives on a key that has ended would count as given anew.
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
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type Vault,
} from "../../src/kernel/index.js";
import { LONG, MINUTE, saysOver } from "./dying.js";
import { leasedJournal } from "./world.js";

/** The key is good for ten minutes, and the pass for as long as the key it was given on. */
const LIFE = 10 * MINUTE;
const names = ["key", "pass"] as const;

const ceremonyOf = (declared: readonly string[], shows: readonly string[]) =>
  defineCeremony({
    id: "page",
    title: "page",
    facts: Object.fromEntries(
      declared.map((name) => [
        name,
        fact({
          description: "",
          value: of<string>(z.string()),
          longest: 8,
          observable: true,
          discoverable: true,
        }),
      ]),
    ),
    operators: {
      cut: operator({
        description: "",
        actor: "machine",
        idempotent: true,
        attempts: 9,
        establishes: ["key"],
        outcomes: { done: established("") },
      }),
      approve: operator({
        description: "",
        actor: "human",
        idempotent: true,
        attempts: 9,
        requires: ["key"],
        establishes: ["pass"],
        interface: {
          title: "Go on",
          body: "May we go on?",
          shows,
          actions: [
            { id: "ok", label: "OK", outcome: "done", emphasis: "primary" },
          ],
        },
        outcomes: { done: established("") },
      }),
    },
    goal: [...declared],
  } as never);

const asks = (entry: JournalEntry | undefined): boolean =>
  entry?.kind === "begin" &&
  entry.work.kind === "act" &&
  entry.work.operator === "approve";

/** What came of a run whose caller died before its nth write, to journal or vault. */
interface Paged {
  /** The key was good when the caller died, and no page had been opened. */
  readonly early: boolean;
  /** The page was open, and nobody had answered it. */
  readonly waited: boolean;
  /** The journal said that the run was over. */
  readonly over: boolean;
  /** Pages that later callers opened on a key that had ended. */
  readonly stale: number;
  readonly gone: readonly string[];
}

async function drive(
  ceremony: ReturnType<typeof ceremonyOf>,
  leased: boolean,
  at: number,
): Promise<Paged | undefined> {
  /** Until when each holds. */
  const until = new Map<string, number>();
  let clock = 1_000_000;
  const holds = (name: string): boolean => clock < (until.get(name) ?? 0);
  const entries: JournalEntry[] = [];
  const values = new Map<string, unknown>();
  const lease = leasedJournal(entries);
  const inner = leased ? lease.journal : memoryJournal(entries);
  const kept = memoryVault(values);
  let writes = 0;
  let dead = false;
  const alive = (): void => {
    if (dead) throw new Error("the caller died");
  };
  const write = async <T>(make: () => Promise<T>): Promise<T> => {
    alive();
    dead = writes === at;
    writes += 1;
    alive();
    return make();
  };
  const read = async <T>(make: () => Promise<T>): Promise<T> => {
    alive();
    return make();
  };
  const through = (to: Pick<Journal, "read" | "append">) => ({
    read: () => read(() => to.read()),
    append: (entry: JournalEntry) => write(() => to.append(entry)),
  });
  const journal: Journal = {
    ...through(inner),
    ...(inner.hold && {
      hold: async (owner: string) => {
        const held = await read(() => inner.hold!(owner));
        return (
          held && {
            journal: through(held.journal),
            renew: () => read(() => held.renew()),
            // The dead give nothing up.
            release: async () => (dead ? undefined : held.release()),
          }
        );
      },
    }),
  };
  const vault: Vault = {
    get: (name) => read(() => kept.get(name)),
    version: (name) => read(() => kept.version(name)),
    put: (...change) => write(() => kept.put(...change)),
    delete: (name, over) =>
      // Deleting nothing changes nothing.
      values.has(name)
        ? write(() => kept.delete(name, over))
        : read(() => kept.delete(name, over)),
  };
  const adapters = {
    probes: Object.fromEntries(
      names.map((name) => [
        name,
        async () => {
          alive();
          return holds(name) ? { held: true, value: name } : { held: false };
        },
      ]),
    ),
    operators: {
      cut: async () => {
        alive();
        until.set("key", clock + LIFE);
        return { outcome: "done", values: { key: "key" } };
      },
    },
  };

  let died: Omit<Paged, "stale" | "gone"> | undefined;
  let stale = 0;
  let answer: HumanAnswer | undefined;
  for (let turn = 0; turn < 20; turn += 1) {
    const from = entries.length;
    let status;
    try {
      status = await advance(
        ceremony,
        {
          runId: "run",
          journal,
          vault,
          now: () => clock,
          adapters: adapters as never,
        },
        answer,
      );
    } catch (error) {
      if (!dead) throw error;
    }
    if (dead || status === undefined) {
      // A stage has its caller in its name. The list of those callers comes first,
      // and says nothing about an answer.
      const isStaged = [...values.keys()].some((name) =>
        /^#staged:run:approve:\d+:/.test(name),
      );
      died = {
        early: holds("key") && !entries.some(asks),
        waited: asks(entries.at(-1)) && !isStaged,
        over: saysOver(entries.at(-1)),
      };
      clock += LONG;
      lease.ends();
      dead = false;
      // Nobody heard the answer that it was given.
      answer = undefined;
      continue;
    }
    if (status.status === "awaiting") {
      if (entries.slice(from).some(asks) && !holds("key")) stale += 1;
      // The person says yes, on the key that there is.
      until.set("pass", until.get("key") ?? 0);
      answer = {
        requestId: status.request.requestId,
        action: "ok",
        values: { pass: "pass" },
      };
      continue;
    }
    assert.equal(status.status, "success", `died before ${at}`);
    if (died === undefined) return undefined;
    return { ...died, stale, gone: names.filter((name) => !holds(name)) };
  }
  throw new Error("the run does not end");
}

for (const leased of [false, true]) {
  for (const shows of [[], ["key"]]) {
    for (const declared of [
      ["key", "pass"],
      ["pass", "key"],
    ]) {
      test(`no page is opened on a key that has ended, declared ${declared.join(", ")}${shows.length > 0 ? ", where it shows the key" : ""}${leased ? ", with a lease of the journal" : ""}`, async () => {
        const ceremony = ceremonyOf(declared, shows);
        let early = 0;
        let later = 0;
        for (let at = 0; ; at += 1) {
          const run = await drive(ceremony, leased, at);
          if (run === undefined) break;
          assert.equal(run.stale, 0, `died before ${at}`);
          // An open page waits as if nobody had died, and a run that is over is over.
          if (run.waited || run.over) continue;
          assert.deepEqual(run.gone, [], `died before ${at}`);
          if (run.early) early += 1;
          else later += 1;
        }
        assert.ok(early > 0, "no key ended before the page was opened");
        assert.ok(later > 0, "nobody died once the page was answered");
      });
    }
  }
}
