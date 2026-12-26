/* Answers of GitHub that look like one thing and mean another. All are made up. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import { githubOperators } from "../../src/server/kernel/github.js";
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
