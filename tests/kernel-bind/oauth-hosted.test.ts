/**
 * The flag of a deployment, `CEREMONY_KERNEL_OAUTH`, on the production factory
 * with PostgreSQL and a signed-in person. It is off unless it is "1". The
 * providers are the connectors somebody has approved: a run names the binding,
 * whose issuer policy, configuration and scopes it is under.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { hostedHttp } from "../../src/server/hosted/http.js";
import { createHostedRuntime } from "../../src/server/hosted/runtime.js";
import { KERNEL_OAUTH_RETURN } from "../../src/server/kernel/oauth-routes.js";
import { startAuthorizationServer } from "../connectors/doubles/authorization-server.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { teachingIdentityFixture } from "../fixtures/teaching-identity.js";
import { asked, type State } from "./host.js";
import { OAUTH_RUNS } from "./oauth-host.js";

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
  CEREMONY_CONNECTOR_CONFIGURATION: "CRM_CLIENT_ID,CRM_CLIENT_SECRET",
  CRM_CLIENT_ID: "crm-client",
  CRM_CLIENT_SECRET: "canaryClientSecret0123456789",
} as const;

test("a flag that says neither on nor off stops the deployment", async () => {
  for (const flag of ["yes", "true", "2", " 1"]) {
    await assert.rejects(
      createHostedRuntime({ ...configured, CEREMONY_KERNEL_OAUTH: flag }),
      /Missing or invalid hosted configuration/,
      flag,
    );
  }
});

/** Deployments on one database, with one connector that is approved. */
async function deployments(t: TestContext) {
  const database = await postgresFixture();
  t.after(() => database.close());
  const identity = await teachingIdentityFixture();
  t.after(() => identity.close());
  const crm = await startAuthorizationServer({
    clientId: configured.CRM_CLIENT_ID,
    clientSecret: configured.CRM_CLIENT_SECRET,
    redirectUris: [origin + KERNEL_OAUTH_RETURN],
    scopes: ["items.read"],
  });
  t.after(() => crm.close());
  const { user, password, host, port, database: name } = database.config;

  const deployed = async (
    flag: Readonly<Record<string, string>>,
    signedIn?: string,
  ) => {
    const runtime = await createHostedRuntime({
      ...configured,
      CEREMONY_DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${name}`,
      CEREMONY_OIDC_ISSUER: identity.issuer,
      ...flag,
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
      begin: (provider: string) =>
        ask(OAUTH_RUNS, {
          method: "POST",
          headers: { ...json, cookie },
          body: JSON.stringify({ provider }),
        }),
    };
  };

  /** Somebody imports a description of the provider, and approves it. */
  const approve = async ({
    runtime,
  }: Awaited<ReturnType<typeof deployed>>): Promise<string> => {
    const { service } = runtime.hosted.connectors!.runtime;
    const author = {
      tenantId: "tenant",
      subjectId: "author",
      sessionId: "author-session",
      actorKind: "human" as const,
      capabilities: ["executor", "author", "reviewer", "publisher"] as const,
    };
    const actor = { ...author, capabilities: [...author.capabilities] };
    const imported = await service.import(actor, {
      kind: "upload",
      mediaType: "application/json",
      adapterId: "openapi-http",
      text: JSON.stringify({
        openapi: "3.1.0",
        info: { title: "CRM", version: "1.0.0" },
        servers: [{ url: crm.origin }],
        components: {
          securitySchemes: {
            oauth: {
              type: "oauth2",
              flows: {
                authorizationCode: {
                  authorizationUrl: `${crm.origin}/authorize`,
                  tokenUrl: `${crm.origin}/token`,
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
        destinations: [crm.origin],
        operations: ["listItems"],
        oauth: {
          issuer: crm.issuer,
          allowLoopbackHttp: true,
          registration: {
            allowed: ["pre-registered"],
            clientIdConfiguration: "CRM_CLIENT_ID",
            clientSecretConfiguration: "CRM_CLIENT_SECRET",
          },
        },
        configuration: ["CRM_CLIENT_ID", "CRM_CLIENT_SECRET"],
      },
    });
    return bindingRef;
  };
  return { crm, deployed, approve };
}

test("a deployment connects an approved connector on the kernel where its flag is on, and only there", async (t) => {
  const { crm, deployed, approve } = await deployments(t);
  const off = await deployed({});
  const bindingRef = await approve(off);
  assert.equal((await off.begin(bindingRef)).status, 404);
  // An empty value is what .env.example has.
  for (const flag of ["", "0"]) {
    const still = await deployed({ CEREMONY_KERNEL_OAUTH: flag }, off.cookie);
    assert.equal((await still.begin(bindingRef)).status, 404, flag);
  }

  const on = await deployed({ CEREMONY_KERNEL_OAUTH: "1" }, off.cookie);
  assert.equal((await on.begin("nobody")).status, 404);
  const response = await on.begin(bindingRef);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const begun = JSON.parse(text) as State;
  asked(begun, "authorize");
  const run = `${OAUTH_RUNS}/${begun.runId}`;
  const sent = await on.get(`${run}/human`);
  assert.equal(sent.status, 303);
  const address = new URL(sent.headers.get("location") ?? "");
  assert.equal(address.searchParams.get("client_id"), "crm-client");
  // What the approved operations need, and no more.
  assert.equal(address.searchParams.get("scope"), "items.read");
  const back = await on.get(await crm.authorize(address.href));
  assert.equal(back.status, 303);
  const state = (await (await on.get(run)).json()) as State;
  assert.equal(state.status, "success");
  assert.equal(crm.counts.token, 1);
});
