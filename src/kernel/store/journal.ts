/** A run's journal in the store its host keeps everything else in. */
import type { Journal } from "../run.js";

/** Where the store keeps a record. */
export interface JournalKey {
  readonly tenant: string;
  readonly kind: string;
  readonly id: string;
}

/** What a journal needs of a store's transaction. */
export interface JournalTransaction {
  get<T>(key: JournalKey): Promise<{ revision: number; value: T } | undefined>;
  /** Refused unless the record is at `expectedRevision`, or absent for null. */
  put(
    key: JournalKey,
    value: unknown,
    expectedRevision: number | null,
  ): Promise<number>;
}

/** What a journal needs of a store. `AsyncCeremonyStore` has it. */
export interface JournalStore {
  transaction<T>(work: (tx: JournalTransaction) => Promise<T>): Promise<T>;
}

/** Whose run it is, and which. */
export interface JournalOwner {
  readonly tenant: string;
  readonly runId: string;
}

/** Not written yet: it keeps no entry and refuses every one. */
export function storeJournal(
  _store: JournalStore,
  { tenant, runId }: JournalOwner,
): Journal {
  return {
    read: async () => [],
    append: async (entry) => {
      throw new Error(
        `no journal on the store took entry ${entry.seq} of ${tenant}/${runId}`,
      );
    },
  };
}
