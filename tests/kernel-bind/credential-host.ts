/**
 * Providers that take a secret the person has already, and the host of `host.ts` with
 * the two flows for them on the kernel: an API key, and HTTP Basic.
 *
 * What the routes are, under `/api/v1/kernel/api-key/` and `/api/v1/kernel/http-basic/`:
 *
 * - `POST runs` with `{ provider }`, the name the host has for it, begins a run of
 *   this session for it, or goes on with the one that is open. The answer is a
 *   `RunStatus` as JSON, with the `runId` beside it.
 * - `GET  runs/{runId}` answers the same.
 * - `POST runs/{runId}/answer` with `{ requestId, action, fields }` is the one way in
 *   for a secret. `fields` has every field of the interface and no other. An answer
 *   that cannot be used is refused with 400, and leaves the request open. The answer is
 *   the same as that of the others.
 * - `GET  runs/{runId}/human` is the private page: a form of the host for the request
 *   that is open, which sends it to the route above. Where nothing is asked for, it
 *   sends the person back to the connection.
 *
 * `GitHubRuntimeOptions.kernelApiKey` is a `KernelApiKeyHost` and `kernelHttpBasic` a
 * `KernelHttpBasicHost`. Without them there are no such routes.
 *
 * A provider is `Api`, in this process, which answers as RFC 9110 and RFC 7617 have it.
 * Its answers were recorded from no provider. Every credential is made up, and has the
 * word `CANARY` in it, which no answer of the host and no journal may have.
 */
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import type { GitHubRuntimeOptions } from "../../src/server/github-runtime.js";
import {
  KERNEL_API_KEY_PATH,
  KERNEL_HTTP_BASIC_PATH,
  type KernelApiKeyHost,
  type KernelHttpBasicHost,
} from "../../src/server/kernel/credential-routes.js";
import { recordKinds } from "../../src/server/persistence/index.js";
import {
  asked,
  type Browser,
  type Host,
  open,
  type State,
  TENANT,
} from "./host.js";

export const CANARY = "canary";

export type Flow = "api-key" | "http-basic";
export const flows: readonly Flow[] = ["api-key", "http-basic"];
export const RUNS_OF: Readonly<Record<Flow, string>> = {
  "api-key": `${KERNEL_API_KEY_PATH}runs`,
  "http-basic": `${KERNEL_HTTP_BASIC_PATH}runs`,
};

export type Secret = Readonly<Record<string, string>>;
/** A secret of this flow, one for each `mark`. */
export const secretOf = (flow: Flow, mark = "Good"): Secret =>
  flow === "api-key"
    ? { key: `${CANARY}Key${mark}` }
    : { username: `${CANARY}User`, password: `${CANARY}:Word ${mark}` };

/** The secret as a provider is sent it. */
const presentedAs = (flow: Flow, secret: Secret): string =>
  flow === "api-key"
    ? (secret["key"] ?? "")
    : `Basic ${Buffer.from(`${secret["username"]}:${secret["password"]}`).toString("base64")}`;

type Say = (request: Request) => Response | Promise<Response>;

/** One provider: who it knows, and what it was asked. */
export class Api {
  readonly check: string;
  private readonly known = new Set<string>();
  /** What was presented, one for each request. */
  readonly seen: string[] = [];
  /** Answers given once in place of the provider's own. */
  readonly instead: Say[] = [];

  constructor(
    readonly flow: Flow,
    readonly name = "api",
  ) {
    this.check = `https://${name}.example/v1/me`;
  }

  knows(secret: Secret): void {
    this.known.add(presentedAs(this.flow, secret));
  }
  /** The person has withdrawn it at the provider. */
  forgets(secret: Secret): void {
    this.known.delete(presentedAs(this.flow, secret));
  }
  /** How often this secret was presented. */
  times(secret: Secret): number {
    const text = presentedAs(this.flow, secret);
    return this.seen.filter((each) => each === text).length;
  }

  readonly own: Say = (request) =>
    this.known.has(this.presented(request))
      ? Response.json({ id: 1 })
      : new Response(this.presented(request), {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="api"' },
        });

  private presented(request: Request): string {
    const name = this.flow === "api-key" ? "x-api-key" : "authorization";
    return request.headers.get(name) ?? "";
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input as string, init as RequestInit);
    assert.equal(`${request.method} ${request.url}`, `GET ${this.check}`);
    this.seen.push(this.presented(request));
    return (this.instead.shift() ?? this.own)(request);
  };
}

/** The provider's own answer, made at once and sent when it is released. */
export function held(api: Api) {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const say: Say = async (request) => {
    const response = await api.own(request);
    arrived.resolve();
    await released.promise;
    return response;
  };
  return { say, waiting: arrived.promise, release: () => released.resolve() };
}

export const says =
  (status: number, headers: Readonly<Record<string, string>> = {}): Say =>
  () =>
    new Response(null, { status, headers });

export interface CredentialBrowser extends Pick<Browser, "get" | "post"> {
  begin(): Promise<State>;
  state(runId: string): Promise<State>;
  /** What a page sends for the request that is open, whatever is made of it. */
  send(
    state: State,
    body: Readonly<Record<string, unknown>>,
  ): Promise<Response>;
  /** The person enters this secret. */
  enter(state: State, secret: Secret): Promise<State>;
}

export interface CredentialHost extends Omit<Host, "as"> {
  as(person?: Partial<ActorContext>): CredentialBrowser;
  /** Changes the configuration of every provider, and so its version. */
  configure(version: string): void;
  /** Everything the store has with a secret in it, unsealed: the kind of each. */
  secretsIn(tenant?: string): Promise<readonly string[]>;
}

/** The request of a run that asks for the secret. */
export const collecting = (state: State) => asked(state, "collect");

/** A host that offers `flow` at these providers. The first one is the usual. */
export function openCredential(
  t: TestContext,
  flow: Flow,
  apis: readonly Api[],
  options: Partial<GitHubRuntimeOptions> = {},
): CredentialHost {
  let version = "v1";
  const offered: KernelApiKeyHost & KernelHttpBasicHost = {
    provider: async (_actor, name) => {
      const one = apis.find((each) => each.name === name);
      return (
        one && {
          configurationVersion: version,
          check: one.check,
          placement: { in: "header", name: "x-api-key" },
        }
      );
    },
    fetch: async (input, init) => {
      const { url } = new Request(input as string, init as RequestInit);
      const one = apis.find(({ check }) => url === check);
      assert.ok(one, "it is no address of a provider");
      return one.fetch(input, init);
    },
  };
  const given = {
    ...options,
    ...(flow === "api-key"
      ? { kernelApiKey: offered }
      : { kernelHttpBasic: offered }),
  };
  const host = open(t, given);
  const clean = (said: string): void => {
    assert.ok(!said.includes(CANARY), "a secret is in what the host says");
    for (const seen of apis.flatMap((api) => api.seen)) {
      const bare = seen.replace(/^Basic /, "");
      assert.ok(!bare || !said.includes(bare), "a secret is in it, encoded");
    }
  };
  const checked = async (answer: Promise<Response>): Promise<Response> => {
    const response = await answer;
    clean(
      `${JSON.stringify([...response.headers])} ${await response.clone().text()}`,
    );
    return response;
  };
  const stateIn = async (response: Response): Promise<State> => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return JSON.parse(text) as State;
  };
  const runs = RUNS_OF[flow];

  return {
    ...host,
    configure: (next) => {
      version = next;
    },
    journal: async (runId, tenant) => {
      const entries = await host.journal(runId, tenant);
      clean(JSON.stringify(entries));
      return entries;
    },
    secretsIn: (tenant = TENANT) =>
      host.store.transaction(async (tx) => {
        const found: string[] = [];
        for (const kind of recordKinds) {
          const records = await tx.list(tenant, kind, 1000);
          assert.ok(records.length < 1000, kind);
          for (const record of records) {
            if (JSON.stringify(record).includes(CANARY)) found.push(kind);
          }
        }
        return found;
      }),
    as: (person) => {
      const browser = host.as(person);
      const get: Browser["get"] = (address) => checked(browser.get(address));
      const post: Browser["post"] = (address, body, headers) =>
        checked(
          browser.post(address, body, {
            // As every browser says it.
            "content-length": `${Buffer.byteLength(JSON.stringify(body))}`,
            ...headers,
          }),
        );
      const send: CredentialBrowser["send"] = (state, body) =>
        post(`${runs}/${state.runId}/answer`, {
          requestId: collecting(state).requestId,
          ...body,
        });
      return {
        get,
        post,
        send,
        begin: async () =>
          stateIn(await post(runs, { provider: apis[0]?.name ?? "" })),
        state: async (runId) => stateIn(await get(`${runs}/${runId}`)),
        enter: async (state, secret) =>
          stateIn(await send(state, { action: "submit", fields: secret })),
      };
    },
  };
}

/**
 * The person asks for the connection and enters this secret wherever they are asked,
 * waiting where they are told to, until they have it. How often they were asked.
 */
export async function connect(
  host: CredentialHost,
  browser: CredentialBrowser,
  secret: Secret,
): Promise<number> {
  let times = 0;
  const seen: string[] = [];
  let state = await browser.begin();
  for (let turn = 0; turn < 20; turn += 1) {
    seen.push(state.status);
    if (state.status === "success") return times;
    if (state.status === "awaiting") {
      times += 1;
      state = await browser.enter(state, secret);
    } else if (state.status === "failed") {
      state = await browser.begin();
    } else {
      const at = state.status === "waiting" ? state.wakeAt : state.until;
      host.later(Math.max(0, at - Date.now()) + 1);
      state = await browser.state(state.runId);
    }
  }
  assert.fail(`the person is stranded: ${seen.join(", ")}`);
}
