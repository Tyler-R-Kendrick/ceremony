/**
 * What the steps of the authorization code flow make of an answer: how far they
 * read one without end, and what they state of its scopes and its rest.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as oauth from "oauth4webapi";
import { MAX_RESPONSE_BYTES } from "../../src/server/connectors/auth/response-bound.js";
import { oauthOperators } from "../../src/server/kernel/oauth.js";
import {
  assertReadUnder,
  endlessFetch,
} from "../connectors/doubles/endless-body.js";

const issuer = "https://provider.example";
const redirectUri = "https://ceremony.example/api/v1/kernel/oauth/return";
const context = { attempt: 1, idempotencyKey: "run-1" };

const operators = (
  fetch: typeof globalThis.fetch,
  scopes: readonly string[] = [],
) =>
  oauthOperators({
    server: {
      issuer,
      metadata: {
        issuer,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        token_endpoint_auth_methods_supported: ["none"],
      },
      source: "configured",
      discovery: { state: "disabled", issuer },
      refused: [],
      allowLoopbackHttp: false,
    },
    clients: {
      held: async () => ({
        profile: "pre-registered",
        source: "configuration",
        client: { client_id: "client" },
        method: "none",
        redirectUri,
        authentication: () => oauth.None(),
      }),
      keep: async () => {},
    },
    redirectUri,
    scopes,
    fetch,
  });

test("a refresh reads an answer that never ends only as far as an answer may go", async () => {
  const seen = { pulled: 0 };
  const { refresh } = operators(
    endlessFetch(seen, [
      "src/server/kernel/oauth.ts#trade",
      "src/server/kernel/oauth.ts#answered",
    ]),
  );
  assert.deepEqual(
    await refresh({
      ...context,
      values: { client: { clientId: "client" }, refreshToken: "refresh" },
    }),
    { outcome: "timedOut" },
  );
  assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, "refresh");
});

test("a registration reads an answer that never ends only as far as an answer may go", async () => {
  const seen = { pulled: 0 };
  const { registerClient } = operators(
    endlessFetch(seen, [
      "src/server/kernel/oauth.ts#registerClient",
      "src/server/kernel/oauth.ts#answered",
    ]),
  );
  assert.deepEqual(await registerClient({ ...context, values: {} }), {
    outcome: "timedOut",
  });
  assertReadUnder(assert, seen, MAX_RESPONSE_BYTES, "registerClient");
});

/** The operators of a client that asks for these scopes, and what it is told. */
const told = (scopes: readonly string[], answer: object) =>
  operators(async () => Response.json(answer), scopes);
const tokens = {
  access_token: "access",
  refresh_token: "next",
  token_type: "Bearer",
  expires_in: 3600,
};

test("offline_access that a provider leaves out of its answer is there where the host may refresh", async () => {
  const asked = ["offline_access", "User.Read"];
  const calls = {
    exchangeCode: (on: ReturnType<typeof told>) =>
      on.exchangeCode({
        ...context,
        values: {
          client: { clientId: "client" },
          authorizationCode: { code: "code", verifier: "verifier" },
        },
      }),
    refresh: (on: ReturnType<typeof told>) =>
      on.refresh({
        ...context,
        values: { client: { clientId: "client" }, refreshToken: "refresh" },
      }),
  };
  for (const [step, call] of Object.entries(calls)) {
    const scopeOf = async (scopes: readonly string[], scope?: string) => {
      const given = await call(
        told(scopes, { ...tokens, ...(scope === undefined ? {} : { scope }) }),
      );
      assert.ok("values" in given, step);
      return given.values.accessToken.scope;
    };
    assert.equal(
      await scopeOf(asked, "User.Read"),
      "User.Read offline_access",
      step,
    );
    // Nothing else is made up, and what the answer says stays.
    assert.equal(await scopeOf(asked, "openid"), "openid offline_access");
    assert.equal(await scopeOf(["User.Read"], "User.Read"), "User.Read");
    assert.equal(
      await scopeOf(asked, "offline_access User.Read"),
      "offline_access User.Read",
    );
    assert.equal(await scopeOf(asked), undefined);
  }
});

test("no rest that a provider asks for is longer than a day", async () => {
  const { refresh } = operators(
    async () =>
      new Response(null, {
        status: 429,
        headers: { "retry-after": "1798848000" },
      }),
  );
  assert.deepEqual(
    await refresh({
      ...context,
      values: { client: { clientId: "client" }, refreshToken: "refresh" },
    }),
    { outcome: "rateLimited", retryAfter: 24 * 60 * 60_000 },
  );
});
