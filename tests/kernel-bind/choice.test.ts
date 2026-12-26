/** The account, where the host names none and the person does. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  asked,
  type Browser,
  type Host,
  MINUTE,
  open,
  RUNS,
  type State,
  withApp,
} from "./host.js";
import { finish } from "./person.js";

type Options = Parameters<typeof open>[1];

const naming = (t: TestContext, options: Options = {}): Host =>
  open(t, {
    expectedAccount: undefined,
    allowTarget: async () => true,
    ...options,
  } as Options);

const answer = async (
  browser: Browser,
  state: State,
  operator: string,
  action: string,
  login?: string,
): Promise<State> => {
  const { requestId } = asked(state, operator);
  const response = await browser.post(`${RUNS}/${state.runId}/answer`, {
    requestId,
    action,
    ...(login === undefined ? {} : { fields: { login } }),
  });
  assert.equal(response.status, 200);
  return browser.state(state.runId);
};

const name = (browser: Browser, state: State, login: string) =>
  answer(browser, state, "chooseTarget", "continue", login);

/** Goes from where the app has to be made to the connection. */
const connect = async (
  host: Host,
  browser: Browser,
  state: State,
  account: string,
): Promise<State> => {
  asked(state, "registerApp");
  const page = await browser.page(state.runId);
  await browser.get(host.github.create(page, account));
  asked(await browser.state(state.runId), "installApp");
  const at = await browser.installAt(state.runId);
  await browser.get(host.github.install(at, { account }));
  return browser.state(state.runId);
};

const reasonOf = (state: State): string | undefined =>
  state.status === "failed" && state.failure.kind === "terminal"
    ? state.failure.reason
    : undefined;

test("G-F4: whoever named the wrong account names another", async (t) => {
  const host = naming(t);
  const { github } = host;
  const browser = host.as();
  const first = await name(browser, await browser.begin(), "octocat");
  await browser.get(github.create(await browser.page(first.runId), "mallory"));
  assert.equal(reasonOf(await browser.state(first.runId)), "wrong-owner");

  const named = await name(browser, await browser.begin(), "mallory");
  const done = await connect(host, browser, named, "mallory");
  assert.equal(done.status, "success");
  assert.equal(github.conversions, 2);
  // The code of the first app is not sent to GitHub again.
  const trades = github.calls.filter((call) => call.includes("conversions"));
  assert.equal(trades.length, 2);
  assert.equal((await browser.begin()).status, "success");
});

test("whoever does not go on with an account is asked for one again", async (t) => {
  for (const action of ["cancel", "cannot"]) {
    const host = naming(t);
    const browser = host.as();
    const first = await name(browser, await browser.begin(), "octocat");
    const over = await answer(browser, first, "registerApp", action);
    assert.equal(over.status, "failed", action);
    const named = await name(browser, await browser.begin(), "mallory");
    const done = await connect(host, browser, named, "mallory");
    assert.equal(done.status, "success", action);
  }
});

test("an account that is named again has the app that was made for it", async (t) => {
  const host = naming(t);
  const { github } = host;
  const browser = host.as();
  const first = await name(browser, await browser.begin(), "octocat");
  await browser.get(github.create(await browser.page(first.runId), "octocat"));
  const made = await browser.state(first.runId);
  await answer(browser, made, "installApp", "cancel");

  // Another account has an app of its own, which takes the place of none.
  const other = await name(browser, await browser.begin(), "mallory");
  const page = await browser.page(other.runId);
  await browser.get(github.create(page, "mallory"));
  const ready = await browser.state(other.runId);
  await answer(browser, ready, "installApp", "cancel");

  // The answer to the name says so already, and names the run that goes on.
  const begun = await browser.begin();
  const { requestId } = asked(begun, "chooseTarget");
  const response = await browser.post(`${RUNS}/${begun.runId}/answer`, {
    requestId,
    action: "continue",
    fields: { login: "Octocat" },
  });
  const again = (await response.json()) as State;
  asked(again, "installApp");
  assert.equal((await browser.begin()).runId, again.runId);
  const at = await browser.installAt(again.runId);
  assert.ok(at.includes(`/apps/${github.apps[0]!.slug}/`), at);
  await browser.get(github.install(at, { account: "octocat" }));
  assert.equal((await browser.state(again.runId)).status, "success");
  assert.equal(github.conversions, 2);
});

test("two sessions of one person connect two accounts beside each other", async (t) => {
  const host = naming(t);
  const { github } = host;
  const one = host.as();
  const two = host.as({ sessionId: "another-session" });
  const first = await name(one, await one.begin(), "octocat");
  const page = await one.page(first.runId);
  const second = await name(two, await two.begin(), "mallory");
  const done = await connect(host, two, second, "mallory");
  assert.equal(done.status, "success");

  await one.get(github.create(page, "octocat"));
  asked(await one.state(first.runId), "installApp");
  const at = await one.installAt(first.runId);
  assert.ok(at.includes(`/apps/${github.apps[1]!.slug}/`), at);
  await one.get(github.install(at, { account: "octocat" }));
  assert.equal((await one.state(first.runId)).status, "success");
  assert.equal((await two.begin()).status, "success");
  assert.equal(github.conversions, 2);
  assert.equal(new Set(github.minted).size, 2);
});

test("a new session goes on with the account the person last connected", async (t) => {
  const refused = new Set<string>();
  const host = naming(t, {
    authorize: async (_, { target }) => !refused.has(target),
  });
  const browser = host.as();
  const named = await name(browser, await browser.begin(), "octocat");
  await connect(host, browser, named, "octocat");
  const state = await host.as({ sessionId: "another-session" }).begin();
  assert.equal(state.status, "success");
  // Nobody else does, and nor does a session once the host refuses the account.
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  asked(await bob.begin(), "chooseTarget");
  refused.add("octocat");
  const third = host.as({ sessionId: "a-third-session" });
  asked(await third.begin(), "chooseTarget");
});

test("an account the host allows no longer is in nobody's way", async (t) => {
  for (const by of ["authorize", "allowTarget"] as const) {
    let refused = "";
    const host = naming(t, {
      authorize: async (_, { target }) =>
        by !== "authorize" || target !== refused || refused === "",
      allowTarget: async (_, login) =>
        by !== "allowTarget" || login !== refused,
    });
    const browser = host.as();
    const first = await name(browser, await browser.begin(), "octocat");
    const done = await connect(host, browser, first, "octocat");
    assert.equal(done.status, "success");
    // The run that is open next is for an account that is refused by then.
    host.later(61 * MINUTE);
    host.github.installations.length = 0;
    asked(await browser.begin(), "installApp");
    refused = "octocat";
    if (by === "allowTarget") {
      // The open request stands, and the person can leave it.
      await answer(browser, await browser.begin(), "installApp", "cancel");
    }
    const named = await name(browser, await browser.begin(), "mallory");
    const other = await connect(host, browser, named, "mallory");
    assert.equal(other.status, "success", by);
  }
});

test("an account stays named when GitHub did not answer, and its code is traded later", async (t) => {
  const host = naming(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await name(browser, await browser.begin(), "octocat");
  const back = github.create(await browser.page(runId), "octocat");
  const path = /\/conversions$/;
  for (let time = 0; time < 20; time += 1) {
    github.instead.push({
      path,
      say: () => new Response(null, { status: 503 }),
    });
  }
  await browser.get(back);
  assert.equal((await browser.state(runId)).status, "failed");
  github.instead.length = 0;
  asked(await browser.begin(), "installApp");
  assert.equal(github.conversions, 1);
});

test("a person whose host names the account is never asked for one", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  await answer(browser, await browser.state(runId), "installApp", "cancel");
  asked(await browser.begin(), "installApp");
  await finish(host, browser);
  assert.equal(host.github.conversions, 1);
});

test("a code that waits for one account is not replaced by the code for another", async (t) => {
  const host = naming(t);
  const { github } = host;
  const one = host.as();
  const two = host.as({ sessionId: "another-session" });
  const first = await name(one, await one.begin(), "octocat");
  const second = await name(two, await two.begin(), "mallory");
  const back = github.create(await one.page(first.runId), "octocat");
  github.instead.push({
    path: /\/conversions$/,
    say: () =>
      new Response(null, { status: 429, headers: { "retry-after": "60" } }),
  });
  await one.get(back);
  assert.equal((await one.state(first.runId)).status, "waiting");
  const done = await connect(host, two, second, "mallory");
  assert.equal(done.status, "success");
  host.later(2 * MINUTE);
  asked(await one.state(first.runId), "installApp");
  const at = await one.installAt(first.runId);
  assert.ok(at.includes(`/apps/${github.apps[0]!.slug}/`), at);
  assert.equal(github.conversions, 2);
});

test("a GitHub that is silent as an account is named again does not lose its app", async (t) => {
  const host = naming(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await name(browser, await browser.begin(), "octocat");
  await browser.get(github.create(await browser.page(runId), "octocat"));
  await answer(browser, await browser.state(runId), "installApp", "cancel");
  const begun = await browser.begin();
  github.instead.push({
    path: /^\/app$/,
    say: () => new Response(null, { status: 503 }),
  });
  const named = await name(browser, begun, "octocat");
  asked(named, "registerApp");
  // The hand-off looks again, and leads to the app there is.
  const handed = await browser.get(`${RUNS}/${named.runId}/human`);
  assert.equal(handed.status, 303);
  asked(await browser.state(named.runId), "installApp");
  assert.equal(github.conversions, 1);
});

test("the account that is taken up again is the last one, not the first", async (t) => {
  const host = naming(t);
  const one = host.as();
  const two = host.as({ sessionId: "another-session" });
  const second = await name(two, await two.begin(), "mallory");
  const first = await name(one, await one.begin(), "octocat");
  await connect(host, one, first, "octocat");
  await connect(host, two, second, "mallory");
  const minted = host.github.minted.length;
  const third = host.as({ sessionId: "a-third-session" });
  assert.equal((await third.begin()).status, "success");
  // Once the token is over, it is for mallory's installation that one is made.
  host.later(61 * MINUTE);
  assert.equal((await third.begin()).status, "success");
  assert.equal(host.github.minted.length, minted + 1);
  const { id } = host.github.installations.find(
    ({ account }) => account === "mallory",
  )!;
  assert.equal(host.github.minted.at(-1), id);
});
