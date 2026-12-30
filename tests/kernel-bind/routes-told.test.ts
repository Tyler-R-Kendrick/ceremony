/**
 * Whoever is told that the app they have just created is not used, and that they can
 * delete it, has no app of their own in use: finding 9 of
 * verification/kernel-routes/README.md.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  appKept,
  hostsOn,
  STORES,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import { Caller } from "../../verification/kernel-routes/turns.js";
import { type Host, RUNS } from "./host.js";
import { finish, givenUpOn, outcomes, textOf } from "./person.js";

type Session = Awaited<ReturnType<typeof twoApps>>[number];
interface Scene {
  readonly host: Host;
  readonly a: Session;
  readonly b: Session;
  /** The app that the first session has made. */
  readonly own: number;
}

const isTrading = ({ place }: Caller): boolean =>
  place.endsWith("/conversions");
const hasEnded = async (host: Host, { runId }: Session, outcome: string) =>
  outcomes(await host.journal(runId)).includes(outcome);

/** The other session's return, from its beginning to its end. */
const otherReturns = async ({ b }: Scene): Promise<void> => {
  await (await Caller.of(() => b.browser.get(b.back))).finish();
};
/** The person deletes the app that is kept, and the other session's page drops its record. */
const otherDrops = async ({ host, b }: Scene): Promise<void> => {
  const kept = await appKept(host);
  const { apps } = host.github;
  const at = apps.findIndex(({ id }) => id === kept);
  if (at >= 0) apps.splice(at, 1);
  const page = () => b.browser.get(`${RUNS}/${b.runId}/human`);
  await (await Caller.of(page)).finish();
};

/** What one test saw of the answers to the returns of the first session. */
function answers(t: TestContext) {
  const wrong: string[] = [];
  let schedules = 0;
  let told = 0;
  return {
    /** Takes the end of this return, and looks what is in the vault right then. */
    async take({ host, own }: Scene, caller: Caller, where: string) {
      const response = await caller.finish();
      assert.ok(response !== undefined && response.status < 500, where);
      const kept = await appKept(host);
      schedules += 1;
      if (!/delete it at GitHub/.test(await textOf(response))) return;
      told += 1;
      if (kept === own) wrong.push(where);
    },
    /** Whether somebody was told so, or the case the test is about has come. */
    check(isReached = told > 0) {
      const seen = `${schedules} schedules, told in ${told}, wrong in ${wrong.length}`;
      t.diagnostic(seen);
      assert.deepEqual(wrong.slice(0, 8), [], seen);
      assert.ok(isReached, "the case does not come");
    },
  };
}

for (const store of STORES) {
  const stride = store === "SQLite" ? 3 : 11;
  const opened = async (t: TestContext) => {
    const opens = await hostsOn(t, store);
    return async () => {
      const { host, close } = await opens();
      const [a, b] = await twoApps(host);
      const own = host.github.apps[0]?.id;
      assert.ok(own !== undefined);
      return { scene: { host, a, b, own }, close };
    };
  };

  test(`finding 9: whose own code is traded after all, as the app found in its place is gone, is not told to delete the new one, on ${store}`, async (t) => {
    const opens = await opened(t);
    const seen = answers(t);
    let isBefore = true;
    for (let at = 0; isBefore; at += 1) {
      let more = true;
      for (let gap = at % stride; more; gap += stride) {
        const { scene, close } = await opens();
        const { host, a, b } = scene;
        const first = await Caller.of(() => a.browser.get(a.back));
        // From when its code is taken until it is sent, it may find another app.
        while (!(await hasEnded(host, a, "created"))) await first.step();
        for (let left = at; left > 0 && !isTrading(first); left -= 1) {
          await first.steps(1);
        }
        isBefore = !isTrading(first);
        await otherReturns(scene);
        more = await first.steps(gap);
        if (more) await otherDrops(scene);
        const where = `the other app comes ${at} turns after the code is taken, and goes ${gap} later`;
        await seen.take(scene, first, where);
        if (gap < stride) {
          await b.browser.get(`${RUNS}/${b.runId}/human`);
          await finish(host, b.browser, where);
        }
        await close();
      }
    }
    seen.check();
  });

  test(`finding 9: ... nor where the return came twice, and the other one has its code traded, on ${store}`, async (t) => {
    const opens = await opened(t);
    const seen = answers(t);
    for (let at = 0, more = true; more; at += 1) {
      const { scene, close } = await opens();
      const { a } = scene;
      await otherReturns(scene);
      const back = () => a.browser.get(a.back);
      const first = await Caller.of(back);
      more = await first.steps(at);
      if (more) {
        await otherDrops(scene);
        await (await Caller.of(back)).finish();
      }
      await seen.take(scene, first, `the app goes before turn ${at}`);
      await close();
    }
    seen.check();
  });

  test(`finding 9: ... nor where it finds the app that a caller of its own run has kept, which was given up on, on ${store}`, async (t) => {
    const opens = await opened(t);
    const seen = answers(t);
    let found = 0;
    for (let at = 0, more = true; more; at += 1) {
      let isUnderWay = true;
      for (let turns = at % stride; isUnderWay; turns += stride) {
        const { scene, close } = await opens();
        const { host, a } = scene;
        const back = () => a.browser.get(a.back);
        const second = await Caller.of(back);
        more = await second.steps(at);
        // From then on it is itself the one that has the code to trade.
        more &&= !(await hasEnded(host, a, "created"));
        const first = await Caller.of(back);
        while (!first.over && !isTrading(first)) await first.steps(1);
        if (!first.over) await first.step();
        await givenUpOn(host);
        isUnderWay = await second.steps(turns);
        // Its app is kept late, and it finds that it has lost the run.
        await first.finish();
        const where = `stopped at ${at}, and ${turns} turns later`;
        const late = await appKept(host);
        await seen.take(scene, second, where);
        const steps = outcomes(await host.journal(a.runId)).join();
        if (late !== undefined && steps === "created,#defect,converted") {
          found += 1;
        }
        await close();
      }
    }
    seen.check(found > 0);
  });
}
