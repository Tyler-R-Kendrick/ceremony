/** Callers of one run, in this process and in others, and what they share. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  JournalConflict,
  LEASE_MS,
  type RunStatus,
} from "../../src/kernel/index.js";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { ring, type Backend } from "./backends.js";
import { journalOf, vaultOf, type Shop } from "./lease-run.js";
import type { Halt, Orders } from "./lease-worker.js";

export function signal() {
  let fire = (): void => {};
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire: () => fire() };
}

/** Somewhere a caller is held: `reached` once it is there, until `go`. */
export function gate() {
  const reached = signal();
  const go = signal();
  return {
    reached,
    go,
    pass: async () => {
      reached.fire();
      await go.fired;
    },
  };
}
export type Gate = ReturnType<typeof gate>;

/** Waits for `what`, and fails when `work` is over before that. */
export async function until(
  what: Promise<unknown>,
  work: Promise<unknown>,
  why: string,
): Promise<void> {
  const over = work.then(
    (value) => assert.fail(`${why}: ${JSON.stringify(value)}`),
    (error: unknown) => assert.fail(`${why}: ${String(error)}`),
  );
  await Promise.race([what, over]);
}

/** A shop in this process, which counts the orders. */
export function counter() {
  const placed: string[] = [];
  return {
    placed,
    /** What one caller sees of it, held where a gate is given. */
    seenBy: (held: { placing?: Gate; finding?: Gate } = {}): Shop => ({
      place: async () => {
        await held.placing?.pass();
        const order = `order-${placed.length + 1}`;
        placed.push(order);
        return order;
      },
      find: async () => {
        await held.finding?.pass();
        return placed.at(-1);
      },
    }),
  };
}

/** A shop other processes reach. A request that asks to be held is, once done. */
export async function httpShop(t: TestContext) {
  const orders = new Map<string, string[]>();
  const held = signal();
  const server = createServer((request, response) => {
    const run = String(request.url).slice(1);
    const placed = orders.get(run) ?? [];
    if (request.method === "POST") {
      placed.push(`order-${placed.length + 1}`);
      orders.set(run, placed);
      if (request.headers["x-hold"] !== undefined) {
        held.fire();
        return;
      }
    }
    response.statusCode = placed.length > 0 ? 200 : 404;
    response.end(placed.at(-1) ?? "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    held: held.fired,
    placed: (run: string) => orders.get(run) ?? [],
  };
}

type Said =
  | { readonly ready: true }
  | { readonly halted: Halt }
  | { readonly status: RunStatus }
  | { readonly error: string };

/** Another process, ready to drive the run. It is killed at the end at last. */
export async function driver(t: TestContext, orders: Omit<Orders, "key">) {
  const child = fork(
    fileURLToPath(new URL("./lease-worker.ts", import.meta.url)),
    {
      execArgv: ["--no-experimental-webstorage", "--import", "tsx"],
      env: {
        PATH: process.env.PATH,
        CEREMONY_LEASE_WORKER: JSON.stringify({
          ...orders,
          key: Buffer.from(ring.keys.first!).toString("hex"),
        } satisfies Orders),
      },
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const gone = once(child, "exit");
  const kill = async (): Promise<void> => {
    child.kill("SIGKILL");
    assert.deepEqual(await gone, [null, "SIGKILL"]);
  };
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) await kill();
  });
  const said = async (): Promise<Said> => {
    const heard = once(child, "message") as Promise<[Said]>;
    const message = await Promise.race([heard, gone.then(() => undefined)]);
    assert.ok(message, "the process ended and nobody had ended it");
    return message[0];
  };
  assert.deepEqual(await said(), { ready: true });
  return {
    kill,
    said,
    begin: () => void child.send("advance"),
    advance: async (): Promise<RunStatus> => {
      child.send("advance");
      const answer = await said();
      assert.ok("status" in answer, JSON.stringify(answer));
      return answer.status;
    },
  };
}

/** What is kept of a run, whoever looks. */
export async function kept(store: AsyncCeremonyStore, runId: string) {
  const vault = vaultOf(store, runId);
  return {
    entries: await journalOf(store, runId).read(),
    order: await vault.get("order"),
    version: await vault.version("order"),
  };
}

/** Time passes and no lease in the store was renewed: every one is over. */
export const leasesEnd = (backend: Backend): Promise<void> =>
  backend.run("UPDATE ceremony_claims SET expires=0");

/** How many leases in the store run. None may be longer than `LEASE_MS`. */
export async function running(backend: Backend): Promise<number> {
  const left = (await backend.leases()).map((ends) => ends - Date.now());
  // The database reads the clock of this machine.
  for (const each of left) assert.ok(each <= LEASE_MS + 1_000, `${each} left`);
  return left.filter((each) => each > 0).length;
}

/**
 * The caller was told to wait: until a moment on its own clock `now`, which is
 * still to come and no further away than a lease lasts.
 */
export function assertBusy(status: RunStatus, now: () => number): void {
  assert.ok(
    status.status === "busy",
    `a caller went on while another held the run: ${JSON.stringify(status)}`,
  );
  // It was asked a moment ago.
  assert.ok(status.until > now() - 5_000, "told to wait for the past");
  assert.ok(status.until <= now() + LEASE_MS, "told to wait beyond a lease");
}

export const success = { status: "success", leftBehind: [] } as const;

/** A caller that is late may end in any way but by an error of another kind. */
export async function endOfLate(work: Promise<RunStatus>): Promise<void> {
  const [end] = await Promise.allSettled([work]);
  if (end.status === "rejected") {
    assert.ok(end.reason instanceof JournalConflict, String(end.reason));
  }
}
