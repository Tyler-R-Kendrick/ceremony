/**
 * A caller that was given up on sends no refresh token: finding 1 of
 * verification/kernel-tokens/README.md.
 *
 * It has written down that it sends the token, and is held up before the request, at
 * each of the transactions there are in between. Meanwhile the person approves again,
 * and the provider answers with the refresh token they had, as some do that keep one
 * for each client and person. That answer is on its way as the caller goes on.
 *
 * The provider is the double of `oauth-host.ts` with its refresh tokens changed. None
 * of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { atEachStop, heldUpIn, stores } from "./held-up.js";
import { asked, assertTaken, MINUTE } from "./host.js";
import { connect, held, openOAuth, provider, Provider } from "./oauth-host.js";
import { givenUpOn } from "./person.js";

const TOKEN = /\/token$/;
const HOUR = 61 * MINUTE;
/** Somebody who may have the host registered. */
const author = { capabilities: ["executor" as const, "author" as const] };

/** The mark of a value that is good for once: when, by which call, and where. */
const isMark = (value: unknown): boolean =>
  typeof value === "string" && /^\S+Z [0-9a-f-]{36} \S+$/.test(value);

/**
 * A provider that replaces a refresh token whenever it is used, and answers an
 * approval with the one there is.
 */
async function oneToken(t: TestContext): Promise<Provider> {
  const { server, policy } = await provider(
    t,
    "crm",
    { dynamicRegistration: true, redirectUris: [] },
    // The host reads its client from the store between the mark and the request.
    { registration: { allowed: ["dynamic"] } },
  );
  const crm = new Provider("crm", server, policy);
  const { own } = crm;
  let current: string | undefined;
  const say: Provider["own"] = async (request) => {
    if (!TOKEN.test(new URL(request.url).pathname)) return own(request);
    const form = new URLSearchParams(await request.clone().text());
    const response = await own(request);
    if (!response.ok) return response;
    const body = (await response.json()) as { readonly refresh_token: string };
    if (form.has("refresh_token")) current = body.refresh_token;
    current ??= body.refresh_token;
    return Response.json({ ...body, refresh_token: current });
  };
  Object.assign(crm, { own: say });
  return crm;
}

/** The refresh tokens the provider was sent, in order. */
const sentTo = (crm: Provider): readonly (string | undefined)[] =>
  crm.grants("refresh_token").map((one) => one.parameters["refresh_token"]);

for (const [name, opens] of stores) {
  /** A person whose refresh is held up at this stop, before its request. */
  const refreshing = async (t: TestContext, number: number) => {
    const crm = await oneToken(t);
    const callers = heldUpIn(await opens(t), isMark);
    const host = openOAuth(t, [crm], { store: callers.store });
    const browser = host.as(author);
    assert.equal(await connect(host, browser, crm), 1);
    host.later(HOUR);
    const late = await callers.begin(
      () => browser.begin(),
      (since) => since === number && sentTo(crm).length === 0,
    );
    return { crm, host, browser, late };
  };

  test(`${name}: a caller that was given up on does not send a refresh token that is given again`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm, host, late } = await refreshing(inner, number);
      if (!late.stopped) return false;
      await givenUpOn({ ...host, as: host.githubAs });
      host.later(2 * MINUTE);
      const other = host.as({ ...author, sessionId: "another-session" });
      const state = await other.begin();
      asked(state, "authorize");
      const back = await crm.approve(await other.goTo(state.runId));
      const out = held(crm);
      crm.instead.push({ path: TOKEN, say: out.say });
      const approval = other.get(back);
      await out.waiting;
      await Promise.allSettled([late.goesOn()]);
      const byLate = sentTo(crm).length;
      out.release();
      assertTaken(await approval, state.runId);
      host.later(HOUR);
      const approvals = await connect(host, other, crm);
      const sent = sentTo(crm);
      assert.deepEqual(
        { byLate, approvals, twice: sent.length - new Set(sent).size },
        { byLate: 0, approvals: 0, twice: 0 },
      );
      return true;
    }));

  test(`${name}: a caller that is held up for a moment, and has its run still, refreshes`, (t) =>
    atEachStop(t, async (inner, number) => {
      const { crm, host, browser, late } = await refreshing(inner, number);
      host.later(1_000);
      assert.equal((await late.goesOn()).status, "success");
      assert.equal(sentTo(crm).length, 1);
      host.later(HOUR);
      assert.equal(await connect(host, browser, crm), 0);
      assert.equal(new Set(sentTo(crm)).size, 2);
      return late.stopped;
    }));
}
