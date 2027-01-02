/**
 * Callers die one after another, and the time until the next one comes differs: a
 * token outlasts a short wait and not a long one. So one caller may look at a
 * goal fact, find it good and die before it looks at the next, and the fact ends then.
 *
 * Every caller here dies before a write it was about to make. None of these runs was
 * over, so whoever says at last that it is has to have every goal fact good.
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
  type Vault,
} from "../../src/kernel/index.js";

const MINUTE = 60_000;
/** Longer than a lease. The token outlasts four of these. */
const SHORT = 2 * MINUTE;
/** The token has ended, and the badge has not. */
const LONG = 20 * MINUTE;
const lives: Readonly<Record<string, number>> = {
  account: Infinity,
  token: 10 * MINUTE,
  badge: 60 * MINUTE,
  report: Infinity,
};

const seen = (name: string) =>
  fact({
    description: `The ${name} is good.`,
    value: of<string>(z.string()),
    observable: true,
    discoverable: true,
  });
const step = {
  description: "",
  actor: "machine",
  idempotent: true,
  attempts: 9,
  outcomes: { done: established("") },
} as const;

/** One step gives all the facts, declared in this order. */
const inOneStep = (...order: readonly string[]): Ceremony =>
  defineCeremony({
    id: "one-step",
    title: order.join(", "),
    probeAttempts: 9,
    staleReports: 9,
    facts: Object.fromEntries(order.map((name) => [name, seen(name)])),
    operators: { issue: operator({ ...step, establishes: [...order] }) },
    goal: [...order],
  }) as unknown as Ceremony;

const ceremonies: readonly Ceremony[] = [
  inOneStep("token", "account"),
  inOneStep("account", "token"),
  inOneStep("token", "account", "badge"),
  inOneStep("badge", "token", "account"),
  /** A second step needs the token that the first one gives. */
  defineCeremony({
    id: "two-steps",
    title: "a report sent with a token",
    probeAttempts: 9,
    staleReports: 9,
    facts: { token: seen("token"), report: seen("report") },
    operators: {
      issue: operator({ ...step, establishes: ["token"] }),
      send: operator({
        ...step,
        requires: ["token"],
        establishes: ["report"],
      }),
    },
    goal: ["token", "report"],
  }) as unknown as Ceremony,
];

/** A caller dies before this write of its own, and the next one comes later. */
interface Death {
  readonly before: number;
  readonly then: number;
}

/** The first caller dies, others die in turn, and the last one lives. */
async function drive(ceremony: Ceremony, deaths: readonly Death[]) {
  const values = new Map<string, unknown>();
  const entries: JournalEntry[] = [];
  const kept = memoryVault(values);
  const log = memoryJournal(entries);
  const good = new Map<string, { value: string; until: number }>();
  const goals = Object.keys(ceremony.facts);
  let clock = 1_000;
  let made = 0;
  let writes = 0;
  let diesAt: number | undefined;
  /** Goal facts that the caller of now has asked a probe about. */
  let looked: string[] = [];
  const holds = (name: string) => clock < (good.get(name)?.until ?? 0);
  const write = async <T>(make: () => Promise<T>): Promise<T> => {
    if (diesAt !== undefined && writes >= diesAt) {
      throw new Error("the caller died");
    }
    writes += 1;
    return make();
  };
  const vault: Vault = {
    ...kept,
    put: (...change) => write(() => kept.put(...change)),
    delete: (...change) => write(() => kept.delete(...change)),
  };
  const gives = (...names: readonly string[]) => {
    made += 1;
    const given = names.map((name) => [name, `${name} ${made}`] as const);
    for (const [name, value] of given) {
      good.set(name, { value, until: clock + (lives[name] ?? 0) });
    }
    return { outcome: "done", values: Object.fromEntries(given) };
  };
  const call = () => {
    writes = 0;
    looked = [];
    return advance(ceremony, {
      runId: "run",
      vault,
      journal: {
        read: log.read,
        append: (entry) => write(() => log.append(entry)),
      },
      now: () => clock,
      adapters: {
        probes: Object.fromEntries(
          goals.map((name) => [
            name,
            async () => {
              looked.push(name);
              return holds(name)
                ? { held: true, value: good.get(name)?.value }
                : { held: false };
            },
          ]),
        ),
        operators: {
          issue: async () =>
            gives(...goals.filter((name) => name !== "report")),
          send: async () => gives("report"),
        },
      } as never,
    });
  };

  /** The token was looked at, and not all the rest, and then it ended. */
  let between = 0;
  for (const { before, then } of deaths) {
    diesAt = before;
    const lived = await call().then(
      () => true,
      (error: unknown) => {
        assert.match(String(error), /the caller died/);
        return false;
      },
    );
    if (lived) return undefined;
    const token = holds("token");
    clock += then;
    if (
      token &&
      !holds("token") &&
      made > 0 &&
      entries.some((entry) => entry.kind === "claim" || "resumes" in entry) &&
      looked.includes("token") &&
      looked.length < goals.length
    ) {
      between += 1;
    }
  }
  diesAt = undefined;
  const { status } = await call();
  return {
    between,
    status,
    bad: goals.filter((name) => !holds(name)),
    stored: goals.every((name) => values.get(name) === good.get(name)?.value),
  };
}

for (const ceremony of ceremonies) {
  test(`a look made before a caller died counts no more: ${ceremony.title}`, async () => {
    const wrong: string[] = [];
    let runs = 0;
    let between = 0;
    /** Goes on until the caller lives, for each place among `deaths`. */
    const explore = async (
      waits: readonly number[],
      deaths: readonly Death[] = [],
    ): Promise<void> => {
      const [then, ...rest] = waits;
      if (then === undefined) return;
      for (let before = 0; ; before += 1) {
        const all = [...deaths, { before, then }];
        const ended = await drive(ceremony, all);
        if (ended === undefined) break;
        runs += 1;
        between += ended.between;
        if (ended.status !== "success" || ended.bad.length || !ended.stored) {
          wrong.push(`${JSON.stringify(all)}: ${JSON.stringify(ended)}`);
        }
        await explore(rest, all);
      }
    };
    await explore([SHORT, LONG]);
    await explore([LONG, SHORT]);
    await explore([SHORT, SHORT, LONG]);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} of ${runs} runs`);
    assert.ok(runs > 1_000, `only ${runs} runs`);
    assert.ok(between > 10, `died between two looks ${between} times only`);
  });
}
