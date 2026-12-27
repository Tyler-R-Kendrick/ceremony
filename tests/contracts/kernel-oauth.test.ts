/*
 * What each machine step of the authorization code flow makes of an answer from
 * a provider.
 *
 * The table below has, for every outcome a step declares, answers that must come
 * to it. No answer here was recorded from a provider: each is written from RFC
 * 6749 (5.1, 5.2 and 6), RFC 7591 (3.2) and RFC 9110 (10.2.3). The steps are the
 * production ones and the answers come over real HTTP from a server on this
 * machine; only the origin of a request is changed. Every credential is made up.
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import * as oauth from "oauth4webapi";
import { oauthAuthorizationCode } from "../../src/kernel/flows/catalog.js";
import {
  advance,
  checkValue,
  DEFECT_TAG,
  LEASE_MS,
  memoryJournal,
  memoryVault,
  type FactDecl,
  type JournalEntry,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import type {
  ResolvedClient,
  StoredClientRegistration,
} from "../../src/server/connectors/auth/client.js";
import type { ResolvedAuthorizationServer } from "../../src/server/connectors/auth/discovery.js";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import {
  OAUTH_CALL_MS,
  oauthOperators,
  type OAuthCalls,
  type OAuthOperators,
} from "../../src/server/kernel/oauth.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const ISSUER = "https://provider.example";
const RETURN = "https://ceremony.example/api/v1/kernel/oauth/return";
const RESOURCE = "https://api.provider.example/v1";
const SCOPES = ["items.read", "items.write"];
/** The host's clock. It stands still, so a life or a rest is an exact number. */
const NOW = Date.now();
/** A moment `ms` from now that a date in whole seconds can say. */
const inSeconds = (ms: number) => Math.ceil((NOW + ms) / 1000) * 1000;

const clientId = "client:of/the host";
const clientSecret = "canarySecret+0123/456789";
const code = "canaryCode0123456789";
const verifier = "canaryVerifier0123456789canaryVerifier0123456789";
const refreshToken = "canaryRefreshBefore0123456789";
const issued = {
  access: "canaryAccess0123456789",
  refresh: "canaryRefreshAfter0123456789",
  secret: "canaryIssuedSecret0123456789",
  management: "canaryRegistrationAccess0123456789",
};
/** Text that may be in a value a step hands on and nowhere else. */
const secrets = [
  clientSecret,
  code,
  verifier,
  refreshToken,
  ...Object.values(issued),
];

const server: ResolvedAuthorizationServer = {
  issuer: ISSUER,
  metadata: {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    registration_endpoint: `${ISSUER}/register`,
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
      "none",
    ],
  },
  source: "configured",
  discovery: { state: "disabled", issuer: ISSUER },
  refused: [],
  allowLoopbackHttp: false,
};
const { registration_endpoint: _, ...closedMetadata } = server.metadata;
/** The provider as one that registers nobody. */
const closed: ResolvedAuthorizationServer = {
  ...server,
  metadata: closedMetadata as oauth.AuthorizationServer,
};

const clientBy = (method: ResolvedClient["method"]): ResolvedClient => ({
  profile: "pre-registered",
  source: "configuration",
  client: { client_id: clientId, token_endpoint_auth_method: method },
  method,
  redirectUri: RETURN,
  authentication: () =>
    method === "none"
      ? oauth.None()
      : method === "client_secret_post"
        ? oauth.ClientSecretPost(clientSecret)
        : oauth.ClientSecretBasic(clientSecret),
});

type Step = keyof OAuthOperators;

const client = { clientId };
const inputs: Record<Step, Readonly<Record<string, unknown>>> = {
  registerClient: {},
  refresh: { refreshToken, client },
  exchangeCode: { authorizationCode: { code, verifier }, client },
};
const steps = Object.keys(inputs) as Step[];

interface Reply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Text is sent as it is, anything else as JSON. */
  readonly body?: unknown;
}

type Answer =
  | Reply
  /** The request arrives and nothing is ever sent back. */
  | "silent"
  /** The answer begins, and its body never ends or goes on. */
  | "stalled"
  /** The connection is reset once the request has arrived. */
  | "reset"
  /** The connection is reset in the middle of the body. */
  | "cut"
  /** Nobody listens, so the request never leaves. */
  | "refused";

interface Recorded {
  /** What the provider is saying. */
  readonly saying: string;
  readonly answer: Answer;
  /** How long the provider asked to be left alone, if it said. */
  readonly rest?: number;
  /** On an established outcome: every value the step hands on. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** What the host has in place of what it usually has. */
  readonly host?: Partial<OAuthCalls>;
  /** Where the host can tell without asking anybody. */
  readonly unasked?: true;
}
type Some = readonly [Recorded, ...Recorded[]];

/** RFC 6749, section 5.2. Its description is free text and may repeat anything. */
const refusal = (error: string, status = 400, headers = {}): Reply => ({
  status,
  headers,
  body: { error, error_description: `Refused: ${error}. ${secrets.join(" ")}` },
});

const rateLimited: Some = [
  {
    saying: "wait for some seconds",
    answer: { status: 429, headers: { "retry-after": "60" }, body: {} },
    rest: 60_000,
  },
  {
    saying: "wait until a date",
    answer: {
      status: 429,
      headers: { "retry-after": new Date(inSeconds(90_000)).toUTCString() },
      body: "Too many requests",
    },
    rest: inSeconds(90_000) - NOW,
  },
  {
    saying: "too many requests, and not for how long",
    answer: { status: 429, body: {} },
  },
  {
    saying: "a wait that is no time",
    answer: { status: 429, headers: { "retry-after": "soon" }, body: {} },
  },
];

/** Nothing happened: the request never left, or the provider took none. */
const unavailable: Some = [
  { saying: "nothing: the connection was refused", answer: "refused" },
  {
    saying: "it takes no requests now",
    answer: { status: 503, body: "<html>Back soon</html>" },
  },
  {
    saying: "it takes no requests for two minutes",
    answer: { status: 503, headers: { "retry-after": "120" }, body: "" },
    rest: 120_000,
  },
];

/** The request was sent, and nobody can say what came of it. */
const timedOut: Some = [
  { saying: "nothing, ever", answer: "silent" },
  { saying: "the beginning of an answer", answer: "stalled" },
  ...[500, 502, 504].map((status) => ({
    saying: `${status}, which does not say how far the request came`,
    answer: { status, body: { error: "server_error" } },
  })),
];

const clientRejected: Some = [
  {
    saying: "it does not know the client, and how to authenticate",
    // With an Authorization header in the request it has to be this one.
    answer: refusal("invalid_client", 401, {
      "www-authenticate": 'Basic realm="provider"',
    }),
  },
  {
    saying: "it does not know the client",
    answer: refusal("invalid_client"),
  },
  {
    saying: "nothing, as the host is no client by now",
    answer: { status: 418 },
    host: { clients: { held: async () => undefined } },
    unasked: true,
  },
  {
    saying: "nothing, as the host is another client by now",
    answer: { status: 418 },
    host: {
      clients: {
        held: async () => ({
          ...clientBy("none"),
          client: { client_id: "another-client" },
        }),
      },
    },
    unasked: true,
  },
];

const requestRejected: Some = [
  "invalid_request",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  // RFC 8707, section 2.
  "invalid_target",
].map((error) => ({
  saying: `the request is wrong: ${error}`,
  answer: refusal(error),
})) as unknown as Some;

const pair = {
  access_token: issued.access,
  token_type: "Bearer",
  expires_in: 3600,
  refresh_token: issued.refresh,
};
const accessToken = {
  token: issued.access,
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
};

const registration = {
  client_id: "issued-client",
  client_id_issued_at: Math.floor(NOW / 1000),
  client_secret: issued.secret,
  client_secret_expires_at: 0,
  registration_access_token: issued.management,
  registration_client_uri: `${ISSUER}/register/issued-client`,
  redirect_uris: [RETURN],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "client_secret_basic",
};

/** Every outcome of every step. A step's own type names the outcomes. */
const recordings: {
  readonly [S in Step]: Readonly<
    Record<Awaited<ReturnType<OAuthOperators[S]>>["outcome"], Some>
  >;
} = {
  registerClient: {
    registered: [
      {
        saying: "a client and its secret",
        answer: { status: 201, body: registration },
        values: { client: { clientId: "issued-client" } },
      },
      {
        saying: "a client that has no secret",
        answer: {
          status: 201,
          body: {
            client_id: "issued-client",
            redirect_uris: [RETURN],
            token_endpoint_auth_method: "none",
          },
        },
        values: { client: { clientId: "issued-client" } },
      },
    ],
    unsupported: [
      {
        saying: "nothing, as it registers nobody",
        answer: { status: 418 },
        host: { server: closed },
        unasked: true,
      },
      {
        saying: "nothing, as the host may not register itself",
        answer: { status: 418 },
        host: { clients: { held: async () => undefined } },
        unasked: true,
      },
      {
        saying: "nothing, as the host was given its client and has no other",
        answer: { status: 418 },
        host: {
          clients: { held: async () => clientBy("client_secret_basic") },
        },
        unasked: true,
      },
    ],
    registrationRejected: [
      ...[
        "invalid_redirect_uri",
        "invalid_client_metadata",
        "invalid_software_statement",
        "unapproved_software_statement",
      ].map((error) => ({
        saying: `the client is refused: ${error}`,
        answer: refusal(error),
      })),
      {
        saying: "a client that has to come back to another address",
        answer: {
          status: 201,
          body: {
            ...registration,
            redirect_uris: ["https://elsewhere.example/return"],
          },
        },
      },
    ] as unknown as Some,
    rateLimited,
    unavailable,
    timedOut,
  },

  exchangeCode: {
    exchanged: [
      {
        saying: "a token pair for what was asked for",
        answer: { status: 200, body: pair },
        values: { accessToken, refreshToken: issued.refresh },
      },
      {
        saying: "a token pair, for some of what was asked for",
        answer: {
          status: 200,
          body: { ...pair, token_type: "bearer", scope: "items.read" },
        },
        values: {
          accessToken: { ...accessToken, scope: "items.read" },
          refreshToken: issued.refresh,
        },
      },
    ],
    codeRejected: [
      {
        saying: "the code is wrong, old, used or not this client's",
        answer: refusal("invalid_grant"),
      },
    ],
    clientRejected,
    requestRejected,
    rateLimited,
    unavailable,
    timedOut,
  },

  refresh: {
    refreshed: [
      {
        saying: "a new token pair",
        answer: { status: 200, body: { ...pair, scope: SCOPES.join(" ") } },
        values: {
          accessToken: { ...accessToken, scope: SCOPES.join(" ") },
          refreshToken: issued.refresh,
        },
      },
      {
        // RFC 6749, section 6: the one there is goes on being good.
        saying: "a new access token and no new refresh token",
        answer: {
          status: 200,
          body: {
            access_token: issued.access,
            token_type: "Bearer",
            expires_in: 3600,
          },
        },
        values: { accessToken, refreshToken },
      },
    ],
    refreshRejected: [
      {
        saying: "the refresh token is wrong, old, revoked or replaced",
        answer: refusal("invalid_grant"),
      },
    ],
    clientRejected,
    requestRejected,
    rateLimited,
    unavailable,
    timedOut,
  },
};

/** What no declared outcome says. The step fails, and the run keeps nothing. */
const undeclared: readonly Recorded[] = [
  { saying: "nothing: the connection was reset", answer: "reset" },
  { saying: "half an answer, before a reset", answer: "cut" },
  {
    saying: "text that is no JSON",
    answer: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: "<html>Hello</html>",
    },
  },
  {
    saying: "an object without what was asked for, which says the secrets back",
    answer: { status: 200, body: { said: secrets.join(" ") } },
  },
  {
    saying: "an error nobody has heard of, which says the secrets back",
    answer: refusal("something_new"),
  },
  {
    saying: "that the call has moved",
    answer: { status: 307, headers: { location: "/elsewhere" } },
  },
];

interface Asked {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

const servers = new Set<ReturnType<typeof createServer>>();
after(() => {
  for (const one of servers) {
    one.closeAllConnections();
    one.close();
  }
});

function reply(response: ServerResponse, answer: Answer): void {
  if (answer === "silent" || answer === "refused") return;
  if (answer === "reset") {
    response.socket?.resetAndDestroy();
    return;
  }
  if (answer === "stalled" || answer === "cut") {
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": "1000",
    });
    response.write('{"access_token":');
    if (answer === "cut") {
      setTimeout(() => response.socket?.resetAndDestroy(), 20);
    }
    return;
  }
  const text = typeof answer.body === "string";
  response.writeHead(answer.status, {
    "content-type": text ? "text/html" : "application/json; charset=utf-8",
    ...answer.headers,
  });
  response.end(text ? (answer.body as string) : JSON.stringify(answer.body));
}

/**
 * A server that gives these answers in turn, and a fetch that sends to it what
 * is meant for the provider. `asked` has what the step tried to send, `arrived`
 * how much of it came in, and `left` settles when the first asker has hung up.
 */
async function provider(...answers: Answer[]) {
  const asked: Asked[] = [];
  // Node links a caller's signal to a Request weakly, so a Request nobody keeps
  // can lose its abort.
  const kept: Request[] = [];
  let arrived = 0;
  let hungUp = () => {};
  const left = new Promise<void>((resolve) => (hungUp = resolve));
  const http = createServer((request, response) => {
    const answer = answers[arrived] ?? { status: 418, body: {} };
    arrived += 1;
    response.on("close", hungUp);
    request.resume().on("end", () => reply(response, answer));
  });
  servers.add(http);
  await new Promise<void>((resolve) =>
    http.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = http.address() as AddressInfo;
  if (answers[0] === "refused") {
    servers.delete(http);
    await new Promise<unknown>((resolve) => http.close(resolve));
  }
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    kept.push(request);
    const { pathname, search } = new URL(request.url);
    const body = await request.clone().text();
    asked.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body,
    });
    return fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
      method: request.method,
      headers: request.headers,
      redirect: request.redirect,
      signal: request.signal,
      ...(body === "" ? {} : { body }),
    });
  };
  return { asked, arrived: () => arrived, left, fetch: send };
}

type Ended =
  | {
      readonly outcome: string;
      readonly values?: Readonly<Record<string, unknown>>;
      readonly retryAfter?: number;
    }
  | { readonly outcome: typeof DEFECT_TAG; readonly error: unknown };

/** The host of a step: it registers itself, or it is a client already. */
function hostFor(step: Step, kept: StoredClientRegistration[] = []) {
  return {
    server,
    redirectUri: RETURN,
    scopes: SCOPES,
    resource: RESOURCE,
    now: () => NOW,
    clients:
      step === "registerClient"
        ? {
            held: async () => undefined,
            keep: async (one: StoredClientRegistration) => {
              kept.push(one);
            },
          }
        : { held: async () => clientBy("client_secret_basic") },
  } satisfies OAuthCalls;
}

/** One call of a step, as the runner makes it. */
async function call(operators: OAuthOperators, step: Step): Promise<Ended> {
  const act = operators[step] as unknown as (
    context: unknown,
  ) => Promise<Ended>;
  try {
    return await act({
      values: inputs[step],
      attempt: 1,
      idempotencyKey: `run-1:${step}:0`,
    });
  } catch (error) {
    return { outcome: DEFECT_TAG, error };
  }
}

/** Answers that never end are given little time. Any other has the default. */
const limitFor = (answer: Answer) =>
  answer === "silent" || answer === "stalled" ? { limitMs: 300 } : {};

async function play(step: Step, { answer, host }: Omit<Recorded, "saying">) {
  const kept: StoredClientRegistration[] = [];
  const there = await provider(answer);
  const ended = await call(
    oauthOperators({
      ...hostFor(step, kept),
      ...host,
      ...limitFor(answer),
      fetch: there.fetch,
    }),
    step,
  );
  return { ended, kept, ...there };
}

/** Plain data, as it is kept: a field without a value is none. */
const plain = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const declared: Readonly<Record<string, OperatorDecl>> = Object.fromEntries(
  Object.entries(
    oauthAuthorizationCode.operators as Readonly<Record<string, OperatorDecl>>,
  ).filter(([, { actor }]) => actor === "machine"),
);

test("every outcome of every machine step has an answer, and every answer an outcome", () => {
  const has = Object.entries(recordings).flatMap(([step, outcomes]) =>
    Object.entries(outcomes).flatMap(([tag, answers]) =>
      answers.length > 0 ? [`${step}.${tag}`] : [],
    ),
  );
  const needs = Object.entries(declared).flatMap(([step, { outcomes }]) =>
    Object.keys(outcomes).map((tag) => `${step}.${tag}`),
  );
  assert.deepEqual(has.sort(), needs.sort());
  assert.deepEqual(
    Object.keys(oauthOperators(hostFor("refresh"))).sort(),
    Object.keys(declared).sort(),
  );
});

const everyRecording = steps.flatMap((step) =>
  Object.entries<readonly Recorded[]>(recordings[step]).flatMap(
    ([outcome, answers]) =>
      answers.map((recorded) => ({ step, outcome, recorded })),
  ),
);

for (const { step, outcome, recorded } of everyRecording) {
  test(`${step} is ${outcome} when the provider says: ${recorded.saying}`, async () => {
    const { ended, asked } = await play(step, recorded);
    assert.equal(ended.outcome, outcome, inspect(ended));
    // A second request could be lost after the first took effect.
    assert.equal(asked.length, recorded.unasked ? 0 : 1, "requests of a step");
    assert.ok(!("error" in ended));
    assert.deepEqual(plain(ended.values), recorded.values);
    if (recorded.rest === undefined) {
      assert.ok(!((ended.retryAfter ?? 0) > 0), "it named no rest");
    } else {
      assert.equal(ended.retryAfter, recorded.rest);
    }
  });
}

for (const step of steps) {
  for (const recorded of undeclared) {
    test(`${step} is a defect when the provider says: ${recorded.saying}`, async () => {
      const { ended, asked, arrived, kept } = await play(step, recorded);
      assert.equal(asked.length, 1, "a step is one request");
      assert.equal(arrived(), 1, "no redirect is followed");
      assert.equal(ended.outcome, DEFECT_TAG);
      assert.deepEqual(kept, []);
    });
  }
}

test("tokens the flow cannot go on with are not taken for a pair", async () => {
  const { expires_in: _e, ...endless } = pair;
  const { refresh_token: _r, ...once } = pair;
  const wrong: readonly (readonly [Step, string, unknown])[] = [
    ["exchangeCode", "no way to refresh it", once],
    ["exchangeCode", "no word on when it ends", endless],
    ["refresh", "no word on when it ends", endless],
    // RFC 6749, section 7.1: a type the client does not know is not used.
    ["exchangeCode", "another type", { ...pair, token_type: "mac" }],
    ["refresh", "another type", { ...pair, token_type: "mac" }],
  ];
  for (const [step, what, body] of wrong) {
    const { ended, asked } = await play(step, {
      answer: { status: 200, body },
    });
    assert.equal(asked.length, 1);
    assert.equal(ended.outcome, DEFECT_TAG, `${step}: ${what}`);
  }
});

test("every value a step hands on is one its fact takes, and nothing of it is dropped", async () => {
  const facts: Readonly<Record<string, FactDecl>> =
    oauthAuthorizationCode.facts;
  let seen = 0;
  for (const { step, recorded } of everyRecording) {
    if (recorded.values === undefined) continue;
    const { ended } = await play(step, recorded);
    assert.ok("values" in ended, `${step} made something`);
    for (const [name, value] of Object.entries(ended.values ?? {})) {
      assert.deepEqual(await checkValue(facts[name]?.value, value), {
        ok: true,
        value,
      });
      seen += 1;
    }
  }
  assert.equal(seen, 10);
});

test("a client is kept with its secret by the host, and handed on without it", async () => {
  const [first, second] = recordings.registerClient.registered as Some;
  const confidential = await play("registerClient", first);
  const [kept, ...more] = confidential.kept;
  assert.deepEqual(more, []);
  assert.ok(kept, "the host keeps the client");
  assert.equal(kept.issuer, ISSUER);
  assert.equal(kept.clientId, "issued-client");
  assert.equal(kept.clientSecret, issued.secret);
  assert.equal(kept.tokenEndpointAuthMethod, "client_secret_basic");
  assert.deepEqual(kept.redirectUris, [RETURN]);
  assert.ok(!inspect(confidential.ended).includes(issued.secret));

  const open = (await play("registerClient", second as Recorded)).kept[0];
  assert.equal(open?.tokenEndpointAuthMethod, "none");
  assert.equal(open?.clientSecret, undefined);

  for (const { answer } of recordings.registerClient.registrationRejected) {
    const refused = await play("registerClient", { answer });
    assert.deepEqual(refused.kept, []);
  }
});

const form = (body: string) => {
  const parameters = new URLSearchParams(body);
  const names = [...parameters.keys()];
  assert.equal(new Set(names).size, names.length, "no parameter comes twice");
  return Object.fromEntries(parameters);
};

test("a registration asks for this flow at this address and no more", async () => {
  const { asked } = await play("registerClient", { answer: { status: 503 } });
  assert.equal(asked.length, 1, "a step is one request");
  const [{ method, url, headers, body }] = asked as [Asked];
  assert.equal(`${method} ${url}`, `POST ${ISSUER}/register`);
  assert.match(headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(headers.get("authorization"), null);
  const sent = JSON.parse(body) as Record<string, unknown>;
  assert.deepEqual(sent["redirect_uris"], [RETURN]);
  assert.deepEqual(sent["grant_types"], [
    "authorization_code",
    "refresh_token",
  ]);
  assert.deepEqual(sent["response_types"], ["code"]);
  assert.ok(
    ["client_secret_basic", "client_secret_post", "none"].includes(
      String(sent["token_endpoint_auth_method"]),
    ),
  );
});

test("a trade sends the code with its verifier and return address, and a refresh its token", async () => {
  const unescape = (text: string) =>
    decodeURIComponent(text.replaceAll("+", "%20"));
  const grants: Record<string, Record<string, string>> = {
    exchangeCode: {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: RETURN,
      resource: RESOURCE,
    },
    refresh: {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource: RESOURCE,
    },
  };
  for (const step of ["exchangeCode", "refresh"] as const) {
    for (const how of [
      "client_secret_basic",
      "client_secret_post",
      "none",
    ] as const) {
      const { asked } = await play(step, {
        answer: { status: 503 },
        host: { clients: { held: async () => clientBy(how) } },
      });
      const what = `${step} by ${how}`;
      assert.equal(asked.length, 1, what);
      const [{ method, url, headers, body }] = asked as [Asked];
      // A code or a secret in the query of a URL is kept in logs on the way.
      assert.equal(`${method} ${url}`, `POST ${ISSUER}/token`, what);
      assert.match(headers.get("accept") ?? "", /json/);
      const { scope, ...sent } = form(body);
      // Left out it is what was approved (RFC 6749, section 6).
      if (scope !== undefined) {
        assert.equal(step, "refresh", "a trade names no scope");
        assert.deepEqual(scope.split(" ").sort(), SCOPES);
      }
      const authorization = headers.get("authorization");
      if (how === "client_secret_basic") {
        const [id, secret, ...rest] = Buffer.from(
          (authorization ?? "").replace(/^Basic /, ""),
          "base64",
        )
          .toString()
          .split(":");
        assert.deepEqual(rest, []);
        // Both are encoded as in a form (RFC 6749, section 2.3.1).
        assert.deepEqual(
          [unescape(id ?? ""), unescape(secret ?? "")],
          [clientId, clientSecret],
        );
        assert.deepEqual(sent, grants[step], what);
      } else {
        assert.equal(authorization, null, what);
        assert.deepEqual(
          sent,
          {
            ...grants[step],
            client_id: clientId,
            ...(how === "none" ? {} : { client_secret: clientSecret }),
          },
          what,
        );
      }
    }
  }
});

test("nothing a step says of a failure, or writes to the console, has a secret in it", async (t: TestContext) => {
  const written: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...said: unknown[]) => {
      written.push(...said);
    });
  }
  const wrong: Recorded = {
    saying: "tokens of another type",
    answer: { status: 200, body: { ...pair, token_type: "mac" } },
  };
  const played = [
    ...everyRecording,
    ...steps.flatMap((step) =>
      [...undeclared, wrong].map((recorded) => ({ step, recorded })),
    ),
  ];
  for (const { step, recorded } of played) {
    const { ended, asked } = await play(step, recorded);
    assert.equal(asked.length, recorded.unasked ? 0 : 1, "requests of a step");
    const { values: _values, ...rest } = ended as { values?: unknown };
    const seen = { depth: Infinity, showHidden: true, maxStringLength: null };
    const said = [
      inspect(rest, seen),
      ...written.map((each) => inspect(each, seen)),
    ].join("\n");
    const basic = asked[0]?.headers.get("authorization")?.slice(6);
    for (const secret of [...secrets, ...(basic ? [basic] : [])]) {
      assert.ok(
        !said.includes(secret),
        `${step}, when the provider says ${recorded.saying}, says ${secret.slice(0, 12)}...`,
      );
    }
  }
});

test("an answer that never ends is read only as far as an answer may go", async () => {
  for (const step of steps) {
    const seen = { pulled: 0 };
    const { outcome } = await call(
      oauthOperators({ ...hostFor(step), fetch: endlessFetch(seen, []) }),
      step,
    );
    assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, step);
    // The request was sent, so nothing may say that nothing happened.
    assert.ok(
      [DEFECT_TAG, "timedOut"].includes(outcome),
      `${step}: ${outcome}`,
    );
  }
});

test("a step that is not answered hangs up and ends by itself, well before its lease does", async () => {
  assert.ok(OAUTH_CALL_MS <= LEASE_MS / 3);
  await Promise.all(
    steps.map(async (step) => {
      const there = await provider("silent");
      const began = performance.now();
      const { outcome } = await Promise.race([
        // No limit is given, so this is the one every host gets.
        call(oauthOperators({ ...hostFor(step), fetch: there.fetch }), step),
        new Promise<{ outcome: string }>((resolve) =>
          setTimeout(resolve, LEASE_MS / 2, { outcome: "still out" }).unref(),
        ),
      ]);
      assert.equal(outcome, "timedOut", step);
      assert.ok(performance.now() - began < LEASE_MS / 2);
      await there.left;
    }),
  );
});

test("a run leaves the provider alone for as long as it asked, then has its token, and journals no secret", async () => {
  const there = await provider(
    recordings.refresh.rateLimited[0].answer,
    recordings.refresh.refreshed[0].answer,
  );
  let clock = NOW;
  const entries: JournalEntry[] = [];
  const vault = memoryVault(new Map(Object.entries(inputs.refresh)));
  const step = () =>
    advance(oauthAuthorizationCode, {
      runId: "run-1",
      journal: memoryJournal(entries),
      vault,
      now: () => clock,
      adapters: {
        probes: {
          client: async () => ({ held: true, value: client }),
          accessToken: async ({ read }) => {
            const value = (await read("accessToken")) as
              typeof accessToken | undefined;
            return value === undefined
              ? { held: false }
              : { held: true, value };
          },
        },
        operators: oauthOperators({
          ...hostFor("refresh"),
          fetch: there.fetch,
          now: () => clock,
        }),
      },
    });
  const wakeAt = NOW + 60_000;
  assert.deepEqual(await step(), { status: "waiting", wakeAt });
  clock = wakeAt - 1;
  assert.deepEqual(await step(), { status: "waiting", wakeAt });
  assert.equal(there.asked.length, 1);
  clock = wakeAt;
  assert.equal((await step()).status, "success");
  assert.equal(await vault.get("refreshToken"), issued.refresh);
  assert.deepEqual(
    entries.flatMap((entry) =>
      entry.kind === "end" && entry.result.kind === "act"
        ? [entry.result.outcome]
        : [],
    ),
    ["rateLimited", "refreshed"],
  );
  const journal = JSON.stringify(entries);
  for (const secret of secrets) assert.ok(!journal.includes(secret));
});
