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
import { addWake } from "./wakes.js";

/** Whose run it is, and which. The store takes letters, digits and `_.:@/-`. */
export interface JournalOwner {
  readonly tenant: string;
  readonly runId: string;
  /**
   * For whom `deliverContinuations` wakes the run. Every moment the run has to go
   * on at then gets an entry in the outbox of the store, in the transaction of
   * the journal entry that names the moment. Without a subject there is none.
   */
  readonly subjectId?: string;
}

/** The one record a run's journal is kept in. */
interface Stored {
  readonly schemaVersion: 1;
  readonly entries: readonly JournalEntry[];
  /** A holder found that the run had ended with the last of these entries. */
  readonly over?: true;
}

/** What is kept of a run, and at which revision, or null where nothing is. */
export interface Kept {
  readonly revision: number | null;
  readonly entries: readonly JournalEntry[];
  /** See `Stored.over`. */
  readonly over: boolean;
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
  if (record === undefined) return { revision: null, entries: [], over: false };
  const { schemaVersion, entries, over } = record.value;
  if (schemaVersion !== 1) {
    throw new Error("The journal was written in a form this version lacks");
  }
  return { revision: record.revision, entries, over: over === true };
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
  const append = (entry: JournalEntry, fence?: Fence) =>
    store.transaction(async (tx) => {
      const { revision, entries } = await look(tx);
      if (entry.seq !== entries.length) {
        throw new JournalConflict(entry.seq, entries.length);
      }
      if (fence) await asHolder(tx.assertFence(fence));
      await replace(tx, revision, { entries: [...entries, entry] }, entry.seq);
      if (subjectId !== undefined) {
        await addWake(tx, { tenant, runId, subjectId }, entry);
      }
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
    return {
      journal: {
        read: () => read(fence),
        append: (entry) => append(entry, fence),
      },
      renew: async () => {
        // The lease began after this, so by this clock it ends no sooner. The
        // answer may take longer than the lease it is about.
        const asked = performance.now();
        await asHolder(beat());
        if (performance.now() - asked >= LEASE_MS) throw new LeaseLost();
      },
      ended: () =>
        store.transaction(async (tx) => {
          const { revision, entries, over } = await look(tx);
          await asHolder(tx.assertFence(fence));
          if (over) return;
          await replace(tx, revision, { entries, over: true }, entries.length);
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
