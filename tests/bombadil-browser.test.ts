import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { explore } from "../scripts/bombadil-browser.js";

/** A run of Bombadil: how it ends, and whether it saw a state of the page before. */
interface Run {
  readonly exit: number | "killed";
  readonly saw: boolean;
}

/** What `explore` answers where Bombadil's runs go like these, and how many it had. */
async function exploring(t: test.TestContext, runs: readonly Run[]) {
  const dir = await mkdtemp(join(tmpdir(), "ceremony-bombadil-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "out");
  const each = runs.map(
    ({ exit, saw }, at) => `${at + 1})
  ${saw ? "echo '{}' >" : ":>"} "$OUT/trace.jsonl"
  ${exit === "killed" ? "kill -9 $$" : `exit ${exit}`} ;;`,
  );
  const binary = join(dir, "bombadil");
  await writeFile(
    binary,
    `#!/bin/sh
echo "$@" >>"$OUT/runs"
case $(wc -l <"$OUT/runs" | tr -d ' ') in
${each.join("\n")}
*) exit 9 ;;
esac
`,
  );
  await chmod(binary, 0o755);
  const env = { ...process.env, OUT: out };
  const code = await explore(["the-page"], { out, env }, binary);
  const made = (await readFile(join(out, "runs"), "utf8")).trim().split("\n");
  for (const run of made) assert.match(run, /--exit-on-violation .*the-page$/);
  return { code, runs: made.length };
}

test("a browser that never showed the page is started once more", async (t) => {
  const never = { exit: 1, saw: false } as const;
  assert.deepEqual(await exploring(t, [never, { exit: 0, saw: true }]), {
    code: 0,
    runs: 2,
  });
  assert.deepEqual(await exploring(t, [never, { exit: 2, saw: true }]), {
    code: 2,
    runs: 2,
  });
  assert.deepEqual(await exploring(t, [never, never]), { code: 1, runs: 2 });
});

test("an exploration that has seen the page, or found a violation, is not repeated", async (t) => {
  for (const [exit, saw, code] of [
    [0, true, 0],
    [1, true, 1],
    [2, true, 2],
    [2, false, 2],
    ["killed", true, 1],
  ] as const)
    assert.deepEqual(
      await exploring(t, [
        { exit, saw },
        { exit: 0, saw: true },
      ]),
      { code, runs: 1 },
    );
});
