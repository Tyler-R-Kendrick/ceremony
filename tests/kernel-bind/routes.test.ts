/**
 * The way to GitHub and back, for a run of the kernel. A return is taken from
 * the browser session that began the run and nobody else, for the hand-off that
 * is open and no other, and once.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { storeJournal } from "../../src/kernel/store/index.js";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { githubConnectionRecipe } from "../../src/server/teaching-runtime.js";
import {
  ACCOUNT,
  asked,
  assertTaken,
  formOf,
  GitHub,
  INSTALLATION_RETURN,
  MINUTE,
  open,
  ORIGIN,
  RUNS,
  TENANT,
  withApp,
  type Browser,
  type Host,
} from "./host.js";

const altered = (address: string, change: (url: URL) => void): string => {
  const url = new URL(address);
  change(url);
  return url.href;
};

/** The host refuses this return, and all it has is as it was before. */
async function refused(
  host: Host,
  browser: Browser,
  address: string,
  what: string,
): Promise<void> {
  const before = await host.kept();
  const { conversions, minted } = host.github;
  const { length } = minted;
  const response = await browser.get(address);
  assert.ok(
    response.status >= 400 && response.status < 500,
    `${what}: ${response.status}`,
  );
  assert.deepEqual(await host.kept(), before, what);
  assert.equal(host.github.conversions, conversions, what);
  assert.equal(minted.length, length, what);
}

test("a person connects GitHub by way of both hand-offs, and no secret is shown", async (t) => {
  const host = open(t);
  const { github } = host;
  const browser = host.as();
  const begun = await browser.begin();
  const { runId } = begun;
  const { requestId } = asked(begun, "registerApp");

  assertTaken(
    await browser.get(github.create(await browser.page(runId))),
    runId,
  );
  assert.equal(github.conversions, 1);
  const next = asked(await browser.state(runId), "installApp");
  assert.notEqual(next.requestId, requestId);

  const back = github.install(await browser.installAt(runId));
  assert.equal(new URL(back).pathname, INSTALLATION_RETURN);
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
  assert.deepEqual(
    github.minted,
    github.installations.map(({ id }) => id),
  );
  assert.equal(github.conversions, 1);

  // The run is in the store, by outcomes the host reported.
  const outcomes = (await host.journal(runId)).flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "act"
      ? [entry.result.outcome]
      : [],
  );
  assert.deepEqual(outcomes, ["created", "converted", "installed", "minted"]);
});

test("the hand-off page posts the manifest to GitHub and may do nothing else", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const response = await browser.get(`${RUNS}/${runId}/human`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const policy = response.headers.get("content-security-policy") ?? "";
  for (const rule of [
    /default-src 'none'/,
    /form-action https:\/\/github\.com(;|$)/,
    /frame-ancestors 'none'/,
    /base-uri 'none'/,
  ]) {
    assert.match(policy, rule);
  }
  const { method, action, state, manifest } = formOf(await response.text());
  assert.equal(method, "post");
  assert.equal(
    action.origin + action.pathname,
    `https://github.com/organizations/${ACCOUNT}/settings/apps/new`,
  );
  // 32 random bytes or more: nobody guesses it.
  assert.match(state, /^[A-Za-z0-9_-]{43,}$/);
  assert.equal(new URL(manifest.redirect_url).origin, ORIGIN);
  assert.equal(manifest.setup_url, ORIGIN + INSTALLATION_RETURN);
  assert.equal(manifest.public, false);
  assert.deepEqual(manifest.default_permissions, { contents: "read" });
  // GitHub checks the address of a hook even where the hook is off.
  assert.ok(!("hook_attributes" in manifest));
});

test("for a personal account the app is made under the person's own settings", async (t) => {
  const host = open(t, { expectedAccount: "octocat" });
  const browser = host.as();
  const { runId } = await browser.begin();
  const page = await browser.page(runId);
  assert.equal(formOf(page).action.pathname, "/settings/apps/new");
  // GitHub makes it for whoever is signed in there, so the page says for whom.
  assert.ok(page.includes("octocat"));
});

test("the page may be loaded twice, and the first of the two still counts", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId, ...begun } = await browser.begin();
  const first = await browser.page(runId);
  await browser.page(runId);
  assert.deepEqual(
    asked(await browser.state(runId), "registerApp").requestId,
    asked({ runId, ...begun }, "registerApp").requestId,
  );
  assertTaken(await browser.get(host.github.create(first)), runId);
  asked(await browser.state(runId), "installApp");
});

test("a return that is not that of the open hand-off is refused and changes nothing", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  const other = await bob.begin();
  const others = formOf(await bob.page(other.runId)).state;

  const addresses: Record<string, string> = {
    "no state": altered(back, (url) => url.searchParams.delete("state")),
    "an unknown state": altered(back, (url) =>
      url.searchParams.set("state", "A".repeat(43)),
    ),
    "the state of another run": altered(back, (url) =>
      url.searchParams.set("state", others),
    ),
    "a state twice": altered(back, (url) =>
      url.searchParams.append("state", url.searchParams.get("state")!),
    ),
    "no code": altered(back, (url) => url.searchParams.delete("code")),
    "a code that is a path": altered(back, (url) =>
      url.searchParams.set("code", "../../user"),
    ),
    "the address of the other hand-off": altered(back, (url) => {
      url.pathname = INSTALLATION_RETURN;
      url.searchParams.set("installation_id", "7");
      url.searchParams.set("setup_action", "install");
    }),
    "a request for approval of what is not installed yet": altered(
      back,
      (url) => {
        url.pathname = INSTALLATION_RETURN;
        url.searchParams.set("setup_action", "request");
      },
    ),
  };
  for (const [what, address] of Object.entries(addresses)) {
    await refused(host, browser, address, what);
  }

  const people: Record<string, Partial<ActorContext>> = {
    "another person": { subjectId: "bob", sessionId: "bob-session" },
    "another session of the person": { sessionId: "another-session" },
    "another tenant": { tenantId: "another-tenant" },
    "an agent of the person": { actorKind: "agent" },
    "a person who may not run anything": { capabilities: ["reviewer"] },
  };
  for (const [what, person] of Object.entries(people)) {
    await refused(host, host.as(person), back, what);
    await refused(host, host.as(person), `${RUNS}/${runId}/human`, what);
  }

  // After all of that the real one is still taken.
  assertTaken(await browser.get(back), runId);
  asked(await browser.state(runId), "installApp");
});

test("nobody reads or answers a run of somebody else", async (t) => {
  const host = open(t);
  const { runId, ...state } = await host.as().begin();
  const { requestId } = asked({ runId, ...state }, "registerApp");
  const before = await host.kept();
  for (const person of [
    { subjectId: "bob", sessionId: "bob-session" },
    { tenantId: "another-tenant" },
  ]) {
    const browser = host.as(person);
    const read = await browser.get(`${RUNS}/${runId}`);
    const answered = await browser.post(`${RUNS}/${runId}/answer`, {
      requestId,
      action: "cancel",
    });
    for (const { status } of [read, answered]) {
      assert.ok(status === 403 || status === 404, String(status));
    }
  }
  assert.deepEqual(await host.kept(), before);
  asked(await host.as().state(runId), "registerApp");
});

test("a return that comes again changes nothing", async (t) => {
  const host = open(t);
  const { browser, runId, back } = await withApp(host);
  const again = async (address: string) => {
    const before = [await host.kept(), await host.journal(runId)];
    const { conversions, minted } = host.github;
    const { length } = minted;
    const { status } = await browser.get(address);
    assert.ok(status < 500, String(status));
    assert.deepEqual([await host.kept(), await host.journal(runId)], before);
    assert.deepEqual(
      [host.github.conversions, minted.length],
      [conversions, length],
    );
  };
  await again(back);
  const installed = host.github.install(await browser.installAt(runId));
  await again(back);
  assertTaken(await browser.get(installed), runId);
  assert.equal((await browser.state(runId)).status, "success");
  await again(installed);
  await again(back);
});

test("two returns at the same moment trade the code once", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  await Promise.all([browser.get(back), browser.get(back)]);
  assert.equal(host.github.conversions, 1);
  asked(await browser.state(runId), "installApp");
});

test("the return of an earlier hand-off does not answer the one asked for now", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  // GitHub does not know the code any more, so the person is asked again.
  host.github.codes.clear();
  assertTaken(await browser.get(back), runId);
  const { requestId } = asked(await browser.state(runId), "registerApp");
  const journal = await host.journal(runId);

  await browser.get(back);
  assert.deepEqual(await host.journal(runId), journal);
  assert.equal(
    asked(await browser.state(runId), "registerApp").requestId,
    requestId,
  );

  assertTaken(
    await browser.get(host.github.create(await browser.page(runId))),
    runId,
  );
  asked(await browser.state(runId), "installApp");
});

test("a return that finds the run in other hands is not lost", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  const held = await storeJournal(host.store, { tenant: TENANT, runId }).hold!(
    "another-caller",
  );
  assert.ok(held);
  const returning = browser.get(back);
  setTimeout(() => void held.release(), 200);
  await returning;
  await held.release();
  // The host may have waited, or it may leave it to the person to try again.
  await browser.get(back);
  assert.equal(host.github.conversions, 1);
  asked(await browser.state(runId), "installApp");
});

test("an organization that has to approve the installation ends the run by that name", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  const back = host.github.install(await browser.installAt(runId), {
    action: "request",
  });
  assert.ok(!new URL(back).searchParams.has("installation_id"));
  assertTaken(await browser.get(back), runId);
  const state = await browser.state(runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.deepEqual(state.failure, {
    kind: "terminal",
    reason: "awaiting-approval",
    operator: "installApp",
    outcome: "approvalRequested",
  });
  assert.deepEqual(host.github.minted, []);
});

test("an app that was installed already comes back updated, which is installed too", async (t) => {
  const host = open(t);
  const { browser, runId } = await withApp(host);
  const at = await browser.installAt(runId);
  assertTaken(
    await browser.get(host.github.install(at, { action: "update" })),
    runId,
  );
  assert.equal((await browser.state(runId)).status, "success");
});

test("an installation the return only claims is not believed", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId, back } = await withApp(host);
  const at = await browser.installAt(runId);
  const elsewhere = github.install(at, { account: "somebody-else" });
  const wrong: Record<string, string> = {
    "an installation on another account": elsewhere,
    "an installation nobody has": altered(elsewhere, (url) =>
      url.searchParams.set("installation_id", "999999"),
    ),
    "no installation": altered(elsewhere, (url) =>
      url.searchParams.delete("installation_id"),
    ),
    "a word for a number": altered(elsewhere, (url) =>
      url.searchParams.set("installation_id", "1e3"),
    ),
    "no state": altered(elsewhere, (url) => url.searchParams.delete("state")),
    "the state of the hand-off before": altered(elsewhere, (url) =>
      url.searchParams.set("state", new URL(back).searchParams.get("state")!),
    ),
    "a code where an installation is asked for": altered(back, (url) =>
      url.searchParams.set("state", new URL(at).searchParams.get("state")!),
    ),
  };
  const journal = await host.journal(runId);
  for (const [what, address] of Object.entries(wrong)) {
    await browser.get(address);
    assert.deepEqual(await host.journal(runId), journal, what);
    asked(await browser.state(runId), "installApp");
    assert.deepEqual(github.minted, [], what);
  }

  const real = github.install(at);
  await refused(host, host.as({ sessionId: "another-session" }), real, "other");
  // GitHub does not answer when the host asks about the installation.
  const unanswered = {
    path: /^\/(app\/installations|orgs|users)/,
    say: () => new Response(null, { status: 503 }),
  };
  github.instead.push(unanswered);
  await browser.get(real);
  // The same address, loaded again, still gets the person there.
  github.instead.length = 0;
  await browser.get(real);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(github.minted.length, 1);
  assert.equal(github.minted[0], github.installations.at(-1)!.id);
});

test("what a page sends is a choice: it says neither an outcome nor a value", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId, ...begun } = await browser.begin();
  const { requestId } = asked({ runId, ...begun }, "registerApp");
  const answer = `${RUNS}/${runId}/answer`;
  const journal = await host.journal(runId);
  const values = { manifestCode: "made-up" };
  for (const body of [
    { requestId, action: "create" },
    { requestId, action: "create", values },
    { requestId, outcome: "created", values },
    { requestId, outcome: "declined" },
    { requestId: `${requestId}1`, action: "cancel" },
    { requestId, action: "no-such-action" },
  ]) {
    await browser.post(answer, body);
    assert.deepEqual(await host.journal(runId), journal, JSON.stringify(body));
  }
  const cancel = { requestId, action: "cancel" };
  for (const headers of [
    { origin: "https://elsewhere.example" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal((await browser.post(answer, cancel, headers)).status, 403);
    assert.equal((await browser.post(RUNS, {}, headers)).status, 403);
  }
  assert.deepEqual(await host.journal(runId), journal);

  // The person has been to GitHub meanwhile, and changes their mind here.
  const back = host.github.create(await browser.page(runId));
  assert.equal((await browser.post(answer, cancel)).status, 200);
  const state = await browser.state(runId);
  assert.ok(state.status === "failed" && state.failure.kind === "terminal");
  assert.equal(state.failure.reason, "declined");
  await browser.get(back);
  assert.equal(host.github.conversions, 0);
  assert.deepEqual(await browser.state(runId), state);
});

test("where the host names no account the person does, within the host's policy", async (t) => {
  const host = open(t, {
    expectedAccount: undefined,
    allowTarget: async (_: ActorContext, login: string) => login === ACCOUNT,
  } as never);
  const browser = host.as();
  const { runId, ...begun } = await browser.begin();
  let request = asked({ runId, ...begun }, "chooseTarget");
  for (const login of ["somebody-else", "../../user"]) {
    await browser.post(`${RUNS}/${runId}/answer`, {
      requestId: request.requestId,
      action: "continue",
      fields: { login },
    });
    request = asked(await browser.state(runId), "chooseTarget");
  }
  await browser.post(`${RUNS}/${runId}/answer`, {
    requestId: request.requestId,
    action: "continue",
    fields: { login: ACCOUNT },
  });
  asked(await browser.state(runId), "registerApp");
  assert.match(
    formOf(await browser.page(runId)).action.pathname,
    new RegExp(`^/organizations/${ACCOUNT}/`),
  );
});

test("an app the host configured is used, and only has to be installed", async (t) => {
  const github = new GitHub();
  // It was made before, and has this address at GitHub for good.
  const app = github.newApp(ACCOUNT, ORIGIN + INSTALLATION_RETURN);
  const code = "earlier";
  github.codes.set(code, app);
  const made = await github.fetch(
    `https://api.github.com/app-manifests/${code}/conversions`,
    { method: "POST" },
  );
  const { pem } = (await made.json()) as { pem: string };
  const { id, slug, owner } = app;
  const host = open(
    t,
    { github: { app: { id, slug, pem, owner: { login: owner } } } },
    github,
  );
  const browser = host.as();
  const { runId, ...begun } = await browser.begin();
  asked({ runId, ...begun }, "installApp");
  assertTaken(
    await browser.get(github.install(await browser.installAt(runId))),
    runId,
  );
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(github.conversions, 1);
});

test("what one person has made is there for them again, and for nobody else", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  await browser.get(github.install(await browser.installAt(runId)));
  assert.equal((await browser.begin()).status, "success");
  assert.equal(github.conversions, 1);

  const minted = github.minted.length;
  for (const person of [
    { subjectId: "bob", sessionId: "bob-session" },
    { tenantId: "another-tenant" },
  ]) {
    asked(await host.as(person).begin(), "registerApp");
  }
  assert.equal(github.minted.length, minted);
});

test("the host's policy is asked before anything is begun or taken", async (t) => {
  const seen: Record<string, unknown>[] = [];
  let allowed = false;
  const host = open(t, {
    authorize: async (actor, run) => {
      const { subjectId, provider, target, origin } = run;
      seen.push({
        actor: actor.subjectId,
        subjectId,
        provider,
        target,
        origin,
      });
      return allowed;
    },
  });
  const browser = host.as();
  assert.equal((await browser.post(RUNS, {})).status, 403);
  assert.deepEqual(await host.kept(), []);
  assert.ok(seen.length > 0);
  for (const asking of seen) {
    assert.deepEqual(asking, {
      actor: "alice",
      subjectId: "alice",
      provider: "github",
      target: ACCOUNT,
      origin: ORIGIN,
    });
  }
  allowed = true;
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  allowed = false;
  await refused(host, browser, back, "a return the policy refuses");
  allowed = true;
  assertTaken(await browser.get(back), runId);
});

test("without the flag, or without GitHub, there is no run to begin", async (t) => {
  const host = open(t);
  asked(await host.as().begin(), "registerApp");
  for (const options of [{ kernelGitHub: false }, { githubEnabled: false }]) {
    const without = open(t, options);
    assert.equal((await without.as().post(RUNS, {})).status, 404);
    assert.deepEqual(await without.kept(), []);
    assert.deepEqual(without.github.calls, []);
  }
});

test("a run of the old path ends on it with the flag on, beside one of the kernel", async (t) => {
  const host = open(t);
  const { github } = host;
  const { browser, runId } = await withApp(host);
  // It was begun while the flag was off, in the same session.
  const { store } = host;
  const before = open(t, { kernelGitHub: false, store }, github).as();
  const teaching = "/api/v1/teaching";
  const old = async () =>
    (await (await browser.get(`${teaching}/runs/${id}`)).json()) as {
      status: string;
      revision: number;
    };
  const started = await before.post(`${teaching}/runs`, {
    connectorId: "github",
  });
  assert.equal(started.status, 200);
  const { id, revision } = (await started.json()) as {
    id: string;
    revision: number;
  };
  await browser.post(`${teaching}/runs/${id}/advance`, {
    nodeId: githubConnectionRecipe.invocations[0]!.id,
    revision,
    commandId: "prepare",
  });
  const human = `${teaching}/github/${encodeURIComponent(id)}/human`;
  const page = await (await browser.get(human)).text();
  assertTaken(await browser.get(github.create(page)), id);
  const at = (await browser.get(human)).headers.get("location") ?? "";

  // Both come back to the one address for installations, each to its own run.
  const oldBack = github.install(at);
  const back = github.install(await browser.installAt(runId));
  assertTaken(await browser.get(oldBack), id);
  assert.equal((await old()).status, "complete");
  asked(await browser.state(runId), "installApp");
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(github.conversions, 2);
});

test("a late return finds its hand-off closed, and is not traded", async (t) => {
  const host = open(t);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = host.github.create(await browser.page(runId));
  host.later(61 * MINUTE);
  await browser.get(back);
  assert.equal(host.github.conversions, 0);
  const closed = (await host.journal(runId)).some(
    (entry) =>
      entry.kind === "end" &&
      entry.result.kind === "act" &&
      entry.result.outcome === "created",
  );
  assert.ok(!closed);
  assert.notEqual((await browser.state(runId)).status, "success");
});
