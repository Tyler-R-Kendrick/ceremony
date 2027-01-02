/**
 * What becomes of the client and of the refresh token where a provider refuses
 * the client or the request, and tokens that end sooner than a run needs.
 *
 * The errors are written from RFC 6749 (5.2), RFC 7591 (3.2.1) and RFC 9126 (2.3).
 * None was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { asked, MINUTE } from "./host.js";
import {
  connect,
  OAUTH_RUNS,
  openOAuth,
  provider,
  type Provider,
} from "./oauth-host.js";
import { outcomes } from "./person.js";

const TOKEN = /\/token$/;

const author = {
  subjectId: "author",
  sessionId: "author-session",
  capabilities: ["executor" as const, "author" as const],
};

const refuses = (error: string, status: number) => (): Response =>
  Response.json({ error }, { status });

/** A provider the host has to register itself with. */
const registering = (t: TestContext, options = {}): Promise<Provider> =>
  provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [], ...options },
    { registration: { allowed: ["dynamic"] } },
  );

/** The provider's own answer, with these members in place of its own. */
const saying =
  (crm: Provider, members: Readonly<Record<string, unknown>>) =>
  async (request: Request): Promise<Response> => {
    const response = await crm.own(request);
    return Response.json(
      { ...((await response.json()) as object), ...members },
      { status: response.status },
    );
  };

for (const [error, status, outcome] of [
  ["invalid_client", 401, "clientRejected"],
  ["invalid_scope", 400, "requestRejected"],
] as const) {
  test(`a refresh token is good after a refresh answered with ${error}: nobody approves again`, async (t) => {
    const crm = await provider(t);
    const host = openOAuth(t, [crm]);
    const browser = host.as();
    assert.equal(await connect(host, browser, crm), 1);
    host.later(61 * MINUTE);
    crm.instead.push({ path: TOKEN, say: refuses(error, status) });
    const { runId } = await browser.begin();
    assert.equal(outcomes(await host.journal(runId))[0], outcome);
    assert.equal(await connect(host, browser, crm), 0);
    // The double takes a token for spent whatever the error. With one of these
    // the provider refuses before it looks at the token.
    assert.equal(crm.again.splice(0).length, 1);
    assert.equal(crm.grants("refresh_token").length, 1);
  });
}

test("a client refused with a code is replaced", async (t) => {
  const crm = await registering(t);
  const host = openOAuth(t, [crm]);
  const who = host.as(author);
  crm.instead.push({ path: TOKEN, say: refuses("invalid_client", 401) });
  await connect(host, who, crm);
  assert.equal(crm.server.counts.registration, 2);
});

test("a client refused before the person is sent is replaced", async (t) => {
  const crm = await registering(t, {
    pushedAuthorization: true,
    requirePushedAuthorization: true,
  });
  const host = openOAuth(t, [crm]);
  const who = host.as(author);
  const { runId } = await who.begin();
  crm.instead.push({ path: /\/par$/, say: refuses("invalid_client", 401) });
  await who.get(`${OAUTH_RUNS}/${runId}/human`);
  assert.equal(await connect(host, who, crm), 1);
  assert.equal(crm.server.counts.registration, 2);
});

test("a late refusal of the client before does not drop the one there is now", async (t) => {
  const crm = await registering(t);
  const host = openOAuth(t, [crm]);
  const who = host.as(author);
  const alice = host.as();
  assert.equal(await connect(host, who, crm), 1);
  assert.equal(await connect(host, alice, crm), 1);
  host.later(61 * MINUTE);
  const refused = refuses("invalid_client", 401);
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  crm.instead.push({
    path: TOKEN,
    say: async () => {
      arrived.resolve();
      await released.promise;
      return refused();
    },
  });
  const late = alice.begin();
  await arrived.promise;
  crm.instead.push({ path: TOKEN, say: refused });
  await who.begin();
  assert.equal(crm.server.counts.registration, 2);
  released.resolve();
  await late;
  // Alice's refresh token was not taken with the client before, and the author's
  // was not either. Each is sent with the client there is now.
  assert.ok(crm.again.splice(0).length <= 2);
  asked(await host.as({ ...author, sessionId: "next" }).begin(), "authorize");
  assert.equal(crm.server.counts.registration, 2);
});

test("a client whose secret has ended is replaced, and not before", async (t) => {
  const crm = await registering(t);
  const host = openOAuth(t, [crm]);
  crm.instead.push({
    path: /\/register$/,
    say: (request) =>
      saying(crm, {
        client_secret_expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      })(request),
  });
  const begin = (session: string) =>
    host.as({ ...author, sessionId: session }).begin();
  asked(await begin("one"), "authorize");
  host.later(29 * MINUTE);
  asked(await begin("two"), "authorize");
  assert.equal(crm.server.counts.registration, 1);
  host.later(2 * MINUTE);
  asked(await begin("three"), "authorize");
  assert.equal(crm.server.counts.registration, 2);
});

test("runs that refresh at a time, with tokens that end at once, each send the last refresh token", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  // Less than a token has to be good for to count as there.
  const short = { path: TOKEN, say: saying(crm, { expires_in: 30 }) };
  crm.instead.push(...Array.from({ length: 20 }, () => short));
  const browsers = Array.from({ length: 5 }, (_, n) =>
    host.as({ sessionId: `session-${n}` }),
  );
  assert.equal(await connect(host, browsers[0]!, crm), 1);
  host.later(MINUTE);
  const states = await Promise.all(browsers.map((each) => each.begin()));
  for (const { status } of states) assert.equal(status, "success");
  const sent = crm
    .grants("refresh_token")
    .map(({ parameters }) => parameters["refresh_token"]);
  assert.ok(sent.length >= browsers.length, `${sent.length} refreshes`);
  assert.equal(new Set(sent).size, sent.length);
});
