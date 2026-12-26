/**
 * What a vault seen through `asking` says of a change to a value it has not,
 * and what a person's answer is worth when it names the button and not what
 * came of it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  memoryJournal,
  memoryVault,
  type JournalEntry,
} from "../../src/kernel/index.js";

const flow = asking(catalog.oauthAuthorizationCode, { scopes: ["read"] });
const token = (name: string) => ({
  token: name,
  expiresAt: "2030-01-01T00:00:00Z",
});

test("deleting a value that is not there succeeds, unless one was there since the version named", async () => {
  const view = flow.view(memoryVault());
  assert.equal(await view.delete("accessToken"), true);
  const never = await view.version("accessToken");
  assert.equal(await view.delete("accessToken", never), true);

  await view.put("accessToken", token("first"));
  const first = await view.version("accessToken");
  assert.equal(await view.delete("accessToken", first), true);
  assert.equal(await view.get("accessToken"), undefined);
  assert.equal(await view.delete("accessToken", first), false);
  assert.equal(await view.delete("accessToken", never), false);
  assert.equal(await view.delete("accessToken"), true);
});

/** How a request ends when `button` is pressed and the host has `scope`. */
async function pressed(button: string, scope: string) {
  const journal: JournalEntry[] = [];
  const asked = asking(catalog.oauthAuthorizationCode, {
    scopes: ["read", "write"],
  });
  const probe = async () => ({ held: false });
  const deps = {
    runId: "pressed",
    adapters: {
      probes: {
        client: async () => ({ held: true, value: { clientId: "client" } }),
        accessToken: probe,
      },
      operators: {
        exchangeCode: async () => ({ outcome: "unreachable" }),
      },
    } as never,
    journal: memoryJournal(journal),
    vault: memoryVault(),
  };
  const open = await asked.advance(deps);
  assert.ok(open.status === "awaiting");
  const { requestId, interface: page } = open.request;
  const action = page.actions.find(({ outcome }) => outcome === button);
  assert.ok(action, `no button for ${button}`);
  await asked.advance(deps, {
    requestId,
    action: action.id,
    values: {
      authorizationCode: { code: "code", verifier: "verifier", scope },
    },
  });
  return journal.flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "act"
      ? [entry.result.outcome]
      : [],
  )[0];
}

test("a button for less than was asked is no approval, and any other button is what it says", async () => {
  assert.equal(await pressed("approved", "read write"), "approved");
  assert.equal(await pressed("approved", "read"), "requestRejected");
  assert.equal(await pressed("declined", "read"), "declined");
});
