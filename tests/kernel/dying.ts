/**
 * Small ceremonies whose goal facts end at different times, driven by callers that
 * die at any of their writes, to the journal or to the vault. Another run on the same
 * vault may drop values. The world here knows what holds, and its probes tell the truth.
 */
import fc from "fast-check";
import { z } from "zod";
import {
  advance,
  decide,
  defineCeremony,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  replay,
  type Ceremony,
  type Journal,
  type JournalEntry,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { leasedJournal } from "./world.js";

export const MINUTE = 60_000;
/** Longer than a lease. Each value outlasts a few of these. */
export const SHORT = 2 * MINUTE;
/** A value that is good for ten minutes has ended, and no other. */
export const LONG = 20 * MINUTE;

export interface SmallFact {
  readonly name: string;
  /** How long a value of it is good for. */
  readonly life: number;
  /** Facts it cannot hold without. They come before it in `Small.facts`. */
  readonly requires: readonly string[];
  /** It holds in the world before the run, and only a probe can tell. */
  readonly before: boolean;
}

/** A ceremony whose goal is all of its facts, and what goes on around its run. */
export interface Small {
  readonly facts: readonly SmallFact[];
  /** The names of the facts in the order they are declared in. */
  readonly declared: readonly string[];
  /** The facts each step makes. */
  readonly steps: readonly (readonly string[])[];
  /** What another run drops from the vault. */
  readonly drops: readonly string[];
  /** In which calls it does, by number from 0: once all that the run needs is there. */
  readonly dropsIn: readonly number[];
  /** It drops them too when the run is over, before the next caller comes. */
  readonly dropsLater: boolean;
  /** The journal has a lease of its own on the run. */
  readonly leased: boolean;
  /** How long nobody comes after each death. */
  readonly waits: readonly number[];
}

/** Every ceremony with one to three goal facts, and every way around it. */
export const small: fc.Arbitrary<Small> = fc
  .record({
    count: fc.integer({ min: 1, max: 3 }),
    lives: fc.shuffledSubarray([10 * MINUTE, 60 * MINUTE, Infinity], {
      minLength: 3,
    }),
    /** By pair: whether the later one requires the earlier. */
    requires: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
    before: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
    /** Whether a new step begins at the second fact, and at the third. */
    cuts: fc.tuple(fc.boolean(), fc.boolean()),
    order: fc.shuffledSubarray(["one", "two", "three"], { minLength: 3 }),
    drops: fc.subarray(["one", "two", "three"]),
    dropsIn: fc.subarray([0, 1, 2]),
    dropsLater: fc.boolean(),
    leased: fc.boolean(),
    waits: fc.constantFrom([SHORT, LONG], [LONG, SHORT], [LONG, LONG]),
  })
  .map(({ count, lives, requires, before, cuts, order, drops, ...rest }) => {
    const names = ["one", "two", "three"].slice(0, count);
    const [second, first, both] = requires;
    const facts: SmallFact[] = [];
    names.forEach((name, at) => {
      const on = [
        ...((at === 1 && second) || (at === 2 && first) ? ["one"] : []),
        ...(at === 2 && both ? ["two"] : []),
      ];
      facts.push({
        name,
        life: lives[at] as number,
        requires: on,
        before:
          before[at] === true &&
          on.every((below) => facts.find((f) => f.name === below)?.before),
      });
    });
    const steps: string[][] = [];
    names.forEach((name, at) => {
      if (at === 0 || cuts[at - 1]) steps.push([name]);
      else steps.at(-1)?.push(name);
    });
    const isThere = (name: string) => names.includes(name);
    return {
      facts,
      steps,
      declared: order.filter(isThere),
      drops: drops.filter(isThere),
      ...rest,
    };
  });

function ceremonyOf({ facts, declared, steps }: Small): Ceremony {
  const of_ = (name: string) => facts.find((f) => f.name === name)!;
  return defineCeremony({
    id: "small",
    title: "small",
    probeAttempts: 9,
    staleReports: 9,
    facts: Object.fromEntries(
      declared.map((name) => [
        name,
        fact({
          description: `${name} is good.`,
          value: of<string>(z.string()),
          requires: of_(name).requires,
          observable: true,
          discoverable: true,
        }),
      ]),
    ),
    operators: Object.fromEntries(
      steps.map((makes, at) => [
        `step${at}`,
        operator({
          description: "",
          actor: "machine",
          idempotent: true,
          attempts: 9,
          requires: [
            ...new Set(makes.flatMap((name) => of_(name).requires)),
          ].filter((name) => !makes.includes(name)),
          establishes: [...makes],
          outcomes: { done: established("") },
        }),
      ]),
    ),
    goal: [...declared],
  } as never) as unknown as Ceremony;
}

/** The entry that says that a run is over. */
export const saysOver = (entry: JournalEntry | undefined): boolean =>
  (entry as { readonly kind: string } | undefined)?.kind === "over";

/** The `nth` write of a caller, from 0. `entry` is there when it is one of the journal. */
export interface Write {
  readonly nth: number;
  readonly entry?: JournalEntry;
  /**
   * There when the entry begins a step or says that the run is over: how many such
   * entries the caller has written before.
   */
  readonly telling?: number;
}
/** Whether the caller dies at this write, before it is made or just after. */
export type Dies = (write: Write) => "before" | "after" | undefined;

/** Dies before its nth write. */
export const before =
  (at: number): Dies =>
  ({ nth }) =>
    nth === at ? "before" : undefined;
/**
 * Dies after the nth of its entries that begin a step or say that the run is over: the
 * step is not called, and nobody hears that the run is over. After any other write a
 * caller that dies leaves what one leaves that dies before its next write.
 */
export const after =
  (at: number): Dies =>
  ({ telling }) =>
    telling === at ? "after" : undefined;

/** Where a caller died. A look is a probe of its own whose answer is journaled. */
export type Where =
  | "right before the entry that says over"
  | "right after the entry that says over"
  /** It had looked at a goal fact and not at another, and the vault has them all. */
  | "between two looks"
  /** It had fetched one goal value, and another is still not in the vault. */
  | "between two fetches";

export interface Died {
  readonly where: Where | undefined;
  /** A goal fact ended before the next caller came: where it died between two, one of
   * those it had asked about. */
  readonly ended: boolean;
}

export interface Drove {
  readonly deaths: readonly Died[];
  readonly status: RunStatus["status"];
  /**
   * What the last caller came to: a run whose journal said that it was over, with all
   * its values in the vault or not, or one that was open.
   */
  readonly cameTo: "over" | "over, and a value is gone" | "open";
  /** Goal facts that a probe would now say are not held. */
  readonly gone: readonly string[];
  /** Goal facts whose value in the vault is not the one that holds. */
  readonly unlike: readonly string[];
  /** Goal values missing from the vault when an entry said that the run was over. */
  readonly missing: readonly string[];
  readonly entries: readonly JournalEntry[];
  /** What the last caller asked the probes about, and how much it wrote. */
  readonly probes: readonly string[];
  readonly writes: number;
}

/** A run and its world. Each `call` is another caller. */
export function begin(what: Small) {
  const ceremony = ceremonyOf(what);
  const values = new Map<string, unknown>();
  const entries: JournalEntry[] = [];
  const kept = memoryVault(values);
  const lease = leasedJournal(entries);
  const inner = what.leased ? lease.journal : memoryJournal(entries);
  const goal = what.declared;
  const good = new Map<string, { value: string; until: number }>();
  const missing: string[] = [];
  let clock = 1_000_000;
  let made = 0;
  let calls = 0;

  const factOf = (name: string) => what.facts.find((f) => f.name === name)!;
  const holds = (name: string) => clock < (good.get(name)?.until ?? 0);
  const make = (names: readonly string[]): Record<string, string> => {
    made += 1;
    return Object.fromEntries(
      names.map((name) => {
        const { life, requires } = factOf(name);
        const value = `${name} ${made}`;
        // It ends with the first of those it was made on, also when that is made anew.
        const until = Math.min(
          clock + life,
          ...requires.map((below) => good.get(below)?.until ?? 0),
        );
        good.set(name, { value, until });
        return [name, value];
      }),
    );
  };
  make(what.facts.filter((f) => f.before).map((f) => f.name));

  const isWhole = (): boolean =>
    ![...values.keys()].some((name) => name.startsWith("#staged")) &&
    decide(ceremony.compiled, replay(ceremony.compiled, entries)).kind ===
      "succeed";
  /** What another run on the same vault does. */
  const drop = async (): Promise<void> => {
    for (const name of what.drops) await kept.delete(name);
  };
  const isMissing = (name: string): boolean => !values.has(name);

  const call = async (dies: Dies = () => undefined) => {
    const from = entries.length;
    const probes: string[] = [];
    let writes = 0;
    let told = 0;
    let dead = false;
    let drops = what.dropsIn.includes(calls);
    calls += 1;
    let where: Where | undefined;
    /** Goal facts this caller has asked about, or made, by its entries. */
    const answered = (kind: "probe" | "act"): string[] =>
      entries
        .slice(from)
        .flatMap((entry) =>
          entry.kind !== "end"
            ? []
            : entry.result.kind === "probe" && kind === "probe"
              ? [entry.result.fact]
              : entry.result.kind === "act" && kind === "act"
                ? what.steps[Number(entry.result.operator.slice(4))]!
                : [],
        );
    let asked: readonly string[] = [];
    const bury = (write: Write, when: "before" | "after"): void => {
      dead = true;
      if (saysOver(write.entry)) {
        where = `right ${when} the entry that says over`;
        return;
      }
      asked = answered("probe");
      const last = entries.at(-1);
      if (
        entries.length === from ||
        last?.kind !== "end" ||
        last.result.kind !== "probe" ||
        !isWhole()
      ) {
        return;
      }
      if (goal.some(isMissing)) {
        if (asked.some((name) => !isMissing(name))) {
          where = "between two fetches";
        }
      } else {
        const seen = [...asked, ...answered("act")];
        if (goal.some((name) => !seen.includes(name))) {
          where = "between two looks";
        }
      }
    };
    const alive = (): void => {
      if (dead) throw new Error("the caller died");
    };
    const write = async <T>(
      make: () => Promise<T>,
      entry?: JournalEntry,
    ): Promise<T> => {
      alive();
      const tells =
        saysOver(entry) ||
        (entry?.kind === "begin" && entry.work.kind === "act");
      const one: Write = {
        nth: writes,
        ...(entry && { entry }),
        ...(tells && { telling: told }),
      };
      if (tells) told += 1;
      const death = dies(one);
      if (death === "before") {
        bury(one, death);
        alive();
      }
      writes += 1;
      if (saysOver(entry)) missing.push(...goal.filter(isMissing));
      const reply = await make();
      if (drops && !saysOver(entry) && isWhole()) {
        drops = false;
        await drop();
      }
      if (death === "after") {
        bury(one, death);
        alive();
      }
      return reply;
    };
    const read = async <T>(ask: () => Promise<T>): Promise<T> => {
      alive();
      return ask();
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
    const through = (at: Pick<Journal, "read" | "append">) => ({
      read: () => read(() => at.read()),
      append: (entry: JournalEntry) => write(() => at.append(entry), entry),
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
    const adapters = {
      probes: Object.fromEntries(
        goal.map((name) => [
          name,
          async () => {
            alive();
            probes.push(name);
            return holds(name)
              ? { held: true, value: good.get(name)?.value }
              : { held: false };
          },
        ]),
      ),
      operators: Object.fromEntries(
        what.steps.map((names, at) => [
          `step${at}`,
          async () => {
            alive();
            return { outcome: "done", values: make(names) };
          },
        ]),
      ),
    };
    let status: RunStatus["status"] | undefined;
    try {
      ({ status } = await advance(ceremony, {
        runId: "run",
        vault,
        journal,
        now: () => clock,
        adapters: adapters as never,
      }));
    } catch (error) {
      if (!dead) throw error;
    }
    // One that died with its last write made has not answered either.
    return dead
      ? { died: true as const, where, asked, probes, writes }
      : { died: false as const, status: status!, probes, writes };
  };

  return {
    call,
    drop,
    entries,
    holds,
    values,
    missing,
    goal,
    unlike: () =>
      goal.filter((name) => values.get(name) !== good.get(name)?.value),
    wait: (time: number): void => {
      clock += time;
      lease.ends();
    },
  };
}

/**
 * Callers die one after the other, and the last one lives. Nothing is returned where
 * one of those that were to die has lived.
 */
export async function drive(
  what: Small,
  dying: readonly Dies[],
): Promise<Drove | undefined> {
  const run = begin(what);
  const deaths: Died[] = [];
  for (const [at, dies] of dying.entries()) {
    const ended = await run.call(dies);
    if (!ended.died) return undefined;
    const { where } = ended;
    const known = where?.startsWith("between") ? ended.asked : run.goal;
    const held = known.filter(run.holds);
    run.wait(what.waits[at % what.waits.length] as number);
    deaths.push({ where, ended: held.some((name) => !run.holds(name)) });
    // There is a next one to come after this.
    if (
      what.dropsLater &&
      at + 1 < dying.length &&
      saysOver(run.entries.at(-1))
    ) {
      await run.drop();
    }
  }
  const wasOver = saysOver(run.entries.at(-1));
  const isWhole = run.goal.every((name) => run.values.has(name));
  const last = await run.call();
  if (last.died) throw new Error("the last caller was to live");
  return {
    deaths,
    status: last.status,
    cameTo: !wasOver ? "open" : isWhole ? "over" : "over, and a value is gone",
    gone: run.goal.filter((name) => !run.holds(name)),
    unlike: run.unlike(),
    missing: run.missing,
    entries: run.entries,
    probes: last.probes,
    writes: last.writes,
  };
}

/** Goal facts a run succeeded on that do not hold, or whose value is an old one. */
export function endedOn(ended: Drove): string[] {
  // One that was over is not looked at again, but for a value that is gone.
  if (ended.status !== "success" || ended.cameTo !== "open") return [];
  return ended.gone.length > 0
    ? ended.gone.map((name) => `success without a ${name} that holds`)
    : ended.unlike.map((name) => `success with an old ${name}`);
}

/** What else is wrong with how a run ended. */
export function wrongWith(ended: Drove): string[] {
  const { status, cameTo, missing, probes, writes } = ended;
  if (status !== "success") return [`the run ended with ${status}`];
  const wrong = missing.map((name) => `said to be over with no ${name} stored`);
  if (!saysOver(ended.entries.at(-1))) {
    wrong.push("success, and the journal does not say over");
  }
  if (cameTo === "over") {
    wrong.push(...probes.map((name) => `over, and the ${name} is looked at`));
    if (writes > 0) wrong.push(`over, and written to ${writes} times`);
  }
  return wrong;
}
