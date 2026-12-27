/*
 * What each machine step of device authorization, and one poll for the person's
 * approval, make of an answer from a provider.
 *
 * The person's step ends as the provider says when it is polled, so its outcomes
 * are in the table as those of `poll`. A poll that ends nothing is a rest: it
 * says for how long, and the interval between polls never gets shorter.
 *
 * No answer here was recorded from a provider: each is written from RFC 8628 (3.2
 * and 3.5), RFC 6749 (5.1, 5.2 and 6), RFC 7591 (3.2) and RFC 9110 (10.2.3). The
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
import { oauthDevice } from "../../src/kernel/flows/catalog.js";
import {
  checkValue,
  DEFECT_TAG,
  LEASE_MS,
  type FactDecl,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import type {
  ResolvedClient,
  StoredClientRegistration,
} from "../../src/server/connectors/auth/client.js";
import type { ResolvedAuthorizationServer } from "../../src/server/connectors/auth/discovery.js";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import {
  deviceOperators,
  pollDevice,
  type DeviceCalls,
  type DeviceOperators,
  type DevicePoll,
  type DeviceRequest,
} from "../../src/server/kernel/device.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const ISSUER = "https://provider.example";
const RETURN = "https://ceremony.example/api/v1/kernel/oauth/return";
const RESOURCE = "https://api.provider.example/v1";
const SCOPES = ["items.read", "items.write"];
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** The host's clock. It stands still, so a life or a rest is an exact number. */
const NOW = Date.now();
const INTERVAL = 5_000;

const clientId = "client:of/the host";
const clientSecret = "canarySecret+0123/456789";
const deviceCode = "canaryDeviceCode0123456789";
const refreshToken = "canaryRefreshBefore0123456789";
const issued = {
  access: "canaryAccess0123456789",
  refresh: "canaryRefreshAfter0123456789",
  secret: "canaryIssuedSecret0123456789",
};
/** Text that may be in a value a step hands on and nowhere else. */
const secrets = [
  clientSecret,
  deviceCode,
  refreshToken,
  ...Object.values(issued),
];

const server: ResolvedAuthorizationServer = {
  issuer: ISSUER,
  metadata: {
    issuer: ISSUER,
    token_endpoint: `${ISSUER}/token`,
    device_authorization_endpoint: `${ISSUER}/device`,
    registration_endpoint: `${ISSUER}/register`,
    grant_types_supported: [GRANT, "refresh_token"],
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
/** The provider as one without this endpoint. */
const without = (
  endpoint: "registration_endpoint" | "device_authorization_endpoint",
): ResolvedAuthorizationServer => {
  const { [endpoint]: _, ...metadata } = server.metadata;
  return { ...server, metadata: metadata as oauth.AuthorizationServer };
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

type Step = keyof DeviceOperators | "poll";
const client = { clientId };
const inputs: Record<
  keyof DeviceOperators,
  Readonly<Record<string, unknown>>
> = {
  registerClient: {},
  refresh: { refreshToken, client },
  startDevice: { client },
};
const steps: readonly Step[] = [
  ...(Object.keys(inputs) as (keyof DeviceOperators)[]),
  "poll",
];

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
  readonly host?: Partial<DeviceCalls>;
  /** Where the host can tell without asking anybody. */
  readonly unasked?: true;
}
type Some = readonly [Said, ...Said[]];

/** RFC 6749, section 5.2. Its description is free text and may repeat anything. */
const refusal = (error: string, status = 400, more = {}): Reply => ({
  status,
  body: {
    error,
    error_description: `Refused: ${error}. ${secrets.join(" ")}`,
    ...more,
  },
});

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
/** Nothing happened: the request never left, or the provider took none. */
const untaken: Some = [
  { saying: "nothing: the connection was refused", answer: "refused" },
  {
    saying: "it takes no requests for two minutes",
    answer: { status: 503, headers: { "retry-after": "120" }, body: "" },
    rest: 120_000,
  },
];
/** The request was sent, and nobody can say what came of it. */
const unknown: Some = [
  { saying: "nothing, ever", answer: "silent" },
  { saying: "the beginning of an answer", answer: "stalled" },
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
  client_secret: issued.secret,
  client_secret_expires_at: 0,
  grant_types: [GRANT, "refresh_token"],
  token_endpoint_auth_method: "client_secret_basic",
};

/** RFC 8628, section 3.2. */
const grant = {
  device_code: deviceCode,
  user_code: "WDJB-MJHT",
  verification_uri: "https://provider.example/device",
  verification_uri_complete:
    "https://provider.example/device?user_code=WDJB-MJHT",
  expires_in: 1800,
  interval: 5,
};
const deviceGrant = {
  userCode: grant.user_code,
  verificationUri: grant.verification_uri,
};

type Outcomes = {
  readonly [S in keyof DeviceOperators]: Readonly<
    Record<Awaited<ReturnType<DeviceOperators[S]>>["outcome"], Some>
  >;
} & {
  readonly poll: Readonly<
    Record<Exclude<DevicePoll["outcome"], "pending">, Some>
  >;
};

/** Every outcome of every step. */
const answers: Outcomes = {
  registerClient: {
    registered: [
      {
        saying: "a client and its secret",
        answer: { status: 201, body: registration },
        values: { client: { clientId: "issued-client" } },
      },
    ],
    unsupported: [
      {
        saying: "nothing, as it registers nobody",
        answer: { status: 418 },
        host: { server: without("registration_endpoint") },
        unasked: true,
      },
      {
        saying: "nothing, as the host may not register itself",
        answer: { status: 418 },
        host: { clients: { held: async () => undefined } },
        unasked: true,
      },
    ],
    registrationRejected: [
      {
        saying: "the client is refused",
        answer: refusal("invalid_client_metadata"),
      },
    ],
    rateLimited,
    unavailable: untaken,
    timedOut: unknown,
  },

  startDevice: {
    started: [
      {
        saying: "a code to show, and one of the device",
        answer: { status: 200, body: grant },
        values: { deviceGrant },
      },
    ],
    unsupported: [
      {
        saying: "nothing, as it has no such endpoint",
        answer: { status: 418 },
        host: { server: without("device_authorization_endpoint") },
        unasked: true,
      },
    ],
    clientRejected,
    requestRejected,
    rateLimited,
    // A code nobody was shown binds nobody, so another may be asked for.
    unavailable: [...untaken, ...unknown],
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
    unavailable: untaken,
    timedOut: unknown,
  },

  poll: {
    approved: [
      {
        saying: "a token pair for what was asked for",
        answer: { status: 200, body: pair },
        values: { accessToken, refreshToken: issued.refresh },
      },
      {
        saying: "a token pair, for some of what was asked for",
        answer: { status: 200, body: { ...pair, scope: "items.read" } },
        values: {
          accessToken: { ...accessToken, scope: "items.read" },
          refreshToken: issued.refresh,
        },
      },
    ],
    declined: [
      { saying: "the person refused", answer: refusal("access_denied") },
    ],
    expired: [
      { saying: "the code is over", answer: refusal("expired_token") },
      {
        // RFC 6749, section 5.2: what a provider that has forgotten it says.
        saying: "there is no such code any more",
        answer: refusal("invalid_grant"),
      },
    ],
    clientRejected,
    requestRejected,
  },
};

interface Resting extends Said {
  /** What the interval is from now on, or that it is more than before, or either. */
  readonly interval: number | "more" | "either";
}

/** What a poll comes to while nothing has ended. */
const rests: readonly Resting[] = [
  {
    saying: "the person has not answered yet",
    answer: refusal("authorization_pending"),
    interval: INTERVAL,
  },
  {
    // RFC 8628, section 3.5: five seconds more for this and all later polls.
    saying: "slow down",
    answer: refusal("slow_down"),
    interval: INTERVAL + 5_000,
  },
  {
    saying: "slow down, with an interval that is less than there was",
    answer: refusal("slow_down", 400, { interval: 1 }),
    interval: INTERVAL + 5_000,
  },
  {
    saying: "wait for a minute",
    answer: { status: 429, headers: { "retry-after": "60" }, body: {} },
    interval: INTERVAL,
    rest: 60_000,
  },
  {
    saying: "wait for less than the interval",
    answer: { status: 429, headers: { "retry-after": "1" }, body: {} },
    interval: INTERVAL,
    rest: INTERVAL,
  },
  {
    saying: "it takes no requests for two minutes",
    answer: { status: 503, headers: { "retry-after": "120" }, body: "" },
    interval: INTERVAL,
    rest: 120_000,
  },
  ...[500, 502, 504].map((status) => ({
    saying: `${status}, which does not say how far the request came`,
    answer: { status, body: { error: "server_error" } },
    interval: "either" as const,
  })),
  // RFC 8628, section 3.5: a client that is not answered has to ask less often.
  ...(["silent", "stalled", "refused", "reset", "cut"] as const).map(
    (answer) => ({
      saying: `no whole answer: ${answer}`,
      answer,
      interval: "more" as const,
    }),
  ),
];

const moved: Said = {
  saying: "that the call has moved",
  answer: { status: 307, headers: { location: "/elsewhere" } },
};
/** What no declared outcome says. */
const undeclared: readonly Said[] = [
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
  moved,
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
      readonly interval?: number;
    }
  | { readonly outcome: typeof DEFECT_TAG; readonly error: unknown };

interface Kept {
  readonly clients: StoredClientRegistration[];
  readonly requests: DeviceRequest[];
}

/** The host of a step: it registers itself, or it is a client already. */
const hostFor = (
  step: Step,
  kept: Kept = { clients: [], requests: [] },
): DeviceCalls => ({
  server,
  redirectUri: RETURN,
  scopes: SCOPES,
  resource: RESOURCE,
  now: () => NOW,
  keepRequest: async (request) => {
    kept.requests.push(request);
  },
  clients:
    step === "registerClient"
      ? {
          held: async () => undefined,
          keep: async (one) => {
            kept.clients.push(one);
          },
        }
      : { held: async () => clientBy("client_secret_basic") },
});

/** One call of a step, as the runner makes it, or one poll. */
async function call(
  calls: DeviceCalls,
  step: Step,
  interval = INTERVAL,
): Promise<Ended> {
  try {
    if (step === "poll") {
      return await pollDevice(calls, { deviceCode, clientId, interval });
    }
    const act = deviceOperators(calls)[step] as unknown as (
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

/** Answers that never end are given little time. Any other has the default. */
const limitFor = (answer: Answer) =>
  answer === "silent" || answer === "stalled" ? { limitMs: 300 } : {};

async function play(
  step: Step,
  { answer, host }: Omit<Said, "saying">,
  interval = INTERVAL,
) {
  const kept: Kept = { clients: [], requests: [] };
  const there = await provider(answer);
  const ended = await call(
    {
      ...hostFor(step, kept),
      ...host,
      ...limitFor(answer),
      fetch: there.fetch,
    },
    step,
    interval,
  );
  return { ended, kept, ...there };
}

/** Plain data, as it is kept: a field without a value is none. */
const plain = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const declared = oauthDevice.operators as Readonly<
  Record<string, OperatorDecl>
>;

test("every outcome of every step has an answer, and every answer an outcome", () => {
  const has = Object.entries(answers).flatMap(([step, outcomes]) =>
    Object.keys(outcomes).map((tag) => `${step}.${tag}`),
  );
  const needs = Object.entries(declared).flatMap(([step, one]) =>
    Object.keys(one.outcomes)
      // This is the clock's to say, and no provider's.
      .filter((tag) => tag !== one.expires?.outcome)
      .map((tag) => `${one.actor === "human" ? "poll" : step}.${tag}`),
  );
  assert.deepEqual(has.sort(), needs.sort());
  assert.deepEqual(
    Object.keys(deviceOperators(hostFor("refresh"))).sort(),
    Object.keys(declared)
      .filter((step) => declared[step]?.actor === "machine")
      .sort(),
  );
});

const everyAnswer = steps.flatMap((step) =>
  Object.entries<readonly Said[]>(answers[step]).flatMap(([outcome, some]) =>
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

for (const said of rests) {
  test(`a poll is a rest when the provider says: ${said.saying}`, async () => {
    const { ended, asked } = await play("poll", said);
    assert.equal(ended.outcome, "pending", inspect(ended));
    assert.ok(!("error" in ended));
    // It does not ask again by itself.
    assert.equal(asked.length, 1, "a poll is one request");
    const { interval = 0, retryAfter } = ended;
    if (said.interval === "more") {
      assert.ok(interval > INTERVAL, `it still asks every ${interval} ms`);
    } else if (said.interval === "either") {
      assert.ok(interval >= INTERVAL, `it asks every ${interval} ms by now`);
    } else {
      assert.equal(interval, said.interval);
    }
    assert.equal(retryAfter, said.rest ?? interval);
  });
}

test("the interval only grows, whatever a provider says and however often", async () => {
  let interval = INTERVAL;
  let slowed = 0;
  for (const said of [...rests, ...rests]) {
    const { ended } = await play("poll", said, interval);
    assert.ok(ended.outcome === "pending" && !("error" in ended));
    const next = ended.interval ?? 0;
    assert.ok(next >= interval, `${said.saying}: ${interval} to ${next}`);
    assert.ok((ended.retryAfter ?? 0) >= next, said.saying);
    // The kernel takes a rest in whole milliseconds.
    assert.ok(Number.isSafeInteger(ended.retryAfter), said.saying);
    if (next > interval) slowed += 1;
    interval = next;
  }
  assert.ok(slowed >= 4, String(slowed));
});

for (const step of steps) {
  for (const said of undeclared) {
    test(`${step} ends nothing when the provider says: ${said.saying}`, async () => {
      const { ended, asked, arrived, kept } = await play(step, said);
      assert.equal(asked.length, 1, "a step is one request");
      assert.equal(arrived(), 1, "no redirect is followed");
      // To a poll that is the same as no answer: it may be asked again.
      if (step !== "poll" || said !== moved || ended.outcome !== "pending") {
        assert.equal(ended.outcome, DEFECT_TAG);
      }
      assert.deepEqual(kept, { clients: [], requests: [] });
    });
  }
}

test("tokens the flow cannot go on with are not taken for an approval", async () => {
  const { expires_in: _e, ...endless } = pair;
  const { refresh_token: _r, ...once } = pair;
  for (const [what, body] of [
    ["no way to refresh it", once],
    ["no word on when it ends", endless],
    // RFC 6749, section 7.1: a type the client does not know is not used.
    ["another type", { ...pair, token_type: "mac" }],
  ] as const) {
    const { ended, asked } = await play("poll", {
      answer: { status: 200, body },
    });
    assert.equal(asked.length, 1);
    assert.equal(ended.outcome, DEFECT_TAG, what);
  }
});

test("what the polls need is kept by the host, and the code of the device is handed to nobody", async () => {
  const { ended, kept } = await play(
    "startDevice",
    answers.startDevice.started[0],
  );
  assert.deepEqual(kept.requests, [
    { deviceCode, userCode: "WDJB-MJHT", clientId, interval: INTERVAL },
  ]);
  assert.ok(!inspect(ended, { depth: Infinity }).includes(deviceCode));

  // RFC 8628, section 3.2: five seconds where the provider names no interval.
  const { interval: _, ...silent } = grant;
  const quiet = await play("startDevice", {
    answer: { status: 200, body: silent },
  });
  assert.equal(quiet.kept.requests[0]?.interval, 5_000);
  const slow = await play("startDevice", {
    answer: { status: 200, body: { ...grant, interval: 30 } },
  });
  assert.equal(slow.kept.requests[0]?.interval, 30_000);
});

test("a code the host could not keep is shown to nobody", async () => {
  const { ended, asked } = await play("startDevice", {
    ...answers.startDevice.started[0],
    host: {
      keepRequest: async () => {
        throw new Error("the store is down");
      },
    },
  });
  assert.equal(asked.length, 1);
  assert.notEqual(ended.outcome, "started");
});

test("a person is shown an address they can open and a pair that fits, or nothing", async () => {
  const { longest } = oauthDevice.facts.deviceGrant as FactDecl;
  assert.ok(longest !== undefined);
  const code = "WDJB-MJHT";
  /** An address that, with the code and one character between, has `length`. */
  const address = (length: number) =>
    "https://provider.example/".padEnd(length - code.length - 1, "a");
  const start = async (more: object) =>
    play("startDevice", {
      answer: { status: 200, body: { ...grant, ...more } },
    });

  const most = await start({ verification_uri: address(longest) });
  assert.equal(most.ended.outcome, "started");
  for (const [what, more] of Object.entries({
    "an address too long for the page": {
      verification_uri: address(longest + 2),
    },
    "a code too long for the page": { user_code: "A".repeat(longest) },
    "no address": { verification_uri: "provider" },
    "a script": { verification_uri: "javascript:alert(1)" },
    "an address anybody on the way can change": {
      verification_uri: "http://provider.example/device",
    },
    "an address that looks like another": {
      verification_uri: "https://provider.example@elsewhere.example/device",
    },
    "no code": { user_code: "" },
  })) {
    const { ended, kept } = await start(more);
    assert.notEqual(ended.outcome, "started", what);
    assert.deepEqual(kept.requests, [], what);
  }
});

test("every value a step hands on is one its fact takes, and nothing of it is dropped", async () => {
  const facts: Readonly<Record<string, FactDecl>> = oauthDevice.facts;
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
  assert.equal(seen, 8);
});

const form = (body: string) => {
  const parameters = new URLSearchParams(body);
  const names = [...parameters.keys()];
  assert.equal(new Set(names).size, names.length, "no parameter comes twice");
  return Object.fromEntries(parameters);
};

test("a registration asks for this flow and for no other", async () => {
  const { asked, kept } = await play(
    "registerClient",
    answers.registerClient.registered[0],
  );
  assert.equal(asked.length, 1, "a step is one request");
  const [{ method, url, body }] = asked as [Asked];
  assert.equal(`${method} ${url}`, `POST ${ISSUER}/register`);
  const sent = JSON.parse(body) as Record<string, unknown>;
  assert.deepEqual([...(sent["grant_types"] as string[])].sort(), [
    "refresh_token",
    GRANT,
  ]);
  // Left out it is the code of a redirect (RFC 7591, section 2).
  assert.deepEqual(sent["response_types"], []);
  assert.equal(kept.clients.length, 1);
  assert.equal(kept.clients[0]?.clientSecret, issued.secret);
  assert.ok(kept.clients[0]?.grantTypes.includes(GRANT));
});

test("a code is asked for with the scopes, and a poll sends the code of the device", async () => {
  const sends = {
    startDevice: {
      to: `${ISSUER}/device`,
      what: { scope: SCOPES.join(" "), resource: RESOURCE },
    },
    poll: {
      to: `${ISSUER}/token`,
      what: { grant_type: GRANT, device_code: deviceCode, resource: RESOURCE },
    },
  };
  for (const step of ["startDevice", "poll"] as const) {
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
      assert.equal(`${method} ${url}`, `POST ${sends[step].to}`, what);
      const { client_id: id, client_secret: secret, ...sent } = form(body);
      assert.deepEqual(sent, sends[step].what, what);
      const authorization = headers.get("authorization");
      if (how === "client_secret_basic") {
        assert.match(authorization ?? "", /^Basic /, what);
        assert.equal(secret, undefined, what);
      } else {
        assert.equal(authorization, null, what);
        assert.equal(id, clientId, what);
        assert.equal(secret, how === "none" ? undefined : clientSecret, what);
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
  const played = [
    ...everyAnswer,
    ...rests.map((said) => ({ step: "poll" as const, said })),
    ...steps.flatMap((step) => undeclared.map((said) => ({ step, said }))),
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
      { ...hostFor(step), fetch: endlessFetch(seen, []) },
      step,
    );
    assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, step);
    assert.ok(
      [DEFECT_TAG, "timedOut", "unavailable", "pending"].includes(outcome),
      `${step}: ${outcome}`,
    );
  }
});

test("a step or a poll that is not answered hangs up and ends by itself, well before a lease does", async () => {
  await Promise.all(
    (["startDevice", "poll"] as const).map(async (step) => {
      const there = await provider("silent");
      const began = performance.now();
      const { outcome } = await Promise.race([
        // No limit is given, so this is the one every host gets.
        call({ ...hostFor(step), fetch: there.fetch }, step),
        new Promise<{ outcome: string }>((resolve) =>
          setTimeout(resolve, LEASE_MS / 2, { outcome: "still out" }).unref(),
        ),
      ]);
      assert.equal(outcome, step === "poll" ? "pending" : "unavailable");
      assert.ok(performance.now() - began < LEASE_MS / 2);
      await there.left;
    }),
  );
});
