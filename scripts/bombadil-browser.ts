import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

/**
 * The environment for Bombadil, with the browser it starts. By itself it takes the
 * Google Chrome of the machine before any other. On a CI runner that is whatever the
 * image has: its first start in a job often took 7 to 13 seconds, later ones half a
 * second, and once it took more than the 30 that Bombadil waits. This names the Chromium that this version of
 * Playwright has installed, where it is there and `CHROME` names no other.
 */
export function withBrowser(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const pinned = chromium.executablePath();
  const CHROME = env.CHROME ?? (existsSync(pinned) ? pinned : undefined);
  console.log(`Bombadil starts ${CHROME ?? "the browser it finds"}`);
  return CHROME === undefined ? env : { ...env, CHROME };
}
