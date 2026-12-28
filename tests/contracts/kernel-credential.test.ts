/*
 * What the one machine step of the two flows with a secret of the person, an API key
 * or a username and password, makes of an answer from a provider, and what a look at
 * the secret that is held makes of the same answers.
 *
 * The step is a GET, so where nobody can say what came of it the provider is
 * unavailable, and it is asked again.
 *
 * No answer here was recorded from a provider: each is written from RFC 9110 (9.2.1,
 * 10.2.3, 15.5.2, 15.5.4 and 15.6.4), RFC 6585 (4) and RFC 7617 (2). The step is the
 * production one and the answers come over real HTTP from a server on this machine;
 * only the origin of a request is changed. Every credential is made up.
 */
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { inspect } from "node:util";
import { apiKey, httpBasic } from "../../src/kernel/flows/catalog.js";
import { DEFECT_TAG, LEASE_MS } from "../../src/kernel/index.js";
import {
  apiKeyAdapters,
  httpBasicAdapters,
  type ApiKeyCalls,
} from "../../src/server/kernel/credential.js";

const CHECK = "https://provider.example/v1/me";
/** The host's clock. It stands still, so a rest is an exact number. */
const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

const flows = ["apiKey", "httpBasic"] as const;
type Flow = (typeof flows)[number];
type Secret = Readonly<Record<string, string>>;
const entered: Record<Flow, Secret> = {
  apiKey: { key: "canaryKey+0123/456789==" },
  // A password may have a colon and any letter (RFC 7617, section 2).
  httpBasic: { username: "canaryUser", password: "canary:Pässword €" },
};
const basicOf = ({ username, password }: Secret): string =>
  Buffer.from(`${username}:${password}`, "utf8").toString("base64");
/** Text that may be in the credential a step hands on and nowhere else. */
const secrets = [
  ...Object.values(entered.apiKey),
  ...Object.values(entered.httpBasic),
  basicOf(entered.httpBasic),
];

interface Reply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}
type Answer =
  | Reply
  /** The request arrives and nothing is ever sent back. */
  | "silent"
  /** The answer begins, and its body never ends. */
  | "stalled"
  /** The connection is reset once the request has arrived. */
  | "reset"
  /** Nobody listens, so the request never leaves. */
  | "refused";

interface Said {
  /** What the provider is saying. */
  readonly saying: string;
  readonly answer: Answer;
  /** How long the provider asked to be left alone, if it said. */
  readonly rest?: number;
}

/** A provider may repeat what it was sent, to a page or in a header. */
const repeats = secrets.join(" ");

/** Every outcome of the step, for both flows. */
const answers: Readonly<Record<string, readonly [Said, ...Said[]]>> = {
  accepted: [
    { saying: "this is who you are", answer: { status: 200, body: "{}" } },
    { saying: "yes, and no more", answer: { status: 204 } },
    // Its status has said all there is to know.
    { saying: "yes, and then a body that never ends", answer: "stalled" },
  ],
  rejected: [
    {
      saying: "nobody is known by this secret",
      answer: {
        status: 401,
        headers: { "www-authenticate": 'Basic realm="api"' },
        body: repeats,
      },
    },
  ],
  notAllowed: [
    {
      saying: "the holder is known, and may not do this",
      answer: { status: 403, body: repeats },
    },
  ],
  rateLimited: [
    {
      saying: "wait for some seconds",
      answer: { status: 429, headers: { "retry-after": "60" } },
      rest: 60_000,
    },
    {
      saying: "wait until a moment",
      answer: {
        status: 429,
        headers: { "retry-after": new Date(NOW + 90_000).toUTCString() },
      },
      rest: 90_000,
    },
    {
      saying: "too many requests, and not for how long",
      answer: { status: 429, body: repeats },
    },
  ],
  unavailable: [
    {
      saying: "it takes no requests for two minutes",
      answer: { status: 503, headers: { "retry-after": "120" } },
      rest: 120_000,
    },
    { saying: "it has a fault", answer: { status: 500, body: repeats } },
    { saying: "somebody in between has a fault", answer: { status: 502 } },
    { saying: "nothing: the connection was refused", answer: "refused" },
    { saying: "nothing, ever", answer: "silent" },
    { saying: "nothing: the connection was reset", answer: "reset" },
  ],
};

/** What no declared outcome says. None of it is a yes. */
const undeclared: readonly Said[] = [
  {
    // Many a site sends whoever is not signed in to a page to sign in.
    saying: "the call has moved",
    answer: { status: 302, headers: { location: "/elsewhere" } },
  },
  {
    saying: "the call has moved, with whatever it carries",
    answer: { status: 307, headers: { location: "/elsewhere" } },
  },
  { saying: "it is no such request", answer: { status: 400, body: repeats } },
  { saying: "there is nothing here", answer: { status: 404, body: repeats } },
];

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
  if (answer === "stalled") {
    response.writeHead(200, { "content-length": "1000" });
    response.write("{");
    return;
  }
  response.writeHead(answer.status, {
    "content-type": "application/json",
    ...answer.headers,
  });
  response.end(answer.body);
}

interface Asked {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

/**
 * A server that gives this answer, and a fetch that sends to it what is meant for the
 * provider. `asked` has what the step tried to send, `arrived` how much of it came in,
 * and `left` settles when the first asker has hung up.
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
    asked.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: await request.clone().text(),
    });
    return fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
      method: request.method,
      headers: request.headers,
      redirect: request.redirect,
      signal: request.signal,
    });
  };
  return { asked, arrived: () => arrived, left, fetch: send };
}

const usual: ApiKeyCalls = {
  check: CHECK,
  placement: { in: "header", name: "x-api-key" },
  now: () => NOW,
};

type Ended =
  | {
      readonly outcome: string;
      readonly values?: Readonly<Record<string, unknown>>;
      readonly retryAfter?: number;
    }
  | { readonly outcome: typeof DEFECT_TAG; readonly error: unknown };

/** One call of the step, as the runner makes it. */
async function verify(
  flow: Flow,
  calls: ApiKeyCalls,
  secret: Secret = entered[flow],
): Promise<Ended> {
  try {
    const { operators } =
      flow === "apiKey" ? apiKeyAdapters(calls) : httpBasicAdapters(calls);
    return await operators.verify({
      values: { entered: secret },
      attempt: 1,
      idempotencyKey: "run-1:verify:0",
    });
  } catch (error) {
    return { outcome: DEFECT_TAG, error };
  }
}

/** A look at the credential, or what it rejects with. */
async function look(flow: Flow, calls: ApiKeyCalls): Promise<unknown> {
  const { probes } =
    flow === "apiKey" ? apiKeyAdapters(calls) : httpBasicAdapters(calls);
  try {
    return await probes.credential({
      read: async (fact) => (fact === "credential" ? entered[flow] : undefined),
    });
  } catch (error) {
    return { error };
  }
}

/** Answers that never come are given little time. Any other has the default. */
const limit = (answer: Answer) => (answer === "silent" ? { limitMs: 300 } : {});

async function play(
  flow: Flow,
  answer: Answer,
  more: Partial<ApiKeyCalls> = {},
  secret?: Secret,
) {
  const there = await provider(answer);
  const calls = { ...usual, ...limit(answer), ...more, fetch: there.fetch };
  return { ended: await verify(flow, calls, secret), ...there };
}

test("every outcome of the step has an answer, and every answer an outcome", () => {
  for (const { operators } of [apiKey, httpBasic]) {
    assert.deepEqual(
      Object.keys(answers).sort(),
      Object.keys(operators.verify.outcomes).sort(),
    );
  }
  for (const adapters of [apiKeyAdapters(usual), httpBasicAdapters(usual)]) {
    assert.deepEqual(Object.keys(adapters.operators), ["verify"]);
    assert.deepEqual(Object.keys(adapters.probes), ["credential"]);
  }
});

for (const flow of flows) {
  for (const [outcome, some] of Object.entries(answers)) {
    for (const { saying, answer, rest } of some) {
      test(`${flow} is ${outcome} when the provider says: ${saying}`, async () => {
        const { ended, asked } = await play(flow, answer);
        assert.equal(ended.outcome, outcome, inspect(ended));
        assert.equal(asked.length, 1, "a step is one request");
        assert.ok(!("error" in ended));
        assert.deepEqual(
          ended.values,
          outcome === "accepted" ? { credential: entered[flow] } : undefined,
        );
        if (rest === undefined) {
          assert.ok(!((ended.retryAfter ?? 0) > 0), "it named no rest");
        } else {
          assert.equal(ended.retryAfter, rest);
        }
      });
    }
  }

  for (const { saying, answer } of undeclared) {
    test(`${flow} makes nothing when the provider says: ${saying}`, async () => {
      const { ended, asked, arrived } = await play(flow, answer);
      assert.equal(ended.outcome, DEFECT_TAG, inspect(ended));
      assert.equal(asked.length, 1, "a step is one request");
      assert.equal(arrived(), 1, "no redirect is followed");
    });
  }

  test(`${flow}: a look at what is held says no only where the provider does`, async () => {
    const held = { held: true, value: entered[flow] };
    const isOf: Readonly<Record<string, unknown>> = {
      accepted: held,
      rejected: { held: false },
      // Its holder is of no use here, and another one may be.
      notAllowed: { held: false },
    };
    const every = [
      ...Object.entries(answers).flatMap(([outcome, some]) =>
        some.map((said) => ({ ...said, is: isOf[outcome] })),
      ),
      ...undeclared.map((said) => ({ ...said, is: undefined })),
    ];
    for (const { saying, answer, is } of every) {
      const there = await provider(answer);
      const calls = { ...usual, ...limit(answer), fetch: there.fetch };
      const seen = await look(flow, calls);
      assert.equal(there.asked.length, 1, saying);
      if (is === undefined) {
        assert.ok(
          typeof seen === "object" && seen !== null && "error" in seen,
          `${saying}: ${inspect(seen)}`,
        );
      } else {
        assert.deepEqual(seen, is, saying);
      }
    }
  });

  test(`${flow}: where nothing is held nobody is asked`, async () => {
    const there = await provider({ status: 200 });
    const calls = { ...usual, fetch: there.fetch };
    const { probes } =
      flow === "apiKey" ? apiKeyAdapters(calls) : httpBasicAdapters(calls);
    assert.deepEqual(await probes.credential({ read: async () => undefined }), {
      held: false,
    });
    assert.equal(there.asked.length, 0);
  });

  test(`${flow}: a secret is sent nowhere without https, but to this machine where the host says so`, async () => {
    for (const [check, allowLoopbackHttp, isAsked] of [
      ["http://provider.example/v1/me", undefined, false],
      ["http://provider.example/v1/me", true, false],
      ["http://127.0.0.1:4000/v1/me", undefined, false],
      ["http://127.0.0.1:4000/v1/me", true, true],
    ] as const) {
      const { ended, asked } = await play(
        flow,
        { status: 200 },
        { check, allowLoopbackHttp },
      );
      const what = `${check} ${allowLoopbackHttp}`;
      assert.equal(asked.length, isAsked ? 1 : 0, what);
      assert.equal(ended.outcome, isAsked ? "accepted" : DEFECT_TAG, what);
    }
  });

  test(`${flow}: a step that is not answered hangs up and ends by itself, well before a lease does`, async () => {
    const there = await provider("silent");
    const began = performance.now();
    const { outcome } = await Promise.race([
      // No limit is given, so this is the one every host gets.
      verify(flow, { ...usual, fetch: there.fetch }),
      new Promise<{ outcome: string }>((resolve) =>
        setTimeout(resolve, LEASE_MS / 2, { outcome: "still out" }).unref(),
      ),
    ]);
    assert.equal(outcome, "unavailable");
    assert.ok(performance.now() - began < LEASE_MS / 2);
    assert.equal(there.arrived(), 1);
    await there.left;
  });
}

/** What a request has of its own, but for what every fetch sends. */
const own = (headers: Headers): Record<string, string> =>
  Object.fromEntries(
    [...headers].filter(
      ([name]) => !["accept", "user-agent"].includes(name.toLowerCase()),
    ),
  );

test("a key is sent where the provider wants it, once, and nothing else with it", async () => {
  const { key = "" } = entered.apiKey;
  for (const [placement, headers, url] of [
    [{ in: "header", name: "X-Api-Key" }, { "x-api-key": key }, CHECK],
    [
      { in: "header", name: "Authorization", prefix: "Bearer " },
      { authorization: `Bearer ${key}` },
      CHECK,
    ],
    [
      { in: "query", name: "api key" },
      {},
      `${CHECK}?${new URLSearchParams({ "api key": key })}`,
    ],
  ] as const) {
    const { asked } = await play("apiKey", { status: 200 }, { placement });
    assert.equal(asked.length, 1);
    const [request] = asked as [Asked];
    assert.equal(`${request.method} ${request.url}`, `GET ${url}`);
    assert.deepEqual(own(request.headers), headers);
    assert.equal(request.body, "");
  }
});

test("a key in the query leaves the rest of the address as the host has it", async () => {
  const { asked } = await play(
    "apiKey",
    { status: 200 },
    {
      check: `${CHECK}?fields=id&fields=name`,
      placement: { in: "query", name: "key" },
    },
  );
  const { searchParams } = new URL(asked[0]?.url ?? CHECK);
  assert.deepEqual(searchParams.getAll("fields"), ["id", "name"]);
  assert.deepEqual(searchParams.getAll("key"), [entered.apiKey["key"]]);
});

test("a username and a password are sent as RFC 7617 has it, in UTF-8", async () => {
  const { asked } = await play("httpBasic", { status: 200 });
  assert.equal(asked.length, 1);
  const [request] = asked as [Asked];
  assert.equal(`${request.method} ${request.url}`, `GET ${CHECK}`);
  assert.deepEqual(own(request.headers), {
    authorization: `Basic ${basicOf(entered.httpBasic)}`,
  });
});

/** Written into a header each of these would end it, or be refused by `fetch`. */
const unsendable = [
  "canaryBroken\r\nx-admin: 1",
  "canaryBroken\0",
  "canaryBroken€",
];

test("a key that no header can have is refused without a request", async () => {
  for (const key of unsendable) {
    for (const prefix of [undefined, "Bearer "]) {
      const { ended, asked } = await play(
        "apiKey",
        { status: 200 },
        { placement: { in: "header", name: "x-api-key", prefix } },
        { key },
      );
      assert.equal(ended.outcome, "rejected", JSON.stringify(key));
      assert.equal(asked.length, 0);
    }
  }
});

test("nothing that is said of a failure, or written to the console, has a secret in it", async (t: TestContext) => {
  const written: unknown[] = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, method, (...said: unknown[]) => {
      written.push(...said);
    });
  }
  const seen = { depth: Infinity, showHidden: true, maxStringLength: null };
  const check = (said: unknown, what: string): void => {
    const text = [said, ...written].map((each) => inspect(each, seen)).join();
    for (const secret of [...secrets, "canaryBroken"]) {
      assert.ok(!text.includes(secret), `${what} says ${secret.slice(0, 9)}`);
      const encoded = encodeURIComponent(secret);
      assert.ok(!text.includes(encoded), `${what} says ${secret.slice(0, 9)}`);
    }
  };
  let requests = 0;
  const inQuery = { placement: { in: "query", name: "key" } } as const;
  for (const flow of flows) {
    for (const { saying, answer } of [
      ...Object.values(answers).flat(),
      ...undeclared,
    ]) {
      for (const more of flow === "apiKey" ? [{}, inQuery] : [{}]) {
        const { ended, asked, fetch: send } = await play(flow, answer, more);
        requests += asked.length;
        const { values: _values, ...rest } = ended as { values?: unknown };
        check(rest, saying);
        const probed = await look(flow, {
          ...usual,
          ...limit(answer),
          ...more,
          fetch: send,
        });
        const { value: _value, ...found } = probed as { value?: unknown };
        check(found, saying);
      }
    }
  }
  for (const key of unsendable) {
    check((await play("apiKey", { status: 200 }, {}, { key })).ended, "a key");
  }
  // A fetch of the host may say what it was asked for.
  for (const flow of flows) {
    const loud: typeof fetch = async (input, init) => {
      const { url, headers } = new Request(input, init);
      throw new Error(`cannot ask ${url} ${JSON.stringify([...headers])}`);
    };
    const calls = { ...usual, ...inQuery, fetch: loud };
    check(await verify(flow, calls), "a loud fetch");
    check(await look(flow, calls), "a loud fetch");
  }
  const every = Object.values(answers).flat().length + undeclared.length;
  assert.equal(requests, 3 * every, "every answer was given");
});
