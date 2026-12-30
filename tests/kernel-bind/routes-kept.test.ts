/**
 * What keeps the app that one trade has given from one that another trade gives, line
 * by line: who ends the step of a run that has lost its caller, what an end may
 * replace, and when a person is told that their app is not used.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import { appKept, twoApps } from "../../verification/kernel-routes/scenes.js";
import {
  Caller,
  failsOnce,
  failsToKeep,
  openInTurns,
} from "../../verification/kernel-routes/turns.js";
import {
  ACCOUNT,
  alice,
  asked,
  GitHub,
  type Host,
  MINUTE,
  RUNS,
  withApp,
} from "./host.js";
import { finish, givenUpOn, outcomes, reset, textOf } from "./person.js";

type Session = Awaited<ReturnType<typeof twoApps>>[number];

const NOT_USED = /delete it at GitHub/;
const isTrading = ({ place }: Caller): boolean =>
  place.endsWith("/conversions");
const returns = ({ browser, back }: Session) =>
  Caller.of(() => browser.get(back));
const looks = ({ browser, runId }: Session) =>
  Caller.of(() => browser.get(`${RUNS}/${runId}`));
const pages = ({ browser, runId }: Session) =>
  Caller.of(() => browser.get(`${RUNS}/${runId}/human`));
/** How the steps of a run of this session have ended. */
const ended = async (host: Host, { runId }: Session): Promise<string> =>
  outcomes(await host.journal(runId)).join();
const vaultOf = ({ store }: Host) =>
  storeVault(store, {
    tenant: alice.tenantId,
    vault: JSON.stringify([
      githubAppAccess.id,
      alice.subjectId,
      "v1",
      ACCOUNT.toLowerCase(),
    ]),
  });
const deletes = ({ github }: Host, app: number | undefined): void => {
  const at = github.apps.findIndex(({ id }) => id === app);
  assert.ok(at >= 0);
  github.apps.splice(at, 1);
};

/**
 * A run whose caller is lost: the store has failed as it kept its app, and it has
 * staged the end of its step, or not come so far.
 */
async function leftBy(host: Host, one: Session, staged: boolean) {
  const fault = failsToKeep(host);
  const lost = await returns(one);
  await lost.until(() => fault.failed);
  if (staged) {
    // The stage is the next thing it puts into the vault.
    const { store } = host;
    const isStaged = () =>
      store.transaction(async (tx) => {
        const all = await tx.list(alice.tenantId, "kernel-vault", 1000);
        return all.some(({ value }) =>
          JSON.stringify(value).includes('"converted"'),
        );
      });
    for (let left = 40; left > 0 && !(await isStaged()); left -= 1) {
      await lost.step();
    }
    assert.ok(await isStaged());
  }
  fault.stop();
  await givenUpOn(host);
  assert.equal(await ended(host, one), "created");
}

test("whoever loses the run of a trade while they end its step looks for the trade again", async () => {
  let taken = 0;
  for (const isBefore of [true, false]) {
    for (let at = 0; ; at += 1) {
      const { host, close } = openInTurns(new GitHub());
      const { github } = host;
      const [a, b] = await twoApps(host);
      const [one, two] = github.apps.map(({ id }) => id);
      await leftBy(host, a, true);
      const other = await returns(b);
      if (!(await other.steps(at))) {
        await close();
        break;
      }
      const had = await ended(host, a);
      await givenUpOn(host);
      // The person of the first run has it go on, before the other one or after it.
      const next = await looks(a);
      await next.steps(isBefore ? 100 : 12);
      if (had !== (await ended(host, a))) taken += 1;
      const answer = await other.finish();
      const where = `${at}, ${isBefore ? "after" : "beside"} the next caller`;
      assert.ok(answer !== undefined && answer.status < 500, where);
      const before = await appKept(host);
      await next.finish();
      const kept = await appKept(host);
      if (github.conversions === 2) {
        assert.equal(kept, two, where);
        assert.equal(before, two, where);
      } else assert.equal(kept, one, where);
      await close();
    }
  }
  assert.ok(taken > 5, String(taken));
});

test("a run that has its code already ends the step of the lost one too before it trades", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  const [one] = github.apps.map(({ id }) => id);
  // The other return is lost once its code is taken.
  const lost = await returns(b);
  while ((await ended(host, b)) !== "created") await lost.step();
  await givenUpOn(host);
  await leftBy(host, a, true);
  await (await looks(b)).finish();
  assert.equal(await ended(host, a), "created,converted");
  assert.equal(github.conversions, 1);
  assert.equal(await appKept(host), one);
  await finish(host, b.browser);
  await close();
});

test("the next caller of a run does not store an app that was dropped since", async () => {
  const { host, close } = openInTurns(new GitHub());
  const [a] = await twoApps(host);
  const [one] = host.github.apps.map(({ id }) => id);
  const lost = await returns(a);
  while ((await appKept(host)) !== one) await lost.step();
  // The end of its step is in the journal, and the vault does not follow yet.
  while ((await ended(host, a)) === "created") await lost.step();
  await givenUpOn(host);
  deletes(host, one);
  await vaultOf(host).delete("app");
  const next = await looks(a);
  while (!next.over) {
    await next.steps(1);
    assert.equal(await appKept(host), undefined);
  }
  assert.match(await ended(host, a), /^created,converted/);
  await close();
});

test("a store that fails as the step of another run is ended ends the request, and no code is traded", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  await leftBy(host, a, true);
  const fault = failsToKeep(host);
  const back = await returns(b);
  const { status } = (await back.finish()) ?? {};
  assert.equal(status, 503);
  assert.ok(fault.failed);
  fault.stop();
  assert.equal(github.conversions, 1);
  assert.equal(await ended(host, b), "");
  await (await returns(b)).finish();
  assert.equal(github.conversions, 1);
  assert.equal(await appKept(host), github.apps[0]?.id);
  await finish(host, b.browser);
  await close();
});

test("a run whose step was ended by another one is woken all the same, and goes on", async () => {
  const { host, close } = openInTurns(new GitHub());
  const [a, b] = await twoApps(host);
  const [, two] = host.github.apps.map(({ id }) => id);
  await leftBy(host, a, false);
  await (await returns(b)).finish();
  assert.equal(await appKept(host), two);
  assert.equal(await ended(host, a), "created,#defect");
  // Its person does not come back. A pass over the outbox takes it further.
  host.later(2 * MINUTE);
  await host.pass();
  asked(await a.browser.state(a.runId), "installApp");
  const last = (await host.journal(a.runId)).at(-1);
  assert.equal(last?.kind, "begin");
  assert.equal(await appKept(host), two);
  await close();
});

test("a run that waits for its person is left as it is by whoever takes over its trade", async () => {
  const { host, close } = openInTurns(new GitHub());
  const [a, b] = await twoApps(host);
  // The other return is lost once its code is taken.
  const lost = await returns(b);
  while ((await ended(host, b)) !== "created") await lost.step();
  await givenUpOn(host);
  const fault = failsToKeep(host);
  await (await returns(a)).finish();
  assert.ok(fault.failed);
  // Its step is over with its app kept, and the trade is still there.
  assert.ok(await vaultOf(host).get("#trade"));
  const before = await host.journal(a.runId);
  assert.equal(before.at(-1)?.kind, "begin");
  // Not even a request that has passed its hour ends by that.
  host.later(61 * MINUTE);
  await (await looks(b)).finish();
  assert.match(await ended(host, b), /converted$/);
  assert.deepEqual(await host.journal(a.runId), before);
  assert.equal(host.github.conversions, 1);
  await close();
});

/**
 * The first return has the reply to its code and says nothing for a minute, and the
 * other one keeps its own app. Answers the first one, about to keep its app too.
 */
async function late(host: Host, a: Session, b: Session): Promise<Caller> {
  const first = await returns(a);
  await first.until(isTrading);
  await first.step();
  await givenUpOn(host);
  await (await returns(b)).finish();
  assert.equal(await appKept(host), host.github.apps[1]?.id);
  return first;
}

test("an app that is there stays where GitHub does not say whether it knows it", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  const first = await late(host, a, b);
  github.instead.push({ path: /^\/app$/, say: reset });
  await first.finish();
  assert.equal(github.instead.length, 0);
  assert.equal(await appKept(host), github.apps[1]?.id);
  await close();
});

test("a deleted app that is stored once more gives way to one that GitHub knows", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  const [one, two] = github.apps.map(({ id }) => id);
  const other = await returns(b);
  while ((await appKept(host)) !== two) await other.step();
  // Its trade is over, and the end of its step is not staged yet.
  while ((await vaultOf(host).get("#trade")) !== undefined) await other.step();
  deletes(host, two);
  await vaultOf(host).delete("app");
  // The first return finds no app, and is out with its code.
  const first = await returns(a);
  await first.until(isTrading);
  await first.step();
  // The other one has just got its app, so it stores it where nothing is.
  while ((await appKept(host)) !== two) await other.step();
  await first.finish();
  assert.equal(await appKept(host), one);
  await other.finish();
  assert.equal(await appKept(host), one);
  assert.equal(github.conversions, 2);
  await finish(host, a.browser);
  await close();
});

for (const [what, silent] of [
  ["does not know that one either", false],
  ["does not say whether it knows that one", true],
] as const) {
  test(`a deleted app gives way to one that GitHub has just given, though GitHub ${what}`, async () => {
    const { host, close } = openInTurns(new GitHub());
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [one, two] = github.apps.map(({ id }) => id);
    const first = await late(host, a, b);
    deletes(host, two);
    if (silent) {
      // An app that GitHub does not know is asked about first, and signs as itself.
      const say = async (request: Request): Promise<Response> => {
        const response = await github.fetch(request);
        if (response.ok) return reset();
        github.instead.push({ path: /^\/app$/, say });
        return response;
      };
      github.instead.push({ path: /^\/app$/, say });
    } else deletes(host, one);
    let isKept = false;
    while (!first.over) {
      await first.steps(1);
      isKept ||= (await appKept(host)) === one;
    }
    // GitHub was not asked about it before it was kept. The look after that drops one
    // that is gone.
    assert.ok(isKept);
    if (silent) assert.equal(await appKept(host), one);
    await close();
  });
}

test("a deleted app gives way to one that the store did not keep at once", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  const [one, two] = github.apps.map(({ id }) => id);
  // The other caller has its app, and is given up on.
  const other = await returns(b);
  await other.until(isTrading);
  await other.step();
  await givenUpOn(host);
  const fault = failsToKeep(host);
  const first = await returns(a);
  await first.until(() => fault.failed);
  fault.stop();
  // It keeps its app late, and the person deletes that one.
  while ((await appKept(host)) !== two) await other.step();
  deletes(host, two);
  await first.finish();
  assert.equal(await appKept(host), one);
  await other.finish();
  assert.equal(await appKept(host), one);
  await finish(host, a.browser);
  await close();
});

test("the end of a trade is over where its app was deleted and dropped before", async () => {
  let dropped = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const [a, b] = await twoApps(host);
    const [one] = host.github.apps.map(({ id }) => id);
    const first = await returns(a);
    while ((await appKept(host)) !== one) await first.step();
    if (!(await first.steps(at))) {
      await close();
      break;
    }
    deletes(host, one);
    // The page of another run finds the app gone.
    await vaultOf(host).delete("app");
    if ((await ended(host, a)) === "created") dropped += 1;
    let left = 200;
    while (!first.over && left-- > 0) await first.steps(1);
    assert.ok(first.over, `it never ends, stopped at ${at}`);
    await b.browser.get(b.back);
    await finish(host, b.browser, String(at));
    await close();
  }
  assert.ok(dropped > 0);
});

test("an app that is there is not stored once more as the trade ends", async () => {
  const { host, close } = openInTurns(new GitHub());
  const [a] = await twoApps(host);
  const first = await returns(a);
  while ((await appKept(host)) === undefined) await first.step();
  const kept = await vaultOf(host).version("app");
  const { calls } = host.github;
  const since = calls.length;
  await first.finish();
  // GitHub is asked nothing more about it either.
  assert.deepEqual(calls.slice(since), []);
  assert.equal(await ended(host, a), "created,converted");
  assert.equal(await vaultOf(host).version("app"), kept);
  await close();
});

test("a code that the store has not noted is not sent", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a] = await twoApps(host);
  const first = await returns(a);
  await first.until(isTrading);
  const { calls } = github;
  const sent = () => calls.filter((call) => call.endsWith("/conversions"));
  assert.equal(sent().length, 0);
  await close();

  const again = openInTurns(new GitHub());
  const [other] = await twoApps(again.host);
  const back = await returns(other);
  const vault = vaultOf(again.host);
  // The note is the last thing that is put before the code is sent.
  while ((await vault.get("#trade")) === undefined) await back.step();
  const fault = failsOnce(
    again.host,
    ({ kind }, value) =>
      kind === "kernel-vault" && (value as { value?: unknown })?.value === true,
    new Error("the store is away"),
  );
  await back.finish().catch(() => undefined);
  assert.ok(fault.failed);
  fault.stop();
  await finish(again.host, other.browser);
  assert.equal(again.host.github.conversions, 1);
  assert.equal(await appKept(again.host), again.host.github.apps[0]?.id);
  await again.close();
});

test("nobody is told that their app is not used while there is no other one", async () => {
  let told = 0;
  let without = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const [a] = await twoApps(host);
    const { runId, browser } = await withApp(host);
    const back = await returns(a);
    if (!(await back.steps(at))) {
      await close();
      break;
    }
    // The app that the return has found is deleted, and its own page drops it.
    deletes(host, await appKept(host));
    await (await pages({ browser, runId } as Session)).finish();
    const isSent = host.github.conversions > 1;
    const answer = await back.finish();
    // What it says rests on two reads, that of the app and then that of its code.
    if (back.turns - at < 2) {
      await close();
      continue;
    }
    assert.ok(answer !== undefined);
    const isTold = NOT_USED.test(await textOf(answer));
    if (isTold) told += 1;
    if (!isSent && (await appKept(host)) === undefined) {
      without += 1;
      assert.ok(!isTold, `told before turn ${at}`);
    }
    await close();
  }
  assert.ok(told + without > 0);
  assert.ok(without > 0, `told ${told} times`);
});
