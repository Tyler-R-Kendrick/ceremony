/** How far a step of the authorization code flow reads an answer without end. */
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

const operators = (fetch: typeof globalThis.fetch) =>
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
    scopes: [],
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
