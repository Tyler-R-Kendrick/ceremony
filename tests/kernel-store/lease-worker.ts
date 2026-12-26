/**
 * A process that drives a run. It calls `advance` once for each message it is
 * sent and answers with what that returned. Told to halt, it stops for good at
 * that point of its first step and says so: whoever started it kills it there.
 */
import {
  call,
  haltedAfter,
  openAt,
  putsStep,
  type Place,
  type Shop,
} from "./lease-run.js";

export const halts = [
  "before the request",
  "during the request",
  "after the response",
  "after the journal entry",
] as const;
export type Halt = (typeof halts)[number];

export interface Orders {
  readonly place: Place;
  /** The one key of the store, in hexadecimal digits. */
  readonly key: string;
  readonly shop: string;
  readonly runId: string;
  readonly halt?: Halt;
}

const given = process.env.CEREMONY_LEASE_WORKER;
if (given !== undefined) {
  const { place, key, shop, runId, halt } = JSON.parse(given) as Orders;
  const say = (message: unknown) => process.send?.(message);
  const stop = (at: Halt): Promise<void> => {
    if (halt !== at) return Promise.resolve();
    say({ halted: at });
    return new Promise(() => {});
  };
  const http: Shop = {
    place: async () => {
      await stop("before the request");
      const response = await fetch(`${shop}/${runId}`, {
        method: "POST",
        headers: halt === "during the request" ? { "x-hold": "yes" } : {},
      });
      const order = await response.text();
      await stop("after the response");
      return order;
    },
    find: async () => {
      const response = await fetch(`${shop}/${runId}`);
      return response.ok ? response.text() : undefined;
    },
  };
  const store = haltedAfter(
    openAt(place, {
      current: "first",
      keys: { first: Buffer.from(key, "hex") },
    }),
    putsStep("end"),
    () => stop("after the journal entry"),
  );
  process.on("message", () => {
    call(store, runId, http).then(
      (status) => say({ status }),
      (error: unknown) => say({ error: String(error) }),
    );
  });
  say({ ready: true });
}
