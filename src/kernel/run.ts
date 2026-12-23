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
          ? { readonly outcome: Tag; readonly values: ValuesOf<F, Est> }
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

/** Names and tags only. No fact value is ever written here. */
export type JournalEntry =
  | {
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
    }
  | {
      readonly seq: number;
      readonly kind: "end";
      readonly result: JournalResult;
      /** Where the vault keeps the changes this result makes, if it makes any. */
      readonly stage?: string;
      /** Who makes those changes. Present exactly when `stage` is. */
      readonly lease?: Lease;
    }
  /** The changes of the last result are taken over from a caller that is gone. */
  | {
      readonly seq: number;
      readonly kind: "claim";
      readonly lease: Lease;
    };

export class JournalConflict extends Error {
  constructor(expected: number, actual: number) {
    super(`journal is at ${actual}, writer expected ${expected}`);
    this.name = "JournalConflict";
  }
}

export interface Journal {
  read(): Promise<readonly JournalEntry[]>;
  /** Must reject with JournalConflict unless `entry.seq` is the next index. */
  append(entry: JournalEntry): Promise<void>;
}

export interface Vault {
  get(fact: string): Promise<unknown>;
  put(fact: string, value: unknown): Promise<void>;
  delete(fact: string): Promise<void>;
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

export function memoryVault(values = new Map<string, unknown>()): Vault {
  return {
    get: async (fact) => values.get(fact),
    put: async (fact, value) => {
      values.set(fact, value);
    },
    delete: async (fact) => {
      values.delete(fact);
    },
  };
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
   * Another caller's machine step is in flight, or that caller is still
   * bringing the vault in line with a result. This call changed nothing and took
   * no answer; call again once the clock reaches `until`, or sooner.
   */
  | { readonly status: "busy"; readonly until: number };

export interface RunDeps<F extends Facts, O extends Operators> {
  readonly runId: string;
  readonly adapters: Adapters<F, O>;
  readonly journal: Journal;
  readonly vault: Vault;
  /**
   * The clock leases and deadlines are measured on, in milliseconds. Every
   * caller of one run must read the same time. The default is the time of day.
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
    } else if (entry.kind === "claim") {
      // Nothing is learnt from who finishes the work.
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

function leftBehind(compiled: Compiled, mind: Mind): string[] {
  return bits(mind.residue).map(
    (index) => (compiled.operators[index] as CompiledOperator).id,
  );
}

/**
 * Drive the ceremony until it ends or needs a person. Call again with the
 * person's answer, or with nothing after a crash; both are the same call.
 * While another caller's machine step is in flight it returns "busy". Rejects
 * with JournalConflict when another caller has moved the run on meanwhile.
 */
export async function advance<F extends Facts, O extends Operators>(
  ceremony: Ceremony<F, O>,
  deps: RunDeps<F, O>,
  answer?: HumanAnswer,
): Promise<RunStatus> {
  const compiled = ceremony.compiled;
  const entries = (await deps.journal.read()).slice();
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
  }
  interface Found {
    readonly key: string;
    readonly stage: Staged;
  }

  type WorkResult = Exclude<JournalResult, { kind: "custody" }>;
  /** The declared name of the work, and how it ended. */
  const ending = (result: WorkResult): readonly [string, string] =>
    result.kind === "probe"
      ? [result.fact, result.result]
      : result.kind === "lost"
        ? [result.fact, "lost"]
        : [result.operator, result.outcome];

  const owner = globalThis.crypto.randomUUID();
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
  /**
   * What another caller staged for work the journal has not seen the end of.
   * When no lease in the journal names that caller, the vault does.
   */
  const stagedBefore = async (
    work: string,
    opened: number,
  ): Promise<Found | undefined> => {
    const place = placeOf(work, opened);
    const who = beganBy(opened) ?? (await deps.vault.get(place));
    return who === undefined || who === owner
      ? undefined
      : stagedAt(`${place}:${String(who)}`);
  };

  /**
   * The owners whose leases are worth nothing: the last one that failed and said
   * so, and the one it was taking over from, whose lease may still be the last.
   */
  const releasedKey = `#released:${deps.runId}`;

  // Someone else's step, not a crash: nothing is written and nothing is run.
  const tail = entries.at(-1);
  const last = entries.findLast((entry) => entry.kind !== "claim");
  /** Changes of the last result that are not all made yet. */
  const due =
    last?.kind === "end" && last.stage !== undefined
      ? await stagedAt(last.stage)
      : undefined;
  const out =
    tail?.kind === "begin" || due !== undefined ? tail?.lease : undefined;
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

  const write = async (
    entry:
      | { kind: "begin"; work: JournalWork; lease?: Lease; closesAt?: number }
      | { kind: "end"; result: JournalResult; stage?: string; lease?: Lease }
      | { kind: "claim"; lease: Lease },
  ): Promise<void> => {
    const full = { seq: entries.length, ...entry } as JournalEntry;
    await deps.journal.append(full);
    entries.push(full);
    mind =
      full.kind === "end"
        ? absorb(compiled, mind, toObservation(compiled, full.result))
        : replay(compiled, entries);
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
     * Drop what was staged for an ending that is not the one journaled. Such a
     * stage is never applied, so no claim is needed.
     */
    const sweep = async (
      work: string,
      opened: number,
      other: Found | undefined,
      kept: string | undefined,
    ): Promise<void> => {
      if (other !== undefined && other.key !== kept) {
        await deps.vault.delete(other.key);
      }
      const place = placeOf(work, opened);
      if (
        beganBy(opened) === undefined &&
        (await deps.vault.get(place)) !== undefined
      ) {
        await deps.vault.delete(place);
      }
    };

    /** Facts whose values go when `result` is journaled. */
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
      return bits(gone).map(factName);
    };

    const apply = async ({ key, stage }: Found): Promise<void> => {
      for (const name of stage.gone) await deps.vault.delete(name);
      for (const [name, value] of Object.entries(stage.values)) {
        await deps.vault.put(name, value);
      }
      await deps.vault.delete(key);
    };

    /**
     * Journal how the work before position `opened + 1` ended, and bring the
     * vault in line with it. `found` is what another caller staged for this
     * very ending; without it the changes are staged here. When another caller
     * ended the work first, that ending stands and nothing of this one is kept.
     */
    const commit = async (
      opened: number,
      result: WorkResult,
      values: Readonly<Record<string, unknown>> = {},
      found?: Found,
    ): Promise<void> => {
      const [work, outcome] = ending(result);
      // A caller that was given up on may not write to the vault.
      const length = (await deps.journal.read()).length;
      if (length !== entries.length) {
        throw new JournalConflict(entries.length, length);
      }
      const place = placeOf(work, opened);
      const other = found ?? (await stagedBefore(work, opened));
      const named = beganBy(opened) !== undefined;
      let mine: Found | undefined;
      if (found === undefined) {
        const gone = goneWith(result);
        if (Object.keys(values).length + gone.length > 0) {
          mine = { key: `${place}:${owner}`, stage: { outcome, values, gone } };
          if (!named) await deps.vault.put(place, owner);
          await deps.vault.put(mine.key, mine.stage);
        }
      }
      const changes = found ?? mine;
      try {
        await write({
          kind: "end",
          result,
          ...(changes ? { stage: changes.key, lease: lease() } : {}),
        });
      } catch (error) {
        if (mine !== undefined && error instanceof JournalConflict) {
          // The entry may have been written and its reply lost, and what it
          // names is needed until the run moves past it.
          const [first, ...after] = (await deps.journal.read()).slice(
            opened + 1,
          );
          const needed =
            first?.kind === "end" &&
            first.stage === mine.key &&
            after.every((entry) => entry.kind === "claim");
          if (!needed) await deps.vault.delete(mine.key);
          if (!named) await deps.vault.delete(place);
        }
        throw error;
      }
      await sweep(work, opened, other, changes?.key);
      if (changes !== undefined) await apply(changes);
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

    /** `opened` is the journal position of the work's begin entry. */
    const settle = async (
      op: CompiledOperator,
      opened: number,
      outcome: string,
      values: Readonly<Record<string, unknown>> | undefined,
    ): Promise<void> => {
      const index = op.outcomeIndex.get(outcome);
      let tag = index === undefined ? DEFECT_TAG : outcome;
      let accepted: Readonly<Record<string, unknown>> = {};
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
        if (tag !== DEFECT_TAG) accepted = kept;
      }
      await commit(
        opened,
        { kind: "act", operator: op.id, outcome: tag },
        accepted,
      );
    };

    /**
     * A request is identified by where it was opened in the journal, so an
     * answer to an earlier asking of the same question can never be taken for
     * an answer to this one. `found` holds the values the interface shows when
     * they have just been read; a request shown again reads them itself.
     */
    const request = async (
      op: CompiledOperator,
      attempt: number,
      opened: number,
      found?: Readonly<Record<string, unknown>>,
    ): Promise<InterfaceRequest> => {
      const spec = (ceremony.operators[op.id] as OperatorDecl)
        .interface as InterfaceSpec;
      const shows: Record<string, unknown> = { ...found };
      if (found === undefined) {
        for (const name of spec.shows ?? []) {
          shows[name] = await deps.vault.get(name);
        }
      }
      return {
        requestId: `${deps.runId}:${op.id}:${opened}`,
        operator: op.id,
        attempt,
        interface: spec,
        shows,
      };
    };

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

    const awaiting = async (
      op: CompiledOperator,
      attempt: number,
      opened: number,
      found?: Readonly<Record<string, unknown>>,
    ): Promise<Extract<RunStatus, { status: "awaiting" }>> => {
      const deadline = deadlineOf(op, opened);
      return {
        status: "awaiting",
        request: await request(op, attempt, opened, found),
        ...(deadline ? { wakeAt: deadline.at } : {}),
      };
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
      try {
        const adapter = (
          deps.adapters.probes as Record<
            string,
            (context: ProbeContext) => Promise<ProbeResult<unknown>>
          >
        )[name];
        if (adapter === undefined) throw new Error(`no probe for "${name}"`);
        const seen = await adapter({ read: (other) => deps.vault.get(other) });
        if (seen.held) {
          // Holding a fact means holding a value its validator accepts; any
          // other answer is broken and nothing of it is kept.
          const value = await valueOf(name, seen.value);
          if (value.ok) {
            values = { [name]: value.value };
            result = "held";
          } else {
            result = "error";
          }
        } else {
          result = "absent";
        }
      } catch {
        result = "error";
      }
      await commit(opened, { kind: "probe", fact: name, result }, values);
    };

    /**
     * Believing a fact is not holding its value. Before anything reads values,
     * each one must be in the vault; a missing one is fetched by its probe or,
     * failing that, recorded as lost. The values read here are the ones to
     * hand on: read again, the vault may have dropped one. Undefined means the
     * controller must decide again. Every path that returns it spends a budget,
     * so a vault that keeps dropping a value ends the run instead of looping it.
     */
    const inCustody = async (
      needed: readonly string[],
    ): Promise<Readonly<Record<string, unknown>> | undefined> => {
      const values: Record<string, unknown> = {};
      for (const name of needed) {
        values[name] = await deps.vault.get(name);
        if (values[name] !== undefined) continue;
        const fact = compiled.factIndex.get(name) as number;
        if ((compiled.observable & (1 << fact)) !== 0) {
          await probe(fact);
          values[name] = await deps.vault.get(name);
          if (values[name] !== undefined) continue;
          const last = entries.at(-1);
          const found =
            last?.kind === "end" &&
            last.result.kind === "probe" &&
            last.result.result === "held";
          // Found absent, or not answered. A probe that failed says nothing
          // about the fact, so it is asked again and nothing is made again.
          if (!found) return undefined;
        }
        await commit(entries.length - 1, { kind: "lost", fact: name });
        return undefined;
      }
      return values;
    };

    // A crash after the commit point: finish what the result changes. The claim
    // comes first, so a caller that resumed at the same moment is refused
    // before it changes any value. The stage is read again under the claim: if
    // it is gone, the caller before made its last change after this one looked,
    // and making the changes again could undo what a later caller stored.
    if (due !== undefined) {
      await write({ kind: "claim", lease: lease() });
      const still = await stagedAt(due.key);
      if (still !== undefined) await apply(still);
    }
    if (last?.kind === "end" && last.result.kind !== "custody") {
      const [work] = ending(last.result);
      const other = await stagedBefore(work, last.seq - 1);
      await sweep(work, last.seq - 1, other, last.stage);
    }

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
        const found = await stagedBefore(op.id, at);
        if (found !== undefined) {
          // The work finished and the process died before saying so.
          await commit(
            at,
            { kind: "act", operator: op.id, outcome: found.stage.outcome },
            {},
            found,
          );
        } else if (op.human) {
          const open = await awaiting(op, pending.attempt, at);
          const deadline = deadlineOf(op, at);
          // The clock is read once, before the answer is looked at. An answer
          // taken here stands even if the deadline passes while it is written.
          if (deadline !== undefined && now() >= deadline.at) {
            await settle(op, at, deadline.outcome, undefined);
          } else {
            if (answer?.requestId !== open.request.requestId) return open;
            let outcome = answer.outcome;
            if (answer.action !== undefined) {
              outcome = open.request.interface.actions.find(
                (action) => action.id === answer.action,
              )?.outcome;
              // Not something this interface offers: the request stays open.
              if (outcome === undefined) return open;
            }
            await settle(op, at, outcome as string, answer.values);
          }
        } else {
          await settle(op, at, DEFECT_TAG, undefined);
        }
      }
    }
    if (released) await deps.vault.delete(releasedKey);

    // Every pass spends a budget or adds a held fact, so this never binds for
    // a well-formed ceremony; it is a last line against a bug in that argument.
    for (let pass = 0; ; pass += 1) {
      if (pass > 10_000) throw new Error("the run did not settle");
      const command = decide(compiled, mind);
      if (command.kind === "succeed") {
        const goal = await inCustody(bits(compiled.goal).map(factName));
        if (goal === undefined) continue;
        return { status: "success", leftBehind: leftBehind(compiled, mind) };
      }
      if (command.kind === "fail") {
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
      const declared = ceremony.operators[op.id] as OperatorDecl;
      const reads = op.human
        ? (declared.interface?.shows ?? [])
        : declared.requires;
      const found = await inCustody(reads);
      if (found === undefined) continue;
      const at = entries.length;
      const mine = lease();
      await write({
        kind: "begin",
        work: { kind: "act", operator: op.id, attempt: command.attempt },
        ...(op.human ? {} : { lease: mine }),
        ...(op.human && declared.expires
          ? { closesAt: now() + declared.expires.after }
          : {}),
      });
      if (op.human) return awaiting(op, command.attempt, at, found);
      // The journal took longer than the lease. Another caller may have taken
      // the step over, and then this is refused; no call is made either way.
      if (!starts(mine, now())) {
        await settle(op, at, DEFECT_TAG, undefined);
        continue;
      }
      let outcome = DEFECT_TAG;
      let values: Readonly<Record<string, unknown>> | undefined;
      try {
        const adapter = (
          deps.adapters.operators as Record<
            string,
            (context: unknown) => Promise<{
              outcome: string;
              values?: Readonly<Record<string, unknown>>;
            }>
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
          values: found,
          attempt: command.attempt,
          idempotencyKey: `${deps.runId}:${op.id}:${settled}`,
        });
        outcome = returned.outcome;
        values = returned.values;
      } catch {
        outcome = DEFECT_TAG;
      }
      await settle(op, at, outcome, values);
    }
  };

  try {
    return await drive();
  } catch (error) {
    // This caller is alive and has nothing left out, so nobody has to wait
    // for its lease. If this cannot be written either, the lease runs out.
    if (!(error instanceof JournalConflict)) {
      const over = released && out ? [out.owner, owner] : [owner];
      await deps.vault.put(releasedKey, over).catch(() => undefined);
    }
    throw error;
  }
}
