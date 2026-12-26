/** A run that another one goes on in place of, and a return that comes late. */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { githubOperators } from "../../src/server/kernel/github.js";
import { githubFacts } from "../../src/server/kernel/probes.js";
import {
  ACCOUNT,
  asked,
  assertTaken,
  MINUTE,
  open,
  RUNS,
  withApp,
} from "./host.js";

const SILENT = () => new Response(null, { status: 503 });

/** Two sessions of one person ask for the connection, and the first has an app. */
async function twoRuns(host: ReturnType<typeof open>) {
  const second = host.as({ sessionId: "another-session" });
  const { runId } = await second.begin();
  const page = await second.page(runId);
  const first = await withApp(host);
  return { first, second, runId, page };
}

test("the address of a run another one goes on in place of answers for that one", async (t) => {
  const host = open(t);
  const { second, runId } = await twoRuns(host);
  const handed = await second.get(`${RUNS}/${runId}/human`);
  const state = await second.state(runId);
  assert.notEqual(state.runId, runId);
  assertTaken(handed, state.runId);
  asked(state, "installApp");
  assert.equal((await second.begin()).runId, state.runId);
  // Whoever has the old address goes on from there, however late.
  assert.ok((await second.installAt(runId)).startsWith("https://github.com/"));
  host.later(61 * MINUTE);
  await host.pass();
  assert.equal((await second.state(runId)).runId, state.runId);
  // Nobody else gets there by it.
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  assert.equal((await bob.get(`${RUNS}/${runId}`)).status, 403);
});

test("a second app is not taken, and the person is told what to do with it", async (t) => {
  const host = open(t);
  const { second, runId, page } = await twoRuns(host);
  const back = host.github.create(page);
  // While GitHub does not say whether the first is there, neither is taken.
  host.github.instead.push({ path: /^\/app$/, say: SILENT });
  assert.equal((await second.get(back)).status, 503);
  asked(await second.state(runId), "registerApp");
  const told = await second.get(back);
  assert.equal(told.status, 409);
  assert.match(await told.text(), /delete it at GitHub/);
  asked(await second.state(runId), "installApp");
  assertTaken(await second.get(back), (await second.state(runId)).runId);
  assert.equal(host.github.conversions, 1);
});

test("nobody is sent to make an app while GitHub does not say whether one is there", async (t) => {
  const host = open(t);
  const { second, runId } = await twoRuns(host);
  host.github.instead.push({ path: /^\/app$/, say: SILENT });
  assert.equal((await second.get(`${RUNS}/${runId}/human`)).status, 503);
  asked(await second.state(runId), "registerApp");
});

test("an app that is gone from GitHub is in nobody's way", async (t) => {
  const host = open(t);
  const { second, runId, page } = await twoRuns(host);
  host.github.apps.length = 0;
  assert.ok((await second.page(runId)).includes("Continue with GitHub"));
  assertTaken(await second.get(host.github.create(page)), runId);
  assert.equal(host.github.conversions, 2);
  asked(await second.state(runId), "installApp");
});

test("a late return counts only with an installation GitHub has", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  const address = await browser.installAt(runId);
  const request = host.github.install(address, { action: "request" });
  host.later(61 * MINUTE);
  await host.pass();
  const { requestId } = asked(await browser.state(runId), "installApp");
  const made = new URL(request);
  made.searchParams.delete("setup_action");
  made.searchParams.set("installation_id", "999");
  for (const back of [request, made.href]) {
    assert.equal((await browser.get(back)).status, 409);
    const now = asked(await browser.state(runId), "installApp");
    assert.equal(now.requestId, requestId);
  }
  assertTaken(await browser.get(host.github.install(address)), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("an app that may do more than was asked for is none", async () => {
  const answers = async (permissions: Record<string, string>) => {
    const id = 7;
    const app = { appId: id, slug: "app", privateKey: "" };
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const usable = { ...app, privateKey };
    const target = { login: ACCOUNT, kind: "Organization" } as const;
    const calls = {
      fetch: (async () =>
        Response.json({
          id,
          slug: "app",
          owner: { login: ACCOUNT },
          permissions,
        })) as typeof fetch,
    };
    const { probes } = githubFacts(
      { account: ACCOUNT, allows: async () => true },
      calls,
    );
    const { held } = await probes.app({
      read: async (fact) => (fact === "app" ? usable : target),
    });
    const { outcome } = await githubOperators(calls).adoptConfiguredApp({
      values: { target, appConfig: usable },
      attempt: 1,
      idempotencyKey: "key",
    });
    return [held, outcome];
  };
  assert.deepEqual(await answers({ contents: "read", metadata: "read" }), [
    true,
    "adopted",
  ]);
  assert.deepEqual(await answers({ contents: "read", issues: "write" }), [
    false,
    "mismatch",
  ]);
});
