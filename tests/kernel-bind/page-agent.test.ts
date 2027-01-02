/**
 * What the page is told of an agent. The host works out from the declaration
 * which open requests an agent may answer: the account, and neither of the
 * steps a person takes at GitHub.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { ACCOUNT, asked, open, RUNS, type State, withApp } from "./host.js";

const agentAnswers = (state: State, operator: string): unknown =>
  (asked(state, operator) as { agentAnswers?: unknown }).agentAnswers;

test("an open request says that an agent may name the account and may not make the app", async (t) => {
  const browser = open(t, {
    expectedAccount: undefined,
    allowTarget: async () => true,
  } as object).as();
  const first = await browser.begin();
  assert.equal(agentAnswers(first, "chooseTarget"), true);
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
