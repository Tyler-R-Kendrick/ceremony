/**
 * An app that is kept while GitHub is asked about the one before it stays: whoever asks
 * may put its own only over what was there before that question. It is finding 5 of
 * verification/kernel-routes/README.md once more, at the look that finding 6 added.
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
import { Caller } from "../../verification/kernel-routes/turns.js";
import { givenUpOn } from "./person.js";

for (const store of STORES) {
  test(`an app kept while GitHub is asked about a deleted one stays, on ${store}`, async (t) => {
    const opens = await hostsOn(t, store);
    let reached = 0;
    for (let at = 0, more = true; more; at += 1) {
      const { host, close } = await opens();
      const { github } = host;
      const third = host.as({ sessionId: "session-c" });
      const { runId } = await third.begin();
      const page = await third.page(runId);
      const [a, b] = await twoApps(host);
      const back = github.create(page);
      const [, two, three] = github.apps.map(({ id }) => id);
      // The first caller has its app, and is given up on. The second one keeps another.
      const first = await Caller.of(() => a.browser.get(a.back));
      await first.until(({ place }) => place.endsWith("/conversions"));
      await first.step();
      await givenUpOn(host);
      await (await Caller.of(() => b.browser.get(b.back))).finish();
      assert.equal(await appKept(host), two);
      github.apps.splice(
        github.apps.findIndex(({ id }) => id === two),
        1,
      );
      // The first one finds that it is deleted. Meanwhile a third one keeps its own.
      more = await first.steps(at);
      const { place } = first;
      await (await Caller.of(() => third.get(back))).finish();
      if (more && (await appKept(host)) === three) {
        reached += 1;
        await first.finish();
        assert.equal(await appKept(host), three, `turn ${at}, at ${place}`);
      }
      await close();
    }
    assert.ok(reached > 3, String(reached));
  });
}
