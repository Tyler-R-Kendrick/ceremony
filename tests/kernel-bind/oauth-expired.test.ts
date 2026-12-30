/**
 * A run is not said to be connected with an access token that has expired, however
 * long ago it got the token: the token is refreshed first.
 *
 * The provider is the double of `oauth-host.ts`. None of its answers was recorded
 * from a provider. That of a refresh token it no longer takes is written from
 * RFC 6749, section 5.2.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import { connect, OAUTH_RUNS, openOAuth, provider } from "./oauth-host.js";
import { outcomes } from "./person.js";

const TOKEN = /\/token$/;
const HOURS = 3 * 60 * MINUTE;

/** A host whose callers die at the first write to the journal once `armed`. */
async function openMortal(t: TestContext) {
  const crm = await provider(t);
  const kept = openOAuth(t, [crm]);
  const life = { armed: false, dead: false };
  const write = (kind: string): void => {
    life.dead ||= life.armed && kind === "kernel-journal";
    if (life.dead) throw new Error("the caller is dead");
  };
  const store: AsyncCeremonyStore = {
    close: async () => undefined,
    transaction: (work) =>
      kept.store.transaction((tx) =>
        work({
          ...tx,
          put: async (key, value, revision) => {
            write(key.kind);
            return tx.put(key, value, revision);
          },
          delete: async (key, revision) => {
            write(key.kind);
            return tx.delete(key, revision);
          },
        }),
      ),
  };
  const host = openOAuth(t, [crm], { store });
  return {
    crm,
    browser: host.as(),
    host,
    later: (ms: number): void => {
      kept.later(ms);
      host.later(ms);
    },
    /** The caller who has the provider's next answer dies as it tells the run. */
    dieWithTokens: (): void => {
      crm.instead.push({
        path: TOKEN,
        say: (request) => {
          life.armed = true;
          return crm.own(request);
        },
      });
    },
    /** Whoever comes next lives. That somebody has died is certain. */
    revive: (): void => {
      assert.ok(life.dead);
      life.armed = life.dead = false;
    },
  };
}
type Mortal = Awaited<ReturnType<typeof openMortal>>;

/** The code is traded, and the caller dies as it says so. The run is answered. */
async function dieAfterExchange({
  crm,
  browser,
  dieWithTokens,
  revive,
}: Mortal): Promise<string> {
  const { runId } = await browser.begin();
  const back = await crm.approve(await browser.goTo(runId));
  dieWithTokens();
  const { status } = await browser.get(back);
  assert.ok(status >= 500, String(status));
  revive();
  return runId;
}

for (const way of ["the run", "the page of the provider", "an answer"]) {
  test(`tokens a dead caller was telling the run of are refreshed first, where ${way} is opened long after`, async (t) => {
    const mortal = await openMortal(t);
    const { crm, browser, host, later } = mortal;
    const { requestId } = asked(await browser.begin(), "authorize");
    const runId = await dieAfterExchange(mortal);
    later(HOURS);
    if (way === "the run") {
      const state = await browser.state(runId);
      assert.equal(state.status, "success", JSON.stringify(state));
    } else if (way === "an answer") {
      const response = await browser.post(`${OAUTH_RUNS}/${runId}/answer`, {
        requestId,
        action: "cancel",
      });
      const said = await response.text();
      assert.equal(response.status, 200, said);
      assert.equal((JSON.parse(said) as { status: string }).status, "success");
    } else {
      // The run looks at the token itself, so none has to go on in its place.
      const back = await browser.get(`${OAUTH_RUNS}/${runId}/human`);
      const next = await browser.state(runId);
      assert.equal(next.runId, runId);
      assertTaken(back, next.runId);
    }
    assert.equal(crm.grants("refresh_token").length, 1);
    assert.equal((await browser.state(runId)).status, "success");
    assert.equal(await connect(host, browser, crm), 0);
    assert.equal(crm.grants("refresh_token").length, 1);
    assert.equal(crm.grants("authorization_code").length, 1);
  });
}

test("tokens a dead caller was telling the run of are taken as they are while they are good", async (t) => {
  const mortal = await openMortal(t);
  const { crm, browser, host, later } = mortal;
  const runId = await dieAfterExchange(mortal);
  later(2 * MINUTE);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(crm.grants("refresh_token").length, 0);
  assert.deepEqual(outcomes(await host.journal(runId)), [
    "approved",
    "exchanged",
  ]);
});

test("what a dead caller got for a refresh token is refreshed too, where the run is opened long after", async (t) => {
  const mortal = await openMortal(t);
  const { crm, browser, host, later, dieWithTokens, revive } = mortal;
  assert.equal(await connect(host, browser, crm), 1);
  const { runId } = await browser.begin();
  later(HOURS);
  dieWithTokens();
  // The run is over, and its token has to be refreshed.
  const { status } = await browser.get(`${OAUTH_RUNS}/${runId}`);
  assert.ok(status >= 500, `nobody asked for a token: ${status}`);
  revive();
  later(HOURS);
  assert.equal((await browser.state(runId)).status, "success");
  assert.equal(crm.grants("refresh_token").length, 2);
});

test("a run that is over is not said to be connected with an access token that has expired", async (t) => {
  const { crm, browser, host, later } = await openMortal(t);
  assert.equal(await connect(host, browser, crm), 1);
  const { runId } = await browser.begin();
  for (const refreshes of [0, 1, 2]) {
    if (refreshes > 0) later(61 * MINUTE);
    // Once more changes nothing.
    for (let time = 0; time < 2; time += 1) {
      assert.equal((await browser.state(runId)).status, "success");
      assert.equal(crm.grants("refresh_token").length, refreshes);
    }
  }
});

test("a person whose approval the provider has taken back is asked again, where the run is opened long after", async (t) => {
  const mortal = await openMortal(t);
  const { crm, browser, host, later } = mortal;
  const runId = await dieAfterExchange(mortal);
  later(HOURS);
  crm.instead.push({
    path: TOKEN,
    say: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
  });
  asked(await browser.state(runId), "authorize");
  assert.equal(await connect(host, browser, crm), 1);
});

test("no run is said to be connected with a token that has expired where the callers of two have died", async (t) => {
  const { crm, browser, host, later, dieWithTokens, revive } =
    await openMortal(t);
  assert.equal(await connect(host, browser, crm), 1);
  const { runId: first } = await browser.begin();
  const { runId: last } = await browser.begin();
  assert.notEqual(first, last);
  // Each of them is opened again, and its caller dies as it tells it of new tokens.
  for (const runId of [first, last]) {
    later(HOURS);
    dieWithTokens();
    const { status } = await browser.get(`${OAUTH_RUNS}/${runId}`);
    assert.ok(status >= 500, String(status));
    revive();
  }
  assert.equal(crm.grants("refresh_token").length, 2);
  later(HOURS);
  const state = await browser.state(first);
  assert.equal(state.status, "success", JSON.stringify(state));
  assert.equal(crm.grants("refresh_token").length, 3);
  assert.equal((await browser.state(last)).runId, state.runId);
  assert.equal(crm.grants("refresh_token").length, 3);
});
