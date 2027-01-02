/** Runs of the GitHub connection whose app or configuration goes meanwhile. */
import assert from "node:assert/strict";
import test from "node:test";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  asked,
  assertTaken,
  INSTALLATION_RETURN,
  MINUTE,
  open,
  ORIGIN,
  RUNS,
  TENANT,
  withApp,
} from "./host.js";

test("an app that is gone from GitHub is made again, and not installed", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  host.github.apps.length = 0;
  assertTaken(await browser.get(`${RUNS}/${runId}/human`), runId);
  asked(await browser.state(runId), "registerApp");
});

test("a GitHub that does not say whether the app is there does not end the hand-off", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  host.github.instead.push({
    path: /^\/app$/,
    say: () => new Response(null, { status: 503 }),
  });
  const back = host.github.install(await browser.installAt(runId));
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("a run begun under another configuration goes on for nobody, and does not stop the timer", async (t) => {
  let configurationVersion = "v1";
  const host = open(t, {
    configuration: async () => ({ configurationVersion }),
  });
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  const journal = await host.journal(runId);

  configurationVersion = "v2";
  for (const address of [back, `${RUNS}/${runId}`, `${RUNS}/${runId}/human`]) {
    assert.equal((await browser.get(address)).status, 403);
  }
  host.later(61 * MINUTE);
  await host.pass();
  assert.deepEqual(await host.journal(runId), journal);
  assert.equal(host.github.conversions, 0);

  const next = await browser.begin();
  assert.notEqual(next.runId, runId);
  asked(next, "registerApp");
});

test("one session has one open run, also when it asks twice at once", async (t) => {
  const host = open(t);
  const browser = host.as();
  await Promise.all([1, 2, 3].map(() => browser.post(RUNS, {})));
  const { runId } = await browser.begin();
  assert.equal((await browser.begin()).runId, runId);
  const journals = (await host.kept()) as { kind: string }[];
  const runs = journals.filter(({ kind }) => kind === "kernel-journal");
  assert.equal(runs.length, 1);
  const elsewhere = await host.as({ sessionId: "another-session" }).begin();
  assert.notEqual(elsewhere.runId, runId);
});

test("a return that cannot be taken now says so, and is taken later", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  const journal = storeJournal(host.store, { tenant: TENANT, runId });
  const held = await journal.hold!("another-caller");
  const refused = await browser.get(back);
  await held?.release();
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /Load this page again/);
  assertTaken(await browser.get(back), runId);
});

test("the routes take the methods they are for and nothing else", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  for (const address of [RUNS, `${RUNS}/${runId}/answer`]) {
    assert.equal((await browser.get(address)).status, 405);
  }
  for (const address of [`${RUNS}/${runId}`, `${RUNS}/${runId}/human`]) {
    assert.equal((await browser.post(address, {})).status, 405);
  }
  for (const address of [`${RUNS}/x`, `${RUNS}/${runId}/else`]) {
    assert.equal((await browser.get(address)).status, 404);
  }
  assert.equal((await browser.post(RUNS, { runId })).status, 400);
  const nobody = await browser.get(
    `${ORIGIN}${INSTALLATION_RETURN}?state=${"A".repeat(43)}`,
  );
  assert.equal(nobody.status, 403);
});
