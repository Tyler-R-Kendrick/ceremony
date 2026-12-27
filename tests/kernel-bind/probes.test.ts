/**
 * What the probes of the GitHub connection make of an answer: a fact is gone
 * only where GitHub says so, and anything else says nothing. The answers have
 * the shape GitHub documents. All are made up.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  githubFacts,
  type GitHubHost,
} from "../../src/server/kernel/probes.js";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const app = { appId: 42, slug: "ceremony", privateKey };
const target = { login: "Octo-Org", kind: "Organization" as const };
const installation = {
  id: 7,
  app_id: 42,
  account: { login: "octo-org" },
  suspended_at: null,
  permissions: { contents: "read", metadata: "read" },
};
const identity = {
  id: 42,
  slug: "ceremony",
  owner: { login: "octo-org" },
  permissions: { contents: "write" },
};
const inAnHour = new Date(Date.now() + 3_600_000).toISOString();
const token = { token: "ghs_made_up", expiresAt: inAnHour };

type Answer = () => Response;
const says =
  (body: unknown, status = 200): Answer =>
  () =>
    Response.json(body, { status });

/** The facts of a host, with these values kept and this answer from GitHub. */
const asked = (
  answer: Answer | undefined,
  values: Readonly<Record<string, unknown>> = { app, target, token },
  host: Partial<GitHubHost> = { account: target.login },
) => {
  const calls: string[] = [];
  const facts = githubFacts(
    { allows: async () => false, ...host },
    {
      fetch: async (input) => {
        calls.push(new URL(String(input)).pathname);
        assert.ok(answer, "GitHub is not asked");
        return answer();
      },
    },
  );
  const context = { read: async (fact: string) => values[fact] };
  return { facts, calls, context };
};

const NO = { held: false };

test("an answer that is no answer says nothing of any fact", async () => {
  for (const answer of [
    says({}, 500),
    says({}, 503),
    says({}, 429),
    says({}, 418),
    says({ something: "else" }),
  ]) {
    const { facts, context } = asked(answer);
    await assert.rejects(facts.probes.app(context));
    await assert.rejects(facts.probes.installation(context));
    await assert.rejects(facts.account("octo-org"));
    await assert.rejects(facts.installation(app, target, 7));
  }
  for (const status of [404, 418, 429, 503]) {
    const { facts, context } = asked(says({}, status));
    await assert.rejects(facts.probes.token(context), String(status));
  }
});

test("an app counts only while GitHub knows it, as the target's, with the permission", async () => {
  const { facts, context } = asked(says({ ...identity, slug: "renamed" }));
  assert.deepEqual(await facts.probes.app(context), {
    held: true,
    value: { ...app, slug: "renamed" },
  });
  for (const answer of [
    says({}, 401),
    says({}, 404),
    says({ ...identity, id: 43 }),
    says({ ...identity, owner: { login: "somebody-else" } }),
    says({ ...identity, permissions: { metadata: "read" } }),
  ]) {
    const { facts, context } = asked(answer);
    assert.deepEqual(await facts.probes.app(context), NO);
  }
  for (const values of [
    { target },
    { app },
    { target, app: { ...app, privateKey: "no key" } },
  ]) {
    const { facts, context } = asked(undefined, values);
    assert.deepEqual(await facts.probes.app(context), NO);
  }
});

test("an installation counts only as this app's, on the target, and usable", async () => {
  const held = { held: true, value: { installationId: 7 } };
  const organization = asked(says(installation));
  assert.deepEqual(
    await organization.facts.probes.installation(organization.context),
    held,
  );
  assert.deepEqual(organization.calls, ["/orgs/Octo-Org/installation"]);
  const person = asked(says(installation), {
    app,
    target: { ...target, kind: "User" },
  });
  assert.deepEqual(
    await person.facts.probes.installation(person.context),
    held,
  );
  assert.deepEqual(person.calls, ["/users/Octo-Org/installation"]);
  for (const answer of [
    says({}, 401),
    says({}, 404),
    says({ ...installation, app_id: 43 }),
    says({ ...installation, account: { login: "somebody-else" } }),
    says({ ...installation, suspended_at: "2026-01-01T00:00:00Z" }),
    says({ ...installation, permissions: { metadata: "read" } }),
  ]) {
    const { facts, context } = asked(answer);
    assert.deepEqual(await facts.probes.installation(context), NO);
    assert.equal(await facts.installation(app, target, 7), undefined);
  }
  const other = asked(says(installation));
  assert.equal(await other.facts.installation(app, target, 8), undefined);
});

test("a token counts while GitHub takes it, and has to last a while longer", async () => {
  const good = asked(says({ total_count: 0, repositories: [] }));
  assert.deepEqual(await good.facts.probes.token(good.context), {
    held: true,
    value: token,
  });
  for (const status of [401, 403]) {
    const { facts, context } = asked(says({ message: "no" }, status));
    assert.deepEqual(await facts.probes.token(context), NO);
  }
  const soon = new Date(Date.now() + 30_000).toISOString();
  for (const values of [{}, { token: { ...token, expiresAt: soon } }]) {
    const { facts, context } = asked(undefined, values);
    assert.deepEqual(await facts.probes.token(context), NO);
  }
});

test("the target is the host's account, or one the host still allows", async () => {
  const found = asked(says({ login: "Octo-Org", type: "Organization" }), {});
  assert.deepEqual(await found.facts.probes.target(found.context), {
    held: true,
    value: target,
  });
  // The account of the host changed after this was kept.
  const old = asked(says({ login: "Octo-Org", type: "Organization" }), {
    target: { login: "before", kind: "User" },
  });
  assert.deepEqual(await old.facts.probes.target(old.context), {
    held: true,
    value: target,
  });
  for (const answer of [
    says({}, 404),
    says({ login: "renamed-since", type: "User" }),
  ]) {
    const { facts, context } = asked(answer, {});
    assert.deepEqual(await facts.probes.target(context), NO);
  }
  for (const yes of [true, false]) {
    const { facts, context } = asked(
      undefined,
      { target },
      { allows: async () => yes },
    );
    assert.equal((await facts.probes.target(context)).held, yes);
  }
  const { facts } = asked(undefined);
  assert.equal(await facts.account("../../user"), undefined);
});
