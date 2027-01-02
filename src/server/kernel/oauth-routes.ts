/**
 * The authorization code flow on the kernel, for a browser.
 *
 * What its runs have in common with the runs of other connections is in `runs.ts`,
 * and with those of other OAuth flows in `oauth-runs.ts`. Each visit to the provider
 * has a `state` and a verifier of its own. A return is taken only in the session
 * that was sent, with the `state` of one of its visits, and from the issuer the run
 * is for. All of that is looked at before the run is told anything.
 *
 * A code is kept for the session it was given to. It is good for once: it is written
 * down before it is sent that it is, and one that was sent is not sent again unless
 * the provider has said that it did not take it.
 */
import * as oauth from "oauth4webapi";
import { z } from "zod";
import type { ActorContext } from "../../core/operation-contracts.js";
import { oauthAuthorizationCode } from "../../kernel/flows/catalog.js";
import { LEASE_MS } from "../../kernel/index.js";
import { boundedJson } from "../authorization.js";
import {
  beginAuthorizationCode,
  type AuthorizationCodeContext,
} from "../connectors/auth/authorization-code.js";
import type { ResolvedClient } from "../connectors/auth/client.js";
import type { ResolvedAuthorizationServer } from "../connectors/auth/discovery.js";
import { ConnectorError } from "../connectors/errors.js";
import { AuthorizationError } from "../identity.js";
import {
  createOAuthRuns,
  isDown,
  nobody,
  sentOnce,
  type AdmittedOAuth,
  type KernelOAuth,
  type KernelOAuthOptions,
  type KernelOAuthProvider,
  type OAuthTools,
  type Reached,
} from "./oauth-runs.js";
import { oauthOperators, type OAuthOperators } from "./oauth.js";
import { redirect } from "./pages.js";
import { denied, digest, waitsFor, type HandOff } from "./runs.js";

export type {
  KernelOAuth,
  KernelOAuthHost,
  KernelOAuthOptions,
  KernelOAuthProvider,
} from "./oauth-runs.js";

export const KERNEL_OAUTH_PATH = "/api/v1/kernel/oauth/";
/** Where every provider sends the person back to. */
export const KERNEL_OAUTH_RETURN = `${KERNEL_OAUTH_PATH}return`;
const CODE = "authorizationCode";

interface OAuthHandOff extends HandOff {
  /** Who the person was sent to. */
  readonly issuer: string;
  readonly verifier: string;
}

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

/** The steps, each of which sends what is good for once only once. */
const operatorsOf = (
  reached: Reached,
  { stepsOf, approvedBy, vaultOf }: OAuthTools,
): OAuthOperators => {
  const { admitted, clients, calls } = reached;
  const { exchangeCode } = oauthOperators(calls);
  return {
    ...stepsOf(reached, (reach) => oauthOperators({ ...calls, fetch: reach })),

    exchangeCode: async (context) => {
      const { authorizationCode, client } = context.values;
      const answer = await approvedBy(
        admitted,
        () =>
          sentOnce(
            vaultOf(admitted),
            `${CODE}#sent:${digest(authorizationCode.code)}`,
            // The mark of a code is never looked at for where it was made.
            CODE,
            () => exchangeCode(context),
            ({ outcome }) =>
              outcome === "rateLimited" || outcome === "unavailable",
          ),
        (said) =>
          said?.outcome === "exchanged" ? said.values.refreshToken : undefined,
      );
      if (answer?.outcome === "clientRejected") {
        await clients.forget(client.clientId);
      }
      return answer ?? { outcome: "codeRejected" };
    },
  };
};

const unreached: OAuthOperators = {
  ...nobody,
  exchangeCode: async () => ({ outcome: "clientRejected" }),
};

export function createKernelOAuth(options: KernelOAuthOptions): KernelOAuth {
  const {
    admit,
    beginFor,
    chosen,
    clientsOf,
    current,
    goOn,
    goOnSoon,
    handOffOf,
    http,
    inUse,
    json,
    keepHandOff,
    says,
    serverOf,
    settled,
    wake,
  } = createOAuthRuns(options, {
    flow: oauthAuthorizationCode,
    name: "oauth",
    path: KERNEL_OAUTH_PATH,
    redirectUri: options.origin + KERNEL_OAUTH_RETURN,
    ownPrefixes: [CODE],
    operatorsOf,
    unreached,
  });

  const state = async (first: AdmittedOAuth): Promise<Response> => {
    const { admitted, status } = await settled(first, await goOn(first));
    return json(admitted.run.id, status);
  };

  const answered = async (
    admitted: AdmittedOAuth,
    request: Request,
  ): Promise<Response> => {
    const body = answerSchema.parse(await boundedJson(request, 4096));
    const choice = await chosen(admitted, body);
    if (choice instanceof Response) return state(admitted);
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
      environment: {
        fetch: options.fetch,
        now: Date.now,
        origin: options.origin,
      },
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
        begin: async (actor, asked) => {
          const begun = await beginFor(actor, asked);
          return begun instanceof Response
            ? begun
            : json(begun.admitted.run.id, begun.status);
        },
        state,
        human,
        answered,
        returns: { [KERNEL_OAUTH_RETURN]: returned },
      }),
    wake,
  };
}
