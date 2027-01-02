/**
 * The way to a provider and back, for a run of the authorization code flow. A
 * return is bound to the session that began the run, to the provider it was sent
 * to, to the `state` of the request that is open and to its PKCE verifier. It is
 * taken once.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import { asked, assertTaken, MINUTE, open, ORIGIN, TENANT } from "./host.js";
import {
  altered,
  connect,
  OAUTH_RUNS,
  openOAuth,
  provider,
  RETURN,
  SCOPES,
  type OAuthBrowser,
  type OAuthHost,
  type Provider,
} from "./oauth-host.js";
import { outcomes } from "./person.js";

/** A run whose person has approved, and the way back that is not taken yet. */
async function approved(browser: OAuthBrowser, one: Provider) {
  const begun = await browser.begin(one.name);
  const { requestId } = asked(begun, "authorize");
  const address = await browser.goTo(begun.runId);
  return {
    runId: begun.runId,
    requestId,
    address,
    back: await one.approve(address),
  };
}

/** The host refuses this return, and all it has is as it was before. */
async function refused(
  host: OAuthHost,
  one: Provider,
  browser: OAuthBrowser,
  address: string,
  what: string,
): Promise<void> {
  const before = await host.kept();
  const { length } = one.server.tokenRequests;
  const { status } = await browser.get(address);
  assert.ok(status >= 400 && status < 500, `${what}: ${status}`);
  assert.deepEqual(await host.kept(), before, what);
  assert.equal(one.server.tokenRequests.length, length, what);
}

test("a person connects a provider, and no secret is shown", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  assert.deepEqual(crm.server.tokenRequests, []);

  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "approved",
    "exchanged",
  ]);
  assert.equal(crm.server.tokenRequests.length, 1);
  // It is there for the same person again, in another session too.
  assert.equal((await browser.begin()).status, "success");
  const elsewhere = host.as({ sessionId: "another-session" });
  assert.equal((await elsewhere.begin()).status, "success");
  assert.equal(crm.server.tokenRequests.length, 1);
  assert.equal(crm.server.counts.authorize, 1);
});

test("the person is sent with a state nobody guesses and an S256 challenge, whose verifier only the trade has", async (t) => {
  const resource = "https://api.crm.example/v1";
  const crm = await provider(t, "crm", {}, { resource });
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, address, back } = await approved(browser, crm);
  const url = new URL(address);
  assert.equal(url.origin + url.pathname, `${crm.server.origin}/authorize`);
  const { state, code_challenge, scope, ...rest } = Object.fromEntries(
    url.searchParams,
  );
  // 32 random bytes or more.
  assert.match(state ?? "", /^[A-Za-z0-9_-]{43,}$/);
  assert.match(code_challenge ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(scope?.split(" ").sort(), SCOPES);
  assert.deepEqual(rest, {
    response_type: "code",
    client_id: "crm-client",
    redirect_uri: RETURN,
    code_challenge_method: "S256",
    resource,
  });

  assertTaken(await browser.get(back), runId);
  const [trade] = crm.grants("authorization_code");
  const verifier = trade?.parameters["code_verifier"] ?? "";
  assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/);
  assert.equal(
    createHash("sha256").update(verifier).digest("base64url"),
    code_challenge,
  );
  assert.notEqual(verifier, state);
  assert.equal(trade?.parameters["resource"], resource);

  // Another request has another of each.
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  const other = new URL((await approved(bob, crm)).address).searchParams;
  assert.notEqual(other.get("state"), state);
  assert.notEqual(other.get("code_challenge"), code_challenge);
});

test("the person may be sent twice, and either way back counts, once", async (t) => {
  for (const which of [0, 1]) {
    const crm = await provider(t);
    const host = openOAuth(t, [crm]);
    const browser = host.as();
    const { runId } = await browser.begin();
    const first = await browser.goTo(runId);
    const second = await browser.goTo(runId);
    const ways = [await crm.approve(first), await crm.approve(second)];
    assertTaken(await browser.get(ways[which]!), runId);
    assert.equal((await browser.state(runId)).status, "success");
    const journal = await host.journal(runId);
    const { status } = await browser.get(ways[1 - which]!);
    assert.ok(status < 500);
    assert.deepEqual(await host.journal(runId), journal);
    assert.equal(crm.server.tokenRequests.length, 1);
  }
});

test("a return that is not that of the open request is refused and changes nothing", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  const bob = host.as({ subjectId: "bob", sessionId: "bob-session" });
  const others = new URL((await approved(bob, crm)).back).searchParams;
  const denied = (url: URL) => {
    url.searchParams.delete("code");
    url.searchParams.set("error", "access_denied");
  };

  const changes: Record<string, (url: URL) => void> = {
    "no state": (url) => url.searchParams.delete("state"),
    "an unknown state": (url) => url.searchParams.set("state", "A".repeat(43)),
    "the state of another person": (url) =>
      url.searchParams.set("state", others.get("state")!),
    "a state twice": (url) =>
      url.searchParams.append("state", url.searchParams.get("state")!),
    "neither a code nor an error": (url) => url.searchParams.delete("code"),
    "an empty code": (url) => url.searchParams.set("code", ""),
    "two codes": (url) => url.searchParams.append("code", others.get("code")!),
    // RFC 9207, section 2.4.
    "no issuer, from a provider that says it names itself": (url) =>
      url.searchParams.delete("iss"),
    "another issuer": (url) =>
      url.searchParams.set("iss", "https://elsewhere.example"),
    "nearly the issuer": (url) =>
      url.searchParams.set("iss", `${crm.server.issuer}/`),
    "an issuer twice": (url) =>
      url.searchParams.append("iss", crm.server.issuer),
    "a refusal by nobody knows whom": (url) => {
      denied(url);
      url.searchParams.delete("iss");
    },
    "a refusal by another issuer": (url) => {
      denied(url);
      url.searchParams.set("iss", "https://elsewhere.example");
    },
    "a refusal of something else": (url) => {
      denied(url);
      url.searchParams.set("state", "A".repeat(43));
    },
  };
  for (const [what, change] of Object.entries(changes)) {
    await refused(host, crm, browser, altered(back, change), what);
  }

  const people: Record<string, Partial<ActorContext>> = {
    "another person": { subjectId: "bob", sessionId: "bob-session" },
    "another session of the person": { sessionId: "another-session" },
    "another tenant": { tenantId: "another-tenant" },
    "an agent of the person": { actorKind: "agent" },
    "a person who may not run anything": { capabilities: ["reviewer"] },
  };
  for (const [what, person] of Object.entries(people)) {
    const other = host.as(person);
    await refused(host, crm, other, back, what);
    await refused(host, crm, other, `${OAUTH_RUNS}/${runId}/human`, what);
    await refused(host, crm, other, `${OAUTH_RUNS}/${runId}`, what);
  }

  // After all of that the real one is still taken.
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("a provider that does not say who it is may leave it out, but not say another", async (t) => {
  const silent = {
    misbehave: { omitIssParameterSupport: true, omitCallbackIssuer: true },
  };
  const crm = await provider(t, "crm", silent);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  assert.ok(!new URL(back).searchParams.has("iss"));
  const other = altered(back, (url) =>
    url.searchParams.set("iss", "https://elsewhere.example"),
  );
  await refused(host, crm, browser, other, "another issuer");
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");

  // The host's policy may ask for more than the provider says it does.
  const strict = await provider(t, "strict", silent, {
    responseIssuerParameter: "required",
  });
  const careful = openOAuth(t, [strict]);
  const alice = careful.as();
  const way = await approved(alice, strict);
  await refused(careful, strict, alice, way.back, "no issuer");
  asked(await alice.state(way.runId), "authorize");
});

test("what one provider gave is never sent to another", async (t) => {
  const crm = await provider(t);
  const evil = await provider(t, "evil");
  const host = openOAuth(t, [crm, evil]);
  const browser = host.as();
  // The person is sent to one provider, which sends them on to the other.
  const lured = await approved(browser, evil);
  const honest = await approved(browser, crm);
  const mixed = altered(honest.back, (url) =>
    url.searchParams.set(
      "state",
      new URL(lured.back).searchParams.get("state")!,
    ),
  );
  await refused(host, evil, browser, mixed, "the code of another provider");
  assert.deepEqual(crm.server.tokenRequests, []);

  // Each has its own run in one session, and they end in any order.
  assertTaken(await browser.get(honest.back), honest.runId);
  assertTaken(await browser.get(lured.back), lured.runId);
  for (const [one, { runId }] of [
    [crm, honest],
    [evil, lured],
  ] as const) {
    assert.equal((await browser.state(runId)).status, "success");
    assert.equal(one.server.tokenRequests.length, 1);
    const [trade] = one.server.tokenRequests;
    const [id] = Buffer.from(
      (trade?.authorization ?? "").replace(/^Basic /, ""),
      "base64",
    )
      .toString()
      .split(":");
    assert.equal(decodeURIComponent(id ?? ""), `${one.name}-client`);
  }
});

test("a code somebody else was given does not connect the person to that account", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const mallory = host.as({ subjectId: "mallory", sessionId: "mallory" });
  const theirs = await approved(mallory, crm);
  const mine = await approved(browser, crm);
  // The state, the session and the issuer are right, and the code is not.
  const injected = altered(mine.back, (url) =>
    url.searchParams.set(
      "code",
      new URL(theirs.back).searchParams.get("code")!,
    ),
  );
  await browser.get(injected);
  assert.deepEqual(outcomes(await host.journal(mine.runId)), [
    "approved",
    "codeRejected",
  ]);
  const next = asked(await browser.state(mine.runId), "authorize");
  assert.notEqual(next.requestId, mine.requestId);
  assert.equal(await connect(host, browser, crm), 1);
});

test("a return that comes again changes nothing", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  await Promise.all([browser.get(back), browser.get(back)]);
  assert.equal(crm.server.tokenRequests.length, 1);
  assert.equal((await browser.state(runId)).status, "success");
  const before = [await host.kept(), await host.journal(runId)];
  const { status } = await browser.get(back);
  assert.ok(status < 500, String(status));
  assert.deepEqual([await host.kept(), await host.journal(runId)], before);
  assert.equal(crm.server.tokenRequests.length, 1);
});

test("a return that finds the run in other hands is not lost", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  const journal = storeJournal(host.store, { tenant: TENANT, runId });
  const other = await journal.hold!("another-caller");
  assert.ok(other);
  const returning = browser.get(back);
  setTimeout(() => void other.release(), 200);
  await returning;
  await browser.get(back);
  assert.equal(crm.server.tokenRequests.length, 1);
  assert.equal((await browser.state(runId)).status, "success");
});

test("the return of an earlier request does not answer the one asked now", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, requestId, back } = await approved(browser, crm);
  // The provider cannot handle it now, so the person is asked again.
  const failing = altered(back, (url) => {
    url.searchParams.delete("code");
    url.searchParams.set("error", "temporarily_unavailable");
  });
  await browser.get(failing);
  const next = asked(await browser.state(runId), "authorize");
  assert.notEqual(next.requestId, requestId);
  const journal = await host.journal(runId);

  await browser.get(back);
  assert.deepEqual(await host.journal(runId), journal);
  assert.deepEqual(crm.server.tokenRequests, []);
  const again = await crm.approve(await browser.goTo(runId));
  assert.notEqual(
    new URL(again).searchParams.get("state"),
    new URL(back).searchParams.get("state"),
  );
  assertTaken(await browser.get(again), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

// RFC 6749, section 4.1.2.1.
for (const [error, outcome, reason] of [
  ["access_denied", "declined", "declined"],
  ["invalid_request", "requestRejected", "request-rejected"],
  ["unauthorized_client", "requestRejected", "request-rejected"],
  ["unsupported_response_type", "requestRejected", "request-rejected"],
  ["invalid_scope", "requestRejected", "request-rejected"],
  ["nobody_knows_this_one", "requestRejected", "request-rejected"],
  ["server_error", "unavailable", undefined],
  ["temporarily_unavailable", "unavailable", undefined],
] as const) {
  test(`a provider that sends the person back with ${error} is told as ${outcome}`, async (t) => {
    const crm = await provider(t);
    const host = openOAuth(t, [crm]);
    const browser = host.as();
    const { runId, back } = await approved(browser, crm);
    const said = "<script>canary</script>";
    const response = await browser.get(
      altered(back, (url) => {
        url.searchParams.delete("code");
        url.searchParams.set("error", error);
        url.searchParams.set("error_description", said);
      }),
    );
    assertTaken(response, runId);
    assert.deepEqual(outcomes(await host.journal(runId)), [outcome]);
    const state = await browser.state(runId);
    assert.ok(!JSON.stringify(state).includes("canary"));
    if (reason === undefined) {
      asked(state, "authorize");
    } else {
      assert.ok(state.status === "failed", JSON.stringify(state));
      assert.ok(state.failure.kind === "terminal");
      assert.equal(state.failure.reason, reason);
    }
    assert.deepEqual(crm.server.tokenRequests, []);
    // Whatever it was, the person may ask again.
    assert.equal(await connect(host, browser, crm), 1);
  });
}

test("less than what was asked for is no connection", async (t) => {
  const crm = await provider(t, "crm", {
    misbehave: { grantScopes: ["items.read"] },
  });
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  await browser.get(back);
  const state = await browser.state(runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.deepEqual(state.failure, {
    kind: "terminal",
    reason: "request-rejected",
    operator: "exchangeCode",
    outcome: "requestRejected",
  });
  // RFC 6749, section 5.1: what is not said is what was asked for.
  const quiet = await provider(t, "quiet", { misbehave: { omitScope: true } });
  const other = openOAuth(t, [quiet]);
  assert.equal(await connect(other, other.as(), quiet), 1);
});

test("where the provider wants the request pushed, the address has nothing of it", async (t) => {
  const crm = await provider(t, "crm", {
    pushedAuthorization: true,
    requirePushedAuthorization: true,
  });
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  const first = await browser.goTo(runId);
  assert.deepEqual([...new URL(first).searchParams.keys()].sort(), [
    "client_id",
    "request_uri",
  ]);
  // What was pushed is good for one visit (RFC 9126, section 2.2), and the
  // person may have made it and come back without an answer.
  await crm.approve(first);
  const back = await crm.approve(await browser.goTo(runId));
  assertTaken(await browser.get(back), runId);
  assert.equal((await browser.state(runId)).status, "success");
});

test("a provider that does not take S256 gets nobody, and the person is told", async (t) => {
  const crm = await provider(t);
  const metadata = /\/\.well-known\//;
  const plain = async (request: Request): Promise<Response> => {
    const body = (await (await crm.own(request)).json()) as object;
    return Response.json({
      ...body,
      code_challenge_methods_supported: ["plain"],
    });
  };
  for (let i = 0; i < 20; i += 1)
    crm.instead.push({ path: metadata, say: plain });
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  const response = await browser.get(`${OAUTH_RUNS}/${runId}/human`);
  const to = response.headers.get("location");
  assert.ok(to === null || new URL(to, ORIGIN).origin === ORIGIN);
  const state = await browser.state(runId);
  assert.ok(state.status === "failed", JSON.stringify(state));
  assert.ok(state.failure.kind === "terminal");
  assert.equal(state.failure.reason, "request-rejected");
});

test("a provider that does not describe itself now is asked again later", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const down = {
    path: /\/\.well-known\//,
    say: () => new Response(null, { status: 503 }),
  };
  for (let i = 0; i < 20; i += 1) crm.instead.push(down);
  const response = await browser.post(OAUTH_RUNS, { provider: "crm" });
  assert.ok([200, 503].includes(response.status), String(response.status));
  crm.instead.length = 0;
  assert.equal(await connect(host, browser, crm), 1);
});

test("what a page sends is a choice: it says neither an outcome nor a value", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, requestId, back } = await approved(browser, crm);
  const answer = `${OAUTH_RUNS}/${runId}/answer`;
  const journal = await host.journal(runId);
  const values = {
    authorizationCode: { code: "made-up", verifier: "made-up" },
  };
  for (const body of [
    { requestId, action: "continue" },
    { requestId, action: "continue", values },
    { requestId, outcome: "approved", values },
    { requestId, outcome: "declined" },
    { requestId: `${requestId}1`, action: "cancel" },
    { requestId, action: "no-such-action" },
  ]) {
    await browser.post(answer, body);
    assert.deepEqual(await host.journal(runId), journal, JSON.stringify(body));
  }
  const cancel = { requestId, action: "cancel" };
  const begin = { provider: "crm" };
  for (const headers of [
    { origin: "https://elsewhere.example" },
    { "sec-fetch-site": "cross-site" },
  ]) {
    assert.equal((await browser.post(answer, cancel, headers)).status, 403);
    assert.equal((await browser.post(OAUTH_RUNS, begin, headers)).status, 403);
  }
  assert.deepEqual(await host.journal(runId), journal);

  // The person has approved meanwhile, and changes their mind here.
  assert.equal((await browser.post(answer, cancel)).status, 200);
  const state = await browser.state(runId);
  assert.ok(state.status === "failed" && state.failure.kind === "terminal");
  assert.equal(state.failure.reason, "declined");
  await browser.get(back);
  assert.deepEqual(crm.server.tokenRequests, []);
  assert.deepEqual(await browser.state(runId), state);
});

test("a run is for a provider the host names, and for all of what it says", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  for (const [body, status] of [
    [{ provider: "nobody" }, 404],
    [{ provider: "crm", scopes: ["admin"] }, 400],
    [{ provider: "crm", issuer: "https://elsewhere.example" }, 400],
    [{}, 400],
  ] as const) {
    const response = await browser.post(OAUTH_RUNS, body);
    assert.equal(response.status, status, JSON.stringify(body));
  }
  assert.deepEqual(await host.kept(), []);
  assert.deepEqual(crm.server.tokenRequests, []);
});

test("the host's policy is asked before anything is begun or taken", async (t) => {
  const crm = await provider(t);
  const seen: Record<string, unknown>[] = [];
  let allowed = false;
  const host = openOAuth(t, [crm], {
    authorize: async (actor, run) => {
      const { subjectId, provider: name, profile, target, origin } = run;
      seen.push({
        actor: actor.subjectId,
        subjectId,
        name,
        profile,
        target,
        origin,
      });
      return allowed;
    },
  });
  const browser = host.as();
  const begin = () => browser.post(OAUTH_RUNS, { provider: "crm" });
  assert.equal((await begin()).status, 403);
  assert.deepEqual(await host.kept(), []);
  assert.ok(seen.length > 0);
  for (const asking of seen) {
    assert.deepEqual(asking, {
      actor: "alice",
      subjectId: "alice",
      name: "crm",
      profile: "oauth-authorization-code",
      target: crm.server.issuer,
      origin: ORIGIN,
    });
  }
  allowed = true;
  const { runId, back } = await approved(browser, crm);
  allowed = false;
  await refused(host, crm, browser, back, "a return the policy refuses");
  allowed = true;
  assertTaken(await browser.get(back), runId);
});

test("a return for a configuration that is gone is not traded", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  host.configure("v2");
  await refused(host, crm, browser, back, "another configuration");
  const next = await browser.begin();
  assert.notEqual(next.runId, runId);
  assert.equal(await connect(host, browser, crm), 1);
});

test("what one person has approved is there for nobody else", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  await connect(host, host.as(), crm);
  for (const person of [
    { subjectId: "bob", sessionId: "bob-session" },
    { tenantId: "another-tenant" },
  ]) {
    asked(await host.as(person).begin(), "authorize");
  }
});

test("a late return finds its request closed, and is not traded", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId, back } = await approved(browser, crm);
  host.later(11 * MINUTE);
  await browser.get(back);
  assert.deepEqual(crm.server.tokenRequests, []);
  assert.deepEqual(outcomes(await host.journal(runId)), ["abandoned"]);
  assert.equal(await connect(host, browser, crm), 1);
});

test("the host registers itself once for all, and only for somebody who may have it do so", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    { registration: { allowed: ["dynamic"] } },
  );
  const host = openOAuth(t, [crm]);
  const alice = host.as();
  const refusedRun = await alice.begin();
  assert.ok(refusedRun.status === "failed", JSON.stringify(refusedRun));
  assert.ok(refusedRun.failure.kind === "unreachable");
  assert.equal(crm.server.counts.registration, 0);

  const author = host.as({
    subjectId: "author",
    sessionId: "author-session",
    capabilities: ["executor", "author"],
  });
  assert.equal(await connect(host, author, crm), 1);
  assert.equal(crm.server.counts.registration, 1);
  // The client is the tenant's by now, and so is what it authenticates with.
  assert.equal(await connect(host, alice, crm), 1);
  assert.equal(crm.server.counts.registration, 1);
});

test("without a word from the host there are no such runs", async (t) => {
  const without = open(t);
  const response = await without.as().post(OAUTH_RUNS, { provider: "crm" });
  assert.equal(response.status, 404);
  assert.deepEqual(await without.kept(), []);
  // The flow needs no GitHub.
  const crm = await provider(t);
  const alone = openOAuth(t, [crm], { githubEnabled: false });
  assert.equal(await connect(alone, alone.as(), crm), 1);
});
