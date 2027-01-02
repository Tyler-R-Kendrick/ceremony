/**
 * The machine steps of the authorization code flow, as calls to a provider.
 *
 * A step is one request, and its answer becomes one of the outcomes the step
 * declares. An answer that none of them describes is thrown, which the runner
 * records as a defect. What is thrown never has text from the answer or from
 * the failure below it, since either can repeat a code, a token or a secret.
 */
import * as oauth from "oauth4webapi";
import { z } from "zod";
import type { oauthAuthorizationCode } from "../../kernel/flows/catalog.js";
import type { Adapters } from "../../kernel/index.js";
import type {
  ResolvedClient,
  StoredClientRegistration,
} from "../connectors/auth/client.js";
import type { ResolvedAuthorizationServer } from "../connectors/auth/discovery.js";
import { resourceParameters } from "../connectors/auth/permissions.js";
import {
  boundedResponseJson,
  tooLargeAfterSend,
} from "../connectors/auth/response-bound.js";
import { requestOptions } from "../connectors/auth/wire.js";
import { CALL_MS, neverSent, within } from "./calls.js";

/** How long one step may take. */
export const OAUTH_CALL_MS = CALL_MS;

/** What the host is to the provider. */
export interface OAuthClients {
  /** The client the host has there now, configured or registered before. */
  held(): Promise<ResolvedClient | undefined>;
  /**
   * Keeps a client the provider has issued, in place of the one before. Left
   * out where the host may not register itself.
   */
  keep?(registration: StoredClientRegistration): Promise<void>;
}

export interface OAuthCalls {
  /** The provider's endpoints, which have passed the host's policy. */
  readonly server: ResolvedAuthorizationServer;
  readonly clients: OAuthClients;
  /** Where the provider sends the person back to. */
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  /** The API the token is for (RFC 8707). */
  readonly resource?: string | undefined;
  /** What a registration says of the host. */
  readonly registration?:
    | {
        readonly clientName?: string | undefined;
        readonly clientAuthentication?: ResolvedClient["method"] | undefined;
      }
    | undefined;
  /** Reaches the provider. */
  readonly fetch?: typeof fetch;
  /** The host's clock, which the life of a token is measured on. */
  readonly now?: () => number;
  /** In place of `OAUTH_CALL_MS`. */
  readonly limitMs?: number;
}

export type OAuthOperators = Adapters<
  typeof oauthAuthorizationCode.facts,
  typeof oauthAuthorizationCode.operators
>["operators"];

/** An answer that says something about what was asked for. */
interface Answer {
  readonly ok: boolean;
  /** Undefined when it is no JSON. */
  readonly body: unknown;
}

/** An answer that says the same whatever was asked for. */
interface NoAnswer {
  readonly outcome:
    | "rateLimited"
    /** The provider did not take the request. */
    | "unavailable"
    /** The request was sent, and what came of it is not known. */
    | "timedOut";
  readonly retryAfter?: number;
}

/** What the errors of a token endpoint say of a request (RFC 6749, 5.2). */
const TOKEN_ERRORS = {
  invalid_client: "clientRejected",
  invalid_request: "requestRejected",
  unauthorized_client: "requestRejected",
  unsupported_grant_type: "requestRejected",
  invalid_scope: "requestRejected",
  // RFC 8707, section 2.
  invalid_target: "requestRejected",
} as const;

/** RFC 7591, section 3.2.2. */
const REGISTRATION_ERRORS: ReadonlySet<string> = new Set([
  "invalid_redirect_uri",
  "invalid_client_metadata",
  "invalid_software_statement",
  "unapproved_software_statement",
]);

const REGISTRATION_METHODS = [
  "client_secret_basic",
  "client_secret_post",
  "none",
] as const;

const errorSchema = z.object({ error: z.string() });

const tokensSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().regex(/^bearer$/i),
  // Some providers write the number as text.
  expires_in: z.union([
    z.number().nonnegative().max(1e10),
    z
      .string()
      .regex(/^\d{1,10}$/)
      .transform(Number),
  ]),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

const registeredSchema = z.object({
  client_id: z.string().min(1).max(2048),
  client_secret: z.string().min(1).max(4096).optional(),
  client_secret_expires_at: z.number().int().nonnegative().optional(),
  redirect_uris: z.array(z.string().max(2048)).max(32).optional(),
  token_endpoint_auth_method: z.string().max(64).optional(),
  registration_access_token: z.string().max(4096).optional(),
  registration_client_uri: z.string().max(2048).optional(),
});

/** How long the provider asked to be left alone, in milliseconds from `now`. */
function restIn(headers: Headers, now: number): number | undefined {
  const text = headers.get("retry-after") ?? "";
  const rest = /^\d+$/.test(text)
    ? Number(text) * 1000
    : Date.parse(text) - now;
  return rest > 0 ? rest : undefined;
}

export function oauthOperators(calls: OAuthCalls): OAuthOperators {
  const { server, clients, redirectUri } = calls;
  const { metadata } = server;
  const now = calls.now ?? Date.now;
  const limitMs = calls.limitMs ?? OAUTH_CALL_MS;
  const resource = resourceParameters(calls.resource);

  const network = {
    fetch: calls.fetch ?? fetch,
    // The limit of the step comes first.
    timeoutMs: 2 * limitMs,
    allowLoopbackHttp: server.allowLoopbackHttp,
  };

  /** Makes one request, and has its answer in the time a step has. */
  const ask = async (
    step: string,
    send: (signal: AbortSignal) => Promise<Response>,
  ): Promise<Answer | NoAnswer> => {
    const answered = async (
      signal: AbortSignal,
    ): Promise<Answer | NoAnswer> => {
      const response = await send(signal);
      const { status, ok, headers } = response;
      const rest = restIn(headers, now());
      const retryAfter = rest === undefined ? {} : { retryAfter: rest };
      if (status === 429) return { outcome: "rateLimited", ...retryAfter };
      if (status === 503) return { outcome: "unavailable", ...retryAfter };
      if (status >= 500) return { outcome: "timedOut" };
      const body = await boundedResponseJson(response).catch(
        (error: unknown) => {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        },
      );
      return { ok, body };
    };
    try {
      return await within<Answer | NoAnswer, NoAnswer>(
        limitMs,
        { outcome: "timedOut" },
        answered,
      );
    } catch (error) {
      if (tooLargeAfterSend(error)) return { outcome: "timedOut" };
      if (neverSent(error)) return { outcome: "unavailable" };
      throw new Error(`${step}: the connection to the provider failed`);
    }
  };

  const errorIn = ({ body }: Answer): string | undefined =>
    errorSchema.safeParse(body).data?.error;

  /** One request to the token endpoint, by the client the run was given. */
  const trade = async (
    step: "refresh" | "exchangeCode",
    clientId: string,
    grant: string,
    parameters: Readonly<Record<string, string>>,
  ): Promise<
    | NoAnswer
    | { readonly outcome: "clientRejected" | "requestRejected" | "refused" }
    | { readonly tokens: z.output<typeof tokensSchema>; readonly began: number }
  > => {
    const held = await clients.held();
    if (held?.client.client_id !== clientId) {
      return { outcome: "clientRejected" };
    }
    // The life of a token begins before its answer arrives.
    const began = now();
    const answer = await ask(step, (signal) =>
      oauth.genericTokenEndpointRequest(
        metadata,
        held.client,
        held.authentication(),
        grant,
        { ...parameters, ...resource },
        { ...requestOptions(network), signal },
      ),
    );
    if ("outcome" in answer) return answer;
    const error = errorIn(answer);
    if (error === "invalid_grant") return { outcome: "refused" };
    if (error !== undefined && Object.hasOwn(TOKEN_ERRORS, error)) {
      return { outcome: TOKEN_ERRORS[error as keyof typeof TOKEN_ERRORS] };
    }
    const tokens = answer.ok ? tokensSchema.safeParse(answer.body) : undefined;
    if (error !== undefined || !tokens?.success) {
      throw new Error(`${step}: the provider gave an answer nobody expects`);
    }
    return { tokens: tokens.data, began };
  };

  const accessTokenOf = (
    { access_token, expires_in, scope }: z.output<typeof tokensSchema>,
    began: number,
  ) => ({
    token: access_token,
    expiresAt: new Date(began + expires_in * 1000).toISOString(),
    ...(scope === undefined ? {} : { scope }),
  });

  return {
    registerClient: async () => {
      const { keep } = clients;
      const endpoint = metadata.registration_endpoint;
      const supported: readonly string[] =
        metadata.token_endpoint_auth_methods_supported ?? [
          "client_secret_basic",
        ];
      const preferred = calls.registration?.clientAuthentication;
      const method = REGISTRATION_METHODS.find(
        (each) =>
          supported.includes(each) &&
          (preferred === undefined || each === preferred),
      );
      if (
        keep === undefined ||
        endpoint === undefined ||
        method === undefined
      ) {
        return { outcome: "unsupported" };
      }
      const grantTypes = ["authorization_code", "refresh_token"];
      const answer = await ask("registerClient", (signal) =>
        oauth.dynamicClientRegistrationRequest(
          metadata,
          {
            client_name: calls.registration?.clientName ?? "Ceremony",
            application_type: "web",
            redirect_uris: [redirectUri],
            grant_types: grantTypes,
            response_types: ["code"],
            token_endpoint_auth_method: method,
          },
          { ...requestOptions(network), signal },
        ),
      );
      if ("outcome" in answer) return answer;
      const error = errorIn(answer);
      if (error !== undefined && REGISTRATION_ERRORS.has(error)) {
        return { outcome: "registrationRejected" };
      }
      const said = answer.ok
        ? registeredSchema.safeParse(answer.body)
        : undefined;
      if (error !== undefined || !said?.success) {
        throw new Error(
          "registerClient: the provider gave an answer nobody expects",
        );
      }
      const registered = said.data;
      // The provider may have changed what was asked for (RFC 7591, 3.2.1).
      const given = registered.token_endpoint_auth_method ?? method;
      const usable = REGISTRATION_METHODS.find((each) => each === given);
      if (
        usable === undefined ||
        (usable !== "none" && registered.client_secret === undefined) ||
        registered.redirect_uris?.includes(redirectUri) === false
      ) {
        return { outcome: "registrationRejected" };
      }
      await keep({
        issuer: server.issuer,
        clientId: registered.client_id,
        clientSecret: registered.client_secret,
        clientSecretExpiresAt: registered.client_secret_expires_at,
        tokenEndpointAuthMethod: usable,
        redirectUris: [redirectUri],
        grantTypes,
        registrationEndpoint: endpoint,
        registeredAt: now(),
        registrationAccessToken: registered.registration_access_token,
        registrationClientUri: registered.registration_client_uri,
      });
      return {
        outcome: "registered",
        values: { client: { clientId: registered.client_id } },
      };
    },

    refresh: async ({ values: { client, refreshToken } }) => {
      // Without a scope the request is for all that was approved.
      const traded = await trade("refresh", client.clientId, "refresh_token", {
        refresh_token: refreshToken,
      });
      if (!("tokens" in traded)) {
        return traded.outcome === "refused"
          ? { outcome: "refreshRejected" }
          : { ...traded, outcome: traded.outcome };
      }
      const { tokens, began } = traded;
      return {
        outcome: "refreshed",
        values: {
          accessToken: accessTokenOf(tokens, began),
          // One that is not replaced goes on being good (RFC 6749, section 6).
          refreshToken: tokens.refresh_token ?? refreshToken,
        },
      };
    },

    exchangeCode: async ({ values: { client, authorizationCode } }) => {
      const traded = await trade(
        "exchangeCode",
        client.clientId,
        "authorization_code",
        {
          code: authorizationCode.code,
          code_verifier: authorizationCode.verifier,
          redirect_uri: redirectUri,
        },
      );
      if (!("tokens" in traded)) {
        return traded.outcome === "refused"
          ? { outcome: "codeRejected" }
          : { ...traded, outcome: traded.outcome };
      }
      const { tokens, began } = traded;
      if (tokens.refresh_token === undefined) {
        throw new Error("exchangeCode: the provider gave no refresh token");
      }
      return {
        outcome: "exchanged",
        values: {
          accessToken: accessTokenOf(tokens, began),
          refreshToken: tokens.refresh_token,
        },
      };
    },
  };
}
