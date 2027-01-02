import assert from "node:assert/strict";
import test from "node:test";
import {
  Caller,
  diesAt,
  heldUpAt,
  HOUR,
  Issuer,
  LEASE_IS_OVER,
  meetings,
  meetingsBehind,
  stateOf,
} from "./meets.js";
import { world } from "./people.js";
import { assertEnds, endOf, isEnded, isMark } from "./refresh.js";

test("MeetsRefresh: two requests leave what they leave in the model", () =>
  assertEnds("MeetsRefresh", "refreshes", [
    (open) => meetings(open, ["none", "leaves", "dies", "stalls", "lags"]),
    (open) => meetingsBehind(open, diesAt("answered")),
    (open) => meetingsBehind(open, heldUpAt("answered")),
    (open) => meetingsBehind(open, heldUpAt("locks", true)),
    (open) => meetingsBehind(open, heldUpAt("access")),
  ]));

/** The path of BrokenUnmark. */
test("a token that the provider did not take is sent again", async () => {
  const issuer = new Issuer();
  const { host, as, close } = world(issuer);
  const { begin, approval } = as("a");
  await (
    await approval(await stateOf(await begin()))
  )();
  assert.equal((await stateOf(await begin())).status, "success");
  host.later(HOUR);
  issuer.instead.push(() => new Response(null, { status: 503 }));
  // The run tries again at once.
  assert.equal((await stateOf(await begin())).status, "success");
  assert.equal(issuer.given.length, 2);
  assert.deepEqual(issuer.reused, []);
  await close();
});

/** `untaken` says of no other refusal that the token is still good. */
test("a token that the provider has refused is not sent again from another place", async () => {
  // Both places are given the one token there is.
  const issuer = new Issuer(true);
  const { host, as, close } = world(issuer);
  const all = [as("a"), as("b", "crm-too")];
  for (const { begin, approval } of all) {
    await (
      await approval(await stateOf(await begin()))
    )();
    assert.equal((await stateOf(await begin())).status, "success");
  }
  host.later(HOUR);
  issuer.live.clear();
  for (const { begin } of all) {
    assert.equal((await stateOf(await begin())).status, "awaiting");
  }
  assert.deepEqual(issuer.reused, issuer.given);
  await close();
});

/** What BrokenLastLook, BrokenEndMine and BrokenUnmarkMine leave out. */
for (const [place, what] of [
  ["marks", "sends nothing"],
  ["asks", "is not answered"],
] as const) {
  test(`a caller whose mark is gone, and that ${what}, leaves what others said of the token`, async () => {
    const issuer = new Issuer(true);
    const there = world(issuer, (c) =>
      isMark(c) && c.value ? "marks" : undefined,
    );
    const { host, as, close } = there;
    const [a, b] = [as("a"), as("b")];
    await (
      await a.approval(await stateOf(await a.begin()))
    )();
    assert.equal((await stateOf(await a.begin())).status, "success");
    host.later(HOUR);
    const late = await Caller.of(a.begin);
    await late.until(place);
    if (place === "marks") await late.step();
    host.later(LEASE_IS_OVER);
    // The person approves again and is given the same token, which is refreshed later.
    await (
      await b.approval(await stateOf(await b.begin()))
    )();
    host.later(HOUR);
    assert.equal((await stateOf(await b.begin())).status, "success");
    const end = "has 2, 1 good: 1 ended 2; 2 live; ";
    assert.equal(await endOf(there, issuer, 1), end);
    if (place === "asks") {
      issuer.instead.push(() => new Response(null, { status: 503 }));
    }
    await late.finish();
    assert.equal(await endOf(there, issuer, 1), end);
    assert.deepEqual(issuer.instead, []);
    await close();
  });
}

/** `exchangeCode` in oauth-routes.ts, which no model has: see "Left out". */
test("an authorization code is sent once, whoever died with it", async () => {
  const issuer = new Issuer();
  const { host, as, close } = world(issuer);
  const { begin, approval } = as("a");
  const back = await approval(await stateOf(await begin()));
  const first = await Caller.of(back);
  await first.until("answered");
  host.later(LEASE_IS_OVER);
  assert.equal((await stateOf(await begin())).status, "awaiting");
  assert.deepEqual(issuer.asked, ["authorization_code"]);
  await close();
});

/**
 * Finding 1 of README.md, which is closed. Its configs are FindingGivenBetween and
 * BrokenLookLease.
 */
test("finding 1, closed: a token that is given again is not sent by a caller that was given up on", async () => {
  const issuer = new Issuer(true);
  const { host, as, close } = world(issuer, (c) =>
    isMark(c) && c.value ? "marks" : undefined,
  );
  const [a, b] = [as("a"), as("b")];
  let state = await stateOf(await a.begin());
  await (
    await a.approval(state)
  )();
  assert.equal((await stateOf(await a.begin())).status, "success");
  host.later(HOUR);
  const late = await Caller.of(a.begin);
  await late.until("marks");
  await late.step();
  host.later(LEASE_IS_OVER);
  state = await stateOf(await b.begin());
  assert.equal(state.status, "awaiting");
  const back = await Caller.of(await b.approval(state));
  await back.until("answered");
  const asked = issuer.asked.length;
  await late.finish();
  assert.equal(issuer.asked.length, asked, "the late caller has sent it");
  await back.finish();
  host.later(HOUR);
  // The next refresh sends the token that the approval gave, and it is good.
  assert.equal((await stateOf(await b.begin())).status, "success");
  assert.equal(issuer.asked.length, asked + 1);
  assert.deepEqual(issuer.reused, []);
  await close();
});

/**
 * A person approves under another name of the provider, while the caller of a refresh
 * takes longer than a lease from its mark to its request, and has its run still.
 */
const besideSlow = async () => {
  const issuer = new Issuer(true);
  const { host, as, lives, close } = world(issuer, (c) =>
    isMark(c) && c.value ? "marks" : isEnded(c) ? "ends" : undefined,
  );
  const [a, b] = [as("a"), as("b", "crm-too")];
  await (
    await a.approval(await stateOf(await a.begin()))
  )();
  assert.equal((await stateOf(await a.begin())).status, "success");
  host.later(HOUR);
  const slow = await Caller.of(a.begin);
  await slow.until("marks");
  await slow.step();
  await lives(LEASE_IS_OVER);
  const state = await stateOf(await b.begin());
  assert.equal(state.status, "awaiting");
  const back = await Caller.of(await b.approval(state));
  await back.until("answered");
  return { issuer, host, b, slow, back, close };
};

/** The path of BrokenLookMine. */
test("a slow caller whose mark is gone does not send the token, though it has its run", async () => {
  const { issuer, host, b, slow, back, close } = await besideSlow();
  await back.finish();
  await slow.finish();
  host.later(HOUR);
  assert.equal((await stateOf(await b.begin())).status, "success");
  assert.deepEqual(issuer.reused, []);
  await close();
});

/** Finding 7 of README.md, which is closed. Its configs are FindingSlowSends and BrokenLookLapsed. */
for (const [when, status] of [
  ["after the approval", "success"],
  // The mark stays then, as if the token might have been sent.
  ["before the approval", "awaiting"],
] as const) {
  test(`finding 7, closed: a slow caller does not send a token whose mark has lapsed, and says so ${when}`, async () => {
    const { issuer, host, b, slow, back, close } = await besideSlow();
    const asked = issuer.asked.length;
    await slow.until("ends");
    assert.equal(issuer.asked.length, asked, "the slow caller has sent it");
    for (const each of status === "success" ? [back, slow] : [slow, back]) {
      await each.finish();
    }
    host.later(HOUR);
    assert.equal((await stateOf(await b.begin())).status, status);
    assert.deepEqual(issuer.reused, []);
    await close();
  });
}

/** `untaken` takes the mark back however old it is by then. */
test("a token that the provider did not take is sent again, also where it took long to say so", async () => {
  const issuer = new Issuer();
  const { host, as, lives, close } = world(issuer);
  const { begin, approval } = as("a");
  await (
    await approval(await stateOf(await begin()))
  )();
  assert.equal((await stateOf(await begin())).status, "success");
  host.later(HOUR);
  issuer.instead.push(async () => {
    await lives(LEASE_IS_OVER);
    return new Response(null, { status: 503 });
  });
  assert.equal((await stateOf(await begin())).status, "success");
  assert.equal(issuer.given.length, 2);
  assert.deepEqual(issuer.reused, []);
  await close();
});

/** Finding 4 of README.md, which is closed. Its configs are FindingAccessBack and BrokenStoresOnce. */
test("finding 4, closed: an access token that a person has approved is not replaced by an older one", async () => {
  const issuer = new Issuer(true);
  const there = world(issuer, (c) => (isEnded(c) ? "ends" : undefined));
  const { host, as, close } = there;
  const [a, b] = [as("a"), as("b")];
  // Shorter than a person has for an approval.
  issuer.expiresIn = 300;
  const answers = await b.approval(await stateOf(await b.begin()));
  await (
    await a.approval(await stateOf(await a.begin()))
  )();
  host.later(300_000);
  // Nothing goes wrong: the refresh has kept what it got, and its run is not told yet.
  const first = await Caller.of(a.begin);
  await first.until("ends");
  await first.step();
  assert.equal(
    await endOf(there, issuer, 1),
    "has 2, 1 good: 1 ended 2; 2 live; ",
  );
  await (await Caller.of(answers)).finish();
  assert.equal(
    await endOf(there, issuer, 1),
    "has 2, 1 good: 1 ended 2; 2 live; ",
  );
  assert.equal(issuer.access.length, 3);
  assert.equal((await stateOf(await first.finish())).status, "success");
  assert.equal(
    await endOf(there, issuer, 1),
    "has 2, 1 good: 1 ended 2; 2 live; ",
  );
  await close();
});
