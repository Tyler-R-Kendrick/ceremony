// Start the kernel harness and let Bombadil explore it in every font stack.
//   node --import tsx scripts/kernel-bombadil.mjs [time-limit, default 45s] [font stack, default all]
// The time limit is for each stack; the stacks are explored one after another.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PORT ?? 4180);
const limit = process.argv[2] ?? "45s";
const only = process.argv[3];
const out = `${root}artifacts/bombadil`;

const { FONT_STACKS } = await import("../examples/kernel/fonts.ts");
const names = Object.keys(FONT_STACKS);
if (only !== undefined && !names.includes(only)) {
  console.error(`no font stack "${only}"; there are ${names.join(", ")}`);
  process.exit(1);
}
const binary = `${root}node_modules/.bin/bombadil`;
if (!existsSync(binary)) {
  console.error("bombadil is not installed; run npm ci");
  process.exit(1);
}
rmSync(out, { recursive: true, force: true });

// Short enough for requests to close while the page is explored.
process.env.HAND_OFF_MS ??= "5000";
const { start } = await import("../examples/kernel/server.ts");
const server = await start(port);

/** Exit codes by stack. 0: nothing violated. 2: a violation. 1: other error. */
const codes = {};
for (const font of only === undefined ? names : [only]) {
  console.log(`\nExploring in the ${font} font stack`);
  const began = Date.now();
  mkdirSync(`${out}/${font}`, { recursive: true });
  const child = spawn(
    binary,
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
      "--output-path",
      `${out}/${font}`,
      "--output-path-overwrite",
      `http://127.0.0.1:${port}/?font=${font}`,
      `${root}examples/kernel/properties.ts`,
    ],
    { stdio: "inherit", cwd: root },
  );
  const [code] = await once(child, "exit");
  codes[font] = code ?? 1;
  const seconds = ((Date.now() - began) / 1_000).toFixed(1);
  console.log(`${font}: exit ${codes[font]} after ${seconds} s`);
}
server.close();
console.log(`\n${JSON.stringify(codes)}`);
process.exit(Math.max(...Object.values(codes)));
