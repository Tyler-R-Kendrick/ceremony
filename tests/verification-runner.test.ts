import assert from "node:assert/strict";
import test from "node:test";
import {
  summarizeStage,
  requiredStages,
  selectStages,
  coverageTotals,
  failedTestFiles,
  failedTestNames,
  failureReasons,
  failureSites,
  failedBrowserTests,
} from "../scripts/verification-summary.js";
import {
  browserVersions,
  profileFingerprint,
} from "../scripts/verification-metadata.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { parse } from "yaml";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

test("OPS: failed test diagnostics retain only known inventory names", () => {
  const inventory = ["tests/one.test.ts", "tests/nested/two.test.ts"];
  const output = [
    "test at tests/one.test.ts:12:3",
    "private-provider-error password=synthetic-secret",
    "  location: '/private-user/checkout/tests/nested/two.test.ts:2:8'",
    "test at tests/private-secret.test.ts:1:1",
    "test at tests/one.test.ts:13:1",
    "test at tests/one.test.ts:12:3 private-secret",
    "provider says test at tests/one.test.ts:12:3",
  ].join("\n");
  assert.deepEqual(failedTestFiles(output, inventory), inventory);
  assert.deepEqual(failedTestFiles(output, []), []);
  assert.deepEqual(failedTestFiles("private-provider-error", inventory), []);
  assert.deepEqual(
    failedTestFiles(
      "\u001b[31mtest at tests/one.test.ts:1:2\u001b[0m",
      inventory,
    ),
    [inventory[0]],
  );
});

test("OPS: actual Node assertion failures identify a file without retaining diagnostics", () => {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const fixture = "tests/fixtures/runner-sentinel.ts";
  for (const reporter of ["spec", "tap"]) {
    const result = spawnSync(
      process.execPath,
      [
        "--no-experimental-webstorage",
        "--import",
        "tsx",
        "--test",
        `--test-reporter=${reporter}`,
        fixture,
      ],
      { encoding: "utf8", env: environment, timeout: 15_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /CEREMONY_EXPECTED_ASSERTION_FAILURE/);
    assert.deepEqual(failedTestFiles(result.stdout, [fixture]), [fixture]);
  }
});

test("OPS: a failed case is named from the inventory, never quoted from output", () => {
  const inventory = [
    "AUTH-COMBINED: a combined form logs the expected account in",
    "LIFE-RETURN: the session still works after the call returns",
  ];
  const output = [
    "    not ok 1 - AUTH-COMBINED: a combined form logs the expected account in",
    "      error: |-",
    "        password=synthetic-secret refused by https://provider.invalid",
    "    not ok 2 - a case name no file in this repository authors",
    "\u2716 LIFE-RETURN: the session still works after the call returns (1640.635375ms)",
  ].join("\n");
  // Both reporters are read, and only names the inventory already holds come
  // back — the unlisted one on the same line shape is dropped with the rest.
  assert.deepEqual(failedTestNames(output, inventory), inventory);
  assert.deepEqual(failedTestNames(output, []), []);
  assert.equal(
    failedTestNames(output, inventory).join("\n"),
    inventory.join("\n"),
  );
  // A passing case is not a failing one, whatever its name.
  assert.deepEqual(failedTestNames(`ok 1 - ${inventory[0]}`, inventory), []);
  assert.deepEqual(
    failedTestNames(`\u001b[31mnot ok 1 - ${inventory[1]}\u001b[0m`, inventory),
    [inventory[1]],
  );
});

test("OPS: a failure says where and of which kind it was, and quotes nothing", () => {
  const inventory = ["tests/one.test.ts", "tests/nested/two.test.ts"];
  const output = [
    "test at tests/one.test.ts:12:3",
    "  AssertionError [ERR_ASSERTION]: password=synthetic-secret",
    "      at TestContext.<anonymous> (/private-user/checkout/tests/one.test.ts:14:5)",
    "      at async file:///private-user/checkout/tests/nested/two.test.ts:2:8",
    "      at helper (/private-user/checkout/tests/private-secret.ts:1:1)",
    "      at TestContext.<anonymous> (/private-user/checkout/tests/one.test.ts:14:5)",
    "  page.evaluate: Target page, context or browser has been closed",
    "    name: 'PrivateSecretError',",
  ].join("\n");
  assert.deepEqual(failureSites(output, inventory), [
    "tests/one.test.ts:12:3",
    "tests/one.test.ts:14:5",
    "tests/nested/two.test.ts:2:8",
  ]);
  assert.deepEqual(failureSites(output, []), []);
  assert.deepEqual(failureReasons(output), [
    "assertion failed",
    "browser closed",
  ]);
  assert.deepEqual(failureReasons("password=synthetic-secret"), []);
  // What passing tests printed before the list of failures is no failure.
  const passed = "at helper (tests/one.test.ts:99:1) TimeoutError\n";
  const failed = `${passed}\u2716 failing tests:\n${output}`;
  assert.deepEqual(
    failureSites(failed, inventory),
    failureSites(output, inventory),
  );
  assert.deepEqual(failureReasons(failed), failureReasons(output));
  // A failure that repeats itself does not fill the record.
  const many = Array.from(
    { length: 100 },
    (_, line) => `test at tests/one.test.ts:${line + 1}:1`,
  ).join("\n");
  assert.equal(failureSites(many, inventory).length, 20);
});

test("OPS: an actual failure of each kind is told apart, with either reporter", async (t) => {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const directory = await mkdtemp(join(tmpdir(), "failure-kinds-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cases = {
    "assertion failed": `assert.equal("synthetic-secret-a", "synthetic-secret-b");`,
    "wait timed out": `throw Object.assign(new Error("synthetic-secret"), { name: "TimeoutError" });`,
    "test timed out": `await new Promise((done) => setTimeout(done, 5_000));`,
    "browser closed": `throw new Error("page.evaluate: Target page, context or browser has been closed");`,
  };
  for (const [kind, body] of Object.entries(cases)) {
    const file = `${kind.replaceAll(" ", "-")}.test.ts`;
    const path = join(directory, file);
    await writeFile(
      path,
      `import assert from "node:assert/strict";
import test from "node:test";
test("outer", async (t) => {
  await t.test("inner", { timeout: 1_000 }, async () => {
    ${body}
  });
  void assert;
});
`,
    );
    for (const reporter of ["spec", "tap"]) {
      const { stdout } = spawnSync(
        process.execPath,
        ["--import", "tsx", "--test", `--test-reporter=${reporter}`, path],
        { encoding: "utf8", env: environment, timeout: 30_000 },
      );
      assert.deepEqual(failureReasons(stdout), [kind], reporter);
      const sites = failureSites(stdout, [file]);
      assert.ok(sites.length > 0, reporter);
      // A test that ran out of time was in no particular line of its own.
      if (kind !== "test timed out") {
        assert.ok(
          sites.some((site) => site.startsWith(`${file}:5:`)),
          `${reporter}: ${sites.join(", ")}`,
        );
      }
      assert.doesNotMatch(sites.join("\n"), /synthetic-secret/);
    }
  }
});

test("OPS: an actual Node failure names its case, retaining no diagnostics", () => {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const fixture = "tests/fixtures/runner-sentinel.ts";
  const name = "Node must actually execute assertions";
  for (const reporter of ["spec", "tap"]) {
    const result = spawnSync(
      process.execPath,
      [
        "--no-experimental-webstorage",
        "--import",
        "tsx",
        "--test",
        `--test-reporter=${reporter}`,
        fixture,
      ],
      { encoding: "utf8", env: environment, timeout: 15_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /CEREMONY_EXPECTED_ASSERTION_FAILURE/);
    assert.deepEqual(failedTestNames(result.stdout, [name]), [name]);
    // The sentinel's own failure text is in that output and stays there.
    assert.deepEqual(
      failedTestNames(result.stdout, ["CEREMONY_EXPECTED_ASSERTION_FAILURE"]),
      [],
    );
  }
});

test("OPS: every inventoried case name is verbatim repository content", async () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/test.mjs", "all", "--inventory"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(result.status, 0);
  const { files, names } = JSON.parse(result.stdout) as {
    files: string[];
    names: string[];
  };
  assert.ok(names.length > 0, "the inventory must carry case names");
  assert.deepEqual(names, [...new Set(names)].sort());
  // The conformance suite is why this exists: twenty-four cases across three
  // engines that a file name alone cannot tell apart.
  assert.ok(
    names.includes(
      "AUTH-COMBINED: a combined form logs the expected account in",
    ),
  );
  const sources = (
    await Promise.all(files.map((file) => readFile(file, "utf8")))
  ).join("\n");
  for (const name of names)
    assert.ok(
      sources.includes(name),
      `${name} must be authored in a test file`,
    );
});

test("OPS: a failed browser case is named from the inventory, never quoted from output", () => {
  const inventory = {
    files: ["tests/browser/ceremony.spec.ts", "tests/browser/webmcp.spec.ts"],
    names: [
      "the directory asks this host one question on arrival",
      "native tools share UI execution",
    ],
  };
  const output = [
    "  1) [chromium] \u203a tests/browser/ceremony.spec.ts:785:1 \u203a the directory asks this host one question on arrival ",
    "    Error: expect(received).toEqual(expected)",
    '    - Expected: ["/api/config"]',
    '    + Received: ["/api/config", "/api/v1/teaching/capabilities?token=synthetic-secret"]',
    "  2) [native-webmcp] \u203a tests/browser/invented.spec.ts:1:1 \u203a a case no file in this repository authors ",
    "  3) [native-webmcp] \u203a tests/browser/webmcp.spec.ts:292:1 \u203a a suite above it \u203a native tools share UI execution ",
  ].join("\n");
  // Both halves come from the inventory: the file a failure names and the case
  // inside it. The invented third file, the invented case, and every line of
  // the assertion message between them are dropped.
  assert.deepEqual(failedBrowserTests(output, inventory), inventory);
  assert.deepEqual(failedBrowserTests(output, { files: [], names: [] }), {
    files: [],
    names: [],
  });
  assert.equal(
    JSON.stringify(failedBrowserTests(output, inventory)).includes(
      "synthetic-secret",
    ),
    false,
  );
  // A line that is not a failure header names nothing, whatever it contains.
  assert.deepEqual(
    failedBrowserTests(
      `  ok [chromium] \u203a ${inventory.files[0]}:785:1 \u203a ${inventory.names[0]}`,
      inventory,
    ),
    { files: [], names: [] },
  );
  assert.deepEqual(
    failedBrowserTests(
      `\u001b[31m  1) [chromium] \u203a ${inventory.files[0]}:785:1 \u203a ${inventory.names[0]}\u001b[0m`,
      inventory,
    ),
    { files: [inventory.files[0]!], names: [inventory.names[0]!] },
  );
});

test("OPS: an actual Playwright failure names its file and case, retaining no diagnostics", async () => {
  // Inside the repository, because a project anywhere else cannot resolve the
  // Playwright this repository installed — and it is that Playwright whose
  // reporter has to be read, not a shape copied out of a log once.
  const directory = await mkdtemp(resolve(".line-reporter-"));
  const name = "a browser case this fixture fails on purpose";
  try {
    await writeFile(
      join(directory, "playwright.config.ts"),
      "export default { testDir: '.', projects: [{ name: 'chromium' }] };\n",
    );
    await writeFile(
      join(directory, "sentinel.spec.ts"),
      [
        'import { test, expect } from "@playwright/test";',
        'test.describe("a suite around it", () => {',
        `  test(${JSON.stringify(name)}, () => {`,
        '    expect("CEREMONY_EXPECTED_ASSERTION_FAILURE").toBe("passing");',
        "  });",
        "});",
        "",
      ].join("\n"),
    );
    const cli = join(
      dirname(
        createRequire(import.meta.url).resolve("@playwright/test/package.json"),
      ),
      "cli.js",
    );
    // This repository configures `list`; the others are here because which one
    // is configured is not this code's business, and a reporter swap must not
    // quietly take the names away again.
    for (const reporter of ["list", "line", "dot"]) {
      const result = spawnSync(
        process.execPath,
        [
          cli,
          "test",
          "--config",
          join(directory, "playwright.config.ts"),
          `--reporter=${reporter}`,
        ],
        { encoding: "utf8", env: process.env, timeout: 120_000 },
      );
      assert.equal(result.error, undefined);
      assert.notEqual(result.status, 0);
      assert.match(result.stdout, /CEREMONY_EXPECTED_ASSERTION_FAILURE/);
      // Playwright spells the file relative to the directory the run started
      // in, which for this repository is the root the inventory is built at,
      // so the two agree exactly. The fixture sits one directory below that.
      const inventory = {
        files: [`${basename(directory)}/sentinel.spec.ts`],
        names: [name],
      };
      assert.deepEqual(failedBrowserTests(result.stdout, inventory), inventory);
      // A shorter spelling of the same file still names it, and the fixture's
      // own failure text is in that output and stays there.
      assert.deepEqual(
        failedBrowserTests(result.stdout, {
          files: ["sentinel.spec.ts"],
          names: ["CEREMONY_EXPECTED_ASSERTION_FAILURE"],
        }),
        { files: ["sentinel.spec.ts"], names: [] },
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("OPS: every inventoried browser case name is verbatim repository content", async () => {
  const result = spawnSync(
    process.execPath,
    ["scripts/test.mjs", "browser", "--inventory"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(result.status, 0);
  const inventory = JSON.parse(result.stdout) as {
    files: string[];
    names: string[];
  };
  assert.ok(inventory.files.length > 0, "browser suites must be discovered");
  assert.ok(inventory.names.length > 0, "the inventory must carry case names");
  assert.deepEqual(inventory.files, [...inventory.files].sort());
  // The spelling has to be the reporter's, or a failure names a case and no
  // file: Playwright prints paths relative to the directory holding its
  // config, which for this repository is the root this inventory is built at.
  for (const file of inventory.files)
    assert.match(file, /^tests\/browser\/[^/]+\.spec\.ts$/);
  assert.deepEqual(inventory.names, [...new Set(inventory.names)].sort());
  // A suite title is not a case title, and a failure is never reported under
  // one, so `test.describe` must not reach the inventory.
  assert.equal(inventory.names.includes("a suite around it"), false);
  const sources = (
    await Promise.all(inventory.files.map((file) => readFile(file, "utf8")))
  ).join("\n");
  for (const name of inventory.names)
    assert.ok(
      sources.includes(name),
      `${name} must be authored in a browser spec`,
    );
  // Running them is Playwright's job, and a caller that asks this script to is
  // told rather than quietly given nothing.
  const ran = spawnSync(process.execPath, ["scripts/test.mjs", "browser"], {
    encoding: "utf8",
  });
  assert.notEqual(ran.status, 0);
  assert.match(ran.stderr, /run by Playwright/);
});

test("OPS: runtime metadata fingerprints actual profile and never substitutes unavailable browser versions", async () => {
  const profile = JSON.parse(
    await readFile(
      new URL(
        "../docs/implementation-evidence/ceremony-teaching/local-profile.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  assert.equal(profileFingerprint(profile).profile, "local");
  assert.notEqual(
    profileFingerprint(profile).configurationDigest,
    profileFingerprint({ ...profile, configurationVersion: "changed" })
      .configurationDigest,
  );
  assert.throws(() => profileFingerprint({ ...profile, apiKey: "forbidden" }));
  let closed = 0;
  const launch = async () => ({
    version: () => "123.4",
    close: async () => {
      closed++;
    },
  });
  assert.deepEqual(
    await browserVersions({
      chromium: launch,
      firefox: launch,
      webkit: launch,
    }),
    { chromium: "123.4", firefox: "123.4", webkit: "123.4" },
  );
  assert.equal(closed, 3);
  await assert.rejects(
    browserVersions({
      chromium: launch,
      firefox: async () => {
        throw new Error("missing binary");
      },
      webkit: launch,
    }),
  );
  assert.equal(closed, 4);
  await assert.rejects(
    browserVersions({
      chromium: async () => ({
        version: () => "",
        close: async () => {
          closed++;
        },
      }),
      firefox: launch,
      webkit: launch,
    }),
  );
  assert.equal(closed, 5);
});

test("OPS: a part of the stages keeps their order and refuses a name it does not know", () => {
  assert.deepEqual(selectStages([]), requiredStages);
  assert.deepEqual(selectStages(["test:e2e", "check"]), ["check", "test:e2e"]);
  assert.throws(() => selectStages(["check", "test:e2"]), /test:e2/);
});

test("OPS: CI's jobs together run every stage once, with the build before the tests that need it", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/verify.yml", "utf8"),
  ) as { jobs: Record<string, { steps: { run?: string }[] }> };
  const runs = Object.values(jobs)
    .flatMap((job) => job.steps.map((step) => step.run ?? ""))
    .filter((run) => /^npm run verify( |$)/.test(run))
    .map((run) => run.split(" ").slice(4));
  // A run that names nothing would run all of them.
  assert.ok(runs.every((stages) => stages.length > 0));
  assert.deepEqual(runs.flat().sort(), [...requiredStages].sort());
  const node = runs.find((stages) => stages.includes("test:coverage"));
  assert.ok(node?.includes("build"));
  // The browser suite packs the library and installs it, and the package
  // holds only what the build wrote. It runs in a job of its own.
  const browsers = Object.values(jobs)
    .map((job) => job.steps.map((step) => step.run ?? ""))
    .find((steps) => steps.some((run) => run.split(" ").includes("test:e2e")));
  assert.ok(browsers);
  const built = browsers.indexOf("npm run build");
  assert.ok(built >= 0, "the browser job never builds the library");
  assert.ok(
    built < browsers.findIndex((run) => run.split(" ").includes("test:e2e")),
  );
});

test("OPS: the parts of the job that names a failing test have every test once", async () => {
  const { jobs } = parse(
    await readFile(".github/workflows/verify.yml", "utf8"),
  ) as {
    jobs: Record<
      string,
      {
        strategy?: { matrix: { part?: number[] } };
        steps: { run?: string }[];
      }
    >;
  };
  const inventory = (...part: string[]) =>
    spawnSync(
      process.execPath,
      ["scripts/test.mjs", "all", ...part, "--inventory"],
      { encoding: "utf8" },
    );
  const filesOf = (...part: string[]): string[] =>
    JSON.parse(inventory(...part).stdout).files;
  const run = jobs
    .coverage!.steps.map((step) => step.run ?? "")
    .find((command) => command.startsWith("npm test"));
  const of = /^npm test -- --part \$\{\{ matrix\.part \}\}\/(\d+)$/.exec(
    run ?? "",
  );
  assert.ok(of, "the job does not run a part of the tests");
  const parts = Array.from({ length: Number(of[1]) }, (_, at) => at + 1);
  assert.deepEqual(jobs.coverage!.strategy?.matrix.part, parts);
  const files = parts.map((part) => filesOf("--part", `${part}/${of[1]}`));
  assert.deepEqual(files.flat().sort(), filesOf().sort());
  // A part that is no part runs nothing, and says so.
  for (const part of ["0/3", "4/3", "1", "1/0", "x/3"]) {
    assert.notEqual(inventory("--part", part).status, 0, part);
  }
  assert.notEqual(inventory("--part").status, 0);
});

test("OPS: deterministic stages preserve required gates and fail closed on empty, missing or skipped summaries", () => {
  // The build stages precede the test stages deliberately. A stage passes only
  // when nothing was skipped, asserted below, so a test whose prerequisite this
  // pipeline builds later can only ever skip and so fail its stage. Building
  // first makes that prerequisite true instead of relaxing the rule.
  assert.deepEqual(requiredStages, [
    "format:check",
    "check",
    "build",
    "build:hosted",
    "build:vercel",
    "test:coverage",
    "test:workflow",
    "test:security:mutation",
    "test:e2e",
  ]);
  assert.ok(
    requiredStages.indexOf("build") < requiredStages.indexOf("test:coverage"),
    "build must precede the stage whose tests need its output",
  );
  for (const stage of [
    "test:coverage",
    "test:workflow",
    "test:e2e",
    "test:security:mutation",
  ] as const) {
    assert.equal(summarizeStage(stage, 0, "").exitCode, 1);
    assert.equal(summarizeStage(stage, null, "").exitCode, 1);
  }
  const node = "ℹ pass 12\nℹ fail 0\nℹ skipped 0\n";
  assert.equal(summarizeStage("test:coverage", 0, node).exitCode, 0);
  for (const output of [
    node.replace("pass 12", "pass 0"),
    node.replace("fail 0", "fail 1"),
    node.replace("skipped 0", "skipped 1"),
    "provider says pass 12",
  ])
    assert.equal(summarizeStage("test:coverage", 0, output).exitCode, 1);
  assert.equal(summarizeStage("test:coverage", 1, node).exitCode, 1);
  assert.equal(
    summarizeStage("test:workflow", 0, " Tests 2 passed (2)\n").exitCode,
    0,
  );
  for (const output of [
    "Tests 0 passed (0)",
    "Tests 1 passed | 1 skipped (2)",
    "Tests 1 passed (2)",
  ])
    assert.equal(summarizeStage("test:workflow", 0, output).exitCode, 1);
  assert.equal(summarizeStage("test:e2e", 0, "  10 passed (2m)\n").exitCode, 0);
  for (const suffix of [
    "  1 failed",
    "  1 flaky",
    "  1 skipped",
    "  1 did not run",
  ])
    assert.equal(
      summarizeStage("test:e2e", 0, `  10 passed (2m)\n${suffix}\n`).exitCode,
      1,
    );
  const report = (status: string) => ({
    files: { "src/guard.ts": { mutants: [{ status }] } },
  });
  assert.equal(
    summarizeStage("test:security:mutation", 0, "", report("Killed")).exitCode,
    0,
  );
  for (const status of [
    "Survived",
    "Timeout",
    "NoCoverage",
    "CompileError",
    "Ignored",
    "invented",
  ])
    assert.equal(
      summarizeStage("test:security:mutation", 0, "", report(status)).exitCode,
      1,
    );
  assert.equal(
    summarizeStage("check", null, "private-provider-diagnostic").exitCode,
    1,
  );
  assert.equal(
    JSON.stringify(
      summarizeStage("check", 1, "private-provider-diagnostic"),
    ).includes("private-provider"),
    false,
  );
});
test("OPS: retained coverage contains only numeric allowlisted aggregates", () => {
  const total = Object.fromEntries(
    ["lines", "statements", "branches", "functions"].map((key) => [
      key,
      { total: 10, covered: 9, skipped: 0, pct: 90, raw: "private" },
    ]),
  );
  assert.equal(
    JSON.stringify(coverageTotals({ total, error: "private" })).includes(
      "private",
    ),
    false,
  );
  for (const value of [
    null,
    {},
    { total: {} },
    { total: { ...total, lines: { total: "private" } } },
  ])
    assert.throws(() => coverageTotals(value));
});
