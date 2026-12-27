/**
 * That CI explores every flow in the browser, and how long that takes.
 *
 * `scripts/kernel-bombadil.mjs` says what it would explore when it is asked with
 * `--list`: one line of JSON for each exploration, with the `flow`, the `font`
 * and the `seconds` it is given. `--flow <name>` leaves the others out, and
 * `--shard <i>/<n>` takes one part of n. The jobs of the workflow are read as
 * they are written and each is asked for its list.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { FONT_STACKS } from "../../examples/kernel/fonts.js";
import { flows } from "./comes-after.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

interface Exploration {
  readonly flow: string;
  readonly font: string;
  readonly seconds: number;
}

/** What the script would explore if it were run with these arguments. */
function listed(given: readonly string[]): Exploration[] {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      `${root}scripts/kernel-bombadil.mjs`,
      ...given,
      "--list",
    ],
    { cwd: root, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(status, 0, `${given.join(" ")} --list: ${stderr || stdout}`);
  return stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Exploration);
}

const each = ({ flow, font }: Exploration): string => `${flow} in ${font}`;

test("one run of the script explores every flow, every font, and the GitHub App in each font, once", () => {
  const all = listed(["90s"]);
  assert.deepEqual(
    [...new Set(all.map(({ flow }) => flow))].sort(),
    Object.keys(flows).sort(),
  );
  const fonts = Object.keys(FONT_STACKS).sort();
  assert.deepEqual([...new Set(all.map(({ font }) => font))].sort(), fonts);
  assert.deepEqual(
    all
      .filter(({ flow }) => flow === "githubAppAccess")
      .map(({ font }) => font)
      .sort(),
    fonts,
  );
  assert.equal(new Set(all.map(each)).size, all.length);
  assert.ok(all.every(({ seconds }) => seconds === 90));
});

test("the shards of a run are all of it, and nothing twice", () => {
  const whole = listed(["45s"]).map(each).sort();
  for (const count of [2, 5]) {
    const parts = Array.from({ length: count }, (_, index) =>
      listed(["45s", "--shard", `${index + 1}/${count}`]).map(each),
    );
    assert.deepEqual(parts.flat().sort(), whole);
    const sizes = parts.map((part) => part.length);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, sizes.join(", "));
  }
});

test("the script explores one flow when it is told to, in one font or in its own", () => {
  assert.deepEqual(listed(["10s", "wide", "--flow", "apiKey"]), [
    { flow: "apiKey", font: "wide", seconds: 10 },
  ]);
  const [own, ...more] = listed(["10s", "--flow", "apiKey"]);
  assert.equal(own?.flow, "apiKey");
  assert.deepEqual(more, []);
});

interface Job {
  readonly "timeout-minutes"?: number;
  readonly strategy?: {
    readonly matrix?: Readonly<Record<string, readonly unknown[]>>;
  };
  readonly steps?: readonly { readonly run?: string }[];
}

type Row = Readonly<Record<string, unknown>>;

/** The jobs a matrix makes: every combination of its lists, and what it includes. */
function rowsOf({ strategy }: Job): Row[] {
  const { include = [], ...lists } = strategy?.matrix ?? {};
  const product = Object.entries(lists).reduce<Row[]>(
    (rows, [name, values]) =>
      rows.flatMap((row) => values.map((value) => ({ ...row, [name]: value }))),
    [{}],
  );
  return include.length === 0
    ? product
    : [
        ...(Object.keys(lists).length > 0 ? product : []),
        ...(include as Row[]),
      ];
}

/** The most one of the workflow's jobs may take: the limit for every such job. */
const LIMIT = 20 * 60;
/** Checkout, Node, `npm ci` and Chromium. They take between two and three minutes. */
const SETUP = 3 * 60;
/** What Bombadil needs beside the time it is given, with room to spare. */
const AROUND = 5;

test("CI explores every flow for 90 seconds, in jobs of at most 20 minutes each", () => {
  const { jobs } = parse(
    readFileSync(`${root}.github/workflows/verify.yml`, "utf8"),
  ) as { jobs: Record<string, Job> };
  const explored: Exploration[] = [];
  for (const [id, job] of Object.entries(jobs)) {
    const runs = (job.steps ?? []).flatMap(({ run }) =>
      run?.includes("npm run test:bombadil") ? [run] : [],
    );
    if (runs.length === 0) continue;
    assert.ok(
      (job["timeout-minutes"] ?? Infinity) * 60 <= LIMIT,
      `${id} may take longer than 20 minutes`,
    );
    for (const row of rowsOf(job)) {
      let seconds = SETUP;
      for (const run of runs) {
        const [, script, given = ""] =
          /npm run (test:bombadil(?::page)?)(?: -- (.*))?$/m.exec(
            run.replace(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/g, (_, name) =>
              String(row[name as string]),
            ),
          ) ?? [];
        const words = given
          .split(/\s+/)
          .map((word) => word.replace(/["']/g, ""));
        if (script === "test:bombadil:page") {
          seconds += Number.parseInt(words[0] ?? "", 10) + AROUND;
          continue;
        }
        const list = listed(words);
        explored.push(...list);
        for (const one of list) seconds += one.seconds + AROUND;
      }
      assert.ok(
        seconds <= LIMIT,
        `${id} ${JSON.stringify(row)} takes ${(seconds / 60).toFixed(1)} minutes`,
      );
    }
  }
  assert.deepEqual(
    [...new Set(explored.map(({ flow }) => flow))].sort(),
    Object.keys(flows).sort(),
  );
  assert.equal(new Set(explored.map(each)).size, explored.length);
  assert.ok(explored.every(({ seconds }) => seconds === 90));
});
