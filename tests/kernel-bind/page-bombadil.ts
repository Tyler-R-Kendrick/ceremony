// Start the application on the kernel's GitHub routes and let Bombadil explore it.
//   node --import tsx tests/kernel-bind/page-bombadil.ts [time-limit, default 90s]
// What must hold is in page-properties.ts. Exit codes: 0, nothing was violated;
// 2, a property was; 1, anything else, such as that no connection was ever made.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { withBrowser } from "../../scripts/bombadil-browser.js";
import { startPageHost } from "./page-host.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = `${root}artifacts/bombadil/page`;
const limit = process.argv[2] ?? "90s";

const host = await startPageHost();
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const child = spawn(
  `${root}node_modules/.bin/bombadil`,
  [
    "browser",
    "test",
    "--headless",
    "--no-sandbox",
    "--exit-on-violation",
    "--time-limit",
    limit,
    "--width",
    "390",
    "--height",
    "844",
    "--allow-url",
    `${host.origin}/*`,
    "--allow-url",
    `${host.github}/*`,
    "--output-path",
    out,
    "--output-path-overwrite",
    `${host.origin}/?connector=github`,
    `${root}tests/kernel-bind/page-properties.ts`,
  ],
  { stdio: "inherit", cwd: root, env: withBrowser() },
);
const [code] = (await once(child, "exit")) as [number | null];
const { apps, connections } = host.made();
await host.close();
console.log(`${apps} apps made, ${connections} connections`);
// What was never reached was not checked either.
const reached = apps > 0 && connections > 0;
if (code === 0 && !reached) console.error("no connection was ever made");
process.exit(code === 0 && !reached ? 1 : (code ?? 1));
