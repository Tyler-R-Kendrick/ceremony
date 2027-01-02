import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CONNECTOR_CALLBACK_PATH } from "../../../src/server/connectors/commands/index.js";
import type { VerifiedEventEnvelope } from "../../../src/server/connectors/ports.js";
import {
  createNangoAdapter,
  TAG_KEYS,
} from "../../../src/server/connectors/providers/nango/index.js";
import { createSupabaseManagementAdapter } from "../../../src/server/connectors/providers/supabase/index.js";
import { startNangoDouble } from "../doubles/nango.js";
import {
  managementOrganization,
  managementProject,
  startSupabaseManagementDouble,
} from "../doubles/supabase-management.js";
import {
  managementBinding,
  ORGANIZATION_SLUG,
  OTHER_PROJECT_REF,
  PROJECT_REF,
} from "../fixtures/supabase/harness.js";
import {
  connectionRow,
  ENVIRONMENT,
  INTEGRATION,
  makeBinding as nangoBinding,
  PROVIDER,
  readOperation,
  sampleIntegrations,
  SECRET_KEY,
} from "../nango/harness.js";
import { providerRig, type ProviderRig } from "./provider-rig.js";
import { pipedream, refused, signedIn, vercel } from "./provider-setups.js";

/*
 * The four providers whose adapters settle the hand-off before they store
 * what the provider granted: Nango, Pipedream, Vercel Connect and Supabase
 * management. Each is driven through the command service with the real
 * hand-off port. Every answer comes from a double written from the provider's
 * documentation; none was recorded from the provider.
 */

const reconnect = async (rig: ProviderRig, connectionRef: string) => {
  const found = await rig.ports.connections.get(rig.person, connectionRef);
  await rig.service.reconnect(rig.person, connectionRef, {
    expectedRevision: found!.revision,
  });
  const summary = (await rig.record(connectionRef)).handoff!;
  return rig.handoff(summary.handoffRef);
};

/* ----------------------------------------------------------------- Nango */

async function nango(t: TestContext) {
  const double = await startNangoDouble({
    apiKey: SECRET_KEY,
    environment: ENVIRONMENT,
    integrations: sampleIntegrations,
    proxy: () => ({ status: 200, body: { login: "octocat" } }),
  });
  t.after(() => double.close());
  const binding = nangoBinding({
    apiOrigin: double.origin,
    operations: [readOperation],
    contracts: {
      [readOperation.operationRef]: {},
    },
    verification: {
      operationRef: readOperation.operationRef,
      identityPointer: "/login",
      targetKind: "github-account",
    },
  });
  const rig = await providerRig(t, {
    adapter: createNangoAdapter(),
    binding,
    configuration: {
      NANGO_SECRET_KEY: SECRET_KEY,
      NANGO_ENVIRONMENT: ENVIRONMENT,
    },
    origin: "https://app.example",
  });
  /** What the Connect UI leaves at Nango when the person has signed in. */
  const approve = () =>
    double.addConnection(
      connectionRow({ tags: double.sessions.at(-1)!.tags }) as Parameters<
        typeof double.addConnection
      >[0],
    );
  /** Nango's signed "connection created" webhook, as the receiver verified it. */
  const event = (success: boolean): VerifiedEventEnvelope => {
    const now = Date.now();
    return {
      authority: binding.authorityInstance,
      eventId: `event:${success}`,
      eventType: "auth",
      receivedAt: now,
      occurredAt: now,
      payload: {
        type: "auth",
        operation: "creation",
        connectionId: "conn-1",
        authMode: "OAUTH2",
        providerConfigKey: INTEGRATION,
        provider: PROVIDER,
        environment: ENVIRONMENT,
        success,
        tags: double.sessions.at(-1)!.tags,
      },
      verification: { method: "vendor-signature", keyId: "signing", at: now },
    } as unknown as VerifiedEventEnvelope;
  };
  return { double, rig, approve, event };
}

test("Nango: a poll after the person signed in makes the connection active", async (t) => {
  const { rig, approve } = await nango(t);
  const { connectionRef, handoff } = await rig.connect();
  approve();
  await rig.service.poll(rig.person, connectionRef);
  const record = await signedIn(rig, connectionRef, handoff.handoffRef);
  assert.deepEqual(record.target, { kind: "github-account", id: "octocat" });
});

test("Nango: the verified webhook makes the connection active", async (t) => {
  const { double, rig, approve, event } = await nango(t);
  const { connectionRef, handoff } = await rig.connect();
  approve();
  await rig.service.continueFromEvent(
    rig.person.tenantId,
    double.sessions.at(-1)!.tags![TAG_KEYS.handoff]!,
    event(true),
  );
  await signedIn(rig, connectionRef, handoff.handoffRef);
});

test("Nango: a webhook that says the sign-in failed ends the attempt as denied", async (t) => {
  const { double, rig, event } = await nango(t);
  const { connectionRef, handoff } = await rig.connect();
  await rig.service.continueFromEvent(
    rig.person.tenantId,
    double.sessions.at(-1)!.tags![TAG_KEYS.handoff]!,
    event(false),
  );
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "nango.connect.failed",
  });
});

test("Nango: an account other than the one asked for ends the attempt as denied", async (t) => {
  const { rig, approve } = await nango(t);
  const { connectionRef, handoff } = await rig.connect({
    target: { kind: "github-account", id: "hubot" },
  });
  approve();
  await rig.service.poll(rig.person, connectionRef);
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "nango.verify.account-mismatch",
  });
});

test("Nango: of two polls at once one signs in, and the other cannot answer for it without a credential", async (t) => {
  const { rig, approve } = await nango(t);
  const { connectionRef, handoff } = await rig.connect();
  approve();
  const answers = await Promise.allSettled([
    rig.service.poll(rig.person, connectionRef),
    rig.service.poll(rig.person, connectionRef),
  ]);
  assert.ok(answers.some((answer) => answer.status === "fulfilled"));
  await signedIn(rig, connectionRef, handoff.handoffRef);
});

/* ------------------------------------------------------------- Pipedream */

test("Pipedream: a poll after the person signed in makes the connection active", async (t) => {
  const { double, rig } = await pipedream(t);
  const { connectionRef, handoff } = await rig.connect();
  const account = double.completeConnect(handoff.private.connectToken!, {
    app: "slack",
  });
  await rig.service.poll(rig.person, connectionRef);
  const record = await signedIn(rig, connectionRef, handoff.handoffRef);
  assert.equal(record.externalIds.accountId, account.id);
});

test("Pipedream: signing in again keeps the connection active on the same account", async (t) => {
  const { double, rig } = await pipedream(t);
  const first = await rig.connect();
  const account = double.completeConnect(first.handoff.private.connectToken!, {
    app: "slack",
  });
  await rig.service.poll(rig.person, first.connectionRef);
  const again = await reconnect(rig, first.connectionRef);
  double.completeConnect(again.private.connectToken!, {
    app: "slack",
    id: account.id,
  });
  await rig.service.poll(rig.person, first.connectionRef);
  await signedIn(rig, first.connectionRef, again.handoffRef);
});

test("Pipedream: another account on a reconnect is denied, and the bound one stays named", async (t) => {
  const { double, rig } = await pipedream(t);
  const first = await rig.connect();
  double.completeConnect(first.handoff.private.connectToken!, { app: "slack" });
  await rig.service.poll(rig.person, first.connectionRef);
  const before = await rig.record(first.connectionRef);
  const again = await reconnect(rig, first.connectionRef);
  double.completeConnect(again.private.connectToken!, { app: "slack" });
  await rig.service.poll(rig.person, first.connectionRef);
  const record = await rig.record(first.connectionRef);
  assert.equal(record.lifecycle, "authorization-required");
  assert.equal(record.lastOutcome, "pipedream.account.switch-required");
  assert.equal(record.handoff?.state, "denied");
  assert.equal((await rig.handoff(again.handoffRef)).state, "denied");
  assert.equal(record.credentialRef, before.credentialRef);
});

/* -------------------------------------------------------- Vercel Connect */

test("Vercel Connect: a poll after the person agreed makes the connection active", async (t) => {
  const { double, rig } = await vercel(t);
  const { connectionRef, handoff } = await rig.connect();
  const { externalSubject } = double.approve(handoff.private["request"]!);
  await rig.service.poll(rig.person, connectionRef);
  const record = await signedIn(rig, connectionRef, handoff.handoffRef);
  assert.deepEqual(record.target, {
    kind: "provider-user",
    id: externalSubject,
  });
});

test("Vercel Connect: an account other than the one asked for ends the attempt as denied", async (t) => {
  const { double, rig } = await vercel(t);
  const { connectionRef, handoff } = await rig.connect({
    target: { kind: "provider-user", id: "USOMEONE" },
  });
  double.approve(handoff.private["request"]!);
  await rig.service.poll(rig.person, connectionRef);
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "vercel.identity.mismatch",
  });
});

/* --------------------------------------------------- Supabase management */

const SUPABASE_ORIGIN = "https://app.example";
const project = (id: string) => ({ kind: "supabase-project", id });

async function supabase(
  t: TestContext,
  options: {
    permitted?: string[];
    granted?: string[];
    failTokenRequests?: number;
  } = {},
) {
  const redirect = `${SUPABASE_ORIGIN}${CONNECTOR_CALLBACK_PATH}`;
  const permitted = options.permitted ?? [PROJECT_REF];
  const double = await startSupabaseManagementDouble({
    redirectUris: [redirect],
    projects: permitted.map((ref) => managementProject(ref, ORGANIZATION_SLUG)),
    organizations: [managementOrganization(ORGANIZATION_SLUG)],
    ...(options.granted ? { grant: { projects: options.granted } } : {}),
    ...(options.failTokenRequests
      ? { failTokenRequests: options.failTokenRequests }
      : {}),
  });
  t.after(() => double.close());
  const configuration: Record<string, string> = {
    SUPABASE_OAUTH_CLIENT_ID: double.clientId,
    SUPABASE_OAUTH_CLIENT_SECRET: double.clientSecret,
  };
  const rig = await providerRig(t, {
    adapter: createSupabaseManagementAdapter({
      callbackPath: CONNECTOR_CALLBACK_PATH,
    }),
    binding: managementBinding({
      origin: double.origin,
      permittedTargets: permitted.map(project),
    }),
    configuration,
    origin: SUPABASE_ORIGIN,
  });
  /** The provider's redirect after the person agreed. */
  const approve = async (url: string) => {
    const response = await fetch(url, { redirect: "manual" });
    await response.body?.cancel();
    return new URL(response.headers.get("location")!);
  };
  return { double, rig, approve, configuration };
}

test("Supabase: the callback makes the connection active on its one project", async (t) => {
  const { rig, approve } = await supabase(t);
  const { connectionRef, handoff } = await rig.connect();
  await rig.service.callback(rig.person, await approve(handoff.private.url!));
  const record = await signedIn(rig, connectionRef, handoff.handoffRef);
  assert.deepEqual(record.target, project(PROJECT_REF));
});

test("Supabase: a refusal at the provider ends the attempt as denied", async (t) => {
  const { rig } = await supabase(t);
  const { connectionRef, handoff } = await rig.connect();
  const back = new URL(handoff.private.redirect_uri!);
  back.searchParams.set("error", "access_denied");
  back.searchParams.set("state", handoff.private.state!);
  await rig.service.callback(rig.person, back);
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "denied",
    outcome: "supabase.oauth.authorization-denied",
  });
});

test("Supabase: an exchange whose answer was lost leaves the connection indeterminate", async (t) => {
  const { rig, approve } = await supabase(t, { failTokenRequests: 1 });
  const { connectionRef, handoff } = await rig.connect();
  const back = await approve(handoff.private.url!);
  await rig.service.callback(rig.person, back);
  const record = await rig.record(connectionRef);
  const settled = (await rig.handoff(handoff.handoffRef)).state;
  assert.notEqual(settled, "issued");
  assert.equal(record.handoff?.state, settled);
  assert.match(record.lastOutcome ?? "", /^supabase\.oauth\./);
});

test("Supabase: a hand-off superseded by a changed app is shown as superseded, not as denied", async (t) => {
  const { rig, approve, configuration } = await supabase(t);
  const { connectionRef, handoff } = await rig.connect();
  const back = await approve(handoff.private.url!);
  configuration.SUPABASE_OAUTH_CLIENT_ID =
    "77777777-7777-4777-8777-777777777777";
  await rig.service.callback(rig.person, back);
  await refused(rig, connectionRef, handoff.handoffRef, {
    handoff: "superseded",
    outcome: "supabase.oauth.client-changed",
  });
});

/** Signs in with two projects permitted, up to the choice between them. */
async function toTheChoice(
  t: TestContext,
  options: Parameters<typeof supabase>[1] = {},
) {
  const setup = await supabase(t, {
    permitted: [PROJECT_REF, OTHER_PROJECT_REF],
    ...options,
  });
  const { connectionRef, handoff } = await setup.rig.connect();
  await setup.rig.service.callback(
    setup.rig.person,
    await setup.approve(handoff.private.url!),
  );
  return { ...setup, connectionRef, signIn: handoff };
}

test("Supabase: a sign-in that needs a choice asks for it and names the stored credential", async (t) => {
  const { rig, connectionRef, signIn } = await toTheChoice(t);
  assert.equal((await rig.handoff(signIn.handoffRef)).state, "completed");
  const record = await rig.record(connectionRef);
  assert.equal(record.lifecycle, "human-required");
  assert.equal(record.handoff?.kind, "input-required");
  assert.equal(record.handoff?.state, "issued");
  assert.equal(rig.stored.length, 1);
  assert.equal(
    record.credentialRef,
    rig.stored[0],
    "the choice is made with the credential the sign-in stored",
  );
});

test("Supabase: choosing a project makes the connection active on it", async (t) => {
  const { rig, connectionRef } = await toTheChoice(t);
  const choice = (await rig.record(connectionRef)).handoff!;
  await rig.service.provideInput(rig.person, connectionRef, choice.handoffRef, {
    targetKind: "supabase-project",
    targetId: OTHER_PROJECT_REF,
  });
  const record = await signedIn(rig, connectionRef, choice.handoffRef);
  assert.deepEqual(record.target, project(OTHER_PROJECT_REF));
});

test("Supabase: the same choice submitted twice at once is answered twice from one run", async (t) => {
  const { rig, connectionRef } = await toTheChoice(t);
  const choice = (await rig.record(connectionRef)).handoff!;
  const choose = () =>
    rig.service.provideInput(rig.person, connectionRef, choice.handoffRef, {
      targetKind: "supabase-project",
      targetId: OTHER_PROJECT_REF,
    });
  const views = await Promise.all([choose(), choose()]);
  for (const view of views)
    assert.equal((view as { lifecycle: string }).lifecycle, "active");
  await signedIn(rig, connectionRef, choice.handoffRef);
});

test("Supabase: choosing a project the grant does not reach is denied, and the credential stays named", async (t) => {
  const { rig, connectionRef } = await toTheChoice(t, {
    granted: [PROJECT_REF],
  });
  const choice = (await rig.record(connectionRef)).handoff!;
  await rig.service.provideInput(rig.person, connectionRef, choice.handoffRef, {
    targetKind: "supabase-project",
    targetId: OTHER_PROJECT_REF,
  });
  const record = await rig.record(connectionRef);
  assert.equal(record.lifecycle, "authorization-required");
  assert.equal(record.lastOutcome, "supabase.target.unavailable");
  assert.equal(record.handoff?.state, "denied");
  assert.equal((await rig.handoff(choice.handoffRef)).state, "denied");
  assert.equal(record.credentialRef, rig.stored[0]);
});
