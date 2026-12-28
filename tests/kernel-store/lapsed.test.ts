/**
 * As tests/kernel/run-lapsed.test.ts, with the run in a real store: its journal, the
 * lease of it, its vault and what is staged there. A caller dies at each of its
 * transactions, and its lease has ended when the next one comes, hours later.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  everyDeath,
  flows,
  leaving,
  said,
  SOON,
  type Place,
} from "../kernel/lapsing.js";
import { onPostgres, onSqlite } from "./backends.js";
import { leasesEnd } from "./lease-driving.js";
import { storeJournal, storeVault } from "../../src/kernel/store/index.js";

for (const open of [onSqlite, onPostgres]) {
  test(`a token that ended since its caller died, on ${open === onSqlite ? "SQLite" : "PostgreSQL"}`, async (t) => {
    const backend = await open(t);
    let opened = 0;
    /** Every call is made by another process. */
    const store = () => backend.stores[(opened += 1) % 2]!;
    const within =
      (what: string) =>
      (run: string): Place => {
        const id = `${what}-${run}`;
        return {
          journal: () => storeJournal(store(), { tenant: "t", runId: id }),
          vault: () => storeVault(store(), { tenant: "t", vault: id }),
          leaseEnds: () => leasesEnd(backend),
        };
      };

    await t.test("does not end the run", async () => {
      const runs = await everyDeath(within("hours"), { again: [1, 3] });
      for (const name of Object.keys(flows)) {
        assert.ok(leaving(runs, "journaled", name) > 0, name);
        assert.ok(leaving(runs, "all done", name) > 0, name);
        assert.ok(leaving(runs, "over", name) > 0, `${name} never says over`);
        if (name === "a probe") continue;
        assert.ok(leaving(runs, "staged", name) > 0, name);
      }
      const lapsed = runs.filter(({ ended }) => ended.lapsed > 0).length;
      assert.ok(lapsed > 40, `a token ended in ${lapsed} runs only`);
      assert.deepEqual(
        runs.flatMap((run) =>
          run.ended.wrong.map(
            (name) => `${said(run)}: success without a ${name}`,
          ),
        ),
        [],
      );
      for (const run of runs) {
        assert.equal(run.ended.status, "success", said(run));
      }
    });

    await t.test("is taken as it is while it is good", async () => {
      const runs = await everyDeath(within("soon"), { passes: SOON });
      const taken = runs.filter(({ ended: { left } }) =>
        ["staged", "journaled"].includes(left[0]!),
      );
      assert.ok(taken.length > 10, `only ${taken.length} runs`);
      for (const run of taken) {
        const { status, tokens, kept } = run.ended;
        assert.equal(status, "success", said(run));
        assert.equal(tokens.length, 1, said(run));
        assert.deepEqual(kept.token, tokens[0], said(run));
      }
    });
  });
}
