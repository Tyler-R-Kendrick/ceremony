/** A run's journal in the store its host keeps everything else in. */
import { performance } from "node:perf_hooks";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type Fence,
  type RecordKey,
} from "../../server/persistence/index.js";
import {
  JournalConflict,
  LEASE_MS,
  LeaseLost,
  type Held,
  type Journal,
  type JournalEntry,
} from "../run.js";
import {
  closeMade,
  closeWake,
  restOf,
  wakeAt,
  wakeForAnswer,
  wakeForWork,
  type Made,
} from "./wakes.js";

/** What a vault in the same store asks for the lease of a run by (`Held.lease`). */
export class StoreLease {
  constructor(
    readonly store: AsyncCeremonyStore,
    /** Rejects with LeaseLost unless the run is the caller's in this transaction. */
    readonly assertIn: (tx: AsyncTransaction) => Promise<void>,
  ) {}
}

/** Whose run it is, and which. The store takes letters, digits and `_.:@/-`. */
export interface JournalOwner {
  readonly tenant: string;
  readonly runId: string;
  /**
   * For whom `deliverContinuations` wakes the run. Every moment the run has to go
   * on at then gets an entry in the outbox of the store, in the transaction of
   * the journal entry that names the moment. So does all work of the run, for the
   * case that whoever does it dies. Without a subject there is none.
   */
  readonly subjectId?: string;
}

/** The one record a run's journal is kept in. */
interface Stored {
  readonly schemaVersion: 1;
  readonly entries: readonly JournalEntry[];
  /** A holder found that the run had ended with the last of these entries. */
  readonly over?: true;
  /**
   * The run is in the middle of its work, which began with the entry at this
   * position. An entry of the outbox about that position wakes it.
   */
  readonly work?: number;
}

/** What is kept of a run, and at which revision, or null where nothing is. */
export interface Kept {
  readonly revision: number | null;
  readonly entries: readonly JournalEntry[];
  /** See `Stored.over`. */
  readonly over: boolean;
  /** See `Stored.work`. */
  readonly work: number | undefined;
}

const keyOf = (tenant: string, runId: string): RecordKey => ({
  tenant,
  kind: "kernel-journal",
  id: runId,
});

export async function keptOf(
  tx: AsyncTransaction,
  tenant: string,
  runId: string,
): Promise<Kept> {
  const record = await tx.get<Stored>(keyOf(tenant, runId));
  if (record === undefined) {
    return { revision: null, entries: [], over: false, work: undefined };
  }
  const { schemaVersion, entries, over, work } = record.value;
  if (schemaVersion !== 1) {
    throw new Error("The journal was written in a form this version lacks");
  }
  return { revision: record.revision, entries, over: over === true, work };
}

/**
 * Where the work began that the run is in the middle of once it has `entry`, or
 * nothing where it waits. It waits while a person is asked, whose step has no lease,
 * and while the step that is next has a provider that rests. Until its first step it
 * has nothing to lose.
 */
function workWith(
  { entries, over, work }: Kept,
  entry: JournalEntry,
): number | undefined {
  // Who takes over what is left does not end a wait, but opens a run that was over.
  if (entry.kind === "claim") return over ? entry.seq : work;
  if (entry.kind === "begin" && entry.lease === undefined) return undefined;
  if (restOf(entry) !== undefined) return undefined;
  const isBegun =
    entry.kind === "begin" || entries.some(({ kind }) => kind === "begin");
  return work ?? (isBegun ? entry.seq : undefined);
}

/**
 * The journal of one run in one record of `store`, which an append replaces. The
 * entries are kept as they are handed over, whatever their kinds and fields.
 *
 * An append names the revision it has read, or that there was no record. So the
 * store itself refuses a writer that has not seen the last entry, also where it
 * lets two of them look at the same moment. Only that refusal is a
 * `JournalConflict`. Any other failure of the store is passed on as it is, and
 * the entry may have been kept or not.
 *
 * The run is leased with the store's own claim on that record. Its clock is the
 * database's. A holder renews its lease while it lives, and its appends are made
 * in the same transaction that finds the lease still running, so one that has
 * lost it writes nothing. A holder that is killed keeps the run for what is left
 * of `LEASE_MS`. The lease is no part of the record.
 *
 * The record also says when a holder has found the run over. The next entry
 * takes that back. `wakeRuns` leaves a run alone while its record says so.
 *
 * From the first `begin` on, a run that is neither over nor waiting has one entry in
 * the outbox for all of its work until it is, whoever does that. It is made and
 * closed in the transactions of the journal's own entries, so it costs none. While a
 * person's answer is put in the vault and is not in the journal yet, the run still
 * waits, and has an entry of its own for that (`Held.answering`).
 */
export function storeJournal(
  store: AsyncCeremonyStore,
  { tenant, runId, subjectId }: JournalOwner,
): Journal {
  const key = keyOf(tenant, runId);
  const look = (tx: AsyncTransaction) => keptOf(tx, tenant, runId);
  /** Asks the store something only a holder may, and says so if it is not one. */
  const asHolder = async (ask: Promise<void>): Promise<void> => {
    try {
      await ask;
    } catch (error) {
      if (error instanceof PersistenceConflict) throw new LeaseLost();
      throw error;
    }
  };
  /** Puts the record in the place of the one that had `length` entries. */
  const replace = async (
    tx: AsyncTransaction,
    revision: number | null,
    kept: Omit<Stored, "schemaVersion">,
    length: number,
  ): Promise<void> => {
    try {
      const value: Stored = { schemaVersion: 1, ...kept };
      await tx.put(key, value, revision);
    } catch (error) {
      if (!(error instanceof PersistenceConflict)) throw error;
      // Somebody else's entry has the next place by now, if not more after it.
      throw new JournalConflict(length, length + 1);
    }
  };
  const read = (fence?: Fence) =>
    store.transaction(async (tx) => {
      const { entries } = await look(tx);
      if (fence) await asHolder(tx.assertFence(fence));
      return entries;
    });
  /** `made` is an entry of the outbox that this one makes needless. */
  const append = (entry: JournalEntry, fence?: Fence, made?: Made) =>
    store.transaction(async (tx) => {
      const kept = await look(tx);
      const { revision, entries } = kept;
      if (entry.seq !== entries.length) {
        throw new JournalConflict(entry.seq, entries.length);
      }
      if (fence) await asHolder(tx.assertFence(fence));
      const work = workWith(kept, entry);
      const begins = work !== undefined && work !== kept.work;
      // Work that nothing wakes is not said to be: the next entry sees to it.
      const isKept = work !== undefined && !(begins && subjectId === undefined);
      await replace(
        tx,
        revision,
        { entries: [...entries, entry], ...(isKept ? { work } : {}) },
        entry.seq,
      );
      if (subjectId === undefined) return;
      const owner = { tenant, runId, subjectId };
      await wakeAt(tx, owner, entry);
      if (begins) await wakeForWork(tx, owner, work);
      if (kept.work !== undefined && work === undefined) {
        await closeWake(tx, owner, kept.work);
      }
      if (made !== undefined) await closeMade(tx, made);
    });
  const hold = async (owner: string): Promise<Held | undefined> => {
    let fence: Fence;
    try {
      fence = await store.transaction((tx) => tx.claim(key, owner, LEASE_MS));
    } catch (error) {
      if (error instanceof PersistenceConflict) return undefined;
      throw error;
    }
    const beat = async (): Promise<void> =>
      store.transaction((tx) => tx.heartbeat(fence, LEASE_MS));
    // Each is asked for by the clock alone. One that is never answered, as on a
    // connection that is gone, keeps neither the next nor `release` waiting.
    const timer = setInterval(() => {
      beat().catch((error: unknown) => {
        // A store that is out may be back before the lease is over.
        if (error instanceof PersistenceConflict) clearInterval(timer);
      });
    }, LEASE_MS / 3);
    timer.unref();
    /** What wakes the run if this caller dies before its next entry. */
    let answered: Made | undefined;
    return {
      lease: new StoreLease(store, (tx) => asHolder(tx.assertFence(fence))),
      journal: {
        read: () => read(fence),
        append: async (entry) => {
          await append(entry, fence, answered);
          answered = undefined;
        },
      },
      renew: async () => {
        // The lease began after this, so by this clock it ends no sooner. The
        // answer may take longer than the lease it is about.
        const asked = performance.now();
        await asHolder(beat());
        if (performance.now() - asked >= LEASE_MS) throw new LeaseLost();
      },
      answering: async () => {
        if (subjectId === undefined) return;
        answered ??= await wakeForAnswer(store, { tenant, runId, subjectId });
      },
      ended: () =>
        store.transaction(async (tx) => {
          const { revision, entries, over, work } = await look(tx);
          await asHolder(tx.assertFence(fence));
          if (over) return;
          await replace(tx, revision, { entries, over: true }, entries.length);
          if (subjectId !== undefined && work !== undefined) {
            await closeWake(tx, { tenant, runId }, work);
          }
        }),
      release: async () => {
        clearInterval(timer);
        try {
          // A cancel asks for no fence: it would end the next caller's lease.
          await store.transaction(async (tx) => {
            await tx.assertFence(fence);
            await tx.cancel(key);
          });
        } catch {
          // It is over or another's, or it runs out by itself.
        }
      },
    };
  };
  return { read: () => read(), append: (entry) => append(entry), hold };
}
