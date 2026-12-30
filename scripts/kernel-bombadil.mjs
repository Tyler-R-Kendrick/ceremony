// Start the kernel harness and let Bombadil explore its flows, one exploration
// after another.
//   node --import tsx scripts/kernel-bombadil.mjs [time-limit, default 45s] [font stack]
// The time limit is for each exploration. Every flow is explored in one font
// stack, which takes turns, and the GitHub App in each of them. A font stack
// leaves out the explorations in another one. An exploration stays on its flow,
// but for the ones of the GitHub App in a further font stack: those have the
// page's links to every flow and go where they lead.
//   --flow <name>    explore this flow alone, in the font stack given or its own
//   --shard <i>/<n>  explore part i of n
//   --model <path>   hold the page against this file and not examples/kernel/flows.json
//   --list           explore nothing: print each exploration as a line of JSON
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const example = `${root}examples/kernel`;
const out = `${root}artifacts/bombadil`;

function refuse(why) {
  console.error(why);
  process.exit(1);
}

const { values: given, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    flow: { type: "string" },
    shard: { type: "string" },
    model: { type: "string" },
    list: { type: "boolean" },
  },
});
const [limit = "45s", font] = positionals;
const [, count, unit] = /^(\d+)([smh])$/.exec(limit) ?? [];
if (count === undefined) refuse(`"${limit}" is no time, such as 90s or 2m`);
const seconds = Number(count) * { s: 1, m: 60, h: 3600 }[unit];

const { FONT_STACKS } = await import("../examples/kernel/fonts.ts");
const fonts = Object.keys(FONT_STACKS);
if (font !== undefined && !fonts.includes(font)) {
  refuse(`no font stack "${font}"; there are ${fonts.join(", ")}`);
}
const models = JSON.parse(readFileSync(`${example}/flows.json`, "utf8"));
const flows = Object.keys(models);
const { flow } = given;
if (flow !== undefined && !flows.includes(flow)) {
  refuse(`no flow "${flow}"; there are ${flows.join(", ")}`);
}

/** Every flow in a font stack of its own, and the first flow in all of them. */
const own = flows.map((name, index) => ({
  flow: name,
  font: fonts[index % fonts.length],
}));
const every = [
  ...own,
  ...fonts
    .filter((name) => name !== own[0].font)
    .map((name) => ({ flow: "githubAppAccess", font: name, roams: true })),
];

let chosen;
if (flow === undefined) {
  chosen = every.filter((one) => font === undefined || one.font === font);
} else {
  chosen = [{ flow, font: font ?? own.find((one) => one.flow === flow)?.font }];
}
if (given.shard !== undefined) {
  const [, part, parts] = /^(\d+)\/(\d+)$/.exec(given.shard) ?? [];
  if (!(Number(part) >= 1 && Number(part) <= Number(parts))) {
    refuse(`"${given.shard}" is no part of a whole, such as 1/4`);
  }
  chosen = chosen.filter((_, at) => at % Number(parts) === Number(part) - 1);
}

if (given.list) {
  for (const one of chosen) console.log(JSON.stringify({ ...one, seconds }));
  process.exit(0);
}
if (chosen.length === 0) refuse("there is nothing to explore");

const binary = `${root}node_modules/.bin/bombadil`;
if (!existsSync(binary)) refuse("bombadil is not installed; run npm ci");
rmSync(out, { recursive: true, force: true });

// The properties read the file of flows beside them.
let properties = `${example}/properties.ts`;
if (given.model !== undefined) {
  const beside = `${out}/properties`;
  mkdirSync(beside, { recursive: true });
  for (const name of ["properties.ts", "transitions.ts"]) {
    copyFileSync(`${example}/${name}`, `${beside}/${name}`);
  }
  copyFileSync(resolve(given.model), `${beside}/flows.json`);
  properties = `${beside}/properties.ts`;
}

// Short enough for requests to close while the page is explored.
process.env.HAND_OFF_MS ??= "5000";
const port = Number(process.env.PORT ?? 4180);
const { start } = await import("../examples/kernel/server.ts");
const { withBrowser } = await import("./bombadil-browser.ts");
const server = await start(port);
const env = withBrowser();

/**
 * Exit codes by exploration. 0: nothing violated. 2: a violation. 1: other
 * error, or a flow that asks for something and was never given an answer: the
 * properties hold of a page that nobody could use.
 */
const codes = {};
for (const one of chosen) {
  const name = `${one.flow}-${one.font}`;
  console.log(`\nExploring ${one.flow} in the ${one.font} font stack`);
  const began = Date.now();
  const before = server.answers();
  mkdirSync(`${out}/${name}`, { recursive: true });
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
      `${out}/${name}`,
      "--output-path-overwrite",
      `http://127.0.0.1:${port}/?font=${one.font}&flow=${one.flow}${one.roams ? "" : "&alone"}`,
      properties,
    ],
    { stdio: "inherit", cwd: root, env },
  );
  const [code] = await once(child, "exit");
  const answers = server.answers() - before;
  const idle = models[one.flow].interfaces.length > 0 && answers === 0;
  if (idle) console.error(`${name}: no step was ever answered`);
  codes[name] = code || (code === null || idle ? 1 : 0);
  const took = ((Date.now() - began) / 1_000).toFixed(1);
  console.log(
    `${name}: exit ${codes[name]} after ${took} s, ${answers} answers`,
  );
}
server.close();
console.log(`\n${JSON.stringify(codes)}`);
process.exit(Math.max(...Object.values(codes)));
