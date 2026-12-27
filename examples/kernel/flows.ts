/**
 * Every flow the harness runs, by the name it is exported under. The name is
 * that of `flows.json` and of the page's address.
 */
import type { Ceremony } from "../../src/kernel/index.js";
import {
  catalog,
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/index.js";

export const flows = {
  githubAppAccess,
  githubUserAccess,
  ...catalog,
} as unknown as Readonly<Record<string, Ceremony>>;
