/**
 * A return whose run another caller has for longer than a return waits.
 *
 * The provider is the double of `oauth-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { storeJournal } from "../../src/kernel/store/index.js";
import { asked, assertTaken, TENANT } from "./host.js";
import { openOAuth, provider } from "./oauth-host.js";

test("a return that finds the run in other hands for long says to load the page again", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  const other = await storeJournal(host.store, { tenant: TENANT, runId }).hold!(
    "another-caller",
  );
  assert.ok(other);
  const busy = await browser.get(back);
  assert.match(await busy.text(), /is busy\. Load this page again/);
  assert.equal(busy.headers.get("location"), null);
  assert.deepEqual(crm.server.tokenRequests, []);
  await other.release();
  asked(await browser.state(runId), "authorize");
  // The page is this address, and nothing of it was used up.
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(crm.server.tokenRequests.length, 1);
});
