/**
 * The entries of the outbox that a journal makes and closes with its own, one at a time.
 * The entries of the journal are written here, not by `advance`.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ActorContext } from "../../src/core/operation-contracts.js";
import {
  LEASE_MS,
  type Journal,
  type JournalEntry,
  type RunStatus,
} from "../../src/kernel/index.js";
import {
  storeJournal,
  wakeAfterLease,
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
const lease = { owner: "one", until: 0 };

const asks = (seq: number): JournalEntry => ({
  seq,
  kind: "begin",
  work: { kind: "act", operator: "ask", attempt: 1 },
});
const looks = (seq: number): JournalEntry => ({
  seq,
  kind: "begin",
  work: { kind: "probe", fact: "token" },
  lease,
});
const answers = (seq: number): JournalEntry => ({
  seq,
  kind: "end",
  result: { kind: "act", operator: "ask", outcome: "answered" },
});
const claims = (seq: number): JournalEntry => ({ seq, kind: "claim", lease });

async function hostOf(t: TestContext) {
  const backend = await onSqlite(t);
  let ahead = 0;
  let out: string | undefined;
  const store = around(backend.stores[0], async (name, call) => {
    if (name === out) throw new Error(`The store is out at ${name}`);
    return name === "now" ? Number(await call()) + ahead : call();
  });
  const outbox = async () =>
    (
      await store.transaction((tx) =>
        tx.list<{ status: string }>(tenant, "outbox"),
      )
    ).map(({ value }) => value);
  const owner = { tenant, runId, subjectId };
  const journal = storeJournal(store, owner);
  let calls = 0;
  return {
    journal,
    /** The same journal, for a caller that has nobody woken. */
    silent: storeJournal(store, { tenant, runId }),
    hold: async (of: Journal = journal) => {
      const held = await of.hold?.("caller");
      assert.ok(held?.answering && held.ended);
      return { ...held, answering: held.answering, ended: held.ended };
    },
    another: () => wakeAfterLease(store, owner),
    calls: () => calls,
    wait: (ms: number) => void (ahead += ms),
    pass: (status: RunStatus) =>
      deliverContinuations(
        store,
        actor,
        new Map([
          [
            WAKE_TASK,
            wakeRuns(store, tenant, async () => {
              calls += 1;
              return status;
            }),
          ],
        ]),
      ),
    /** From now on this call of a transaction fails, or none does. */
    outAt: (name?: string) => void (out = name),
    outbox,
    pending: async () =>
      (await outbox()).filter(({ status }) => status === "pending").length,
  };
}

test("whatever opens a run again that was over has it woken", async (t) => {
  for (const opens of [claims, looks, answers]) {
    const h = await hostOf(t);
    await h.journal.append(looks(0));
    const held = await h.hold();
    await held.ended();
    await held.release();
    assert.equal(await h.pending(), 0);
    await h.journal.append(opens(1));
    assert.equal(await h.pending(), 1, opens.name);
    h.wait(LEASE_MS + 1);
    await h.pass(success);
    assert.equal(h.calls(), 1, opens.name);
  }
});

test("a rest that another step does not wait for is no wait, and one that is the next is", async (t) => {
  for (const goesOn of [true, undefined]) {
    const h = await hostOf(t);
    await h.journal.append(looks(0));
    await h.journal.append({
      ...answers(1),
      notBefore: Date.now() + 100 * LEASE_MS,
      ...(goesOn ? { goesOn } : {}),
    } as JournalEntry);
    assert.equal(await h.pending(), 1);
    h.wait(LEASE_MS + 1);
    await h.pass(success);
    assert.equal(h.calls(), goesOn ? 1 : 0);
  }
});

test("each answer of a person has an entry for as long as the journal lacks it", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(asks(0));
  const held = await h.hold();
  for (const seq of [1, 3]) {
    assert.equal(await h.pending(), 0);
    await held.answering();
    await held.answering();
    assert.equal(await h.pending(), 1, `${seq}`);
    await held.journal.append(answers(seq));
    // That of the work which the answer began.
    assert.equal(await h.pending(), 1, `${seq}`);
    await held.journal.append(asks(seq + 1));
  }
  assert.equal(await h.pending(), 0);
  await held.release();
});

test("an answer that comes late leaves the entry that somebody else has made since", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(asks(0));
  const held = await h.hold();
  await held.answering();
  h.wait(LEASE_MS + 1);
  await h.pass(success);
  assert.equal(h.calls(), 1);
  assert.equal(await h.pending(), 0);
  // It takes the place of the one that has been delivered.
  await h.another();
  await held.journal.append(answers(1));
  // Its own, and that of the work.
  assert.equal(await h.pending(), 2);
  await held.release();
});

test("an entry about work that is done does not go on with a run that waits", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(looks(0));
  // Who has nobody woken closes no entry either.
  await h.silent.append(asks(1));
  assert.equal(await h.pending(), 1);
  h.wait(LEASE_MS + 1);
  await h.pass(success);
  assert.equal(h.calls(), 0);
  assert.equal(await h.pending(), 0);
});

test("a run has no entry of its work before its first step", async (t) => {
  const h = await hostOf(t);
  // What the vault had before the run is all that the journal says so far.
  await h.journal.append({
    seq: 0,
    kind: "end",
    result: { kind: "custody", facts: ["token"] },
  });
  assert.equal(await h.pending(), 0);
  await h.journal.append(looks(1));
  assert.equal(await h.pending(), 1);
});

test("work that a caller has nobody woken for has an entry from the next caller on", async (t) => {
  const h = await hostOf(t);
  await h.silent.append(looks(0));
  assert.equal(await h.pending(), 0);
  await h.journal.append(answers(1));
  assert.equal(await h.pending(), 1);
  h.wait(LEASE_MS + 1);
  await h.pass(success);
  assert.equal(h.calls(), 1);
});

test("an entry that is not needed any more still says what it was about", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(looks(0));
  const [made] = await h.outbox();
  assert.equal(made?.status, "pending");
  await h.journal.append(asks(1));
  assert.deepEqual(await h.outbox(), [{ ...made, status: "resolved" }]);
});

test("a store that is out when an entry is closed keeps nothing of the append", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(looks(0));
  const before = await h.outbox();
  h.outAt("claim");
  await assert.rejects(h.journal.append(asks(1)), /The store is out at claim/);
  h.outAt();
  assert.deepEqual(await h.journal.read(), [looks(0)]);
  assert.deepEqual(await h.outbox(), before);
  await h.journal.append(asks(1));
  assert.equal(await h.pending(), 0);
});

test("a store that is out when a person answers is told to the caller", async (t) => {
  const h = await hostOf(t);
  await h.journal.append(asks(0));
  const held = await h.hold();
  h.outAt("put");
  await assert.rejects(held.answering(), /The store is out at put/);
  h.outAt();
  assert.equal(await h.pending(), 0);
  // The same caller may try again.
  await held.answering();
  assert.equal(await h.pending(), 1);
  await held.release();
});

test("an answer to a run that names nobody leaves nothing in the outbox", async (t) => {
  const h = await hostOf(t);
  await h.silent.append(asks(0));
  const held = await h.hold(h.silent);
  await held.answering();
  await held.journal.append(answers(1));
  assert.deepEqual(await h.outbox(), []);
  await held.release();
});
