/**
 * What an app of one trade may be stored over, where a caller is lost or given up on,
 * the store fails, or GitHub is silent as well: findings 4 and 5 of
 * verification/kernel-routes/README.md, line by line.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { appKept, twoApps } from "../../verification/kernel-routes/scenes.js";
import {
  Caller,
  failsToKeep,
  openInTurns,
} from "../../verification/kernel-routes/turns.js";
import { alice, GitHub, type Host, RUNS, withApp } from "./host.js";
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
/** How often GitHub was asked about an app since the call `from`. */
const asks = ({ github }: Host, from = 0): number =>
  github.calls.slice(from).filter((call) => call === "GET /app").length;

/** The store has failed as this return kept its app, and its caller is lost with that staged. */
async function leavesStaged(host: Host, one: Session): Promise<void> {
  const fault = failsToKeep(host);
  const lost = await returns(one);
  await lost.until(() => fault.failed);
  while (!(await isStaged(host))) await lost.step();
  fault.stop();
  await givenUpOn(host);
  assert.equal(await ended(host, one), "created");
}

test("an app that was staged is kept where nothing is, though GitHub does not say whether it knows it", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a] = await twoApps(host);
  const [one] = github.apps.map(({ id }) => id);
  const old = await withApp(host);
  deletes(host, await appKept(host));
  await leavesStaged(host, a);
  await old.browser.get(`${RUNS}/${old.runId}/human`);
  assert.equal(await appKept(host), undefined);
  github.instead.push({ path: /^\/app$/, say: reset });
  await (await looks(a)).finish();
  assert.equal(github.instead.length, 0);
  assert.equal(await appKept(host), one);
  await finish(host, a.browser);
  assert.equal(await appKept(host), one);
  await close();
});

test("an app that GitHub has just given is kept where nothing is, also where GitHub does not know it yet", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a] = await twoApps(host);
  const [one] = github.apps.map(({ id }) => id);
  const old = await withApp(host);
  deletes(host, await appKept(host));
  const first = await returns(a);
  await first.until(isTrading);
  await first.step();
  await old.browser.get(`${RUNS}/${old.runId}/human`);
  assert.equal(await appKept(host), undefined);
  const { length } = github.calls;
  github.instead.push({
    path: /^\/app$/,
    say: () => Response.json({ message: "Not Found" }, { status: 404 }),
  });
  while ((await appKept(host)) === undefined) await first.step();
  assert.equal(await appKept(host), one);
  assert.equal(asks(host, length), 0);
  github.instead.pop();
  await first.finish();
  assert.equal(await appKept(host), one);
  await finish(host, a.browser);
  await close();
});

test("a run that takes its trade for free loses the run of the one before while it ends that step, and looks again", async () => {
  let taken = 0;
  for (const turns of [6, 12]) {
    for (let at = 0; ; at += 1) {
      const { host, close } = openInTurns(new GitHub());
      const { github } = host;
      const [a, b] = await twoApps(host);
      const [one] = github.apps.map(({ id }) => id);
      // The run of the second session has its code already, so nothing looks for a
      // trade before `alone` does.
      const lost = await returns(b);
      while ((await ended(host, b)) !== "created") await lost.step();
      await givenUpOn(host);
      await leavesStaged(host, a);
      const other = await looks(b);
      if (!(await other.steps(at))) {
        await close();
        break;
      }
      const had = await ended(host, a);
      // Whoever has the first run is given up on, and its person comes back.
      await host.store.transaction((tx) =>
        tx.cancel({
          tenant: alice.tenantId,
          kind: "kernel-journal",
          id: a.runId,
        }),
      );
      const next = await looks(a);
      await next.steps(turns);
      if (had === "created" && (await ended(host, a)) !== had) taken += 1;
      await other.finish(true);
      await next.finish();
      await other.finish();
      const where = `${at}, beside ${turns} turns of the next caller`;
      assert.equal(github.conversions, 1, where);
      assert.equal(await appKept(host), one, where);
      await close();
    }
  }
  assert.ok(taken > 5, String(taken));
});

test("the end of a return that took an app does not put that one back over the app made since", async () => {
  let made = 0;
  for (let at = 0; ; at += 1) {
    const { host, close } = openInTurns(new GitHub());
    const { github } = host;
    const [a, b] = await twoApps(host);
    const [, two] = github.apps.map(({ id }) => id);
    const first = await returns(a);
    while ((await ended(host, a)) !== "created") await first.step();
    // A third session makes its app now, so the first return finds that one.
    await withApp(host);
    const found = await appKept(host);
    if (!(await first.steps(at))) {
      await close();
      break;
    }
    deletes(host, found);
    await (await returns(b)).finish();
    if ((await appKept(host)) === two) {
      made += 1;
      while (!first.over) {
        await first.steps(1);
        assert.equal(await appKept(host), two, `stopped at ${at}`);
      }
    }
    await first.finish();
    await close();
  }
  assert.ok(made > 5, String(made));
});

test("the end of a trade does not replace an app that was kept as the look before it ended, where the store fails too", async () => {
  let failed = 0;
  for (let at = 0; ; at += 1) {
    let isOver = false;
    for (const skipped of [0, 1, 2]) {
      const { host, close } = openInTurns(new GitHub());
      const { github } = host;
      const [a, b] = await twoApps(host);
      const [, two] = github.apps.map(({ id }) => id);
      // The other return has its app, and says nothing for a minute.
      const other = await returns(b);
      await other.until(isTrading);
      await other.step();
      await givenUpOn(host);
      const first = await returns(a);
      while ((await ended(host, a)) !== "created") await first.step();
      await first.steps(at);
      isOver = first.over || isTrading(first);
      if (!isOver) {
        while ((await appKept(host)) !== two) await other.step();
        while (!first.over && !isTrading(first)) await first.steps(1);
        if (!first.over) {
          // It had looked before that, so its code is sent. Then the store is away for
          // one of the transactions with which it is to keep its app.
          await first.step();
          const of = host.store as {
            transaction: Host["store"]["transaction"];
          };
          const { transaction } = of;
          let left = skipped;
          of.transaction = async (work) => {
            left -= 1;
            if (left >= 0) return transaction(work);
            of.transaction = transaction;
            throw new Error("the store is away");
          };
          // The first of them is under way already.
          while (of.transaction !== transaction) await first.step();
          failed += 1;
        }
        const where = `${at}, and ${skipped} transactions`;
        await first.finish();
        assert.equal(await appKept(host), two, where);
        await other.finish();
        assert.equal(await appKept(host), two, where);
      }
      await close();
    }
    if (isOver) break;
  }
  // Only what comes between the look and the code counts, and that is one place.
  assert.ok(failed >= 3, String(failed));
});

test("a trade that finds another app in use is over with that one, and GitHub is asked about it once", async () => {
  const { host, close } = openInTurns(new GitHub());
  const { github } = host;
  const [a, b] = await twoApps(host);
  const [, two] = github.apps.map(({ id }) => id);
  const other = await returns(b);
  await other.until(isTrading);
  await other.step();
  await givenUpOn(host);
  const first = await returns(a);
  await first.until(isTrading);
  await first.step();
  while ((await appKept(host)) !== two) await other.step();
  const { length } = github.calls;
  while ((await ended(host, a)) === "created") await first.step();
  // The step has ended, and what it changes is in the vault once nothing is staged.
  while (await isStaged(host)) await first.step();
  assert.equal(await ended(host, a), "created,converted");
  assert.equal(await appKept(host), two);
  assert.equal(asks(host, length), 1);
  await first.finish();
  await other.finish();
  await close();
});
