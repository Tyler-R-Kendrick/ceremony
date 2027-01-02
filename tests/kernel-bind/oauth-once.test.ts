/**
 * What is good for once, where the provider answers but does not say what came of
 * it, and what a person has in one place that another may not use.
 *
 * The answers with an error are written from RFC 6749 and RFC 9110. None was
 * recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { asked, assertTaken, MINUTE } from "./host.js";
import {
  connect,
  held,
  OAUTH_RUNS,
  openOAuth,
  Provider,
  provider,
  tooMany,
  type OAuthBrowser,
  type OAuthHost,
} from "./oauth-host.js";
import { outcomes } from "./person.js";

const TOKEN = /\/token$/;

/** The provider does what it is asked for, and then answers with a 500. */
const failsAfter = (one: Provider) => async (request: Request) => {
  await (await one.own(request)).body?.cancel();
  return new Response(null, { status: 500 });
};

/** A person whose access token has ended. */
async function expired(host: OAuthHost, one: Provider): Promise<OAuthBrowser> {
  const browser = host.as();
  assert.equal(await connect(host, browser, one), 1);
  host.later(61 * MINUTE);
  return browser;
}

const sessions = (host: OAuthHost, count: number): OAuthBrowser[] =>
  Array.from({ length: count }, (_, n) =>
    host.as({ sessionId: `session-${n}` }),
  );

test("a refresh answered with a 500 is not made again: the person approves once more", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({ path: TOKEN, say: failsAfter(crm) });
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(crm.grants("refresh_token").length, 1);
  assert.equal(crm.grants("authorization_code").length, 2);
});

test("many runs send a refresh token once, though the answer is a 500", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  await expired(host, crm);
  crm.instead.push({ path: TOKEN, say: failsAfter(crm) });
  const browsers = sessions(host, 5);
  await Promise.all(browsers.map((each) => each.begin()));
  assert.equal(crm.grants("refresh_token").length, 1);
  let approvals = 0;
  for (const each of browsers) approvals += await connect(host, each, crm);
  assert.equal(approvals, 1);
  assert.equal(crm.grants("refresh_token").length, 1);
});

test("a code answered with a 500 is not sent again: the person approves once more", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  crm.instead.push({ path: TOKEN, say: failsAfter(crm) });
  assert.equal(await connect(host, host.as(), crm), 2);
  const codes = crm
    .grants("authorization_code")
    .map(({ parameters }) => parameters["code"]);
  assert.equal(codes.length, 2);
  assert.equal(new Set(codes).size, 2);
});

test("a refresh the provider was not there for is made again, and nobody is asked", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({
    path: TOKEN,
    say: () => new Response(null, { status: 503 }),
  });
  assert.equal(await connect(host, browser, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
});

test("a run that comes while another refreshes is not told to have the person approve", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  await expired(host, crm);
  const [first, ...others] = sessions(host, 4) as [
    OAuthBrowser,
    ...OAuthBrowser[],
  ];
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const begun = [first.begin()];
  await out.waiting;
  begun.push(...others.map((each) => each.begin()));
  await delay(300);
  out.release();
  for (const { status, runId } of await Promise.all(begun)) {
    assert.equal(status, "success");
    assert.deepEqual(outcomes(await host.journal(runId)), ["refreshed"]);
  }
  assert.equal(crm.grants("refresh_token").length, 1);
});

test("a refresh for less than was asked for leaves no connection", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({
    path: TOKEN,
    say: async (request) => {
      const body = (await (await crm.own(request)).json()) as object;
      return Response.json({ ...body, scope: "items.read" });
    },
  });
  asked(await browser.begin(), "authorize");
  asked(await host.as({ sessionId: "another-session" }).begin(), "authorize");
  assert.equal(await connect(host, browser, crm), 1);
});

test("a code that waits to be traded is there for no other session of the person", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  crm.instead.push({ path: TOKEN, say: tooMany(60) });
  assertTaken(
    await browser.get(await crm.approve(await browser.goTo(runId))),
    runId,
  );
  assert.equal((await browser.state(runId)).status, "waiting");

  const other = host.as({ sessionId: "another-session" });
  const theirs = await other.begin();
  asked(theirs, "authorize");
  host.later(MINUTE + 1000);
  asked(await other.state(theirs.runId), "authorize");
  assert.deepEqual(crm.server.tokenRequests, []);

  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(crm.grants("authorization_code").length, 1);
});

test("somebody else in the same session has neither the run nor its return", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  // Both are in the session of `alice`.
  const bob = host.as({ subjectId: "bob" });
  for (const address of [
    back,
    `${OAUTH_RUNS}/${runId}`,
    `${OAUTH_RUNS}/${runId}/human`,
  ]) {
    assert.equal((await bob.get(address)).status, 403, address);
  }
  assert.deepEqual(crm.server.tokenRequests, []);
  assert.notEqual((await bob.begin()).runId, runId);
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("a change of the configuration asks the person again", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  host.configure("v2");
  asked(await browser.begin(), "authorize");
  assert.equal(await connect(host, browser, crm), 1);
});

test("what is approved for one provider is there for no other of the same issuer", async (t) => {
  const crm = await provider(t);
  const second = new Provider("second", crm.server, crm.policy);
  const host = openOAuth(t, [crm, second]);
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  asked(await browser.begin("second"), "authorize");
});

test("what is approved at one issuer is not there at another of the same name", async (t) => {
  const crm = await provider(t);
  const before = openOAuth(t, [crm]);
  assert.equal(await connect(before, before.as(), crm), 1);
  // The operator has forgotten to change the version.
  const moved = await provider(t);
  const host = openOAuth(t, [moved], { store: before.store });
  asked(await host.as().begin(), "authorize");
});
