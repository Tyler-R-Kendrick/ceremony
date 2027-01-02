/**
 * What is written down of a refresh token: it is of one issuer, and a refresh is
 * good though the store fails to write how it ended.
 *
 * The provider is the double of `oauth-host.ts`, the first one with its refresh
 * tokens changed. None of its answers was recorded from a provider.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AsyncCeremonyStore } from "../../src/server/persistence/index.js";
import { MINUTE } from "./host.js";
import { connect, openOAuth, provider, type Provider } from "./oauth-host.js";
import { outcomes } from "./person.js";

const HOUR = 61 * MINUTE;
const SAME = "canaryRefreshTokenOfTwoIssuers";

/** Has the provider say `SAME` for the refresh token of an approval. */
function saysTheSame(one: Provider): void {
  const { own } = one;
  let real = "";
  const say: Provider["own"] = async (request) => {
    if (!/\/token$/.test(new URL(request.url).pathname)) return own(request);
    const form = new URLSearchParams(await request.text());
    const approves = form.get("refresh_token") === null;
    if (form.get("refresh_token") === SAME) form.set("refresh_token", real);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const response = await own(
      new Request(request.url, { method: "POST", headers, body: form }),
    );
    if (!approves || !response.ok) return response;
    const body = (await response.json()) as { readonly refresh_token: string };
    real = body.refresh_token;
    return Response.json({ ...body, refresh_token: SAME });
  };
  Object.assign(one, { own: say });
}

test("what one issuer replaced a token with is sent to no other that gave the same", async (t) => {
  const crm = await provider(t, "crm");
  const erp = await provider(t, "erp");
  for (const one of [crm, erp]) saysTheSame(one);
  const host = openOAuth(t, [crm, erp]);
  const browser = host.as();
  for (const one of [crm, erp]) {
    assert.equal(await connect(host, browser, one), 1);
  }
  for (let hour = 1; hour <= 2; hour += 1) {
    host.later(HOUR);
    for (const one of [crm, erp]) {
      assert.equal(await connect(host, browser, one), 0);
      assert.equal(one.grants("refresh_token").length, hour);
    }
  }
});

test("a refresh counts, where the store failed while it was written how it ended", async (t) => {
  const crm = await provider(t);
  const kept = openOAuth(t, [crm]);
  let failed = 0;
  const store: AsyncCeremonyStore = {
    close: () => kept.store.close(),
    transaction: (work) =>
      kept.store.transaction((tx) =>
        work({
          ...tx,
          put: async (key, record, revision) => {
            const { value } = (record ?? {}) as { readonly value?: unknown };
            if (
              key.kind === "kernel-vault" &&
              Object.hasOwn(Object(value) as object, "sent")
            ) {
              failed += 1;
              throw new Error("The store is not there");
            }
            return tx.put(key, record, revision);
          },
        }),
      ),
  };
  const host = openOAuth(t, [crm], { store });
  const browser = host.as();
  assert.equal(await connect(host, browser, crm), 1);
  for (let hour = 1; hour <= 2; hour += 1) {
    host.later(HOUR);
    const { runId, status } = await browser.begin();
    assert.equal(status, "success");
    assert.deepEqual(outcomes(await host.journal(runId)), ["refreshed"]);
    assert.equal(failed, hour);
  }
});
