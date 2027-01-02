/** What a person does, and what goes wrong around them, for the scenarios. */
import assert from "node:assert/strict";
import type { JournalEntry } from "../../src/kernel/index.js";
import {
  ACCOUNT,
  type Browser,
  type GitHub,
  type Host,
  TENANT,
} from "./host.js";

/** How each step of a run ended, in order. */
export const outcomes = (entries: readonly JournalEntry[]): string[] =>
  entries.flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "act"
      ? [entry.result.outcome]
      : [],
  );

/** The connection is reset once the request is out, and GitHub did nothing. */
export const reset = (): never => {
  const cause = Object.assign(new Error("other side closed"), {
    code: "UND_ERR_SOCKET",
  });
  throw new TypeError("fetch failed", { cause });
};

/** GitHub does what it is asked for, and its reply never arrives. */
export const lostReply =
  (github: GitHub) =>
  async (request: Request): Promise<Response> => {
    await github.fetch(request);
    return reset();
  };

/** GitHub's own answer, from the moment it is released. */
export function gate(github: GitHub) {
  let arrived!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (arrived = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const say = async (request: Request): Promise<Response> => {
    arrived();
    await released;
    return github.fetch(request);
  };
  return { say, waiting, release };
}

/** What the person reads in an answer of the host. */
export const textOf = (response: Response): Promise<string> => response.text();

/**
 * Whoever has a run is given up on, as when a minute has passed since they last
 * said they were there. The store measures that by its own clock, which `later`
 * does not move, so their leases are ended instead: nothing they do counts now.
 */
export const givenUpOn = (
  host: Pick<Host, "store"> & { readonly as?: unknown },
): Promise<void> =>
  host.store.transaction(async (tx) => {
    for (const { id } of await tx.list(TENANT, "kernel-journal", 1000)) {
      await tx.cancel({ tenant: TENANT, kind: "kernel-journal", id });
    }
  });

/**
 * The person asks for the connection and does what they are asked for, waiting
 * where they are told to, until they have it. More than a few times is as good
 * as never.
 */
export async function finish(
  host: Host,
  browser: Browser,
  what = "",
  account = ACCOUNT,
): Promise<void> {
  const { github } = host;
  const seen: string[] = [];
  for (let turn = 0; turn < 8; turn += 1) {
    const state = await browser.begin();
    const { runId, status } = state;
    if (status === "success") return;
    if (status === "awaiting") {
      const { operator } = state.request;
      seen.push(operator);
      if (operator === "registerApp") {
        await browser.get(github.create(await browser.page(runId), account));
      } else {
        assert.equal(operator, "installApp", what);
        const address = await browser.installAt(runId);
        if (new URL(address).origin !== "https://github.com") continue;
        await browser.get(github.install(address, { account }));
      }
      continue;
    }
    seen.push(status);
    if (status === "failed") continue;
    const moment = status === "waiting" ? state.wakeAt : state.until;
    host.later(Math.max(0, moment - Date.now()) + 1);
  }
  assert.fail(`the person is stranded: ${what}: ${seen.join(", ")}`);
}
