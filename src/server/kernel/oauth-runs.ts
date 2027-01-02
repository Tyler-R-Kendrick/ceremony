/**
 * What the runs of every flow that ends with an OAuth access token have in common,
 * on top of what all runs have (`runs.ts`).
 *
 * What a person has approved is in a vault of their own, one for each flow, each
 * provider and each configuration of it. So their next run finds it, in another
 * session too. A flow may say that what it gets is somebody else's (`holderOf`). The client the host registers is the tenant's: everybody's runs of
 * the flow use the one there is.
 *
 * A refresh token that rotates is good for once, and a provider that sees one again
 * may take back all it has given. So it is written down before it is sent that it
 * is, and one that was sent is not sent again unless the provider has said that it
 * did not take it. A provider may answer an approval with the refresh token the
 * person had before, and that one is good again.
 *
 * To the provider all of a tenant's connections at one issuer may be one client, so
 * it may give the same refresh token to a person for two names, for two
 * configurations of one name, for two flows, or to two people who use one account.
 * What was done with a refresh token is therefore kept by the token, for the tenant
 * and the issuer (`GrantedToken`), and with it what it was replaced with. Whoever has
 * the token goes on with that one.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import { asking } from "../../kernel/flows/access.js";
import { oauthAuthorizationCode } from "../../kernel/flows/catalog.js";
import {
  LEASE_MS,
  type Adapters,
  type Ceremony,
  type Facts,
  type Held,
  type Operators,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import { storeJournal, storeVault } from "../../kernel/store/index.js";
import { boundedJson } from "../authorization.js";
import type { RunRecord } from "../commands.js";
import {
  resolveClientRegistration,
  selectClientRegistrationProfile,
  storedClientRegistrationSchema,
  type ResolvedClient,
  type StoredClientRegistration,
} from "../connectors/auth/client.js";
import {
  createMetadataCache,
  resolveAuthorizationServer,
  type ResolvedAuthorizationServer,
} from "../connectors/auth/discovery.js";
import type { IssuerPolicy } from "../connectors/auth/policy.js";
import { splitScope } from "../connectors/auth/wire.js";
import { ConnectorError } from "../connectors/errors.js";
import type { ConfigurationPort } from "../connectors/ports.js";
import { AuthorizationError, type HostIdentityAdapter } from "../identity.js";
import type { AsyncCeremonyStore } from "../persistence/index.js";
import { CALL_MS } from "./calls.js";
import type { OAuthCalls, OAuthClients, OAuthOperators } from "./oauth.js";
import { TOKEN_LEFT_MS } from "./probes.js";
import {
  alone,
  createRuns,
  denied,
  digest,
  noTrade,
  unavailable,
  type Admitted,
  type Family,
  type Run,
  type Wake,
} from "./runs.js";

/** The most one request for a provider's description of itself may take. */
const DISCOVERY_MS = 5_000;
/** How many replacements of a refresh token are followed. Then a person is asked. */
const MOST_REPLACED = 1_000;

/** A provider as the host has configured it. */
export interface KernelOAuthProvider {
  /** What a run is begun under. It changes when any of the rest does. */
  readonly configurationVersion: string;
  readonly policy: IssuerPolicy;
  readonly scopes: readonly string[];
  /** Has the values under the names in `policy.registration`. */
  readonly configuration: ConfigurationPort;
}

/** What a host says to offer the flow. `GitHubRuntimeOptions.kernelOAuth`. */
export interface KernelOAuthHost {
  /** The provider of this name, or nothing where the actor has none. */
  provider(
    actor: ActorContext,
    name: string,
  ): Promise<KernelOAuthProvider | undefined>;
  /** Reaches the providers. */
  readonly fetch?: typeof fetch;
}

export interface KernelOAuthOptions {
  readonly store: AsyncCeremonyStore;
  readonly identity: HostIdentityAdapter;
  readonly origin: string;
  readonly environment: string;
  readonly provider: KernelOAuthHost["provider"];
  readonly fetch: typeof fetch;
  /** Where the person goes on after the provider. */
  returnUrl(runId: string): string;
  /** The host's policy, asked before anything is done for a run. */
  authorize(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<boolean>;
}

export interface OAuthRun extends Run {
  /** The name the host has for the provider. */
  readonly provider: string;
  /** Whether whoever began it may have the host register itself. */
  readonly mayRegister: boolean;
}

export interface AdmittedOAuth extends Admitted<OAuthRun> {
  readonly provider: KernelOAuthProvider;
}

export interface AccessToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly scope?: string | undefined;
}

/** What a refresh gets. */
interface Refreshed {
  readonly accessToken: AccessToken;
  readonly refreshToken: string;
}

interface Status {
  readonly admitted: AdmittedOAuth;
  readonly status: RunStatus;
}

/** The steps every flow has. */
export type CommonSteps = Pick<OAuthOperators, "registerClient" | "refresh">;

/** Those steps where the host cannot use what the provider says of itself. */
export const nobody: CommonSteps = {
  registerClient: async () => ({ outcome: "unsupported" }),
  refresh: async () => ({ outcome: "clientRejected" }),
};

/** The client the host is to a provider. */
export interface HeldClients {
  held(): Promise<ResolvedClient | undefined>;
  /** Drops a client the provider has said it does not know. */
  forget(clientId: string): Promise<void>;
  /** The clients for one call, which may have one registered. */
  calls(): Promise<OAuthClients>;
  readonly vault: Vault;
}

/** A provider the host can use, for one run. */
export interface Reached {
  readonly admitted: AdmittedOAuth;
  readonly server: ResolvedAuthorizationServer;
  readonly clients: HeldClients;
  readonly calls: OAuthCalls;
}

/** What the steps of a flow are made with. */
export interface OAuthTools {
  stepsOf(
    reached: Reached,
    operatorsBy: (reach: typeof fetch) => CommonSteps,
  ): CommonSteps;
  approvedBy<T>(
    admitted: AdmittedOAuth,
    ask: () => Promise<T>,
    refreshIn: (answer: T) => string | undefined,
  ): Promise<T>;
  /**
   * Has `ask` get an access token, as the only one of the runs that would share it,
   * and keeps it for them. Where there is a good one by now nobody is asked, and
   * `found` says so to the run.
   */
  tokenBy<T extends { readonly outcome: string }>(
    admitted: AdmittedOAuth,
    found: (accessToken: AccessToken) => T,
    ask: () => Promise<T>,
  ): Promise<T | typeof TAKEN>;
  vaultOf(admitted: AdmittedOAuth): Vault;
}

/** The answer of a step while another run is out: the provider was not asked. */
const TAKEN = {
  outcome: "unavailable",
  // By then the other call is over.
  retryAfter: LEASE_MS,
} as const;

/** A flow, and what is its own of its runs. */
export interface OAuthFlow<F extends Facts, O extends Operators> {
  /** Its id is the profile of its runs, and a name in the store. */
  readonly flow: Ceremony<F, O>;
  /** Names the records of its runs in the store, so it never changes. */
  readonly name: string;
  /** The path of its routes, with a slash at its end. */
  readonly path: string;
  /** The address of the host a client is for. */
  readonly redirectUri: string;
  /** How the names begin of what a session does not share with the others. */
  readonly ownPrefixes: readonly string[];
  /** Whose what it gets is, as a part of a name. Left out, the person's. */
  holderOf?(admitted: AdmittedOAuth): unknown;
  /**
   * What tells whether its facts hold, but for the access token. Left out, that is
   * for the client the host is.
   */
  probesOf?(
    reached: Reached,
    tools: OAuthTools,
  ): Omit<Adapters<F, O>["probes"], "accessToken">;
  /** Its steps. */
  operatorsOf(reached: Reached, tools: OAuthTools): Adapters<F, O>["operators"];
  /** Its steps where the host cannot use what the provider says of itself. */
  readonly unreached: Adapters<F, O>["operators"];
}

const beginSchema = z.strictObject({ provider: z.string().min(1).max(300) });

export const isDown = (error: unknown): boolean =>
  error instanceof ConnectorError && error.code === "upstream-unavailable";

const mayRegister = (actor: ActorContext): boolean =>
  actor.capabilities.includes("author");

const isoNow = (): string => new Date(Date.now()).toISOString();

/** From when on a mark made then may be one of a caller that is gone. */
const lapses = (made: string): number => Date.parse(made) + LEASE_MS;

/**
 * Has `send` send a value that is good for once, or answers nothing where it may
 * have been sent before. `untaken` says of an answer that the value is still good.
 *
 * Each value has a mark of its own, which stays. A caller may have read the value
 * long ago, and others may have sent it and later ones since. The mark says when it
 * was made, by which call and in which `place`. `send` can ask whether it is still
 * the one made here, and so much less than a lease old that a call is over before it is
 * that. Once the value was given again it may be neither (`GrantedToken.givenAgain`).
 */
export async function sentOnce<T>(
  vault: Vault,
  mark: string,
  place: string,
  send: (isMine: () => Promise<boolean>, mine: string) => Promise<T>,
  untaken: (answer: T) => boolean,
): Promise<T | undefined> {
  const over = await vault.version(mark);
  if ((await vault.get(mark)) !== undefined) return undefined;
  const made = isoNow();
  const mine = [made, randomUUID(), place].join(" ");
  if (!(await vault.put(mark, mine, over))) return undefined;
  const isThere = async () => (await vault.get(mark)) === mine;
  // The clock is read after the answer of the store, however long that took.
  const isMine = async () =>
    (await isThere()) && Date.now() <= lapses(made) - CALL_MS;
  const answer = await send(isMine, mine);
  if (untaken(answer)) {
    const now = await vault.version(mark);
    if (await isThere()) await vault.delete(mark, now);
  }
  return answer;
}

/** The mark that a refresh token was sent, and how that ended. */
const SENT = "sent";
const ENDED = "ended";
interface Ended {
  /** The mark it is about. */
  readonly sent: string;
  /** When nothing was out with it any more, as an ISO time. */
  readonly at: string;
  /** What the provider replaced the token with, where it said so. */
  readonly next?: string;
}

/** What is kept of one refresh token, in a `vault` of its own. */
function grantedToken(vault: Vault) {
  /** How the last time it was sent ended, or nothing while that is not known. */
  const ended = async (): Promise<Ended | undefined> => {
    const end = (await vault.get(ENDED)) as Ended | undefined;
    return end !== undefined && end.sent === (await vault.get(SENT))
      ? end
      : undefined;
  };
  return {
    vault,
    /** What it was replaced with. */
    next: async () => (await ended())?.next,
    /** Says how it ended for the caller who made the mark `sent`. */
    end: async (sent: string, next: string | undefined): Promise<void> => {
      const over = await vault.version(ENDED);
      // Later ones may have sent it since, and what they said stays.
      if ((await vault.get(SENT)) !== sent) return;
      const end: Ended = {
        sent,
        at: isoNow(),
        ...(next === undefined ? {} : { next }),
      };
      await vault.put(ENDED, end, over);
    },
    /**
     * Has it be sent again, since the provider has given it in answer to a request
     * made after `asked`. The mark stays where the token may have reached the
     * provider after that request. A caller that has not said how it ended is gone
     * once its lease is over, or where it is of the place `quiet`: nobody there who
     * began before `asked` was out any more when the request was made.
     */
    givenAgain: async (asked: string, quiet?: string): Promise<void> => {
      const over = await vault.version(SENT);
      const sent = (await vault.get(SENT)) as string | undefined;
      if (sent === undefined) return;
      const [made = "", , place] = sent.split(" ");
      const lapsed = new Date(lapses(made)).toISOString();
      const at = place === quiet ? made : ((await ended())?.at ?? lapsed);
      if (at < asked) await vault.delete(SENT, over);
    },
  };
}
type GrantedToken = ReturnType<typeof grantedToken>;

/** Whether a token has every scope that was asked for. */
const isEnough = (
  { scope }: AccessToken,
  scopes: readonly string[],
): boolean => {
  const got = scope === undefined ? scopes : splitScope(scope);
  return scopes.every((each) => got.includes(each));
};

/**
 * Stores what a caller has just been given, in place of the version it knew. One
 * that was given up on may find another value here by now, which stays. Where that is
 * gone or has ended, there is nothing newer.
 */
async function keep(
  vault: Vault,
  fact: string,
  value: unknown,
  known: string,
): Promise<void> {
  let over = known;
  while (!(await vault.put(fact, value, over))) {
    over = await vault.version(fact);
    if (!isGone(fact, await vault.get(fact))) return;
  }
}

export interface KernelOAuth {
  /** Answers a request for a path of the flow. */
  http(request: Request): Promise<Response>;
  readonly wake: Wake;
}

export function createOAuthRuns<F extends Facts, O extends Operators>(
  options: KernelOAuthOptions,
  {
    flow,
    name,
    path,
    redirectUri,
    ownPrefixes,
    holderOf = ({ run }) => run.subjectId,
    probesOf,
    operatorsOf,
    unreached,
  }: OAuthFlow<F, O>,
) {
  const { store, origin } = options;
  const metadata = createMetadataCache();

  const askedOf = ({ provider }: AdmittedOAuth) =>
    asking(flow, {
      scopes: provider.scopes,
      audience: provider.policy.resource,
    });

  /** Names what is kept of what the runs have got. */
  const placeOf = (admitted: AdmittedOAuth): string => {
    const { run, provider } = admitted;
    return JSON.stringify([
      flow.id,
      holderOf(admitted),
      run.provider,
      run.configurationVersion,
      provider.policy.issuer,
    ]);
  };

  /** What the person has approved, and what each of their sessions has of its own. */
  const vaultOf = (admitted: AdmittedOAuth): Vault => {
    const { actor, run } = admitted;
    const shared = storeVault(store, {
      tenant: actor.tenantId,
      vault: placeOf(admitted),
    });
    const own = (name: string): string =>
      ownPrefixes.some((prefix) => name.startsWith(prefix))
        ? `${name}:${digest(run.sessionId)}`
        : name;
    return {
      get: (name) => shared.get(own(name)),
      version: (name) => shared.version(own(name)),
      put: (name, value, over) => shared.put(own(name), value, over),
      delete: (name, over) => shared.delete(own(name), over),
      stage: (name, value, held) => shared.stage(own(name), value, held),
    };
  };

  /**
   * What everybody of the tenant who has this refresh token knows of it, whichever
   * flow it is from. The name of the first of the flows is the one in the store.
   */
  const tokenOf = (
    { actor, provider }: AdmittedOAuth,
    token: string,
  ): GrantedToken =>
    grantedToken(
      storeVault(store, {
        tenant: actor.tenantId,
        vault: JSON.stringify([
          oauthAuthorizationCode.id,
          "refreshToken",
          provider.policy.issuer,
          digest(token),
        ]),
      }),
    );
  /** What `token` was replaced with in the end, or nothing where that is too far. */
  const latestOf = async (
    admitted: AdmittedOAuth,
    token: string,
  ): Promise<string | undefined> => {
    let latest = token;
    for (let count = 0; count <= MOST_REPLACED; count += 1) {
      const next = await tokenOf(admitted, latest).next();
      if (next === undefined) return latest;
      latest = next;
    }
    return undefined;
  };

  /**
   * The access token of a place, while it is good for a while yet. One that is not
   * may be there still.
   */
  const freshIn = async (view: Vault): Promise<AccessToken | undefined> => {
    const token = (await view.get("accessToken")) as AccessToken | undefined;
    return token !== undefined && isFresh(token) ? token : undefined;
  };
  const isConnected = async (admitted: AdmittedOAuth): Promise<boolean> =>
    (await freshIn(askedOf(admitted).view(vaultOf(admitted)))) !== undefined;
  /** Whether the person's access token is good for nothing by now. */
  const isExpired = async (admitted: AdmittedOAuth): Promise<boolean> => {
    const view = askedOf(admitted).view(vaultOf(admitted));
    const token = (await view.get("accessToken")) as AccessToken | undefined;
    return token === undefined || Date.parse(token.expiresAt) <= Date.now();
  };

  /**
   * The provider's endpoints, or nothing where the host cannot use what it says
   * of itself. Rejects where it does not say now.
   */
  const serverOf = async ({
    actor,
    provider,
  }: AdmittedOAuth): Promise<ResolvedAuthorizationServer | undefined> => {
    try {
      return await resolveAuthorizationServer(provider.policy, {
        fetch: options.fetch,
        cache: metadata,
        tenantId: actor.tenantId,
        timeoutMs: DISCOVERY_MS,
      });
    } catch (error) {
      if (error instanceof ConnectorError && !isDown(error)) return undefined;
      throw error;
    }
  };

  /** The client the host is to this provider, for everybody of the tenant. */
  const clientsOf = (
    { actor, run, provider }: AdmittedOAuth,
    server: ResolvedAuthorizationServer,
  ) => {
    const { configuration } = provider;
    const vault = storeVault(store, {
      tenant: actor.tenantId,
      vault: JSON.stringify([flow.id, "client", server.issuer, redirectUri]),
    });
    const stored = async (): Promise<StoredClientRegistration | undefined> => {
      const one = await vault.get("registration");
      return one === undefined
        ? undefined
        : storedClientRegistrationSchema.parse(one);
    };
    // Nobody serves a document about a client of these routes.
    const policy: IssuerPolicy = {
      ...provider.policy,
      registration: {
        ...provider.policy.registration,
        allowed: provider.policy.registration.allowed.filter(
          (profile) => profile !== "client-id-metadata-document",
        ),
      },
    };
    const profile = async () => {
      const { clientIdConfiguration: id } = policy.registration;
      if (policy.registration.allowed.length === 0) return undefined;
      try {
        return selectClientRegistrationProfile({
          policy,
          server,
          present: await configuration.present(id === undefined ? [] : [id]),
        }).profile;
      } catch (error) {
        // None of the ways there are is open to the host.
        if (error instanceof ConnectorError) return undefined;
        throw error;
      }
    };
    const held = async (): Promise<ResolvedClient | undefined> => {
      const chosen = await profile();
      if (chosen === undefined) return undefined;
      if (chosen === "dynamic") {
        const { clientSecretExpiresAt: ends = 0 } = (await stored()) ?? {};
        if (ends > 0 && ends * 1000 <= Date.now()) return undefined;
      }
      try {
        return await resolveClientRegistration({
          actor: { ...actor, capabilities: [] },
          policy,
          server,
          redirectUri,
          hostOrigin: origin,
          configuration,
          fetch: options.fetch,
          requested: chosen,
          // It only looks: without the capability it registers nobody.
          registrations: { get: stored, create: async () => false },
        });
      } catch (error) {
        if (error instanceof ConnectorError) return undefined;
        throw error;
      }
    };
    /** Drops a client the provider has said it does not know. */
    const forget = async (clientId: string): Promise<void> => {
      const over = await vault.version("registration");
      if ((await stored())?.clientId === clientId) {
        await vault.delete("registration", over);
      }
    };
    /** The clients for one call, which may have one registered. */
    const calls = async (): Promise<OAuthClients> => {
      // A run that goes on by the clock does so for whoever began it.
      const may =
        actor.actorKind === "system" ? run.mayRegister : mayRegister(actor);
      return {
        held,
        ...(may && (await profile()) === "dynamic"
          ? {
              keep: async (registration) => {
                await vault.put("registration", registration);
              },
            }
          : {}),
      };
    };
    return { held, forget, calls, vault };
  };

  /** Whether the host lets the actor have this run. */
  const permits = (
    actor: ActorContext,
    run: OAuthRun,
    { policy }: KernelOAuthProvider,
  ): Promise<boolean> =>
    options.authorize(
      actor,
      {
        id: run.id,
        subjectId: run.subjectId,
        sessionId: run.sessionId,
        status: "active",
        provider: run.provider,
        profile: flow.id,
        target: policy.issuer,
        origin,
        environment: options.environment,
        configurationVersion: run.configurationVersion,
        nodes: [],
        inputs: {},
      },
      flow.id,
    );

  const admitRun: Family<OAuthRun, AdmittedOAuth>["admit"] = async (
    actor,
    run,
  ) => {
    const provider = await options.provider(actor, run.provider);
    // What a run was begun under may not change below it.
    if (provider?.configurationVersion !== run.configurationVersion) {
      throw denied();
    }
    if (!(await permits(actor, run, provider))) throw denied();
    return { actor, run, provider };
  };

  /** By what a request has admitted: the lease it has its run under. */
  const leases = new WeakMap<AdmittedOAuth, Held>();
  /**
   * `alone`, for who has the run by its lease: one that was given up on leaves the
   * trade of the next caller of its run alone.
   */
  const aloneAs = <T>(
    admitted: AdmittedOAuth,
    vault: Vault,
    work: () => Promise<T>,
  ): Promise<T | undefined> =>
    alone(store, admitted, vault, work, {
      renew: async () => leases.get(admitted)?.renew(),
    });

  /**
   * The steps that are the same in every flow. Each sends what is good for once
   * only once. `operatorsBy` has the calls of the flow by one way to the provider.
   */
  const stepsOf = (
    { admitted, clients }: Reached,
    operatorsBy: (reach: typeof fetch) => CommonSteps,
  ): CommonSteps => {
    const { scopes } = admitted.provider;
    const vault = vaultOf(admitted);
    const place = digest(placeOf(admitted));
    const view = askedOf(admitted).view(vault);
    const { registerClient } = operatorsBy(options.fetch);
    /**
     * Refreshes with `token`, as the only one who does, and keeps what it gets.
     * Answers `replaced` where another run had it replaced in the meantime.
     */
    const refreshWith = (
      token: string,
      context: Parameters<CommonSteps["refresh"]>[0],
      keepAll: (values: Refreshed) => Promise<void>,
    ) => {
      const one = tokenOf(admitted, token);
      return aloneAs(admitted, one.vault, async () => {
        if ((await one.next()) !== undefined) return "replaced" as const;
        const asked = isoNow();
        let mark: string | undefined;
        let next: string | undefined;
        try {
          const answer = await sentOnce(
            one.vault,
            SENT,
            place,
            (isMine, mine) => {
              mark = mine;
              return operatorsBy(async (input, init) => {
                // This rejects where another caller has the run by now. Whoever has
                // it still keeps it for longer than the mark has yet to lapse.
                await leases.get(admitted)?.renew();
                // Looked at last: others may have been given the token again and
                // sent it, or may be about to.
                if (!(await isMine())) {
                  throw new Error("The refresh token is another caller's now");
                }
                return options.fetch(input, init);
              }).refresh({
                ...context,
                values: { ...context.values, refreshToken: token },
              });
            },
            (said) =>
              said.outcome === "refreshed"
                ? said.values.refreshToken === token
                : [
                    "rateLimited",
                    "unavailable",
                    "clientRejected",
                    "requestRejected",
                  ].includes(said.outcome),
          );
          if (answer?.outcome === "refreshed") {
            const { values } = answer;
            if (values.refreshToken !== token) next = values.refreshToken;
            // If the store fails, the run is still to keep them itself, over what was
            // there before the refresh.
            await keepAll(values).catch(() => undefined);
            if (next !== undefined) {
              await tokenOf(admitted, next)
                .givenAgain(asked)
                .catch(() => undefined);
            }
          }
          return answer ?? { outcome: "refreshRejected" as const };
        } finally {
          // Where the store fails it costs somebody an approval, and no more.
          if (mark !== undefined) {
            await one.end(mark, next).catch(() => undefined);
          }
        }
      });
    };

    return {
      registerClient: async (context) =>
        (await aloneAs(admitted, clients.vault, async () => {
          const there = await clients.held();
          return there === undefined
            ? registerClient(context)
            : {
                outcome: "registered" as const,
                values: { client: { clientId: there.client.client_id } },
              };
        })) ?? TAKEN,

      refresh: async (context) => {
        const done = await aloneAs(admitted, vault, async () => {
          const known = {
            refreshToken: await view.version("refreshToken"),
            accessToken: await view.version("accessToken"),
          };
          const refreshToken = (await view.get("refreshToken")) as
            string | undefined;
          // Another run has found it bad since this one looked.
          if (refreshToken === undefined) {
            return { outcome: "refreshRejected" as const };
          }
          const accessToken = await freshIn(view);
          if (accessToken !== undefined) {
            return {
              outcome: "refreshed" as const,
              values: { accessToken, refreshToken },
              stored: ["accessToken", "refreshToken"] as const,
            };
          }
          const stored: (keyof Refreshed)[] = [];
          const keepAll = async (values: Refreshed): Promise<void> => {
            // With less than was asked for the person is asked again.
            if (!isEnough(values.accessToken, scopes)) return;
            // Before another run may refresh.
            for (const fact of ["refreshToken", "accessToken"] as const) {
              await keep(view, fact, values[fact], known[fact]);
              stored.push(fact);
            }
          };
          for (;;) {
            const token = await latestOf(admitted, refreshToken);
            if (token === undefined) {
              return { outcome: "refreshRejected" as const };
            }
            const answer = await refreshWith(token, context, keepAll);
            if (answer === "replaced") continue;
            // What is stored is for others to change from here on, and what is not
            // is stored over nothing newer.
            return answer?.outcome === "refreshed"
              ? { ...answer, stored, over: known }
              : answer;
          }
        });
        if (done?.outcome === "clientRejected") {
          await clients.forget(context.values.client.clientId);
        }
        return done ?? TAKEN;
      },
    };
  };

  /**
   * What `ask` gets for an approval of the person. The provider may answer with a
   * refresh token that was sent before, and that one is good again. `refreshIn`
   * has the refresh token of an answer.
   */
  const approvedBy = async <T>(
    admitted: AdmittedOAuth,
    ask: () => Promise<T>,
    refreshIn: (answer: T) => string | undefined,
  ): Promise<T> => {
    const asked = isoNow();
    // A refresh that is out by now may yet reach the provider after this.
    const none = await noTrade(store, admitted, vaultOf(admitted));
    const answer = await ask();
    const token = refreshIn(answer);
    if (token !== undefined) {
      // If the store fails, the tokens are still for the run to keep.
      await tokenOf(admitted, token)
        .givenAgain(
          asked,
          none === undefined ? undefined : digest(placeOf(admitted)),
        )
        .catch(() => undefined);
    }
    return answer;
  };

  const tokenBy: OAuthTools["tokenBy"] = async (admitted, found, ask) => {
    const vault = vaultOf(admitted);
    const view = askedOf(admitted).view(vault);
    const done = await aloneAs(admitted, vault, async () => {
      const known = await view.version("accessToken");
      const there = await freshIn(view);
      if (there !== undefined) {
        return { ...found(there), stored: ["accessToken"] as const };
      }
      const stored: "accessToken"[] = [];
      const answer = await ask();
      const { accessToken } =
        (answer as { readonly values?: { readonly accessToken: AccessToken } })
          .values ?? {};
      if (
        accessToken !== undefined &&
        isEnough(accessToken, admitted.provider.scopes)
      ) {
        // Before another run may ask. If the store fails, the run is still to keep
        // it itself.
        await keep(view, "accessToken", accessToken, known).then(
          () => stored.push("accessToken"),
          () => undefined,
        );
      }
      // What is stored is for others to change from here on, and what is not is
      // stored over nothing newer.
      return { ...answer, stored, over: { accessToken: known } };
    });
    return done ?? TAKEN;
  };

  const adaptersOf = async (
    admitted: AdmittedOAuth,
  ): Promise<Adapters<F, O>> => {
    const accessToken = async () => {
      const view = askedOf(admitted).view(vaultOf(admitted));
      const value = await freshIn(view);
      return value === undefined
        ? { held: false as const }
        : { held: true as const, value };
    };
    // A provider that is down for a moment does not end the run, and is not
    // needed where there is a token.
    const server = await serverOf(admitted).catch(async (error: unknown) => {
      if (isDown(error) && (await isConnected(admitted))) return undefined;
      throw error;
    });
    if (server === undefined) {
      return {
        probes: {
          ...Object.fromEntries(
            Object.entries(flow.facts)
              .filter(([, { observable }]) => observable)
              .map(([fact]) => [fact, async () => ({ held: false })]),
          ),
          accessToken,
        },
        operators: unreached,
      } as unknown as Adapters<F, O>;
    }
    const clients = clientsOf(admitted, server);
    const reached: Reached = {
      admitted,
      server,
      clients,
      calls: {
        server,
        clients: await clients.calls(),
        redirectUri,
        scopes: admitted.provider.scopes,
        resource: admitted.provider.policy.resource,
        registration: admitted.provider.policy.registration,
        fetch: options.fetch,
      },
    };
    const client = async () => {
      const there = await clients.held();
      return there === undefined
        ? { held: false }
        : { held: true, value: { clientId: there.client.client_id } };
    };
    return {
      probes: { ...(probesOf?.(reached, tools) ?? { client }), accessToken },
      operators: operatorsOf(reached, tools),
    } as unknown as Adapters<F, O>;
  };

  const tools: OAuthTools = { stepsOf, approvedBy, tokenBy, vaultOf };

  const runs = createRuns<OAuthRun, AdmittedOAuth>({
    name,
    store,
    identity: options.identity,
    origin,
    path,
    service: "The connection",
    flow,
    returnUrl: (runId) => options.returnUrl(runId),
    admit: admitRun,
    isCurrent: async (actor, run) =>
      (await options.provider(actor, run.provider))?.configurationVersion ===
      run.configurationVersion,
    advance: async (admitted, answer) => {
      const { actor, run } = admitted;
      const kept = storeJournal(store, {
        tenant: actor.tenantId,
        runId: run.id,
        subjectId: run.subjectId,
      });
      return askedOf(admitted).advance(
        {
          runId: run.id,
          journal: {
            ...kept,
            hold: async (owner) => {
              const held = await kept.hold?.(owner);
              if (held !== undefined) leases.set(admitted, held);
              return held;
            },
          },
          vault: vaultOf(admitted),
          adapters: await adaptersOf(admitted),
        },
        answer,
      );
    },
  });

  const { admit, begin, goOnSoon, handOver, lastOf, latestKey } = runs;

  /**
   * Has a new run go on in place of this one, with what is in the vault by now. It
   * does so while this one waits for `requestId`, or else is over: see `handOver`.
   */
  const inNewRun = async (
    admitted: AdmittedOAuth,
    requestId?: string,
  ): Promise<Status> => {
    const { actor, run } = admitted;
    const place = latestKey(actor, run.provider);
    const next = await admit(actor, await handOver(admitted, place, requestId));
    return { admitted: next, status: await goOnSoon(next) };
  };

  /**
   * What a caller may be told of a run, which looks for a token only once. One that
   * asks the person to approve has looked before another run of theirs got one. One
   * that is connected may have got its token long ago: before it was over, or before
   * a caller died that left the end of a step to whoever comes next. In both cases
   * another run goes on in its place. Where that is one the session has begun since,
   * it may be behind as well, and then a new one goes on in place of that.
   */
  const settled = async (
    first: AdmittedOAuth,
    found: RunStatus,
    canFollow = true,
  ): Promise<Status> => {
    const place = latestKey(first.actor, first.run.provider);
    const { admitted, status } = await lastOf(first, found, place);
    const isBehind =
      status.status === "awaiting"
        ? await isConnected(admitted)
        : status.status === "success" && (await isExpired(admitted));
    if (!isBehind) return { admitted, status };
    const next = await inNewRun(
      admitted,
      status.status === "awaiting" ? status.request.requestId : undefined,
    );
    return canFollow ? settled(next.admitted, next.status, false) : next;
  };

  /**
   * Begins the run a request asks for, or goes on with the last one. Answers what
   * says so where the host has no such provider.
   */
  const beginFor = async (
    actor: ActorContext,
    request: Request,
  ): Promise<Response | Status> => {
    const { provider: name } = beginSchema.parse(
      await boundedJson(request, 1024),
    );
    const provider = await options.provider(actor, name);
    if (provider === undefined) return unavailable(404);
    const begun = await begin(actor, {
      place: latestKey(actor, name),
      configurationVersion: async () =>
        (await options.provider(actor, name))?.configurationVersion ??
        provider.configurationVersion,
      next: (run) => ({
        ...run,
        provider: name,
        mayRegister: mayRegister(actor),
      }),
    });
    return settled(begun.admitted, begun.status);
  };

  return {
    ...runs,
    askedOf,
    approvedBy,
    beginFor,
    clientsOf,
    serverOf,
    settled,
    vaultOf,
  };
}

/** Whether an access token is good for a while yet. */
function isFresh({ expiresAt }: AccessToken): boolean {
  return Date.parse(expiresAt) - Date.now() > TOKEN_LEFT_MS;
}

/** Whether nothing is there, or an access token that is not good any more. */
function isGone(fact: string, value: unknown): boolean {
  return (
    value === undefined ||
    (fact === "accessToken" && !isFresh(value as AccessToken))
  );
}
