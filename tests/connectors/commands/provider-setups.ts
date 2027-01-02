import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { CONNECTOR_CALLBACK_PATH } from "../../../src/server/connectors/commands/index.js";
import { createPipedreamConnectAdapter } from "../../../src/server/connectors/providers/pipedream/index.js";
import { createVercelConnectAdapter } from "../../../src/server/connectors/providers/vercel/index.js";
import { startPipedreamDouble } from "../doubles/pipedream.js";
import { startVercelConnect } from "../doubles/vercel-connect.js";
import {
  DEPLOYMENT_ORIGIN,
  makeBinding as pipedreamBinding,
} from "../pipedream/harness.js";
import {
  APP_ORIGIN,
  buildBinding as vercelBinding,
} from "../vercel/harness.js";
import { providerRig, type ProviderRig } from "./provider-rig.js";

/*
 * What the tests of sign-in through the brokers share: Pipedream and Vercel
 * Connect behind the command service, each answered by a double written from
 * its documentation, and what a finished or refused attempt has to look like.
 */

/** The connection is active and the credential it names is the one in custody. */
export async function signedIn(
  rig: ProviderRig,
  connectionRef: string,
  handoffRef: string,
) {
  const record = await rig.record(connectionRef);
  assert.equal(record.lifecycle, "active");
  assert.equal(record.lastOutcome, "authorization.complete");
  assert.equal(record.handoff?.handoffRef, handoffRef);
  assert.equal(record.handoff?.state, "completed");
  assert.equal((await rig.handoff(handoffRef)).state, "completed");
  assert.ok(record.credentialRef, "the connection names a credential");
  assert.deepEqual(
    [...new Set(rig.stored)],
    [record.credentialRef],
    "nothing was stored that the connection does not name",
  );
  assert.equal(await rig.held(connectionRef, record.credentialRef), true);
  return record;
}

/** The attempt ended without a credential, and a new one can be started. */
export async function refused(
  rig: ProviderRig,
  connectionRef: string,
  handoffRef: string,
  expected: { handoff: string; outcome: string },
) {
  const record = await rig.record(connectionRef);
  assert.equal(record.lifecycle, "authorization-required");
  assert.equal(record.lastOutcome, expected.outcome);
  assert.equal((await rig.handoff(handoffRef)).state, expected.handoff);
  assert.equal(
    record.handoff?.state,
    expected.handoff,
    "the connection shows the state the hand-off was settled to",
  );
  assert.equal(record.credentialRef, undefined);
  assert.deepEqual(rig.stored, []);
}

export async function pipedream(t: TestContext) {
  const double = await startPipedreamDouble();
  t.after(() => double.close());
  const rig = await providerRig(t, {
    adapter: createPipedreamConnectAdapter({
      returnPath: CONNECTOR_CALLBACK_PATH,
      timeouts: { token: 60_000, read: 60_000, write: 60_000 },
    } as Parameters<typeof createPipedreamConnectAdapter>[0]),
    binding: pipedreamBinding({ apiOrigin: double.origin }),
    configuration: {
      PIPEDREAM_PROJECT_ID: double.projectId,
      PIPEDREAM_ENVIRONMENT: "production",
      PIPEDREAM_CLIENT_ID: double.clientId,
      PIPEDREAM_CLIENT_SECRET: double.clientSecret,
    },
    origin: DEPLOYMENT_ORIGIN,
  });
  return { double, rig };
}

const TEAM = "team_fixture";
const PROJECT = "prj_main";
const CONNECTOR = "oauth/linear";

export async function vercel(t: TestContext) {
  const double = await startVercelConnect({
    teamId: TEAM,
    connectors: [
      {
        uid: CONNECTOR,
        type: "oauth",
        service: "linear.app",
        supportedSubjectTypes: ["app", "user"],
        scopes: ["read", "write"],
        projects: { [PROJECT]: ["production"] },
      },
    ],
    credentials: [
      {
        token: "oidc_workload_token",
        kind: "workload",
        teamId: TEAM,
        projectId: PROJECT,
        environment: "production",
      },
    ],
  });
  t.after(() => double.close());
  const rig = await providerRig(t, {
    adapter: createVercelConnectAdapter(),
    binding: vercelBinding({
      apiOrigin: double.origin,
      teamId: TEAM,
      connectors: [CONNECTOR],
      projects: [PROJECT],
      environments: ["production"],
      settings: {
        project: { id: PROJECT, environment: "production" },
        profiles: {
          user: {
            connector: CONNECTOR,
            subject: { type: "user", identity: "tenant-qualified-subject" },
            installation: { mode: "installation-free" },
            scopes: ["read", "write"],
          },
        },
        defaultProfile: "user",
        returnPath: CONNECTOR_CALLBACK_PATH,
      },
      profileId: "user",
    }),
    configuration: {
      VERCEL_TEAM_ID: TEAM,
      VERCEL_MANAGEMENT_TOKEN: "vma_management_token",
      VERCEL_CONNECT_WORKLOAD_TOKEN: "oidc_workload_token",
    },
    origin: APP_ORIGIN,
  });
  return { double, rig };
}
