/**
 * The GitHub connection on the kernel, for a browser.
 *
 * A run belongs to the browser session that began it. Nobody else reads it,
 * answers it or comes back to it from GitHub. Each hand-off to GitHub has a
 * random `state`, kept for one request of one run. What comes back with it is
 * told to the run as an outcome the host observed, for that request, so the
 * kernel takes it once and only while the request is open. What a page sends is
 * the name of an action and no more.
 *
 * What a person makes (the app, the installation, the token) is in a vault of
 * their own, so their next run finds it. A run that is there already has looked
 * before. One that would have the person make an app where there is one by now
 * hands over to a new run, and whoever asks for the old one gets the new one.
 * Only one of a person's runs trades a code at a time, and it does so only where
 * there is no app: a run that comes to that step later takes the app there is.
 *
 * Where the host names no account, the person does, and what they make is kept
 * for each account. The name they gave is for the runs of one session. It holds
 * until a run ends on what the person or GitHub said of that account, or the host
 * no longer allows it. Then the next run asks for a name again.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import {
  githubAppAccess,
  type GitHubAppCredentials,
  type GitHubTarget,
} from "../../kernel/flows/github-app.js";
import {
  advance,
  JournalConflict,
  LEASE_MS,
  type HumanAnswer,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import {
  storeJournal,
  storeVault,
  WAKE_TASK,
  wakeRuns,
} from "../../kernel/store/index.js";
import { agentMayAnswer } from "../../kernel/ui/agent.js";
import {
  assertRequestBoundary,
  boundedJson,
  reserveRequest,
} from "../authorization.js";
import type { RunRecord } from "../commands.js";
import type { GitHubAppConfiguration } from "../github.js";
import {
  authenticatedActor,
  AuthorizationError,
  requireCapability,
  type HostIdentityAdapter,
} from "../identity.js";
import {
  PersistenceConflict,
  type AsyncCeremonyStore,
  type RecordKey,
} from "../persistence/index.js";
import {
  githubOperators,
  type GitHubCalls,
  type GitHubOperators,
} from "./github.js";
import { attention, manifestPage, PRIVATE_HEADERS, redirect } from "./pages.js";
import { githubFacts, LOGIN, sameLogin } from "./probes.js";

export const KERNEL_GITHUB_PATH = "/api/v1/kernel/github/";
const RUNS = `${KERNEL_GITHUB_PATH}runs`;
const MANIFEST_RETURN = `${KERNEL_GITHUB_PATH}manifest-return`;
/** An app has one such address at GitHub for good, so both paths share it. */
const INSTALLATION_RETURN = "/api/v1/teaching/github/installation-return";

/** How long an answer waits for another caller to let go of the run. */
const PATIENCE_MS = 5_000;
const AGAIN_MS = 50;

export interface KernelGitHubOptions {
  readonly store: AsyncCeremonyStore;
  readonly identity: HostIdentityAdapter;
  readonly origin: string;
  readonly environment: string;
  /** The one account the host connects. Without it the person names one. */
  readonly account?: string | undefined;
  readonly calls: GitHubCalls;
  /** Where the person goes on after GitHub. */
  returnUrl(runId: string): string;
  configuration(actor: ActorContext): Promise<{
    readonly configurationVersion: string;
    readonly app?: GitHubAppConfiguration | undefined;
  }>;
  /**
   * The host's policy, asked before anything is done for a run. `target` in the
   * record is empty until the person has named the account.
   */
  authorize(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<boolean>;
  /** Whether the person may name this account. Without it they may name none. */
  allowTarget?(actor: ActorContext, login: string): Promise<boolean>;
}

type Deliver = (input: { runId: string; deliveryId: string }) => Promise<void>;

export interface KernelGitHub {
  /** Answers a request for a path under `KERNEL_GITHUB_PATH`. */
  http(request: Request): Promise<Response>;
  /**
   * Takes the return from an installation, or answers nothing where its state
   * is none of a run of the kernel. The caller has checked that `actor` is a
   * person who may run something.
   */
  installationReturn(
    actor: ActorContext,
    url: URL,
  ): Promise<Response | undefined>;
  /** What `deliverContinuations` wakes the runs of this subject with. */
  wakes(actor: ActorContext): ReadonlyMap<string, Deliver>;
}

/** Whose a run is, and what it was begun under. Kept beside its journal. */
interface Run {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly subjectId: string;
  readonly sessionId: string;
  readonly configurationVersion: string;
  /** Under what the account is kept that the person names for this run. */
  readonly choice: string;
  /** The hand-off for the request that was open when a page was last asked for. */
  readonly handOff?: { readonly requestId: string; readonly state: string };
  /** The run that goes on in place of this one. */
  readonly next?: string;
}

/** Kept with what the person has made, while one of their runs trades a code. */
interface Trade {
  readonly runId: string;
  readonly id: string;
}
const TRADE = "#trade";
/** The account the person named for their last connection, kept beside it. */
const CONNECTED = "#connected";
/** What is of one account, where a person may name several. */
const OF_ACCOUNT: ReadonlySet<string> = new Set([
  "app",
  "installation",
  "token",
]);

type Place = "registerApp" | "installApp";

/** What the `state` of a hand-off stands for. */
interface HandOff {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly requestId: string;
  readonly operator: Place;
}

/** A run its caller may go on with, and what that takes. */
interface Admitted {
  readonly actor: ActorContext;
  readonly run: Run;
  readonly app?: GitHubAppConfiguration | undefined;
}

type Awaiting = Extract<RunStatus, { readonly status: "awaiting" }>;

const digest = (...parts: readonly unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const runKey = (tenant: string, runId: string): RecordKey => ({
  tenant,
  kind: "session",
  id: `kernel-github-run:${runId}`,
});
/** Names the last run this session began. */
const latestKey = (actor: ActorContext): RecordKey => ({
  tenant: actor.tenantId,
  kind: "session",
  id: `kernel-github-latest:${digest(actor.subjectId, actor.sessionId)}`,
});
const handOffKey = (tenant: string, state: string): RecordKey => ({
  tenant,
  kind: "handoff",
  id: `kernel-github:${digest(state)}`,
});

/** The one value a query has under `name`, or nothing. */
const only = (url: URL, name: string): string | undefined => {
  const [value, ...more] = url.searchParams.getAll(name);
  return more.length === 0 ? value : undefined;
};

const beginSchema = z.strictObject({});
const answerSchema = z.strictObject({
  requestId: z.string().min(1).max(300),
  action: z.string().min(1).max(100),
  fields: z.strictObject({ login: z.string().max(200).optional() }).optional(),
});

const credentialsOf = (app: GitHubAppConfiguration): GitHubAppCredentials => ({
  appId: app.id,
  slug: app.slug,
  privateKey: app.pem,
});

const denied = (): AuthorizationError => new AuthorizationError("denied");

const requirePerson = (actor: ActorContext): void => {
  if (actor.actorKind !== "human") throw denied();
  requireCapability(actor, "executor");
};

/** The most characters each shown value takes, for the layout of the page. */
const longestOf = (
  shows: Readonly<Record<string, unknown>>,
): Readonly<Record<string, number>> => {
  const facts: Readonly<Record<string, { readonly longest?: number }>> =
    githubAppAccess.facts;
  return Object.fromEntries(
    Object.keys(shows).flatMap((name) => {
      const longest = facts[name]?.longest;
      return longest === undefined ? [] : [[name, longest]];
    }),
  );
};

const json = (runId: string, status: RunStatus): Response =>
  Response.json(
    {
      ...status,
      ...(status.status === "awaiting"
        ? {
            request: {
              ...status.request,
              longest: longestOf(status.request.shows),
              agentAnswers: agentMayAnswer(
                githubAppAccess,
                status.request.operator,
              ),
            },
          }
        : {}),
      runId,
    },
    { headers: PRIVATE_HEADERS },
  );

const unavailable = (status: 404 | 405): Response =>
  Response.json({ error: "unavailable" }, { status, headers: PRIVATE_HEADERS });

const waitsFor = (status: RunStatus, requestId: string): status is Awaiting =>
  status.status === "awaiting" && status.request.requestId === requestId;

export function createKernelGitHub(options: KernelGitHubOptions): KernelGitHub {
  const { store, origin, account } = options;

  /**
   * What the person has made, for all their runs. Only the code of a new app is
   * kept for each session, whose runs come one after the other: the return of
   * one session does not replace the code that another one is about to trade.
   *
   * Where the person names the account, two of their sessions may name two. So the
   * name and the code are kept for each choice, and the rest for each account.
   */
  const vaultOf = ({ actor, run }: Admitted): Vault => {
    const shared = storeVault(store, {
      tenant: actor.tenantId,
      vault: JSON.stringify([
        githubAppAccess.id,
        run.subjectId,
        run.configurationVersion,
        account?.toLowerCase() ?? null,
      ]),
    });
    const chosen = `target:${run.choice}`;
    const own = async (name: string): Promise<string> => {
      if (account !== undefined) {
        return name === "manifestCode"
          ? `${name}:${digest(run.sessionId)}`
          : name;
      }
      if (name === "target") return chosen;
      if (name === "manifestCode") return `${name}:${run.choice}`;
      if (!OF_ACCOUNT.has(name)) return name;
      const target = (await shared.get(chosen)) as GitHubTarget | undefined;
      return `${name}:${target?.login.toLowerCase() ?? ""}`;
    };
    return {
      get: async (name) => shared.get(await own(name)),
      version: async (name) => shared.version(await own(name)),
      put: async (name, value, over) =>
        shared.put(await own(name), value, over),
      delete: async (name, over) => shared.delete(await own(name), over),
    };
  };
  const targetOf = async (admitted: Admitted) =>
    (await vaultOf(admitted).get("target")) as GitHubTarget | undefined;
  const factsOf = ({ actor, app }: Admitted) =>
    githubFacts(
      {
        account,
        app: app && credentialsOf(app),
        allows: async (login) =>
          (await options.allowTarget?.(actor, login)) ?? false,
      },
      options.calls,
    );

  const read = async (tenant: string, runId: string) =>
    (await store.transaction((tx) => tx.get<Run>(runKey(tenant, runId))))
      ?.value;

  /** The run of this name, or the one that goes on in its place by now. */
  const current = async (
    tenant: string,
    runId: string,
  ): Promise<Run | undefined> => {
    const run = await read(tenant, runId);
    return run?.next === undefined ? run : current(tenant, run.next);
  };

  /** Whether the host lets the actor have this run on `login`. */
  const permits = ({ actor, run }: Admitted, login: string): Promise<boolean> =>
    options.authorize(
      actor,
      {
        id: run.id,
        subjectId: run.subjectId,
        sessionId: run.sessionId,
        status: "active",
        provider: "github",
        profile: "github-app",
        target: login,
        origin,
        environment: options.environment,
        configurationVersion: run.configurationVersion,
        nodes: [],
        inputs: {},
      },
      githubAppAccess.id,
    );

  /** Refuses a run that is not the actor's, or that the host does not allow. */
  const admit = async (
    actor: ActorContext,
    run: Run | undefined,
  ): Promise<Admitted> => {
    if (
      run === undefined ||
      run.subjectId !== actor.subjectId ||
      run.sessionId !== actor.sessionId
    ) {
      throw denied();
    }
    const { configurationVersion, app } = await options.configuration(actor);
    // What a run was begun under may not change below it.
    if (configurationVersion !== run.configurationVersion) throw denied();
    const admitted = { actor, run, app };
    const login = account ?? (await targetOf(admitted))?.login ?? "";
    if (!(await permits(admitted, login))) throw denied();
    return admitted;
  };

  /**
   * Whether the person has an app that GitHub knows and the connection can use,
   * whichever run made it. Rejects where GitHub does not say.
   */
  const holdsApp = async (admitted: Admitted): Promise<boolean> => {
    const vault = vaultOf(admitted);
    if ((await vault.get("app")) === undefined) return false;
    const { app } = factsOf(admitted).probes;
    return (await app({ read: (fact) => vault.get(fact) })).held;
  };

  /**
   * The version `TRADE` has while no other run of the person trades a code, or
   * nothing where one still does after a while. A caller trades under the lease
   * of its run, so a trade whose run is free to take has lost its caller.
   */
  const noTrade = async (
    { actor, run }: Admitted,
    vault: Vault,
  ): Promise<string | undefined> => {
    const until = performance.now() + PATIENCE_MS;
    for (;;) {
      const over = await vault.version(TRADE);
      const trade = (await vault.get(TRADE)) as Trade | undefined;
      if (trade === undefined || trade.runId === run.id) return over;
      const other = storeJournal(store, {
        tenant: actor.tenantId,
        runId: trade.runId,
      });
      const free = await other.hold?.(randomUUID());
      if (free !== undefined) {
        await free.release();
        return over;
      }
      if (performance.now() >= until) return undefined;
      await delay(AGAIN_MS);
    }
  };

  /**
   * Does `work` as the only trade of the person, or answers nothing where
   * another one is out for long.
   */
  const alone = async <T>(
    admitted: Admitted,
    work: () => Promise<T>,
  ): Promise<T | undefined> => {
    const vault = vaultOf(admitted);
    const mine: Trade = { runId: admitted.run.id, id: randomUUID() };
    for (;;) {
      const over = await noTrade(admitted, vault);
      if (over === undefined) return undefined;
      if (await vault.put(TRADE, mine, over)) break;
    }
    try {
      return await work();
    } finally {
      const end = async (): Promise<void> => {
        const over = await vault.version(TRADE);
        const trade = (await vault.get(TRADE)) as Trade | undefined;
        if (trade?.id === mine.id) await vault.delete(TRADE, over);
      };
      // One that is left is over once its run is free.
      await end().catch(() => undefined);
    }
  };

  /** Those whose code was not traded, as the person had an app by then. */
  const spared = new WeakSet<Admitted>();

  /**
   * Trades the code where the person has no app, and otherwise takes the app
   * there is. The app is kept before another run may trade, so the look,
   * the trade and the keeping are one step to all runs of the person.
   */
  const convertManifest =
    (
      admitted: Admitted,
      trade: GitHubOperators["convertManifest"],
    ): GitHubOperators["convertManifest"] =>
    async (context) => {
      const vault = vaultOf(admitted);
      const existing = async () => ({
        outcome: "converted" as const,
        values: { app: (await vault.get("app")) as GitHubAppCredentials },
      });
      const done = await alone(admitted, async () => {
        const over = await vault.version("app");
        let exists: boolean;
        try {
          exists = await holdsApp(admitted);
        } catch {
          return { outcome: "unavailable" as const };
        }
        if (exists) {
          spared.add(admitted);
          return existing();
        }
        const traded = await trade(context);
        if (traded.outcome !== "converted") return traded;
        // A caller that was given up on may find another app here by now. If
        // the store fails, the run is still to keep the app itself.
        const kept = await vault
          .put("app", traded.values.app, over)
          .catch(() => true);
        return kept || (await vault.get("app")) === undefined
          ? traded
          : existing();
      });
      // Nothing was asked of GitHub. By then the other trade is over.
      return done ?? { outcome: "unavailable", retryAfter: LEASE_MS };
    };

  /** Keeps the account the person named, once there is a connection to it. */
  const remember = async (admitted: Admitted): Promise<void> => {
    if (account !== undefined) return;
    const vault = vaultOf(admitted);
    const target = (await vault.get("target")) as GitHubTarget | undefined;
    const last = (await vault.get(CONNECTED)) as GitHubTarget | undefined;
    if (target !== undefined && target.login !== last?.login) {
      await vault.put(CONNECTED, target);
    }
  };

  const goOn = async (
    admitted: Admitted,
    answer?: HumanAnswer,
  ): Promise<RunStatus> => {
    const { actor, run } = admitted;
    const operators = githubOperators(options.calls);
    try {
      const status = await advance(
        githubAppAccess,
        {
          runId: run.id,
          journal: storeJournal(store, {
            tenant: actor.tenantId,
            runId: run.id,
            subjectId: run.subjectId,
          }),
          vault: vaultOf(admitted),
          adapters: {
            probes: factsOf(admitted).probes,
            operators: {
              ...operators,
              convertManifest: convertManifest(
                admitted,
                operators.convertManifest,
              ),
            },
          },
        },
        answer,
      );
      if (status.status === "success") await remember(admitted);
      return status;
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
    admitted: Admitted,
    answer?: HumanAnswer,
  ): Promise<RunStatus> => {
    const until = performance.now() + PATIENCE_MS;
    for (;;) {
      const status = await goOn(admitted, answer);
      if (status.status !== "busy" || performance.now() >= until) return status;
      await delay(AGAIN_MS);
    }
  };

  /** Whether a run ended on what was said of the account it was for. */
  const endsChoice = (status: RunStatus): boolean => {
    if (status.status !== "failed") return false;
    const { failure } = status;
    return (
      failure.kind === "terminal" ||
      (failure.kind === "unreachable" &&
        failure.blocked.some(({ operator }) => operator === "registerApp"))
    );
  };

  /** Has the first run of a session go on with the person's last connection. */
  const recall = async (admitted: Admitted): Promise<void> => {
    if (account !== undefined) return;
    const vault = vaultOf(admitted);
    const target = (await vault.get(CONNECTED)) as GitHubTarget | undefined;
    // An account the host refuses by now is not taken up again.
    if (target !== undefined && (await permits(admitted, target.login))) {
      await vault.put("target", target);
    }
  };

  /** The actor's run, or nothing where the host allows it no longer. */
  const stillAdmitted = async (
    actor: ActorContext,
    run: Run,
  ): Promise<Admitted | undefined> => {
    try {
      return await admit(actor, run);
    } catch (error) {
      if (error instanceof AuthorizationError) return undefined;
      throw error;
    }
  };

  const begin = async (actor: ActorContext): Promise<Response> => {
    const key = latestKey(actor);
    for (;;) {
      const { configurationVersion } = await options.configuration(actor);
      const latest = await store.transaction((tx) =>
        tx.get<{ runId: string }>(key),
      );
      const last = latest && (await read(actor.tenantId, latest.value.runId));
      let choice: string | undefined;
      if (last?.configurationVersion === configurationVersion) {
        // The host may refuse only the account of that run, and allow another.
        // Where it refuses the person, it refuses the new run below as well.
        const admitted = await stillAdmitted(actor, last);
        const status = admitted && (await goOn(admitted));
        if (status !== undefined) {
          if (status.status !== "success" && status.status !== "failed") {
            return json(last.id, status);
          }
          if (!endsChoice(status)) choice = last.choice;
        }
      }
      const run: Run = {
        schemaVersion: 1,
        id: randomUUID(),
        subjectId: actor.subjectId,
        sessionId: actor.sessionId,
        configurationVersion,
        choice: choice ?? randomUUID(),
      };
      const admitted = await admit(actor, run);
      if (last?.configurationVersion !== configurationVersion) {
        await recall(admitted);
      }
      try {
        await store.transaction(async (tx) => {
          await tx.put(key, { runId: run.id }, latest?.revision ?? null);
          await tx.put(runKey(actor.tenantId, run.id), run, null);
        });
      } catch (error) {
        // This session has just begun a run elsewhere, and that is the one.
        if (error instanceof PersistenceConflict) continue;
        throw error;
      }
      return json(run.id, await goOn(admitted));
    }
  };

  /** Has a new run go on in place of this one, and answers the new one. */
  const handOver = async ({ actor, run }: Admitted): Promise<Run> => {
    const key = runKey(actor.tenantId, run.id);
    for (;;) {
      try {
        return await store.transaction(async (tx) => {
          const record = await tx.get<Run>(key);
          if (record === undefined) throw denied();
          const { handOff: _, next, ...begun } = record.value;
          if (next !== undefined) {
            const there = await tx.get<Run>(runKey(actor.tenantId, next));
            if (there === undefined) throw denied();
            return there.value;
          }
          const following: Run = { ...begun, id: randomUUID() };
          const place = latestKey(actor);
          const latest = await tx.get<{ runId: string }>(place);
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

  /** The account the person named, if the host allows it and GitHub has it. */
  const chosenTarget = async (
    admitted: Admitted,
    login: string,
  ): Promise<GitHubTarget> => {
    const { actor } = admitted;
    const allowed = async (name: string): Promise<boolean> =>
      (account === undefined
        ? ((await options.allowTarget?.(actor, name)) ?? false)
        : sameLogin(name, account)) && (await permits(admitted, name));
    // GitHub is asked only about an account the host allows.
    if (!LOGIN.test(login) || !(await allowed(login))) throw denied();
    const target = await factsOf(admitted).account(login);
    if (target === undefined || !(await allowed(target.login))) throw denied();
    return target;
  };

  const answered = async (
    admitted: Admitted,
    request: Request,
  ): Promise<Response> => {
    const body = answerSchema.parse(await boundedJson(request, 4096));
    const { requestId } = body;
    const open = await goOnSoon(admitted);
    // The page is behind. It gets what there is now.
    if (!waitsFor(open, requestId)) return json(admitted.run.id, open);
    const { operator } = open.request;
    const action = open.request.interface.actions.find(
      ({ id }) => id === body.action,
    );
    if (action === undefined) throw new AuthorizationError("invalid_request");
    let values: Readonly<Record<string, unknown>> | undefined;
    if (operator === "chooseTarget" && action.outcome === "chosen") {
      values = {
        target: await chosenTarget(admitted, body.fields?.login?.trim() ?? ""),
      };
    } else if (action.leavesPage) {
      // It is done at GitHub, and the return from there says that it was.
      throw new AuthorizationError("invalid_request");
    }
    const status = await goOnSoon(admitted, {
      requestId,
      action: action.id,
      ...(values ? { values } : {}),
    });
    // The run looked for an app before the account was named. A new one finds
    // what the person has made for it. If GitHub does not say now, the page that
    // hands them over asks again.
    if (
      operator === "chooseTarget" &&
      status.status === "awaiting" &&
      status.request.operator === "registerApp" &&
      (await holdsApp(admitted).catch(() => false))
    ) {
      const next = await admit(admitted.actor, await handOver(admitted));
      return json(next.run.id, await goOnSoon(next));
    }
    return json(admitted.run.id, status);
  };

  /** The state of the hand-off for this request. It has one, however often. */
  const stateFor = async (
    { actor, run }: Admitted,
    requestId: string,
    operator: Place,
  ): Promise<string> => {
    const key = runKey(actor.tenantId, run.id);
    for (;;) {
      try {
        return await store.transaction(async (tx) => {
          const record = await tx.get<Run>(key);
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

  const inUse = (runId: string): Response =>
    attention(
      "The connection is busy. Load this page again in a moment.",
      options.returnUrl(runId),
    );

  const silent = (runId: string): Response =>
    attention(
      "GitHub did not answer. Load this page again in a moment.",
      options.returnUrl(runId),
      503,
    );

  const human = async (admitted: Admitted): Promise<Response> => {
    const { run } = admitted;
    const back = () => redirect(options.returnUrl(run.id));
    const status = await goOnSoon(admitted);
    if (status.status === "busy") return inUse(run.id);
    if (status.status !== "awaiting") return back();
    const { requestId, operator, shows } = status.request;
    if (operator === "registerApp") {
      // Another run of the person may have made the app since this one looked.
      let exists: boolean;
      try {
        exists = await holdsApp(admitted);
      } catch {
        return silent(run.id);
      }
      if (exists) {
        const { id } = await handOver(admitted);
        return redirect(options.returnUrl(id));
      }
      return manifestPage({
        target: shows.target as GitHubTarget,
        state: await stateFor(admitted, requestId, operator),
        origin,
        redirectUrl: origin + MANIFEST_RETURN,
        setupUrl: origin + INSTALLATION_RETURN,
      });
    }
    if (operator !== "installApp") return back();
    const app = (await vaultOf(admitted).get("app")) as
      GitHubAppCredentials | undefined;
    // At the address of an app that is gone the person would find nothing. Where
    // GitHub does not say, they go there.
    if (app === undefined || !(await holdsApp(admitted).catch(() => true))) {
      await goOnSoon(admitted, { requestId, outcome: "appMissing" });
      return back();
    }
    const install = new URL(
      `/apps/${encodeURIComponent(app.slug)}/installations/new`,
      "https://github.com",
    );
    const state = await stateFor(admitted, requestId, operator);
    install.searchParams.set("state", state);
    return redirect(install.href);
  };

  /** The hand-off the return is from, or nothing where there never was one. */
  const handOffOf = async (
    actor: ActorContext,
    url: URL,
  ): Promise<HandOff | undefined> => {
    const state = only(url, "state");
    if (state === undefined || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
      return undefined;
    }
    const key = handOffKey(actor.tenantId, state);
    return (await store.transaction((tx) => tx.get<HandOff>(key)))?.value;
  };

  /**
   * Goes on with the run by what `observe` makes of the return, if the request
   * the return is for is open. `observe` answers nothing where the host cannot
   * confirm what the return says, and then nothing is told to the run. Nor is it
   * where `observe` has an answer for the person instead.
   *
   * An installation outlives the request it was asked for in. Where that one is
   * over and the run asks for an installation again, the return is taken for the
   * request there is now: GitHub confirms the installation either way.
   */
  const returned = async (
    actor: ActorContext,
    handOff: HandOff,
    observe: (
      admitted: Admitted,
      late: boolean,
    ) => Promise<
      | { outcome: string; values?: Readonly<Record<string, unknown>> }
      | Response
      | undefined
    >,
  ): Promise<Response> => {
    const run = await current(actor.tenantId, handOff.runId);
    const admitted = await admit(actor, run);
    const runId = admitted.run.id;
    const back = options.returnUrl(runId);
    const open = await goOnSoon(admitted);
    if (open.status === "busy") return inUse(runId);
    if (open.status !== "awaiting") return redirect(back);
    const { requestId, operator } = open.request;
    const late = requestId !== handOff.requestId;
    // Taken before, or closed by its deadline or the person.
    if (late && !(operator === "installApp" && handOff.operator === operator)) {
      return redirect(back);
    }
    let seen: Awaited<ReturnType<typeof observe>>;
    try {
      seen = await observe(admitted, late);
    } catch {
      return silent(runId);
    }
    if (seen instanceof Response) return seen;
    const status = seen && (await goOnSoon(admitted, { requestId, ...seen }));
    if (status?.status === "busy") return inUse(runId);
    return status === undefined || waitsFor(status, requestId)
      ? attention(
          "GitHub does not confirm what this return says, so nothing was taken from it.",
          back,
        )
      : redirect(back);
  };

  const manifestReturn = async (
    actor: ActorContext,
    url: URL,
  ): Promise<Response> => {
    const code = only(url, "code");
    const handOff = await handOffOf(actor, url);
    if (
      handOff?.operator !== "registerApp" ||
      code === undefined ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(code)
    ) {
      throw denied();
    }
    const notUsed = (runId: string): Response =>
      attention(
        "This connection has a GitHub App already and goes on with that one. The app you have just created is not used, and you can delete it at GitHub.",
        options.returnUrl(runId),
      );
    let taken: Admitted | undefined;
    const response = await returned(actor, handOff, async (admitted) => {
      const { run } = admitted;
      // While another run trades its code, this one is kept for later.
      const vault = vaultOf(admitted);
      if ((await noTrade(admitted, vault)) === undefined) {
        return inUse(run.id);
      }
      if (!(await holdsApp(admitted))) {
        taken = admitted;
        return { outcome: "created", values: { manifestCode: code } };
      }
      // This return may have come twice, and the app be the one it was for.
      if (!waitsFor(await goOnSoon(admitted), handOff.requestId)) {
        return redirect(options.returnUrl(run.id));
      }
      // The app another run has made is in use, and this one would replace it.
      return notUsed((await handOver(admitted)).id);
    });
    // Another run may have made its app since the look above.
    return taken !== undefined && spared.has(taken)
      ? notUsed(taken.run.id)
      : response;
  };

  const installationReturn: KernelGitHub["installationReturn"] = async (
    actor,
    url,
  ) => {
    const handOff = await handOffOf(actor, url);
    if (handOff === undefined) return undefined;
    if (handOff.operator !== "installApp") throw denied();
    return returned(actor, handOff, async (admitted, late) => {
      // An owner has to approve it first: there is no installation yet. Only the
      // address says so, which is no answer to a request it was not made for.
      if (only(url, "setup_action") === "request") {
        return late ? undefined : { outcome: "approvalRequested" };
      }
      const claimed = only(url, "installation_id") ?? "";
      if (!/^[1-9][0-9]{0,14}$/.test(claimed)) return undefined;
      const vault = vaultOf(admitted);
      const app = (await vault.get("app")) as GitHubAppCredentials | undefined;
      const target = await targetOf(admitted);
      if (app === undefined || target === undefined) return undefined;
      // Anybody can write a number into an address, so GitHub is asked.
      const installation = await factsOf(admitted).installation(
        app,
        target,
        Number(claimed),
      );
      return installation && { outcome: "installed", values: { installation } };
    });
  };

  const http: KernelGitHub["http"] = async (request) => {
    assertRequestBoundary(request, { origin, maxBytes: 4096 });
    const actor = await authenticatedActor(request, options.identity);
    requirePerson(actor);
    await reserveRequest(store, actor);
    const url = new URL(request.url);
    const path = url.pathname;
    const { method } = request;
    if (path === RUNS) {
      if (method !== "POST") return unavailable(405);
      beginSchema.parse(await boundedJson(request, 1024));
      return begin(actor);
    }
    if (path === MANIFEST_RETURN) {
      return method === "GET" ? manifestReturn(actor, url) : unavailable(405);
    }
    const [, runId, part] =
      /^\/runs\/([0-9a-f-]{36})(?:\/(human|answer))?$/.exec(
        path.slice(KERNEL_GITHUB_PATH.length - 1),
      ) ?? [];
    if (runId === undefined) return unavailable(404);
    if (method !== (part === "answer" ? "POST" : "GET")) {
      return unavailable(405);
    }
    const admitted = await admit(actor, await current(actor.tenantId, runId));
    if (part === "answer") return answered(admitted, request);
    if (part === "human") return human(admitted);
    return json(admitted.run.id, await goOn(admitted));
  };

  const wakes: KernelGitHub["wakes"] = ({ tenantId, subjectId }) => {
    const deliver: Deliver = async (input) => {
      const run = await read(tenantId, input.runId);
      if (run?.subjectId !== subjectId) throw denied();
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
      const { configurationVersion } = await options.configuration(actor);
      if (configurationVersion !== run.configurationVersion) return;
      await wakeRuns(store, tenantId, async () =>
        goOn(await admit(actor, run)),
      )(input);
    };
    return new Map([[WAKE_TASK, deliver]]);
  };

  return { http, installationReturn, wakes };
}
