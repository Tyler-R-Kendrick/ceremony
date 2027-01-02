/** A vault in the store its host keeps everything else in, sealed like the rest. */
import { createHash, randomUUID } from "node:crypto";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../../server/persistence/index.js";
import type { Vault } from "../run.js";
import { StoreLease } from "./journal.js";

/**
 * Whose vault it is, and which of theirs. Runs that name the same one share its
 * values. The store takes letters, digits and `_.:@/-` in a tenant, at most 200
 * of them. A vault may have any name.
 */
export interface VaultOwner {
  readonly tenant: string;
  readonly vault: string;
}

/** The one record a value is kept in. */
interface Stored {
  readonly schemaVersion: 1;
  /**
   * New with every change. The record's revision would not do: sealing a record
   * again under another key changes that, and the value is still the same.
   */
  readonly version: string;
  readonly value: unknown;
}

/** Ends a transaction with an answer and undoes what it did. */
class Undone extends Error {
  constructor(readonly answer: unknown) {
    super("The transaction was undone");
  }
}

/** The version of a name that has no record, and would get this revision. */
const nothingAt = (revision: number): string => `nothing:${revision}`;
const nothing = /^nothing:/;

/**
 * A copy of `value` that JSON gives back as it is. Anything JSON would change is
 * refused, but for a field without a value, which is left out. Every field is
 * read once, so what is written is what was looked at.
 */
function plain(value: unknown, inside: readonly object[] = []): unknown {
  if (value === null || typeof value === "string") return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (Number.isFinite(value) && !Object.is(value, -0)) return value;
  } else if (typeof value === "object" && !inside.includes(value)) {
    const around = [...inside, value];
    const kind: unknown = Object.getPrototypeOf(value);
    const symbols = Object.getOwnPropertySymbols(value).length;
    if (kind === Array.prototype && symbols === 0) {
      const each = Array.from(value as unknown[]);
      if (Object.keys(value).length === each.length) {
        return each.map((item) => plain(item, around));
      }
    } else if (kind === Object.prototype && symbols === 0) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .map(([name, item]) => [name, plain(item, around)]),
      );
    }
  }
  throw new TypeError();
}

/** What is written for `value`. The error says nothing of it, nor has a cause. */
function stored(value: unknown): Stored {
  let copy: unknown;
  try {
    copy = plain(value);
  } catch {
    throw new TypeError("The vault keeps only values that JSON has");
  }
  return { schemaVersion: 1, version: randomUUID(), value: copy };
}

/**
 * The values of one vault, each in a record of `store` of its own, which seals
 * it. The id of the record is a digest of the vault and the name, as a name may
 * have any characters and any length. A name is no secret.
 *
 * A change names the revision of the record it replaces, or that there is none.
 * So the store itself refuses one that rests on an old look, and then all is
 * looked at again: each turn is there only because another change was made. Any
 * failure of the store is passed on as it is, and the change may have been made
 * or not.
 *
 * A name that keeps nothing has no record. Its version is the revision the next
 * record would get, which the store never gives twice. Only creating a record
 * tells it, so one is created and undone in the same transaction.
 *
 * `stage` asks for the lease of the run in the transaction of its change where the
 * journal was given the same `store`. Beside any other journal it is `put`.
 */
export function storeVault(
  store: AsyncCeremonyStore,
  { tenant, vault }: VaultOwner,
): Required<Vault> {
  const keyOf = (name: string): RecordKey => ({
    tenant,
    kind: "kernel-vault",
    id: createHash("sha256")
      .update(JSON.stringify([vault, name]))
      .digest("hex"),
  });
  const look = async (tx: AsyncTransaction, key: RecordKey) => {
    const record = await tx.get<Stored>(key);
    if (record !== undefined && record.value.schemaVersion !== 1) {
      throw new Error("The vault was written in a form this version lacks");
    }
    return record;
  };
  /** The version of nothing, from the store. Refused if there is a record. */
  const versionOfNothing = async (
    tx: AsyncTransaction,
    key: RecordKey,
  ): Promise<string> => nothingAt(await tx.put(key, null, null));
  const inTransaction = async <T>(
    work: (tx: AsyncTransaction) => Promise<T>,
  ): Promise<T> => {
    for (;;) {
      try {
        return await store.transaction(work);
      } catch (error) {
        if (error instanceof Undone) return error.answer as T;
        if (!(error instanceof PersistenceConflict)) throw error;
      }
    }
  };
  return {
    get: (name) =>
      inTransaction(async (tx) => (await look(tx, keyOf(name)))?.value.value),
    version: (name) =>
      inTransaction(async (tx) => {
        const key = keyOf(name);
        const record = await look(tx, key);
        if (record !== undefined) return record.value.version;
        throw new Undone(await versionOfNothing(tx, key));
      }),
    put: async (name, value, over) => {
      const key = keyOf(name);
      const next = stored(value);
      return inTransaction(async (tx) => {
        const record = await look(tx, key);
        if (record !== undefined) {
          if (over !== undefined && over !== record.value.version) return false;
          await tx.put(key, next, record.revision);
          return true;
        }
        if (over !== undefined && !nothing.test(over)) return false;
        const revision = await tx.put(key, next, null);
        if (over !== undefined && over !== nothingAt(revision)) {
          throw new Undone(false);
        }
        return true;
      });
    },
    stage: async (name, value, { lease }) => {
      const key = keyOf(name);
      const next = stored(value);
      await inTransaction(async (tx) => {
        const record = await look(tx, key);
        if (lease instanceof StoreLease && lease.store === store) {
          await lease.assertIn(tx);
        }
        await tx.put(key, next, record?.revision ?? null);
      });
    },
    delete: (name, over) =>
      inTransaction(async (tx) => {
        const key = keyOf(name);
        const record = await look(tx, key);
        if (record !== undefined) {
          if (over !== undefined && over !== record.value.version) return false;
          await tx.delete(key, record.revision);
          return true;
        }
        if (over === undefined) return true;
        if (!nothing.test(over)) return false;
        throw new Undone(over === (await versionOfNothing(tx, key)));
      }),
  };
}
