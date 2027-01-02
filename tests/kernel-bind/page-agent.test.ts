/**
 * What the page is told of an agent: it may answer no request. Its answer would
 * come over the person's session, and the host could not tell the two apart.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ACCOUNT, asked, open, RUNS, type State, withApp } from "./host.js";

const agentAnswers = (state: State, operator: string): unknown =>
  (asked(state, operator) as { agentAnswers?: unknown }).agentAnswers;

test("an open request says that an agent may not name the account or make the app", async (t) => {
  const browser = open(t, {
    expectedAccount: undefined,
    allowTarget: async () => true,
  } as object).as();
  const first = await browser.begin();
  assert.equal(agentAnswers(first, "chooseTarget"), false);
  const { requestId } = asked(first, "chooseTarget");
  const named = await browser.post(`${RUNS}/${first.runId}/answer`, {
    requestId,
    action: "continue",
    fields: { login: ACCOUNT },
  });
  assert.equal(named.status, 200);
  const next = await browser.state(first.runId);
  assert.equal(agentAnswers(next, "registerApp"), false);
});

test("an open request says that an agent may not install the app", async (t) => {
  const { browser, runId } = await withApp(open(t));
  const state = await browser.state(runId);
  assert.equal(agentAnswers(state, "installApp"), false);
});
