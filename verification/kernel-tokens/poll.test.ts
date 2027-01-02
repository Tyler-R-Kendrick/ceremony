import assert from "node:assert/strict";
import test from "node:test";
import type { JournalEntry } from "../../src/kernel/index.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import { KERNEL_DEVICE_PATH } from "../../src/server/kernel/device-routes.js";
import { open, TENANT } from "../../tests/kernel-bind/host.js";
import {
  assertSame,
  Caller,
  closing,
  endsOf,
  HOUR,
  Issuer,
  LEASE_IS_OVER,
  meetings,
  memory,
  type Change,
  stateOf,
  vaultsOf,
} from "./meets.js";

/** Longer than a request stays open. */
const OPEN_MS = 30 * 60_000 + 1;
const RUNS = `${KERNEL_DEVICE_PATH}runs`;

const SLOW_DOWN = () => Response.json({ error: "slow_down" }, { status: 400 });

/** What is said of a code: that a caller polls now, or how it has ended. */
const saysOfCode = ({ value }: Change) => {
  const known = Object((value as { value?: unknown } | undefined)?.value);
  if (known.deviceCode === undefined) return undefined;
  if (known.ending !== undefined) return "ends";
  return known.out === undefined ? undefined : "marks";
};

/** A person whose run shows a code, at a moment when it may be polled for. */
async function shown(
  said: "pending" | "approved",
  about?: Parameters<typeof memory>[0],
) {
  const issuer = new Issuer();
  const { t, close } = closing();
  const disk = memory(about);
  const { store } = disk;
  const host = open(t, { store, kernelDevice: issuer.host });
  const browser = host.as();
  const begins = () => browser.post(RUNS, { provider: "crm" });
  const { runId, request } = (await stateOf(await begins())) as {
    runId: string;
    request: { requestId: string };
  };
  const [code] = issuer.codes.values();
  const [device] = issuer.codes.keys();
  assert.ok(code !== undefined && device !== undefined);
  host.later(code.every);
  code.said = said;
  const polls = () => browser.get(`${RUNS}/${runId}`);
  const cancels = (requestId = request.requestId) =>
    browser.post(`${RUNS}/${runId}/answer`, { requestId, action: "cancel" });
  const end = async () => {
    const journal = storeJournal(store, { tenant: TENANT, runId });
    const told = (await journal.read()).flatMap((entry: JournalEntry) =>
      entry.kind === "end" &&
      entry.result.kind === "act" &&
      entry.result.operator === "approveOnDevice"
        ? [entry.result.outcome]
        : [],
    );
    const values = (await vaultsOf(store)) as readonly Record<
      string,
      unknown
    >[];
    const known = values.find((value) => value?.deviceCode === device) as
      | { ending?: { outcome: string }; out?: string; userCode: string }
      | undefined;
    const letters = device.replace("device", "CODE");
    const isShown = values.some(
      (value) =>
        (value?.value as { userCode?: string } | undefined)?.userCode ===
        letters,
    );
    return [
      `told ${told[0] ?? "none"}${isShown ? ", shown" : ""}`,
      known === undefined
        ? "gone"
        : `${known.ending?.outcome ?? "none"}${known.out === undefined ? "" : ", polled"}`,
      code.said === "expired" ? "spent" : code.said,
      ...(issuer.early.length > 0 ? ["early"] : []),
    ].join("; ");
  };
  return {
    host,
    issuer,
    runId,
    requestId: request.requestId,
    begins,
    polls,
    cancels,
    end,
    close: async () => {
      await close();
      await disk.close();
    },
  };
}

for (const [config, said, second] of [
  ["MeetsPending", "pending", "polls"],
  ["MeetsApproved", "approved", "polls"],
  ["MeetsCancel", "approved", "cancels"],
] as const) {
  test(`${config}: two requests leave what they leave in the model`, async () => {
    const ends = await meetings(async () => {
      const { host, polls, end, close, ...there } = await shown(said);
      const requests = [
        polls,
        second === "polls" ? polls : () => there.cancels(),
      ] as const;
      return { requests, later: host.later, end, close };
    }, ["none", "leaves", "dies", "stalls"]);
    assertSame(await endsOf("PollMeets", config), ends);
  });
}

/** What BrokenSlower and BrokenNextAt leave out, and a poll without an answer. */
for (const [said, answer] of [
  ["asks for more time", SLOW_DOWN],
  ["does not answer", () => Promise.reject(new TypeError("fetch failed"))],
  ["says nothing that can be used", async () => Response.json({})],
] as const) {
  test(`a provider that ${said} is asked less often from then on`, async () => {
    const { host, issuer, polls, close } = await shown("pending");
    issuer.instead.push(answer);
    /** How many polls there were once this many seconds have passed. */
    const after = async (seconds: number) => {
      host.later(seconds * 1000);
      await stateOf(await polls());
      return issuer.asked.length;
    };
    const asked: number[] = [];
    // The interval was five seconds, and is ten from the first poll on.
    for (const seconds of [0, 0, 6, 4, 0, 6, 4]) {
      asked.push(await after(seconds));
    }
    assert.deepEqual(asked, [1, 1, 1, 2, 2, 2, 3]);
    await close();
  });
}

/** `Slower` takes the longer interval, whatever the provider names. */
test("a provider that asks for more time and names a shorter interval is asked less often", async () => {
  const { host, issuer, polls, close } = await shown("pending");
  issuer.instead.push(() =>
    Response.json({ error: "slow_down", interval: 1 }, { status: 400 }),
  );
  await polls();
  // The interval was five seconds, and is ten now.
  for (const [seconds, asked] of [
    [6, 1],
    [4, 2],
  ] as const) {
    host.later(seconds * 1000);
    await polls();
    assert.equal(issuer.asked.length, asked);
  }
  await close();
});

/** `nextAt` counts from what the provider says, which no model has: see "Left out". */
test("a provider that says for how long to leave it alone is left alone for as long, once", async () => {
  const { host, issuer, polls, close } = await shown("pending");
  issuer.instead.push(
    () => new Response(null, { status: 503, headers: { "retry-after": "60" } }),
  );
  await polls();
  for (const [seconds, asked] of [
    [55, 1],
    [5, 2],
    // The interval is five seconds still.
    [5, 3],
  ] as const) {
    host.later(seconds * 1000);
    await polls();
    assert.equal(issuer.asked.length, asked);
  }
  await close();
});

/** `Keeps` where the code is gone: a poll that has ended nothing tells the run nothing. */
test("a poll that brings nothing leaves alone a run that was told meanwhile", async () => {
  const { polls, cancels, end, close } = await shown("pending");
  const late = await Caller.of(polls);
  await late.until("answered");
  assert.equal((await stateOf(await cancels())).status, "failed");
  assert.equal(await end(), "told declined; gone; pending");
  // It answers what it saw of the run before.
  assert.equal((await stateOf(await late.finish())).status, "awaiting");
  assert.equal(await end(), "told declined; gone; pending");
  await close();
});

/** The path of BrokenTakenLooked: who told the run dies before the code is gone. */
test("an approval that a run was told of is told to no other one", async () => {
  const { host, issuer, begins, polls, end, close } = await shown("approved");
  const first = await Caller.of(polls);
  while ((await end()) !== "told approved, shown; approved; spent") {
    await first.step();
  }
  // Its tokens end, and the next run finds the code still there.
  issuer.live.clear();
  host.later(HOUR);
  assert.equal((await stateOf(await begins())).status, "awaiting");
  assert.equal(issuer.codes.size, 2);
  const journals = await host.store.transaction((tx) =>
    tx.list(TENANT, "kernel-journal", 1000),
  );
  const told = JSON.stringify(journals).match(
    /"operator":"approveOnDevice","outcome":"approved"/g,
  );
  assert.equal(told?.length, 1);
  await close();
});

/** The path of BrokenCancelOut: a poll is out as the person cancels. */
test("an approval that is heard after a cancellation does not come over it", async () => {
  const { polls, cancels, end, close } = await shown("approved", saysOfCode);
  const late = await Caller.of(polls);
  await late.until("answered");
  // Whoever cancels dies once that is kept.
  const person = await Caller.of(() => cancels());
  await person.until("ends");
  await person.step();
  await late.finish();
  assert.equal(await end(), "told declined; gone; spent");
  await close();
});

/** The path of BrokenEndingCompared. */
test("a cancellation stays where another caller has read an approval before it", async () => {
  /** The person cancels so many turns before the one in which the caller takes it. */
  const cancelled = async (turns: number) => {
    const there = await shown("approved", saysOfCode);
    const { host, runId, requestId, polls, cancels, end, close } = there;
    const first = await Caller.of(polls);
    await first.until("ends");
    await first.step();
    // It dies there. The deadline passes, and the run asks anew with the same code.
    host.later(OPEN_MS);
    const next = await Caller.of(polls);
    if (turns < 0) {
      await next.until("ends");
      await close();
      return next.turns;
    }
    await next.steps(turns);
    const entries = await storeJournal(host.store, {
      tenant: TENANT,
      runId,
    }).read();
    const opened = entries.findLastIndex((entry) => entry.kind === "begin");
    // A request is named by where the journal opens it.
    const person = await Caller.of(() =>
      cancels(requestId.replace(/\d+$/, String(opened))),
    );
    await person.until("ends");
    await person.step();
    assert.equal(await end(), "told unanswered, shown; declined; spent");
    assert.equal((await stateOf(await next.finish())).status, "failed");
    await close();
    return turns;
  };
  const takes = await cancelled(-1);
  // It has the ending in hand in each of these.
  for (const before of [0, 1, 2]) await cancelled(takes - before);
});

/**
 * Finding 2 of README.md, which is closed. Its configs are FindingLatePoll and
 * BrokenLookAgain. The store and the route are the real ones; that a caller is held up
 * between two steps is up to the test.
 */
test("finding 2, closed: a caller that was held up does not poll, and the approval is not lost", async () => {
  const { host, issuer, polls, end, close } = await shown(
    "approved",
    saysOfCode,
  );
  const late = await Caller.of(polls);
  // It has said that it polls, and has not got to the request.
  await late.until("marks");
  await late.step();
  host.later(LEASE_IS_OVER);
  // By now anybody may ask. This one does, and is about to.
  const next = await Caller.of(polls);
  await next.until("asks");

  await late.finish();
  assert.equal(issuer.asked.length, 0, "the late caller has polled");
  await next.finish();
  assert.equal(issuer.asked.length, 1);
  assert.equal(await end(), "told approved; gone; spent");
  await close();
});

/**
 * Finding 5 of README.md, which is closed. Its configs are FindingSlowUnheard and
 * BrokenSlowUnheard.
 */
for (const dies of [false, true]) {
  test(
    dies
      ? "finding 5, closed: a code is polled less often where the caller died that was told so"
      : "a code is polled less often once a caller has kept that",
    async () => {
      const { host, issuer, polls, close } = await shown("pending");
      issuer.instead.push(SLOW_DOWN);
      const first = await Caller.of(polls);
      await first.until("answered");
      if (!dies) await first.finish();
      const all = [issuer.asked.length];
      // The interval was five seconds, and is ten from the first poll on.
      for (const ms of [LEASE_IS_OVER, 5_500, 4_500]) {
        host.later(ms);
        await stateOf(await polls());
        all.push(issuer.asked.length);
      }
      assert.deepEqual(all, [1, 2, 2, 3]);
      await close();
    },
  );
}
