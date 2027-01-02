/**
 * Providers with the authorization code flow, and the host of `host.ts` with the
 * flow on the kernel.
 *
 * What the routes are:
 *
 * - `POST /api/v1/kernel/oauth/runs` with `{ provider }`, the name the host has
 *   for it, begins a run of this session for it, or goes on with the last one.
 *   The answer is a `RunStatus` as JSON, with the `runId` beside it.
 * - `GET  /api/v1/kernel/oauth/runs/{runId}` answers the same.
 * - `POST /api/v1/kernel/oauth/runs/{runId}/answer` takes what a page may send,
 *   `{ requestId, action }`, and answers the same.
 * - `GET  /api/v1/kernel/oauth/runs/{runId}/human` sends the person to the
 *   provider.
 * - Every provider sends the person back to `/api/v1/kernel/oauth/return`.
 *
 * `GitHubRuntimeOptions.kernelOAuth` is a `KernelOAuthHost`, and without one
 * there are no such routes.
 *
 * A provider is the authorization server of tests/connectors/doubles, over HTTP
 * on this machine, which follows RFC 6749, 7591, 7636, 9126 and 9207. Its answers
 * were recorded from no provider. Every credential is made up.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  issuerPolicy,
  type IssuerPolicyInput,
} from "../../src/server/connectors/auth/policy.js";
import type { GitHubRuntimeOptions } from "../../src/server/github-runtime.js";
import {
  KERNEL_OAUTH_PATH,
  KERNEL_OAUTH_RETURN,
  type KernelOAuthHost,
  type KernelOAuthProvider,
} from "../../src/server/kernel/oauth-routes.js";
import {
  startAuthorizationServer,
  type AuthorizationServerDouble,
  type AuthorizationServerOptions,
} from "../connectors/doubles/authorization-server.js";
import {
  asked,
  type Browser,
  type GitHub,
  type Host,
  open,
  ORIGIN,
  type State,
} from "./host.js";
import { reset } from "./person.js";

export const OAUTH_RUNS = `${KERNEL_OAUTH_PATH}runs`;
export const RETURN = ORIGIN + KERNEL_OAUTH_RETURN;
export const SCOPES = ["items.read", "items.write"];
const CLIENT_SECRET = "canaryClientSecret0123456789";

type Say = (request: Request) => Response | Promise<Response>;

/** One provider: what it is asked, and what of it nobody may see. */
export class Provider {
  /** The requests that came, as a method and a path. */
  readonly calls: string[] = [];
  /** Text that no answer of the host and no journal may have. */
  readonly secrets = new Set<string>([CLIENT_SECRET]);
  /** Codes and refresh tokens that were sent again after they may have counted. */
  readonly again: string[] = [];
  /**
   * Answers given once in place of the provider's own, by the path they are for.
   * One may still have the provider's own, by passing the request to `own`.
   */
  readonly instead: { readonly path: RegExp; readonly say: Say }[] = [];
  private readonly spent = new Set<string>();

  constructor(
    readonly name: string,
    readonly server: AuthorizationServerDouble,
    readonly policy: IssuerPolicyInput,
  ) {}

  /** The provider's own answer. */
  readonly own: Say = async (request) => {
    const body = request.body === null ? undefined : await request.text();
    return fetch(request.url, {
      method: request.method,
      headers: request.headers,
      redirect: request.redirect,
      ...(body === undefined ? {} : { body }),
    });
  };

  /** What the token endpoint was asked for with this grant. */
  grants(grantType: "authorization_code" | "refresh_token") {
    return this.server.tokenRequests.filter(
      (request) => request.grantType === grantType,
    );
  }

  /**
   * The person approves at the address the host sent them to. Where the
   * provider sends them then.
   */
  async approve(address: string): Promise<string> {
    assert.equal(new URL(address).origin, this.server.origin);
    const back = await this.server.authorize(address);
    this.secrets.add(new URL(back).searchParams.get("code") ?? CLIENT_SECRET);
    return back;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    this.calls.push(`${request.method} ${pathname}`);
    const form = new URLSearchParams(await request.clone().text());
    const verifier = form.get("code_verifier");
    if (verifier !== null) this.secrets.add(verifier);
    const grant = form.get("code") ?? form.get("refresh_token");
    if (grant !== null) {
      this.secrets.add(grant);
      if (this.spent.has(grant)) this.again.push(`${pathname} ${grant}`);
      this.spent.add(grant);
    }
    const planned = this.instead.findIndex(({ path }) => path.test(pathname));
    const say =
      planned < 0 ? this.own : this.instead.splice(planned, 1)[0]!.say;
    const response = await say(request);
    if (pathname.endsWith("/token") || pathname.endsWith("/register")) {
      const body = (await response
        .clone()
        .json()
        .catch(() => ({}))) as Readonly<Record<string, unknown>>;
      for (const name of ["access_token", "refresh_token", "client_secret"]) {
        const value = body[name];
        if (typeof value === "string") this.secrets.add(value);
      }
      const { refresh_token: next } = body;
      const goesOn = response.ok && (next === undefined || next === grant);
      // It was not taken, or it is good for more than once.
      if (grant !== null && ([429, 503].includes(response.status) || goesOn)) {
        this.spent.delete(grant);
      }
    }
    return response;
  };
}

/** The provider asks to be left alone for this many seconds. */
export const tooMany = (seconds: number) => (): Response =>
  Response.json(
    { error: "temporarily_unavailable" },
    { status: 429, headers: { "retry-after": String(seconds) } },
  );

/** The provider does what it is asked for, and its reply never arrives. */
export const lostReply =
  (provider: Provider): Say =>
  async (request) => {
    await (await provider.own(request)).body?.cancel();
    return reset();
  };

/** The provider's own answer, made at once and sent when it is released. */
export function held(provider: Provider) {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const say: Say = async (request) => {
    const response = await provider.own(request);
    arrived.resolve();
    await released.promise;
    return response;
  };
  return { say, waiting: arrived.promise, release: () => released.resolve() };
}

export async function provider(
  t: TestContext,
  name = "crm",
  options: AuthorizationServerOptions = {},
  policy: Partial<IssuerPolicyInput> = {},
): Promise<Provider> {
  const server = await startAuthorizationServer({
    clientId: `${name}-client`,
    clientSecret: CLIENT_SECRET,
    redirectUris: [RETURN],
    scopes: SCOPES,
    ...options,
  });
  t.after(() => server.close());
  const one = new Provider(name, server, {
    issuer: server.issuer,
    allowLoopbackHttp: true,
    registration: {
      allowed: ["pre-registered"],
      clientIdConfiguration: "CLIENT_ID",
      clientSecretConfiguration: "CLIENT_SECRET",
    },
    ...policy,
  });
  // RFC 6749, section 10.5, and RFC 9700, section 4.14: a provider that sees one
  // twice takes it for stolen and may withdraw all it has given.
  t.after(() => assert.deepEqual(one.again, [], "sent again"));
  return one;
}

export interface OAuthBrowser extends Pick<Browser, "get" | "post"> {
  begin(provider?: string): Promise<State>;
  state(runId: string): Promise<State>;
  /** Where the host sends the person for the request that is open. */
  goTo(runId: string): Promise<string>;
}

export interface OAuthHost extends Omit<Host, "as"> {
  /** The browser of somebody, for GitHub. */
  readonly githubAs: Host["as"];
  as(person?: Partial<ActorContext>): OAuthBrowser;
  /** Changes the configuration of every provider, and so its version. */
  configure(version: string): void;
}

export function openOAuth(
  t: TestContext,
  providers: readonly Provider[],
  options: Partial<GitHubRuntimeOptions> = {},
  github?: GitHub,
): OAuthHost {
  let version = "v1";
  const kernelOAuth: KernelOAuthHost = {
    provider: async (
      _actor,
      name,
    ): Promise<KernelOAuthProvider | undefined> => {
      const one = providers.find((each) => each.name === name);
      const values: Readonly<Record<string, string>> = {
        CLIENT_ID: `${name}-client`,
        CLIENT_SECRET,
      };
      return (
        one && {
          configurationVersion: version,
          policy: issuerPolicy(one.policy),
          scopes: SCOPES,
          configuration: {
            read: async (key) => values[key],
            present: async (keys) =>
              new Set(keys.filter((key) => key in values)),
            revision: async () => version,
          },
        }
      );
    },
    fetch: async (input, init) => {
      const request = new Request(input as string, init as RequestInit);
      const { origin } = new URL(request.url);
      const one = providers.find((each) => each.server.origin === origin);
      assert.ok(one, `${origin} is no provider`);
      return one.fetch(request);
    },
  };
  const given = { ...options, kernelOAuth };
  const host = open(t, given, github);

  const check = (said: string): void => {
    for (const { secrets } of providers) {
      for (const secret of secrets) {
        assert.ok(!said.includes(secret), `a secret is in: ${said}`);
      }
    }
  };
  const checked = async (answer: Promise<Response>): Promise<Response> => {
    const response = await answer;
    check(
      `${JSON.stringify([...response.headers])} ${await response.clone().text()}`,
    );
    return response;
  };
  const stateIn = async (response: Response): Promise<State> => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return JSON.parse(text) as State;
  };

  return {
    ...host,
    githubAs: host.as,
    configure: (next) => {
      version = next;
    },
    journal: async (runId, tenant) => {
      const entries = await host.journal(runId, tenant);
      check(JSON.stringify(entries));
      return entries;
    },
    as: (person) => {
      const browser = host.as(person);
      const get: Browser["get"] = (address) => checked(browser.get(address));
      const post: Browser["post"] = (address, body, headers) =>
        checked(browser.post(address, body, headers));
      return {
        get,
        post,
        begin: async (name = providers[0]?.name ?? "") =>
          stateIn(await post(OAUTH_RUNS, { provider: name })),
        state: async (runId) => stateIn(await get(`${OAUTH_RUNS}/${runId}`)),
        goTo: async (runId) => {
          const response = await get(`${OAUTH_RUNS}/${runId}/human`);
          assert.equal(response.status, 303, await response.text());
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal(response.headers.get("referrer-policy"), "no-referrer");
          return response.headers.get("location") ?? "";
        },
      };
    },
  };
}

/** The same address with a change to it. */
export const altered = (
  address: string,
  change: (url: URL) => void,
): string => {
  const url = new URL(address);
  change(url);
  return url.href;
};

/**
 * The person asks for the connection and approves where they are asked to,
 * waiting where they are told to, until they have it. How often they approved.
 */
export async function connect(
  host: OAuthHost,
  browser: OAuthBrowser,
  one: Provider,
): Promise<number> {
  let approvals = 0;
  const seen: string[] = [];
  for (let turn = 0; turn < 10; turn += 1) {
    const state = await browser.begin(one.name);
    seen.push(state.status);
    if (state.status === "success") return approvals;
    if (state.status === "awaiting") {
      asked(state, "authorize");
      await browser.get(await one.approve(await browser.goTo(state.runId)));
      approvals += 1;
    } else if (state.status !== "failed") {
      const at = state.status === "waiting" ? state.wakeAt : state.until;
      host.later(Math.max(0, at - Date.now()) + 1);
    }
  }
  assert.fail(`the person is stranded: ${seen.join(", ")}`);
}
