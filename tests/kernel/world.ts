import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import fc from "fast-check";
import { z } from "zod";
import {
  advance,
  bits,
  decide,
  defineCeremony,
  established,
  fact,
  LeaseLost,
  memoryJournal,
  memoryVault,
  of,
  operator,
  rank,
  replay,
  DEFECT_TAG,
  JournalConflict,
  type Ceremony,
  type CeremonyDecl,
  type CompiledOperator,
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type OperatorDecl,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { options, wellFormedDecl, withStringValues } from "./support.js";

/**
 * Where scripted runs are journaled. It is asked once for every run, and what it
 * gives opens that run's journal, anew for every read and every append: as from
 * another process, with nothing in common but what is stored.
 */
export type Journals = () => () => Journal;

/** Where one scripted run keeps its values. */
export interface KeptAt {
  /** Opens the vault, anew for every call of it: as from another process. */
  readonly open: () => Vault;
  /** Called once the run has ended, with what a vault in memory has by then. */
  readonly ended: (values: ReadonlyMap<string, unknown>) => Promise<void>;
}

/** It is asked once for every run, and what it gives is empty. */
export type Vaults = () => KeptAt;

/**
 * The vault `open` gives, held to what `memory` does. Every call is made of both
 * and has to be answered alike. Versions are strings of each vault's own, so
 * what has to agree is whether the version of a name is one it had before.
 */
export function heldTo(
  memory: Vault,
  open: () => Vault,
  problem: (what: string) => void,
): Vault {
  /** By name: the version in memory for each one the other vault has given. */
  const known = new Map<string, Map<string, string>>();
  const change = async (
    how: string,
    name: string,
    over: string | undefined,
    make: (vault: Vault, over: string | undefined) => Promise<boolean>,
  ): Promise<boolean> => {
    const done = await make(open(), over);
    const expected = await make(
      memory,
      over === undefined ? undefined : (known.get(name)?.get(over) ?? over),
    );
    if (done !== expected) {
      problem(
        `${how} ${name} ${over === undefined ? "over anything" : "over a version"} answered ${done}, not ${expected}`,
      );
    }
    return done;
  };
  return {
    get: async (name) => {
      const value = await open().get(name);
      const expected = await memory.get(name);
      if (!isDeepStrictEqual(value, expected)) {
        problem(
          `kept ${JSON.stringify(expected)} as ${name} and got ${JSON.stringify(value)}`,
        );
      }
      return value;
    },
    version: async (name) => {
      const version = await open().version(name);
      const expected = await memory.version(name);
      const before = known.get(name) ?? new Map<string, string>();
      known.set(name, before);
      for (const [had, inMemory] of before) {
        if ((had === version) === (inMemory === expected)) continue;
        problem(
          had === version
            ? `a version of ${name} came back`
            : `the version of ${name} is another one, and nothing was changed`,
        );
      }
      before.set(version, expected);
      return version;
    },
    put: (name, value, over) =>
      change("a put of", name, over, (vault, version) =>
        vault.put(name, value, version),
      ),
    delete: (name, over) =>
      change("a deletion of", name, over, (vault, version) =>
        vault.delete(name, version),
      ),
  };
}

class Crash extends Error {}

type Awaiting = Extract<RunStatus, { status: "awaiting" }>;

/** What the clock running out may mean. It never means that a fact is gone. */
const EXPIRY_KINDS = ["unsure", "retry", "blocked", "terminal"] as const;

const LENGTHS = [1, 2, 1_000, 3_600_000];

/**
 * The same ceremony with a deadline on some of its human steps, chosen by
 * `pick`. A step that declares no outcome its deadline may name is given one.
 */
export function withDeadlines(decl: CeremonyDecl, pick: number): Ceremony {
  const operators: Record<string, OperatorDecl> = {};
  Object.entries(decl.operators).forEach(([id, op], index) => {
    const dice = Math.floor(pick / 5 ** index) + index;
    if (op.actor !== "human" || dice % 5 === 0) {
      operators[id] = op;
      return;
    }
    // The person may still act after the clock has run out, and only "unsure"
    // says so. Where acting twice is harmless the other endings are true too.
    const allowed = Object.entries(op.outcomes).filter(
      ([, { effect }]) =>
        effect.kind === "unsure" ||
        (op.idempotent &&
          (EXPIRY_KINDS as readonly string[]).includes(effect.kind)),
    );
    const outcomes =
      allowed.length > 0
        ? op.outcomes
        : {
            ...op.outcomes,
            ranOut: { effect: { kind: "unsure" as const }, description: "" },
          };
    operators[id] = {
      ...op,
      outcomes,
      expires: {
        after: LENGTHS[dice % LENGTHS.length] as number,
        outcome: allowed[dice % allowed.length]?.[0] ?? "ranOut",
      },
    };
  });
  return defineCeremony({
    id: decl.id,
    title: decl.title,
    facts: decl.facts,
    operators,
    goal: decl.goal,
    ...(decl.probeAttempts === undefined
      ? {}
      : { probeAttempts: decl.probeAttempts }),
    ...(decl.staleReports === undefined
      ? {}
      : { staleReports: decl.staleReports }),
  } as never) as unknown as Ceremony;
}

/**
 * A world that answers the interpreter the way the declarations allow, with
 * every choice taken from a script: which outcome an operator reports, whether
 * a reply is lost, when the environment removes a fact, when the process dies,
 * when a second caller comes in while a machine step is in flight, when the
 * vault is found to have dropped a value, whether a
 * person answers before a deadline, at it, after it or never, how long a provider
 * asks to be left alone. The clock is the world's own and moves only when a caller
 * waits for a lease or such a rest to run out and while a request with a deadline
 * is open.
 */
export class World {
  readonly held = new Set<string>();
  /** Removed by the environment since the interpreter last saw it. */
  readonly stale = new Set<string>();
  /** Everything the run has journaled, as it was handed over. */
  readonly entries: JournalEntry[] = [];
  readonly values = new Map<string, unknown>();
  readonly orphans = new Set<string>();
  readonly problems: string[] = [];
  clock = 1_000_000;
  /** The last answer given, which a second caller may send again. */
  said: HumanAnswer | undefined;
  /** The step of the first caller was ended by a second one. */
  overtaken = false;
  /** The host woke the run before its time: nothing may be different. */
  early: { readonly status: RunStatus; readonly stored: string } | undefined;
  /** By operator: until when its provider asked to be left alone, if journaled. */
  private readonly rests = new Map<string, number>();
  /** The rest a provider has just asked for, which no entry says yet. */
  private resting: { readonly id: string; readonly until: number } | undefined;
  /** By the position a request was opened at: the ending the journal must give it. */
  readonly endings = new Map<number, string>();
  /** By request: what the clock read when it was first seen. */
  private readonly opened = new Map<string, number>();
  /** A second caller is at work; no third one comes in. */
  private crowded = false;
  private calls = 0;
  private cursor = 0;
  private removals = 2;
  private drops = 2;
  private serial = 0;

  constructor(
    readonly ceremony: Ceremony,
    private readonly script: readonly number[],
    start: readonly string[],
    /** Without it the run is journaled in `entries` alone. */
    private readonly open?: () => Journal,
    /** Without it the run keeps its values in `values` alone. */
    private readonly at?: KeptAt,
  ) {
    for (const name of start) {
      this.held.add(name);
      this.values.set(name, this.value(name));
    }
  }

  private next(bound: number): number {
    const value = this.script[this.cursor % this.script.length] as number;
    this.cursor += 1;
    return value % bound;
  }

  private mask(): number {
    const compiled = this.ceremony.compiled;
    let mask = 0;
    for (const name of this.held) {
      mask |= 1 << (compiled.factIndex.get(name) as number);
    }
    return mask;
  }

  private remove(mask: number): string[] {
    const compiled = this.ceremony.compiled;
    const gone: string[] = [];
    for (const f of bits(mask)) {
      const name = compiled.factNames[f] as string;
      if (this.held.delete(name)) gone.push(name);
    }
    return gone;
  }

  private disturb(): void {
    const compiled = this.ceremony.compiled;
    if (this.removals === 0 || this.next(6) !== 0) return;
    const candidates = bits(this.mask() & compiled.volatile);
    if (candidates.length === 0) return;
    const victim = candidates[this.next(candidates.length)] as number;
    this.removals -= 1;
    for (const name of this.remove(compiled.above[victim] as number)) {
      this.stale.add(name);
    }
  }

  private value(name: string): string {
    this.serial += 1;
    return `value:${name}:${this.serial}`;
  }

  private effect(op: CompiledOperator, replyLost: boolean): void {
    const compiled = this.ceremony.compiled;
    const all = (this.mask() & op.establishes) === op.establishes;
    if (!op.idempotent && all) {
      this.problems.push(`${op.id} landed on top of itself`);
    }
    const spent = this.remove(op.consumes);
    let gained = op.establishes;
    if (replyLost) {
      // Spent behind a lost reply: gone without the interpreter seeing it.
      for (const name of spent) this.stale.add(name);
      // What lived only in the reply is held by nobody, nor is what rests on it.
      for (const f of bits(op.establishes & ~compiled.discoverable)) {
        gained &= ~(compiled.above[f] as number);
      }
      if (op.leavesResidue) this.orphans.add(op.id);
    }
    for (const f of bits(gained)) {
      const name = compiled.factNames[f] as string;
      this.held.add(name);
      this.stale.delete(name);
    }
  }

  /** One outcome the declarations allow in the current world. */
  private outcome(op: CompiledOperator): {
    readonly outcome: string;
    readonly values?: Record<string, unknown>;
    readonly lost?: boolean;
  } {
    const compiled = this.ceremony.compiled;
    this.disturb();
    const world = this.mask();
    const ready = (world & op.requires) === op.requires;
    const truthful = op.outcomes.filter((outcome) =>
      outcome.kind === "established"
        ? ready
        : outcome.kind === "invalidates"
          ? (outcome.facts & ~world) !== 0
          : false,
    );
    const others = op.outcomes.filter(
      (outcome) =>
        outcome.kind !== "established" && outcome.kind !== "invalidates",
    );
    const cooperate = truthful.length > 0 && this.next(4) !== 0;
    if (!cooperate && this.next(3) === 0) {
      const happened = ready && this.next(2) === 0;
      if (happened) this.effect(op, true);
      return { outcome: "", lost: true };
    }
    const pool = cooperate || others.length === 0 ? truthful : others;
    if (pool.length === 0) return { outcome: "", lost: true };
    const chosen = pool[this.next(pool.length)] as (typeof pool)[number];
    if (chosen.kind === "unsure" && ready && this.next(2) === 0) {
      this.effect(op, true);
    }
    if (chosen.kind !== "established") return { outcome: chosen.tag };
    this.effect(op, false);
    const values: Record<string, unknown> = {};
    for (const f of bits(op.establishes)) {
      const name = compiled.factNames[f] as string;
      values[name] = this.value(name);
    }
    return { outcome: chosen.tag, values };
  }

  /**
   * A value the vault turns out not to have when it is asked for it. One that
   * no probe can find was held by nobody else, so it is gone with all that
   * rests on it. While a person's request is open the vault keeps its values.
   */
  private async drop(name: string): Promise<void> {
    const compiled = this.ceremony.compiled;
    const fact = compiled.factIndex.get(name);
    if (fact === undefined || this.drops === 0 || !this.values.has(name)) {
      return;
    }
    const last = this.entries.at(-1);
    if (
      last?.kind === "begin" &&
      last.work.kind === "act" &&
      compiled.operators[
        compiled.operatorIndex.get(last.work.operator) as number
      ]?.human
    ) {
      return;
    }
    if (this.next(8) !== 0) return;
    this.drops -= 1;
    await this.kept.delete(name);
    tally["values dropped"] += 1;
    if ((compiled.discoverable & (1 << fact)) !== 0) return;
    for (const gone of this.remove(compiled.above[fact] as number)) {
      this.stale.add(gone);
    }
  }

  /** Set before anything is asked of the vault. */
  private kept = memoryVault(this.values);

  readonly vault: Vault = {
    get: async (name) => {
      await this.drop(name);
      return this.kept.get(name);
    },
    version: (name) => this.kept.version(name),
    put: (name, value, over) => this.kept.put(name, value, over),
    delete: (name, over) => this.kept.delete(name, over),
  };

  /** Store what the run starts with, where it keeps its values elsewhere too. */
  async begin(): Promise<void> {
    if (this.at === undefined) return;
    const { open } = this.at;
    for (const [name, value] of this.values) await open().put(name, value);
    this.kept = heldTo(memoryVault(this.values), open, (what) =>
      this.problems.push(what),
    );
  }

  /** What is left in the vault once the run has ended: facts and nothing else. */
  async end(): Promise<void> {
    const left = [...this.values.keys()].filter((name) =>
      /^#(staged|page)/.test(name),
    );
    assert.deepEqual(left, [], "the run has ended and left these behind");
    await this.at?.ended(this.values);
  }

  /** What every caller of this run is given. */
  deps() {
    return {
      runId: "run",
      adapters: this.adapters as never,
      journal: this.journal,
      vault: this.vault,
      now: () => this.clock,
    };
  }

  /** A caller may only be told to wait for work that is the machine's. */
  checkBusy(until: number): void {
    const compiled = this.ceremony.compiled;
    const last = this.entries.at(-1);
    const machine =
      last?.kind === "begin" &&
      (last.work.kind === "probe" ||
        !compiled.operators[
          compiled.operatorIndex.get(last.work.operator) as number
        ]?.human);
    if (!machine) this.problems.push("busy with nothing in flight");
    if (!(until > this.clock)) {
      this.problems.push(`busy until ${until}, which is not ahead`);
    }
  }

  /**
   * A second caller while the operator `id` is in flight: it is told to wait
   * and leaves everything as it was. Returns when the wait ends.
   */
  private async intrude(id: string): Promise<number | undefined> {
    if (this.crowded || this.next(3) !== 0) return undefined;
    const seen = (): string =>
      JSON.stringify([
        this.entries,
        [...this.values],
        [...this.held],
        this.calls,
      ]);
    const before = seen();
    const answer = this.next(2) === 0 ? this.said : undefined;
    this.crowded = true;
    try {
      const status = await advance(this.ceremony, this.deps(), answer);
      if (status.status !== "busy") {
        this.problems.push(
          `a second caller got "${status.status}" while ${id} was in flight`,
        );
        return undefined;
      }
      this.checkBusy(status.until);
      tally.busy += 1;
      return status.until;
    } catch (error) {
      this.problems.push(
        `a second caller failed while ${id} was in flight: ${String(error)}`,
      );
      return undefined;
    } finally {
      this.crowded = false;
      if (seen() !== before) {
        this.problems.push(
          `a second caller changed something while ${id} was in flight`,
        );
      }
    }
  }

  /** The lease runs out before the reply is in, and a second caller goes on. */
  private async overtake(id: string, until: number): Promise<void> {
    this.clock = until;
    const length = this.entries.length;
    this.crowded = true;
    try {
      const status = await advance(this.ceremony, this.deps());
      if (status.status === "busy") {
        this.problems.push(`${id} was still leased at the end of its lease`);
      }
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
    } finally {
      this.crowded = false;
      this.overtaken = this.entries.length > length;
      if (this.overtaken) tally.overtaken += 1;
    }
  }

  readonly journal: Journal = {
    read: async () => {
      if (this.open === undefined) return this.entries.slice();
      const read = await this.open().read();
      if (!isDeepStrictEqual(read, this.entries)) {
        this.problems.push(
          `journaled ${JSON.stringify(this.entries)} and read ${JSON.stringify(read)}`,
        );
      }
      return read;
    },
    append: async (entry) => {
      if (entry.seq !== this.entries.length) {
        // A journal that is not the world's own has to refuse this by itself.
        await this.open?.().append(entry);
        if (this.open !== undefined) {
          this.problems.push(`the journal took entry ${entry.seq} out of turn`);
        }
        throw new JournalConflict(entry.seq, this.entries.length);
      }
      const dice = this.next(12);
      if (dice === 0) throw new Crash("died before the write");
      await this.open?.().append(entry);
      this.entries.push(entry);
      if (entry.kind === "end") {
        const { result } = entry;
        const asked = this.resting;
        this.resting = undefined;
        if (
          asked !== undefined &&
          result.kind === "act" &&
          result.operator === asked.id &&
          result.outcome !== DEFECT_TAG
        ) {
          this.rests.set(asked.id, asked.until);
        }
      }
      if (dice === 1) throw new Crash("died after the write");
    },
  };

  readonly adapters = {
    probes: new Proxy(
      {},
      {
        get:
          (_, name: string) =>
          async (context: { read(fact: string): Promise<unknown> }) => {
            const compiled = this.ceremony.compiled;
            this.calls += 1;
            this.disturb();
            if (this.next(8) === 0) throw new Error("probe failed");
            this.stale.delete(name);
            if (!this.held.has(name)) return { held: false };
            const fact = compiled.factIndex.get(name) as number;
            if ((compiled.discoverable & (1 << fact)) !== 0) {
              return { held: true, value: this.value(name) };
            }
            // Not findable from nothing: only what is stored can be confirmed.
            const stored = await context.read(name);
            if (!this.held.has(name)) return { held: false };
            if (stored === undefined) {
              this.problems.push(`${name} holds with no stored value`);
              return { held: false };
            }
            return { held: true, value: stored };
          },
      },
    ),
    operators: new Proxy(
      {},
      {
        get:
          (_, id: string) =>
          async (context: { values: Record<string, unknown> }) => {
            const compiled = this.ceremony.compiled;
            this.calls += 1;
            const op = compiled.operators[
              compiled.operatorIndex.get(id) as number
            ] as CompiledOperator;
            this.resting = undefined;
            if (this.clock < (this.rests.get(id) ?? 0)) {
              this.problems.push(
                `${id} was called at ${this.clock} and rests until ${this.rests.get(id)}`,
              );
            }
            for (const [name, value] of Object.entries(context.values)) {
              if (value === undefined) {
                this.problems.push(`${id} ran without a value for ${name}`);
              }
            }
            await this.intrude(id);
            const result = this.outcome(op);
            const until = await this.intrude(id);
            if (result.lost) {
              if (until !== undefined && this.next(2) === 0) {
                await this.overtake(id, until);
              }
              throw new Error("reply lost");
            }
            const ended =
              op.outcomes[op.outcomeIndex.get(result.outcome) ?? -1];
            if (ended?.kind !== "retry" || this.next(3) === 0) return result;
            const retryAfter = LENGTHS[this.next(LENGTHS.length)] as number;
            this.resting = { id, until: this.clock + retryAfter };
            return { ...result, retryAfter };
          },
      },
    ),
  };

  /**
   * What the host does when the run waits for a provider: it wakes the run too
   * early, but not twice in a row, or when it was told to.
   */
  wait(
    status: Extract<RunStatus, { status: "waiting" }>,
    again: boolean,
  ): void {
    const { wakeAt } = status;
    if (!(wakeAt > this.clock) || ![...this.rests.values()].includes(wakeAt)) {
      this.problems.push(
        `waits at ${this.clock} until ${wakeAt}, which nobody asked for`,
      );
      return;
    }
    tally["told to wait"] += 1;
    if (!again && this.next(3) === 0) {
      this.clock += this.next(wakeAt - this.clock);
      this.early = { status, stored: this.stored() };
      tally["woken early from a wait"] += 1;
      return;
    }
    this.clock = wakeAt;
  }

  stored(): string {
    return JSON.stringify([this.entries, [...this.values]]);
  }

  private operatorOf(status: Awaiting): CompiledOperator {
    const compiled = this.ceremony.compiled;
    return compiled.operators[
      compiled.operatorIndex.get(status.request.operator) as number
    ] as CompiledOperator;
  }

  /** The moment the request closes, checked against what the run says of it. */
  private closes(status: Awaiting): number | undefined {
    const id = status.request.requestId;
    const expires = (
      this.ceremony.operators[status.request.operator] as OperatorDecl
    ).expires;
    if (expires === undefined) {
      if ("wakeAt" in status) {
        this.problems.push(`${id} has no deadline and says when to wake`);
      }
      return undefined;
    }
    const opened = this.opened.get(id) ?? this.clock;
    this.opened.set(id, opened);
    const closes = opened + expires.after;
    if (status.wakeAt !== closes) {
      this.problems.push(
        `${id} closes at ${closes} and says to wake at ${status.wakeAt}`,
      );
    }
    if (this.clock >= closes) {
      this.problems.push(`${id} is open at ${this.clock}, past ${closes}`);
    }
    return closes;
  }

  /**
   * The person was too late, or never came back. What they did on the other
   * side may stand all the same where the declaration says so.
   */
  private expire(status: Awaiting, answered: boolean): HumanAnswer | undefined {
    const compiled = this.ceremony.compiled;
    const op = this.operatorOf(status);
    const tag = (this.ceremony.operators[op.id] as OperatorDecl).expires
      ?.outcome as string;
    const kind = op.outcomes[op.outcomeIndex.get(tag) as number]?.kind;
    this.endings.set(positionOf(status), tag);
    tally[`expired as ${kind as (typeof EXPIRY_KINDS)[number]}`] += 1;
    this.disturb();
    const ready = (this.mask() & op.requires) === op.requires;
    if (kind === "unsure" && ready && this.next(2) === 0) {
      this.effect(op, true);
      tally["acted too late"] += 1;
    }
    if (!answered) return undefined;
    const values: Record<string, unknown> = {};
    for (const f of bits(op.establishes)) {
      values[compiled.factNames[f] as string] = "value:late";
    }
    return {
      requestId: status.request.requestId,
      outcome: op.outcomes.find((outcome) => outcome.kind === "established")
        ?.tag as string,
      values,
    };
  }

  /** What the host calls with next: an answer, or nothing when it only wakes the run. */
  answer(status: Awaiting): HumanAnswer | undefined {
    const op = this.operatorOf(status);
    const closes = this.closes(status);
    if (closes !== undefined) {
      const dice = this.next(7);
      if (dice === 0) {
        this.clock += this.next(closes - this.clock);
        this.early = { status, stored: this.stored() };
        tally["woken early"] += 1;
        return undefined;
      }
      if (dice === 1) {
        this.clock = closes;
        tally["answered at the deadline"] += 1;
        return this.expire(status, true);
      }
      if (dice === 2) {
        this.clock = closes + 1 + this.next(1_000);
        tally["answered after the deadline"] += 1;
        return this.expire(status, true);
      }
      if (dice === 3) {
        this.clock = closes + this.next(2);
        tally["never answered"] += 1;
        return this.expire(status, false);
      }
      if (dice === 4) {
        this.clock = closes - 1;
        tally["answered just before the deadline"] += 1;
      }
    }
    if (this.next(6) === 0) {
      return { requestId: "someone-else's", outcome: "ok" };
    }
    const result = this.outcome(op);
    this.endings.set(
      positionOf(status),
      result.lost ? DEFECT_TAG : result.outcome,
    );
    return {
      requestId: status.request.requestId,
      outcome: result.lost ? "not-a-declared-outcome" : result.outcome,
      ...(result.values ? { values: result.values } : {}),
    };
  }
}

/** Where in the journal a request was opened. */
const positionOf = (status: Awaiting): number =>
  Number(status.request.requestId.split(":").at(-1));

type Ended = Exclude<RunStatus, { status: "awaiting" | "waiting" | "busy" }>;

export const tally = {
  success: 0,
  failed: 0,
  crashes: 0,
  orphans: 0,
  awaited: 0,
  busy: 0,
  overtaken: 0,
  "told to wait": 0,
  "woken early from a wait": 0,
  "woken early": 0,
  "answered just before the deadline": 0,
  "answered at the deadline": 0,
  "answered after the deadline": 0,
  "never answered": 0,
  "acted too late": 0,
  "expired as unsure": 0,
  "expired as retry": 0,
  "expired as blocked": 0,
  "expired as terminal": 0,
  "values dropped": 0,
  "values found again": 0,
  "values reported lost": 0,
};

/** -1, 0 or 1 as `next` is below, equal to or above `prev` in dictionary order. */
function compare(next: readonly number[], prev: readonly number[]): number {
  for (let i = 0; i < prev.length; i += 1) {
    const difference = (next[i] as number) - (prev[i] as number);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * The measure that makes a run end, over the journal as it was written. No
 * entry raises it. An entry that ends work lowers it, except where a probe has
 * found again a fact that was held all along and only its value was missing.
 */
function checkRank(
  compiled: Ceremony["compiled"],
  entries: readonly JournalEntry[],
): void {
  let mind = replay(compiled, []);
  entries.forEach((entry, index) => {
    const next = replay(compiled, entries.slice(0, index + 1));
    const before = rank(compiled, mind);
    const after = rank(compiled, next);
    const moved = compare(after, before);
    const step = `entry ${index} ${JSON.stringify(entry)} takes the rank from ${before.join(",")} to ${after.join(",")}`;
    assert.ok(moved <= 0, step);
    if (entry.kind === "end" && entry.result.kind !== "custody") {
      const { result } = entry;
      const again =
        result.kind === "probe" &&
        result.result === "held" &&
        (mind.held & (1 << (compiled.factIndex.get(result.fact) as number))) !==
          0;
      if (again) tally["values found again"] += 1;
      else assert.ok(moved < 0, step);
      if (result.kind === "lost") tally["values reported lost"] += 1;
    }
    mind = next;
  });
}

async function drive(world: World): Promise<Ended> {
  let answer: HumanAnswer | undefined;
  for (let turn = 0; turn < 2_000; turn += 1) {
    let status: RunStatus;
    try {
      status = await advance(world.ceremony, world.deps(), answer);
    } catch (error) {
      assert.deepEqual(world.problems, []);
      if (error instanceof JournalConflict && world.overtaken) {
        // The late caller is refused; whoever calls next goes on from there.
        world.overtaken = false;
        continue;
      }
      if (!(error instanceof Crash)) throw error;
      tally.crashes += 1;
      continue;
    }
    assert.deepEqual(world.problems, []);
    assert.ok(!world.overtaken, "a reply was taken from an overtaken caller");
    const again = world.early !== undefined;
    if (world.early !== undefined) {
      assert.deepEqual(status, world.early.status);
      assert.equal(world.stored(), world.early.stored);
      world.early = undefined;
    }
    if (status.status === "busy") {
      // The caller before this one died with a step in flight.
      world.checkBusy(status.until);
      assert.deepEqual(world.problems, []);
      world.clock = status.until;
      continue;
    }
    if (status.status === "waiting") {
      // An answer the host still has is to a request that is closed by now.
      world.wait(status, again);
      assert.deepEqual(world.problems, []);
      continue;
    }
    if (status.status !== "awaiting") {
      tally[status.status] += 1;
      tally.orphans += world.orphans.size;
      return status;
    }
    tally.awaited += 1;
    answer = world.answer(status);
    assert.deepEqual(world.problems, []);
    world.said = answer;
  }
  throw new Error("the run did not end");
}

export async function runAndCheck(
  ceremony: Ceremony,
  script: readonly number[],
  start: readonly string[],
  open?: () => Journal,
  at?: KeptAt,
): Promise<void> {
  const compiled = ceremony.compiled;
  const world = new World(ceremony, script, start, open, at);
  await world.begin();
  const status = await drive(world);

  assert.deepEqual(world.problems, []);
  if (status.status === "success") {
    for (const f of bits(compiled.goal)) {
      const name = compiled.factNames[f] as string;
      assert.ok(
        world.held.has(name) || world.stale.has(name),
        `success without ${name}`,
      );
      assert.notEqual(world.values.get(name), undefined);
    }
  }
  for (const orphan of world.orphans) {
    assert.ok(
      status.leftBehind.includes(orphan),
      `${orphan} may have left something behind and the run does not say so`,
    );
  }

  world.entries.forEach((entry, index) => assert.equal(entry.seq, index));
  checkRank(compiled, world.entries);
  for (let i = 1; i < world.entries.length; i += 1) {
    const previous = world.entries[i - 1] as JournalEntry;
    const current = world.entries[i] as JournalEntry;
    assert.ok(
      previous.kind !== "begin" ||
        (current.kind === "end" &&
          current.result.kind !== "lost" &&
          current.result.kind !== "custody"),
      "work was begun and something else was written before it ended",
    );
  }
  for (const [position, outcome] of world.endings) {
    const begun = world.entries[position];
    const ended = world.entries[position + 1];
    assert.ok(begun?.kind === "begin" && begun.work.kind === "act");
    assert.ok(ended?.kind === "end");
    assert.deepEqual(ended.result, {
      kind: "act",
      operator: begun.work.operator,
      outcome,
    });
  }
  assert.ok(
    ![...world.values.values()].includes("value:late"),
    "a value that came in after the deadline was kept",
  );
  assert.ok(
    !JSON.stringify(world.entries).includes("value:"),
    "a fact value reached the journal",
  );
  const ending = decide(compiled, replay(compiled, world.entries));
  assert.equal(
    ending.kind,
    status.status === "success" ? "succeed" : "fail",
    "the journal alone does not reproduce the ending",
  );
  await world.end();
}

const scripts = fc.array(fc.nat({ max: 1_000 }), {
  minLength: 40,
  maxLength: 40,
});
const deadlines = fc.nat({ max: 5 ** 8 });

/** The GitHub App ceremony. The world makes up string values for it. */
const app = withStringValues(githubAppAccess as unknown as Ceremony);
const starts = [
  [],
  ["target"],
  ["target", "appConfig"],
  ["target", "app"],
  ["target", "app", "installation"],
  ["target", "app", "installation", "token"],
];

/** How scripted runs are made. */
export interface Scripted {
  /** Runs of the first property. Each other makes three times as many. */
  readonly runs: number;
  readonly seed?: number;
  readonly journals?: Journals;
  readonly vaults?: Vaults;
}

const parameters = (
  { seed = options.seed, journals, vaults }: Scripted,
  numRuns: number,
) => ({
  seed,
  numRuns,
  includeErrorInReport: true,
  // The smallest script that fails is often one that only crashes, which ends on
  // no journal. On another journal or vault the first failure says more about it.
  endOnFailure: journals !== undefined || vaults !== undefined,
});

/**
 * Every property of scripted runs, by name, so that a test which runs them on
 * another journal or vault runs all of them.
 */
export const scriptedRuns = {
  "any well-formed ceremony": (how: Scripted) =>
    fc.assert(
      fc.asyncProperty(wellFormedDecl, scripts, async (decl, choices) => {
        const ceremony = defineCeremony(decl as never) as unknown as Ceremony;
        await runAndCheck(
          ceremony,
          choices,
          [],
          how.journals?.(),
          how.vaults?.(),
        );
      }),
      parameters(how, how.runs),
    ),
  "any well-formed ceremony with deadlines": (how: Scripted) =>
    fc.assert(
      fc.asyncProperty(
        wellFormedDecl,
        deadlines,
        scripts,
        async (decl, pick, choices) => {
          const ceremony = withDeadlines(decl, pick);
          await runAndCheck(
            ceremony,
            choices,
            [],
            how.journals?.(),
            how.vaults?.(),
          );
        },
      ),
      parameters(how, how.runs * 3),
    ),
  "the GitHub App ceremony with deadlines": (how: Scripted) =>
    fc.assert(
      fc.asyncProperty(deadlines, scripts, async (pick, choices) => {
        const ceremony = withDeadlines(app, pick);
        await runAndCheck(
          ceremony,
          choices,
          [],
          how.journals?.(),
          how.vaults?.(),
        );
      }),
      parameters(how, how.runs * 3),
    ),
  "the GitHub App ceremony from any start": (how: Scripted) =>
    fc.assert(
      fc.asyncProperty(
        scripts,
        fc.constantFrom(...starts),
        async (choices, start) => {
          await runAndCheck(
            app,
            choices,
            start,
            how.journals?.(),
            how.vaults?.(),
          );
        },
      ),
      parameters(how, how.runs * 3),
    ),
};

/** Forget what the runs before reached. */
export function startTally(): void {
  for (const kind of Object.keys(tally)) tally[kind as keyof typeof tally] = 0;
}

/** The endings and disturbances no run has reached since `startTally`. */
export const unreached = (): string[] =>
  Object.entries(tally).flatMap(([kind, count]) => (count > 0 ? [] : [kind]));

/** A code is shown to a person, whose approval gives a token, and that a session. */
const handingOver = defineCeremony({
  id: "handing-over",
  title: "handing-over",
  facts: {
    code: fact({ description: "", value: of<string>(), longest: 80 }),
    approval: fact({
      description: "",
      value: of<string>(z.string()),
      observable: true,
      discoverable: true,
    }),
    token: fact({
      description: "",
      value: of<{ readonly token: string }>(),
      secret: true,
    }),
    session: fact({
      description: "",
      value: of<string>(),
      requires: ["token"],
    }),
    report: fact({
      description: "",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["code"],
      actor: "machine",
      idempotent: true,
      attempts: 4,
      outcomes: { made: established("") },
    }),
    approve: operator({
      description: "",
      establishes: ["approval"],
      requires: ["code"],
      actor: "human",
      idempotent: true,
      attempts: 4,
      outcomes: { approved: established("") },
      interface: {
        title: "Approve",
        body: "Is this the code you see?",
        shows: ["code"],
        actions: [
          { id: "yes", label: "Yes", outcome: "approved", emphasis: "primary" },
        ],
      },
    }),
    issue: operator({
      description: "",
      establishes: ["token"],
      requires: ["approval"],
      actor: "machine",
      idempotent: true,
      attempts: 4,
      outcomes: { issued: established("") },
    }),
    open: operator({
      description: "",
      establishes: ["session"],
      requires: ["token"],
      actor: "machine",
      idempotent: true,
      attempts: 4,
      outcomes: { opened: established("") },
    }),
    send: operator({
      description: "",
      establishes: ["report"],
      requires: ["token", "session"],
      actor: "machine",
      idempotent: true,
      attempts: 4,
      outcomes: { sent: established("") },
    }),
  },
  goal: ["report"],
}) as unknown as Ceremony;

/** A journal in memory that has a lease of its own on the run, as a store has. */
export function leasedJournal(entries: JournalEntry[] = []) {
  const inner = memoryJournal(entries);
  let holder: string | undefined;
  const owners: string[] = [];
  const journal: Journal = {
    ...inner,
    hold: async (owner) => {
      if (holder !== undefined) return undefined;
      holder = owner;
      owners.push(owner);
      const fence = (): void => {
        if (holder !== owner) throw new LeaseLost();
      };
      return {
        journal: {
          read: async () => {
            fence();
            return inner.read();
          },
          append: async (entry) => {
            if (entry.seq === entries.length) fence();
            await inner.append(entry);
          },
        },
        renew: async () => fence(),
        release: async () => {
          if (holder === owner) holder = undefined;
        },
      };
    },
  };
  return {
    journal,
    /** Who has held the run, one after the other. */
    owners,
    held: () => holder !== undefined,
    /** The time of the lease that runs has passed. */
    ends: () => {
      holder = undefined;
    },
  };
}

/** At which of its writes a process dies, and whether that one is still made. */
export interface Death {
  readonly at: number;
  readonly made: boolean;
}

/** Where one run of `handOver` is kept. Each call opens it as another process. */
export interface HandOver {
  readonly journal: () => Journal;
  readonly vault: () => Vault;
  /** Part of every value of a fact. */
  readonly mark: string;
  /** The write each process in turn dies at, counted from 0. The rest live on. */
  readonly dies?: readonly Death[];
  /**
   * The run is leased by its journal, and this ends the lease of a process that
   * has died, as when its time has passed. Without it the journal is one that has
   * no leases, whatever `journal` gives.
   */
  readonly leaseEnds?: () => Promise<void>;
  /** Called after every write that was made. */
  readonly wrote?: () => Promise<void>;
}

/**
 * One run to its end. A process may die at one of its writes, to the journal or
 * the vault, before the write is made or just after. From then on it does nothing
 * at all, and the next goes on a day later. Once in the run, the vault loses the
 * token that the session was opened with.
 */
export async function handOver(at: HandOver): Promise<{
  /** How many processes died. */
  readonly died: number;
  /** The vault lost the token, and the journal says so. */
  readonly lost: boolean;
  /** What the vault has for each fact at the end. */
  readonly facts: Readonly<Record<string, unknown>>;
  /** Every value the run was given. */
  readonly given: readonly unknown[];
}> {
  const { mark, dies = [], wrote = async () => {} } = at;
  const given: unknown[] = [];
  const next = <T>(make: (text: string) => T): T => {
    const value = make(`${mark} ${given.length + 1}`);
    given.push(value);
    return value;
  };
  const world: Record<string, unknown> = {};
  let clock = 1_000_000;
  let died = 0;
  let sessions = 0;
  let lose = true;

  const life = () => {
    let dead = false;
    let writes = 0;
    const death = dies[died];
    const alive = (): void => {
      if (dead) throw new Error("the process died");
    };
    const write = async <T>(make: () => Promise<T>): Promise<T> => {
      alive();
      if (writes === death?.at) {
        dead = true;
        died += 1;
        if (!death.made) alive();
      }
      writes += 1;
      const answer = await make();
      await wrote();
      alive();
      return answer;
    };
    const read = <T>(make: () => Promise<T>): Promise<T> =>
      (async () => {
        alive();
        return make();
      })();
    const vault: Vault = {
      get: (name) =>
        read(async () => {
          if (lose && name === "token" && sessions > 0) {
            lose = false;
            await at.vault().delete("token");
          }
          return at.vault().get(name);
        }),
      version: (name) => read(() => at.vault().version(name)),
      put: (name, value, over) =>
        write(() => at.vault().put(name, value, over)),
      delete: (name, over) => write(() => at.vault().delete(name, over)),
    };
    const through = (open: () => Pick<Journal, "read" | "append">) => ({
      read: () => read(() => open().read()),
      append: (entry: JournalEntry) => write(() => open().append(entry)),
    });
    const journal: Journal = {
      ...through(at.journal),
      ...(at.leaseEnds && {
        hold: async (owner: string) => {
          const held = await read(async () => at.journal().hold!(owner));
          return (
            held && {
              journal: through(() => held.journal),
              renew: () => read(held.renew),
              // The dead release nothing.
              release: async () => (dead ? undefined : held.release()),
            }
          );
        },
      }),
    };
    const seen = (name: string) => async () =>
      name in world ? { held: true, value: world[name] } : { held: false };
    const adapters = {
      probes: { approval: seen("approval"), report: seen("report") },
      operators: {
        make: async () => ({
          outcome: "made",
          values: { code: next((text) => text) },
        }),
        issue: async () => ({
          outcome: "issued",
          values: { token: next((text) => ({ token: text })) },
        }),
        open: async () => {
          sessions += 1;
          return {
            outcome: "opened",
            values: { session: next((text) => text) },
          };
        },
        send: async () => {
          world.report ??= next((text) => text);
          return { outcome: "sent", values: { report: world.report } };
        },
      },
    };
    return (answer?: HumanAnswer) =>
      advance(
        handingOver,
        {
          runId: "run",
          journal,
          vault,
          now: () => clock,
          adapters: adapters as never,
        },
        answer,
      );
  };

  let call = life();
  let answer: HumanAnswer | undefined;
  for (let turn = 0; ; turn += 1) {
    assert.ok(turn < 20, "the run did not end");
    const before = died;
    let status: RunStatus;
    try {
      status = await call(answer);
    } catch (error) {
      // Only a process that has just died may fail.
      if (died === before) throw error;
      await at.leaseEnds?.();
      clock += 24 * 60 * 60 * 1000;
      call = life();
      continue;
    }
    // The run may end at a write whose reply never came.
    if (died > before) {
      await at.leaseEnds?.();
      clock += 24 * 60 * 60 * 1000;
      call = life();
    }
    if (status.status === "success") break;
    assert.ok(status.status === "awaiting", status.status);
    const { requestId, shows } = status.request;
    assert.ok(given.includes(shows.code), "the page shows no code");
    world.approval ??= next((text) => text);
    answer = {
      requestId,
      action: "yes",
      values: { approval: world.approval },
    };
  }
  const facts: Record<string, unknown> = {};
  for (const name of Object.keys(handingOver.facts)) {
    const value = await at.vault().get(name);
    if (value !== undefined) facts[name] = value;
  }
  const lost = (await at.journal().read()).some(
    (entry) => entry.kind === "end" && entry.result.kind === "lost",
  );
  return { died, lost, facts, given };
}

/**
 * `handOver` once for every write its first process may die at, before the write
 * and after. For each number in `again`, the next process dies as well, at that
 * write of its own. `place` gives each run somewhere empty, and `ended` what to
 * check of it at the end.
 */
export async function handOverAtEveryWrite(
  place: (run: string) => HandOver & {
    readonly ended: (facts: Readonly<Record<string, unknown>>) => Promise<void>;
  },
  again: readonly number[] = [],
): Promise<void> {
  const problems: string[] = [];
  let deaths = 0;
  let lost = 0;
  for (const made of [false, true]) {
    for (const second of [undefined, ...again]) {
      for (let at = 0, died = true; died; at += 1) {
        const dies = [
          { at, made },
          ...(second === undefined ? [] : [{ at: second, made }]),
        ];
        const name = `${at}-${second ?? "none"}-${made ? "after" : "before"}`;
        const { ended, ...where } = place(name);
        const run = await handOver({ ...where, dies });
        died = run.died > 0;
        deaths += run.died;
        if (run.lost) lost += 1;
        await ended(run.facts).catch((error: unknown) =>
          problems.push(
            `died ${made ? "after" : "before"} write ${at}${second === undefined ? "" : ` and then ${second}`}: ${(error as Error).message}`,
          ),
        );
      }
    }
  }
  assert.ok(deaths > 40, `only ${deaths} deaths`);
  assert.ok(lost > 40, `the vault lost the token in ${lost} runs only`);
  assert.deepEqual(problems, []);
}
