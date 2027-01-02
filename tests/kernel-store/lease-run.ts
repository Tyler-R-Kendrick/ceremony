/**
 * One run that several processes drive, for the tests of its lease. The process
 * of `lease-worker.ts` and the tests share what is here.
 */
import type { PoolConfig } from "pg";
import {
  advance,
  defineCeremony,
  established,
  fact,
  of,
  operator,
  type Ceremony,
  type JournalEntry,
  type RunStatus,
  type Vault,
} from "../../src/kernel/index.js";
import { storeJournal, storeVault } from "../../src/kernel/store/index.js";
import {
  PostgresCeremonyStore,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type Keyring,
  type RecordKey,
} from "../../src/server/persistence/index.js";

/** A database, said so that another process can be told. */
export type Place =
  { readonly sqlite: string } | { readonly postgres: PoolConfig };

export function openAt(place: Place, ring: Keyring): AsyncCeremonyStore {
  return "sqlite" in place
    ? new SQLiteCeremonyStore(place.sqlite, ring)
    : new PostgresCeremonyStore(place.postgres, ring);
}

/** Placing an order twice is two orders. A probe can tell whether there is one. */
const orders = defineCeremony({
  id: "leased-orders",
  title: "orders",
  facts: {
    order: fact({
      description: "An order is placed.",
      value: of<string>(),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    place: operator({
      description: "Place the order.",
      establishes: ["order"],
      actor: "machine",
      idempotent: false,
      attempts: 3,
      outcomes: { placed: established("Placed.") },
    }),
  },
  goal: ["order"],
}) as unknown as Ceremony;

/** Where orders are placed. */
export interface Shop {
  place(): Promise<string>;
  /** The order that stands, if there is one. */
  find(): Promise<string | undefined>;
}

export const tenant = "tenant";

export const journalOf = (store: AsyncCeremonyStore, runId: string) =>
  storeJournal(store, { tenant, runId });
export const vaultOf = (store: AsyncCeremonyStore, runId: string) =>
  storeVault(store, { tenant, vault: runId });

/** One call of `advance`, given nothing but a store, a shop and its own clock. */
export const call = (
  store: AsyncCeremonyStore,
  runId: string,
  shop: Shop,
  now?: () => number,
): Promise<RunStatus> =>
  callWith(store, runId, vaultOf(store, runId), shop, now);

/** `call`, with the values somewhere else. */
export function callWith(
  store: AsyncCeremonyStore,
  runId: string,
  vault: Vault,
  shop: Shop,
  now?: () => number,
): Promise<RunStatus> {
  return advance(orders, {
    runId,
    journal: journalOf(store, runId),
    vault,
    ...(now ? { now } : {}),
    adapters: {
      probes: {
        order: async () => {
          const value = await shop.find();
          return value === undefined ? { held: false } : { held: true, value };
        },
      },
      operators: {
        place: async () => ({
          outcome: "placed",
          values: { order: await shop.place() },
        }),
      },
    } as never,
  });
}

/** The entry of the journal that `put` adds, when it is one of a journal. */
export function entryIn(
  name: string,
  args: readonly unknown[],
): JournalEntry | undefined {
  if (name !== "put") return undefined;
  const [key, value] = args as [RecordKey, { entries?: JournalEntry[] }];
  return key.kind === "kernel-journal" ? value.entries?.at(-1) : undefined;
}

/** The entry that says the order is about to be placed, or that it has been. */
export const isStep = (
  entry: JournalEntry | undefined,
  kind: "begin" | "end",
): boolean =>
  entry?.kind === kind &&
  (entry.kind === "begin" ? entry.work : entry.result).kind === "act";

/** The call of a transaction that puts such an entry in the journal. */
export const putsStep =
  (kind: "begin" | "end") =>
  (name: string, args: readonly unknown[]): boolean =>
    isStep(entryIn(name, args), kind);

/**
 * The store, with `committed` waited for after each transaction that made a call
 * for which `which` holds and was committed, before the caller hears of it.
 */
export function haltedAfter(
  store: AsyncCeremonyStore,
  which: (name: string, args: readonly unknown[]) => boolean,
  committed: () => Promise<void>,
): AsyncCeremonyStore {
  return {
    transaction: async (work) => {
      let met = false;
      const answer = await store.transaction((tx) =>
        work(
          new Proxy(tx, {
            get(target, name: keyof typeof tx) {
              const real = (target[name] as (...a: unknown[]) => unknown).bind(
                target,
              );
              return (...args: unknown[]) => {
                met ||= which(name, args);
                return real(...args);
              };
            },
          }),
        ),
      );
      if (met) await committed();
      return answer;
    },
    close: () => store.close(),
  };
}
