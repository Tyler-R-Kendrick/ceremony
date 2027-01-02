/**
 * A GitHub run goes on at the moments it names though nobody calls it: a
 * hand-off closes, and a rest GitHub asked for ends. All that happens is the
 * operator's timer, which has the host pass over its outbox.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { JournalEntry } from "../../src/kernel/index.js";
import { asked, assertTaken, MINUTE, open, TENANT, type Host } from "./host.js";

const outcomes = (entries: readonly JournalEntry[]): string[] =>
  entries.flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "act"
      ? [entry.result.outcome]
      : [],
  );

/** A run whose code GitHub does not take yet: it asks for a minute's rest. */
async function resting(host: Host) {
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  host.github.instead.push({
    path: /\/conversions$/,
    say: () =>
      Response.json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 429, headers: { "retry-after": "60" } },
      ),
  });
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "waiting");
  return { browser, runId };
}

test("a hand-off nobody comes back from closes with nobody calling", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId, ...begun } = await browser.begin();
  const { requestId } = asked({ runId, ...begun }, "registerApp");
  const back = host.github.create(await browser.page(runId));

  host.later(59 * MINUTE);
  await host.pass();
  assert.deepEqual(outcomes(await host.journal(runId)), []);
  host.later(2 * MINUTE);
  await host.pass("another-tenant");
  assert.deepEqual(outcomes(await host.journal(runId)), []);
  await host.pass();
  const journal = await host.journal(runId);
  assert.deepEqual(outcomes(journal), ["abandoned"]);

  // An app may be there by now, so this run asks for no second one and is over.
  // The old way back is closed, and the person may begin another.
  await browser.get(back);
  assert.equal(host.github.conversions, 0);
  assert.deepEqual(await host.journal(runId), journal);
  assert.equal((await browser.state(runId)).status, "failed");
  const next = await browser.begin();
  assert.notEqual(asked(next, "registerApp").requestId, requestId);
  assert.notEqual(next.runId, runId);
});

test("a rest GitHub asked for ends with nobody calling, and GitHub is left alone until then", async (t) => {
  const host = open(t);
  const { browser, runId } = await resting(host);
  const { length } = host.github.calls;
  await host.pass();
  await browser.state(runId);
  assert.equal(host.github.calls.length, length);

  host.later(MINUTE + 1000);
  await host.pass();
  assert.equal(host.github.conversions, 1);
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "created",
    "rateLimited",
    "converted",
  ]);
  asked(await browser.state(runId), "installApp");
  await host.pass();
  assert.equal(host.github.conversions, 1);
});

test("two passes at once trade the code once", async (t) => {
  const host = open(t);
  const { browser, runId } = await resting(host);
  host.later(MINUTE + 1000);
  await Promise.all([host.pass(), host.pass()]);
  assert.equal(host.github.conversions, 1);
  asked(await browser.state(runId), "installApp");
});

test("a run the host's policy refuses is not gone on with, and is woken once it is allowed", async (t) => {
  const host = open(t);
  const { runId } = await resting(host);
  host.allow(false);
  host.later(MINUTE + 1000);
  const { length } = host.github.calls;
  // That is no failure of the pass, however often it comes back to the run.
  await host.pass(TENANT);
  host.later(2 * MINUTE);
  await host.pass(TENANT);
  assert.equal(host.github.calls.length, length);

  host.allow(true);
  host.later(2 * MINUTE);
  await host.pass();
  assert.equal(host.github.conversions, 1);
  assert.ok(outcomes(await host.journal(runId)).includes("converted"));
});

test("a run whose connection is switched off waits for it, and fails no pass", async (t) => {
  const host = open(t);
  const { runId } = await resting(host);
  const other = { provider: async () => undefined };
  // GitHub is off in the next deployment, and another connection is on.
  const off = open(t, {
    store: host.store,
    kernelGitHub: false,
    kernelOAuth: other,
  } as object);
  // Each has a clock of its own, and the store has that of the first.
  const later = (ms: number) => [host, off].forEach((each) => each.later(ms));
  later(MINUTE + 1000);
  await off.pass();
  later(2 * MINUTE);
  await off.pass();
  assert.equal(host.github.conversions, 0);

  await host.pass();
  assert.equal(host.github.conversions, 1);
  assert.ok(outcomes(await host.journal(runId)).includes("converted"));
});

test("a run whose configuration was taken apart fails no pass", async (t) => {
  let whole = true;
  const host = open(t, {
    configuration: async () => {
      if (!whole) throw new Error("incomplete-github-configuration");
      return { configurationVersion: "v1" };
    },
  } as object);
  await host.as().begin();
  whole = false;
  host.later(61 * MINUTE);
  await host.pass();
  host.later(24 * 60 * MINUTE);
  await host.pass();
});

test("a store that fails does fail the pass", async (t) => {
  let broken = false;
  const host = open(t, {
    configuration: async () => {
      if (broken) throw new Error("the store is away");
      return { configurationVersion: "v1" };
    },
  } as object);
  await host.as().begin();
  broken = true;
  host.later(61 * MINUTE);
  await assert.rejects(host.pass(), /the store is away/);
});

test("each person's run goes on, though another's fails", async (t) => {
  const refused = new Set<string>();
  const host = open(t, {
    authorize: async (actor) => !refused.has(actor.subjectId),
  });
  const runs = [];
  // Whichever of the two is listed first, one of them is behind the other.
  for (const subjectId of ["bob", "carol"]) {
    const browser = host.as({ subjectId, sessionId: `${subjectId}-session` });
    const { runId } = await browser.begin();
    runs.push({ subjectId, runId });
  }
  host.later(61 * MINUTE);
  for (const { subjectId, runId } of runs) {
    refused.clear();
    for (const other of runs) {
      if (other.subjectId !== subjectId) refused.add(other.subjectId);
    }
    await host.pass();
    assert.deepEqual(outcomes(await host.journal(runId)), ["abandoned"]);
    host.later(2 * MINUTE);
  }
});
