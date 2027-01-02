/**
 * The interpreter: the same controller, against real adapters.
 *
 * Every piece of work is written to the journal before it starts and again
 * when it ends. The controller's knowledge is a fold over that journal, so a
 * process that dies anywhere resumes by reading it back. Work that was begun
 * and never ended is treated as "may have happened", which is the one honest
 * reading of a crash.
 *
 * A machine step is leased while it is out. Until its lease runs out it is
 * another caller's work in flight and not a crash, so a second caller is told
 * to wait. The journal then refuses the reply of a caller that was given up on.
 * A caller makes its call only while its own lease runs. One whose begin entry
 * took longer than that to write may have been given up on, so it makes no call
 * and records a lost reply.
 * What a result changes in the vault is leased in the same way, from the
 * journal entry until the last change is made. A caller that finishes those
 * changes for one that is gone first claims them in the journal, so of several
 * callers that resume at once only one touches the vault. A caller that fails
 * without dying gives its lease up.
 *
 * A journal may have a lease of its own on the whole run (`Journal.hold`). Then
 * only that one says whose the run is, and the clocks of the callers say nothing.
 * The entries are the same: the lease in one still names whose work it was, so
 * that the next caller finds what was staged, and its end is not looked at.
 *
 * A run is over only when the last entry of its journal says so. Whoever comes to
 * any other goes on from the middle of somebody's work, unless that entry shows an
 * open request or a provider's rest. What the caller before knew may have ended since,
 * so the first entry of the next one says so (`resumes`, or a claim). From then on a
 * goal fact counts for success, or for a step that rests on it, only once a step has
 * made it anew or a probe has looked at it.
 *
 * Other runs may use the same vault. A change that rests on what was read there
 * names the version it was read at, and is made only if that is still the one. So
 * neither a finding that comes late nor a caller whose lease has ended undoes
 * what somebody else has stored since.
 *
 * A person's request may have a deadline. It is fixed in the journal when the
 * request is opened. There is no timer here: `advance` says when to wake the run,
 * and any call from that moment on records the declared outcome in place of
 * whatever answer it carries. Calling early, or more than once, changes nothing.
 */
import {
  bits,
  checkValue,
  type Ceremony,
  type Compiled,
  type CompiledOperator,
  type FactDecl,
  type Facts,
  type InterfaceSpec,
  type OperatorDecl,
  type Operators,
  type OutcomeDecl,
} from "./ceremony.js";
import {
  absorb,
  begin,
  decide,
  DEFECT,
  DEFECT_TAG,
  freshMind,
  type Failure,
  type Mind,
} from "./policy.js";

export type FactValue<D> = D extends FactDecl<infer V, boolean> ? V : never;

export type ObservableFacts<F extends Facts> = {
  [K in keyof F]: F[K] extends FactDecl<any, true> ? K : never;
}[keyof F] &
  string;

export type OperatorsBy<O extends Operators, A extends "machine" | "human"> = {
  [K in keyof O]: O[K] extends OperatorDecl<
    string,
    string,
    Record<string, OutcomeDecl>,
    A
  >
    ? K
    : never;
}[keyof O] &
  string;

export type ValuesOf<F extends Facts, K extends string> = {
  readonly [P in K & keyof F]: FactValue<F[P]>;
};

export type ProbeResult<V> =
  { readonly held: true; readonly value: V } | { readonly held: false };

/** What an adapter may return: exactly the outcomes its operator declares. */
export type ActResult<F extends Facts, Op> =
  Op extends OperatorDecl<infer Est, string, infer Out, "machine" | "human">
    ? {
        [Tag in keyof Out & string]: Out[Tag] extends OutcomeDecl<{
          readonly kind: "established";
        }>
          ? {
              readonly outcome: Tag;
              readonly values: ValuesOf<F, Est>;
              /**
               * The facts whose values the adapter has put in the vault itself, or
               * for which it has found newer ones there. The runner stores none of
               * these, as others may have changed them since.
               */
              readonly stored?: readonly Est[];
              /**
               * The versions that the adapter knew when it asked for the values. The
               * runner stores such a value only over that version, or where nothing is
               * left. Without one it stores the value over whatever is there.
               */
              readonly over?: { readonly [Fact in Est]?: string };
            }
          : Out[Tag] extends OutcomeDecl<{ readonly kind: "retry" }>
            ? {
                readonly outcome: Tag;
                /**
                 * How long the provider asked to be left alone, in milliseconds
                 * from this answer. Anything but a positive whole number says
                 * nothing.
                 */
                readonly retryAfter?: number;
              }
            : { readonly outcome: Tag };
      }[keyof Out & string]
    : never;

export interface ProbeContext {
  /** A stored value for any fact, unverified. */
  read(fact: string): Promise<unknown>;
}

export interface ActContext<F extends Facts, Op> {
  readonly values: Op extends OperatorDecl<string, infer Req, any, any>
    ? ValuesOf<F, Req>
    : never;
  readonly attempt: number;
  /** Stable across retries of one establishment, for upstream de-duplication. */
  readonly idempotencyKey: string;
}

export interface Adapters<F extends Facts, O extends Operators> {
  readonly probes: {
    readonly [K in ObservableFacts<F>]: (
      context: ProbeContext,
    ) => Promise<ProbeResult<FactValue<F[K]>>>;
  };
  readonly operators: {
    readonly [K in OperatorsBy<O, "machine">]: (
      context: ActContext<F, O[K]>,
    ) => Promise<ActResult<F, O[K]>>;
  };
}

export type JournalWork =
  | { readonly kind: "probe"; readonly fact: string }
  | {
      readonly kind: "act";
      readonly operator: string;
      readonly attempt: number;
    };

export type JournalResult =
  | {
      readonly kind: "probe";
      readonly fact: string;
      readonly result: "held" | "absent" | "error";
    }
  | {
      readonly kind: "act";
      readonly operator: string;
      readonly outcome: string;
    }
  /** A fact the controller believed it held, whose value is not in the vault. */
  | { readonly kind: "lost"; readonly fact: string }
  /** First entry of a run: facts no probe can check whose values the vault holds. */
  | { readonly kind: "custody"; readonly facts: readonly string[] };

/** Whose a piece of work is, and the moment from which it is nobody's. */
export interface Lease {
  readonly owner: string;
  /** Milliseconds on the clock of `RunDeps.now`. */
  readonly until: number;
}

/** How long a machine step may be out before it is taken for a crash. */
export const LEASE_MS = 60_000;

/** Work begun under this lease and not ended is taken for a crash. */
export function takesOver(lease: Lease, now: number): boolean {
  return now >= lease.until;
}

/**
 * The caller that began a step under this lease may make its call. Never true
 * together with `takesOver`, so a step taken over has its call out or gets none.
 */
export function starts(lease: Lease, now: number): boolean {
  return now < lease.until;
}

interface Resumes {
  /**
   * The caller that wrote this went on from the middle of the work of one that is
   * gone, or journals the ending that one had staged. A claim says the same by its
   * kind.
   */
  readonly resumes?: true;
}

/** Names and tags only. No fact value is ever written here. */
export type JournalEntry =
  | (Resumes & {
      readonly seq: number;
      readonly kind: "begin";
      readonly work: JournalWork;
      /** On every machine step. A person's step is open to any caller. */
      readonly lease?: Lease;
      /**
       * On a person's step that declares `expires`: the moment, on the clock of
       * `RunDeps.now`, from which its request takes no answer.
       */
      readonly closesAt?: number;
      /** On a person's step: which page the vault keeps for it, if any. */
      readonly page?: string;
    })
  | (Resumes & {
      readonly seq: number;
      readonly kind: "end";
      readonly result: JournalResult;
      /** Where the vault keeps the changes this result makes, if it makes any. */
      readonly stage?: string;
      /** Who makes those changes. Present exactly when `stage` is. */
      readonly lease?: Lease;
      /**
       * On a machine step whose provider asked to be left alone: the moment, on
       * the clock of `RunDeps.now`, before which it is not called for this step.
       */
      readonly notBefore?: number;
      /**
       * Beside `notBefore`: the run does not wait for that moment. The step will not
       * be done again, or not next, so the run goes another way or fails at once.
       */
      readonly goesOn?: true;
    })
  /**
   * What a caller that is gone has left is taken over: the changes of the last
   * result, or a stage for an ending that nobody journaled.
   */
  | {
      readonly seq: number;
      readonly kind: "claim";
      readonly lease: Lease;
    }
  /**
   * The run is over by success: the values of its goal are in the vault. Any entry
   * after this one opens it again.
   */
  | { readonly seq: number; readonly kind: "over" };

/** An entry without what `write` in `proceed` adds to each. */
type Unwritten<E = JournalEntry> = E extends JournalEntry
  ? Omit<E, "seq" | "resumes">
  : never;

export class JournalConflict extends Error {
  constructor(expected: number, actual: number) {
    super(`journal is at ${actual}, writer expected ${expected}`);
    this.name = "JournalConflict";
  }
}

/** The run was this caller's and is not any more. */
export class LeaseLost extends JournalConflict {
  constructor() {
    super(0, 0);
    this.message = "the lease of the run is over, or another caller has it";
    this.name = "LeaseLost";
  }
}

export interface Journal {
  read(): Promise<readonly JournalEntry[]>;
  /** Must reject with JournalConflict unless `entry.seq` is the next index. */
  append(entry: JournalEntry): Promise<void>;
  /**
   * Take the run for `owner`, or answer nothing while another caller has it. A
   * run that was taken is free `LEASE_MS` after its holder has died, by one clock
   * for all callers. A journal without this has only the leases in its entries.
   * All callers of one run must use the same of the two.
   */
  hold?(owner: string): Promise<Held | undefined>;
}

/** A run that is this caller's until it is released or its lease is lost. */
export interface Held {
  /** Both calls reject with LeaseLost, and append nothing, once it is lost. */
  readonly journal: Pick<Journal, "read" | "append">;
  /**
   * Resolves when the run is still this caller's, for as long as a call takes to
   * begin. Rejects with LeaseLost when it is not, or nobody can tell.
   */
  renew(): Promise<void>;
  /**
   * What a person has answered is about to be put in the vault, and the journal still
   * says that the run waits for them. Once this has resolved, a run whose holder dies
   * before its next entry is woken like one in the middle of its work.
   */
  answering?(): Promise<void>;
  /**
   * The run has ended with its last entry, by success or failure. The journal
   * remembers it until the next entry. `advance` answers such an end only once
   * this has resolved. Rejects with LeaseLost once the run is not this caller's.
   *
   * The `over` entry tells `advance` that nothing is to be looked at again. This tells
   * who wakes runs that nobody has to go on, also with a run that failed, which has no
   * such entry.
   */
  ended?(): Promise<void>;
  /** Give the run up, if it is still this caller's. Never rejects. */
  release(): Promise<void>;
  /**
   * What a vault in the database of this journal asks for the lease by, in a
   * transaction of its own (`Vault.stage`). Only the two of them know what it is.
   */
  readonly lease?: unknown;
}

/**
 * Where values are kept, by name. Any number of runs may share one. What `get`
 * gives is what was put, but for fields without a value, which may be left out.
 *
 * Every change of what is kept under a name gives that name a version it never
 * had before, a deletion included. Deleting nothing is no change. A change that
 * is told a version is made only if the name still has it, and the comparison and
 * the change are one indivisible step for every user of the vault.
 */
export interface Vault {
  get(name: string): Promise<unknown>;
  /** The version of what is kept under `name`, also when that is nothing. */
  version(name: string): Promise<string>;
  /** Answers whether the change was made. Told no version, it always is. */
  put(name: string, value: unknown, over?: string): Promise<boolean>;
  /** Like `put`. */
  delete(name: string, over?: string): Promise<boolean>;
  /**
   * `put` over whatever is there, for as long as `held` is the caller's. Rejects with
   * LeaseLost, and changes nothing, once it is not: the look at the lease and the
   * change are one indivisible step. Without this, `put` is called in its place, and
   * what a caller stages that has lost its run may stay.
   */
  stage?(name: string, value: unknown, held: Held): Promise<void>;
}

/** By name: the version of a value when a decision was made on it. */
type Versions = Readonly<Record<string, string>>;

/** What an adapter says of the values it returns. See `ActResult`. */
interface Kept {
  readonly stored?: readonly string[];
  readonly over?: Versions;
}

/**
 * A probe's answer that a fact does not hold as this run needs it, with what is
 * left of the value the vault has: that replaces the value instead of going.
 * Only `asking` answers this. An adapter has no word for it.
 */
export interface Reduced {
  readonly held: false;
  readonly left: unknown;
}

export function memoryJournal(entries: JournalEntry[] = []): Journal {
  return {
    read: async () => entries.slice(),
    append: async (entry) => {
      if (entry.seq !== entries.length) {
        throw new JournalConflict(entry.seq, entries.length);
      }
      entries.push(entry);
    },
  };
}

/** The versions somebody has asked for of what each map holds. */
const versionsOf = new WeakMap<
  Map<string, unknown>,
  Map<string, { readonly value: unknown; readonly version: string }>
>();

/**
 * A vault on `values`. Vaults on the same map share their versions. A name is
 * given a version when it is asked for one, so nothing is remembered of a value
 * that nobody compares.
 */
export function memoryVault(values = new Map<string, unknown>()): Vault {
  const versions = versionsOf.get(values) ?? new Map();
  versionsOf.set(values, versions);
  const versionNow = (name: string): string => {
    const value = values.get(name);
    let known = versions.get(name);
    // The owner of the map may have changed it too.
    if (known === undefined || !Object.is(known.value, value)) {
      known = { value, version: globalThis.crypto.randomUUID() };
      versions.set(name, known);
    }
    return known.version;
  };
  const change = (
    name: string,
    over: string | undefined,
    make: () => unknown,
  ): boolean => {
    if (over !== undefined && over !== versionNow(name)) return false;
    // The next to ask is given a new version. Deleting nothing changes nothing.
    if (make()) versions.delete(name);
    return true;
  };
  return {
    get: async (name) => values.get(name),
    version: async (name) => versionNow(name),
    put: async (name, value, over) =>
      change(name, over, () => values.set(name, value)),
    delete: async (name, over) => change(name, over, () => values.delete(name)),
  };
}

function same(
  a: unknown,
  b: unknown,
  fieldsOf: (value: object) => readonly string[],
): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const kind = Object.getPrototypeOf(a) as unknown;
  if (kind !== Object.getPrototypeOf(b)) return false;
  if (kind !== Object.prototype && kind !== Array.prototype) return false;
  const names = fieldsOf(a);
  return (
    names.length === fieldsOf(b).length &&
    names.every(
      (name) =>
        Object.hasOwn(b, name) &&
        same(
          (a as Record<string, unknown>)[name],
          (b as Record<string, unknown>)[name],
          fieldsOf,
        ),
    )
  );
}

/** The same plain data. Anything else is only the same as itself. */
export function sameData(a: unknown, b: unknown): boolean {
  return same(a, b, Object.keys);
}

/**
 * The same data to a vault, which may leave out a field that has no value.
 * One of the two may come from there and the other not.
 */
export function sameKept(a: unknown, b: unknown): boolean {
  return same(a, b, (value) =>
    Array.isArray(value)
      ? Object.keys(value)
      : Object.entries(value).flatMap(([name, field]) =>
          field === undefined ? [] : [name],
        ),
  );
}

export interface InterfaceRequest {
  readonly requestId: string;
  readonly operator: string;
  readonly attempt: number;
  readonly interface: InterfaceSpec;
  /** Values of the non-secret facts the interface shows. */
  readonly shows: Readonly<Record<string, unknown>>;
}

/**
 * What came back for an open request. `action` is what the person chose: it
 * has to be an action the interface offers, and anything else is ignored.
 * `outcome` is what the host itself observed (a provider callback) and is taken
 * on the host's authority. `values`, one per established fact, always come from
 * the host: what a page sends is a choice, never a value.
 */
export type HumanAnswer = {
  readonly requestId: string;
  readonly values?: Readonly<Record<string, unknown>>;
} & (
  | { readonly action: string; readonly outcome?: never }
  | { readonly outcome: string; readonly action?: never }
);

export type RunStatus =
  | { readonly status: "success"; readonly leftBehind: readonly string[] }
  | {
      readonly status: "failed";
      readonly failure: Failure;
      readonly leftBehind: readonly string[];
    }
  | {
      readonly status: "awaiting";
      readonly request: InterfaceRequest;
      /**
       * Present when the request has a deadline: the moment it closes, on the
       * clock of `RunDeps.now`. Call `advance` with no answer then. An answer
       * that comes in at this moment or later is ignored.
       */
      readonly wakeAt?: number;
    }
  /**
   * The next thing to do is a machine step whose provider asked to be left alone
   * until `wakeAt`, on the clock of `RunDeps.now`. Call `advance` then. A call
   * before that changes nothing, asks nobody and reads no fact.
   */
  | { readonly status: "waiting"; readonly wakeAt: number }
  /**
   * Another caller's machine step is in flight, or that caller is still
   * bringing the vault in line with a result. Where the journal has a lease on
   * the run, that caller may be doing anything. This call changed nothing and
   * took no answer; call again once the clock reaches `until`, or sooner.
   */
  | { readonly status: "busy"; readonly until: number };

export interface RunDeps<F extends Facts, O extends Operators> {
  readonly runId: string;
  readonly adapters: Adapters<F, O>;
  readonly journal: Journal;
  readonly vault: Vault;
  /**
   * The clock leases and deadlines are measured on, in milliseconds. Every
   * caller of one run must read the same time, but for the leases of a journal
   * that has its own (`Journal.hold`). The default is the time of day.
   */
  readonly now?: () => number;
}

/** A journal written for another declaration is refused, not misread. */
export class JournalMismatch extends Error {
  constructor(kind: string, name: string) {
    super(
      `the journal names ${kind} "${name}", which this ceremony does not declare`,
    );
    this.name = "JournalMismatch";
  }
}

function factAt(compiled: Compiled, name: string): number {
  const index = compiled.factIndex.get(name);
  if (index === undefined) throw new JournalMismatch("fact", name);
  return index;
}

function operatorNamed(compiled: Compiled, id: string): CompiledOperator {
  const index = compiled.operatorIndex.get(id);
  if (index === undefined) throw new JournalMismatch("operator", id);
  return compiled.operators[index] as CompiledOperator;
}

function toObservation(
  compiled: Compiled,
  result: JournalResult,
): Parameters<typeof absorb>[2] {
  if (result.kind === "probe") {
    return {
      kind: "probe",
      fact: factAt(compiled, result.fact),
      result: result.result,
    };
  }
  if (result.kind === "lost") {
    return { kind: "lost", fact: factAt(compiled, result.fact) };
  }
  if (result.kind === "custody") {
    return {
      kind: "custody",
      facts: result.facts.reduce(
        (mask, name) => mask | (1 << factAt(compiled, name)),
        0,
      ),
    };
  }
  const op = operatorNamed(compiled, result.operator);
  return {
    kind: "act",
    op: op.index,
    outcome: op.outcomeIndex.get(result.outcome) ?? DEFECT,
  };
}

/** The controller's knowledge, rebuilt from the journal alone. */
export function replay(
  compiled: Compiled,
  entries: readonly JournalEntry[],
): Mind {
  let mind = freshMind(compiled);
  for (const entry of entries) {
    if (entry.kind === "end") {
      mind = absorb(compiled, mind, toObservation(compiled, entry.result));
    } else if (entry.kind !== "begin") {
      // Nothing is learnt from who finishes the work, or from its being over.
    } else if (entry.work.kind === "probe") {
      mind = begin(mind, {
        kind: "probe",
        fact: factAt(compiled, entry.work.fact),
      });
    } else {
      mind = begin(mind, {
        kind: "act",
        op: operatorNamed(compiled, entry.work.operator).index,
        attempt: entry.work.attempt,
      });
    }
  }
  return mind;
}

/**
 * The goal facts that nobody has made or looked at since a caller was last gone in
 * the middle of its work, as a mask. A probe that failed has not looked. `resumes`
 * says that this caller goes on for such a one and has written no entry yet.
 */
function unseen(
  compiled: Compiled,
  entries: readonly JournalEntry[],
  resumes: boolean,
): number {
  const all = compiled.goal & compiled.observable;
  if (resumes) return all;
  let facts = 0;
  for (const entry of entries) {
    if (entry.kind === "end") {
      const { result } = entry;
      if (result.kind === "probe" && result.result !== "error") {
        facts &= ~(1 << factAt(compiled, result.fact));
      } else if (result.kind === "act") {
        const op = operatorNamed(compiled, result.operator);
        const outcome = op.outcomes[op.outcomeIndex.get(result.outcome) ?? -1];
        if (outcome?.kind === "established") facts &= ~op.establishes;
      }
    }
    // After the result: one that is adopted is what the caller before knew.
    if (entry.kind === "claim" || "resumes" in entry) facts = all;
  }
  return facts;
}

function leftBehind(compiled: Compiled, mind: Mind): string[] {
  return bits(mind.residue).map(
    (index) => (compiled.operators[index] as CompiledOperator).id,
  );
}

/**
 * Drive the ceremony until it ends, needs a person or has to wait. Call again with the
 * person's answer, or with nothing after a crash; both are the same call.
 * While another caller's machine step is in flight it returns "busy". Rejects
 * with JournalConflict when another caller has moved the run on meanwhile, or
 * has taken it.
 */
export async function advance<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  deps: RunDeps<F, O>,
  answer?: HumanAnswer,
): Promise<RunStatus> {
  const owner = globalThis.crypto.randomUUID();
  if (deps.journal.hold === undefined) {
    return proceed(ceremony, deps, answer, owner);
  }
  const held = await deps.journal.hold(owner);
  if (held === undefined) {
    // Whatever is left of the lease that runs now, it is no more than a whole one.
    return { status: "busy", until: (deps.now ?? Date.now)() + LEASE_MS };
  }
  try {
    return await proceed(ceremony, deps, answer, owner, held);
  } finally {
    await held.release();
  }
}

/** `advance` for a caller that has the run, or whose journal has no leases. */
async function proceed<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  deps: RunDeps<F, O>,
  answer: HumanAnswer | undefined,
  owner: string,
  held?: Held,
): Promise<RunStatus> {
  const compiled = ceremony.compiled;
  const journal = held?.journal ?? deps.journal;
  const entries = (await journal.read()).slice();
  let mind = replay(compiled, entries);
  const now = deps.now ?? Date.now;

  /**
   * What a result changes in the vault is staged before the result is
   * journaled and applied after it. The journal entry is the commit point and
   * names the stage: a crash on either side of it leaves enough to finish the
   * job on a later call. A stage is written by one caller only, for one journal
   * position, so callers that race for a position never touch each other's.
   * Fact values change only in the hands of the caller whose entry is last.
   */
  interface Staged {
    readonly outcome: string;
    readonly values: Readonly<Record<string, unknown>>;
    /** Facts whose values are dropped. */
    readonly gone: readonly string[];
    /** The version each of these changes replaces. */
    readonly over?: Versions;
  }
  /** What an open page shows, kept as long as it is open. */
  interface Page {
    readonly id: string;
    readonly shows: Readonly<Record<string, unknown>>;
    /** Of what it shows and what an answer may drop, when it was opened. */
    readonly over: Versions;
  }
  interface Found {
    readonly key: string;
    readonly stage: Staged;
  }

  type Rest = Pick<
    Extract<JournalEntry, { kind: "end" }>,
    "notBefore" | "goesOn"
  >;
  type WorkResult = Exclude<JournalResult, { kind: "custody" }>;
  /** What a missing value is staged as: no work was begun that has a name. */
  const LOST = "#lost";
  /** The name of the work, and how it ended. */
  const ending = (result: WorkResult): readonly [string, string] =>
    result.kind === "probe"
      ? [result.fact, result.result]
      : result.kind === "lost"
        ? [LOST, "lost"]
        : [result.operator, result.outcome];

  const lease = (): Lease => ({ owner, until: now() + LEASE_MS });

  /** `opened` is the position just before the entry that ends the work. */
  const placeOf = (work: string, opened: number): string =>
    `#staged:${deps.runId}:${work}:${opened}`;
  const stagedAt = async (key: string): Promise<Found | undefined> => {
    const stage = (await deps.vault.get(key)) as Staged | undefined;
    return stage && { key, stage };
  };
  /** Who began the work, when the journal says so. */
  const beganBy = (opened: number): string | undefined => {
    const begun = entries[opened];
    return begun?.kind === "begin" ? begun.lease?.owner : undefined;
  };
  /** The callers a place lists. Anything else kept there lists nobody. */
  const listedAt = async (place: string): Promise<readonly string[]> => {
    const listed = await deps.vault.get(place);
    return Array.isArray(listed) ? listed : [];
  };
  /**
   * Who may have staged something for this work. A lease in the journal names the
   * one caller there is. Where there is no lease any number of callers may try,
   * and the vault lists them.
   */
  const stagedBy = async (
    work: string,
    opened: number,
  ): Promise<readonly string[]> => {
    const who = beganBy(opened);
    return who === undefined ? listedAt(placeOf(work, opened)) : [who];
  };
  /** What other callers staged for this work. */
  const stagedBefore = async (
    work: string,
    opened: number,
  ): Promise<readonly Found[]> => {
    const found: Found[] = [];
    for (const who of await stagedBy(work, opened)) {
      if (who === owner) continue;
      const stage = await stagedAt(`${placeOf(work, opened)}:${who}`);
      if (stage !== undefined) found.push(stage);
    }
    return found;
  };

  /**
   * The owners whose leases are worth nothing: the last one that failed and said
   * so, and the one it was taking over from, whose lease may still be the last.
   */
  const releasedKey = `#released:${deps.runId}`;
  /** A run has one page open at a time. */
  const pageKey = `#page:${deps.runId}`;

  // Someone else's step, not a crash: nothing is written and nothing is run.
  const tail = entries.at(-1);
  const last = entries.findLast(
    ({ kind }) => kind === "begin" || kind === "end",
  );
  /** Changes of the last result that are not all made yet. */
  const due =
    last?.kind === "end" && last.stage !== undefined
      ? await stagedAt(last.stage)
      : undefined;
  // Whoever holds the run knows that nobody else is at it.
  const out =
    held === undefined &&
    tail !== undefined &&
    "lease" in tail &&
    (tail.kind === "begin" || due !== undefined)
      ? tail.lease
      : undefined;
  let released = false;
  if (out !== undefined && !takesOver(out, now())) {
    released =
      ((await deps.vault.get(releasedKey)) as string[] | undefined)?.includes(
        out.owner,
      ) ?? false;
    if (!released) return { status: "busy", until: out.until };
  }

  const factName = (index: number): string =>
    compiled.factNames[index] as string;
  const operatorAt = (index: number): CompiledOperator =>
    compiled.operators[index] as CompiledOperator;

  /** Whether one who knows this does that step next. Only then is its rest waited for. */
  const isNext = (operator: string, known: Mind): boolean => {
    const next = decide(compiled, known);
    return next.kind === "act" && operatorAt(next.op).id === operator;
  };

  /** The next entry is the first of a caller that resumes another's work. */
  let resumes = false;

  const write = async (entry: Unwritten): Promise<void> => {
    const full = {
      seq: entries.length,
      ...entry,
      ...(resumes && entry.kind !== "claim" ? { resumes } : {}),
    } as JournalEntry;
    await journal.append(full);
    entries.push(full);
    resumes = false;
    mind =
      full.kind === "end"
        ? absorb(compiled, mind, toObservation(compiled, full.result))
        : replay(compiled, entries);
  };

  /** Rejects when another caller has moved the run on, or has taken it. */
  const stillLast = async (): Promise<void> => {
    const { length } = await journal.read();
    if (length !== entries.length) {
      throw new JournalConflict(entries.length, length);
    }
  };

  /**
   * Called just before a page's begin entry and just after it. The first keeps
   * the page for whoever finds that entry after a crash. Another caller that
   * tried for the same entry may have written its own page over it, or be about
   * to: the second puts this one back, and changes the version that caller read.
   */
  const keep = async (page: Page): Promise<void> => {
    for (let done = false; !done;) {
      const over = await deps.vault.version(pageKey);
      await stillLast();
      done = await deps.vault.put(pageKey, page, over);
    }
  };

  /**
   * List this caller, before it stages anything, among those that may have. The
   * others stay on the list, as one of them may be dead. None is added once the
   * journal has moved on, when the list may have been cleared for good.
   */
  const enlist = async (place: string): Promise<void> => {
    for (let done = false; !done;) {
      const over = await deps.vault.version(place);
      const listed = await listedAt(place);
      await stillLast();
      done = await deps.vault.put(place, [...listed, owner], over);
    }
  };

  /** Take this caller off that list, once it has dropped what it staged. */
  const delist = async (place: string): Promise<void> => {
    for (let done = false; !done;) {
      const over = await deps.vault.version(place);
      const listed = await listedAt(place);
      if (!listed.includes(owner)) return;
      const others = listed.filter((who) => who !== owner);
      done =
        others.length === 0
          ? await deps.vault.delete(place, over)
          : await deps.vault.put(place, others, over);
    }
  };

  /** Drop the page of a request that is closed. */
  const forgetPage = async (): Promise<void> => {
    const over = await deps.vault.version(pageKey);
    if ((await deps.vault.get(pageKey)) === undefined) return;
    await stillLast();
    await deps.vault.delete(pageKey, over);
  };

  const versionsNow = async (
    names: readonly string[],
  ): Promise<Record<string, string>> => {
    const versions: Record<string, string> = {};
    for (const name of names) versions[name] = await deps.vault.version(name);
    return versions;
  };

  /** These facts and every fact that rests on one of them. */
  const withAbove = (facts: number): string[] =>
    bits(
      bits(facts).reduce(
        (mask, fact) => mask | (compiled.above[fact] as number),
        facts,
      ),
    ).map(factName);

  /**
   * The values of `wanted`, and the versions of `names` from before the first of
   * them was read. A version that is still there later was there at that moment,
   * so what it names rests on nothing newer than the values here, and goes with
   * them. All is read again as long as something is stored meanwhile, so that
   * the values belong together. One that is only dropped meanwhile is handed on
   * as it was found, and its version, which is gone, changes nothing any more.
   * Each turn is there only because another run has stored something, which takes
   * it far longer than this reads.
   */
  const together = async (
    names: readonly string[],
    wanted: readonly string[],
  ): Promise<{
    readonly values: Readonly<Record<string, unknown>>;
    readonly read: Versions;
  }> => {
    let read = await versionsNow(names);
    for (;;) {
      const values: Record<string, unknown> = {};
      for (const name of wanted) {
        const value = await deps.vault.get(name);
        if (value !== undefined) values[name] = value;
      }
      const now = await versionsNow(names);
      let stored = false;
      for (const name of names) {
        stored ||=
          now[name] !== read[name] &&
          (await deps.vault.get(name)) !== undefined;
      }
      if (!stored) return { values, read };
      read = now;
    }
  };

  const drive = async (): Promise<RunStatus> => {
    if (entries.length === 0) {
      const remembered: string[] = [];
      for (const f of bits(compiled.all & ~compiled.observable)) {
        if ((await deps.vault.get(factName(f))) !== undefined) {
          remembered.push(factName(f));
        }
      }
      await write({
        kind: "end",
        result: { kind: "custody", facts: remembered },
      });
    }

    /**
     * Drop what other callers staged for endings that are not the one journaled.
     * Such a stage is never applied, so no claim is needed. The list goes last:
     * a caller that dies on the way leaves the rest to be found.
     */
    const sweep = async (
      work: string,
      opened: number,
      kept: string | undefined,
    ): Promise<void> => {
      for (const { key } of await stagedBefore(work, opened)) {
        if (key !== kept) await deps.vault.delete(key);
      }
      const place = placeOf(work, opened);
      if (
        beganBy(opened) === undefined &&
        (await deps.vault.get(place)) !== undefined
      ) {
        await deps.vault.delete(place);
      }
    };

    /**
     * A caller that died before it journaled a missing value has left a stage at
     * the end of the journal, or at a claim made since. This run may go on some
     * other way or be over, and then nobody would come across it. The journal
     * moves on first, so that a caller that is not dead cannot journal it.
     */
    const sweepLost = async (from: number): Promise<void> => {
      for (let at = from; at < entries.length; at += 1) {
        if ((await deps.vault.get(placeOf(LOST, at))) === undefined) continue;
        if (at === entries.length - 1) {
          await write({ kind: "claim", lease: lease() });
        }
        await sweep(LOST, at, undefined);
      }
    };

    /**
     * Facts whose values go when `result` is journaled. What rests on another
     * goes first, so that no run finds it beside a newer one of that.
     */
    const goneWith = (result: WorkResult): string[] => {
      const after = absorb(compiled, mind, toObservation(compiled, result));
      let gone = after.absent & ~mind.absent;
      if (result.kind === "probe" && result.result === "absent") {
        gone |= compiled.above[factAt(compiled, result.fact)] as number;
      }
      if (result.kind === "act") {
        const op = operatorNamed(compiled, result.operator);
        const outcome = op.outcomes[op.outcomeIndex.get(result.outcome) ?? -1];
        if (outcome?.kind === "established") gone |= op.consumes;
      }
      const resting = (fact: number): number =>
        bits(compiled.above[fact] as number).length;
      return bits(gone)
        .sort((a, b) => resting(a) - resting(b))
        .map(factName);
    };

    /** Facts an outcome of a step finds bad or spends. */
    const mayGo = (op: CompiledOperator): number =>
      op.outcomes.reduce((mask, { facts }) => mask | facts, op.consumes);

    /**
     * A change whose version is gone is not made: somebody has stored something
     * since, or this very change was made by the caller before.
     * `made` says that this caller has just made the values. Another run may
     * have dropped the one they replace meanwhile, which is no reason to lose
     * them: where nothing is left they are stored, unless this run has gone on.
     * A caller that finishes the changes of one that is gone cannot tell whether
     * what was dropped is the value before or this very one, found bad since. It
     * stores nothing there, and the run finds the value missing.
     */
    const apply = async (
      { key, stage }: Found,
      made: boolean,
    ): Promise<void> => {
      for (const name of stage.gone) {
        await deps.vault.delete(name, stage.over?.[name]);
      }
      for (const [name, value] of Object.entries(stage.values)) {
        let done = await deps.vault.put(name, value, stage.over?.[name]);
        while (made && !done) {
          const now = await deps.vault.version(name);
          if ((await deps.vault.get(name)) !== undefined) break;
          if ((await journal.read()).length !== entries.length) break;
          done = await deps.vault.put(name, value, now);
        }
      }
      await deps.vault.delete(key);
    };

    /**
     * Journal how the work before position `opened + 1` ended, and bring the
     * vault in line with it. `found` is what another caller staged for this
     * very ending; without it the changes are staged here. When another caller
     * ended the work first, that ending stands and nothing of this one is kept.
     * `read` has the versions the ending was decided on. A value is dropped only
     * over one of those: with none, nobody can tell whether what is stored is
     * what the ending is about. A value that was made replaces what there is now,
     * unless `read` names the one it replaces. `rest` is what the entry says of the
     * one a provider asked for.
     */
    const commit = async (
      opened: number,
      result: WorkResult,
      values: Readonly<Record<string, unknown>> = {},
      read: Versions = {},
      { found, rest }: { found?: Found; rest?: Rest } = {},
    ): Promise<void> => {
      const [work, outcome] = ending(result);
      // A caller that was given up on may not write to the vault.
      await stillLast();
      const place = placeOf(work, opened);
      const named = beganBy(opened) !== undefined;
      let mine: Found | undefined;
      if (found === undefined) {
        // A value that is replaced does not go first: one change, one version.
        const gone = goneWith(result).filter(
          (name) => name in read && !(name in values),
        );
        const changed = [...gone, ...Object.keys(values)];
        if (changed.length > 0) {
          const over: Record<string, string> = {};
          for (const name of changed) {
            over[name] = read[name] ?? (await deps.vault.version(name));
          }
          mine = {
            key: `${place}:${owner}`,
            stage: { outcome, values, gone, over },
          };
          if (!named && result.kind === "act") await held?.answering?.();
          if (!named) await enlist(place);
        }
      }
      const changes = found ?? mine;
      try {
        if (mine !== undefined) {
          if (held !== undefined && deps.vault.stage !== undefined) {
            await deps.vault.stage(mine.key, mine.stage, held);
          } else await deps.vault.put(mine.key, mine.stage);
        }
        await write({
          kind: "end",
          result,
          ...(changes ? { stage: changes.key, lease: lease() } : {}),
          ...rest,
        });
      } catch (error) {
        if (mine !== undefined && error instanceof JournalConflict) {
          // The entry may have been written and its reply lost, and what it
          // names is needed until the run moves past it.
          const [first, ...after] = (await deps.journal.read()).slice(
            opened + 1,
          );
          // With no entry there, the run was taken by a caller that has not
          // ended the work yet. It may be about to journal what is staged for
          // a step, and drops it otherwise. It never looks for anything else.
          const needed =
            first === undefined
              ? error instanceof LeaseLost && result.kind === "act"
              : first.kind === "end" &&
                first.stage === mine.key &&
                after.every((entry) => entry.kind === "claim");
          if (!needed) {
            await deps.vault.delete(mine.key);
            if (!named) await delist(place);
          }
        }
        throw error;
      }
      await sweep(work, opened, changes?.key);
      if (changes !== undefined) {
        await apply(changes, mine !== undefined && result.kind === "act");
      }
    };

    /**
     * A value as the vault may keep it: present, and accepted by the fact's
     * validator, which may also normalise it. Holding a fact means holding a
     * value, so a validator that makes nothing of it rejects it.
     */
    const valueOf = async (name: string, candidate: unknown) => {
      if (candidate === undefined) return { ok: false } as const;
      const seen = await checkValue(
        ((ceremony.facts as Facts)[name] as FactDecl).value,
        candidate,
      );
      return seen.ok && seen.value === undefined
        ? ({ ok: false } as const)
        : seen;
    };

    /**
     * `opened` is the journal position of the work's begin entry. `rested` is when
     * a provider that asked to be left alone may be called again. It counts only
     * where the outcome says that nothing happened. `stored` names the values that
     * are for nobody to store any more, and `over` has the versions that others replace.
     */
    const settle = async (
      op: CompiledOperator,
      opened: number,
      outcome: string,
      values?: Readonly<Record<string, unknown>>,
      read?: Versions,
      rested?: number,
      { stored = [], over = {} }: Kept = {},
    ): Promise<void> => {
      const index = op.outcomeIndex.get(outcome);
      let tag = index === undefined ? DEFECT_TAG : outcome;
      let accepted: Readonly<Record<string, unknown>> = {};
      const replaces: Record<string, string> = { ...read };
      if (index !== undefined && op.outcomes[index]?.kind === "established") {
        // Every established value is present and passes its fact's validator,
        // or the outcome is a defect and none of them is kept.
        const kept: Record<string, unknown> = {};
        for (const name of bits(op.establishes).map(factName)) {
          const seen = await valueOf(name, values?.[name]);
          if (!seen.ok) {
            tag = DEFECT_TAG;
            break;
          }
          kept[name] = seen.value;
        }
        if (tag !== DEFECT_TAG) {
          accepted = kept;
          // What a step makes without using the one before is newer than
          // whatever was stored while it ran.
          for (const fact of bits(op.establishes & ~op.requires)) {
            delete replaces[factName(fact)];
          }
          Object.assign(replaces, over);
          for (const name of stored) {
            delete kept[name];
            delete replaces[name];
          }
        }
      }
      const result = { kind: "act", operator: op.id, outcome: tag } as const;
      let rest: Rest | undefined;
      if (
        rested !== undefined &&
        index !== undefined &&
        op.outcomes[index]?.kind === "retry"
      ) {
        const after = absorb(compiled, mind, toObservation(compiled, result));
        rest = {
          notBefore: rested,
          ...(isNext(op.id, after) ? {} : { goesOn: true }),
        };
      }
      await commit(opened, result, accepted, replaces, rest ? { rest } : {});
    };

    const interfaceOf = (op: CompiledOperator): InterfaceSpec =>
      (ceremony.operators[op.id] as OperatorDecl).interface as InterfaceSpec;

    /**
     * When the request opened at this journal position closes, and how. It has a
     * deadline when the journal gives it one and the declaration still says what
     * that means.
     */
    const deadlineOf = (op: CompiledOperator, opened: number) => {
      const begun = entries[opened];
      const at = begun?.kind === "begin" ? begun.closesAt : undefined;
      const { expires } = ceremony.operators[op.id] as OperatorDecl;
      return at === undefined || expires === undefined
        ? undefined
        : { at, outcome: expires.outcome };
    };

    /**
     * A request is identified by where it was opened in the journal, so an
     * answer to an earlier asking of the same question can never be taken for
     * an answer to this one.
     */
    const idOf = (op: CompiledOperator, opened: number): string =>
      `${deps.runId}:${op.id}:${opened}`;

    const awaiting = (
      op: CompiledOperator,
      attempt: number,
      opened: number,
      shows: Readonly<Record<string, unknown>>,
    ): RunStatus => {
      const deadline = deadlineOf(op, opened);
      return {
        status: "awaiting",
        request: {
          requestId: idOf(op, opened),
          operator: op.id,
          attempt,
          interface: interfaceOf(op),
          shows,
        },
        ...(deadline ? { wakeAt: deadline.at } : {}),
      };
    };

    /** Until when the provider of this step asked to be left alone, if it did. */
    const restOf = (op: CompiledOperator): number | undefined => {
      const ended = entries.findLast(
        (entry) =>
          entry.kind === "end" &&
          entry.result.kind === "act" &&
          entry.result.operator === op.id,
      );
      return ended?.kind === "end" ? ended.notBefore : undefined;
    };

    const probe = async (fact: number): Promise<void> => {
      const name = factName(fact);
      const opened = entries.length;
      await write({
        kind: "begin",
        work: { kind: "probe", fact: name },
        lease: lease(),
      });
      let result: "held" | "absent" | "error";
      let values: Readonly<Record<string, unknown>> = {};
      // Whatever the probe says is about what is there now, and what rests on it.
      const {
        values: { [name]: before },
        read,
      } = await together(withAbove(1 << fact), [name]);
      try {
        const adapter = (
          deps.adapters.probes as Record<
            string,
            (context: ProbeContext) => Promise<ProbeResult<unknown> | Reduced>
          >
        )[name];
        if (adapter === undefined) throw new Error(`no probe for "${name}"`);
        const seen = await adapter({ read: (other) => deps.vault.get(other) });
        if (seen.held || "left" in seen) {
          // Holding a fact means holding a value its validator accepts; any
          // other answer is broken and nothing of it is kept.
          const value = await valueOf(name, seen.held ? seen.value : seen.left);
          if (value.ok) {
            // Storing again what is there would only change its version, and
            // refuse a run that has found out more about it.
            if (!sameKept(before, value.value)) {
              values = { [name]: value.value };
            }
            result = seen.held ? "held" : "absent";
          } else {
            result = "error";
          }
        } else {
          result = "absent";
        }
      } catch {
        result = "error";
      }
      await commit(opened, { kind: "probe", fact: name, result }, values, read);
    };

    /**
     * Believing a fact is not holding its value. Before anything reads values,
     * each one must be in the vault; a missing one is fetched by its probe or,
     * failing that, recorded as lost. The values read here are the ones to
     * hand on: read again, the vault may have dropped one. With them come the
     * versions of everything that goes when one of them or one of the facts in
     * `also` turns out bad or missing.
     * Undefined means the controller must decide again. Every path that returns
     * it spends a budget, and each fact is probed once at most, so a vault that
     * keeps dropping a value ends the run instead of looping it.
     */
    const inCustody = async (needed: readonly string[], also = 0) => {
      const facts = needed.map((name) => factAt(compiled, name));
      const all = withAbove(
        facts.reduce((mask, fact) => mask | (1 << fact), also),
      );
      let unprobed = compiled.observable;
      for (;;) {
        const found = await together(all, needed);
        const missing = facts.find((fact) => !(factName(fact) in found.values));
        if (missing === undefined) return found;
        if ((unprobed & (1 << missing)) === 0) {
          await commit(
            entries.length - 1,
            { kind: "lost", fact: factName(missing) },
            {},
            found.read,
          );
          return undefined;
        }
        unprobed &= ~(1 << missing);
        await probe(missing);
        const last = entries.at(-1);
        // Found absent, or not answered. A probe that failed says nothing
        // about the fact, so it is asked again and nothing is made again.
        if (
          last?.kind !== "end" ||
          last.result.kind !== "probe" ||
          last.result.result !== "held"
        ) {
          return undefined;
        }
      }
    };

    /**
     * Whether this caller goes on from the middle of somebody's work. It does not
     * where the run is over, or where the one before may have answered that it waits.
     */
    const isInterrupted = (): boolean => {
      if (tail === undefined || tail.kind === "over") return false;
      const { pending } = mind;
      if (pending !== null) {
        // An answer that is staged is found below.
        return pending.kind === "probe" || !operatorAt(pending.op).human;
      }
      if (tail.kind !== "end" || tail.notBefore === undefined) return true;
      return tail.result.kind !== "act" || !isNext(tail.result.operator, mind);
    };
    resumes = isInterrupted();

    // A crash after the commit point: finish what the result changes. The claim
    // comes first, so a caller that resumed at the same moment is refused
    // before it changes any value. The stage is read again under the claim: if
    // it is gone, the caller before made its last change after this one looked,
    // and making the changes again could undo what a later caller stored.
    if (due !== undefined) {
      await write({ kind: "claim", lease: lease() });
      const still = await stagedAt(due.key);
      if (still !== undefined) await apply(still, false);
    }
    if (last?.kind === "end" && last.result.kind !== "custody") {
      const [work] = ending(last.result);
      await sweep(work, last.seq - 1, last.stage);
    }
    if (last !== undefined && mind.pending === null) await sweepLost(last.seq);

    if (mind.pending !== null) {
      const pending = mind.pending;
      const at = entries.length - 1;
      if (pending.kind === "probe") {
        await commit(at, {
          kind: "probe",
          fact: factName(pending.fact),
          result: "error",
        });
      } else {
        const op = operatorAt(pending.op);
        const [found] = await stagedBefore(op.id, at);
        if (found !== undefined) {
          // The work finished and the process died before saying so.
          resumes = true;
          await commit(
            at,
            { kind: "act", operator: op.id, outcome: found.stage.outcome },
            {},
            {},
            { found },
          );
        } else if (op.human) {
          const { page: id } = entries[at] as { readonly page?: string };
          const kept = (await deps.vault.get(pageKey)) as Page | undefined;
          const page = id !== undefined && kept?.id === id ? kept : undefined;
          const spec = interfaceOf(op);
          const deadline = deadlineOf(op, at);
          const mine = answer?.requestId === idOf(op, at) ? answer : undefined;
          // An action this interface does not offer has no outcome.
          const outcome =
            mine?.action === undefined
              ? mine?.outcome
              : spec.actions.find(({ id }) => id === mine.action)?.outcome;
          // The clock is read once. An answer taken here stands even if the
          // deadline passes while it is written.
          if (deadline !== undefined && now() >= deadline.at) {
            await settle(op, at, deadline.outcome);
          } else if (mine !== undefined && outcome !== undefined) {
            await settle(op, at, outcome, mine.values, page?.over);
          } else if (page === undefined && (spec.shows ?? []).length > 0) {
            // What it showed is gone, and nobody can tell what the person saw.
            // It closes as if its reply were lost.
            await settle(op, at, DEFECT_TAG);
          } else {
            return awaiting(op, pending.attempt, at, page?.shows ?? {});
          }
        } else {
          await settle(op, at, DEFECT_TAG);
        }
      }
    }
    await forgetPage();
    if (released) await deps.vault.delete(releasedKey);

    // Every pass spends a budget or adds a held fact, so this never binds for
    // a well-formed ceremony; it is a last line against a bug in that argument.
    for (let pass = 0; ; pass += 1) {
      if (pass > 10_000) throw new Error("the run did not settle");
      const command = decide(compiled, mind);
      if (command.kind === "succeed") {
        // Looked at before the values are read, so what is found is what is read.
        const [stale] = bits(unseen(compiled, entries, resumes));
        if (stale !== undefined) {
          await probe(stale);
          continue;
        }
        const goal = await inCustody(bits(compiled.goal).map(factName));
        if (goal === undefined) continue;
        if (entries.at(-1)?.kind !== "over") await write({ kind: "over" });
        await held?.ended?.();
        return { status: "success", leftBehind: leftBehind(compiled, mind) };
      }
      if (command.kind === "fail") {
        await held?.ended?.();
        return {
          status: "failed",
          failure: command.failure,
          leftBehind: leftBehind(compiled, mind),
        };
      }
      if (command.kind === "probe") {
        await probe(command.fact);
        continue;
      }

      const op = operatorAt(command.op);
      const rest = restOf(op);
      if (rest !== undefined && now() < rest) {
        return { status: "waiting", wakeAt: rest };
      }
      // What is made on a goal fact that has ended would count as made anew.
      const [used] = bits(op.requires & unseen(compiled, entries, resumes));
      if (used !== undefined) {
        await probe(used);
        continue;
      }
      const declared = ceremony.operators[op.id] as OperatorDecl;
      const reads = op.human
        ? (declared.interface?.shows ?? [])
        : declared.requires;
      const found = await inCustody(reads, mayGo(op));
      if (found === undefined) continue;
      const { values: given, read } = found;
      const at = entries.length;
      const page =
        op.human && Object.keys(read).length > 0
          ? { id: globalThis.crypto.randomUUID(), shows: given, over: read }
          : undefined;
      if (page) await keep(page);
      const mine = lease();
      await write({
        kind: "begin",
        work: { kind: "act", operator: op.id, attempt: command.attempt },
        ...(op.human ? {} : { lease: mine }),
        ...(op.human && declared.expires
          ? { closesAt: now() + declared.expires.after }
          : {}),
        ...(page ? { page: page.id } : {}),
      });
      if (page) await keep(page);
      if (op.human) return awaiting(op, command.attempt, at, given);
      // The journal took longer than the lease. Another caller may have taken
      // the step over, and then this is refused; no call is made either way.
      if (held !== undefined) await held.renew();
      else if (!starts(mine, now())) {
        await settle(op, at, DEFECT_TAG);
        continue;
      }
      let outcome = DEFECT_TAG;
      let values: Readonly<Record<string, unknown>> | undefined;
      let rested: number | undefined;
      let keeping: Kept | undefined;
      try {
        const adapter = (
          deps.adapters.operators as Record<
            string,
            (context: unknown) => Promise<
              {
                outcome: string;
                values?: Readonly<Record<string, unknown>>;
                retryAfter?: unknown;
              } & Kept
            >
          >
        )[op.id];
        if (adapter === undefined) throw new Error(`no adapter for "${op.id}"`);
        // One key per establishment: it stays the same while a lost reply is
        // retried, and changes once the attempt is settled either way, by the
        // operator succeeding or by a probe finding its fact absent.
        const settled = entries.filter(
          (entry) =>
            entry.kind === "end" &&
            ((entry.result.kind === "act" &&
              entry.result.operator === op.id &&
              op.outcomes[op.outcomeIndex.get(entry.result.outcome) ?? -1]
                ?.kind === "established") ||
              (entry.result.kind === "probe" &&
                entry.result.result === "absent" &&
                (op.establishes &
                  (1 << factAt(compiled, entry.result.fact))) !==
                  0)),
        ).length;
        const returned = await adapter({
          values: given,
          attempt: command.attempt,
          idempotencyKey: `${deps.runId}:${op.id}:${settled}`,
        });
        outcome = returned.outcome;
        values = returned.values;
        keeping = returned;
        const { retryAfter } = returned;
        if (Number.isSafeInteger(retryAfter) && (retryAfter as number) > 0) {
          rested = now() + (retryAfter as number);
        }
      } catch {
        outcome = DEFECT_TAG;
      }
      await settle(op, at, outcome, values, read, rested, keeping);
    }
  };

  try {
    return await drive();
  } catch (error) {
    // This caller is alive and has nothing left out, so nobody has to wait
    // for its lease. If this cannot be written either, the lease runs out.
    // Where the run itself is held, `advance` releases that.
    if (held === undefined && !(error instanceof JournalConflict)) {
      const over = released && out ? [out.owner, owner] : [owner];
      await deps.vault.put(releasedKey, over).catch(() => undefined);
    }
    throw error;
  }
}
