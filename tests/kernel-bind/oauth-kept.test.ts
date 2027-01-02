/**
 * What the host keeps when its store fails or another run was there first, and
 * who may have what kept for them.
 *
 * The provider is the double of `oauth-host.ts`. None of its answers was recorded
 * from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type {
  AsyncCeremonyStore,
  AsyncTransaction,
} from "../../src/server/persistence/index.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import {
  altered,
  connect,
  held,
  lostReply,
  openOAuth,
  provider,
  Provider,
  tooMany,
} from "./oauth-host.js";
import { givenUpOn, outcomes } from "./person.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;
const registers = { registration: { allowed: ["dynamic" as const] } };
const author = {
  subjectId: "author",
  sessionId: "author-session",
  capabilities: ["executor" as const, "author" as const],
};

/** A store that fails the first change `fails` is true of. */
function failing(
  store: AsyncCeremonyStore,
  fails: (
    what: "put" | "delete",
    kind: string,
    value: unknown,
  ) => boolean | undefined,
) {
  let failed = 0;
  const now = (what: "put" | "delete", kind: string, record: unknown): void => {
    const { value } = (record ?? {}) as { readonly value?: unknown };
    if (failed === 0 && fails(what, kind, value)) {
      failed += 1;
      throw new Error("The store is not there");
    }
  };
  return {
    failed: () => failed,
    store: {
      close: () => store.close(),
      transaction: (work) =>
        store.transaction((tx) =>
          work({
            ...tx,
            put: async (key, value, revision) => {
              now("put", key.kind, value);
              return tx.put(key, value, revision);
            },
            delete: async (key, revision) => {
              now("delete", key.kind, (await tx.get(key))?.value);
              return tx.delete(key, revision);
            },
          } satisfies AsyncTransaction),
        ),
    } satisfies AsyncCeremonyStore,
  };
}

test("the tokens a caller gets late are kept, though the token they replace was dropped", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const other = host.as({ sessionId: "another-session" });
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  const out = held(crm);
  crm.instead.push({ path: TOKEN, say: out.say });
  const first = browser.begin();
  await out.waiting;
  await givenUpOn({ ...host, as: host.githubAs });
  asked(await other.begin(), "authorize");
  out.release();
  await Promise.allSettled([first]);
  assert.equal(await connect(host, other, crm), 0);
  // The access token is not all there is.
  host.later(HOUR);
  assert.equal(await connect(host, other, crm), 0);
  assert.equal(crm.grants("authorization_code").length, 1);
});

test("a run keeps the tokens of a refresh itself, where the store failed for a moment", async (t) => {
  const crm = await provider(t);
  const kept = openOAuth(t, [crm]);
  let armed = false;
  const store = failing(
    kept.store,
    (what, kind, value) =>
      armed &&
      what === "put" &&
      kind === "kernel-vault" &&
      [...crm.secrets].some((each) =>
        JSON.stringify(value ?? null).includes(each),
      ),
  );
  const host = openOAuth(t, [crm], { store: store.store });
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  crm.instead.push({
    path: TOKEN,
    say: (request) => {
      armed = true;
      return crm.own(request);
    },
  });
  assert.equal((await browser.begin()).status, "success");
  assert.equal(store.failed(), 1);
  assert.equal(crm.grants("refresh_token").length, 1);
  host.later(HOUR);
  assert.equal(await connect(host, browser, crm), 0);
});

test("an approval counts, where the store failed while the token was given again", async (t) => {
  const { server, policy } = await provider(t, "crm", {
    misbehave: { noRefreshRotation: true },
  });
  const crm = new Provider("crm", server, policy);
  const kept = openOAuth(t, [crm]);
  // Of what is kept in a vault only a mark is a text and no secret.
  const store = failing(
    kept.store,
    (what, kind, value) =>
      what === "delete" &&
      kind === "kernel-vault" &&
      typeof value === "string" &&
      !crm.secrets.has(value),
  );
  const host = openOAuth(t, [crm], { store: store.store });
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  host.later(HOUR);
  crm.instead.push({ path: TOKEN, say: lostReply(crm) });
  asked(await browser.begin(), "authorize");
  const [refresh] = crm.grants("refresh_token");
  crm.instead.push({
    path: TOKEN,
    say: async (request) =>
      Response.json({
        ...((await (await crm.own(request)).json()) as object),
        refresh_token: refresh?.parameters["refresh_token"],
      }),
  });
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(store.failed(), 1);
});

test("a code longer than any is refused, and the longest is taken", async (t) => {
  const crm = await provider(t);
  const host = openOAuth(t, [crm]);
  const browser = host.as();
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  const coded = (length: number) =>
    altered(back, (url) => url.searchParams.set("code", "c".repeat(length)));
  assert.equal((await browser.get(coded(2049))).status, 403);
  assert.deepEqual(crm.server.tokenRequests, []);
  assertTaken(await browser.get(coded(2048)), runId);
  assert.equal(crm.server.tokenRequests.length, 1);
});

test("a person who may not register the host does not in a run they began when they might", async (t) => {
  const crm = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    registers,
  );
  const host = openOAuth(t, [crm]);
  crm.instead.push({ path: /\/register$/, say: tooMany(60) });
  const { runId, status } = await host.as(author).begin();
  assert.equal(status, "waiting");
  host.later(MINUTE + 1000);
  const now = host.as({ ...author, capabilities: ["executor"] });
  assert.equal((await now.state(runId)).status, "failed");
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "rateLimited",
    "unsupported",
  ]);
  assert.equal(crm.server.counts.registration, 0);
});

test("the host is a client of its own to each issuer", async (t) => {
  const options = { dynamicRegistration: true, redirectUris: [] };
  const crm = await provider(t, "crm", options, registers);
  const erp = await provider(t, "erp", options, registers);
  const host = openOAuth(t, [crm, erp]);
  const browser = host.as(author);
  assert.equal(await connect(host, browser, crm), 1);
  assert.equal(await connect(host, browser, erp), 1);
  host.later(HOUR);
  for (const one of [crm, erp]) {
    assert.equal(await connect(host, browser, one), 0);
    assert.equal(one.server.counts.registration, 1);
  }
});
