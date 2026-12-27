/**
 * The authorization code flow on the kernel, for a browser.
 *
 * What its runs have in common with the runs of other connections is in `runs.ts`.
 * Each visit to the provider has a `state` and a verifier of its own. A return is
 * taken only in the session that was sent, with the `state` of one of its visits,
 * and from the issuer the run is for. All of that is looked at before the run is
 * told anything.
 *
 * What a person has approved is in a vault of their own, one for each provider and
 * each configuration of it. So their next run finds it, in another session too.
 * A code is kept for the session it was given to. The client the host registers is
 * the tenant's: everybody's runs use the one there is.
 *
 * A code, and a refresh token that rotates, is good for once, and a provider that
 * sees one again may take back all it has given. So it is written down before it
 * is sent that it is, and one that was sent is not sent again unless the provider
 * has said that it did not take it. A provider may answer an approval with the
 * refresh token the person had before, and that one is good again.
 *
 * To the provider all of a tenant's connections at one issuer may be one client, so
 * it may give the same refresh token to a person for two names, for two
 * configurations of one name, or to two people who use one account. What was done
 * with a refresh token is therefore kept by the token, for the tenant and the issuer
 * (`GrantedToken`), and with it what it was replaced with. Whoever has the token goes
 * on with that one.
 */
import { randomUUID } from "node:crypto";
import * as oauth from "oauth4webapi";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import { asking } from "../../kernel/flows/access.js";
import { oauthAuthorizationCode } from "../../kernel/flows/catalog.js";
import {
  LEASE_MS,
  type Adapters,
  type RunStatus,
  type Vault,
} from "../../kernel/index.js";
import { storeJournal, storeVault } from "../../kernel/store/index.js";
import { boundedJson } from "../authorization.js";
import type { RunRecord } from "../commands.js";
import {
  beginAuthorizationCode,
  type AuthorizationCodeContext,
} from "../connectors/auth/authorization-code.js";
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
import {
  oauthOperators,
  type OAuthClients,
  type OAuthOperators,
} from "./oauth.js";
import { redirect } from "./pages.js";
import { TOKEN_LEFT_MS } from "./probes.js";
import {
  alone,
  createRuns,
  denied,
  digest,
  noTrade,
  unavailable,
  waitsFor,
  type Admitted,
  type Family,
  type HandOff,
  type Run,
  type Wake,
} from "./runs.js";

export const KERNEL_OAUTH_PATH = "/api/v1/kernel/oauth/";
/** Where every provider sends the person back to. */
export const KERNEL_OAUTH_RETURN = `${KERNEL_OAUTH_PATH}return`;
/** The most one request for a provider's description of itself may take. */
const DISCOVERY_MS = 5_000;
const CODE = "authorizationCode";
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

export interface KernelOAuth {
  /** Answers a request for a path under `KERNEL_OAUTH_PATH`. */
  http(request: Request): Promise<Response>;
  readonly wake: Wake;
}

interface OAuthRun extends Run {
  /** The name the host has for the provider. */
  readonly provider: string;
  /** Whether whoever began it may have the host register itself. */
  readonly mayRegister: boolean;
}

interface AdmittedOAuth extends Admitted<OAuthRun> {
  readonly provider: KernelOAuthProvider;
}

interface OAuthHandOff extends HandOff {
  /** Who the person was sent to. */
  readonly issuer: string;
  readonly verifier: string;
}

type Facts = typeof oauthAuthorizationCode.facts;
type Operators = typeof oauthAuthorizationCode.operators;
interface AccessToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly scope?: string | undefined;
}

/** What a refresh gets. */
interface Refreshed {
  readonly accessToken: AccessToken;
  readonly refreshToken: string;
}

const beginSchema = z.strictObject({ provider: z.string().min(1).max(300) });
const answerSchema = z.strictObject({
  requestId: z.string().min(1).max(300),
  action: z.string().min(1).max(100),
});

/** What the errors of an authorization endpoint say (RFC 6749, 4.1.2.1). */
const RETURN_ERRORS: Readonly<Record<string, string>> = {
  access_denied: "declined",
  server_error: "unavailable",
  temporarily_unavailable: "unavailable",
};

const isDown = (error: unknown): boolean =>
  error instanceof ConnectorError && error.code === "upstream-unavailable";

const mayRegister = (actor: ActorContext): boolean =>
  actor.capabilities.includes("author");

const isoNow = (): string => new Date(Date.now()).toISOString();

/**
 * Has `send` send a value that is good for once, or answers nothing where it may
 * have been sent before. `untaken` says of an answer that the value is still good.
 *
 * Each value has a mark of its own, which stays. A caller may have read the value
 * long ago, and others may have sent it and later ones since. The mark says when it
 * was made, by which call and in which `place`. `send` can ask whether it is still
 * the one made here: it is not once the value was given again
 * (`GrantedToken.givenAgain`).
 */
async function sentOnce<T>(
  vault: Vault,
  mark: string,
  place: string,
  send: (isMine: () => Promise<boolean>, mine: string) => Promise<T>,
  untaken: (answer: T) => boolean,
): Promise<T | undefined> {
  const over = await vault.version(mark);
  if ((await vault.get(mark)) !== undefined) return undefined;
  const mine = [isoNow(), randomUUID(), place].join(" ");
  if (!(await vault.put(mark, mine, over))) return undefined;
  const isMine = async () => (await vault.get(mark)) === mine;
  const answer = await send(isMine, mine);
  if (untaken(answer)) {
    const now = await vault.version(mark);
    if (await isMine()) await vault.delete(mark, now);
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
      const lapsed = new Date(Date.parse(made) + LEASE_MS).toISOString();
      const at = place === quiet ? made : ((await ended())?.at ?? lapsed);
      if (at < asked) await vault.delete(SENT, over);
    },
  };
}
type GrantedToken = ReturnType<typeof grantedToken>;

/**
 * Stores what a caller has just been given, in place of the version it knew. One
 * that was given up on may find another value here by now, which stays. Where the
 * one before was only dropped, there is nothing newer.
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
    if ((await vault.get(fact)) !== undefined) return;
  }
}

export function createKernelOAuth(options: KernelOAuthOptions): KernelOAuth {
  const { store, origin } = options;
  const redirectUri = origin + KERNEL_OAUTH_RETURN;
  const metadata = createMetadataCache();

  const askedOf = ({ provider }: AdmittedOAuth) =>
    asking(oauthAuthorizationCode, {
      scopes: provider.scopes,
      audience: provider.policy.resource,
    });

  /** Names what is kept of what the person has approved. */
  const placeOf = ({ run, provider }: AdmittedOAuth): string =>
    JSON.stringify([
      oauthAuthorizationCode.id,
      run.subjectId,
      run.provider,
      run.configurationVersion,
      provider.policy.issuer,
    ]);

  /** What the person has approved, and the codes of each of their sessions. */
  const vaultOf = (admitted: AdmittedOAuth): Vault => {
    const { actor, run } = admitted;
    const shared = storeVault(store, {
      tenant: actor.tenantId,
      vault: placeOf(admitted),
    });
    const own = (name: string): string =>
      name.startsWith(CODE) ? `${name}:${digest(run.sessionId)}` : name;
    return {
      get: (name) => shared.get(own(name)),
      version: (name) => shared.version(own(name)),
      put: (name, value, over) => shared.put(own(name), value, over),
      delete: (name, over) => shared.delete(own(name), over),
    };
  };

  /** What everybody of the tenant who has this refresh token knows of it. */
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

  /** The person's access token, while it is good for a while yet. */
  const freshIn = async (view: Vault): Promise<AccessToken | undefined> => {
    const token = (await view.get("accessToken")) as AccessToken | undefined;
    return token !== undefined &&
      Date.parse(token.expiresAt) - Date.now() > TOKEN_LEFT_MS
      ? token
      : undefined;
  };
  const isConnected = async (admitted: AdmittedOAuth): Promise<boolean> =>
    (await freshIn(askedOf(admitted).view(vaultOf(admitted)))) !== undefined;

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
      vault: JSON.stringify([
        oauthAuthorizationCode.id,
        "client",
        server.issuer,
        redirectUri,
      ]),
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
        profile: "oauth-authorization-code",
        target: policy.issuer,
        origin,
        environment: options.environment,
        configurationVersion: run.configurationVersion,
        nodes: [],
        inputs: {},
      },
      oauthAuthorizationCode.id,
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

  /** The steps, each of which sends what is good for once only once. */
  const operatorsOf = (
    admitted: AdmittedOAuth,
    server: ResolvedAuthorizationServer,
    clients: ReturnType<typeof clientsOf>,
    given: OAuthClients,
  ): OAuthOperators => {
    const { policy, scopes } = admitted.provider;
    const vault = vaultOf(admitted);
    const place = digest(placeOf(admitted));
    const view = askedOf(admitted).view(vault);
    const operatorsBy = (reach: typeof fetch) =>
      oauthOperators({
        server,
        clients: given,
        redirectUri,
        scopes,
        resource: policy.resource,
        registration: policy.registration,
        fetch: reach,
      });
    const { registerClient, exchangeCode } = operatorsBy(options.fetch);
    // Nothing was asked of the provider. By then the other call is over.
    const taken = { outcome: "unavailable", retryAfter: LEASE_MS } as const;

    /**
     * Refreshes with `token`, as the only one who does, and keeps what it gets.
     * Answers `replaced` where another run had it replaced in the meantime.
     */
    const refreshWith = (
      token: string,
      context: Parameters<OAuthOperators["refresh"]>[0],
      keepAll: (values: Refreshed) => Promise<void>,
    ) => {
      const one = tokenOf(admitted, token);
      return alone(store, admitted, one.vault, async () => {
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
                // Looked at last: this caller may have been given up on, and
                // others have been given the token again and sent it.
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
            // If the store fails, the run is still to keep them itself.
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
        (await alone(store, admitted, clients.vault, async () => {
          const there = await clients.held();
          return there === undefined
            ? registerClient(context)
            : {
                outcome: "registered" as const,
                values: { client: { clientId: there.client.client_id } },
              };
        })) ?? taken,

      refresh: async (context) => {
        const done = await alone(store, admitted, vault, async () => {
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
            };
          }
          const keepAll = async (values: Refreshed): Promise<void> => {
            const { scope } = values.accessToken;
            const got = scope === undefined ? scopes : splitScope(scope);
            // With less than was asked for the person is asked again.
            if (!scopes.every((each) => got.includes(each))) return;
            // Before another run may refresh.
            for (const fact of ["refreshToken", "accessToken"] as const) {
              await keep(view, fact, values[fact], known[fact]);
            }
          };
          for (;;) {
            const token = await latestOf(admitted, refreshToken);
            if (token === undefined) {
              return { outcome: "refreshRejected" as const };
            }
            const answer = await refreshWith(token, context, keepAll);
            if (answer !== "replaced") return answer;
          }
        });
        if (done?.outcome === "clientRejected") {
          await clients.forget(context.values.client.clientId);
        }
        return done ?? taken;
      },

      exchangeCode: async (context) => {
        const { authorizationCode, client } = context.values;
        const asked = isoNow();
        // A refresh that is out by now may yet reach the provider after the code.
        const none = await noTrade(store, admitted, vault);
        const answer = await sentOnce(
          vault,
          `${CODE}#sent:${digest(authorizationCode.code)}`,
          place,
          () => exchangeCode(context),
          ({ outcome }) =>
            outcome === "rateLimited" || outcome === "unavailable",
        );
        if (answer?.outcome === "clientRejected") {
          await clients.forget(client.clientId);
        }
        if (answer?.outcome === "exchanged") {
          // If the store fails, the tokens are still for the run to keep.
          await tokenOf(admitted, answer.values.refreshToken)
            .givenAgain(asked, none === undefined ? undefined : place)
            .catch(() => undefined);
        }
        return answer ?? { outcome: "codeRejected" };
      },
    };
  };

  const adaptersOf = async (
    admitted: AdmittedOAuth,
  ): Promise<Adapters<Facts, Operators>> => {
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
        probes: { client: async () => ({ held: false }), accessToken },
        operators: {
          registerClient: async () => ({ outcome: "unsupported" }),
          refresh: async () => ({ outcome: "clientRejected" }),
          exchangeCode: async () => ({ outcome: "clientRejected" }),
        },
      };
    }
    const clients = clientsOf(admitted, server);
    return {
      probes: {
        client: async () => {
          const there = await clients.held();
          return there === undefined
            ? { held: false }
            : { held: true, value: { clientId: there.client.client_id } };
        },
        accessToken,
      },
      operators: operatorsOf(admitted, server, clients, await clients.calls()),
    };
  };

  const {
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
    latestKey,
    says,
    wake,
  } = createRuns<OAuthRun, AdmittedOAuth>({
    name: "oauth",
    store,
    identity: options.identity,
    origin,
    path: KERNEL_OAUTH_PATH,
    service: "The connection",
    flow: oauthAuthorizationCode,
    returnUrl: (runId) => options.returnUrl(runId),
    admit: admitRun,
    isCurrent: async (actor, run) =>
      (await options.provider(actor, run.provider))?.configurationVersion ===
      run.configurationVersion,
    advance: async (admitted, answer) => {
      const { actor, run } = admitted;
      return askedOf(admitted).advance(
        {
          runId: run.id,
          journal: storeJournal(store, {
            tenant: actor.tenantId,
            runId: run.id,
            subjectId: run.subjectId,
          }),
          vault: vaultOf(admitted),
          adapters: await adaptersOf(admitted),
        },
        answer,
      );
    },
  });

  /**
   * A run that asks the person to approve has looked for a token before. Where
   * another run of theirs has one by now, a new run goes on in its place.
   */
  const settled = async (
    admitted: AdmittedOAuth,
    status: RunStatus,
  ): Promise<{
    readonly admitted: AdmittedOAuth;
    readonly status: RunStatus;
  }> => {
    if (status.status !== "awaiting" || !(await isConnected(admitted))) {
      return { admitted, status };
    }
    const { actor, run } = admitted;
    const place = latestKey(actor, run.provider);
    const next = await admit(actor, await handOver(admitted, place));
    return { admitted: next, status: await goOnSoon(next) };
  };

  const beginOAuth = async (
    actor: ActorContext,
    request: Request,
  ): Promise<Response> => {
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
    const { admitted, status } = await settled(begun.admitted, begun.status);
    return json(admitted.run.id, status);
  };

  const answered = async (
    admitted: AdmittedOAuth,
    request: Request,
  ): Promise<Response> => {
    const body = answerSchema.parse(await boundedJson(request, 4096));
    const choice = await chosen(admitted, body);
    if (choice instanceof Response) return choice;
    // It is done at the provider, and the return from there says that it was.
    if (choice.action.leavesPage) {
      throw new AuthorizationError("invalid_request");
    }
    const status = await goOnSoon(admitted, {
      requestId: body.requestId,
      action: choice.action.id,
    });
    return json(admitted.run.id, status);
  };

  const silent = (runId: string): Response =>
    says(
      runId,
      "The provider did not answer. Load this page again in a moment.",
      503,
    );
  /** Has a page of the host say so where the provider does not answer now. */
  const orSilent = async (
    runId: string,
    work: () => Promise<Response>,
  ): Promise<Response> => {
    try {
      return await work();
    } catch (error) {
      if (isDown(error)) return silent(runId);
      throw error;
    }
  };

  /** Where the provider takes the person, or why it takes nobody. */
  const visit = async (
    { provider }: AdmittedOAuth,
    server: ResolvedAuthorizationServer,
    client: ResolvedClient,
  ): Promise<
    | ({ readonly to: string; readonly state: string } & Pick<
        OAuthHandOff,
        "issuer" | "verifier"
      >)
    | { readonly outcome: "clientRejected" | "requestRejected" }
  > => {
    const context: AuthorizationCodeContext = {
      signal: AbortSignal.timeout(LEASE_MS / 2),
      environment: { fetch: options.fetch, now: Date.now, origin },
    };
    let start: Awaited<ReturnType<typeof beginAuthorizationCode>>;
    try {
      start = await beginAuthorizationCode(context, {
        server,
        client,
        policy: provider.policy,
        scopes: provider.scopes,
      });
    } catch (error) {
      // A provider that was sent the request beforehand may have refused it.
      const refusal = (error as { readonly cause?: unknown }).cause;
      if (
        refusal instanceof oauth.ResponseBodyError &&
        refusal.status < 500 &&
        refusal.status !== 429
      ) {
        return {
          outcome:
            refusal.error === "invalid_client"
              ? "clientRejected"
              : "requestRejected",
        };
      }
      throw new ConnectorError("upstream-unavailable");
    }
    const given = start.kind === "handoff" ? start.handoff.private : {};
    const { authorizationUrl: to, state, verifier } = given;
    return to === undefined || state === undefined || verifier === undefined
      ? { outcome: "requestRejected" }
      : { to, state, issuer: server.issuer, verifier };
  };

  const human = (first: AdmittedOAuth): Promise<Response> =>
    orSilent(first.run.id, async () => {
      const { admitted, status } = await settled(first, await goOnSoon(first));
      const { id } = admitted.run;
      if (status.status === "busy") return inUse(id);
      const back = redirect(options.returnUrl(id));
      if (status.status !== "awaiting") return back;
      const { requestId, operator } = status.request;
      const server = await serverOf(admitted);
      const clients = server && clientsOf(admitted, server);
      const client = await clients?.held();
      const visited =
        server === undefined || client === undefined
          ? ({ outcome: "clientRejected" } as const)
          : await visit(admitted, server, client);
      if ("outcome" in visited) {
        if (client !== undefined && visited.outcome === "clientRejected") {
          await clients?.forget(client.client.client_id);
        }
        await goOnSoon(admitted, { requestId, outcome: visited.outcome });
        return back;
      }
      await keepHandOff<OAuthHandOff>(admitted, visited.state, {
        schemaVersion: 1,
        runId: id,
        requestId,
        operator,
        issuer: visited.issuer,
        verifier: visited.verifier,
      });
      return redirect(visited.to);
    });

  /**
   * What the return says, once it is known to be from the provider the person
   * was sent to. With an error too (RFC 9207, section 2.4).
   */
  const observed = (
    url: URL,
    { policy }: KernelOAuthProvider,
    server: ResolvedAuthorizationServer,
    verifier: string,
  ): {
    readonly outcome: string;
    readonly values?: Readonly<Record<string, unknown>>;
  } => {
    const all = (name: string) => url.searchParams.getAll(name);
    const issuers = all("iss");
    const named =
      policy.responseIssuerParameter === "required" ||
      server.metadata.authorization_response_iss_parameter_supported === true;
    if (
      issuers.length > 1 ||
      (issuers.length === 0 ? named : issuers[0] !== server.issuer)
    ) {
      throw denied();
    }
    const [said, ...more] = [...all("code"), ...all("error")];
    // One of the two, once.
    if (!said || more.length > 0 || said.length > 2048) throw denied();
    if (url.searchParams.has("code")) {
      return {
        outcome: "approved",
        values: { [CODE]: { code: said, verifier } },
      };
    }
    return {
      outcome: Object.hasOwn(RETURN_ERRORS, said)
        ? RETURN_ERRORS[said]!
        : "requestRejected",
    };
  };

  const returned = async (actor: ActorContext, url: URL): Promise<Response> => {
    const handOff = await handOffOf<OAuthHandOff>(actor, url);
    if (handOff === undefined) throw denied();
    const { requestId, issuer, verifier } = handOff;
    const admitted = await admit(
      actor,
      await current(actor.tenantId, handOff.runId),
    );
    const { id } = admitted.run;
    return orSilent(id, async () => {
      const server = await serverOf(admitted);
      // A code goes to no provider but the one that gave it.
      if (server === undefined || server.issuer !== issuer) throw denied();
      const seen = observed(url, admitted.provider, server, verifier);
      const status = await goOnSoon(admitted, { requestId, ...seen });
      return status.status === "busy" || waitsFor(status, requestId)
        ? inUse(id)
        : redirect(options.returnUrl(id));
    });
  };

  return {
    http: (request) =>
      http(request, {
        begin: beginOAuth,
        state: async (first) => {
          const { admitted, status } = await settled(first, await goOn(first));
          return json(admitted.run.id, status);
        },
        human,
        answered,
        returns: { [KERNEL_OAUTH_RETURN]: returned },
      }),
    wake,
  };
}
