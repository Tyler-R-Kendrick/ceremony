/**
 * The runs of a browser session on the kernel, whatever they connect.
 *
 * A run belongs to the browser session that began it. Nobody else reads it,
 * answers it or comes back to it from a provider. Each hand-off to a provider has
 * a random `state`, kept for one request of one run. What comes back with it is
 * told to the run as an outcome the host observed, for that request, so the
 * kernel takes it once and only while the request is open. What a page sends is
 * the name of an action and no more.
 *
 * A run may hand over to a new one. Whoever asks for the old one gets the new one.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ActorContext } from "../../core/operation-contracts.js";
import {
  JournalConflict,
  type Held,
  type HumanAnswer,
  type InterfaceSpec,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import { storeJournal, WAKE_TASK, wakeRuns } from "../../kernel/store/index.js";
import { keptOf } from "../../kernel/store/journal.js";
import { type Asking } from "../../kernel/ui/agent.js";
import {
  assertRequestBoundary,
  boundedJson,
  reserveRequest,
} from "../authorization.js";
import { DeliverLater } from "../commands.js";
import {
  authenticatedActor,
  AuthorizationError,
  requireCapability,
  type HostIdentityAdapter,
} from "../identity.js";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type AsyncTransaction,
  type RecordKey,
} from "../persistence/index.js";
import { attention, PRIVATE_HEADERS } from "./pages.js";

/** How long an answer waits for another caller to let go of the run. */
const PATIENCE_MS = 5_000;
const AGAIN_MS = 50;

/** Whose a run is, and what it was begun under. Kept beside its journal. */
export interface Run {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly subjectId: string;
  readonly sessionId: string;
  readonly configurationVersion: string;
  /** The hand-off for the request that was open when a page was last asked for. */
  readonly handOff?: { readonly requestId: string; readonly state: string };
  /** The run that goes on in place of this one. */
  readonly next?: string;
}

/** What the `state` of a hand-off stands for. */
export interface HandOff {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly requestId: string;
  /** The step that hands the person over. */
  readonly operator: string;
}

/** A run its caller may go on with. */
export interface Admitted<R extends Run = Run> {
  readonly actor: ActorContext;
  readonly run: R;
}

export type Awaiting = Extract<RunStatus, { readonly status: "awaiting" }>;

export const digest = (...parts: readonly unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** The one value a query has under `name`, or nothing. */
export const only = (url: URL, name: string): string | undefined => {
  const [value, ...more] = url.searchParams.getAll(name);
  return more.length === 0 ? value : undefined;
};

export const denied = (): AuthorizationError =>
  new AuthorizationError("denied");

export const waitsFor = (
  status: RunStatus,
  requestId: string,
): status is Awaiting =>
  status.status === "awaiting" && status.request.requestId === requestId;

/**
 * `waitsFor`, by what the journal of the run says in this transaction. A request names
 * its run first, and last where the journal opens it. A flow for an access token has
 * the digest of what it asks for in between.
 */
const waitsIn = async (
  tx: AsyncTransaction,
  tenant: string,
  runId: string,
  requestId: string,
): Promise<boolean> => {
  const { entries } = await keptOf(tx, tenant, runId);
  const last = entries.at(-1);
  return (
    last?.kind === "begin" &&
    last.work.kind === "act" &&
    requestId.startsWith(`${runId}:`) &&
    requestId.endsWith(`:${last.work.operator}:${last.seq}`)
  );
};

/** Whether the run is over, by what its journal says in this transaction. */
const isOverIn = async (
  tx: AsyncTransaction,
  tenant: string,
  runId: string,
): Promise<boolean> => {
  const { over } = await keptOf(tx, tenant, runId);
  return over;
};

export const unavailable = (status: 404 | 405): Response =>
  Response.json({ error: "unavailable" }, { status, headers: PRIVATE_HEADERS });

const requirePerson = (actor: ActorContext): void => {
  if (actor.actorKind !== "human") throw denied();
  requireCapability(actor, "executor");
};

/** The runs that connect one kind of thing, and how they go on. */
export interface Family<R extends Run, A extends Admitted<R>> {
  /** Names the records of these runs in the store, so it never changes. */
  readonly name: string;
  readonly store: AsyncCeremonyStore;
  readonly identity: HostIdentityAdapter;
  readonly origin: string;
  /** The path of every route of these runs, with a slash at its end. */
  readonly path: string;
  /** Who the person is sent to, as the title of a page has it. */
  readonly service: string;
  /** The flow: what a page may show of it, and which steps an agent may answer. */
  readonly flow: Asking;
  /** The most bytes a request may have. Left out, 4,096. */
  readonly maxBytes?: number;
  /** Where the person goes on after the provider. */
  returnUrl(runId: string): string;
  /** Refuses a run the host does not allow now. That it is the actor's is known. */
  admit(actor: ActorContext, run: R): Promise<A>;
  /** Whether what the run was begun under is still what the host has. */
  isCurrent(actor: ActorContext, run: R): Promise<boolean>;
  /**
   * Called for a run that was to be woken, and that is not current any more or that
   * the host refuses.
   */
  lapsed?(actor: ActorContext, run: R): Promise<void>;
  /** One call of `advance`. */
  advance(admitted: A, answer?: HumanAnswer): Promise<RunStatus>;
}

/** The routes of a family. */
export interface Routes<A> {
  begin(actor: ActorContext, request: Request): Promise<Response>;
  state(admitted: A): Promise<Response>;
  human(admitted: A): Promise<Response>;
  answered(admitted: A, request: Request): Promise<Response>;
  /** Where providers send a person back to, by the path. */
  readonly returns: Readonly<
    Record<string, (actor: ActorContext, url: URL) => Promise<Response>>
  >;
}

export interface Beginning<R extends Run, A extends Admitted<R>> {
  /** Tells the last runs of one session apart, where it may have several. */
  readonly place: RecordKey;
  configurationVersion(): Promise<string>;
  /**
   * The run that is begun. `last` is the one before of this session, and `ended`
   * how that one ended, where it could still be asked.
   */
  next(begun: Run, last: R | undefined, ended: RunStatus | undefined): R;
  /** What has to be so before the run is there. The rest is as for `next`. */
  ready?(
    admitted: A,
    last: R | undefined,
    ended: RunStatus | undefined,
  ): Promise<void>;
}

type Deliver = (input: { runId: string; deliveryId: string }) => Promise<void>;
type Subject = Pick<ActorContext, "tenantId" | "subjectId">;

/** Takes a wake-up, or answers false where the run is none of its. */
export type Wake = (
  subject: Subject,
  input: Parameters<Deliver>[0],
) => Promise<boolean>;

/** What `deliverContinuations` wakes the runs of this subject with. */
export const wakesOf = (
  families: readonly { readonly wake: Wake }[],
  subject: Subject,
): ReadonlyMap<string, Deliver> =>
  new Map([
    [
      WAKE_TASK,
      async (input) => {
        for (const { wake } of families) {
          if (await wake(subject, input)) return;
        }
        // Its connection is switched off here, and may be on again later.
        throw new DeliverLater();
      },
    ],
  ]);

/** Kept in a vault while one of the runs that use it is out with a one-time value. */
interface Trade {
  readonly runId: string;
  readonly id: string;
}
const TRADE = "#trade";

/**
 * Ends the step that a run was left in, for who has that run now. Rejects with
 * JournalConflict where somebody else has it by then.
 */
export type EndsStep = (runId: string, held: Held) => Promise<void>;

/**
 * The trade in `vault` that is over or of this run, if there is one, and the version
 * `TRADE` had before it was read. Nothing where another run still trades after a
 * while. A caller trades under the lease of its run, so a trade whose run is free to
 * take has lost its caller, or was left by it. With `ends`, the step of that run is
 * ended first: what the trade gave may be staged there, and is not to come later.
 */
async function tradeLeft(
  store: AsyncCeremonyStore,
  { actor, run }: Admitted,
  vault: Vault,
  ends?: EndsStep,
): Promise<{ readonly over: string; readonly trade?: Trade } | undefined> {
  const until = performance.now() + PATIENCE_MS;
  for (;;) {
    const over = await vault.version(TRADE);
    const trade = (await vault.get(TRADE)) as Trade | undefined;
    if (trade === undefined) return { over };
    if (trade.runId === run.id) return { over, trade };
    const other = storeJournal(store, {
      tenant: actor.tenantId,
      runId: trade.runId,
    });
    const free = await other.hold?.(randomUUID());
    if (free !== undefined) {
      try {
        await ends?.(trade.runId, free);
        return { over, trade };
      } catch (error) {
        // Somebody else has that run by now, and may trade for it.
        if (!(error instanceof JournalConflict)) throw error;
      } finally {
        await free.release();
      }
    }
    if (performance.now() >= until) return undefined;
    await delay(AGAIN_MS);
  }
}

/**
 * The version `TRADE` has in `vault` while no other run trades there, or nothing
 * where one still does after a while. `ends` is as for `tradeLeft`.
 */
export async function noTrade(
  store: AsyncCeremonyStore,
  admitted: Admitted,
  vault: Vault,
  ends?: EndsStep,
): Promise<string | undefined> {
  return (await tradeLeft(store, admitted, vault, ends))?.over;
}

/**
 * Does `work` as the only trade of all runs that use `vault`, or answers nothing
 * where another one is out for long.
 *
 * `renew` is that of the lease the caller has its run under. With it, a caller that
 * was given up on leaves the trade of the next caller of its run alone, and answers
 * nothing. Without it, it takes that trade for one it has left itself, and ends it.
 *
 * Where `work` calls `leave`, the trade is over only once the run is free, and whoever
 * takes it over ends the step of the run first, with `ends`.
 */
export async function alone<T>(
  store: AsyncCeremonyStore,
  admitted: Admitted,
  vault: Vault,
  work: (leave: () => void) => Promise<T>,
  { renew, ends }: { renew?: () => Promise<void>; ends?: EndsStep } = {},
): Promise<T | undefined> {
  const mine: Trade = { runId: admitted.run.id, id: randomUUID() };
  for (;;) {
    const left = await tradeLeft(store, admitted, vault, ends);
    if (left === undefined) return undefined;
    // The trade was read before the lease is asked for. Where the caller has it now,
    // it had it then, and whoever trades for its run after this changes the version.
    if (left.trade?.runId === mine.runId) {
      try {
        await renew?.();
      } catch {
        return undefined;
      }
    }
    if (await vault.put(TRADE, mine, left.over)) break;
  }
  let isLeft = false;
  try {
    return await work(() => (isLeft = true));
  } finally {
    const end = async (): Promise<void> => {
      const over = await vault.version(TRADE);
      const trade = (await vault.get(TRADE)) as Trade | undefined;
      if (trade?.id === mine.id) await vault.delete(TRADE, over);
    };
    // One that is left is over once its run is free.
    if (!isLeft) await end().catch(() => undefined);
  }
}

export function createRuns<R extends Run, A extends Admitted<R>>(
  family: Family<R, A>,
) {
  const { store } = family;

  const runKey = (tenant: string, runId: string): RecordKey => ({
    tenant,
    kind: "session",
    id: `kernel-${family.name}-run:${runId}`,
  });
  /** Names the last run this session began, for what `more` says. */
  const latestKey = (
    actor: ActorContext,
    ...more: readonly string[]
  ): RecordKey => ({
    tenant: actor.tenantId,
    kind: "session",
    id: `kernel-${family.name}-latest:${digest(actor.subjectId, actor.sessionId, ...more)}`,
  });
  const handOffKey = (tenant: string, state: string): RecordKey => ({
    tenant,
    kind: "handoff",
    id: `kernel-${family.name}:${digest(state)}`,
  });

  /** The most characters each shown value takes, for the layout of the page. */
  const longestOf = (
    shows: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, number>> =>
    Object.fromEntries(
      Object.keys(shows).flatMap((name) => {
        const longest = family.flow.facts[name]?.longest;
        return longest === undefined ? [] : [[name, longest]];
      }),
    );

  const json = (runId: string, status: RunStatus): Response =>
    Response.json(
      {
        ...status,
        ...(status.status === "awaiting"
          ? {
              request: {
                ...status.request,
                longest: longestOf(status.request.shows),
                // An agent on the page answers over the person's own session, so
                // nothing here could tell or record that it was not the person.
                agentAnswers: false,
              },
            }
          : {}),
        runId,
      },
      { headers: PRIVATE_HEADERS },
    );

  /** A page that says why the run did not go on, with the way back to it. */
  const says = (runId: string, text: string, status?: number): Response =>
    attention(family.service, text, family.returnUrl(runId), status);

  const inUse = (runId: string): Response =>
    says(runId, "The connection is busy. Load this page again in a moment.");

  /** The run of this name itself, whatever goes on in its place. */
  const read = async (tenant: string, runId: string) =>
    (await store.transaction((tx) => tx.get<R>(runKey(tenant, runId))))?.value;

  /** The run of this name, or the one that goes on in its place by now. */
  const current = async (
    tenant: string,
    runId: string,
  ): Promise<R | undefined> => {
    const run = await read(tenant, runId);
    return run?.next === undefined ? run : current(tenant, run.next);
  };

  /** Refuses a run that is not the actor's, or that the host does not allow. */
  const admit = async (actor: ActorContext, run: R | undefined): Promise<A> => {
    if (
      run === undefined ||
      run.subjectId !== actor.subjectId ||
      run.sessionId !== actor.sessionId
    ) {
      throw denied();
    }
    return family.admit(actor, run);
  };

  /** The actor's run, or nothing where the host allows it no longer. */
  const stillAdmitted = async (
    actor: ActorContext,
    run: R,
  ): Promise<A | undefined> => {
    try {
      return await admit(actor, run);
    } catch (error) {
      if (error instanceof AuthorizationError) return undefined;
      throw error;
    }
  };

  const goOn = async (
    admitted: A,
    answer?: HumanAnswer,
  ): Promise<RunStatus> => {
    try {
      return await family.advance(admitted, answer);
    } catch (error) {
      // Another caller has the run by now, and it can be asked for at once.
      if (error instanceof JournalConflict) {
        return { status: "busy", until: Date.now() };
      }
      throw error;
    }
  };

  /**
   * `goOn` for somebody who will not ask again by themselves. Going on twice with
   * one answer is safe: it is for one request, which closes when it is taken.
   */
  const goOnSoon = async (
    admitted: A,
    answer?: HumanAnswer,
  ): Promise<RunStatus> => {
    const until = performance.now() + PATIENCE_MS;
    for (;;) {
      const status = await goOn(admitted, answer);
      if (status.status !== "busy" || performance.now() >= until) return status;
      await delay(AGAIN_MS);
    }
  };

  /**
   * Goes on with the last run of the session, or begins one where it is over. One
   * that the host refuses, or has another configuration for, gives way to the new one.
   */
  const begin = async (
    actor: ActorContext,
    beginning: Beginning<R, A>,
  ): Promise<{ readonly admitted: A; readonly status: RunStatus }> => {
    const key = beginning.place;
    for (;;) {
      const configurationVersion = await beginning.configurationVersion();
      const latest = await store.transaction((tx) =>
        tx.get<{ runId: string }>(key),
      );
      const last = latest && (await read(actor.tenantId, latest.value.runId));
      let ended: RunStatus | undefined;
      if (last?.configurationVersion === configurationVersion) {
        // The host may refuse only what that run is for, and allow another.
        // Where it refuses the person, it refuses the new run below as well.
        const admitted = await stillAdmitted(actor, last);
        ended = admitted && (await goOn(admitted));
        if (
          admitted !== undefined &&
          ended !== undefined &&
          ended.status !== "success" &&
          ended.status !== "failed"
        ) {
          return { admitted, status: ended };
        }
      }
      const run = beginning.next(
        {
          schemaVersion: 1,
          id: randomUUID(),
          subjectId: actor.subjectId,
          sessionId: actor.sessionId,
          configurationVersion,
        },
        last,
        ended,
      );
      const admitted = await admit(actor, run);
      await beginning.ready?.(admitted, last, ended);
      let isBegun: boolean;
      try {
        isBegun = await store.transaction(async (tx) => {
          // One that was over may have been opened again since, and is gone on with.
          if (
            last !== undefined &&
            ended !== undefined &&
            !(await isOverIn(tx, actor.tenantId, last.id))
          ) {
            return false;
          }
          // Nobody could ask the last run whether it is over. The host may allow
          // it again, and it would then be open beside this one. `handOver` reads
          // the two records in this order too, so neither waits for the other.
          const left =
            last && ended === undefined
              ? await tx.get<R>(runKey(actor.tenantId, last.id))
              : undefined;
          await tx.put(key, { runId: run.id }, latest?.revision ?? null);
          await tx.put(runKey(actor.tenantId, run.id), run, null);
          if (left !== undefined) {
            await tx.put(
              runKey(actor.tenantId, left.value.id),
              { ...left.value, next: run.id },
              left.revision,
            );
          }
          return true;
        });
      } catch (error) {
        // This session has just begun a run elsewhere, and that is the one.
        if (error instanceof PersistenceConflict) continue;
        throw error;
      }
      if (!isBegun) continue;
      return { admitted, status: await goOn(admitted) };
    }
  };

  /**
   * The run that was begun since this one, by what the place has. One for another
   * configuration is none: the host has gone back to the one of this run.
   */
  const sinceIn = async (
    tx: AsyncTransaction,
    run: R,
    tenant: string,
    latest: { readonly value: { readonly runId: string } } | undefined,
  ): Promise<R | undefined> => {
    if (latest === undefined || latest.value.runId === run.id) return undefined;
    const last = (await tx.get<R>(runKey(tenant, latest.value.runId)))?.value;
    return last?.configurationVersion === run.configurationVersion
      ? last
      : undefined;
  };

  /**
   * What a caller may be told of a run that waits for the person. One that was over is
   * opened again where what it got is gone, and its session may have begun another
   * since. A session has one open run, so that one is answered.
   */
  const lastOf = async (
    first: A,
    found: RunStatus,
    place: RecordKey,
  ): Promise<{ readonly admitted: A; readonly status: RunStatus }> => {
    let admitted = first;
    let status = found;
    while (status.status === "awaiting") {
      const { actor, run } = admitted;
      const since = await store.transaction(async (tx) =>
        sinceIn(tx, run, actor.tenantId, await tx.get(place)),
      );
      if (since === undefined) break;
      const { requestId } = status.request;
      const next = await handOver(admitted, place, requestId);
      // Where the host has moved, that one may be followed as well.
      admitted = await admit(actor, await current(actor.tenantId, next.id));
      status = await goOnSoon(admitted);
    }
    return { admitted, status };
  };

  /**
   * Has a new run go on in place of this one, and answers the new one. `place` is
   * the one the run was begun with. With a `requestId`, the run gives way only while
   * it waits for that request, and otherwise is answered itself: it may have ended
   * since the caller looked, and its session have begun another. Without one the run
   * is over. A run that is not the last one of that place gives way to the last one,
   * and none is made.
   */
  const handOver = async (
    { actor, run }: A,
    place: RecordKey,
    requestId?: string,
  ): Promise<R> => {
    const key = runKey(actor.tenantId, run.id);
    for (;;) {
      try {
        return await store.transaction(async (tx) => {
          const record = await tx.get<R>(key);
          if (record === undefined) throw denied();
          const { handOff: _, next, ...begun } = record.value;
          if (next !== undefined) {
            const there = await tx.get<R>(runKey(actor.tenantId, next));
            if (there === undefined) throw denied();
            return there.value;
          }
          if (
            requestId !== undefined &&
            !(await waitsIn(tx, actor.tenantId, run.id, requestId))
          ) {
            return record.value;
          }
          const latest = await tx.get<{ runId: string }>(place);
          const last = await sinceIn(tx, record.value, actor.tenantId, latest);
          if (last !== undefined) {
            await tx.put(
              key,
              { ...record.value, next: last.id } satisfies Run,
              record.revision,
            );
            return last;
          }
          const following = { ...begun, id: randomUUID() } as unknown as R;
          if (latest?.value.runId === run.id) {
            await tx.put(place, { runId: following.id }, latest.revision);
          }
          await tx.put(
            key,
            { ...record.value, next: following.id } satisfies Run,
            record.revision,
          );
          await tx.put(runKey(actor.tenantId, following.id), following, null);
          return following;
        });
      } catch (error) {
        if (!(error instanceof PersistenceConflict)) throw error;
      }
    }
  };

  /**
   * What a page has chosen for the request that is open, or an answer for a page
   * that is behind.
   */
  const chosen = async (
    admitted: A,
    choice: { readonly requestId: string; readonly action: string },
  ): Promise<
    | Response
    | {
        readonly open: Awaiting;
        readonly action: InterfaceSpec["actions"][number];
      }
  > => {
    const open = await goOnSoon(admitted);
    if (!waitsFor(open, choice.requestId)) return json(admitted.run.id, open);
    const action = open.request.interface.actions.find(
      ({ id }) => id === choice.action,
    );
    if (action === undefined) throw new AuthorizationError("invalid_request");
    return { open, action };
  };

  /** The state of the hand-off for this request. It has one, however often. */
  const stateFor = async (
    { actor, run }: A,
    requestId: string,
    operator: string,
  ): Promise<string> => {
    const key = runKey(actor.tenantId, run.id);
    for (;;) {
      try {
        return await store.transaction(async (tx) => {
          const record = await tx.get<R>(key);
          if (record === undefined) throw denied();
          const { handOff } = record.value;
          if (handOff?.requestId === requestId) return handOff.state;
          const state = randomBytes(32).toString("base64url");
          await tx.put(
            key,
            { ...record.value, handOff: { requestId, state } } satisfies Run,
            record.revision,
          );
          await tx.put(
            handOffKey(actor.tenantId, state),
            {
              schemaVersion: 1,
              runId: run.id,
              requestId,
              operator,
            } satisfies HandOff,
            null,
          );
          return state;
        });
      } catch (error) {
        if (!(error instanceof PersistenceConflict)) throw error;
      }
    }
  };

  /**
   * Keeps what `state` stands for, where each visit to a provider has one of its
   * own. A return by any of them is for the same request, which is taken once.
   */
  const keepHandOff = async <H extends HandOff>(
    { actor }: A,
    state: string,
    handOff: H,
  ): Promise<void> => {
    await store.transaction((tx) =>
      tx.put(handOffKey(actor.tenantId, state), handOff, null),
    );
  };

  /** The hand-off the return is from, or nothing where there never was one. */
  const handOffOf = async <H extends HandOff = HandOff>(
    actor: ActorContext,
    url: URL,
  ): Promise<H | undefined> => {
    const state = only(url, "state");
    if (state === undefined || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
      return undefined;
    }
    const key = handOffKey(actor.tenantId, state);
    return (await store.transaction((tx) => tx.get<H>(key)))?.value;
  };

  /** Answers a request for a path under `family.path`. */
  const http = async (
    request: Request,
    routes: Routes<A>,
  ): Promise<Response> => {
    const { origin, identity, maxBytes = 4096 } = family;
    assertRequestBoundary(request, { origin, maxBytes });
    const actor = await authenticatedActor(request, identity);
    requirePerson(actor);
    await reserveRequest(store, actor);
    const url = new URL(request.url);
    const path = url.pathname;
    const { method } = request;
    if (path === `${family.path}runs`) {
      return method === "POST"
        ? routes.begin(actor, request)
        : unavailable(405);
    }
    const comesBack = Object.hasOwn(routes.returns, path)
      ? routes.returns[path]
      : undefined;
    if (comesBack !== undefined) {
      return method === "GET" ? comesBack(actor, url) : unavailable(405);
    }
    const [, runId, part] =
      /^\/runs\/([0-9a-f-]{36})(?:\/(human|answer))?$/.exec(
        path.slice(family.path.length - 1),
      ) ?? [];
    if (runId === undefined) return unavailable(404);
    if (method !== (part === "answer" ? "POST" : "GET")) {
      return unavailable(405);
    }
    const admitted = await admit(actor, await current(actor.tenantId, runId));
    if (part === "answer") return routes.answered(admitted, request);
    if (part === "human") return routes.human(admitted);
    return routes.state(admitted);
  };

  const wake: Wake = async ({ tenantId, subjectId }, input) => {
    const run = await read(tenantId, input.runId);
    if (run === undefined) return false;
    if (run.subjectId !== subjectId) throw denied();
    // The run goes on for the person, under the session that began it.
    const actor: ActorContext = {
      tenantId,
      subjectId,
      sessionId: run.sessionId,
      actorKind: "system",
      capabilities: ["executor"],
    };
    // A run whose configuration is gone goes on for nobody, so its moments
    // pass. The person who asks for a connection then gets another run.
    const current = await family.isCurrent(actor, run).catch((error) => {
      // The host may allow it again.
      if (error instanceof AuthorizationError) throw new DeliverLater();
      throw error;
    });
    if (!current) {
      await family.lapsed?.(actor, run);
      return true;
    }
    await wakeRuns(store, tenantId, async () => {
      const admitted = await stillAdmitted(actor, run);
      if (admitted !== undefined) return goOn(admitted);
      await family.lapsed?.(actor, run);
      throw new DeliverLater();
    })(input);
    return true;
  };

  return {
    admit,
    begin,
    chosen,
    current,
    goOn,
    goOnSoon,
    handOffOf,
    handOver,
    http,
    inUse,
    json,
    keepHandOff,
    lastOf,
    latestKey,
    read,
    says,
    stateFor,
    wake,
  };
}
