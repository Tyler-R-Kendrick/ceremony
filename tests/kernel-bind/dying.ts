/** Callers that die right after they have staged how a step ended. */
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  AsyncCeremonyStore,
  AsyncTransaction,
} from "../../src/server/persistence/index.js";
import { TENANT } from "./host.js";

const valueIn = (kept: unknown): unknown =>
  (kept as { readonly value?: unknown } | null)?.value;

/** What a caller keeps in the vault until the journal says how a step ended. */
const isStage = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "outcome" in value &&
  "values" in value;

/** The outcomes that are staged in the vaults of the tenant. */
export const stagedIn = (store: AsyncCeremonyStore): Promise<string[]> =>
  store.transaction(async (tx: AsyncTransaction) =>
    (await tx.list(TENANT, "kernel-vault", 1000))
      .map(({ value }) => valueIn(value))
      .filter(isStage)
      .map((stage) => (stage as { readonly outcome: string }).outcome),
  );

/**
 * The same store, for callers that may die. Nothing that a dead one does comes to the
 * store.
 */
export function dyingIn(store: AsyncCeremonyStore) {
  const callers = new AsyncLocalStorage<{ armed: boolean; dead: boolean }>();
  return {
    store: {
      close: async () => undefined,
      transaction: async (work) => {
        const caller = callers.getStore();
        if (caller?.dead) throw new Error("the caller is dead");
        let staged = false;
        const answer = await store.transaction((tx) => {
          staged = false;
          return work({
            ...tx,
            put: async (key, value, revision) => {
              const done = await tx.put(key, value, revision);
              staged ||= key.kind === "kernel-vault" && isStage(valueIn(value));
              return done;
            },
          });
        });
        if (caller?.armed && staged) caller.dead = true;
        return answer;
      },
    } satisfies AsyncCeremonyStore,
    /** Has `request` made by a caller that dies at its next stage once it is told to. */
    caller() {
      const life = { armed: false, dead: false };
      return {
        makes: <T>(request: () => Promise<T>): Promise<T> =>
          callers.run(life, request),
        diesOnceItStages: () => {
          life.armed = true;
        },
      };
    },
  };
}
