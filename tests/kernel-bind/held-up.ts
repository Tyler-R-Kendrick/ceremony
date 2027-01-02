/**
 * Callers that are held up, or die, right before one of their store transactions, on
 * each of the stores a host may have.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { after, type TestContext } from "node:test";
import { Client } from "pg";
import {
  PostgresCeremonyStore,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
} from "../../src/server/persistence/index.js";
import { postgresFixture } from "../fixtures/postgres.js";

const ring = () => ({ current: "test", keys: { test: randomBytes(32) } });

let server: ReturnType<typeof postgresFixture> | undefined;
let databases = 0;
after(async () => (await server)?.close());

/** Opens a store with nothing in it, which is closed after the test. */
type Opens = (t: TestContext) => Promise<AsyncCeremonyStore>;

export const stores: readonly (readonly [string, Opens])[] = [
  [
    "SQLite",
    async (t) => {
      const store = new SQLiteCeremonyStore(":memory:", ring());
      t.after(() => store.close());
      return store;
    },
  ],
  [
    "PostgreSQL",
    async (t) => {
      const { config } = await (server ??= postgresFixture());
      const database = `held_up_${(databases += 1)}`;
      const client = new Client(config);
      await client.connect();
      try {
        await client.query(`CREATE DATABASE ${database}`);
      } finally {
        await client.end();
      }
      const store = new PostgresCeremonyStore({ ...config, database }, ring());
      t.after(() => store.close());
      await store.migrate();
      return store;
    },
  ],
];

/** A caller that has come to where it stops, or to its end without. */
export interface Late<T> {
  readonly stopped: boolean;
  /** Has it go on. Its answer. */
  goesOn(): Promise<T>;
  /** Nothing it does from here on comes to the store. */
  dies(): Promise<void>;
}

interface Watched {
  before(): Promise<void>;
  stored(value: unknown): void;
}

/**
 * The same store, by the clock that `later` of a host moves, for callers that stop.
 * `isMark` says of a value in a vault whether it is what a caller writes down before
 * it asks the provider.
 */
export function heldUpIn(
  store: AsyncCeremonyStore,
  isMark: (value: unknown) => boolean,
) {
  const current = new AsyncLocalStorage<Watched>();
  const watched: AsyncCeremonyStore = {
    close: async () => undefined,
    transaction: async (work) => {
      const caller = current.getStore();
      await caller?.before();
      let puts: unknown[] = [];
      const answer = await store.transaction((tx) => {
        puts = [];
        return work({
          ...tx,
          now: async () => Date.now(),
          put: async (key, value, revision) => {
            const done = await tx.put(key, value, revision);
            if (key.kind === "kernel-vault") {
              puts.push((value as { readonly value?: unknown } | null)?.value);
            }
            return done;
          },
        });
      });
      for (const value of puts) caller?.stored(value);
      return answer;
    },
  };
  return {
    store: watched,
    /**
     * Makes a request, which stops once, outside of any transaction. `stopsAt` is
     * asked before each one from the mark on, with how many that makes. With `from`
     * "start" it is asked before each one there is.
     */
    async begin<T>(
      request: () => Promise<T>,
      stopsAt: (since: number) => boolean,
      from: "mark" | "start" = "mark",
    ): Promise<Late<T>> {
      const arrived = Promise.withResolvers<boolean>();
      const released = Promise.withResolvers<void>();
      let since = from === "start" ? 0 : undefined;
      let stopped = false;
      let dead = false;
      const answer = current.run(
        {
          before: async () => {
            if (since !== undefined && !stopped && stopsAt((since += 1))) {
              stopped = true;
              arrived.resolve(true);
              await released.promise;
            }
            if (dead) throw new Error("the caller is dead");
          },
          stored: (value) => {
            if (isMark(value)) since ??= 0;
          },
        },
        request,
      );
      const ended = answer.then(
        () => undefined,
        () => undefined,
      );
      void ended.then(() => arrived.resolve(false));
      return {
        stopped: await arrived.promise,
        goesOn: () => {
          released.resolve();
          return answer;
        },
        dies: () => {
          dead = true;
          released.resolve();
          return ended;
        },
      };
    },
  };
}

/**
 * Runs `once` for a caller that stops before the first transaction after its mark,
 * then before the second, and so on, until `once` says that it did not stop.
 */
export async function atEachStop(
  t: TestContext,
  once: (t: TestContext, number: number) => Promise<boolean>,
): Promise<void> {
  let stops = true;
  for (let number = 1; stops; number += 1) {
    await t.test(`at stop ${number}`, async (inner) => {
      stops = number < 40;
      stops = await once(inner, number);
      // A test that never holds anybody up shows nothing.
      if (number === 1 && !stops) throw new Error("the caller never stopped");
    });
  }
}
