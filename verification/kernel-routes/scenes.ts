/** What the tests of the routes share: hosts on each store, and who comes to them. */
import type { TestContext } from "node:test";
import { githubAppAccess } from "../../src/kernel/flows/github-app.js";
import { storeVault } from "../../src/kernel/store/index.js";
import { onPostgres } from "../../tests/kernel-store/backends.js";
import {
  ACCOUNT,
  alice,
  type Browser,
  GitHub,
  type Host,
  TENANT,
} from "../../tests/kernel-bind/host.js";
import { textOf } from "../../tests/kernel-bind/person.js";
import { openInTurns, type Turns, type TurnsOptions } from "./turns.js";

export const STORES = ["SQLite", "PostgreSQL"] as const;

/** Opens a host with an empty store, as often as it is called. */
export type Opens = (
  options?: Omit<TurnsOptions, "store">,
  github?: GitHub,
) => Promise<Turns>;

/**
 * Hosts on this store, each to be closed before the next. With `inside`, that is
 * called on PostgreSQL before every read and write of whose a run is, and of which
 * one is the last, within a transaction too.
 */
export async function hostsOn(
  t: TestContext,
  name: (typeof STORES)[number],
  inside?: (operation: string) => Promise<void>,
): Promise<Opens> {
  if (name === "SQLite") {
    return async (options, github = new GitHub()) =>
      openInTurns(github, options);
  }
  const { stores, run } = await onPostgres(t);
  const [store] = stores;
  return async (options, github = new GitHub()) => {
    await run(
      "TRUNCATE ceremony_records, ceremony_claims, ceremony_retired, ceremony_lease_base",
    );
    return openInTurns(github, {
      ...options,
      store: {
        close: async () => {},
        transaction: (work) =>
          store.transaction((tx) => {
            if (inside === undefined) return work(tx);
            return work({
              ...tx,
              get: async (key) => {
                if (key.kind === "session") await inside("get");
                return tx.get(key);
              },
              put: async (...put) => {
                if (put[0].kind === "session") await inside("put");
                return tx.put(...put);
              },
            });
          }),
      },
    });
  };
}

/** Two sessions of one person, each with a new app and the way back from it. */
export async function twoApps(host: Host) {
  const come = async (sessionId: string) => {
    const browser = host.as({ sessionId });
    const { runId } = await browser.begin();
    return { browser, runId, page: await browser.page(runId) };
  };
  const a = await come("session-a");
  const b = await come("session-b");
  return [
    { ...a, back: host.github.create(a.page) },
    { ...b, back: host.github.create(b.page) },
  ] as const;
}

/** What is kept of a run beside its journal. */
interface Kept {
  readonly id: string;
  readonly sessionId: string;
  readonly configurationVersion: string;
}

/** Every run that was ever begun or handed over to. */
export const runsOf = async ({ store }: Host): Promise<Kept[]> =>
  (
    await store.transaction((tx) => tx.list<Kept>(TENANT, "session", 1000))
  ).flatMap(({ id, value }) =>
    id.startsWith("kernel-github-run:") ? [value] : [],
  );

/**
 * The runs of a session that wait for the person, as the addresses of all its runs
 * answer now. One that has ended and one that the host refuses are none.
 */
export async function openRuns(
  host: Host,
  browser: Browser,
  sessionId: string,
): Promise<string[]> {
  const open = new Set<string>();
  for (const run of await runsOf(host)) {
    if (run.sessionId !== sessionId) continue;
    const response = await browser.get(`/api/v1/kernel/github/runs/${run.id}`);
    if (response.status === 403) continue;
    const { runId, status } = JSON.parse(await textOf(response)) as {
      runId: string;
      status: string;
    };
    if (status !== "success" && status !== "failed") open.add(runId);
  }
  return [...open];
}

/** What is wrong with the runs of a session, which has one open run at most. */
export async function wrongWith(
  host: Host,
  browser: Browser,
  sessionId: string,
): Promise<string | undefined> {
  const before = await openRuns(host, browser, sessionId);
  if (before.length > 1) return `${before.length} open runs`;
  const { runId } = await browser.begin();
  const [open = runId] = before;
  if (open !== runId) return "a beginning goes on beside the open run";
  const after = await openRuns(host, browser, sessionId);
  return after.length > 1 ? `${after.length} open runs, once begun` : undefined;
}

/** The number of the app that all runs of the person have, under the configuration `v1`. */
export async function appKept({ store }: Host): Promise<number | undefined> {
  const vault = storeVault(store, {
    tenant: TENANT,
    vault: JSON.stringify([
      githubAppAccess.id,
      alice.subjectId,
      "v1",
      ACCOUNT.toLowerCase(),
    ]),
  });
  return ((await vault.get("app")) as { appId: number } | undefined)?.appId;
}
