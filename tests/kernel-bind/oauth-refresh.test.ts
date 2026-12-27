/**
 * A token that has ended is replaced with the refresh token there is. One that
 * rotates is sent once, whoever asks for the connection and however many at a
 * time (`provider` of oauth-host.ts checks that at the end of every test), and
 * the one that comes in its place is kept.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { asked, assertTaken, MINUTE } from "./host.js";
import {
  connect,
  held,
  lostReply,
  openOAuth,
  provider,
  tooMany,
  type OAuthBrowser,
  type OAuthHost,
  type Provider,
} from "./oauth-host.js";
import { givenUpOn, outcomes } from "./person.js";

const TOKEN = /\/token$/;

/** A person whose access token has ended, with nobody having used it since. */
async function expired(host: OAuthHost, crm: Provider): Promise<OAuthBrowser> {
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  host.later(61 * MINUTE);
  return browser;
}

test("a token that has ended is replaced, each time with the last refresh token", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  for (const times of [1, 2, 3]) {
    const state = await browser.begin();
    assert.equal(state.status, "success");
    assert.deepEqual(outcomes(await host.journal(state.runId)), ["refreshed"]);
    assert.equal(crm.grants("refresh_token").length, times);
    // Until it ends there is nothing to ask for.
    host.later(30 * MINUTE);
    assert.equal((await browser.begin()).status, "success");
    assert.equal(crm.grants("refresh_token").length, times);
    host.later(31 * MINUTE);
  }
  const sent = crm
    .grants("refresh_token")
    .map(({ parameters }) => parameters["refresh_token"]);
  assert.equal(new Set(sent).size, 3);
});

test("a refresh token that does not rotate goes on being used", async (t) => {
  const crm = await provider(t, "crm", {
    misbehave: { noRefreshRotation: true },
  });
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  for (const times of [1, 2]) {
    assert.equal((await browser.begin()).status, "success");
    assert.equal(crm.grants("refresh_token").length, times);
    host.later(61 * MINUTE);
  }
});

test("two runs that refresh at a time send the refresh token once, and both have the new one", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  const other = host.as({ sessionId: "another-session" });
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const first = browser.begin();
  await out.waiting;
  // The other run comes to the same step while the first call is out.
  const second = other.begin();
  await delay(300);
  assert.equal(crm.grants("refresh_token").length, 1);
  out.release();
  await Promise.all([first, second]);

  assert.equal(await connect(host, browser, crm), 0);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
  // What was kept is the one that came last.
  host.later(61 * MINUTE);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 2);
});

test("many runs that refresh with nothing holding them send it once", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  await expired(host, crm);
  const browsers = [1, 2, 3, 4].map((n) =>
    host.as({ sessionId: `session-${n}` }),
  );
  await Promise.all(browsers.map((each) => each.begin()));
  for (const each of browsers) assert.equal(await connect(host, each, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
});

test("a refresh whose reply was lost is not tried again: the person approves once more", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({ path: TOKEN, say: lostReply(crm) });
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(crm.grants("refresh_token").length, 1);
  host.later(61 * MINUTE);
  assert.equal(await connect(host, browser, crm), 0);
});

test("a caller that is given up on during a refresh leaves nobody stranded", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  const other = host.as({ sessionId: "another-session" });
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const first = browser.begin();
  await out.waiting;
  await givenUpOn({ ...host, as: host.githubAs });
  const second = other.begin();
  await delay(300);
  out.release();
  await Promise.allSettled([first, second]);
  assert.ok((await connect(host, other, crm)) <= 1);
  assert.equal(await connect(host, browser, crm), 0);
  assert.equal(crm.grants("refresh_token").length, 1);
});

test("a refresh the provider did not take is made again when it says so", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({ path: TOKEN, say: tooMany(60) });
  const { runId, status } = await browser.begin();
  assert.equal(status, "waiting");
  const asks = () => crm.calls.filter((call) => TOKEN.test(call)).length;
  const before = asks();
  assert.equal((await browser.state(runId)).status, "waiting");
  assert.equal(asks(), before, "the provider is left alone");
  host.later(MINUTE + 1000);
  assert.equal((await browser.state(runId)).status, "success");
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "rateLimited",
    "refreshed",
  ]);
});

test("a refresh token the provider has withdrawn leads back to the person", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = await expired(host, crm);
  crm.instead.push({
    path: TOKEN,
    say: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  const state = await browser.begin();
  asked(state, "authorize");
  assert.deepEqual(outcomes(await host.journal(state.runId)), [
    "refreshRejected",
  ]);
  assert.equal(await connect(host, browser, crm), 1);
});

test("a code whose reply was lost is not sent again: the person approves once more", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  crm.instead.push({ path: TOKEN, say: lostReply(crm) });
  assert.equal(await connect(host, browser, crm), 2);
  assert.equal(crm.grants("authorization_code").length, 2);
});

test("a request nobody comes back to closes, and a rest ends, with nobody calling", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const begun = await browser.begin();
  const { runId } = begun;
  const { requestId } = asked(begun, "authorize");
  host.later(9 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(runId)), []);
  host.later(2 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(runId)), ["abandoned"]);
  const next = asked(await browser.state(runId), "authorize");
  assert.notEqual(next.requestId, requestId);

  const back = await crm.approve(await browser.goTo(runId));
  crm.instead.push({ path: TOKEN, say: tooMany(60) });
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "waiting");
  assert.deepEqual(crm.grants("authorization_code"), []);
  host.later(MINUTE + 1000);
  await Promise.all([host.pass(), host.pass()]);
  assert.equal(crm.grants("authorization_code").length, 1);
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "abandoned",
    "approved",
    "rateLimited",
    "exchanged",
  ]);
});
