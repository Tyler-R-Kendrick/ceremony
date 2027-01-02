import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const base = JSON.parse(
  readFileSync(new URL("./stryker.config.json", import.meta.url), "utf8"),
);

/*
 * Mutation over the kernel.
 *
 * The kernel's tests are mostly properties, and a property that passes
 * whether or not a line is there says nothing about that line. This run
 * mutates the policy, the planner, the runner, summaries, the access a flow is
 * asked for and the interface prover, and requires that at least 80 per cent
 * of the mutants make a kernel test fail.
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
 * is the last of the others.
 *
 * The tests of `summarize` (model-summar*) run where a mutant may be made in
 * summarize.ts, and are left out of a job that mutates other files only. They
 * take over four minutes, every job runs its tests once before its first mutant,
 * and they check the summary against the policy and not the policy. Leaving a
 * test out can only let a mutant live, so it makes the threshold harder to reach
 * and not easier. `model-summaries` takes longer than all the rest of them and
 * is the very last where it runs.
 *
 * In the same way the tests of a step's interface (ui, ui-*) run only where a
 * mutant may be made in src/kernel/ui, and ui.test.ts goes first there. Of that
 * directory only agent.ts, which decides what an agent may answer, is mutated:
 * the element in ceremony-step.ts is tested in a browser.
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
 * The parts are kinds of mutants because `advance` in run.ts and `prove` in
 * prove.ts are each most of their file, and Stryker says nothing of a mutant
 * that crosses the edge of a range of lines, and drops it. A kind that is still
 * too much for one job is cut into ranges none of its mutants crosses.
 * verification/kernel/ci.test.ts checks that each mutant is made in one job.
 */
const bodies = ["BlockStatement"];
const comparisons = ["EqualityOperator", "LogicalOperator"];
const parts = {
  conditions: ["ConditionalExpression"],
  bodies,
  comparisons,
  blocks: [...bodies, ...comparisons],
};
const named = ["ConditionalExpression", ...bodies, ...comparisons];
/** Every other mutator of Stryker's. One missing here runs in every part. */
const others = [
  "ArithmeticOperator",
  "ArrayDeclaration",
  "ArrowFunction",
  "AssignmentOperator",
  "BooleanLiteral",
  "CallExpression",
  "MethodExpression",
  "ObjectLiteral",
  "OptionalChaining",
  "Regex",
  "StringLiteral",
  "UnaryOperator",
  "UpdateOperator",
];

/** What `--mutate` names, or undefined for every file of the profile. */
const targets = process.argv
  .flatMap((arg, at, all) =>
    all[at - 1] === "--mutate" || all[at - 1] === "-m"
      ? [arg]
      : arg.startsWith("--mutate=")
        ? [arg.slice("--mutate=".length)]
        : [],
  )
  .at(-1)
  ?.split(",");
/** Left out only when every target is known to be another file. */
const summaries =
  targets?.every((target) =>
    /^src\/kernel\/(?!summarize\.ts)[\w/-]+\.ts(:|$)/.test(target),
  ) !== true;
const interfaces =
  targets?.every((target) =>
    /^src\/kernel\/(?!ui\/)[\w/-]+\.ts(:|$)/.test(target),
  ) !== true;

/**
 * "all" is every mutant of a file or range that is small enough for one job. A
 * mutant of summarize.ts that no quick test kills waits for minutes of model
 * checking, so its jobs are smaller.
 */
const given = process.env.KERNEL_MUTANTS;
const part = given === "all" ? undefined : given;
if (part !== undefined) {
  const names = [...Object.keys(parts), "rest"];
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
  // By default a mutant has one and a half times what its tests take when they
  // run alone. Beside three other workers they take longer, so a mutant that no
  // test kills was reported as timed out, which counts as killed. A file that
  // hangs is stopped by its own limit (scripts/stryker-fast-first.mjs).
  timeoutFactor: 4,
  mutate: [
    "src/kernel/policy.ts",
    "src/kernel/plan.ts",
    "src/kernel/run.ts",
    "src/kernel/summarize.ts",
    "src/kernel/flows/access.ts",
    "src/kernel/interface/prove.ts",
    "src/kernel/interface/algebras.ts",
    "src/kernel/ui/agent.ts",
  ],
  tap: {
    ...base.tap,
    testFiles: [
      ...(interfaces ? ["tests/kernel/ui.test.ts"] : []),
      ...quickFirst.map((name) => `tests/kernel/${name}.test.ts`),
      "tests/kernel/!(plan-cache|model-summar*|ui|ui-*).test.ts",
      ...(interfaces ? ["tests/kernel/ui-*.test.ts"] : []),
      ...(summaries ? ["tests/kernel/model-summary-*.test.ts"] : []),
      "tests/kernel/plan-cache.test.ts",
      ...(summaries ? ["tests/kernel/model-summaries.test.ts"] : []),
    ],
    // Forced to exit, Node sometimes drops the end of what the tests said, and
    // Stryker takes a file that passed for one that failed. Nothing here holds
    // a process open. The compilers it stops are stopped for a forced exit only.
    nodeArgs: [
      "--no-experimental-webstorage",
      ...base.tap.nodeArgs.filter(
        (arg) =>
          arg !== "--test-force-exit" && !arg.startsWith("--no-concurrent-"),
      ),
    ],
  },
  thresholds: { high: 90, low: 80, break: 80 },
  jsonReporter: { fileName: "artifacts/kernel-mutation/mutation.json" },
  htmlReporter: { fileName: "artifacts/kernel-mutation/index.html" },
};
