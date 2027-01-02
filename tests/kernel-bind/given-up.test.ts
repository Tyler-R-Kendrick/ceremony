/** What a caller that is given up on may still write of a run: nothing. */
import assert from "node:assert/strict";
import test from "node:test";
import { LeaseLost } from "../../src/kernel/index.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import { asked, open, TENANT } from "./host.js";
import { givenUpOn } from "./person.js";

test("whoever has lost a run writes no entry, also before the next holder has written one", async (t) => {
  const host = open(t);
  const begun = await host.as().begin();
  asked(begun, "registerApp");
  const { runId } = begun;
  const journal = storeJournal(host.store, { tenant: TENANT, runId });
  const before = await journal.read();
  const entry = {
    seq: before.length,
    kind: "claim",
    lease: { owner: "first", until: 0 },
  } as const;

  const first = await journal.hold?.("first");
  assert.ok(first);
  await givenUpOn(host);
  await assert.rejects(first.journal.append(entry), LeaseLost);
  const second = await journal.hold?.("second");
  assert.ok(second);
  await assert.rejects(first.journal.append(entry), LeaseLost);
  assert.deepEqual(await journal.read(), before);

  await second.journal.append(entry);
  assert.deepEqual(await journal.read(), [...before, entry]);
  await first.release();
  await second.renew();
  await second.release();
});
