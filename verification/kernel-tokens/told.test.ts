import assert from "node:assert/strict";
import test from "node:test";
import { KERNEL_OAUTH_PATH } from "../../src/server/kernel/oauth-routes.js";
import { assertSame, endsOf, Issuer, meetings, stateOf } from "./meets.js";
import { world } from "./people.js";

const RUNS = `${KERNEL_OAUTH_PATH}runs`;
/** How long an access token is good for here, in milliseconds. */
const LIFE = 300_000;
/** What is left of one that is not good for a while any more. */
const LITTLE = 50_000;

/** Somebody loads the address of a run whose token is as `token` says. */
const opened =
  (token: "none" | "old" | "short", event: "gets" | "ends") => async () => {
    const issuer = new Issuer();
    issuer.expiresIn = LIFE / 1000;
    const { host, as, close } = world(issuer);
    const [first, second] = [as("first"), as("second")];
    // Asked for while there is nothing yet, and approved when it is time to.
    const back = await second.approval(await stateOf(await second.begin()));
    const run = await stateOf(await first.begin());
    assert.equal(run.status, "awaiting");
    if (token !== "none") {
      await (
        await first.approval(run)
      )();
      assert.equal((await stateOf(await first.begin())).status, "success");
      // So that it is not refreshed either.
      issuer.live.clear();
      host.later(token === "old" ? LIFE : LIFE - LITTLE);
    }
    let told = "";
    return {
      requests: [
        async () => {
          const answer = await first.browser.get(`${RUNS}/${run.runId}`);
          const { runId, status } = await stateOf(answer.clone());
          told = `${status} in ${runId === run.runId ? "the" : "another"} run`;
          return answer;
        },
        event === "gets"
          ? back
          : async () => {
              host.later(LITTLE);
              return undefined;
            },
      ] as const,
      later: host.later,
      end: async () => told,
      close,
    };
  };

for (const [config, open] of [
  ["MeetsAsked", opened("none", "gets")],
  ["MeetsConnected", opened("old", "gets")],
  ["MeetsEnding", opened("short", "ends")],
] as const) {
  test(`${config}: a person is told what they are told in the model`, async () => {
    assertSame(
      await endsOf("ToldMeets", config),
      await meetings(open, ["none"]),
    );
  });
}

/** What `LooksLast` stands for. No meeting of two requests comes there. */
test("a run that asks again answers with the run its session has begun since", async () => {
  const issuer = new Issuer();
  issuer.expiresIn = LIFE / 1000;
  const { host, as, close } = world(issuer);
  const { browser, begin, approval } = as("first");
  const run = await stateOf(await begin());
  await (
    await approval(run)
  )();
  assert.equal((await stateOf(await begin())).status, "success");
  issuer.live.clear();
  host.later(LIFE);
  const next = await stateOf(await begin());
  assert.equal(next.status, "awaiting");
  assert.notEqual(next.runId, run.runId);
  const told = await stateOf(await browser.get(`${RUNS}/${run.runId}`));
  assert.equal(told.status, "awaiting");
  assert.equal(told.runId, next.runId);
  await close();
});
