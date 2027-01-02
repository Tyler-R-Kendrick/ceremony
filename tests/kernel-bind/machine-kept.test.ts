/**
 * What the two flows without a person keep for the runs that come after: no token
 * with less than was asked for, and none in the place of one for somebody else.
 *
 * The provider is the double of `machine-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { issuerPolicy } from "../../src/server/connectors/auth/policy.js";
import {
  asks,
  AUDIENCE,
  drive,
  flows,
  machineProvider,
  openMachine,
  RUNS_OF,
  TOKEN,
} from "./machine-host.js";
import type { State } from "./host.js";
import { openOAuth, SCOPES } from "./oauth-host.js";

for (const flow of flows) {
  test(`${flow}: a token with less than was asked for is not kept`, async (t) => {
    const api = await machineProvider(t, flow);
    const host = openMachine(t, flow, api);
    let lesser = "";
    api.instead.push({
      path: TOKEN,
      say: async (request) => {
        const own = (await (await api.own(request)).json()) as {
          readonly access_token: string;
        };
        lesser = own.access_token;
        return Response.json({ ...own, scope: "items.read" });
      },
    });
    assert.equal((await drive(host, host.as())).status, "failed");
    assert.ok(lesser !== "");
    assert.ok(!(await host.everything()).includes(lesser));
  });
}

test("a traded token is kept for whom it is for, and not for another audience", async (t) => {
  const audiences = [AUDIENCE, "shipping"];
  const api = await machineProvider(
    t,
    "token-exchange",
    { exchangeAudiences: audiences },
    { tokenExchange: { enabled: true, audiences } },
  );
  let audience = AUDIENCE;
  const values: Readonly<Record<string, string>> = {
    CLIENT_ID: `${api.name}-client`,
    CLIENT_SECRET: [...api.secrets][0]!,
  };
  const host = openOAuth(t, [api], {
    kernelTokenExchange: {
      // The version is the same for both, as if the host had forgotten to change it.
      provider: async () => ({
        configurationVersion: "v1",
        policy: issuerPolicy(api.policy),
        scopes: SCOPES,
        audience,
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
  // Each begins in a session of its own, so no run goes on in place of another.
  for (const [index, next] of [...audiences, ...audiences].entries()) {
    audience = next;
    const browser = host.as({ sessionId: `session-${index}` });
    const response = await browser.post(RUNS_OF["token-exchange"], {
      provider: api.name,
    });
    const state = (await response.json()) as State;
    assert.equal(state.status, "success", JSON.stringify(state));
  }
  assert.equal(asks(api), audiences.length);
  assert.deepEqual(
    api.server.tokenRequests.map(({ parameters }) => parameters["audience"]),
    audiences,
  );
});
