/** A run's journal in the store its host keeps everything else in. */
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../../server/persistence/index.js";
import { JournalConflict, type Journal, type JournalEntry } from "../run.js";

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
  return {
    read: () => store.transaction(async (tx) => (await look(tx)).entries),
    append: (entry) =>
      store.transaction(async (tx) => {
        const { revision, entries } = await look(tx);
        if (entry.seq !== entries.length) {
          throw new JournalConflict(entry.seq, entries.length);
        }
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
      }),
  };
}
