/**
 * Whoever is told that the app they have just created is not used, and that they can
 * delete it, never has that app in use later: finding 9 of
 * verification/kernel-routes/README.md. Its code is given up before they are told, so
 * another caller of their run does not trade it any more.
 *
 * The first session's return comes twice. One of them has looked for an app and found
 * none. Then the other session connects its app, the second return finds that one, and
 * only then does the first one hand in the code.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  appKept,
  hostsOn,
  type Opens,
  runsOf,
  STORES,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import { Caller } from "../../verification/kernel-routes/turns.js";
import { type Host, RUNS } from "./host.js";
import { finish, outcomes, textOf } from "./person.js";

type Session = Awaited<ReturnType<typeof twoApps>>[number];

interface Scene {
  readonly host: Host;
  readonly a: Session;
  readonly b: Session;
  /** The app that the first session has made. */
  readonly own: number;
  /** The return that has handed in its code, and has not looked for an app since. */
  readonly early: Caller;
  /** The return that comes once the other session's app is there. */
  readonly late: Caller;
  /** Whether the late one is under way still. */
  readonly isUnderWay: boolean;
}

const isTold = async (response: Response | undefined): Promise<boolean> => {
  assert.ok(response !== undefined && response.status < 500);
  return /delete it at GitHub/.test(await textOf(response));
};

/** The owner deletes the other session's app at GitHub. */
const deletes = async ({ host, own }: Scene): Promise<void> => {
  const { apps } = host.github;
  const at = apps.findIndex(({ id }) => id !== own);
  assert.ok(at >= 0);
  apps.splice(at, 1);
};
/** ... and that session's page drops the record of it. */
const drops = async (scene: Scene): Promise<void> => {
  await deletes(scene);
  const { b, host } = scene;
  const page = () => b.browser.get(`${RUNS}/${b.runId}/human`);
  await (await Caller.of(page)).finish();
  assert.equal(await appKept(host), undefined);
};

/**
 * The scene where the early return is stopped after `at` turns, and the late one after
 * `turns`. Nothing where the early one has handed in its code before the other
 * session's app is there.
 */
async function meeting(
  opens: Opens,
  at: number,
  turns: number,
  meet: (scene: Scene) => Promise<void>,
): Promise<boolean> {
  const { host, close } = await opens();
  try {
    const [a, b] = await twoApps(host);
    const own = host.github.apps[0]?.id;
    assert.ok(own !== undefined);
    const isHandedIn = async () =>
      outcomes(await host.journal(a.runId)).includes("created");
    const back = () => a.browser.get(a.back);
    const early = await Caller.of(back);
    await early.steps(at);
    if (await isHandedIn()) return false;
    await (await Caller.of(() => b.browser.get(b.back))).finish();
    const late = await Caller.of(back);
    const isUnderWay = await late.steps(turns);
    while (!early.over && !(await isHandedIn())) await early.steps(1);
    await meet({ host, a, b, own, early, late, isUnderWay });
    return true;
  } finally {
    await close();
  }
}

/** The turns after which the early return has just looked for an app, and found none. */
async function firstTurn(opens: Opens): Promise<number> {
  for (let at = 0; ; at += 1) {
    let hasFoundNone = false;
    const isBefore = await meeting(opens, at, 0, async ({ early }) => {
      hasFoundNone = !early.over;
    });
    assert.ok(isBefore, "it never looks");
    if (hasFoundNone) return at;
  }
}

/** Either the app is given up and its person told so, or it is the one in use. */
async function isOneOfTheTwo(
  { host, own }: Scene,
  told: boolean,
  where: string,
): Promise<void> {
  assert.equal((await appKept(host)) === own, !told, where);
  assert.equal(host.github.conversions, told ? 1 : 2, where);
}

for (const store of STORES) {
  test(`finding 9: whose app was given up does not have it in use later, as the other one is deleted, on ${store}`, async (t: TestContext) => {
    const opens = await hostsOn(t, store);
    const stride = store === "SQLite" ? 1 : 5;
    let told = 0;
    for (let at = 0, isBefore = true; isBefore; at += 1) {
      let isUnderWay = true;
      for (let turns = at % stride; isUnderWay && isBefore; turns += stride) {
        isBefore = await meeting(opens, at, turns, async (scene) => {
          const { host, a, own, early, late } = scene;
          ({ isUnderWay } = scene);
          if (early.over || !(await isTold(await late.finish()))) return;
          told += 1;
          const where = `stopped after ${at} and ${turns} turns`;
          assert.notEqual(await appKept(host), own, where);
          await deletes(scene);
          await early.finish();
          assert.notEqual(await appKept(host), own, where);
          assert.equal(host.github.conversions, 1, where);
          // They are asked for another app, and are connected with that one.
          await finish(host, a.browser, where);
          assert.notEqual(await appKept(host), own, where);
        });
      }
    }
    t.diagnostic(`told in ${told}`);
    assert.ok(told > 0, "the case does not come");
  });

  test(`finding 9: ... and each of its returns is told so, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    const at = await firstTurn(opens);
    let both = 0;
    for (let turns = 0, more = true; more; turns += 1) {
      await meeting(opens, at, turns, async ({ early, late, isUnderWay }) => {
        more = isUnderWay;
        if (early.over || !(await isTold(await late.finish()))) return;
        assert.ok(await isTold(await early.finish()), `${turns} turns`);
        both += 1;
      });
    }
    assert.ok(both > 0, "the case does not come");
  });

  test(`finding 9: ... also where the two of them give its code up at once, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    const bothBack = async (
      meet: (first: Caller, second: Caller, host: Host) => Promise<void>,
    ): Promise<void> => {
      const { host, close } = await opens();
      const [a, b] = await twoApps(host);
      await (await Caller.of(() => b.browser.get(b.back))).finish();
      const back = () => a.browser.get(a.back);
      await meet(await Caller.of(back), await Caller.of(back), host);
      await close();
    };
    let turns = 0;
    await bothBack(async (first) => {
      assert.ok(await isTold(await first.finish()));
      ({ turns } = first);
    });
    // At its end it reads the note and looks for the app, and then puts a note. The
    // other one gives the code up in between. Both have asked for their run before that was
    // handed over: later they would find the new run, and be told nothing.
    let both = 0;
    for (const left of [4, 3, 2, 1]) {
      for (let ahead = 0, isBefore = true; isBefore; ahead += 1) {
        await bothBack(async (first, second, host) => {
          await second.steps(ahead);
          isBefore = (await runsOf(host)).length === 2;
          if (!isBefore) return;
          await first.steps(turns - left);
          if (!(await isTold(await second.finish()))) return;
          // Where the other one had the run just then, this one took other turns.
          if (first.over || first.waited) return;
          both += 1;
          const where = `${left} turns left, the other one ${ahead} ahead`;
          assert.ok(await isTold(await first.finish()), where);
          assert.equal(host.github.conversions, 1, where);
        });
      }
    }
    assert.ok(both > 0, "the case does not come");
    t.diagnostic(`both told in ${both}`);
  });

  for (const [what, goes] of [
    ["is deleted", deletes],
    ["is dropped too", drops],
  ] as const) {
    test(`finding 9: an app is given up or used, and never both, where the other one ${what} as its person is about to be told, on ${store}`, async (t) => {
      const opens = await hostsOn(t, store);
      const stride = store === "SQLite" ? 1 : 3;
      const at = await firstTurn(opens);
      // The last turns of the late return, one of which gives the code up.
      const ends: number[] = [];
      for (let turns = 0, more = true; more; turns += 1) {
        await meeting(opens, at, turns, async ({ early, late, isUnderWay }) => {
          more = isUnderWay;
          if (early.over || !more) return;
          if (await isTold(await late.finish())) ends.push(turns);
        });
      }
      const seen = { told: 0, used: 0 };
      for (const turns of ends.slice(-8)) {
        let more = true;
        for (let gap = turns % stride; more; gap += stride) {
          await meeting(opens, at, turns, async (scene) => {
            const { early, late } = scene;
            await goes(scene);
            more = await early.steps(gap);
            const told = await isTold(await late.finish());
            await early.finish();
            const where = `${turns} turns, and ${gap} of the other return`;
            await isOneOfTheTwo(scene, told, where);
            seen[told ? "told" : "used"] += 1;
          });
        }
      }
      t.diagnostic(`given up in ${seen.told}, used in ${seen.used}`);
      assert.ok(seen.told > 0 && seen.used > 0, "a case does not come");
    });
  }

  test(`finding 9: ... nor is it given up where no app is there any more, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    const at = await firstTurn(opens);
    let used = 0;
    for (let turns = 0, more = true; more; turns += 1) {
      await meeting(opens, at, turns, async (scene) => {
        const { early, late, isUnderWay } = scene;
        more = isUnderWay;
        if (early.over || !more) return;
        await drops(scene);
        // What is left of the late return, from when nothing is there.
        const before = late.turns;
        const told = await isTold(await late.finish());
        const left = late.turns - before;
        // Only the note comes after the look.
        if (told) assert.ok(left <= 1, `told ${left} turns later`);
        await early.finish();
        await isOneOfTheTwo(scene, told, `${turns} turns`);
        if (!told) used += 1;
      });
    }
    assert.ok(used > 0, "the case does not come");
  });
}
