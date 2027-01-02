import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import { parse } from "yaml";
import { captureTapResult } from "../node_modules/@stryker-mutator/tap-runner/dist/src/tap-helper.js";
import { tempTapOutputFileName } from "../node_modules/@stryker-mutator/tap-runner/dist/src/setup/env.cjs";
import { Instrumenter } from "../node_modules/@stryker-mutator/instrumenter/dist/src/index.js";
import { shardRange, withShard } from "../scripts/mutation-shard.js";
import {
  fastFirst,
  fileLimit,
  KillOrder,
  resultOf,
} from "../scripts/stryker-fast-first.mjs";

const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const profile = JSON.parse(read("stryker.config.json"));
const { mutation } = parse(read(".github/workflows/verify.yml")).jobs;
const targets: Array<{ target: string; file: string; shard?: string }> =
  mutation.strategy.matrix.include;

test("no mutation job may take longer than twenty minutes", () => {
  // The limit is the requirement, not an estimate: a job that outgrows it
  // fails, and the answer is another shard, not a bigger number.
  assert.equal(mutation["timeout-minutes"], 20);
  assert.ok(profile.dryRunTimeoutMinutes < 20);
});

test("every sharded target runs all of its shards", () => {
  const files = new Map<string, string[]>();
  for (const { file, shard } of targets)
    files.set(file, [...(files.get(file) ?? []), shard ?? "1/1"]);
  for (const [file, shards] of files) {
    const count = shards.length;
    assert.deepEqual(
      shards.sort(),
      Array.from({ length: count }, (_, at) => `${at + 1}/${count}`).sort(),
      `${file} must run each of its ${count} shards once`,
    );
  }
  assert.equal(
    new Set(targets.map(({ target }) => target)).size,
    targets.length,
  );
});

const silent = new Proxy(
  {},
  { get: () => () => false },
) as ConstructorParameters<typeof Instrumenter>[0];

async function mutantsOf(file: string, range?: string) {
  const [, from, to] = /:(\d+)-(\d+)$/.exec(range ?? "") ?? [];
  // The same conversion Stryker's project reader makes of `file:from-to`.
  const mutate = range
    ? [
        {
          start: { line: Number(from) - 1, column: 0 },
          end: { line: Number(to) - 1, column: Number.MAX_SAFE_INTEGER },
        },
      ]
    : true;
  const { mutants } = await new Instrumenter(silent).instrument(
    [{ name: file, mutate, content: read(file) }],
    { plugins: null, excludedMutations: [], ignorers: [] },
  );
  return mutants.map(({ location, mutatorName, replacement }) =>
    JSON.stringify({ location, mutatorName, replacement }),
  );
}

test("the shards of a file hold every mutant of it, each once", async () => {
  // Stryker drops a mutant that crosses a range's edge without a word, so a
  // bad cut would raise no error and lower no score. It would only stop
  // testing something.
  let sharded = 0;
  for (const file of new Set(targets.map((target) => target.file))) {
    const whole = (await mutantsOf(file)).sort();
    assert.ok(whole.length > 0);
    const configured = targets.filter((target) => target.file === file).length;
    for (const count of new Set([configured, 2, 3])) {
      const parts: string[] = [];
      try {
        for (let index = 1; index <= count; index++)
          parts.push(
            ...(await mutantsOf(
              file,
              shardRange(file, index, count, read(file)),
            )),
          );
      } catch (error) {
        // A file of a few statements has no third shard. One CI asks for must.
        assert.notEqual(count, configured, String(error));
        assert.match(String(error), /cannot be cut into/);
        continue;
      }
      assert.deepEqual(parts.sort(), whole, `${file} in ${count}`);
      if (count > 1) sharded++;
    }
  }
  assert.ok(sharded >= 10, `only ${sharded} ways of sharding were compared`);
});

test("shards cover every line once and never cut a statement", () => {
  const statement = fc.constantFrom(
    "const a = 1;",
    "const b = {\n  c: 1,\n  d: 2,\n};",
    "function e() {\n  return 1;\n}",
    "const f = 1; const g = {\n  h: 1,\n};",
    "// a comment\n",
  );
  fc.assert(
    fc.property(
      fc.array(statement, { minLength: 1, maxLength: 20 }),
      fc.integer({ min: 1, max: 5 }),
      (statements, count) => {
        const text = statements.join("\n");
        const ranges: number[][] = [];
        try {
          for (let index = 1; index <= count; index++)
            ranges.push(
              shardRange("x.ts", index, count, text)
                .slice("x.ts:".length)
                .split("-")
                .map(Number),
            );
        } catch (error) {
          assert.match(String(error), /cannot be cut into/);
          return;
        }
        assert.equal(ranges[0]?.[0], 1);
        assert.equal(ranges.at(-1)?.[1], text.split("\n").length);
        const lines = text.split("\n");
        ranges.forEach(([from, to], at) => {
          if (at) assert.equal(from, ranges[at - 1]![1]! + 1);
          // Balanced braces on both sides mean no statement was cut.
          const part = lines.slice(from! - 1, to).join("\n");
          assert.equal(part.split("{").length, part.split("}").length);
        });
      },
    ),
  );
});

test("--shard becomes a range, and a malformed one is refused", () => {
  assert.deepEqual(withShard(["--mutate", "a.ts"]), ["--mutate", "a.ts"]);
  const file = "src/core/schema.ts";
  assert.deepEqual(withShard(["--mutate", file, "--shard", "2/3"]), [
    "--mutate",
    shardRange(file, 2, 3),
  ]);
  for (const bad of ["0/3", "4/3", "x", ""])
    assert.throws(() => withShard(["--mutate", file, "--shard", bad]));
  assert.throws(() => withShard(["--shard", "1/2"]));
});

test("the order is always the same files, whatever has been seen", () => {
  const file = fc.constantFrom("a", "b", "c", "d", "e");
  fc.assert(
    fc.property(
      fc.array(fc.tuple(file, fc.nat(100_000), fc.boolean())),
      fc.uniqueArray(file),
      (seen, files) => {
        const order = new KillOrder();
        for (const [name, ms, killed] of seen) {
          order.timed(name, ms);
          order.tried(name, killed);
        }
        assert.deepEqual(order.order(files).sort(), [...files].sort());
      },
    ),
  );
});

function fakeRunner(killers: Record<string, string>) {
  const ran: string[] = [];
  return {
    ran,
    testFiles: ["slow", "quick", "other"],
    async runFile(
      file: string,
      options: { activeMutant?: string; dryRun?: boolean },
    ) {
      ran.push(file);
      if (file === "slow") await new Promise((done) => setTimeout(done, 30));
      const failed = killers[options.activeMutant ?? ""] === file;
      return { testResult: failed ? { failureMessage: "killed" } : {} };
    },
    async mutantRun(options: {
      activeMutant: string;
      testFilter?: string[] | undefined;
    }) {
      for (const file of options.testFilter ?? this.testFiles)
        if (
          (await this.runFile(file, options)).testResult.failureMessage !==
          undefined
        )
          return "killed";
      return "survived";
    },
  };
}

test("a quick file that kills runs before a slow one, and a survivor runs them all", async () => {
  const fake = fakeRunner({ one: "quick", two: "quick", three: "slow" });
  const runner = fastFirst(fake);
  for (const file of fake.testFiles)
    await runner.runFile(file, { dryRun: true });
  const run = async (activeMutant: string, testFilter?: string[]) => {
    fake.ran.length = 0;
    const verdict = await runner.mutantRun({ activeMutant, testFilter });
    return { verdict, ran: [...fake.ran] };
  };
  await run("one");
  assert.deepEqual(await run("two"), { verdict: "killed", ran: ["quick"] });
  const slow = await run("three");
  assert.equal(slow.verdict, "killed");
  assert.equal(slow.ran.at(-1), "slow");
  const survivor = await run("none");
  assert.equal(survivor.verdict, "survived");
  assert.deepEqual(survivor.ran.sort(), ["other", "quick", "slow"]);
  assert.deepEqual((await run("none", ["other"])).ran, ["other"]);
});

test("the file that ends an endless mutant keeps its first place", async () => {
  const fake = Object.assign(fakeRunner({ one: "quick", two: "quick" }), {
    options: { tap: { testFiles: ["slow", "*"] } },
  });
  const runner = fastFirst(fake);
  await runner.mutantRun({ activeMutant: "one" });
  fake.ran.length = 0;
  await runner.mutantRun({ activeMutant: "two" });
  assert.deepEqual(fake.ran, ["slow", "quick"]);
  fake.ran.length = 0;
  // Only where it covers the mutant: a filter that leaves it out stays so.
  await runner.mutantRun({
    activeMutant: "two",
    testFilter: ["other", "quick"],
  });
  assert.deepEqual(fake.ran, ["quick"]);
});

/** A tap runner whose test files are real processes; "loop.js" never ends. */
function processRunner(directory: string) {
  const ran: string[] = [];
  return {
    ran,
    testFiles: ["quick.js", "loop.js", "last.js"],
    async runFile(file: string, options: { activeMutant?: string }) {
      ran.push(file);
      const child = childProcess.spawn(process.execPath, [
        "--eval",
        file === "loop.js" && options.activeMutant === "endless"
          ? "for (;;);"
          : "",
      ]);
      const [status] = await once(child, "exit");
      if (status !== 0) throw new Error("the file left no result");
      return { testResult: {} };
    },
    async dryRun(options: object) {
      for (const file of this.testFiles) await this.runFile(file, options);
      return { status: "complete" };
    },
    async mutantRun(options: {
      activeMutant: string;
      testFilter?: string[] | undefined;
    }): Promise<{ status: string }> {
      try {
        for (const file of options.testFilter ?? this.testFiles)
          await this.runFile(file, options);
      } catch {
        return { status: "error" };
      }
      return { status: "survived" };
    },
    limits: { directory, slackMs: 300 },
  };
}

test("a file that hangs on a mutant is stopped by its own time, not by that of all files", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fast-first-"));
  try {
    const spawn = childProcess.spawn;
    const first = processRunner(directory);
    await fastFirst(first, new KillOrder(), first.limits).dryRun({});

    // Another worker, which made no dry run, reads what the first one measured.
    const fake = processRunner(directory);
    const runner = fastFirst(fake, new KillOrder(), fake.limits);
    const started = performance.now();
    const { status } = await runner.mutantRun({ activeMutant: "endless" });
    assert.equal(status, "timeout");
    assert.ok(performance.now() - started < 20_000);
    assert.equal(fake.ran.at(-1), "loop.js");

    // The next mutant is not blamed for it, and runs every file.
    fake.ran.length = 0;
    assert.deepEqual(await runner.mutantRun({ activeMutant: "none" }), {
      status: "survived",
    });
    assert.deepEqual(fake.ran.sort(), ["last.js", "loop.js", "quick.js"]);
    assert.equal(childProcess.spawn, spawn);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

/**
 * The tap runner's own way to wait for a file, on processes that say one thing
 * and then never exit, or never reach their end.
 */
function tapRunner(directory: string, script: string) {
  return {
    testFiles: ["the.test.js"],
    async runFile(_file: string, _options: object) {
      const child = childProcess.spawn(process.execPath, ["--eval", script], {
        cwd: directory,
      });
      const { result, failedTests } = await captureTapResult(child, false);
      return {
        testResult:
          result.ok && !failedTests.length ? {} : { failureMessage: "failed" },
      };
    },
    async dryRun(options: object) {
      const ran = [];
      for (const file of this.testFiles)
        ran.push(await this.runFile(file, options));
      return ran;
    },
    async mutantRun(_options: object) {},
  };
}
const stands = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);";
/** Stands still where Node does: after the hook of the tap runner has run. */
const neverExits = (said: string) =>
  `process.on("exit", () => {
     require("node:fs").writeFileSync("stryker-output-" + process.pid + ".json", "{}");
     ${stands}
   });
   require("node:fs").writeSync(1, ${JSON.stringify(said)});`;

test("a file that is done and does not exit keeps its result, good or bad", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fast-first-"));
  try {
    const run = (said: string) => {
      const fake = tapRunner(directory, neverExits(said));
      return fastFirst(fake, new KillOrder(), {
        directory,
        exitMs: 200,
        dryRunMs: 20_000,
      }).dryRun({});
    };
    assert.deepEqual(await run("TAP version 13\nok 1 - a\n1..1\n"), [
      { testResult: {} },
    ]);
    const failed = { testResult: { failureMessage: "failed" } };
    assert.deepEqual(await run("TAP version 13\nnot ok 1 - a\n1..1\n"), [
      failed,
    ]);
    // Cut short: a test that was promised never reported.
    assert.deepEqual(await run("TAP version 13\n1..2\nok 1 - a\n"), [failed]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("the name of that result is the tap runner's", () => {
  assert.equal(resultOf(7), tempTapOutputFileName(7));
});

test("a file that hangs in the dry run ends it, and is named", async () => {
  const directory = mkdtempSync(join(tmpdir(), "fast-first-"));
  try {
    const runner = fastFirst(tapRunner(directory, stands), new KillOrder(), {
      directory,
      dryRunMs: 500,
    });
    const started = performance.now();
    await assert.rejects(runner.dryRun({}), {
      message: "the.test.js was not done after 500 ms",
    });
    assert.ok(performance.now() - started < 20_000);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("a file is given four times what it took without a mutant, and more", () => {
  fc.assert(
    fc.property(fc.nat(600_000), (ms) => {
      assert.ok(fileLimit(ms) >= 4 * ms + 10_000);
    }),
  );
  assert.equal(fileLimit(undefined), undefined);
});
