/**
 * A caller others come between, once its run has begun a certain step, and what a
 * place has of tokens then.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { JournalEntry } from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";

/** What others do right before a transaction of the caller. */
type Between = () => Promise<void>;

/**
 * The same store, for a caller others come between. Its transactions are counted from
 * the moment its run has begun the step `operator`.
 */
export function betweenIn(store: AsyncCeremonyStore, operator: string) {
  const current = new AsyncLocalStorage<{
    since?: number;
    before(since: number): Promise<void>;
  }>();
  return {
    store: {
      close: async () => undefined,
      transaction: async (work) => {
        const caller = current.getStore();
        if (caller?.since !== undefined) {
          const since = (caller.since += 1);
          await current.exit(() => caller.before(since));
        }
        let begins = false;
        const answer = await store.transaction((tx) => {
          begins = false;
          return work({
            ...tx,
            now: async () => Date.now(),
            put: async (key, value, revision) => {
              const { entries } = (value ?? {}) as {
                readonly entries?: readonly JournalEntry[];
              };
              const last = entries?.at(-1);
              begins ||=
                key.kind === "kernel-journal" &&
                last?.kind === "begin" &&
                "operator" in last.work &&
                last.work.operator === operator;
              return tx.put(key, value, revision);
            },
          });
        });
        if (caller !== undefined && begins) caller.since ??= 0;
        return answer;
      },
    } satisfies AsyncCeremonyStore,
    /** Makes a request, with `then[n]` right before the nth transaction. */
    during: <T>(
      request: () => Promise<T>,
      then: Readonly<Record<number, Between>>,
    ): Promise<T> =>
      current.run({ before: async (since) => then[since]?.() }, request),
  };
}

export const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

/** The token that a value in a vault is, if it is one that is in its place. */
export const tokenIn = (kept: unknown): string | undefined => {
  const value = isObject(kept) && "value" in kept ? kept.value : undefined;
  if (typeof value === "string") return value;
  return isObject(value) && "expiresAt" in value && "token" in value
    ? String(value.token)
    : undefined;
};
