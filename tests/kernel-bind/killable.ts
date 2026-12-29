/** A store that a process can lose, for the tests of what a dead process leaves. */
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import {
  PersistenceConflict,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type RecordKey,
} from "../../src/server/persistence/index.js";

/**
 * Its leases run out by the clock of the host, and a dead process keeps the ones it
 * had until then. From its death on none of its transactions is made.
 */
export function killable(t: TestContext) {
  const backing = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => backing.close());
  const ends = new Map<string, number>();
  const nameOf = ({ tenant, kind, id }: RecordKey): string =>
    JSON.stringify([tenant, kind, id]);
  const isOver = (key: RecordKey): boolean =>
    (ends.get(nameOf(key)) ?? Infinity) <= Date.now();
  let left = Infinity;
  const alive = (): void => {
    if (left < 0) throw new Error("the process is gone");
  };
  const change = ({ kind }: RecordKey): void => {
    if (kind.startsWith("kernel-") || kind === "outbox") left -= 1;
    alive();
  };
  const store: AsyncCeremonyStore = {
    close: () => backing.close(),
    transaction: async (work) => {
      alive();
      return backing.transaction((tx) =>
        work({
          ...tx,
          now: async () => Date.now(),
          put: async (key, value, revision) => {
            // The vault asks for a version by a change it takes back.
            if (value !== null) change(key);
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            change(key);
            return tx.delete(key, revision);
          },
          claim: async (key, worker, ms) => {
            if (isOver(key)) await tx.cancel(key);
            const fence = await tx.claim(key, worker, ms);
            ends.set(nameOf(key), Date.now() + ms);
            return fence;
          },
          heartbeat: async (fence, ms) => {
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.heartbeat(fence, ms);
            ends.set(nameOf(fence), Date.now() + ms);
          },
          assertFence: async (fence) => {
            if (isOver(fence)) throw new PersistenceConflict();
            await tx.assertFence(fence);
          },
          cancel: async (key) => {
            await tx.cancel(key);
            ends.delete(nameOf(key));
          },
        }),
      );
    },
  };
  return {
    store,
    /** The process dies after this many changes of a run or of the outbox from now. */
    dieAfter: (changes: number) => {
      left = changes;
    },
    dead: () => left < 0,
    /** Another process has the store. */
    live: () => {
      left = Infinity;
    },
  };
}
