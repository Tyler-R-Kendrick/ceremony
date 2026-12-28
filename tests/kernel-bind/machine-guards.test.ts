/**
 * Two rules of the flows without a person: a token that was exchanged for a resource
 * alone has to be for that resource, and the policy of a deployment takes no run of
 * client credentials where its flag is off, even if there were a route for one.
 *
 * The provider is the double of `machine-host.ts`; no answer was recorded from one.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { RunRecord } from "../../src/server/commands.js";
import { issuerPolicy } from "../../src/server/connectors/auth/policy.js";
import { hostedRunPolicy } from "../../src/server/hosted/runtime.js";
import { recordKinds } from "../../src/server/persistence/index.js";
import { alice, ORIGIN, type State, TENANT } from "./host.js";
import {
  asks,
  AUDIENCE,
  drive,
  machineProvider,
  type MachineHost,
  PROFILE_OF,
  RUNS_OF,
  TOKEN,
} from "./machine-host.js";
import { openOAuth, type Provider, SCOPES } from "./oauth-host.js";

const RESOURCE = "https://api.example/v1";

/** A host that exchanges for the resource of the policy, and names no audience. */
function hostOf(t: TestContext, api: Provider): MachineHost {
  const values: Readonly<Record<string, string>> = {
    CLIENT_ID: "api-client",
    CLIENT_SECRET: "canaryClientSecret0123456789",
  };
  const host = openOAuth(t, [api], {
    kernelTokenExchange: {
      provider: async () => ({
        configurationVersion: "v1",
        policy: issuerPolicy(api.policy),
        scopes: SCOPES,
        configuration: {
          read: async (key) => values[key],
          present: async (keys) => new Set(keys.filter((key) => key in values)),
          revision: async () => "v1",
        },
      }),
      subjectToken: async ({ subjectId }) => ({
        token: await api.server.mintToken({
          subject: subjectId,
          audience: "ceremony",
        }),
      }),
      fetch: (input, init) =>
        api.fetch(new Request(input as string, init as RequestInit)),
    },
  });
  const path = RUNS_OF["token-exchange"];
  const stateIn = async (answer: Promise<Response>): Promise<State> =>
    (await (await answer).json()) as State;
  return {
    ...host,
    askedFor: [],
    everything: () =>
      host.store.transaction(async (tx) => {
        const all: unknown[] = [];
        for (const kind of recordKinds) {
          all.push(...(await tx.list(TENANT, kind, 1000)));
        }
        return JSON.stringify(all);
      }),
    as: (person) => {
      const { get, post } = host.as(person);
      return {
        get,
        post,
        begin: () => stateIn(post(path, { provider: api.name })),
        state: (runId) => stateIn(get(`${path}/${runId}`)),
      };
    },
  };
}

test("an exchange for a resource alone connects with a token for that resource and with no other", async (t) => {
  for (const [audience, status] of [
    [RESOURCE, "success"],
    [AUDIENCE, "failed"],
    ["https://api.example/v2", "failed"],
  ] as const) {
    const api = await machineProvider(
      t,
      "token-exchange",
      { exchangeAudiences: [RESOURCE] },
      {
        resource: RESOURCE,
        tokenExchange: { enabled: true, resources: [RESOURCE] },
      },
    );
    const token = await api.server.mintToken({ subject: "alice", audience });
    for (let time = 0; time < 10; time += 1) {
      api.instead.push({
        path: TOKEN,
        say: async (request) =>
          Response.json({
            ...((await (await api.own(request)).json()) as object),
            access_token: token,
          }),
      });
    }
    const host = hostOf(t, api);
    const over = await drive(host, host.as());
    assert.equal(over.status, status, `${audience}: ${JSON.stringify(over)}`);
    assert.equal(
      (await host.everything()).includes(token),
      status === "success",
      audience,
    );
    assert.ok(asks(api) > 0);
    const sent = api.server.tokenRequests[0]?.parameters ?? {};
    assert.equal(sent["resource"], RESOURCE);
    assert.ok(!("audience" in sent));
  }
});

test("the policy of a deployment takes a run of client credentials only where its flag is on", () => {
  const run: RunRecord = {
    id: "run",
    subjectId: alice.subjectId,
    sessionId: alice.sessionId,
    status: "active",
    provider: "binding",
    profile: PROFILE_OF["client-credentials"],
    target: "https://api.example",
    origin: ORIGIN,
    environment: "test",
    configurationVersion: "v1",
    nodes: [],
    inputs: {},
  };
  const others = { kernelOAuth: true, kernelDevice: true };
  for (const [flags, takes] of [
    [{}, false],
    [others, false],
    [{ ...others, kernelClientCredentials: false }, false],
    [{ kernelClientCredentials: true }, true],
  ] as const) {
    const admits = hostedRunPolicy({
      origin: ORIGIN,
      tenancy: { accepts: () => true },
      ...flags,
    });
    assert.equal(admits(alice, run), takes, JSON.stringify(flags));
  }
});
