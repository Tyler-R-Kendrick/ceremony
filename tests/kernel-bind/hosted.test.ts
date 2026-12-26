/**
 * The flag of a deployment, `CEREMONY_KERNEL_GITHUB`, on the production factory
 * with PostgreSQL and a signed-in person, and its timer, which wakes a run by
 * the mounted dispatcher and nothing else.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostedHttp } from "../../src/server/hosted/http.js";
import { createHostedRuntime } from "../../src/server/hosted/runtime.js";
import { hostedWorker } from "../../src/server/hosted/worker.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { teachingIdentityFixture } from "../fixtures/teaching-identity.js";
import { ACCOUNT, asked, GitHub, RUNS, type State } from "./host.js";

const origin = "http://127.0.0.1:4199";
const SECRET = "synthetic-dispatcher-secret-0123456789";

const configured = {
  NODE_ENV: "test",
  CEREMONY_TEST_PROFILE: "true",
  CEREMONY_PUBLIC_ORIGIN: origin,
  // Nobody listens there.
  CEREMONY_DATABASE_URL: "postgresql://nobody:none@127.0.0.1:1/none",
  CEREMONY_VAULT_KEY: randomBytes(32).toString("hex"),
  CEREMONY_VAULT_KEY_ID: "test",
  CEREMONY_OIDC_ISSUER: "http://127.0.0.1:1",
  CEREMONY_OIDC_CLIENT_ID: "client",
  CEREMONY_TENANT_ID: "tenant",
  CEREMONY_GITHUB_ACCOUNT: ACCOUNT,
  CEREMONY_CONFIGURATION_VERSION: "v1",
} as const;

test("a flag that says neither on nor off stops the deployment", async () => {
  for (const flag of ["yes", "true", "2", " 1"]) {
    await assert.rejects(
      createHostedRuntime({ ...configured, CEREMONY_KERNEL_GITHUB: flag }),
      /Missing or invalid hosted configuration/,
      flag,
    );
  }
});

test("the flag of a deployment opens the routes, and its timer wakes the runs", async (t) => {
  const database = await postgresFixture();
  const provider = await teachingIdentityFixture();
  const github = new GitHub();
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const { hostname } = new URL(
      input instanceof Request ? input.url : String(input),
    );
    return (hostname === "api.github.com" ? github.fetch : real)(input, init);
  };
  t.after(async () => {
    globalThis.fetch = real;
    await provider.close();
    await database.close();
  });
  const { user, password, host, port, database: name } = database.config;
  const env = {
    ...configured,
    CEREMONY_DATABASE_URL: `postgresql://${user}:${password}@${host}:${port}/${name}`,
    CEREMONY_OIDC_ISSUER: provider.issuer,
  };

  /** A deployment and the browser of somebody who has signed in to it. */
  const deployed = async (flag: Readonly<Record<string, string>>) => {
    const runtime = await createHostedRuntime({ ...env, ...flag });
    t.after(() => runtime.store.close());
    const ask = (address: string, init?: RequestInit) =>
      hostedHttp(
        new Request(new URL(address, origin), init),
        runtime,
        async () => {},
        hostedWorker(runtime, SECRET),
      );
    const cookieOf = (response: Response) =>
      response.headers.getSetCookie()[0]!.split(";")[0]!;
    const json = { origin, "content-type": "application/json" };
    const login = await ask("/api/auth/login", {
      method: "POST",
      headers: json,
      body: "{}",
    });
    const cookie = cookieOf(login);
    const { authorizationUrl } = (await login.json()) as {
      authorizationUrl: string;
    };
    const approved = await real(authorizationUrl, { redirect: "manual" });
    const signedIn = await ask(approved.headers.get("location")!, {
      headers: { cookie },
    });
    const session = { cookie: cookieOf(signedIn) };
    return {
      get: (address: string) => ask(address, { headers: session }),
      begin: () =>
        ask(RUNS, {
          method: "POST",
          headers: { ...json, ...session },
          body: "{}",
        }),
      dispatch: () =>
        ask("/api/internal/continuations", {
          headers: { authorization: `Bearer ${SECRET}` },
        }),
    };
  };

  for (const flag of [{}, { CEREMONY_KERNEL_GITHUB: "0" }]) {
    const off = await deployed(flag);
    assert.equal((await off.begin()).status, 404);
  }

  const on = await deployed({ CEREMONY_KERNEL_GITHUB: "1" });
  const response = await on.begin();
  assert.equal(response.status, 200);
  const begun = (await response.json()) as State;
  asked(begun, "registerApp");
  const run = `${RUNS}/${begun.runId}`;
  const back = github.create(await (await on.get(`${run}/human`)).text());
  github.instead.push({
    path: /\/conversions$/,
    say: () =>
      Response.json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 429, headers: { "retry-after": "1" } },
      ),
  });
  assert.equal((await on.get(back)).status, 303);
  assert.equal(github.conversions, 0);

  // Nobody has the page open. The operator's timer is all there is.
  for (let pass = 0; pass < 20 && github.conversions === 0; pass += 1) {
    await delay(250);
    assert.equal((await on.dispatch()).status, 200);
  }
  assert.equal(github.conversions, 1);
  asked((await (await on.get(run)).json()) as State, "installApp");
});
