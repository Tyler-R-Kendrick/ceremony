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
 * What a result changes in the vault is leased in the same way, from the
 * journal entry until the last change is made. A caller that fails without
 * dying gives its lease up.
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

/** Whose a machine step is, and the moment from which it is nobody's. */
export interface Lease {
  readonly owner: string;
  /** Milliseconds on the clock of `RunDeps.now`. */
  readonly until: number;
}

/** How long a machine step may be out before it is taken for a crash. */
export const LEASE_MS = 60_000;

/** Names and tags only. No fact value is ever written here. */
export type JournalEntry =
  | {
      readonly seq: number;
      readonly kind: "begin";
      readonly work: JournalWork;
      /** On every machine step. A person's step is open to any caller. */
      readonly lease?: Lease;
    }
  | {
      readonly seq: number;
      readonly kind: "end";
      readonly result: JournalResult;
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
 * `outcome` is what the host itself observed (a provider callback, a hand-off
 * that expired) and is taken on the host's authority. `values`, one per
 * established fact, always come from the host: what a page sends is a choice,
 * never a value.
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
  | { readonly status: "awaiting"; readonly request: InterfaceRequest }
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
   * The clock leases are measured on, in milliseconds. Every caller of one run
   * must read the same time. The default is the time of day.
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
   * journaled and applied after it. The journal entry is the commit point: a
   * crash on either side of it leaves enough to finish the job on a later
   * call. A stage belongs to one run and one journal position, and is only
   * applied when the journal committed the very outcome it was staged for; any
   * other stage found there is someone else's and is dropped. While its lease
   * runs, the caller that staged it is still applying it.
   */
  interface Staged {
    readonly outcome: string;
    readonly values: Readonly<Record<string, unknown>>;
    /** Facts whose values are dropped. */
    readonly gone?: readonly string[];
    readonly lease?: Lease;
  }

  type WorkResult = Exclude<JournalResult, { kind: "custody" }>;
  /** The declared name of the work, and how it ended. */
  const ending = (result: WorkResult): readonly [string, string] =>
    result.kind === "probe"
      ? [result.fact, result.result]
      : result.kind === "lost"
        ? [result.fact, "lost"]
        : [result.operator, result.outcome];

  /** `opened` is the position just before the entry that ends the work. */
  const stageKey = (work: string, opened: number): string =>
    `#staged:${deps.runId}:${work}:${opened}`;
  const staged = async (
    work: string,
    opened: number,
  ): Promise<Staged | undefined> =>
    (await deps.vault.get(stageKey(work, opened))) as Staged | undefined;

  /** The last owner that failed and said so: its lease is worth nothing. */
  const releasedKey = `#released:${deps.runId}`;

  // Someone else's step, not a crash: nothing is written and nothing is run.
  const tail = entries.at(-1);
  const ended =
    tail?.kind === "end" && tail.result.kind !== "custody"
      ? tail.result
      : undefined;
  const unapplied =
    ended && (await staged(ending(ended)[0], entries.length - 2));
  // A stage for another outcome was left by a caller that is gone.
  const due =
    ended !== undefined && unapplied?.outcome === ending(ended)[1]
      ? unapplied
      : undefined;
  const out = tail?.kind === "begin" ? tail.lease : due?.lease;
  let released = false;
  if (out !== undefined && now() < out.until) {
    released = (await deps.vault.get(releasedKey)) === out.owner;
    if (!released) return { status: "busy", until: out.until };
  }

  const owner = globalThis.crypto.randomUUID();
  const lease = (): Lease => ({ owner, until: now() + LEASE_MS });
  const factName = (index: number): string =>
    compiled.factNames[index] as string;
  const operatorAt = (index: number): CompiledOperator =>
    compiled.operators[index] as CompiledOperator;

  const write = async (
    entry:
      | { kind: "begin"; work: JournalWork; lease?: Lease }
      | { kind: "end"; result: JournalResult },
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

    const apply = async (key: string, stage: Staged): Promise<void> => {
      for (const name of stage.gone ?? []) await deps.vault.delete(name);
      for (const [name, value] of Object.entries(stage.values)) {
        await deps.vault.put(name, value);
      }
      await deps.vault.delete(key);
    };

    /**
     * Journal how the work before position `opened + 1` ended, and bring the
     * vault in line with it. When another caller ended it first, that ending
     * stands. The stage is then dropped if nobody will come back for it: it is
     * for another outcome, or the run has moved past it.
     */
    const commit = async (
      opened: number,
      result: WorkResult,
      values: Readonly<Record<string, unknown>> = {},
    ): Promise<void> => {
      const [work, outcome] = ending(result);
      const key = stageKey(work, opened);
      // A caller that was given up on may not touch what has been staged since.
      const length = (await deps.journal.read()).length;
      if (length !== entries.length) {
        throw new JournalConflict(entries.length, length);
      }
      const stage: Staged = {
        outcome,
        values,
        gone: goneWith(result),
        lease: lease(),
      };
      const changes =
        Object.keys(values).length + (stage.gone?.length ?? 0) > 0;
      if (changes) await deps.vault.put(key, stage);
      try {
        await write({ kind: "end", result });
      } catch (error) {
        if (changes && error instanceof JournalConflict) {
          const seen = await deps.journal.read();
          const first = seen[opened + 1];
          if (
            seen.length > opened + 2 ||
            (first?.kind === "end" &&
              first.result.kind !== "custody" &&
              ending(first.result)[1] !== outcome)
          ) {
            await deps.vault.delete(key);
          }
        }
        throw error;
      }
      if (changes) await apply(key, stage);
      // Left by a caller that died before it could journal this outcome.
      else if ((await staged(work, opened)) !== undefined) {
        await deps.vault.delete(key);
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
     * an answer to this one.
     */
    const request = async (
      op: CompiledOperator,
      attempt: number,
      opened: number,
    ): Promise<InterfaceRequest> => {
      const spec = (ceremony.operators[op.id] as OperatorDecl)
        .interface as InterfaceSpec;
      const shows: Record<string, unknown> = {};
      for (const name of spec.shows ?? []) {
        shows[name] = await deps.vault.get(name);
      }
      return {
        requestId: `${deps.runId}:${op.id}:${opened}`,
        operator: op.id,
        attempt,
        interface: spec,
        shows,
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
     * failing that, recorded as lost. False means beliefs changed. Every path
     * that returns false spends a budget, so a vault that keeps dropping a
     * value ends the run instead of looping it.
     */
    const inCustody = async (needed: readonly string[]): Promise<boolean> => {
      for (const name of needed) {
        if ((await deps.vault.get(name)) !== undefined) continue;
        const fact = compiled.factIndex.get(name) as number;
        if ((compiled.observable & (1 << fact)) !== 0) {
          await probe(fact);
          if ((await deps.vault.get(name)) !== undefined) continue;
          if ((mind.held & (1 << fact)) === 0 || mind.terminal !== null) {
            return false;
          }
        }
        await commit(entries.length - 1, { kind: "lost", fact: name });
        return false;
      }
      return true;
    };

    // A crash after the commit point: finish what the result changes.
    if (ended !== undefined && unapplied !== undefined) {
      const [work, outcome] = ending(ended);
      const key = stageKey(work, entries.length - 2);
      if (unapplied.outcome === outcome) {
        const mine = { ...unapplied, lease: lease() };
        await deps.vault.put(key, mine);
        await apply(key, mine);
      } else {
        await deps.vault.delete(key);
      }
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
        const stage = await staged(op.id, at);
        if (stage !== undefined) {
          // The work finished and the process died before saying so.
          await commit(
            at,
            { kind: "act", operator: op.id, outcome: stage.outcome },
            stage.values,
          );
        } else if (op.human) {
          const open = await request(op, pending.attempt, at);
          if (answer === undefined || answer.requestId !== open.requestId) {
            return { status: "awaiting", request: open };
          }
          let outcome = answer.outcome;
          if (answer.action !== undefined) {
            outcome = open.interface.actions.find(
              (action) => action.id === answer.action,
            )?.outcome;
            // Not something this interface offers: the request stays open.
            if (outcome === undefined)
              return { status: "awaiting", request: open };
          }
          await settle(op, at, outcome as string, answer.values);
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
        if (!(await inCustody(bits(compiled.goal).map(factName)))) continue;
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
      if (!(await inCustody(reads))) continue;
      const at = entries.length;
      await write({
        kind: "begin",
        work: { kind: "act", operator: op.id, attempt: command.attempt },
        ...(op.human ? {} : { lease: lease() }),
      });
      if (op.human) {
        return {
          status: "awaiting",
          request: await request(op, command.attempt, at),
        };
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
        const held: Record<string, unknown> = {};
        for (const required of declared.requires) {
          held[required] = await deps.vault.get(required);
        }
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
          values: held,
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
      await deps.vault.put(releasedKey, owner).catch(() => undefined);
    }
    throw error;
  }
}
