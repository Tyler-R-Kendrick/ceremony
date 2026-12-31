/**
 * API keys and HTTP Basic on the kernel, for a browser.
 *
 * The person hands over a secret they have, and the provider is asked once whether it
 * takes it. A secret comes in by one route only, the answer to the request that is
 * open, from the page of the host or from the private page of these routes. From there
 * it goes to the vault and to the provider. It is in no journal, status, error, log or
 * page.
 *
 * What was entered is the run's, and is gone when the run is over, however it ended,
 * and when a wake-up or a new run finds that nobody may go on with it. One that finds
 * another caller at the run has it woken again when that caller is done or dead. Where a
 * process dies as it takes an answer, the run is woken once its lease is over, and what
 * was entered goes when that run ends. A run that is over is not woken, so it is said to
 * be over only once what was entered is gone.
 * What the provider took is kept for the person, for each provider and each
 * configuration of it. A run that is begun asks the provider whether it still takes it.
 * Where the provider only gives answers that say neither yes nor no nor later, the run
 * fails and the secret is dropped, so that the next run asks the person.
 */
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import { apiKey, httpBasic } from "../../kernel/flows/catalog.js";
import {
  advance,
  checkValue,
  JournalConflict,
  type Journal,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import {
  storeJournal,
  storeVault,
  wakeAfterLease,
} from "../../kernel/store/index.js";
import { boundedJson } from "../authorization.js";
import { AuthorizationError } from "../identity.js";
import {
  apiKeyAdapters,
  httpBasicAdapters,
  UndeclaredAnswer,
  type ApiKeyAdapters,
  type ApiKeyCalls,
  type BasicCalls,
} from "./credential.js";
import type { KernelOAuth, KernelOAuthOptions } from "./oauth-runs.js";
import { redirect, secretPage } from "./pages.js";
import {
  createRuns,
  denied,
  unavailable,
  type Admitted,
  type Run,
} from "./runs.js";

export const KERNEL_API_KEY_PATH = "/api/v1/kernel/api-key/";
export const KERNEL_HTTP_BASIC_PATH = "/api/v1/kernel/http-basic/";

interface Configured {
  /** What a run is begun under. It changes when any of the rest does. */
  readonly configurationVersion: string;
}

export interface KernelHttpBasicProvider
  extends Configured, Pick<BasicCalls, "check" | "allowLoopbackHttp"> {}

export interface KernelApiKeyProvider
  extends
    Configured,
    Pick<ApiKeyCalls, "check" | "allowLoopbackHttp" | "placement"> {}

interface CredentialHost<P> {
  /** The provider of this name, or nothing where the actor has none. */
  provider(actor: ActorContext, name: string): Promise<P | undefined>;
  /** Reaches the providers. */
  readonly fetch?: typeof fetch;
}

/** What a host says to offer the flow. `GitHubRuntimeOptions.kernelApiKey`. */
export type KernelApiKeyHost = CredentialHost<KernelApiKeyProvider>;

/** What a host says to offer the flow. `GitHubRuntimeOptions.kernelHttpBasic`. */
export type KernelHttpBasicHost = CredentialHost<KernelHttpBasicProvider>;

export interface KernelCredentialOptions<P> extends Omit<
  KernelOAuthOptions,
  "provider"
> {
  readonly provider: CredentialHost<P>["provider"];
}

/** The routes of one of the two flows. */
export type KernelCredential = KernelOAuth;

/** A flow, and what is its own of its runs. */
interface CredentialFlow<P> {
  /** Its id is the profile of its runs, and a name in the store. */
  readonly flow: typeof apiKey | typeof httpBasic;
  readonly path: string;
  /** One field, as a person may enter it. */
  readonly field: z.ZodType<string>;
  adaptersOf(provider: P, reach: typeof fetch): ApiKeyAdapters;
}

interface CredentialRun extends Run {
  /** The name the host has for the provider. */
  readonly provider: string;
}

/** What the person has got. Everything else in a vault is one run's. */
const CREDENTIAL = "credential";
const ENTERED = "entered";

/** The most characters of a field. */
const LONGEST = 4096;
/** Room for every field at its longest, each character written as an escape. */
const MOST_BYTES = 65_536;

/** RFC 7617, section 2, has no control characters, and no header has them. */
const typed = z
  .string()
  .min(1)
  .max(LONGEST)
  .regex(/^[^\p{Cc}\p{Cs}]*$/u);

const beginSchema = z.strictObject({ provider: z.string().min(1).max(300) });
const answerSchema = z.strictObject({
  requestId: z.string().min(1).max(300),
  action: z.string().min(1).max(100),
  fields: z.unknown().optional(),
});

function createCredentialRuns<P extends Configured & Pick<BasicCalls, "check">>(
  options: KernelCredentialOptions<P>,
  { flow, path, field, adaptersOf }: CredentialFlow<P>,
): KernelCredential {
  type AdmittedRun = Admitted<CredentialRun> & { readonly provider: P };
  interface Status {
    readonly admitted: AdmittedRun;
    readonly status: RunStatus;
  }
  const { store, origin } = options;

  /** What only this run has: what was entered, and what the runner keeps of it. */
  const vaultOfRun = (tenant: string, runId: string): Required<Vault> =>
    storeVault(store, { tenant, vault: JSON.stringify([flow.id, runId]) });

  /**
   * The journal of a run. What was entered goes just before the journal says that the
   * run is over: whoever dies earlier is made up for, and after that nobody is.
   */
  const journalOf = (tenant: string, { id, subjectId }: Run): Journal => {
    const journal = storeJournal(store, { tenant, runId: id, subjectId });
    return {
      ...journal,
      hold: async (owner) => {
        const held = await journal.hold?.(owner);
        return (
          held && {
            ...held,
            ended: async () => {
              await vaultOfRun(tenant, id).delete(ENTERED);
              await held.ended?.();
            },
          }
        );
      },
    };
  };

  /** What the person has got from this provider. */
  const sharedVault = ({ actor, run, provider }: AdmittedRun): Vault =>
    storeVault(store, {
      tenant: actor.tenantId,
      vault: JSON.stringify([
        flow.id,
        run.subjectId,
        run.provider,
        run.configurationVersion,
        new URL(provider.check).origin,
      ]),
    });

  const vaultOf = (admitted: AdmittedRun): Vault => {
    const own = vaultOfRun(admitted.actor.tenantId, admitted.run.id);
    const shared = sharedVault(admitted);
    const having = (name: string): Vault =>
      name === CREDENTIAL ? shared : own;
    return {
      get: (name) => having(name).get(name),
      version: (name) => having(name).version(name),
      put: (name, value, over) => having(name).put(name, value, over),
      delete: (name, over) => having(name).delete(name, over),
      stage: own.stage,
    };
  };

  /**
   * Drops what was entered for a run nobody may go on with. A caller that died may
   * have left it where only the runner finds it, so the run goes on once more, by
   * itself: it asks no provider, and reaches nothing but its own vault. That one takes
   * no secret the provider has accepted, which would be for nobody here, and stay if
   * this caller died. Where another caller has the run, dead or not, this is done again
   * by a wake-up a lease later.
   */
  const abandon = async (tenant: string, run: Run): Promise<void> => {
    const { id, subjectId } = run;
    const again = () => wakeAfterLease(store, { tenant, runId: id, subjectId });
    const vault = vaultOfRun(tenant, id);
    try {
      const { status } = await advance(flow, {
        runId: id,
        journal: journalOf(tenant, run),
        vault: {
          ...vault,
          put: async (name, value, over) =>
            name !== CREDENTIAL && vault.put(name, value, over),
        },
        adapters: {
          probes: {
            credential: async () => {
              throw new Error("credential: nobody may ask for this run");
            },
          },
          operators: { verify: async () => ({ outcome: "notAllowed" }) },
        } satisfies ApiKeyAdapters,
      });
      if (status === "busy") await again();
    } catch (error) {
      if (!(error instanceof JournalConflict)) throw error;
      // Another caller has taken it meanwhile.
      await again();
    }
    for (const name of [ENTERED, CREDENTIAL]) await vault.delete(name);
  };

  const runs = createRuns<CredentialRun, AdmittedRun>({
    name: flow.id,
    store,
    identity: options.identity,
    origin,
    path,
    service: "The connection",
    flow,
    maxBytes: MOST_BYTES,
    returnUrl: (runId) => options.returnUrl(runId),
    admit: async (actor, run) => {
      const provider = await options.provider(actor, run.provider);
      // What a run was begun under may not change below it.
      if (provider?.configurationVersion !== run.configurationVersion) {
        throw denied();
      }
      const isAllowed = await options.authorize(
        actor,
        {
          id: run.id,
          subjectId: run.subjectId,
          sessionId: run.sessionId,
          status: "active",
          provider: run.provider,
          profile: flow.id,
          target: new URL(provider.check).origin,
          origin,
          environment: options.environment,
          configurationVersion: run.configurationVersion,
          nodes: [],
          inputs: {},
        },
        flow.id,
      );
      if (!isAllowed) throw denied();
      return { actor, run, provider };
    },
    isCurrent: async (actor, run) =>
      (await options.provider(actor, run.provider))?.configurationVersion ===
      run.configurationVersion,
    lapsed: ({ tenantId }, run) => abandon(tenantId, run),
    advance: async (admitted, answer) => {
      const { actor, run, provider } = admitted;
      const shared = sharedVault(admitted);
      const { probes, operators } = adaptersOf(provider, options.fetch);
      /** The version of the secret that the last look got no usable answer for. */
      let unusable: string | undefined;
      const status = await advance(
        flow,
        {
          runId: run.id,
          journal: journalOf(actor.tenantId, run),
          vault: vaultOf(admitted),
          adapters: {
            operators,
            probes: {
              credential: async (context) => {
                const version = await shared.version(CREDENTIAL);
                unusable = undefined;
                try {
                  return await probes.credential(context);
                } catch (error) {
                  if (error instanceof UndeclaredAnswer) unusable = version;
                  throw error;
                }
              },
            },
          },
        },
        answer,
      );
      // Kept, it would fail every run after this one, and nobody would be asked.
      // One that another run has stored since stays.
      if (unusable !== undefined) {
        await shared.delete(CREDENTIAL, unusable);
      }
      return status;
    },
  });
  const { admit, begin, chosen, goOn, goOnSoon, handOver, lastOf, latestKey } =
    runs;

  /**
   * What a caller may be told of a run, which looks for a secret only once. One that
   * asks the person has looked before another run of theirs got one, so a new run goes
   * on in its place and looks again.
   */
  const settled = async (
    first: AdmittedRun,
    found: RunStatus,
  ): Promise<Status> => {
    const place = latestKey(first.actor, first.run.provider);
    const { admitted, status } = await lastOf(first, found, place);
    if (
      status.status !== "awaiting" ||
      (await vaultOf(admitted).get(CREDENTIAL)) === undefined
    ) {
      return { admitted, status };
    }
    const { requestId } = status.request;
    const next = await admit(
      admitted.actor,
      await handOver(admitted, place, requestId),
    );
    return { admitted: next, status: await goOnSoon(next) };
  };

  const told = async (
    first: AdmittedRun,
    found: RunStatus,
  ): Promise<Response> => {
    const { admitted, status } = await settled(first, found);
    return runs.json(admitted.run.id, status);
  };

  const state = async (admitted: AdmittedRun): Promise<Response> =>
    told(admitted, await goOn(admitted));

  const { interface: spec, outcomes } = flow.operators.collect;
  const fieldsSchema = z.strictObject(
    Object.fromEntries(spec?.fields?.map(({ name }) => [name, field]) ?? []),
  );
  /** What the person has entered, if it can be used. */
  const enteredIn = async (fields: unknown): Promise<unknown> => {
    const read = fieldsSchema.safeParse(fields);
    const seen =
      read.success && (await checkValue(flow.facts.entered.value, read.data));
    if (!seen || !seen.ok) throw new AuthorizationError("invalid_request");
    return seen.value;
  };
  const enters = (outcome: string): boolean =>
    outcomes[outcome as keyof typeof outcomes]?.effect.kind === "established";

  return {
    http: (request) =>
      runs.http(request, {
        begin: async (actor, asked) => {
          const { provider: name } = beginSchema.parse(
            await boundedJson(asked, 1024),
          );
          const provider = await options.provider(actor, name);
          if (provider === undefined) return unavailable(404);
          const { admitted, status } = await begin(actor, {
            place: latestKey(actor, name),
            configurationVersion: async () =>
              (await options.provider(actor, name))?.configurationVersion ??
              provider.configurationVersion,
            next: (run) => ({ ...run, provider: name }),
            ready: async (_, last, ended) => {
              if (last !== undefined && ended === undefined) {
                await abandon(actor.tenantId, last);
              }
            },
          });
          return told(admitted, status);
        },
        state,
        human: async (first) => {
          const { admitted, status } = await settled(
            first,
            await goOnSoon(first),
          );
          const { id } = admitted.run;
          if (status.status === "busy") return runs.inUse(id);
          const returnUrl = options.returnUrl(id);
          if (status.status !== "awaiting") return redirect(returnUrl);
          const { interface: asks, requestId } = status.request;
          return secretPage({ interface: asks, requestId, enters, returnUrl });
        },
        answered: async (admitted, asked) => {
          const { fields, ...choice } = answerSchema.parse(
            await boundedJson(asked, MOST_BYTES),
          );
          const said = await chosen(admitted, choice);
          if (said instanceof Response) return state(admitted);
          const { requestId, action } = choice;
          return told(
            admitted,
            await goOnSoon(admitted, {
              requestId,
              action,
              // What comes with another action is dropped.
              ...(enters(said.action.outcome)
                ? { values: { [ENTERED]: await enteredIn(fields) } }
                : {}),
            }),
          );
        },
        returns: {},
      }),
    wake: runs.wake,
  };
}

export const createKernelApiKey = (
  options: KernelCredentialOptions<KernelApiKeyProvider>,
): KernelCredential =>
  createCredentialRuns(options, {
    flow: apiKey,
    path: KERNEL_API_KEY_PATH,
    // A key that is pasted often has a space or a line end around it.
    field: z.string().trim().pipe(typed),
    adaptersOf: ({ check, allowLoopbackHttp, placement }, reach) =>
      apiKeyAdapters({ check, allowLoopbackHttp, placement, fetch: reach }),
  });

export const createKernelHttpBasic = (
  options: KernelCredentialOptions<KernelHttpBasicProvider>,
): KernelCredential =>
  createCredentialRuns(options, {
    flow: httpBasic,
    path: KERNEL_HTTP_BASIC_PATH,
    field: typed,
    adaptersOf: ({ check, allowLoopbackHttp }, reach) =>
      httpBasicAdapters({ check, allowLoopbackHttp, fetch: reach }),
  });
