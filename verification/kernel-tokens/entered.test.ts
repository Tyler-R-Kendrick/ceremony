import assert from "node:assert/strict";
import test from "node:test";
import {
  Api,
  CANARY,
  type CredentialHost,
  openCredential,
  says,
  secretOf,
} from "../../tests/kernel-bind/credential-host.js";
import { apiKey } from "../../src/kernel/flows/catalog.js";
import { LEASE_MS } from "../../src/kernel/index.js";
import { PersistenceConflict } from "../../src/server/persistence/index.js";
import { TENANT } from "../../tests/kernel-bind/host.js";
import {
  assertSame,
  Caller,
  closing,
  endsOf,
  type Fault,
  LEASE_IS_OVER,
  meetings,
  memory,
  stateOf,
  vaultId,
} from "./meets.js";

const secret = secretOf("api-key");
const isSecret = (value: unknown): boolean =>
  JSON.stringify(value)?.includes(CANARY) ?? false;

/** Whether this change stages that the provider took the secret. */
const isAccepted = (value: unknown): boolean =>
  (value as { value?: { outcome?: unknown } } | undefined)?.value?.outcome ===
  "accepted";

/** What a caller puts in the vault before the journal says how a step ended. */
const isStage = (value: unknown): boolean =>
  typeof value === "object" && value !== null && "outcome" in value;

/** Whether this change stages the secret. */
const holds = (value: unknown): boolean =>
  isStage((value as { value?: unknown } | undefined)?.value) && isSecret(value);

const isConflict = (error: unknown): void => {
  if (!(error instanceof PersistenceConflict)) throw error;
};

/** Every wake-up that is left comes. */
async function wakes({ later, pass }: CredentialHost): Promise<void> {
  for (let more = 0; more < 4; more += 1) {
    later(LEASE_IS_OVER);
    await pass();
  }
}

/** A person who is asked for a key that the provider then does not allow, or takes. */
async function asked(about?: Parameters<typeof memory>[0], isTaken = false) {
  const api = new Api("api-key");
  const { t, close } = closing();
  const disk = memory(about);
  const host = openCredential(t, "api-key", [api], { store: disk.store });
  const browser = host.as();
  const state = await browser.begin();
  if (isTaken) api.knows(secret);
  else api.instead.push(says(403), says(403), says(403));
  const { store } = disk;
  const all = (kind: "kernel-vault" | "outbox" | "kernel-journal") =>
    store.transaction((tx) =>
      tx.list<Record<string, unknown>>(TENANT, kind, 1000),
    );
  const own = (name: string) =>
    vaultId(JSON.stringify([apiKey.id, state.runId]), name);
  /** What is left of the first run and of the secret in its vault. */
  const end = async (): Promise<string> => {
    const vaults = await all("kernel-vault");
    const has = (name: string) => vaults.some(({ id }) => id === own(name));
    const wakes = (await all("outbox")).filter(
      ({ value }) =>
        value.runId === state.runId &&
        !["delivered", "resolved"].includes(String(value.status)),
    );
    const journal = (await all("kernel-journal")).find(({ id }) =>
      id.includes(state.runId),
    );
    return [
      has("entered") ? "entered" : "",
      has("credential") ? " kept" : "",
      vaults.some(({ value: { value } }) => isStage(value) && isSecret(value))
        ? " staged"
        : "",
      journal?.value.over ? " over" : "",
      wakes.length > 0 ? " wakes" : "",
    ].join("");
  };
  return {
    host,
    enters: (asks = state) =>
      browser.send(asks, { action: "submit", fields: secret }),
    asks: () => browser.get(`/api/v1/kernel/api-key/runs/${state.runId}`),
    begins: () => {
      host.configure("v2");
      return browser.post("/api/v1/kernel/api-key/runs", {
        provider: api.name,
      });
    },
    end,
    close: async () => {
      await close();
      await disk.close();
    },
  };
}

const FAULTS: readonly Fault[] = ["none", "leaves", "dies", "stalls"];
for (const [config, second, isTaken] of [
  ["MeetsEntered", "asks", false],
  ["MeetsAbandoned", "begins", false],
  ["MeetsTaken", "asks", true],
  ["MeetsTakenAbandoned", "begins", true],
] as const) {
  test(`${config}: two requests leave of a secret what they leave in the model`, async () => {
    const ends = await meetings(async () => {
      const { host, end, close, ...there } = await asked(undefined, isTaken);
      const requests = [there.enters, there[second]] as const;
      return { requests, later: host.later, end, close };
    }, FAULTS);
    assertSame(await endsOf("EnteredMeets", config), ends);
  });
}

/** The path of BrokenEnteredAgain. No meeting of two requests comes there. */
test("a run that is given up while its caller is alive is woken again, and the secret goes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { host, enters, end, close } = await asked(({ key, value }) =>
    key.kind === "outbox" && value !== undefined
      ? "wakes"
      : holds(value)
        ? "stages"
        : undefined,
  );
  const caller = await Caller.of(enters);
  await caller.until("wakes");
  await caller.step();
  host.later(LEASE_MS / 2);
  // It says that it is alive, as it does three times in a lease.
  t.mock.timers.tick(LEASE_MS / 3);
  await caller.until("stages");
  await caller.step();
  // The wake-up is due, and the caller has the run until half a lease later.
  host.later(LEASE_MS / 2 + 1_000);
  host.configure("v2");
  await host.pass();
  assert.equal(await end(), " staged wakes");
  // It dies there.
  await wakes(host);
  assert.equal(await end(), " over");
  await close();
});

/**
 * Whoever gives a run up may lose it there. Here that is the delivery of the last wake-up
 * there is. It has lost that delivery too by then, so the wake-up stays and comes again.
 */
test("a run is woken again where the wake-up that gives it up has lost it", async () => {
  let lost = 0;
  for (let turns = 0, goesOn = true; goesOn; turns += 1) {
    const { host, enters, end, close } = await asked(({ value }) =>
      holds(value) ? "stages" : undefined,
    );
    const first = await Caller.of(enters);
    await first.until("stages");
    await first.step();
    // It dies there, and the host has another configuration once the run is woken.
    host.later(LEASE_IS_OVER);
    host.configure("v2");
    const next = await Caller.of(async () => void (await host.pass()));
    goesOn = await next.steps(turns);
    host.later(LEASE_IS_OVER);
    // What it was to deliver was somebody else's to deliver by then.
    if (goesOn) await next.finish().catch(isConflict);
    if ((await end()) === " staged wakes") lost += 1;
    await wakes(host);
    assert.doesNotMatch(await end(), /entered|staged|wakes/, `turn ${turns}`);
    await close();
  }
  assert.ok(lost > 0, "it never loses the run");
});

/** What `sweep` of run.ts is for: two callers have staged an answer. */
test("whoever ends a step drops what another caller has staged for it", async () => {
  const { host, enters, end, close } = await asked(({ value }) =>
    holds(value) ? "stages" : undefined,
  );
  const late = await Caller.of(enters);
  await late.until("stages");
  host.later(LEASE_IS_OVER);
  const next = await Caller.of(enters);
  await next.until("stages");
  await late.step();
  // The late one dies there.
  await next.finish();
  await wakes(host);
  assert.equal(await end(), " over");
  await close();
});

/**
 * Finding 6 of README.md, which is closed. The configs are FindingKeyKept,
 * FindingKeyKeptAsks, BrokenEnteredKeepsKey and BrokenEnteredKeepsAsks. The store and the
 * routes are the real ones; that two callers die is up to the test. The second one, which
 * gives the run up, dies after so many of its steps, and false says that it had no more.
 */
async function givenUpFor(turns: number) {
  const there = await asked(
    ({ value }) => (isAccepted(value) ? "takes" : undefined),
    true,
  );
  const { host, enters, begins, end } = there;
  const first = await Caller.of(enters);
  await first.until("takes");
  await first.step();
  assert.equal(await end(), "entered staged wakes");
  // It dies there. The host has another configuration by the time the person comes back.
  host.later(LEASE_IS_OVER);
  host.configure("v2");
  const next = await Caller.of(begins);
  const goesOn = await next.steps(turns);
  assert.doesNotMatch(await end(), /kept/, `turn ${turns}`);
  return { ...there, goesOn };
}

test("finding 6, closed: a key that the provider took goes with the run that is given up, wherever the next caller dies", async () => {
  for (let turns = 0, more = true; more; turns += 1) {
    const { host, end, goesOn, close } = await givenUpFor(turns);
    more = goesOn;
    await wakes(host);
    assert.equal(await end(), " over", `turn ${turns}`);
    await close();
  }
});

test("finding 6, closed: a run that is allowed again and asks its person anew has nothing left of the key", async () => {
  let asks = 0;
  for (let turns = 0, more = true; more; turns += 1) {
    const { host, enters, end, goesOn, close, ...there } =
      await givenUpFor(turns);
    more = goesOn;
    host.configure("v1");
    await wakes(host);
    assert.match(await end(), /^( over)?$/, `turn ${turns}`);
    const response = await there.asks();
    // The session has begun the other run by then, and this one is nobody's.
    const isGone = response.status === 403;
    const state = isGone ? undefined : await stateOf(response);
    if (state?.status === "awaiting") {
      asks += 1;
      assert.equal((await stateOf(await enters(state))).status, "success");
      assert.equal(await end(), " over", `turn ${turns}`);
    }
    await close();
  }
  assert.ok(asks > 0, "it never asks again");
});

/**
 * Finding 3 of README.md, which is closed. The configs are FindingStagedLate,
 * FindingStagedLateOver, BrokenEnteredFence and BrokenEnteredFenceOver. The store and the
 * routes are the real ones; that a caller is held up and then dies is up to the test.
 */
async function stagedLate() {
  const there = await asked(({ value }) =>
    holds(value) ? "stages" : undefined,
  );
  const { host, enters } = there;
  const late = await Caller.of(enters);
  await late.until("stages");
  host.later(LEASE_IS_OVER);
  return { ...there, late };
}

test("finding 3, closed: a late caller stages no secret where nobody may go on with the run", async () => {
  const { host, late, end, close } = await stagedLate();
  // The run is woken, and there is nothing to be found yet.
  await host.pass();
  host.configure("v2");
  await late.step();
  // It dies there.
  await wakes(host);
  assert.equal(await end(), "");
  await close();
});

test("finding 3, closed: a late caller stages no secret where the run is over", async () => {
  const { host, late, enters, begins, end, close } = await stagedLate();
  await enters();
  assert.equal(await end(), " over wakes");
  await late.step();
  await wakes(host);
  await begins();
  assert.equal(await end(), " over");
  await close();
});
