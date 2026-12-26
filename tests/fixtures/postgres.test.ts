/**
 * A test that waits for ever fails in a file that loads tests/fixtures/postgres.ts:
 * what the fixture loads must not end the process with code 0 before it does.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const fixture = new URL("./postgres.ts", import.meta.url).href;

/** Runs a file of one test, which awaits `promise`, beside the fixture. */
function outcome(promise: string) {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  return spawnSync(
    process.execPath,
    [
      "--no-experimental-webstorage",
      "--import=tsx",
      "--test-reporter=tap",
      "--input-type=module",
      "--eval",
      `import test from "node:test";
       import { postgresFixture } from ${JSON.stringify(fixture)};
       test("waits", { timeout: 5_000 }, async () => {
         if (typeof postgresFixture !== "function") throw new Error("No fixture");
         await ${promise};
       });`,
    ],
    { encoding: "utf8", env, timeout: 60_000 },
  );
}

test("a test that never settles fails beside the PostgreSQL fixture", () => {
  const settled = outcome("Promise.resolve()");
  assert.equal(settled.status, 0, settled.stderr);
  assert.match(settled.stdout, /^ok 1 - waits$/m);

  const hanging = outcome("new Promise(() => {})");
  assert.equal(hanging.signal, null, "it was stopped from outside");
  assert.equal(hanging.status, 1, hanging.stdout + hanging.stderr);
  assert.match(hanging.stdout, /^not ok 1 - waits$/m);
});
