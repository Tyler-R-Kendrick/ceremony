/**
 * The machine steps of the GitHub flows, as calls to GitHub.
 *
 * A step is one request, and its answer becomes one of the outcomes the step
 * declares. An answer that none of them describes is thrown, which the runner
 * records as a defect. What is thrown never has text from the answer or from
 * the failure below it, since either can repeat a code, a token or a key.
 */
import { createAppAuth } from "@octokit/auth-app";
import { z } from "zod";
import type {
  githubAppAccess,
  GitHubAppCredentials,
  GitHubTarget,
  GitHubToken,
  githubUserAccess,
} from "../../kernel/flows/github-app.js";
import type { Adapters } from "../../kernel/index.js";
import {
  boundedResponseJson,
  tooLargeAfterSend,
} from "../connectors/auth/response-bound.js";

/**
 * How long one step may take, from its call to its result. A caller's lease is
 * a minute, and what the step made has still to be kept in it.
 */
export const GITHUB_CALL_MS = 15_000;

export interface GitHubCalls {
  /** Reaches https://api.github.com and https://github.com. */
  readonly fetch?: typeof fetch;
  /** The host's clock, which the end of a rate limit is measured on. */
  readonly now?: () => number;
  /** In place of `GITHUB_CALL_MS`. */
  readonly limitMs?: number;
}

export type GitHubOperators = Adapters<
  typeof githubAppAccess.facts,
  typeof githubAppAccess.operators
>["operators"] &
  Adapters<
    typeof githubUserAccess.facts,
    typeof githubUserAccess.operators
  >["operators"];

/** An answer that says something about what was asked for. */
export interface Answer {
  readonly status: number;
  readonly ok: boolean;
  /** Undefined when it is no JSON. */
  readonly body: unknown;
}

/** An answer that says the same whatever was asked for. */
export type NoAnswer =
  | { readonly outcome: "rateLimited"; readonly retryAfter?: number }
  /** GitHub did not take the request. */
  | { readonly outcome: "unavailable" }
  /** The request was sent, and what came of it is not known. */
  | { readonly outcome: "timedOut" };

export const permissions = z.record(z.string(), z.string());

export const identitySchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }),
  permissions,
});

const conversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  owner: z.object({ login: z.string().min(1) }),
  pem: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
});

const installationTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
  permissions,
});

/** GitHub leaves out the last two when the app's tokens do not expire. */
const tokenPairSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
});

/**
 * Whether these permissions allow what the connection is for and nothing more.
 * GitHub adds `metadata` to every app.
 */
export const asAskedFor = (granted: z.infer<typeof permissions>): boolean =>
  (granted.contents === "read" || granted.contents === "write") &&
  Object.keys(granted).every((name) => ["contents", "metadata"].includes(name));

export const ownedBy = (
  { owner }: { readonly owner: { readonly login: string } },
  target: GitHubTarget,
): boolean => owner.login.toLowerCase() === target.login.toLowerCase();

/** The text under `key` in a body, or nothing. */
function textIn(body: unknown, key: "message" | "error"): string {
  const text = (body as Readonly<Record<string, unknown>> | null | undefined)?.[
    key
  ];
  return typeof text === "string" ? text : "";
}

/** What is said of an answer that means nothing to the step that asked. */
export const unexpected = (step: string, { status }: Answer): Error =>
  new Error(
    `${step}: an answer from GitHub that means nothing here, ${status}`,
  );

/** What `schema` reads in the answer, without a word on what it could not. */
export function read<T>(step: string, answer: Answer, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(answer.body);
  if (!answer.ok || !parsed.success) throw unexpected(step, answer);
  return parsed.data;
}

/** Whether `error` came before there was a connection to send anything on. */
function neverSent(error: unknown): boolean {
  const cause = (error as { readonly cause?: unknown } | undefined)?.cause;
  // One failure for each address that was tried, when there were several.
  const failures: readonly unknown[] =
    cause instanceof AggregateError ? cause.errors : [cause];
  return (
    failures.length > 0 &&
    failures.every((failure) => {
      const { code, syscall } = (failure ?? {}) as {
        readonly code?: unknown;
        readonly syscall?: unknown;
      };
      return (
        syscall === "connect" ||
        syscall === "getaddrinfo" ||
        code === "UND_ERR_CONNECT_TIMEOUT"
      );
    })
  );
}

/**
 * GitHub marks a limit with 429, or with 403 and one of these: seconds to wait,
 * a budget that is used up, or a message. A suspended installation is refused
 * with 403 too, whatever is left of the budget.
 */
function isRateLimit(status: number, headers: Headers, body: unknown): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  const message = textIn(body, "message");
  return (
    !/suspended/i.test(message) &&
    (headers.has("retry-after") ||
      headers.get("x-ratelimit-remaining") === "0" ||
      /rate limit/i.test(message))
  );
}

/** How long GitHub asked to be left alone, in milliseconds from `now`. */
function restIn(headers: Headers, now: number): number | undefined {
  const whole = (name: string): number | undefined => {
    const text = headers.get(name) ?? "";
    return /^\d+$/.test(text) ? Number(text) : undefined;
  };
  const seconds = whole("retry-after");
  if (seconds !== undefined) return seconds * 1000;
  // With budget left, its reset is not what the caller has to wait for.
  if (headers.get("x-ratelimit-remaining") !== "0") return undefined;
  const reset = whole("x-ratelimit-reset");
  return reset === undefined ? undefined : reset * 1000 - now;
}

/** A token signed with the app's key, or nothing when the key is no key. */
export async function signed(
  app: GitHubAppCredentials,
): Promise<string | undefined> {
  try {
    const auth = createAppAuth({
      appId: app.appId,
      privateKey: app.privateKey,
    });
    return (await auth({ type: "app" })).token;
  } catch {
    return undefined;
  }
}

/** The headers of a call to the REST API, by the app itself or by nobody. */
export const rest = (token?: string): Record<string, string> => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
});

/** One request to GitHub, for the step or the probe that is named. */
export type Ask = (
  step: string,
  url: string,
  init: {
    readonly method: "GET" | "POST";
    readonly headers: Record<string, string>;
    readonly body?: string | URLSearchParams;
  },
) => Promise<Answer | NoAnswer>;

/** Makes one request, and has its answer in the time a step has. */
export function githubAsk(calls: GitHubCalls): Ask {
  const send = calls.fetch ?? fetch;
  const now = calls.now ?? Date.now;

  return async (step, url, init) => {
    const limit = new AbortController();
    const { signal } = limit;
    let timer: NodeJS.Timeout | undefined;
    // A fetch that makes a request of its own from this one can lose the signal
    // to the garbage collector, so the step does not wait for it to give up.
    const over = new Promise<NoAnswer>((resolve) => {
      timer = setTimeout(() => {
        limit.abort();
        resolve({ outcome: "timedOut" });
      }, calls.limitMs ?? GITHUB_CALL_MS);
    });
    const answered = async (): Promise<Answer | NoAnswer> => {
      const response = await send(url, {
        ...init,
        headers: { ...init.headers, "user-agent": "ceremony" },
        // A redirect would take what is sent to another address.
        redirect: "manual",
        signal,
      });
      const { status, ok, headers } = response;
      if (status >= 500) {
        void response.body?.cancel().catch(() => {});
        return { outcome: status === 503 ? "unavailable" : "timedOut" };
      }
      const body = await boundedResponseJson(response).catch(
        (error: unknown) => {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        },
      );
      if (!isRateLimit(status, headers, body)) return { status, ok, body };
      const retryAfter = restIn(headers, now());
      return {
        outcome: "rateLimited",
        ...(retryAfter !== undefined && retryAfter > 0 ? { retryAfter } : {}),
      };
    };
    try {
      return await Promise.race([answered(), over]);
    } catch (error) {
      if (signal.aborted || tooLargeAfterSend(error)) {
        return { outcome: "timedOut" };
      }
      if (neverSent(error)) return { outcome: "unavailable" };
      throw new Error(`${step}: the connection to GitHub failed`);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function githubOperators(calls: GitHubCalls = {}): GitHubOperators {
  const now = calls.now ?? Date.now;
  const ask = githubAsk(calls);

  /**
   * Trades a one-time code or a refresh token for a token pair. GitHub refuses
   * with a named error, mostly under status 200. Nothing is asked for an app
   * that has no client id and secret: it can never be answered with a token.
   */
  const trade = async (
    step: string,
    app: GitHubAppCredentials,
    grant: Readonly<Record<string, string>>,
  ): Promise<
    | NoAnswer
    | { readonly outcome: "appRejected" }
    | { readonly error: string; readonly answer: Answer }
    | { readonly values: { userToken: GitHubToken; userRefresh: string } }
  > => {
    const { clientId, clientSecret } = app;
    if (clientId === undefined || clientSecret === undefined) {
      return { outcome: "appRejected" };
    }
    // The pair's life is counted from before it began, so never too long.
    const began = now();
    const answer = await ask(
      step,
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: { accept: "application/json" },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          ...grant,
        }),
      },
    );
    if ("outcome" in answer) return answer;
    const error = textIn(answer.body, "error");
    if (answer.status === 404 || error === "incorrect_client_credentials") {
      return { outcome: "appRejected" };
    }
    if (error !== "") return { error, answer };
    const pair = read(step, answer, tokenPairSchema);
    return {
      values: {
        userToken: {
          token: pair.access_token,
          expiresAt: new Date(began + pair.expires_in * 1000).toISOString(),
        },
        userRefresh: pair.refresh_token,
      },
    };
  };

  return {
    adoptConfiguredApp: async ({ values: { target, appConfig } }) => {
      const step = "adoptConfiguredApp";
      const token = await signed(appConfig);
      if (token === undefined) return { outcome: "mismatch" };
      const answer = await ask(step, "https://api.github.com/app", {
        method: "GET",
        headers: rest(token),
      });
      if ("outcome" in answer) {
        // Reading changes nothing, so an answer that was lost is none.
        return answer.outcome === "timedOut"
          ? { outcome: "unavailable" }
          : answer;
      }
      if (answer.status === 401 || answer.status === 404) {
        return { outcome: "mismatch" };
      }
      const found = read(step, answer, identitySchema);
      return found.id === appConfig.appId &&
        found.slug === appConfig.slug &&
        ownedBy(found, target) &&
        asAskedFor(found.permissions)
        ? { outcome: "adopted", values: { app: appConfig } }
        : { outcome: "mismatch" };
    },

    convertManifest: async ({ values: { target, manifestCode } }) => {
      const step = "convertManifest";
      // These two are no part of a path but a way out of it, encoded or not.
      if (manifestCode === "." || manifestCode === "..") {
        return { outcome: "codeRejected" };
      }
      const answer = await ask(
        step,
        `https://api.github.com/app-manifests/${encodeURIComponent(manifestCode)}/conversions`,
        { method: "POST", headers: rest() },
      );
      if ("outcome" in answer) return answer;
      if (answer.status === 404 || answer.status === 422) {
        return { outcome: "codeRejected" };
      }
      const made = read(step, answer, conversionSchema);
      if (!ownedBy(made, target)) return { outcome: "wrongOwner" };
      return {
        outcome: "converted",
        values: {
          app: {
            appId: made.id,
            slug: made.slug,
            privateKey: made.pem,
            clientId: made.client_id,
            clientSecret: made.client_secret,
          },
        },
      };
    },

    mintToken: async ({ values: { app, installation } }) => {
      const step = "mintToken";
      const token = await signed(app);
      if (token === undefined) return { outcome: "appRejected" };
      const answer = await ask(
        step,
        `https://api.github.com/app/installations/${installation.installationId}/access_tokens`,
        {
          method: "POST",
          headers: { ...rest(token), "content-type": "application/json" },
          body: JSON.stringify({ permissions: { contents: "read" } }),
        },
      );
      if ("outcome" in answer) return answer;
      const { status, body } = answer;
      const message = textIn(body, "message");
      // GitHub calls an app an integration, and answers 404 for either.
      if (
        status === 401 ||
        (status === 404 && /integration not found/i.test(message))
      ) {
        return { outcome: "appRejected" };
      }
      if (
        status === 404 ||
        status === 422 ||
        (status === 403 && /suspended/i.test(message))
      ) {
        return { outcome: "installationGone" };
      }
      const minted = read(step, answer, installationTokenSchema);
      if (!asAskedFor(minted.permissions))
        return { outcome: "installationGone" };
      return {
        outcome: "minted",
        values: {
          token: { token: minted.token, expiresAt: minted.expires_at },
        },
      };
    },

    exchangeUserGrant: async ({ values: { app, userGrant } }) => {
      const step = "exchangeUserGrant";
      const traded = await trade(step, app, { code: userGrant });
      if ("outcome" in traded) return traded;
      if ("values" in traded) {
        return { outcome: "exchanged", values: traded.values };
      }
      switch (traded.error) {
        case "bad_verification_code":
          return { outcome: "grantRejected" };
        case "unverified_user_email":
          return { outcome: "emailUnverified" };
        default:
          throw unexpected(step, traded.answer);
      }
    },

    refreshUserToken: async ({ values: { app, userRefresh } }) => {
      const step = "refreshUserToken";
      const traded = await trade(step, app, {
        grant_type: "refresh_token",
        refresh_token: userRefresh,
      });
      if ("outcome" in traded) return traded;
      if ("values" in traded) {
        return { outcome: "refreshed", values: traded.values };
      }
      if (traded.error === "bad_refresh_token") {
        return { outcome: "refreshRejected" };
      }
      throw unexpected(step, traded.answer);
    },
  };
}
