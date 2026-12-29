/**
 * What a person answered is taken up though the caller that took it died. From the
 * moment the answer is in the vault on, the outbox has an entry that wakes the run once
 * the lease of that caller is over. The journal does not say yet that there is an
 * answer: by that alone the run still waits for the person.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  defineCeremony,
  established,
  fact,
  LEASE_MS,
  of,
  operator,
  unsure,
  type HumanAnswer,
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

/** What the person enters. It is made up. */
const ENTERED = "entered-by-the-person";

/** A person enters a name, and the shop makes a badge of it. */
const ceremonyOf = (closes: boolean) =>
  defineCeremony({
    id: "badge",
    title: "badge",
    facts: {
      name: fact({
        description: "A name is held.",
        value: of<string>(z.string()),
      }),
      badge: fact({
        description: "A badge is held.",
        value: of<string>(),
        observable: true,
      }),
    },
    operators: {
      enter: operator({
        description: "Ask the person for a name.",
        establishes: ["name"],
        actor: "human",
        idempotent: true,
        attempts: 3,
        outcomes: {
          entered: established("Entered."),
          expired: unsure("Nobody entered it in time."),
        },
        interface: {
          title: "Enter a name",
          body: "",
          actions: [
            {
              id: "enter",
              label: "Enter",
              outcome: "entered",
              emphasis: "primary",
            },
          ],
        },
        ...(closes
          ? { expires: { after: 10 * LEASE_MS, outcome: "expired" } }
          : {}),
      }),
      make: operator({
        description: "Make the badge.",
        establishes: ["badge"],
        requires: ["name"],
        actor: "machine",
        idempotent: true,
        attempts: 3,
        outcomes: { made: established("Made.") },
      }),
    },
    goal: ["badge"],
  } as never);

const WRITES = new Set(["put", "delete", "claim", "heartbeat", "cancel"]);

let runs = 0;

function hostOn(backend: Backend, closes: boolean) {
  runs += 1;
  const runId = `run-${runs}`;
  const tenant = `tenant-${runs}`;
  const subjectId = "subject";
  const ceremony = ceremonyOf(closes);
  let ahead = 0;
  let isMade = false;
  const now = () => Date.now() + ahead;
  const [store, other] = backend.stores.map((each) =>
    around(each, async (name, call) =>
      name === "now" ? Number(await call()) + ahead : call(),
    ),
  ) as [AsyncCeremonyStore, AsyncCeremonyStore];
  const call = (on: AsyncCeremonyStore, answer?: HumanAnswer) =>
    advance(
      ceremony,
      {
        runId,
        journal: storeJournal(on, { tenant, runId, subjectId }),
        vault: storeVault(on, { tenant, vault: runId }),
        now,
        adapters: {
          probes: { badge: async () => ({ held: isMade }) },
          operators: {
            make: async () => {
              isMade = true;
              return { outcome: "made", values: { badge: "badge" } };
            },
          },
        } as never,
      },
      answer,
    );
  const list = <T>(kind: "kernel-vault" | "outbox") =>
    store.transaction((tx) => tx.list<T>(tenant, kind, 1000));
  return {
    store,
    call,
    /** The answer to the request that the run waits with. */
    asked: async (): Promise<HumanAnswer> => {
      const status = await call(store);
      assert.ok(status.status === "awaiting", `the run is ${status.status}`);
      return {
        requestId: status.request.requestId,
        outcome: "entered",
        values: { name: ENTERED },
      };
    },
    record: async () =>
      (
        await store.transaction((tx) =>
          tx.get<{ entries: JournalEntry[]; over?: true }>({
            tenant,
            kind: "kernel-journal",
            id: runId,
          }),
        )
      )?.value,
    /** The records of the vault that have what the person entered. */
    entered: async () =>
      (await list("kernel-vault")).filter(({ value }) =>
        JSON.stringify(value).includes(ENTERED),
      ).length,
    /** How long until the run is woken, or `Infinity`. */
    wokenIn: async () =>
      Math.min(
        ...(await list<{ status: string; dueAt: number }>("outbox"))
          .filter(({ value }) => value.status === "pending")
          .map(({ value }) => value.dueAt - now()),
      ),
    /** The lease of the dead caller is over, and one pass is made. */
    passLater: async () => {
      await leasesEnd(backend);
      ahead += 2 * LEASE_MS;
      await deliverContinuations(
        other,
        {
          tenantId: tenant,
          subjectId,
          sessionId: "outbox",
          actorKind: "system",
          capabilities: ["executor"],
        },
        new Map([[WAKE_TASK, wakeRuns(other, tenant, () => call(other))]]),
      );
    },
  };
}

/** The store of a process that makes no transaction after so many that write. */
function mortal(store: AsyncCeremonyStore, writes: number) {
  let left = writes;
  const process: AsyncCeremonyStore = {
    transaction: async (work) => {
      if (left <= 0) throw new Error("the process is gone");
      let wrote = false;
      const answer = await around(store, (name, call) => {
        wrote ||= WRITES.has(name);
        return call();
      }).transaction(work);
      if (wrote) left -= 1;
      return answer;
    },
    close: async () => {},
  };
  return { process, isGone: () => left <= 0 };
}

for (const open of [onSqlite, onPostgres]) {
  const on = open === onSqlite ? "SQLite" : "PostgreSQL";
  test(`an answer whose taker died, on ${on}`, async (t) => {
    const backend = await open(t);
    for (const closes of [false, true]) {
      await t.test(
        `is taken up wherever that was${closes ? ", where the request has a deadline" : ""}`,
        async () => {
          /** Deaths with an answer that the journal does not name yet. */
          let unnamed = 0;
          for (let writes = 1; ; writes += 1) {
            assert.ok(writes < 80, "an answer takes fewer writes");
            const h = hostOn(backend, closes);
            const answer = await h.asked();
            const { length } = (await h.record())!.entries;
            const { process, isGone } = mortal(h.store, writes);
            const ended: RunStatus | undefined = await h
              .call(process, answer)
              .catch(() => undefined);
            if (!isGone()) {
              assert.equal(ended?.status, "success");
              break;
            }
            const { entries, over } = (await h.record())!;
            if (over || (await h.entered()) === 0) continue;
            const why = `after ${writes} writes`;
            if (entries.length === length) unnamed += 1;
            const wait = await h.wokenIn();
            assert.ok(
              wait <= LEASE_MS + 1000,
              `${why}: what was entered is kept, and the run is woken in ${wait} ms`,
            );
            await h.passLater();
            assert.equal(
              (await h.record())!.over,
              true,
              `${why}: nobody went on with the answer`,
            );
            // The value of the fact is there, and no copy that was staged.
            assert.equal(await h.entered(), 1, why);
          }
          assert.ok(unnamed > 0, "no caller died between answer and journal");
        },
      );
    }
  });
}
