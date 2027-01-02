/**
 * A host that serves the GitHub connection on the kernel, its browsers, and a
 * GitHub that lives in this process. The host is the production one: requests go
 * in at `hostedHttp`, and nothing of what is behind it is called.
 *
 * What the routes are:
 *
 * - `POST /api/v1/kernel/github/runs` begins a run, or goes on with one that is
 *   there. The answer is a `RunStatus` as JSON, with the `runId` beside it.
 * - `GET  /api/v1/kernel/github/runs/{runId}` answers the same.
 * - `POST /api/v1/kernel/github/runs/{runId}/answer` takes what a page may send,
 *   `{ requestId, action, fields? }`, and answers the same.
 * - `GET  /api/v1/kernel/github/runs/{runId}/human` hands the person to GitHub: a
 *   page with a form for the manifest, or a redirect to install the app.
 * - The return with a manifest code comes to the `redirect_url` of the manifest.
 * - The return from an installation comes to its `setup_url`, which is
 *   `/api/v1/teaching/github/installation-return` for both paths, as an app that
 *   exists already has that address at GitHub.
 *
 * A run is in `storeJournal` under its `runId` and the tenant of who began it.
 * `GitHubRuntimeOptions.kernelGitHub` is the flag. Two hosts with one store and
 * one GitHub are one deployment before and after the flag was turned.
 *
 * GitHub's answers have the shape it documents. Nothing here says that GitHub
 * itself answers this way. Every credential is made up.
 */
import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
} from "node:crypto";
import type { TestContext } from "node:test";
import { parseHTML } from "linkedom";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import type { JournalEntry, RunStatus } from "../../src/kernel/index.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  createGitHubRuntime,
  type GitHubRuntime,
  type GitHubRuntimeOptions,
} from "../../src/server/github-runtime.js";
import { dispatchHostedContinuations } from "../../src/server/hosted/continuations.js";
import { hostedHttp } from "../../src/server/hosted/http.js";
import {
  SQLiteCeremonyStore,
  type AsyncCeremonyStore,
} from "../../src/server/persistence/index.js";

export const ORIGIN = "https://ceremony.example";
export const RUNS = "/api/v1/kernel/github/runs";
export const INSTALLATION_RETURN =
  "/api/v1/teaching/github/installation-return";
export const MINUTE = 60_000;
/** The account the connection is for, which GitHub has as an organization. */
export const ACCOUNT = "Octo-Org";

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const CLIENT_SECRET = "canaryClientSecret0123456789";
const CODE = "canaryManifestCode";
const TOKEN = "ghs_canaryInstallationToken";
/** Text that no answer of the host and no journal may have. */
const SECRETS = [
  privateKey.split("\n")[5] as string,
  CLIENT_SECRET,
  CODE,
  TOKEN,
];

interface App {
  readonly id: number;
  readonly slug: string;
  readonly owner: string;
  readonly setupUrl: string;
}

export interface Manifest {
  readonly redirect_url: string;
  readonly setup_url: string;
  readonly public: boolean;
  readonly default_permissions: Readonly<Record<string, string>>;
  readonly hook_attributes?: unknown;
}

/** What a hand-off page posts to GitHub, and where. */
export function formOf(html: string) {
  const { document } = parseHTML(html);
  const form = document.querySelector("form");
  assert.ok(form, "the page has a form");
  const manifest = form
    .querySelector("input[name=manifest]")
    ?.getAttribute("value");
  assert.ok(manifest, "the form has the manifest");
  const action = new URL(form.getAttribute("action") ?? "");
  return {
    method: form.getAttribute("method")?.toLowerCase(),
    action,
    state: action.searchParams.get("state") ?? "",
    manifest: JSON.parse(manifest) as Manifest,
  };
}

const at = (address: string, query: Readonly<Record<string, string>>) => {
  const url = new URL(address);
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value);
  }
  return url.href;
};

export class GitHub {
  readonly apps: App[] = [];
  readonly codes = new Map<string, App>();
  readonly installations: { id: number; app: App; account: string }[] = [];
  readonly calls: string[] = [];
  /** Codes that were traded for an app. */
  conversions = 0;
  /** The installations a token was minted for. */
  readonly minted: number[] = [];
  /**
   * Answers given once in place of GitHub's own, by the path they are for. One
   * may still have GitHub's own, by passing the request to `fetch` itself.
   */
  readonly instead: {
    readonly path: RegExp;
    readonly say: (request: Request) => Response | Promise<Response>;
  }[] = [];
  private serial = 100;

  newApp(owner: string, setupUrl: string): App {
    this.serial += 1;
    const slug = `ceremony-${this.serial}`;
    const app = { id: this.serial, slug, owner, setupUrl };
    this.apps.push(app);
    return app;
  }

  /**
   * The person confirms the app. GitHub makes a personal one for whoever is
   * signed in there. Where GitHub sends them then.
   */
  create(page: string, signedIn = "someone"): string {
    return this.confirm(formOf(page), signedIn);
  }

  /** The same for a manifest that a browser has posted to GitHub. */
  confirm(
    { action, state, manifest }: Omit<ReturnType<typeof formOf>, "method">,
    signedIn: string,
  ): string {
    const [, organization] =
      /^\/organizations\/([^/]+)\/settings\/apps\/new$/.exec(action.pathname) ??
      [];
    assert.equal(action.origin, "https://github.com");
    const app = this.newApp(organization ?? signedIn, manifest.setup_url);
    const code = `${CODE}${app.id}`;
    this.codes.set(code, app);
    return at(manifest.redirect_url, { code, state });
  }

  /**
   * The person installs the app from the address the host sent them to. An
   * organization's owner may have to approve it first, and then nothing is
   * installed yet. Where GitHub sends them then.
   */
  install(
    address: string,
    { action = "install", account = ACCOUNT } = {},
  ): string {
    const url = new URL(address);
    const [, slug] =
      /^\/apps\/([^/]+)\/installations\/new$/.exec(url.pathname) ?? [];
    const app = this.apps.find((one) => one.slug === slug);
    assert.equal(url.origin, "https://github.com");
    assert.ok(app, "the address is that of an app");
    const state = url.searchParams.get("state");
    assert.ok(state, "the address has a state");
    if (action === "request") {
      return at(app.setupUrl, { setup_action: action, state });
    }
    this.serial += 1;
    this.installations.push({ id: this.serial, app, account });
    return at(app.setupUrl, {
      installation_id: String(this.serial),
      setup_action: action,
      state,
    });
  }

  /** The app whose key signed the request. */
  private signer(authorization: string | null): App | undefined {
    const [head, body, signature] = (authorization ?? "")
      .replace(/^bearer /i, "")
      .split(".");
    if (!head || !body || !signature) return undefined;
    const signed = verify(
      "sha256",
      Buffer.from(`${head}.${body}`),
      createPublicKey(publicKey),
      Buffer.from(signature, "base64url"),
    );
    const { iss } = JSON.parse(Buffer.from(body, "base64url").toString());
    return signed ? this.apps.find(({ id }) => id === Number(iss)) : undefined;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input as string, init as RequestInit);
    const { method } = request;
    const { pathname, origin } = new URL(request.url);
    this.calls.push(`${method} ${pathname}`);
    const planned = this.instead.findIndex(({ path }) => path.test(pathname));
    if (planned >= 0) {
      return this.instead.splice(planned, 1)[0]!.say(request);
    }
    const missing = () =>
      Response.json({ message: "Not Found" }, { status: 404 });
    if (origin !== "https://api.github.com") return missing();

    const permissions = { contents: "read", metadata: "read" };
    const identity = ({ id, slug, owner }: App) => ({
      id,
      slug,
      owner: { login: owner },
      permissions,
    });
    const [, login] = /^\/users\/([^/]+)$/.exec(pathname) ?? [];
    if (login !== undefined) {
      const organization = login.toLowerCase() === ACCOUNT.toLowerCase();
      return Response.json({
        login: organization ? ACCOUNT : login,
        type: organization ? "Organization" : "User",
      });
    }
    const [, code] =
      /^\/app-manifests\/([^/]+)\/conversions$/.exec(pathname) ?? [];
    if (code !== undefined && method === "POST") {
      const app = this.codes.get(code);
      if (!this.codes.delete(code) || app === undefined) return missing();
      this.conversions += 1;
      const made = {
        ...identity(app),
        pem: privateKey,
        client_id: `Iv1.${app.id}`,
        client_secret: CLIENT_SECRET,
        webhook_secret: null,
      };
      return Response.json(made, { status: 201 });
    }
    const authorization = request.headers.get("authorization");
    if (pathname === "/installation/repositories") {
      return (authorization ?? "").includes(TOKEN)
        ? Response.json({ total_count: 1, repositories: [{ id: 1 }] })
        : Response.json({ message: "Bad credentials" }, { status: 401 });
    }

    // Only the app itself may ask for anything else.
    const app = this.signer(authorization);
    if (app === undefined) {
      const message = "A JSON web token could not be decoded";
      return Response.json({ message }, { status: 401 });
    }
    if (pathname === "/app") return Response.json(identity(app));
    const own = this.installations.filter((one) => one.app === app);
    const shown = ({ id, account }: (typeof own)[number]) => ({
      id,
      app_id: app.id,
      app_slug: app.slug,
      account: { login: account },
      suspended_at: null,
      permissions,
    });
    if (pathname === "/app/installations") {
      return Response.json(own.map(shown));
    }
    const [, holder] =
      /^\/(?:orgs|users)\/([^/]+)\/installation$/.exec(pathname) ?? [];
    const [, id, minting] =
      /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(pathname) ?? [];
    const found = own.find((one) =>
      id === undefined
        ? one.account.toLowerCase() === holder?.toLowerCase()
        : one.id === Number(id),
    );
    if (found === undefined) return missing();
    if (minting === undefined) return Response.json(shown(found));
    this.minted.push(found.id);
    return Response.json(
      {
        token: `${TOKEN}${this.minted.length}`,
        expires_at: new Date(Date.now() + 60 * MINUTE)
          .toISOString()
          .replace(/\.\d+Z$/, "Z"),
        permissions: { contents: "read" },
      },
      { status: 201 },
    );
  };
}

export type State = RunStatus & { readonly runId: string };
type Person = Partial<ActorContext>;

/** A browser in which somebody is signed in. */
export interface Browser {
  /** Follows a link to the host, as from another site. Redirects are answers. */
  get(address: string): Promise<Response>;
  post(
    address: string,
    body: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<Response>;
  begin(): Promise<State>;
  state(runId: string): Promise<State>;
  /** The page that hands the person to GitHub. */
  page(runId: string): Promise<string>;
  /** The address the person is sent to for the installation. */
  installAt(runId: string): Promise<string>;
}

export interface Host {
  readonly github: GitHub;
  /** What a route is mounted on that `hostedHttp` does not serve by itself. */
  readonly runtime: GitHubRuntime;
  /** Answers a request as it is, with whatever origin and cookies it has. */
  http(request: Request): Promise<Response>;
  readonly store: AsyncCeremonyStore;
  /** How much later it is for the host and its store than for this machine. */
  later(ms: number): void;
  as(person?: Person): Browser;
  journal(runId: string, tenant?: string): Promise<readonly JournalEntry[]>;
  /** Everything kept of runs, with the revision each record is at. */
  kept(tenant?: string): Promise<unknown>;
  /** One pass over the outbox of a tenant, as the operator's timer makes it. */
  pass(tenant?: string): Promise<void>;
  /** Has the host's policy refuse everything from now on, or allow it again. */
  allow(yes: boolean): void;
}

export const TENANT = "tenant";
export const alice: ActorContext = {
  tenantId: TENANT,
  subjectId: "alice",
  sessionId: "alice-session",
  actorKind: "human",
  capabilities: ["executor"],
};

/** This machine's clock. A host that is opened after another starts at it. */
const clock = Date.now;

export function open(
  t: TestContext,
  options: Partial<GitHubRuntimeOptions> & { kernelGitHub?: boolean } = {},
  github = new GitHub(),
): Host {
  let ahead = 0;
  let allowed = true;
  Date.now = () => clock() + ahead;
  const backing = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(async () => {
    Date.now = clock;
    await backing.close();
  });
  const store: AsyncCeremonyStore = options.store ?? {
    close: () => backing.close(),
    transaction: (work) =>
      backing.transaction((tx) =>
        work({ ...tx, now: async () => (await tx.now()) + ahead }),
      ),
  };
  const runtime = createGitHubRuntime({
    identity: {
      authenticate: async (request) => {
        const who = request.headers.get("cookie");
        return who === null ? null : JSON.parse(decodeURIComponent(who));
      },
    },
    origin: ORIGIN,
    environment: "test",
    configurationVersion: "v1",
    returnPath: "/workspace",
    expectedAccount: ACCOUNT,
    kernelGitHub: true,
    authorize: async () => allowed,
    ...options,
    store,
    github: { fetch: github.fetch, ...options.github },
  } as GitHubRuntimeOptions);

  const http: Host["http"] = async (request) => {
    const response = await hostedHttp(request, runtime, async () => {});
    const said = `${JSON.stringify([...response.headers])} ${await response.clone().text()}`;
    for (const secret of SECRETS) {
      assert.ok(!said.includes(secret), `a secret is in: ${said}`);
    }
    return response;
  };

  const as = (person: Person = {}): Browser => {
    const cookie = encodeURIComponent(JSON.stringify({ ...alice, ...person }));
    const send = (address: string, init: RequestInit) =>
      http(new Request(new URL(address, ORIGIN), init));
    const post: Browser["post"] = (address, body, headers = {}) =>
      send(address, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const get: Browser["get"] = (address) =>
      send(address, {
        headers: {
          cookie,
          accept: "text/html",
          "sec-fetch-site": "cross-site",
        },
      });
    const stateIn = async (response: Response): Promise<State> => {
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text) as State;
    };
    return {
      get,
      post,
      begin: async () => stateIn(await post(RUNS, {})),
      state: async (runId) => stateIn(await get(`${RUNS}/${runId}`)),
      page: async (runId) => {
        const response = await get(`${RUNS}/${runId}/human`);
        assert.equal(response.status, 200);
        return response.text();
      },
      installAt: async (runId) => {
        const response = await get(`${RUNS}/${runId}/human`);
        assert.equal(response.status, 303);
        return response.headers.get("location") ?? "";
      },
    };
  };

  return {
    github,
    runtime,
    http,
    store,
    later: (ms) => {
      ahead += ms;
    },
    as,
    journal: async (runId, tenant = TENANT) => {
      const entries = await storeJournal(store, { tenant, runId }).read();
      for (const secret of SECRETS) {
        assert.ok(!JSON.stringify(entries).includes(secret));
      }
      return entries;
    },
    kept: (tenant = TENANT) =>
      store.transaction(async (tx) => {
        const kinds = ["kernel-journal", "kernel-vault", "outbox"] as const;
        const all = [];
        for (const kind of kinds) {
          for (const { id, revision } of await tx.list(tenant, kind, 1000)) {
            all.push({ kind, id, revision });
          }
        }
        return all;
      }),
    pass: (tenant = TENANT) => dispatchHostedContinuations(runtime, tenant),
    allow: (yes) => {
      allowed = yes;
    },
  };
}

/** The request a run is waiting on, which has to be for this step. */
export function asked(state: State, operator: string) {
  assert.equal(state.status, "awaiting", JSON.stringify(state));
  assert.ok(state.status === "awaiting");
  assert.equal(state.request.operator, operator);
  return state.request;
}

/** The host took the return and sent the person back to where they were. */
export function assertTaken(response: Response, runId: string): void {
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const to = new URL(response.headers.get("location") ?? "");
  assert.equal(to.origin + to.pathname, `${ORIGIN}/workspace`);
  assert.ok([...to.searchParams.values()].includes(runId));
  assert.ok(!to.searchParams.has("state"));
}

/** A run whose app was made, up to where the app has to be installed. */
export async function withApp(host: Host) {
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  assertTaken(await browser.get(back), runId);
  asked(await browser.state(runId), "installApp");
  return { browser, runId, back };
}
