/**
 * CI runs the kernel's mutation test, whole and with its threshold, in jobs of
 * at most twenty minutes each.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import stryker from "../../stryker.kernel.config.mjs";

interface Step {
  readonly run?: string;
  readonly if?: string;
  readonly "continue-on-error"?: unknown;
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
  ]) {
    assert.ok(profile.mutate.includes(file), `${file} is no longer mutated`);
  }
});
