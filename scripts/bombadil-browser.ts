import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = fileURLToPath(new URL("..", import.meta.url));
export const bombadil = `${root}node_modules/.bin/bombadil`;

/**
 * The environment for Bombadil, with the browser it starts. By itself it takes the
 * Google Chrome of the machine before any other. On a CI runner that is whatever the
 * image has: its first start in a job often took 7 to 13 seconds, later ones half a
 * second, and once it took more than the 30 that Bombadil waits. This names the
 * Chromium that this version of Playwright has installed, where it is there and
 * `CHROME` names no other.
 */
export function withBrowser(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const pinned = chromium.executablePath();
  const CHROME = env.CHROME ?? (existsSync(pinned) ? pinned : undefined);
  console.log(`Bombadil starts ${CHROME ?? "the browser it finds"}`);
  return CHROME === undefined ? env : { ...env, CHROME };
}

/** Bombadil writes a line for each state of the page that it has seen. */
const hasBegun = (out: string): boolean =>
  (statSync(`${out}/trace.jsonl`, { throwIfNoEntry: false })?.size ?? 0) > 0;

/**
 * Lets Bombadil explore, and answers its exit code: 0, nothing was violated; 2, a
 * property was; 1, anything else.
 *
 * It waits 30 seconds for the browser to start and 5 for its first screenshot, and
 * neither can be set. On a CI runner each was once too short. Such a run has seen no
 * state of the page, so it has checked nothing, and is started once more. A run that
 * has seen one is never repeated, whatever became of it.
 */
export async function explore(
  options: readonly string[],
  at: { readonly out: string; readonly env: NodeJS.ProcessEnv },
  binary = bombadil,
): Promise<number> {
  mkdirSync(at.out, { recursive: true });
  const run = async (): Promise<number> => {
    const child = spawn(
      binary,
      [
        ...["browser", "test", "--headless", "--no-sandbox"],
        ...["--exit-on-violation", "--width", "390", "--height", "844"],
        ...["--output-path", at.out, "--output-path-overwrite"],
        ...options,
      ],
      { stdio: "inherit", cwd: root, env: at.env },
    );
    const [code] = (await once(child, "exit")) as [number | null];
    return code ?? 1;
  };
  const code = await run();
  if (code !== 1 || hasBegun(at.out)) return code;
  console.error("The browser never showed the page. It is started once more.");
  return run();
}
