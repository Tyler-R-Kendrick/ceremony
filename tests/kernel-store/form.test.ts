/** The form a journal is kept in: one this version does not know is refused. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JournalConflict, type JournalEntry } from "../../src/kernel/index.js";
import { storeJournal } from "../../src/kernel/store/index.js";
import {
  SQLiteCeremonyStore,
  type RecordKey,
} from "../../src/server/persistence/index.js";

test("a journal in a form this version lacks is neither read nor replaced", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ceremony-journal-form-"));
  const store = new SQLiteCeremonyStore(join(directory, "store.sqlite"), {
    current: "first",
    keys: { first: randomBytes(32) },
  });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const entry: JournalEntry = {
    seq: 0,
    kind: "claim",
    lease: { owner: "one", until: 1_700_000_060_000 },
  };
  const journal = storeJournal(store, { tenant: "tenant", runId: "run" });
  await journal.append(entry);

  // The journal's own record, but for the version of its form.
  const key: RecordKey = {
    tenant: "tenant",
    kind: "kernel-journal",
    id: "run",
  };
  const stored = () => store.transaction((tx) => tx.get<object>(key));
  const before = await stored();
  assert.ok(before);
  await store.transaction((tx) =>
    tx.put(key, { ...before.value, schemaVersion: 2 }, before.revision),
  );
  const changed = await stored();

  const refused = (error: unknown) =>
    error instanceof Error && !(error instanceof JournalConflict);
  await assert.rejects(journal.read(), refused);
  for (const seq of [0, 1]) {
    await assert.rejects(journal.append({ ...entry, seq }), refused);
  }
  assert.deepEqual(await stored(), changed);
});
