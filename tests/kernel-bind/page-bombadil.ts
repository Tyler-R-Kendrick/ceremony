// Start the application on the kernel's GitHub routes and let Bombadil explore it.
//   node --import tsx tests/kernel-bind/page-bombadil.ts [time-limit, default 90s]
// What must hold is in page-properties.ts. Exit codes: 0, nothing was violated;
// 2, a property was; 1, anything else, such as that no connection was ever made.
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { explore, withBrowser } from "../../scripts/bombadil-browser.js";
import { startPageHost } from "./page-host.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = `${root}artifacts/bombadil/page`;
const limit = process.argv[2] ?? "90s";

const host = await startPageHost();
rmSync(out, { recursive: true, force: true });
const code = await explore(
  [
    ...["--time-limit", limit],
    ...["--allow-url", `${host.origin}/*`, "--allow-url", `${host.github}/*`],
    `${host.origin}/?connector=github`,
    `${root}tests/kernel-bind/page-properties.ts`,
  ],
  { out, env: withBrowser() },
);
const { apps, connections } = host.made();
await host.close();
console.log(`${apps} apps made, ${connections} connections`);
// What was never reached was not checked either.
const reached = apps > 0 && connections > 0;
if (code === 0 && !reached) console.error("no connection was ever made");
process.exit(code === 0 && !reached ? 1 : code);
