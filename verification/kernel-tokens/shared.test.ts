import assert from "node:assert/strict";
import test from "node:test";
import { KERNEL_CLIENT_CREDENTIALS_PATH } from "../../src/server/kernel/client-credentials-routes.js";
import { open } from "../../tests/kernel-bind/host.js";
import {
  assertSame,
  Caller,
  closing,
  endsOf,
  Issuer,
  LEASE_IS_OVER,
  meetings,
  memory,
  stateOf,
  vaultsOf,
} from "./meets.js";

const RUNS = `${KERNEL_CLIENT_CREDENTIALS_PATH}runs`;

/** The number of the access token in a value of a vault. */
const tokenIn = (value: unknown): string | undefined =>
  /access-(\d+)/.exec(JSON.stringify(value) ?? "")?.[1];

/** Two sessions of one tenant, each of which begins a run. */
async function pair() {
  const issuer = new Issuer();
  const { t, close } = closing();
  const disk = memory();
  const { store } = disk;
  const host = open(t, { store, kernelClientCredentials: issuer.host });
  const said = ["dead", "dead"];
  const begins = (at: number) => async () => {
    const browser = host.as({
      sessionId: `session-${at}`,
      capabilities: ["executor"],
    });
    const response = await browser.post(RUNS, { provider: "crm" });
    const state = await stateOf(response);
    said[at] = state.status === "success" ? "has" : "later";
    return response;
  };
  return {
    requests: [begins(0), begins(1)] as const,
    third: begins(2),
    issuer,
    later: host.later,
    end: async () => {
      const values = await vaultsOf(store);
      const kept = values.map(tokenIn).find((token) => token !== undefined);
      return `asked ${issuer.asked.length}; first ${said[0]}, second ${said[1]}; kept ${kept ?? 0}`;
    },
    close: async () => {
      await close();
      await disk.close();
    },
  };
}

test("MeetsShared: two runs that want the token of the tenant leave what they leave in the model", async () => {
  const ends = await meetings(pair, ["none", "leaves", "dies", "stalls"]);
  assertSame(await endsOf("SharedMeets", "MeetsShared"), ends);
});

/** What BrokenSharedKeepKnown leaves out. */
test("what a late caller got does not replace the token there is", async () => {
  const { requests, later, end, close } = await pair();
  const [late, next] = requests;
  const first = await Caller.of(late);
  await first.until("answered");
  later(LEASE_IS_OVER);
  await next();
  await first.finish();
  assert.match(await end(), /^asked 2; .* kept 2$/);
  await close();
});

/** What BrokenSharedUnlockMine leaves out. */
test("a late caller leaves the trade of the next one alone", async () => {
  const { requests, third, issuer, later, close } = await pair();
  // What it is told leaves no token behind, which nobody else would ask for then.
  issuer.instead.push(() => new Response(null, { status: 503 }));
  const late = await Caller.of(requests[0]);
  await late.until("answered");
  later(LEASE_IS_OVER);
  const next = await Caller.of(requests[1]);
  await next.until("answered");
  await late.finish();
  // The next one is out still, so nobody else asks.
  await (await Caller.of(third)).finish();
  assert.equal(issuer.asked.length, 2);
  await next.finish();
  await close();
});
