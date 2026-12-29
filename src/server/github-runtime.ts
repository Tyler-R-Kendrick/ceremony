import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { loopbackAuthFetch, publicAuthFetch } from "./public-auth-fetch.js";
import type { AuthoredEvidenceTarget } from "./authored-evidence.js";
import type { ActorContext } from "../core/operation-contracts.js";
import {
  createTeachingRuntime,
  githubConnectionRecipe,
  type TeachingRuntime,
  type TeachingRuntimeOptions,
} from "./teaching-runtime.js";
import {
  OperationRegistry,
  type OperationContext,
} from "./recipes/registry.js";
import {
  AsyncGitHubChildren,
  GitHubCallbackRefused,
  githubVocabulary,
  resolveGitHubInstallationRun,
  type AsyncGitHubOptions,
} from "./recipes/github.js";
import {
  accountBrowserKey,
  authoredVocabulary,
  registerAuthoredOperations,
} from "./authored-operations.js";
import {
  commonVocabulary,
  registerCommonOperations,
} from "./recipes/common.js";
import type { AuthorizationBrowser } from "./browser-executor.js";
import {
  createHostBrowserLogin,
  type HostBrowserLoginOptions,
} from "./browser-login-host.js";
import type { ProgrammableInbox } from "./authored-inbox.js";
import {
  type AsyncCeremonyStore,
  type StoredRecord,
} from "./persistence/index.js";
import {
  AuthorizationError,
  requireCapability,
  type HostIdentityAdapter,
} from "./identity.js";
import {
  deliverContinuations,
  readScopedRun,
  scopedRun,
  scopedRunFor,
  type RunPlanNode,
  type RunRecord,
} from "./commands.js";
import type { ModelConfiguration } from "./agent/model.js";
import {
  createKernelClientCredentials,
  type KernelClientCredentialsHost,
} from "./kernel/client-credentials-routes.js";
import {
  createKernelApiKey,
  createKernelHttpBasic,
  type KernelApiKeyHost,
  type KernelCredential,
  type KernelHttpBasicHost,
} from "./kernel/credential-routes.js";
import {
  createKernelDevice,
  type KernelDeviceHost,
} from "./kernel/device-routes.js";
import {
  createKernelOAuth,
  type KernelOAuth,
  type KernelOAuthHost,
  type KernelOAuthOptions,
} from "./kernel/oauth-routes.js";
import { createKernelGitHub, type KernelGitHub } from "./kernel/routes.js";
import { wakesOf } from "./kernel/runs.js";
import {
  createKernelTokenExchange,
  type KernelExchangeHost,
} from "./kernel/token-exchange-routes.js";
import { AsyncPrivateCollectionBroker } from "./persistence/collections.js";
import { boundedJson, assertRequestBoundary } from "./authorization.js";
import { appendSemanticTransition } from "./demonstrations.js";
import {
  AsyncStripeChildren,
  stripeConnectionRecipe,
  stripeVocabulary,
} from "./recipes/stripe.js";
import { stripeHuman } from "./stripe-human.js";
import { authoredHuman } from "./authored-human.js";
import { authoredAccountClaim } from "./authored-account.js";
import {
  AsyncSupabaseChildren,
  supabaseConnectionRecipe,
  supabaseVocabulary,
} from "./recipes/supabase.js";
import { supabaseHuman } from "./supabase-human.js";
import {
  AsyncJiraChildren,
  jiraConnectionRecipe,
  jiraVocabulary,
} from "./recipes/jira.js";
import {
  jiraOAuthConfigurationSchema,
  type JiraOAuthConfiguration,
} from "./jira-auth.js";
import { jiraHuman, jiraOwnerPage } from "./jira-human.js";
import { JiraSetupAssignments } from "./jira-setup.js";
import { ProviderRegistry, type ProviderEntry } from "./provider-registry.js";
import {
  registerOperationPacks,
  OperationPackRefused,
  type OperationPackRefusal,
  type PreparedOperationPacks,
} from "./operation-packs.js";

export interface GitHubRuntimeOptions {
  store: AsyncCeremonyStore;
  identity: HostIdentityAdapter;
  origin: string;
  environment: string;
  configurationVersion: string;
  /** Trusted host UI route. Never accepted from a callback, recipe, or tool argument. */
  returnPath?: string;
  expectedAccount?: string;
  /**
   * Offer the reference GitHub connection. Default true. A host that cannot
   * say which account it may act on turns it off: GitHub is then absent from
   * the connector list and its runs are never authorized, rather than offered
   * and refused at the first step.
   */
  githubEnabled?: boolean;
  /**
   * Offer the GitHub connection on the kernel, under `/api/v1/kernel/github/`,
   * in place of the one above. No run begins on the one above any more, and one
   * that was begun there goes on and ends there. Default false. It needs GitHub
   * to be offered at all.
   */
  kernelGitHub?: boolean;
  /**
   * Offer the authorization code flow on the kernel, under
   * `/api/v1/kernel/oauth/`, for the providers this names. Off without it. It
   * needs no GitHub, and `authorize` is asked about every run.
   */
  kernelOAuth?: KernelOAuthHost;
  /** The same for device authorization, under `/api/v1/kernel/device/`. */
  kernelDevice?: KernelDeviceHost;
  /**
   * The same for client credentials, under `/api/v1/kernel/client-credentials/`.
   * The token is the tenant's, for everybody whom `authorize` allows a run.
   */
  kernelClientCredentials?: KernelClientCredentialsHost;
  /**
   * The same for token exchange, under `/api/v1/kernel/token-exchange/`. The host
   * has to have a token of the signed-in person to trade.
   */
  kernelTokenExchange?: KernelExchangeHost;
  /**
   * The same for providers that take an API key of the person, under
   * `/api/v1/kernel/api-key/`. A page there asks the person for it.
   */
  kernelApiKey?: KernelApiKeyHost;
  /** The same for a username and a password, under `/api/v1/kernel/http-basic/`. */
  kernelHttpBasic?: KernelHttpBasicHost;
  modelConfiguration?: ModelConfiguration;
  browser?: AuthorizationBrowser;
  /**
   * Retained-browser login (`browser_login` and its three companions), when
   * this deployment can launch browsers and has decided how credential
   * references resolve. Off unless configured: both transports then offer no
   * browser tools at all rather than tools that always refuse.
   */
  browserLogin?: Omit<HostBrowserLoginOptions, "store">;
  inbox?: ProgrammableInbox;
  /** Host transport for authored discovery, OAuth and human continuation. */
  authoredFetch?: typeof fetch;
  /**
   * What `authoredFetch` reaches, for the support evidence a verified
   * authored run records. Only meaningful with a host transport: the
   * runtime's own transports decide it themselves. Absent with a host
   * transport, verified runs record no evidence.
   */
  authoredEvidenceTarget?: AuthoredEvidenceTarget;
  github?: Partial<Pick<AsyncGitHubOptions, "app" | "fetch">>;
  stripe?: {
    configuration(
      actor: ActorContext,
    ): Promise<{ version: string; token?: string }>;
    fetch?: typeof fetch;
  };
  supabase?: {
    configuration(actor: ActorContext): Promise<{
      version: string;
      projectUrl?: string;
      publishableKey?: string;
    }>;
    fetch?: typeof fetch;
    requiredAssurance?: "aal1" | "aal2";
  };
  jira?: {
    configuration(actor: ActorContext): Promise<{
      version: string;
      clientId?: string;
      clientSecret?: string;
      siteUrl?: string;
    }>;
    scopes?: JiraOAuthConfiguration["scopes"];
    allowTarget?(actor: ActorContext, target: string): Promise<boolean>;
    fetch?: typeof fetch;
    allowLoopbackHttp?: boolean;
    /** Explicit tenant sharing policy; resolve only a host-authorized integration owner. */
    setupOwner?(
      requester: ActorContext,
      target: string,
    ): Promise<string | undefined>;
    /** Optional A2H/host notification. Never a substitute for the owner collector. */
    deliverOwnerSetup?(input: {
      owner: string;
      run: RunRecord;
      assignmentId: string;
      tenantId: string;
    }): Promise<void>;
  };
  authorize(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<boolean>;
  /**
   * `configuration` and `authorize` in one answer about one moment: the version and
   * the app this actor has, and whether the policy allows the run. Only the GitHub
   * connection on the kernel asks this, and where it is given nothing else about a run.
   *
   * Without it, that connection asks for the configuration, then the policy, then the
   * configuration once more. A host that moves on to another configuration in between
   * and back again may then have a run gone on with that it never allowed. So give
   * this, or have `authorize` answer for the `configurationVersion` of the run, where
   * a configuration can be rolled back.
   */
  admission?(
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ): Promise<{
    configurationVersion: string;
    app?: AsyncGitHubOptions["app"];
    allowed: boolean;
  }>;
  /** Explicit host policy for a human-chosen account; never a model-generated wildcard. */
  allowTarget?(actor: ActorContext, target: string): Promise<boolean>;
  continuation?: TeachingRuntimeOptions["continuation"];
  /**
   * Signed operation packs, prepared (verified and export-checked) by
   * awaiting `prepareOperationPacks` before this runtime is created
   * (docs/operation-packs.md). `oauth-client` credentials resolve through
   * this runtime's store. A refused pack stops startup unless `onRefused`
   * takes the refusals instead.
   */
  operationPacks?: {
    packs: PreparedOperationPacks;
    onRefused?(refusals: readonly OperationPackRefusal[]): void;
  };
  /** Trusted private session configuration; checked again at each provider boundary. */
  configuration?(
    actor: ActorContext,
  ): Promise<{ configurationVersion: string; app?: AsyncGitHubOptions["app"] }>;
}
/** The teaching runtime, and the connections on the kernel that are on. */
export type GitHubRuntime = TeachingRuntime & {
  kernelGitHub?: KernelGitHub;
  kernelOAuth?: KernelOAuth;
  kernelDevice?: KernelOAuth;
  kernelClientCredentials?: KernelOAuth;
  kernelTokenExchange?: KernelOAuth;
  kernelApiKey?: KernelCredential;
  kernelHttpBasic?: KernelCredential;
};
const escape = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
function hostReturnUrl(origin: string, path: string | undefined) {
  const returnPath = path ?? "/";
  const returnBase = new URL(returnPath, origin);
  if (
    !returnPath.startsWith("/") ||
    returnPath.startsWith("//") ||
    returnPath.length > 512 ||
    returnBase.origin !== origin ||
    returnBase.search ||
    returnBase.hash
  )
    throw new Error("Invalid host return path");
  return (runId: string, name = "teachingRun") => {
    const target = new URL(returnBase);
    target.searchParams.set(name, runId);
    return target.href;
  };
}

export function createGitHubRuntime(
  options: GitHubRuntimeOptions,
): GitHubRuntime {
  const { store, identity, origin } = options;
  const authoredFetch =
    options.authoredFetch ??
    (origin.startsWith("http://127.0.0.1")
      ? loopbackAuthFetch
      : publicAuthFetch);
  // The public-only transport reaches nothing but public addresses at the
  // provider's declared origins, so a run through it is a live run. The
  // loopback development transport may reach a local double, so it claims
  // no more than that. A host transport claims only what the host declares.
  const authoredEvidenceTarget: AuthoredEvidenceTarget | undefined =
    options.authoredFetch
      ? options.authoredEvidenceTarget
      : authoredFetch === publicAuthFetch
        ? "recorded-live"
        : "local-double";
  const broker = new AsyncPrivateCollectionBroker(store);
  const targetKey = (actor: ActorContext) => ({
    tenant: actor.tenantId,
    kind: "session" as const,
    id: `target:${createHash("sha256").update(actor.subjectId).digest("hex")}`,
  });
  const jiraTargetKey = (actor: ActorContext) => ({
    tenant: actor.tenantId,
    kind: "session" as const,
    id: `jira-target:${createHash("sha256")
      .update(JSON.stringify([actor.subjectId, actor.sessionId]))
      .digest("hex")}`,
  });
  const configuration = (actor: ActorContext) =>
    options.configuration?.(actor) ??
    Promise.resolve({
      configurationVersion: options.configurationVersion,
      ...(options.github?.app ? { app: options.github.app } : {}),
    });
  // The provider's own current configuration and admission rules first, then
  // the host's policy. `providers` is assembled below, once every provider's
  // children exist; nothing calls this before then.
  const authorize = async (
    actor: ActorContext,
    run: RunRecord,
    operationId: string,
  ) =>
    (await providers.authorizes(
      actor,
      run,
      operationId,
      options.configurationVersion,
    )) && (await options.authorize(actor, run, operationId));
  const childOptions = {
    origin,
    environment: options.environment,
    configurationVersion: options.configurationVersion,
    ...(options.expectedAccount
      ? { expectedAccount: options.expectedAccount }
      : {}),
    ...options.github,
    authorize: async (context) => {
      // Authorized as the step sees the run, so a step planned under another
      // connector is admitted by that connector's provider and the host.
      const run = await readScopedRun(store, context);
      if (
        !run ||
        run.subjectId !== context.actor.subjectId ||
        run.status === "cancelled" ||
        !(await authorize(context.actor, run, run.provider))
      )
        throw new AuthorizationError("denied");
    },
  } satisfies AsyncGitHubOptions;
  const stripe = options.stripe
    ? new AsyncStripeChildren(store, {
        configuration: (context) =>
          options.stripe!.configuration(context.actor),
        authorize: childOptions.authorize,
        ...(options.stripe.fetch ? { fetch: options.stripe.fetch } : {}),
      })
    : undefined;
  const supabase = options.supabase
    ? new AsyncSupabaseChildren(store, {
        configuration: (context) =>
          options.supabase!.configuration(context.actor),
        authorize: childOptions.authorize,
        ...(options.supabase.fetch ? { fetch: options.supabase.fetch } : {}),
        ...(options.supabase.requiredAssurance
          ? { requiredAssurance: options.supabase.requiredAssurance }
          : {}),
      })
    : undefined;
  const jiraScopes = options.jira?.scopes ?? ["read:jira-user"];
  const jiraSetup = options.jira?.setupOwner
    ? new JiraSetupAssignments(store, {
        owner: options.jira.setupOwner,
        scopes: jiraScopes,
        authorize: async (actor, run) => {
          if (!(await authorize(actor, run, "jira.prepare-app")))
            throw new AuthorizationError("denied");
        },
        ...(options.jira.deliverOwnerSetup
          ? { deliver: options.jira.deliverOwnerSetup }
          : {}),
      })
    : undefined;
  const jira = options.jira
    ? new AsyncJiraChildren(store, {
        configuration: async (context) => {
          const config = await options.jira!.configuration(context.actor);
          const shared =
            !config.clientId && !config.clientSecret
              ? await jiraSetup?.resolve(context.actor, context.runId)
              : undefined;
          return {
            version: config.version,
            ...(shared ? { app: shared } : {}),
            ...(config.clientId && config.clientSecret
              ? {
                  app: jiraOAuthConfigurationSchema.parse({
                    clientId: config.clientId,
                    clientSecret: config.clientSecret,
                    siteUrl: context.target,
                    callbackUrl: `${origin}/api/v1/teaching/jira/authorization-return`,
                    scopes: jiraScopes,
                  }),
                }
              : {}),
          };
        },
        authorize: childOptions.authorize,
        registrationScopes: jiraScopes,
        ...(options.jira.fetch ? { fetch: options.jira.fetch } : {}),
        ...(options.jira.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
      })
    : undefined;
  const childrenFor = async (context: OperationContext) => {
    const config = await configuration(context.actor);
    if (config.configurationVersion !== context.configurationVersion)
      throw new AuthorizationError("denied");
    return new AsyncGitHubChildren(store, {
      ...childOptions,
      configurationVersion: config.configurationVersion,
      ...(config.app ? { app: config.app } : {}),
    });
  };
  // A run for a provider that needs a human-chosen target starts only once
  // that target is recorded; the lookup is shared by context and selection.
  const storedTarget = async (key: ReturnType<typeof targetKey>) =>
    (await store.transaction((tx) => tx.get<{ target: string }>(key)))?.value
      .target;
  const selfContext = (
    provider: string,
    profile: string,
    configurationVersion: string,
  ) => ({
    provider,
    profile,
    target: "self",
    origin,
    environment: options.environment,
    configurationVersion,
  });
  const github: ProviderEntry = {
    id: "github",
    vocabulary: githubVocabulary,
    // Registered once for its contracts, then bound per call to the actor's
    // current configuration: the app a handler uses is the one the actor's
    // configuration names at that moment, never one captured at startup.
    register(registry) {
      const contractRegistry = new OperationRegistry(githubVocabulary);
      new AsyncGitHubChildren(store, childOptions).register(contractRegistry);
      for (const contract of contractRegistry.catalog()) {
        const operation = contractRegistry.require(
          contract.id,
          contract.version,
        );
        const bound = async (context: OperationContext) => {
          const registered = new OperationRegistry(githubVocabulary);
          (await childrenFor(context)).register(registered);
          return registered.require(contract.id, contract.version);
        };
        registry.register({
          ...operation,
          handler: async (context, inputs) =>
            (await bound(context)).handler(context, inputs),
          verify: async (context, result) =>
            Boolean(await (await bound(context)).verify?.(context, result)),
        });
      }
    },
    connection: {
      definition: githubConnectionRecipe,
      outputContract: "github.connection",
      revalidateOperation: "github.verify-access",
    },
    configurationVersion: async (actor) =>
      (await configuration(actor)).configurationVersion,
    context: async (actor) => {
      const config = await configuration(actor);
      const target =
        options.expectedAccount ?? (await storedTarget(targetKey(actor)));
      if (!target) throw new Error("account-required");
      return {
        provider: "github",
        profile: "github-app",
        target,
        origin,
        environment: options.environment,
        configurationVersion: config.configurationVersion,
      };
    },
    yieldsToAuthored: true,
  };
  const providers = new ProviderRegistry([
    ...(options.githubEnabled === false ? [] : [github]),
    ...(jira
      ? [
          {
            id: "jira",
            vocabulary: jiraVocabulary,
            register: (registry) => jira.register(registry),
            connection: {
              definition: jiraConnectionRecipe,
              outputContract: "jira.connection",
              revalidateOperation: "jira.verify-access",
            },
            configurationVersion: async (actor) =>
              (await options.jira!.configuration(actor)).version,
            context: async (actor) => {
              const config = await options.jira!.configuration(actor);
              const selected =
                config.siteUrl ?? (await storedTarget(jiraTargetKey(actor)));
              if (!selected) throw new Error("jira-site-required");
              const target = new URL(
                jiraOAuthConfigurationSchema.shape.siteUrl.parse(selected),
              ).origin;
              if (
                !config.siteUrl &&
                !(await options.jira!.allowTarget?.(actor, target))
              )
                throw new AuthorizationError("denied");
              return {
                provider: "jira",
                profile: "jira-3lo",
                target,
                origin,
                environment: options.environment,
                configurationVersion: config.version,
              };
            },
            // The site is part of the authority: a configured site must still
            // be the run's, and a chosen one must still be allowed.
            admits: async (actor, run) => {
              const config = await options.jira!.configuration(actor);
              if (config.version !== run.configurationVersion) return false;
              if (config.siteUrl) {
                const site =
                  jiraOAuthConfigurationSchema.shape.siteUrl.safeParse(
                    config.siteUrl,
                  );
                return site.success && new URL(site.data).origin === run.target;
              }
              return Boolean(
                await options.jira!.allowTarget?.(actor, run.target),
              );
            },
          } satisfies ProviderEntry,
        ]
      : []),
    ...(stripe
      ? [
          {
            id: "stripe",
            vocabulary: stripeVocabulary,
            register: (registry) => stripe.register(registry),
            connection: {
              definition: stripeConnectionRecipe,
              outputContract: "stripe.connection",
              revalidateOperation: "stripe.verify-access",
            },
            configurationVersion: async (actor) =>
              (await options.stripe!.configuration(actor)).version,
            context: async (actor) =>
              selfContext(
                "stripe",
                "stripe-api-key",
                (await options.stripe!.configuration(actor)).version,
              ),
          } satisfies ProviderEntry,
        ]
      : []),
    ...(supabase
      ? [
          {
            id: "supabase",
            vocabulary: supabaseVocabulary,
            register: (registry) => supabase.register(registry),
            connection: {
              definition: supabaseConnectionRecipe,
              outputContract: "supabase.connection",
              revalidateOperation: "supabase.verify-access",
            },
            configurationVersion: async (actor) =>
              (await options.supabase!.configuration(actor)).version,
            context: async (actor) =>
              selfContext(
                "supabase",
                "supabase-password",
                (await options.supabase!.configuration(actor)).version,
              ),
          } satisfies ProviderEntry,
        ]
      : []),
  ]);
  const registry = new OperationRegistry(
    new Map([
      ...providers.vocabulary(),
      ...authoredVocabulary,
      ...commonVocabulary,
    ]),
  );
  registerAuthoredOperations(registry, {
    store,
    fetch: authoredFetch,
    ...(authoredEvidenceTarget
      ? { evidence: { target: authoredEvidenceTarget } }
      : {}),
    ...(options.browser ? { browser: options.browser } : {}),
    ...(options.inbox ? { inbox: options.inbox } : {}),
  });
  registerCommonOperations(registry, {
    store,
    ...(options.inbox ? { inbox: options.inbox } : {}),
  });
  providers.register(registry);
  // Packs register last, into the same registry and vocabulary, so a pack
  // can use any host contract but never replace a host operation.
  if (options.operationPacks) {
    const { onRefused, packs } = options.operationPacks;
    const report = registerOperationPacks(registry, packs, { store });
    if (report.refused.length) {
      if (!onRefused) throw new OperationPackRefused(report.refused);
      onRefused(report.refused);
    }
  }
  const operationContext = (
    actor: ActorContext,
    record: RunRecord,
  ): OperationContext => ({
    actor,
    runId: record.id,
    nodeId: "human",
    commandId: `human:${record.id}`,
    effectId: `human:${record.id}`,
    provider: record.provider,
    target: record.target,
    configurationVersion: record.configurationVersion,
    origin,
    environment: record.environment,
    signal: AbortSignal.timeout(30_000),
  });
  const returnUrl = hostReturnUrl(origin, options.returnPath);
  const headers = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
  const kernelGitHub =
    options.kernelGitHub && options.githubEnabled !== false
      ? createKernelGitHub({
          store,
          identity,
          origin,
          environment: options.environment,
          account: options.expectedAccount,
          calls: options.github?.fetch ? { fetch: options.github.fetch } : {},
          returnUrl: (runId) => returnUrl(runId, "kernelRun"),
          configuration,
          authorize,
          ...(options.admission
            ? {
                admission: (actor, run, operationId) =>
                  options.admission!(actor, run, operationId),
              }
            : {}),
          ...(options.allowTarget
            ? {
                allowTarget: (actor, login) =>
                  options.allowTarget!(actor, login),
              }
            : {}),
        })
      : undefined;
  const kernelRunOptions = (
    host: Pick<KernelOAuthHost, "fetch">,
  ): Omit<KernelOAuthOptions, "provider"> => ({
    store,
    identity,
    origin,
    environment: options.environment,
    fetch: host.fetch ?? authoredFetch,
    returnUrl: (runId) => returnUrl(runId, "kernelRun"),
    // These runs are under no provider entry of the teaching runtime.
    authorize: (actor, run, operationId) =>
      options.authorize(actor, run, operationId),
  });
  const kernelOAuthOptions = (host: KernelOAuthHost): KernelOAuthOptions => ({
    ...kernelRunOptions(host),
    provider: (actor, name) => host.provider(actor, name),
  });
  const kernelOAuth =
    options.kernelOAuth &&
    createKernelOAuth(kernelOAuthOptions(options.kernelOAuth));
  const kernelDevice =
    options.kernelDevice &&
    createKernelDevice(kernelOAuthOptions(options.kernelDevice));
  const kernelClientCredentials =
    options.kernelClientCredentials &&
    createKernelClientCredentials(
      kernelOAuthOptions(options.kernelClientCredentials),
    );
  const exchanges = options.kernelTokenExchange;
  const kernelTokenExchange =
    exchanges &&
    createKernelTokenExchange({
      ...kernelOAuthOptions(exchanges),
      subjectToken: (actor, name) => exchanges.subjectToken(actor, name),
    });
  const keys = options.kernelApiKey;
  const kernelApiKey =
    keys &&
    createKernelApiKey({
      ...kernelRunOptions(keys),
      provider: (actor, name) => keys.provider(actor, name),
    });
  const accounts = options.kernelHttpBasic;
  const kernelHttpBasic =
    accounts &&
    createKernelHttpBasic({
      ...kernelRunOptions(accounts),
      provider: (actor, name) => accounts.provider(actor, name),
    });
  const runtime = createTeachingRuntime({
    store,
    identity,
    registry,
    origin,
    ...(options.browserLogin
      ? {
          browserLogin: createHostBrowserLogin({
            ...options.browserLogin,
            store,
          }),
        }
      : {}),
    authoringFetch: authoredFetch,
    connections: providers.connections(),
    ...(options.modelConfiguration
      ? { modelConfiguration: options.modelConfiguration }
      : {}),
    ...(options.continuation ? { continuation: options.continuation } : {}),
    accountStatus: async (_actor, connectorId, account) => {
      if (connectorId !== "github") return "unchecked";
      try {
        const response = await (options.github?.fetch ?? fetch)(
          `https://api.github.com/users/${encodeURIComponent(account)}`,
          {
            headers: {
              accept: "application/vnd.github+json",
              "user-agent": "ceremony-account-check",
            },
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (response.status === 404) return "available";
        return response.ok ? "existing" : "unchecked";
      } catch {
        return "unchecked";
      }
    },
    authorize,
    ...(kernelGitHub
      ? {
          begins: ({ provider, profile }) =>
            provider !== "github" || profile !== "github-app",
        }
      : {}),
    ...(jiraSetup
      ? {
          ownerSetup: async (actor: ActorContext, request: Request) => {
            assertRequestBoundary(request, { origin });
            if (actor.actorKind !== "human")
              throw new AuthorizationError("denied");
            const path = new URL(request.url).pathname.split("/");
            const headers = {
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "x-content-type-options": "nosniff",
            };
            if (path[5] === "owner-setup") {
              const id = z.uuid().parse(decodeURIComponent(path[6]!));
              if (request.method === "GET") {
                const view = await jiraSetup.view(actor, id);
                return request.headers.get("accept")?.includes("text/html")
                  ? jiraOwnerPage(view, `${origin}/`)
                  : Response.json(view, { headers });
              }
              if (request.method !== "POST")
                throw new AuthorizationError("denied");
              const body = z
                .strictObject({
                  revision: z.number().int().positive(),
                  values: z.strictObject({
                    clientId: z.string().min(1).max(16384),
                    clientSecret: z.string().min(1).max(16384),
                  }),
                })
                .parse(await boundedJson(request, 40000));
              try {
                await jiraSetup.configure(
                  actor,
                  id,
                  body.revision,
                  body.values,
                );
              } finally {
                body.values.clientId = "";
                body.values.clientSecret = "";
              }
              return Response.json(
                { state: "configured", verification: "pending" },
                { headers },
              );
            }
            if (path[6] !== "owner-setup")
              throw new AuthorizationError("denied");
            requireCapability(actor, "executor");
            const runId = decodeURIComponent(path[5]!);
            if (request.method === "GET")
              return Response.json(await jiraSetup.status(actor, runId), {
                headers,
              });
            if (request.method !== "POST")
              throw new AuthorizationError("denied");
            const body = z
              .strictObject({
                revision: z.number().int().positive(),
                action: z.enum(["request", "continue"]).default("request"),
              })
              .parse(await boundedJson(request, 1024));
            if (body.action === "continue") {
              const state = await jiraSetup.status(actor, runId);
              if (
                state.revision !== body.revision ||
                state.state !== "configured"
              )
                throw new AuthorizationError("denied");
              await advance(actor, runId);
              return Response.json(
                {
                  returnUrl: `${origin}/api/v1/teaching/jira/${encodeURIComponent(runId)}/human`,
                },
                { headers },
              );
            }
            return Response.json(
              await jiraSetup.request(actor, runId, body.revision),
              { headers },
            );
          },
        }
      : {}),
    humanReturn: async (actor, request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/v1/teaching/jira/authorization-return") {
        if (!jira) throw new AuthorizationError("denied");
        const binding = await jira.authorization.resolve(actor, url);
        const record = await store.transaction((tx) =>
          tx.get<RunRecord>({
            tenant: actor.tenantId,
            kind: "run",
            id: binding.runId,
          }),
        );
        // The authorizing step's own view: a Jira step inside another
        // provider's run returns here under the Jira connector's context.
        const view = record && scopedRunFor(record.value, binding.nodeId);
        if (
          !view ||
          view.provider !== "jira" ||
          !(await authorize(actor, view, "jira.authorize-user"))
        )
          throw new AuthorizationError("denied");
        await jira.authorization.acceptCallback(
          { ...operationContext(actor, view), nodeId: binding.nodeId },
          url,
        );
        await advance(actor, binding.runId);
        const destination = new URL(returnUrl(binding.runId));
        destination.searchParams.set("connector", "jira");
        return new Response(null, {
          status: 303,
          headers: { ...headers, location: destination.href },
        });
      }
      const taken = await kernelGitHub?.installationReturn(actor, url);
      if (taken) return taken;
      const runId = await resolveGitHubInstallationRun(
        store,
        actor,
        origin,
        url,
      ).catch(() => {
        throw new AuthorizationError("denied");
      });
      url.pathname = `/api/v1/teaching/github/${encodeURIComponent(runId)}/callback`;
      return runtime.human!(
        actor,
        runId,
        new Request(url, { headers: request.headers }),
      );
    },
    cancel: async (actor, runId) => {
      const record = await store.transaction((tx) =>
        tx.get<RunRecord>({ tenant: actor.tenantId, kind: "run", id: runId }),
      );
      if (
        !record ||
        record.value.subjectId !== actor.subjectId ||
        record.value.status !== "cancelled"
      )
        throw new AuthorizationError("denied");
      await options.browser?.close?.(accountBrowserKey(actor, runId).id);
      if (record.value.provider !== "github") return;
      // Cancellation must still fence the old handoff after configuration rotation.
      const context = operationContext(actor, record.value);
      // The authoritative run fence above remains valid even when retired configuration cannot be loaded.
      if (
        (await configuration(actor)).configurationVersion ===
        record.value.configurationVersion
      )
        await (await childrenFor(context)).cancel(context);
    },
    context: async (actor, connectorId, authored = false) => {
      const registered = await providers.context(actor, connectorId, authored);
      if (registered) return registered;
      if (authored)
        return {
          provider: connectorId,
          profile: "authored",
          target: connectorId,
          origin,
          environment: options.environment,
          configurationVersion: options.configurationVersion,
        };
      // Neither a provider this host offers nor an installed connector.
      throw new AuthorizationError("invalid_request");
    },
    selectTarget: async (actor, target, connectorId = "github") => {
      if (connectorId === "jira" && options.jira) {
        const checked =
          jiraOAuthConfigurationSchema.shape.siteUrl.safeParse(target);
        if (!checked.success) throw new AuthorizationError("denied");
        const canonical = new URL(checked.data).origin;
        if (!(await options.jira.allowTarget?.(actor, canonical)))
          throw new AuthorizationError("denied");
        await store.transaction(async (tx) => {
          const prior = await tx.get(jiraTargetKey(actor));
          await tx.put(
            jiraTargetKey(actor),
            { target: canonical },
            prior?.revision ?? null,
          );
        });
        return;
      }
      if (
        connectorId !== "github" ||
        !/^[a-zA-Z0-9-]{1,100}$/.test(target) ||
        !options.allowTarget ||
        !(await options.allowTarget(actor, target))
      )
        throw new AuthorizationError("denied");
      await store.transaction(async (tx) => {
        const prior = await tx.get(targetKey(actor));
        await tx.put(targetKey(actor), { target }, prior?.revision ?? null);
      });
    },
    human: async (actor, runId, request) => {
      let record = await store.transaction((tx) =>
        tx.get<RunRecord>({ tenant: actor.tenantId, kind: "run", id: runId }),
      );
      let callbackUrl = new URL(request.url);
      if (!record) throw new AuthorizationError("denied");
      // The page's provider is the route's. For another provider than the
      // run's it serves only the waiting step planned under that provider's
      // connector, so a guessed provider in the URL reaches nothing.
      const scopedStep =
        callbackUrl.pathname.split("/")[4] === record.value.provider
          ? undefined
          : await crossProviderStep(actor, record.value, callbackUrl);
      if (
        callbackUrl.pathname.split("/")[4] !== record.value.provider &&
        !scopedStep
      )
        throw new AuthorizationError("denied");
      if (
        decodeURIComponent(callbackUrl.pathname) ===
        `/api/v1/teaching/${record.value.provider}/${runId}/account`
      ) {
        if (
          actor.actorKind !== "human" ||
          !(await authorize(
            actor,
            record.value,
            `${record.value.provider}.claim-account`,
          ))
        )
          throw new AuthorizationError("denied");
        const destination = new URL(returnUrl(runId));
        destination.searchParams.set("connector", record.value.provider);
        return authoredAccountClaim(
          store,
          operationContext(actor, record.value),
          record,
          request,
          destination.href,
        );
      }
      if (
        record?.value.subjectId === actor.subjectId &&
        record.value.status === "cancelled" &&
        actor.actorKind === "human" &&
        callbackUrl.pathname.endsWith("/callback")
      ) {
        const original = operationContext(actor, record.value);
        const surviving = await (
          await childrenFor(original)
        )
          .activeSetupSubscriber(original, callbackUrl)
          .catch(() => {
            throw new AuthorizationError("denied");
          });
        record = await store.transaction((tx) =>
          tx.get<RunRecord>({
            tenant: actor.tenantId,
            kind: "run",
            id: surviving,
          }),
        );
        runId = surviving;
        callbackUrl = new URL(callbackUrl);
        callbackUrl.pathname = `/api/v1/teaching/github/${encodeURIComponent(surviving)}/callback`;
      }
      if (
        !record ||
        record.value.subjectId !== actor.subjectId ||
        record.value.status !== "active"
      )
        throw new AuthorizationError("denied");
      // The waiting step's own view of the run: its provider, profile,
      // target and configuration are what the host authorizes and what the
      // page and its completion act under.
      const view = scopedStep
        ? scopedRun(record.value, scopedStep)
        : record.value;
      if (
        actor.actorKind !== "human" ||
        !(await authorize(actor, view, `${view.provider}.human`))
      )
        throw new AuthorizationError("denied");
      const context = operationContext(actor, view);
      if (view.provider === "jira") {
        if (
          !jira ||
          decodeURIComponent(new URL(request.url).pathname) !==
            `/api/v1/teaching/jira/${runId}/human`
        )
          throw new AuthorizationError("denied");
        const destination = new URL(returnUrl(runId));
        destination.searchParams.set("connector", "jira");
        return jiraHuman(
          store,
          jira,
          context,
          record,
          request,
          destination.href,
          () => advance(actor, runId),
          jiraScopes,
          Boolean(jiraSetup),
        );
      }
      if (view.provider === "supabase") {
        if (
          !supabase ||
          decodeURIComponent(new URL(request.url).pathname) !==
            `/api/v1/teaching/supabase/${runId}/human`
        )
          throw new AuthorizationError("denied");
        const destination = new URL(returnUrl(runId));
        destination.searchParams.set("connector", "supabase");
        return supabaseHuman(
          store,
          supabase,
          context,
          record,
          request,
          destination.href,
          () => advance(actor, runId),
        );
      }
      // Only the built-in providers above and Stripe below serve a step
      // inside another provider's run.
      if (scopedStep && view.provider !== "stripe")
        throw new AuthorizationError("denied");
      const accountRegistrationPending = await store.transaction(async (tx) => {
        const node = record.value.nodes.find(
          (item) => item.operationId === "authored.register-account",
        );
        if (!node) return false;
        const state = await tx.get<{ state: string; verified: boolean }>({
          tenant: actor.tenantId,
          kind: "node",
          id: `${runId}:${node.id}`,
        });
        return state?.value.state === "awaiting-human";
      });
      if (
        !scopedStep &&
        (record.value.profile === "authored" || accountRegistrationPending)
      ) {
        return authoredHumanResponse(actor, runId, record, request, context);
      }
      if (view.provider === "stripe") {
        if (
          !stripe ||
          decodeURIComponent(new URL(request.url).pathname) !==
            `/api/v1/teaching/stripe/${runId}/human`
        )
          throw new AuthorizationError("denied");
        const stripeReturn = new URL(returnUrl(runId));
        stripeReturn.searchParams.set("connector", "stripe");
        return stripeHuman(
          store,
          stripe,
          context,
          record,
          request,
          stripeReturn.href,
          () => advance(actor, runId),
        );
      }
      return githubHumanResponse(
        actor,
        runId,
        record,
        request,
        callbackUrl,
        context,
      );
    },
  });
  /**
   * The step a provider's human page serves inside another provider's run:
   * the first step waiting on a person that was planned under that
   * provider's connector. Only the page itself (`/human`) is served this way;
   * callbacks, recovery and account claims stay with the run's own provider.
   */
  async function crossProviderStep(
    actor: ActorContext,
    run: RunRecord,
    url: URL,
  ): Promise<RunPlanNode | undefined> {
    const provider = url.pathname.split("/")[4];
    if (
      !provider ||
      decodeURIComponent(url.pathname) !==
        `/api/v1/teaching/${provider}/${run.id}/human`
    )
      return undefined;
    return store.transaction(async (tx) => {
      for (const node of run.nodes) {
        if (node.context?.provider !== provider) continue;
        const state = await tx.get<{ state: string; verified: boolean }>({
          tenant: actor.tenantId,
          kind: "node",
          id: `${run.id}:${node.id}`,
        });
        if (state?.value.verified) continue;
        return ["awaiting-human", "uncertain"].includes(
          state?.value.state ?? "",
        )
          ? node
          : undefined;
      }
      return undefined;
    });
  }
  async function authoredHumanResponse(
    actor: ActorContext,
    runId: string,
    record: StoredRecord<RunRecord>,
    request: Request,
    context: OperationContext,
  ): Promise<Response> {
    const authoredConnectorId =
      record.value.profile === "authored"
        ? record.value.target
        : record.value.provider;
    const destination = new URL(returnUrl(runId));
    destination.searchParams.set("connector", authoredConnectorId);
    return authoredHuman(
      store,
      context,
      record,
      request,
      destination.href,
      () => advance(actor, runId),
      {
        fetch: authoredFetch,
        ...(options.browser ? { browser: options.browser } : {}),
        connectorId: authoredConnectorId,
        name: authoredConnectorId,
        ...(origin.startsWith("http://127.0.0.1")
          ? { allowLoopbackHttp: true }
          : {}),
      },
    );
  }
  async function githubHumanResponse(
    actor: ActorContext,
    runId: string,
    record: StoredRecord<RunRecord>,
    request: Request,
    callbackUrl: URL,
    context: OperationContext,
  ): Promise<Response> {
    const children = await childrenFor(context);
    if (new URL(request.url).pathname.endsWith("/recovery")) {
      const node = record.value.nodes.find(
        (node) => node.operationId === "github.prepare-app",
      );
      if (!node) throw new AuthorizationError("denied");
      const state = await store.transaction((tx) =>
        tx.get<{ state: string }>({
          tenant: actor.tenantId,
          kind: "node",
          id: `${runId}:${node.id}`,
        }),
      );
      if (state?.value.state !== "uncertain")
        throw new AuthorizationError("denied");
      const binding = {
        purpose: "github-app-recovery",
        provider: "github",
        operationId: "github.prepare-app",
        operationVersion: "1.0.0",
        runId,
        nodeId: node.id,
        revision: record.revision,
        fields: ["appId", "pem"],
      };
      type Ticket = {
        subject: string;
        session: string;
        runId: string;
        revision: number;
        expires: number;
        reference?: string;
        complete?: boolean;
      };
      if (request.method === "POST") {
        assertRequestBoundary(request, { origin, maxBytes: 65536 });
        const input = z
          .union([
            z.strictObject({
              ticket: z.uuid(),
              appId: z.string().regex(/^[1-9][0-9]{0,15}$/),
              pem: z.string().min(1).max(30000),
            }),
            z.strictObject({ ticket: z.uuid(), restart: z.literal(true) }),
          ])
          .parse(await boundedJson(request, 65536));
        const key = {
          tenant: actor.tenantId,
          kind: "handoff" as const,
          id: `recovery:${input.ticket}`,
        };
        const prior = await store.transaction((tx) => tx.get<Ticket>(key));
        if (
          !prior ||
          prior.value.subject !== actor.subjectId ||
          prior.value.session !== actor.sessionId ||
          prior.value.runId !== runId ||
          prior.value.revision !== record.revision
        )
          throw new AuthorizationError("denied");
        if (
          prior.value.complete ||
          prior.value.expires <= (await store.transaction((tx) => tx.now()))
        )
          throw new AuthorizationError("denied");
        let reference: string | undefined;
        const restarting = "restart" in input;
        if (!restarting) {
          reference =
            prior.value.reference ??
            (await broker.collect(actor, binding, {
              appId: input.appId,
              pem: input.pem,
            }));
          const commandId = `recovery:${input.ticket}`;
          const boundReference = reference;
          const material = await store.transaction(async (tx) => {
            const ticket = await tx.get<Ticket>(key);
            const current = await tx.get<RunRecord>({
              tenant: actor.tenantId,
              kind: "run",
              id: runId,
            });
            if (
              !ticket ||
              ticket.value.expires <= (await tx.now()) ||
              ticket.value.complete ||
              !current ||
              current.revision !== binding.revision ||
              current.value.status !== "active"
            )
              throw new AuthorizationError("denied");
            if (
              ticket.value.reference &&
              ticket.value.reference !== boundReference
            )
              throw new AuthorizationError("denied");
            const values = await broker.consumeIn(
              tx,
              actor,
              binding,
              boundReference,
              commandId,
            );
            if (values.appId !== input.appId || values.pem !== input.pem)
              throw new AuthorizationError("denied");
            await tx.put(
              key,
              { ...ticket.value, reference: boundReference },
              ticket.revision,
            );
            return values;
          });
          await children.recover(
            { ...context, commandId, effectId: commandId },
            { appId: Number(material.appId), pem: material.pem },
          );
        }
        if (!(await authorize(actor, record.value, "github.prepare-app")))
          throw new AuthorizationError("denied");
        await store.transaction(async (tx) => {
          const runKey = {
            tenant: actor.tenantId,
            kind: "run" as const,
            id: runId,
          };
          const current = await tx.get<RunRecord>(runKey);
          const nodeKey = {
            tenant: actor.tenantId,
            kind: "node" as const,
            id: `${runId}:${node.id}`,
          };
          const pending = await tx.get<{ state: string }>(nodeKey);
          const ticket = await tx.get<Ticket>(key);
          if (
            !ticket ||
            ticket.value.complete ||
            ticket.value.expires <= (await tx.now()) ||
            (restarting && ticket.value.reference !== undefined) ||
            !current ||
            current.value.status !== "active" ||
            current.revision !== binding.revision ||
            pending?.value.state !== "uncertain"
          )
            throw new AuthorizationError("denied");
          const fence = await tx.claim(
            runKey,
            `recovery-${randomUUID()}`,
            30000,
          );
          if (restarting) await children.restartRegistration(context, tx);
          await tx.put(
            nodeKey,
            { state: "verifying", verified: false, outputs: {} },
            pending.revision,
          );
          const revision = await tx.put(
            runKey,
            current.value,
            current.revision,
          );
          await appendSemanticTransition(
            tx,
            actor,
            runId,
            {
              nodeId: node.id,
              operationId: node.operationId,
              operationVersion: node.operationVersion,
              actorKind: "human",
              kind: "transition",
              beforeState: "uncertain",
              afterState: "verifying",
              publicBindings: {},
              verification: "pending",
            },
            {},
          );
          await tx.put(
            {
              tenant: actor.tenantId,
              kind: "outbox",
              id: `recovery:${runId}:${revision}`,
            },
            {
              task: restarting ? "recovery-restarted" : "recovery-verified",
              runId,
              subjectId: actor.subjectId,
              status: "pending",
            },
            null,
          );
          if (ticket)
            await tx.put(
              key,
              { ...ticket.value, complete: true },
              ticket.revision,
            );
          await tx.assertFence(fence);
          await tx.cancel(runKey);
        });
        if (reference)
          await broker.complete(
            actor,
            binding,
            reference,
            `recovery:${input.ticket}`,
          );
        await advance(actor, runId);
        return Response.json({ returnUrl: returnUrl(runId) }, { headers });
      }
      const ticket = randomUUID();
      await store.transaction(async (tx) =>
        tx.put(
          {
            tenant: actor.tenantId,
            kind: "handoff",
            id: `recovery:${ticket}`,
          },
          {
            subject: actor.subjectId,
            session: actor.sessionId,
            runId,
            revision: record.revision,
            expires: (await tx.now()) + 300000,
          } satisfies Ticket,
          null,
        ),
      );
      const nonce = randomUUID();
      const restartAvailable =
        await children.registrationRestartAvailable(context);
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Recover GitHub setup</title><main><h1>Recover your existing GitHub App</h1><p>The registration response was interrupted or expired. Check your GitHub App settings first. If an app exists, enter its ID and private key here. These go directly to the private broker, never the assistant or demonstration.</p><form id="private"><label>App ID<input name="appId" inputmode="numeric" required autocomplete="off"></label><label>Private key<textarea name="pem" required autocomplete="off" spellcheck="false"></textarea></label><button>Verify existing app</button></form>
      ${restartAvailable ? `<details><summary>No app was created?</summary><p>Starting again invalidates the old return link. Any app already created on GitHub remains there; this does not delete or revoke it. Check GitHub before authorizing a new registration.</p><form id="restart"><label><input type="checkbox" required>I checked GitHub and authorize a new app registration.</label><button>Start a new registration</button></form></details>` : ""}
      <p id="status" role="status"></p><a href="${escape(returnUrl(runId))}">Return to connection</a></main><script nonce="${nonce}">
      async function submit(body){try{const response=await fetch(location.pathname,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),cache:'no-store',credentials:'same-origin'});if(!response.ok)throw new Error();const result=await response.json();location.assign(result.returnUrl);}catch{document.getElementById('status').textContent='Recovery could not finish. Return to the connection to check its current status.'}}
      const form=document.getElementById('private');form.addEventListener('submit',event=>{event.preventDefault();const data=new FormData(form);const body={ticket:${JSON.stringify(ticket)},appId:data.get('appId'),pem:data.get('pem')};form.reset();void submit(body)});
      document.getElementById('restart')?.addEventListener('submit',event=>{event.preventDefault();void submit({ticket:${JSON.stringify(ticket)},restart:true})});addEventListener('pagehide',()=>form.reset());</script></html>`,
        {
          headers: {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
          },
        },
      );
    }
    if (new URL(request.url).pathname.endsWith("/callback")) {
      try {
        await children.callback(context, callbackUrl);
      } catch (error) {
        // A refused return wrote nothing and proves nothing about the
        // hand-off, so the run stays as it is.
        if (!(error instanceof GitHubCallbackRefused))
          await advance(actor, runId);
        return new Response(
          `<!doctype html><html lang="en"><title>GitHub needs attention</title><main><h1>GitHub could not confirm this return</h1><p>No authorization was inferred from this callback. Return to the connection for the current verified status and recovery options.</p><a href="${escape(returnUrl(runId))}">Return to connection</a></main></html>`,
          {
            status: 409,
            headers: {
              ...headers,
              "content-type": "text/html; charset=utf-8",
              "content-security-policy":
                "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            },
          },
        );
      }
      await advance(actor, runId);
      return new Response(null, {
        status: 303,
        headers: {
          location: returnUrl(runId),
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }
    const handoff = await children.human(context).catch(async () => {
      await advance(actor, runId);
      return undefined;
    });
    if (!handoff)
      return new Response(
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>GitHub needs attention</title><main><h1>GitHub setup needs attention</h1><p>The handoff expired or GitHub could not verify the selected account. Your completed steps are preserved. Return to check the account or recover this registration.</p><a href="${escape(returnUrl(runId))}">Return to connection</a></main></html>`,
        {
          status: 409,
          headers: {
            ...headers,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy":
              "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
          },
        },
      );
    if (handoff.method === "GET")
      return new Response(null, {
        status: 303,
        headers: {
          location: handoff.url,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    const nonce = randomUUID();
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Continue with GitHub</title><main><h1>Continue at GitHub</h1><p>${handoff.accountType === "Organization" ? `GitHub creates the app under the organization <strong>${escape(handoff.account)}</strong>.` : `GitHub creates the app under the account you are signed in to there. Sign in as <strong>${escape(handoff.account)}</strong> first: an app created under another account cannot be used.`}</p><p>GitHub will ask you to confirm the app and its permissions. If you are not redirected, continue below.</p><form id="handoff" method="post" action="${escape(handoff.url)}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(handoff.manifest))}"><button>Continue with GitHub</button></form></main><script nonce="${nonce}">document.getElementById('handoff').submit();</script></html>`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'`,
        },
      },
    );
  }
  async function advance(actor: ActorContext, runId: string) {
    let run = await runtime.commands.snapshot(actor, runId);
    for (const node of run.nodes) {
      if (node.verified) continue;
      const result = await runtime.commands.advance(
        actor,
        runId,
        node.id,
        run.revision,
        `return:${runId}:${node.id}:${run.revision}`,
      );
      run = await runtime.commands.snapshot(actor, runId);
      if (result.state !== "complete") break;
    }
  }
  const families = [
    kernelGitHub,
    kernelOAuth,
    kernelDevice,
    kernelClientCredentials,
    kernelTokenExchange,
    kernelApiKey,
    kernelHttpBasic,
  ].filter((family) => family !== undefined);
  if (families.length === 0) return runtime;
  const { flushContinuations } = runtime;
  return Object.assign(runtime, {
    ...(kernelGitHub ? { kernelGitHub } : {}),
    ...(kernelOAuth ? { kernelOAuth } : {}),
    ...(kernelDevice ? { kernelDevice } : {}),
    ...(kernelClientCredentials ? { kernelClientCredentials } : {}),
    ...(kernelTokenExchange ? { kernelTokenExchange } : {}),
    ...(kernelApiKey ? { kernelApiKey } : {}),
    ...(kernelHttpBasic ? { kernelHttpBasic } : {}),
    // Each pass has tasks of its own, and one that fails does not stop the other.
    flushContinuations: async (actor: ActorContext) => {
      const passes = await Promise.allSettled([
        flushContinuations(actor),
        deliverContinuations(store, actor, wakesOf(families, actor)),
      ]);
      for (const pass of passes)
        if (pass.status === "rejected") throw pass.reason;
    },
  });
}
