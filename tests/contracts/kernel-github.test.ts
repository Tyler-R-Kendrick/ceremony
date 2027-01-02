/*
 * What each machine step of the GitHub flows makes of an answer from GitHub.
 *
 * The table below has, for every outcome a step declares, answers in the shape
 * GitHub documents that must come to it. The steps are the production ones and
 * the answers come over real HTTP from a server on this machine; only the
 * origin of a request is changed. Nothing here says that GitHub itself answers
 * this way. Every credential is made up.
 */
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import {
  advance,
  checkValue,
  DEFECT_TAG,
  LEASE_MS,
  memoryJournal,
  memoryVault,
  type Adapters,
  type FactDecl,
  type JournalEntry,
  type OperatorDecl,
} from "../../src/kernel/index.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import {
  GITHUB_CALL_MS,
  githubOperators,
  type GitHubOperators,
} from "../../src/server/kernel/github.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const API = "https://api.github.com";
const SITE = "https://github.com";
/** The host's clock. It stands still, so a rest is an exact number. */
const NOW = Date.now();
/** A moment `ms` from now that a header in whole seconds can say. */
const inSeconds = (ms: number) => Math.ceil((NOW + ms) / 1000);

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const app = {
  appId: 42,
  slug: "ceremony-kernel-test",
  privateKey,
  clientId: "Iv23liSynthetic",
  clientSecret: "canaryClientSecret0123456789",
};
const target = { login: "Octo-Org", kind: "Organization" };
const manifestCode = "canaryManifestCode0123456789";
const userGrant = "canaryUserGrant0123456789";
const userRefresh = "ghr_canaryRefreshBefore0123456789";
const issued = {
  token: "ghs_canaryInstallationToken0123456789",
  userToken: "ghu_canaryUserToken0123456789",
  refresh: "ghr_canaryRefreshAfter0123456789",
  webhook: "canaryWebhookSecret0123456789",
};
/** Text that may be in a value a step hands on and nowhere else. */
const secrets = [
  privateKey.split("\n")[5] as string,
  app.clientSecret,
  manifestCode,
  userGrant,
  userRefresh,
  ...Object.values(issued),
];

type Step = keyof GitHubOperators;

const inputs: Record<Step, Readonly<Record<string, unknown>>> = {
  adoptConfiguredApp: { target, appConfig: app },
  convertManifest: { target, manifestCode },
  mintToken: { app, installation: { installationId: 7 } },
  exchangeUserGrant: { app, userGrant },
  refreshUserToken: { app, userRefresh },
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
  /** What GitHub is saying. */
  readonly saying: string;
  readonly answer: Answer;
  /** On a rate limit: how long GitHub asked to be left alone, if it said. */
  readonly rest?: number | "unsaid";
  /** On an established outcome: every value the step hands on. */
  readonly values?: Readonly<Record<string, unknown>>;
}

/** A budget that is not used up, so a refusal beside it is about something else. */
const budget = {
  "x-ratelimit-limit": "5000",
  "x-ratelimit-remaining": "4990",
  "x-ratelimit-reset": String(inSeconds(1_800_000)),
};
/** The last call of a budget: it was answered, and only the next one waits. */
const lastOfBudget = { ...budget, "x-ratelimit-remaining": "0" };

const message = (text: string) => ({
  message: text,
  documentation_url: "https://docs.github.com/rest",
});

const rateLimited: readonly [Recorded, ...Recorded[]] = [
  {
    saying: "the budget is used up until a moment",
    answer: {
      status: 403,
      headers: {
        ...budget,
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(inSeconds(90_000)),
      },
      body: message("API rate limit exceeded for installation ID 7."),
    },
    rest: inSeconds(90_000) * 1000 - NOW,
  },
  {
    saying: "the same as 429",
    answer: {
      status: 429,
      headers: {
        ...budget,
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(inSeconds(40_000)),
      },
      body: message("API rate limit exceeded."),
    },
    rest: inSeconds(40_000) * 1000 - NOW,
  },
  {
    saying: "a secondary limit, with seconds to wait and budget left",
    answer: {
      status: 403,
      headers: { ...budget, "retry-after": "60" },
      body: message("You have exceeded a secondary rate limit."),
    },
    rest: 60_000,
  },
  {
    saying: "both: seconds to wait, and an hour until the budget is back",
    answer: {
      status: 429,
      headers: {
        ...budget,
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(inSeconds(3_600_000)),
        "retry-after": "30",
      },
      body: message("You have exceeded a secondary rate limit."),
    },
    rest: 30_000,
  },
  {
    saying: "a budget that is back already",
    answer: {
      status: 403,
      headers: {
        ...budget,
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(inSeconds(-5_000)),
      },
      body: message("API rate limit exceeded."),
    },
    rest: "unsaid",
  },
  {
    saying: "a limit whose end is no number",
    answer: {
      status: 429,
      headers: { "x-ratelimit-reset": "soon", "retry-after": "later" },
      body: message("Too many requests."),
    },
    rest: "unsaid",
  },
];

/** Nothing happened: the request never left, or GitHub took none. */
const unavailable: readonly [Recorded, ...Recorded[]] = [
  { saying: "nothing: the connection was refused", answer: "refused" },
  {
    saying: "it takes no requests now",
    answer: { status: 503, body: "<html>Unicorn!</html>" },
  },
];

/** The request was sent, and nobody can say what came of it. */
const noReply: readonly [Recorded, ...Recorded[]] = [
  { saying: "nothing, ever", answer: "silent" },
  { saying: "the beginning of an answer", answer: "stalled" },
  ...[500, 502, 504].map((status) => ({
    saying: `${status}, which does not say how far the request came`,
    answer: { status, body: message("Server Error") },
  })),
];

const identity = {
  id: 42,
  slug: app.slug,
  client_id: app.clientId,
  owner: { login: "octo-org", type: "Organization" },
  permissions: { contents: "read", metadata: "read" },
};
const conversion = {
  ...identity,
  client_secret: app.clientSecret,
  webhook_secret: issued.webhook,
  pem: privateKey,
};
const installationToken = {
  token: issued.token,
  expires_at: "2030-01-01T00:00:00Z",
  permissions: { contents: "read", metadata: "read" },
  repository_selection: "selected",
};
const tokenPair = {
  access_token: issued.userToken,
  expires_in: 28_800,
  refresh_token: issued.refresh,
  refresh_token_expires_in: 15_897_600,
  scope: "",
  token_type: "bearer",
};
const pairValues = {
  userToken: {
    token: issued.userToken,
    expiresAt: new Date(NOW + 28_800_000).toISOString(),
  },
  userRefresh: issued.refresh,
};
/** GitHub refuses a trade of codes or tokens with 200 and a named error. */
const refusal = (error: string): Reply => ({
  status: 200,
  body: { error, error_description: `Refused: ${error}.` },
});
const clientRejected: readonly [Recorded, ...Recorded[]] = [
  {
    saying: "the client secret is wrong",
    answer: refusal("incorrect_client_credentials"),
  },
  {
    saying: "it knows no such client",
    answer: { status: 404, body: { error: "Not Found" } },
  },
];

/** Every outcome of every step. A step's own type names the outcomes. */
const recordings: {
  readonly [S in Step]: Readonly<
    Record<
      Awaited<ReturnType<GitHubOperators[S]>>["outcome"],
      readonly [Recorded, ...Recorded[]]
    >
  >;
} = {
  adoptConfiguredApp: {
    adopted: [
      {
        saying: "the app, and its owner in another case",
        answer: { status: 200, headers: budget, body: identity },
        values: { app },
      },
      {
        saying:
          "the app, with more than read access and the last of the budget",
        answer: {
          status: 200,
          headers: lastOfBudget,
          body: { ...identity, permissions: { contents: "write" } },
        },
        values: { app },
      },
    ],
    mismatch: [
      {
        saying: "the app belongs to somebody else",
        answer: {
          status: 200,
          body: { ...identity, owner: { login: "mallory", type: "User" } },
        },
      },
      {
        saying: "the app may not read contents",
        answer: {
          status: 200,
          body: { ...identity, permissions: { metadata: "read" } },
        },
      },
      {
        saying: "the key is another app's",
        answer: { status: 200, body: { ...identity, id: 43 } },
      },
      {
        saying: "the app has another name in links",
        answer: { status: 200, body: { ...identity, slug: "somebody-elses" } },
      },
      {
        saying: "the key is not the app's",
        answer: {
          status: 401,
          headers: budget,
          body: message("A JSON web token could not be decoded"),
        },
      },
      {
        saying: "it knows no such app",
        answer: {
          status: 404,
          headers: budget,
          body: message("Integration not found"),
        },
      },
    ],
    rateLimited,
    // A read that was never answered has changed nothing.
    unavailable: [...unavailable, ...noReply],
  },

  convertManifest: {
    converted: [
      {
        saying: "the new app, and its owner in another case",
        answer: { status: 201, headers: lastOfBudget, body: conversion },
        values: { app },
      },
    ],
    codeRejected: [
      {
        saying: "it knows no such code",
        answer: { status: 404, headers: budget, body: message("Not Found") },
      },
      {
        saying: "it knows no such code, with the last of the budget",
        answer: {
          status: 404,
          headers: lastOfBudget,
          body: message("Not Found"),
        },
      },
      {
        saying: "the code cannot be used",
        answer: { status: 422, body: message("Validation Failed") },
      },
    ],
    wrongOwner: [
      {
        saying: "the new app, of somebody else",
        answer: {
          status: 201,
          body: { ...conversion, owner: { login: "mallory", type: "User" } },
        },
      },
    ],
    rateLimited,
    unavailable,
    timedOut: noReply,
  },

  mintToken: {
    minted: [
      {
        saying: "a token that may read contents",
        answer: { status: 201, headers: lastOfBudget, body: installationToken },
        values: {
          token: {
            token: issued.token,
            expiresAt: installationToken.expires_at,
          },
        },
      },
    ],
    installationGone: [
      {
        saying: "it knows no such installation",
        answer: { status: 404, headers: budget, body: message("Not Found") },
      },
      {
        saying: "it knows no such installation, with the last of the budget",
        answer: {
          status: 404,
          headers: lastOfBudget,
          body: message("Not Found"),
        },
      },
      {
        saying: "the installation is suspended",
        answer: {
          status: 403,
          headers: budget,
          body: message("This installation has been suspended"),
        },
      },
      {
        saying: "the installation does not have the permission",
        answer: {
          status: 422,
          headers: budget,
          body: message(
            "The permissions requested are not granted to this installation.",
          ),
        },
      },
      {
        saying: "a token that may not read contents",
        answer: {
          status: 201,
          body: { ...installationToken, permissions: { metadata: "read" } },
        },
      },
    ],
    appRejected: [
      {
        saying: "the key is not the app's",
        answer: {
          status: 401,
          headers: budget,
          body: message("A JSON web token could not be decoded"),
        },
      },
      {
        saying: "it knows no such app",
        answer: {
          status: 404,
          headers: budget,
          body: message("Integration not found"),
        },
      },
    ],
    rateLimited,
    unavailable,
    timedOut: noReply,
  },

  exchangeUserGrant: {
    exchanged: [
      {
        saying: "a token pair",
        answer: { status: 200, body: tokenPair },
        values: pairValues,
      },
    ],
    grantRejected: [
      {
        saying: "the code is wrong or old",
        answer: refusal("bad_verification_code"),
      },
    ],
    emailUnverified: [
      {
        saying: "the person has not verified their email",
        answer: refusal("unverified_user_email"),
      },
    ],
    appRejected: clientRejected,
    rateLimited,
    unavailable,
    timedOut: noReply,
  },

  refreshUserToken: {
    refreshed: [
      {
        saying: "a new token pair",
        answer: { status: 200, body: tokenPair },
        values: pairValues,
      },
    ],
    refreshRejected: [
      {
        saying: "the refresh token is wrong or old",
        answer: refusal("bad_refresh_token"),
      },
    ],
    appRejected: clientRejected,
    rateLimited,
    unavailable,
    timedOut: noReply,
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
  { saying: "an object without what was asked for", answer: refusal("") },
  {
    saying: "an error nobody has heard of, as 200",
    answer: refusal("something_new"),
  },
  {
    saying: "an error nobody has heard of, as 400, which says the secrets back",
    answer: { status: 400, body: message(secrets.join(" ")) },
  },
  {
    saying: "that the call has moved",
    answer: { status: 307, headers: { location: "/elsewhere" } },
  },
];

interface Asked {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

const servers = new Set<ReturnType<typeof createServer>>();
after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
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
    response.write('{"token":');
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
 * is meant for GitHub. `asked` has what the step tried to send, `arrived` how
 * much of it came in, and `left` settles when the first asker has hung up.
 */
async function provider(...answers: Answer[]) {
  const asked: Asked[] = [];
  // Node links a caller's signal to a Request weakly, so a Request nobody keeps
  // can lose its abort.
  const kept: Request[] = [];
  let arrived = 0;
  let hungUp = () => {};
  const left = new Promise<void>((resolve) => (hungUp = resolve));
  const server = createServer((request, response) => {
    const answer = answers[arrived] ?? { status: 418, body: {} };
    arrived += 1;
    response.on("close", hungUp);
    request.resume().on("end", () => reply(response, answer));
  });
  servers.add(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  if (answers[0] === "refused") {
    servers.delete(server);
    await new Promise<unknown>((resolve) => server.close(resolve));
  }
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    kept.push(request);
    const url = new URL(request.url);
    const body = await request.clone().text();
    asked.push({
      method: request.method,
      origin: url.origin,
      path: url.pathname + url.search,
      headers: request.headers,
      body,
    });
    return fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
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

/** One call of a step, as the runner makes it. */
async function call(
  operators: GitHubOperators,
  step: Step,
  values = inputs[step],
): Promise<Ended> {
  const act = operators[step] as unknown as (
    context: unknown,
  ) => Promise<Ended>;
  try {
    return await act({
      values,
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

async function play(step: Step, answer: Answer) {
  const github = await provider(answer);
  const ended = await call(
    githubOperators({
      fetch: github.fetch,
      now: () => NOW,
      ...limitFor(answer),
    }),
    step,
  );
  return { ended, ...github };
}

const declared: Readonly<Record<string, OperatorDecl>> = Object.fromEntries(
  Object.entries({
    ...githubAppAccess.operators,
    ...githubUserAccess.operators,
  } as Readonly<Record<string, OperatorDecl>>).filter(
    ([, { actor }]) => actor === "machine",
  ),
);

/** Outcomes a declaration and a table do not both have, with an answer for each. */
function unmatched(
  operators: Readonly<Record<string, OperatorDecl>>,
  table: Readonly<
    Record<string, Readonly<Record<string, readonly Recorded[]>>>
  >,
): string[] {
  const has = Object.entries(table).flatMap(([step, outcomes]) =>
    Object.entries(outcomes).flatMap(([tag, answers]) =>
      answers.length > 0 ? [`${step}.${tag}`] : [],
    ),
  );
  const needs = Object.entries(operators).flatMap(([step, { outcomes }]) =>
    Object.keys(outcomes).map((tag) => `${step}.${tag}`),
  );
  return [
    ...needs.filter((name) => !has.includes(name)),
    ...has.filter((name) => !needs.includes(name)),
  ].sort();
}

test("every outcome of every machine step of the GitHub flows has a recorded answer", () => {
  assert.deepEqual(unmatched(declared, recordings), []);
  assert.deepEqual(Object.keys(declared).sort(), [...steps].sort());
  assert.deepEqual(
    Object.keys(githubOperators()).sort(),
    Object.keys(declared).sort(),
  );
});

test("an outcome without a recorded answer, or an answer for no outcome, is found", () => {
  const { minted, ...rest } = recordings.mintToken;
  assert.deepEqual(unmatched(declared, { ...recordings, mintToken: rest }), [
    "mintToken.minted",
  ]);
  assert.deepEqual(
    unmatched(declared, {
      ...recordings,
      mintToken: { ...rest, minted: [], renamed: minted },
    }),
    ["mintToken.minted", "mintToken.renamed"],
  );
});

const everyRecording = steps.flatMap((step) =>
  Object.entries<readonly Recorded[]>(recordings[step]).flatMap(
    ([outcome, answers]) =>
      answers.map((recorded) => ({ step, outcome, recorded })),
  ),
);

for (const { step, outcome, recorded } of everyRecording) {
  test(`${step} is ${outcome} when GitHub says: ${recorded.saying}`, async () => {
    const { ended, asked } = await play(step, recorded.answer);
    assert.equal(ended.outcome, outcome);
    // A second request could be lost after the first took effect.
    assert.equal(asked.length, 1, "a step is one request");
    assert.ok(!("error" in ended));
    assert.deepEqual(ended.values, recorded.values);
    if (recorded.rest === "unsaid") {
      assert.ok(!((ended.retryAfter ?? 0) > 0), "GitHub named no rest");
    } else {
      assert.equal(ended.retryAfter, recorded.rest);
    }
  });
}

for (const step of steps) {
  for (const { saying, answer } of undeclared) {
    test(`${step} is a defect when GitHub says: ${saying}`, async () => {
      const { ended, asked, arrived } = await play(step, answer);
      assert.equal(asked.length, 1, "a step is one request");
      assert.equal(arrived(), 1, "no redirect is followed");
      assert.equal(ended.outcome, DEFECT_TAG);
    });
  }
}

test("a token pair without a way to refresh it is not taken for one", async () => {
  const { access_token, token_type, scope } = tokenPair;
  for (const step of ["exchangeUserGrant", "refreshUserToken"] as const) {
    const { ended, asked } = await play(step, {
      status: 200,
      body: { access_token, token_type, scope },
    });
    assert.equal(asked.length, 1);
    assert.equal(ended.outcome, DEFECT_TAG);
  }
});

test("every value a step hands on is one its fact takes, and nothing of it is dropped", async () => {
  const facts: Readonly<Record<string, FactDecl>> = {
    ...githubAppAccess.facts,
    ...githubUserAccess.facts,
  };
  for (const { step, recorded } of everyRecording) {
    if (recorded.values === undefined) continue;
    const { ended } = await play(step, recorded.answer);
    assert.ok("values" in ended, `${step} made something`);
    for (const [name, value] of Object.entries(ended.values ?? {})) {
      assert.deepEqual(await checkValue(facts[name]?.value, value), {
        ok: true,
        value,
      });
    }
  }
});

/** The claims of a token that this app's key has signed and is good now. */
function signedByApp(authorization: string | null): void {
  const [, head, claims, signature] =
    /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization ?? "") ?? [];
  assert.ok(head && claims && signature, "the call carries a signed token");
  assert.ok(
    verify(
      "RSA-SHA256",
      Buffer.from(`${head}.${claims}`),
      createPublicKey(publicKey),
      Buffer.from(signature, "base64url"),
    ),
    "the app's key signed it",
  );
  const { iss, iat, exp } = JSON.parse(
    Buffer.from(claims, "base64url").toString(),
  ) as { iss: string | number; iat: number; exp: number };
  assert.ok([String(app.appId), app.clientId].includes(String(iss)));
  const now = Date.now() / 1000;
  // GitHub refuses a token that is good for more than ten minutes.
  assert.ok(iat <= now && exp > now && exp - now <= 600);
}

const expectedRequests: Record<
  Step,
  {
    readonly line: string;
    readonly signed?: true;
    readonly body?: Readonly<Record<string, unknown>>;
  }
> = {
  adoptConfiguredApp: { line: `GET ${API}/app`, signed: true },
  convertManifest: {
    line: `POST ${API}/app-manifests/${manifestCode}/conversions`,
  },
  mintToken: {
    line: `POST ${API}/app/installations/7/access_tokens`,
    signed: true,
    body: { permissions: { contents: "read" } },
  },
  exchangeUserGrant: {
    line: `POST ${SITE}/login/oauth/access_token`,
    body: {
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code: userGrant,
    },
  },
  refreshUserToken: {
    line: `POST ${SITE}/login/oauth/access_token`,
    body: {
      client_id: app.clientId,
      client_secret: app.clientSecret,
      grant_type: "refresh_token",
      refresh_token: userRefresh,
    },
  },
};

for (const step of steps) {
  test(`${step} asks GitHub for that and no more`, async () => {
    const { asked } = await play(step, { status: 503, body: "" });
    assert.equal(asked.length, 1, "a step is one request");
    const [{ method, origin, path, headers, body }] = asked as [Asked];
    const { line, signed, body: expected } = expectedRequests[step];
    // A code or a secret in the query of a URL is kept in logs on the way.
    assert.equal(`${method} ${origin}${path}`, line);
    // GitHub refuses a call that does not name its caller.
    assert.ok(headers.get("user-agent"), "the caller says what it is");
    assert.match(headers.get("accept") ?? "", /json/);
    if (origin === API) {
      assert.equal(headers.get("x-github-api-version"), "2022-11-28");
    }
    if (signed) signedByApp(headers.get("authorization"));
    else assert.equal(headers.get("authorization"), null);
    if (expected) {
      const sent: unknown = headers.get("content-type")?.includes("json")
        ? JSON.parse(body)
        : Object.fromEntries(new URLSearchParams(body));
      assert.deepEqual(sent, expected);
    } else {
      assert.ok(["", "{}"].includes(body), "nothing else is sent");
    }
  });
}

test("a code cannot lead the call to another place", async () => {
  // The path a step asks for, when it asks at all, has the code as one part.
  for (const code of ["..", "../../app", "a/b", "a?b=c", "a#b", "%2e%2e"]) {
    const github = await provider({ status: 404, body: message("Not Found") });
    const ended = await call(
      githubOperators({ fetch: github.fetch, now: () => NOW }),
      "convertManifest",
      { target, manifestCode: code },
    );
    for (const { path } of github.asked) {
      assert.match(path, /^\/app-manifests\/[^/?#]+\/conversions$/);
    }
    // GitHub never made such a code, so the person has to bring another.
    assert.equal(ended.outcome, "codeRejected", code);
  }
});

test("a key that is no key is not sent anywhere and is not said", async () => {
  const broken = `-----BEGIN RSA PRIVATE KEY-----\n${secrets[0]}\n-----END RSA PRIVATE KEY-----\n`;
  const github = await provider({ status: 401, body: message("Bad key") });
  const operators = githubOperators({ fetch: github.fetch, now: () => NOW });
  const minted = await call(operators, "mintToken", {
    app: { ...app, privateKey: broken },
    installation: { installationId: 7 },
  });
  const adopted = await call(operators, "adoptConfiguredApp", {
    target,
    appConfig: { ...app, privateKey: broken },
  });
  assert.deepEqual(github.asked, []);
  // No later attempt can sign with it: the app has to be found again.
  assert.equal(minted.outcome, "appRejected");
  assert.equal(adopted.outcome, "mismatch");
  assert.ok(!inspect([minted, adopted]).includes(secrets[0] as string));
});

test("nothing a step says of a failure, or writes to the console, has a secret in it", async (t: TestContext) => {
  const written: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...said: unknown[]) => {
      written.push(...said);
    });
  }
  /** GitHub is about to withdraw the call, which a client may warn of. */
  const withdrawn: Recorded = {
    saying: "the answer, and that the call will be withdrawn",
    answer: {
      status: 201,
      headers: {
        deprecation: "@1893456000",
        sunset: "Tue, 01 Jan 2030 00:00:00 GMT",
        link: '<https://docs.github.com/changes>; rel="deprecation"',
      },
      body: conversion,
    },
  };
  const played = [
    ...everyRecording,
    ...steps.flatMap((step) =>
      [...undeclared, withdrawn].map((recorded) => ({ step, recorded })),
    ),
  ];
  for (const { step, recorded } of played) {
    const { ended, asked } = await play(step, recorded.answer);
    assert.equal(asked.length, 1, "a step is one request");
    const { values: _, ...rest } = ended as { values?: unknown };
    const seen = { depth: Infinity, showHidden: true, maxStringLength: null };
    const said = [inspect(rest, seen), ...written.map((w) => inspect(w, seen))]
      .join("\n")
      .replaceAll("\\n", "\n");
    const bearer = asked[0]?.headers.get("authorization")?.slice(7);
    for (const secret of [...secrets, ...(bearer ? [bearer] : [])]) {
      assert.ok(
        !said.includes(secret),
        `${step}, when GitHub says ${recorded.saying}, says ${secret.slice(0, 12)}...`,
      );
    }
  }
});

test("an answer that never ends is read only as far as an answer may go", async () => {
  for (const step of steps) {
    const seen = { pulled: 0 };
    const { outcome } = await call(
      githubOperators({ fetch: endlessFetch(seen, []), now: () => NOW }),
      step,
    );
    assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, step);
    // The request was sent, so only a read may say that nothing happened.
    assert.ok(
      [
        DEFECT_TAG,
        step === "adoptConfiguredApp" ? "unavailable" : "timedOut",
      ].includes(outcome),
      `${step} is ${outcome}`,
    );
  }
});

test("a step that is not answered hangs up and ends by itself, well before its lease does", async () => {
  assert.ok(GITHUB_CALL_MS <= LEASE_MS / 3);
  await Promise.all(
    steps.map(async (step) => {
      const github = await provider("silent");
      const began = performance.now();
      const { outcome } = await Promise.race([
        // No limit is given, so this is the one every host gets.
        call(githubOperators({ fetch: github.fetch }), step),
        new Promise<{ outcome: string }>((resolve) =>
          setTimeout(resolve, LEASE_MS / 2, { outcome: "still out" }).unref(),
        ),
      ]);
      assert.equal(
        outcome,
        step === "adoptConfiguredApp" ? "unavailable" : "timedOut",
      );
      assert.ok(performance.now() - began < LEASE_MS / 2);
      await github.left;
    }),
  );
});

/** A run of the installation flow in which only GitHub's answers are played. */
function runWith(
  operators: GitHubOperators,
  values: Record<string, unknown>,
  now: () => number = () => NOW,
) {
  const entries: JournalEntry[] = [];
  const vault = memoryVault(new Map(Object.entries(values)));
  const keeps = (name: string) => async () => {
    const value = await vault.get(name);
    return value === undefined
      ? { held: false as const }
      : { held: true as const, value: value as never };
  };
  const adapters: Adapters<
    typeof githubAppAccess.facts,
    typeof githubAppAccess.operators
  > = {
    probes: {
      target: keeps("target"),
      appConfig: keeps("appConfig"),
      app: keeps("app"),
      installation: keeps("installation"),
      token: keeps("token"),
    },
    operators,
  };
  return {
    entries,
    vault,
    step: () =>
      advance(githubAppAccess, {
        runId: "run-1",
        adapters,
        journal: memoryJournal(entries),
        vault,
        now,
      }),
    acts: () =>
      entries.flatMap((entry) =>
        entry.kind === "end" && entry.result.kind === "act"
          ? [`${entry.result.operator}: ${entry.result.outcome}`]
          : [],
      ),
  };
}

test("a run leaves GitHub alone for as long as it asked, and then goes on", async () => {
  const github = await provider(
    recordings.adoptConfiguredApp.rateLimited[0].answer,
    recordings.adoptConfiguredApp.adopted[0].answer,
  );
  let clock = NOW;
  const run = runWith(
    githubOperators({ fetch: github.fetch, now: () => clock }),
    { target, appConfig: app },
    () => clock,
  );
  const wakeAt = inSeconds(90_000) * 1000;
  assert.deepEqual(await run.step(), { status: "waiting", wakeAt });
  clock = wakeAt - 1;
  assert.deepEqual(await run.step(), { status: "waiting", wakeAt });
  assert.equal(github.asked.length, 1);
  clock = wakeAt;
  const status = await run.step();
  assert.ok(status.status === "awaiting");
  assert.equal(status.request.operator, "installApp");
  assert.deepEqual(run.acts(), [
    "adoptConfiguredApp: rateLimited",
    "adoptConfiguredApp: adopted",
  ]);
});

test("a run keeps all it needs of an app that was made, and journals none of it", async () => {
  const github = await provider(recordings.convertManifest.converted[0].answer);
  const run = runWith(
    githubOperators({ fetch: github.fetch, now: () => NOW }),
    { target, manifestCode },
  );
  const status = await run.step();
  assert.deepEqual(run.acts(), ["convertManifest: converted"]);
  assert.ok(status.status === "awaiting");
  assert.equal(status.request.operator, "installApp");
  // The client id and secret are what the person's own tokens are asked with.
  assert.deepEqual(await run.vault.get("app"), app);
  const journal = JSON.stringify(run.entries);
  for (const secret of secrets) assert.ok(!journal.includes(secret));
});

test("a code spent behind a reset connection is asked for again, once GitHub refuses it", async () => {
  const github = await provider(
    "reset",
    recordings.convertManifest.codeRejected[0].answer,
  );
  const run = runWith(
    githubOperators({ fetch: github.fetch, now: () => NOW }),
    { target, manifestCode },
  );
  const status = await run.step();
  assert.deepEqual(run.acts(), [
    `convertManifest: ${DEFECT_TAG}`,
    "convertManifest: codeRejected",
  ]);
  assert.ok(status.status === "awaiting");
  assert.equal(status.request.operator, "registerApp");
});
