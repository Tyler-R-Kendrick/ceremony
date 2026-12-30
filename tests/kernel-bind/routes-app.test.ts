/**
 * One app is made at a time, and the one that is kept is the one the person's runs
 * use: findings 4, 5 and 6 of verification/kernel-routes/README.md.
 *
 * Two sessions of one person come back from GitHub, each with a code for an app of its
 * own. The first return is stopped at every turn from the reply to its code on. There
 * the other one goes on, and is stopped at every turn of its own. Then the first one goes
 * on to its end, and then the other one. So whatever one of them does between two store
 * transactions, everything of the other comes there once.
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
import {
  Caller,
  failsToKeep,
  type Turns,
} from "../../verification/kernel-routes/turns.js";
import { asked, type Host, RUNS, withApp } from "./host.js";
import { finish, givenUpOn, outcomes } from "./person.js";

const EVERY = process.env.EVERY_TURN === "1";

type Session = Awaited<ReturnType<typeof twoApps>>[number];
interface Scene {
  readonly host: Host;
  readonly a: Session;
  readonly b: Session;
  /** The apps that the two sessions have made. */
  readonly appA: number;
  readonly appB: number;
}

const isTrading = ({ place }: Caller): boolean =>
  place.endsWith("/conversions");
/** Whether GitHub has traded the code of this session for its app. */
const isTraded = ({ github }: Host, { back }: Session): boolean =>
  !github.codes.has(new URL(back).searchParams.get("code") ?? "");
/** Whether GitHub has this app, and the person has not deleted it. */
const isThere = ({ github }: Host, app: number | undefined): boolean =>
  github.apps.some(({ id }) => id === app);
const deletes = ({ github }: Host, app: number): void => {
  const at = github.apps.findIndex(({ id }) => id === app);
  assert.ok(at >= 0);
  github.apps.splice(at, 1);
};
/** The person of a caller that is lost loads the address of their run. */
const looks = async ({ browser, runId }: Session): Promise<void> => {
  const look = () => browser.get(`${RUNS}/${runId}`);
  await (await Caller.of(look)).finish();
};
/** How the steps of a run of this session have ended. */
const ended = async (host: Host, { runId }: Session): Promise<string[]> =>
  outcomes(await host.journal(runId));

/** Whether the run has gone on since its trade gave an app: nothing of that is left to do. */
const isPastTrade = async (host: Host, { runId }: Session) => {
  const entries = await host.journal(runId);
  return entries.some(
    ({ kind }, at) =>
      kind === "end" &&
      at < entries.length - 1 &&
      outcomes([entries[at]!]).includes("converted"),
  );
};

/** What happens in one of the sweeps below, and what may not come of it. */
interface Sweep {
  /**
   * Before the first return comes. Where the other one is under way already, it is
   * answered, and goes on from where it is.
   */
  prepare?(scene: Scene): Promise<Caller | void>;
  /**
   * Has the first return go on from the reply to its code to where the sweep of its
   * turns begins.
   */
  begins(first: Caller, scene: Scene): Promise<void>;
  /** Once the first return has stopped, before the other one comes. */
  between?(scene: Scene): Promise<void>;
  /** Whether the host of the first or the other one is lost where it has stopped. */
  readonly dies?: "first" | "other";
  /** What is wrong once both are done. */
  wrong(scene: Scene, kept: number | undefined): Promise<string | undefined>;
}

/**
 * Every place where the first return stops until its run has gone on from the trade, by
 * those of the other one: every second to fifth turn while it trades, and every tenth
 * before and after that. Which ones these are goes on by one with each place of the
 * first. PostgreSQL has every second place of the first, and fewer of the other one after
 * its trade. With `EVERY_TURN=1` every place of one is met with every place of the other.
 */
async function sweep(
  t: TestContext,
  store: (typeof STORES)[number],
  { prepare, begins, between, dies, wrong }: Sweep,
): Promise<void> {
  // Few places count where the first caller is lost, and each is one turn wide.
  const [sqlite, postgres] = dies === "first" ? [2, 3] : [3, 5];
  const stride = store === "SQLite" ? sqlite : postgres;
  /** How many turns apart the other one stops, by where its run is. */
  const apart = EVERY
    ? { before: 1, trades: 1, after: 1 }
    : { before: 10, trades: stride, after: store === "SQLite" ? 10 : 40 };
  const opens = await hostsOn(t, store);
  const found: string[] = [];
  let schedules = 0;
  let traded = 0;
  /**
   * Answers whether each of the two was still under way where it was to stop, and
   * where the run of the other one was then.
   */
  const meets = async (
    { host, close }: Turns,
    at: number,
    turns: number,
  ): Promise<readonly [boolean, boolean, keyof typeof apart]> => {
    const [a, b] = await twoApps(host);
    const [appA, appB] = host.github.apps.map(({ id }) => id) as [
      number,
      number,
    ];
    const scene = { host, a, b, appA, appB };
    const underWay = await prepare?.(scene);
    const first = await Caller.of(() => a.browser.get(a.back));
    await first.until(isTrading);
    await first.step();
    await begins(first, scene);
    if (!(await first.steps(at)) || (!EVERY && (await isPastTrade(host, a)))) {
      await close();
      return [false, false, "before"];
    }
    await between?.(scene);
    /** An app that GitHub has is not replaced once it is kept. */
    let last = await appKept(host);
    const replaced: string[] = [];
    const look = async (when: string): Promise<void> => {
      const now = await appKept(host);
      if (now !== last && isThere(host, last)) {
        replaced.push(`the app in use was replaced ${when}`);
      }
      last = now;
    };
    if (dies === "first") await givenUpOn(host);
    const other = underWay ?? (await Caller.of(() => b.browser.get(b.back)));
    const isUnderWay = await other.steps(turns);
    const steps = await ended(host, b);
    const place = steps.includes("converted")
      ? "after"
      : steps.includes("created")
        ? "trades"
        : "before";
    await look("by the other return");
    if (dies === "other") await givenUpOn(host);
    if (dies === "first") await looks(a);
    else await first.finish();
    await look("as the first return ended");
    if (dies === "other") await looks(b);
    else await other.finish();
    await look("as the other return ended");
    const problems = [await wrong(scene, last), ...replaced].filter(Boolean);
    const where = `first ${at} turns on, other after ${turns}`;
    if (problems.length > 0) found.push(`${where}: ${problems.join(", ")}`);
    schedules += 1;
    if (isTraded(host, b)) traded += 1;
    if (turns === at % stride) {
      // The page of a run that asks for an app finds the one there is.
      await b.browser.get(`${RUNS}/${b.runId}/human`);
      await finish(host, b.browser, where);
    }
    await close();
    return [true, isUnderWay, place];
  };
  for (let at = 0; ; at += EVERY || store === "SQLite" ? 1 : 2) {
    let isUnderWay = true;
    let more = true;
    let place: keyof typeof apart = "before";
    for (let turns = at % stride; more; turns += apart[place]) {
      [isUnderWay, more, place] = await meets(await opens(), at, turns);
    }
    if (!isUnderWay) break;
  }
  t.diagnostic(
    `${schedules} schedules, the other code traded in ${traded}, wrong in ${found.length}`,
  );
  assert.ok(schedules > 30, String(schedules));
  assert.deepEqual(found.slice(0, 5), [], `${found.length} of ${schedules}`);
}

/** The store fails as the first return keeps its app. */
const storeFails = () => {
  let fault: ReturnType<typeof failsToKeep> | undefined;
  return {
    prepare: async ({ host }: Scene) => {
      fault = failsToKeep(host);
    },
    begins: (first: Caller) => first.until(() => fault?.failed === true),
  };
};

/** The first return has kept its app, and the person deletes that app at GitHub. */
const keptAndDeleted = {
  begins: async (first: Caller, { host, appA }: Scene) => {
    while ((await appKept(host)) !== appA) await first.step();
  },
  between: async ({ host, appA }: Scene) => deletes(host, appA),
};

/** The app of the first session is deleted, so it is no good to anybody. */
const usesOther = async (
  { host, b, appB }: Scene,
  kept: number | undefined,
): Promise<string | undefined> =>
  isTraded(host, b) && kept !== appB
    ? `the app of the other return is lost, and ${kept === undefined ? "none" : "a deleted one"} is kept`
    : undefined;

for (const store of STORES) {
  test(`finding 4: no other code is traded until an app that the store did not keep at once is kept, on ${store}`, async (t) => {
    await sweep(t, store, {
      ...storeFails(),
      wrong: async ({ host, b, appA }, kept) =>
        isTraded(host, b)
          ? "both codes are traded"
          : kept !== appA
            ? "the first app is not kept"
            : undefined,
    });
  });

  test(`finding 4: ... nor where the record of a deleted app was dropped while the first code was out, on ${store}`, async (t) => {
    let old: Awaited<ReturnType<typeof withApp>>;
    await sweep(t, store, {
      // A third session has an app, which is deleted at GitHub.
      prepare: async ({ host }) => {
        old = await withApp(host);
        deletes(host, (await appKept(host)) as number);
      },
      // Its page finds that out, and drops the record.
      begins: async (_, { host }) => {
        await old.browser.get(`${RUNS}/${old.runId}/human`);
        asked(await old.browser.state(old.runId), "registerApp");
        assert.equal(await appKept(host), undefined);
      },
      wrong: async ({ host, b, appA }, kept) =>
        isTraded(host, b)
          ? "both codes are traded"
          : kept !== appA
            ? "the first app is not kept"
            : undefined,
    });
  });

  test(`finding 4: ... and a caller that is lost then leaves its app to the next one of its run, or to nobody, on ${store}`, async (t) => {
    await sweep(t, store, {
      ...storeFails(),
      dies: "first",
      // Before its caller had staged it, the first app is lost with that one.
      wrong: async ({ host, a, b, appA, appB }, kept) => {
        const isUsed = (await ended(host, a)).includes("converted");
        if (!isTraded(host, b)) {
          return isUsed && kept !== appA
            ? "the first app is not kept"
            : undefined;
        }
        if (kept !== appB) return "the app of the other return is lost";
        return undefined;
      },
    });
  });

  test(`findings 5 and 6: an app that is deleted once it was kept does not come back over the one made since, on ${store}`, async (t) => {
    await sweep(t, store, { ...keptAndDeleted, wrong: usesOther });
  });

  test(`findings 5 and 6: ... nor does the next caller of its run store it, where that of the first return is lost, on ${store}`, async (t) => {
    await sweep(t, store, {
      ...keptAndDeleted,
      dies: "first",
      wrong: usesOther,
    });
  });

  test(`findings 5 and 6: ... nor is an app given up for it that the lost caller of the other return had staged, on ${store}`, async (t) => {
    await sweep(t, store, {
      ...keptAndDeleted,
      dies: "other",
      wrong: async (scene, kept) =>
        (await ended(scene.host, scene.b)).includes("converted")
          ? usesOther(scene, kept)
          : undefined,
    });
  });

  test(`finding 5: ... nor is an app that a caller given up on has kept replaced by the one after it, on ${store}`, async (t) => {
    const failing = storeFails();
    await sweep(t, store, {
      // The other return has its app, and says nothing for a minute. The first one
      // trades meanwhile, and the store fails as it keeps its own.
      prepare: async (scene) => {
        const { host, b } = scene;
        const other = await Caller.of(() => b.browser.get(b.back));
        await other.until(isTrading);
        await other.step();
        await givenUpOn(host);
        await failing.prepare(scene);
        return other;
      },
      begins: failing.begins,
      wrong: async (_, kept) =>
        kept === undefined ? "none is kept" : undefined,
    });
  });
}
