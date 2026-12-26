/** The databases the kernel's records are kept in here, and what is in them. */
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Client } from "pg";
import {
  PostgresCeremonyStore,
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type Keyring,
} from "../../src/server/persistence/index.js";
import { postgresFixture } from "../fixtures/postgres.js";
import type { Place } from "./lease-run.js";

export const ring: Keyring = {
  current: "first",
  keys: { first: randomBytes(32) },
};

export interface Backend {
  readonly name: string;
  /** Two stores on one database, as two processes have. */
  readonly stores: readonly [AsyncCeremonyStore, AsyncCeremonyStore];
  /** One more, closed by who opened it. */
  readonly another: (keys?: Keyring) => AsyncCeremonyStore;
  /** Every file the database is in, as it is on the disk now. */
  readonly files: () => Promise<Buffer[]>;
  /** Every row of every table, as text, bytes in hexadecimal digits. */
  readonly rows: () => Promise<Buffer>;
  /** A statement made on the database behind the stores' back. */
  readonly run: (sql: string) => Promise<void>;
  /** Where another process opens a store on this database. */
  readonly place: Place;
  /** When each lease in the store ends, by the database's clock. */
  readonly leases: () => Promise<number[]>;
}

/** Every file under `directory`. One that goes meanwhile is left out. */
async function filesIn(directory: string): Promise<Buffer[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const found: Buffer[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      found.push(await readFile(join(entry.parentPath, entry.name)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return found;
}

export async function onSqlite(t: TestContext): Promise<Backend> {
  const directory = await mkdtemp(join(tmpdir(), "ceremony-kernel-store-"));
  const path = join(directory, "store.sqlite");
  const another = (keys = ring) => new SQLiteCeremonyStore(path, keys);
  const stores = [another(), another()] as const;
  t.after(async () => {
    await Promise.all(stores.map((store) => store.close()));
    await rm(directory, { recursive: true, force: true });
  });
  const on = <T>(work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(path);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  return {
    name: "SQLite",
    stores,
    another,
    files: () => filesIn(directory),
    rows: async () =>
      on((db) => {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all();
        const rows = tables.flatMap(({ name }) =>
          db.prepare(`SELECT * FROM "${String(name)}"`).all(),
        );
        return Buffer.from(
          JSON.stringify(rows, (_, value: unknown) =>
            value instanceof Uint8Array
              ? Buffer.from(value).toString("hex")
              : value,
          ),
        );
      }),
    run: async (sql) => on((db) => db.exec(sql)),
    place: { sqlite: path },
    leases: async () =>
      on((db) =>
        db
          .prepare("SELECT expires FROM ceremony_claims")
          .all()
          .map(({ expires }) => Number(expires)),
      ),
  };
}

export async function onPostgres(t: TestContext): Promise<Backend> {
  const fixture = await postgresFixture();
  const another = (keys = ring) =>
    new PostgresCeremonyStore(fixture.config, keys);
  const stores = [another(), another()] as const;
  const client = new Client(fixture.config);
  t.after(async () => {
    await Promise.all([...stores.map((store) => store.close()), client.end()]);
    await fixture.close();
  });
  await client.connect();
  await stores[0].migrate();
  const { rows } = await client.query("SHOW data_directory");
  const directory = String(rows[0].data_directory);
  return {
    name: "PostgreSQL",
    stores,
    another,
    files: async () => {
      // What is only in the server's memory goes to its files first.
      await client.query("CHECKPOINT");
      return filesIn(directory);
    },
    rows: async () => {
      const tables = await client.query(
        "SELECT tablename FROM pg_tables WHERE schemaname='public'",
      );
      const all: string[] = [];
      for (const { tablename } of tables.rows) {
        const found = await client.query(
          `SELECT row_to_json(t)::text AS row FROM "${String(tablename)}" t`,
        );
        all.push(...found.rows.map(({ row }) => String(row)));
      }
      return Buffer.from(all.join("\n"));
    },
    run: async (sql) => {
      await client.query(sql);
    },
    place: { postgres: fixture.config },
    leases: async () =>
      (await client.query("SELECT expires FROM ceremony_claims")).rows.map(
        ({ expires }) => Number(expires),
      ),
  };
}

/** The store, with `method` in the place of every call made of a transaction. */
export function around(
  store: AsyncCeremonyStore,
  method: (
    name: string,
    call: () => Promise<unknown>,
    args: readonly unknown[],
  ) => Promise<unknown>,
): AsyncCeremonyStore {
  return {
    transaction: (work) =>
      store.transaction((tx) =>
        work(
          new Proxy(tx, {
            get(target, name: keyof AsyncTransaction & string) {
              const real = target[name] as (...given: unknown[]) => unknown;
              // The one call that asks nothing of the database, nor waits.
              if (name === "keyedDigests") return real.bind(target);
              return (...args: unknown[]) =>
                method(name, async () => real.apply(target, args), args);
            },
          }),
        ),
      ),
    close: () => store.close(),
  };
}
