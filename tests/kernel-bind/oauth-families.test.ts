/** Runs of GitHub and of the authorization code flow on one host. */
import assert from "node:assert/strict";
import test from "node:test";
import { asked, MINUTE, RUNS } from "./host.js";
import {
  altered,
  connect,
  OAUTH_RUNS,
  openOAuth,
  provider,
} from "./oauth-host.js";
import { finish, outcomes } from "./person.js";

test("one timer wakes the runs of both families, in any order", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const github = await host.githubAs().begin();
  asked(github, "registerApp");
  const oauth = await host.as().begin();
  asked(oauth, "authorize");
  // The one is open for ten minutes and the other for an hour.
  host.later(11 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(oauth.runId)), ["abandoned"]);
  assert.deepEqual(outcomes(await host.journal(github.runId)), []);
  host.later(50 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(github.runId)), ["abandoned"]);
  assert.deepEqual(outcomes(await host.journal(oauth.runId)), [
    "abandoned",
    "abandoned",
  ]);
});

test("a run and a return of one family are nothing to the other", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const { github } = host;
  const other = host.githubAs();
  const browser = host.as();
  const app = await other.begin();
  const created = github.create(await other.page(app.runId));
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  const before = await host.kept();

  const toOther = (from: string, to: string): string =>
    altered(from, (url) => {
      url.pathname = new URL(to).pathname;
      url.searchParams.set("iss", crm.server.issuer);
    });
  for (const address of [
    `${RUNS}/${runId}`,
    `${RUNS}/${runId}/human`,
    `${OAUTH_RUNS}/${app.runId}`,
    `${OAUTH_RUNS}/${app.runId}/human`,
    toOther(back, created),
    toOther(created, back),
  ]) {
    const { status } = await browser.get(address);
    assert.ok(status >= 400 && status < 500, `${address}: ${status}`);
  }
  assert.deepEqual(await host.kept(), before);
  assert.equal(github.conversions, 0);
  assert.deepEqual(crm.server.tokenRequests, []);

  // In one session, each goes on to its end.
  await browser.get(back);
  await browser.get(created);
  assert.equal(await connect(host, browser, crm), 0);
  await finish({ ...host, as: host.githubAs }, other);
  assert.equal(github.conversions, 1);
});
