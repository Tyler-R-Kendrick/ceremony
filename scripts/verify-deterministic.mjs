import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  requiredStages,
  selectStages,
  summarizeStage,
  coverageTotals,
  failedTestFiles,
  failedTestNames,
  failureReasons,
  failureSites,
  failedBrowserTests,
} from "./verification-summary.js";
import {
  profileFingerprint,
  browserVersions,
} from "./verification-metadata.js";

// Store only allowlisted statistics/test inventory names, never raw diagnostics.
// `npm run verify -- test:e2e` runs that stage alone, as CI does to run parts
// side by side. The record of a part says INCOMPLETE: only a run of every stage
// passes.
const commands = selectStages(process.argv.slice(2));
const startedAt = new Date().toISOString();
const profilePath =
  process.env.CEREMONY_RELEASE_PROFILE ??
  "docs/implementation-evidence/ceremony-teaching/local-profile.json";
let metadata;
try {
  metadata = profileFingerprint(JSON.parse(readFileSync(profilePath, "utf8")));
} catch {
  console.error(
    "Verification requires a valid non-secret profile. No raw configuration retained.",
  );
  process.exit(1);
}
let commit = null;
try {
  const dirty = execFileSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (!dirty.trim())
    commit = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
} catch {
  /* An unversioned/dirty local check is useful, but cannot certify a release commit. */
}
const directory = join(
  "artifacts",
  "verification",
  startedAt.replace(/[:.]/g, "-"),
);
mkdirSync(directory, { recursive: true });
const results = [];
function persist(complete = false, coverageValid = false) {
  const verdict =
    results.some((item) => item.exitCode !== 0) || (complete && !coverageValid)
      ? "FAIL"
      : complete && results.length === requiredStages.length
        ? "PASS"
        : "INCOMPLETE";
  writeFileSync(
    join(directory, "commands.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        commit,
        startedAt,
        runtime: process.version,
        ...metadata,
        results,
        verdict,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
}
for (const command of commands) {
  console.log(`Checking ${command}`);
  const start = Date.now();
  const result = spawnSync("npm", ["run", command], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, "--no-experimental-webstorage"]
        .filter(Boolean)
        .join(" "),
    },
  });
  const output = (result.stdout ?? "") + "\n" + (result.stderr ?? "");
  let mutation;
  if (command === "test:security:mutation") {
    try {
      const path = "artifacts/security-mutation/mutation.json";
      if (statSync(path).mtimeMs >= start)
        mutation = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
  }
  const record = {
    ...summarizeStage(command, result.status, output, mutation),
    startedAt: new Date(start).toISOString(),
    checkedAt: new Date().toISOString(),
    browsers: {},
    durationMs: Date.now() - start,
  };
  if (command === "test:coverage" && record.exitCode !== 0) {
    try {
      const inventory = JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/test.mjs", "all", "--inventory"],
          {
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
          },
        ),
      );
      record.failedTestFiles = failedTestFiles(output, inventory.files);
      // A file name alone cannot separate the twenty-four cases that share
      // one browser suite, so a failure reported as the file and nothing else
      // is a failure nobody can act on.
      record.failedTests = failedTestNames(output, inventory.names ?? []);
      // Nor can the name of a case separate the scenarios inside it, or a page
      // that was slow from a browser that was gone.
      record.failureSites = failureSites(output, inventory.files);
      record.failureReasons = failureReasons(output);
    } catch {
      // Inventory failure must not prevent retaining the original failed stage.
      record.failedTestFiles = [];
      record.failedTests = [];
    }
    /*
     * Say which gate was missed and by how much.
     *
     * This stage fails for two quite different reasons -- a test failed, or
     * every test passed and a coverage threshold was not met -- and the counts
     * alone cannot tell them apart. Reported as "FAIL (3261 passed, 0 failed)"
     * it reads like a contradiction, and finding out which metric fell short
     * meant re-running the whole stage somewhere else. The measurement is
     * already on disk by the time the thresholds are enforced, so print it: the
     * percentages, the gates they are compared against, and the shortfall.
     *
     * Percentages only, from the summary the run just wrote. Nothing here
     * reaches into diagnostics, which is the one thing this script must not
     * retain.
     */
    try {
      const summary = coverageTotals(
        JSON.parse(
          readFileSync("artifacts/coverage/coverage-summary.json", "utf8"),
        ),
      );
      const script =
        JSON.parse(readFileSync("package.json", "utf8")).scripts?.[command] ??
        "";
      let missed = false;
      for (const metric of ["lines", "statements", "branches", "functions"]) {
        const pct = summary[metric]?.pct;
        const gate = new RegExp(`--${metric}\\s+([0-9.]+)`).exec(script)?.[1];
        if (pct === undefined || gate === undefined) continue;
        const short = pct < Number(gate);
        missed ||= short;
        console.log(
          `  ${metric}: ${pct} against a gate of ${gate}` +
            (short ? ` -- short by ${(Number(gate) - pct).toFixed(2)}` : ""),
        );
      }
      if (!missed)
        console.log(
          record.tests?.skipped
            ? `  Every coverage gate is met and nothing failed, so this stage failed on ${record.tests.skipped} skipped test(s): a stage passes only when none were skipped.`
            : "  Every coverage gate is met, so this stage failed on a test rather than on coverage.",
        );
    } catch {
      console.log(
        "  No coverage summary was written, so this stage failed before the gates were reached.",
      );
    }
  }
  if (command === "test:e2e" && record.exitCode !== 0) {
    try {
      // Asked of the same script the node suites are inventoried from, rather
      // than of Playwright, which would have to load its config and every spec
      // to answer — work this stage has just finished doing, and work that can
      // fail for its own reasons on the one path where the answer is needed.
      const failed = failedBrowserTests(
        output,
        JSON.parse(
          execFileSync(
            process.execPath,
            ["scripts/test.mjs", "browser", "--inventory"],
            { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
          ),
        ),
      );
      record.failedTestFiles = failed.files;
      record.failedTests = failed.names;
    } catch {
      // Inventory failure must not prevent retaining the original failed stage.
      record.failedTestFiles = [];
      record.failedTests = [];
    }
  }
  if (command === "test:e2e" && record.exitCode === 0) {
    try {
      const { chromium, firefox, webkit } = await import("playwright-core");
      record.browsers = await browserVersions({
        chromium: () => chromium.launch(),
        firefox: () => firefox.launch(),
        webkit: () =>
          webkit.launch(
            process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH
              ? {
                  executablePath: process.env.PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH,
                }
              : {},
          ),
      });
    } catch {
      record.exitCode = 1;
    }
  }
  results.push(record);
  console.log(
    `${command}: ${record.exitCode === 0 ? "PASS" : "FAIL"}${record.tests ? ` (${record.tests.passed ?? 0} passed, ${record.tests.failed ?? 0} failed, ${record.tests.skipped ?? 0} skipped)` : ""}`,
  );
  persist();
  if (record.exitCode !== 0) {
    if (record.failedTestFiles?.length)
      console.error(`Failed test files: ${record.failedTestFiles.join(", ")}`);
    if (record.failedTests?.length)
      console.error(`Failed tests: ${record.failedTests.join(", ")}`);
    if (record.failureSites?.length)
      console.error(`Failed at: ${record.failureSites.join(", ")}`);
    if (record.failureReasons?.length)
      console.error(`Kinds of failure: ${record.failureReasons.join(", ")}`);
    console.error(
      `Run npm run ${command} for local diagnostics. Sanitized attempt retained at ${directory}/commands.json`,
    );
    process.exitCode = 1;
    break;
  }
}
if (!process.exitCode && commands.length < requiredStages.length) {
  console.log(
    `These stages passed: ${commands.join(", ")}. Not a full verification: ${directory}/commands.json`,
  );
} else if (!process.exitCode) {
  try {
    const path = "artifacts/coverage/coverage-summary.json";
    if (statSync(path).mtimeMs < Date.parse(startedAt))
      throw new Error("Stale coverage");
    const coverage = coverageTotals(JSON.parse(readFileSync(path, "utf8")));
    if (
      profileFingerprint(JSON.parse(readFileSync(profilePath, "utf8")))
        .configurationDigest !== metadata.configurationDigest
    )
      throw new Error("Profile changed during verification");
    writeFileSync(
      join(directory, "coverage.json"),
      JSON.stringify(coverage, null, 2) + "\n",
      { mode: 0o600 },
    );
    if (commit) {
      const dirty = execFileSync("git", ["status", "--porcelain"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const current = execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (dirty.trim() || current !== commit) commit = null;
    }
    persist(true, true);
    console.log(
      `Deterministic checks passed. Sanitized evidence: ${directory}/commands.json`,
    );
  } catch {
    process.exitCode = 1;
    persist(true, false);
    console.error(
      "Deterministic verification failed: missing, stale or invalid coverage summary. No raw diagnostics retained.",
    );
  }
}
