/**
 * An app that GitHub has given is not given up for a deleted one where an answer of
 * GitHub is lost, or GitHub does not know the new app yet: finding 6 of
 * verification/kernel-routes/README.md.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import {
  appKept,
  hostsOn,
  STORES,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import { Caller, failsToKeep } from "../../verification/kernel-routes/turns.js";
import { ACCOUNT, alice, asked, type Host, RUNS } from "./host.js";
import { finish, givenUpOn, outcomes, reset } from "./person.js";

type Session = Awaited<ReturnType<typeof twoApps>>[number];

const isTrading = ({ place }: Caller): boolean =>
  place.endsWith("/conversions");
const returns = ({ browser, back }: Session) =>
  Caller.of(() => browser.get(back));
const looks = ({ browser, runId }: Session) =>
  Caller.of(() => browser.get(`${RUNS}/${runId}`));
/** How the steps of a run of this session have ended. */
const ended = async (host: Host, { runId }: Session): Promise<string> =>
  outcomes(await host.journal(runId)).join();
const isStaged = ({ store }: Host): Promise<boolean> =>
  store.transaction(async (tx) => {
    const all = await tx.list(alice.tenantId, "kernel-vault", 1000);
    return all.some(({ value }) =>
      JSON.stringify(value).includes('"converted"'),
    );
  });
const deletes = ({ github }: Host, app: number | undefined): void => {
  const at = github.apps.findIndex(({ id }) => id === app);
  assert.ok(at >= 0);
  github.apps.splice(at, 1);
};
const isTraded = async ({ store }: Host): Promise<boolean> => {
  const vault = storeVault(store, {
    tenant: alice.tenantId,
    vault: JSON.stringify([
      githubAppAccess.id,
      alice.subjectId,
      "v1",
      ACCOUNT.toLowerCase(),
    ]),
  });
  return (await vault.get("#trade")) === undefined;
};

const unknown = (): Response =>
  Response.json(
    { message: "A JSON web token could not be decoded" },
    { status: 401 },
  );

/**
 * GitHub's answer to the question numbered `at` about an app is not its own but `say`.
 * With `ofKnown` only the questions count that GitHub would say yes to. Answers
 * whether it came to that.
 */
function instead(
  { github }: Host,
  at: number,
  say: () => Response,
  ofKnown = false,
): () => boolean {
  let left = at;
  const ask = async (request: Request): Promise<Response> => {
    const response = await github.fetch(request);
    if (ofKnown && !response.ok) {
      github.instead.push({ path: /^\/app$/, say: ask });
      return response;
    }
    if (left === 0) {
      left = -1;
      return say();
    }
    left -= 1;
    github.instead.push({ path: /^\/app$/, say: ask });
    return response;
  };
  github.instead.push({ path: /^\/app$/, say: ask });
  return () => left < 0;
}

/**
 * The deleted app of the second session is stored once more while the first one is out
 * with its code. Answers the first one, which has the reply, and the other caller.
 */
async function storedOnceMore(host: Host, a: Session, b: Session) {
  const two = host.github.apps[1]?.id;
  const other = await returns(b);
  while ((await appKept(host)) !== two) await other.step();
  // Its trade is over, and the end of its step is not staged yet.
  while (!(await isTraded(host))) await other.step();
  const third = host.as({ sessionId: "session-c" });
  const { runId } = await third.begin();
  asked(await third.state(runId), "installApp");
  deletes(host, two);
  // The page of a third session finds the app gone, and drops it.
  await third.get(`${RUNS}/${runId}/human`);
  assert.equal(await appKept(host), undefined);
  const first = await returns(a);
  await first.until(isTrading);
  await first.step();
  while ((await appKept(host)) !== two) await other.step();
  return { first, other };
}

for (const store of STORES) {
  for (const [what, say, ofKnown] of [
    ["is silent once", reset, false],
    ["does not know a new app at once", unknown, true],
  ] as const) {
    test(`a new app is not given up for a deleted one where GitHub ${what}, on ${store}`, async (t) => {
      const opens = await hostsOn(t, store);
      let hits = 0;
      for (let at = 0; ; at += 1) {
        const { host, close } = await opens();
        const { github } = host;
        const [a, b] = await twoApps(host);
        const [one] = github.apps.map(({ id }) => id);
        const { first, other } = await storedOnceMore(host, a, b);
        const isHit = instead(host, at, say, ofKnown);
        // Until its app is kept: what comes then is a look like any other.
        while (!first.over && (await appKept(host)) !== one) await first.step();
        const where = `question ${at}`;
        assert.equal(await appKept(host), one, where);
        const was = isHit();
        if (was) hits += 1;
        github.instead.length = 0;
        await first.finish();
        await other.finish();
        assert.equal(await appKept(host), one, where);
        assert.match(await ended(host, a), /^created,converted/, where);
        await finish(host, a.browser, where);
        assert.equal(github.conversions, 2, where);
        await close();
        if (!was) break;
      }
      // The new app is not asked about at all, and the other one is.
      if (ofKnown) assert.equal(hits, 0);
      else assert.ok(hits > 0);
    });
  }

  test(`a run whose app waits for GitHub's word on another one is ended before a code is traded, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    const { host, close } = await opens();
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [one] = github.apps.map(({ id }) => id);
    const { first, other } = await storedOnceMore(host, a, b);
    // The step of the other run is over, and nothing is staged for it.
    while (await isStaged(host)) await other.step();
    const isHit = instead(host, 0, reset);
    while (!(await isStaged(host))) await first.step();
    assert.ok(isHit());
    // Its trade is not over, and its caller is lost here.
    assert.equal(await isTraded(host), false);
    await givenUpOn(host);
    // The person makes one more app for the other run, whose return looks for a trade.
    await finish(host, b.browser);
    assert.equal(await ended(host, a), "created,converted");
    assert.equal(await appKept(host), one);
    assert.equal(github.conversions, 2);
    await close();
  });

  for (const [what, say] of [
    ["does not say whether it knows", reset],
    ["does not know yet", unknown],
  ] as const) {
    test(`a deleted app gives way to a new one that the store did not keep at once and GitHub ${what}, on ${store}`, async (t) => {
      const opens = await hostsOn(t, store);
      const { host, close } = await opens();
      const { github } = host;
      const [a, b] = await twoApps(host);
      const [one, two] = github.apps.map(({ id }) => id);
      const other = await returns(b);
      await other.until(isTrading);
      await other.step();
      await givenUpOn(host);
      const fault = failsToKeep(host);
      const first = await returns(a);
      await first.until(() => fault.failed);
      fault.stop();
      while ((await appKept(host)) !== two) await other.step();
      deletes(host, two);
      instead(host, 0, say, true);
      while ((await ended(host, a)) === "created") await first.step();
      while (await isStaged(host)) await first.step();
      assert.equal(await appKept(host), one);
      github.instead.length = 0;
      await first.finish();
      await other.finish();
      assert.equal(await appKept(host), one);
      await finish(host, a.browser);
      assert.equal(github.conversions, 2);
      await close();
    });
  }

  test(`an app that is there stays where GitHub says nothing of it twice, and the run goes on with it, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    const { host, close } = await opens();
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [, two] = github.apps.map(({ id }) => id);
    // The other caller has its app, and is given up on.
    const other = await returns(b);
    await other.until(isTrading);
    await other.step();
    await givenUpOn(host);
    const first = await returns(a);
    await first.until(isTrading);
    await first.step();
    while ((await appKept(host)) !== two) await other.step();
    const say = reset;
    github.instead.push({ path: /^\/app$/, say }, { path: /^\/app$/, say });
    while (!first.over) {
      await first.steps(1);
      assert.equal(await appKept(host), two);
    }
    assert.equal(github.instead.length, 0);
    assert.ok(first.answer !== undefined && first.answer.status < 500);
    assert.match(await ended(host, a), /^created,converted/);
    await other.finish();
    await finish(host, a.browser);
    assert.equal(await appKept(host), two);
    await close();
  });

  for (const [what, isDeleted] of [
    ["is kept where GitHub does not say whether it knows it", false],
    ["is not kept where GitHub does not know it", true],
  ] as const) {
    test(`an app that a lost caller had staged beside a deleted one ${what}, on ${store}`, async (t) => {
      const opens = await hostsOn(t, store);
      const { host, close } = await opens();
      const { github } = host;
      const [a, b] = await twoApps(host);
      const [one, two] = github.apps.map(({ id }) => id);
      const other = await returns(b);
      await other.until(isTrading);
      await other.step();
      await givenUpOn(host);
      const fault = failsToKeep(host);
      const lost = await returns(a);
      await lost.until(() => fault.failed);
      while (!(await isStaged(host))) await lost.step();
      fault.stop();
      while ((await appKept(host)) !== two) await other.step();
      await givenUpOn(host);
      assert.equal(await ended(host, a), "created");
      deletes(host, two);
      if (isDeleted) deletes(host, one);
      else instead(host, 0, reset, true);
      const next = await looks(a);
      let isKept = false;
      while (!next.over) {
        await next.steps(1);
        isKept ||= (await appKept(host)) === one;
      }
      assert.match(await ended(host, a), /^created,converted/);
      assert.equal(isKept, !isDeleted);
      if (!isDeleted) assert.equal(await appKept(host), one);
      await close();
    });
  }
}
