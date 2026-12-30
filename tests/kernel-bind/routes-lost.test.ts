/**
 * An app that a lost caller had staged is kept where nothing is, also where that is so
 * because an older app was dropped: finding 4 of verification/kernel-routes/README.md,
 * with three things that go wrong at once.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  appKept,
  hostsOn,
  STORES,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import { Caller, failsToKeep } from "../../verification/kernel-routes/turns.js";
import { alice, type Host, RUNS, withApp } from "./host.js";
import { finish, givenUpOn, outcomes } from "./person.js";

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
/** Whether a caller has put down that its trade gave an app, and nobody has ended it so. */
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

/** When the page of a third run drops the record of its own app, which was deleted. */
const DROPS = {
  "before the store fails": "before",
  "before the caller is lost": "alive",
  "once the caller is lost": "lost",
} as const;

for (const store of STORES) {
  for (const [what, when] of Object.entries(DROPS)) {
    for (const next of ["another run", "its own run"] as const) {
      test(`an app that was staged is kept by ${next}, where an older one was dropped ${what}, on ${store}`, async (t) => {
        const opens = await hostsOn(t, store);
        let staged = 0;
        for (let at = 0; ; at += 1) {
          const { host, close } = await opens();
          const { github } = host;
          const [a, b] = await twoApps(host);
          const [one, two] = github.apps.map(({ id }) => id);
          const old = await withApp(host);
          deletes(host, await appKept(host));
          const drops = async () => {
            await old.browser.get(`${RUNS}/${old.runId}/human`);
          };
          const first = await returns(a);
          await first.until(isTrading);
          const fault = failsToKeep(host);
          await first.step();
          if (when === "before") await drops();
          await first.until(() => fault.failed);
          fault.stop();
          if (!(await first.steps(at))) {
            await close();
            break;
          }
          if (when === "alive") await drops();
          // The caller is lost here.
          const isLeft =
            (await isStaged(host)) || (await ended(host, a)) !== "created";
          await givenUpOn(host);
          if (when === "lost") await drops();
          if (next === "another run") await (await returns(b)).finish();
          await (await looks(a)).finish();
          const kept = await appKept(host);
          const where = `lost ${at} turns after the store failed`;
          if (isLeft) {
            staged += 1;
            assert.equal(kept, one, where);
            // That of the third session, and this one.
            assert.equal(github.conversions, 2, where);
          } else if (next === "another run") assert.equal(kept, two, where);
          await finish(host, a.browser, where);
          await close();
        }
        assert.ok(staged > 5, String(staged));
      });
    }
  }
}
