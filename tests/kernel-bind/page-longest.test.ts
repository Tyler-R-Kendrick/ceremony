/**
 * What the page is told of a value it shows. The layout is proved for every
 * length up to the longest the fact declares, so the page has to be given that
 * length and cannot take the one of the value at hand.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { ACCOUNT, asked, open, withApp } from "./host.js";

test("an open request says how long each value it shows may be, not how long it is", async (t) => {
  const { longest } = githubAppAccess.facts.target;
  assert.ok(longest !== undefined && longest > ACCOUNT.length);
  const { browser, runId } = await withApp(open(t));
  const request = asked(await browser.state(runId), "installApp");
  assert.deepEqual(Object.keys(request.shows), ["target"]);
  assert.deepEqual((request as { longest?: unknown }).longest, {
    target: longest,
  });
});
