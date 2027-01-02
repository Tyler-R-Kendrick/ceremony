/**
 * `scripts/install-browsers.sh` with stand-ins for sudo and npx: a mirror that
 * is too slow is given up on for another, and a failure is never taken for
 * success.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../scripts/install-browsers.sh", import.meta.url),
);

/** Run it where `npx` is `body`; `$MIRRORS` is the list of apt's mirrors. */
function install(body: string) {
  const directory = mkdtempSync(join(tmpdir(), "install-browsers-"));
  try {
    const etc = join(directory, "apt");
    const bin = join(directory, "bin");
    const log = join(directory, "log");
    mkdirSync(join(etc, "apt.conf.d"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(
      join(etc, "apt-mirrors.txt"),
      "http://slow.example/ubuntu/\n",
    );
    const stand = (name: string, text: string) =>
      writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    stand("sudo", 'exec "$@"');
    stand("dpkg", `echo "dpkg $*" >> "${log}"`);
    stand(
      "npx",
      `echo "$* from $(cat "$MIRRORS")" >> "${log}"\ncase "$*" in *install-deps*) ${body};; esac`,
    );
    const { status } = spawnSync("sh", [script, "chromium", "webkit"], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        APT_ETC: etc,
        MIRRORS: join(etc, "apt-mirrors.txt"),
        FIRST_TRY: "1",
        SECOND_TRY: "5",
      },
      timeout: 30_000,
    });
    return { status, log: readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    rmSync(directory, { recursive: true });
  }
}

const deps = (mirror: string) =>
  `playwright install-deps chromium webkit from http://${mirror}/ubuntu/`;
const browsers = (mirror: string) =>
  `playwright install chromium webkit from http://${mirror}/ubuntu/`;

test("a mirror that is fast enough is the only one asked", () => {
  assert.deepEqual(install("true"), {
    status: 0,
    log: [deps("slow.example"), browsers("slow.example")],
  });
});

test("a mirror that is too slow is given up on for another", () => {
  assert.deepEqual(install('grep -q slow "$MIRRORS" && exec sleep 20; true'), {
    status: 0,
    log: [
      deps("slow.example"),
      "dpkg --configure -a",
      deps("archive.ubuntu.com"),
      browsers("archive.ubuntu.com"),
    ],
  });
});

test("when no mirror has the packages the script fails", () => {
  const { status, log } = install("exit 1");
  assert.notEqual(status, 0);
  assert.equal(log.at(-1), deps("archive.ubuntu.com"));
});
