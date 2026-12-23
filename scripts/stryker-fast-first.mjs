/**
 * Stryker's tap runner, trying the likeliest and cheapest killer first.
 *
 * Stryker runs the test files that cover a mutant one after another and stops
 * at the first that fails. The stock runner takes them in the order the globs
 * returned them, so a mutant killed by a half-second unit file waited for a
 * 92-second end-to-end file that happened to come first. That, not the number
 * of mutants, was most of a 143-minute `schema` job.
 *
 * Only the order changes. Every mutant still runs, a mutant survives only
 * after every file that covers it has passed, and the score is the same.
 */
import {
  createTapTestRunnerFactory,
  strykerPlugins as tapPlugins,
} from "@stryker-mutator/tap-runner";

/**
 * How fast an old kill stops counting. Mutants arrive in source order, so the
 * file that killed the last few is the best guess for the next one.
 */
const DECAY = 0.9;

export class KillOrder {
  #files = new Map();

  #entry(file) {
    let entry = this.#files.get(file);
    if (!entry) {
      entry = { ms: 1000, kills: 0, runs: 0 };
      this.#files.set(file, entry);
    }
    return entry;
  }

  /** What a file costs when it passes, which is what a wrong guess costs. */
  timed(file, ms) {
    this.#entry(file).ms = Math.max(1, ms);
  }

  tried(file, killed) {
    const entry = this.#entry(file);
    entry.runs = entry.runs * DECAY + 1;
    entry.kills = entry.kills * DECAY + (killed ? 1 : 0);
  }

  /** The same files, best expected kills per second first. */
  order(files) {
    const rate = ({ ms, kills, runs }) => (kills + 0.05) / (runs + 1) / ms;
    return files
      .map((file) => ({ file, rate: rate(this.#entry(file)) }))
      .sort((a, b) => b.rate - a.rate)
      .map(({ file }) => file);
  }
}

/**
 * Make a tap runner choose its order from what it has seen so far.
 *
 * The profile's first entry keeps its place. It is the file that ends a mutant
 * which loops for ever by a deadline of its own, within a second. Any other
 * file hangs on such a mutant until Stryker's timeout, which also restarts the
 * runner and so forgets everything it had learned.
 */
export function fastFirst(runner, order = new KillOrder()) {
  const pinned = runner.options?.tap?.testFiles?.[0];
  const runFile = runner.runFile.bind(runner);
  const mutantRun = runner.mutantRun.bind(runner);
  runner.runFile = async (file, options) => {
    const started = performance.now();
    const ran = await runFile(file, options);
    const killed = ran.testResult.failureMessage !== undefined;
    if (!killed) order.timed(file, performance.now() - started);
    if (!options.dryRun) order.tried(file, killed);
    return ran;
  };
  runner.mutantRun = (options) => {
    const files = order.order(options.testFilter ?? runner.testFiles);
    return mutantRun({
      ...options,
      testFilter: [
        ...files.filter((file) => file === pinned),
        ...files.filter((file) => file !== pinned),
      ],
    });
  };
  return runner;
}

const createTapTestRunner = createTapTestRunnerFactory();
function createFastFirstRunner(injector) {
  return fastFirst(createTapTestRunner(injector));
}
createFastFirstRunner.inject = createTapTestRunner.inject;

export const strykerPlugins = [
  { ...tapPlugins[0], name: "tap-fast-first", factory: createFastFirstRunner },
];
