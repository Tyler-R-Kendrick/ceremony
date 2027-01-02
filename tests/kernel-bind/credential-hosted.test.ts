/**
 * The flags of a deployment, `CEREMONY_KERNEL_API_KEY` and `CEREMONY_KERNEL_HTTP_BASIC`,
 * on the production factory with PostgreSQL and a signed-in person. Each is off unless it
 * is "1".
 *
 * The providers are the connectors somebody has approved whose operations need one
 * profile, of this kind. The check is the operation the reviewer has named as the
 * verifier, and a connector without one is none of them: nothing could say whether its
 * secret is good.
 *
 * The provider is a server on this machine. Its answers were recorded from no provider,
 * and every credential is made up.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { RunRecord } from "../../src/server/commands.js";
import { hostedHttp } from "../../src/server/hosted/http.js";
import {
  createHostedRuntime,
  hostedRunPolicy,
} from "../../src/server/hosted/runtime.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { teachingIdentityFixture } from "../fixtures/teaching-identity.js";
import {
  CANARY,
  collecting,
  flows,
  type Flow,
  RUNS_OF,
  secretOf,
} from "./credential-host.js";
import { alice, ORIGIN, type State } from "./host.js";

const FLAG_OF: Record<Flow, string> = {
  "api-key": "CEREMONY_KERNEL_API_KEY",
  "http-basic": "CEREMONY_KERNEL_HTTP_BASIC",
};
const origin = "http://127.0.0.1:4197";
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
} as const;

test("a flag that says neither on nor off stops the deployment", async () => {
  for (const name of Object.values(FLAG_OF)) {
    for (const flag of ["yes", "true", "2", " 1"]) {
      await assert.rejects(
        createHostedRuntime({ ...configured, [name]: flag }),
        /Missing or invalid hosted configuration/,
        `${name}=${flag}`,
      );
    }
  }
});

test("the policy of a deployment takes a run only where the flag of its flow is on", () => {
  for (const flow of flows) {
    const run: RunRecord = {
      id: "run",
      subjectId: alice.subjectId,
      sessionId: alice.sessionId,
      status: "active",
      provider: "binding",
      profile: flow,
      target: "https://api.example",
      origin: ORIGIN,
      environment: "test",
      configurationVersion: "v1",
      nodes: [],
      inputs: {},
    };
    const isKey = flow === "api-key";
    for (const [flags, takes] of [
      [{}, false],
      [{ kernelOAuth: true, kernelDevice: true }, false],
      [{ kernelApiKey: !isKey, kernelHttpBasic: isKey }, false],
      [{ kernelApiKey: isKey, kernelHttpBasic: !isKey }, true],
    ] as const) {
      const admits = hostedRunPolicy({
        origin: ORIGIN,
        tenancy: { accepts: () => true },
        ...flags,
      });
      assert.equal(admits(alice, run), takes, `${flow} ${inspected(flags)}`);
    }
  }
});

const inspected = (flags: object): string => JSON.stringify(flags);

test("a deployment connects an approved connector with a secret of the person where its flag is on, and only there", async (t) => {
  const database = await postgresFixture();
  t.after(() => database.close());
  const identity = await teachingIdentityFixture();
  t.after(() => identity.close());

  const good = {
    "api-key": secretOf("api-key"),
    "http-basic": secretOf("http-basic"),
  };
  const basic = Buffer.from(
    `${good["http-basic"]["username"]}:${good["http-basic"]["password"]}`,
  ).toString("base64");
  /** What was asked for, with each secret that came. */
  const calls: string[] = [];
  const provider = createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    const { authorization, "x-key": key } = request.headers;
    const isGood =
      key === good["api-key"]["key"] || authorization === `Basic ${basic}`;
    response.writeHead(isGood ? 200 : 401, {
      "content-type": "application/json",
    });
    response.end("{}");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const at = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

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
    const post = (address: string, body: unknown) =>
      ask(address, {
        method: "POST",
        headers: { ...json, cookie },
        body: JSON.stringify(body),
      });
    return {
      runtime,
      cookie,
      post,
      begin: (one: string, flow: Flow) =>
        post(RUNS_OF[flow], { provider: one }),
    };
  };

  /** Somebody imports a description with this scheme, and approves it. */
  const approve = async (
    { runtime }: Awaited<ReturnType<typeof deployed>>,
    title: string,
    scheme: object,
    verifier?: string,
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
    const operation = (operationId: string) => ({
      get: { operationId, responses: { "200": { description: "Yes" } } },
    });
    const imported = await service.import(actor, {
      kind: "upload",
      mediaType: "application/json",
      adapterId: "openapi-http",
      text: JSON.stringify({
        openapi: "3.1.0",
        info: { title, version: "1.0.0" },
        servers: [{ url: `${at}/v1` }],
        components: { securitySchemes: { secret: scheme } },
        security: [{ secret: [] }],
        paths: { "/items": operation("listItems"), "/me": operation("whoAmI") },
      }),
    });
    const { bindingRef } = await service.approveBinding(actor, {
      definitionRef: imported.definitions[0]!,
      adapterId: "openapi-http",
      approvals: {
        destinations: [at],
        operations: ["listItems", "whoAmI"],
        ...(verifier ? { verifier: { nativeId: verifier } } : {}),
      },
    });
    return bindingRef;
  };

  const off = await deployed({});
  const keyScheme = { type: "apiKey", in: "header", name: "X-Key" };
  const bindings: Record<Flow, string> = {
    "api-key": await approve(off, "Key", keyScheme, "whoAmI"),
    "http-basic": await approve(
      off,
      "Basic",
      { type: "http", scheme: "basic" },
      "whoAmI",
    ),
  };
  const unchecked = await approve(off, "Unchecked", keyScheme);
  // An empty value is what .env.example has, and no other flag is one of these.
  for (const flags of [
    {},
    { CEREMONY_KERNEL_API_KEY: "", CEREMONY_KERNEL_HTTP_BASIC: "" },
    { CEREMONY_KERNEL_API_KEY: "0", CEREMONY_KERNEL_HTTP_BASIC: "0" },
    { CEREMONY_KERNEL_OAUTH: "1", CEREMONY_KERNEL_CLIENT_CREDENTIALS: "1" },
  ]) {
    const still = await deployed(flags, off.cookie);
    for (const flow of flows) {
      const { status } = await still.begin(bindings[flow], flow);
      assert.equal(status, 404, `${flow} ${inspected(flags)}`);
    }
  }

  for (const flow of flows) {
    const on = await deployed({ [FLAG_OF[flow]]: "1" }, off.cookie);
    for (const each of flows) {
      // Neither the other routes, nor a connector of the other kind.
      if (each === flow) continue;
      assert.equal((await on.begin(bindings[each], each)).status, 404);
      assert.equal((await on.begin(bindings[each], flow)).status, 404);
    }
    assert.equal((await on.begin("nobody", flow)).status, 404);
    assert.equal((await on.begin(unchecked, flow)).status, 404);

    const response = await on.begin(bindings[flow], flow);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const begun = JSON.parse(text) as State;
    const { requestId } = collecting(begun);
    assert.deepEqual(calls, []);
    const answer = await on.post(`${RUNS_OF[flow]}/${begun.runId}/answer`, {
      requestId,
      action: "submit",
      fields: good[flow],
    });
    const said = await answer.text();
    assert.equal(answer.status, 200, said);
    assert.ok(!said.includes(CANARY));
    assert.equal((JSON.parse(said) as State).status, "success", said);
    // The operation the reviewer has named, and no other.
    assert.deepEqual(calls.splice(0), ["GET /v1/me"]);
  }
});
