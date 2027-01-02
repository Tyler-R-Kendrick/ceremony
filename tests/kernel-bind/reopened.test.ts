/**
 * A run that is over is opened again where what it got is gone: whoever has its address
 * is not told that they are connected. Where its session has begun another run since,
 * that one is answered instead. A session has one open run.
 *
 * GitHub's answers are written from its documentation, not recorded.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  hostsOn,
  openRuns,
  runsOf,
  STORES,
  wrongWith,
} from "../../verification/kernel-routes/scenes.js";
import { Caller } from "../../verification/kernel-routes/turns.js";
import { alice, asked, MINUTE, RUNS, type State } from "./host.js";
import { finish, textOf } from "./person.js";

for (const name of STORES) {
  for (const way of [
    "is looked at",
    "is opened",
    "has its return",
    "is answered",
  ] as const) {
    test(`a run that is over gives way to the one its session has begun since, where it ${way}, on ${name}`, async (t) => {
      const { host, close } = await (await hostsOn(t, name))();
      const { github } = host;
      const browser = host.as();
      const begun = await browser.begin();
      const { runId } = begun;
      const { requestId } = asked(begun, "registerApp");
      const app = await browser.get(github.create(await browser.page(runId)));
      assert.equal(app.status, 303);
      const back = github.install(await browser.installAt(runId));
      assert.equal((await browser.get(back)).status, 303);
      assert.equal((await browser.state(runId)).status, "success");

      github.apps.length = 0;
      host.later(61 * MINUTE);
      const next = await browser.begin();
      assert.notEqual(next.runId, runId);
      asked(next, "registerApp");
      const { length } = await runsOf(host);
      if (way === "is opened") await browser.get(`${RUNS}/${runId}/human`);
      if (way === "has its return") await browser.get(back);
      if (way === "is answered") {
        // A page of it that is open still.  The person gives up there.
        const response = await browser.post(`${RUNS}/${runId}/answer`, {
          requestId,
          action: "cancel",
        });
        const state = JSON.parse(await textOf(response)) as { runId: string };
        assert.equal(state.runId, next.runId);
      }
      const { runId: id } = await browser.state(runId);
      assert.equal(id, next.runId);
      assert.deepEqual(await openRuns(host, browser, alice.sessionId), [id]);
      assert.equal((await runsOf(host)).length, length);
      assert.equal(await wrongWith(host, browser, alice.sessionId), undefined);

      await finish(host, browser, way);
      assert.equal((await browser.state(runId)).status, "success");
      await close();
    });
  }

  test(`a run that is over is opened again where it is the last one, on ${name}`, async (t) => {
    const { host, close } = await (await hostsOn(t, name))();
    const browser = host.as();
    await finish(host, browser, "at first");
    const { runId } = await browser.begin();
    host.github.apps.length = 0;
    host.later(61 * MINUTE);
    // Another session finds that the token is good for nothing, and drops it.
    asked(
      await host.as({ sessionId: "another-session" }).begin(),
      "registerApp",
    );
    const state = await browser.state(runId);
    assert.equal(state.status, "awaiting");
    assert.equal(state.runId, runId);
    assert.equal((await browser.begin()).runId, runId);
    assert.equal(await wrongWith(host, browser, alice.sessionId), undefined);
    await close();
  });

  test(`nobody is asked for anything in a run that is not the last one, however a beginning and a look at it meet, on ${name}`, async (t) => {
    const opens = await hostsOn(t, name);
    const wrong: string[] = [];
    let begun = 0;
    for (const isBeginning of [true, false]) {
      for (let at = 0; ; at += 1) {
        const { host, close } = await opens();
        const browser = host.as();
        await finish(host, browser, "at first");
        const { runId } = await browser.begin();
        const looks = () => browser.get(`${RUNS}/${runId}`);
        const begins = () => browser.post(RUNS, {});
        const first = await Caller.of(isBeginning ? begins : looks);
        const isUnderWay = await first.steps(at);
        // What the run got is gone, and another session finds that it is.
        host.github.apps.length = 0;
        host.later(61 * MINUTE);
        await host.as({ sessionId: "another-session" }).begin();
        const second = await Caller.of(isBeginning ? looks : begins);
        // What it finds busy it does not wait for.
        const answers = [await second.finish(), await first.finish()];
        for (const answer of answers) {
          assert.ok(answer);
          const told = JSON.parse(await textOf(answer)) as State;
          if (told.status !== "awaiting") continue;
          begun += Number(told.runId !== runId);
          const there = await browser.state(told.runId);
          if (there.runId !== told.runId) {
            wrong.push(`${isBeginning ? "begins" : "looks"}, turn ${at}`);
          }
        }
        const defect = await wrongWith(host, browser, alice.sessionId);
        if (defect !== undefined) wrong.push(`${defect}, turn ${at}`);
        await close();
        if (!isUnderWay) break;
      }
    }
    assert.ok(begun > 0, "another run begins");
    assert.deepEqual(wrong, []);
  });
}
