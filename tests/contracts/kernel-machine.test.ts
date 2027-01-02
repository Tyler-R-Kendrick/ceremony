/*
 * What the step of the client credentials flow, and the step of a token exchange,
 * make of an answer from a provider. No person takes part in either.
 *
 * Both steps may be repeated, so where nobody can say what came of a request the
 * provider is unavailable, and it is asked again.
 *
 * No answer here was recorded from a provider: each is written from RFC 6749 (4.4,
 * 5.1 and 5.2), RFC 8693 (2.1 and 2.2), RFC 8707 (2) and RFC 9110 (10.2.3). The
 * steps are the production ones and the answers come over real HTTP from a server
 * on this machine; only the origin of a request is changed. Every credential is
 * made up.
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import * as oauth from "oauth4webapi";
import {
  oauthClientCredentials,
  oauthTokenExchange,
} from "../../src/kernel/flows/catalog.js";
import {
  checkValue,
  DEFECT_TAG,
  LEASE_MS,
  type FactDecl,
} from "../../src/kernel/index.js";
import type { ResolvedClient } from "../../src/server/connectors/auth/client.js";
import type { ResolvedAuthorizationServer } from "../../src/server/connectors/auth/discovery.js";
import {
  issuerPolicy,
  tokenTypeIdentifiers,
  type IssuerPolicyInput,
} from "../../src/server/connectors/auth/policy.js";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import { clientCredentialsOperators } from "../../src/server/kernel/client-credentials.js";
import {
  exchangeOperators,
  type ExchangeCalls,
} from "../../src/server/kernel/token-exchange.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const ISSUER = "https://provider.example";
const RETURN = "https://ceremony.example/api/v1/kernel/";
const RESOURCE = "https://api.provider.example/v1";
const AUDIENCE = "billing";
const SCOPES = ["items.read", "items.write"];
/** The host's clock. It stands still, so a life or a rest is an exact number. */
const NOW = Date.now();

const clientId = "client:of/the host";
const clientSecret = "canarySecret+0123/456789";
const subjectToken = "canarySubject0123456789";
const issued = {
  access: "canaryAccess0123456789",
  refresh: "canaryRefresh0123456789",
};
/** Text that may be in a value a step hands on and nowhere else. */
const secrets = [clientSecret, subjectToken, ...Object.values(issued)];

const server: ResolvedAuthorizationServer = {
  issuer: ISSUER,
  metadata: {
    issuer: ISSUER,
    token_endpoint: `${ISSUER}/token`,
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
    ],
  },
  source: "configured",
  discovery: { state: "disabled", issuer: ISSUER },
  refused: [],
  allowLoopbackHttp: false,
};

const clientBy = (
  method: ResolvedClient["method"],
  id = clientId,
): ResolvedClient => ({
  profile: "pre-registered",
  source: "configuration",
  client: { client_id: id, token_endpoint_auth_method: method },
  method,
  redirectUri: RETURN,
  authentication: () =>
    method === "none"
      ? oauth.None()
      : method === "client_secret_post"
        ? oauth.ClientSecretPost(clientSecret)
        : oauth.ClientSecretBasic(clientSecret),
});

/** What the host allows at this issuer. */
const allows = (
  more: IssuerPolicyInput["tokenExchange"] = {},
): ExchangeCalls["policy"] =>
  issuerPolicy({
    issuer: ISSUER,
    tokenExchange: {
      enabled: true,
      audiences: [AUDIENCE],
      resources: [RESOURCE],
      ...more,
    },
  }).tokenExchange;

const steps = ["requestToken", "exchange"] as const;
type Step = (typeof steps)[number];
const inputs: Record<Step, Readonly<Record<string, unknown>>> = {
  requestToken: { clientSecret: { clientId, clientSecret } },
  exchange: { subjectToken },
};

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

interface Said {
  /** What the provider is saying. */
  readonly saying: string;
  readonly answer: Answer;
  /** How long the provider asked to be left alone, if it said. */
  readonly rest?: number;
  /** On an established outcome: every value the step hands on. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** What the host has in place of what it usually has. */
  readonly host?: Partial<ExchangeCalls>;
  /** Where the host can tell without asking anybody. */
  readonly unasked?: true;
}
type Some = readonly [Said, ...Said[]];

/** RFC 6749, section 5.2. Its description is free text and may repeat anything. */
const refusal = (error: string, status = 400): Reply => ({
  status,
  body: {
    error,
    error_description: `Refused: ${error}. ${secrets.join(" ")}`,
  },
});
const refusals = (...errors: readonly string[]): Some =>
  errors.map((error) => ({
    saying: `the request is refused: ${error}`,
    answer: refusal(error),
  })) as unknown as Some;

const rateLimited: Some = [
  {
    saying: "wait for some seconds",
    answer: { status: 429, headers: { "retry-after": "60" }, body: {} },
    rest: 60_000,
  },
  {
    saying: "too many requests, and not for how long",
    answer: { status: 429, body: "Too many requests" },
  },
];
/** Nothing happened, or nobody can say what did, and asking again is harmless. */
const unavailable: Some = [
  {
    saying: "it takes no requests for two minutes",
    answer: { status: 503, headers: { "retry-after": "120" }, body: "" },
    rest: 120_000,
  },
  { saying: "nothing: the connection was refused", answer: "refused" },
  { saying: "nothing, ever", answer: "silent" },
  { saying: "the beginning of an answer", answer: "stalled" },
  { saying: "nothing: the connection was reset", answer: "reset" },
  { saying: "half an answer, and then a reset", answer: "cut" },
  {
    saying: "500, which does not say how far the request came",
    answer: { status: 500, body: { error: "server_error" } },
  },
];

const clientRejected: Some = [
  {
    saying: "it does not know the client",
    answer: refusal("invalid_client", 401),
  },
  {
    saying: "nothing, as the host is no client by now",
    answer: { status: 418 },
    host: { clients: { held: async () => undefined } },
    unasked: true,
  },
];

/** RFC 6749, section 5.1. */
const tokens = {
  access_token: issued.access,
  token_type: "Bearer",
  expires_in: 3600,
};
const accessToken = {
  token: issued.access,
  expiresAt: new Date(NOW + 3_600_000).toISOString(),
};
/** RFC 8693, section 2.2.1. */
const exchanged = {
  ...tokens,
  issued_token_type: tokenTypeIdentifiers.accessToken,
};
const good: Record<Step, object> = {
  requestToken: tokens,
  exchange: exchanged,
};
/** The ways a step gets a token. */
const given = (step: Step): Some => [
  {
    saying: "a token for what was asked for",
    answer: { status: 200, body: good[step] },
    values: { accessToken },
  },
  {
    saying: "a token, and the scopes it has",
    answer: { status: 200, body: { ...good[step], scope: "items.read" } },
    values: { accessToken: { ...accessToken, scope: "items.read" } },
  },
  {
    // RFC 6749, section 4.4.3, and RFC 8693, section 2.2.1: neither flow has a
    // use for it, so nobody is to keep it.
    saying: "a token, and a refresh token beside it",
    answer: {
      status: 200,
      body: { ...good[step], refresh_token: issued.refresh },
    },
    values: { accessToken },
  },
];

/** Every outcome of both steps. */
const answers: Record<Step, Readonly<Record<string, Some>>> = {
  requestToken: {
    issued: given("requestToken"),
    clientRejected: [
      ...clientRejected,
      {
        saying: "nothing, as the host is another client by now",
        answer: { status: 418 },
        host: {
          clients: {
            held: async () => clientBy("client_secret_basic", "another"),
          },
        },
        unasked: true,
      },
      {
        // RFC 6749, section 4.4: only a confidential client may ask.
        saying: "nothing, as the host has no secret there",
        answer: { status: 418 },
        host: { clients: { held: async () => clientBy("none") } },
        unasked: true,
      },
    ],
    requestRejected: refusals(
      "invalid_request",
      "unauthorized_client",
      "unsupported_grant_type",
      "invalid_scope",
      // RFC 8707, section 2.
      "invalid_target",
    ),
    rateLimited,
    unavailable,
  },
  exchange: {
    exchanged: given("exchange"),
    // RFC 8693, section 2.2.2, has the first for a token that is not acceptable.
    // RFC 6749, section 5.2, has the second for a grant that has ended.
    subjectRejected: refusals("invalid_request", "invalid_grant"),
    clientRejected,
    notAllowed: [
      ...refusals("invalid_target"),
      ...(
        [
          ["exchanges are off", { policy: allows({ enabled: false }) }],
          ["it is for nobody", { audience: undefined, resource: undefined }],
          ["the audience is not one of them", { audience: "another" }],
          [
            "the address is not one of them",
            { resource: "https://elsewhere.example/v1" },
          ],
          [
            "the token is of another type",
            { subjectTokenType: tokenTypeIdentifiers.refreshToken },
          ],
          [
            "an access token may not be asked for",
            {
              policy: allows({
                requestedTokenTypes: [tokenTypeIdentifiers.jwt],
              }),
            },
          ],
        ] as const
      ).map(([why, host]): Said => ({
        saying: `nothing, as the host does not allow it: ${why}`,
        answer: { status: 418 },
        host,
        unasked: true,
      })),
    ],
    requestRejected: refusals(
      "unauthorized_client",
      "unsupported_grant_type",
      "invalid_scope",
    ),
    rateLimited,
    unavailable: [
      ...unavailable,
      {
        saying: "a token, and nobody can say now whom it is for",
        answer: { status: 200, body: exchanged },
        host: {
          verify: async () => {
            throw new Error(`no keys for ${issued.access}`);
          },
        },
      },
    ],
  },
};

const moved: Said = {
  saying: "that the call has moved",
  answer: { status: 307, headers: { location: "/elsewhere" } },
};
/** What no declared outcome says, and no token to go on with. */
const undeclared: Record<Step, readonly Said[]> = {
  requestToken: [],
  exchange: [],
};
for (const step of steps) {
  const { access_token: _a, ...nothing } = tokens;
  const { expires_in: _e, ...endless } = good[step] as typeof tokens;
  undeclared[step] = [
    {
      saying: "text that is no JSON",
      answer: {
        status: 200,
        headers: { "content-type": "application/json" },
        body: "<html>Hello</html>",
      },
    },
    {
      saying: "an object without a token, which says the secrets back",
      answer: { status: 200, body: { ...nothing, said: secrets.join(" ") } },
    },
    {
      saying: "an error nobody has heard of, which says the secrets back",
      answer: refusal("something_new"),
    },
    {
      saying: "a token, with a status that says it is none",
      answer: { status: 400, body: good[step] },
    },
    {
      saying: "a token, and not when it ends",
      answer: { status: 200, body: endless },
    },
    {
      // RFC 6749, section 7.1: a type the client does not know is not used.
      saying: "a token of a type nobody knows",
      answer: { status: 200, body: { ...good[step], token_type: "mac" } },
    },
    moved,
    ...(step === "exchange"
      ? [
          {
            // RFC 8693, section 2.2.1: it is required.
            saying: "a token, and not of which type it is",
            answer: { status: 200, body: tokens },
          },
          {
            saying: "a token of another type than was asked for",
            answer: {
              status: 200,
              body: {
                ...exchanged,
                issued_token_type: tokenTypeIdentifiers.idToken,
              },
            },
          },
          {
            saying: "a token that is no access token",
            answer: { status: 200, body: { ...exchanged, token_type: "N_A" } },
          },
          {
            saying: "a token for somebody else",
            answer: { status: 200, body: exchanged },
            host: { verify: async () => false },
          },
        ]
      : []),
  ];
}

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
 * A server that gives this answer, and a fetch that sends to it what is meant for
 * the provider. `asked` has what the step tried to send, `arrived` how much of it
 * came in, and `left` settles when the first asker has hung up.
 */
async function provider(answer: Answer) {
  const asked: Asked[] = [];
  // Node links a caller's signal to a Request weakly, so a Request nobody keeps
  // can lose its abort.
  const kept: Request[] = [];
  let arrived = 0;
  let hungUp = () => {};
  const left = new Promise<void>((resolve) => (hungUp = resolve));
  const http = createServer((request, response) => {
    arrived += 1;
    response.on("close", hungUp);
    request.resume().on("end", () => reply(response, answer));
  });
  servers.add(http);
  await new Promise<void>((resolve) =>
    http.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = http.address() as AddressInfo;
  if (answer === "refused") {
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

/** What a step is made with. The first step has no use for the last four. */
const usual: ExchangeCalls = {
  server,
  redirectUri: RETURN,
  scopes: SCOPES,
  resource: RESOURCE,
  now: () => NOW,
  clients: { held: async () => clientBy("client_secret_basic") },
  policy: allows(),
  audience: AUDIENCE,
  subjectTokenType: tokenTypeIdentifiers.accessToken,
  verify: async () => true,
};

/** One call of a step, as the runner makes it. */
async function call(calls: ExchangeCalls, step: Step): Promise<Ended> {
  try {
    const operators = {
      ...clientCredentialsOperators(calls),
      ...exchangeOperators(calls),
    };
    const act = operators[step] as unknown as (
      context: unknown,
    ) => Promise<Ended>;
    return await act({
      values: inputs[step],
      attempt: 1,
      idempotencyKey: `run-1:${step}:0`,
    });
  } catch (error) {
    return { outcome: DEFECT_TAG, error };
  }
}

async function play(step: Step, { answer, host }: Omit<Said, "saying">) {
  const there = await provider(answer);
  const ended = await call(
    {
      ...usual,
      ...host,
      // Answers that never end are given little time. Any other has the default.
      ...(answer === "silent" || answer === "stalled" ? { limitMs: 300 } : {}),
      fetch: there.fetch,
    },
    step,
  );
  return { ended, ...there };
}

/** Plain data, as it is kept: a field without a value is none. */
const plain = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const declared = {
  requestToken: oauthClientCredentials.operators.requestToken,
  exchange: oauthTokenExchange.operators.exchange,
};

test("every outcome of both steps has an answer, and every answer an outcome", () => {
  for (const step of steps) {
    assert.deepEqual(
      Object.keys(answers[step]).sort(),
      Object.keys(declared[step].outcomes).sort(),
      step,
    );
  }
  assert.deepEqual(Object.keys(clientCredentialsOperators(usual)), [
    "requestToken",
  ]);
  assert.deepEqual(Object.keys(exchangeOperators(usual)), ["exchange"]);
});

const everyAnswer = steps.flatMap((step) =>
  Object.entries(answers[step]).flatMap(([outcome, some]) =>
    some.map((said) => ({ step, outcome, said })),
  ),
);

for (const { step, outcome, said } of everyAnswer) {
  test(`${step} is ${outcome} when the provider says: ${said.saying}`, async () => {
    const { ended, asked } = await play(step, said);
    assert.equal(ended.outcome, outcome, inspect(ended));
    assert.equal(asked.length, said.unasked ? 0 : 1, "requests of a step");
    assert.ok(!("error" in ended));
    assert.deepEqual(plain(ended.values), said.values);
    if (said.rest === undefined) {
      assert.ok(!((ended.retryAfter ?? 0) > 0), "it named no rest");
    } else {
      assert.equal(ended.retryAfter, said.rest);
    }
  });
}

for (const step of steps) {
  for (const said of undeclared[step]) {
    test(`${step} makes nothing when the provider says: ${said.saying}`, async () => {
      const { ended, asked, arrived } = await play(step, said);
      assert.equal(asked.length, 1, "a step is one request");
      assert.equal(arrived(), 1, "no redirect is followed");
      // One that has moved may also count as one that did not answer.
      if (said !== moved || ended.outcome !== "unavailable") {
        assert.equal(ended.outcome, DEFECT_TAG);
      }
    });
  }
}

test("a token is looked at with the one it was traded for, and only where there is one", async () => {
  const seen: unknown[] = [];
  const host: Partial<ExchangeCalls> = {
    verify: async (...both) => {
      seen.push(both);
      return true;
    },
  };
  await play("exchange", { answer: { status: 200, body: exchanged }, host });
  assert.deepEqual(seen, [[issued.access, subjectToken]]);
  for (const answer of [refusal("invalid_grant"), { status: 503 }]) {
    await play("exchange", { answer, host });
  }
  assert.equal(seen.length, 1);
});

test("the life of a token is counted from before it was asked for", async () => {
  for (const step of steps) {
    const there = await provider({ status: 200, body: good[step] });
    let now = NOW;
    const ended = await call(
      {
        ...usual,
        now: () => now,
        fetch: async (input, init) => {
          const response = await there.fetch(input, init);
          now += 10_000;
          return response;
        },
      },
      step,
    );
    assert.ok("values" in ended, inspect(ended));
    assert.deepEqual(plain(ended.values), { accessToken }, step);
  }
});

test("every value a step hands on is one its fact takes, and nothing of it is dropped", async () => {
  const facts: Readonly<Record<string, FactDecl>> = {
    ...oauthClientCredentials.facts,
    ...oauthTokenExchange.facts,
  };
  let seen = 0;
  for (const { step, said } of everyAnswer) {
    if (said.values === undefined) continue;
    const { ended } = await play(step, said);
    assert.ok("values" in ended, `${step} made something`);
    for (const [name, value] of Object.entries(ended.values ?? {})) {
      assert.deepEqual(await checkValue(facts[name]?.value, value), {
        ok: true,
        value,
      });
      seen += 1;
    }
  }
  assert.equal(seen, 6);
});

const form = (body: string) => {
  const parameters = new URLSearchParams(body);
  const names = [...parameters.keys()];
  assert.equal(new Set(names).size, names.length, "no parameter comes twice");
  return Object.fromEntries(parameters);
};

/** RFC 8693, section 2.1. */
const EXCHANGE = {
  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token: subjectToken,
  subject_token_type: tokenTypeIdentifiers.accessToken,
  requested_token_type: tokenTypeIdentifiers.accessToken,
};

test("a step sends its grant and what it is asked for, in the body, as the client", async () => {
  const sends: Record<Step, Readonly<Record<string, string>>> = {
    requestToken: {
      grant_type: "client_credentials",
      scope: SCOPES.join(" "),
      resource: RESOURCE,
    },
    exchange: {
      ...EXCHANGE,
      scope: SCOPES.join(" "),
      resource: RESOURCE,
      audience: AUDIENCE,
    },
  };
  for (const step of steps) {
    for (const how of ["client_secret_basic", "client_secret_post"] as const) {
      const { asked } = await play(step, {
        answer: { status: 503 },
        host: { clients: { held: async () => clientBy(how) } },
      });
      const what = `${step} by ${how}`;
      assert.equal(asked.length, 1, what);
      const [{ method, url, headers, body }] = asked as [Asked];
      // A token or a secret in the query of a URL is kept in logs on the way.
      assert.equal(`${method} ${url}`, `POST ${ISSUER}/token`, what);
      const { client_id: id, client_secret: secret, ...sent } = form(body);
      assert.deepEqual(sent, sends[step], what);
      const authorization = headers.get("authorization");
      if (how === "client_secret_basic") {
        assert.match(authorization ?? "", /^Basic /, what);
        assert.equal(secret, undefined, what);
      } else {
        assert.equal(authorization, null, what);
        assert.equal(id, clientId, what);
        assert.equal(secret, clientSecret, what);
      }
    }
  }
});

test("what the host does not name is not sent", async () => {
  const sent = async (step: Step, host: Partial<ExchangeCalls>) => {
    const { asked } = await play(step, {
      answer: { status: 503 },
      host: { scopes: [], ...host },
    });
    assert.equal(asked.length, 1, step);
    const { client_id: _, ...rest } = form(asked[0]?.body ?? "");
    return rest;
  };
  assert.deepEqual(await sent("requestToken", { resource: undefined }), {
    grant_type: "client_credentials",
  });
  assert.deepEqual(await sent("exchange", { resource: undefined }), {
    ...EXCHANGE,
    audience: AUDIENCE,
  });
  assert.deepEqual(
    await sent("exchange", {
      audience: undefined,
      subjectTokenType: tokenTypeIdentifiers.jwt,
      policy: allows({ subjectTokenTypes: [tokenTypeIdentifiers.jwt] }),
    }),
    {
      ...EXCHANGE,
      subject_token_type: tokenTypeIdentifiers.jwt,
      resource: RESOURCE,
    },
  );
});

test("nothing a step says of a failure, or writes to the console, has a secret in it", async (t: TestContext) => {
  const written: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...said: unknown[]) => {
      written.push(...said);
    });
  }
  const played = [
    ...everyAnswer,
    ...steps.flatMap((step) =>
      undeclared[step].map((said) => ({ step, said })),
    ),
  ];
  for (const { step, said } of played) {
    const { ended, asked } = await play(step, said);
    assert.equal(asked.length, said.unasked ? 0 : 1, "requests of a step");
    const { values: _values, ...rest } = ended as { values?: unknown };
    const seen = { depth: Infinity, showHidden: true, maxStringLength: null };
    const text = [
      inspect(rest, seen),
      ...written.map((each) => inspect(each, seen)),
    ].join("\n");
    for (const secret of secrets) {
      assert.ok(
        !text.includes(secret),
        `${step}, when the provider says ${said.saying}, says ${secret.slice(0, 12)}...`,
      );
    }
  }
});

test("an answer that never ends is read only as far as an answer may go", async () => {
  for (const step of steps) {
    const seen = { pulled: 0 };
    const { outcome } = await call(
      { ...usual, fetch: endlessFetch(seen, []) },
      step,
    );
    assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, step);
    assert.equal(outcome, "unavailable", step);
  }
});

test("a step that is not answered hangs up and ends by itself, well before a lease does", async () => {
  await Promise.all(
    steps.map(async (step) => {
      const there = await provider("silent");
      const began = performance.now();
      const { outcome } = await Promise.race([
        // No limit is given, so this is the one every host gets.
        call({ ...usual, fetch: there.fetch }, step),
        new Promise<{ outcome: string }>((resolve) =>
          setTimeout(resolve, LEASE_MS / 2, { outcome: "still out" }).unref(),
        ),
      ]);
      assert.equal(outcome, "unavailable", step);
      assert.ok(performance.now() - began < LEASE_MS / 2);
      assert.equal(there.arrived(), 1);
      await there.left;
    }),
  );
});

test("a look at a token that does not end is given up on as well", async () => {
  const there = await provider({ status: 200, body: exchanged });
  const { outcome } = await Promise.race([
    call(
      {
        ...usual,
        fetch: there.fetch,
        limitMs: 300,
        verify: () => new Promise(() => {}),
      },
      "exchange",
    ),
    new Promise<{ outcome: string }>((resolve) =>
      setTimeout(resolve, 5_000, { outcome: "still out" }).unref(),
    ),
  ]);
  assert.equal(outcome, "unavailable");
});
