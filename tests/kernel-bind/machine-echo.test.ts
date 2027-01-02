/**
 * A provider that repeats what it was sent in secret, in what is kept of its answer:
 * the token that is traded, or the secret of the client.
 * RFC 6749 and RFC 8693 have no provider do that. The answers are written by hand,
 * and were recorded from no provider.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  asks,
  AUDIENCE,
  drive,
  type Flow,
  flows,
  machineProvider,
  openMachine,
  TOKEN,
} from "./machine-host.js";
import type { Provider } from "./oauth-host.js";

/** What of the answer is kept, and how it can have a secret in it. */
const places = {
  "as the scope": (secret: string) => ({
    scope: `items.read items.write ${secret}`,
  }),
  "as the token": (secret: string) => ({ access_token: secret }),
  "in the token": (secret: string) => ({ access_token: `new.${secret}.token` }),
};
type Place = (secret: string) => Readonly<Record<string, string>>;

/** The provider's own answers, with `secretOf` the request in this place of them. */
function repeats(
  api: Provider,
  place: Place,
  secretOf: (request: Request) => string | Promise<string>,
): void {
  for (let time = 0; time < 10; time += 1) {
    api.instead.push({
      path: TOKEN,
      say: async (request) => {
        const secret = await secretOf(request.clone());
        const own = (await (await api.own(request)).json()) as object;
        return Response.json({ ...own, ...place(secret) });
      },
    });
  }
}

/** A token of the person that would pass for one that was issued to them. */
const good = (api: Provider): Promise<string> =>
  api.server.mintToken({
    subject: "alice",
    audience: ["ceremony", AUDIENCE],
  });

/** Only what has the signature of the issuer passes for the token of an exchange. */
const reachable = (flow: Flow, where: string, secret: "client" | "traded") =>
  flow === "client-credentials" ||
  where === "as the scope" ||
  (secret === "traded" && where === "as the token");

for (const [where, place] of Object.entries(places)) {
  if (!reachable("token-exchange", where, "traded")) continue;
  test(`an answer that repeats the token that is traded ${where} is not kept`, async (t) => {
    const api = await machineProvider(t, "token-exchange");
    const token = await good(api);
    const host = openMachine(t, "token-exchange", api, {
      subject: async () => ({ token }),
    });
    repeats(api, place, () => token);
    const over = await drive(host, host.as());
    assert.ok(!(await host.everything()).includes(token));
    assert.equal(over.status, "failed", JSON.stringify(over));
    assert.ok(asks(api) > 0);
  });
}

/** The ways a client sends its secret, and what of a request gives it away. */
const sent = {
  client_secret_post: async (request: Request) =>
    new URLSearchParams(await request.text()).get("client_secret") ?? "",
  client_secret_basic: (request: Request) =>
    Buffer.from(basicOf(request), "base64").toString().split(":")[1] ?? "",
  "client_secret_basic, as it was sent": (request: Request) => basicOf(request),
};
function basicOf(request: Request): string {
  return (request.headers.get("authorization") ?? "").replace("Basic ", "");
}

async function repeatsTheClient(
  t: TestContext,
  flow: Flow,
  method: keyof typeof sent,
  place: Place,
): Promise<void> {
  const [clientAuthentication] = method.split(",") as [
    "client_secret_post" | "client_secret_basic",
  ];
  const api = await machineProvider(
    t,
    flow,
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
  let secret = "";
  repeats(api, place, async (request) => {
    secret = await sent[method](request);
    return secret;
  });
  const host = openMachine(t, flow, api);
  const over = await drive(host, host.as());
  assert.ok(secret.length > 20, "the provider was sent no secret");
  assert.ok(!(await host.everything()).includes(secret));
  assert.equal(over.status, "failed", JSON.stringify(over));
}

for (const flow of flows) {
  for (const method of Object.keys(sent) as (keyof typeof sent)[]) {
    for (const [where, place] of Object.entries(places)) {
      if (!reachable(flow, where, "client")) continue;
      test(`${flow}: an answer that repeats the secret of the client ${where} is not kept (${method})`, (t) =>
        repeatsTheClient(t, flow, method, place));
    }
  }
}
