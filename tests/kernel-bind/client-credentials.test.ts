/**
 * The client credentials flow on the kernel: the token is the application's, so
 * everybody of a tenant whom the host allows a run has the one there is.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MINUTE } from "./host.js";
import {
  asks,
  connectMachine,
  drive,
  machineProvider,
  openMachine,
  RUNS_OF,
} from "./machine-host.js";

const FLOW = "client-credentials";
const RUNS = RUNS_OF[FLOW];

test("the token is the tenant's: the next person has the same one, and another tenant its own", async (t) => {
  const api = await machineProvider(t, FLOW);
  const asked: string[] = [];
  const host = openMachine(t, FLOW, api, {
    authorize: async ({ subjectId }) => {
      asked.push(subjectId);
      return subjectId !== "mallory";
    },
  });
  await connectMachine(host, host.as());
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  assert.equal((await bob.begin()).status, "success");
  assert.equal(asks(api), 1);
  // The host is asked about each of them, and what is there is for no one else.
  assert.ok(asked.includes("bob"));
  const mallory = host.as({ subjectId: "mallory", sessionId: "mallory" });
  assert.equal((await mallory.post(RUNS, { provider: "api" })).status, 403);

  const elsewhere = host.as({ tenantId: "another-tenant" });
  await connectMachine(host, elsewhere);
  assert.equal(asks(api), 2);
});

test("people of one tenant who begin at a time have the provider asked once, also when the token has ended", async (t) => {
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  const people = ["alice", "bob", "carol"].map((subjectId) =>
    host.as({ subjectId, sessionId: subjectId }),
  );
  for (const times of [1, 2]) {
    await Promise.all(people.map((each) => each.begin()));
    for (const each of people) await connectMachine(host, each);
    assert.equal(asks(api), times);
    host.later(61 * MINUTE);
  }
});

test("a token of another configuration is not the one that is asked for", async (t) => {
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  await connectMachine(host, host.as());
  host.configure("v2");
  await connectMachine(host, host.as());
  assert.equal(asks(api), 2);
});

test("the provider is asked as the client, for the scopes of the host and for nothing else", async (t) => {
  const api = await machineProvider(t, FLOW);
  const host = openMachine(t, FLOW, api);
  await connectMachine(host, host.as());
  const [request, ...more] = api.server.tokenRequests;
  assert.equal(more.length, 0);
  assert.equal(request?.grantType, "client_credentials");
  assert.equal(request?.parameters["scope"], "items.read items.write");
  // Nobody is sent anywhere, and nobody is registered.
  assert.equal(api.server.counts.authorize, 0);
  assert.equal(api.server.counts.registration, 0);
});

test("a host without a secret for the provider asks it for nothing", async (t) => {
  const api = await machineProvider(t, FLOW);
  for (const without of [["CLIENT_SECRET"], ["CLIENT_ID"]]) {
    const host = openMachine(t, FLOW, api, { without });
    const over = await drive(host, host.as());
    assert.ok(over.status === "failed", JSON.stringify(over));
    assert.equal(over.failure.kind, "unreachable", without.join());
  }
  assert.equal(asks(api), 0);
});
