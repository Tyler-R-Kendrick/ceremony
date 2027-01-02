/** The client the host registers itself, and runs that find what others made. */
import assert from "node:assert/strict";
import test from "node:test";
import { asked, assertTaken, MINUTE, ORIGIN } from "./host.js";
import {
  connect,
  OAUTH_RUNS,
  openOAuth,
  provider,
  tooMany,
} from "./oauth-host.js";
import { outcomes } from "./person.js";

const registers = { registration: { allowed: ["dynamic" as const] } };
const author = {
  subjectId: "author",
  sessionId: "author-session",
  capabilities: ["executor" as const, "author" as const],
};

test("a client the provider does not know any more is replaced, by somebody who may", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    registers,
  );
  const host = openOAuth(t, [crm]);
  const who = host.as(author);
  const alice = host.as();
  assert.equal(await connect(host, who, crm), 1);
  assert.equal(await connect(host, alice, crm), 1);
  host.later(61 * MINUTE);
  crm.instead.push({
    path: /\/token$/,
    say: () => Response.json({ error: "invalid_client" }, { status: 401 }),
  });
  const state = await alice.begin();
  assert.deepEqual(outcomes(await host.journal(state.runId)), [
    "clientRejected",
    "unsupported",
  ]);
  assert.equal(crm.server.counts.registration, 1);
  asked(await who.begin(), "authorize");
  assert.equal(crm.server.counts.registration, 2);
});

test("many first runs of a tenant register one client", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    registers,
  );
  const host = openOAuth(t, [crm]);
  const browsers = [1, 2, 3].map((n) =>
    host.as({ ...author, subjectId: `author-${n}`, sessionId: `s-${n}` }),
  );
  for (const state of await Promise.all(browsers.map((one) => one.begin())))
    asked(state, "authorize");
  assert.equal(crm.server.counts.registration, 1);
});

test("a registration the provider put off is made by the clock, for who began it", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    registers,
  );
  const host = openOAuth(t, [crm]);
  const who = host.as(author);
  crm.instead.push({ path: /\/register$/, say: tooMany(60) });
  const { runId, status } = await who.begin();
  assert.equal(status, "waiting");
  host.later(MINUTE + 1000);
  await host.pass();
  asked(await who.state(runId), "authorize");
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "rateLimited",
    "registered",
  ]);
});

test("a run that asks for an approval another session has had goes on without", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const [first, second, third] = [1, 2, 3].map((n) =>
    host.as({ sessionId: `session-${n}` }),
  ) as [
    ReturnType<typeof host.as>,
    ReturnType<typeof host.as>,
    ReturnType<typeof host.as>,
  ];
  const one = await first.begin();
  const two = await second.begin();
  const three = await third.begin();
  assertTaken(
    await third.get(await crm.approve(await third.goTo(three.runId))),
    three.runId,
  );

  const next = await first.state(one.runId);
  assert.equal(next.status, "success");
  assert.notEqual(next.runId, one.runId);
  // The address of the run that was there answers for the one that is.
  assert.equal((await first.state(one.runId)).runId, next.runId);
  const sent = await second.get(`${OAUTH_RUNS}/${two.runId}/human`);
  assert.equal(new URL(sent.headers.get("location") ?? "").origin, ORIGIN);
  assert.equal((await second.state(two.runId)).status, "success");
  assert.equal(crm.server.counts.authorize, 1);
});

test("a token that is there needs no word from the provider", async (t) => {
  const crm = await provider(t);
  const before = openOAuth(t, [crm]);
  assert.equal(await connect(before, before.as(), crm), 1);
  // Another process has read nothing of the provider yet.
  const host = openOAuth(t, [crm], { store: before.store });
  const down = {
    path: /\/\.well-known\//,
    say: () => new Response(null, { status: 503 }),
  };
  for (let i = 0; i < 20; i += 1) crm.instead.push(down);
  assert.equal((await host.as().begin()).status, "success");
});
