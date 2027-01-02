/**
 * A provider that asks to be left alone makes the run wait only where the step that is
 * to be done next is the one it rests for. After the last attempt of a step the run
 * fails or goes another way at once, however long the rest is. A caller that dies then
 * is made up for once its lease is over, as in the middle of any other work.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  advance,
  defineCeremony,
  established,
  fact,
  LEASE_MS,
  of,
  operator,
  retry,
  type Ceremony,
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import {
  storeJournal,
  storeVault,
  wakeRuns,
  WAKE_TASK,
} from "../../src/kernel/store/index.js";
import { deliverContinuations } from "../../src/server/commands.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { around, onPostgres, onSqlite, type Backend } from "./backends.js";
import { leasesEnd } from "./lease-driving.js";

/** What the provider asks for with the last attempt. */
const REST = 1000 * LEASE_MS;
const ATTEMPTS = 2;

/** A report is posted, or mailed where that is offered and posting is given up. */
const reporting = (mails: boolean): Ceremony => {
  const step = {
    description: "",
    establishes: ["report"],
    actor: "machine",
    idempotent: true,
  } as const;
  return defineCeremony({
    id: "reporting",
    title: "reporting",
    facts: {
      report: fact({
        description: "The report is sent.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      post: operator({
        ...step,
        attempts: ATTEMPTS,
        outcomes: { sent: established(""), later: retry("") },
      }),
      ...(mails
        ? {
            mail: operator({
              ...step,
              cost: 50,
              outcomes: { sent: established("") },
            }),
          }
        : {}),
    },
    goal: ["report"],
  } as never) as unknown as Ceremony;
};

let runs = 0;

function hostOn(backend: Backend, mails: boolean) {
  runs += 1;
  const runId = `run-${runs}`;
  const tenant = `tenant-${runs}`;
  const subjectId = "subject";
  const actor: ActorContext = {
    tenantId: tenant,
    subjectId,
    sessionId: "outbox",
    actorKind: "system",
    capabilities: ["executor"],
  };
  const ceremony = reporting(mails);
  let ahead = 0;
  const store = around(backend.stores[0], async (name, call) =>
    name === "now" ? Number(await call()) + ahead : call(),
  );
  const calls: string[] = [];
  let report: string | undefined;
  const call = (on: AsyncCeremonyStore): Promise<RunStatus> =>
    advance(ceremony, {
      runId,
      journal: storeJournal(on, { tenant, runId, subjectId }),
      vault: storeVault(on, { tenant, vault: runId }),
      now: () => Date.now() + ahead,
      adapters: {
        probes: {
          report: async () =>
            report === undefined
              ? { held: false }
              : { held: true, value: report },
        },
        operators: {
          post: async () => {
            calls.push("post");
            return calls.length < ATTEMPTS
              ? { outcome: "later" }
              : { outcome: "later", retryAfter: REST };
          },
          mail: async () => {
            calls.push("mail");
            report = "mailed";
            return { outcome: "sent", values: { report } };
          },
        },
      } as never,
    });
  return {
    calls,
    call: () => call(store),
    /** The caller is gone after so many transactions. Says whether it was. */
    dies: async (after: number): Promise<boolean> => {
      let left = after;
      const process: AsyncCeremonyStore = {
        transaction: async (work) => {
          if (left <= 0) throw new Error("the process is gone");
          const done = await store.transaction(work);
          left -= 1;
          return done;
        },
        close: async () => {},
      };
      await call(process).catch(() => undefined);
      return left <= 0;
    },
    record: async () =>
      (
        await store.transaction((tx) =>
          tx.get<{ entries: readonly JournalEntry[]; over?: true }>({
            tenant,
            kind: "kernel-journal",
            id: runId,
          }),
        )
      )?.value ?? { entries: [] },
    /** When each entry that wakes the run is due, from now. */
    due: async (): Promise<number[]> =>
      (
        await store.transaction((tx) =>
          tx.list<{ status: string; dueAt: number }>(tenant, "outbox"),
        )
      )
        .filter(({ value }) => value.status === "pending")
        .map(({ value }) => value.dueAt - Date.now() - ahead),
    wait: (ms: number) => void (ahead += ms),
    pass: () =>
      deliverContinuations(
        store,
        actor,
        new Map([[WAKE_TASK, wakeRuns(store, tenant, () => call(store))]]),
      ),
  };
}

const last = (entries: readonly JournalEntry[]) => entries.at(-1);

for (const open of [onSqlite, onPostgres]) {
  const on = open === onSqlite ? "SQLite" : "PostgreSQL";
  test(`a rest that nothing waits for, on ${on}`, async (t) => {
    const backend = await open(t);

    for (const mails of [false, true]) {
      const ends = mails ? "goes another way" : "fails";
      await t.test(
        `does not keep a run that ${ends} from being woken`,
        async () => {
          let rested = 0;
          for (let after = 1; ; after += 1) {
            assert.ok(after < 120, "a call makes fewer transactions");
            const h = hostOn(backend, mails);
            if (!(await h.dies(after))) break;
            const { entries, over } = await h.record();
            if (over || !entries.some(({ kind }) => kind === "begin")) continue;
            const at = last(entries);
            if (at?.kind === "end" && at.notBefore !== undefined) rested += 1;
            const why = `after ${after}: ${JSON.stringify(at)}`;
            const due = await h.due();
            assert.ok(
              due.some((ms) => ms <= LEASE_MS),
              `${why}: nothing wakes the run`,
            );
            await leasesEnd(backend);
            h.wait(LEASE_MS + 1000);
            await h.pass();
            assert.equal((await h.record()).over, true, why);
            assert.deepEqual(await h.due(), [], `${why}: something is left`);
            assert.equal(h.calls.includes("mail"), mails, why);
          }
          assert.ok(
            rested > 0,
            "nobody died just after the rest was journaled",
          );
        },
      );

      await t.test(`leaves nothing when the run ${ends}`, async () => {
        const h = hostOn(backend, mails);
        assert.equal((await h.call()).status, mails ? "success" : "failed");
        assert.deepEqual(await h.due(), []);
      });
    }
  });
}
