/**
 * The flag of a deployment, `CEREMONY_KERNEL_GITHUB`, on the production factory
 * with PostgreSQL and a signed-in person, and its timer, which wakes a run by
 * the mounted dispatcher and nothing else. The flag is on unless it is "0",
 * which brings the path from before the kernel back.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostedHttp } from "../../src/server/hosted/http.js";
import { createHostedRuntime } from "../../src/server/hosted/runtime.js";
import { hostedWorker } from "../../src/server/hosted/worker.js";
import { postgresFixture } from "../fixtures/postgres.js";
import { teachingIdentityFixture } from "../fixtures/teaching-identity.js";
import { ACCOUNT, asked, GitHub, RUNS, type State } from "./host.js";

const origin = "http://127.0.0.1:4199";
const TEACHING = "/api/v1/teaching";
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

/** Deployments on one database, and a GitHub they all reach. */
async function deployments(t: TestContext) {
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

  /**
   * A deployment and the browser of somebody who has signed in to it, or who
   * had signed in to the one before.
   */
  const deployed = async (
    flag: Readonly<Record<string, string>>,
    before?: { readonly session: { readonly cookie: string } },
  ) => {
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
    const signIn = async () => {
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
      return { cookie: cookieOf(signedIn) };
    };
    const session = before?.session ?? (await signIn());
    return {
      session,
      get: (address: string) => ask(address, { headers: session }),
      post: (address: string, body: unknown) =>
        ask(address, {
          method: "POST",
          headers: { ...json, ...session },
          body: JSON.stringify(body),
        }),
      dispatch: () =>
        ask("/api/internal/continuations", {
          headers: { authorization: `Bearer ${SECRET}` },
        }),
    };
  };

  return { github, deployed };
}

test("the connection of a deployment is on the kernel, unless its flag is off", async (t) => {
  const { deployed } = await deployments(t);
  const offered = async (at: Awaited<ReturnType<typeof deployed>>) => {
    const config = await (await at.get("/api/config")).json();
    return (config as { kernelConnectors: string[] }).kernelConnectors;
  };
  // An empty value is what .env.example has.
  for (const flag of [undefined, "", "1"]) {
    const on = await deployed(
      flag === undefined ? {} : { CEREMONY_KERNEL_GITHUB: flag },
    );
    const said = `CEREMONY_KERNEL_GITHUB=${flag}`;
    const response = await on.post(RUNS, {});
    assert.equal(response.status, 200, said);
    asked((await response.json()) as State, "registerApp");
    assert.deepEqual(await offered(on), ["github"], said);
    const old = await on.post(`${TEACHING}/runs`, { connectorId: "github" });
    assert.ok(old.status >= 400 && old.status < 500, `${said}: ${old.status}`);
  }
  const off = await deployed({ CEREMONY_KERNEL_GITHUB: "0" });
  assert.equal((await off.post(RUNS, {})).status, 404);
  assert.deepEqual(await offered(off), []);
  const old = await off.post(`${TEACHING}/runs`, { connectorId: "github" });
  assert.equal(old.status, 200);
});

test("a deployment whose host task waits for the connection keeps the path that resumes it", async (t) => {
  const { deployed } = await deployments(t);
  const task = {
    CEREMONY_CONTINUATION_URL: "https://task.example/continue",
    CEREMONY_CONTINUATION_TOKEN: "synthetic-".repeat(4),
  };
  for (const flag of [undefined, ""]) {
    const at = await deployed({
      ...task,
      ...(flag === undefined ? {} : { CEREMONY_KERNEL_GITHUB: flag }),
    });
    assert.equal((await at.post(RUNS, {})).status, 404);
    const old = await at.post(`${TEACHING}/runs`, { connectorId: "github" });
    assert.equal(old.status, 200);
  }
  const on = await deployed({ ...task, CEREMONY_KERNEL_GITHUB: "1" });
  assert.equal((await on.post(RUNS, {})).status, 200);
});

test("a run of the deployment before ends where it was begun, and no other begins there", async (t) => {
  const { github, deployed } = await deployments(t);
  const old = { connectorId: "github" };
  const before = await deployed({ CEREMONY_KERNEL_GITHUB: "0" });
  const started = await before.post(`${TEACHING}/runs`, old);
  assert.equal(started.status, 200);
  const { id } = (await started.json()) as { id: string };
  const human = `${TEACHING}/github/${encodeURIComponent(id)}/human`;
  const page = await (await before.get(human)).text();

  // The person is at GitHub while the deployment with no flag takes over.
  const after = await deployed({}, before);
  assert.equal((await after.get(github.create(page))).status, 303);
  const at = (await after.get(human)).headers.get("location") ?? "";
  assert.equal((await after.get(github.install(at))).status, 303);
  const ended = await (await after.get(`${TEACHING}/runs/${id}`)).json();
  assert.equal((ended as { status: string }).status, "complete");
  assert.equal(github.conversions, 1);

  // Whoever begins now, begins on the kernel. The old one is a flag away.
  assert.equal((await after.post(RUNS, {})).status, 200);
  const someone = await deployed({});
  assert.ok(!(await someone.post(`${TEACHING}/runs`, old)).ok);
  const again = await deployed({ CEREMONY_KERNEL_GITHUB: "0" }, someone);
  assert.equal((await again.post(`${TEACHING}/runs`, old)).status, 200);
});

test("the timer of a deployment wakes the runs", async (t) => {
  const { github, deployed } = await deployments(t);
  const on = await deployed({ CEREMONY_KERNEL_GITHUB: "1" });
  const response = await on.post(RUNS, {});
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
