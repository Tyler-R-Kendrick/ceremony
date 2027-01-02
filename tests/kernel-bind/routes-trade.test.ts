/**
 * A caller that was given up on does not end the trade of the next caller of its
 * run. While that one is out with the code, no other run of the person trades.
 *
 * What stays a limit is that the caller given up on may still send its own code. It
 * is a code of the same run, which GitHub trades once.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostsOn,
  STORES,
  twoApps,
} from "../../verification/kernel-routes/scenes.js";
import { Caller } from "../../verification/kernel-routes/turns.js";
import { RUNS } from "./host.js";
import { finish, givenUpOn } from "./person.js";

const isTrading = ({ place }: Caller): boolean =>
  place.endsWith("/conversions");

for (const name of STORES) {
  // On SQLite the return of the other session comes before every turn of the caller
  // that was given up on, and on PostgreSQL once that one is done.
  test(`a caller that was given up on leaves the trade of the next one of its run, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const wrong: string[] = [];
    let out = 0;
    for (let at = 0; ; at += 1) {
      const { host, close } = await opens();
      const { github } = host;
      const [a, b] = await twoApps(host);
      const codeOf = (back: string) =>
        new URL(back).searchParams.get("code") ?? "";
      const first = await Caller.of(() => a.browser.get(a.back));
      const isUnderWay = await first.steps(at);
      if (isUnderWay) {
        // It says nothing for a minute, and the next caller of the run trades.
        await givenUpOn(host);
        const second = await Caller.of(() =>
          a.browser.get(`${RUNS}/${a.runId}`),
        );
        while (!second.over && !isTrading(second)) await second.steps(1);
        if (!second.over) {
          // GitHub has the code, and its reply is on the way.
          await second.step();
          assert.ok(!second.over);
          out += 1;
          for (let turns = 0; ; turns += 1) {
            if (first.over || name === "SQLite") {
              const back = await Caller.of(() => b.browser.get(b.back));
              await back.finish();
              if (!github.codes.has(codeOf(b.back))) {
                wrong.push(
                  `given up on before turn ${at}, ${turns} turns later`,
                );
                break;
              }
            }
            if (first.over) break;
            await first.steps(1);
          }
        }
        const wasOut = !second.over;
        for (const each of [second, first]) {
          const response = await each.finish();
          assert.ok(response && response.status < 500);
        }
        if (wasOut) {
          // The page of a run that asks for an app finds the one there is.
          for (const { browser, runId } of [a, b]) {
            await browser.get(`${RUNS}/${runId}/human`);
          }
          await finish(host, b.browser, `given up on before turn ${at}`);
        }
      }
      await close();
      if (!isUnderWay) break;
    }
    assert.ok(out > 1, "the next caller is out with the code");
    assert.deepEqual(wrong, []);
  });
}
