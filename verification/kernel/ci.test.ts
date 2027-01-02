/**
 * CI runs the kernel's mutation test, whole and with its threshold, in jobs of
 * at most twenty minutes each.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { Instrumenter } from "@stryker-mutator/instrumenter";
import { parse } from "yaml";
import stryker from "../../stryker.kernel.config.mjs";

interface Step {
  readonly run?: string;
  readonly if?: string;
  readonly "continue-on-error"?: unknown;
  readonly env?: Readonly<Record<string, string>>;
}

interface Job {
  readonly "timeout-minutes"?: unknown;
  readonly if?: string;
  readonly "continue-on-error"?: unknown;
  readonly strategy?: {
    readonly "fail-fast"?: boolean;
    readonly matrix?: Record<string, unknown>;
  };
  readonly steps?: readonly Step[];
}

const root = new URL("../../", import.meta.url);
const read = (path: string): string =>
  readFileSync(new URL(path, root), "utf8");
const COMMAND = /\bnpm run test:kernel:mutation\b/;

const profile = stryker as {
  readonly mutate: readonly string[];
  readonly mutator: { readonly excludedMutations: string[] };
  readonly thresholds: { readonly break: number };
};

/** Every combination a job's matrix makes: the rows of `include`, or the product of its lists. */
function combinations(job: Job): Record<string, unknown>[] {
  const { include, exclude, ...lists } = job.strategy?.matrix ?? {};
  assert.equal(exclude, undefined, "a combination is left out");
  let rows: Record<string, unknown>[] = [{}];
  for (const [key, values] of Object.entries(lists)) {
    assert.ok(Array.isArray(values), `matrix.${key} is not a list`);
    rows = rows.flatMap((row) =>
      values.map((value: unknown) => ({ ...row, [key]: value })),
    );
  }
  if (include === undefined) return rows;
  assert.ok(Array.isArray(include), "matrix.include is not a list");
  assert.equal(
    Object.keys(lists).length,
    0,
    "a matrix is either lists or include, so that what it runs can be read",
  );
  return include as Record<string, unknown>[];
}

const fill = (text: string, row: Record<string, unknown>): string =>
  text.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (_, key: string) => {
    assert.ok(key in row, `the matrix has no ${key}`);
    return String(row[key]);
  });

interface MutationJob {
  readonly command: string;
  readonly part: string | undefined;
}

/** Every run of the profile that CI makes. */
function mutationJobs(): MutationJob[] {
  const { jobs } = parse(read(".github/workflows/verify.yml")) as {
    readonly jobs: Record<string, Job>;
  };
  return Object.values(jobs).flatMap((job) =>
    (job.steps ?? [])
      .filter((step) => COMMAND.test(step.run ?? ""))
      .flatMap((step) =>
        combinations(job).map((row) => ({
          command: fill(step.run as string, row),
          part: step.env?.KERNEL_MUTANTS && fill(step.env.KERNEL_MUTANTS, row),
        })),
      ),
  );
}

interface Profile {
  readonly tap: { readonly testFiles: string[] };
  readonly mutator: { readonly excludedMutations: string[] };
}

/** The profile as Stryker reads it when it is given `args`. */
function profileWith(args: readonly string[], part?: string): Profile {
  const { KERNEL_MUTANTS: _, ...env } = process.env;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `const { default: profile } = await import(${JSON.stringify(new URL("stryker.kernel.config.mjs", root))});
       console.log(JSON.stringify(profile));`,
      "stryker",
      ...args,
    ],
    {
      encoding: "utf8",
      env: part === undefined ? env : { ...env, KERNEL_MUTANTS: part },
    },
  );
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout) as Profile;
}

/** The kernel's test files that Stryker runs when it is given `args`. */
const testsWith = (args: readonly string[], part?: string): string[] =>
  globSync(profileWith(args, part).tap.testFiles, { cwd: root }).sort();

const silent = new Proxy({} as ConstructorParameters<typeof Instrumenter>[0], {
  get: () => () => false,
});

/** The mutants Stryker makes in `file`, or in those lines of it alone. */
async function mutantsOf(
  file: string,
  excludedMutations: string[],
  lines?: readonly [number, number],
): Promise<string[]> {
  const mutate = lines === undefined || [
    {
      start: { line: lines[0] - 1, column: 0 },
      end: { line: lines[1] - 1, column: Number.MAX_SAFE_INTEGER },
    },
  ];
  const { mutants } = await new Instrumenter(silent).instrument(
    [{ name: file, content: read(file), mutate }],
    { ignorers: [], excludedMutations, plugins: null },
  );
  return mutants
    .filter(({ status }) => status !== "Ignored")
    .map(({ location: { start, end }, mutatorName, replacement }) =>
      [
        `${file}:${start.line + 1}:${start.column}-${end.line + 1}:${end.column}`,
        mutatorName,
        replacement,
      ].join(" "),
    );
}

test("every mutant of the kernel is made in exactly one CI job", async () => {
  // Stryker drops a mutant that crosses the edge of a range, and says nothing.
  const excluded = new Map<string | undefined, string[]>();
  const made = new Map<string, number>();
  for (const { command, part } of mutationJobs()) {
    const [, file, from, to] =
      command.match(/--mutate "([^":,]+)(?::(\d+)-(\d+))?"$/) ?? [];
    assert.ok(file, command);
    if (!excluded.has(part))
      excluded.set(part, profileWith([], part).mutator.excludedMutations);
    const mutants = await mutantsOf(
      file,
      excluded.get(part) as string[],
      from === undefined ? undefined : [Number(from), Number(to)],
    );
    assert.ok(mutants.length > 0, `${command} (${part}) makes no mutant`);
    for (const each of mutants) made.set(each, (made.get(each) ?? 0) + 1);
  }
  const every = (
    await Promise.all(
      profile.mutate.map((file) =>
        mutantsOf(file, profile.mutator.excludedMutations),
      ),
    )
  ).flat();
  assert.deepEqual(
    {
      lost: every.filter((each) => !made.has(each)),
      twice: [...made].filter(([, times]) => times > 1).map(([each]) => each),
    },
    { lost: [], twice: [] },
  );
});

test("CI mutates every kernel file the profile names, in jobs of at most twenty minutes", () => {
  const { jobs } = parse(read(".github/workflows/verify.yml")) as {
    readonly jobs: Record<string, Job>;
  };
  const found = Object.entries(jobs).filter(([, job]) =>
    job.steps?.some((step) => COMMAND.test(step.run ?? "")),
  );
  assert.ok(found.length > 0, "no CI job runs test:kernel:mutation");

  /** By file: the lines some job mutates. */
  const lines = new Map(
    profile.mutate.map((file) => [
      file,
      new Array<boolean>(read(file).split("\n").length).fill(false),
    ]),
  );
  /** By file and number of shards: the shards some job runs. */
  const shards = new Map<string, Set<number>>();
  const cover = (file: string, from: number, to: number): void => {
    const covered = lines.get(file);
    assert.ok(covered, `CI mutates ${file}, which the profile does not name`);
    covered.fill(true, from - 1, to);
  };

  for (const [name, job] of found) {
    const limit = job["timeout-minutes"];
    assert.ok(
      typeof limit === "number" && limit > 0 && limit <= 20,
      `${name} may run for ${String(limit)} minutes`,
    );
    assert.equal(job.if, undefined, `${name} does not always run`);
    assert.equal(job["continue-on-error"], undefined, `${name} may fail`);
    if (job.strategy !== undefined) {
      assert.equal(job.strategy["fail-fast"], false, `${name} hides results`);
    }
    for (const step of job.steps ?? []) {
      if (!COMMAND.test(step.run ?? "")) continue;
      assert.equal(step.if, undefined);
      assert.equal(step["continue-on-error"], undefined);
      for (const row of combinations(job)) {
        const command = fill(step.run as string, row);
        assert.doesNotMatch(command, /\|\||--(?:break|thresholds|dryRunOnly)/);
        const files = command
          .match(/--mutate[ =]["']?([^"'\s]+)/)?.[1]
          ?.split(",") ?? [...profile.mutate];
        const shard = command.match(/--shard[ =]["']?(\d+)\/(\d+)/);
        for (const each of files) {
          const [, file, from, to] =
            each.match(/^(.*?)(?::(\d+)(?::0)?-(\d+))?$/) ?? [];
          assert.ok(file);
          const whole = lines.get(file)?.length ?? 0;
          if (shard === null) {
            cover(file, Number(from ?? 1), Number(to ?? whole));
            continue;
          }
          const key = `${each}/${shard[2]}`;
          const ran = shards.get(key) ?? new Set<number>();
          shards.set(key, ran.add(Number(shard[1])));
          if (ran.size === Number(shard[2])) {
            cover(file, Number(from ?? 1), Number(to ?? whole));
          }
        }
      }
    }
  }

  assert.deepEqual(
    [...lines]
      .filter(([, covered]) => covered.includes(false))
      .map(
        ([file, covered]) => `${file} from line ${covered.indexOf(false) + 1}`,
      ),
    [],
    "lines no CI job mutates",
  );
});

test("the profile keeps its files and its threshold", () => {
  assert.ok(profile.thresholds.break >= 80);
  for (const file of [
    "src/kernel/policy.ts",
    "src/kernel/plan.ts",
    "src/kernel/run.ts",
    "src/kernel/interface/prove.ts",
    "src/kernel/interface/algebras.ts",
    "src/kernel/flows/access.ts",
    "src/kernel/summarize.ts",
  ]) {
    assert.ok(profile.mutate.includes(file), `${file} is no longer mutated`);
  }
});

test("the tests of summaries run in the jobs that mutate summarize.ts, and in no other", () => {
  const every = globSync("tests/kernel/*.test.ts", { cwd: root }).sort();
  const others = every.filter((file) => !file.includes("/model-summar"));
  assert.ok(every.length > others.length);

  const count = { with: 0, without: 0 };
  for (const { command, part } of mutationJobs()) {
    const target = command.match(/--mutate "([^"]+)"$/)?.[1];
    assert.ok(target, command);
    const summaries = target.startsWith("src/kernel/summarize.ts");
    count[summaries ? "with" : "without"] += 1;
    assert.deepEqual(
      testsWith(["--mutate", target], part),
      summaries ? every : others,
      command,
    );
  }
  assert.ok(count.with > 0 && count.without > 0);

  const [policy, summarize] = ["policy", "summarize"].map(
    (name) => `src/kernel/${name}.ts`,
  );
  for (const args of [
    [],
    [`--mutate=${summarize}`],
    ["-m", `${policy},${summarize}:1-267`],
    ["--mutate", "src/kernel/*.ts"],
  ]) {
    assert.deepEqual(testsWith(args), every, args.join(" "));
  }
  assert.deepEqual(testsWith([`--mutate=${policy}`]), others);
});
