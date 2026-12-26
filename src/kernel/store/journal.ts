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

/** Whose run it is, and which. The store takes letters, digits and `_.:@/-`. */
export interface JournalOwner {
  readonly tenant: string;
  readonly runId: string;
}

/** The one record a run's journal is kept in. */
interface Stored {
  readonly schemaVersion: 1;
  readonly entries: readonly JournalEntry[];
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
 */
export function storeJournal(
  store: AsyncCeremonyStore,
  { tenant, runId }: JournalOwner,
): Journal {
  const key: RecordKey = { tenant, kind: "kernel-journal", id: runId };
  const look = async (tx: AsyncTransaction) => {
    const record = await tx.get<Stored>(key);
    if (record === undefined) return { revision: null, entries: [] };
    if (record.value.schemaVersion !== 1) {
      throw new Error("The journal was written in a form this version lacks");
    }
    return { revision: record.revision, entries: record.value.entries };
  };
  /** Asks the store something only a holder may, and says so if it is not one. */
  const asHolder = async (ask: Promise<void>): Promise<void> => {
    try {
      await ask;
    } catch (error) {
      if (error instanceof PersistenceConflict) throw new LeaseLost();
      throw error;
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
      const value: Stored = {
        schemaVersion: 1,
        entries: [...entries, entry],
      };
      try {
        await tx.put(key, value, revision);
      } catch (error) {
        if (!(error instanceof PersistenceConflict)) throw error;
        // Somebody else's entry has this place by now, if not more after it.
        throw new JournalConflict(entry.seq, entry.seq + 1);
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
