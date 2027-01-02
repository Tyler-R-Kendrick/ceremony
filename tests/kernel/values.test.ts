/**
 * Values are checked. A fact declares a validator with `of(schema)`, where the
 * schema is any Standard Schema (a zod schema is one). A value an adapter, a
 * probe or a person's answer supplies that the validator rejects is a defect:
 * it never reaches the vault, staged or promoted. A fact a person supplies
 * with no validator is refused before any run (`value-unchecked`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  advance,
  compose,
  defineCeremony,
  DEFECT_TAG,
  established,
  fact,
  memoryJournal,
  memoryVault,
  of,
  operator,
  validate,
  type Ceremony,
  type CeremonyDecl,
  type FactDecl,
  type HumanAnswer,
  type Journal,
  type JournalEntry,
  type ValueType,
  type Vault,
} from "../../src/kernel/index.js";
import { asking } from "../../src/kernel/flows/access.js";
import { catalog } from "../../src/kernel/flows/catalog.js";
import {
  githubAppAccess,
  githubUserAccess,
} from "../../src/kernel/flows/github-app.js";

/** A value every schema below rejects, easy to find in anything written. */
const BAD = "bad-sentinel-value";
const name = z.string().regex(/^ok-/);

/** A vault that remembers everything ever written to it. */
function recording(): {
  vault: Vault;
  values: Map<string, unknown>;
  puts: string[];
} {
  const values = new Map<string, unknown>();
  const inner = memoryVault(values);
  const puts: string[] = [];
  return {
    values,
    puts,
    vault: {
      ...inner,
      put: async (key, value, ...rest) => {
        puts.push(`${key}=${JSON.stringify(value)}`);
        return inner.put(key, value, ...rest);
      },
    },
  };
}

function deps(
  journal: JournalEntry[],
  vault: Vault,
  operators: Record<string, (context: never) => Promise<unknown>>,
  probes: Record<string, (context: never) => Promise<unknown>>,
) {
  return {
    runId: "run",
    adapters: { probes, operators } as never,
    journal: memoryJournal(journal),
    vault,
  };
}

const actOutcomes = (journal: readonly JournalEntry[]): string[] =>
  journal.flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "act"
      ? [entry.result.outcome]
      : [],
  );

const probeResults = (journal: readonly JournalEntry[]): string[] =>
  journal.flatMap((entry) =>
    entry.kind === "end" && entry.result.kind === "probe"
      ? [entry.result.result]
      : [],
  );

const machine = defineCeremony({
  id: "machine-values",
  title: "machine-values",
  facts: {
    name: fact({
      description: "",
      value: of<string>(name),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["name"],
      actor: "machine",
      idempotent: true,
      outcomes: { made: established("") },
    }),
  },
  goal: ["name"],
});

test("of keeps the schema it was given", () => {
  const schema = z.string();
  assert.equal(of<string>(schema).schema, schema);
});

test("an adapter value the validator rejects is a defect and never reaches the vault", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  let calls = 0;
  const status = await advance(
    machine,
    deps(
      journal,
      r.vault,
      {
        make: async () => {
          calls += 1;
          return { outcome: "made", values: { name: BAD } };
        },
      },
      { name: async () => ({ held: false }) },
    ),
  );
  assert.ok(calls > 0);
  assert.ok(actOutcomes(journal).length > 0);
  assert.ok(
    actOutcomes(journal).every((outcome) => outcome === DEFECT_TAG),
    actOutcomes(journal).join(", "),
  );
  assert.equal(r.values.get("name"), undefined);
  assert.deepEqual(
    r.puts.filter((put) => put.includes(BAD)),
    [],
  );
  assert.equal(status.status, "failed");
});

/** A step that makes two values at once. */
const pair = defineCeremony({
  id: "pair-values",
  title: "pair-values",
  facts: {
    first: fact({
      description: "",
      value: of<string>(z.string()),
      observable: true,
      discoverable: true,
    }),
    second: fact({
      description: "",
      // Makes a value of nothing.
      value: of<string>(z.string().max(3).default("own")),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    make: operator({
      description: "",
      establishes: ["first", "second"],
      actor: "machine",
      idempotent: true,
      outcomes: { made: established("") },
    }),
  },
  goal: ["first", "second"],
});

for (const [what, second] of [
  ["one its validator rejects", { second: "much too long" }],
  ["none, though its validator would make one up", {}],
] as const) {
  test(`a step that gives a good value and for the other ${what} is a defect, and neither is kept`, async () => {
    const journal: JournalEntry[] = [];
    const r = recording();
    const status = await advance(
      pair,
      deps(
        journal,
        r.vault,
        {
          make: async () => ({
            outcome: "made",
            values: { first: "good", ...second },
          }),
        },
        {
          first: async () => ({ held: false }),
          second: async () => ({ held: false }),
        },
      ),
    );
    assert.equal(status.status, "failed");
    assert.deepEqual([...new Set(actOutcomes(journal))], [DEFECT_TAG]);
    assert.equal(r.values.get("first"), undefined);
    assert.equal(r.values.get("second"), undefined);
    assert.deepEqual(
      r.puts.filter((put) => put.includes("good")),
      [],
    );
  });
}

test("an adapter value the validator accepts is kept", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  const status = await advance(
    machine,
    deps(
      journal,
      r.vault,
      { make: async () => ({ outcome: "made", values: { name: "ok-1" } }) },
      { name: async () => ({ held: false }) },
    ),
  );
  assert.equal(status.status, "success");
  assert.deepEqual(actOutcomes(journal), ["made"]);
  assert.equal(r.values.get("name"), "ok-1");
});

test("a probe value the validator rejects is a failed probe and is not stored", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  await advance(
    machine,
    deps(
      journal,
      r.vault,
      { make: async () => ({ outcome: "made", values: { name: "ok-2" } }) },
      { name: async () => ({ held: true, value: BAD }) },
    ),
  );
  const results = probeResults(journal);
  assert.ok(results.length > 0);
  assert.ok(
    results.every((result) => result === "error"),
    results.join(", "),
  );
  assert.deepEqual(
    r.puts.filter((put) => put.includes(BAD)),
    [],
  );
  assert.notEqual(r.values.get("name"), BAD);
});

test("a probe value the validator accepts is held and stored", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  const status = await advance(
    machine,
    deps(
      journal,
      r.vault,
      {},
      { name: async () => ({ held: true, value: "ok-held" }) },
    ),
  );
  assert.equal(status.status, "success");
  assert.deepEqual(probeResults(journal), ["held"]);
  assert.equal(r.values.get("name"), "ok-held");
});

const human = defineCeremony({
  id: "human-values",
  title: "human-values",
  facts: {
    name: fact({
      description: "",
      value: of<string>(name),
      observable: true,
      discoverable: true,
    }),
  },
  operators: {
    ask: operator({
      description: "",
      establishes: ["name"],
      actor: "human",
      idempotent: true,
      outcomes: { given: established("") },
      interface: {
        title: "Name",
        body: "",
        actions: [
          { id: "give", label: "Give", outcome: "given", emphasis: "primary" },
        ],
      },
    }),
  },
  goal: ["name"],
});

test("an answer value the validator rejects is a defect and never reaches the vault", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  const d = deps(
    journal,
    r.vault,
    {},
    {
      name: async () => ({ held: false }),
    },
  );
  const open = await advance(human, d);
  assert.ok(open.status === "awaiting");
  await advance(human, d, {
    requestId: open.request.requestId,
    outcome: "given",
    values: { name: BAD },
  });
  assert.deepEqual(actOutcomes(journal), [DEFECT_TAG]);
  assert.equal(r.values.get("name"), undefined);
  assert.deepEqual(
    r.puts.filter((put) => put.includes(BAD)),
    [],
  );
});

test("an answer value the validator accepts is kept", async () => {
  const journal: JournalEntry[] = [];
  const r = recording();
  let given: string | undefined;
  const d = deps(
    journal,
    r.vault,
    {},
    {
      name: async () =>
        given === undefined ? { held: false } : { held: true, value: given },
    },
  );
  const open = await advance(human, d);
  assert.ok(open.status === "awaiting");
  given = "ok-person";
  const status = await advance(human, d, {
    requestId: open.request.requestId,
    outcome: "given",
    values: { name: given },
  });
  assert.equal(status.status, "success");
  assert.deepEqual(actOutcomes(journal), ["given"]);
  assert.equal(r.values.get("name"), "ok-person");
});

/** The human ceremony with its fact's validator taken away. */
function unvalidated(): CeremonyDecl {
  return {
    id: "unvalidated",
    title: "unvalidated",
    facts: {
      name: {
        ...(human.facts.name as FactDecl),
        value: {} as ValueType<string>,
      },
    },
    operators: human.operators,
    goal: ["name"],
  };
}

test("a fact a person supplies with no validator is refused (value-unchecked)", () => {
  const issues = validate(unvalidated()).issues.filter(
    (issue) => issue.rule === "value-unchecked",
  );
  assert.deepEqual(
    issues.map((issue) => [issue.severity, issue.subject]),
    [["error", "fact name"]],
  );
  assert.throws(
    () => defineCeremony(unvalidated() as never),
    /value-unchecked/,
  );
});

test("the same fact with a validator passes the rule", () => {
  assert.deepEqual(
    validate(human as unknown as CeremonyDecl).issues.filter(
      (issue) => issue.rule === "value-unchecked",
    ),
    [],
  );
});

const flows: Record<string, Ceremony> = {
  ...(catalog as unknown as Record<string, Ceremony>),
  githubAppAccess: githubAppAccess as unknown as Ceremony,
  githubUserAccess: githubUserAccess as unknown as Ceremony,
};

for (const [flow, ceremony] of Object.entries(flows)) {
  test(`${flow}: every fact declares a validator that rejects a stray value`, async () => {
    for (const [factName, declared] of Object.entries(ceremony.facts)) {
      const schema = (declared.value as { schema?: unknown }).schema as
        | {
            readonly "~standard": {
              validate(value: unknown): unknown;
            };
          }
        | undefined;
      assert.ok(
        schema !== undefined && "~standard" in schema,
        `${flow}.${factName} has no validator`,
      );
      const result = (await schema["~standard"].validate(Symbol("stray"))) as {
        readonly issues?: readonly unknown[];
      };
      assert.ok(
        result.issues !== undefined && result.issues.length > 0,
        `${flow}.${factName} accepts any value`,
      );
    }
  });

  test(`${flow}: passes value-unchecked`, () => {
    assert.deepEqual(
      validate(ceremony)
        .issues.filter((issue) => issue.rule === "value-unchecked")
        .map((issue) => issue.subject),
      [],
    );
  });
}

/**
 * A machine step is given the values of the facts it requires and nothing
 * else, and a run can resume in another process. The next tests drive a flow
 * with steps that decide only on what they are given, against a provider that
 * issues its client id at run time.
 */
const ISSUER = "https://issuer.example";
const NONCE = "nonce-1";

interface Claims {
  readonly iss: string;
  readonly aud: string;
  readonly nonce: string;
  readonly signedBy: string;
}

/** Sign in with a provider that puts `forged` in place of the right claims. */
async function signInWith(
  forged: Partial<Claims>,
  registrationEndpoint: string | null = `${ISSUER}/register`,
) {
  const journal: JournalEntry[] = [];
  const issued = `client-${Math.random()}`;
  const absent = async () => ({ held: false }) as const;
  const registeredAt: string[] = [];
  const d = {
    runId: "run",
    journal: memoryJournal(journal),
    vault: memoryVault(),
    adapters: {
      probes: { client: absent, session: absent },
      operators: {
        discoverIssuer: async () => ({
          outcome: "discovered" as const,
          values: {
            issuerMetadata: {
              issuer: ISSUER,
              authorizationEndpoint: `${ISSUER}/authorize`,
              tokenEndpoint: `${ISSUER}/token`,
              jwksUri: `${ISSUER}/keys`,
              ...(registrationEndpoint === null
                ? {}
                : { registrationEndpoint }),
            },
          },
        }),
        registerClient: async ({ values }) => {
          const endpoint = values.issuerMetadata.registrationEndpoint;
          if (endpoint === undefined) return { outcome: "unsupported" };
          registeredAt.push(endpoint);
          return {
            outcome: "registered",
            values: { client: { clientId: issued } },
          };
        },
        exchangeCode: async ({ values }) => ({
          outcome: "exchanged",
          values: {
            idToken: {
              token: JSON.stringify({
                iss: ISSUER,
                aud: issued,
                nonce: values.authorizationCode.nonce,
                signedBy: `${ISSUER}/keys`,
                ...forged,
              } satisfies Claims),
              nonce: values.authorizationCode.nonce,
              clientId: values.client.clientId,
            },
          },
        }),
        validateIdToken: async ({ values: { idToken, issuerMetadata } }) => {
          const claims = JSON.parse(idToken.token) as Claims;
          if (claims.iss !== issuerMetadata.issuer)
            return { outcome: "issuerMismatch" };
          if (claims.aud !== idToken.clientId)
            return { outcome: "audienceMismatch" };
          if (claims.signedBy !== issuerMetadata.jwksUri)
            return { outcome: "signatureInvalid" };
          if (claims.nonce !== idToken.nonce)
            return { outcome: "nonceMismatch" };
          return {
            outcome: "valid",
            values: { session: { sessionId: "s-1" } },
          };
        },
      },
    },
  } satisfies Parameters<typeof advance<OpenidFacts, OpenidOperators>>[1];
  let status = await advance(catalog.openidConnect, d);
  for (let turn = 0; turn < 10 && status.status === "awaiting"; turn += 1) {
    status = await advance(catalog.openidConnect, d, {
      requestId: status.request.requestId,
      outcome: "returned",
      values: {
        authorizationCode: { code: "code", verifier: "v", nonce: NONCE },
      },
    });
  }
  return {
    status: status.status,
    outcomes: actOutcomes(journal),
    registeredAt,
  };
}

type OpenidFacts = typeof catalog.openidConnect.facts;
type OpenidOperators = typeof catalog.openidConnect.operators;

test("openidConnect: a token for this client opens a session, and the client was registered where the issuer said", async () => {
  const run = await signInWith({});
  assert.equal(run.status, "success");
  assert.deepEqual(run.registeredAt, [`${ISSUER}/register`]);
});

for (const [forged, outcome] of [
  [{ aud: "someone-else" }, "audienceMismatch"],
  [{ iss: "https://other.example" }, "issuerMismatch"],
  [{ signedBy: "https://other.example/keys" }, "signatureInvalid"],
  [{ nonce: "another" }, "nonceMismatch"],
] as const) {
  test(`openidConnect: ${outcome} can be told from what the validation is given`, async () => {
    const run = await signInWith(forged);
    assert.ok(run.outcomes.includes(outcome), run.outcomes.join(", "));
    assert.equal(run.outcomes.includes("valid"), false);
    assert.equal(run.outcomes.includes(DEFECT_TAG), false);
    assert.notEqual(run.status, "success");
  });
}

test("openidConnect: an issuer that names no registration endpoint registers nobody", async () => {
  const run = await signInWith({}, null);
  assert.deepEqual(run.registeredAt, []);
  assert.ok(run.outcomes.includes("unsupported"), run.outcomes.join(", "));
  assert.equal(run.status, "failed");
});

type McpFacts = typeof catalog.mcpAuthorization.facts;
type McpOperators = typeof catalog.mcpAuthorization.operators;

/** Become a client of a server that offers only these ways to be one. */
async function becomeClient(offers: {
  readonly clientIdMetadataDocumentSupported: boolean;
  readonly registrationEndpoint?: string;
}) {
  const journal: JournalEntry[] = [];
  const absent = async () => ({ held: false }) as const;
  const unavailable = async () => ({ outcome: "unavailable" }) as const;
  const status = await advance(catalog.mcpAuthorization, {
    runId: "run",
    journal: memoryJournal(journal),
    vault: memoryVault(),
    adapters: {
      probes: { client: absent, resourceAccess: absent },
      operators: {
        discoverResource: async () => ({
          outcome: "discovered",
          values: {
            resourceMetadata: {
              resource: "https://mcp.example",
              authorizationServer: ISSUER,
            },
          },
        }),
        discoverServer: async ({ values }) => ({
          outcome: "discovered",
          values: {
            serverMetadata: {
              issuer: values.resourceMetadata.authorizationServer,
              authorizationEndpoint: `${ISSUER}/authorize`,
              tokenEndpoint: `${ISSUER}/token`,
              issuerInResponse: true,
              ...offers,
            },
          },
        }),
        identifyClient: async ({ values: { serverMetadata } }) =>
          serverMetadata.clientIdMetadataDocumentSupported
            ? {
                outcome: "identified",
                values: { client: { clientId: "https://client.example/id" } },
              }
            : { outcome: "unsupported" },
        registerClient: async ({ values: { serverMetadata } }) =>
          serverMetadata.registrationEndpoint === undefined
            ? { outcome: "unsupported" }
            : {
                outcome: "registered",
                values: { client: { clientId: "issued" } },
              },
        exchangeCode: unavailable,
        refresh: unavailable,
        callServer: unavailable,
      },
    },
  } satisfies Parameters<typeof advance<McpFacts, McpOperators>>[1]);
  return { status: status.status, outcomes: actOutcomes(journal) };
}

test("mcpAuthorization: how to become a client can be told from the server's metadata", async () => {
  assert.deepEqual(
    await becomeClient({ clientIdMetadataDocumentSupported: true }),
    {
      status: "awaiting",
      outcomes: ["discovered", "discovered", "identified"],
    },
  );
  assert.deepEqual(
    await becomeClient({
      clientIdMetadataDocumentSupported: false,
      registrationEndpoint: `${ISSUER}/register`,
    }),
    {
      status: "awaiting",
      outcomes: ["discovered", "discovered", "unsupported", "registered"],
    },
  );
  assert.deepEqual(
    await becomeClient({ clientIdMetadataDocumentSupported: false }),
    {
      status: "failed",
      outcomes: ["discovered", "discovered", "unsupported", "unsupported"],
    },
  );
});

for (const [flow, factName, whole] of [
  [
    "openidConnect",
    "idToken",
    { token: "token", nonce: NONCE, clientId: "issued" },
  ],
  [
    "mcpAuthorization",
    "serverMetadata",
    {
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      clientIdMetadataDocumentSupported: false,
      issuerInResponse: false,
    },
  ],
] as const) {
  test(`${flow}: ${factName} is refused without any one of the values a later check needs`, async () => {
    const declared = flows[flow]?.facts[factName]?.value.schema as z.ZodType;
    const accepts = (value: unknown) => declared.safeParse(value).success;
    assert.equal(accepts(whole), true);
    for (const missing of Object.keys(whole)) {
      const { [missing]: _, ...rest } = whole as Record<string, unknown>;
      assert.equal(accepts(rest), false, `accepted without ${missing}`);
    }
  });
}

/*
 * A value that is good only for some access is kept with that access. These
 * runs of `asking` store values directly, so each states what is held before.
 */
const EXPIRES = "2030-01-01T00:00:00Z";
const reads = { scopes: ["read"] };
const writes = { scopes: ["read", "write"] };

/** Adapters of the code flow in which every token asked about is live. */
const codeAdapters = (operators: Record<string, unknown> = {}) =>
  ({
    probes: {
      client: async () => ({ held: true, value: { clientId: "client" } }),
      accessToken: async ({
        read,
      }: {
        read(name: string): Promise<unknown>;
      }) => {
        const value = await read("accessToken");
        return value === undefined ? { held: false } : { held: true, value };
      },
    },
    operators,
  }) as never;

test("a person who declines more access keeps what was approved before", async () => {
  const vault = memoryVault();
  const token = { token: "for-read", expiresAt: EXPIRES };
  const less = asking(catalog.oauthAuthorizationCode, reads);
  await less.view(vault).put("accessToken", token);
  await less.view(vault).put("refreshToken", "refresh");

  const more = asking(catalog.oauthAuthorizationCode, writes);
  assert.equal(await more.view(vault).get("accessToken"), undefined);
  const deps = {
    runId: "more",
    adapters: codeAdapters(),
    journal: memoryJournal(),
    vault,
  };
  const open = await more.advance(deps);
  assert.ok(open.status === "awaiting");
  const { requestId } = open.request;
  const done = await more.advance(deps, { requestId, action: "cancel" });
  assert.ok(done.status === "failed");
  assert.deepEqual(await less.view(vault).get("accessToken"), token);
  assert.equal(await less.view(vault).get("refreshToken"), "refresh");
});

test("an approval of one access is no answer to a request for another", async () => {
  const deps = {
    runId: "one-run",
    adapters: codeAdapters(),
    journal: memoryJournal(),
    vault: memoryVault(),
  };
  const less = await asking(catalog.oauthAuthorizationCode, reads).advance(
    deps,
  );
  assert.ok(less.status === "awaiting");
  const more = await asking(catalog.oauthAuthorizationCode, writes).advance(
    deps,
    {
      requestId: less.request.requestId,
      outcome: "approved",
      values: { authorizationCode: { code: "code", verifier: "verifier" } },
    },
  );
  assert.equal(more.status, "awaiting");
});

test("a refresh answered with less than was asked goes back to the person", async () => {
  const vault = memoryVault();
  const more = asking(catalog.oauthAuthorizationCode, writes);
  await more.view(vault).put("refreshToken", "refresh");
  let refreshes = 0;
  const status = await more.advance({
    runId: "narrowed",
    adapters: codeAdapters({
      refresh: async () => {
        refreshes += 1;
        return {
          outcome: "refreshed",
          values: {
            accessToken: { token: "less", expiresAt: EXPIRES, scope: "read" },
            refreshToken: "next",
          },
        };
      },
    }),
    journal: memoryJournal(),
    vault,
  });
  assert.ok(status.status === "awaiting");
  assert.equal(status.request.operator, "authorize");
  assert.equal(refreshes, 1);
});

test("a device code is shown again only to a run that asks for exactly its access", async () => {
  const vault = memoryVault();
  const grant = { userCode: "OLD", verificationUri: "https://as.example/" };
  await asking(catalog.oauthDevice, writes)
    .view(vault)
    .put("deviceGrant", grant);
  const shown = async (access: { scopes: string[] }) => {
    const status = await asking(catalog.oauthDevice, access).advance({
      runId: access.scopes.join(),
      adapters: codeAdapters({
        startDevice: async () => ({
          outcome: "started",
          values: { deviceGrant: { ...grant, userCode: "NEW" } },
        }),
      }),
      journal: memoryJournal(),
      vault,
    });
    assert.ok(status.status === "awaiting");
    return status.request.shows.deviceGrant;
  };
  assert.deepEqual(await shown(writes), grant);
  assert.deepEqual(await shown(reads), { ...grant, userCode: "NEW" });
});

test("a value its validator refuses is refused for a run that asks for access too", async () => {
  const { vault, puts } = recording();
  const values = { accessToken: { token: "", expiresAt: BAD } };
  const status = await asking(catalog.oauthClientCredentials, reads).advance({
    runId: "refused",
    adapters: {
      probes: {
        clientSecret: async () => ({
          held: true,
          value: { clientId: "client", clientSecret: "secret" },
        }),
        accessToken: async () => ({ held: false }),
      },
      operators: {
        requestToken: async () => ({ outcome: "issued", values }),
      },
    } as never,
    journal: memoryJournal(),
    vault,
  });
  assert.equal(status.status, "failed");
  assert.ok(!puts.some((put) => put.includes(BAD)));
});

/** A token endpoint's answer that says nothing about scopes. */
const unstated = (token: string) => ({ token, expiresAt: EXPIRES });

/** The code flow asked to read and write, with `accessToken` as its probe. */
async function probing(
  vault: Vault,
  accessToken: () => Promise<{ held: boolean; value?: unknown }>,
) {
  const more = asking(catalog.oauthAuthorizationCode, writes);
  const status = await more.advance({
    runId: "probing",
    adapters: {
      probes: {
        client: async () => ({ held: true, value: { clientId: "client" } }),
        accessToken,
      },
      operators: {},
    } as never,
    journal: memoryJournal(),
    vault,
  });
  return { status, token: await more.view(vault).get("accessToken") };
}

test("a token only a probe knows of covers no scope unless it states one", async () => {
  const elsewhere = unstated("elsewhere");
  const silent = await probing(memoryVault(), async () => ({
    held: true,
    value: elsewhere,
  }));
  assert.ok(silent.status.status === "awaiting");
  assert.equal(silent.status.request.operator, "authorize");
  assert.equal(silent.token, undefined);

  const stating = { ...elsewhere, scope: "write read" };
  const told = await probing(memoryVault(), async () => ({
    held: true,
    value: stating,
  }));
  assert.equal(told.status.status, "success");
  assert.deepEqual(told.token, stating);
});

test("a probe that finds another token does not give it the scopes of the one held", async () => {
  const holding = async () => {
    const vault = memoryVault();
    await asking(catalog.oauthAuthorizationCode, writes)
      .view(vault)
      .put("accessToken", unstated("held"));
    return vault;
  };
  const other = await probing(await holding(), async () => ({
    held: true,
    value: unstated("other"),
  }));
  assert.ok(other.status.status === "awaiting");
  assert.equal(other.status.request.operator, "authorize");
  assert.notDeepEqual(other.token, unstated("other"));

  // The held token itself, read again: only its expiry differs.
  const again = { token: "held", expiresAt: "2031-01-01T00:00:00Z" };
  const same = await probing(await holding(), async () => ({
    held: true,
    value: again,
  }));
  assert.equal(same.status.status, "success");
  assert.deepEqual(same.token, again);
});

/** An MCP server that takes any token, for a run asked to read and write. */
const mcpAdapters = (
  resourceAccess: (context: {
    read(name: string): Promise<unknown>;
  }) => Promise<unknown>,
) =>
  ({
    probes: {
      client: async () => ({ held: true, value: { clientId: "client" } }),
      resourceAccess,
    },
    operators: {
      discoverResource: async () => ({
        outcome: "discovered",
        values: {
          resourceMetadata: {
            resource: "https://mcp.example/",
            authorizationServer: ISSUER,
          },
        },
      }),
      discoverServer: async () => ({
        outcome: "discovered",
        values: {
          serverMetadata: {
            issuer: ISSUER,
            authorizationEndpoint: `${ISSUER}/authorize`,
            tokenEndpoint: `${ISSUER}/token`,
            clientIdMetadataDocumentSupported: true,
            issuerInResponse: true,
          },
        },
      }),
      exchangeCode: async () => ({
        outcome: "exchanged",
        values: { accessToken: unstated("issued"), refreshToken: "refresh" },
      }),
      callServer: async () => ({
        outcome: "answered",
        values: { resourceAccess: true },
      }),
    },
  }) as never;

test("a call that works proves only the access of the token it was made with", async () => {
  const more = asking(catalog.mcpAuthorization, writes);
  const proved = async (reading: boolean) => {
    const vault = memoryVault();
    await more.view(vault).put("accessToken", unstated("held"));
    return more.advance({
      runId: "proof",
      adapters: mcpAdapters(async ({ read }) => {
        if (reading) await read("accessToken");
        return { held: true, value: true };
      }),
      journal: memoryJournal(),
      vault,
    });
  };
  assert.equal((await proved(true)).status, "success");
  // Made with a token the vault does not know, so with unknown scopes.
  const unknown = await proved(false);
  assert.ok(unknown.status === "awaiting");
  assert.equal(unknown.request.operator, "authorize");
});

test("a proof made with no token that is held is not kept, not even for no scope", async () => {
  const vault = memoryVault();
  const more = asking(catalog.mcpAuthorization, writes);
  await more.view(vault).put("resourceAccess", true);
  await more.advance({
    runId: "proof",
    adapters: mcpAdapters(async () => ({ held: true, value: true })),
    journal: memoryJournal(),
    vault,
  });
  const none = asking(catalog.mcpAuthorization, { scopes: [] }).view(vault);
  assert.equal(await none.get("resourceAccess"), undefined);
});

test("an approval of less than was asked is refused even when no token states its scopes", async () => {
  const approved = async (scope: string) => {
    const journal: JournalEntry[] = [];
    const vault = memoryVault();
    const more = asking(catalog.mcpAuthorization, writes);
    const deps = {
      runId: "approval",
      adapters: mcpAdapters(async () => ({ held: false })),
      journal: memoryJournal(journal),
      vault,
    };
    const open = await more.advance(deps);
    assert.ok(open.status === "awaiting");
    const { status } = await more.advance(deps, {
      requestId: open.request.requestId,
      outcome: "approved",
      values: {
        grant: { resource: "https://mcp.example/", scope },
        authorizationCode: { code: "code", verifier: "verifier" },
      },
    });
    return {
      status,
      last: actOutcomes(journal).at(-1),
      token: await more.view(vault).get("accessToken"),
    };
  };
  assert.deepEqual(await approved("read"), {
    status: "failed",
    last: "requestRejected",
    token: undefined,
  });
  assert.deepEqual(await approved("read write"), {
    status: "success",
    last: "answered",
    token: unstated("issued"),
  });
});

test("a code spent on a request for less still gives all that was approved", async () => {
  const vault = memoryVault();
  await asking(catalog.oauthAuthorizationCode, writes)
    .view(vault)
    .put("authorizationCode", { code: "code", verifier: "verifier" });
  const run = (access: { scopes: string[] }, operators = {}) =>
    asking(catalog.oauthAuthorizationCode, access).advance({
      runId: access.scopes.join(),
      adapters: codeAdapters(operators),
      journal: memoryJournal(),
      vault,
    });
  const less = await run(reads, {
    exchangeCode: async () => ({
      outcome: "exchanged",
      values: { accessToken: unstated("issued"), refreshToken: "refresh" },
    }),
  });
  assert.equal(less.status, "success");
  assert.equal((await run(writes)).status, "success");
});

test("what is learned about one MCP server is not used for another", async () => {
  const vault = memoryVault();
  const [one, two] = ["https://one.example/", "https://two.example/"] as const;
  /** The steps of one run up to the person, and the values it then sees. */
  const connect = async (audience: string, scopes: readonly string[]) => {
    const steps: string[] = [];
    const flow = asking(catalog.mcpAuthorization, { scopes, audience });
    const view = flow.view(vault);
    const status = await flow.advance({
      runId: `${audience} ${scopes.join()}`,
      adapters: {
        probes: {
          client: async ({
            read,
          }: {
            read(name: string): Promise<unknown>;
          }) => {
            const value = await read("client");
            return value === undefined
              ? { held: false }
              : { held: true, value };
          },
          resourceAccess: async () => ({ held: false }),
        },
        operators: {
          discoverResource: async () => {
            steps.push("discoverResource");
            return {
              outcome: "discovered",
              values: {
                resourceMetadata: {
                  resource: audience,
                  authorizationServer: audience,
                },
              },
            };
          },
          discoverServer: async ({
            values: { resourceMetadata },
          }: {
            values: { resourceMetadata: { authorizationServer: string } };
          }) => {
            steps.push("discoverServer");
            const issuer = resourceMetadata.authorizationServer;
            return {
              outcome: "discovered",
              values: {
                serverMetadata: {
                  issuer,
                  authorizationEndpoint: `${issuer}authorize`,
                  tokenEndpoint: `${issuer}token`,
                  clientIdMetadataDocumentSupported: true,
                  issuerInResponse: true,
                },
              },
            };
          },
          identifyClient: async ({
            values: { serverMetadata },
          }: {
            values: { serverMetadata: { issuer: string } };
          }) => {
            steps.push("identifyClient");
            return {
              outcome: "identified",
              values: {
                client: { clientId: `client of ${serverMetadata.issuer}` },
              },
            };
          },
        },
      } as never,
      journal: memoryJournal(),
      vault,
    });
    assert.ok(status.status === "awaiting");
    assert.equal(status.request.operator, "authorize");
    const { issuer } = (await view.get("serverMetadata")) as {
      issuer: string;
    };
    const { clientId } = (await view.get("client")) as { clientId: string };
    return { steps, issuer, clientId };
  };
  const learned = ["discoverResource", "discoverServer", "identifyClient"];
  const of = (issuer: string, steps: string[]) => ({
    steps,
    issuer,
    clientId: `client of ${issuer}`,
  });
  assert.deepEqual(await connect(one, ["read"]), of(one, learned));
  assert.deepEqual(await connect(two, ["read"]), of(two, learned));
  // It has no scopes, so asking for more of them asks the server nothing.
  assert.deepEqual(await connect(one, ["read", "write"]), of(one, []));
  assert.deepEqual(await connect(two, []), of(two, []));
});

test("what was learned on a request for less takes nothing from an approval of more", async () => {
  const vault = memoryVault();
  const adapters = mcpAdapters(async ({ read }) => {
    // The probe needs the server's address as well as the token.
    const server = await read("resourceMetadata");
    const token = await read("accessToken");
    return server === undefined || token === undefined
      ? { held: false }
      : { held: true, value: true };
  });
  const run = (
    access: { scopes: string[] },
    runId: string,
    entries: JournalEntry[] = [],
  ) => {
    const journal = memoryJournal(entries);
    return (answer?: HumanAnswer) =>
      asking(catalog.mcpAuthorization, access).advance(
        { runId, adapters, journal, vault },
        answer,
      );
  };
  assert.equal((await run(reads, "less")()).status, "awaiting");

  const more = run(writes, "more");
  const open = await more();
  assert.ok(open.status === "awaiting");
  const done = await more({
    requestId: open.request.requestId,
    outcome: "approved",
    values: {
      grant: { resource: "https://mcp.example/" },
      authorizationCode: { code: "code", verifier: "verifier" },
    },
  });
  assert.equal(done.status, "success");
  // The probe is enough to know that the connection still works.
  const again: JournalEntry[] = [];
  assert.equal((await run(writes, "again", again)()).status, "success");
  assert.deepEqual(actOutcomes(again), []);
});

test("a held token whose scopes were withdrawn is no longer the goal fact", async () => {
  const held = { ...unstated("held"), scope: "read write" };
  const now = async (scope: string) => {
    const vault = memoryVault();
    await asking(catalog.oauthAuthorizationCode, writes)
      .view(vault)
      .put("accessToken", held);
    return probing(vault, async () => ({
      held: true,
      value: { ...held, scope },
    }));
  };
  const narrowed = await now("read");
  assert.ok(narrowed.status.status === "awaiting");
  assert.equal(narrowed.status.request.operator, "authorize");
  assert.equal(narrowed.token, undefined);
  assert.equal((await now("write read")).status.status, "success");
});

/** A vault and a journal that take `left` more writes, as before a crash. */
function crashing(vault: Vault, journal: Journal, left: number) {
  let crashed = false;
  const write = async <T>(change: () => Promise<T>): Promise<T> => {
    if (left === 0) crashed = true;
    if (crashed) throw new Error("the process died");
    left -= 1;
    return change();
  };
  return {
    vault: {
      ...vault,
      put: (...change) => write(() => vault.put(...change)),
      delete: (...change) => write(() => vault.delete(...change)),
    } satisfies Vault,
    journal: {
      read: () => journal.read(),
      append: (...entry) => write(() => journal.append(...entry)),
    } satisfies Journal,
    crashed: () => crashed,
  };
}

test("what a probe found before a crash says nothing about another token or place", async () => {
  const held = { ...unstated("held"), scope: "read write" };
  for (const [later, place] of [
    [{ ...held, token: "later" }, {}],
    [held, { audience: "other" }],
  ] as const) {
    let crashed = true;
    for (let writesLeft = 0; crashed; writesLeft += 1) {
      const vault = memoryVault();
      const first = asking(catalog.oauthAuthorizationCode, writes);
      await first.view(vault).put("accessToken", held);
      const process = crashing(vault, memoryJournal(), writesLeft);
      const adapters = {
        probes: {
          client: async () => ({ held: true, value: { clientId: "client" } }),
          accessToken: async () => ({
            held: true,
            value: { ...held, scope: "read" },
          }),
        },
        operators: {},
      } as never;
      await first
        .advance({
          runId: "first",
          adapters,
          vault: process.vault,
          journal: process.journal,
        })
        .catch(() => undefined);
      crashed = process.crashed();

      const at = { ...writes, ...place };
      const view = asking(catalog.oauthAuthorizationCode, at).view(vault);
      await view.put("accessToken", later);
      await view.delete("accessToken");
      const less = asking(catalog.oauthAuthorizationCode, {
        ...at,
        ...reads,
      }).view(vault);
      assert.equal(await less.get("accessToken"), undefined);
    }
  }
});

test("a token found with too few scopes and never held is not written anywhere", async () => {
  const { vault, puts } = recording();
  await probing(vault, async () => ({
    held: true,
    value: { ...unstated("elsewhere"), scope: "read" },
  }));
  assert.deepEqual(
    puts.filter((put) => put.includes("elsewhere")),
    [],
  );
});

/** A run of the code flow whose token probe answers `finding`. */
const finds = (finding: unknown) =>
  ({
    probes: {
      client: async () => ({ held: true, value: { clientId: "client" } }),
      accessToken: async () =>
        finding === undefined
          ? { held: false }
          : { held: true, value: finding },
    },
    operators: {},
  }) as never;

/** Run `asked` up to where what its token probe found is journaled. */
async function pausedAtFinding(
  vault: Vault,
  scopes: readonly string[],
  finding: unknown,
) {
  const journal = memoryJournal();
  let reached = () => {};
  let resume = () => {};
  const there = new Promise<void>((resolve) => (reached = resolve));
  const on = new Promise<void>((resolve) => (resume = resolve));
  const running = asking(catalog.oauthAuthorizationCode, { scopes }).advance({
    runId: "paused",
    adapters: finds(finding),
    journal: {
      read: () => journal.read(),
      append: async (entry) => {
        if (
          entry.kind === "end" &&
          entry.result.kind === "probe" &&
          entry.result.fact === "accessToken"
        ) {
          reached();
          await on;
        }
        await journal.append(entry);
      },
    },
    vault,
  });
  await there;
  return async () => {
    resume();
    await running;
  };
}

for (const recorded of [true, false]) {
  const kind = recorded ? "with" : "without";
  const holding = async (scope: string) => {
    const vault = memoryVault();
    const token = { ...unstated("held"), scope };
    const flow = asking(catalog.oauthAuthorizationCode, writes);
    await (recorded ? flow.view(vault) : vault).put("accessToken", token);
    return vault;
  };
  const seen = (vault: Vault, ...scopes: string[]) =>
    asking(catalog.oauthAuthorizationCode, { scopes })
      .view(vault)
      .get("accessToken");
  const finding = (scope: string) => ({ ...unstated("held"), scope });

  test(`a token found gone after a crash is not brought back by what was found before it, ${kind} a record`, async () => {
    let forgotten = 0;
    let crashed = true;
    for (let writesLeft = 0; crashed; writesLeft += 1) {
      const vault = await holding("read write");
      const journal = memoryJournal();
      const process = crashing(vault, journal, writesLeft);
      let now = 0;
      const deps = { runId: "more", now: () => now };
      const more = asking(catalog.oauthAuthorizationCode, writes);
      await more
        .advance({
          ...deps,
          adapters: finds(finding("read")),
          vault: process.vault,
          journal: process.journal,
        })
        .catch(() => undefined);
      crashed = process.crashed();
      // From here on the finding is the last thing known about the token.
      const known = (await journal.read()).some(
        (entry) =>
          entry.kind === "end" &&
          entry.result.kind === "probe" &&
          entry.result.fact === "accessToken",
      );
      if (known) continue;
      now += 24 * 60 * 60 * 1000;
      await more.advance({
        ...deps,
        adapters: finds(undefined),
        vault,
        journal,
      });
      assert.equal(
        await seen(vault, "read"),
        undefined,
        `${writesLeft} writes`,
      );
      forgotten += 1;
    }
    assert.ok(forgotten > 2, `only ${forgotten} crash points`);
  });

  test(`a finding that comes late does not bring back a token another run found gone, ${kind} a record`, async () => {
    const vault = await holding("admin read write");
    const resume = await pausedAtFinding(
      vault,
      ["admin", "read"],
      finding("read write"),
    );
    await asking(catalog.oauthAuthorizationCode, writes).advance({
      runId: "gone",
      adapters: finds(undefined),
      journal: memoryJournal(),
      vault,
    });
    assert.equal(await seen(vault, "read"), undefined);
    await resume();
    assert.equal(await seen(vault, "read"), undefined);
  });

  test(`a token found to have lost a scope is kept for what it has left, and nothing gives the scope back, ${kind} a record`, async () => {
    for (const newer of ["admin read", "read"]) {
      const vault = await holding("admin read write");
      const resume = await pausedAtFinding(
        vault,
        ["admin", "read"],
        finding("read write"),
      );
      const deps = {
        runId: "newer",
        adapters: finds(finding(newer)),
        journal: memoryJournal(),
        vault,
      };
      const more = asking(catalog.oauthAuthorizationCode, writes);
      const open = await more.advance(deps);
      assert.ok(open.status === "awaiting");
      await resume();
      const { requestId } = open.request;
      await more.advance(deps, { requestId, action: "cancel" });
      // Each run saw another scope gone, so only what both saw is left.
      for (const scopes of [["write"], ["admin"]])
        assert.equal(await seen(vault, ...scopes), undefined, scopes.join());
      assert.deepEqual(await seen(vault, "read"), finding("read"));
      const less = await asking(catalog.oauthAuthorizationCode, reads).advance({
        ...deps,
        runId: "less",
        adapters: codeAdapters(),
        journal: memoryJournal(),
      });
      assert.equal(less.status, "success");
    }
  });

  test(`a token found to have lost a scope is kept wherever the run that found it stops, ${kind} a record`, async () => {
    let crashed = true;
    let stops = 0;
    for (; crashed; stops += 1) {
      const vault = await holding("read write");
      const journal = memoryJournal();
      const process = crashing(vault, journal, stops);
      let now = 0;
      const deps = {
        runId: "more",
        adapters: finds(finding("read")),
        now: () => now,
      };
      const more = asking(catalog.oauthAuthorizationCode, writes);
      await more
        .advance({ ...deps, vault: process.vault, journal: process.journal })
        .catch(() => undefined);
      crashed = process.crashed();
      now += 24 * 60 * 60 * 1000;
      const open = await more.advance({ ...deps, vault, journal });
      assert.equal(open.status, "awaiting");
      assert.equal(await seen(vault, "read", "write"), undefined);
      const less = await asking(catalog.oauthAuthorizationCode, reads).advance({
        ...deps,
        runId: "less",
        adapters: codeAdapters(),
        journal: memoryJournal(),
        vault,
      });
      assert.equal(less.status, "success", `stopped after ${stops} writes`);
      assert.deepEqual(await seen(vault, "read"), finding("read"));
    }
    assert.ok(stops > 6, `only ${stops} places to stop`);
  });

  test(`a token its validator rejects is a failed probe, though it has too few scopes, ${kind} a record`, async () => {
    const vault = await holding("read write");
    const journal: JournalEntry[] = [];
    await asking(catalog.oauthAuthorizationCode, writes).advance({
      runId: "broken",
      adapters: finds({ ...finding("read"), expiresAt: BAD }),
      journal: memoryJournal(journal),
      vault,
    });
    const answers = journal.flatMap((entry) =>
      entry.kind === "end" &&
      entry.result.kind === "probe" &&
      entry.result.fact === "accessToken"
        ? [entry.result.result]
        : [],
    );
    assert.ok(answers.length > 0);
    assert.ok(answers.every((answer) => answer === "error"));
    assert.deepEqual(await seen(vault, "read", "write"), finding("read write"));
  });
}

/** Every value kept anywhere in a vault, as text. */
const everything = (values: ReadonlyMap<string, unknown>): string =>
  JSON.stringify([...values]);

/** A run asked for no scope that starts with a refresh token stored without `asking`. */
async function refreshing(meanwhile: (vault: Vault) => Promise<unknown>) {
  const values = new Map<string, unknown>();
  const vault = memoryVault(values);
  await vault.put("refreshToken", "used once");
  const none = asking(catalog.oauthAuthorizationCode, { scopes: [] });
  const status = await none.advance({
    runId: "none",
    adapters: codeAdapters({
      refresh: async ({
        values: { refreshToken },
      }: {
        values: { refreshToken: string };
      }) => {
        assert.equal(refreshToken, "used once");
        await meanwhile(vault);
        return {
          outcome: "refreshed",
          values: { accessToken: unstated("issued"), refreshToken: "next" },
        };
      },
    }),
    journal: memoryJournal(),
    vault,
  });
  assert.equal(status.status, "success");
  return { values, view: none.view(vault) };
}

test("a refresh token stored with no record of its access is gone once a run has used it for a new one", async () => {
  const { values, view } = await refreshing(async () => {});
  assert.equal(await view.get("refreshToken"), "next");
  assert.ok(!everything(values).includes("used once"));
});

test("a refresh token stored with no record of its access while a run used the one before stays", async () => {
  const { values } = await refreshing((vault) =>
    vault.put("refreshToken", "stored since"),
  );
  assert.ok(everything(values).includes("stored since"));
  assert.ok(!everything(values).includes("used once"));
});

test("a refresh that gives back the same refresh token keeps it", async () => {
  for (const recorded of [true, false]) {
    const vault = memoryVault();
    const none = asking(catalog.oauthAuthorizationCode, { scopes: [] });
    await (recorded ? none.view(vault) : vault).put("refreshToken", "lasting");
    const status = await none.advance({
      runId: "none",
      adapters: codeAdapters({
        refresh: async () => ({
          outcome: "refreshed",
          values: {
            accessToken: unstated("issued"),
            refreshToken: "lasting",
          },
        }),
      }),
      journal: memoryJournal(),
      vault,
    });
    assert.equal(status.status, "success");
    assert.equal(await none.view(vault).get("refreshToken"), "lasting");
  }
});

test("a refresh token stored with no record of its access is gone once it is rejected", async () => {
  const values = new Map<string, unknown>([["refreshToken", "used once"]]);
  const none = asking(catalog.oauthAuthorizationCode, { scopes: [] });
  const status = await none.advance({
    runId: "none",
    adapters: codeAdapters({
      refresh: async () => ({ outcome: "refreshRejected" }),
    }),
    journal: memoryJournal(),
    vault: memoryVault(values),
  });
  assert.equal(status.status, "awaiting");
  assert.ok(!everything(values).includes("used once"));
});

test("an exchanged token is kept for the access its code was approved for, not the access asked for", async () => {
  const vault = memoryVault();
  await asking(catalog.oauthAuthorizationCode, writes)
    .view(vault)
    .put("authorizationCode", { code: "code", verifier: "verifier" });
  const less = await asking(catalog.oauthAuthorizationCode, reads).advance({
    runId: "less",
    adapters: codeAdapters({
      exchangeCode: async () => ({
        outcome: "exchanged",
        values: { accessToken: unstated("issued"), refreshToken: "refresh" },
      }),
    }),
    journal: memoryJournal(),
    vault,
  });
  assert.equal(less.status, "success");
  const issued = { accessToken: unstated("issued"), refreshToken: "refresh" };
  for (const [name, value] of Object.entries(issued)) {
    const seen = (...scopes: string[]) =>
      asking(catalog.oauthAuthorizationCode, { scopes }).view(vault).get(name);
    assert.deepEqual(await seen("read"), value);
    assert.deepEqual(await seen("read", "write"), value);
    assert.equal(await seen("read", "write", "admin"), undefined);
  }
});

test("another token found with fewer scopes does not take the place of the one held", async () => {
  const vault = memoryVault();
  await asking(catalog.oauthAuthorizationCode, writes)
    .view(vault)
    .put("accessToken", { ...unstated("held"), scope: "read write" });
  await probing(vault, async () => ({
    held: true,
    value: { ...unstated("other"), scope: "read" },
  }));
  const less = asking(catalog.oauthAuthorizationCode, reads).view(vault);
  assert.equal(await less.get("accessToken"), undefined);
});

test("a token with no record of its access is not used for an audience or a tenant", async () => {
  for (const place of [{ audience: "other" }, { tenant: "other" }]) {
    const vault = memoryVault();
    await vault.put("accessToken", { ...unstated("held"), scope: "read" });
    const flow = asking(catalog.oauthAuthorizationCode, { ...reads, ...place });
    assert.equal(await flow.view(vault).get("accessToken"), undefined);
  }
  const vault = memoryVault();
  await vault.put("accessToken", { ...unstated("held"), scope: "read" });
  const flow = asking(catalog.oauthAuthorizationCode, reads);
  assert.ok(await flow.view(vault).get("accessToken"));
});

test("a token put through a view has the scopes it states, not those of the view", async () => {
  const stored = async (scope: string) => {
    const vault = memoryVault();
    await asking(catalog.oauthAuthorizationCode, writes)
      .view(vault)
      .put("accessToken", { ...unstated("held"), scope });
    // The probe states no scopes, so only what was stored is known.
    return probing(vault, async () => ({
      held: true,
      value: unstated("held"),
    }));
  };
  const narrow = await stored("read");
  assert.ok(narrow.status.status === "awaiting");
  assert.equal(narrow.status.request.operator, "authorize");
  assert.equal(narrow.token, undefined);
  assert.equal((await stored("read write")).status.status, "success");
});

test("a signed assertion is exchanged only by a run that asks for exactly its access", async () => {
  /** The token of a run for `then`, after one for `first` that got no answer. */
  const token = async (
    first: { scopes: string[] },
    then: { scopes: string[] },
  ) => {
    const vault = memoryVault();
    let signed = 0;
    const run = async (access: { scopes: string[] }, answers: boolean) => {
      const flow = asking(catalog.jwtAssertion, access);
      const { status } = await flow.advance({
        runId: `${access.scopes.join()} ${answers}`,
        adapters: {
          probes: {
            signingKey: async () => ({
              held: true,
              value: { keyId: "key", algorithm: "ES256" },
            }),
            accessToken: async () => ({ held: false }),
          },
          operators: {
            signAssertion: async () => {
              signed += 1;
              const assertion = `${signed} for ${access.scopes.join()}`;
              return { outcome: "signed", values: { assertion } };
            },
            exchangeAssertion: async ({
              values: { assertion },
            }: {
              values: { assertion: string };
            }) =>
              answers
                ? {
                    outcome: "issued",
                    values: { accessToken: unstated(assertion) },
                  }
                : { outcome: "unavailable" },
          },
        } as never,
        journal: memoryJournal(),
        vault,
      });
      return { status, value: await flow.view(vault).get("accessToken") };
    };
    const unanswered = await run(first, false);
    assert.notEqual(unanswered.status, "success");
    assert.equal(signed, 1);
    const done = await run(then, true);
    assert.equal(done.status, "success");
    return (done.value as { token: string }).token;
  };
  // The first assertion is still there for a run that asks for the same.
  assert.equal(await token(reads, reads), "1 for read");
  assert.equal(await token(reads, writes), "2 for read,write");
  assert.equal(await token(writes, reads), "2 for read");
});

test("an approval for one audience or tenant is no answer to a request for another", async () => {
  type Place = { audience?: string; tenant?: string };
  /** A request opened for `opened` and approved in a run for `answered`. */
  const answer = async (opened: Place, answered: Place) => {
    const vault = memoryVault();
    let exchanges = 0;
    const deps = {
      runId: "one-run",
      adapters: codeAdapters({
        exchangeCode: async () => {
          exchanges += 1;
          return {
            outcome: "exchanged",
            values: {
              accessToken: unstated("issued"),
              refreshToken: "refresh",
            },
          };
        },
      }),
      journal: memoryJournal(),
      vault,
    };
    const flow = (place: Place) =>
      asking(catalog.oauthAuthorizationCode, { ...reads, ...place });
    const open = await flow(opened).advance(deps);
    assert.ok(open.status === "awaiting");
    const { status } = await flow(answered).advance(deps, {
      requestId: open.request.requestId,
      outcome: "approved",
      values: { authorizationCode: { code: "code", verifier: "verifier" } },
    });
    const token = await flow(answered).view(vault).get("accessToken");
    return { status, exchanges, token };
  };
  const ignored = { status: "awaiting", exchanges: 0, token: undefined };
  const taken = {
    status: "success",
    exchanges: 1,
    token: unstated("issued"),
  };
  for (const key of ["audience", "tenant"] as const) {
    const [one, two] = [{ [key]: "one" }, { [key]: "two" }];
    assert.deepEqual(await answer(one, two), ignored, key);
    assert.deepEqual(await answer(one, {}), ignored, key);
    assert.deepEqual(await answer({}, two), ignored, key);
    assert.deepEqual(await answer(one, one), taken, key);
  }
  assert.deepEqual(
    await answer({ audience: "one" }, { tenant: "one" }),
    ignored,
  );
});

test("an audience and a tenant that read alike when joined keep their own values", async () => {
  for (const join of ["&tenant=", ",", ":", "/", " ", '","']) {
    const vault = memoryVault();
    const views = [
      { audience: `a${join}b`, tenant: "c" },
      { audience: "a", tenant: `b${join}c` },
    ].map((place) =>
      asking(catalog.oauthAuthorizationCode, { ...reads, ...place }).view(
        vault,
      ),
    );
    for (const [index, view] of views.entries())
      await view.put("accessToken", unstated(`token ${index}`));
    for (const [index, view] of views.entries())
      assert.deepEqual(
        await view.get("accessToken"),
        unstated(`token ${index}`),
        join,
      );
  }
});

test("ceremonies that disagree on what a fact has to do with access do not compose", () => {
  const part = (id: string, access?: "token" | "approval") =>
    defineCeremony({
      id,
      title: id,
      facts: {
        name: fact({
          ...machine.facts.name,
          ...(access === undefined ? {} : { access }),
        }),
      },
      operators: { [id]: machine.operators.make },
      goal: ["name"],
    });
  const join = (one: ReturnType<typeof part>, two: ReturnType<typeof part>) =>
    compose({ id: "both", title: "both", goal: ["name"] }, one, two);
  assert.doesNotThrow(() => join(part("a", "token"), part("b", "token")));
  assert.throws(
    () => join(part("a", "token"), part("b", "approval")),
    /compose-fact/,
  );
  assert.throws(() => join(part("a", "token"), part("b")), /compose-fact/);
});
