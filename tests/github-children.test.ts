import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { jwtVerify } from "jose";
import {
  AsyncGitHubChildren,
  githubVocabulary,
} from "../src/server/recipes/github.js";
import {
  OperationRegistry,
  replayRerunsUncertain,
  type OperationContext,
} from "../src/server/recipes/registry.js";
import { ProtectedCommandService } from "../src/server/commands.js";
import { createGitHubRuntime } from "../src/server/github-runtime.js";
import {
  SQLiteCeremonyStore,
  PostgresCeremonyStore,
} from "../src/server/persistence/index.js";
import { postgresFixture } from "./fixtures/postgres.js";

async function fixture(t: TestContext, configured = false) {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const app = {
    id: 42,
    slug: "ceremony-fixture",
    owner: { login: "alice" },
    pem: pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  };
  const counters = { conversion: 0, token: 0, verification: 0 };
  let conversionGate: (() => Promise<void>) | undefined;
  const behavior = {
    accountType: "User",
    lostConversion: false,
    wrongAccount: false,
    /** The account the app is created under: the one signed in on GitHub. */
    appOwner: "alice",
    suspended: false,
    extraPermission: false,
    revoked: false,
    /** Paths GitHub does not answer: the connection closes with no response. */
    silent: new Set<string>(),
  };
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    try {
      const path = new URL(req.url!, "http://fixture").pathname;
      if (behavior.silent.has(path)) {
        req.socket.destroy();
        return;
      }
      if (path === "/users/alice") {
        res.end(JSON.stringify({ login: "alice", type: behavior.accountType }));
        return;
      }
      if (path.startsWith("/app-manifests/")) {
        counters.conversion++;
        await conversionGate?.();
        if (behavior.lostConversion) {
          req.socket.destroy();
          return;
        }
        res.end(
          JSON.stringify({ ...app, owner: { login: behavior.appOwner } }),
        );
        return;
      }
      if (path !== "/installation/repositories")
        await jwtVerify(req.headers.authorization!.slice(7), pair.publicKey, {
          issuer: "42",
          algorithms: ["RS256"],
        });
      if (path === "/app")
        res.end(
          JSON.stringify({
            ...app,
            owner: { login: behavior.appOwner },
            pem: undefined,
            permissions: { contents: "read" },
          }),
        );
      else if (path === "/app/installations/7")
        res.end(
          JSON.stringify({
            id: 7,
            app_id: 42,
            account: { login: behavior.wrongAccount ? "mallory" : "alice" },
            suspended_at: behavior.suspended ? new Date().toISOString() : null,
            permissions: {
              contents: "read",
              ...(behavior.extraPermission ? { issues: "write" } : {}),
            },
          }),
        );
      else if (path === "/app/installations/7/access_tokens") {
        counters.token++;
        res.end(
          JSON.stringify({
            token: "synthetic-installation-token",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            permissions: { contents: "read" },
          }),
        );
      } else if (path === "/installation/repositories") {
        assert.equal(
          req.headers.authorization,
          "Bearer synthetic-installation-token",
        );
        counters.verification++;
        res.end(JSON.stringify({ total_count: 1, repositories: [{ id: 9 }] }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    } catch {
      res.statusCode = 401;
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture unavailable");
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  t.after(async () => {
    await store.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const options = {
    origin: "http://127.0.0.1:4173",
    environment: "local",
    configurationVersion: "v1",
    expectedAccount: "alice",
    ...(configured ? { app } : {}),
    authorize: async () => {
      if (behavior.revoked) throw new Error("Authorization denied");
    },
    fetch: ((input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.github.com");
      return fetch(
        `http://127.0.0.1:${address.port}${url.pathname}${url.search}`,
        init,
      );
    }) as typeof fetch,
  };
  const github = new AsyncGitHubChildren(store, options);
  const registry = new OperationRegistry(githubVocabulary);
  github.register(registry);
  const context: OperationContext = {
    actor: {
      tenantId: "tenant",
      subjectId: "alice-subject",
      sessionId: "session",
      actorKind: "human",
      capabilities: ["executor"],
    },
    runId: "run:fixture",
    nodeId: "node",
    commandId: "command",
    effectId: "effect",
    target: "alice",
    configurationVersion: "v1",
    origin: options.origin,
    environment: "local",
    signal: new AbortController().signal,
  };
  async function callback(query: string, selected = context) {
    const human = await github.human(selected);
    const nonce = new URL(human.url).searchParams.get("state");
    return github.callback(
      selected,
      new URL(
        `${options.origin}/api/v1/teaching/github/${encodeURIComponent(selected.runId)}/callback?state=${nonce}&${query}`,
      ),
    );
  }
  return {
    store,
    options,
    github,
    registry,
    context,
    counters,
    behavior,
    callback,
    app,
    pauseConversion() {
      let started!: () => void;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      conversionGate = async () => {
        started();
        await gate;
      };
      return { waiting, release };
    },
  };
}

test("AC-32: independent PostgreSQL parents share scoped setup and cancellation preserves the other subscriber", async (t) => {
  const f = await fixture(t);
  const pg = await postgresFixture();
  const keys = { current: "shared", keys: { shared: randomBytes(32) } };
  const aStore = new PostgresCeremonyStore(pg.config, keys),
    bStore = new PostgresCeremonyStore(pg.config, keys);
  try {
    await aStore.migrate();
    const a = new AsyncGitHubChildren(aStore, f.options),
      b = new AsyncGitHubChildren(bStore, f.options);
    const first = { ...f.context, runId: "run:first" },
      second = { ...f.context, runId: "run:second" };
    const foreign = {
      ...f.context,
      runId: "run:foreign",
      actor: { ...f.context.actor, subjectId: "foreign" },
    };
    const results = await Promise.all([
      a.prepare(first),
      b.prepare(second),
      b.prepare(foreign),
    ]);
    assert.ok(results.every((r) => r.state === "awaiting-human"));
    const firstHuman = await a.human(first),
      secondHuman = await b.human(second),
      foreignHuman = await b.human(foreign);
    assert.equal(
      new URL(firstHuman.url).searchParams.get("state"),
      new URL(secondHuman.url).searchParams.get("state"),
    );
    assert.notEqual(
      new URL(firstHuman.url).searchParams.get("state"),
      new URL(foreignHuman.url).searchParams.get("state"),
    );
    const paused = f.pauseConversion();
    const callback = b.callback(
      second,
      new URL(
        `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(second.runId)}/callback?state=${new URL(secondHuman.url).searchParams.get("state")}&code=once`,
      ),
    );
    await paused.waiting;
    await a.cancel(first);
    paused.release();
    await callback;
    assert.equal(f.counters.conversion, 1);
    await assert.rejects(a.prepare(first), /cancelled/);
    const prepared = await b.prepare(second);
    assert.equal(prepared.state, "complete");
    assert.equal((await b.prepare(foreign)).state, "awaiting-human");
    assert.equal(
      (await b.install(second, prepared.outputs.app)).state,
      "awaiting-human",
    );
    assert.equal((await b.human(second)).method, "GET");
    const nextFirst = {
      ...first,
      runId: "run:next-first",
      configurationVersion: "v2",
    };
    const nextSecond = {
      ...second,
      runId: "run:next-second",
      configurationVersion: "v2",
    };
    const nextA = new AsyncGitHubChildren(aStore, {
      ...f.options,
      configurationVersion: "v2",
    });
    const nextB = new AsyncGitHubChildren(bStore, {
      ...f.options,
      configurationVersion: "v2",
    });
    await nextA.prepare(nextFirst);
    await nextB.prepare(nextSecond);
    const originalHuman = await nextA.human(nextFirst);
    const originalCallback = new URL(
      `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(nextFirst.runId)}/callback?state=${new URL(originalHuman.url).searchParams.get("state")}&code=next-once`,
    );
    await nextA.cancel(nextFirst);
    assert.equal(
      await nextA.activeSetupSubscriber(nextFirst, originalCallback),
      nextSecond.runId,
    );
    await assert.rejects(
      nextA.activeSetupSubscriber(
        { ...nextFirst, actor: foreign.actor },
        originalCallback,
      ),
      /unavailable/,
    );
    const redirected = new URL(originalCallback);
    redirected.pathname = `/api/v1/teaching/github/${encodeURIComponent(nextSecond.runId)}/callback`;
    await nextB.callback(nextSecond, redirected);
    assert.equal((await nextB.prepare(nextSecond)).state, "complete");
    assert.equal(f.counters.conversion, 2);
    await assert.rejects(
      nextA.activeSetupSubscriber(nextFirst, originalCallback),
      /unavailable/,
    );
    await nextB.cancel(nextSecond);
    await assert.rejects(
      nextA.activeSetupSubscriber(nextFirst, originalCallback),
      /unavailable/,
    );
  } finally {
    await aStore.close();
    await bStore.close();
    await pg.close();
  }
});

test("real GitHub registration selects the account type endpoint and registers an installation setup URL", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const personal = await f.github.human(f.context);
  assert.equal(new URL(personal.url).pathname, "/settings/apps/new");
  assert.equal(personal.method, "POST");
  if (personal.method !== "POST") throw new Error("registration required");
  assert.equal(
    personal.manifest.setup_url,
    `${f.options.origin}/api/v1/teaching/github/installation-return`,
  );
  assert.equal(personal.manifest.url, f.options.origin);
  assert.equal("hook_attributes" in personal.manifest, false);
  assert.equal(personal.manifest.setup_on_update, true);
  assert.equal(
    "callback_urls" in personal.manifest,
    false,
    "App OAuth is not the installation handshake",
  );
  f.behavior.accountType = "Organization";
  const organization = await f.github.human(f.context);
  assert.equal(
    new URL(organization.url).pathname,
    "/organizations/alice/settings/apps/new",
  );
  f.behavior.accountType = "Bot";
  await assert.rejects(f.github.human(f.context));
  assert.equal(f.counters.conversion, 0);
});

test("expired unissued registration renews safely; issued registration enters recoverable uncertainty", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  await assert.rejects(
    f.store.transaction((tx) => f.github.restartRegistration(f.context, tx)),
    /restart unavailable/,
  );
  const expire = () =>
    f.store.transaction(async (tx) => {
      const local = await tx.get<{ sharedSetup: string }>({
        tenant: "tenant",
        kind: "handoff",
        id: `github:${f.context.runId}`,
      });
      const key = {
        tenant: "tenant",
        kind: "handoff" as const,
        id: local!.value.sharedSetup,
      };
      const state = await tx.get<Record<string, unknown>>(key);
      await tx.put(key, { ...state!.value, expires: 0 }, state!.revision);
    });
  await expire();
  assert.equal((await f.github.prepare(f.context)).state, "awaiting-human");
  await f.github.human(f.context);
  await expire();
  assert.equal((await f.github.prepare(f.context)).state, "uncertain");
  assert.equal(
    (await f.github.prepare({ ...f.context, runId: "new-parent" })).state,
    "uncertain",
  );
  assert.equal(
    f.counters.conversion,
    0,
    "never repeat a possibly completed registration",
  );
  assert.equal(await f.github.registrationRestartAvailable(f.context), true);
  await f.store.transaction((tx) =>
    f.github.restartRegistration(f.context, tx),
  );
  assert.equal(await f.github.registrationRestartAvailable(f.context), false);
  assert.equal((await f.github.prepare(f.context)).state, "awaiting-human");
  await f.github.human(f.context);
  await expire();
  assert.equal((await f.github.prepare(f.context)).state, "uncertain");
  await f.github.recover(f.context, { appId: f.app.id, pem: f.app.pem });
  assert.equal((await f.github.prepare(f.context)).state, "complete");
});

test("registration restart rejects a missing or differently scoped handoff", async (t) => {
  const f = await fixture(t);
  const restart = () =>
    f.store.transaction((tx) => f.github.restartRegistration(f.context, tx));
  await assert.rejects(restart(), /GitHub registration restart unavailable/);

  await f.github.prepare(f.context);
  await f.store.transaction(async (tx) => {
    const local = await tx.get<{ sharedSetup: string }>({
      tenant: "tenant",
      kind: "handoff",
      id: `github:${f.context.runId}`,
    });
    const key = {
      tenant: "tenant",
      kind: "handoff" as const,
      id: local!.value.sharedSetup,
    };
    const state = await tx.get<Record<string, unknown>>(key);
    await tx.put(
      key,
      { ...state!.value, phase: "uncertain", scope: "another-scope" },
      state!.revision,
    );
  });
  await assert.rejects(restart(), /GitHub registration restart unavailable/);
});

test("registration restart permits an abandoned conversion but preserves an app for the selected account", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const setSetup = (change: Record<string, unknown>) =>
    f.store.transaction(async (tx) => {
      const local = await tx.get<{ sharedSetup: string }>({
        tenant: "tenant",
        kind: "handoff",
        id: `github:${f.context.runId}`,
      });
      const key = {
        tenant: "tenant",
        kind: "handoff" as const,
        id: local!.value.sharedSetup,
      };
      const state = await tx.get<Record<string, unknown>>(key);
      await tx.put(key, { ...state!.value, ...change }, state!.revision);
    });
  await setSetup({ phase: "converting" });
  assert.equal(await f.github.registrationRestartAvailable(f.context), true);
  await f.store.transaction((tx) =>
    f.github.restartRegistration(f.context, tx),
  );
  await setSetup({ phase: "uncertain", app: f.app });
  assert.equal(await f.github.registrationRestartAvailable(f.context), false);
  await assert.rejects(
    f.store.transaction((tx) => f.github.restartRegistration(f.context, tx)),
    /GitHub registration restart unavailable/,
  );
});

test("installation callback and protected artifact commit atomically across storage failure", async (t) => {
  const f = await fixture(t, true);
  let fail = true;
  const child = new AsyncGitHubChildren(
    {
      close: async () => {},
      transaction: (work) =>
        f.store.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              if (
                fail &&
                key.kind === "artifact" &&
                (value as { kind?: string }).kind === "installation"
              )
                throw new Error("injected artifact write failure");
              return tx.put(key, value, revision);
            },
          }),
        ),
    },
    f.options,
  );
  const app = await child.prepare(f.context);
  await child.install(f.context, app.outputs.app);
  const handoff = await child.human(f.context);
  const url = new URL(
    `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(f.context.runId)}/callback?state=${new URL(handoff.url).searchParams.get("state")}&installation_id=7`,
  );
  await assert.rejects(child.callback(f.context, url), /injected/);
  assert.equal(
    (await child.human(f.context)).url,
    handoff.url,
    "rollback keeps the same recoverable attempt",
  );
  fail = false;
  await child.callback(f.context, url);
  const installed = await child.install(f.context, app.outputs.app);
  assert.equal(installed.state, "complete");
  assert.equal(
    (await child.verifyAccess(f.context, installed.outputs.installation)).state,
    "complete",
  );
  assert.equal(f.counters.token, 1);
});

test("AC-32: cancelling all parents before handoff allows fresh setup without reviving previous state", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  await f.github.cancel(f.context);
  const fresh = { ...f.context, runId: "run:fresh" };
  assert.equal((await f.github.prepare(fresh)).state, "awaiting-human");
  await assert.rejects(f.github.human(f.context), /unavailable/);
  await f.github.human(fresh);
  await f.github.cancel(fresh);
  await assert.rejects(
    f.github.prepare({ ...fresh, runId: "run:unsafe-restart" }),
    /reconciliation/,
  );
  assert.equal(f.counters.conversion, 0);
});

test("AC-26 AC-32: shared setup subscriber limits and revoked callback candidates fail without provider effects", async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 32; i++)
    await f.github.prepare({ ...f.context, runId: `bounded:${i}` });
  await assert.rejects(
    f.github.prepare({ ...f.context, runId: "bounded:overflow" }),
    /subscriber limit/,
  );
  const first = { ...f.context, runId: "bounded:0" };
  const human = await f.github.human(first);
  const callback = new URL(
    `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(first.runId)}/callback?state=${new URL(human.url).searchParams.get("state")}&code=bounded`,
  );
  f.behavior.revoked = true;
  await assert.rejects(
    f.github.activeSetupSubscriber(first, callback),
    /unavailable/,
  );
  assert.equal(f.counters.conversion, 0);
});

test("AC-18 AC-36: altered persisted setup scope and expired handoff cannot be reused", async (t) => {
  const f = await fixture(t, true);
  const context = f.context;
  await f.store.transaction((tx) =>
    tx.put(
      {
        tenant: context.actor.tenantId,
        kind: "handoff",
        id: `github:${context.runId}`,
      },
      { scope: "wrong", phase: "registration", nonce: "nonce", expires: 0 },
      null,
    ),
  );
  await assert.rejects(f.github.prepare(context), /context changed/);
  await assert.rejects(f.github.human(context), /handoff unavailable/);
  await assert.rejects(f.github.cancel(context), /handoff unavailable/);
  await f.store.transaction((tx) =>
    tx.delete(
      {
        tenant: context.actor.tenantId,
        kind: "handoff",
        id: `github:${context.runId}`,
      },
      1,
    ),
  );
  const prepared = await f.github.prepare(context);
  await f.github.install(context, prepared.outputs.app);
  await f.store.transaction(async (tx) => {
    const key = {
      tenant: context.actor.tenantId,
      kind: "handoff" as const,
      id: `github:${context.runId}`,
    };
    const saved = await tx.get<Record<string, unknown>>(key);
    await tx.put(key, { ...saved!.value, expires: 0 }, saved!.revision);
  });
  await assert.rejects(f.github.human(context), /expired/);
  assert.equal(f.counters.conversion, 0);
});

test("PRV-07: three registered GitHub children execute real signed HTTP and reuse fresh-principal artifacts", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.github.prepare(f.context)).state, "awaiting-human");
  const human = await f.github.human(f.context);
  assert.equal(human.method, "POST");
  assert.equal(human.manifest?.url, f.context.origin);
  await f.callback("code=one-use");
  const app = await f.github.prepare(f.context);
  assert.equal(app.state, "complete");
  assert.equal(
    (await f.github.install(f.context, app.outputs.app)).state,
    "awaiting-human",
  );
  await f.callback("installation_id=7");
  const installation = await f.github.install(f.context, app.outputs.app);
  const access = await f.github.verifyAccess(
    f.context,
    installation.outputs.installation,
  );
  assert.equal(access.state, "complete");
  assert.deepEqual(f.counters, { conversion: 1, token: 1, verification: 1 });
  assert.equal(
    await f.registry.require("github.verify-access", "1.0.0").verify!(
      f.context,
      access,
    ),
    true,
  );
  const second = { ...f.context, runId: "another-run" };
  const reused = await f.github.prepare(second);
  assert.equal(reused.state, "complete");
  await f.github.verifyAccess(second, installation.outputs.installation);
  assert.equal(f.counters.token, 1);
  await assert.rejects(
    f.github.verifyAccess(
      { ...second, actor: { ...second.actor, subjectId: "other-subject" } },
      installation.outputs.installation,
    ),
    /unavailable/,
  );
  assert.equal(JSON.stringify(access).includes("token"), false);
});

test("PRV-02/05: lost one-use conversion enters uncertainty and cannot replay registration", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const human = await f.github.human(f.context);
  const callback = new URL(
    `${f.context.origin}/api/v1/teaching/github/${encodeURIComponent(f.context.runId)}/callback?state=${new URL(human.url).searchParams.get("state")}&code=lost`,
  );
  f.behavior.lostConversion = true;
  await assert.rejects(
    f.github.callback(f.context, callback),
    /reconciliation/,
  );
  await assert.rejects(f.github.callback(f.context, callback), /unavailable/);
  assert.equal((await f.github.prepare(f.context)).state, "uncertain");
  assert.equal(f.counters.conversion, 1);
  f.behavior.lostConversion = false;
  await f.github.recover(f.context, { appId: f.app.id, pem: f.app.pem });
  assert.equal((await f.github.prepare(f.context)).state, "complete");
  assert.equal(f.counters.conversion, 1);
  await assert.rejects(
    f.github.recover(f.context, { appId: f.app.id, pem: f.app.pem }),
    /unavailable/,
  );
});

test("PRV-03: wrong account, suspension, excessive permissions and stale context block installation", async (t) => {
  const f = await fixture(t, true);
  const app = await f.github.prepare(f.context);
  await f.github.install(f.context, app.outputs.app);
  for (const flag of [
    "wrongAccount",
    "suspended",
    "extraPermission",
  ] as const) {
    f.behavior[flag] = true;
    await assert.rejects(f.callback("installation_id=7"), /rejected/);
    f.behavior[flag] = false;
  }
  await assert.rejects(
    f.github.prepare({ ...f.context, configurationVersion: "changed" }),
    /unavailable/,
  );
  await assert.rejects(
    f.github.prepare({ ...f.context, target: "mallory" }),
    /unavailable/,
  );
  await assert.rejects(
    f.github.verifyAccess(f.context, "foreign"),
    /unavailable/,
  );
  f.behavior.revoked = true;
  await assert.rejects(f.callback("installation_id=7"), /denied/);
  assert.equal(f.counters.token, 0);
  assert.equal(f.counters.conversion, 0);
});

test("PRV cancellation fences pending human return and cannot revive a run", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const human = await f.github.human(f.context);
  await f.github.cancel(f.context);
  await assert.rejects(
    f.github.callback(
      f.context,
      new URL(
        `${f.context.origin}/api/v1/teaching/github/${encodeURIComponent(f.context.runId)}/callback?state=${new URL(human.url).searchParams.get("state")}&code=late`,
      ),
    ),
    /unavailable/,
  );
  await assert.rejects(f.github.prepare(f.context), /cancelled/);
  await assert.rejects(f.github.human(f.context), /unavailable/);
  assert.equal(f.counters.conversion, 0);
});

test("PRV registered handlers and verifier reject missing evidence and mismatched context", async (t) => {
  const f = await fixture(t);
  const prepare = f.registry.require("github.prepare-app", "1.0.0");
  const install = f.registry.require("github.authorize-installation", "1.0.0");
  const verify = f.registry.require("github.verify-access", "1.0.0");
  assert.equal(
    await prepare.verify!(f.context, { state: "awaiting-human", outputs: {} }),
    false,
  );
  assert.equal(
    await prepare.verify!(f.context, { state: "complete", outputs: {} }),
    false,
  );
  await assert.rejects(install.handler(f.context, {}), /prerequisite/);
  await assert.rejects(verify.handler(f.context, {}), /prerequisite/);
  assert.equal((await prepare.handler(f.context, {})).state, "awaiting-human");
  assert.equal((await prepare.handler(f.context, {})).state, "awaiting-human");
  for (const changed of [
    { origin: "https://different.example" },
    { environment: "production" },
    { configurationVersion: "v2" },
    { target: "invalid/account" },
  ])
    await assert.rejects(
      f.github.prepare({ ...f.context, ...changed }),
      /unavailable/,
    );
  await assert.rejects(
    f.github.human({
      ...f.context,
      actor: { ...f.context.actor, subjectId: "foreign" },
    }),
    /unavailable/,
  );
  await f.callback("code=valid");
  const app = await prepare.handler(f.context, {});
  assert.equal(await prepare.verify!(f.context, app), true);
  await assert.rejects(f.github.human(f.context), /unavailable/);
  await install.handler(f.context, { app: app.outputs.app });
  const first = await f.github.human(f.context);
  await install.handler(f.context, { app: app.outputs.app });
  assert.deepEqual(await f.github.human(f.context), first);
  await f.callback("installation_id=7");
  const installed = await install.handler(f.context, { app: app.outputs.app });
  assert.equal(await install.verify!(f.context, installed), true);
  const result = await verify.handler(f.context, {
    installation: installed.outputs.installation,
  });
  assert.equal(result.state, "complete");
  f.behavior.suspended = true;
  await assert.rejects(verify.verify!(f.context, result), /rejected/);
});

test("PRV host configuration rejects unsafe origins and supports authorized explicit target choice", async () => {
  const store = new SQLiteCeremonyStore(":memory:", {
    current: "test",
    keys: { test: randomBytes(32) },
  });
  const options = {
    origin: "http://127.0.0.1:4173",
    environment: "local",
    configurationVersion: "v1",
    authorize: async () => {},
  };
  try {
    for (const origin of [
      "http://example.com",
      "https://example.com/path",
      "https://user:password@example.com",
      "http://localhost:4173",
    ])
      assert.throws(
        () => new AsyncGitHubChildren(store, { ...options, origin }),
        /Invalid/,
      );
    assert.throws(
      () =>
        new AsyncGitHubChildren(store, {
          ...options,
          expectedAccount: "bad/account",
        }),
      /Invalid/,
    );
    const github = new AsyncGitHubChildren(store, options);
    const context: OperationContext = {
      actor: {
        tenantId: "tenant",
        subjectId: "subject",
        sessionId: "session",
        actorKind: "human",
        capabilities: ["executor"],
      },
      runId: "fresh",
      nodeId: "node",
      commandId: "command",
      effectId: "effect",
      target: "chosen-account",
      origin: options.origin,
      environment: "local",
      configurationVersion: "v1",
      signal: new AbortController().signal,
    };
    assert.equal((await github.prepare(context)).state, "awaiting-human");
    await github.cancel({ ...context, runId: "never-started" });
    await assert.rejects(
      github.prepare({ ...context, runId: "never-started" }),
      /cancelled/,
    );
  } finally {
    await store.close();
  }
});

test("AC-33: cancellation while a one-shot conversion is in flight fences its late result", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const paused = f.pauseConversion();
  const completion = assert.rejects(
    f.callback("code=in-flight"),
    /reconciliation/,
  );
  await paused.waiting;
  await f.github.cancel(f.context);
  paused.release();
  await completion;
  await assert.rejects(f.github.prepare(f.context), /cancelled/);
  assert.equal(f.counters.conversion, 1);
  assert.equal(f.counters.token, 0);
});

// One GitHub call that gets no answer while the engine runs a step records
// the step `uncertain`. Each of the three steps only reads from GitHub or
// re-finds what it stored, so a new command id runs it again once GitHub
// answers, and the run goes on to completion without a second registration.
for (const [nodeId, silentPath] of [
  ["app", "/app"],
  ["installation", "/app"],
  ["access", "/app/installations/7"],
  ["access", "/installation/repositories"],
] as const)
  test(`one unanswered GitHub call (${silentPath}) in step ${nodeId} leaves the step re-runnable`, async (t) => {
    const f = await fixture(t);
    const commands = new ProtectedCommandService(
      f.store,
      f.registry,
      async (actor, run) => actor.subjectId === run.subjectId,
    );
    const actor = f.context.actor;
    const run = await commands.createRun(
      actor,
      {
        provider: "github",
        profile: "github-app",
        target: f.context.target,
        origin: f.context.origin,
        environment: f.context.environment,
        configurationVersion: f.context.configurationVersion,
      },
      [
        {
          id: "app",
          operationId: "github.prepare-app",
          operationVersion: "1.0.0",
          dependsOn: [],
          bindings: {},
        },
        {
          id: "installation",
          operationId: "github.authorize-installation",
          operationVersion: "1.0.0",
          dependsOn: ["app"],
          bindings: { app: { from: "output", node: "app", name: "app" } },
        },
        {
          id: "access",
          operationId: "github.verify-access",
          operationVersion: "1.0.0",
          dependsOn: ["installation"],
          bindings: {
            installation: {
              from: "output",
              node: "installation",
              name: "installation",
            },
          },
        },
      ],
      {},
    );
    const selected = { ...f.context, runId: run.id };
    let attempt = 0;
    const advance = async (node: string) =>
      commands.advance(
        actor,
        run.id,
        node,
        (await commands.snapshot(actor, run.id)).revision,
        `step:${node}:${attempt++}`,
      );
    const state = async (node: string) =>
      (await commands.snapshot(actor, run.id)).nodes.find((n) => n.id === node)!
        .state;
    const reach = async (node: string) => {
      if (node === nodeId) f.behavior.silent.add(silentPath);
      await advance(node).catch(() => undefined);
      if (node === nodeId) {
        assert.equal(await state(node), "uncertain");
        f.behavior.silent.clear();
        const again = await advance(node);
        assert.equal(again.state, "complete");
      }
      assert.equal(await state(node), "complete");
    };

    assert.equal((await advance("app")).state, "awaiting-human");
    await f.callback("code=one-use", selected);
    await reach("app");
    assert.equal((await advance("installation")).state, "awaiting-human");
    await f.callback("installation_id=7", selected);
    await reach("installation");
    await reach("access");
    assert.equal((await commands.snapshot(actor, run.id)).status, "complete");
    assert.equal(f.counters.conversion, 1);
  });

test("the three GitHub steps run again after an uncertain call", async (t) => {
  const f = await fixture(t);
  for (const id of [
    "github.prepare-app",
    "github.authorize-installation",
    "github.verify-access",
  ])
    assert.equal(
      replayRerunsUncertain(f.registry.require(id, "1.0.0")),
      true,
      id,
    );
});

// The same GitHub return delivered twice while the first is converting: the
// second is refused because the one-time code is already consumed. A refused
// return proves nothing about the hand-off, so it must leave the run as it
// was; the first return alone stores the app and moves the run on.
test("the same return twice: the refused duplicate does not advance the run", async (t) => {
  const f = await fixture(t);
  const actor = f.context.actor;
  const runtime = createGitHubRuntime({
    store: f.store,
    identity: { authenticate: async () => actor },
    origin: f.options.origin,
    environment: f.options.environment,
    configurationVersion: f.options.configurationVersion,
    expectedAccount: "alice",
    allowTarget: async (_, target) => target === "alice",
    authorize: async () => true,
    github: { fetch: f.options.fetch },
  });
  await runtime.selectTarget!(actor, "alice");
  const run = await runtime.connect(actor, "github");
  const app = run.nodes.find(
    (node) => node.operationId === "github.prepare-app",
  )!;
  assert.equal(
    (
      await runtime.commands.advance(
        actor,
        run.id,
        app.id,
        run.revision,
        "prepare-twice",
      )
    ).state,
    "awaiting-human",
  );
  const route = (path: string) =>
    new Request(
      `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(run.id)}/${path}`,
    );
  const page = await (
    await runtime.human!(actor, run.id, route("human"))
  ).text();
  const action = /action="([^"]+)"/.exec(page)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(action);
  const state = new URL(action).searchParams.get("state");
  assert.ok(state);
  const callback = `callback?state=${encodeURIComponent(state)}&code=twice`;

  const paused = f.pauseConversion();
  const first = runtime.human!(actor, run.id, route(callback));
  try {
    await paused.waiting;
    const before = await runtime.commands.snapshot(actor, run.id);
    const duplicate = await runtime.human!(actor, run.id, route(callback));
    assert.equal(duplicate.status, 409);
    const after = await runtime.commands.snapshot(actor, run.id);
    assert.equal(
      after.nodes.find((node) => node.id === app.id)!.state,
      before.nodes.find((node) => node.id === app.id)!.state,
      "the refused return changed the app step",
    );
    assert.equal(
      after.revision,
      before.revision,
      "the refused return advanced the run",
    );
  } finally {
    paused.release();
  }
  assert.equal((await first).status, 303);
  const settled = await runtime.commands.snapshot(actor, run.id);
  assert.equal(
    settled.nodes.find((node) => node.id === app.id)!.state,
    "complete",
  );
  assert.equal(f.counters.conversion, 1);
});

test("the same return twice at once: the losing return does not advance the run", async (t) => {
  const f = await fixture(t);
  const actor = f.context.actor;
  const runtime = createGitHubRuntime({
    store: f.store,
    identity: { authenticate: async () => actor },
    origin: f.options.origin,
    environment: f.options.environment,
    configurationVersion: f.options.configurationVersion,
    expectedAccount: "alice",
    allowTarget: async (_, target) => target === "alice",
    authorize: async () => true,
    github: { fetch: f.options.fetch },
  });
  await runtime.selectTarget!(actor, "alice");
  const run = await runtime.connect(actor, "github");
  const app = run.nodes.find(
    (node) => node.operationId === "github.prepare-app",
  )!;
  assert.equal(
    (
      await runtime.commands.advance(
        actor,
        run.id,
        app.id,
        run.revision,
        "prepare-race",
      )
    ).state,
    "awaiting-human",
  );
  const route = (path: string) =>
    new Request(
      `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(run.id)}/${path}`,
    );
  const page = await (
    await runtime.human!(actor, run.id, route("human"))
  ).text();
  const action = /action="([^"]+)"/.exec(page)?.[1]?.replaceAll("&amp;", "&");
  assert.ok(action);
  const state = new URL(action).searchParams.get("state");
  assert.ok(state);
  const callback = `callback?state=${encodeURIComponent(state)}&code=race`;

  const paused = f.pauseConversion();
  const before = await runtime.commands.snapshot(actor, run.id);
  const deliveries = [
    runtime.human!(actor, run.id, route(callback)),
    runtime.human!(actor, run.id, route(callback)),
  ];
  try {
    await paused.waiting;
    const refused = await Promise.race(deliveries);
    assert.equal(refused.status, 409);
    const after = await runtime.commands.snapshot(actor, run.id);
    assert.equal(
      after.nodes.find((node) => node.id === app.id)!.state,
      "awaiting-human",
      "the losing return changed the app step",
    );
    assert.equal(
      after.revision,
      before.revision,
      "the losing return advanced the run",
    );
  } finally {
    paused.release();
  }
  assert.deepEqual(
    (await Promise.all(deliveries)).map((response) => response.status).sort(),
    [303, 409],
  );
  const settled = await runtime.commands.snapshot(actor, run.id);
  assert.equal(
    settled.nodes.find((node) => node.id === app.id)!.state,
    "complete",
  );
  assert.equal(f.counters.conversion, 1);
});

// The hour of a registration hand-off ends while its page is being served:
// human() has passed its own expiry check and waits for GitHub, prepare()
// reads the expired record, then human() marks the page issued before
// prepare() writes. prepare() must still move the hand-off on from what is
// stored now (the page was issued, so phase "uncertain", nonce consumed),
// not leave it an expired "registration" that only a later run may fix.
test("a hand-off that expires while its page is served is moved on by the step that finds it", async (t) => {
  const f = await fixture(t);
  await f.github.prepare(f.context);
  const setupKey = await f.store.transaction(async (tx) => {
    const local = await tx.get<{ sharedSetup: string }>({
      tenant: "tenant",
      kind: "handoff",
      id: `github:${f.context.runId}`,
    });
    return {
      tenant: "tenant",
      kind: "handoff" as const,
      id: local!.value.sharedSetup,
    };
  });

  // Hold human()'s call to GitHub, after its expiry check.
  let accountAsked!: () => void;
  let answerAccount!: () => void;
  const asked = new Promise<void>((resolve) => (accountAsked = resolve));
  const answer = new Promise<void>((resolve) => (answerAccount = resolve));
  const fetchGitHub = f.options.fetch;
  f.options.fetch = (async (input, init) => {
    if (new URL(String(input)).pathname === "/users/alice") {
      accountAsked();
      await answer;
    }
    return fetchGitHub(input, init);
  }) as typeof fetch;
  const page = f.github.human(f.context);
  await asked;

  // The hour ends.
  await f.store.transaction(async (tx) => {
    const state = await tx.get<Record<string, unknown>>(setupKey);
    await tx.put(setupKey, { ...state!.value, expires: 0 }, state!.revision);
  });

  // prepare() reads the expired record; before its next transaction the
  // page's own transaction (handoffIssued) commits.
  let readExpired = false;
  let pageServed: Promise<unknown> | undefined;
  const transaction = f.store.transaction.bind(f.store);
  f.store.transaction = (async (work) => {
    if (readExpired && !pageServed) {
      answerAccount();
      pageServed = page;
      await page;
    }
    return transaction((tx) =>
      work(
        Object.assign(Object.create(tx) as typeof tx, {
          get: async <T>(key: typeof setupKey) => {
            const record = await tx.get<T>(key);
            const value = record?.value as
              { expires?: number; handoffIssued?: boolean } | undefined;
            if (
              key.id === setupKey.id &&
              value?.expires === 0 &&
              !value.handoffIssued
            )
              readExpired = true;
            return record;
          },
        }),
      ),
    );
  }) as typeof f.store.transaction;

  let result;
  try {
    result = await f.github.prepare(f.context);
  } finally {
    f.store.transaction = transaction;
    answerAccount();
  }
  assert.ok(pageServed, "the page was not served between read and write");
  await page;
  assert.equal(result.state, "uncertain");
  const setup = await f.store.transaction((tx) =>
    tx.get<Record<string, unknown>>(setupKey),
  );
  assert.equal(setup!.value.handoffIssued, true);
  assert.equal(setup!.value.phase, "uncertain");
  assert.equal(setup!.value.nonce, "consumed");
  assert.equal(await f.github.registrationRestartAvailable(f.context), true);
  assert.equal(f.counters.conversion, 0);
});

// A "Connect GitHub" run driven through the runtime's routes, as the person's
// browser drives it: the hand-off page, the return from GitHub, the recovery
// page and its "Start a new registration" form.
async function connection(f: Awaited<ReturnType<typeof fixture>>) {
  const actor = f.context.actor;
  const runtime = createGitHubRuntime({
    store: f.store,
    identity: { authenticate: async () => actor },
    origin: f.options.origin,
    environment: f.options.environment,
    configurationVersion: f.options.configurationVersion,
    expectedAccount: "alice",
    allowTarget: async (_, target) => target === "alice",
    authorize: async () => true,
    github: { fetch: f.options.fetch },
  });
  await runtime.selectTarget!(actor, "alice");
  const run = await runtime.connect(actor, "github");
  const appNode = run.nodes.find(
    (node) => node.operationId === "github.prepare-app",
  )!;
  assert.equal(
    (
      await runtime.commands.advance(
        actor,
        run.id,
        appNode.id,
        run.revision,
        "prepare",
      )
    ).state,
    "awaiting-human",
  );
  const open = (path: string, init?: RequestInit) =>
    runtime.human!(
      actor,
      run.id,
      new Request(
        `${f.options.origin}/api/v1/teaching/github/${encodeURIComponent(run.id)}/${path}`,
        init,
      ),
    );
  return {
    runtime,
    actor,
    run,
    /** The hand-off page and the one-time state its form carries. */
    async handoff() {
      const page = await (await open("human")).text();
      const action = /action="([^"]+)"/
        .exec(page)?.[1]
        ?.replaceAll("&amp;", "&");
      assert.ok(action, "no hand-off form");
      const state = new URL(action).searchParams.get("state");
      assert.ok(state);
      return { page, action, state };
    },
    /** GitHub sends the person back with a manifest code. */
    giveBack(state: string, code: string): Promise<unknown> {
      return open(
        `callback?state=${encodeURIComponent(state)}&code=${code}`,
      ).catch((error: unknown) => error);
    },
    async appState() {
      return (await runtime.commands.snapshot(actor, run.id)).nodes.find(
        (node) => node.id === appNode.id,
      )!.state;
    },
    async setup() {
      return f.store.transaction(async (tx) => {
        const local = await tx.get<{ sharedSetup: string }>({
          tenant: actor.tenantId,
          kind: "handoff",
          id: `github:${run.id}`,
        });
        return (await tx.get<Record<string, unknown>>({
          tenant: actor.tenantId,
          kind: "handoff",
          id: local!.value.sharedSetup,
        }))!.value;
      });
    },
    /** The recovery page and its "Start a new registration" form. */
    async restart() {
      const page = await (await open("recovery")).text();
      const offered = page.includes("Start a new registration");
      const ticket = /ticket:"([0-9a-f-]{36})"/.exec(page)?.[1];
      assert.ok(ticket, "no recovery ticket");
      const answer: unknown = await open("recovery", {
        method: "POST",
        headers: {
          origin: f.options.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ticket, restart: true }),
      }).catch((error: unknown) => error);
      return { offered, answer };
    },
  };
}

/** The text a person reads on a page: no markup, no hidden fields, no script. */
function visibleText(page: string) {
  return page
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<input[^>]*>/g, " ")
    .replace(/<[^>]+>/g, " ");
}

// For a personal account the manifest form posts to
// https://github.com/settings/apps/new, which creates the app under whichever
// account the browser is signed in to. The hand-off names the account the
// app must be created under, for a user as for an organization. An app that
// was created under another account fails the owner check every time, so it
// cannot finish the run; "Start a new registration" replaces it and keeps a
// record of the app left behind on GitHub.
test("an app created under another GitHub account is replaced by a new registration", async (t) => {
  const f = await fixture(t);
  const c = await connection(f);
  const first = await c.handoff();
  assert.equal(new URL(first.action).pathname, "/settings/apps/new");
  assert.match(
    visibleText(first.page),
    /\balice\b/,
    "the hand-off does not name the account to create the app under",
  );

  f.behavior.appOwner = "mallory";
  await c.giveBack(first.state, "other-account");
  assert.equal(await c.appState(), "uncertain");
  assert.equal(f.counters.conversion, 1);

  const { offered, answer } = await c.restart();
  assert.ok(offered, "Start a new registration is not offered");
  assert.ok(
    answer instanceof Response && answer.ok,
    `Start a new registration was refused: ${String(answer)}`,
  );
  assert.equal(await c.appState(), "awaiting-human");
  const restarted = await c.setup();
  assert.equal(restarted.phase, "registration");
  assert.equal(restarted.app, undefined, "the other account's app is kept");
  assert.match(
    JSON.stringify(restarted),
    new RegExp(f.app.slug),
    "the app left behind on GitHub is not recorded",
  );

  f.behavior.appOwner = "alice";
  const second = await c.handoff();
  assert.notEqual(second.state, first.state);
  const back = await c.giveBack(second.state, "right-account");
  assert.ok(back instanceof Response && back.status === 303);
  assert.equal(await c.appState(), "complete");
  assert.equal(f.counters.conversion, 2);
});

// A return that fails once admitted writes phase "uncertain", and the
// recovery page offers "Start a new registration". The return held a
// 60-second claim on the setup record; it must not still hold it when it
// ends, or the restart the page offers is refused until the claim lapses.
test("Start a new registration goes through as soon as a return fails", async (t) => {
  const f = await fixture(t);
  const c = await connection(f);
  const first = await c.handoff();
  f.behavior.lostConversion = true;
  const back = await c.giveBack(first.state, "lost");
  assert.ok(back instanceof Response && back.status === 409);
  f.behavior.lostConversion = false;
  assert.equal(await c.appState(), "uncertain");
  assert.equal((await c.setup()).phase, "uncertain");

  const { offered, answer } = await c.restart();
  assert.ok(offered, "Start a new registration is not offered");
  assert.ok(
    answer instanceof Response && answer.ok,
    `Start a new registration was refused: ${String(answer)}`,
  );
  assert.equal(await c.appState(), "awaiting-human");
  assert.equal((await c.setup()).phase, "registration");
  const second = await c.handoff();
  assert.notEqual(second.state, first.state);
  assert.equal(f.counters.conversion, 1);
});

// Cancel is two transactions: the run's (commands.ts cancel), then the
// hand-off's (github.ts cancel()). A return that was converting when the
// run's cancel committed stores nothing afterwards, before or after the
// second.
test("nothing is stored once the run's cancel has committed", async (t) => {
  const f = await fixture(t);
  const c = await connection(f);
  const { state } = await c.handoff();
  const paused = f.pauseConversion();
  const back = c.giveBack(state, "in-flight");
  try {
    await paused.waiting;
    const run = await c.runtime.commands.snapshot(c.actor, c.run.id);
    await c.runtime.commands.cancel(c.actor, c.run.id, run.revision);
  } finally {
    paused.release();
  }
  await back;
  assert.equal(f.counters.conversion, 1);
  assert.equal(
    (await c.setup()).app,
    undefined,
    "the app was stored after the run's cancel",
  );
  await c.runtime.cancel!(c.actor, c.run.id);
  const after = await c.setup();
  assert.equal(after.phase, "cancelled");
  assert.equal(after.app, undefined, "the app was stored after cancel");
});
