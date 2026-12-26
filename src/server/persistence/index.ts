import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Pool, type PoolConfig } from "pg";
import { z } from "zod";
import {
  keyedDigests,
  open,
  seal,
  validateKeys,
  type Keyring,
} from "./sealing.js";

export const recordKinds = [
  "run",
  "node",
  "collection",
  "recipe",
  "draft",
  "review",
  "command",
  "effect",
  "evidence",
  "artifact",
  "handoff",
  "demonstration",
  "event",
  "outbox",
  "continuation",
  "budget",
  "session",
  // A browser's saved storage state. Encrypted at rest like every other
  // record here, which is the point: the value is a bearer credential.
  "browser-state",
  "audit",
  "connector-registry-snapshot",
  // Connector interoperability state (STATE swarm). Additive: the encrypted
  // record table is generic, so new kinds need no SQL migration; every value
  // under these kinds carries `schemaVersion` for forward-compatible reads.
  "connector-source",
  "connector-definition",
  "connector-binding",
  "connector-connection",
  "connector-connection-index",
  "connector-evidence",
  "connector-handoff",
  "connector-effect",
  "connector-credential",
  "connector-artifact",
  "connector-budget",
  "connector-support",
  // Verified inbound events (EVENT swarm). The inbox holds one first-writer
  // record per (tenant, authority, delivery id) plus per-connection ordering
  // watermarks; subscriptions hold approved delivery destinations and their
  // route index. Both are additive and carry `schemaVersion`.
  "connector-event-inbox",
  "connector-event-subscription",
  // RFC 7591 dynamic client registrations the OAuth grants made, one per
  // (tenant, issuer, redirect URI, host origin). The value holds the client
  // secret and registration access token, so it is a secret like a
  // credential; additive and carries `schemaVersion`.
  "connector-oauth-registration",
  // The journal of one kernel run (src/kernel/store/journal.ts).
  "kernel-journal",
  // The values of a kernel vault, one record each (src/kernel/store/vault.ts).
  "kernel-vault",
] as const;
export type RecordKind = (typeof recordKinds)[number];
export type RecordKey = { tenant: string; kind: RecordKind; id: string };
export type StoredRecord<T> = { revision: number; value: T };
export type Fence = RecordKey & { generation: number; worker: string };
export type { Keyring };
const backupKey = z.string().regex(/^[a-zA-Z0-9_.:@/-]{1,200}$/);
const backupRecords = z
  .array(
    z.strictObject({
      tenant: backupKey,
      kind: z.enum(recordKinds),
      id: backupKey,
      revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      value: z
        .string()
        .max(2_000_000)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    }),
  )
  .max(10000);
const backupClaims = z
  .array(
    z.strictObject({
      tenant: backupKey,
      kind: z.enum(recordKinds),
      id: backupKey,
      generation: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1),
    }),
  )
  .max(10000);
const backupRetired = z
  .array(
    z.strictObject({
      tenant: backupKey,
      kind: z.enum(recordKinds),
      id: backupKey,
      revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }),
  )
  .max(50000);
/**
 * A claim generation is the store's lease base plus a count of the claims and
 * cancels of its key, which stays below `leaseSpan`: a claim that would reach
 * it is refused. The base is the store's lease epoch times `leaseSpan`. A
 * store that was never restored has epoch 0. A restored store has as epoch
 * the second of the database clock that its restore ran in, counted from
 * `leaseOrigin`, and the restore waits until that second is above the epoch
 * of the store its backup came from.
 *
 * So every generation a store hands out lies in its own epoch's span. A
 * restored store hands out no generation of the store its backup came from,
 * before or after the backup, and two restores that ran in different seconds
 * of the clock, of one backup or of two, hand out no generation in common.
 * Two restores in the same second can. The largest generation is
 * 2^53 - 1, so every generation is a safe integer.
 */
const leaseSpan = 2 ** 22;
const maxLeaseEpoch = 2 ** 31 - 1;
/** 2025-01-01T00:00:00Z, in seconds since 1970. */
const leaseOrigin = 1_735_689_600;
/** How long a restore waits for the clock to pass the source's epoch. */
const epochWaitMs = 3_000;
const backupGenerationBase = z
  .number()
  .int()
  .positive()
  .max(maxLeaseEpoch * leaseSpan)
  .refine((base) => base % leaseSpan === 0);
/**
 * Version 2 adds `retired`: the last revision of each key whose record was
 * deleted, so that a record created again after a restore starts above it.
 * A version 1 backup restores with no retired revisions.
 * Version 3 adds `generationBase`: the lease base of the store the backup
 * came from, when it is not 0. A version 1 or 2 backup has base 0.
 */
export const encryptedBackupSchema = z.discriminatedUnion("schemaVersion", [
  z.strictObject({
    schemaVersion: z.literal(1),
    records: backupRecords,
    claims: backupClaims,
  }),
  z.strictObject({
    schemaVersion: z.literal(2),
    records: backupRecords,
    claims: backupClaims,
    retired: backupRetired,
  }),
  z.strictObject({
    schemaVersion: z.literal(3),
    records: backupRecords,
    claims: backupClaims,
    retired: backupRetired,
    generationBase: backupGenerationBase,
  }),
]);
export type EncryptedBackup = z.infer<typeof encryptedBackupSchema>;
export class PersistenceConflict extends Error {
  constructor() {
    super("Persistence revision or fencing conflict");
  }
}
export interface AsyncTransaction {
  now(): Promise<number>;
  get<T>(key: RecordKey): Promise<StoredRecord<T> | undefined>;
  put(
    key: RecordKey,
    value: unknown,
    expectedRevision: number | null,
  ): Promise<number>;
  delete(key: RecordKey, expectedRevision: number): Promise<void>;
  list<T>(
    tenant: string,
    kind: RecordKind,
    limit?: number,
    afterId?: string,
  ): Promise<Array<StoredRecord<T> & { id: string }>>;
  /**
   * HMAC-SHA-256 of `data` under a key derived for `purpose` from each vault
   * key, the current key's first (sealing.ts). What a record keeps to know a
   * value again without holding it: write the first, recognise any.
   */
  keyedDigests(purpose: string, data: string): string[];
  claim(key: RecordKey, worker: string, durationMs: number): Promise<Fence>;
  heartbeat(fence: Fence, durationMs: number): Promise<void>;
  assertFence(fence: Fence): Promise<void>;
  cancel(key: RecordKey): Promise<void>;
}
export interface AsyncCeremonyStore {
  transaction<T>(work: (tx: AsyncTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
type Row = Record<string, unknown>;
type Query = (sql: string, parameters?: unknown[]) => Promise<Row[]>;
const migration = `CREATE TABLE IF NOT EXISTS ceremony_records (
 tenant TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
 revision BIGINT NOT NULL, value BYTEA NOT NULL, PRIMARY KEY(tenant,kind,id));
 CREATE TABLE IF NOT EXISTS ceremony_claims (
 tenant TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
 generation BIGINT NOT NULL, worker TEXT NOT NULL, expires BIGINT NOT NULL,
 PRIMARY KEY(tenant,kind,id));
 CREATE TABLE IF NOT EXISTS ceremony_retired (
 tenant TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
 revision BIGINT NOT NULL, PRIMARY KEY(tenant,kind,id));
 CREATE TABLE IF NOT EXISTS ceremony_lease_base (base BIGINT NOT NULL);
`;
/** The store's lease base: the one row restoreEncryptedBackup writes, or 0. */
const leaseBase = "(SELECT COALESCE(MAX(base),0) FROM ceremony_lease_base)";
/** The key's claim generation has used up the span of the store's epoch. */
export class LeaseGenerationsExhausted extends Error {
  constructor() {
    super("The lease generations of this key are used up on this store");
  }
}
function parameters(key: RecordKey): string[] {
  if (
    !recordKinds.includes(key.kind) ||
    ![key.tenant, key.id].every(
      (v) => typeof v === "string" && /^[a-zA-Z0-9_.:@/-]{1,200}$/.test(v),
    )
  )
    throw new Error("Invalid persistence key");
  return [key.tenant, key.kind, key.id];
}
function transaction(
  query: Query,
  postgres: boolean,
  keyring: Keyring,
): AsyncTransaction & { finish(): void } {
  let active = true;
  const q: Query = (sql, args) => {
    if (!active) throw new Error("Transaction is closed");
    return query(sql, args);
  };
  const lock = postgres ? " FOR UPDATE" : "";
  /** The database clock in milliseconds, read when the statement runs. */
  const clock = postgres
    ? "floor(extract(epoch from clock_timestamp()) * 1000)::bigint"
    : "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
  const now = async () => Number((await q(`SELECT ${clock} AS now`))[0]!.now);
  const fenceRow = async (key: RecordKey) =>
    (
      await q(
        `SELECT * FROM ceremony_claims WHERE tenant=$1 AND kind=$2 AND id=$3${lock}`,
        parameters(key),
      )
    )[0];
  const assertFence = async (fence: Fence) => {
    const row = await fenceRow(fence);
    if (
      !row ||
      Number(row.generation) !== fence.generation ||
      row.worker !== fence.worker ||
      Number(row.expires) <= (await now())
    )
      throw new PersistenceConflict();
  };
  /** The revision the key's record had when it was deleted, or 0. */
  const retired = async (key: RecordKey) =>
    Number(
      (
        await q(
          "SELECT revision FROM ceremony_retired WHERE tenant=$1 AND kind=$2 AND id=$3",
          parameters(key),
        )
      )[0]?.revision ?? 0,
    );
  /**
   * put(key, value, null). A key never takes a revision it had before: the
   * new record starts above `retired`. The INSERT waits for a transaction
   * that is deleting the key, and once it holds the new row nobody else can
   * delete the key, so `retired` read again after it is final; if a delete
   * committed in between, the record moves above it.
   */
  const create = async (key: RecordKey, value: unknown) => {
    let revision = (await retired(key)) + 1;
    if (
      !(
        await q(
          "INSERT INTO ceremony_records(tenant,kind,id,revision,value) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING revision",
          [
            ...parameters(key),
            revision,
            seal(parameters(key), revision, value, keyring),
          ],
        )
      ).length
    )
      throw new PersistenceConflict();
    const latest = await retired(key);
    if (latest >= revision) {
      const inserted = revision;
      revision = latest + 1;
      await q(
        "UPDATE ceremony_records SET revision=$4,value=$5 WHERE tenant=$1 AND kind=$2 AND id=$3 AND revision=$6",
        [
          ...parameters(key),
          revision,
          seal(parameters(key), revision, value, keyring),
          inserted,
        ],
      );
    }
    await q(
      "DELETE FROM ceremony_retired WHERE tenant=$1 AND kind=$2 AND id=$3",
      parameters(key),
    );
    return revision;
  };
  const duration = (ms: number) => {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 300_000)
      throw new Error("Invalid claim duration");
  };
  return {
    finish() {
      active = false;
    },
    now,
    keyedDigests: (purpose, data) => keyedDigests(keyring, purpose, data),
    async get<T>(key: RecordKey) {
      const row = (
        await q(
          `SELECT revision,value FROM ceremony_records WHERE tenant=$1 AND kind=$2 AND id=$3${lock}`,
          parameters(key),
        )
      )[0];
      return row
        ? {
            revision: Number(row.revision),
            value: open<T>(
              parameters(key),
              Number(row.revision),
              row.value,
              keyring,
            ),
          }
        : undefined;
    },
    async put(key, value, expectedRevision) {
      if (
        expectedRevision !== null &&
        (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      )
        throw new Error("Invalid expected revision");
      if (expectedRevision === null) return create(key, value);
      const revision = expectedRevision + 1;
      const bytes = seal(parameters(key), revision, value, keyring);
      const rows = await q(
        "UPDATE ceremony_records SET revision=$4,value=$5 WHERE tenant=$1 AND kind=$2 AND id=$3 AND revision=$6 RETURNING revision",
        [...parameters(key), revision, bytes, expectedRevision],
      );
      if (!rows.length) throw new PersistenceConflict();
      return revision;
    },
    async delete(key, expectedRevision) {
      if (
        !(
          await q(
            "DELETE FROM ceremony_records WHERE tenant=$1 AND kind=$2 AND id=$3 AND revision=$4 RETURNING id",
            [...parameters(key), expectedRevision],
          )
        ).length
      )
        throw new PersistenceConflict();
      // The key keeps its last revision while it has no record, so that the
      // record created next starts above it.
      await q(
        "INSERT INTO ceremony_retired(tenant,kind,id,revision) VALUES($1,$2,$3,$4) ON CONFLICT(tenant,kind,id) DO UPDATE SET revision=CASE WHEN excluded.revision > ceremony_retired.revision THEN excluded.revision ELSE ceremony_retired.revision END",
        [...parameters(key), expectedRevision],
      );
    },
    async list<T>(tenant: string, kind: RecordKind, limit = 100, afterId = "") {
      parameters({ tenant, kind, id: "validation" });
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
        throw new Error("Invalid record limit");
      if (afterId) parameters({ tenant, kind, id: afterId });
      return (
        await q(
          `SELECT id,revision,value FROM ceremony_records WHERE tenant=$1 AND kind=$2 AND id>$3 ORDER BY id LIMIT $4${lock}`,
          [tenant, kind, afterId, limit],
        )
      ).map((row) => ({
        id: String(row.id),
        revision: Number(row.revision),
        value: open<T>(
          parameters({ tenant, kind, id: String(row.id) }),
          Number(row.revision),
          row.value,
          keyring,
        ),
      }));
    },
    async claim(key, worker, durationMs) {
      duration(durationMs);
      if (!/^[a-zA-Z0-9_-]{1,200}$/.test(worker))
        throw new Error("Invalid worker identity");
      const time = await now();
      // The upsert can run long after `time` was read: the update of an
      // existing row waits while another transaction holds it, and the
      // insert of a new row waits while another transaction holds an
      // uncommitted insert of it. `time` only decides whether the lease on
      // the row has run out. On PostgreSQL an insert that waited and then
      // goes ahead writes the expiry it computed before the wait, so once
      // the upsert holds the row the lease is set again from the clock, and
      // claim never returns a lease that has already run out.
      // The generation stays below the end of the epoch's span ($7).
      const rows = await q(
        `INSERT INTO ceremony_claims(tenant,kind,id,generation,worker,expires) VALUES($1,$2,$3,${leaseBase}+1,$4,${clock}+$5) ON CONFLICT(tenant,kind,id) DO UPDATE SET generation=ceremony_claims.generation+1,worker=excluded.worker,expires=${clock}+$5 WHERE ceremony_claims.expires<=$6 AND ceremony_claims.generation+1<${leaseBase}+$7 RETURNING generation`,
        [...parameters(key), worker, durationMs, time, leaseSpan],
      );
      if (!rows.length) {
        const row = (
          await q(
            `SELECT generation, ${leaseBase} AS base FROM ceremony_claims WHERE tenant=$1 AND kind=$2 AND id=$3`,
            parameters(key),
          )
        )[0];
        if (row && Number(row.generation) + 1 >= Number(row.base) + leaseSpan)
          throw new LeaseGenerationsExhausted();
        throw new PersistenceConflict();
      }
      const generation = Number(rows[0]!.generation);
      // This transaction holds the row it wrote until it ends.
      if (
        !(
          await q(
            `UPDATE ceremony_claims SET expires=${clock}+$4 WHERE tenant=$1 AND kind=$2 AND id=$3 AND generation=$5 AND worker=$6 RETURNING generation`,
            [...parameters(key), durationMs, generation, worker],
          )
        ).length
      )
        throw new PersistenceConflict();
      return { ...key, generation, worker };
    },
    async heartbeat(fence, durationMs) {
      duration(durationMs);
      await assertFence(fence);
      // The UPDATE names the fence's lease, so it extends no other lease
      // even where nothing holds the row between assertFence and here.
      const rows = await q(
        "UPDATE ceremony_claims SET expires=$4 WHERE tenant=$1 AND kind=$2 AND id=$3 AND generation=$5 AND worker=$6 RETURNING generation",
        [
          ...parameters(fence),
          (await now()) + durationMs,
          fence.generation,
          fence.worker,
        ],
      );
      if (!rows.length) throw new PersistenceConflict();
    },
    assertFence,
    async cancel(key) {
      // At the end of the epoch's span the generation stays: expires 0 is
      // enough for assertFence to refuse every fence, and no claim follows.
      await q(
        `INSERT INTO ceremony_claims(tenant,kind,id,generation,worker,expires) VALUES($1,$2,$3,${leaseBase}+1,'cancelled',0) ON CONFLICT(tenant,kind,id) DO UPDATE SET generation=CASE WHEN ceremony_claims.generation+1<${leaseBase}+$4 THEN ceremony_claims.generation+1 ELSE ceremony_claims.generation END,worker='cancelled',expires=0`,
        [...parameters(key), leaseSpan],
      );
    },
  };
}

/** Local transactional adapter. Async callbacks are awaited before COMMIT. Never perform network work inside them. */
export class SQLiteCeremonyStore implements AsyncCeremonyStore {
  private readonly db: DatabaseSync;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    path: string,
    private readonly keyring: Keyring,
  ) {
    validateKeys(keyring);
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(
      "PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL;" +
        migration.replaceAll("BYTEA", "BLOB"),
    );
  }
  transaction<T>(work: (tx: AsyncTransaction) => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          this.db.exec("BEGIN IMMEDIATE");
          break;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes("locked") ||
            Date.now() >= deadline
          )
            throw error;
          await delay(5);
        }
      }
      const tx = transaction(
        async (sql, args = []) => {
          const statement = this.db.prepare(sql.replace(/\$\d+/g, "?"));
          // SQLite positional placeholders follow appearance; current statements use ordered $N except UPDATE.
          const order = [...sql.matchAll(/\$(\d+)/g)].map(
            (match) => args[Number(match[1]) - 1],
          );
          return statement.all(
            ...(order as Array<string | number | Uint8Array | null>),
          ) as Row[];
        },
        false,
        this.keyring,
      );
      try {
        const value = await work(tx);
        this.db.exec("COMMIT");
        return value;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      } finally {
        tx.finish();
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }
  async close() {
    await this.tail;
    this.db.close();
  }
}

export class PostgresCeremonyStore implements AsyncCeremonyStore {
  private readonly pool: Pool;
  private idleFailure = false;
  constructor(
    config: PoolConfig,
    private readonly keyring: Keyring,
  ) {
    validateKeys(keyring);
    this.pool = new Pool(config);
    // pg's idle-client error event otherwise becomes an uncaught exception carrying connection configuration.
    this.pool.on("error", () => {
      this.idleFailure = true;
    });
    // The pool's event covers a client sitting idle. A backend torn down while
    // its client is being connected or checked out — pg_terminate_backend, a
    // failover, an idle-session timeout — emits on the client instead, outside
    // that path, and a Client with no error listener makes Node raise an
    // unhandled 'error' event and take the process down. Every client gets a
    // listener for its whole life, so the failure is recorded rather than
    // thrown, and the next successful transaction clears it as before.
    this.pool.on("connect", (client) => {
      client.on("error", () => {
        this.idleFailure = true;
      });
    });
  }
  health(): "ready" | "degraded" {
    return this.idleFailure ? "degraded" : "ready";
  }
  async migrate(): Promise<void> {
    try {
      await this.pool.query(migration);
    } catch {
      throw new Error("Persistence migration unavailable");
    }
  }
  /** Offline maintenance only: locks both tables and refuses outstanding live leases. Never exports plaintext. */
  async encryptedBackup(): Promise<EncryptedBackup> {
    return this.maintenance(async (client) => {
      const active = await client.query(
        "SELECT 1 FROM ceremony_claims WHERE expires > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint LIMIT 1",
      );
      if (active.rowCount) throw new Error();
      const size = await client.query(
        "SELECT COUNT(*)::int AS count, COALESCE(SUM(octet_length(value)),0)::bigint AS bytes FROM ceremony_records",
      );
      if (size.rows[0].count > 10000 || Number(size.rows[0].bytes) > 16_000_000)
        throw new Error();
      const records = (
        await client.query(
          "SELECT tenant,kind,id,revision,value FROM ceremony_records ORDER BY tenant,kind,id LIMIT 10001",
        )
      ).rows.map((r) => ({
        tenant: r.tenant,
        kind: r.kind,
        id: r.id,
        revision: Number(r.revision),
        value: r.value.toString("base64"),
      }));
      const claims = (
        await client.query(
          "SELECT tenant,kind,id,generation FROM ceremony_claims ORDER BY tenant,kind,id LIMIT 10001",
        )
      ).rows.map((r) => ({
        tenant: r.tenant,
        kind: r.kind,
        id: r.id,
        generation: Number(r.generation),
      }));
      // More than 50,000 retired revisions: the schema refuses the backup.
      const retired = (
        await client.query(
          "SELECT tenant,kind,id,revision FROM ceremony_retired ORDER BY tenant,kind,id LIMIT 50001",
        )
      ).rows.map((r) => ({
        tenant: r.tenant,
        kind: r.kind,
        id: r.id,
        revision: Number(r.revision),
      }));
      const generationBase = Number(
        (
          await client.query(
            "SELECT COALESCE(MAX(base),0) AS base FROM ceremony_lease_base",
          )
        ).rows[0].base,
      );
      // A store that was never restored has base 0, which version 2 holds.
      const backup = generationBase
        ? {
            schemaVersion: 3 as const,
            records,
            claims,
            retired,
            generationBase,
          }
        : { schemaVersion: 2 as const, records, claims, retired };
      // restoreEncryptedBackup refuses a backup longer than this, so the
      // backup is refused here rather than written and found unusable.
      if (JSON.stringify(backup).length > 24_000_000) throw new Error();
      return encryptedBackupSchema.parse(backup);
    });
  }
  /** Fresh, offline database only. Authenticate every envelope before importing; invalidate every historical worker generation. */
  async restoreEncryptedBackup(input: unknown): Promise<void> {
    let backup: EncryptedBackup;
    try {
      if (JSON.stringify(input).length > 24_000_000) throw new Error();
      backup = encryptedBackupSchema.parse(input);
      for (const r of backup.records)
        open(
          parameters(r),
          r.revision,
          Buffer.from(r.value, "base64"),
          this.keyring,
        );
    } catch {
      throw new Error(
        "Encrypted backup is invalid or unavailable with configured keys",
      );
    }
    const sourceEpoch =
      backup.schemaVersion === 3 ? backup.generationBase / leaseSpan : 0;
    await this.maintenance(async (client) => {
      // The epoch is the second of the database clock the restore runs in,
      // once that second is above the source's epoch (see leaseSpan).
      const clockEpoch = async () =>
        Number(
          (
            await client.query(
              "SELECT floor(extract(epoch from clock_timestamp()))::bigint - $1::bigint AS epoch",
              [leaseOrigin],
            )
          ).rows[0].epoch,
        );
      let epoch = await clockEpoch();
      for (
        const until = Date.now() + epochWaitMs;
        epoch <= sourceEpoch && Date.now() < until;
        epoch = await clockEpoch()
      )
        await delay(50);
      if (epoch <= sourceEpoch || epoch > maxLeaseEpoch) throw new Error();
      const generationBase = epoch * leaseSpan;
      const existing = await client.query(
        "SELECT 1 FROM ceremony_records UNION ALL SELECT 1 FROM ceremony_claims UNION ALL SELECT 1 FROM ceremony_retired UNION ALL SELECT 1 FROM ceremony_lease_base LIMIT 1",
      );
      if (existing.rowCount) throw new Error();
      await client.query("INSERT INTO ceremony_lease_base(base) VALUES($1)", [
        generationBase,
      ]);
      for (const r of backup.records)
        await client.query(
          "INSERT INTO ceremony_records(tenant,kind,id,revision,value) VALUES($1,$2,$3,$4,$5)",
          [r.tenant, r.kind, r.id, r.revision, Buffer.from(r.value, "base64")],
        );
      for (const c of backup.claims)
        await client.query(
          "INSERT INTO ceremony_claims(tenant,kind,id,generation,worker,expires) VALUES($1,$2,$3,$4,'restored',0)",
          [c.tenant, c.kind, c.id, generationBase + 1],
        );
      if (backup.schemaVersion !== 1)
        for (const r of backup.retired)
          // A key has a record or a retired revision, never both.
          if (
            !(
              await client.query(
                "INSERT INTO ceremony_retired(tenant,kind,id,revision) SELECT $1::text,$2::text,$3::text,$4::bigint WHERE NOT EXISTS (SELECT 1 FROM ceremony_records WHERE tenant=$1 AND kind=$2 AND id=$3) RETURNING id",
                [r.tenant, r.kind, r.id, r.revision],
              )
            ).rowCount
          )
            throw new Error();
    });
  }
  private async maintenance<T>(
    work: (client: import("pg").PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect().catch(() => {
      throw new Error("Persistence maintenance unavailable");
    });
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query(
        "LOCK TABLE ceremony_records, ceremony_claims, ceremony_retired, ceremony_lease_base IN ACCESS EXCLUSIVE MODE",
      );
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch {
      await client.query("ROLLBACK").catch(() => {});
      throw new Error(
        "Persistence maintenance refused; require valid keys, quiescent source or empty destination",
      );
    } finally {
      client.release();
    }
  }
  async transaction<T>(work: (tx: AsyncTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect().catch(() => {
      throw new Error("Persistence connection unavailable");
    });
    const query: Query = async (sql, args) => {
      try {
        return (await client.query(sql, args)).rows as Row[];
      } catch {
        throw new Error("Persistence operation unavailable");
      }
    };
    const tx = transaction(query, true, this.keyring);
    try {
      // A create re-reads the key's retired revision after waiting on a delete;
      // that read must see the committed delete, whatever the database default.
      await query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const value = await work(tx);
      await query("COMMIT");
      this.idleFailure = false;
      return value;
    } catch (error) {
      await query("ROLLBACK");
      throw error;
    } finally {
      tx.finish();
      client.release();
    }
  }
  async close() {
    await this.pool.end();
  }
}

/** Re-encrypt a bounded batch under the current key. Retain old keys until all records/backups have migrated. */
export async function rotateRecords(
  store: AsyncCeremonyStore,
  tenant: string,
  kind: RecordKind,
  limit = 1000,
  afterId = "",
): Promise<number> {
  return store.transaction(async (tx) => {
    const records = await tx.list(tenant, kind, limit, afterId);
    for (const record of records)
      await tx.put(
        { tenant, kind, id: record.id },
        record.value,
        record.revision,
      );
    return records.length;
  });
}
