/** Which approved connectors the authorization code flow on the kernel is for. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import type { ConnectorAction } from "../../src/server/connectors/commands/policy.js";
import { createConnectorRuntime } from "../../src/server/connectors/runtime.js";
import type { RunRecord } from "../../src/server/commands.js";
import { hostedRunPolicy } from "../../src/server/hosted/runtime.js";
import { bindingProviders } from "../../src/server/kernel/oauth-bindings.js";
import { SQLiteCeremonyStore } from "../../src/server/persistence/index.js";
import { alice, ORIGIN } from "./host.js";

const API = "http://127.0.0.1:1";
const author: ActorContext = {
  ...alice,
  subjectId: "author",
  sessionId: "author-session",
  capabilities: ["executor", "author", "reviewer", "publisher"],
};

/** A connector that is approved, and the providers a host has of it. */
async function approved(t: TestContext) {
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => store.close());
  const refused = new Set<ConnectorAction>();
  const owners = { allowed: true };
  const configured = { revision: "v1" };
  const runtime = createConnectorRuntime({
    origin: ORIGIN,
    store,
    network: {
      mode: "loopback-fixture",
      maxRedirects: 0,
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5000,
    },
    configuration: () => ({
      read: async (name) => (name === "CLIENT_ID" ? "client" : "other"),
      present: async (names) => new Set(names),
      revision: async () => configured.revision,
    }),
    policy: (base) => ({
      ...base,
      allowOwnerKind: (...asked) =>
        owners.allowed && base.allowOwnerKind(...asked),
      authorize: (actor, subject, action) =>
        !refused.has(action) && base.authorize(actor, subject, action),
    }),
  });
  const { service, ports } = runtime;
  const { definitions } = await service.import(author, {
    kind: "upload",
    mediaType: "application/json",
    adapterId: "openapi-http",
    text: JSON.stringify({
      openapi: "3.1.0",
      info: { title: "CRM", version: "1.0.0" },
      servers: [{ url: API }],
      components: {
        securitySchemes: {
          oauth: {
            type: "oauth2",
            flows: {
              authorizationCode: {
                authorizationUrl: `${API}/authorize`,
                tokenUrl: `${API}/token`,
                scopes: { "items.read": "Read" },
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
  const { bindingRef } = await service.approveBinding(author, {
    definitionRef: definitions[0]!,
    adapterId: "openapi-http",
    approvals: {
      destinations: [API],
      operations: ["listItems"],
      oauth: {
        issuer: API,
        allowLoopbackHttp: true,
        registration: {
          allowed: ["pre-registered"],
          clientIdConfiguration: "CLIENT_ID",
        },
      },
      configuration: ["CLIENT_ID"],
    },
  });
  const { provider } = bindingProviders(runtime);
  return {
    refused,
    owners,
    configured,
    ports,
    bindingRef,
    find: (actor = alice) => provider(actor, bindingRef),
  };
}

test("an approved binding is a provider, under what was approved in it", async (t) => {
  const { find } = await approved(t);
  const found = await find();
  assert.equal(found?.policy.issuer, API);
  assert.deepEqual(found.scopes, ["items.read"]);
  assert.equal(await found.configuration.read("CLIENT_ID"), "client");
  // Another tenant has no such binding.
  assert.equal(await find({ ...alice, tenantId: "elsewhere" }), undefined);
});

test("a binding that is approved no longer is no provider", async (t) => {
  const { find, ports, bindingRef } = await approved(t);
  for (const status of ["suspended", "retired"] as const) {
    const binding = await ports.definitions.getBinding(
      alice.tenantId,
      bindingRef,
    );
    assert.ok(binding);
    await ports.definitions.putBinding({
      ...binding,
      revision: binding.revision + 1,
      status,
    });
    assert.equal(await find(), undefined, status);
  }
});

test("a binding the connector policy refuses to connect is no provider", async (t) => {
  const { find, refused, owners } = await approved(t);
  refused.add("connect");
  assert.equal(await find(), undefined);
  refused.clear();
  owners.allowed = false;
  assert.equal(await find(), undefined);
  owners.allowed = true;
  assert.ok(await find());
});

test("a change of the configuration or of the scopes is another configuration", async (t) => {
  const { configured, find, ports, bindingRef } = await approved(t);
  const before = await find();
  assert.ok(before);
  assert.equal(
    (await find())?.configurationVersion,
    before.configurationVersion,
  );
  configured.revision = "v2";
  assert.notEqual(
    (await find())?.configurationVersion,
    before.configurationVersion,
  );

  // The same binding, but for one text in it.
  const binding = await ports.definitions.getBinding(
    alice.tenantId,
    bindingRef,
  );
  assert.ok(binding);
  const having = (text: string, other: string) => {
    const said = JSON.stringify(binding);
    assert.ok(said.includes(text), text);
    const service = {
      connectable: async () => ({
        binding: JSON.parse(said.replaceAll(text, other)) as typeof binding,
        configuration: before.configuration,
      }),
    } as unknown as Parameters<typeof bindingProviders>[0]["service"];
    return bindingProviders({ service, fetch }).provider(alice, bindingRef);
  };
  const same = await having("items.read", "items.read");
  const wider = await having("items.read", "items.all");
  assert.deepEqual(wider?.scopes, ["items.all"]);
  assert.deepEqual(wider.policy, same?.policy);
  assert.notEqual(wider.configurationVersion, same?.configurationVersion);

  // A binding that was approved again, or under another policy of the host.
  const { revision, policyRevision } = binding;
  for (const [text, other] of [
    [`"revision":${revision}`, `"revision":${revision + 1}`],
    [`"policyRevision":"${policyRevision}"`, '"policyRevision":"another"'],
  ] as const) {
    const later = await having(text, other);
    assert.deepEqual(later?.policy, same?.policy, text);
    assert.deepEqual(later?.scopes, same?.scopes, text);
    assert.notEqual(
      later?.configurationVersion,
      same?.configurationVersion,
      text,
    );
  }

  // Its policy is one for OAuth, but the flow is not this one.
  const kind = '"kind":"oauth-authorization-code"';
  assert.ok(await having(kind, kind));
  assert.equal(
    await having(kind, '"kind":"oauth-client-credentials"'),
    undefined,
  );
});

test("the policy of a deployment takes such a run only where its flag is on", () => {
  const run: RunRecord = {
    id: "run",
    subjectId: alice.subjectId,
    sessionId: alice.sessionId,
    status: "active",
    provider: "binding",
    profile: "oauth-authorization-code",
    target: API,
    origin: ORIGIN,
    environment: "test",
    configurationVersion: "v1",
    nodes: [],
    inputs: {},
  };
  const tenancy = { accepts: () => true };
  for (const [flag, takes] of [
    [undefined, false],
    [false, false],
    [true, true],
  ] as const) {
    const admits = hostedRunPolicy({
      origin: ORIGIN,
      tenancy,
      ...(flag === undefined ? {} : { kernelOAuth: flag }),
    });
    assert.equal(admits(alice, run), takes, String(flag));
  }
});
