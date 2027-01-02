/**
 * The GitHub connection on the kernel, for a browser.
 *
 * What its runs have in common with the runs of other connections is in `runs.ts`:
 * whose they are, how a hand-off is kept, and how one hands over to another.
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
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import {
  githubAppAccess,
  type GitHubAppCredentials,
  type GitHubTarget,
} from "../../kernel/flows/github-app.js";
import {
  advance,
  LEASE_MS,
  type Held,
  type HumanAnswer,
  type Journal,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import { sameKept } from "../../kernel/run.js";
import { storeJournal, storeVault } from "../../kernel/store/index.js";
import { boundedJson } from "../authorization.js";
import type { RunRecord } from "../commands.js";
import type { GitHubAppConfiguration } from "../github.js";
import { AuthorizationError, type HostIdentityAdapter } from "../identity.js";
import type { AsyncCeremonyStore } from "../persistence/index.js";
import {
  githubOperators,
  type GitHubCalls,
  type GitHubOperators,
} from "./github.js";
import { manifestPage, redirect } from "./pages.js";
import { githubFacts, LOGIN, sameLogin } from "./probes.js";
import {
  alone,
  createRuns,
  denied,
  digest,
  noTrade,
  only,
  waitsFor,
  type Admitted,
  type EndsStep,
  type Family,
  type HandOff,
  type Run,
  type Wake,
} from "./runs.js";

export const KERNEL_GITHUB_PATH = "/api/v1/kernel/github/";
/** What `resolveGitHub` of the session's environment throws for a part of one. */
const INCOMPLETE = "incomplete-github-configuration";

const MANIFEST_RETURN = `${KERNEL_GITHUB_PATH}manifest-return`;
/** An app has one such address at GitHub for good, so both paths share it. */
const INSTALLATION_RETURN = "/api/v1/teaching/github/installation-return";

/** What the host has for an actor at one moment. */
export interface KernelGitHubConfiguration {
  readonly configurationVersion: string;
  readonly app?: GitHubAppConfiguration | undefined;
}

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
  configuration(actor: ActorContext): Promise<KernelGitHubConfiguration>;
  /**
   * The host's policy, asked before anything is done for a run. `target` in the
   * record is empty until the person has named the account.
   */
  authorize(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<boolean>;
  /**
   * What `configuration` and `authorize` say, of one moment. A host that has this is
   * asked neither of them about a run. Without it the two are asked one after the
   * other, and the configuration once more after the policy.
   */
  admission?(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<KernelGitHubConfiguration & { readonly allowed: boolean }>;
  /** Whether the person may name this account. Without it they may name none. */
  allowTarget?(actor: ActorContext, login: string): Promise<boolean>;
}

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
  readonly wake: Wake;
}

interface GitHubRun extends Run {
  /** Under what the account is kept that the person names for this run. */
  readonly choice: string;
}

/** The account the person named for their last connection, kept beside it. */
const CONNECTED = "#connected";
/**
 * What became of a code, for whichever run: `true` where it was sent to GitHub, or is
 * about to be, and `false` where it was given up. The first of them stays.
 */
const sentName = (code: string): string => `#sent:${digest(code)}`;
/**
 * Notes one of the two while `holds`, which is asked right before, and answers whether
 * it holds and it is that one that is noted.
 */
const notes = async (
  vault: Vault,
  code: string,
  isSent: boolean,
  holds: () => Promise<boolean> = async () => true,
): Promise<boolean> => {
  const name = sentName(code);
  for (;;) {
    const over = await vault.version(name);
    const noted = await vault.get(name);
    if (noted === !isSent || !(await holds())) return false;
    if (await vault.put(name, isSent, over)) return true;
  }
};
/** What is of one account, where a person may name several. */
const OF_ACCOUNT: ReadonlySet<string> = new Set([
  "app",
  "installation",
  "token",
]);

/** What it takes to go on with a run. */
interface AdmittedGitHub extends Admitted<GitHubRun> {
  readonly app?: GitHubAppConfiguration | undefined;
}

/** What one call of `advance` knows of the app it is about to keep. */
interface Got {
  /**
   * The version of `app` from before the look that led to the app this call has got,
   * until the end of the step names it.
   */
  over?: string | undefined;
  /** Whether GitHub has just given that app, and the trade has not kept it. */
  isNew?: true;
}

/** The step that a run was left in has ended, and it is not gone on with. */
class StepEnded extends Error {}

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
  const vaultOf = ({ actor, run }: Admitted<GitHubRun>): Vault => {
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
      stage: async (name, value, held) =>
        shared.stage(await own(name), value, held),
    };
  };
  const targetOf = async (admitted: Admitted<GitHubRun>) =>
    (await vaultOf(admitted).get("target")) as GitHubTarget | undefined;
  const factsOf = ({ actor, app }: AdmittedGitHub) =>
    githubFacts(
      {
        account,
        app: app && credentialsOf(app),
        allows: async (login) =>
          (await options.allowTarget?.(actor, login)) ?? false,
      },
      options.calls,
    );

  const recordOf = (run: GitHubRun, login: string): RunRecord => ({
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
  });
  const loginOf = async (admitted: Admitted<GitHubRun>): Promise<string> =>
    account ?? (await targetOf(admitted))?.login ?? "";

  /**
   * What the host has for this run on `login`, or nothing where it refuses the run or
   * has another configuration by now.
   */
  const allowedOn = async (
    { actor, run }: Admitted<GitHubRun>,
    login: string,
  ): Promise<KernelGitHubConfiguration | undefined> => {
    const asked = [actor, recordOf(run, login), githubAppAccess.id] as const;
    let now: KernelGitHubConfiguration;
    if (options.admission !== undefined) {
      const { allowed, ...configuration } = await options.admission(...asked);
      if (!allowed) return undefined;
      now = configuration;
    } else {
      // The policy may have said yes for another configuration, which the host has
      // moved on to since it was asked for this one.
      if (!(await options.authorize(...asked))) return undefined;
      now = await options.configuration(actor);
    }
    return now.configurationVersion === run.configurationVersion
      ? now
      : undefined;
  };
  const permits = async (
    admitted: AdmittedGitHub,
    login: string,
  ): Promise<boolean> => (await allowedOn(admitted, login)) !== undefined;

  /** What a run was begun under may not change below it. */
  const isCurrent = async (
    actor: ActorContext,
    run: GitHubRun,
  ): Promise<boolean> => {
    const { configurationVersion } =
      options.admission === undefined
        ? await options.configuration(actor)
        : await options.admission(
            actor,
            recordOf(run, await loginOf({ actor, run })),
            githubAppAccess.id,
          );
    return configurationVersion === run.configurationVersion;
  };

  /** The same for a wake-up, where no configuration is no longer that one. */
  const isStillCurrent = (actor: ActorContext, run: GitHubRun) =>
    isCurrent(actor, run).catch((error: unknown) => {
      if (error instanceof Error && error.message === INCOMPLETE) return false;
      throw error;
    });

  const admitRun = async (
    actor: ActorContext,
    run: GitHubRun,
  ): Promise<AdmittedGitHub> => {
    // A host that says both at once is asked once.
    if (options.admission === undefined && !(await isCurrent(actor, run))) {
      throw denied();
    }
    const login = await loginOf({ actor, run });
    const configuration = await allowedOn({ actor, run }, login);
    if (configuration === undefined) throw denied();
    return { actor, run, app: configuration.app };
  };

  const appOf = async (admitted: AdmittedGitHub) =>
    (await vaultOf(admitted).get("app")) as GitHubAppCredentials | undefined;

  /**
   * Whether GitHub knows this app of the person, and the connection can use it.
   * Rejects where GitHub does not say.
   */
  const isUsable = async (
    admitted: AdmittedGitHub,
    app: GitHubAppCredentials,
  ): Promise<boolean> => {
    const vault = vaultOf(admitted);
    const { held } = await factsOf(admitted).probes.app({
      read: async (fact) => (fact === "app" ? app : vault.get(fact)),
    });
    return held;
  };

  /** Whether the person has such an app, whichever run made it. */
  const holdsApp = async (admitted: AdmittedGitHub): Promise<boolean> => {
    const app = await appOf(admitted);
    return app !== undefined && isUsable(admitted, app);
  };

  /** Those whose code was not traded, as the person had an app by then. */
  const spared = new WeakSet<AdmittedGitHub>();

  /**
   * Keeps an app over what `over` is the version of, where nothing is there, or over
   * another one that GitHub does not know. Answers false where another one stays. An
   * app may itself be what was dropped, so it is not kept where GitHub says that it
   * does not know it. That is not asked of one that `isNew`, which GitHub has just given
   * and may not know yet. Where GitHub does not say whether it knows the app there,
   * that one stays, or with `isTriedAgain` this rejects.
   */
  const keepApp = async (
    admitted: AdmittedGitHub,
    app: GitHubAppCredentials,
    over: string,
    { isNew, isTriedAgain }: { isNew: boolean; isTriedAgain: boolean },
  ): Promise<boolean> => {
    const works = async (one: GitHubAppCredentials): Promise<boolean> => {
      try {
        return await isUsable(admitted, one);
      } catch (error) {
        if (isTriedAgain) throw error;
        return true;
      }
    };
    const vault = vaultOf(admitted);
    for (let read = over; !(await vault.put("app", app, read));) {
      read = await vault.version("app");
      const there = await appOf(admitted);
      if (there !== undefined && (await works(there))) return false;
      // No other one works. Where GitHub does not say, the next look finds out.
      if (!isNew && !(await works(app))) return false;
    }
    return true;
  };

  /**
   * Trades the code where the person has no app, and otherwise takes the app
   * there is. The app is kept before another run may trade, so the look,
   * the trade and the keeping are one step to all runs of the person. Where the
   * store fails to keep it, or GitHub does not say whether it knows another one that is
   * there, that step is over only once the run has ended its own, which keeps the app
   * too. `renew` is that of the lease of the run, and `got` is told what that end may
   * replace.
   */
  const convertManifest =
    (
      admitted: AdmittedGitHub,
      trade: GitHubOperators["convertManifest"],
      renew: () => Promise<void>,
      got: Got,
    ): GitHubOperators["convertManifest"] =>
    async (context) => {
      const vault = vaultOf(admitted);
      const existing = async () => ({
        outcome: "converted" as const,
        values: { app: (await appOf(admitted)) as GitHubAppCredentials },
      });
      const tradeOnce = async (leave: () => void) => {
        const over = await vault.version("app");
        let exists: boolean;
        try {
          exists = await holdsApp(admitted);
        } catch {
          return { outcome: "unavailable" as const };
        }
        got.over = over;
        if (exists) {
          spared.add(admitted);
          return existing();
        }
        // Once this is there, nobody is told any more that the app is not used. Where
        // somebody was, the code is as good as none.
        if (!(await notes(vault, context.values.manifestCode, true))) {
          return { outcome: "codeRejected" as const };
        }
        const traded = await trade(context);
        if (traded.outcome !== "converted") return traded;
        try {
          // A caller that was given up on may find another app here by now.
          const isKept = await keepApp(admitted, traded.values.app, over, {
            isNew: true,
            isTriedAgain: true,
          });
          return isKept ? traded : existing();
        } catch {
          got.isNew = true;
          leave();
          return traded;
        }
      };
      const ends = endsStep(admitted);
      const done = await alone(store, admitted, vault, tradeOnce, {
        renew,
        ends,
      });
      // Nothing was asked of GitHub. By then the other trade is over.
      return done ?? { outcome: "unavailable", retryAfter: LEASE_MS };
    };

  /** Keeps the account the person named, once there is a connection to it. */
  const remember = async (admitted: AdmittedGitHub): Promise<void> => {
    if (account !== undefined) return;
    const vault = vaultOf(admitted);
    const target = (await vault.get("target")) as GitHubTarget | undefined;
    const last = (await vault.get(CONNECTED)) as GitHubTarget | undefined;
    if (target !== undefined && target.login !== last?.login) {
      await vault.put(CONNECTED, target);
    }
  };

  /**
   * The vault as a run has it. The end of a step stores its app only over the version
   * from when that was got: another run may have kept a newer one since. It replaces
   * that one only as `keepApp` does, and where GitHub does not say whether it knows
   * that one, it stays. An app that is there already is not stored again, as that would
   * only change its version.
   */
  const vaultOfRun = (admitted: AdmittedGitHub, got: Got): Vault => {
    const vault = vaultOf(admitted);
    return {
      ...vault,
      version: async (name) => {
        const { over } = got;
        if (name !== "app" || over === undefined) return vault.version(name);
        got.over = undefined;
        return over;
      },
      put: async (name, value, over) => {
        if (name !== "app" || over === undefined) {
          return vault.put(name, value, over);
        }
        const app = value as GitHubAppCredentials;
        return (
          sameKept(await vault.get(name), app) ||
          keepApp(admitted, app, over, {
            isNew: got.isNew === true,
            isTriedAgain: false,
          })
        );
      },
    };
  };

  /** One call of `advance`, for whoever has the run by this journal. */
  const advanceBy = (
    admitted: AdmittedGitHub,
    kept: Journal,
    answer?: HumanAnswer,
  ): Promise<RunStatus> => {
    const operators = githubOperators(options.calls);
    const got: Got = {};
    let held: Held | undefined;
    const journal: Journal = {
      ...kept,
      hold: async (owner) => (held = await kept.hold?.(owner)),
    };
    return advance(
      githubAppAccess,
      {
        runId: admitted.run.id,
        journal,
        vault: vaultOfRun(admitted, got),
        adapters: {
          probes: factsOf(admitted).probes,
          operators: {
            ...operators,
            convertManifest: convertManifest(
              admitted,
              operators.convertManifest,
              async () => held?.renew(),
              got,
            ),
          },
        },
      },
      answer,
    );
  };

  const advanceRun: Family<GitHubRun, AdmittedGitHub>["advance"] = async (
    admitted,
    answer,
  ) => {
    const { actor, run } = admitted;
    const kept = storeJournal(store, {
      tenant: actor.tenantId,
      runId: run.id,
      subjectId: run.subjectId,
    });
    const status = await advanceBy(admitted, kept, answer);
    if (status.status === "success") await remember(admitted);
    return status;
  };

  /**
   * Ends the step that another run of the person was left in: as its caller has
   * staged it, or as one nobody knows the end of. The run begins nothing, so nobody
   * is asked for anything. What a person was asked for stays open.
   */
  const endsStep =
    (admitted: AdmittedGitHub): EndsStep =>
    async (runId, held) => {
      const run = await read(admitted.actor.tenantId, runId);
      const last = (await held.journal.read()).findLast(
        ({ kind }) => kind === "begin" || kind === "end",
      );
      if (run === undefined || last === undefined) return;
      if (last.kind === "begin" && last.lease === undefined) return;
      const journal: Pick<Journal, "read" | "append"> = {
        read: held.journal.read,
        append: async (entry) => {
          if (entry.kind === "begin") throw new StepEnded();
          await held.journal.append(entry);
        },
      };
      const hold = async () => ({ ...held, journal });
      try {
        await advanceBy({ ...admitted, run }, { ...journal, hold });
      } catch (error) {
        if (!(error instanceof StepEnded)) throw error;
      }
    };

  const {
    admit,
    begin,
    chosen,
    current,
    goOnSoon,
    goOn,
    handOffOf,
    handOver,
    http,
    inUse,
    json,
    lastOf,
    latestKey,
    read,
    says,
    stateFor,
    wake,
  } = createRuns<GitHubRun, AdmittedGitHub>({
    name: "github",
    store,
    identity: options.identity,
    origin,
    path: KERNEL_GITHUB_PATH,
    service: "GitHub",
    flow: githubAppAccess,
    returnUrl: (runId) => options.returnUrl(runId),
    admit: admitRun,
    isCurrent: isStillCurrent,
    advance: advanceRun,
  });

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
  const recall = async (admitted: AdmittedGitHub): Promise<void> => {
    if (account !== undefined) return;
    const vault = vaultOf(admitted);
    const target = (await vault.get(CONNECTED)) as GitHubTarget | undefined;
    // An account the host refuses by now is not taken up again.
    if (target !== undefined && (await permits(admitted, target.login))) {
      await vault.put("target", target);
    }
  };

  /** What a caller may be told of a run: see `lastOf`. */
  const settled = (admitted: AdmittedGitHub, status: RunStatus) =>
    lastOf(admitted, status, latestKey(admitted.actor));

  const told = async (
    first: AdmittedGitHub,
    found: RunStatus,
  ): Promise<Response> => {
    const { admitted, status } = await settled(first, found);
    return json(admitted.run.id, status);
  };

  const beginGitHub = async (
    actor: ActorContext,
    request: Request,
  ): Promise<Response> => {
    beginSchema.parse(await boundedJson(request, 1024));
    const { admitted, status } = await begin(actor, {
      place: latestKey(actor),
      configurationVersion: async () =>
        (await options.configuration(actor)).configurationVersion,
      next: (begun, last, ended) => ({
        ...begun,
        choice:
          last !== undefined && ended !== undefined && !endsChoice(ended)
            ? last.choice
            : randomUUID(),
      }),
      ready: async (admitted, last) => {
        if (last?.configurationVersion !== admitted.run.configurationVersion) {
          await recall(admitted);
        }
      },
    });
    return told(admitted, status);
  };

  const state = async (admitted: AdmittedGitHub): Promise<Response> =>
    told(admitted, await goOn(admitted));

  /** The account the person named, if the host allows it and GitHub has it. */
  const chosenTarget = async (
    admitted: AdmittedGitHub,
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
    admitted: AdmittedGitHub,
    request: Request,
  ): Promise<Response> => {
    const body = answerSchema.parse(await boundedJson(request, 4096));
    const { requestId } = body;
    const choice = await chosen(admitted, body);
    if (choice instanceof Response) return state(admitted);
    const { action } = choice;
    const { operator } = choice.open.request;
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
      const next = await admit(
        admitted.actor,
        await replace(admitted, status.request.requestId),
      );
      return told(next, await goOnSoon(next));
    }
    return told(admitted, status);
  };

  /** The run that goes on in place of this one, if it waits for this request still. */
  const replace = (
    admitted: AdmittedGitHub,
    requestId: string,
  ): Promise<GitHubRun> =>
    handOver(admitted, latestKey(admitted.actor), requestId);

  const silent = (runId: string): Response =>
    says(
      runId,
      "GitHub did not answer. Load this page again in a moment.",
      503,
    );

  const human = async (first: AdmittedGitHub): Promise<Response> => {
    const { admitted, status } = await settled(first, await goOnSoon(first));
    const { run } = admitted;
    const back = () => redirect(options.returnUrl(run.id));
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
        const { id } = await replace(admitted, requestId);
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
    // At the address of an app that is gone the person would find nothing. So GitHub
    // is asked about the one whose address it is: another run may keep another one
    // meanwhile. Where GitHub does not say, they go there.
    const app = await appOf(admitted);
    if (
      app === undefined ||
      !(await isUsable(admitted, app).catch(() => true))
    ) {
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
      admitted: AdmittedGitHub,
      late: boolean,
    ) => Promise<
      | { outcome: string; values?: Readonly<Record<string, unknown>> }
      | Response
      | undefined
    >,
  ): Promise<Response> => {
    const run = await current(actor.tenantId, handOff.runId);
    const first = await admit(actor, run);
    const { admitted, status: open } = await settled(
      first,
      await goOnSoon(first),
    );
    const runId = admitted.run.id;
    const back = options.returnUrl(runId);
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
      ? says(
          runId,
          "GitHub does not confirm what this return says, so nothing was taken from it.",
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
    /**
     * Tells the person that their new app is not used, or nothing where it may be: the
     * app that was found in its place may have gone since, or be this very one. Its
     * code was sent then, and that is noted before. Otherwise the code is given up
     * first, as another caller of this run may be about to trade it.
     */
    const notUsed = async (
      admitted: AdmittedGitHub,
      runId: string,
    ): Promise<Response | undefined> =>
      (await notes(
        vaultOf(admitted),
        code,
        false,
        async () => (await appOf(admitted)) !== undefined,
      ))
        ? says(
            runId,
            "This connection has a GitHub App already and goes on with that one. The app you have just created is not used, and you can delete it at GitHub.",
          )
        : undefined;
    let taken: AdmittedGitHub | undefined;
    const response = await returned(actor, handOff, async (admitted) => {
      const { run } = admitted;
      // While another run trades its code, this one is kept for later.
      const vault = vaultOf(admitted);
      const ends = endsStep(admitted);
      if ((await noTrade(store, admitted, vault, ends)) === undefined) {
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
      const { id } = await replace(admitted, handOff.requestId);
      return (await notUsed(admitted, id)) ?? redirect(options.returnUrl(id));
    });
    // Another run may have made its app since the look above.
    return taken !== undefined && spared.has(taken)
      ? ((await notUsed(taken, taken.run.id)) ?? response)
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
      const app = await appOf(admitted);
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

  return {
    http: (request) =>
      http(request, {
        begin: beginGitHub,
        state,
        human,
        answered,
        returns: { [MANIFEST_RETURN]: manifestReturn },
      }),
    installationReturn,
    wake,
  };
}
