/**
 * A provider that repeats a secret as it was written in the request. A token request
 * is a form (RFC 6749, appendix B), so what is not a letter or a digit may look
 * otherwise there than in the secret, and whoever reads it can still have the secret
 * of it.
 *
 * The provider is the double of `machine-host.ts`. The answers are written by hand,
 * and were recorded from no provider: RFC 6749 and RFC 8693 have none do that.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { issuerPolicy } from "../../src/server/connectors/auth/policy.js";
import { recordKinds } from "../../src/server/persistence/index.js";
import { type State, TENANT } from "./host.js";
import {
  asks,
  AUDIENCE,
  drive,
  machineProvider,
  type MachineHost,
  openMachine,
  RUNS_OF,
  TOKEN,
} from "./machine-host.js";
import { openOAuth, type Provider, SCOPES } from "./oauth-host.js";

/** Each has every kind of character that a form writes in another way. */
const SECRET = "canary+Client/Secret=0123:456~789 %41&-_.*x";
const SUBJECT = "opaque+Subject/Token:0123456789 %41&~-_.*==";

/** The text of a field as it is in a form, before anybody reads the form. */
const rawIn = (form: string, name: string): string =>
  form
    .split("&")
    .find((field) => field.startsWith(`${name}=`))
    ?.slice(name.length + 1) ?? "";

/** Other ways to write the same text, and whoever reads a form reads each. */
const rewritten = {
  "as it was sent": (raw: string) => raw,
  "with small letters in its escapes": (raw: string) =>
    raw.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
  "with an escape for each space": (raw: string) => raw.replaceAll("+", "%20"),
  "with an escape for each character": (raw: string) =>
    [...Buffer.from(new URLSearchParams(`raw=${raw}`).get("raw") ?? "")]
      .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
      .join(""),
  "with an escape only where an address has one": (raw: string) =>
    encodeURI(new URLSearchParams(`raw=${raw}`).get("raw") ?? ""),
};

const places = {
  "in the scope": (text: string) => ({
    scope: `items.read items.write ${text}`,
  }),
  "as the token": (text: string) => ({ access_token: text }),
  "in the token": (text: string) => ({ access_token: `new.${text}.token` }),
};
type Place = (text: string) => Readonly<Record<string, string>>;

/** Answers with a good token, but for what `textOf` has of the request in `place`. */
function repeats(
  api: Provider,
  place: Place,
  textOf: (form: string, authorization: string) => string,
): { said: string } {
  const last = { said: "" };
  for (let time = 0; time < 10; time += 1) {
    api.instead.push({
      path: TOKEN,
      say: async (request) => {
        last.said = textOf(
          await request.text(),
          request.headers.get("authorization") ?? "",
        );
        return Response.json({
          access_token: await api.server.mintToken({
            subject: "alice",
            audience: [AUDIENCE],
          }),
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "items.read items.write",
          ...place(last.said),
        });
      },
    });
  }
  return last;
}

async function assertRefused(
  host: MachineHost,
  api: Provider,
  secret: string,
  last: { readonly said: string },
): Promise<void> {
  const over = await drive(host, host.as());
  assert.ok(last.said.length >= 20, `the provider repeated: ${last.said}`);
  assert.ok(asks(api) > 0);
  assert.equal(over.status, "failed", JSON.stringify(over));
  const kept = await host.everything();
  for (const text of [last.said, secret]) {
    assert.ok(!kept.includes(JSON.stringify(text).slice(1, -1)), text);
  }
}

/** The token of alice, which nobody but the provider can read. */
const exchangeOf = (
  t: TestContext,
  api: Provider,
  token = SUBJECT,
): MachineHost =>
  openMachine(t, "token-exchange", api, {
    subject: async () => ({ token, subject: "alice" }),
  });

const methods = ["client_secret_post", "client_secret_basic"] as const;
type Method = (typeof methods)[number];

const providerFor = (t: TestContext, clientAuthentication: Method) =>
  machineProvider(
    t,
    "client-credentials",
    {},
    {
      registration: {
        allowed: ["pre-registered"],
        clientIdConfiguration: "CLIENT_ID",
        clientSecretConfiguration: "CLIENT_SECRET",
        clientAuthentication,
      },
    },
  );

/** A host of client credentials with this secret. */
function hostOf(t: TestContext, api: Provider, secret = SECRET): MachineHost {
  const values: Readonly<Record<string, string>> = {
    CLIENT_ID: "api-client",
    CLIENT_SECRET: secret,
  };
  const host = openOAuth(t, [api], {
    kernelClientCredentials: {
      provider: async () => ({
        configurationVersion: "v1",
        policy: issuerPolicy(api.policy),
        scopes: SCOPES,
        configuration: {
          read: async (key) => values[key],
          present: async (keys) => new Set(keys.filter((key) => key in values)),
          revision: async () => "v1",
        },
      }),
      fetch: (input, init) =>
        api.fetch(new Request(input as string, init as RequestInit)),
    },
  });
  const path = RUNS_OF["client-credentials"];
  const stateIn = async (answer: Promise<Response>): Promise<State> =>
    (await (await answer).json()) as State;
  return {
    ...host,
    askedFor: [],
    everything: () =>
      host.store.transaction(async (tx) => {
        const all: unknown[] = [];
        for (const kind of recordKinds) {
          all.push(...(await tx.list(TENANT, kind, 1000)));
        }
        return JSON.stringify(all);
      }),
    as: (person) => {
      const { get, post } = host.as(person);
      return {
        get,
        post,
        begin: () => stateIn(post(path, { provider: api.name })),
        state: (runId) => stateIn(get(`${path}/${runId}`)),
      };
    },
  };
}

/** The credentials of HTTP Basic, which are the base64 of two parts of a form. */
const basicIn = (authorization: string): string =>
  authorization.replace("Basic ", "");
const secretSent: Record<Method, (form: string, basic: string) => string> = {
  client_secret_post: (form) => rawIn(form, "client_secret"),
  client_secret_basic: (_, basic) =>
    Buffer.from(basicIn(basic), "base64").toString().split(":")[1] ?? "",
};

for (const [how, rewrite] of Object.entries(rewritten)) {
  test(`an answer that repeats the token that is traded, ${how}, is not kept`, async (t) => {
    const api = await machineProvider(t, "token-exchange");
    const last = repeats(api, places["in the scope"], (form) =>
      rewrite(rawIn(form, "subject_token")),
    );
    await assertRefused(exchangeOf(t, api), api, SUBJECT, last);
    assert.notEqual(last.said, SUBJECT);
  });

  for (const method of methods) {
    for (const [where, place] of Object.entries(places)) {
      test(`an answer that repeats the secret of the client ${where}, ${how}, is not kept (${method})`, async (t) => {
        const api = await providerFor(t, method);
        const last = repeats(api, place, (form, authorization) =>
          rewrite(secretSent[method](form, authorization)),
        );
        await assertRefused(hostOf(t, api), api, SECRET, last);
        assert.notEqual(last.said, SECRET);
      });
    }
  }
}

test("an answer that repeats the whole request is not kept", async (t) => {
  const traded = await machineProvider(t, "token-exchange");
  const form = repeats(traded, places["in the scope"], (all) => all);
  await assertRefused(exchangeOf(t, traded), traded, SUBJECT, form);

  const posted = await providerFor(t, "client_secret_post");
  const all = repeats(posted, places["in the token"], (text) => text);
  await assertRefused(hostOf(t, posted), posted, SECRET, all);

  const basic = await providerFor(t, "client_secret_basic");
  const header = repeats(basic, places["in the token"], (_, text) =>
    encodeURIComponent(text),
  );
  await assertRefused(hostOf(t, basic), basic, SECRET, header);
});

test("a secret that comes back as it is, is not kept, whatever is in it", async (t) => {
  const traded = await machineProvider(t, "token-exchange");
  const token = repeats(traded, places["in the scope"], () => SUBJECT);
  await assertRefused(exchangeOf(t, traded), traded, SUBJECT, token);

  for (const method of methods) {
    const api = await providerFor(t, method);
    const last = repeats(api, places["in the token"], () => SECRET);
    await assertRefused(hostOf(t, api), api, SECRET, last);
  }
});

test("an answer without a secret in it is kept, whatever else it has", async (t) => {
  const other = "a%2Bb+c%zz&d=e%";
  const traded = await machineProvider(t, "token-exchange");
  repeats(traded, places["in the scope"], () => other);
  const exchange = exchangeOf(t, traded);
  assert.equal((await drive(exchange, exchange.as())).status, "success");
  assert.ok((await exchange.everything()).includes(other));

  for (const method of methods) {
    for (const place of Object.values(places)) {
      const api = await providerFor(t, method);
      repeats(api, place, () => other);
      const host = hostOf(t, api);
      assert.equal((await drive(host, host.as())).status, "success");
      assert.ok((await host.everything()).includes(other));
    }
  }
});

/**
 * What a provider writes right before the secret. Whoever reads the whole text as a
 * form takes a percent sign and two digits after it for one character, so either of
 * these would take the first digits of the secret with it.
 */
const strays = ["100%", "100%4"];
/** Each begins with two digits of an escape, and has what a form escapes. */
const STRAY_SECRET = "abClient+Secret/0123456789==";
const STRAY_SUBJECT = "abOpaque+Subject/0123456789==";

for (const stray of strays) {
  test(`an answer that repeats the token that is traded, after "${stray}", is not kept`, async (t) => {
    const api = await machineProvider(t, "token-exchange");
    const last = repeats(
      api,
      places["in the scope"],
      (form) => `${stray}${rawIn(form, "subject_token")}`,
    );
    const host = exchangeOf(t, api, STRAY_SUBJECT);
    await assertRefused(host, api, STRAY_SUBJECT, last);
    assert.equal(last.said, `${stray}${encodeURIComponent(STRAY_SUBJECT)}`);
  });

  for (const method of methods) {
    for (const [where, place] of Object.entries(places)) {
      test(`an answer that repeats the secret of the client ${where}, after "${stray}", is not kept (${method})`, async (t) => {
        const api = await providerFor(t, method);
        const last = repeats(
          api,
          place,
          (form, authorization) =>
            `${stray}${secretSent[method](form, authorization)}`,
        );
        const host = hostOf(t, api, STRAY_SECRET);
        await assertRefused(host, api, STRAY_SECRET, last);
        assert.equal(last.said, `${stray}${encodeURIComponent(STRAY_SECRET)}`);
      });
    }
  }
}
