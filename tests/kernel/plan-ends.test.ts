/**
 * Planning, a whole run, the checker and the prover end, seen from outside.
 *
 * A search that never ends blocks the process it is in, and the tests in that
 * process with it, so the work is done once in a process of its own that is
 * given a time limit. Without this file a mutant that loops for ever holds the
 * mutation test for minutes; it is the first file of that profile
 * (stryker.kernel.config.mjs).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  check,
  defineCeremony,
  established,
  fact,
  operator,
  plan,
  type Ceremony,
} from "../../src/kernel/index.js";
import * as flows from "../../src/kernel/flows/index.js";
import { prove } from "../../src/kernel/interface/prove.js";
import { Tape } from "../../src/kernel/interface/tape.js";
import { withStringValues } from "./support.js";
import { runAndCheck } from "./world.js";

const LIMIT_MS = 10_000;
const INSIDE = "CEREMONY_KERNEL_ENDS";

/**
 * Facts that rest on nothing, all wanted, with costs that differ. There are
 * 4,096 sets of them and far more orders to make them in, so a search that
 * takes a set up again for each order does not come back.
 */
const wide = ((): Ceremony => {
  const names = Array.from({ length: 12 }, (_, index) => `f${index}`);
  const facts = names.map((name) => [
    name,
    fact({ description: name, observable: true, discoverable: true }),
  ]);
  const operators = names.map((name, index) => [
    `make-${name}`,
    operator({
      description: name,
      establishes: [name],
      actor: "machine",
      idempotent: true,
      cost: 1 + (index % 4),
      outcomes: { made: established("") },
    }),
  ]);
  return defineCeremony({
    id: "wide",
    title: "wide",
    facts: Object.fromEntries(facts),
    operators: Object.fromEntries(operators),
    goal: names,
  } as never) as unknown as Ceremony;
})();

async function work(): Promise<void> {
  const every = plan(wide.compiled, 0, wide.compiled.allOperators);
  assert.equal(every?.cost, 30);
  assert.equal(every.steps.length, 12);

  const app = flows.githubAppAccess as unknown as Ceremony;
  const { compiled } = app;
  for (let held = 0; held <= compiled.all; held += 1) {
    plan(compiled, held, compiled.allOperators);
  }
  assert.equal(check(app, { faultDepth: 1 }).complete, true);

  for (let seed = 0; seed < 20; seed += 1) {
    const script = Array.from({ length: 200 }, (_, at) => (at + seed) * 7_919);
    await runAndCheck(withStringValues(app), script, []);
  }

  // Never negative, though its bound alone cannot show it near a half.
  const tape = new Tape();
  const shifted = tape.affine(tape.input("x"), 1, -0.5);
  const square = tape.mul(shifted, shifted);
  assert.equal(
    prove(tape, tape.affine(square, 1, 0.01), { x: [0, 1] }).status,
    "proved",
  );
}

if (process.env[INSIDE] === "1") {
  await work();
  process.stdout.write("ended");
} else {
  test("a plan, a run, a check and a proof end within their time", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, [INSIDE]: "1" };
    // The test runner reads the output of a child that has this.
    delete env.NODE_TEST_CONTEXT;
    const { error, status, stdout } = spawnSync(
      process.execPath,
      // A search without end takes memory without end, so that is limited too.
      [
        "--max-old-space-size=512",
        "--import",
        "tsx",
        fileURLToPath(import.meta.url),
      ],
      {
        env,
        timeout: LIMIT_MS,
        killSignal: "SIGKILL",
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    assert.equal(error, undefined, `not done after ${LIMIT_MS} ms`);
    assert.equal(status, 0);
    assert.equal(stdout, "ended");
    await work();
  });
}
