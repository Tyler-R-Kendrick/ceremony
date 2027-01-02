/*
 * No answer with a secret of the request in it is kept, however the provider writes
 * the secret and whatever it writes around it: each character as it is or in the
 * escapes of a form (RFC 6749, appendix B), one way or the other for each.
 *
 * The step is the production one, of a token exchange. The answers are written by
 * hand and were recorded from no provider. Every credential is made up.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as oauth from "oauth4webapi";
import {
  issuerPolicy,
  tokenTypeIdentifiers,
} from "../../src/server/connectors/auth/policy.js";
import { CALL_MS } from "../../src/server/kernel/calls.js";
import { exchangeOperators } from "../../src/server/kernel/token-exchange.js";
import { options } from "../kernel/support.js";

const ISSUER = "https://provider.example";
const AUDIENCE = "billing";

/** What is sent in secret. Without a secret of the client there is no client. */
interface Sent {
  readonly subjectToken: string;
  readonly client?: { readonly id: string; readonly secret: string };
}

/** One exchange, whose answer has what `say` makes of the headers of the request. */
async function exchange(
  { subjectToken, client }: Sent,
  say: (authorization: string) => Readonly<Record<string, string>>,
) {
  const { exchange: step } = exchangeOperators({
    server: {
      issuer: ISSUER,
      metadata: { issuer: ISSUER, token_endpoint: `${ISSUER}/token` },
      source: "configured",
      discovery: { state: "disabled", issuer: ISSUER },
      refused: [],
      allowLoopbackHttp: false,
    },
    clients: {
      held: async () => ({
        profile: "pre-registered",
        source: "configuration",
        client: { client_id: client?.id ?? "public" },
        method: client === undefined ? "none" : "client_secret_basic",
        redirectUri: "https://ceremony.example/",
        authentication: () =>
          client === undefined
            ? oauth.None()
            : oauth.ClientSecretBasic(client.secret),
      }),
    },
    redirectUri: "https://ceremony.example/",
    scopes: [],
    policy: issuerPolicy({
      issuer: ISSUER,
      tokenExchange: { enabled: true, audiences: [AUDIENCE] },
    }).tokenExchange,
    audience: AUDIENCE,
    subjectTokenType: tokenTypeIdentifiers.accessToken,
    verify: async () => true,
    fetch: async (_, init) =>
      Response.json({
        access_token: "new",
        issued_token_type: tokenTypeIdentifiers.accessToken,
        token_type: "Bearer",
        expires_in: 3600,
        ...say(new Headers(init?.headers).get("authorization") ?? ""),
      }),
  });
  return step({
    values: { subjectToken },
    idempotencyKey: "key",
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof step>[0]);
}

/** The ways to write a character so that whoever reads a form has it. */
const ways = ["as it is", "%AF", "%af", "for a space"] as const;
type Way = (typeof ways)[number];

function written(character: string, way: Way): string {
  if (way === "as it is") return character;
  if (way === "for a space") {
    return character === " " ? "+" : character === "+" ? " " : character;
  }
  return [...Buffer.from(character)]
    .map((byte) => {
      const digits = byte.toString(16).padStart(2, "0");
      return `%${way === "%AF" ? digits.toUpperCase() : digits}`;
    })
    .join("");
}

/** Digits of an escape, what a form escapes, and the pieces of an escape. */
const pieces = [..."%%%+ /=&:~", ..."0245abfAF", "%2", "%25", "%2B", "é", "🔑"];
const textOf = (from: readonly string[], minLength = 0) =>
  fc
    .array(fc.constantFrom(...from), { minLength, maxLength: 12 })
    .map((all) => all.join(""));
const secretText = fc.oneof(
  textOf(pieces, 1),
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 12 }),
);
/** For each character the way it is written, in turn. */
const mixed = fc.oneof(
  fc.constantFrom(...ways).map((way) => [way]),
  fc.array(fc.constantFrom(...ways), { minLength: 1, maxLength: 12 }),
);
const write = (text: string, how: readonly Way[]): string =>
  [...text]
    .map((character, at) => written(character, how[at % how.length] as Way))
    .join("");

/** Whether the secret is there once the whole text is read as one form. */
const isPlain = (text: string, secret: string): boolean =>
  text.includes(secret) ||
  (new URLSearchParams(`t=${text.replaceAll("&", "%26")}`).get("t") ?? "")
    .replaceAll("+", " ")
    .includes(secret.replaceAll("+", " "));

test("an answer with a secret in it is refused, however it is written and whatever is around it", async () => {
  let hidden = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        subjectToken: secretText,
        id: textOf([..."abi:+é"], 1),
        secret: secretText,
      }),
      fc.constantFrom("subject", "secret", "basic"),
      fc.constantFrom("scope", "access_token"),
      textOf(pieces),
      mixed,
      textOf(pieces),
      async (
        { subjectToken, id, secret },
        which,
        place,
        before,
        how,
        after,
      ) => {
        const sent = { subjectToken, client: { id, secret } };
        await assert.rejects(
          exchange(sent, (authorization) => {
            const repeated = {
              subject: subjectToken,
              secret,
              basic: authorization.replace("Basic ", ""),
            }[which];
            const text = `${before}${write(repeated, how)}${after}`;
            if (!isPlain(text, repeated)) hidden += 1;
            return { [place]: text };
          }),
          { message: "exchange: the answer repeats a secret that was sent" },
        );
      },
    ),
    options,
  );
  // The cases that one reading of the whole text does not find.
  assert.ok(hidden * 50 >= options.numRuns, `${hidden} of ${options.numRuns}`);
});

test("an answer with all of a secret but one character is kept as it came", async () => {
  // Nothing here writes a "Q" or, as there is no "1" on its own, its escape.
  assert.equal(written("Q", "%AF"), "%51");
  assert.ok(!pieces.some((piece) => piece.includes("1") || piece === "Q"));
  await fc.assert(
    fc.asyncProperty(
      textOf(pieces),
      textOf(pieces),
      textOf([...pieces, "%5", "Z"]),
      mixed,
      textOf(pieces),
      async (first, last, instead, how, around) => {
        const near = `${write(first, how)}${instead}${write(last, how)}`;
        const scope = `${around}${near}${around}`;
        const said = await exchange(
          { subjectToken: `${first}Q${last}` },
          () => ({ scope }),
        );
        assert.ok(said.outcome === "exchanged", JSON.stringify(said));
        assert.deepEqual(said.values.accessToken.scope, scope);
      },
    ),
    options,
  );
});

test("the longest answer is looked through in little time, however often a secret almost begins in it", async () => {
  for (const [subjectToken, unit] of [
    // Each percent sign may be itself or the beginning of an escape.
    [`${"%25".repeat(1300)}x`, "%25"],
    [`${"a".repeat(4000)}x`, "a"],
    [`${"a".repeat(4000)}x`, "%61"],
  ] as const) {
    const scope = unit.repeat(Math.floor(1_000_000 / unit.length));
    const began = performance.now();
    const said = await exchange({ subjectToken }, () => ({ scope }));
    const took = performance.now() - began;
    assert.equal(said.outcome, "exchanged");
    // Longer than a whole step may take, it would be of no use.
    assert.ok(took < CALL_MS, `${unit}: ${Math.round(took)} ms`);
    await assert.rejects(
      exchange({ subjectToken }, () => ({ scope: `${scope}x` })),
      /repeats a secret/,
    );
  }
});
