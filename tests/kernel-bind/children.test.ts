/**
 * What `tests/github-children.test.ts` checks of the path before the kernel, on
 * the kernel's. A case is said in the words of this path: what a browser is
 * answered, and what GitHub and the store have then.
 *
 * Cases that are elsewhere:
 *
 * - One unanswered call leaves a step that can run again, the three steps run
 *   again after an uncertain call, the same return twice while the first is
 *   out, a hand-off that ends while its page is served, and an app made under
 *   another account: `findings.test.ts`.
 * - The same return twice at once, an account the person names, and a return the
 *   policy refuses: `routes.test.ts`.
 *
 * One case has no counterpart. On this path nobody types in the number and the
 * key of an app whose key was lost; the person makes another app.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT,
  asked,
  assertTaken,
  type Browser,
  formOf,
  type Host,
  INSTALLATION_RETURN,
  MINUTE,
  open,
  ORIGIN,
  RUNS,
  type State,
  TENANT,
  withApp,
} from "./host.js";
import { finish, gate, lostReply, outcomes } from "./person.js";

const cancel = async (browser: Browser, state: State): Promise<State> => {
  assert.ok(state.status === "awaiting", JSON.stringify(state));
  const { runId, request } = state;
  const { status } = await browser.post(`${RUNS}/${runId}/answer`, {
    requestId: request.requestId,
    action: "cancel",
  });
  assert.equal(status, 200);
  const after = await browser.state(runId);
  assert.ok(after.status === "failed" && after.failure.kind === "terminal");
  assert.equal(after.failure.reason, "declined");
  return after;
};

/** GitHub's answer about an installation, with something else in it. */
const installationSays = (host: Host, change: object) => {
  const { id, app, account } = host.github.installations.at(-1)!;
  host.github.instead.push({
    path: /^\/app\/installations\/\d+$/,
    say: () =>
      Response.json({
        id,
        app_id: app.id,
        account: { login: account },
        suspended_at: null,
        permissions: { contents: "read", metadata: "read" },
        ...change,
      }),
  });
};

test("AC-32: two runs of one person share the app that one of them made", async (t) => {
  const host = open(t);
  const { github } = host;
  const first = host.as();
  const second = host.as({ sessionId: "another-session" });
  const other = host.as({ subjectId: "bob", sessionId: "bob-session" });
  const mine = await first.begin();
  const also = await second.begin();
  asked(mine, "registerApp");
  asked(also, "registerApp");
  await other.begin();

  assertTaken(
    await first.get(github.create(await first.page(mine.runId))),
    mine.runId,
  );
  // The page of the other run was not open yet. It hands out no second app.
  const page = await second.get(`${RUNS}/${also.runId}/human`);
  assert.equal(page.status, 303, "the person is sent to make a second app");
  asked(await second.begin(), "installApp");
  asked(await other.begin(), "registerApp");

  // What the first of the two gives up is still there for the second.
  await cancel(first, await first.state(mine.runId));
  await finish(host, second);
  assert.equal(github.apps.length, 1);
  assert.equal(github.conversions, 1);
});

test("AC-32: an app made from a page that was open already does not take the place of the one in use", async (t) => {
  const host = open(t);
  const { github } = host;
  const first = host.as();
  const second = host.as({ sessionId: "another-session" });
  const mine = await first.begin();
  const page = await second.page((await second.begin()).runId);
  await first.get(github.create(await first.page(mine.runId)));
  await first.get(github.install(await first.installAt(mine.runId)));
  assert.equal((await first.state(mine.runId)).status, "success");

  await second.get(github.create(page));
  assert.equal(github.conversions, 1);
  // The token is over by now. The app is installed, so nobody is asked again.
  host.later(61 * MINUTE);
  assert.equal((await first.begin()).status, "success");
  await finish(host, second);
  assert.equal(github.installations.length, 1);
});

test("AC-32: a run that is cancelled leaves another run of the person as it is", async (t) => {
  const host = open(t);
  const first = host.as();
  const second = host.as({ sessionId: "another-session" });
  const mine = await first.begin();
  const also = await second.begin();
  const back = host.github.create(await second.page(also.runId));
  await cancel(first, mine);
  assertTaken(await second.get(back), also.runId);
  asked(await second.state(also.runId), "installApp");
  await finish(host, second);
  assert.equal(host.github.apps.length, 1);
});

test("the manifest is for the account it says, with the return address of an installation", async (t) => {
  for (const [expectedAccount, path] of [
    ["octocat", "/settings/apps/new"],
    [ACCOUNT, `/organizations/${ACCOUNT}/settings/apps/new`],
  ] as const) {
    const host = open(t, { expectedAccount });
    const browser = host.as();
    const { runId } = await browser.begin();
    const { method, action, manifest } = formOf(await browser.page(runId));
    assert.equal(method, "post");
    assert.equal(action.pathname, path);
    const all = manifest as unknown as Record<string, unknown>;
    assert.equal(all.url, ORIGIN);
    assert.equal(all.setup_url, ORIGIN + INSTALLATION_RETURN);
    assert.equal(all.setup_on_update, true);
    // Signing a person in is no part of installing an app.
    for (const name of ["hook_attributes", "callback_urls"]) {
      assert.ok(!(name in all), name);
    }
  }
});

test("an account that is neither a person nor an organization gets no hand-off", async (t) => {
  const host = open(t);
  const bot = {
    path: /^\/users\//,
    say: () => Response.json({ login: ACCOUNT, type: "Bot" }),
  };
  host.github.instead.push(...Array.from({ length: 50 }, () => bot));
  const browser = host.as();
  for (let look = 0; look < 3; look += 1) {
    const state = await browser.begin();
    assert.notEqual(state.status, "awaiting", JSON.stringify(state));
  }
  assert.deepEqual(host.github.apps, []);
});

test("a registration whose hour is over is begun again, whether or not its page was seen", async (t) => {
  for (const seen of [false, true]) {
    const host = open(t);
    const browser = host.as();
    const begun = await browser.begin();
    const { runId } = begun;
    const { requestId } = asked(begun, "registerApp");
    const page = seen ? await browser.page(runId) : undefined;
    host.later(61 * MINUTE);
    await host.pass();
    assert.deepEqual(outcomes(await host.journal(runId)), ["abandoned"]);

    const next = await browser.begin();
    assert.notEqual(asked(next, "registerApp").requestId, requestId);
    if (page !== undefined) {
      const { state } = formOf(await browser.page(next.runId));
      assert.notEqual(state, formOf(page).state);
      await browser.get(host.github.create(page));
      asked(await browser.state(next.runId), "registerApp");
    }
    assert.equal(host.github.conversions, 0);
    await finish(host, browser);
    assert.equal(host.github.conversions, 1);
  }
});

test("AC-18 AC-36: a hand-off that was altered where it is kept is not taken", async (t) => {
  const changes: Record<string, object> = {
    "another request": { requestId: "another" },
    "another step": { operator: "installApp" },
    "a run there is none of": { runId: "00000000-0000-4000-8000-000000000000" },
  };
  for (const [what, change] of Object.entries(changes)) {
    const host = open(t);
    const browser = host.as();
    const { runId } = await browser.begin();
    const back = host.github.create(await browser.page(runId));
    const journal = await host.journal(runId);
    await host.store.transaction(async (tx) => {
      const [kept, ...more] = await tx.list<object>(TENANT, "handoff", 1000);
      assert.ok(kept !== undefined && more.length === 0);
      const key = { tenant: TENANT, kind: "handoff" as const, id: kept.id };
      await tx.put(key, { ...kept.value, ...change }, kept.revision);
    });
    await browser.get(back);
    assert.deepEqual(await host.journal(runId), journal, what);
    assert.equal(host.github.conversions, 0, what);
    asked(await browser.state(runId), "registerApp");
  }
});

test("the app a person made outlives the run they cancelled", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  await cancel(browser, await browser.state(runId));
  const next = await browser.begin();
  assert.notEqual(next.runId, runId);
  asked(next, "installApp");
  await finish(host, browser);
  assert.equal(host.github.apps.length, 1);
  assert.equal(host.github.conversions, 1);
});

test("an installation that the store fails to keep is not half kept, and its return is taken again", async (t) => {
  let failures = 0;
  for (let puts = 0; ; puts += 1) {
    const host = open(t);
    const { browser, runId } = await withApp(host);
    const back = host.github.install(await browser.installAt(runId));
    const store = host.store as { transaction: typeof host.store.transaction };
    const { transaction } = store;
    let left = puts;
    let failed = false;
    store.transaction = (work) =>
      transaction((tx) =>
        work({
          ...tx,
          put: async (key, value, revision) => {
            if (left-- === 0) {
              failed = true;
              throw new Error("injected write failure");
            }
            return tx.put(key, value, revision);
          },
        }),
      );
    await browser.get(back).catch(() => undefined);
    store.transaction = transaction;
    if (!failed) break;
    failures += 1;
    const what = `write ${puts}`;
    assert.ok((await browser.get(back)).status < 500, what);
    await finish(host, browser, what);
    assert.equal(host.github.apps.length, 1, what);
    assert.equal(host.github.installations.length, 1, what);
  }
  assert.ok(failures > 3, String(failures));
});

test("AC-32: a run cancelled before its hand-off leaves nothing in the way of the next", async (t) => {
  const host = open(t);
  const browser = host.as();
  const begun = await browser.begin();
  const over = await cancel(browser, begun);
  const next = await browser.begin();
  assert.notEqual(next.runId, begun.runId);
  asked(next, "registerApp");
  // The page of the run that is over hands nobody to GitHub.
  assertTaken(await browser.get(`${RUNS}/${begun.runId}/human`), begun.runId);
  assert.deepEqual(await browser.state(begun.runId), over);
  await finish(host, browser);
  assert.equal(host.github.conversions, 1);
});

test("AC-26: however often a person begins there is one run, and a withdrawn permission has no effect at GitHub", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  for (let time = 0; time < 32; time += 1) {
    assert.equal((await browser.begin()).runId, runId);
  }
  const back = host.github.create(await browser.page(runId));
  const { length } = host.github.calls;
  host.allow(false);
  assert.equal((await browser.get(back)).status, 403);
  assert.equal(host.github.calls.length, length);
  host.allow(true);
  assertTaken(await browser.get(back), runId);
});

test("PRV-07: what a run has made serves the next run, and no other person", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  await finish(host, browser);
  assert.deepEqual([github.conversions, github.minted.length], [1, 1]);
  const elsewhere = host.as({ sessionId: "another-session" });
  assert.equal((await elsewhere.begin()).status, "success");
  assert.deepEqual([github.conversions, github.minted.length], [1, 1]);
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  asked(await bob.begin(), "registerApp");
});

test("PRV-02 PRV-05: a code whose reply was lost makes no second app by itself", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = github.create(await browser.page(runId));
  github.instead.push({ path: /\/conversions$/, say: lostReply(github) });
  await browser.get(back);
  for (let look = 0; look < 3; look += 1) {
    await browser.get(back);
    await host.pass();
    asked(await browser.state(runId), "registerApp");
  }
  assert.equal(github.apps.length, 1);
  assert.equal(github.conversions, 1);
  await finish(host, browser);
  assert.equal(github.apps.length, 2);
});

test("PRV-03: an installation on the wrong account, suspended or with more than was asked for is not taken", async (t) => {
  const wrong: Record<string, object> = {
    "on another account": { account: { login: "mallory" } },
    suspended: { suspended_at: "2026-01-01T00:00:00Z" },
    "of another app": { app_id: 7 },
    "without the permission": { permissions: { metadata: "read" } },
    "with a permission the manifest does not ask for": {
      permissions: { contents: "read", metadata: "read", issues: "write" },
    },
  };
  for (const [what, change] of Object.entries(wrong)) {
    const host = open(t);
    const { browser, runId } = await withApp(host);
    const back = host.github.install(await browser.installAt(runId));
    installationSays(host, change);
    const journal = await host.journal(runId);
    const { status } = await browser.get(back);
    assert.equal(status, 409, `it is taken: ${what}`);
    assert.deepEqual(await host.journal(runId), journal, what);
    assert.deepEqual(host.github.minted, [], what);
    // Once it is as it should be, the same address is taken.
    assertTaken(await browser.get(back), runId);
    assert.equal((await browser.state(runId)).status, "success", what);
  }
});

test("a connection whose installation was suspended is none", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  await finish(host, browser);
  const { id, app, account } = github.installations[0]!;
  github.instead.push(
    {
      path: /^\/installation\/repositories$/,
      say: () =>
        Response.json(
          { message: "This installation has been suspended" },
          { status: 403 },
        ),
    },
    {
      path: /^\/orgs\/[^/]+\/installation$/,
      say: () =>
        Response.json({
          id,
          app_id: app.id,
          account: { login: account },
          suspended_at: "2026-01-01T00:00:00Z",
          permissions: { contents: "read" },
        }),
    },
  );
  asked(await browser.begin(), "installApp");
  assert.equal(github.minted.length, 1);
});

test("a host that is not on a safe origin, or names an impossible account, does not start", (t) => {
  for (const origin of [
    "http://example.com",
    "https://example.com/path",
    "https://user:password@example.com",
    "http://localhost:4173",
  ]) {
    assert.throws(() => open(t, { origin }), /Invalid/, origin);
  }
  assert.throws(() => open(t, { expectedAccount: "bad/account" }), /Invalid/);
});

test("AC-33: a run that was cancelled keeps nothing that comes after, and does not come back", async (t) => {
  // The person comes back from GitHub when they have cancelled already.
  const host = open(t);
  const browser = host.as();
  const begun = await browser.begin();
  const back = host.github.create(await browser.page(begun.runId));
  const over = await cancel(browser, begun);
  const before = await host.kept();
  await browser.get(back);
  await host.pass();
  assert.deepEqual(await host.kept(), before);
  assert.deepEqual(await browser.state(begun.runId), over);
  assert.equal(host.github.conversions, 0);

  // They cancel in another tab while the code is traded. The request they
  // answer is over, and the answer says what there is and not that it is off.
  const next = await browser.begin();
  const { requestId } = asked(next, "registerApp");
  const { say, waiting, release } = gate(host.github);
  host.github.instead.push({ path: /\/conversions$/, say });
  const page = await browser.page(next.runId);
  const returning = browser.get(host.github.create(page));
  await waiting;
  const late = browser.post(`${RUNS}/${next.runId}/answer`, {
    requestId,
    action: "cancel",
  });
  release();
  await returning;
  asked((await (await late).json()) as State, "installApp");
  assert.equal(host.github.conversions, 1);
  // The one there is now takes it, and then nothing is minted.
  const done = await cancel(browser, await browser.state(next.runId));
  await host.pass();
  assert.deepEqual(await browser.state(next.runId), done);
  assert.deepEqual(host.github.minted, []);
});

test("nothing has to be waited for after a return that failed", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const page = await browser.page(runId);
  const back = host.github.create(page);
  // GitHub has never heard of the code.
  host.github.codes.clear();
  assertTaken(await browser.get(back), runId);
  asked(await browser.begin(), "registerApp");
  const again = await browser.page(runId);
  assert.notEqual(formOf(again).state, formOf(page).state);
  assertTaken(await browser.get(host.github.create(again)), runId);
  asked(await browser.state(runId), "installApp");
  assert.equal(host.github.conversions, 1);
});
