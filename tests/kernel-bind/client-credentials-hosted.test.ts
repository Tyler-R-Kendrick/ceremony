/**
 * The flag of a deployment, `CEREMONY_KERNEL_CLIENT_CREDENTIALS`, on the production
 * factory with PostgreSQL and a signed-in person. It is off unless it is "1". The
 * providers are the connectors somebody has approved whose description has client
 * credentials, and a connector with another flow is none of them.
 *
 * A deployment has no flag for token exchange: it keeps no token of the person who is
 * signed in, so it has none to trade. An embedded host offers that flow itself.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { hostedHttp } from "../../src/server/hosted/http.js";
import { createHostedRuntime } from "../../src/server/hosted/runtime.js";
import { startAuthorizationServer } from "../connectors/doubles/authorization-server.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { teachingIdentityFixture } from "../fixtures/teaching-identity.js";
import { DEVICE_RUNS } from "./device-host.js";
import type { State } from "./host.js";
import { RUNS_OF } from "./machine-host.js";
import { OAUTH_RUNS } from "./oauth-host.js";

const RUNS = RUNS_OF["client-credentials"];
const origin = "http://127.0.0.1:4198";
const configured = {
  NODE_ENV: "test",
  CEREMONY_TEST_PROFILE: "true",
  CEREMONY_PUBLIC_ORIGIN: origin,
  // Nobody listens there.
  CEREMONY_DATABASE_URL: "postgresql://nobody:none@127.0.0.1:1/none",
  CEREMONY_VAULT_KEY: randomBytes(32).toString("hex"),
  CEREMONY_VAULT_KEY_ID: "test",
  CEREMONY_OIDC_ISSUER: "http://127.0.0.1:1",
  CEREMONY_OIDC_CLIENT_ID: "client",
  CEREMONY_TENANT_ID: "tenant",
  CEREMONY_CONFIGURATION_VERSION: "v1",
  CEREMONY_CONNECTOR_CONFIGURATION: "BATCH_CLIENT_ID,BATCH_CLIENT_SECRET",
  BATCH_CLIENT_ID: "batch-client",
  BATCH_CLIENT_SECRET: "canaryClientSecret0123456789",
} as const;

test("a flag that says neither on nor off stops the deployment", async () => {
  for (const flag of ["yes", "true", "2", " 1"]) {
    await assert.rejects(
      createHostedRuntime({
        ...configured,
        CEREMONY_KERNEL_CLIENT_CREDENTIALS: flag,
      }),
      /Missing or invalid hosted configuration/,
      flag,
    );
  }
});

test("a deployment connects an approved connector as the application where its flag is on, and only there", async (t) => {
  const database = await postgresFixture();
  t.after(() => database.close());
  const identity = await teachingIdentityFixture();
  t.after(() => identity.close());
  const batch = await startAuthorizationServer({
    clientId: configured.BATCH_CLIENT_ID,
    clientSecret: configured.BATCH_CLIENT_SECRET,
    scopes: ["items.read"],
    clientCredentials: true,
  });
  t.after(() => batch.close());
  const { user, password, host, port, database: name } = database.config;

  const deployed = async (
    flags: Readonly<Record<string, string>>,
    signedIn?: string,
  ) => {
    const runtime = await createHostedRuntime({
      ...configured,
      CEREMONY_DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${name}`,
      CEREMONY_OIDC_ISSUER: identity.issuer,
      ...flags,
    });
    t.after(() => runtime.store.close());
    const ask = (address: string, init?: RequestInit) =>
      hostedHttp(
        new Request(new URL(address, origin), init),
        runtime,
        async () => {},
      );
    const cookieOf = (response: Response) =>
      response.headers.getSetCookie()[0]!.split(";")[0]!;
    const json = { origin, "content-type": "application/json" };
    const signIn = async (): Promise<string> => {
      const login = await ask("/api/auth/login", {
        method: "POST",
        headers: json,
        body: "{}",
      });
      const { authorizationUrl } = (await login.json()) as {
        authorizationUrl: string;
      };
      const approved = await fetch(authorizationUrl, { redirect: "manual" });
      const done = await ask(approved.headers.get("location")!, {
        headers: { cookie: cookieOf(login) },
      });
      return cookieOf(done);
    };
    const cookie = signedIn ?? (await signIn());
    return {
      runtime,
      cookie,
      get: (address: string) => ask(address, { headers: { cookie } }),
      begin: (provider: string, runs = RUNS) =>
        ask(runs, {
          method: "POST",
          headers: { ...json, cookie },
          body: JSON.stringify({ provider }),
        }),
    };
  };

  /** Somebody imports a description with this flow, and approves it. */
  const approve = async (
    { runtime }: Awaited<ReturnType<typeof deployed>>,
    flow: "clientCredentials" | "authorizationCode",
  ): Promise<string> => {
    const { service } = runtime.hosted.connectors!.runtime;
    const capabilities = ["executor", "author", "reviewer", "publisher"];
    const actor = {
      tenantId: "tenant",
      subjectId: "author",
      sessionId: "author-session",
      actorKind: "human",
      capabilities,
    } as Parameters<typeof service.import>[0];
    const imported = await service.import(actor, {
      kind: "upload",
      mediaType: "application/json",
      adapterId: "openapi-http",
      text: JSON.stringify({
        openapi: "3.1.0",
        info: { title: flow, version: "1.0.0" },
        servers: [{ url: batch.origin }],
        components: {
          securitySchemes: {
            oauth: {
              type: "oauth2",
              flows: {
                [flow]: {
                  ...(flow === "authorizationCode"
                    ? { authorizationUrl: `${batch.origin}/authorize` }
                    : {}),
                  tokenUrl: `${batch.origin}/token`,
                  scopes: { "items.read": "Read", "items.write": "Write" },
                },
              },
            },
          },
        },
        security: [{ oauth: ["items.read"] }],
        paths: {
          "/items": {
            get: {
              operationId: "listItems",
              responses: { "200": { description: "Items" } },
            },
          },
        },
      }),
    });
    const { bindingRef } = await service.approveBinding(actor, {
      definitionRef: imported.definitions[0]!,
      adapterId: "openapi-http",
      approvals: {
        destinations: [batch.origin],
        operations: ["listItems"],
        oauth: {
          issuer: batch.issuer,
          allowLoopbackHttp: true,
          registration: {
            allowed: ["pre-registered"],
            clientIdConfiguration: "BATCH_CLIENT_ID",
            clientSecretConfiguration: "BATCH_CLIENT_SECRET",
          },
        },
        configuration: ["BATCH_CLIENT_ID", "BATCH_CLIENT_SECRET"],
      },
    });
    return bindingRef;
  };

  const off = await deployed({});
  const asItself = await approve(off, "clientCredentials");
  const byBrowser = await approve(off, "authorizationCode");
  assert.equal((await off.begin(asItself)).status, 404);
  // An empty value is what .env.example has, and the other flags are not this one.
  for (const flags of [
    { CEREMONY_KERNEL_CLIENT_CREDENTIALS: "" },
    { CEREMONY_KERNEL_CLIENT_CREDENTIALS: "0" },
    { CEREMONY_KERNEL_OAUTH: "1", CEREMONY_KERNEL_DEVICE: "1" },
  ]) {
    const still = await deployed(flags, off.cookie);
    const what = JSON.stringify(flags);
    assert.equal((await still.begin(asItself)).status, 404, what);
  }

  const on = await deployed(
    {
      CEREMONY_KERNEL_CLIENT_CREDENTIALS: "1",
      CEREMONY_KERNEL_DEVICE: "1",
      CEREMONY_KERNEL_OAUTH: "1",
    },
    off.cookie,
  );
  assert.equal((await on.begin("nobody")).status, 404);
  assert.equal((await on.begin(byBrowser)).status, 404);
  assert.equal((await on.begin(asItself, OAUTH_RUNS)).status, 404);
  assert.equal((await on.begin(asItself, DEVICE_RUNS)).status, 404);
  assert.equal(batch.counts.token, 0);

  const alone = await deployed(
    { CEREMONY_KERNEL_CLIENT_CREDENTIALS: "1" },
    off.cookie,
  );
  const response = await alone.begin(asItself);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const begun = JSON.parse(text) as State;
  assert.equal(begun.status, "success", text);
  const run = await alone.get(`${RUNS}/${begun.runId}`);
  assert.equal(((await run.json()) as State).status, "success");
  // What the approved operations need, and no more. The deployment that began
  // later has the same token.
  assert.equal(
    ((await (await on.begin(asItself)).json()) as State).status,
    "success",
  );
  assert.equal(batch.tokenRequests.length, 1);
  assert.equal(batch.tokenRequests[0]?.grantType, "client_credentials");
  assert.equal(batch.tokenRequests[0]?.parameters["scope"], "items.read");
});
