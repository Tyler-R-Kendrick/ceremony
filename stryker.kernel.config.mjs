import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const base = JSON.parse(
  readFileSync(new URL("./stryker.config.json", import.meta.url), "utf8"),
);

/*
 * Mutation over the kernel.
 *
 * The kernel's tests are mostly properties, and a property that passes
 * whether or not a line is there says nothing about that line. This run
 * mutates the policy, the planner, the runner and the interface prover and
 * requires that at least 80 per cent of the mutants make a kernel test fail.
 *
 * Whole files, not guarded line ranges: every line in these files decides
 * what a ceremony may do or what an interface is proved to show.
 *
 * A mutant that cannot be killed because the mutated program behaves the
 * same as the original is listed with its reason next to the test that
 * would otherwise kill it. It is not excluded here and the threshold is not
 * lowered for it.
 *
 * The kernel tests are pure: no database, network, browser or shared files.
 * That is why this run uses more than one worker where the base runs one.
 *
 * A mutant's test files run one after another until one fails. The files that
 * take a second or two go first, so that most mutants never wait for a long
 * property test. Every file still runs for a mutant none of these kill.
 * `plan-ends` is the very first: it gives a mutant that loops for ever ten
 * seconds, where any other file would hold its worker until Stryker's timeout.
 * `plan-cache` asks the planner about 16,384 sets of facts six times over and
 * is the very last.
 *
 * The tests of `summarize` (model-summar*) are left out while no mutant is made
 * in summarize.ts. They take over four minutes, every job runs them once before
 * its first mutant, and they check the summary against the policy and not the
 * policy. Leaving a test out can only let a mutant live, so it makes the
 * threshold harder to reach and not easier.
 */
const quickFirst = [
  "plan-ends",
  "plan-again",
  "policy",
  "prove",
  "run",
  "run-remains",
  "review",
  "interpreter",
  "model-readers",
  "model-custody",
  "model-late-writes",
  "model-spent-late-writes",
  "values",
  "validators",
];

/*
 * One job has twenty minutes, and the whole profile needs more than an hour, so
 * KERNEL_MUTANTS names a part of the mutants of a file: those made by the
 * mutators below, or "rest" for all others. Stryker reports the mutants of
 * the other parts as ignored and leaves them out of the score, so each part
 * has to reach the threshold by itself.
 *
 * The parts are kinds of mutants and not ranges of lines because `advance` in
 * run.ts and `prove` in prove.ts are each most of their file. Stryker says
 * nothing of a mutant that crosses the edge of a range, and drops it.
 */
const parts = {
  conditions: ["ConditionalExpression"],
  blocks: ["BlockStatement", "EqualityOperator", "LogicalOperator"],
  literals: ["ArrayDeclaration", "StringLiteral"],
};
const named = Object.values(parts).flat();
/** Every other mutator of Stryker's. One missing here runs in every part. */
const others = [
  "ArithmeticOperator",
  "ArrowFunction",
  "AssignmentOperator",
  "BooleanLiteral",
  "CallExpression",
  "MethodExpression",
  "ObjectLiteral",
  "OptionalChaining",
  "Regex",
  "UnaryOperator",
  "UpdateOperator",
];

const part = process.env.KERNEL_MUTANTS;
if (part !== undefined) {
  // A part CI does not run is a part nobody runs.
  const { jobs } = parse(
    readFileSync(
      new URL("./.github/workflows/verify.yml", import.meta.url),
      "utf8",
    ),
  );
  const names = [...Object.keys(parts), "rest"];
  assert.deepEqual(jobs["kernel-mutation"].strategy.matrix.part, names);
  assert.ok(names.includes(part), `KERNEL_MUTANTS is one of ${names}`);
}
const excludedMutations =
  part === undefined
    ? []
    : part === "rest"
      ? named
      : [...named, ...others].filter((name) => !parts[part].includes(name));

export default {
  ...base,
  mutator: { ...base.mutator, excludedMutations },
  concurrency: 4,
  mutate: [
    "src/kernel/policy.ts",
    "src/kernel/plan.ts",
    "src/kernel/run.ts",
    "src/kernel/interface/prove.ts",
    "src/kernel/interface/algebras.ts",
  ],
  tap: {
    ...base.tap,
    testFiles: [
      ...quickFirst.map((name) => `tests/kernel/${name}.test.ts`),
      "tests/kernel/!(plan-cache|model-summar*).test.ts",
      "tests/kernel/plan-cache.test.ts",
    ],
    // Forced to exit, Node sometimes drops the end of what the tests said, and
    // Stryker takes a file that passed for one that failed. Nothing here holds
    // a process open.
    nodeArgs: [
      "--no-experimental-webstorage",
      ...base.tap.nodeArgs.filter((arg) => arg !== "--test-force-exit"),
    ],
  },
  thresholds: { high: 90, low: 80, break: 80 },
  jsonReporter: { fileName: "artifacts/kernel-mutation/mutation.json" },
  htmlReporter: { fileName: "artifacts/kernel-mutation/index.html" },
};
