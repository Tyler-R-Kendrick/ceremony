import { z } from "zod";
import { githubAppManifest, githubWorkflows } from "../github.js";
import { serviceManifests } from "../services.js";
import { jiraManifest } from "../recipes/jira.js";
import { AuthorizationError, type HostIdentityAdapter } from "../identity.js";
import {
  assertRequestBoundary,
  boundedJson,
  reserveRequest,
} from "../authorization.js";
import { teachingHttp } from "../teaching-http.js";
import {
  connectorRequestNeedsActor,
  type ConnectorHttpHandler,
} from "../connectors/commands/http.js";
import type { GitHubRuntime } from "../github-runtime.js";
import { KERNEL_CLIENT_CREDENTIALS_PATH } from "../kernel/client-credentials-routes.js";
import {
  KERNEL_API_KEY_PATH,
  KERNEL_HTTP_BASIC_PATH,
} from "../kernel/credential-routes.js";
import { KERNEL_DEVICE_PATH } from "../kernel/device-routes.js";
import { KERNEL_OAUTH_PATH } from "../kernel/oauth-routes.js";
import { KERNEL_GITHUB_PATH } from "../kernel/routes.js";
import { KERNEL_TOKEN_EXCHANGE_PATH } from "../kernel/token-exchange-routes.js";
import type { TeachingRuntime } from "../teaching-runtime.js";
import {
  validContinuationWorker,
  type DispatchReport,
} from "./continuations.js";
import { AsyncCeremonyEnvironment } from "../async-environment.js";
import { authenticatedActor, requireCapability } from "../identity.js";
import { PersistenceConflict } from "../persistence/index.js";
import { SYSTEM_TENANT } from "../system-tenants.js";

type BrowserIdentity = HostIdentityAdapter & {
  login(request: Request): Promise<Response>;
  callback(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
};
function browserIdentity(identity: HostIdentityAdapter): BrowserIdentity {
  if (
    !("login" in identity) ||
    typeof identity.login !== "function" ||
    !("callback" in identity) ||
    typeof identity.callback !== "function" ||
    !("logout" in identity) ||
    typeof identity.logout !== "function"
  )
    throw new Error("Hosted identity unavailable");
  return identity as BrowserIdentity;
}
async function hostedIdentityCommand(
  request: Request,
  runtime: TeachingRuntime,
  path: string,
): Promise<Response> {
  if (request.method !== "POST")
    throw new AuthorizationError("invalid_request");
  if (
    !z
      .object({})
      .strict()
      .safeParse(await boundedJson(request, 1024)).success
  )
    throw new AuthorizationError("invalid_request");
  await reserveRequest(
    runtime.store,
    {
      tenantId: SYSTEM_TENANT.hosted,
      subjectId: "authentication-boundary",
      sessionId: "server",
      actorKind: "system",
      capabilities: [],
    },
    120,
  );
  const identity = browserIdentity(runtime.identity);
  const response = path.endsWith("/login")
    ? await identity.login(request)
    : await identity.logout(request);
  if (response.status !== 303)
    throw new Error("Hosted identity response unavailable");
  const headers = new Headers(response.headers);
  headers.delete("location");
  headers.set("cache-control", "no-store");
  headers.set("referrer-policy", "no-referrer");
  if (path.endsWith("/logout")) {
    headers.set("clear-site-data", '"cache", "cookies", "storage"');
    return Response.json({ signedOut: true }, { headers });
  }
  const authorizationUrl = response.headers.get("location");
  if (!authorizationUrl)
    throw new Error("Hosted identity response unavailable");
  return Response.json({ authorizationUrl }, { headers });
}

/** One mounted hosted route, also used by real HTTP identity integration tests. Human auth responses are never agent tools. */
export async function hostedHttp(
  request: Request,
  runtime: GitHubRuntime,
  startAgent: (runId: string, turnId: string) => Promise<void>,
  worker?: {
    secret: string | undefined;
    dispatch(): Promise<DispatchReport | void>;
  },
  mcp?: { fetch(request: Request): Promise<Response | undefined> },
  connectors?: ConnectorHttpHandler,
): Promise<Response> {
  try {
    // Before the browser boundary, deliberately. That boundary is a CSRF
    // defence for requests authenticated by an ambient cookie: it requires an
    // Origin header equal to this app's. An MCP client is not a browser, sends
    // no Origin, and carries a bearer token that a hostile page cannot cause to
    // be attached — so the check would reject every MCP request while
    // defending against nothing. The MCP handler does its own authentication
    // and answers only its own two paths, returning undefined for the rest.
    const handled = await mcp?.fetch(request);
    if (handled) return handled;
    const path = new URL(request.url).pathname;
    // Teaching owns its boundary, including same-origin private human forms.
    if (path.startsWith("/api/v1/teaching/"))
      return await teachingHttp(request, runtime, startAgent);
    // The connections on the kernel have their own boundary too: the return from
    // a provider and the hand-off are pages a person is sent to.
    if (runtime.kernelGitHub && path.startsWith(KERNEL_GITHUB_PATH))
      return await runtime.kernelGitHub.http(request);
    if (runtime.kernelOAuth && path.startsWith(KERNEL_OAUTH_PATH))
      return await runtime.kernelOAuth.http(request);
    if (runtime.kernelDevice && path.startsWith(KERNEL_DEVICE_PATH))
      return await runtime.kernelDevice.http(request);
    if (
      runtime.kernelClientCredentials &&
      path.startsWith(KERNEL_CLIENT_CREDENTIALS_PATH)
    )
      return await runtime.kernelClientCredentials.http(request);
    if (
      runtime.kernelTokenExchange &&
      path.startsWith(KERNEL_TOKEN_EXCHANGE_PATH)
    )
      return await runtime.kernelTokenExchange.http(request);
    if (runtime.kernelApiKey && path.startsWith(KERNEL_API_KEY_PATH))
      return await runtime.kernelApiKey.http(request);
    if (runtime.kernelHttpBasic && path.startsWith(KERNEL_HTTP_BASIC_PATH))
      return await runtime.kernelHttpBasic.http(request);
    // Also before the browser boundary, and for two distinct reasons. The
    // connector handler enforces its own boundary, bounded bodies and rate
    // limit, so wrapping it here would double-check its mutations; and its
    // provider callback is a GET top-level navigation, like the existing
    // installation return, which carries no Origin header and would be
    // rejected outright by a check meant for ambient-cookie mutations. Its
    // event route authenticates by signature instead of session, and answers
    // for itself. Anything it does not own returns undefined and falls
    // through to the routes below.
    if (connectors && path.startsWith("/api/v1/connectors/")) {
      // A provider delivery carries no session, so the event routes are
      // resolved without one and authenticate by signature inside the handler.
      // Requiring a session for them would answer 401 before verification ever
      // ran, which is what made the whole event surface unreachable here.
      const actor = connectorRequestNeedsActor(path)
        ? await authenticatedActor(request, runtime.identity)
        : undefined;
      const handled = await connectors(request, actor);
      if (handled) return handled;
    }
    assertRequestBoundary(request, { origin: runtime.origin });
    if (path === "/api/environment") {
      const actor = await authenticatedActor(request, runtime.identity);
      requireCapability(actor, "executor");
      if (actor.actorKind !== "human") throw new AuthorizationError("denied");
      await reserveRequest(runtime.store, actor);
      const environment = new AsyncCeremonyEnvironment(runtime.store);
      const result =
        request.method === "GET"
          ? await environment.describe(actor)
          : request.method === "POST"
            ? await environment.update(
                actor,
                await boundedJson(request, 131072),
              )
            : undefined;
      if (!result) throw new AuthorizationError("invalid_request");
      return Response.json(result, {
        headers: {
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-robots-tag": "noindex",
        },
      });
    }
    if (path === "/api/internal/continuations") {
      if (
        request.method !== "GET" ||
        !worker ||
        !validContinuationWorker(request, worker.secret)
      )
        throw new AuthorizationError("denied");
      const sweep = await worker.dispatch();
      return Response.json(
        { dispatched: true, ...(sweep ? { sweep } : {}) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (path === "/api/config" && request.method === "GET") {
      let authored: Awaited<
        ReturnType<TeachingRuntime["authoring"]["listManifests"]>
      > = [];
      // The directory asks whether this host wants an account from this same
      // answer rather than a second call, so a signed-in caller has to be told
      // so here or it is asked to sign in again. Signed in is signed in
      // whether or not listing what this caller authored then succeeds.
      let authenticated = false;
      try {
        const actor = await authenticatedActor(request, runtime.identity);
        authenticated = true;
        authored = await runtime.authoring.listManifests(actor);
      } catch {
        authored = [];
      }
      const connectors = [
        ...runtime.connectors,
        ...authored.map((item) => item.id),
      ];
      return Response.json(
        {
          manifests: [githubAppManifest],
          liveManifests: [
            githubAppManifest,
            ...serviceManifests,
            jiraManifest,
            ...authored,
          ].filter((manifest) => connectors.includes(manifest.id)),
          liveAvailable: true,
          teachingAvailable: true,
          teachingAuthenticated: authenticated,
          teachingConnectors: connectors,
          // Those of them that this host connects on the kernel.
          kernelConnectors: runtime.kernelGitHub ? ["github"] : [],
          generationAvailable: false,
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (path === "/api/workflows/github" && request.method === "GET")
      return Response.json(githubWorkflows, {
        headers: { "cache-control": "no-store" },
      });
    if (path === "/api/auth/callback")
      return await browserIdentity(runtime.identity).callback(request);
    if (path === "/api/auth/login" || path === "/api/auth/logout")
      return await hostedIdentityCommand(request, runtime, path);
    return await teachingHttp(request, runtime, startAgent);
  } catch (error) {
    const status =
      error instanceof z.ZodError
        ? 400
        : error instanceof AuthorizationError
          ? {
              unauthenticated: 401,
              denied: 403,
              invalid_request: 400,
              rate_limited: 429,
            }[error.code]
          : error instanceof PersistenceConflict
            ? 409
            : 503;
    return Response.json(
      {
        error:
          error instanceof z.ZodError
            ? "invalid_request"
            : error instanceof AuthorizationError
              ? error.code
              : "hosted-unavailable",
      },
      {
        status,
        headers: {
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      },
    );
  }
}
