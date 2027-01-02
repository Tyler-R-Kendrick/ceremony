/** The people of a host that connects them to the provider of ./meets.ts. */
import { LEASE_MS } from "../../src/kernel/index.js";
import { KERNEL_OAUTH_PATH } from "../../src/server/kernel/oauth-routes.js";
import { open, type State } from "../../tests/kernel-bind/host.js";
import { closing, memory, type Change, type Issuer } from "./meets.js";

const RUNS = `${KERNEL_OAUTH_PATH}runs`;

/**
 * A host in memory, and one person in as many sessions as are asked for. Each may name
 * the provider in its own way, and has a place of its own for its tokens then.
 */
export function world(
  issuer: Issuer,
  about?: (change: Change) => string | undefined,
) {
  const { t, close } = closing();
  const disk = memory(about);
  const host = open(t, { store: disk.store, kernelOAuth: issuer.host });
  const as = (session: string, provider = "crm") => {
    const browser = host.as({ sessionId: session });
    const begin = () => browser.post(RUNS, { provider });
    /** The return from the provider, once the person has approved. */
    const approval = async ({ runId }: State) => {
      const sent = await browser.get(`${RUNS}/${runId}/human`);
      const to = new URL(sent.headers.get("location") ?? "");
      const back = new URL(to.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", `code-${Math.random()}`);
      back.searchParams.set("state", to.searchParams.get("state") ?? "");
      return () => browser.get(back.href);
    };
    return { browser, begin, approval };
  };
  return {
    host,
    as,
    /** Lets the time pass while every caller lives, so that no lease is over. */
    lives: async (ms: number): Promise<void> => {
      for (let left = ms; left > 0; left -= LEASE_MS / 3) {
        host.later(Math.min(left, LEASE_MS / 3));
        await disk.renew();
      }
    },
    close: async () => {
      await close();
      await disk.close();
    },
  };
}
