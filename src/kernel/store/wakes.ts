/**
 * The runs of a store go on with no caller, at the moments they name and where
 * whoever had them has died.
 */
import { createHash } from "node:crypto";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../../server/persistence/index.js";
import { LEASE_MS, type JournalEntry, type RunStatus } from "../run.js";
import { keptOf, type JournalOwner } from "./journal.js";

/** The task of the outbox entries that wake a run (`JournalOwner.subjectId`). */
export const WAKE_TASK = "kernel-wake";

/** Calls `advance` on a run, with no answer. The host knows its ceremony. */
export type GoOn = (runId: string) => Promise<RunStatus>;

/** An entry of the outbox about a moment a run has named, or about its work. */
interface Wake {
  readonly task: typeof WAKE_TASK;
  readonly runId: string;
  readonly subjectId: string;
  readonly deliveryId: string;
  readonly status: "pending" | "delivered" | "resolved";
  /** From when it is delivered, by the clock of the store. */
  readonly dueAt: number;
  /** The position of the journal entry that names the moment, or begins the work. */
  readonly at: number;
  /** The moment, by the clock of the run, or 0 where it is about none. */
  readonly wakeAt: number;
  /** It is about the work of the run, for as long as that goes on. */
  readonly work?: true;
}

const keyOf = (tenant: string, id: string): RecordKey => ({
  tenant,
  kind: "outbox",
  id,
});

/** The name of a run may take up all the characters an id has. */
const digestOf = (runId: string): string =>
  createHash("sha256").update(runId).digest("hex");

/** Until when the run waits for a provider that rests, if that is what comes next. */
export const restOf = (entry: JournalEntry): number | undefined =>
  entry.kind === "end" && entry.goesOn === undefined
    ? entry.notBefore
    : undefined;

/** When the run has to go on if nothing comes after this entry. */
const momentOf = (entry: JournalEntry): number | undefined =>
  entry.kind === "begin" ? entry.closesAt : restOf(entry);

type Owner = Required<JournalOwner>;

const firstOf = (runId: string, at: number): string =>
  `${WAKE_TASK}:${digestOf(runId)}:${at}`;

/** Puts the first entry about this position of the journal in the outbox. */
async function addWake(
  tx: AsyncTransaction,
  { tenant, runId, subjectId }: Owner,
  about: Pick<Wake, "at" | "dueAt" | "wakeAt" | "work">,
): Promise<void> {
  const deliveryId = firstOf(runId, about.at);
  const wake: Wake = {
    task: WAKE_TASK,
    runId,
    subjectId,
    deliveryId,
    status: "pending",
    ...about,
  };
  const key = keyOf(tenant, deliveryId);
  // One is there only if the journal was deleted and the run begun anew.
  const there = await tx.get<Wake>(key);
  await tx.put(key, wake, there?.revision ?? null);
}

/** Has the run woken at the moment this journal entry names, if it names one. */
export async function wakeAt(
  tx: AsyncTransaction,
  owner: Owner,
  entry: JournalEntry,
): Promise<void> {
  const moment = momentOf(entry);
  if (moment === undefined) return;
  await addWake(tx, owner, { at: entry.seq, dueAt: moment, wakeAt: moment });
}

/**
 * Has the run woken a lease from now if the work that begins at this position is not
 * done by then. Whoever does it may live for longer and renew its lease: the delivery
 * then finds the run busy, and leaves another entry.
 */
export async function wakeForWork(
  tx: AsyncTransaction,
  owner: Owner,
  at: number,
): Promise<void> {
  const dueAt = (await tx.now()) + LEASE_MS;
  await addWake(tx, owner, { at, dueAt, wakeAt: 0, work: true });
}

/** An entry that nobody is delivering is not needed any more. */
const close = async (
  tx: AsyncTransaction,
  key: RecordKey,
  wake: Wake,
  revision: number,
): Promise<void> => {
  await tx.claim(key, WAKE_TASK, LEASE_MS);
  await tx.put(key, { ...wake, status: "resolved" } satisfies Wake, revision);
  await tx.cancel(key);
};

/** `close`, but for an entry that a pass is delivering: that stays as it is. */
const closeUnlessTaken = async (
  tx: AsyncTransaction,
  key: RecordKey,
  { value, revision }: { readonly value: Wake; readonly revision: number },
): Promise<void> => {
  if (value.status !== "pending") return;
  try {
    await close(tx, key, value, revision);
  } catch (error) {
    // The claim is refused before anything is changed.
    if (!(error instanceof PersistenceConflict)) throw error;
  }
};

/**
 * The work that began at this position is done. An entry that a pass is delivering
 * just now stays as it is: that pass closes it, or a later one that finds the work
 * done.
 */
export async function closeWake(
  tx: AsyncTransaction,
  { tenant, runId }: Pick<Owner, "tenant" | "runId">,
  at: number,
): Promise<void> {
  const key = keyOf(tenant, firstOf(runId, at));
  const there = await tx.get<Wake>(key);
  if (there !== undefined) await closeUnlessTaken(tx, key, there);
}

const AGAIN = /:again-(\d+)$/;
/** The entries that wake a run once more come after its first one, in a row. */
const nextOf = (deliveryId: string): string => {
  const count = AGAIN.exec(deliveryId)?.[1];
  return count === undefined
    ? `${deliveryId}:again-0`
    : deliveryId.replace(AGAIN, `:again-${Number(count) + 1}`);
};

/** The work, or nothing where somebody else changed the entry just then. */
const unlessChanged = async <T>(
  store: AsyncCeremonyStore,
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
const wakeAgain = async (
  store: AsyncCeremonyStore,
  tenant: string,
  wake: Omit<Wake, "dueAt">,
) => {
  for (;;) {
    const made = await unlessChanged(store, async (tx) => {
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
export type Made = Awaited<ReturnType<typeof wakeAgain>>;

/**
 * `wakeAfterLease`, for a holder that puts a person's answer in the vault and closes the
 * entry with the one it adds to the journal next.
 */
export const wakeForAnswer = (
  store: AsyncCeremonyStore,
  { tenant, runId, subjectId }: Owner,
): Promise<Made> =>
  wakeAgain(store, tenant, {
    task: WAKE_TASK,
    runId,
    subjectId,
    deliveryId: `${WAKE_TASK}:${digestOf(runId)}:busy`,
    status: "pending",
    at: 0,
    // No moment of the run: whatever it waits for by then has an entry of its own.
    wakeAt: 0,
  });

/**
 * Has a run woken a lease (`LEASE_MS`) from now, wherever it is by then. For a caller
 * that found the run busy and has more to do for it than going on: whoever has it may
 * be dead, and has ended or lost it when the entry is due. The run has to have begun.
 */
export async function wakeAfterLease(
  store: AsyncCeremonyStore,
  owner: Required<JournalOwner>,
): Promise<void> {
  await wakeForAnswer(store, owner);
}

/** An entry made by `wakeForAnswer` is not needed. One that was taken up stays. */
export async function closeMade(
  tx: AsyncTransaction,
  { key, revision }: Made,
): Promise<void> {
  const there = await tx.get<Wake>(key);
  if (there?.revision === revision) await closeUnlessTaken(tx, key, there);
}

/**
 * What `deliverContinuations` is given for `WAKE_TASK`. An entry is delivered
 * from the moment it names on, by the clock of the store, and one about the work of
 * the run from a lease after that began.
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

  /**
   * That entry is not needed. One that somebody is delivering stays as it is, as
   * its pass closes it, and so does one that has been delivered and made anew.
   */
  const resolve = ({ key, next, revision }: Made): Promise<unknown> =>
    unlessChanged(store, async (tx) => {
      await tx.get(key);
      await close(tx, key, next, revision);
    });

  return async ({ deliveryId }) => {
    const wake = await wakeOf(deliveryId);
    if (wake === undefined) return;
    const look = () =>
      store.transaction((tx) => keptOf(tx, tenant, wake.runId));
    const { entries, over, work } = await look();
    // A journal only grows. One without the entry that named the moment is not
    // the one the moment is about: the host has deleted that.
    if (over || entries.length <= wake.at) return;
    const gone = wake.work
      ? work !== wake.at
      : entries.slice(wake.at + 1).some((entry) => entry.kind !== "claim");
    if (gone && !AGAIN.test(deliveryId)) return;
    const again = await wakeAgain(store, tenant, wake);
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
