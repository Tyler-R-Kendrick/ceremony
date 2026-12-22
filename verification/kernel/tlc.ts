/**
 * Runs TLC on a module `toTla` made and says where its answer differs from
 * `check`'s.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CheckResult,
  Compiled,
  TlaModule,
  TlaProperty,
} from "../../src/kernel/index.js";

export interface Answer {
  /** Keys of the endings reached. */
  readonly endings: readonly string[];
  /** Declared outcomes reported, as "operator.tag". */
  readonly outcomes: readonly string[];
  readonly violated: readonly string[];
}

const verification = dirname(
  dirname(realpathSync(fileURLToPath(import.meta.url))),
);

/** The properties in `asked` that TLC finds broken first, and what it printed. */
async function explore(
  module: TlaModule,
  asked: readonly TlaProperty[],
): Promise<{ readonly broken: TlaProperty | null; readonly lines: string[] }> {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), "ceremony-tla-"));
  try {
    writeFileSync(join(folder, `${module.name}.tla`), module.text);
    const names = new Set(
      asked.map((property) => {
        const { kind, name } = module.properties[property];
        return `${kind === "invariant" ? "INVARIANT" : "PROPERTY"} ${name}`;
      }),
    );
    writeFileSync(
      join(folder, `${module.name}.cfg`),
      ["INIT Init", "NEXT Next", "CHECK_DEADLOCK FALSE", ...names, ""].join(
        "\n",
      ),
    );
    // tlc.sh takes a folder below verification/.
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        "sh",
        [
          join(verification, "tlc.sh"),
          relative(verification, folder),
          module.name,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let text = "";
      child.stdout.setEncoding("utf8").on("data", (part) => (text += part));
      child.stderr.setEncoding("utf8").on("data", (part) => (text += part));
      child.on("error", reject);
      child.on("close", () => resolve(text));
    });
    const lines = output.split("\n");
    if (
      lines.some((line) =>
        line.startsWith("Model checking completed. No error has been found."),
      )
    ) {
      return { broken: null, lines };
    }
    const name = output.match(
      /^Error: (?:Invariant|Action property) (\S+) is violated/m,
    )?.[1];
    const broken = asked.find((p) => module.properties[p].name === name);
    if (broken === undefined) {
      throw new Error(
        `TLC gave no answer on ${module.name}:\n${lines
          .filter((line) => !line.startsWith("Picked up"))
          .slice(-25)
          .join("\n")}`,
      );
    }
    return { broken, lines };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Whether TLC finds this one property broken. */
export async function breaks(
  module: TlaModule,
  property: TlaProperty,
): Promise<boolean> {
  return (await explore(module, [property])).broken !== null;
}

function printed(lines: readonly string[], what: string): string[] {
  const found = new Set<string>();
  for (const line of lines) {
    if (line.startsWith(`"${what} `)) {
      // TLC escapes a quote and a backslash in a string as JSON does.
      found.add((JSON.parse(line) as string).slice(what.length + 1));
    }
  }
  return [...found].sort();
}

/** Everything TLC says of a module. It stops at a violation, so then it is asked again. */
export async function answerOf(module: TlaModule): Promise<Answer> {
  const properties = Object.keys(module.properties) as TlaProperty[];
  let { broken, lines } = await explore(module, properties);
  const violated: TlaProperty[] = [];
  if (broken !== null) {
    ({ lines } = await explore(module, []));
    for (const property of properties) {
      if (await breaks(module, property)) violated.push(property);
    }
  }
  return {
    endings: printed(lines, "ending"),
    outcomes: printed(lines, "outcome"),
    violated: violated.sort(),
  };
}

/** The same answer from what `check` found. */
export function answerOfCheck(compiled: Compiled, result: CheckResult): Answer {
  if (!result.complete) throw new Error(`${result.ceremony}: check gave up`);
  const unseen = new Set(result.outcomesUnseen);
  return {
    endings: result.endings.map((ending) => ending.key).sort(),
    outcomes: compiled.operators
      .flatMap((op) => op.outcomes.map((outcome) => `${op.id}.${outcome.tag}`))
      .filter((name) => !unseen.has(name))
      .sort(),
    violated: result.violations.map((violation) => violation.property).sort(),
  };
}

/** One line for each thing one of the two found and the other did not. */
export function differences(tlc: Answer, check: Answer): string[] {
  const out: string[] = [];
  const only = (
    who: string,
    what: string,
    one: readonly string[],
    other: readonly string[],
  ): void => {
    for (const item of one) {
      if (!other.includes(item)) out.push(`only ${who} ${what} ${item}`);
    }
  };
  only("TLC", "reaches the ending", tlc.endings, check.endings);
  only("check", "reaches the ending", check.endings, tlc.endings);
  only("TLC", "sees the outcome", tlc.outcomes, check.outcomes);
  only("check", "sees the outcome", check.outcomes, tlc.outcomes);
  only("TLC", "finds a violation of", tlc.violated, check.violated);
  only("check", "finds a violation of", check.violated, tlc.violated);
  return out;
}
