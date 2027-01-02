/** The runs of a store go on at the moments they name, with no caller. */
import { createHash } from "node:crypto";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../../server/persistence/index.js";
import { LEASE_MS, type JournalEntry, type RunStatus } from "../run.js";
import { keptOf } from "./journal.js";

/** The task of the outbox entries that wake a run (`JournalOwner.subjectId`). */
export const WAKE_TASK = "kernel-wake";

/** Calls `advance` on a run, with no answer. The host knows its ceremony. */
export type GoOn = (runId: string) => Promise<RunStatus>;

/** An entry of the outbox about a moment a run has named. */
interface Wake {
  readonly task: typeof WAKE_TASK;
  readonly runId: string;
  readonly subjectId: string;
  readonly deliveryId: string;
  readonly status: "pending" | "delivered" | "resolved";
  /** From when it is delivered, by the clock of the store. */
  readonly dueAt: number;
  /** The position of the journal entry that names the moment. */
  readonly at: number;
  /** The moment, by the clock of the run. */
  readonly wakeAt: number;
}

const keyOf = (tenant: string, id: string): RecordKey => ({
  tenant,
  kind: "outbox",
  id,
});

/** When the run has to go on if nothing comes after this entry. */
const momentOf = (entry: JournalEntry): number | undefined =>
  entry.kind === "begin"
    ? entry.closesAt
    : entry.kind === "end"
      ? entry.notBefore
      : undefined;

/** Puts the moment this journal entry names, if it names one, in the outbox. */
export async function addWake(
  tx: AsyncTransaction,
  owner: { tenant: string; runId: string; subjectId: string },
  entry: JournalEntry,
): Promise<void> {
  const { tenant, runId, subjectId } = owner;
  const wakeAt = momentOf(entry);
  if (wakeAt === undefined) return;
  // The name of a run may take up all the characters an id has.
  const run = createHash("sha256").update(runId).digest("hex");
  const deliveryId = `${WAKE_TASK}:${run}:${entry.seq}`;
  const wake: Wake = {
    task: WAKE_TASK,
    runId,
    subjectId,
    deliveryId,
    status: "pending",
    dueAt: wakeAt,
    at: entry.seq,
    wakeAt,
  };
  const key = keyOf(tenant, deliveryId);
  // One is there only if the journal was deleted and the run begun anew.
  const there = await tx.get<Wake>(key);
  await tx.put(key, wake, there?.revision ?? null);
}

const AGAIN = /:again-(\d+)$/;
/** The entries that wake a run once more come after its first one, in a row. */
const nextOf = (deliveryId: string): string => {
  const count = AGAIN.exec(deliveryId)?.[1];
  return count === undefined
    ? `${deliveryId}:again-0`
    : deliveryId.replace(AGAIN, `:again-${Number(count) + 1}`);
};

/**
 * What `deliverContinuations` is given for `WAKE_TASK`. An entry is delivered
 * from the moment it names on, by the clock of the store.
 *
 * A delivery that comes twice, or after the run has gone on from what it was
 * about, does nothing. Nor does one that finds the run over (`Held.ended`): what
 * the run made may have been taken out of the vault since, and `advance` would
 * make it again. The host may have deleted the journal of a run that is over, and
 * `advance` would begin the run anew: an entry about a place that is not in the
 * journal does nothing either. Where the run is busy, or its own clock is behind, or `go` fails,
 * or the process dies meanwhile, the run is still to be woken: a pass made a lease
 * (`LEASE_MS`) later or more does so. This rejects only where `go` or the store
 * does.
 *
 * For that another entry, due a lease later, is there before `go` is called and
 * until the run is known to rest. It is about the run wherever that is by then,
 * as whoever had it may have died between two steps. Each delivery has one of its
 * own. It is taken to have the lease of the run before that entry is due.
 */
export function wakeRuns(
  store: AsyncCeremonyStore,
  tenant: string,
  go: GoOn,
): (input: { runId: string; deliveryId: string }) => Promise<void> {
  /** The entry that is delivered, while there is still something to do for it. */
  const wakeOf = (deliveryId: string): Promise<Wake | undefined> =>
    store.transaction(async (tx) => {
      const wake = (await tx.get<Wake>(keyOf(tenant, deliveryId)))?.value;
      if (wake?.task !== WAKE_TASK || wake.status !== "pending") return;
      return (await tx.now()) < wake.dueAt ? undefined : wake;
    });

  /** The work, or nothing where somebody else changed the entry just then. */
  const unlessChanged = async <T>(
    work: (tx: AsyncTransaction) => Promise<T>,
  ): Promise<T | undefined> => {
    try {
      return await store.transaction(work);
    } catch (error) {
      if (error instanceof PersistenceConflict) return undefined;
      throw error;
    }
  };

  /** Has the run woken a lease from now, by an entry that is not in use. */
  const wakeAgain = async (wake: Wake) => {
    for (;;) {
      const made = await unlessChanged(async (tx) => {
        const dueAt = (await tx.now()) + LEASE_MS;
        for (let id = nextOf(wake.deliveryId); ; id = nextOf(id)) {
          const key = keyOf(tenant, id);
          const there = await tx.get<Wake>(key);
          // It is another delivery's, or whoever made it is dead.
          if (there?.value.status === "pending") continue;
          const next: Wake = { ...wake, deliveryId: id, dueAt };
          const revision = await tx.put(key, next, there?.revision ?? null);
          return { key, next, revision };
        }
      });
      if (made !== undefined) return made;
    }
  };
  type Made = Awaited<ReturnType<typeof wakeAgain>>;

  /**
   * That entry is not needed. One that somebody is delivering stays as it is, as
   * its pass closes it, and so does one that has been delivered and made anew.
   */
  const resolve = ({ key, next, revision }: Made): Promise<unknown> =>
    unlessChanged(async (tx) => {
      await tx.get(key);
      await tx.claim(key, WAKE_TASK, LEASE_MS);
      await tx.put(
        key,
        { ...next, status: "resolved" } satisfies Wake,
        revision,
      );
      await tx.cancel(key);
    });

  return async ({ deliveryId }) => {
    const wake = await wakeOf(deliveryId);
    if (wake === undefined) return;
    const look = () =>
      store.transaction((tx) => keptOf(tx, tenant, wake.runId));
    const { entries, over } = await look();
    // A journal only grows. One without the entry that named the moment is not
    // the one the moment is about: the host has deleted that.
    if (over || entries.length <= wake.at) return;
    const gone = entries
      .slice(wake.at + 1)
      .some((entry) => entry.kind !== "claim");
    if (gone && !AGAIN.test(deliveryId)) return;
    const again = await wakeAgain(wake);
    let status: RunStatus;
    try {
      status = await go(wake.runId);
    } catch (error) {
      // The entry that was delivered stays. Where nothing was done it is enough.
      const undo = async (): Promise<void> => {
        const now = await look();
        if (now.entries.length === entries.length) await resolve(again);
      };
      await undo().catch(() => undefined);
      throw error;
    }
    if (status.status === "busy") return;
    // The clock of the run has not come to the moment yet.
    if ("wakeAt" in status && status.wakeAt === wake.wakeAt) return;
    await resolve(again);
  };
}
