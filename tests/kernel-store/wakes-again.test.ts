/**
 * What the outbox holds for a run between two passes: one entry for its moment,
 * and one more for as long as a pass has left something to be done. Here `go`
 * only answers, so a test says what became of the run.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  LEASE_MS,
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import {
  storeJournal,
  wakeRuns,
  WAKE_TASK,
} from "../../src/kernel/store/index.js";
import { deliverContinuations } from "../../src/server/commands.js";
import { around, onSqlite } from "./backends.js";
import { success } from "./lease-driving.js";

const tenant = "tenant";
const runId = "run";
const subjectId = "subject";
const actor: ActorContext = {
  tenantId: tenant,
  subjectId,
  sessionId: "outbox",
  actorKind: "system",
  capabilities: ["executor"],
};
const busy: RunStatus = { status: "busy", until: 0 };

async function hostOf(t: test.TestContext) {
  const backend = await onSqlite(t);
  let ahead = 0;
  const store = around(backend.stores[0], async (name, call) =>
    name === "now" ? Number(await call()) + ahead : call(),
  );
  const journal = storeJournal(store, { tenant, runId, subjectId });
  const closesAt = Date.now() - 1;
  const opened: JournalEntry = {
    seq: 0,
    kind: "begin",
    work: { kind: "act", operator: "ask", attempt: 1 },
    closesAt,
  };
  await journal.append(opened);
  let calls = 0;
  const wake = (go: () => Promise<RunStatus>) =>
    wakeRuns(store, tenant, () => {
      calls += 1;
      return go();
    });
  return {
    closesAt,
    journal,
    wake,
    calls: () => calls,
    wait: (ms: number) => void (ahead += ms),
    pass: (go: () => Promise<RunStatus>) =>
      deliverContinuations(store, actor, new Map([[WAKE_TASK, wake(go)]])),
    /**
     * The person's step is over, and the run goes on. `by` is the journal of a caller
     * that knows no subject: the work it begins has no entry in the outbox, as with a
     * version of this package from before there was one.
     */
    leave: (by: "this version" | "one without entries" = "this version") =>
      (by === "this version"
        ? journal
        : storeJournal(store, { tenant, runId })
      ).append({
        seq: 1,
        kind: "end",
        result: { kind: "act", operator: "ask", outcome: "expired" },
      }),
    entries: () =>
      store.transaction((tx) =>
        tx.list<{ status: string; dueAt: number }>(tenant, "outbox"),
      ),
    pending: async () =>
      (
        await store.transaction((tx) =>
          tx.list<{ status: string }>(tenant, "outbox"),
        )
      ).filter(({ value }) => value.status === "pending").length,
  };
}

test("a run that cannot be gone on with has one entry, however often it is tried", async (t) => {
  const h = await hostOf(t);
  for (let times = 1; times <= 5; times += 1) {
    await assert.rejects(
      h.pass(async () => {
        throw new Error("no adapters");
      }),
      /no adapters/,
    );
    assert.equal(h.calls(), times);
    assert.equal(await h.pending(), 1);
    h.wait(LEASE_MS + 1);
  }
  await h.pass(async () => success);
  assert.equal(h.calls(), 6);
  assert.equal(await h.pending(), 0);
});

test("a run that is busy is tried once in each lease", async (t) => {
  const h = await hostOf(t);
  for (let times = 1; times <= 4; times += 1) {
    await h.pass(async () => busy);
    await h.pass(async () => busy);
    assert.equal(h.calls(), times);
    assert.equal(await h.pending(), 1);
    h.wait(LEASE_MS + 1);
  }
  await h.pass(async () => success);
  assert.equal(await h.pending(), 0);
});

test("a run whose clock is behind is tried until its moment has come", async (t) => {
  const h = await hostOf(t);
  const asked = { status: "waiting", wakeAt: h.closesAt } as const;
  for (let times = 1; times <= 3; times += 1) {
    await h.pass(async () => asked);
    assert.equal(await h.pending(), 1);
    h.wait(LEASE_MS + 1);
  }
  // It waits for another moment now, which has an entry of its own.
  await h.pass(async () => ({ ...asked, wakeAt: h.closesAt + 1 }));
  assert.equal(await h.pending(), 0);
});

test("a call that failed in the middle of the work is made up for", async (t) => {
  const h = await hostOf(t);
  await assert.rejects(
    h.pass(async () => {
      await h.leave();
      throw new Error("the vault is gone");
    }),
    /the vault is gone/,
  );
  // The first entry is about a request that is closed by now.
  await h.pass(async () => assert.fail("it was tried at once"));
  // Its own, and what the run may have for the work it is in the middle of.
  assert.ok([1, 2].includes(await h.pending()));
  h.wait(LEASE_MS + 1);
  await h.pass(async () => success);
  assert.ok([2, 3].includes(h.calls()));
  assert.equal(await h.pending(), 0);
});

test("a call that failed in the middle of work that has no entry is made up for by the pass's own", async (t) => {
  const h = await hostOf(t);
  await assert.rejects(
    h.pass(async () => {
      await h.leave("one without entries");
      throw new Error("the vault is gone");
    }),
    /the vault is gone/,
  );
  // The first entry, about a request that is closed by now, and the pass's own.
  assert.equal(await h.pending(), 2);
  await h.pass(async () => assert.fail("it was tried at once"));
  assert.equal(await h.pending(), 1);
  h.wait(LEASE_MS + 1);
  await h.pass(async () => success);
  assert.equal(h.calls(), 2);
  assert.equal(await h.pending(), 0);
});

/*
 * A caller that finds what a dead one has left takes it over, and says so in the
 * journal. The run still rests, and nothing but the entry of its moment wakes it.
 */
for (const named of ["a deadline", "a rest"]) {
  test(`a run whose leavings were taken over after it named ${named} is still woken`, async (t) => {
    const h = await hostOf(t);
    let seq = 1;
    if (named === "a rest") {
      await h.leave();
      await h.journal.append({
        seq: 2,
        kind: "begin",
        work: { kind: "act", operator: "fetch", attempt: 1 },
        lease: { owner: "one", until: h.closesAt },
      });
      await h.journal.append({
        seq: 3,
        kind: "end",
        result: { kind: "act", operator: "fetch", outcome: "slow" },
        notBefore: h.closesAt,
      });
      seq = 4;
    }
    const lease = { owner: "two", until: h.closesAt + LEASE_MS };
    await h.journal.append({ seq, kind: "claim", lease });
    await h.journal.append({ seq: seq + 1, kind: "claim", lease });
    await h.pass(async () => success);
    assert.equal(h.calls(), 1);
    assert.equal(await h.pending(), 0);
  });
}

test("a delivery that is early, or comes twice, does nothing by itself", async (t) => {
  const h = await hostOf(t);
  const wake = h.wake(async () => busy);
  const [first] = await h.entries();
  assert.ok(first);
  await h.pass(async () => busy);
  assert.equal(h.calls(), 1);
  await wake({ runId, deliveryId: first.id });
  assert.equal(h.calls(), 1, "it was delivered already");
  const next = (await h.entries()).find(
    ({ value }) => value.status === "pending",
  );
  assert.ok(next);
  await wake({ runId, deliveryId: next.id });
  assert.equal(h.calls(), 1, "it is not due yet");
  h.wait(LEASE_MS + 1);
  await wake({ runId, deliveryId: next.id });
  assert.equal(h.calls(), 2);
});
