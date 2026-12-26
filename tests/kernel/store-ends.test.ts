/**
 * What a run has left in its vault once it has ended: the facts it holds, and
 * nothing it only kept there on the way, wherever a process of it died.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  memoryJournal,
  memoryVault,
  type JournalEntry,
} from "../../src/kernel/index.js";
import { handOverAtEveryWrite } from "./world.js";

test("a run that has ended leaves nothing staged, whichever writes its first two processes died at", async () => {
  // The second dies while it finishes or repeats what the first had begun.
  const again = Array.from({ length: 12 }, (_, write) => write);
  await handOverAtEveryWrite(() => {
    const values = new Map<string, unknown>();
    const entries: JournalEntry[] = [];
    return {
      journal: () => memoryJournal(entries),
      vault: () => memoryVault(values),
      mark: "value",
      ended: async (facts) =>
        assert.equal(
          [...values.keys()].filter((name) => !(name in facts)).join(),
          "",
          "left behind",
        ),
    };
  }, again);
});
