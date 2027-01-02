/* Answers of GitHub that look like one thing and mean another. All are made up. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { inspect } from "node:util";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import {
  type GitHubCalls,
  githubOperators,
  type GitHubOperators,
} from "../../src/server/kernel/github.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const app = { appId: 42, slug: "ceremony-kernel-test", privateKey };
const context = { attempt: 1, idempotencyKey: "run-1" };

const mint = (answer: () => Promise<Response>) =>
  githubOperators({ fetch: answer }).mintToken({
    ...context,
    values: { app, installation: { installationId: 7 } },
  });

const refused = (message: string, headers: Record<string, string>) =>
  mint(async () => Response.json({ message }, { status: 403, headers }));

test("a secondary limit that only its message names is a rate limit without a rest", async () => {
  assert.deepEqual(
    await refused("You have exceeded a secondary rate limit.", {
      "x-ratelimit-remaining": "4990",
      "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 3600),
    }),
    { outcome: "rateLimited" },
  );
});

test("a suspended installation is gone, also with the last of the budget", async () => {
  assert.deepEqual(
    await refused("This installation has been suspended", {
      "x-ratelimit-remaining": "0",
    }),
    { outcome: "installationGone" },
  );
});

test("a refusal for another reason is no declared outcome", async () => {
  await assert.rejects(refused("Something else", {}), /mintToken: .*403/);
});

const failing = (cause: unknown) => async (): Promise<Response> => {
  throw new TypeError("fetch failed", { cause });
};
const failure = (code: string, syscall?: string) =>
  Object.assign(new Error(code), { code, syscall });

test("only a failure before there is a connection says that nothing was sent", async () => {
  const connect = failure("ECONNREFUSED", "connect");
  for (const cause of [
    connect,
    new AggregateError([connect, failure("ENETUNREACH", "connect")]),
    failure("ENOTFOUND", "getaddrinfo"),
    failure("UND_ERR_CONNECT_TIMEOUT"),
  ]) {
    assert.deepEqual(await mint(failing(cause)), { outcome: "unavailable" });
  }
  for (const cause of [
    failure("ECONNRESET", "read"),
    failure("EHOSTUNREACH", "read"),
    new AggregateError([connect, failure("ECONNRESET", "read")]),
    new AggregateError([]),
    undefined,
  ]) {
    await assert.rejects(mint(failing(cause)), /the connection to GitHub/);
  }
});

test("an app without a client id and secret asks for no user token", async () => {
  let asked = 0;
  const operators = githubOperators({
    fetch: async () => {
      asked += 1;
      return Response.json({});
    },
  });
  assert.deepEqual(
    await operators.exchangeUserGrant({
      ...context,
      values: { app, userGrant: "code" },
    }),
    { outcome: "appRejected" },
  );
  assert.deepEqual(
    await operators.refreshUserToken({
      ...context,
      values: { app, userRefresh: "refresh" },
    }),
    { outcome: "appRejected" },
  );
  assert.equal(asked, 0);
});

test("an answer that never ends is read only as far as an answer may go", async () => {
  const seen = { pulled: 0 };
  const operators = githubOperators({
    fetch: endlessFetch(seen, ["src/server/kernel/github.ts#answered"]),
  });
  assert.deepEqual(
    await operators.mintToken({
      ...context,
      values: { app, installation: { installationId: 7 } },
    }),
    { outcome: "timedOut" },
  );
  assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, "mintToken");
});

test("a step ends in its time although the fetch does not heed the signal", async () => {
  const operators = githubOperators({
    fetch: () => new Promise<Response>(() => {}),
    limitMs: 20,
  });
  assert.deepEqual(
    await operators.mintToken({
      ...context,
      values: { app, installation: { installationId: 7 } },
    }),
    { outcome: "timedOut" },
  );
});

const userApp = { ...app, clientId: "client", clientSecret: "canarySecret" };
const target = { login: "octo-org", kind: "Organization" as const };

/** Each step, asked once with a fetch and a clock of the test's own. */
const steps: Readonly<
  Record<
    keyof GitHubOperators,
    (calls: GitHubCalls) => Promise<{ readonly outcome: string }>
  >
> = {
  adoptConfiguredApp: (calls) =>
    githubOperators(calls).adoptConfiguredApp({
      ...context,
      values: { target, appConfig: userApp },
    }),
  convertManifest: (calls) =>
    githubOperators(calls).convertManifest({
      ...context,
      values: { target, manifestCode: "canaryCode" },
    }),
  mintToken: (calls) =>
    githubOperators(calls).mintToken({
      ...context,
      values: { app: userApp, installation: { installationId: 7 } },
    }),
  exchangeUserGrant: (calls) =>
    githubOperators(calls).exchangeUserGrant({
      ...context,
      values: { app: userApp, userGrant: "canaryGrant" },
    }),
  refreshUserToken: (calls) =>
    githubOperators(calls).refreshUserToken({
      ...context,
      values: { app: userApp, userRefresh: "canaryRefresh" },
    }),
};

/** One body that has the shape every step takes for success. */
const success = {
  id: userApp.appId,
  slug: userApp.slug,
  owner: { login: target.login },
  permissions: { contents: "read" },
  pem: privateKey,
  client_id: userApp.clientId,
  client_secret: userApp.clientSecret,
  token: "canaryToken",
  expires_at: "2030-01-01T00:00:00Z",
  access_token: "canaryAccess",
  expires_in: 28_800,
  refresh_token: "canaryNextRefresh",
};
const succeeded = {
  adoptConfiguredApp: "adopted",
  convertManifest: "converted",
  mintToken: "minted",
  exchangeUserGrant: "exchanged",
  refreshUserToken: "refreshed",
};

for (const step of Object.keys(steps) as (keyof typeof steps)[]) {
  const ask = steps[step];
  const now = () => 1_900_000_000_000;
  const forbidden = (headers: Record<string, string>) =>
    ask({
      now,
      fetch: async () =>
        Response.json({ message: "Forbidden" }, { status: 403, headers }),
    });

  test(`${step}: a used-up budget is a rate limit, whatever the message says`, async () => {
    assert.deepEqual(
      await forbidden({
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(now() / 1000 + 90),
      }),
      { outcome: "rateLimited", retryAfter: 90_000 },
    );
  });

  test(`${step}: seconds to wait are a rate limit, whatever the message says`, async () => {
    assert.deepEqual(
      await forbidden({ "x-ratelimit-remaining": "4990", "retry-after": "60" }),
      { outcome: "rateLimited", retryAfter: 60_000 },
    );
  });

  test(`${step}: no rest is longer than a day`, async () => {
    for (const headers of [
      { "retry-after": "1798848000" },
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "99999999999" },
    ]) {
      assert.deepEqual(await forbidden(headers), {
        outcome: "rateLimited",
        retryAfter: 24 * 60 * 60_000,
      });
    }
  });

  test(`${step}: a rest that is over is not handed on`, async () => {
    for (const headers of [
      { "retry-after": "0" },
      {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(now() / 1000 - 5),
      },
    ]) {
      assert.deepEqual(await forbidden(headers), { outcome: "rateLimited" });
    }
  });

  test(`${step}: a body that looks like success is none under a failing status`, async () => {
    const answer = (status: number) =>
      ask({ now, fetch: async () => Response.json(success, { status }) });
    assert.equal((await answer(200)).outcome, succeeded[step]);
    await assert.rejects(answer(400), new RegExp(`${step}: .*400`));
  });

  test(`${step}: a failed connection is told without what it carried`, async () => {
    const leak = failure("ECONNRESET canaryLeak", "read");
    await assert.rejects(ask({ now, fetch: failing(leak) }), (error) => {
      assert.match(String(error), /the connection to GitHub failed/);
      assert.doesNotMatch(inspect(error, { depth: null }), /canary/);
      return true;
    });
  });
}

test("a code that is a way out of the path is refused and never sent", async () => {
  let asked = 0;
  const operators = githubOperators({
    fetch: async () => {
      asked += 1;
      return Response.json(success);
    },
  });
  for (const manifestCode of [".", ".."]) {
    assert.deepEqual(
      await operators.convertManifest({
        ...context,
        values: { target, manifestCode },
      }),
      { outcome: "codeRejected" },
    );
  }
  assert.equal(asked, 0);
});

test("a token pair's life is counted from before it was asked for", async () => {
  const began = 1_900_000_000_000;
  for (const step of ["exchangeUserGrant", "refreshUserToken"] as const) {
    let clock = began;
    const result = await steps[step]({
      now: () => clock,
      fetch: async () => {
        clock += 9_000;
        return Response.json(success);
      },
    });
    assert.deepEqual(result, {
      outcome: succeeded[step],
      values: {
        userToken: {
          token: success.access_token,
          expiresAt: new Date(began + 28_800_000).toISOString(),
        },
        userRefresh: success.refresh_token,
      },
    });
  }
});
