/**
 * Stryker's tap runner, trying the likeliest and cheapest killer first.
 *
 * Stryker runs the test files that cover a mutant one after another and stops
 * at the first that fails. The stock runner takes them in the order the globs
 * returned them, so a mutant killed by a half-second unit file waited for a
 * 92-second end-to-end file that happened to come first. That, not the number
 * of mutants, was most of a 143-minute `schema` job.
 *
 * A mutant that loops for ever hangs the first file that reaches it. Stryker
 * allows it one and a half times what all files that cover it take together:
 * three minutes for src/kernel/run.ts, where the file that hangs is done in
 * seconds without the mutant. So each file also has a limit of its own.
 *
 * A process can also stand still on its way out, with every test done and said
 * (nodejs/node#64274 is one way). It is ended and its result is kept.
 *
 * Every mutant still runs, and a mutant survives only after every file that
 * covers it has passed.
 */
import childProcess from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/** Workers share their working directory, and only one makes the dry run. */
const TIMES = ".stryker-file-times.json";

/** Other mutants run beside a file, which they did not in the dry run. */
const TIMES_AS_LONG = 4;
const SLACK_MS = 10_000;

/**
 * How long a file may take on a mutant, by what it took without one. A file
 * nobody has timed has no limit but Stryker's.
 */
export function fileLimit(ms, slackMs = SLACK_MS) {
  return ms === undefined ? undefined : TIMES_AS_LONG * ms + slackMs;
}

/**
 * How long a file may take in the dry run. A test is ended after five minutes
 * (`--test-timeout`), so a file that is not done by now stands still outside
 * its tests. Without this limit it held the dry run for all of its twelve
 * minutes, and nothing said which file it was.
 */
const DRY_RUN_MS = 360_000;

/** How long a process may take to exit once it has left its result. */
const EXIT_MS = 20_000;

/** What the tap runner's hook writes when a process exits, its last act. */
export const resultOf = (pid) => `stryker-output-${pid}.json`;

/**
 * End a process that left its result and does not exit. What it said of its
 * tests and the lines it covered are both there by then, so this counts as the
 * exit it did not make. A test that failed, or a report cut short, still fails.
 */
function endAfterResult(child, directory, exitMs) {
  const result = join(directory, resultOf(child.pid));
  let since;
  const timer = setInterval(() => {
    if (!existsSync(result)) return;
    since ??= performance.now();
    if (performance.now() - since < exitMs) return;
    clearInterval(timer);
    const { emit } = child;
    child.emit = (event, ...args) =>
      emit.call(child, event, ...(event === "exit" ? [0, null] : args));
    child.kill("SIGKILL");
  }, exitMs / 20);
  child.once("exit", () => clearInterval(timer));
}

/**
 * Make a tap runner choose its order from what it has seen so far, and stop a
 * file that hangs.
 *
 * The profile's first entry keeps its place. It is the file that ends a mutant
 * which loops for ever by a deadline of its own, within seconds, and it is not
 * stopped here: it runs its work in a process that would outlive it.
 */
export function fastFirst(
  runner,
  order = new KillOrder(),
  {
    directory = process.cwd(),
    slackMs = SLACK_MS,
    dryRunMs = DRY_RUN_MS,
    exitMs = EXIT_MS,
  } = {},
) {
  const pinned = runner.options?.tap?.testFiles?.[0];
  const runFile = runner.runFile.bind(runner);
  const mutantRun = runner.mutantRun.bind(runner);
  const dryRun = runner.dryRun?.bind(runner);
  /** By file, the milliseconds of the dry run. */
  let times;
  let measured;
  let hung;

  /** Start a file, and kill its process when its limit is over. */
  const runWithin = (file, options) => {
    const limit = measured
      ? dryRunMs
      : file === pinned
        ? undefined
        : fileLimit(times?.[file], slackMs);
    const { spawn } = childProcess;
    let child;
    childProcess.spawn = (...args) => (child = spawn(...args));
    let running;
    try {
      // The process is started before this returns.
      running = runFile(file, options);
    } finally {
      childProcess.spawn = spawn;
    }
    if (child) endAfterResult(child, directory, exitMs);
    if (limit === undefined) return running;
    const timer = setTimeout(() => {
      hung = `${file} was not done after ${limit} ms`;
      child?.kill("SIGKILL");
    }, limit);
    return running.finally(() => clearTimeout(timer));
  };

  runner.runFile = async (file, options) => {
    const started = performance.now();
    let ran;
    try {
      ran = await runWithin(file, options);
    } catch (error) {
      // The next mutant may well loop in the same place.
      if (hung === undefined) throw error;
      if (measured) throw new Error(hung, { cause: error });
      order.tried(file, true);
      throw error;
    }
    const killed = ran.testResult.failureMessage !== undefined;
    const ms = performance.now() - started;
    if (measured) measured[file] = Math.ceil(ms);
    if (!killed) order.timed(file, ms);
    if (!options.dryRun) order.tried(file, killed);
    return ran;
  };
  if (dryRun)
    runner.dryRun = async (options) => {
      measured = {};
      hung = undefined;
      try {
        const result = await dryRun(options);
        writeFileSync(join(directory, TIMES), JSON.stringify(measured));
        return result;
      } finally {
        measured = undefined;
      }
    };
  runner.mutantRun = async (options) => {
    if (times === undefined) {
      times = readTimes(directory);
      for (const [file, ms] of Object.entries(times)) order.timed(file, ms);
    }
    const files = order.order(options.testFilter ?? runner.testFiles);
    hung = undefined;
    const result = await mutantRun({
      ...options,
      testFilter: [
        ...files.filter((file) => file === pinned),
        ...files.filter((file) => file !== pinned),
      ],
    });
    // A killed process leaves no result, which the tap runner calls an error.
    return hung === undefined ? result : { status: "timeout", reason: hung };
  };
  return runner;
}

function readTimes(directory) {
  try {
    return JSON.parse(readFileSync(join(directory, TIMES), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

const createTapTestRunner = createTapTestRunnerFactory();
function createFastFirstRunner(injector) {
  return fastFirst(createTapTestRunner(injector));
}
createFastFirstRunner.inject = createTapTestRunner.inject;

export const strykerPlugins = [
  { ...tapPlugins[0], name: "tap-fast-first", factory: createFastFirstRunner },
];
