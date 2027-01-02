/** Which approved connectors the flows with a secret of the person are for. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { createConnectorRuntime } from "../../src/server/connectors/runtime.js";
import {
  apiKeyBindings,
  httpBasicBindings,
} from "../../src/server/kernel/credential-bindings.js";
import { SQLiteCeremonyStore } from "../../src/server/persistence/index.js";
import { alice, ORIGIN } from "./host.js";

const API = "http://127.0.0.1:1";
const author: ActorContext = {
  ...alice,
  subjectId: "author",
  sessionId: "author-session",
  capabilities: ["executor", "author", "reviewer", "publisher"],
};
const header = { type: "apiKey", in: "header", name: "X-Key" };
const basic = { type: "http", scheme: "basic" };

type Connectors = Parameters<typeof apiKeyBindings>[0];
type Approved = NonNullable<
  Awaited<ReturnType<Connectors["service"]["connectable"]>>
>;

/**
 * What a host has of a connector whose operations need `scheme`, with this operation
 * as its verifier. `changed` is the same for a binding with one text for another.
 */
async function approved(
  t: TestContext,
  scheme: object,
  {
    verify = {},
    method = "get",
    input,
  }: { verify?: object; method?: string; input?: unknown } = {},
) {
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(() => store.close());
  const { service, fetch } = createConnectorRuntime({
    origin: ORIGIN,
    store,
    network: {
      mode: "loopback-fixture",
      maxRedirects: 0,
      maxResponseBytes: 1024 * 1024,
      timeoutMs: 5000,
    },
    configuration: () => ({
      read: async () => undefined,
      present: async () => new Set(),
      revision: async () => "v1",
    }),
  });
  const operation = (operationId: string) => ({
    operationId,
    responses: { "200": { description: "Yes" } },
  });
  const { definitions } = await service.import(author, {
    kind: "upload",
    mediaType: "application/json",
    adapterId: "openapi-http",
    text: JSON.stringify({
      openapi: "3.1.0",
      info: { title: "CRM", version: "1.0.0" },
      servers: [{ url: API }],
      components: { securitySchemes: { secret: scheme } },
      security: [{ secret: [] }],
      paths: {
        "/items": { get: operation("listItems") },
        "/me": { [method]: { ...operation("whoAmI"), ...verify } },
      },
    }),
  });
  const { bindingRef } = await service.approveBinding(author, {
    definitionRef: definitions[0]!,
    adapterId: "openapi-http",
    approvals: {
      destinations: [API],
      operations: ["listItems", "whoAmI"],
      verifier: {
        nativeId: "whoAmI",
        ...(input === undefined ? {} : { input }),
      },
    },
  });
  const found = await service.connectable(alice, bindingRef);
  assert.ok(found);
  const { binding } = found;
  const of = (one: Approved["binding"]) => {
    const connectors = {
      service: { connectable: async () => ({ ...found, binding: one }) },
      fetch,
    } as unknown as Connectors;
    return {
      key: () => apiKeyBindings(connectors).provider(alice, bindingRef),
      basic: () => httpBasicBindings(connectors).provider(alice, bindingRef),
    };
  };
  return {
    fetch,
    service,
    binding,
    ...of(binding),
    changed: (text: string, other: string) => {
      const said = JSON.stringify(binding);
      assert.ok(said.includes(text), `${text} is not in ${said}`);
      return of(JSON.parse(said.replaceAll(text, other)));
    },
  };
}

test("a connector is a provider of the flow its operations need, and of no other", async (t) => {
  const query = await approved(t, { type: "apiKey", in: "query", name: "key" });
  for (const [found, placement] of [
    [await approved(t, header), { in: "header", name: "X-Key" }],
    [query, { in: "query", name: "key" }],
  ] as const) {
    const provider = await found.key();
    assert.equal(provider?.check, `${API}/me`);
    assert.deepEqual(provider.placement, placement);
    assert.equal(await found.basic(), undefined);
  }
  const user = await approved(t, basic);
  assert.equal((await user.basic())?.check, `${API}/me`);
  assert.equal(await user.key(), undefined);
});

test("requests leave by the way the connectors have", async (t) => {
  const { service, fetch } = await approved(t, header);
  assert.equal(apiKeyBindings({ service, fetch }).fetch, fetch);
  assert.equal(httpBasicBindings({ service, fetch }).fetch, fetch);
});

test("a key that goes in a cookie is no key of this flow", async (t) => {
  const inHeader = await approved(t, header);
  const cookie = inHeader.changed(
    '"placement":"header"',
    '"placement":"cookie"',
  );
  assert.equal(await cookie.key(), undefined);
});

test("only a destination approved for loopback may be asked without https", async (t) => {
  const found = await approved(t, header);
  assert.equal((await found.key())?.allowLoopbackHttp, true);
  const outside = found.changed(
    '"network":"loopback-fixture"',
    '"network":"public"',
  );
  assert.equal((await outside.key())?.allowLoopbackHttp, false);
});

test("a verifier is a GET that needs this profile and gives no header and no body", async (t) => {
  const found = await approved(t, header);
  assert.ok(await found.key());
  for (const method of ["HEAD", "POST", "DELETE"]) {
    const other = found.changed('"method":"GET"', `"method":"${method}"`);
    assert.equal(await other.key(), undefined, method);
  }

  const { binding } = found;
  const settings = Object.entries(binding.settings).find(([, value]) =>
    Object.hasOwn(value as object, "verifier"),
  );
  assert.ok(settings);
  const [name, plans] = settings as [
    string,
    {
      verifier: { operationRef: string };
      plans: Record<
        string,
        { security: { profiles: { profileId: string }[] } }
      >;
    },
  ];
  const ref = plans.verifier.operationRef;
  const [needed] = plans.plans[ref]!.security.profiles;
  assert.ok(needed);
  for (const [what, profiles] of [
    ["nothing", []],
    ["another profile", [{ ...needed, profileId: "another" }]],
    ["one more", [needed, { ...needed, profileId: "another" }]],
  ] as const) {
    const changed = structuredClone(plans);
    changed.plans[ref]!.security.profiles = [...profiles];
    const connectors = {
      service: {
        connectable: async () => ({
          binding: {
            ...binding,
            // The reviewer has said which one the connector is for.
            profileId: needed.profileId,
            settings: { ...binding.settings, [name]: changed },
          },
        }),
      },
      fetch: found.fetch,
    } as unknown as Connectors;
    assert.equal(
      await apiKeyBindings(connectors).provider(alice, "any"),
      undefined,
      what,
    );
  }
});

test("the input the reviewer has fixed may be in the address and nowhere else", async (t) => {
  const parameter = (where: string) => ({
    verify: {
      parameters: [{ name: "x-view", in: where, schema: { type: "string" } }],
    },
  });
  const inQuery = await approved(t, header, {
    ...parameter("query"),
    input: { "x-view": "me" },
  });
  assert.equal((await inQuery.key())?.check, `${API}/me?x-view=me`);
  const inHeader = await approved(t, header, {
    ...parameter("header"),
    input: { "x-view": "me" },
  });
  assert.equal(await inHeader.key(), undefined);
  const inBody = await approved(t, header, {
    verify: {
      requestBody: {
        content: { "application/json": { schema: { type: "string" } } },
      },
    },
    input: { body: "me" },
  });
  assert.equal(await inBody.key(), undefined);
});

test("a binding that was approved again, or under another policy, is another configuration", async (t) => {
  for (const [scheme, flow] of [
    [header, "key"],
    [basic, "basic"],
  ] as const) {
    const found = await approved(t, scheme);
    const { revision, policyRevision } = found.binding;
    const before = await found[flow]();
    assert.ok(before);
    assert.deepEqual(await found[flow](), before);
    for (const [text, other] of [
      [`"revision":${revision}`, `"revision":${revision + 1}`],
      [`"policyRevision":"${policyRevision}"`, '"policyRevision":"another"'],
    ] as const) {
      const after = await found.changed(text, other)[flow]();
      assert.equal(after?.check, before.check);
      assert.notEqual(
        after.configurationVersion,
        before.configurationVersion,
        text,
      );
    }
  }
});
